// The delivery of a paid purchase that a stop held back: when the seller is asked for it again, how often, and how long the purchase shows the
// stop. The shipped factory and server run; the node, the seller and the Directory are doubles, and the seller's connector is the client's own.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { createPaymentWorld, holdTime, PAYMENTS, secondsUntil } from '../helpers/start-payment-world.mjs';

const { HOST_STOPS, stoppedDelivery } = await import('../../src/purchase-store.mjs');
const { PAYMENT_SELLER_ANSWER_MS } = await import('../../src/runtime.mjs');
const world = await createPaymentWorld({ after, mock }), { node, seller } = world, stopFile = join(world.stateDir, 'STOP');
const id = await world.pay(0, { mode: 'hidden', leaves: true });
world.keep('open');

const STOPPED = { class: 'suspended', code: 'writes_stopped', cause: 'writes_stopped', retry: 'none', transportInvoked: null }, OPEN = { class: 'unknown', code: 'settled_verified', retry: 'none', transportInvoked: null };
const FINAL = { class: 'refused', code: 'buyer_operation_refused', retry: 'none', transportInvoked: true };
const PAID = { mark: 'done', released: true, settlements: 1, isWhole: true };
const DELIVERED = () => ({ status: 'settled', delivery: { status: 'delivered' }, evidenceAddress: null, evidenceHash: null });
const SILENT = null, REFUSED = () => ({ status: 'rejected', reason: 'payment_belongs_to_another_order' });
const PENDING = { status: 409, error: 'payment_pending', message: 'not yet' };

/** What the seller does with the question from now on: an answer, a signed refusal, or `SILENT` for a connection that drops without one. */
function sellerSays(what) {
  seller.answer(PAYMENTS, typeof what === 'function' ? what : null);
  seller.refuse(PAYMENTS, typeof what === 'function' ? null : what);
}
/** A start that proves the payment and meets a stop file at the first read of it. Nobody has asked the seller then. */
async function heldBack({ isRegistered = true } = {}) {
  rmSync(stopFile, { force: true });
  node.onRead = () => {};
  sellerSays(SILENT);
  world.restore('open');
  node.include();
  if (isRegistered) world.register([id]);
  else world.edit(db => db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.sessionBegin.approvalSnapshot.recoveryDigest', NULL) WHERE id = ?").run(id));
  const left = world.left();
  node.onRead = name => { if (name === 'getTransactionStatus') { writeFileSync(stopFile, ''); node.onRead = () => {}; } };
  assert.deepEqual(await start(), { outcome: STOPPED, stage: 'seller-committed', asked: 0 });
  rmSync(stopFile);
  return left;
}
/** Open the purchase part once more, run `work` with it, and answer what the purchase shows and how often the seller was asked meanwhile. */
async function start(work = async () => {}) {
  const before = seller.asked.length, opening = world.start(), { adapter } = await opening.get();
  await work(adapter);
  const { status, stage, outcome } = await adapter.status(id);
  assert.equal(status, 'settled_verified');
  await opening.close();
  return { outcome, stage, asked: seller.asked.length - before };
}
/** One payment in all: nothing more was signed, confirmed or sent, and the one amount is settled once. */
const assertPaidOnce = left => assert.deepEqual([world.left(), node.broadcasts, world.payment(id)], [left, 2, PAID]);

test('the client checks a seller delivery label again after a local stop until the buyer reads the delivery', async () => {
  const left = await heldBack();
  sellerSays(DELIVERED);
  assert.deepEqual(await start(), { outcome: OPEN, stage: 'native-payment-evidence-held', asked: 1 });
  assertPaidOnce(left);
  const { readers, close } = await opened(), { state: { protocol } } = readers.operation(id);
  assert.deepEqual([protocol.sellerSuspension, protocol.nativeEvidence.sellerStatus, protocol.nativeEvidence.delivery], [undefined, 'settled', 'delivered'], 'the answer of the seller is saved');
  assert.equal(protocol.delivery, null);
  await close();
  const attempts = protocol.attempts.length;
  world.advance(15_000);
  assert.deepEqual(await start(adapter => adapter.buy(world.requests[0])), { outcome: OPEN, stage: 'native-payment-evidence-held', asked: 0 });
  const saved = world.edit(db => JSON.parse(db.prepare('SELECT state FROM operations WHERE id = ?').get(id).state).protocol);
  assert.equal(saved.attempts.length, attempts + 1, 'one client recheck can reuse the signed answer');
  assertPaidOnce(left);
  assert.deepEqual(seller.asked, [PAYMENTS]);
});
async function opened() { const opening = world.start(); return { ...await opening.get(), close: () => opening.close() }; }

test('the purchase shows the stop until an answer of the seller is saved, and each start and each repeat asks once more until then, with the same request', async () => {
  const left = await heldBack(), silent = { outcome: STOPPED, stage: 'payment-observed' };
  assert.deepEqual(await start(), { ...silent, asked: 1 });
  assertPaidOnce(left);
  assert.deepEqual(await start(), { ...silent, asked: 0 });
  world.advance(15_000);
  assert.deepEqual(await start(adapter => { world.advance(15_000); return adapter.buy(world.requests[0]); }), { ...silent, asked: 2 }, 'a start, and a repeat in a call of its own');
  sellerSays(DELIVERED);
  world.advance(15_000);
  assert.deepEqual(await start(), { outcome: OPEN, stage: 'native-payment-evidence-held', asked: 1 });
  assertPaidOnce(left);
  assert.deepEqual(seller.sent, Array(4).fill(seller.sent[0]));
});

test('a stop while a repeat reads the payment: the next repeat in the same process asks for the delivery, and the one after it asks no more', async () => {
  node.onRead = () => {};
  sellerSays(SILENT);
  world.restore('open');
  world.register([id]);
  const left = world.left(), { adapter, close } = await opened(), repeat = async () => { const { status, stage, outcome } = await adapter.buy(world.requests[0]); return [status, stage, outcome, seller.asked.length]; };
  node.include();
  node.onRead = name => { if (name === 'getTransactionStatus') { writeFileSync(stopFile, ''); node.onRead = () => {}; } };
  // The stop refuses the rest of this call. The proven payment is saved.
  await assert.rejects(repeat(), { code: 'writes_stopped' });
  assert.deepEqual([(await adapter.status(id)).outcome, seller.asked], [STOPPED, []]);
  rmSync(stopFile);
  sellerSays(DELIVERED);
  for (let round = 1; round <= 2; round++) assert.deepEqual(await repeat(), ['settled_verified', 'native-payment-evidence-held', OPEN, 1], round);
  await close();
  assertPaidOnce(left);
});

test('a pending payment answer leaves the paid delivery open across a restart', async () => {
  const left = await heldBack();
  sellerSays(PENDING);
  assert.deepEqual(await start(), { outcome: OPEN, stage: 'payment-observed', asked: 1 });
  world.advance(14_999);
  assert.deepEqual(await start(adapter => adapter.buy(world.requests[0])), { outcome: OPEN, stage: 'payment-observed', asked: 0 });
  assertPaidOnce(left);
});

test('a signed rejection ends the suspension and delivery checks', async () => {
  const left = await heldBack();
  sellerSays(REFUSED);
  assert.deepEqual(await start(), { outcome: FINAL, stage: 'native-payment-evidence-held', asked: 1 });
  sellerSays(DELIVERED);
  world.advance(15_000);
  assert.deepEqual(await start(adapter => adapter.buy(world.requests[0])), { outcome: FINAL, stage: 'native-payment-evidence-held', asked: 0 });
  assertPaidOnce(left);
});

test('a further stop asks nothing and keeps the mark, before the start and while it reads', async () => {
  const left = await heldBack();
  writeFileSync(stopFile, '');
  await assert.rejects(world.start().get(), { code: 'writes_stopped' });
  assert.deepEqual(seller.asked, []);
  rmSync(stopFile);
  assert.deepEqual(await start(), { outcome: STOPPED, stage: 'payment-observed', asked: 1 });
  let reads = 0;
  node.onRead = () => { reads++; };
  world.advance(15_000);
  const { close } = await opened(), all = reads;
  await close();
  // A stop at any read of the opening: the seller is asked at most once, and the purchase shows the stop.
  for (const at of [1, Math.ceil(all / 2), all]) {
    let read = 0;
    node.onRead = () => { if (++read === at) writeFileSync(stopFile, ''); };
    world.advance(15_000);
    const before = seller.asked.length, opening = world.start();
    await opening.get().catch(error => assert.equal(error.code, 'writes_stopped'));
    await opening.close();
    node.onRead = () => {};
    rmSync(stopFile);
    assert.ok(seller.asked.length - before <= 1, `read ${at} of ${all}`);
    const edited = world.edit(db => JSON.parse(db.prepare('SELECT state FROM operations WHERE id = ?').get(id).state).protocol);
    assert.equal(edited.stage, 'payment-observed');
  }
  sellerSays(DELIVERED);
  world.advance(15_000);
  assert.deepEqual(await start(), { outcome: OPEN, stage: 'native-payment-evidence-held', asked: 1 });
  assertPaidOnce(left);
});

const [{ listingId, version, seller: party }] = world.requests;
for (const [form, args] of [['repeats the purchase', { listingId, version, seller: party }], ['continues it by its ID', { purchaseId: id }]]) {
  test(`one purchase call that opens the purchase part and ${form} asks the seller once, and a later call asks once more`, async () => {
    const left = await heldBack(), server = await world.server();
    for (const asked of [1, 2]) {
      const { isError, structuredContent: view } = await server.call('dacs_buy', args);
      assert.deepEqual([isError ?? false, view.purchaseId, view.status, view.outcome, seller.asked.length], [false, id, 'settled_verified', STOPPED, asked]);
      assert.deepEqual((await server.call('dacs_purchase_status', { purchaseId: id })).structuredContent.outcome, STOPPED, 'also before a purchase part is open');
      assert.equal(seller.asked.length, asked, 'reading the status asks nobody');
      world.advance(15_000);
    }
    sellerSays(DELIVERED);
    assert.deepEqual((await server.call('dacs_buy', args)).structuredContent.outcome, OPEN);
    assert.equal(seller.asked.length, 3);
    await server.close();
    assertPaidOnce(left);
  });
}

test('a purchase call by the ID that opens the purchase part shows what this opening saved: the delivery, or the refusal of the seller', async () => {
  for (const [says, stage] of [[DELIVERED, 'native-payment-evidence-held'], [REFUSED, 'native-payment-evidence-held']]) {
    const left = await heldBack(), server = await world.server();
    sellerSays(says);
    const { structuredContent: view } = await server.call('dacs_buy', { purchaseId: id });
    assert.deepEqual([view.status, view.stage, view.outcome, seller.asked], ['settled_verified', stage, says === REFUSED ? FINAL : OPEN, [PAYMENTS]]);
    if (says === REFUSED) assert.match(view.message, /seller will not deliver this order.*Contact the seller.*Do not pay again/);
    await server.close();
    assertPaidOnce(left);
  }
});

test('a seller that never answers holds the start up only as long as the one limit for all payment reads', async t => {
  const left = await heldBack();
  seller.mode = 'silent';
  holdTime(t);
  const opening = world.start(), { seconds, answer } = await secondsUntil(t, world, opening.get());
  assert.equal(answer.code, null);
  // One question to the seller, with the time that it has to answer, and three seconds for the rest of the start.
  assert.ok(seconds <= PAYMENT_SELLER_ANSWER_MS / 1_000 + 3, `${seconds} s`);
  assert.deepEqual([(await answer.value.adapter.status(id)).outcome, seller.asked.length], [STOPPED, 1]);
  await secondsUntil(t, world, opening.close());
  assertPaidOnce(left);
});

test('without a saved recovery digest the client asks nobody, and the purchase keeps the mark', async () => {
  const left = await heldBack({ isRegistered: false });
  for (let round = 1; round <= 2; round++) assert.deepEqual(await start(), { outcome: STOPPED, stage: 'payment-observed', asked: 0 });
  assertPaidOnce(left);
});

test('only a stop of this computer on a paid purchase without an answer is such a mark', () => {
  const operationOf = (protocol, status = 'settled_verified') => ({ status, state: { protocol: { stage: 'payment-observed', ...protocol } } });
  const unread = () => assert.fail('the history is not needed'), suspended = cause => ({ type: 'seller_suspended', data: { cause } }), resumed = { type: 'seller_resumed', data: { id: 'TEST' } };
  const refusal = { TEST: { route: PAYMENTS, refusal: { code: 'payment_pending' } } };
  assert.deepEqual(HOST_STOPS, ['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']);
  for (const cause of HOST_STOPS) for (const stage of ['seller-committed', 'payment-observed']) {
    assert.deepEqual(stoppedDelivery(operationOf({ stage, sellerSuspension: { id: 'TEST', cause } }), unread), { id: 'TEST', cause });
    assert.deepEqual(stoppedDelivery(operationOf({ stage }), () => [suspended('seller_stopped'), resumed, suspended(cause), resumed]), { id: null, cause });
  }
  const stopped = () => [suspended('writes_stopped'), resumed];
  for (const [name, operation, readHistory] of [
    ['the seller stopped', operationOf({ sellerSuspension: { id: 'TEST', cause: 'seller_stopped' } }), unread],
    ['the seller stopped later', operationOf({}), () => [...stopped(), suspended('seller_stopped'), resumed]],
    ['a saved refusal', operationOf({ delegatedCommandHandoffs: refusal }), unread],
    ['a saved result', operationOf({ stage: 'native-payment-evidence-held' }), unread],
    ['no proven payment', operationOf({ sellerSuspension: { id: 'TEST', cause: 'writes_stopped' } }, 'broadcast_reported'), unread],
    ['an open Start', operationOf({ stage: 'identity', sellerSuspension: { id: 'TEST', cause: 'writes_stopped' } }, 'agreement_pending'), unread],
    ['no stop at all', operationOf({}), () => []], ['an unreadable history', operationOf({}), () => null], ['no purchase', null, unread],
  ]) assert.equal(stoppedDelivery(operation, readHistory), null, name);
  assert.deepEqual(stoppedDelivery(operationOf({ delegatedCommandHandoffs: refusal, sellerSuspension: { id: 'TEST', cause: 'writes_stopped' } }), unread), { id: 'TEST', cause: 'writes_stopped' }, 'the client drops its mark first');
});
