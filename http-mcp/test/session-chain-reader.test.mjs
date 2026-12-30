// Session chain reader checks: getIdentities is the reader's own request to the node, observeTransfer reads through the session's
// source, evidenceMode falls back to the process reader, and an ended session refuses all three.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { transaction } = await import('../src/store/database.mjs');
const { saveConfirmedPaymentCopy } = await import('../src/wallet/confirmed-payment-copy.mjs');
const { RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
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
  // in the wallet journal. The process reader has no such copy and names that; it checks the payer's signature over the body itself.
  const observed = await chain.observeTransfer(p.signed.hash);
  assert.equal(observed.status, 'included');
  assert.equal(observed.txHash, p.signed.hash);
  const processObserved = await p.w.h.app.services.chain.observeTransfer(p.signed.hash);
  assert.equal(processObserved.status, 'included');
  assert.equal(processObserved.reason, 'No signed copy was compared.');
  node.tx.content.timestamp += 1;
  assert.equal((await p.w.h.app.services.chain.observeTransfer(p.signed.hash)).status, 'unavailable', 'the process reader refuses a body its signature does not cover');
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

test('a plain session read distinguishes inclusion from a signed copy comparison', async (t) => {
  const p = await paidPurchase(t, { retained: false });
  const { chain } = p.w.captured.serviceOptions.at(-1);
  const seen = await chain.observeTransfer(p.signed.hash);
  assert.equal(seen.status, 'included');
  assert.equal(seen.txHash, p.signed.hash);
  assert.equal(seen.reason, 'No signed copy was compared.');
  assert.equal(Object.hasOwn(seen, 'sourceDisposition'), false);
  assert.deepEqual(await chain.observePurchaseTransfer(p.signed.hash), { status: 'unavailable', reason: 'no signed copy to compare with' });
  assert.deepEqual(p.node.sent, []);
});

test('a running session whose own node says the block result is not recorded yet keeps the purchase held until the next check says recorded', async (t) => {
  const p = await paidPurchase(t, { retained: false });
  const { db, services: { switchOn: { relayAccess } } } = p.w.h.app;
  const tx = { content: p.signed.content, signature: p.signed.signature, hash: p.signed.hash, status: '', blockNumber: null };
  const canonicalHash = sha256Hex(canonicalize(tx));
  transaction(db, () => {
    const now = () => Date.now();
    const relay = relayAccess.mint({ operationId: p.operationId, phases: RELAY_PHASES });
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`)
      .run(relay.capabilityHash, p.operationId, p.accountId, p.wallet, tx.hash, now(), now() + 60_000, tx.hash, canonicalHash);
    saveConfirmedPaymentCopy({ db, operationId: p.operationId, capabilityHash: relay.capabilityHash, wallet: p.wallet, hash: tx.hash, canonicalHash, transaction: tx, now });
  });
  const { blockNumber } = p.node.status;
  p.node.status = { state: 'included', blockNumber, checkedThroughBlock: blockNumber, resultCommittedInBlock: null };
  const first = await p.verify();
  assert.notEqual(first.verification?.outcome, 'verified');
  assert.equal(first.verification?.outcome, 'awaiting_inclusion');
  assert.equal(first.verification.observation.status, 'pending');
  assert.ok(p.node.asked.includes('getTransactionStatus'));
  assert.deepEqual(await p.state(), { status: 'broadcast_reported', hash: p.signed.hash, verified: false, chainMode: 'public-chain-read', lane: null, blocked: true });
  assert.deepEqual(p.node.sent, []);
  p.node.status = { state: 'included', blockNumber, checkedThroughBlock: blockNumber + 1, resultCommittedInBlock: blockNumber + 1 };
  const second = await p.verify();
  assert.equal(second.verification?.outcome, 'verified');
  const { status, verified, blocked } = await p.state();
  assert.deepEqual([status, verified, blocked, p.node.sent], ['settled_verified', true, false, []]);
});

test('an abort during a running session reaches the node status read and settles nothing', async (t) => {
  const p = await paidPurchase(t, { retained: false });
  const { chain } = p.w.captured.serviceOptions.at(-1);
  const { db, services: { switchOn: { relayAccess } } } = p.w.h.app;
  const tx = { content: p.signed.content, signature: p.signed.signature, hash: p.signed.hash, status: '', blockNumber: null };
  const canonicalHash = sha256Hex(canonicalize(tx));
  transaction(db, () => {
    const now = () => Date.now();
    const relay = relayAccess.mint({ operationId: p.operationId, phases: RELAY_PHASES });
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`)
      .run(relay.capabilityHash, p.operationId, p.accountId, p.wallet, tx.hash, now(), now() + 60_000, tx.hash, canonicalHash);
    saveConfirmedPaymentCopy({ db, operationId: p.operationId, capabilityHash: relay.capabilityHash, wallet: p.wallet, hash: tx.hash, canonicalHash, transaction: tx, now });
  });

  const controller = new AbortController();
  const reason = new Error('stopped during status read');
  let capturedSignal;
  let statusCalls = 0;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  p.node.during = (message, signal) => {
    if (message === 'getTransactionStatus') {
      statusCalls += 1;
      if (statusCalls === 2) {
        capturedSignal = signal;
        entered.resolve();
        return release.promise;
      }
    }
  };
  const pending = chain.observePurchaseTransfer(p.signed.hash, { signal: controller.signal });
  let waitTimer;
  try {
    await Promise.race([
      entered.promise,
      new Promise((_, reject) => { waitTimer = setTimeout(() => reject(new Error(`expected 2nd getTransactionStatus call, saw ${statusCalls} (${p.node.asked.join(', ')})`)), 5_000); }),
    ]);
    clearTimeout(waitTimer);
    controller.abort(reason);
    assert.ok(capturedSignal instanceof AbortSignal, 'getTransactionStatus received an AbortSignal');
    assert.equal(capturedSignal.aborted, true, 'abort reached the status read signal');
    const readsAtStatus = p.node.asked.length;
    await assert.rejects(pending, (error) => error === reason, 'aborted status read rejects with the abort reason');
    assert.equal(p.node.asked.length, readsAtStatus, 'no further node read follows the aborted status read');
    assert.deepEqual(await p.state(), { status: 'broadcast_reported', hash: p.signed.hash, verified: false, chainMode: null, lane: null, blocked: true });
    assert.deepEqual(p.node.sent, []);
  } finally {
    clearTimeout(waitTimer);
    pending.catch(() => {});
    release.resolve();
    await Promise.allSettled([pending]);
  }
});
