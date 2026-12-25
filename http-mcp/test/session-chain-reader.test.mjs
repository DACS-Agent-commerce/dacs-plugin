// Session chain reader checks: getIdentities is the reader's own request to the node, observeTransfer reads through the session's
// source, evidenceMode falls back to the process reader, and an ended session refuses all three.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { paidPurchase, paymentNode } = await import('./helpers/paid-readback-world.mjs');

const EMPTY_IDENTITIES = { result: 200, response: { xm: {}, web2: {}, ud: [], pqc: {} } };
const LOOPBACK = 'https://127.0.0.1:9';

function withIdentities(node, headers = {}) {
  const identityCalls = [];
  const baseFetch = node.fetch;
  node.fetch = async (input, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (body?.method === 'gcr_routine' && body?.params?.[0]?.method === 'getIdentities') {
      identityCalls.push({ headers: init.headers, body });
      return Response.json(EMPTY_IDENTITIES, { headers });
    }
    return baseFetch(input, init);
  };
  return identityCalls;
}

test('a live session reader asks the node itself for getIdentities, reads observeTransfer through its source, falls back to the process evidenceMode, and refuses all three once ended', async (t) => {
  const node = paymentNode();
  const identityCalls = withIdentities(node);
  const p = await paidPurchase(t, { node });
  const { chain } = p.w.captured.serviceOptions.at(-1);
  const { db } = p.w.h.app;

  // Fallback to the process reader's evidenceMode when the session owner has not been marked simulated.
  assert.equal(p.w.h.app.services.chain.evidenceMode, 'public-chain-read');
  assert.equal(chain.evidenceMode, 'public-chain-read');

  // getIdentities in a live session queries the node with the unsigned SDK shape.
  const identities = await chain.getIdentities(p.wallet);
  assert.deepEqual(identities, EMPTY_IDENTITIES);
  assert.equal(identityCalls.length, 1);
  assert.deepEqual(identityCalls[0].body, { method: 'gcr_routine', params: [{ method: 'getIdentities', params: [p.wallet] }] });
  assert.deepEqual([identityCalls[0].headers.identity, identityCalls[0].headers.signature, identityCalls[0].headers.timestamp], ['ed25519:', '', '']);

  // observeTransfer in a live session reads through the session's source, which compares an included payment with the signed copy
  // in the wallet journal. The process reader has no such copy, so a changed body tells the two apart.
  const observed = await chain.observeTransfer(p.signed.hash);
  assert.equal(observed.status, 'included');
  assert.equal(observed.txHash, p.signed.hash);
  node.tx.content.timestamp += 1;
  assert.equal((await p.w.h.app.services.chain.observeTransfer(p.signed.hash)).status, 'included', 'the process reader answers the changed body');
  await assert.rejects(chain.observeTransfer(p.signed.hash), { code: 'readback_unverified' });
  assert.deepEqual(node.sent, [], 'no confirm or broadcast sent');

  // Once the session ends (wallet unlinked), evidenceMode and reads refuse not_found and ask the node nothing.
  const totalReads = node.reads.length + node.asked.length + identityCalls.length;
  db.prepare('DELETE FROM wallets WHERE address = ?').run(p.wallet);
  assert.throws(() => chain.evidenceMode, { code: 'not_found' });
  await assert.rejects(chain.observeTransfer(p.signed.hash), { code: 'not_found' });
  await assert.rejects(chain.getIdentities(p.wallet), { code: 'not_found' });
  assert.equal(node.reads.length + node.asked.length + identityCalls.length, totalReads, 'an ended session asks the node nothing');
});

test('on a loopback RPC whose process reader is marked simulated, a live session reader falls back to simulated-fixture', async (t) => {
  const node = paymentNode();
  withIdentities(node, { 'x-dacs-simulation': 'fixture' });
  const p = await paidPurchase(t, {
    node,
    settings: { chain: { rpcUrl: LOOPBACK, network: 'demos-testnet', timeoutMs: 10_000 } },
    fetchImpl: (input, init) => (new URL(input).origin === LOOPBACK ? node.fetch(input, init) : fetch(input, init)),
  });
  const { chain } = p.w.captured.serviceOptions.at(-1);
  const processChain = p.w.h.app.services.chain;

  assert.equal(processChain.evidenceMode, 'public-chain-read');
  await processChain.getIdentities(p.wallet);
  assert.equal(processChain.evidenceMode, 'simulated-fixture');
  assert.equal(chain.evidenceMode, 'simulated-fixture');
});
