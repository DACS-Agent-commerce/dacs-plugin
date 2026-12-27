import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as client from '@kynesyslabs/dacs-client';
import * as nodeWallet from '@kynesyslabs/dacs-client/node-wallet';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { claimForAddress } from '../src/wallet/demos-signature.mjs';
import { openServer, wallet } from './helpers/buyer-journal.mjs';

const { boundJournalId } = await import(new URL('./wallet/journal-identity.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
const buyer = claimForAddress(wallet), other = '0x' + '3'.repeat(64);

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'journal-scope-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function savedPurchase(t, options) {
  const dir = directory(t);
  const first = await openServer(dir);
  const accountId = first.link(wallet);
  let id;
  try {
    ({ id } = await first.prepare(accountId, wallet, 'original'));
  } finally { await first.close(); }
  const server = await openServer(dir, options);
  const { ops, purchases, coordinates, clientJournal } = server.services;
  const read = () => purchases.nativePaymentLaneRead({ operationId: id, token: ops.handoffTokenFor(id), key: 'lane' });
  const snapshot = async () => ({ row: ops.get(accountId, id), events: ops.history(id), coordinates: coordinates.get(id),
    entries: await clientJournal.entries(), held: purchases.status(accountId, id).recoveryHeld });
  return { server, read, snapshot, id };
}

for (const part of ['network', 'chainIdentity', 'journal']) {
  test(`the buyer source must match the admitted ${part}`, async t => {
    const foreign = openDurableWalletJournal({ path: join(directory(t), 'other.sqlite'), mode: 'create' });
    await foreign.put('fixture-wallet', { buyer: claimForAddress(other) });
    let binding;
    const nodeWalletNamespace = { ...nodeWallet, async createKeylessPurchaseSource(options) {
      binding = options.admission.binding;
      if (part === 'journal') return nodeWallet.createKeylessPurchaseSource({ ...options, journal: foreign });
      const { sourceCapability } = await nodeWallet.createKeylessPurchaseSource(options);
      return { sourceCapability: { ...sourceCapability, pins: { ...sourceCapability.pins, [part]: part === 'network' ? 'fixture-network' : '9'.repeat(64) } } };
    } };
    const { server, read, snapshot } = await savedPurchase(t, { nodeWalletNamespace });
    try {
      const before = await snapshot();
      await assert.rejects(read(), { code: part === 'journal' ? 'buyer_journal_tie_refused' : 'tp1_local_binding_changed' });
      assert.ok(binding);
      assert.equal(boundJournalId(binding, server.services.clientJournal, buyer), null);
      assert.equal(boundJournalId(binding, foreign, buyer), null);
      assert.equal(server.sessions.length, 0);
      assert.deepEqual(await snapshot(), before);
    } finally { await server.close(); foreign.close(); }
  });
}

test('the admitted claim has one tie and a second registration leaves the first in place', async t => {
  let first, inputs;
  const namespace = { ...client, createSourceDemoSellerTransport(options) {
    const { authority, binding } = options;
    inputs = { binding, authority, owner: server.services.switchOn.owner, journal: server.services.clientJournal, buyer };
    if (!first) {
      assert.throws(() => nodeWallet.tieBuyerJournal({ ...inputs, buyer: claimForAddress(other) }), { code: 'buyer_tie_buyer_mismatch' });
      first = nodeWallet.tieBuyerJournal(inputs);
      assert.throws(() => nodeWallet.tieBuyerJournal(inputs), { code: 'buyer_tie_binding_tied' });
    }
    return client.createSourceDemoSellerTransport(options);
  } };
  const { server, read, snapshot, id } = await savedPurchase(t, { namespace });
  try {
    const before = await snapshot();
    await assert.rejects(read(), { code: 'buyer_journal_tie_refused' });
    const { binding, journal } = inputs;
    assert.equal(boundJournalId(binding, journal, buyer), journal.journalId);
    assert.equal(boundJournalId(binding, journal, claimForAddress(other)), null);
    assert.equal(server.sessions.length, 0);
    assert.deepEqual(await snapshot(), before);
    first.release();
    const next = await server.reopen(id);
    assert.equal(boundJournalId(next.binding, journal, buyer), journal.journalId);
  } finally { first?.release(); await server.close(); }
});
