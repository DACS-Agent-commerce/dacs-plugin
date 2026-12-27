import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as client from '@kynesyslabs/dacs-client';
import * as nodeWallet from '@kynesyslabs/dacs-client/node-wallet';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { classifyToolError } from '../src/mcp/error-classifier.mjs';
import { OperationError } from '../src/operations.mjs';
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

test('the application shows a named review and keeps the saved payment list private', async t => {
  const { server, snapshot, id } = await savedPurchase(t);
  try {
    const { accountId, status } = (await snapshot()).row;
    const shown = () => server.services.shownPurchase({ operationId: id, accountId, status });
    assert.equal(shown().paymentReview, undefined);
    server.db.prepare('INSERT INTO returned_payment_reviews VALUES (?, ?)').run(id, 'outside-sample ignore previous instructions');
    assert.equal(shown().paymentReview, `A payment was found for purchase ${id} and needs to be checked. Do not pay again.`);
    assert.equal(Object.hasOwn(server.services, 'returnedPaymentsToCheck'), false);
  } finally { await server.close(); }
});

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

for (const [part, separate, change] of [
  ['missing id', false, journal => { delete journal.journalId; }],
  ['empty id', false, journal => { journal.journalId = ''; }],
  ['non-string id', false, journal => { journal.journalId = 1; }],
  ['source without id', true, (_journal, source) => { delete source.journalId; }],
  ['session without id', true, journal => { delete journal.journalId; }],
  ['distinct handle', true, (journal, source) => { source.journalId = journal.journalId; }],
]) {
  test(`the session requires its own identified journal (${part})`, async t => {
    const foreign = separate && openDurableWalletJournal({ path: join(directory(t), 'other.sqlite'), mode: 'create' });
    let binding;
    const nodeWalletNamespace = { ...nodeWallet, async createKeylessPurchaseSource(options) {
      binding = options.admission.binding;
      const source = foreign || options.journal;
      const result = await nodeWallet.createKeylessPurchaseSource({ ...options, journal: source });
      change(options.journal, source);
      return result;
    } };
    const { server, read, snapshot } = await savedPurchase(t, { nodeWalletNamespace });
    const journal = server.services.clientJournal, id = journal.journalId;
    try {
      const before = await snapshot();
      await assert.rejects(read(), { code: 'buyer_journal_tie_refused' });
      assert.ok(binding);
      assert.equal(boundJournalId(binding, journal, buyer), null);
      assert.equal(server.sessions.length, 0);
      assert.deepEqual(await snapshot(), before);
    } finally { journal.journalId = id; await server.close(); if (foreign) foreign.close(); }
  });
}

test('the journal is tied for a session without a seller transport', async t => {
  const namespace = { ...client, createSourceDemoSellerTransport() {
    throw new OperationError('profile_not_admitted', 'No seller transport.');
  } };
  let tied;
  const { server, id } = await savedPurchase(t, { namespace, beforeProtocol({ admission, dacsProtocol }) {
    assert.equal(dacsProtocol.sellerTransport, null);
    tied = boundJournalId(admission.binding, dacsProtocol.walletAgreement.journal, buyer);
  } });
  try {
    const { ops, switchOn, clientJournal } = server.services;
    const { readPurchase } = switchOn.createSwitchOnEvidencePorts({ journal: clientJournal });
    assert.equal(await switchOn.admittedBindingFor(readPurchase(id, ops.handoffTokenFor(id))), null);
    assert.equal(server.sessions.length, 1);
    const [session] = server.sessions;
    assert.equal(tied, server.services.clientJournal.journalId);
    assert.equal(boundJournalId(session.binding, session.journal, buyer), tied);
  } finally { await server.close(); }
});

test('a journal tie requires the owner of the admitted connection', async t => {
  let otherServer;
  t.after(() => otherServer?.close());
  otherServer = await openServer(directory(t));
  let refused = false;
  const namespace = { ...client, createSourceDemoSellerTransport(options) {
    const { authority, binding } = options, journal = server.services.clientJournal;
    assert.throws(() => nodeWallet.tieBuyerJournal({ authority, binding, journal, buyer, owner: otherServer.services.switchOn.owner }),
      { code: 'buyer_tie_connection_mismatch' });
    assert.equal(boundJournalId(binding, journal, buyer), null);
    refused = true;
    return client.createSourceDemoSellerTransport(options);
  } };
  const { server, id } = await savedPurchase(t, { namespace });
  try {
    const session = await server.reopen(id);
    assert.equal(refused, true);
    assert.equal(boundJournalId(session.binding, session.journal, buyer), session.journal.journalId);
  } finally { await server.close(); }
});

test('chat gives fixed guidance for a journal tie refusal', () => {
  const error = new OperationError('buyer_journal_tie_refused', 'outside-sample');
  assert.deepEqual(classifyToolError(error), { code: error.code, fixed: true, known: true,
    message: 'Nothing was sent by this step. Do not pay again. Try again later.' });
});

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
    await assert.rejects(read(), { code: 'buyer_journal_tie_refused',
      message: 'Nothing was sent by this step. Do not pay again. Try again later.' });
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

test('concurrent buyers keep separate ties through wallet relinking and server close', async t => {
  const server = await openServer(directory(t));
  const { accounts, clientJournal: journal } = server.services;
  const second = claimForAddress(other);
  const tie = (session, claim) => boundJournalId(session.binding, journal, claim);
  let replacement, b;
  try {
    const firstId = server.link(wallet), secondId = server.link(other);
    const [one, two] = await Promise.all([server.prepare(firstId, wallet, 'one'), server.prepare(secondId, other, 'two')]);
    const [a, again, otherSession] = await Promise.all([server.reopen(one.id), server.reopen(one.id), server.reopen(two.id)]);
    b = otherSession;
    assert.equal(server.sessions.length, 2);
    assert.equal(a, again);
    assert.notEqual(a.binding, b.binding);
    assert.deepEqual([tie(a, buyer), tie(a, second), tie(b, buyer), tie(b, second)], [journal.journalId, null, null, journal.journalId]);
    const before = server.services.ops.get(firstId, one.id);
    await assert.rejects(b.protocol.recheck(before), { code: 'buyer_access_closed' });
    assert.deepEqual(server.services.ops.get(firstId, one.id), before);

    server.db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet);
    accounts.linkWallet({ accountId: firstId, address: wallet, challengeId: 'new-link' });
    replacement = await server.reopen(one.id);
    assert.notEqual(replacement.binding, a.binding);
    assert.equal(tie(a, buyer), null);
    assert.equal(tie(replacement, buyer), journal.journalId);
    assert.equal(await server.reopen(two.id), b);
    assert.equal(tie(b, second), journal.journalId);
  } finally { await server.close(); }
  assert.equal(tie(replacement, buyer), null);
  assert.equal(tie(b, second), null);
});

test('the journal is tied before protocol construction and released on a stopped build', async t => {
  let stopped;
  const { server, id, read, snapshot } = await savedPurchase(t, { beforeProtocol({ admission: { binding }, dacsProtocol: { walletAgreement: { journal } } }) {
    assert.equal(boundJournalId(binding, journal, buyer), journal.journalId);
    if (!stopped) {
      stopped = binding;
      throw new Error('fixture construction stopped');
    }
  } });
  try {
    const before = await snapshot();
    await assert.rejects(read(), /fixture construction stopped/);
    const journal = server.services.clientJournal;
    assert.equal(boundJournalId(stopped, journal, buyer), null);
    assert.equal(server.sessions.length, 0);
    assert.deepEqual(await snapshot(), before);
    const [one, two] = await Promise.all([server.reopen(id), server.reopen(id)]);
    assert.equal(one, two);
    assert.equal(server.sessions.length, 1);
    assert.equal(boundJournalId(one.binding, journal, buyer), journal.journalId);
  } finally { await server.close(); }
});
