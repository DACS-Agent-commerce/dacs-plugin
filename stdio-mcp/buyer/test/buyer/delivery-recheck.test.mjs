import assert from 'node:assert/strict';
import {test} from 'node:test';
import {stoppedDelivery} from '../../src/purchase-store.mjs';
import {deliveryDue, deliveryRefused, deliveryRequestRefused, lastUpdateOf} from '../../src/delivery-readback.mjs';
import {createPurchaseViewMapper} from '../../src/buyer-adapter.mjs';
import {keptTexts, outcomeOf} from '../../src/outcomes.mjs';
import {createReconciliation, createSettlementEvidence} from '../../src/reconcile.mjs';

const route = '/dacs/v1/payments', id = 'order', suspension = {id: 'local-stop', cause: 'writes_stopped'};
const paid = {id, status: 'settled_verified', updatedAt: new Date(0).toISOString()};
const request = {operationId: id, token: 'test'};

function view({status = paid.status, ...protocol}, history = [], answer = () => {}) {
  const calls = [], owner = {}, none = () => {}, state = {protocol: {stage: 'payment-observed', ...protocol}};
  const journal = {isLive: () => true, liveView: () => ({entries: {[id]: {payment: 'done'}}}),
    approvalView: () => ({useIntents: {}}), archivedApproval: none, updateApprovals: assert.fail, archiveApprovals: assert.fail, releaseIssuedAnchor: assert.fail, updateUnderOwner: assert.fail, releaseIssuedPayment: assert.fail};
  const ledger = {keyedAll: () => [], release: assert.fail}, lane = {settleStage: assert.fail, releasedStages: assert.fail, reconcileAtOpen: none, coverage: none};
  const readers = {operation: () => ({...paid, status, state}), history: () => history, withEffectHistory: none, passiveVerification: none};
  let stopped = false, now = 15_000;
  const service = {protocolRecheck: async input => { calls.push(input); return answer(state.protocol); }};
  const reconciliation = createReconciliation({journal, ledger, lane, readers, service, clock: {now: () => now}, stopped: () => stopped, tokenOf: () => request.token,
    settlementEvidence: createSettlementEvidence({readers, journal, ledger})});
  return {calls, advance: ms => { now += ms; }, start: () => reconciliation.recheckPayments(owner), repeat: () => reconciliation.recheckPayments(owner, id),
    stop: value => { stopped = value; }};
}

test('the client resumes the saved local suspension after the stop ends', async () => {
  const w = view({sellerSuspension: suspension});
  w.stop(true);
  await w.start();
  await w.repeat();
  assert.deepEqual(w.calls, []);
  w.stop(false);
  await w.start();
  assert.deepEqual(w.calls, [{...request, resumeSuspensionId: suspension.id}]);
  const later = view({}, [{type: 'seller_suspended', data: suspension}]);
  await later.repeat();
  assert.deepEqual(later.calls, [request]);
});

test('open paid deliveries are checked once per opening and repeat after approvals move to the archive', async () => {
  for (const protocol of [{}, {stage: 'payment-evidenced'}, {stage: 'native-payment-evidence-held', nativeEvidence: {delivery: 'pending'}},
    {stage: 'native-payment-evidence-held', nativeEvidence: {delivery: 'delivered'}, delivery: null},
    {nativeEvidence: {delivery: 'delivery-ready'}}, {stage: 'delivery-ready', delivery: null}, {stage: 'delivered', delivery: null},
    {delegatedCommandHandoffs: {payment: {route, resumeOf: 'earlier'}}}]) {
    const w = view(protocol);
    await w.start();
    w.advance(14_999);
    await w.repeat();
    assert.deepEqual(w.calls, [request]);
    w.advance(1);
    await w.repeat();
    assert.deepEqual(w.calls, [request, request]);
  }
});

test('saved deliveries, final answers, an unnamed suspension and an unverified payment stay outside delivery retries', async () => {
  for (const protocol of [{stage: 'completed'}, {stage: 'delivery-ready', delivery: {status: 'delivery-ready'}}, {delivery: {status: 'delivered'}},
    {stage: 'delivery-rejected'}, {nativeEvidence: {sellerStatus: 'rejected'}}, {sellerSuspension: {cause: 'seller_stopped'}},
    {delegatedCommandHandoffs: {payment: {route, answer: {result: {answer: {status: 'rejected'}}}}}},
    {status: 'payment_uncertain'}]) {
    const w = view(protocol);
    await w.start();
    await w.repeat();
    assert.deepEqual(w.calls, []);
  }
});

test('the client receives the current seller suspension number on opening and on repeat', async () => {
  const cause = 'explicit_resume_required', current = {cause, id: 'seller-stop', path: route};
  const w = view({sellerSuspension: current, delegatedCommandHandoffs: {payment: {route, refusal: {cause, status: 503, error: 'seller_stopped'}}}},
    [{type: 'seller_suspended', data: suspension}, {type: 'seller_suspended', data: current}]);
  w.stop(true);
  await w.start();
  await w.repeat();
  assert.deepEqual(w.calls, []);
  w.stop(false);
  await w.start();
  w.advance(15_000);
  await w.repeat();
  assert.deepEqual(w.calls, Array(2).fill({...request, resumeSuspensionId: current.id}));
});

test('open payment answers after a suspension stay eligible without a past suspension number', async () => {
  for (const refusal of [undefined, {status: 503}, {status: 408, error: 'peer_expired'}, {status: 409, error: 'peer_request_replayed'}]) {
    const w = view({stage: 'payment-evidenced', delegatedCommandHandoffs: {
      original: {route, revision: 1, refusal: {status: 503, cause: 'explicit_resume_required'}},
      next: {route, revision: 2, resumeOf: 'original', refusal},
    }}, [{type: 'seller_suspended', data: {cause: 'explicit_resume_required'}}]);
    await w.repeat();
    assert.deepEqual(w.calls, [request]);
  }
});

test('one question stays in flight for a purchase and an unanswered request observes the pause', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const w = view({}, [], () => pending);
  const first = w.start();
  try {
    assert.equal(w.calls.length, 1);
    w.advance(16_000);
    const second = w.repeat();
    assert.equal(w.calls.length, 1);
    await second;
  } finally { finish(); await first; }
  await w.repeat();
  assert.equal(w.calls.length, 1);
});

const rejection = {route, revision: 3, answer: {result: {answer: {status: 'rejected'}}}};
const refusal = (status, error, more) => ({route, revision: 2, refusal: {status, error, ...more}});

test('request refusals use integer client errors and only positive safe revisions establish order', () => {
  const row = (...payments) => ({...paid, state: {protocol: {stage: 'payment-observed', delegatedCommandHandoffs: payments}}});
  for (const status of [399, 400.5]) assert.equal(deliveryRequestRefused(row(refusal(status, 'timeout'))), false);
  assert.equal(deliveryRequestRefused(row(refusal(408, 'timeout'))), true);
  const unnumbered = {...rejection, revision: undefined};
  assert.equal(deliveryRefused(row(unnumbered, {...refusal(429, 'rate_limited'), revision: -1})), false);
  for (const revision of [1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(deliveryRefused(row({...rejection, revision}, {...refusal(429, 'rate_limited'), revision: 1})), false);
  }
  assert.equal(deliveryRefused(row(rejection, refusal(429, 'rate_limited'))), true);
});

test('an unmatched reservation keeps the paid order on hold without a delivery hash', () => {
  const map = createPurchaseViewMapper({readers: {history: () => [{type: 'settled_verified', data: {txHash: 'a'.repeat(64)}}]},
    heldStep: () => 'unmatched-reservation', clock: {now: () => 15_000}, outcomeOf});
  const view = map({...paid, terms: {}, state: {protocol: {stage: 'payment-observed', delegatedCommandHandoffs: {payment: rejection}}}});
  assert.equal(view.outcome.code, 'purchase_held_unmatched');
  assert.equal(Object.hasOwn(view, 'transactionHash'), false);
});

test('a paid purchase shows the seller decision and how to follow up', () => {
  const hash = 'a'.repeat(64);
  const map = createPurchaseViewMapper({readers: {history: () => [{type: 'settled_verified', data: {txHash: hash}}]},
    heldStep: () => null, clock: {now: () => 15_000}, outcomeOf});
  const show = payment => map({...paid, terms: {}, state: {protocol: {stage: 'payment-observed', delegatedCommandHandoffs: {payment}}}});
  const final = show(rejection);
  assert.equal(final.status, 'settled_verified');
  assert.equal(final.transactionHash, hash);
  assert.deepEqual(final.outcome, {class: 'refused', code: 'buyer_operation_refused', retry: 'none', transportInvoked: true});
  assert.match(final.message, /paid.*seller will not deliver this order.*Contact the seller.*transaction.*Do not pay again/i);
  assert.ok(keptTexts(id, final.outcome.code, final).includes(final.message));
  for (const payment of [null, refusal(408, 'peer_expired'), refusal(409, 'peer_request_replayed'), refusal(503, 'seller_not_ready'),
    refusal(503, 'seller_stopped', {cause: 'explicit_resume_required'}), {...refusal(422, 'unknown'), route: '/other'}]) {
    const waiting = show(payment);
    assert.equal(waiting.outcome.class, 'unknown');
    assert.equal(waiting.message, null);
  }
  for (const payment of [refusal(409, 'payment_pending'), refusal(429, 'rate_limited'), refusal(408, 'timeout'),
    refusal(408, 'peer_delegation_expired'), refusal(409, 'peer_operation_mismatch'), refusal(422, 'unknown'), refusal(400, 'other'),
    refusal(499, 'peer_expired', {message: 'seller text'})]) {
    const waiting = show(payment);
    assert.equal(waiting.outcome.class, 'unknown');
    assert.equal(waiting.message, 'This order is paid. The seller refused this delivery request. Contact the seller with the purchase ID and transaction hash. Do not pay again.');
    assert.equal(waiting.transactionHash, hash);
    assert.ok(keptTexts(id, waiting.outcome.code, waiting).includes(waiting.message));
  }
});

test('a late final rejection ends delivery checks on repeat and on a fresh opening', async () => {
  const saved = {stage: 'native-payment-evidence-held', delegatedCommandHandoffs: {}};
  const first = view(saved, [], protocol => {
    if (!protocol.delegatedCommandHandoffs.payment) protocol.delegatedCommandHandoffs.payment = refusal(503, 'seller_not_ready');
    else saved.nativeEvidence = protocol.nativeEvidence = {sellerStatus: 'rejected'};
  });
  await first.start();
  first.advance(15_000);
  await first.repeat();
  assert.deepEqual(first.calls, [request, request]);
  assert.equal(saved.delegatedCommandHandoffs.payment.refusal.status, 503);
  assert.equal(saved.nativeEvidence.sellerStatus, 'rejected');
  first.advance(15_000);
  await first.repeat();
  const next = view(structuredClone(saved));
  await next.start();
  assert.deepEqual([first.calls, next.calls], [[request, request], []]);
  const map = createPurchaseViewMapper({readers: {history: () => []}, heldStep: () => null, clock: {now: () => 60_000}, outcomeOf});
  const shown = map({...paid, terms: {}, state: {protocol: saved}});
  assert.equal(shown.outcome.class, 'refused');
  assert.match(shown.message, /paid.*seller will not deliver this order.*Do not pay again/i);
});

test('only a saved rejection of this payment ends delivery checks', async () => {
  for (const payment of [refusal(429, 'rate_limited'), refusal(408, 'timeout'), refusal(409, 'payment_pending'),
    refusal(409, 'peer_request_replayed'), refusal(409), refusal(422, 'unknown'), refusal(503, 'seller_stopped'),
    ...['held', 'waiting', 'indeterminate', 'payment-evidenced', 'settled'].map(status => ({route, answer: {result: {answer: {status}}}}))]) {
    const w = view({delegatedCommandHandoffs: {payment}});
    await w.start();
    w.advance(14_999);
    await w.repeat();
    assert.deepEqual(w.calls, [request]);
    w.advance(1);
    await w.repeat();
    assert.deepEqual(w.calls, [request, request]);
  }
});

test('the latest numbered payment answer decides while delivery is outstanding', () => {
  const refused = (entries, extra) => deliveryRefused({...paid, state: {protocol: {delegatedCommandHandoffs: entries, ...extra}}});
  const older = refusal(503, 'seller_effect_pending'), newer = {...older, revision: 4};
  assert.equal(refused([null, older, rejection, {...newer, route: '/other'}]), true);
  assert.equal(refused([{route}, rejection]), true);
  assert.equal(refused([rejection, newer]), false);
  assert.equal(refused([rejection], {delivery: {status: 'delivery-ready'}}), false);
  assert.equal(refused([rejection], {delivery: {status: 'delivered'}, nativeEvidence: {sellerStatus: 'rejected'}}), false);
  assert.equal(refused([{...rejection, refusal: {cause: 'explicit_resume_required', status: 409}}]), false);
});

test('delivery checks observe the buyer pause for numeric and date hints on open answers', async () => {
  for (const payment of [refusal(429, 'rate_limited', {retryAt: new Date(35_000).toISOString()}),
    {route, answer: {result: {answer: {status: 'waiting', retryAt: 35_000}}}}]) {
    const w = view({delegatedCommandHandoffs: {payment}});
    w.advance(-1);
    await w.start();
    assert.deepEqual(w.calls, []);
    w.advance(1);
    await w.repeat();
    assert.deepEqual(w.calls, [request]);
    w.advance(20_000);
    await w.repeat();
    assert.deepEqual(w.calls, [request, request]);
  }
});

test('a saved update time ahead of the clock leaves a delivery check due, with the usual pause between questions', async () => {
  const w = view({});
  w.advance(-75_000);
  await w.start();
  assert.deepEqual(w.calls, [request]);
  w.advance(14_999);
  await w.repeat();
  assert.deepEqual(w.calls, [request]);
  w.advance(1);
  await w.repeat();
  assert.deepEqual(w.calls, [request, request]);
  const decided = view({delegatedCommandHandoffs: {payment: rejection}});
  decided.advance(-75_000);
  await decided.start();
  assert.deepEqual(decided.calls, []);
});

test('a pending paid delivery with no readable update time is due at the first check', () => {
  const operation = {id, status: paid.status, state: {protocol: {stage: 'payment-observed'}}};
  for (const row of [operation, {...operation, updatedAt: 'unknown'}]) {
    assert.equal(lastUpdateOf(row), -Infinity);
    assert.equal(deliveryDue(row, assert.fail, 15_000), true);
    assert.equal(deliveryDue({...row, status: 'broadcast_reported'}, assert.fail, 15_000), false);
  }
});

test('a final payment rejection ends delivery checks with either form of timing hint', async () => {
  for (const retryAt of [35_000, new Date(35_000).toISOString()]) {
    const payment = {route, answer: {result: {answer: {status: 'rejected', retryAt}}}};
    const w = view({delegatedCommandHandoffs: {payment}});
    await w.start();
    w.advance(35_000);
    await w.repeat();
    assert.deepEqual(w.calls, []);
    assert.equal(deliveryRefused({...paid, state: {protocol: {delegatedCommandHandoffs: {payment}}}}), true);
  }
});

test('only a named suspension for the payment can resume a delivery', async () => {
  for (const sellerSuspension of [{cause: 'writes_stopped'}, {cause: 'explicit_resume_required'},
    {id: 'other', path: '/other', cause: 'explicit_resume_required'}]) {
    const w = view({sellerSuspension});
    await w.start();
    assert.deepEqual(w.calls, []);
  }
});

test('a local stop during the question resumes once at once and an unanswered resume waits', async () => {
  const w = view({}, [], protocol => {
    if (w.calls.length === 1) protocol.sellerSuspension = suspension;
    else delete protocol.sellerSuspension;
    throw Error('interrupted');
  });
  await w.start();
  w.stop(true);
  await w.repeat();
  assert.deepEqual(w.calls, [request]);
  w.stop(false);
  await w.repeat();
  await w.repeat();
  assert.deepEqual(w.calls, [request, {...request, resumeSuspensionId: suspension.id}]);
  w.advance(15_000);
  await w.repeat();
  assert.deepEqual(w.calls.at(-1), request);
  assert.equal(w.calls.length, 3);
});

test('evidence and delivery stages resume only a current local suspension', () => {
  for (const stage of ['native-payment-evidence-held', 'payment-evidenced', 'delivery-ready', 'delivered']) {
    const protocol = {stage}, operation = {...paid, state: {protocol}};
    assert.equal(stoppedDelivery(operation, assert.fail), null);
    protocol.sellerSuspension = suspension;
    assert.deepEqual(stoppedDelivery(operation, assert.fail), suspension);
  }
});

test('the highest payment revision identifies one answer independently of key order', () => {
  const map = createPurchaseViewMapper({readers: {history: () => []}, heldStep: () => null, clock: {now: () => 15_000}, outcomeOf});
  for (const revision of [undefined, 3]) {
    const final = {...rejection, revision}, waiting = {...refusal(429, 'rate_limited'), revision};
    for (const entries of [[final, waiting], [waiting, final]]) {
      const protocol = {stage: 'payment-observed', delegatedCommandHandoffs: entries};
      const operation = {...paid, terms: {}, state: {protocol}};
      assert.equal(deliveryRefused(operation), false);
      assert.equal(map(operation).message, null);
      assert.equal(map(operation).outcome.class, 'unknown');
      protocol.nativeEvidence = {sellerStatus: 'rejected'};
      assert.equal(deliveryRefused(operation), true);
      delete protocol.nativeEvidence;
      entries.push({...rejection, revision: 4});
      assert.equal(deliveryRefused(operation), true);
    }
  }
});

test('a saved stop can be read across empty handoffs while a payment refusal has its own answer', () => {
  const delegatedCommandHandoffs = {empty: null}, history = () => [{type: 'seller_suspended', data: suspension}];
  const operation = {...paid, state: {protocol: {stage: 'payment-observed', delegatedCommandHandoffs}}};
  assert.deepEqual(stoppedDelivery(operation, history), suspension);
  delegatedCommandHandoffs.payment = refusal(503, 'seller_not_ready');
  assert.equal(stoppedDelivery(operation, assert.fail), null);
});

test('delivery-ready with evidenceHold stays pending in the same process with the usual pause until complete', async () => {
  const held = view({stage: 'delivery-ready', delivery: {status: 'delivery-ready', evidenceHold: {status: 'pending'}}}, [], protocol => {
    if (held.calls.length === 2) delete protocol.delivery.evidenceHold;
  });
  await held.start();
  assert.deepEqual(held.calls, [request]);
  held.advance(14_999);
  await held.repeat();
  assert.deepEqual(held.calls, [request]);
  held.advance(1);
  await held.repeat();
  assert.deepEqual(held.calls, [request, request]);
  held.advance(20_000);
  await held.repeat();
  assert.deepEqual(held.calls, [request, request]);

  const finished = view({stage: 'delivery-ready', delivery: {status: 'delivery-ready'}});
  await finished.start();
  finished.advance(20_000);
  await finished.repeat();
  assert.deepEqual(finished.calls, []);
});
