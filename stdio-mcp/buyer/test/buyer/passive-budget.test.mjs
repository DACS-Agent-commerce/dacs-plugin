// Script the SDK and the storage ports. Exercise the runtime clock, signal forwarding,
// matching, both evidence checks, settlement decisions and holds in the actual modules.
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {test} from 'node:test';

const fixture = new URL('./fixtures/passive-ports.mjs', import.meta.url).href;
const hook = registerHooks({resolve(name, context, next) {
  if (context.parentURL?.endsWith('?passive-budget') && !name.startsWith('node:')) {
    if (name === './delivery-readback.mjs') return {shortCircuit: true, url: new URL(name + '?passive-budget', context.parentURL).href};
    if (!['../dist/amount.js', '../dist/config.js', './payee.mjs', './runtime-floor.mjs'].includes(name)) return {shortCircuit: true, url: fixture};
  }
  return next(name, context);
}});
const {createPaymentReads, createReconciliationReaders, endsWithPaymentRead} = await import('../../src/runtime.mjs?passive-budget');
const {createRecoveryReaders} = await import('../../src/wallet-journal.mjs?passive-budget');
const {createReconciliation, createSettlementEvidence} = await import('../../src/reconcile.mjs?passive-budget');
hook.deregister();

function world() {
  const saved = new Map(), entries = {}, reservations = [], debits = [], settlementIntents = [];
  let live, revision = 1, evidence;
  function issue(id, stage, state, bound = true) {
    const txHash = 'b'.repeat(64), nonce = 7, chainIdentity = 'test-chain';
    const write = stage === 'anchor' ? 'create-' + id : 'dem-transfer:wallet:' + nonce;
    const protocol = stage === 'anchor' ? {walletAnchorClaimed: true, walletAnchorReceipt: {nonce, transactionRef: {value: txHash}}} : {};
    const operation = {id, write, terms: {domain: {chainIdentity}}, state: {protocol}, status: stage === 'anchor' ? 'prepared' : 'broadcast_reported'};
    saved.set(id, {operation, records: [], history: [{seq: 1, type: operation.status}]});
    entries[id] = stage === 'anchor' ? {agreementAnchor: state} : {payment: state};
    if (bound) reservations.push({purchaseId: id, stage, state: 'linked', binding: {operationId: id, reservedWriteId: write}});
    debits.push({purchaseId: id, stage, key: id + stage, parts: {networkFeeOs: 1n}, settlements: []});
    return {operationId: id, stage, status: 'verified', evidence: {txHash, nonce, chainIdentity}};
  }
  const record = (id, stage) => debits.find(row => row.purchaseId === id && row.stage === stage);
  function release(owner, {purchaseId, expectedRevision, isProven}, field) {
    assert.equal(owner, live);
    assert.equal(expectedRevision, revision);
    assert.equal(isProven(), true);
    assert.equal(entries[purchaseId][field], 'issued');
    entries[purchaseId][field] = 'done';
    revision++;
  }
  const journal = {
    liveView: () => ({revision, entries, reservations, settlementIntents}), isLive: owner => owner === live,
    approvalView: () => ({approvals: {}, useIntents: {}}), archivedApproval: () => null,
    archiveApprovals: assert.fail, updateApprovals: assert.fail,
    updateUnderOwner(owner) { assert.equal(owner, live); revision++; },
    releaseIssuedAnchor: (owner, request) => release(owner, request, 'agreementAnchor'),
    releaseIssuedPayment: (owner, request) => release(owner, request, 'payment'),
  };
  const ledger = {keyedAll: () => debits, release: key => assert.equal(key, '')};
  const lane = {
    reconcileAtOpen: () => ({unmatched: []}), coverage() {}, releasedStages: assert.fail,
    settleStage(owner, {purchaseId, stage, outcome, expectedRevision, settlementId}) {
      assert.equal(owner, live);
      assert.equal(revision, expectedRevision);
      const binding = reservations.find(row => row.purchaseId === purchaseId && row.stage === stage).binding;
      assert.ok(evidence.isVerifiedEvidence(outcome, {purchaseId, stage, ...binding}));
      assert.equal(outcome.kind, 'executed');
      const debit = record(purchaseId, stage);
      assert.equal(debit.settlements.length, 0);
      debit.settlements.push({id: settlementId});
      debit.released = true;
      settlementIntents.push({purchaseId, stage, settlementId, state: 'done', release: true});
      revision++;
      return {released: true};
    },
  };
  return {journal, ledger, lane, saved, issue, record, entry: id => entries[id], intents: id => settlementIntents.filter(row => row.purchaseId === id),
    bind(readers) { evidence = createSettlementEvidence({readers, journal, ledger}); return evidence; },
    async locked(work) { live = {}; try { return await work(live); } finally { live = undefined; } },
    loseOwner() { live = undefined; }};
}

const order = (w, id, entry = 'approved') => w.issue(id, 'anchor', entry);
const payment = w => w.issue('payment', 'payment', 'issued');

function schedule(t, w, oldestFirst, script, limitMs) {
  let now = 0, owner, reads, stopped = false;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({apis: ['setTimeout']});
  const elapse = ms => { now += ms; t.mock.timers.tick(ms); };
  const close = new AbortController(), calls = [];
  const service = {verify(request) {
    calls.push([request.operationId, request.timeoutMs ?? 8_000]);
    return script(request, {elapse, close, reads, owner, stop() { stopped = true; }});
  }};
  const saved = {operation: id => w.saved.get(id).operation, history: id => w.saved.get(id).history};
  for (const id of oldestFirst) saved.operation(id).updatedAt = new Date(oldestFirst.indexOf(id)).toISOString();
  const recovery = createRecoveryReaders({readers: saved, durableJournal: w.saved, service, accountId: 'test', closeSignal: close.signal,
    walletIdentity: {network: 'testnet', chainIdentity: 'test-chain', address: 'wallet'}});
  const readers = createReconciliationReaders(() => recovery, () => new Map());
  function start() {
    reads = createPaymentReads(close.signal, limitMs);
    return createReconciliation({journal: w.journal, lane: w.lane, ledger: w.ledger, settlementEvidence: w.bind(readers), readers,
      clock: Date, paymentReads: reads, stopped: () => stopped});
  }
  const reconciliation = start();
  return {calls, reconciliation, start, run: (earlier = 0) => w.locked(async live => {
    owner = live;
    if (earlier) {
      await reconciliation.recheckPayments(owner);
      await reads.read(() => elapse(earlier), owner);
    }
    return reconciliation.run(live);
  })};
}

test('an explicit round deadline bounds the first matched read and every repeat under that lock', async t => {
  const w = world(), proof = order(w, 'order', 'issued'), id = proof.operationId, aborted = [];
  const {calls, reconciliation} = schedule(t, w, [id], ({signal}) => {
    // Keep performance.now fixed so only the deadline timer can close this round.
    t.mock.timers.tick(249);
    aborted.push(signal.aborted);
    t.mock.timers.tick(1);
    aborted.push(signal.aborted);
    return proof;
  }, 250);
  for (const mode of ['opening', 'direct', 'recheck']) {
    await w.locked(async owner => {
      if (mode === 'recheck') await reconciliation.recheckPayments(owner, id);
      await reconciliation.run(owner, ...(mode === 'opening' ? [] : [{purchaseId: id}]));
      await reconciliation.run(owner, {purchaseId: id});
    });
    assert.deepEqual(aborted.splice(0), [false, true], mode);
    assert.equal(w.entry(id).agreementAnchor, 'issued');
    assert.equal(w.record(id, 'anchor').settlements.length, 0);
  }
  assert.equal(calls.length, 3);
});

for (const delay of [1_000, 12_000]) test(`a stalled older order cannot hide a ${delay} ms payment on fresh openings`, async t => {
  const w = world(), receipt = order(w, 'order', 'issued'), proof = payment(w), id = proof.operationId;
  let opening = 0;
  const {start, calls} = schedule(t, w, ['order', id], ({stage, timeoutMs = 8_000}, {elapse}) => {
    if (stage === 'anchor') { elapse(60_000); return receipt; }
    elapse(Math.min(delay, timeoutMs));
    return opening === 1 && delay <= timeoutMs ? proof : null;
  });
  for (; opening < 2; opening++) {
    const fresh = start();
    await w.locked(async owner => {
      await fresh.recheckPayments(owner);
      await fresh.run(owner);
    });
    assert.equal(w.entry('order').agreementAnchor, 'issued');
    assert.equal(fresh.heldStep('order'), 'anchor-readback-unavailable');
    assert.equal(w.entry(id).payment, opening === 1 ? 'done' : 'issued');
    assert.equal(w.record(id, 'payment').settlements.length, opening);
  }
  assert.deepEqual(calls, [[id, 21_000], ['order', 60_000], [id, 21_000], ['order', 60_000]]);
  assert.deepEqual(w.intents('order'), []);
});

test('a verified payment at the end of its share stays held and the full turn still runs', async t => {
  const w = world(), receipt = order(w, 'order', 'issued'), proof = payment(w), id = proof.operationId;
  const aborted = [];
  const {run, calls} = schedule(t, w, ['order', id], ({stage, signal}, {elapse}) => {
    if (stage === 'anchor') return receipt;
    elapse(11_999);
    aborted.push(signal.aborted);
    elapse(1);
    aborted.push(signal.aborted);
    return proof;
  });
  await run(18_000);
  assert.deepEqual(calls, [[id, 12_000], ['order', 60_000]]);
  assert.deepEqual(aborted, [false, true]);
  assert.equal(w.entry(id).payment, 'issued');
  assert.deepEqual(w.record(id, 'payment').settlements, []);
  assert.equal(w.entry('order').agreementAnchor, 'done');
  assert.equal(w.record('order', 'anchor').settlements.length, 1);
});

test('a passive payment blocking another listing can use its ordinary window without a full turn', async t => {
  const w = world();
  const {run, reconciliation, calls} = schedule(t, w, [], ({timeoutMs = 8_000}, {elapse}) => {
    elapse(Math.min(12_000, timeoutMs));
    return timeoutMs >= 12_000 ? proof : null;
  });
  await run();
  const proof = payment(w), id = proof.operationId;
  await w.locked(async owner => {
    await reconciliation.recheckPayments(owner, null);
    await reconciliation.run(owner, {purchaseId: id});
  });
  assert.deepEqual(calls, [[id, 42_000]]);
  assert.equal(w.entry(id).payment, 'done');
  assert.equal(w.record(id, 'payment').settlements.length, 1);
});

test('a scoped stalled payment leaves its own quick order a turn', async t => {
  const w = world(), id = 'payment', stages = [];
  const {run, reconciliation} = schedule(t, w, [], ({stage}, {elapse}) => {
    stages.push(stage);
    if (stage === 'payment') { elapse(60_000); return proof; }
    elapse(1_000);
    return receipt;
  });
  await run();
  const receipt = order(w, id, 'issued'), {write, state} = w.saved.get(id).operation;
  const proof = payment(w);
  Object.assign(w.saved.get(id).operation, {write, state});
  w.entry(id).agreementAnchor = 'issued';
  await w.locked(owner => reconciliation.run(owner, {purchaseId: id}));
  assert.deepEqual(stages, ['anchor', 'payment']);
  assert.equal(w.entry(id).agreementAnchor, 'done');
  assert.equal(w.record(id, 'anchor').settlements.length, 1);
  assert.equal(w.entry(id).payment, 'issued');
  assert.deepEqual(w.record(id, 'payment').settlements, []);
});

test('a verified issued order can take 45 seconds under the node deadline and settles once', async t => {
  const w = world(), proof = order(w, 'order', 'issued'), id = proof.operationId;
  const readNode = endsWithPaymentRead(async (_, {signal}) => { signal.throwIfAborted(); return proof; });
  const {run, calls} = schedule(t, w, [id], ({signal}, {elapse}) => { elapse(45_000); return readNode(null, {signal}); });
  await run();
  assert.equal(w.entry(id).agreementAnchor, 'done');
  await run();
  assert.equal(w.record(id, 'anchor').settlements.length, 1);
  assert.deepEqual(calls, [[id, 60_000]]);
});

test('fresh openings give a slow issued order a full turn even when the older order always stalls', async t => {
  const w = world(), older = order(w, 'older', 'issued'), later = order(w, 'later', 'issued');
  let time = 0;
  t.mock.method(Date, 'now', () => time);
  const {start, calls} = schedule(t, w, ['older', 'later'], ({operationId, signal}, {elapse}) => {
    const delay = operationId === 'older' ? 60_000 : 40_000;
    for (let ms = 0; ms < delay && !signal.aborted; ms += 1_000) {
      time += 1_000;
      elapse(1_000);
    }
    return operationId === 'older' ? older : later;
  });
  for (const opening of [0, 1]) {
    const fresh = start();
    await w.locked(owner => fresh.run(owner));
    assert.equal(w.entry('older').agreementAnchor, 'issued');
    assert.equal(fresh.heldStep('older'), 'anchor-readback-unavailable');
    assert.deepEqual(w.intents('older'), []);
    assert.equal(w.entry('later').agreementAnchor, opening ? 'done' : 'issued');
    assert.equal(w.record('later', 'anchor').settlements.length, opening);
  }
  assert.deepEqual(calls.map(([id]) => id), ['later', 'older', 'older', 'later']);
});

test('the oldest match gets a minute after ordinary reads, then a stalled order yields to a slow payment', async t => {
  const w = world(), receipt = order(w, 'order'), proof = payment(w);
  const id = proof.operationId, orderId = receipt.operationId, aborted = [];
  let round = 0;
  const {run, calls, reconciliation} = schedule(t, w, [orderId, id], ({operationId, timeoutMs = 8_000, signal}, {elapse}) => {
    if (operationId === id) {
      elapse(Math.min(12_000, timeoutMs));
      return timeoutMs >= 12_000 ? proof : null;
    }
    if (round < 2) {
      // Full first, then the order shares the window with the selected payment.
      elapse(round ? 20_999 : 59_999);
      aborted.push(signal.aborted);
      elapse(1);
      aborted.push(signal.aborted);
      return receipt; // Even a verified answer at the deadline is too late.
    }
    elapse(46_000);
    return signal.aborted ? null : receipt;
  });
  // With 26 seconds already used, the payment has only eight of the remaining sixteen seconds.
  await run(26_000);
  assert.deepEqual(calls, [[id, 8_000], [orderId, 60_000]]);
  assert.deepEqual(aborted, [false, true]);
  assert.equal(w.entry(id).payment, 'issued');
  assert.equal(w.record(orderId, 'anchor').settlements.length, 0);
  assert.equal(reconciliation.heldStep(orderId), 'anchor-readback-unavailable');
  round++;
  await run();
  assert.deepEqual(aborted, [false, true, false, true]);
  assert.equal(w.entry(id).payment, 'done');
  assert.equal(w.record(orderId, 'anchor').settlements.length, 0, 'a shared read cannot use the selected payment’s time');
  round++;
  await run();
  assert.deepEqual(calls, [[id, 8_000], [orderId, 60_000], [orderId, 60_000], [id, 60_000], [orderId, 60_000]]);
  assert.equal(w.record(orderId, 'anchor').settlements.length, 1);
  assert.equal(w.record(id, 'payment').settlements.length, 1);
});

test('fast reads share the round and only the oldest gets the full turn', async t => {
  const w = world(), receipt = order(w, 'first'), proof = payment(w);
  const id = proof.operationId, orderId = receipt.operationId;
  const {run, calls} = schedule(t, w, [orderId, id], ({operationId}, {elapse}) => {
    elapse(1_000);
    return operationId === id ? proof : receipt;
  });
  await run();
  assert.deepEqual(calls, [[id, 21_000], [orderId, 60_000]]);
  assert.equal(w.entry(id).payment, 'done');
  assert.equal(w.record(orderId, 'anchor').settlements.length, 1);
});

for (const why of ['close', 'new owner', 'journal change', 'stop', 'deadline']) test(`a full payment read cannot settle after ${why}`, async t => {
  const w = world(), proof = payment(w), id = proof.operationId;
  const {run, calls, reconciliation} = schedule(t, w, [id], async (_, {elapse, close, reads, owner, stop}) => {
    elapse(9_000);
    if (why === 'close') close.abort();
    if (why === 'new owner') reads.startRound({});
    if (why === 'journal change' && calls.length === 1) await w.journal.updateUnderOwner(owner, () => {});
    if (why === 'stop') stop();
    if (why === 'deadline') elapse(51_000);
    return proof;
  });
  await run();
  assert.deepEqual(calls, [[id, 60_000]]);
  assert.equal(w.entry(id).payment, 'issued');
  assert.ok(reconciliation.heldStep(id));
  assert.equal(w.record(id, 'payment').settlements.length, 0);
  assert.deepEqual(w.intents(id), []);
});

test('an unbound order leaves the full turn for a matched payment, even late in a round', async t => {
  const w = world(), unbound = w.issue('missing', 'anchor', 'issued', false).operationId, proof = payment(w);
  const id = proof.operationId;
  const {run, calls, reconciliation} = schedule(t, w, [unbound, id], ({timeoutMs = 8_000}, {elapse}) => {
    elapse(13_000);
    return timeoutMs >= 13_000 ? proof : null;
  });
  await run(37_000);
  assert.deepEqual(calls, [[id, 60_000]]);
  assert.equal(w.entry(id).payment, 'done');
  assert.equal(w.record(unbound, 'anchor').settlements.length, 0);
  assert.equal(reconciliation.heldStep(unbound), 'anchor-readback-unavailable');
});

test('one lock shares the turn across repeats, and a fresh lock may try the still issued payment', async t => {
  const w = world(), proof = payment(w), id = proof.operationId;
  const {calls, reconciliation} = schedule(t, w, [id], ({timeoutMs = 8_000}, {elapse}) => {
    elapse(10_000);
    return calls.length > 1 && timeoutMs > 10_000 ? proof : null;
  });
  await w.locked(async owner => {
    await reconciliation.run(owner);
    await reconciliation.run(owner, {purchaseId: id});
  });
  assert.equal(w.entry(id).payment, 'issued');
  await w.locked(owner => reconciliation.run(owner, {purchaseId: id}));
  assert.deepEqual(calls, [[id, 60_000], [id, 8_000], [id, 60_000]]);
  assert.equal(w.entry(id).payment, 'done');
  assert.equal(w.record(id, 'payment').settlements.length, 1);
});

test('nothing starts after the shared window closes, even if the full turn is still unused', async t => {
  const w = world(), proof = payment(w), id = proof.operationId;
  const {run, calls, reconciliation} = schedule(t, w, [id], () => proof);
  await run(42_000);
  assert.deepEqual(calls, []);
  assert.ok(reconciliation.heldStep(id));
  assert.equal(w.entry(id).payment, 'issued');
  await run();
  assert.deepEqual(calls, [[id, 60_000]]);
  assert.equal(w.entry(id).payment, 'done');
});

test('the cap ends a stalled passive read even if the reader ignores cancellation', async t => {
  const w = world(), proof = payment(w), id = proof.operationId;
  const rescue = setTimeout;
  let signal, finish, timer;
  const {run, reconciliation} = schedule(t, w, [id], (request, {elapse}) => {
    signal = request.signal;
    elapse(60_000);
    return new Promise(resolve => {
      finish = resolve;
      // Let an unbounded implementation finish without stranding the lock.
      timer = rescue(() => finish(proof), 500);
    });
  });
  try {
    await run();
    assert.ok(signal.aborted);
    assert.ok(reconciliation.heldStep(id));
  } finally { clearTimeout(timer); finish?.(proof); }
  assert.equal(w.entry(id).payment, 'issued');
  assert.equal(w.record(id, 'payment').settlements.length, 0);
});

test('changing the wallet history while waiting holds the original reservation', async t => {
  const w = world(), proof = payment(w), id = proof.operationId;
  const {run, calls, reconciliation} = schedule(t, w, [id], () => {
    w.saved.get(id).records.push({kind: 'native', state: 'dispatch-started'});
    return proof;
  });
  await run();
  assert.equal(w.entry(id).payment, 'issued');
  assert.equal(reconciliation.heldStep(id), 'retry-exhausted');
  assert.deepEqual(w.intents(id), []);
  assert.deepEqual(calls, [[id, 60_000]]);
});

test('a lost journal lock refuses even a verified answer', async t => {
  const w = world(), proof = payment(w), id = proof.operationId;
  const {run, calls} = schedule(t, w, [id], () => { w.loseOwner(); return proof; });
  await assert.rejects(run(), {code: 'purchase_lane_owner_required'});
  assert.equal(w.entry(id).payment, 'issued');
  assert.deepEqual(w.intents(id), []);
  assert.deepEqual(calls, [[id, 60_000]]);
});

test('an order with a different receipt cannot settle on the long read', async t => {
  const w = world(), proof = order(w, 'order', 'issued'), id = proof.operationId;
  const {run, reconciliation} = schedule(t, w, [id], (_, {elapse}) => {
    elapse(47_000);
    return {...proof, evidence: {...proof.evidence, txHash: 'a'.repeat(64)}};
  });
  await run();
  assert.equal(w.entry(id).agreementAnchor, 'issued');
  assert.equal(reconciliation.heldStep(id), 'anchor-readback-unavailable');
  assert.deepEqual(w.intents(id), []);
});
