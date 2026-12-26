// Operator resolution of unmatched purchases, resolution audit validation and crash-cut recovery.
// Uses the real journal, ledger and lane in temporary folders with deterministic clocks and isolated child processes.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync, rmSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {SpendLedger} from '../../../dist/spend.js';
import {largestRest} from '../../src/approval-records.mjs';
import {createPurchaseJournal, PURCHASE_JOURNAL_MAX_BYTES} from '../../src/journal.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';
import {PURCHASE, STAGES, binding, ceiling, code, decision, dem, executed, failCompletion, order, proven,
  purchase, reserve, run, settle, world} from './settlement-fixture.mjs';

const OTHER = purchase('other');
const OP = 'operator-1';
const AT = '2026-12-23T12:00:00.000Z';
const AT2 = '2026-12-23T12:05:00.000Z';
const BUYER_DIR = fileURLToPath(new URL('../..', import.meta.url));
const ZERO = {priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n};
const CREATE_PARTS = {priceOs: 0n, networkFeeOs: ceiling, storageFeeOs: 2n * dem};
const PAY_PARTS = {priceOs: dem, networkFeeOs: ceiling, storageFeeOs: 0n};

const keyOf = (purchaseId, stage) => JSON.stringify([purchaseId, stage]);
const invalid = code('purchase_resolution_invalid');
const mismatch = code('purchase_resolution_mismatch');
const withheld = code('purchase_budget_reconciliation_required');
const conflict = code('purchase_reservation_key_conflict');
const stale = code('purchase_settlement_stale_evidence');
const ownerRequired = code('purchase_lane_owner_required');
const refusal = value => Object.assign(Error(value), {code: value});

const reconcile = w => run(w, owner => w.lane.reconcileAtOpen(owner));
const auditsOf = w => w.saved().resolutionAudit ?? [];
const edit = (w, fn) => run(w, owner => w.journal.updateUnderOwner(owner, fn));
const resolve = (w, request) => run(w, owner => w.lane.resolveMismatch(owner, request));
const abandonProof = (purchaseId, stage, intentId, extra = {}) => ({
  operatorId: OP, assertedAt: AT, intentId, key: keyOf(purchaseId, stage), stage, noDispatch: true, ...extra,
});
const linkProof = (purchaseId, stage, parts, ledgerRevision, extra = {}) => ({
  operatorId: OP, assertedAt: AT, key: keyOf(purchaseId, stage), stage, parts, ledgerRevision, ...extra,
});
const replayProof = (purchaseId, stage, settlementId, retained, evidence, extra = {}) => ({
  operatorId: OP, assertedAt: AT, key: keyOf(purchaseId, stage), stage, settlementId, retained, evidence, ...extra,
});

/** Runs a child process on the real lane and stops at the chosen cut inside resolveMismatch. */
function runCrashCut(dir, cut, request, outcomeSpec) {
  const script = `
    import {join} from 'node:path';
    import {isDeepStrictEqual} from 'node:util';
    import {SpendLedger} from '../dist/spend.js';
    import {createPurchaseJournal} from './src/journal.mjs';
    import {createReservationLane} from './src/reservation-lane.mjs';
    const {CUT_DIR: dir, CUT_KIND: cut, CUT_REQ: reqJson, CUT_OUTCOME: outJson} = process.env;
    const parseBig = raw => JSON.parse(raw, (_, v) => typeof v === 'string' && v.startsWith('n:') ? BigInt(v.slice(2)) : v);
    const req = parseBig(reqJson), spec = parseBig(outJson);
    const clock = () => new Date(0);
    const ledger = new SpendLedger(dir, 100n * 1_000_000_000n, clock);
    const kill = () => process.kill(process.pid, 'SIGKILL');
    const wrappedLedger = Object.assign(Object.create(ledger), {
      settle(...args) {
        const record = ledger.settle(...args);
        if (cut === 'after-settle') kill();
        return record;
      },
    });
    const journal = createPurchaseJournal({keystorePath: join(dir, 'wallet')});
    const wrappedJournal = {...journal, async updateUnderOwner(owner, mutator) {
      const result = await journal.updateUnderOwner(owner, mutator);
      if (cut === 'after-pending') kill();
      return result;
    }};
    const evidence = spec.outcome;
    req.proof.evidence = evidence;
    const lane = createReservationLane({
      ledger: wrappedLedger, journal: wrappedJournal, clock,
      currentHistorySeq: () => 5,
      isVerifiedEvidence: (outcome, bound) => outcome === evidence && isDeepStrictEqual(bound, spec.bound),
    });
    await journal.withLock(owner => lane.resolveMismatch(owner, req));
    process.exit(2);
  `;
  const encode = v => JSON.stringify(v, (_, x) => typeof x === 'bigint' ? `n:${x}` : x);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: BUYER_DIR,
    env: {...process.env, CUT_DIR: dir, CUT_KIND: cut, CUT_REQ: encode(request), CUT_OUTCOME: encode(outcomeSpec)},
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.deepEqual([child.signal, child.status], ['SIGKILL', null], child.stderr);
  rmSync(dir + '/wallet.purchase-lock', {force: true});
}

/** Creates an open reservation intent without a ledger debit by stopping before the debit. */
async function cutReservationBeforeDebit(w, purchaseId = PURCHASE, debitAnchor = false) {
  const {reserveKeyed} = w.ledger;
  w.ledger.reserveKeyed = (key, ...rest) => {
    if (debitAnchor && key === keyOf(purchaseId, 'anchor')) return reserveKeyed.call(w.ledger, key, ...rest);
    throw Error('stopped before debit');
  };
  await assert.rejects(run(w, owner => w.lane.reserveForPurchase(owner, order(purchaseId))), /stopped before debit/);
  delete w.ledger.reserveKeyed;
}

/** Leaves an open settlement intent without a ledger event via a failed refusal closure. */
async function openSettlementWithoutEvent(w, stage, outcome, {purchaseId = PURCHASE, settlementId = 'unmatched-1'} = {}) {
  w.ledgerRefusal = refusal('purchase_reservation_invalid_retention');
  w.fault = (_, after) => { if (after.some(i => i.state === 'closed-refused')) throw Error('closure write failed'); };
  await assert.rejects(settle(w, stage, outcome, {purchaseId, settlementId}), withheld);
  w.fault = null;
}

test('abandoning journal-only open intents resolves one stage at a time, survives reopens and holds later reservations to the saved amounts', async t => {
  // Single stage open alongside a charged anchor, and both stages open in either order with a reopen between calls.
  for (const stagesOrder of [['anchor', 'payment'], ['payment', 'anchor']]) {
    const w = await world(t);
    await cutReservationBeforeDebit(w, PURCHASE, false);
    const savedIntents = Object.fromEntries(w.saved().reservations.map(r => [r.stage, r.intentId]));
    assert.equal(Object.keys(savedIntents).length, 2);

    const [first, second] = stagesOrder;
    const req1 = {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, first, savedIntents[first])};
    const req2 = {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, second, savedIntents[second])};

    // First call resolves with [] while the other half stays unmatched and withheld.
    assert.deepEqual(await resolve(w, req1), []);
    assert.deepEqual(w.saved().reservations.find(r => r.stage === first).state, 'abandoned-no-write');
    assert.deepEqual(auditsOf(w).map(a => [a.stage, a.state, a.operatorId, a.assertedAt, a.target]),
      [[first, 'done', OP, AT, {intentId: savedIntents[first]}]]);
    await run(w, () => assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: second}), withheld));
    assert.deepEqual((await reconcile(w)).unmatched.map(u => [u.purchaseId, u.stage]), [[PURCHASE, second]]);

    // Exact repeat of the finished stage resolves and writes nothing; changed operator assertion refuses.
    const midBytes = w.bytes();
    assert.deepEqual(await resolve(w, req1), []);
    assert.deepEqual(w.bytes(), midBytes);
    await assert.rejects(resolve(w, {...req1, proof: abandonProof(PURCHASE, first, savedIntents[first], {operatorId: 'other-op'})}), mismatch);
    await assert.rejects(resolve(w, {...req1, proof: abandonProof(PURCHASE, first, savedIntents[first], {assertedAt: AT2})}), mismatch);
    assert.deepEqual(w.bytes(), midBytes);

    // Reopen between the two calls, then resolve the second stage.
    w.reopen();
    assert.deepEqual((await reconcile(w)).unmatched.map(u => [u.purchaseId, u.stage]), [[PURCHASE, second]]);
    assert.deepEqual(await resolve(w, req2), []);
    assert.deepEqual((await reconcile(w)).unmatched, []);

    // Two reopens retain rows, IDs and amounts with zero debits.
    for (let i = 0; i < 2; i++) {
      w.reopen();
      assert.deepEqual(await reconcile(w), {matched: [], unmatched: []});
      await run(w, () => {
        const view = w.journal.liveView();
        assert.equal(view.resolutionAudit.length, 2);
        assert.ok(view.reservations.every(r => r.state === 'abandoned-no-write'));
        assert.deepEqual(view.reservations.map(r => r.intentId).sort(), Object.values(savedIntents).sort());
      });
    }

    // Same amounts after both halves abandoned: higher price or storage reserve refuses before any write.
    const afterAbandon = w.bytes();
    await assert.rejects(run(w, owner => w.lane.reserveForPurchase(owner, {purchaseId: PURCHASE, priceOs: dem + 1n, storageReserveOs: 2n * dem})), conflict);
    await assert.rejects(run(w, owner => w.lane.reserveForPurchase(owner, {purchaseId: PURCHASE, priceOs: dem, storageReserveOs: 2n * dem + 1n})), conflict);
    assert.deepEqual(w.bytes(), afterAbandon);

    // Still refuses after a daily-limit-refused attempt at the saved amounts.
    w.ledger = new SpendLedger(w.dir, 1n * dem, () => new Date(w.now));
    const smallCapLane = createReservationLane({ledger: w.ledger, journal: w.journal, clock: () => new Date(w.now)});
    await assert.rejects(run(w, owner => smallCapLane.reserveForPurchase(owner, order(PURCHASE))), code('purchase_budget_cap_exceeded'));
    w.reopen();
    const afterCap = w.bytes();
    await assert.rejects(run(w, owner => w.lane.reserveForPurchase(owner, {purchaseId: PURCHASE, priceOs: dem + 1n, storageReserveOs: 2n * dem})), conflict);
    assert.deepEqual(w.bytes(), afterCap);

    // With the saved amounts it writes one new intent for each abandoned stage and completes the pair.
    const pair = await run(w, owner => w.lane.reserveForPurchase(owner, order(PURCHASE)));
    assert.deepEqual(Object.keys(pair), STAGES);
    assert.equal((await reconcile(w)).matched.length, 2);
  }

  // Anchor charged and payment abandoned: price + 1 refuses, saved amounts write one payment intent and complete the pair.
  const half = await world(t);
  await cutReservationBeforeDebit(half, PURCHASE, true);
  const payIntentId = half.saved().reservations.find(r => r.stage === 'payment').intentId;
  const anchorRecord = await resolve(half, {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, 'payment', payIntentId)});
  assert.deepEqual(anchorRecord.map(r => r.stage), ['anchor']);
  const halfBytes = half.bytes();
  await assert.rejects(run(half, owner => half.lane.reserveForPurchase(owner, {purchaseId: PURCHASE, priceOs: dem + 1n, storageReserveOs: 2n * dem})), conflict);
  assert.deepEqual(half.bytes(), halfBytes);
  const completed = await run(half, owner => half.lane.reserveForPurchase(owner, order(PURCHASE)));
  assert.deepEqual(Object.keys(completed), STAGES);
  assert.equal(half.saved().reservations.filter(r => r.stage === 'payment' && r.state === 'linked').length, 1);
  assert.equal(half.spent(), 39n * dem);
});

test('linking a ledger-only record writes one linked row and done audit, refuses unlogged settlements and survives reopens', async t => {
  const w = await world(t);
  const anchor = w.ledger.reserveKeyed(keyOf(PURCHASE, 'anchor'), CREATE_PARTS, 'purchase');
  const payment = w.ledger.reserveKeyed(keyOf(PURCHASE, 'payment'), PAY_PARTS, 'purchase');

  // Withheld before linkage.
  await run(w, () => assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'anchor'}), withheld));
  assert.deepEqual((await reconcile(w)).unmatched.map(u => [u.purchaseId, u.stage]), [[PURCHASE, 'anchor']]);

  // Link anchor first: resolves with both keyed records, purchase still withheld for payment.
  const reqA = {purchaseId: PURCHASE, kind: 'link-ledger-only', proof: linkProof(PURCHASE, 'anchor', CREATE_PARTS, anchor.revision)};
  const linkedA = await resolve(w, reqA);
  assert.equal(linkedA.length, 2);
  assert.equal(w.saved().reservations.length, 1);
  assert.equal(w.saved().reservations[0].state, 'linked');
  assert.ok(w.saved().reservations[0].intentId.length > 0);
  assert.deepEqual(auditsOf(w).map(a => [a.stage, a.state, a.operatorId, a.assertedAt, a.target]),
    [['anchor', 'done', OP, AT, {ledgerRevision: anchor.revision}]]);
  await run(w, () => assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'anchor'}), withheld));

  // Link payment: completes pair without a second debit.
  const reqP = {purchaseId: PURCHASE, kind: 'link-ledger-only', proof: linkProof(PURCHASE, 'payment', PAY_PARTS, payment.revision)};
  assert.equal((await resolve(w, reqP)).length, 2);
  assert.equal(w.spent(), 39n * dem);

  // Exact repeat writes nothing; two reopens validate and match.
  const doneBytes = w.bytes();
  assert.equal((await resolve(w, reqP)).length, 2);
  assert.deepEqual(w.bytes(), doneBytes);
  for (let i = 0; i < 2; i++) {
    w.reopen();
    const rec = await reconcile(w);
    assert.deepEqual([rec.matched.length, rec.unmatched], [2, []]);
    await run(w, () => w.lane.coverage({purchaseId: PURCHASE, stage: 'payment'}));
  }
  assert.equal(w.spent(), 39n * dem);

  // A ledger-only record holding a settlement event with no journal entry refuses purchase_resolution_mismatch with no write.
  const settledOnly = await world(t);
  const rec = settledOnly.ledger.reserveKeyed(keyOf(PURCHASE, 'anchor'), CREATE_PARTS, 'purchase');
  const settledRec = settledOnly.ledger.settle(rec.key, 'unlogged-settle', {priceOs: 0n, networkFeeOs: dem, storageFeeOs: 2n * dem}, {release: true});
  const before = settledOnly.bytes();
  await assert.rejects(resolve(settledOnly, {purchaseId: PURCHASE, kind: 'link-ledger-only',
    proof: linkProof(PURCHASE, 'anchor', CREATE_PARTS, settledRec.revision)}), mismatch);
  assert.deepEqual(settledOnly.bytes(), before);

  // A ledger-only record holding a move with no journal entry refuses purchase_resolution_mismatch with no write.
  const movedOnly = await world(t);
  const moveRec = movedOnly.ledger.reserveKeyed(keyOf(PURCHASE, 'anchor'), CREATE_PARTS, 'purchase');
  movedOnly.now += 86_400_000;
  const rolledRec = movedOnly.ledger.rollover(moveRec.key, 'unlogged-move', '1970-01-02');
  const beforeMoved = movedOnly.bytes();
  await assert.rejects(resolve(movedOnly, {purchaseId: PURCHASE, kind: 'link-ledger-only',
    proof: linkProof(PURCHASE, 'anchor', CREATE_PARTS, rolledRec.revision)}), mismatch);
  assert.deepEqual(movedOnly.bytes(), beforeMoved);
});

test('replaying an unmatched settlement checks four-field verified evidence, handles pending-audit crash cuts, reconcileAtOpen, retries, duplicates and all settling outcomes', async t => {
  // 1. Live cut after ledger settlement and before journal completion: all six authority methods refuse while unrelated purchase passes.
  {
    const w = await world(t);
    await reserve(w, PURCHASE);
    await reserve(w, OTHER);
    const sid = 'replay-live';
    const outcome = executed(w, 'payment', dem);
    const retained = {priceOs: dem, networkFeeOs: dem, storageFeeOs: 0n};
    const liveResults = {};
    let handle;
    await run(w, async owner => {
      handle = w.lane.registerStep(owner, {purchaseId: PURCHASE, operationId: binding(PURCHASE, 'payment').operationId, stages: STAGES});
      w.ledgerRefusal = refusal('purchase_reservation_invalid_retention');
      w.fault = (_, after) => { if (after.some(i => i.state === 'closed-refused')) throw Error('closure failed'); };
      await assert.rejects(w.lane.settleStage(owner, decision(w, 'payment', outcome, {settlementId: sid})), withheld);
      w.fault = null;

      // Synchronous hook inside ledger.settle right after the real settle and before journal completion.
      w.afterSettle = () => {
        const check = (name, fn) => { try { fn(); liveResults[name] = 'passed'; } catch (e) { liveResults[name] = e.code; } };
        check('coverage', () => w.lane.coverage({purchaseId: PURCHASE, stage: 'payment'}));
        check('stillCovers', () => handle.stillCovers('payment'));
        check('egressAllowed', () => w.lane.egressAllowed({operationId: binding(PURCHASE, 'payment').operationId, stage: 'payment'}));
        check('registerStep', () => w.lane.registerStep(owner, {purchaseId: PURCHASE, operationId: 'extra-op', stages: STAGES}));
        check('otherCoverage', () => w.lane.coverage({purchaseId: OTHER, stage: 'payment'}));
      };
      const req = {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'payment', sid, retained, outcome)};
      const records = await w.lane.resolveMismatch(owner, req);
      w.afterSettle = null;
      assert.equal(records.length, 2);
      // Async authority methods checked synchronously via a second cut using a failing completion write.
    });
    assert.deepEqual(liveResults, {
      coverage: 'purchase_budget_reconciliation_required',
      stillCovers: 'purchase_budget_reconciliation_required',
      egressAllowed: 'purchase_budget_reconciliation_required',
      registerStep: 'purchase_budget_reconciliation_required',
      otherCoverage: 'passed',
    });
    assert.equal(w.settles, 2); // 1 refused settleStage + 1 replay
    assert.equal(w.spent(), 61n * dem); // OTHER (39) + PURCHASE anchor (20) + PURCHASE payment (2)
  }

  // Live cut checking async bindReservedWrite and rolloverIfDue too under the same live owner right after ledger settle.
  {
    const w = await world(t);
    await reserve(w, PURCHASE, ['anchor']);
    await reserve(w, OTHER);
    const sid = 'replay-live-async';
    const outcome = executed(w, 'anchor', dem);
    const retained = {priceOs: 0n, networkFeeOs: dem, storageFeeOs: 2n * dem};
    await openSettlementWithoutEvent(w, 'anchor', outcome, {settlementId: sid});
    failCompletion(w, sid);
    const req = {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'anchor', sid, retained, outcome)};
    await run(w, async owner => {
      await assert.rejects(w.lane.resolveMismatch(owner, req), code('completion_failed'));
      // Ledger now holds the settlement event, intent is open, audit is pending under this same live owner.
      assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'payment'}), withheld);
      assert.throws(() => w.lane.registerStep(owner, {purchaseId: PURCHASE, operationId: 'op-2', stages: STAGES}), withheld);
      await assert.rejects(w.lane.bindReservedWrite(owner, {purchaseId: PURCHASE, stage: 'payment', ...binding(PURCHASE, 'payment')}), withheld);
      await assert.rejects(w.lane.rolloverIfDue(owner, {purchaseId: PURCHASE, moveId: 'next'}), withheld);
      // Unrelated purchase still passes.
      w.lane.coverage({purchaseId: OTHER, stage: 'payment'});
      // Complete on retry.
      w.failing = false;
      const done = await w.lane.resolveMismatch(owner, req);
      assert.equal(done.length, 2);
    });
    assert.equal(w.settles, 2);
  }

  // 2. Crash cut 1 (after pending audit, before ledger settle) and Crash cut 2 (after ledger settle, before journal completion).
  for (const cut of ['after-pending', 'after-settle']) {
    const w = await world(t);
    await reserve(w, PURCHASE, ['anchor']);
    await reserve(w, OTHER);
    const sid = `cut-${cut}`;
    const outcome = executed(w, 'anchor', dem);
    const retained = {priceOs: 0n, networkFeeOs: dem, storageFeeOs: 2n * dem};
    await openSettlementWithoutEvent(w, 'anchor', outcome, {settlementId: sid});
    const req = {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'anchor', sid, retained, outcome)};
    runCrashCut(w.dir, cut, req, {outcome, bound: {purchaseId: PURCHASE, stage: 'anchor', ...binding(PURCHASE, 'anchor')}});

    // Clean restart: pending audit survives with operator fields and NO evidence object.
    w.reopen();
    const [pendingRow] = auditsOf(w);
    assert.deepEqual(pendingRow, {purchaseId: PURCHASE, kind: 'replay-settlement', key: keyOf(PURCHASE, 'anchor'), stage: 'anchor',
      operatorId: OP, assertedAt: AT, state: 'pending', target: {settlementId: sid}});
    assert.equal(Object.hasOwn(pendingRow, 'evidence'), false);

    // Before completion, coverage, registerStep, bindReservedWrite, rolloverIfDue all refuse; unrelated purchase passes.
    await run(w, async owner => {
      assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'payment'}), withheld);
      assert.throws(() => w.lane.registerStep(owner, {purchaseId: PURCHASE, operationId: 'op-x', stages: STAGES}), withheld);
      await assert.rejects(w.lane.bindReservedWrite(owner, {purchaseId: PURCHASE, stage: 'payment', ...binding(PURCHASE, 'payment')}), withheld);
      await assert.rejects(w.lane.rolloverIfDue(owner, {purchaseId: PURCHASE, moveId: 'next'}), withheld);
      w.lane.coverage({purchaseId: OTHER, stage: 'payment'});
    });

    // Absent or unverified evidence leaves old liability and withholding; changed assertion refuses mismatch.
    const beforeBad = w.bytes();
    for (const badEvidence of [null, undefined, {kind: 'held', state: 'pending'}, {kind: 'unknown'}, {kind: 'executed', feeOs: dem}]) {
      await assert.rejects(resolve(w, {...req, proof: replayProof(PURCHASE, 'anchor', sid, retained, badEvidence)}), withheld);
    }
    await assert.rejects(resolve(w, {...req, proof: replayProof(PURCHASE, 'anchor', sid, retained, outcome, {operatorId: 'other'})}), mismatch);
    assert.deepEqual(w.bytes(), beforeBad);

    // Ordinary same-ID settleStage with verified evidence refuses purchase_budget_reconciliation_required, both files unchanged.
    await assert.rejects(settle(w, 'anchor', outcome, {settlementId: sid}), withheld);
    assert.deepEqual(w.bytes(), beforeBad);

    // Same-proof retry completes once without a second debit or release; two reopens retain done audit.
    const settlesBefore = w.settles;
    const records = await resolve(w, req);
    assert.equal(records.length, 2);
    assert.equal(w.settles - settlesBefore, cut === 'after-pending' ? 1 : 0);
    for (let i = 0; i < 2; i++) {
      w.reopen();
      const rec = await reconcile(w);
      assert.deepEqual([rec.matched.length, rec.unmatched], [4, []]);
      assert.equal(auditsOf(w)[0].state, 'done');
    }
    assert.equal(w.spent(), 61n * dem); // OTHER (39) + PURCHASE anchor (3) + PURCHASE payment (19)
  }

  // 3. Reopen after Crash cut 2 and await reconcileAtOpen: revision moves by 1, intent and audit both done.
  {
    const w = await world(t);
    await reserve(w, PURCHASE);
    const sid = 'cut-reconcile';
    const outcome = executed(w, 'payment', dem);
    const retained = {priceOs: dem, networkFeeOs: dem, storageFeeOs: 0n};
    await openSettlementWithoutEvent(w, 'payment', outcome, {settlementId: sid});
    const req = {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'payment', sid, retained, outcome)};
    runCrashCut(w.dir, 'after-settle', req, {outcome, bound: {purchaseId: PURCHASE, stage: 'payment', ...binding(PURCHASE, 'payment')}});
    w.reopen();
    const revBefore = w.saved().revision;
    const spentBefore = w.spent();
    const countBefore = w.ledger.keyed(keyOf(PURCHASE, 'payment')).settlements.length;
    const rec = await reconcile(w);
    assert.deepEqual([rec.matched.length, rec.unmatched], [2, []]);
    assert.equal(w.saved().revision, revBefore + 1);
    assert.equal(w.intents()[0].state, 'done');
    assert.equal(auditsOf(w)[0].state, 'done');
    assert.equal(w.spent(), spentBefore);
    assert.equal(w.ledger.keyed(keyOf(PURCHASE, 'payment')).settlements.length, countBefore);

    // Repeat with a stored audit field that differs from the intent: unmatched and no write.
    const bad = await world(t);
    await reserve(bad, PURCHASE);
    const badOutcome = executed(bad, 'payment', dem);
    await openSettlementWithoutEvent(bad, 'payment', badOutcome, {settlementId: sid});
    runCrashCut(bad.dir, 'after-settle',
      {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'payment', sid, retained, badOutcome)},
      {outcome: badOutcome, bound: {purchaseId: PURCHASE, stage: 'payment', ...binding(PURCHASE, 'payment')}});
    for (const mutate of [
      a => { a.target.settlementId = 'different-sid'; },
      a => { a.stage = 'anchor'; a.key = keyOf(PURCHASE, 'anchor'); },
    ]) {
      const saved = bad.saved();
      const copy = structuredClone(saved);
      mutate(copy.resolutionAudit[0]);
      writeFileSync(bad.journalFile, JSON.stringify(copy));
      bad.reopen();
      const before = bad.bytes();
      const res = await reconcile(bad);
      assert.deepEqual([res.matched, res.unmatched.map(u => u.purchaseId)], [[], [PURCHASE]]);
      assert.deepEqual(bad.bytes(), before);
      writeFileSync(bad.journalFile, JSON.stringify(saved));
    }
  }

  // 4. Verified evidence with differing derived amounts or wrong four-field binding refuses with both files unchanged.
  {
    const w = await world(t);
    await reserve(w, PURCHASE);
    const sid = 'bad-evidence';
    const good = executed(w, 'payment', dem);
    const retained = {priceOs: dem, networkFeeOs: dem, storageFeeOs: 0n};
    await openSettlementWithoutEvent(w, 'payment', good, {settlementId: sid});
    const before = w.bytes();

    // Verified for THIS purchase/op/stage/write, but derives different retained parts (higher or lower fee, or failed-unused).
    const otherFee = executed(w, 'payment', 2n * dem);
    const unused = proven(w, {kind: 'failed-unused', feeOs: dem, evidence: {receipt: 'none'}}, 'payment');
    for (const diffOutcome of [otherFee, unused]) {
      await assert.rejects(resolve(w, {purchaseId: PURCHASE, kind: 'replay-settlement',
        proof: replayProof(PURCHASE, 'payment', sid, retained, diffOutcome)}), mismatch);
    }
    // Evidence verified for another purchase, operation, stage or reserved write.
    const wrongBindings = [
      {purchaseId: OTHER, stage: 'payment', ...binding(PURCHASE, 'payment')},
      {purchaseId: PURCHASE, stage: 'payment', operationId: 'other-op', reservedWriteId: binding(PURCHASE, 'payment').reservedWriteId},
      {purchaseId: PURCHASE, stage: 'anchor', ...binding(PURCHASE, 'payment')},
      {purchaseId: PURCHASE, stage: 'payment', operationId: binding(PURCHASE, 'payment').operationId, reservedWriteId: 'dem-transfer:other:9'},
    ];
    for (const bound of wrongBindings) {
      const wrongEv = {kind: 'executed', feeOs: dem};
      w.proofs.set(wrongEv, bound);
      await assert.rejects(resolve(w, {purchaseId: PURCHASE, kind: 'replay-settlement',
        proof: replayProof(PURCHASE, 'payment', sid, retained, wrongEv)}), withheld);
    }
    assert.deepEqual(w.bytes(), before);

    // Lane without either reader refuses purchase_budget_reconciliation_required.
    for (const omitted of ['isVerifiedEvidence', 'currentHistorySeq']) {
      const noReader = await world(t, {omit: [omitted]});
      await reserve(noReader, PURCHASE);
      await edit(noReader, doc => {
        doc.settlementIntents = [{intentId: 'i1', purchaseId: PURCHASE, key: keyOf(PURCHASE, 'payment'), stage: 'payment',
          settlementId: sid, retained: {priceOs: String(dem), networkFeeOs: String(dem), storageFeeOs: '0'},
          release: true, historySeq: 5, expectedRevision: 0, state: 'open'}];
      });
      const beforeNoReader = noReader.bytes();
      await assert.rejects(resolve(noReader, {purchaseId: PURCHASE, kind: 'replay-settlement',
        proof: replayProof(PURCHASE, 'payment', sid, retained, good)}), withheld);
      assert.deepEqual(noReader.bytes(), beforeNoReader);
    }
  }

  // 5. After pending write: ledger lock refusal, new client event (stale evidence), and dead owner; then same proof finishes once.
  {
    const w = await world(t);
    await reserve(w, PURCHASE);
    const sid = 'after-pending-faults';
    const outcome = executed(w, 'payment', dem);
    const retained = {priceOs: dem, networkFeeOs: dem, storageFeeOs: 0n};
    await openSettlementWithoutEvent(w, 'payment', outcome, {settlementId: sid});
    const req = {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'payment', sid, retained, outcome)};

    // New client event arrives during the pending write -> purchase_settlement_stale_evidence; intent open, audit pending, debit unchanged.
    const realUpdate = w.wrapped.updateUnderOwner;
    w.wrapped.updateUnderOwner = async (owner, mutator) => {
      const res = await realUpdate(owner, mutator);
      w.seq++;
      w.wrapped.updateUnderOwner = realUpdate;
      return res;
    };
    await assert.rejects(resolve(w, req), stale);
    assert.deepEqual([w.intents()[0].state, auditsOf(w)[0].state, w.spent()], ['open', 'pending', 39n * dem]);

    // Ledger lock refusal -> passes through with intent open, audit pending, debit unchanged.
    w.ledgerRefusal = refusal('purchase_budget_lock_busy');
    await assert.rejects(resolve(w, req), code('purchase_budget_lock_busy'));
    assert.deepEqual([w.intents()[0].state, auditsOf(w)[0].state, w.spent()], ['open', 'pending', 39n * dem]);

    // Same proof with fresh evidence finishes once.
    const freshOutcome = executed(w, 'payment', dem);
    const res = await resolve(w, {...req, proof: replayProof(PURCHASE, 'payment', sid, retained, freshOutcome)});
    assert.equal(res.length, 2);
    assert.deepEqual([w.intents()[0].state, auditsOf(w)[0].state, w.spent()], ['done', 'done', 22n * dem]);
    assert.equal(auditsOf(w).length, 1);

    // Dead owner at the recheck right after the pending write -> purchase_budget_reconciliation_required, audit stays pending.
    const wDead = await world(t);
    await reserve(wDead, PURCHASE);
    const deadOutcome = executed(wDead, 'payment', dem);
    await openSettlementWithoutEvent(wDead, 'payment', deadOutcome, {settlementId: 'dead-recheck'});
    let killOwner = false;
    const realIsLive = wDead.wrapped.isLive, realUpd = wDead.wrapped.updateUnderOwner;
    wDead.wrapped.isLive = owner => (killOwner ? false : realIsLive(owner));
    wDead.wrapped.updateUnderOwner = async (owner, mutator) => {
      const r = await realUpd(owner, mutator);
      killOwner = true;
      return r;
    };
    await assert.rejects(resolve(wDead, {purchaseId: PURCHASE, kind: 'replay-settlement',
      proof: replayProof(PURCHASE, 'payment', 'dead-recheck', retained, deadOutcome)}), withheld);
    killOwner = false;
    assert.deepEqual([wDead.intents()[0].state, auditsOf(wDead)[0].state, wDead.spent()], ['open', 'pending', 39n * dem]);

    // Evidence invalidated during the pending write -> purchase_budget_reconciliation_required, audit stays pending.
    const wEv = await world(t);
    await reserve(wEv, PURCHASE);
    const evOutcome = executed(wEv, 'payment', dem);
    await openSettlementWithoutEvent(wEv, 'payment', evOutcome, {settlementId: 'ev-recheck'});
    const realEvUpd = wEv.wrapped.updateUnderOwner;
    wEv.wrapped.updateUnderOwner = async (owner, mutator) => {
      const r = await realEvUpd(owner, mutator);
      wEv.proofs.delete(evOutcome);
      wEv.wrapped.updateUnderOwner = realEvUpd;
      return r;
    };
    const evSettlesBefore = wEv.settles;
    await assert.rejects(resolve(wEv, {purchaseId: PURCHASE, kind: 'replay-settlement',
      proof: replayProof(PURCHASE, 'payment', 'ev-recheck', retained, evOutcome)}), withheld);
    assert.deepEqual([wEv.intents()[0].state, auditsOf(wEv)[0].state, wEv.spent(), wEv.settles],
      ['open', 'pending', 39n * dem, evSettlesBefore]);
  }

  // 6. Every settling outcome: executed, failed-unused, and revoked (including live revision bound).
  {
    const w = await world(t);
    await reserve(w, PURCHASE);
    const sid = 'replay-failed-unused';
    const outcome = proven(w, {kind: 'failed-unused', feeOs: dem, evidence: {receipt: 'none'}}, 'payment');
    const retained = {priceOs: 0n, networkFeeOs: dem, storageFeeOs: 0n};
    await openSettlementWithoutEvent(w, 'payment', outcome, {settlementId: sid});
    await resolve(w, {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'payment', sid, retained, outcome)});
    assert.equal(w.spent(), 21n * dem);
  }
  {
    const w = await world(t);
    await reserve(w, PURCHASE);
    const sid = 'replay-revoked';
    const initialRev = w.saved().revision;
    const origOutcome = proven(w, {kind: 'revoked', bindingClosedRevision: initialRev, clientOperation: 'cancelled'}, 'payment');
    await openSettlementWithoutEvent(w, 'payment', origOutcome, {settlementId: sid});
    // Advance the journal revision after the crash so liveRevision > stored expectedRevision.
    await reserve(w, OTHER);
    const liveRev = w.saved().revision;
    assert.ok(liveRev > initialRev);

    // bindingClosedRevision above liveRevision refuses purchase_resolution_mismatch with both files unchanged.
    const tooHigh = proven(w, {kind: 'revoked', bindingClosedRevision: liveRev + 1, clientOperation: 'cancelled'}, 'payment');
    const beforeHigh = w.bytes();
    await assert.rejects(resolve(w, {purchaseId: PURCHASE, kind: 'replay-settlement',
      proof: replayProof(PURCHASE, 'payment', sid, ZERO, tooHigh)}), mismatch);
    assert.deepEqual(w.bytes(), beforeHigh);

    // bindingClosedRevision above stored expectedRevision and equal to liveRevision settles once.
    const atLive = proven(w, {kind: 'revoked', bindingClosedRevision: liveRev, clientOperation: 'cancelled'}, 'payment');
    await resolve(w, {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'payment', sid, ZERO, atLive)});
    assert.equal(w.ledger.keyed(keyOf(PURCHASE, 'payment')).released, true);
    assert.equal(w.spent(), 59n * dem); // OTHER (39) + PURCHASE anchor (20)
  }

  // 7. Isolated pending-audit branch: fresh matched pair with a seeded pending audit alone, and null audit in liveView.
  {
    const w = await world(t);
    await reserve(w, PURCHASE);
    const nullLane = createReservationLane({ledger: w.ledger, clock: () => new Date(w.now),
      journal: {...w.wrapped, liveView: () => ({...w.journal.liveView(), resolutionAudit: null})}});
    await run(w, () => {
      assert.throws(() => nullLane.coverage({purchaseId: PURCHASE, stage: 'payment'}), withheld);
      assert.equal(nullLane.releasedStages()(PURCHASE), null);
    });
    await edit(w, doc => {
      doc.resolutionAudit = [{purchaseId: PURCHASE, kind: 'replay-settlement', key: keyOf(PURCHASE, 'payment'), stage: 'payment',
        operatorId: OP, assertedAt: AT, state: 'pending', target: {settlementId: 'orphan-sid'}}];
    });
    await run(w, () => assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'payment'}), withheld));
    const rec = await reconcile(w);
    assert.deepEqual([rec.matched, rec.unmatched.map(u => u.purchaseId)], [[], [PURCHASE]]);
  }

  // 8. Duplicate pending audit rows: every authority method refuses, reconcileAtOpen lists unmatched and writes nothing.
  {
    const w = await world(t);
    await reserve(w, PURCHASE, ['anchor']);
    const sid = 'dup-pending';
    const outcome = executed(w, 'anchor', dem);
    const retained = {priceOs: 0n, networkFeeOs: dem, storageFeeOs: 2n * dem};
    await openSettlementWithoutEvent(w, 'anchor', outcome, {settlementId: sid});
    runCrashCut(w.dir, 'after-settle',
      {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'anchor', sid, retained, outcome)},
      {outcome, bound: {purchaseId: PURCHASE, stage: 'anchor', ...binding(PURCHASE, 'anchor')}});
    w.reopen();
    await edit(w, doc => { doc.resolutionAudit.push(structuredClone(doc.resolutionAudit[0])); });
    const before = w.bytes();
    await run(w, async owner => {
      assert.throws(() => w.lane.coverage({purchaseId: PURCHASE, stage: 'anchor'}), withheld);
      assert.throws(() => w.lane.registerStep(owner, {purchaseId: PURCHASE, operationId: 'op-dup', stages: STAGES}), withheld);
      await assert.rejects(w.lane.bindReservedWrite(owner, {purchaseId: PURCHASE, stage: 'payment', ...binding(PURCHASE, 'payment')}), withheld);
      await assert.rejects(w.lane.rolloverIfDue(owner, {purchaseId: PURCHASE, moveId: 'next'}), withheld);
    });
    const rec = await reconcile(w);
    assert.deepEqual([rec.matched, rec.unmatched.map(u => u.purchaseId)], [[], [PURCHASE]]);
    assert.deepEqual(w.bytes(), before);
  }
});

test('the lane is frozen with twelve methods, resolveMismatch returns a promise and resolves only after durable writes', async t => {
  const w = await world(t);
  const {lane} = w;
  assert.ok(Object.isFrozen(lane));
  const expectedMethods = ['reserveForPurchase', 'bindReservedWrite', 'rolloverIfDue', 'coverage', 'registerStep', 'egressAllowed',
    'checkBudget', 'releasedStages', 'settleStage', 'releaseUnsentStart', 'reconcileAtOpen', 'resolveMismatch'];
  assert.deepEqual(Object.keys(lane).sort(), expectedMethods.sort());
  for (const name of expectedMethods) assert.equal(typeof lane[name], 'function', name);

  // Malformed call returns a rejected promise and throws nothing synchronously.
  await run(w, async owner => {
    let result;
    assert.doesNotThrow(() => { result = lane.resolveMismatch(owner, {}); });
    assert.ok(result instanceof Promise);
    await assert.rejects(result, invalid);
  });

  // Abandonment with no record resolves with [] even while other half is open; beside charged anchor resolves with [anchor].
  await cutReservationBeforeDebit(w, PURCHASE, false);
  const [iA] = w.saved().reservations.map(r => r.intentId);
  const resAbandon = await resolve(w, {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, 'anchor', iA)});
  assert.deepEqual(resAbandon, []);

  const wHalf = await world(t);
  await cutReservationBeforeDebit(wHalf, PURCHASE, true);
  const iP = wHalf.saved().reservations.find(r => r.stage === 'payment').intentId;
  const resHalf = await resolve(wHalf, {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, 'payment', iP)});
  assert.deepEqual(resHalf.map(r => r.stage), ['anchor']);

  // Linkage resolves with keyed records only after owner write is on disk.
  const wLink = await world(t);
  const rec = wLink.ledger.reserveKeyed(keyOf(PURCHASE, 'anchor'), CREATE_PARTS, 'purchase');
  const linked = await resolve(wLink, {purchaseId: PURCHASE, kind: 'link-ledger-only', proof: linkProof(PURCHASE, 'anchor', CREATE_PARTS, rec.revision)});
  assert.equal(linked.length, 1);
  assert.equal(wLink.saved().reservations[0].state, 'linked');

  // Replay resolves only after settlement and completion are on disk; failed completion rejects with purchase withheld.
  const wRep = await world(t);
  await reserve(wRep, PURCHASE);
  const sid = 'promise-replay';
  const outcome = executed(wRep, 'payment', dem);
  const retained = {priceOs: dem, networkFeeOs: dem, storageFeeOs: 0n};
  await openSettlementWithoutEvent(wRep, 'payment', outcome, {settlementId: sid});
  failCompletion(wRep, sid);
  const req = {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'payment', sid, retained, outcome)};
  await assert.rejects(resolve(wRep, req), code('completion_failed'));
  await run(wRep, () => assert.throws(() => wRep.lane.coverage({purchaseId: PURCHASE, stage: 'payment'}), withheld));
  wRep.failing = false;
  const done = await resolve(wRep, req);
  assert.equal(done.length, 2);
  assert.deepEqual([wRep.intents()[0].state, auditsOf(wRep)[0].state], ['done', 'done']);
});

test('the resolutionAudit section validates on read and write, appears deep-frozen in liveView without journal.read and accepts older journals without it', async t => {
  const w = await world(t);
  const savedId = purchase('saved');
  const entry = {termsHash: 'a'.repeat(64), state: 'started', reservation: savedId, payee: '0x' + 'a'.repeat(64),
    amountOs: String(dem), feeCeilingOs: String(ceiling), agreementAnchor: 'done', payment: 'approved'};
  await edit(w, doc => { doc.entries[savedId] = entry; });
  assert.equal(Object.hasOwn(w.saved(), 'resolutionAudit'), false);

  // Older journal without resolutionAudit opens with empty frozen view and unchanged records, zero journal.read() calls.
  let reads = 0;
  w.wrapped.read = (...args) => { reads++; return w.journal.read(...args); };
  w.lane = createReservationLane({ledger: w.ledger, journal: w.wrapped, clock: () => new Date(w.now),
    isVerifiedEvidence: (o, b) => {
      const expected = w.proofs.get(o);
      return !!expected && Object.entries(expected).every(([k, v]) => b[k] === v);
    }, currentHistorySeq: () => w.seq});
  await run(w, () => {
    const view = w.journal.liveView();
    assert.deepEqual(view.resolutionAudit, []);
    assert.ok(Object.isFrozen(view.resolutionAudit));
  });

  // First resolution adds resolutionAudit; liveView immediately reflects it deep-frozen without journal.read().
  await cutReservationBeforeDebit(w, PURCHASE, false);
  const intentId = w.saved().reservations.find(r => r.stage === 'anchor').intentId;
  await run(w, async owner => {
    await w.lane.resolveMismatch(owner, {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, 'anchor', intentId)});
    const view = w.journal.liveView();
    assert.equal(view.resolutionAudit.length, 1);
    assert.ok(Object.isFrozen(view.resolutionAudit));
    assert.ok(Object.isFrozen(view.resolutionAudit[0]));
    assert.ok(Object.isFrozen(view.resolutionAudit[0].target));
  });
  assert.equal(reads, 0);
  assert.equal(w.plainUpdates, 0);
  assert.deepEqual(w.saved().entries[savedId], entry);

  // Reopen validates through real validator and populates deep-frozen liveView without journal.read().
  w.reopen();
  await run(w, () => {
    const [row] = w.journal.liveView().resolutionAudit;
    assert.deepEqual([row.operatorId, row.assertedAt, row.state], [OP, AT, 'done']);
    assert.ok(Object.isFrozen(row));
  });

  // Every resolution kind runs with zero plain update calls.
  const wLink = await world(t);
  const rec = wLink.ledger.reserveKeyed(keyOf(PURCHASE, 'anchor'), CREATE_PARTS, 'purchase');
  await resolve(wLink, {purchaseId: PURCHASE, kind: 'link-ledger-only', proof: linkProof(PURCHASE, 'anchor', CREATE_PARTS, rec.revision)});
  assert.equal(wLink.plainUpdates, 0);

  const wRep = await world(t);
  await reserve(wRep, PURCHASE);
  const outcome = executed(wRep, 'payment', dem);
  await openSettlementWithoutEvent(wRep, 'payment', outcome, {settlementId: 'audit-replay'});
  await resolve(wRep, {purchaseId: PURCHASE, kind: 'replay-settlement',
    proof: replayProof(PURCHASE, 'payment', 'audit-replay', {priceOs: dem, networkFeeOs: dem, storageFeeOs: 0n}, outcome)});
  assert.equal(wRep.plainUpdates, 0);

  // Existing saved rows with 0, 3 or 9 fractional digits remain accepted on write and readable on reopen.
  for (const ts of ['2026-12-23T12:00:00Z', '2026-12-23T12:00:00.123456789Z']) {
    const okDoc = structuredClone(w.saved());
    okDoc.resolutionAudit[0].assertedAt = ts;
    const tmpOk = await world(t);
    writeFileSync(tmpOk.journalFile, JSON.stringify(okDoc));
    assert.equal((await createPurchaseJournal({keystorePath: tmpOk.keystorePath}).read()).resolutionAudit[0].assertedAt, ts);
  }

  // Cross-field and schema rejections on BOTH write (file unchanged) and read (bytes unchanged).
  const validRow = w.saved().resolutionAudit[0];
  const badRows = [
    ['unknown key', r => { r.extra = 1; }, 'purchase_journal_field_unknown', 'purchase_journal_field_unknown'],
    ['unknown target key', r => { r.target.extra = 'x'; }, 'purchase_journal_field_unknown', 'purchase_journal_field_unknown'],
    ['bad state', r => { r.state = 'open'; }, 'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['pending on abandon', r => { r.state = 'pending'; }, 'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['pending on link', r => { r.kind = 'link-ledger-only'; r.state = 'pending'; r.target = {ledgerRevision: 1}; },
      'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['wrong target for abandon', r => { r.target = {settlementId: 's1'}; }, 'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['wrong target for link', r => { r.kind = 'link-ledger-only'; r.target = {intentId: 'i1'}; },
      'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['wrong target for replay', r => { r.kind = 'replay-settlement'; r.target = {ledgerRevision: 1}; },
      'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['two target keys', r => { r.target = {intentId: 'i1', settlementId: 's1'}; },
      'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['empty key', r => { r.key = ''; }, 'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['bad operatorId control char', r => { r.operatorId = 'op\n1'; }, 'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['empty operatorId', r => { r.operatorId = ''; }, 'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['long operatorId', r => { r.operatorId = 'a'.repeat(129); }, 'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['bad assertedAt date', r => { r.assertedAt = '2026-02-30T12:00:00Z'; }, 'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['long assertedAt', r => { r.assertedAt = '2026-12-23T12:00:00.1234567890Z'; }, 'purchase_journal_write_refused', 'purchase_journal_unreadable'],
    ['bad kind', r => { r.kind = 'unknown-kind'; }, 'purchase_journal_write_refused', 'purchase_journal_unreadable'],
  ];
  for (const [label, damage, writeCode, readCode] of badRows) {
    const row = structuredClone(validRow);
    damage(row);
    const beforeWrite = readFileSync(w.journalFile);
    await assert.rejects(edit(w, doc => { doc.resolutionAudit.push(row); }), code(writeCode), `write: ${label}`);
    assert.deepEqual(readFileSync(w.journalFile), beforeWrite, `write unchanged: ${label}`);

    const badDoc = structuredClone(w.saved());
    badDoc.resolutionAudit = [row];
    const tmpDir = await world(t);
    const bytes = Buffer.from(JSON.stringify(badDoc));
    writeFileSync(tmpDir.journalFile, bytes);
    await assert.rejects(createPurchaseJournal({keystorePath: tmpDir.keystorePath}).read(), code(readCode), `read: ${label}`);
    assert.deepEqual(readFileSync(tmpDir.journalFile), bytes, `read unchanged: ${label}`);
  }
});

test('malformed and mismatched resolution requests refuse with zero writes, and a dead owner takes the owner code', async t => {
  const w = await world(t);
  await reserve(w, PURCHASE);
  const before = w.bytes();

  // Invalid requests -> purchase_resolution_invalid.
  const validAbandon = {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, 'anchor', 'i1')};
  const validLink = {purchaseId: PURCHASE, kind: 'link-ledger-only', proof: linkProof(PURCHASE, 'anchor', CREATE_PARTS, 1)};
  const validReplay = {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'anchor', 's1', ZERO, null)};
  const invalids = [
    null, [], {}, {...validAbandon, extra: 1},
    {...validAbandon, purchaseId: ''}, {...validAbandon, purchaseId: 'p'.repeat(257)},
    {...validAbandon, kind: 'unknown-kind'},
    {...validAbandon, kind: ['abandoned-no-write']},
    {...validReplay, kind: ['replay-settlement']},
    {...validAbandon, proof: null},
    {...validAbandon, proof: abandonProof(PURCHASE, 'anchor', 'i1', {operatorId: ''})},
    {...validAbandon, proof: abandonProof(PURCHASE, 'anchor', 'i1', {operatorId: 'a'.repeat(129)})},
    {...validAbandon, proof: abandonProof(PURCHASE, 'anchor', 'i1', {operatorId: 'op\nnewline'})},
    {...validAbandon, proof: abandonProof(PURCHASE, 'anchor', 'i1', {operatorId: 'op\x00null'})},
    {...validAbandon, proof: abandonProof(PURCHASE, 'anchor', 'i1', {assertedAt: '2026-12-23T12:00:00+00:00'})},
    {...validAbandon, proof: abandonProof(PURCHASE, 'anchor', 'i1', {assertedAt: '2026-02-30T12:00:00Z'})},
    {...validAbandon, proof: abandonProof(PURCHASE, 'anchor', 'i1', {assertedAt: '2026-12-23T12:00:00.1234567890Z'})},
    {...validAbandon, proof: abandonProof(PURCHASE, 'anchor', 'i1', {assertedAt: 'not-a-time'})},
    {...validAbandon, proof: abandonProof(PURCHASE, 'anchor', 'i1', {noDispatch: false})},
    {...validAbandon, proof: abandonProof(PURCHASE, 'anchor', 'i1', {extraField: 1})},
    {...validAbandon, proof: (() => { const p = abandonProof(PURCHASE, 'anchor', 'i1'); delete p.noDispatch; return p; })()},
    {...validAbandon, proof: abandonProof(PURCHASE, 'refund', 'i1')},
    {...validLink, proof: linkProof(PURCHASE, 'anchor', {priceOs: 0, networkFeeOs: ceiling, storageFeeOs: 2n * dem}, 1)},
    {...validLink, proof: linkProof(PURCHASE, 'anchor', CREATE_PARTS, -1)},
    {...validLink, proof: linkProof(PURCHASE, 'anchor', CREATE_PARTS, 1.5)},
    {...validReplay, proof: replayProof(PURCHASE, 'anchor', 's1', {priceOs: '0', networkFeeOs: 0n, storageFeeOs: 0n}, null)},
    {...validReplay, proof: (() => { const p = replayProof(PURCHASE, 'anchor', 's1', ZERO, null); delete p.evidence; return p; })()},
  ];
  for (const req of invalids) await assert.rejects(resolve(w, req), invalid);
  assert.deepEqual(w.bytes(), before);

  // Dead owner -> purchase_lane_owner_required.
  const dead = await run(w, owner => owner);
  await assert.rejects(w.lane.resolveMismatch(dead, validAbandon), ownerRequired);
  assert.deepEqual(w.bytes(), before);

  // Not withheld (matched purchase) refuses purchase_resolution_mismatch for all three kinds.
  for (const req of [
    {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, 'anchor', w.saved().reservations[0].intentId)},
    {purchaseId: PURCHASE, kind: 'link-ledger-only', proof: linkProof(PURCHASE, 'anchor', CREATE_PARTS, 1)},
    {purchaseId: PURCHASE, kind: 'replay-settlement', proof: replayProof(PURCHASE, 'anchor', 's1', ZERO, executed(w, 'anchor', dem))},
  ]) await assert.rejects(resolve(w, req), mismatch);
  assert.deepEqual(w.bytes(), before);

  // Abandonment checks: intent with a binding, wrong key, wrong intentId, open intent whose ledger key is present.
  const wAbandon = await world(t);
  await cutReservationBeforeDebit(wAbandon, PURCHASE, false);
  const anchorIntentId = wAbandon.saved().reservations.find(r => r.stage === 'anchor').intentId;
  await assert.rejects(resolve(wAbandon, {purchaseId: PURCHASE, kind: 'abandoned-no-write',
    proof: abandonProof(PURCHASE, 'anchor', 'wrong-id')}), mismatch);
  await assert.rejects(resolve(wAbandon, {purchaseId: PURCHASE, kind: 'abandoned-no-write',
    proof: abandonProof(PURCHASE, 'anchor', anchorIntentId, {key: keyOf(PURCHASE, 'payment')})}), mismatch);
  // Seed a binding on the open intent -> abandonment refuses purchase_resolution_mismatch.
  await edit(wAbandon, doc => { doc.reservations.find(r => r.intentId === anchorIntentId).binding = binding(PURCHASE, 'anchor'); });
  const beforeBound = wAbandon.bytes();
  await assert.rejects(resolve(wAbandon, {purchaseId: PURCHASE, kind: 'abandoned-no-write',
    proof: abandonProof(PURCHASE, 'anchor', anchorIntentId)}), mismatch);
  assert.deepEqual(wAbandon.bytes(), beforeBound);
  // Open intent without binding whose ledger key IS present (unlinked debit) -> abandonment refuses purchase_resolution_mismatch.
  const wDebited = await world(t);
  await cutReservationBeforeDebit(wDebited, PURCHASE, true);
  const debitedAnchorId = wDebited.saved().reservations.find(r => r.stage === 'anchor').intentId;
  const beforeDebited = wDebited.bytes();
  await assert.rejects(resolve(wDebited, {purchaseId: PURCHASE, kind: 'abandoned-no-write',
    proof: abandonProof(PURCHASE, 'anchor', debitedAnchorId)}), mismatch);
  assert.deepEqual(wDebited.bytes(), beforeDebited);

  // Linkage checks: wrong amounts, wrong revision, wrong stage.
  const wLink = await world(t);
  const rec = wLink.ledger.reserveKeyed(keyOf(PURCHASE, 'anchor'), CREATE_PARTS, 'purchase');
  const beforeLink = wLink.bytes();
  await assert.rejects(resolve(wLink, {purchaseId: PURCHASE, kind: 'link-ledger-only',
    proof: linkProof(PURCHASE, 'anchor', {...CREATE_PARTS, storageFeeOs: 3n * dem}, rec.revision)}), mismatch);
  await assert.rejects(resolve(wLink, {purchaseId: PURCHASE, kind: 'link-ledger-only',
    proof: linkProof(PURCHASE, 'anchor', CREATE_PARTS, rec.revision + 1)}), mismatch);
  await assert.rejects(resolve(wLink, {purchaseId: PURCHASE, kind: 'link-ledger-only',
    proof: linkProof(PURCHASE, 'payment', CREATE_PARTS, rec.revision)}), mismatch);
  assert.deepEqual(wLink.bytes(), beforeLink);

  // Open unsent pair: each of the three kinds refuses purchase_resolution_mismatch even when its own stage fits its kind;
  // targeting an unsent: settlement also refuses.
  const openUnsentRow = (stage = 'anchor') => ({
    intentId: `unsent:${stage}:1`, purchaseId: PURCHASE, key: keyOf(PURCHASE, stage), stage,
    settlementId: `unsent:${stage}:1`, retained: {priceOs: '0', networkFeeOs: '0', storageFeeOs: '0'},
    release: true, historySeq: 1, expectedRevision: 0, state: 'open',
  });
  {
    const wU = await world(t);
    await cutReservationBeforeDebit(wU, PURCHASE, false);
    const payId = wU.saved().reservations.find(r => r.stage === 'payment').intentId;
    await edit(wU, doc => { doc.settlementIntents = [openUnsentRow('anchor')]; });
    const beforeU = wU.bytes();
    await assert.rejects(resolve(wU, {purchaseId: PURCHASE, kind: 'abandoned-no-write',
      proof: abandonProof(PURCHASE, 'payment', payId)}), mismatch);
    assert.deepEqual(wU.bytes(), beforeU);
  }
  {
    const wU = await world(t);
    const payRec = wU.ledger.reserveKeyed(keyOf(PURCHASE, 'payment'), PAY_PARTS, 'purchase');
    await edit(wU, doc => { doc.settlementIntents = [openUnsentRow('anchor')]; });
    const beforeU = wU.bytes();
    await assert.rejects(resolve(wU, {purchaseId: PURCHASE, kind: 'link-ledger-only',
      proof: linkProof(PURCHASE, 'payment', PAY_PARTS, payRec.revision)}), mismatch);
    assert.deepEqual(wU.bytes(), beforeU);
  }
  {
    const wU = await world(t);
    await reserve(wU, PURCHASE);
    const ev = executed(wU, 'payment', dem);
    await openSettlementWithoutEvent(wU, 'payment', ev, {settlementId: 'normal-sid'});
    await edit(wU, doc => { doc.settlementIntents.push(openUnsentRow('anchor')); });
    const beforeU = wU.bytes();
    await assert.rejects(resolve(wU, {purchaseId: PURCHASE, kind: 'replay-settlement',
      proof: replayProof(PURCHASE, 'payment', 'normal-sid', {priceOs: dem, networkFeeOs: dem, storageFeeOs: 0n}, ev)}), mismatch);
    await assert.rejects(resolve(wU, {purchaseId: PURCHASE, kind: 'replay-settlement',
      proof: replayProof(PURCHASE, 'anchor', 'unsent:anchor:1', ZERO, executed(wU, 'anchor', dem))}), mismatch);
    assert.deepEqual(wU.bytes(), beforeU);
  }

  // Replay against an open (unlinked) reservation refuses purchase_resolution_mismatch before any write or settle.
  {
    const wOpenRes = await world(t);
    await reserve(wOpenRes, PURCHASE);
    const openEv = executed(wOpenRes, 'payment', dem);
    await openSettlementWithoutEvent(wOpenRes, 'payment', openEv, {settlementId: 'open-res-sid'});
    await edit(wOpenRes, doc => {
      const row = doc.reservations.find(r => r.purchaseId === PURCHASE && r.stage === 'payment' && r.state === 'linked');
      row.state = 'open';
      delete row.ledgerRevision;
    });
    const beforeOpenRes = wOpenRes.bytes(), openResSettles = wOpenRes.settles;
    await assert.rejects(resolve(wOpenRes, {purchaseId: PURCHASE, kind: 'replay-settlement',
      proof: replayProof(PURCHASE, 'payment', 'open-res-sid', {priceOs: dem, networkFeeOs: dem, storageFeeOs: 0n}, openEv)}), mismatch);
    assert.deepEqual([wOpenRes.bytes(), wOpenRes.settles], [beforeOpenRes, openResSettles]);
  }
});

test('an owner that has ended cannot repeat a finished resolution while a later owner is live', async t => {
  const w = await world(t);
  await cutReservationBeforeDebit(w);
  const [{stage, intentId}] = w.saved().reservations, request = {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, stage, intentId)};
  let ended;
  await run(w, owner => { ended = owner; return w.lane.resolveMismatch(owner, request); });
  const before = w.bytes();
  await assert.rejects(run(w, () => w.lane.resolveMismatch(ended, request)), ownerRequired);
  assert.deepEqual(await run(w, owner => w.lane.resolveMismatch(owner, request)), []);
  assert.deepEqual(w.bytes(), before);
});

test('a replay audit row for another purchase cannot take the room kept for an issued payment', async t => {
  const w = await world(t), filler = purchase('fill');
  await reserve(w, PURCHASE);
  const outcome = executed(w, 'payment', dem);
  await openSettlementWithoutEvent(w, 'payment', outcome, {settlementId: 'room-replay'});
  // Fill the journal near the space kept for OTHER's issued payment before marking OTHER issued.
  await edit(w, doc => {
    doc.entries[OTHER] = {agreementAnchor: 'done', payment: 'issued'};
    doc.active = OTHER;
    const rest = largestRest(doc, OTHER);
    const limit = PURCHASE_JOURNAL_MAX_BYTES - rest.section - rest.other - 50;
    const parts = {priceOs: '0', networkFeeOs: '0', storageFeeOs: '0'};
    const padRow = (n, k) => ({stage: 'anchor', key: 'k'.repeat(k), purchaseId: filler, intentId: `f-${n}`, state: 'closed-refused', parts});
    let n = 0;
    while (Buffer.byteLength(JSON.stringify(doc)) + 1700 < limit) doc.reservations.push(padRow(n++, 1500));
    doc.reservations.push(padRow(n, 1));
    const left = limit - Buffer.byteLength(JSON.stringify(doc));
    if (left > 0) doc.reservations.at(-1).key += 'k'.repeat(Math.min(1499, left));
  });
  const before = w.bytes(), settlesBefore = w.settles;
  await assert.rejects(resolve(w, {purchaseId: PURCHASE, kind: 'replay-settlement',
    proof: replayProof(PURCHASE, 'payment', 'room-replay', {priceOs: dem, networkFeeOs: dem, storageFeeOs: 0n}, outcome)}),
  e => e.code === 'purchase_history_full' && e.purchaseId === OTHER && e.payment === 'unknown');
  assert.deepEqual([w.bytes(), w.settles], [before, settlesBefore]);
});

test('giving up an order record beside an open payment row allows other purchases, while a missing or older ledger still refuses', async t => {
  const w = await world(t, {cap: 200n}), second = purchase('b'), third = purchase('c'), fourth = purchase('d');
  await cutReservationBeforeDebit(w, PURCHASE, false);
  const anchorIntent = w.saved().reservations.find(r => r.purchaseId === PURCHASE && r.stage === 'anchor').intentId;
  const paymentIntent = w.saved().reservations.find(r => r.purchaseId === PURCHASE && r.stage === 'payment').intentId;

  // Before the first repair, another purchase of the same wallet reserves normally.
  assert.deepEqual(Object.keys(await run(w, owner => w.lane.reserveForPurchase(owner, order(second)))), STAGES);
  const olderLedger = w.bytes()[0];

  // After the first of two repairs (anchor abandoned, payment still open), another purchase is still possible.
  assert.deepEqual(await resolve(w, {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, 'anchor', anchorIntent)}), []);
  assert.deepEqual(Object.keys(await run(w, owner => w.lane.reserveForPurchase(owner, order(third)))), STAGES);

  // After the second repair, another purchase is also possible.
  assert.deepEqual(await resolve(w, {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, 'payment', paymentIntent)}), []);
  assert.deepEqual(Object.keys(await run(w, owner => w.lane.reserveForPurchase(owner, order(fourth)))), STAGES);

  // A ledger that is really older still refuses with purchase_budget_reconciliation_required (step older-ledger).
  writeFileSync(w.dir + '/spend-ledger.json', olderLedger);
  w.reopen();
  await assert.rejects(run(w, owner => w.lane.reserveForPurchase(owner, order(purchase('e')))),
    err => err.code === 'purchase_budget_reconciliation_required' && err.step === 'older-ledger');

  // An open anchor row beside an abandoned payment row still requires its anchor debit in a missing ledger.
  const wAnchor = await world(t);
  await cutReservationBeforeDebit(wAnchor, PURCHASE, true);
  const payIntent = wAnchor.saved().reservations.find(r => r.purchaseId === PURCHASE && r.stage === 'payment').intentId;
  await resolve(wAnchor, {purchaseId: PURCHASE, kind: 'abandoned-no-write', proof: abandonProof(PURCHASE, 'payment', payIntent)});
  rmSync(wAnchor.dir + '/spend-ledger.json', {force: true});
  wAnchor.reopen();
  await assert.rejects(run(wAnchor, owner => wAnchor.lane.reserveForPurchase(owner, order(purchase('f')))),
    err => err.code === 'purchase_budget_reconciliation_required' && err.step === 'older-ledger');
});

test('an open payment row beside a refused order record still needs its ledger record', async t => {
  const w = await world(t);
  await cutReservationBeforeDebit(w, PURCHASE, false);
  await edit(w, doc => { doc.reservations.find(r => r.purchaseId === PURCHASE && r.stage === 'anchor').state = 'closed-refused'; });
  assert.deepEqual([w.saved().reservations.map(r => [r.stage, r.state]), w.ledger.keyedAll()], [[['anchor', 'closed-refused'], ['payment', 'open']], []]);
  await assert.rejects(run(w, owner => w.lane.reserveForPurchase(owner, order(OTHER))),
    err => err.code === 'purchase_budget_reconciliation_required' && err.step === 'older-ledger');
});
