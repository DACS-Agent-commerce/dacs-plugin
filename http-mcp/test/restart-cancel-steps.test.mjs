// The cancel after a restart against the client's own steps, over real buyer sessions with an answering seller. An approved purchase
// is one the buyer approved: its Agreement stands on the chain by then, so the cancel refuses it, also when no payment was handed
// out. Of the cancel and the first step after `prepare`, exactly one wins, whichever comes first or while the step is on its way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { gateway, sellerComposition } from './helpers/seller-composition-world.mjs';

const { createRecoveryReaders, createRecoveryRows, recoverAtStartup } = await import('../src/sdk/purchase-recovery.mjs');
const { createRestartCancel } = await import('../src/sdk/restart-readback.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');

const NOTHING_SIGNED = /nothing was signed/i;
const currentBindingDigest = () => 'TEST-binding';

/** Prepares a purchase with its recovery row, as the enabled composition saves both. */
async function orderOf(world, buyer) {
  const { db, accounts } = world, order = await world.order(buyer);
  createRecoveryRows({ db }).create({ operationId: order.id, accountId: buyer.accountId, wallet: buyer.wallet.address, accounts, currentBindingDigest });
  return order;
}

/** Recovers the purchases as a restart does and returns the cancel after it, with the wallet journal of the order's buyer or `journal`. */
async function recovered(world) {
  const { db, accounts, ops } = world, held = new Map(), logger = { info() {}, warn() {} }, now = () => world.clock;
  await recoverAtStartup({ descriptor: { ...createRecoveryReaders({ db, accounts }), currentBindingDigest }, journal: null, db, held, logger, now });
  return ({ id, buyer }, journal = world.sessionOf(buyer).journal) => createRestartCancel({ db, ops, accounts, held, starts: null, journalOf: () => journal, currentBindingDigest, stopped: () => false, now })(
    { accountId: buyer.accountId, operationId: id, wallet: buyer.wallet.address });
}
const refusal = (reason) => ({ code, message }) => { assert.equal(code, 'recovery_held'); assert.match(message, reason); assert.doesNotMatch(message, NOTHING_SIGNED); return true; };
const settle = (promise) => promise.then((result) => ({ result }), (error) => ({ error }));

test('a purchase that the buyer approved refuses the cancel after a restart, whether its payment was handed out or not', async (t) => {
  const world = await sellerComposition(t), { db, facade } = world, buyers = [await world.buyer(), await world.buyer(), await world.buyer(), await world.buyer()];
  const [prepared, waiting, approved, handedOut] = await Promise.all(buyers.map((buyer) => orderOf(world, buyer)));
  await world.committed(waiting);
  // The approval is saved and its challenge claimed; the fee read of the handout then fails, so no wallet gets the payment.
  await world.committed(approved);
  const { wallet } = approved.buyer, { challengeId, message } = await facade.issueApprovalChallenge({ ...approved.args, address: wallet.address });
  world.atFees = () => { throw Object.assign(new Error('TEST no fee read'), { code: 'TEST' }); };
  try { await assert.rejects(facade.approve({ ...approved.args, challengeId, signature: wallet.signHex(message) })); } finally { world.atFees = null; }
  await world.handedOff(handedOut);
  assert.deepEqual([prepared, waiting, approved, handedOut].map((order) => [world.row(order).status, Boolean(world.coordinates.get(order.id))]),
    [['agreement_pending', false], ['awaiting_approval', false], ['approved', false], ['payment_handoff', true]]);

  const cancel = await recovered(world);
  for (const [order, reason] of [[waiting, /the purchase is at awaiting_approval/], [approved, /the purchase is at approved/], [handedOut, /the purchase is at payment_handoff/]]) {
    // The Agreement's record in the wallet journal alone refuses it, before its status is asked.
    const before = databaseRows(db), { journal } = world.sessionOf(order.buyer), entries = JSON.stringify(await journal.entries());
    await assert.rejects(cancel(order), refusal(/a wallet journal record exists for this purchase/));
    assert.deepEqual([databaseRows(db), JSON.stringify(await journal.entries())], [before, entries]);
    // Without that record, the saved status does.
    await assert.rejects(cancel(order, { withWalletLock: (_key, work) => work(), entries: async () => [] }), refusal(reason));
    assert.equal(databaseRows(db), before);
  }
  const { operation, message: said } = await cancel(prepared);
  assert.equal(operation.status, 'cancelled');
  assert.match(said, NOTHING_SIGNED);
});

test('the cancel and the first step of a purchase: exactly one wins', async (t) => {
  const world = await sellerComposition(t);
  const orders = [];
  for (let index = 0; index < 11; index += 1) orders.push(await orderOf(world, await world.buyer()));
  const [stepFirst, cancelFirst, onItsWay, ...sameMoment] = orders, cancel = await recovered(world);
  const step = (order) => world.begin('agreementBeginRequest', { ...order.args, address: order.buyer.wallet.address });
  const oneWon = async (order, stepped, cancelled) => {
    const { status, state: { protocol } } = world.row(order), events = world.ops.history(order.id).map(({ type }) => type);
    assert.equal(Boolean(stepped.result) !== Boolean(cancelled.result), true, `one of them wins: ${stepped.error?.message} ${cancelled.error?.message}`);
    if (cancelled.result) {
      assert.deepEqual([status, protocol.sessionBegin, events], ['cancelled', undefined, ['created', 'cancelled']]);
      assert.match(cancelled.result.message, NOTHING_SIGNED);
      assert.match(stepped.error.code, /^(invalid_state|not_found)$/);
    } else {
      assert.equal(status, 'agreement_pending');
      assert.ok(protocol.sessionBegin);
      refusal(/the purchase already holds|the saved history/)(cancelled.error);
    }
    return cancelled.result ? 'cancel' : 'step';
  };

  const stepped = await settle(step(stepFirst));
  assert.equal(await oneWon(stepFirst, stepped, await settle(cancel(stepFirst))), 'step');
  const cancelled = await settle(cancel(cancelFirst));
  assert.equal(await oneWon(cancelFirst, await settle(step(cancelFirst)), cancelled), 'cancel');

  // The client has read the open purchase and waits for the network fee, its last wait before it saves, while the cancel is saved.
  const gate = gateway();
  world.atFees = gate.take;
  const running = settle(step(onItsWay));
  let between;
  try {
    assert.equal(await Promise.race([gate.reached.then(() => 'waits'), running]), 'waits');
    between = await settle(cancel(onItsWay));
  } finally { world.atFees = null; gate.release(); }
  assert.equal(await oneWon(onItsWay, await running, between), 'cancel');

  for (const [index, order] of sameMoment.entries()) {
    const other = settle(step(order));
    for (let turn = 0; turn < index * 2; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    const [stepResult, cancelResult] = await Promise.all([other, settle(cancel(order))]);
    await oneWon(order, stepResult, cancelResult);
  }
});

// Why no plan can be written between the cancel's read of the wallet journal and the cancel itself.
test('the Agreement submission takes the lock the cancel takes, and reads the purchase again once it has it', async (t) => {
  const world = await sellerComposition(t), order = await orderOf(world, await world.buyer()), cancel = await recovered(world);
  let key;
  await assert.rejects(cancel(order, { async withWalletLock(asked) { key = asked; throw Object.assign(new Error('TEST'), { code: 'journal-busy' }); } }), refusal(/the wallet journal is unreadable or in use/));
  await world.agreed(order);
  const { journal } = world.sessionOf(order.buyer), other = openDurableWalletJournal({ path: journal.path, mode: 'open' });
  t.after(() => other.close());
  const plans = async () => JSON.stringify(await journal.entries()), before = await plans(), rows = databaseRows(world.db);
  world.forget();
  const submit = () => settle(world.facade.agreementSubmit(order.args));
  await other.withWalletLock(key, async () => assert.equal((await submit()).error?.code, 'journal-busy'));
  assert.deepEqual([await plans(), databaseRows(world.db)], [before, rows]);

  let waiting;
  await other.withWalletLock(key, async () => {
    waiting = submit();
    await delay(500);
    world.ops.transition(order.id, 'agreement_pending', 'cancelled', { data: { reason: 'TEST' } });
  });
  assert.equal((await waiting).error?.code, 'invalid_state');
  assert.equal(await plans(), before);
  assert.deepEqual(world.sends.filter(({ path }) => path !== '/.well-known/dacs-seller.json'), []);
});
