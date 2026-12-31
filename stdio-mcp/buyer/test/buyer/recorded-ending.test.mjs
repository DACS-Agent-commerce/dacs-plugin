// Recorded orders before the payment claim. Only the purchase service saves an ending.
import assert from 'node:assert/strict';
import test from 'node:test';
import { beforeClaim, issuance, snapshot } from '../helpers/issuance-client.mjs';
import { createPayWorld, DAY, openFromTemplate, START } from '../helpers/pay-world.mjs';
import { createOpenTemplate, openOf } from '../helpers/open-approvals.mjs';

let template;
const late = START + 31 * 60_000;
async function open(t, options = {}) {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createOpenTemplate()), { startAt: late, allowAnchorHold: false, ...options });
  const { id, operation } = anchored, answer = snapshot(operation), calls = [];
  issuance.read = async request => { calls.push(request); return answer; };
  return { world, anchored, id, answer, calls, resume: () => world.buyer.resume({ purchaseId: id }) };
}
const approvals = (world, id) => world.journal.withLock(async owner => openOf(world.journal.approvalView(owner).approvals[id]));
const standing = async (world, id) => [await world.saved(id), world.readers.history(id), world.effects()];

test('the client saves the expiry of a recorded order and its unbound reservation keeps its day', async t => {
  const { world, id, calls, resume } = await open(t);
  const before = await world.saved(id), effects = world.effects();
  const view = await resume();
  assert.deepEqual(calls, [{ protocol: world.options.protocol, accountId: world.accountId, operationId: id }]);
  assert.equal(world.count('service.cancel'), 1);
  assert.equal(world.readers.operation(id).status, 'expired');
  assert.equal(view.status, 'order_recorded_never_paid');
  assert.match(view.message, /recorded but never paid/);
  assert.match(view.message, /fee for recording the order/);
  assert.match(view.message, /payment.*counts.*day/i);
  assert.doesNotMatch(view.message, /nothing was sent|order record was not sent/i);
  assert.deepEqual(await approvals(world, id), []);
  assert.deepEqual((await world.saved(id)).debits, before.debits);
  assert.deepEqual(world.effects(), effects);
  await world.payDriverPorts.gates.beforeNew();
  const ended = await standing(world, id);
  assert.deepEqual(await resume(), view);
  assert.deepEqual(await standing(world, id), ended);
  assert.deepEqual([calls.length, world.count('service.cancel')], [1, 1]);
});

test('a later day keeps the original debits and a purchase before its deadline stays open', async t => {
  const { world, id, calls, resume } = await open(t, { startAt: START + 60_000 });
  const before = await world.saved(id);
  await resume();
  assert.deepEqual([calls.length, world.count('service.cancel')], [0, 0]);
  world.advance(DAY);
  const view = await resume();
  assert.equal(view.status, 'order_recorded_never_paid');
  assert.deepEqual((await world.saved(id)).debits, before.debits);
  assert.match(view.message, /day .*reserved/i);
});

test('a decline before the payment handoff reads issuance before asking the client to cancel', async t => {
  const { world, anchored, id, calls } = await open(t, { startAt: START, allowAnchorHold: true, answer: () => 'deny' });
  const order = [];
  issuance.read = request => { calls.push(request); order.push('read'); return snapshot(anchored.operation); };
  world.on('service.cancel', run => { order.push('cancel'); return run(); });
  const { value } = await world.pay(anchored);
  assert.deepEqual(order, ['read', 'cancel']);
  assert.equal(value.status, 'order_recorded_never_paid');
  assert.equal(world.readers.operation(id).status, 'cancelled');
  assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
});

test('only an on-chain order with a conclusive payment answer goes to cancel', async t => {
  const { world, id, answer, resume } = await open(t);
  const before = await standing(world, id), { agreementCreate, payment } = answer;
  const answers = [
    ...['unknown', 'signed-held', 'other'].map(status => ({ agreementCreate, payment: { status } })),
    { agreementCreate, payment: { ...agreementCreate } },
    ...['never-issued', 'proven-unsent', 'unknown', 'signed-held'].map(status => ({ agreementCreate: { status }, payment })),
    null, {}, { agreementCreate }, { payment }, { ...answer, other: true },
    { agreementCreate, payment: { ...payment, txHash: agreementCreate.txHash } },
    ...[{ nonce: -1 }, { nonce: agreementCreate.nonce + 1 }, { txHash: 'a'.repeat(64) }, { receiptPending: true }]
      .map(change => ({ agreementCreate: { ...agreementCreate, ...change }, payment })),
  ];
  for (const result of answers) {
    let called = false;
    issuance.read = () => { called = true; if (!result) throw new TypeError('passive_protocol_invalid'); return result; };
    const view = await resume();
    assert.equal(called, true);
    assert.equal(view.outcome.class, 'unknown');
    assert.equal(view.message, 'This call paid nothing. The purchase could not be ended yet. To try again, call dacs_buy with this purchase ID.');
    assert.equal(world.count('service.cancel'), 0);
    assert.deepEqual(await standing(world, id), before);
  }
});

test('a snapshot and a cancel response leave the order open until the saved ending is readable', async t => {
  const { world, id, resume } = await open(t);
  const before = await standing(world, id);
  world.on('service.cancel', () => ({ cancelled: true, operation: { ...world.readers.operation(id), status: 'cancelled' } }));
  assert.equal((await resume()).outcome.class, 'unknown');
  assert.equal(world.count('service.cancel'), 1);
  assert.deepEqual(await standing(world, id), before);
  world.on('service.cancel');
  world.on('readers.history', run => world.readers.operation(id).status === 'expired' ? run().slice(0, -1) : run());
  const pending = await resume();
  assert.equal(pending.outcome.class, 'unknown');
  assert.equal(pending.message, 'This call paid nothing. The purchase could not be ended yet. To try again, call dacs_buy with this purchase ID.');
  assert.deepEqual(await world.saved(id), before[0]);
  world.on('readers.history');
  assert.equal((await resume()).status, 'order_recorded_never_paid');
  assert.deepEqual(await approvals(world, id), []);
});

test('a stop or a payment claim during the read keeps the reservation', async t => {
  const { world, id, answer, resume } = await open(t);
  const before = await standing(world, id);
  for (const stop of [true, false]) {
    let called = false;
    issuance.read = () => {
      called = true;
      if (stop) world.stop('stop');
      else world.on('journal.approvalView', run => {
        const view = structuredClone(run());
        view.useIntents[id]['2:payment'] = { writeState: 'issued' };
        return view;
      });
      return answer;
    };
    const result = await resume();
    if (stop) {
      assert.equal(result.outcome.code, 'writes_stopped');
      assert.match(result.message, /stop/i);
    }
    world.stop(null);
    world.on('journal.approvalView');
    assert.equal(called, true);
    assert.equal(world.count('service.cancel'), 0);
    assert.deepEqual(await standing(world, id), before);
  }
});

test('a bound unclaimed payment is revoked once on the saved cancellation, including after a restart', async t => {
  const { world, id, anchored } = await open(t, { startAt: START, allowAnchorHold: true });
  await beforeClaim(world, anchored);
  const before = await world.saved(id);
  assert.equal(before.slots['2:payment'].writeState, 'approved');
  assert.equal(world.readers.operation(id).status, 'payment_handoff');
  await world.close();
  const restarted = await createPayWorld(t, { home: world.home, startAt: late });
  const effects = restarted.effects();
  issuance.read = () => snapshot(anchored.operation, 'proven-unsent');
  const view = await restarted.buyer.resume({ purchaseId: id });
  assert.equal(view.status, 'order_recorded_never_paid');
  assert.match(view.message, /payment.*free again/i);
  const after = await restarted.saved(id);
  assert.deepEqual(after.held, ['anchor']);
  assert.deepEqual(after.debits.find(row => row.stage === 'anchor'), before.debits.find(row => row.stage === 'anchor'));
  assert.equal(after.entry.payment, 'failed');
  assert.equal(after.debits.find(row => row.stage === 'payment').settlements.length, 1);
  await restarted.payDriverPorts.gates.beforeNew();
  assert.deepEqual(await restarted.buyer.resume({ purchaseId: id }), view);
  assert.deepEqual(await restarted.saved(id), after);
  assert.deepEqual(restarted.effects(), effects);
});

test('after declining a bound payment a repeat can finish the end without another payment page', async t => {
  const { world, anchored, id, answer, resume } = await open(t, {
    startAt: START, allowAnchorHold: true, answer: page => page.kind === 'payment' ? 'deny' : 'approve',
  });
  issuance.read = () => snapshot(anchored.operation, 'unknown');
  const first = await world.pay(anchored);
  assert.equal(first.value.outcome.class, 'unknown');
  assert.equal(world.count('service.cancel'), 0);
  const before = await standing(world, id);
  assert.equal((await resume()).outcome.class, 'unknown');
  assert.deepEqual(await standing(world, id), before);
  issuance.read = () => answer;
  const ended = await resume();
  assert.equal(ended.status, 'order_recorded_never_paid');
  assert.equal(world.count('service.cancel'), 1);
  assert.deepEqual(world.effects(), before[2]);
  assert.deepEqual((await world.saved(id)).held, ['anchor']);
});

test('only the hold on the recorded order can accompany an ending', async t => {
  const { world, id, calls, resume } = await open(t);
  const before = await standing(world, id);
  world.on('reconciliation.requireReconciled', () => {
    throw Object.assign(new Error('purchase_reconciliation_incomplete'), { code: 'purchase_reconciliation_incomplete', step: 'run-incomplete' });
  });
  assert.equal((await resume()).outcome.class, 'unknown');
  assert.deepEqual([calls.length, world.count('service.cancel')], [0, 0]);
  assert.deepEqual(await standing(world, id), before);
});

test('a different saved history after the read needs its own decision', async t => {
  const { world, id, answer, resume } = await open(t);
  const before = await standing(world, id);
  issuance.read = () => {
    world.on('readers.history', run => {
      const history = run();
      return [...history, { seq: history.length + 1, type: 'reported_hash_replaced' }];
    });
    return answer;
  };
  const view = await resume();
  world.on('readers.history');
  assert.equal(view.outcome.class, 'unknown');
  assert.equal(world.count('service.cancel'), 0);
  assert.deepEqual(await standing(world, id), before);
});

test('a cancelled payment on a later day settles only the original payment debit', async t => {
  const { world, id, anchored, resume } = await open(t, { startAt: START, allowAnchorHold: true });
  await beforeClaim(world, anchored);
  const before = await world.saved(id);
  world.advance(DAY);
  const view = await resume(), after = await world.saved(id);
  assert.equal(view.status, 'order_recorded_never_paid');
  assert.deepEqual(after.held, ['anchor']);
  assert.deepEqual(after.debits.map(({ key, day }) => [key, day]), before.debits.map(({ key, day }) => [key, day]));
  assert.deepEqual(after.debits.find(row => row.stage === 'anchor'), before.debits.find(row => row.stage === 'anchor'));
  assert.match(view.message, /payment.*free again.*day .*reserved/i);
});

test('A repeated Listing checks issuance and the saved ending before describing the payment', async t => {
  const { world, id, answer, calls } = await open(t);
  const before = await world.saved(id), effects = world.effects();
  answer.payment.status = 'unknown';
  await world.buyer.buy(world.requestOf());
  assert.deepEqual([calls.length, world.count('service.cancel'), world.readers.operation(id).status], [1, 0, 'awaiting_approval']);
  assert.deepEqual((await world.saved(id)).debits, before.debits);
  answer.payment.status = 'never-issued';
  const ended = await world.buyer.buy(world.requestOf());
  assert.equal(ended.status, 'order_recorded_never_paid');
  assert.equal(ended.message, (await world.buyer.status(id)).message);
  assert.ok(ended.message.endsWith('The order fee counts toward the daily limit for the day it was reserved. The amount reserved for payment still counts toward the limit for the day it was reserved.'));
  assert.deepEqual([calls.length, world.count('service.cancel'), world.readers.operation(id).status], [2, 1, 'expired']);
  assert.deepEqual((await world.saved(id)).debits, before.debits);
  assert.deepEqual(world.effects(), effects);
});

test('Status describes the recorded ending from the same saved evidence as continuation', async t => {
  const { world, id, resume } = await open(t);
  const view = await resume(), before = await standing(world, id);
  assert.equal((await world.buyer.status(id)).message, view.message);
  assert.deepEqual(await standing(world, id), before);
});

test('Closing approvals uses the same terms immediately before and after cancellation', async t => {
  const { world, id, resume } = await open(t);
  const before = await world.saved(id);
  world.on('service.cancel', async run => {
    try { return await run(); } finally {
      world.on('readers.operation', read => ({ ...read(), termsHash: 'b'.repeat(64) }));
    }
  });
  const result = await resume();
  assert.equal(world.count('service.cancel'), 1);
  assert.equal(result.outcome.class, 'unknown');
  assert.deepEqual((await world.saved(id)).debits, before.debits);
  assert.deepEqual(await approvals(world, id), ['1', 'R']);
});
