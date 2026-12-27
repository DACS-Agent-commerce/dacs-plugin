// A bound read-only payment source over the node double, also for a second process.
import assert from 'node:assert/strict';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD as profile } from '@kynesyslabs/dacs/wire';
import { createCoordinateStore, PAID_WRITE_FEE_CEILING_OS as feeCeilingOs } from '@kynesyslabs/dacs-client';
import { createKeylessPurchaseSource, createNodeTransportOwner } from '@kynesyslabs/dacs-client/node-wallet';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { openDatabase } from '../../src/store/database.mjs';
import { createRestartCancel, createRestartCheck } from '../../src/sdk/restart-readback.mjs';
import { closeParts } from '../helpers/payment-close-world.mjs';

const reply = response => Response.json({ result: 200, response, require_reply: false, extra: null });

export async function reader(node, after) {
  const { hash } = node.body;
  const fetchImpl = async (_, init) => {
    const { message, data } = JSON.parse(init.body).params[0];
    node.reads.push(message);
    node.onRead?.(message);
    if (message === 'getBlockByNumber') return reply(data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: node.chain, content: {} } : node.block);
    if (message === 'getNetworkInfo') return reply(node.info);
    if (message === 'getAddressNonce') return reply(node.nonce);
    assert.equal(data.hash, hash);
    if (message === 'getTransactionStatus') return reply(node.status);
    if (message === 'getTxByHash') return reply(node.body);
    assert.fail('unexpected node request');
  };
  const owner = createNodeTransportOwner({ endpoint: 'https://node.test/', transportAuthority: 'signed-relay-test', fetchImpl });
  after(() => owner.close());
  const local = owner.currentLocal();
  const binding = await bindTp1Profile({ record: profile, local, readAuthority: async () => ({ local, chainIdentity: profile.chainIdentity,
    provenance: 'signed-relay-test', sessionId: null, participants: [] }) });
  const admission = { binding, currentLocal: owner.currentLocal }, stopped = () => Boolean(node.stop);
  const openCreateSource = async journal => (await createKeylessPurchaseSource({ admission, owner, journal, stopped, feeCeilingOs })).sourceCapability;
  const chain = { network: profile.network, pinnedIdentity: profile.chainIdentity, getAddressNonce: async () => node.nonce,
    networkIdentity: async () => ({ identity: node.chain, mode: 'public-chain-read' }) };
  return { chain, admission, stopped, openCreateSource };
}

export function restartCancel({ db, journal, now, request, reads, after, state }) {
  const saved = closeParts(db, { now, state }), coordinates = createCoordinateStore({ db });
  const { chain, stopped, openCreateSource } = reads;
  const held = new Map([[request.operationId, 'recovery_readback_only']]);
  const options = { ...saved, journal, held, coordinates, now, stopped };
  const check = createRestartCheck({ ...options, parts: { chain, openCreateSource, pathHeld: () => true }, paused: () => false });
  after(() => check.close());
  const cancel = createRestartCancel({ ...options, journalOf: () => journal, currentBindingDigest: () => saved.state.binding,
    closePayment: () => saved.closePayment, payerNonce: chain.getAddressNonce });
  return () => cancel(request);
}

if (process.argv[2] === 'second-reader') {
  const { path, journalPath, request, node } = JSON.parse(process.argv[3]);
  const db = openDatabase(path), journal = openDurableWalletJournal({ path: journalPath, mode: 'open' });
  const clean = [], after = fn => clean.push(fn);
  try {
    const reads = await reader(node, after);
    reads.chain.getAddressNonce = async () => {
      process.stdout.write('locked');
      return node.nonce;
    };
    const cancel = restartCancel({ db, journal, now: Date.now, request, reads, after });
    assert.equal((await cancel()).cancelled, true);
  } finally {
    for (const close of clean.reverse()) await close();
    journal.close();
    db.close();
  }
}
