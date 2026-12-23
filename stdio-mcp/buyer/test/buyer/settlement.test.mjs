import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {copyFileSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {PURCHASE, STAGES, binding, ceiling, code, decision, dem, executed, failCompletion, gate, order, proven, purchase,
  reserve, run, settle, world} from './settlement-fixture.mjs';

const OTHER = purchase('other');
const withheld = code('purchase_budget_reconciliation_required'), invalid = code('purchase_reservation_invalid');
const stale = code('purchase_settlement_stale_evidence'), badRequest = code('purchase_settlement_invalid_request');
const unproven = code('purchase_release_unproven'), idConflict = code('purchase_reservation_id_conflict');
const ownerRequired = code('purchase_lane_owner_required'), dayChanged = code('purchase_reservation_day_changed');
const refusal = name => Object.assign(Error(name), {code: name});
const keyOf = (purchaseId, stage) => JSON.stringify([purchaseId, stage]);
const events = (w, stage, purchaseId = PURCHASE) => w.ledger.keyed(keyOf(purchaseId, stage)).settlements.map(e => e.id);
const revoked = w => ({kind: 'revoked', bindingClosedRevision: w.journal.liveView().revision, clientOperation: 'cancelled'});
const reconcile = w => run(w, owner => w.lane.reconcileAtOpen(owner));
async function edit(w, change) {
  await w.journal.read();
  await w.journal.update(change);
}
function editLedger(w, change) {
  const file = JSON.parse(readFileSync(w.file));
  change(file);
  writeFileSync(w.file, JSON.stringify(file));
}

test('each settlement outcome keeps exactly its liability once, and a replay after a restart keeps it', async t => {
  const lookAlike = () => ({kind: 'failed-unused', feeOs: 0n, evidence: {unused: true}});
  const cases = [
    ['executed at the fee ceilings', STAGES, [['anchor', w => executed(w, 'anchor')], ['payment', w => executed(w, 'payment')]], 39n],
    ['executed with a verified 1 DEM fee', STAGES,
      [['anchor', w => executed(w, 'anchor', dem)], ['payment', w => executed(w, 'payment', dem)]], 5n],
    ['executed with the same fee unverified', STAGES,
      [['anchor', () => ({kind: 'executed', feeOs: dem})], ['payment', () => ({kind: 'executed', feeOs: dem})]], 39n],
    ['failed unused with a verified 1 DEM fee', STAGES,
      [['payment', w => proven(w, {kind: 'failed-unused', feeOs: dem, evidence: {receipt: 'none'}}, 'payment')]], 21n],
    ...['pending', 'unsigned-authorized', 'signed-held', 'dispatch-withheld'].map(state =>
      [`held ${state}`, STAGES, [['payment', () => ({kind: 'held', state})]], 39n]),
    ['unknown', STAGES, [['anchor', () => ({kind: 'unknown'})], ['payment', () => ({kind: 'unknown'})]], 39n],
    ['a look-alike unused object', STAGES, [['payment', lookAlike]], 39n],
    ['a look-alike the verifier rejects', STAGES, [['payment', w => proven(w, lookAlike(), 'payment', OTHER)]], 39n],
    ['a decline before the payment is bound', ['anchor'],
      [['anchor', w => executed(w, 'anchor')], ['payment', w => proven(w, revoked(w), 'payment'), 'purchase_reservation_unbound']], 39n],
    ['a verified decline after the payment is bound', STAGES, [['payment', w => proven(w, revoked(w), 'payment')]], 20n],
  ];
  for (const [name, bound, steps, total] of cases) {
    const w = await world(t);
    await reserve(w, PURCHASE, bound);
    const settleAll = () => run(w, async owner => {
      for (const [stage, outcome, refused] of steps) {
        const result = w.lane.settleStage(owner, decision(w, stage, outcome(w), {settlementId: `${stage}:${name}`}));
        if (refused) await assert.rejects(result, code(refused), name);
        else assert.equal((await result).stage, stage, name);
      }
    });
    await settleAll();
    assert.equal(w.spent(), total * dem, name);
    const settled = w.settles, before = w.bytes();
    w.reopen();
    assert.deepEqual((await reconcile(w)).unmatched, [], name);
    await settleAll();
    assert.equal(w.spent(), total * dem, name);
    assert.equal(w.settles, settled, name);
    assert.deepEqual(w.bytes(), before, name);
  }
});

test('a failed completion leaves one settlement and the retained debit intact', async t => {
  const w = await world(t);
  await reserve(w);
  const settlementId = 'anchor-executed';
  failCompletion(w, settlementId);
  const request = await run(w, async owner => {
    const made = decision(w, 'anchor', executed(w, 'anchor'), {settlementId});
    await assert.rejects(w.lane.settleStage(owner, made), code('completion_failed'));
    return made;
  });
  assert.deepEqual(w.intents().map(i => [i.state, i.historySeq, i.expectedRevision]),
    [['open', request.historySeq, request.expectedRevision]]);
  assert.deepEqual(events(w, 'anchor'), [settlementId]);
  const ledger = readFileSync(w.file), spent = w.spent(), revision = w.saved().revision;
  w.failing = false;
  w.reopen();
  for (let i = 0; i < 2; i++) await reconcile(w);
  assert.deepEqual(w.intents().map(i => i.state), ['done']);
  assert.equal(w.saved().revision, revision + 1);
  assert.equal(w.settles, 1);
  assert.deepEqual(readFileSync(w.file), ledger);
  assert.equal(w.spent(), spent);
});

test('verified execution keeps its debit, its replay writes nothing, and a fresh ID on the released stage refuses', async t => {
  const w = await world(t);
  await reserve(w);
  const settlementId = 'payment-executed';
  const record = await settle(w, 'payment', () => executed(w, 'payment'), {settlementId});
  assert.equal(record.released, true);
  assert.deepEqual(record.remaining, {priceOs: dem, networkFeeOs: ceiling, storageFeeOs: 0n});
  assert.equal(w.spent(), 39n * dem);
  const before = w.bytes();
  assert.deepEqual(await settle(w, 'payment', () => executed(w, 'payment'), {settlementId}), record);
  assert.deepEqual(w.bytes(), before);
  await assert.rejects(settle(w, 'payment', () => executed(w, 'payment'), {settlementId: 'payment-again'}),
    code('purchase_reservation_released'));
  assert.deepEqual(w.bytes(), before);
  await run(w, () => assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'payment'}), invalid));
  assert.equal(w.settles, 1);
});

test('an unknown anchor or payment dispatch keeps its stage maximum across a restart', async t => {
  const w = await world(t);
  await reserve(w);
  const before = w.bytes();
  for (const stage of STAGES) assert.equal((await settle(w, stage, {kind: 'unknown'})).revision, 0);
  assert.deepEqual(w.bytes(), before);
  w.reopen();
  const {matched, unmatched} = await reconcile(w);
  assert.deepEqual([matched.length, unmatched], [2, []]);
  assert.equal(w.spent(), 39n * dem);
  await run(w, () => { for (const stage of STAGES) w.lane.coverage({purchaseId: PURCHASE, stage}); });
  assert.deepEqual(w.bytes(), before);
});

test('an intent with no reservation and a reservation with no intent are reported at open and never released or reserved again', async t => {
  const w = await world(t);
  const lost = purchase('lost'), orphan = purchase('orphan');
  await reserve(w, lost, []);
  await reserve(w, orphan, []);
  editLedger(w, file => { file.keyedReservations = file.keyedReservations.filter(r => r.purchaseId !== lost); });
  await edit(w, doc => { doc.reservations = doc.reservations.filter(r => r.purchaseId !== orphan); });
  w.reopen();
  const before = w.bytes();
  for (let i = 0; i < 2; i++) {
    const {matched, unmatched} = await reconcile(w);
    assert.deepEqual(matched, []);
    assert.deepEqual(unmatched, [
      {purchaseId: lost, stage: 'anchor', reason: 'intent without record'},
      {purchaseId: orphan, stage: 'anchor', reason: 'record without intent'},
    ]);
  }
  assert.deepEqual(w.bytes(), before);
  assert.equal(w.spent(), 78n * dem);
  assert.equal(w.settles, 0);
});

test('reconciliation withholds the purchase until its completion commits', async t => {
  const w = await world(t, {cap: 1000n});
  const control = purchase('control');
  await reserve(w);
  await reserve(w, control);
  const settlementId = 'anchor-executed';
  failCompletion(w, settlementId);
  await assert.rejects(settle(w, 'anchor', () => executed(w, 'anchor'), {settlementId}), code('completion_failed'));
  const coverage = purchaseId => w.lane.coverage({purchaseId, stage: 'payment'});
  const before = w.bytes();
  await run(w, async owner => {
    await assert.rejects(w.lane.reconcileAtOpen(owner), code('completion_failed'));
    assert.throws(() => coverage(PURCHASE), withheld);
    assert.equal(coverage(control), undefined);
  });
  assert.deepEqual(w.bytes(), before);
  w.reopen();
  await run(w, () => {
    assert.throws(() => coverage(PURCHASE), withheld);
    assert.equal(coverage(control), undefined);
  });
  w.failing = false;
  const revision = w.saved().revision;
  const {matched, unmatched} = await run(w, async owner => {
    const result = await w.lane.reconcileAtOpen(owner);
    assert.equal(coverage(PURCHASE), undefined);
    return result;
  });
  assert.equal(w.saved().revision, revision + 1);
  assert.deepEqual(matched.map(r => `${r.purchaseId} ${r.stage}`).sort(),
    [control, PURCHASE].flatMap(id => STAGES.map(stage => `${id} ${stage}`)).sort());
  assert.deepEqual(unmatched, []);
  assert.equal(w.settles, 1);

  // An open intent with no ledger event, and a mismatch tied to no single stage, are listed as unmatched.
  const lost = purchase('lost'), closed = purchase('closed');
  await reserve(w, lost);
  await reserve(w, closed);
  w.ledgerRefusal = refusal('purchase_reservation_invalid_retention');
  w.fault = (_, after) => { if (after.some(i => i.state === 'closed-refused')) throw Error('closure write failed'); };
  await assert.rejects(settle(w, 'payment', () => executed(w, 'payment', ceiling, lost), {purchaseId: lost}), withheld);
  w.fault = null;
  await edit(w, doc => {
    Object.assign(doc.reservations.find(r => r.purchaseId === closed && r.stage === 'payment'), {state: 'closed-refused', code: 'x'});
  });
  w.reopen();
  const later = await reconcile(w);
  assert.deepEqual(later.unmatched, [
    {purchaseId: lost, stage: 'payment', reason: 'settlement intent absent from history'},
    {purchaseId: closed, stage: null, reason: 'binding on a closed reservation'},
  ]);
  assert.equal(later.matched.length, 4);

  // A reconciliation queued behind a settlement starts only after the settlement's promise settles.
  const pause = gate();
  await run(w, async owner => {
    w.hold = {when: 'before', ...pause};
    const settling = w.lane.settleStage(owner, decision(w, 'payment', executed(w, 'payment', ceiling, control), {purchaseId: control}));
    await pause.reached;
    let reconciled = false;
    const reconciling = w.lane.reconcileAtOpen(owner).then(() => { reconciled = true; });
    await new Promise(setImmediate);
    assert.equal(reconciled, false);
    pause.release();
    await settling;
    await reconciling;
    assert.equal(reconciled, true);
  });
});

test('the day total holds after each settlement and its replay, and a debit outside the reservation rows is kept', async t => {
  const w = await world(t);
  w.ledger.reserve({priceOs: dem, networkFeeOs: 0n, storageFeeOs: 0n}, 'legacy transfer');
  editLedger(w, file => { file.days['1970-01-01'] = String(BigInt(file.days['1970-01-01']) + 2n * dem); });
  await reserve(w);
  const outside = 3n * dem;
  let total = outside + 39n * dem;
  assert.equal(w.spent(), total);
  for (const stage of STAGES) {
    for (let i = 0; i < 2; i++) await settle(w, stage, () => executed(w, stage, dem), {settlementId: `${stage}-actual-fee`});
    total -= 17n * dem;
    assert.equal(w.spent(), total);
  }
  w.reopen();
  assert.equal(w.ledger.spentToday(), outside + 5n * dem);
  assert.equal(JSON.parse(readFileSync(w.file)).reservations.length, 1);
  assert.equal(w.settles, 2);
});

test('a newer client event or another journal revision seen before the intent write refuses stale evidence and changes nothing', async t => {
  const w = await world(t);
  await reserve(w);
  const before = w.bytes();
  await run(w, async owner => {
    const request = decision(w, 'payment', executed(w, 'payment', dem));
    w.seq++;
    await assert.rejects(w.lane.settleStage(owner, request), stale);
    const revision = w.journal.liveView().revision;
    for (const fences of [{expectedRevision: revision - 1}, {expectedRevision: revision + 1}, {historySeq: w.seq + 1}])
      await assert.rejects(w.lane.settleStage(owner, decision(w, 'payment', executed(w, 'payment', dem), fences)), stale);
  });
  assert.deepEqual(w.bytes(), before);
  assert.equal(w.spent(), 39n * dem);
  assert.equal(w.settles, 0);
});

test('a history event or another write while the settlement intent is written refuses stale evidence before the ledger', async t => {
  for (const [when, change] of [['before', 'write'], ['after', 'event'], ['after', 'write'], ['after', 'end']]) {
    const w = await world(t);
    await reserve(w);
    await reserve(w, OTHER, ['anchor']);
    const ledger = readFileSync(w.file), pause = gate();
    let settling;
    await run(w, async owner => {
      w.hold = {when, ...pause};
      settling = w.lane.settleStage(owner, decision(w, 'payment', executed(w, 'payment', dem)));
      await pause.reached;
      if (change === 'end') return;
      if (change === 'event') w.seq++;
      else await w.lane.bindReservedWrite(owner, {purchaseId: OTHER, stage: 'payment', ...binding(OTHER, 'payment')});
      pause.release();
      await assert.rejects(settling, stale, change);
    });
    if (change === 'end') {
      pause.release();
      await assert.rejects(settling, withheld);
    }
    assert.deepEqual(readFileSync(w.file), ledger, change);
    assert.equal(w.settles, 0);
    assert.equal(w.spent(), 78n * dem);
    assert.deepEqual(w.intents().map(i => [i.state, i.code]),
      [change === 'end' ? ['open', undefined] : ['closed-refused', 'purchase_settlement_stale_evidence']], change);
  }
});

test('a replay with other fence values returns the settled record without a write, and a changed amount or release conflicts', async t => {
  const w = await world(t);
  await reserve(w);
  const seq = w.seq, settlementId = `p:payment:${seq}:executed`;
  const revision = await run(w, () => w.journal.liveView().revision);
  const first = await settle(w, 'payment', () => executed(w, 'payment'), {settlementId});
  w.reopen();
  await reconcile(w);
  const before = w.bytes(), spent = w.spent(), reads = w.read;
  await run(w, async owner => {
    const current = w.journal.liveView().revision;
    assert.ok(current >= revision + 2);
    for (const fences of [{expectedRevision: current}, {expectedRevision: revision, historySeq: seq + 3}])
      assert.deepEqual(await w.lane.settleStage(owner, decision(w, 'payment', executed(w, 'payment'), {settlementId, ...fences})), first);
  });
  assert.equal(w.read, reads);
  assert.deepEqual(w.bytes(), before);
  assert.equal(w.spent(), spent);
  assert.deepEqual(w.intents().map(i => [i.historySeq, i.expectedRevision, i.state]), [[seq, revision, 'done']]);
  const unused = () => proven(w, {kind: 'failed-unused', feeOs: ceiling, evidence: {receipt: 'none'}}, 'payment');
  await assert.rejects(settle(w, 'payment', unused, {settlementId}), idConflict);
  assert.deepEqual(w.bytes(), before);
  assert.equal(w.settles, 1);

  // Only the release decision differs from a recorded held settlement under the same ID.
  const flag = await world(t);
  await reserve(flag);
  const full = {priceOs: dem, networkFeeOs: ceiling, storageFeeOs: 0n};
  await run(flag, async owner => {
    flag.ledger.settle(keyOf(PURCHASE, 'payment'), 'kept', full, {release: false});
    await flag.journal.updateUnderOwner(owner, doc => {
      doc.settlementIntents = [{intentId: 'seeded', purchaseId: PURCHASE, key: keyOf(PURCHASE, 'payment'), stage: 'payment',
        settlementId: 'kept', retained: {priceOs: String(dem), networkFeeOs: String(ceiling), storageFeeOs: '0'}, release: false,
        historySeq: flag.seq, expectedRevision: 3, state: 'done'}];
    });
  });
  const seeded = flag.bytes();
  await assert.rejects(settle(flag, 'payment', () => executed(flag, 'payment'), {settlementId: 'kept'}), idConflict);
  assert.deepEqual(flag.bytes(), seeded);

  // After a definite completion fault a different ID waits for reconciliation; the exact decision completes once.
  const fault = await world(t);
  await reserve(fault);
  failCompletion(fault, 'complete-me');
  const original = await run(fault, async owner => {
    const made = decision(fault, 'payment', executed(fault, 'payment'), {settlementId: 'complete-me'});
    await assert.rejects(fault.lane.settleStage(owner, made), code('completion_failed'));
    return made;
  });
  fault.failing = false;
  await assert.rejects(settle(fault, 'payment', () => executed(fault, 'payment'), {settlementId: 'another'}), withheld);
  const open = fault.saved().revision;
  await settle(fault, 'payment', () => executed(fault, 'payment'), {settlementId: 'complete-me'});
  assert.equal(fault.saved().revision, open + 1);
  assert.deepEqual(fault.intents().map(i => [i.state, i.historySeq, i.expectedRevision]),
    [['done', original.historySeq, original.expectedRevision]]);
  assert.equal(fault.settles, 1);

  // Two queued decisions under one ID: equal ones settle once; with other retained parts the second conflicts.
  for (const second of [ceiling, dem]) {
    const q = await world(t);
    await reserve(q);
    const results = await run(q, owner => Promise.allSettled([ceiling, second].map(feeOs =>
      q.lane.settleStage(owner, decision(q, 'payment', executed(q, 'payment', feeOs), {settlementId: 'queued'})))));
    assert.equal(results[0].status, 'fulfilled');
    if (second === ceiling) assert.deepEqual(results[1], results[0]);
    else assert.equal(results[1].reason.code, 'purchase_reservation_id_conflict');
    assert.equal(q.intents().length, 1);
    assert.equal(q.settles, 1);
  }
});

test('an SDK readback without an actual fee keeps the stage fee ceiling, and a caller fee or look-alike evidence cannot lower it', async t => {
  const w = await world(t);
  await reserve(w);
  const before = w.bytes();
  await settle(w, 'payment', {kind: 'executed', feeOs: 0n});
  await settle(w, 'payment', {kind: 'failed-unused', feeOs: 0n, evidence: {unused: true}});
  assert.deepEqual(w.bytes(), before);
  const record = await settle(w, 'payment', () => executed(w, 'payment'));
  assert.deepEqual(record.remaining, {priceOs: dem, networkFeeOs: ceiling, storageFeeOs: 0n});
  assert.equal(w.spent(), 39n * dem);
});

test('after reopen only a result verified for the retained purchase, operation, stage and write releases its allowance', async t => {
  const w = await world(t);
  await reserve(w);
  await reserve(w, OTHER);
  w.reopen();
  const before = w.bytes(), bound = binding(PURCHASE, 'payment');
  const unused = () => ({kind: 'failed-unused', feeOs: dem, evidence: {receipt: 'none'}});
  for (const changed of [{purchaseId: OTHER}, {operationId: 'pay-elsewhere'}, {stage: 'anchor'}, {reservedWriteId: 'dem-transfer:else:7'}]) {
    const outcome = unused();
    w.proofs.set(outcome, {purchaseId: PURCHASE, stage: 'payment', ...bound, ...changed});
    assert.equal((await settle(w, 'payment', outcome)).released, false);
  }
  assert.deepEqual(w.bytes(), before);
  const record = await settle(w, 'payment', () => proven(w, unused(), 'payment'));
  assert.deepEqual(record.remaining, {priceOs: 0n, networkFeeOs: dem, storageFeeOs: 0n});
  assert.equal(w.spent(), 60n * dem);
  await edit(w, doc => { doc.reservations.find(r => r.purchaseId === OTHER && r.stage === 'anchor').binding = binding(PURCHASE, 'anchor'); });
  w.reopen();
  const duplicated = w.bytes();
  await assert.rejects(settle(w, 'anchor', () => executed(w, 'anchor', dem)), withheld);
  await run(w, () => assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'anchor'}), withheld));
  assert.deepEqual(w.bytes(), duplicated);
});

test('a typed ledger refusal closes its settlement intent with that code, and a failed closure leaves the intent open', async t => {
  for (const name of ['purchase_reservation_invalid_retention', 'purchase_reservation_id_conflict', 'purchase_reservation_released',
    'purchase_reservation_missing']) {
    const w = await world(t);
    await reserve(w);
    const ledger = readFileSync(w.file);
    w.ledgerRefusal = refusal(name);
    await assert.rejects(settle(w, 'payment', () => executed(w, 'payment')), code(name));
    assert.deepEqual(readFileSync(w.file), ledger);
    assert.deepEqual(w.intents().map(i => [i.state, i.code]), [['closed-refused', name]]);
    w.reopen();
    const {matched, unmatched} = await reconcile(w);
    assert.deepEqual([matched.length, unmatched], [2, []]);
  }
  const w = await world(t);
  await reserve(w);
  w.ledgerRefusal = refusal('purchase_reservation_invalid_retention');
  w.fault = (_, after) => { if (after.some(i => i.state === 'closed-refused')) throw Error('closure write failed'); };
  await assert.rejects(settle(w, 'payment', () => executed(w, 'payment')), withheld);
  assert.deepEqual(w.intents().map(i => i.state), ['open']);
  assert.deepEqual(events(w, 'payment'), []);
  assert.equal(w.spent(), 39n * dem);
});

test('each malformed settlement request refuses with its code and writes nothing', async t => {
  const w = await world(t);
  await reserve(w, PURCHASE, ['anchor']);
  const before = w.bytes();
  const request = await run(w, async owner => {
    const valid = () => decision(w, 'anchor', executed(w, 'anchor'));
    const outcome = changes => r => ({...r, outcome: changes});
    const variants = [
      r => ({...r, purchaseId: ''}), r => ({...r, purchaseId: 'p'.repeat(257)}), r => ({...r, stage: 'refund'}),
      r => ({...r, settlementId: ''}), r => ({...r, settlementId: 's'.repeat(257)}), r => ({...r, settlementId: 'unsent:anchor:1'}),
      r => ({...r, historySeq: -1}), r => ({...r, historySeq: 1.5}), r => ({...r, expectedRevision: '3'}), r => ({...r, extra: true}),
      r => { const rest = {...r}; delete rest.outcome; return rest; }, () => null, () => [],
      outcome(null), outcome({kind: 'refund'}), outcome({kind: 'constructor'}), outcome({kind: 'held', state: 'sent'}),
      outcome({kind: 'executed', feeOs: 1}), outcome({kind: 'executed', feeOs: -1n}), outcome({kind: 'executed', feeOs: 1n, extra: 1}),
      outcome({kind: 'failed-unused', feeOs: 1n}), outcome({kind: 'failed-unused', feeOs: 1n, evidence: null}),
      outcome({kind: 'unknown', note: 1}), outcome({kind: 'revoked', clientOperation: 'cancelled'}),
      ...[-1, 1.5, '0', 1000].map(bindingClosedRevision => outcome({kind: 'revoked', bindingClosedRevision, clientOperation: 'cancelled'})),
      outcome({kind: 'revoked', bindingClosedRevision: 0, clientOperation: 'declined'}),
    ];
    for (const variant of variants) {
      let result;
      assert.doesNotThrow(() => { result = w.lane.settleStage(owner, variant(valid())); });
      await assert.rejects(result, badRequest);
    }
    await assert.rejects(w.lane.settleStage(owner, decision(w, 'payment', executed(w, 'payment'))), code('purchase_reservation_unbound'));
    return valid();
  });
  assert.deepEqual(w.bytes(), before);
  const dead = await run(w, owner => owner);
  await assert.rejects(w.lane.settleStage(dead, request), ownerRequired);
  // A binding changed after the evidence was verified no longer matches it, so the debit stays.
  await edit(w, doc => { doc.reservations.find(r => r.stage === 'anchor').binding.reservedWriteId = 'f'.repeat(64); });
  w.reopen();
  const changed = w.bytes();
  assert.equal((await settle(w, 'anchor', () => executed(w, 'anchor', dem))).released, false);
  assert.deepEqual(w.bytes(), changed);
  assert.equal(w.settles, 0);
});

test('the settlement section loads through the real validator, reads back deep-frozen, and refuses unknown keys', async t => {
  const w = await world(t);
  const savedId = 'pur_SAVED00000000000';
  const entry = {termsHash: 'a'.repeat(64), state: 'started', reservation: savedId, payee: '0x' + 'a'.repeat(64),
    amountOs: String(dem), feeCeilingOs: String(ceiling), agreementAnchor: 'done', payment: 'approved'};
  await edit(w, doc => {
    doc.entries[savedId] = entry;
    doc.store = {identity: 'a'.repeat(32)};
  });
  await reserve(w);
  const older = w.saved();
  assert.equal(Object.hasOwn(older, 'settlementIntents'), false);
  await run(w, () => {
    const view = w.journal.liveView();
    assert.deepEqual(view.settlementIntents, []);
    assert.ok(Object.isFrozen(view.settlementIntents));
  });
  const longId = 'p'.repeat(256), settlementId = 's'.repeat(256);
  const pay = {operationId: 'o'.repeat(256), reservedWriteId: 'dem-transfer:w:7'};
  await run(w, async owner => {
    await w.lane.reserveForPurchase(owner, order(longId));
    await w.lane.bindReservedWrite(owner, {purchaseId: longId, stage: 'payment', ...pay});
  });
  const outcome = {kind: 'executed', feeOs: ceiling};
  w.proofs.set(outcome, {purchaseId: longId, stage: 'payment', ...pay});
  await settle(w, 'payment', outcome, {purchaseId: longId, settlementId});
  w.reopen();
  await run(w, () => {
    const [row] = w.journal.liveView().settlementIntents;
    assert.deepEqual([row.purchaseId, row.settlementId, row.state], [longId, settlementId, 'done']);
    assert.ok(Object.isFrozen(row.retained));
  });
  const saved = w.saved();
  assert.deepEqual([saved.entries, saved.store], [older.entries, older.store]);
  await assert.rejects(settle(w, 'payment', outcome, {purchaseId: longId, settlementId: settlementId + 's'}), badRequest);
  for (const [damage, refused] of [
    [row => { row.note = 'x'; }, 'purchase_journal_field_unknown'],
    [row => { row.code = 'x'; }, 'purchase_journal_unreadable'],
    [row => { row.state = 'closed-refused'; }, 'purchase_journal_unreadable'],
    [row => { row.retained.priceOs = '01'; }, 'purchase_journal_unreadable'],
    [row => { row.release = 'true'; }, 'purchase_journal_unreadable'],
  ]) {
    const doc = structuredClone(saved);
    damage(doc.settlementIntents[0]);
    writeFileSync(w.journalFile, JSON.stringify(doc));
    await assert.rejects(createPurchaseJournal({keystorePath: w.keystorePath}).read(), code(refused));
  }
});

test('reconciliation reports each kind of mismatch with its stage and lists every record of a matched purchase', async t => {
  const w = await world(t, {cap: 1000n});
  const names = ['matched', 'intent', 'record', 'amounts', 'event', 'move', 'binding', 'lost'];
  const ids = Object.fromEntries(names.map(name => [name, purchase(name)]));
  for (const id of Object.values(ids)) await reserve(w, id);
  editLedger(w, file => { file.keyedReservations = file.keyedReservations.filter(r => r.purchaseId !== ids.intent); });
  w.ledger.settle(keyOf(ids.event, 'payment'), 'stray', {priceOs: dem, networkFeeOs: ceiling, storageFeeOs: 0n}, {release: false});
  await edit(w, doc => {
    doc.reservations = doc.reservations.filter(r => r.purchaseId !== ids.record);
    doc.reservations.find(r => r.purchaseId === ids.amounts && r.stage === 'anchor').parts.storageFeeOs = '1';
    doc.reservations.find(r => r.purchaseId === ids.binding && r.stage === 'anchor').binding = {operationId: 'start'};
    doc.moves = [{key: keyOf(ids.move, 'anchor'), stage: 'anchor', moveId: 'resume:anchor', state: 'open'}];
  });
  w.ledgerRefusal = refusal('purchase_reservation_invalid_retention');
  w.fault = (_, after) => { if (after.some(i => i.state === 'closed-refused')) throw Error('closure write failed'); };
  await assert.rejects(settle(w, 'payment', () => executed(w, 'payment', ceiling, ids.lost), {purchaseId: ids.lost}), withheld);
  w.fault = null;
  w.reopen();
  const before = w.bytes();
  const {matched, unmatched} = await reconcile(w);
  assert.deepEqual(matched.map(r => [r.purchaseId, r.stage]), [[ids.matched, 'anchor'], [ids.matched, 'payment']]);
  assert.deepEqual(Object.fromEntries(unmatched.map(({purchaseId, stage, reason}) => [names.find(n => ids[n] === purchaseId), [stage, reason]])), {
    intent: ['anchor', 'intent without record'],
    record: ['anchor', 'record without intent'],
    amounts: ['anchor', 'amounts differ'],
    event: ['payment', 'settlement without journal entry'],
    move: ['anchor', 'move absent from history'],
    binding: ['anchor', 'binding incomplete or duplicated'],
    lost: ['payment', 'settlement intent absent from history'],
  });
  assert.deepEqual(w.bytes(), before);
  editLedger(w, file => { file.version = 3; });
  await assert.rejects(reconcile(w), withheld);
});

test('a lane without either reader keeps full liability for a verified release and writes nothing; with both it releases', async t => {
  for (const omit of [['isVerifiedEvidence'], ['currentHistorySeq']]) {
    const w = await world(t, {omit});
    await reserve(w);
    const before = w.bytes();
    for (const outcome of [{kind: 'held', state: 'pending'}, {kind: 'unknown'}, () => executed(w, 'payment', dem)])
      await settle(w, 'payment', outcome);
    assert.deepEqual(w.bytes(), before, omit[0]);
  }
  const w = await world(t);
  await reserve(w);
  await settle(w, 'payment', () => executed(w, 'payment', dem));
  assert.equal(w.verified, 1);
  assert.equal(w.read, 2);
  assert.equal(w.spent(), 22n * dem);
});

test('every settlement and release write runs under a live lock owner and never through a plain update', async t => {
  const proof = {};
  const w = await world(t, {readUnsentStart: (_, purchaseId) => proof.of(purchaseId)});
  await reserve(w);
  await reserve(w, OTHER, []);
  const revision = w.saved().revision;
  proof.of = purchaseId => startProof(purchaseId, revision);
  failCompletion(w, 'first');
  await assert.rejects(settle(w, 'payment', () => executed(w, 'payment', dem), {settlementId: 'first'}), code('completion_failed'));
  w.failing = false;
  await reconcile(w);
  w.ledgerRefusal = refusal('purchase_reservation_released');
  await assert.rejects(settle(w, 'anchor', () => executed(w, 'anchor'), {settlementId: 'refused'}), code('purchase_reservation_released'));
  await run(w, owner => w.lane.releaseUnsentStart(owner, unsentRequest(OTHER, revision)));
  assert.equal(w.plainUpdates, 0);
  assert.deepEqual(w.intents().map(i => i.state), ['done', 'closed-refused', 'done', 'done']);
  const {request, dead} = await run(w, owner => ({request: decision(w, 'anchor', executed(w, 'anchor')), dead: owner}));
  const before = w.bytes();
  await assert.rejects(w.lane.settleStage(dead, request), ownerRequired);
  await assert.rejects(w.lane.reconcileAtOpen(dead), ownerRequired);
  await assert.rejects(w.lane.releaseUnsentStart(dead, unsentRequest(OTHER, revision)), ownerRequired);
  assert.deepEqual(w.bytes(), before);
  w.wrapped.updateUnderOwner = (_, mutator) => w.journal.update(mutator);
  await assert.rejects(settle(w, 'anchor', () => executed(w, 'anchor')), code('journal_update_not_locked'));
  assert.deepEqual(w.bytes(), before);
});

test('after a matched release the released stage refuses step authority while the open stage rolls over and registers', async t => {
  const w = await world(t);
  await reserve(w);
  const step = {purchaseId: PURCHASE, operationId: 'step', stages: STAGES};
  const covers = stage => w.lane.coverage({purchaseId: PURCHASE, stage});
  await run(w, async owner => {
    const handle = w.lane.registerStep(owner, step);
    await w.lane.settleStage(owner, decision(w, 'anchor', executed(w, 'anchor', dem)));
    const after = w.bytes();
    const otherWrite = {purchaseId: PURCHASE, stage: 'anchor', ...binding(PURCHASE, 'anchor'), reservedWriteId: 'f'.repeat(64)};
    for (const day of ['same', 'next']) {
      if (day === 'next') w.now += 86_400_000;
      assert.throws(() => handle.stillCovers('anchor'), invalid);
      assert.throws(() => w.lane.egressAllowed({operationId: 'step', stage: 'anchor'}), invalid);
      await assert.rejects(w.lane.bindReservedWrite(owner, otherWrite), invalid);
      const refused = day === 'same' ? invalid : dayChanged;
      assert.throws(() => covers('anchor'), refused);
      assert.throws(() => w.lane.registerStep(owner, {...step, operationId: 'again', stages: ['anchor']}), refused);
      assert.deepEqual(w.bytes(), after);
    }
    w.now -= 86_400_000;
    handle.stillCovers('payment');
    covers('payment');
    w.now += 86_400_000;
    await w.lane.rolloverIfDue(owner, {purchaseId: PURCHASE, moveId: 'next-day'});
    w.lane.registerStep(owner, {...step, operationId: 'next', stages: ['payment']}).stillCovers('payment');
    covers('payment');
  });
  assert.equal(w.spent('1970-01-01'), 3n * dem);
  assert.equal(w.spent('1970-01-02'), 19n * dem);
  assert.deepEqual(w.saved().moves.map(m => [m.stage, m.state]), [['payment', 'done']]);
});

test('a stage settled after both stages moved to a new day lowers only the new day, once, also after a stop before its completion', async t => {
  for (const stopped of [false, true]) {
    const w = await world(t), settlementId = `${PURCHASE}:payment:5:executed`;
    await reserve(w);
    const reserved = w.spent('1970-01-01');
    w.now += 86_400_000;
    await run(w, owner => w.lane.rolloverIfDue(owner, {purchaseId: PURCHASE, moveId: 'next-day'}));
    assert.deepEqual(w.saved().moves.map(m => [m.stage, m.state]), STAGES.map(stage => [stage, 'done']));
    const dayOne = w.spent('1970-01-01'), anchor = w.ledger.keyed(keyOf(PURCHASE, 'anchor'));
    assert.deepEqual([reserved, dayOne, w.spent('1970-01-02')], [39n * dem, 0n, 39n * dem]);
    const pay = () => settle(w, 'payment', executed(w, 'payment', dem), {settlementId});
    if (stopped) {
      failCompletion(w, settlementId);
      await assert.rejects(pay(), code('completion_failed'));
      w.failing = false;
      w.reopen();
      assert.deepEqual(w.intents().map(i => i.state), ['open']);
      assert.deepEqual((await reconcile(w)).unmatched, []);
    } else await pay();
    const settled = () => assert.deepEqual([w.spent('1970-01-01'), w.spent('1970-01-02'), w.ledger.keyed(keyOf(PURCHASE, 'anchor')), w.intents().map(i => i.state), events(w, 'payment')],
      [dayOne, 22n * dem, anchor, ['done'], [settlementId]], `stopped: ${stopped}`);
    settled();
    const before = w.bytes();
    await assert.doesNotReject(pay(), 'the same settlement again changes nothing');
    settled();
    assert.deepEqual([w.bytes(), w.settles], [before, 1]);
  }
});

test('a write that failed unused frees its storage reserve, and a later purchase can use it', async t => {
  const w = await world(t, {cap: 76n});
  await reserve(w);
  await settle(w, 'anchor', proven(w, {kind: 'failed-unused', feeOs: ceiling, evidence: {receipt: 'none'}}, 'anchor'));
  // The fee ceiling stays charged. Without the free reserve the two purchases need 78 DEM.
  assert.deepEqual(w.ledger.keyed(keyOf(PURCHASE, 'anchor')).remaining, {priceOs: 0n, networkFeeOs: ceiling, storageFeeOs: 0n});
  assert.deepEqual([w.spent(), w.intents()[0].retained.storageFeeOs], [37n * dem, '0']);
  await reserve(w, OTHER);
  assert.equal(w.spent(), 76n * dem);
});

test('the lane returned by the factory is frozen with the six reservation methods plus settlement, unsent release and reconciliation, each returning a promise', async t => {
  const w = await world(t);
  const {lane} = w;
  assert.ok(Object.isFrozen(lane));
  for (const name of ['reserveForPurchase', 'bindReservedWrite', 'rolloverIfDue', 'coverage', 'registerStep', 'egressAllowed',
    'settleStage', 'releaseUnsentStart', 'reconcileAtOpen']) assert.equal(typeof lane[name], 'function', name);
  await reserve(w);
  await run(w, async owner => {
    for (const [call, refused] of [[() => lane.settleStage(owner, {}), badRequest], [() => lane.releaseUnsentStart(owner, {}), unproven]]) {
      let result;
      assert.doesNotThrow(() => { result = call(); });
      assert.ok(result instanceof Promise);
      await assert.rejects(result, refused);
    }
    const reconciled = lane.reconcileAtOpen(owner);
    assert.ok(reconciled instanceof Promise);
    assert.equal((await reconciled).matched.length, 2);
    const settled = lane.settleStage(owner, decision(w, 'payment', executed(w, 'payment', dem)));
    assert.ok(settled instanceof Promise);
    assert.equal((await settled).released, true);
  });
  assert.deepEqual([w.verified, w.read], [1, 2]);
});

const TIME = '2026-03-01T00:00:00.000Z';
/** A terminal Start with no wallet anchor attempt and its closed Approval 1 at `revision`. */
function startProof(purchaseId, revision, {walletAnchor} = {}) {
  const operationId = binding(purchaseId, 'anchor').operationId;
  return {
    operation: {id: operationId, status: 'cancelled',
      state: {protocol: {stage: 'identity', listing: {}, attempts: [], ...(walletAnchor === null && {walletAnchor})}}},
    history: [{seq: 1, at: TIME, type: 'created', data: {status: 'agreement_pending'}}, {seq: 2, at: TIME, type: 'cancelled', data: {}}],
    approval1: {purchaseId, operationId, closed: true, revision},
  };
}
const unsentRequest = (purchaseId, revision) =>
  ({purchaseId, operationId: binding(purchaseId, 'anchor').operationId, bindingClosedRevision: revision});
async function unsentWorld(t) {
  const reader = {calls: 0};
  const w = await world(t, {readUnsentStart(owner, purchaseId) {
    reader.calls++;
    assert.equal(w.journal.isLive(owner), true);
    return reader.proof(purchaseId);
  }});
  w.reader = reader;
  return w;
}
const anchorIntent = seq => ({seq, at: TIME, type: 'protocol_wallet_anchor_intent', data: {}});
const notIssued = seq => ({seq, at: TIME, type: 'protocol_wallet_anchor_not_issued', data: {reason: 'wallet-fenced'}});

test('a closed unsent Start releases both stages only on durable proof', async t => {
  const proofChanges = {
    'an absent reader': () => undefined,
    'a reader that throws': () => { throw Error('unavailable'); },
    'another operation': p => { p.operation.id = 'start-elsewhere'; },
    'a status that is not terminal': p => { p.operation.status = 'agreement_pending'; },
    'a missing protocol': p => { delete p.operation.state.protocol; },
    'a wallet anchor': p => { p.operation.state.protocol.walletAnchor = {logicalAddress: 'a'}; },
    'an explicit undefined anchor': p => { p.operation.state.protocol.walletAnchor = undefined; },
    'an inherited anchor': p => {
      const own = {...p.operation.state.protocol};
      delete own.walletAnchor;
      p.operation.state.protocol = Object.assign(Object.create({walletAnchor: null}), own);
    },
    'an empty history': p => { p.history = []; },
    'a gapped history': p => { p.history[1].seq = 3; },
    'a history without its creation': p => { p.history[0].type = 'status'; },
    'an anchor intent': p => { p.history.push(anchorIntent(3)); },
    'an anchor intent answered not issued': p => { p.history.push(anchorIntent(3), notIssued(4)); },
    'an orphan answer': p => { p.history.push(notIssued(3)); },
    'an anchored agreement': p => { Object.assign(p.operation.state.protocol, {stage: 'agreement-anchored', agreement: {hash: 'a'}}); },
    'an anchored attempt': p => { p.operation.state.protocol.attempts.push({step: 'agreement', outcome: 'anchored'}); },
    'an anchored event': p => { p.history.push({seq: 3, at: TIME, type: 'protocol_agreement', data: {outcome: 'anchored'}}); },
    'an open approval': p => { p.approval1.closed = false; },
    'a foreign approval': p => { p.approval1.purchaseId = OTHER; },
    'a changed close revision': p => { p.approval1.revision -= 1; },
    'an extra approval field': p => { p.approval1.note = 'x'; },
  };
  for (const walletAnchor of [undefined, null]) {
    const w = await unsentWorld(t);
    await reserve(w, OTHER);
    await reserve(w, PURCHASE, []);
    const revision = w.saved().revision, request = unsentRequest(PURCHASE, revision);
    const before = w.bytes();
    await run(w, async owner => {
      for (const changed of [{extra: 1}, {bindingClosedRevision: -1}, {bindingClosedRevision: revision + 1}, {operationId: ''}]) {
        w.reader.proof = id => startProof(id, revision, {walletAnchor});
        await assert.rejects(w.lane.releaseUnsentStart(owner, {...request, ...changed}), unproven, JSON.stringify(changed));
      }
      const partial = {...request};
      delete partial.purchaseId;
      await assert.rejects(w.lane.releaseUnsentStart(owner, partial), unproven);
      for (const [name, change] of Object.entries(proofChanges)) {
        w.reader.proof = id => {
          const proof = startProof(id, revision, {walletAnchor});
          return change.length ? (change(proof), proof) : change();
        };
        await assert.rejects(w.lane.releaseUnsentStart(owner, request), unproven, name);
      }
      w.reader.proof = id => startProof(id, revision + 5, {walletAnchor});
      await assert.rejects(w.lane.releaseUnsentStart(owner, {...request, bindingClosedRevision: revision + 5}), unproven);
      await assert.rejects(w.lane.settleStage(owner, decision(w, 'payment', proven(w, revoked(w), 'payment'))),
        code('purchase_reservation_unbound'));
    });
    assert.deepEqual(w.bytes(), before);
    w.reader.proof = id => startProof(id, revision, {walletAnchor});
    w.now += 86_400_000;
    const pair = await run(w, owner => w.lane.releaseUnsentStart(owner, request));
    assert.equal(w.spent('1970-01-01'), 39n * dem);
    for (const stage of STAGES) {
      assert.deepEqual([pair[stage].released, pair[stage].remaining], [true, {priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n}]);
      assert.deepEqual(events(w, stage), [`unsent:${stage}:${revision}`]);
      assert.deepEqual(events(w, stage, OTHER), []);
    }
    assert.deepEqual(w.intents().map(i => [i.stage, i.state, i.release]), [['anchor', 'done', true], ['payment', 'done', true]]);
    const released = w.bytes();
    await run(w, async owner => {
      // The release happened on the next day, so the ledger answers with the day first.
      assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'payment'}), dayChanged);
      await assert.rejects(w.lane.bindReservedWrite(owner, {purchaseId: PURCHASE, stage: 'anchor', ...binding(PURCHASE, 'anchor')}), dayChanged);
      w.now -= 86_400_000;
      assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'payment'}), invalid);
      await assert.rejects(w.lane.bindReservedWrite(owner, {purchaseId: PURCHASE, stage: 'anchor', ...binding(PURCHASE, 'anchor')}), invalid);
      w.now += 86_400_000;
    });
    assert.deepEqual(w.bytes(), released);
    w.reopen();
    await reserve(w, purchase('later'), []);
    const done = w.bytes();
    assert.deepEqual(await run(w, owner => w.lane.releaseUnsentStart(owner, request)), pair);
    assert.deepEqual(w.bytes(), done);
    assert.equal(w.settles, 2);
  }

  // Pairs that are not one untouched reservation with an unbound payment stay charged.
  for (const [name, setup] of [
    ['a bound payment', async w => reserve(w, PURCHASE, STAGES)],
    ['an anchor bound to another operation', async w => {
      await reserve(w, PURCHASE, []);
      await run(w, owner => w.lane.bindReservedWrite(owner, {purchaseId: PURCHASE, stage: 'anchor', ...binding(OTHER, 'anchor')}));
    }],
    ['a missing stage', async w => {
      await reserve(w, PURCHASE, []);
      editLedger(w, file => { file.keyedReservations.pop(); });
    }],
    ['an earlier settlement', async w => {
      await reserve(w, PURCHASE, ['anchor']);
      await settle(w, 'anchor', () => executed(w, 'anchor'));
    }],
  ]) {
    const w = await unsentWorld(t);
    await setup(w);
    const revision = w.saved().revision, before = w.bytes();
    w.reader.proof = id => startProof(id, revision);
    await assert.rejects(run(w, owner => w.lane.releaseUnsentStart(owner, unsentRequest(PURCHASE, revision))), unproven, name);
    assert.deepEqual(w.bytes(), before, name);
  }

  // A changed history during the paired write stops before either debit; queued calls repeat every check.
  const w = await unsentWorld(t);
  await reserve(w, PURCHASE, ['anchor']);
  const revision = w.saved().revision, request = unsentRequest(PURCHASE, revision);
  w.reader.proof = id => startProof(id, revision);
  const pause = gate();
  await run(w, async owner => {
    w.hold = {when: 'after', ...pause};
    const first = w.lane.releaseUnsentStart(owner, request);
    const same = w.lane.releaseUnsentStart(owner, request);
    const changed = w.lane.releaseUnsentStart(owner, {...request, bindingClosedRevision: revision - 1});
    await pause.reached;
    w.reader.proof = id => {
      const proof = startProof(id, revision);
      proof.history.push(anchorIntent(3));
      return proof;
    };
    pause.release();
    await assert.rejects(first, unproven);
    await assert.rejects(same, unproven);
    await assert.rejects(changed, unproven);
    assert.equal(w.spent(), 39n * dem);
    assert.deepEqual(w.intents().map(i => i.state), ['open', 'open']);
    w.reader.proof = id => startProof(id, revision);
    const results = await Promise.all([w.lane.releaseUnsentStart(owner, request), w.lane.releaseUnsentStart(owner, request)]);
    assert.deepEqual(results[1], results[0]);
    await assert.rejects(w.lane.releaseUnsentStart(owner, {...request, bindingClosedRevision: revision - 1}), unproven);
  });
  assert.equal(w.spent(), 0n);
  assert.equal(w.settles, 2);
});

test('a Start the SDK saved as declined or expired before any anchor attempt releases both stages through the trusted reader', async t => {
  const client = await import('@kynesyslabs/dacs-client');
  const {DatabaseSync} = await import('node:sqlite');
  for (const [ending, attempted] of [['cancelled', false], ['expired', false], ['cancelled', true]]) {
    const w = await unsentWorld(t);
    const path = join(w.dir, 'purchases.sqlite'), wallet = '0x' + 'b'.repeat(64), jobId = `job-${ending}`;
    let clock = Date.parse(TIME), sdk;
    const now = () => clock, handoffSecret = randomBytes(32).toString('hex');
    const openSdk = () => {
      const db = new DatabaseSync(path);
      db.exec('PRAGMA synchronous = EXTRA');
      db.exec(client.PURCHASE_STATE_SCHEMA);
      const store = client.createSqlitePurchaseStore();
      const {accountId} = client.createLocalPurchaseAccount({db, store, wallet, now});
      return {db, accountId, ops: client.createPurchaseOperations({db, store, handoffSecret, handoffTtlMs: 60_000, now})};
    };
    try {
      sdk = openSdk();
      const members = {kind: 'agreement-create', network: 'testnet', from: wallet, nonceFence: 0, expectedNonce: 1, jobId};
      const anchorWrite = {...members, reservedWriteId: createHash('sha256').update(client.canonicalize(members)).digest('hex')};
      const terms = {network: 'testnet', buyer: {wallet}, protocol: {jobId}};
      const {operation} = sdk.ops.createIdempotent({accountId: sdk.accountId, kind: 'purchase', idempotencyKey: `key-${ending}`,
        request: {jobId}, status: 'agreement_pending', terms, termsHash: client.contentHash(terms),
        state: {protocol: {stage: 'identity', listing: {}, attempts: [], anchorWrite}}, jobId, expiresAt: new Date(clock + 60_000).toISOString()});
      const reservedWriteId = client.readAnchorReservedWriteId(operation);
      assert.equal(reservedWriteId, anchorWrite.reservedWriteId);
      await run(w, async owner => {
        await w.lane.reserveForPurchase(owner, order(PURCHASE));
        await w.lane.bindReservedWrite(owner, {purchaseId: PURCHASE, stage: 'anchor', operationId: operation.id, reservedWriteId});
      });
      if (attempted) sdk.ops.record(operation.id, 'protocol_wallet_anchor_intent', {logicalAddress: 'a', agreementHash: 'b'});
      if (ending === 'expired') clock += 60_001;
      sdk.ops.transition(operation.id, 'agreement_pending', ending);
      const closed = w.saved().revision;
      sdk.db.close();
      sdk = openSdk();
      w.reader.proof = purchaseId => ({operation: sdk.ops.get(sdk.accountId, operation.id), history: sdk.ops.history(operation.id),
        approval1: {purchaseId, operationId: operation.id, closed: true, revision: closed}});
      assert.equal(Object.hasOwn(sdk.ops.get(sdk.accountId, operation.id).state.protocol, 'walletAnchor'), false);
      const before = w.bytes();
      const release = () => run(w, owner => w.lane.releaseUnsentStart(owner, {purchaseId: PURCHASE, operationId: operation.id,
        bindingClosedRevision: closed}));
      if (attempted) {
        await assert.rejects(release(), unproven);
        assert.deepEqual(w.bytes(), before);
        continue;
      }
      await release();
      assert.equal(w.spent(), 0n);
      w.reopen();
      const done = w.bytes();
      await release();
      assert.deepEqual(w.bytes(), done);
      assert.equal(w.settles, 2);
    } finally { sdk?.db.close(); }
  }
});

const worker = fileURLToPath(new URL('./unsent-worker.mjs', import.meta.url));

test('a restart between stage releases frees only the remaining debit', async t => {
  for (const [cut, walletAnchor, remaining, settles, completes] of [
    ['intents', undefined, 39n, 2, 1], ['anchor', undefined, 19n, 1, 1], ['anchor', null, 19n, 1, 1],
    ['both', undefined, 0n, 0, 1], ['uncertain', undefined, 0n, 0, 0],
  ]) {
    const w = await unsentWorld(t);
    await reserve(w, PURCHASE, []);
    const revision = w.saved().revision, request = unsentRequest(PURCHASE, revision);
    const proofFile = join(w.dir, 'start-proof.json'), proof = startProof(PURCHASE, revision, {walletAnchor});
    writeFileSync(proofFile, JSON.stringify(proof));
    w.reader.proof = () => JSON.parse(readFileSync(proofFile));
    const child = spawnSync(process.execPath, [worker, w.dir, cut, JSON.stringify(request)], {encoding: 'utf8', timeout: 30_000});
    assert.deepEqual([child.signal, child.status], cut === 'uncertain' ? [null, 0] : ['SIGKILL', null], child.stderr);
    if (cut !== 'uncertain') unlinkSync(w.keystorePath + '.purchase-lock');
    w.reopen();
    assert.equal(w.spent(), remaining * dem, cut);
    if (completes) {
      await run(w, async owner => {
        assert.deepEqual((await w.lane.reconcileAtOpen(owner)).unmatched,
          [{purchaseId: PURCHASE, stage: null, reason: 'unsent release pending'}]);
        assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'payment'}), withheld);
        w.reader.proof = () => ({...proof, history: [...proof.history, anchorIntent(3)]});
        await assert.rejects(w.lane.releaseUnsentStart(owner, request), unproven);
      });
      assert.equal(w.spent(), remaining * dem, cut);
      proof.history.push({seq: 3, at: TIME, type: 'note', data: {}});
      writeFileSync(proofFile, JSON.stringify(proof));
      w.reader.proof = () => JSON.parse(readFileSync(proofFile));
    }
    const revisionBefore = w.saved().revision;
    const pair = await run(w, owner => w.lane.releaseUnsentStart(owner, request));
    assert.equal(w.settles, settles, cut);
    assert.equal(w.saved().revision, revisionBefore + completes, cut);
    assert.equal(w.spent(), 0n);
    for (const stage of STAGES) assert.deepEqual(pair[stage].settlements.map(e => e.id), [`unsent:${stage}:${revision}`]);
    assert.deepEqual(w.intents().map(i => i.state), ['done', 'done']);
  }

  // While the pair is pending, every authority check refuses, even before the first ledger event.
  const w = await unsentWorld(t);
  await reserve(w, PURCHASE, ['anchor']);
  const revision = w.saved().revision, pause = gate();
  w.reader.proof = id => startProof(id, revision);
  const operationId = binding(PURCHASE, 'anchor').operationId;
  await run(w, async owner => {
    const handle = w.lane.registerStep(owner, {purchaseId: PURCHASE, operationId, stages: STAGES});
    w.hold = {when: 'after', ...pause};
    const releasing = w.lane.releaseUnsentStart(owner, unsentRequest(PURCHASE, revision));
    await pause.reached;
    assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'anchor'}), withheld);
    assert.throws(() => handle.stillCovers('anchor'), withheld);
    assert.throws(() => w.lane.egressAllowed({operationId, stage: 'anchor'}), withheld);
    assert.throws(() => w.lane.registerStep(owner, {purchaseId: PURCHASE, operationId: 'again', stages: ['payment']}), withheld);
    await assert.rejects(w.lane.bindReservedWrite(owner, {purchaseId: PURCHASE, stage: 'payment', ...binding(PURCHASE, 'payment')}), withheld);
    await assert.rejects(w.lane.rolloverIfDue(owner, {purchaseId: PURCHASE, moveId: 'resume'}), withheld);
    assert.deepEqual(w.intents().map(i => i.state), ['open', 'open']);
    pause.release();
    await releasing;
  });
  assert.equal(w.spent(), 0n);
});

test('no shipped module but the lane and the reconciliation names the settlement calls, and a journal without settlements stays byte-identical until a stage settles', async t => {
  const shipped = [], naming = [];
  for (const name of ['stdio-mcp/buyer', 'stdio-mcp', 'http-mcp']) {
    const root = fileURLToPath(new URL(`../../../../${name}/`, import.meta.url));
    const [{files}] = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline'],
      {cwd: root, encoding: 'utf8', timeout: 30_000}));
    for (const {path} of files) {
      shipped.push(`${name}/${path}`);
      if (/settleStage|reconcileAtOpen|releaseUnsentStart/.test(readFileSync(join(root, path), 'utf8'))) naming.push(`${name}/${path}`);
    }
  }
  for (const path of ['stdio-mcp/buyer/src/wallet-seam.mjs', 'stdio-mcp/dist/spend.js']) assert.ok(shipped.includes(path), path);
  assert.deepEqual(naming.sort(), ['stdio-mcp/buyer/src/reconcile.mjs', 'stdio-mcp/buyer/src/reservation-lane.mjs']);

  // The saved purchase has both stages reserved, bound and rolled over to the second day, and no settlement section.
  const w = await world(t);
  const saved = name => fileURLToPath(new URL(`./fixtures/unsettled-purchase/${name}`, import.meta.url));
  copyFileSync(saved('wallet.purchases.json'), w.journalFile);
  copyFileSync(saved('spend-ledger.json'), w.file);
  w.now = 86_400_000;
  const before = w.bytes();
  w.reopen();
  await w.journal.open();
  await w.journal.read();
  const {matched, unmatched} = await reconcile(w);
  assert.deepEqual([matched.map(r => r.stage), unmatched], [STAGES, []]);
  for (const stage of STAGES) {
    for (const outcome of [{kind: 'held', state: 'pending'}, {kind: 'unknown'}]) await settle(w, stage, outcome);
    await run(w, () => w.lane.coverage({purchaseId: PURCHASE, stage}));
  }
  assert.deepEqual(w.bytes(), before);
  await settle(w, 'payment', () => executed(w, 'payment', dem));
  assert.deepEqual(w.intents().map(i => [i.stage, i.state]), [['payment', 'done']]);
});
