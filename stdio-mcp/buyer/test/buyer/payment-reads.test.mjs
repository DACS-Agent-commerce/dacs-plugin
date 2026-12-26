// The time limit that all open payments share when they are read again, over the real reconciliation and a node that never answers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createReconciliation, createSettlementEvidence } from '../../src/reconcile.mjs';
import { createPaymentReads, endsWithPaymentRead, PAYMENT_READS_MS, PAYMENT_SELLER_ANSWER_MS } from '../../src/runtime.mjs';
import { silentNode } from '../helpers/silent-servers.mjs';

const IDS = ['one', 'two', 'three'], OWNER = {}, LATER_OWNER = {};
const lasts = async work => { const start = performance.now(); await work(); return performance.now() - start; };

/** The reconciliation of three payments that were claimed and have no result. `read` is what the client does for one of them. */
function openPayments({ read, paymentReads, stopped }) {
  const asked = [], none = () => {}, issued = { '2:payment': { writeState: 'issued' } };
  const journal = { isLive: () => true, liveView: none, archivedApproval: none, releaseIssuedPayment: none, approvalView: () => ({ approvals: {}, useIntents: Object.fromEntries(IDS.map(id => [id, issued])) }) };
  const ledger = { keyedAll: () => [], release: none }, lane = { settleStage: none, reconcileAtOpen: none, coverage: none };
  const readers = { operation: id => ({ id, status: 'broadcast_reported' }), history: () => [], withEffectHistory: none, passiveVerification: none };
  const service = { async protocolRecheck({ operationId }) { asked.push(operationId); await read(); } };
  const reconciliation = createReconciliation({ journal, ledger, lane, readers, settlementEvidence: createSettlementEvidence({ readers, journal, ledger }), service, tokenOf: () => 'token', stopped, paymentReads });
  return { asked, reconciliation };
}

test('all open payments together have one time limit, and no request goes on after it', async t => {
  const node = await silentNode(t), fetchNode = endsWithPaymentRead(globalThis.fetch), closing = new AbortController();
  const failures = [], read = () => fetchNode(`http://127.0.0.1:${node.port}/`, { method: 'POST', body: '{}' }).catch(error => { failures.push(error.name); throw error; });
  const paymentReads = createPaymentReads(closing.signal, 500), { asked, reconciliation } = openPayments({ read, paymentReads });
  const took = await lasts(() => reconciliation.recheckPayments(OWNER));
  assert.ok(took >= 450 && took < 1_500, `three payments took ${took} ms together`);
  assert.deepEqual([asked, failures], [['one'], ['AbortError']], 'the first request was ended, and no other payment was begun');
  await node.ended();
  assert.equal(node.count(), 1);
  await assert.rejects(paymentReads.read(() => assert.fail('the time of this owner is over'), OWNER), { name: 'AbortError' });

  assert.equal(await paymentReads.read(() => 'read', LATER_OWNER), 'read', 'a later owner without a limit of its own is not held to this one');
  await reconciliation.recheckPayments(LATER_OWNER);
  assert.deepEqual(asked, ['one', 'one'], 'the next opening or repeat reads again, with a time limit of its own');
});

test('once the time limit has ended a read, no later read of that owner begins', async () => {
  const waits = endsWithPaymentRead((_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
  for (let round = 0; round < 20; round += 1) {
    const paymentReads = createPaymentReads(new AbortController().signal, 3.9);
    paymentReads.startRound(OWNER);
    await assert.rejects(paymentReads.read(() => waits('http://node.invalid/'), OWNER), { name: 'AbortError' });
    await assert.rejects(paymentReads.read(() => assert.fail('the time of this owner is over'), OWNER), { name: 'AbortError' });
  }
});

test('a stop during one read leaves the later payments unread, and the next opening after it reads them', async () => {
  let isStopped = false;
  const { asked, reconciliation } = openPayments({ read: () => { isStopped = true; }, stopped: () => isStopped, paymentReads: createPaymentReads(new AbortController().signal) });
  await reconciliation.recheckPayments(OWNER);
  await reconciliation.recheckPayments(OWNER, 'two');
  assert.deepEqual(asked, ['one']);
  isStopped = false;
  await reconciliation.recheckPayments(LATER_OWNER, 'two');
  assert.deepEqual(asked, ['one', 'two']);
});

test('a close ends the request that is open and begins no other one', async t => {
  const node = await silentNode(t), fetchNode = endsWithPaymentRead(globalThis.fetch), closing = new AbortController();
  const { asked, reconciliation } = openPayments({ read: () => fetchNode(`http://127.0.0.1:${node.port}/`), paymentReads: createPaymentReads(closing.signal, 30_000) });
  const reading = reconciliation.recheckPayments(OWNER);
  await node.asked(1);
  const took = await lasts(() => { closing.abort(); return reading; });
  assert.ok(took < 1_000, `the close waited ${took} ms`);
  await node.ended();
  assert.deepEqual([asked, node.count()], [['one'], 1]);
});

test('a request outside such a read keeps its own time limit, and one inside keeps it too', async t => {
  const node = await silentNode(t), fetchNode = endsWithPaymentRead(globalThis.fetch), closing = new AbortController(), paymentReads = createPaymentReads(closing.signal);
  const ask = signal => fetchNode(`http://127.0.0.1:${node.port}/`, { signal }), own = new AbortController(), outside = ask(own.signal);
  await node.asked(1);
  closing.abort();
  assert.equal(await Promise.race([outside.catch(() => 'ended'), new Promise(resolve => { setTimeout(resolve, 100, 'still open'); })]), 'still open');
  own.abort(Error('its own limit'));
  await assert.rejects(outside, /its own limit/);
  await assert.rejects(paymentReads.read(() => assert.fail('nothing is read after a close')), { code: 'purchase_composition_closed' });
  await assert.rejects(createPaymentReads(new AbortController().signal).read(() => ask(AbortSignal.abort(Error('its own limit')))), /its own limit/);
});

test('the reads of the node and one answer of a seller fit into a minute, and the seller\'s part into the time of a close', () => {
  assert.ok(PAYMENT_READS_MS + PAYMENT_SELLER_ANSWER_MS <= 58_000);
  assert.ok(PAYMENT_SELLER_ANSWER_MS >= 1_000 && PAYMENT_SELLER_ANSWER_MS === 16_000);
});

test('the guide names the same time limits', () => {
  const guide = readFileSync(new URL('../../../BUYER.md', import.meta.url), 'utf8');
  for (const part of [`have ${PAYMENT_READS_MS / 1_000} seconds for the node together`, `The seller has ${PAYMENT_SELLER_ANSWER_MS / 1_000} seconds to answer`, `ends within its ${PAYMENT_SELLER_ANSWER_MS / 1_000} seconds`]) assert.ok(guide.includes(part), part);
});
