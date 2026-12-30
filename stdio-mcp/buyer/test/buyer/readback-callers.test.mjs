import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createAnchoredTemplate, openFromTemplate} from '../helpers/pay-world.mjs';

const {createPaymentReads, endsWithPaymentRead, PAYMENT_READS_MS} = await import('../../src/runtime.mjs');
const {createPayDriver} = await import('../../src/engine-pay.mjs');
const {createStartResume} = await import('../../src/start-resume.mjs');
const {createColdStatus} = await import('../../src/cold-status.mjs');
const {HELD_HANDOFF_TEXT, HELD_HANDOFF_UNREADABLE_TEXT, KEPT, nameKept} = await import('../../src/outcomes.mjs');
const {HELD_HANDOFF_LABEL, HELD_HANDOFF_UNREADABLE_LABEL} = await import('../../src/page.mjs');
const {startOwnTexts} = await import('../../src/buyer-adapter.mjs');
const {projectSellerOutput} = await import('../../src/seller-output.mjs');

/** The answer about a cancelled handoff whose journal gives no usable copy: nothing in it says what was paid or stays reserved. */
function isUnreadable(view) {
  assert.deepEqual([view.status, view.outcome.class, view.outcome.code, view.message, view.labels.status],
    ['cancelled', 'unknown', 'cancelled', HELD_HANDOFF_UNREADABLE_TEXT, HELD_HANDOFF_UNREADABLE_LABEL]);
  assert.notEqual(view.labels.status, HELD_HANDOFF_LABEL);
  assert.match(view.message, /cannot be read right now/);
  assert.doesNotMatch(view.message, /The amount stays reserved|not signed or sent|No payment was signed or sent/);
}

let template;
async function order(t, {stopAfterRead = false} = {}) {
  template ??= await createAnchoredTemplate(t);
  const closed = [], starts = [], runs = [], limit = createPaymentReads(new AbortController().signal, 1_000);
  const node = endsWithPaymentRead((owner, {signal}) => new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), 4_000);
    signal.addEventListener('abort', () => { clearTimeout(timer); closed.push(owner); resolve(null); }, {once: true});
  }));
  const paymentReads = {
    startRound(owner) { starts.push(owner); limit.startRound(owner); },
    read(_verify, owner) { return limit.read(() => node(owner, {signal: new AbortController().signal}), owner); },
  };
  const {world: w, anchored} = await openFromTemplate(t, template, {paymentReads});
  const purchaseId = anchored.id, resume = () => w.payDriver.resume({purchaseId});
  w.on('reconciliation.run', async (run, owner, scope) => {
    runs.push({owner, scope, start: performance.now()});
    const result = await run();
    if (stopAfterRead) w.stop('kill');
    return result;
  });
  async function check(work, count = 1) {
    const first = runs.length, prior = starts.length;
    await work();
    await w.journal.withLock(owner => assert.ok(w.journal.isLive(owner)));
    assert.equal(runs.length - first, count);
    const {owner, start} = runs[first];
    assert.ok(performance.now() - start < PAYMENT_READS_MS);
    assert.deepEqual(starts.slice(prior), [owner]);
    assert.ok(runs.slice(first).every(row => row.owner === owner && row.scope.purchaseId === purchaseId));
    assert.equal(closed.filter(seen => seen === owner).length, 1);
    assert.equal(w.journal.isLive(owner), false);
    assert.ok((await w.saved(purchaseId)).held.includes('anchor'));
  }
  return {w, anchored, purchaseId, check, resume};
}

test('continuing an unpaid order, completing a move and finishing an ending each limit a slow node', async t => {
  const {w, purchaseId, check, resume} = await order(t);
  const ports = w.payDriverPorts;
  const driver = overrides => createPayDriver({...ports, resuming: {...ports.resuming, isCreator: () => false, ...overrides}});
  await check(() => driver({}).resume({purchaseId}));
  let moved = 0;
  await check(() => driver({hasOpenMove: () => true, finishMove: () => { moved++; }}).resume({purchaseId}));
  assert.equal(moved, 1);
  await w.service.cancel({accountId: w.accountId, operationId: purchaseId});
  assert.equal(w.readers.operation(purchaseId).status, 'cancelled');
  await check(resume);
  assert.equal(w.effects().broadcasts, 0);
});

test('the adapter limits the order read after payment cleanup', async t => {
  const {w, anchored, check} = await order(t);
  w.on('wallet.preparePaidWrite', () => { throw new Error('preview unavailable'); });
  await check(() => w.pay(anchored));
  assert.equal(w.readers.operation(anchored.id).status, 'cancelled');
  assert.equal(w.effects().broadcasts, 0);
});

test('ending a payment after its handoff limits the order read', async t => {
  const {w, anchored, check} = await order(t);
  w.on('service.approve', async run => { await run(); throw new Error('handoff interrupted'); });
  let answer;
  await check(async () => { answer = await w.pay(anchored); });
  assert.ok(w.history(anchored.id).includes('payment_handoff'));
  const saved = await w.saved(anchored.id);
  assert.ok(!saved.reservations.find(row => row.stage === 'payment').binding);
  assert.deepEqual(saved.debits.find(row => row.stage === 'payment').settlements, []);
  for (const view of [answer.value, await w.buyer.resume({purchaseId: anchored.id}), await w.buyer.status(anchored.id)]) {
    assert.deepEqual([view.status, view.outcome.class, view.outcome.code, view.message], ['cancelled', 'unknown', 'cancelled', HELD_HANDOFF_TEXT]);
    assert.ok(!view.message.includes(KEPT), view.message);
  }
  assert.equal(answer.value.outcome.cause, 'buyer_operation_refused');
  const cold = await createColdStatus({keystorePath: w.keystorePath, chainRpcUrl: 'https://node.example.com'}, () => null)(anchored.id);
  assert.deepEqual([cold.status, cold.outcome.class, cold.outcome.code, cold.message, cold.verified], ['cancelled', 'unknown', 'cancelled', HELD_HANDOFF_TEXT, false]);
  assert.equal(w.readers.operation(anchored.id).status, 'cancelled');
  assert.equal(w.effects().broadcasts, 0);
});

test('ending an unbound handoff keeps the held-handoff answer when reconciliation throws after cancel', async t => {
  const {w, anchored} = await order(t);
  w.on('lane.bindReservedWrite', (run, owner, req) => {
    if (req.stage === 'payment') throw Object.assign(new Error('unbound'), {code: 'purchase_reservation_invalid'});
    return run();
  });
  let failRun = true;
  w.on('reconciliation.run', async run => {
    if (failRun) { failRun = false; throw new Error('disk unavailable'); }
    return run();
  });
  const answer = await w.pay(anchored);
  assert.equal(answer.value.outcome.cause, 'purchase_reservation_unbound');
  for (const view of [answer.value, await w.buyer.resume({purchaseId: anchored.id}), await w.buyer.status(anchored.id)]) {
    assert.deepEqual([view.status, view.outcome.class, view.outcome.code, view.message], ['cancelled', 'unknown', 'cancelled', HELD_HANDOFF_TEXT]);
    assert.doesNotMatch(view.message, /not signed or sent|No payment was signed or sent/);
  }
  const cold = await createColdStatus({keystorePath: w.keystorePath, chainRpcUrl: 'https://node.example.com'}, () => null)(anchored.id);
  assert.deepEqual([cold.status, cold.outcome.class, cold.outcome.code, cold.message, cold.verified], ['cancelled', 'unknown', 'cancelled', HELD_HANDOFF_TEXT, false]);
  assert.equal(w.effects().broadcasts, 0);
});

for (const stopAfterRead of [false, true]) test(stopAfterRead
  ? 'a later listing call limits the order read when ending an unclaimed payment'
  : 'a stop at cancellation leaves the unclaimed payment held without starting a read', async t => {
  const {w, anchored, check} = await order(t, {stopAfterRead});
  w.on('guard.claimPreparedWrite', () => { w.stop('kill'); throw new Error('interrupted'); });
  w.on('guard.closeBinding', () => { throw new Error('interrupted'); });
  await w.pay(anchored);
  assert.equal(w.readers.operation(anchored.id).status, 'payment_handoff');
  w.stop(null);
  w.on('guard.claimPreparedWrite');
  w.on('guard.closeBinding');
  const buy = () => w.buy('second-report', {newPurchase: true});
  if (stopAfterRead) await check(buy);
  else {
    w.on('service.cancel', async run => { const result = await run(); w.stop('kill'); return result; });
    const before = w.count('reconciliation.run');
    await buy();
    assert.equal(w.count('reconciliation.run'), before);
    assert.deepEqual((await w.saved(anchored.id)).held, ['anchor', 'payment']);
  }
  assert.equal(w.count('service.cancel'), 1);
  assert.equal(w.readers.operation(anchored.id).status, 'cancelled');
  assert.equal(w.effects().broadcasts, 0);
});

test('Start cleanup limits the scoped read after finishing an open release', async t => {
  const {w, purchaseId, check} = await order(t);
  // Cleanup sees the pending pair. Reconciliation checks the recorded order under the same live lock.
  const stages = ['payment', 'anchor'], revision = 5;
  const view = {
    reservations: stages.map(stage => ({stage, purchaseId, state: 'linked'})),
    settlementIntents: stages.map(stage => {
      const settlementId = `unsent:${stage}:${revision}`;
      return {purchaseId, stage, key: JSON.stringify([purchaseId, stage]), settlementId, intentId: settlementId,
        state: 'open', release: true, retained: {priceOs: '0', networkFeeOs: '0', storageFeeOs: '0'}};
    }),
  };
  let released = false;
  const cleanup = createStartResume({
    journal: {withLock: w.journal.withLock, liveView: () => view,
      approvalView: () => ({approvals: {[purchaseId]: {1: {closed: true, closedRevision: revision}}}})},
    protocol: {supportsMode: () => true, readIssued: async () => null},
    readers: {operation: () => ({id: purchaseId, status: 'cancelled', expiresAt: new Date(0).toISOString()})},
    clock: w.clock, endUnsentStart: async () => { released = true; return {reservation: 'released'}; },
    reconciliation: {run: w.reconciliation.run, requireReconciled() {
      if (!released) throw Object.assign(new Error(), {code: 'purchase_reconciliation_incomplete', step: 'unmatched-reservation'});
    }},
  });
  await check(() => cleanup({purchaseId, operationId: purchaseId, stage: 'cleanup'}));
  assert.ok(released);
  assert.equal(w.effects().broadcasts, 0);
});

test('ending an unbound handoff keeps the held-handoff answer when saving the failed payment throws', async t => {
  const {w, anchored} = await order(t);
  w.on('lane.bindReservedWrite', (run, owner, req) => {
    if (req.stage === 'payment') throw Object.assign(new Error('unbound'), {code: 'purchase_reservation_invalid'});
    return run();
  });
  let failSave = true;
  w.on('journal.updateUnderOwner', (run, ...args) => {
    if (failSave && w.readers.operation(anchored.id).status === 'cancelled') {
      failSave = false;
      throw new Error('journal save failed');
    }
    return run(...args);
  });
  const answer = await w.pay(anchored);
  assert.equal(failSave, false);
  const views = [['pay', answer.value], ['resume', await w.buyer.resume({purchaseId: anchored.id})], ['status', await w.buyer.status(anchored.id)]];
  for (const [label, view] of views) {
    assert.deepEqual([label, view.status, view.outcome.class, view.outcome.code, view.message], [label, 'cancelled', 'unknown', 'cancelled', HELD_HANDOFF_TEXT]);
    assert.doesNotMatch(view.message, /not signed or sent|No payment was signed or sent/);
  }
  const cold = await createColdStatus({keystorePath: w.keystorePath, chainRpcUrl: 'https://node.example.com'}, () => null)(anchored.id);
  assert.deepEqual([cold.status, cold.outcome.class, cold.outcome.code, cold.message, cold.verified], ['cancelled', 'unknown', 'cancelled', HELD_HANDOFF_TEXT, false]);
  assert.equal(w.effects().broadcasts, 0);
});

test('continuing an order keeps the held-handoff answer when another call ends it between locks', async t => {
  const {w, anchored} = await order(t);
  const purchaseId = anchored.id;
  let endedBetween = false, lockCalls = 0, runCaught = false;
  w.on('journal.withLock', async (run, work) => {
    lockCalls++;
    if (lockCalls === 2 && !endedBetween) {
      endedBetween = true;
      w.ops.transition(purchaseId, 'awaiting_approval', 'payment_handoff', {data: {expectedNonce: 1}});
      await w.service.cancel({accountId: w.accountId, operationId: purchaseId});
    }
    return run(work);
  });
  w.on('reconciliation.run', run => {
    if (endedBetween) { runCaught = true; throw Object.assign(new Error('incomplete'), {code: 'purchase_reconciliation_incomplete'}); }
    return run();
  });
  const view = await w.payDriver.resume({purchaseId});
  assert.equal(endedBetween, true);
  assert.equal(runCaught, true);
  assert.deepEqual([view.status, view.outcome.class, view.outcome.code, view.message], ['cancelled', 'unknown', 'cancelled', HELD_HANDOFF_TEXT]);
  assert.doesNotMatch(view.message, /not signed or sent|No payment was signed or sent/);
  assert.equal(w.effects().broadcasts, 0);
});

test('status treats an unreadable journal as unknown for a cancelled handoff', async t => {
  const {w, anchored} = await order(t);
  w.on('service.approve', async run => { await run(); throw new Error('handoff interrupted'); });
  await w.pay(anchored);
  assert.equal(w.readers.operation(anchored.id).status, 'cancelled');
  assert.ok(w.history(anchored.id).includes('payment_handoff'));
  w.on('journal.liveView', () => { throw new Error('journal unreadable'); });
  w.on('journal.read', () => Promise.reject(new Error('journal unreadable')));
  w.on('reconciliation.heldStep', () => 'run-incomplete');
  const view = await w.buyer.status(anchored.id);
  isUnreadable(view);
  assert.equal(nameKept(view, true).message, HELD_HANDOFF_UNREADABLE_TEXT);
  for (const tool of ['dacs_buy', 'dacs_purchase_status']) {
    const shown = projectSellerOutput(tool, view, {ownTexts: startOwnTexts});
    assert.deepEqual([shown.message, shown.labels.status], [HELD_HANDOFF_UNREADABLE_TEXT, HELD_HANDOFF_UNREADABLE_LABEL], tool);
  }
});

test('status treats a malformed journal copy as unreadable for a cancelled handoff', async t => {
  const {w, anchored} = await order(t);
  w.on('service.approve', async run => { await run(); throw new Error('handoff interrupted'); });
  await w.pay(anchored);
  w.on('journal.liveView', () => { throw new Error('journal unreadable'); });
  w.on('journal.read', () => Promise.resolve({reservations: 'malformed'}));
  w.on('reconciliation.heldStep', () => null);
  isUnreadable(await w.buyer.status(anchored.id));
});

for (const [label, liveView] of [
  ['liveView throws', () => { throw new Error('journal unreadable'); }],
  ['liveView returns malformed copy', () => ({ entries: {}, reservations: 'malformed', settlementIntents: [] })],
]) {
  test(`refusedAfterYes keeps the held-handoff answer on its in-lock return when ${label}`, async t => {
    const {w, anchored} = await order(t);
    let cancelled = false;
    w.on('service.approve', async run => {
      await run();
      await w.service.cancel({accountId: w.accountId, operationId: anchored.id});
      cancelled = true;
      throw new Error('handoff interrupted');
    });
    w.on('journal.liveView', run => cancelled ? liveView() : run());
    w.on('reconciliation.heldStep', () => null);
    const answer = await w.pay(anchored);
    assert.equal(cancelled, true);
    isUnreadable(answer.value);
    assert.equal(w.effects().broadcasts, 0);
  });
}

for (const [label, readResult] of [
  ['journal.read rejects', () => Promise.reject(new Error('journal unreadable'))],
  ['journal.read returns malformed copy', () => Promise.resolve({ reservations: 'malformed' })],
]) {
  test(`refusedAfterYes falls back to held-handoff after lock error when ${label}`, async t => {
    const {w, anchored} = await order(t);
    let failLock = false;
    w.on('service.approve', async run => {
      await run();
      await w.service.cancel({accountId: w.accountId, operationId: anchored.id});
      failLock = true;
      throw new Error('handoff interrupted');
    });
    w.on('journal.withLock', (run, work) => failLock ? Promise.reject(new Error('lock lost')) : run(work));
    w.on('journal.read', run => failLock ? readResult() : run());
    w.on('reconciliation.heldStep', () => null);
    const answer = await w.pay(anchored);
    assert.equal(failLock, true);
    isUnreadable(answer.value);
    assert.equal(w.effects().broadcasts, 0);
  });
}

/** The same journal copy with the payment's reservation bound to its write. */
const boundCopy = (view, purchaseId) => {
  const copy = structuredClone(view), row = copy.reservations.find(({purchaseId: id, stage}) => id === purchaseId && stage === 'payment');
  Object.assign(row, {state: 'linked', binding: {operationId: purchaseId, reservedWriteId: 'dem-transfer:fixture:1'}});
  return copy;
};
for (const where of ['in the lock', 'after a lock error']) {
  test(`refusedAfterYes reads a bound payment ${where} and shows the recorded ending`, async t => {
    const {w, anchored} = await order(t);
    let cancelled = false, reads = 0;
    w.on('service.approve', async run => {
      await run();
      await w.service.cancel({accountId: w.accountId, operationId: anchored.id});
      cancelled = true;
      throw new Error('handoff interrupted');
    });
    if (where === 'in the lock') w.on('journal.liveView', run => { if (!cancelled) return run(); reads++; return boundCopy(run(), anchored.id); });
    else {
      w.on('journal.withLock', (run, work) => cancelled ? Promise.reject(new Error('lock lost')) : run(work));
      w.on('journal.read', async run => { if (!cancelled) return run(); reads++; return boundCopy(await run(), anchored.id); });
    }
    w.on('reconciliation.heldStep', () => null);
    const {value: view} = await w.pay(anchored);
    assert.ok(cancelled && reads > 0);
    assert.notEqual(view.message, HELD_HANDOFF_TEXT);
    assert.notEqual(view.message, HELD_HANDOFF_UNREADABLE_TEXT);
    assert.deepEqual([view.status, view.outcome.class, view.outcome.code], ['order_recorded_never_paid', 'readback-only', 'order_recorded_never_paid']);
    assert.equal(w.readers.operation(anchored.id).status, 'cancelled');
    assert.equal(w.effects().broadcasts, 0);
  });
}
