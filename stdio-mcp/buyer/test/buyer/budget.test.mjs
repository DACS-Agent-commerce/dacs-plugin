import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fork, spawnSync} from 'node:child_process';
import fs, * as nodeFs from 'node:fs';
import {existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {toolRefusal} from '../../src/outcomes.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';
import {assertWithheld, binding, invalid, move, order, step, withheld} from './wallet-worker.mjs';

import * as fees from '../../src/fees.mjs';
import {PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import {SpendLedger, SpendCapError, reservationKey} from '../../dist/spend.js';

const dem = 1_000_000_000n;
const {reservationParts} = fees;

test('reservationParts gives separate anchor and payment records, each network fee equal to the installed ceiling, totalling 39 DEM for a 1 DEM price and 2 DEM storage reserve', () => {
  assert.deepEqual(Object.keys(fees), ['PAID_WRITES_PER_APPROVAL', 'reservationParts']);
  assert.equal(fees.PAID_WRITES_PER_APPROVAL, 1);
  const ceiling = BigInt(PAID_WRITE_FEE_CEILING_OS);
  assert.equal(ceiling, 18n * dem);
  const parts = reservationParts(dem, 2n * dem);
  assert.deepEqual(parts, {
    anchor: {priceOs: 0n, networkFeeOs: ceiling, storageFeeOs: 2n * dem},
    payment: {priceOs: dem, networkFeeOs: ceiling, storageFeeOs: 0n},
  });
  assert.equal(Object.values(parts).flatMap(Object.values).reduce((a, b) => a + b), 39n * dem);
});

test('a 10 DEM cap refuses the anchor before any debit, a 20 DEM cap passes the anchor and refuses the payment, and a 39 DEM cap passes both at equality', t => {
  const parts = reservationParts(dem, 2n * dem);
  for (const [cap, limit, available] of [[10, null, 10], [20, null, 20], [39, null, 39], [39, '20', 20], [39, 'bad', 0]]) {
    const dir = mkdtempSync(join(tmpdir(), 'budget-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    if (limit) writeFileSync(join(dir, 'limits.json'), JSON.stringify({dailyCapOs: limit === 'bad' ? limit : limit + '000000000'}));
    const open = () => new SpendLedger(dir, BigInt(cap) * dem, () => new Date(1793102400000));
    const file = join(dir, 'spend-ledger.json');
    const bytes = () => existsSync(file) ? readFileSync(file) : null;
    let spent = 0;
    for (const [stage, cost] of [['anchor', 20], ['payment', 19]]) {
      const reserve = () => open().reserveKeyed(reservationKey('purchase', stage), parts[stage], stage);
      if (spent + cost > available) {
        const before = bytes();
        assert.throws(reserve, {name: SpendCapError.name, code: 'purchase_budget_cap_exceeded',
          message: `${stage} needs ${cost} DEM but only ${available - spent} DEM of today's ${available} DEM cap remains (DEMOS_DAILY_CAP_DEM)`});
        assert.deepEqual(bytes(), before);
        assert.equal(open().spentToday(), BigInt(spent) * dem);
        break;
      }
      const saved = reserve();
      assert.deepEqual(saved.parts, parts[stage]);
      assert.deepEqual(reserve(), saved);
      spent += cost;
      assert.equal(open().spentToday(), BigInt(spent) * dem);
    }
  }
});

test('the fee modules follow the installed ceiling: a changed value changes both network fees, and a malformed, zero or missing value is refused', () => {
  const hook = new URL('../helpers/fee-ceiling-hook.mjs', import.meta.url);
  const program = `
    import assert from 'node:assert/strict';
    import {reservationParts} from './src/fees.mjs';
    if (process.env.DACS_TEST_FEE_CEILING_OS === '42') {
      assert.deepEqual(reservationParts(1n, 2n), {
        anchor: {priceOs: 0n, networkFeeOs: 42n, storageFeeOs: 2n},
        payment: {priceOs: 1n, networkFeeOs: 42n, storageFeeOs: 0n},
      });
    } else {
      for (const args of [[1n, 2n], []]) assert.throws(() => reservationParts(...args),
        {name: 'TypeError', message: 'fee_ceiling_invalid'});
    }`;
  for (const value of ['42', '', '0', '-1', '1.5', '0x10', '01', undefined]) {
    const child = spawnSync(process.execPath, ['--import', hook.href, '--input-type=module', '-e', program], {
      cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 15_000,
      env: {...process.env, NODE_ENV: 'test', DACS_TEST_FEE_CEILING_OS: value},
    });
    assert.equal(child.status, 0, child.stderr);
  }
});

test('reservationParts refuses missing, non-bigint, negative and zero arguments before any reservation, and a changed storage reserve changes only the anchor', () => {
  const invalid = {name: 'TypeError', message: 'reservation_parts_invalid'};
  assert.throws(() => reservationParts(), invalid);
  assert.throws(() => reservationParts(1n), invalid);
  assert.throws(() => reservationParts(0n, 0n), invalid);
  for (const value of [undefined, null, 1, '1', -1n, Object(1n)]) {
    assert.throws(() => reservationParts(value, 1n), invalid);
    assert.throws(() => reservationParts(1n, value), invalid);
  }
  const parts = reservationParts(dem, 0n);
  assert.equal(parts.anchor.storageFeeOs, 0n);
  assert.deepEqual(reservationParts(dem, 3n * dem, 'ignored'),
    {...parts, anchor: {...parts.anchor, storageFeeOs: 3n * dem}});
});

const worker = fileURLToPath(new URL('./wallet-worker.mjs', import.meta.url));
const conflict = {code: 'purchase_reservation_key_conflict'};
const expired = {code: 'purchase_reservation_day_changed'};
const unbound = {code: 'purchase_reservation_unbound'};
const ownerRequired = {code: 'purchase_lane_owner_required'};
const capRefused = {code: 'purchase_budget_cap_exceeded'};
const lockRefused = {code: 'purchase_budget_locked_reconcile_before_retry'};
const pay = binding('payment');
const legacy = {priceOs: dem, storageFeeOs: 0n, networkFeeOs: 0n};

async function wallet(t, cap = 39n) {
  const dir = mkdtempSync(join(tmpdir(), 'reservation-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keystorePath = join(dir, 'wallet'), file = join(dir, 'spend-ledger.json');
  writeFileSync(keystorePath, 'fixture');
  let today = 0;
  const clock = () => new Date(today);
  const bytes = () => [file, keystorePath + '.purchases.json'].map(f => existsSync(f) ? readFileSync(f) : null);
  const reopen = () => {
    const ledger = new SpendLedger(dir, cap * dem, clock);
    const journal = createPurchaseJournal({keystorePath});
    const options = {ledger, journal, clock};
    return {...options, lane: createReservationLane(options)};
  };
  const initial = reopen();
  await initial.journal.open();
  return {...initial, dir, file, reopen, bytes, next: () => { today += 86400000; },
    lock: keystorePath + '.purchase-lock', inner: file + '.lock'};
}

const run = (w, fn) => w.journal.withLock(fn);
const atOpen = w => run(w, owner => w.lane.reconcileAtOpen(owner));
const reserve = (w, request = order) => run(w, owner => w.lane.reserveForPurchase(owner, request));
const roll = w => run(w, owner => w.lane.rolloverIfDue(owner, move));
function child(w, point, signal = null, status = null) {
  const result = spawnSync(process.execPath, [worker, w.dir, point], {encoding: 'utf8', timeout: 30000});
  assert.deepEqual([result.signal, result.status], [signal, status], result.stderr || String(result.error));
}
function clearDeadLocks(w, both = false) {
  assert.equal(existsSync(w.inner), both);
  if (both) unlinkSync(w.inner);
  unlinkSync(w.lock);
}
function cut(w, point) {
  child(w, point, 'SIGKILL');
  clearDeadLocks(w);
}

test("Reservation retries keep one debit across every intent, reserve and link cut", async t => {
  for (const [point, cost, states] of [['before', 0, []], ['intents', 0, ['open', 'open']],
    ['anchor', 20, ['open', 'open']], ['payment', 39, ['open', 'open']], ['link', 39, ['linked', 'linked']]]) {
    const w = await wallet(t);
    cut(w, point);
    const fresh = w.reopen();
    assert.equal(fresh.ledger.spentToday(), BigInt(cost) * dem);
    const rows = (await fresh.journal.read()).reservations ?? [];
    assert.deepEqual(rows.map(r => r.state), states);
    if (states.length && cost < 39) await run(fresh, owner => assertWithheld(fresh.lane, owner));
    for (let i = 0; i < 2; i++) {
      await reserve(fresh);
      assert.equal(fresh.ledger.spentToday(), 39n * dem);
      const linked = (await fresh.journal.read()).reservations;
      assert.deepEqual(linked.map(r => r.state), ['linked', 'linked']);
      if (rows.length) assert.deepEqual(linked.map(r => r.intentId), rows.map(r => r.intentId));
    }
  }
});

test("Linked retries preserve both keys, intent IDs, bindings and journal bytes", async t => {
  const w = await wallet(t);
  const first = await run(w, async owner => {
    const [pair] = await Promise.all([w.lane.reserveForPurchase(owner, order),
      assert.rejects(w.lane.reserveForPurchase(owner, order), conflict)]);
    return pair;
  });
  assert.notEqual(first.anchor.key, first.payment.key);
  await run(w, async owner => {
    await w.lane.bindReservedWrite(owner, pay);
    const view = w.journal.liveView(), before = w.bytes();
    assert.deepEqual(view.settlementIntents, []);
    assert.ok(Object.isFrozen(view.settlementIntents));
    assert.deepEqual(await w.lane.reserveForPurchase(owner, order), first);
    assert.equal(w.journal.liveView(), view);
    assert.deepEqual(w.bytes(), before);
    assert.equal(w.ledger.spentToday(), 39n * dem);
  });
});

test("Changed amounts refuse before any write on both open and linked retries", async t => {
  for (const point of ['intents', 'anchor', 'link']) {
    const w = await wallet(t);
    cut(w, point);
    const before = w.bytes();
    for (const change of [{priceOs: 2n * dem}, {storageReserveOs: 1n}])
      await assert.rejects(reserve(w, {...order, ...change}), conflict);
    assert.deepEqual(w.bytes(), before);
    await reserve(w);
    assert.equal(w.ledger.spentToday(), 39n * dem);
    assert.equal((await w.journal.read()).reservations.length, 2);
  }
});

test("Mismatched intents, records, histories and bindings withhold only their purchase", async t => {
  const pair = {operationId: pay.operationId, reservedWriteId: pay.reservedWriteId};
  for (const change of [
    rows => rows.splice(0, 1),
    rows => { rows[0].parts.storageFeeOs = '7'; },
    rows => { rows[0].binding = {operationId: 'start'}; },
    rows => { rows[0].binding = rows[1].binding = pair; },
    rows => { rows.push({...rows[0], binding: pair}); },
    rows => { rows[0].key = rows[1].key; },
    (rows, w) => { w.next(); w.ledger.rollover(rows[0].key, 'unmatched'); },
  ]) {
    const w = await wallet(t, 100n);
    await reserve(w);
    await w.journal.update(doc => { change(doc.reservations, w); });
    await reserve(w, {...order, purchaseId: 'other'});
    const before = w.bytes(), fresh = w.reopen();
    await run(fresh, async owner => {
      await assertWithheld(fresh.lane, owner);
      assert.equal(fresh.lane.coverage({...pay, purchaseId: 'other'}), undefined);
      await assert.rejects(fresh.lane.rolloverIfDue(owner, move), withheld);
    });
    assert.deepEqual(w.bytes(), before);
  }
});

test("A linked intent without its record withholds its purchase and every new debit, and the other purchase stays covered", async t => {
  for (const bound of [true, false]) {
    const w = await wallet(t, 200n);
    for (const purchaseId of [order.purchaseId, 'other']) await reserve(w, {...order, purchaseId});
    const file = JSON.parse(readFileSync(w.file));
    file.keyedReservations.shift();
    writeFileSync(w.file, JSON.stringify(file));
    if (bound) await w.journal.update(doc => { doc.reservations[0].binding = {operationId: pay.operationId, reservedWriteId: pay.reservedWriteId}; });
    const before = w.bytes(), fresh = w.reopen();
    await run(fresh, async owner => {
      await assertWithheld(fresh.lane, owner);
      assert.equal(fresh.lane.coverage({...pay, purchaseId: 'other'}), undefined);
      await assert.rejects(fresh.lane.rolloverIfDue(owner, move), withheld);
      await fresh.lane.reserveForPurchase(owner, {...order, purchaseId: 'other'});
      await assert.rejects(fresh.lane.reserveForPurchase(owner, {...order, purchaseId: 'new'}), withheld);
    });
    assert.deepEqual(w.bytes(), before);
  }
});

test("A bound intent that was never linked shows an older ledger too when its record is missing", async t => {
  const w = await wallet(t, 100n);
  // Stopped after the second debit, before the link. The payment is bound all the same, because both debits are there.
  cut(w, 'payment');
  await run(w, owner => w.lane.bindReservedWrite(owner, pay));
  assert.deepEqual((await w.journal.read()).reservations.map(r => [r.stage, r.state, !!r.binding]), [['anchor', 'open', false], ['payment', 'open', true]]);
  const current = readFileSync(w.file, 'utf8'), older = JSON.parse(current);
  older.keyedReservations.pop();
  older.days['1970-01-01'] = String(20n * dem);
  writeFileSync(w.file, JSON.stringify(older));
  const before = w.bytes(), fresh = w.reopen();
  await assert.rejects(reserve(fresh, {...order, purchaseId: 'other'}), {...withheld, step: 'older-ledger'});
  assert.deepEqual(w.bytes(), before);
  writeFileSync(w.file, current);
  await reserve(fresh, {...order, purchaseId: 'other'});
  assert.equal(fresh.ledger.spentToday(), 78n * dem);
});

test("A stop at any step of a reservation leaves room for another purchase", async t => {
  for (const point of ['intents', 'anchor', 'payment', 'link', 'next-intents', 'next-move', 'next-done', 'next-payment']) {
    const w = point.startsWith('next-') ? await stoppedYesterday(t, 100n) : await wallet(t, 100n);
    cut(w, point);
    const fresh = {...w, ...w.reopen()}, records = fresh.ledger.keyedAll(), spent = fresh.ledger.spentToday();
    for (const row of (await fresh.journal.read()).reservations) assert.ok(row.state === 'open' || records.some(r => r.key === row.key), point);
    await reserve(fresh, {...order, purchaseId: 'other'});
    assert.equal(fresh.ledger.spentToday(), spent + 39n * dem, point);
  }
});

test("The whole purchase must fit before any intent and retries count only missing stages", async t => {
  const w = await wallet(t);
  w.ledger.setUserLimit(38n * dem);
  const before = w.bytes();
  await assert.rejects(reserve(w), {...capRefused,
    message: "purchase needs 39 DEM but only 38 DEM of today's 38 DEM cap remains (DEMOS_DAILY_CAP_DEM)"});
  assert.deepEqual(w.bytes(), before);
  w.ledger.setUserLimit(39n * dem);
  cut(w, 'anchor');
  assert.equal(w.ledger.remainingToday(), 19n * dem);
  await reserve(w);
  w.ledger.check = assert.fail;
  await reserve(w);
  assert.equal(w.ledger.spentToday(), 39n * dem);
});

test("A restart after the anchor withholds both stages until the payment matches", async t => {
  const w = await wallet(t);
  cut(w, 'anchor');
  child(w, 'anchor-retry', null, 0);
});

const days = w => JSON.parse(readFileSync(w.file)).days;
const spend = (w, amount) => w.ledger.reserve({...legacy, priceOs: amount * dem}, 'other');
/** A purchase stopped after its first debit on a day that also holds 5 DEM of other spending. The next day has begun. */
async function stoppedYesterday(t, cap) {
  const w = await wallet(t, cap);
  cut(w, 'anchor');
  spend(w, 5n);
  w.next();
  return w;
}
/** Both debits are there once, on `day`, with `other` DEM beside them. The day the purchase began on holds its other spending alone. */
async function assertOneDay(w, day, other = 0n) {
  assert.deepEqual(w.ledger.keyedAll().map(r => [r.stage, r.day, r.remaining.networkFeeOs]), step.stages.map(s => [s, day, 18n * dem]));
  assert.deepEqual(days(w), {'1970-01-01': String(5n * dem), [day]: String((39n + other) * dem)});
  const {reservations, moves} = await w.journal.read();
  assert.deepEqual([...reservations, ...moves].map(r => r.state), ['linked', 'linked', 'done']);
  await run(w, () => { for (const stage of step.stages) assert.equal(w.lane.coverage(binding(stage)), undefined); });
}

test("A restart on the next day puts both debits of a purchase on that day", async t => {
  const w = await stoppedYesterday(t, 45n);
  spend(w, 6n);
  const fresh = {...w, ...w.reopen()};
  for (let i = 0; i < 2; i++) {
    await reserve(fresh);
    await assertOneDay(fresh, '1970-01-02', 6n);
  }
});

test("A restart on the next day charges nothing when only one of the two debits fits", async t => {
  const w = await stoppedYesterday(t, 100n);
  spend(w, 7n);
  w.ledger.setUserLimit(45n * dem);
  const before = w.bytes(), fresh = {...w, ...w.reopen()};
  await assert.rejects(reserve(fresh), {...capRefused,
    message: "purchase needs 39 DEM but only 38 DEM of today's 45 DEM cap remains (DEMOS_DAILY_CAP_DEM)"});
  assert.deepEqual(w.bytes(), before);
  await run(fresh, owner => assertWithheld(fresh.lane, owner));
  assert.deepEqual(fresh.ledger.keyedAll().map(r => [r.stage, r.day]), [['anchor', '1970-01-01']]);
  w.ledger.setUserLimit(46n * dem);
  await reserve(fresh);
  await assertOneDay(fresh, '1970-01-02', 7n);
});

test("A second stop while a purchase moves to the next day keeps each debit once and on one day", async t => {
  for (const point of ['next-intents', 'next-move', 'next-done', 'next-payment']) for (const later of [false, true]) {
    const w = await stoppedYesterday(t, 39n);
    cut(w, point);
    if (later) w.next();
    // With both debits made there is nothing left to move. The ordinary move takes them on together.
    const both = point === 'next-payment', day = later && !both ? '1970-01-03' : '1970-01-02', fresh = {...w, ...w.reopen()};
    if (!both) await run(fresh, owner => assertWithheld(fresh.lane, owner));
    for (let i = 0; i < 2; i++) await reserve(fresh);
    const records = fresh.ledger.keyedAll(), {[day]: held, '1970-01-01': other, ...rest} = days(w);
    assert.deepEqual(records.map(r => r.day), [day, day], point);
    assert.deepEqual([held, other], [String(39n * dem), String(5n * dem)]);
    assert.ok(Object.values(rest).every(os => os === '0'));
    const {moves} = await fresh.journal.read();
    assert.deepEqual(moves.map(m => [m.moveId, m.state]), records[0].moves.map(m => [m.id, 'done']));
    if (both && later) await roll(fresh);
    await run(fresh, () => { for (const stage of step.stages) assert.equal(fresh.lane.coverage(binding(stage)), undefined); });
  }
});

test("A purchase that moves to the next day is compared again after midnight and after other spending", async t => {
  for (const other of [6n, 7n]) for (const midnight of [false, true]) {
    const w = await stoppedYesterday(t, 45n), {updateUnderOwner} = w.journal;
    let writes = 0;
    // The first save of this call is the one of the move. The ledger has not taken it yet.
    w.lane = createReservationLane({...w, journal: {...w.journal, async updateUnderOwner(...args) {
      const saved = await updateUnderOwner(...args);
      if (++writes === 1) { if (midnight) w.next(); spend(w, other); }
      return saved;
    }}});
    const day = midnight ? '1970-01-03' : '1970-01-02';
    if (other === 6n) {
      await reserve(w);
      await assertOneDay(w, day, other);
      continue;
    }
    await assert.rejects(reserve(w), capRefused);
    // After midnight both are compared again before the move. On the same day the first debit moves and the second is refused.
    const [saved, ...none] = w.ledger.keyedAll();
    assert.deepEqual([saved.day, none], [midnight ? '1970-01-01' : day, []]);
    assert.equal(days(w)[day], String((midnight ? other : other + 20n) * dem));
    w.next();
    const fresh = {...w, ...w.reopen()};
    await reserve(fresh);
    assert.equal(new Set(fresh.ledger.keyedAll().map(r => r.day)).size, 1);
    assert.equal(fresh.ledger.spentToday(), 39n * dem);
    await run(fresh, () => fresh.lane.coverage(pay));
  }
});

test("A move the ledger has taken stays when the rest of the purchase is refused", async t => {
  for (const later of [false, true]) {
    const w = await stoppedYesterday(t, 45n);
    cut(w, 'next-move');
    const fresh = {...w, ...w.reopen()}, {check} = fresh.ledger, id = 'restart:1970-01-02:anchor';
    // The second check of the call runs with the move already saved by the stopped one.
    let checks = 0, sent;
    fresh.ledger.check = (...args) => { if (++checks === 2) sent = spend(w, 7n); return check.apply(fresh.ledger, args); };
    const taken = () => JSON.parse(readFileSync(w.file)).keyedReservations, before = taken();
    assert.deepEqual(before.map(r => [r.stage, r.day, r.moves.map(m => m.id)]), [['anchor', '1970-01-02', [id]]]);
    await assert.rejects(reserve(fresh), capRefused);
    assert.deepEqual(taken(), before);
    const {reservations, moves} = await fresh.journal.read();
    assert.deepEqual([reservations.map(r => [r.stage, r.state]), moves.map(m => [m.moveId, m.state])],
      [[['anchor', 'open'], ['payment', 'closed-refused']], [[id, 'open']]]);
    if (later) w.next(); else w.ledger.release(sent);
    const again = {...w, ...w.reopen()};
    for (let i = 0; i < 2; i++) await reserve(again);
    const day = later ? '1970-01-03' : '1970-01-02', left = later ? {'1970-01-02': String(7n * dem)} : {};
    assert.deepEqual(again.ledger.keyedAll().map(r => [r.stage, r.day]), step.stages.map(s => [s, day]));
    assert.deepEqual(days(w), {'1970-01-01': String(5n * dem), ...left, [day]: String(39n * dem)});
    assert.deepEqual((await again.journal.read()).moves.map(m => [m.moveId, m.state]), [id, ...later ? ['restart:1970-01-03:anchor'] : []].map(m => [m, 'done']));
    await run(again, () => { for (const stage of step.stages) assert.equal(again.lane.coverage(binding(stage)), undefined); });
  }
});

test("A missing debit is never charged to the past day of a debit that is already settled", async t => {
  const w = await wallet(t, 100n), original = w.ledger.reserveKeyed.bind(w.ledger);
  w.ledger.setUserLimit(39n * dem);
  w.ledger.reserveKeyed = (key, ...args) => {
    if (key === reservationKey(order.purchaseId, 'payment')) spend(w, 1n);
    return original(key, ...args);
  };
  await assert.rejects(reserve(w), capRefused);
  const fresh = {...w, ...w.reopen()};
  fresh.lane = createReservationLane({...fresh, isVerifiedEvidence: () => true, currentHistorySeq: () => 1});
  await run(fresh, async owner => {
    await fresh.lane.bindReservedWrite(owner, binding('anchor'));
    await fresh.lane.settleStage(owner, {purchaseId: order.purchaseId, stage: 'anchor', settlementId: 'paid',
      outcome: {kind: 'executed', feeOs: dem}, historySeq: 1, expectedRevision: fresh.journal.liveView().revision});
  });
  assert.deepEqual(days(w), {'1970-01-01': String(4n * dem)});
  w.next();
  await reserve(fresh);
  assert.deepEqual(days(w), {'1970-01-01': String(4n * dem), '1970-01-02': String(19n * dem)});
  await run(fresh, () => assert.throws(() => fresh.lane.coverage(binding('anchor')), expired));
});

test("A purchase goes on while the ledger still holds the day of its first debit, also when that day takes no new debit", async t => {
  const other = {...order, purchaseId: 'other'};
  for (const [day, total, close] of [
    // Another purchase moved off the day.
    ['1970-01-02', 78n, async w => {
      await reserve(w, other);
      w.next();
      await run(w, owner => w.lane.rolloverIfDue(owner, {...move, purchaseId: 'other'}));
    }],
    // A later day was removed. Days with a purchase on them stay.
    ['1970-01-04', 44n, async w => {
      w.next();
      w.ledger.release(spend(w, 5n));
      for (let i = 0; i < 2; i++) w.next();
      spend(w, 5n);
      assert.equal(JSON.parse(readFileSync(w.file)).prunedThrough, '1970-01-02');
    }],
  ]) {
    const w = await wallet(t, 100n);
    cut(w, 'anchor');
    await close(w);
    const fresh = {...w, ...w.reopen()};
    for (let i = 0; i < 2; i++) await reserve(fresh);
    const own = fresh.ledger.keyedAll().filter(r => r.purchaseId === order.purchaseId);
    assert.deepEqual(own.map(r => [r.stage, r.day]), step.stages.map(s => [s, day]));
    assert.deepEqual(days(w), {'1970-01-01': '0', [day]: String(total * dem)});
    await run(fresh, () => { for (const stage of step.stages) assert.equal(fresh.lane.coverage(binding(stage)), undefined); });
  }
});

test("A purchase stays as it was when the day of its first debit was removed or its ledger cannot be read", async t => {
  const removeDay = text => {
    const {days: {'1970-01-01': removed, ...left}, ...file} = JSON.parse(text);
    assert.equal(removed, String(25n * dem));
    return JSON.stringify({...file, version: 2, days: left, prunedThrough: '1970-01-01'});
  };
  for (const damage of [removeDay, text => text.slice(1)]) {
    const w = await stoppedYesterday(t, 100n), saved = readFileSync(w.file, 'utf8');
    writeFileSync(w.file, damage(saved));
    const before = w.bytes(), fresh = {...w, ...w.reopen()};
    await assert.rejects(reserve(fresh), {...withheld, step: 'spend-ledger'});
    assert.deepEqual(w.bytes(), before);
    writeFileSync(w.file, saved);
    await reserve(fresh);
    await assertOneDay(fresh, '1970-01-02');
  }
});

test("A fresh process resumes unfinished moves by ID and closes recorded moves without repeating them", async t => {
  for (const point of ['move-intents', 'move-anchor', 'move-payment']) {
    const w = await wallet(t);
    await reserve(w);
    cut(w, point);
    const view = await w.journal.read();
    assert.deepEqual(view.moves.map(x => x.state), ['open', 'open']);
    child(w, point + '-retry', null, 0);
  }
  const w = await wallet(t);
  cut(w, 'anchor');
  w.next();
  await w.journal.read();
  await w.journal.update(doc => {
    doc.moves = [{key: doc.reservations[0].key, stage: 'anchor', moveId: 'resume:anchor', state: 'open'}];
  });
  await assert.rejects(roll(w), withheld);
  await reserve(w);
  await roll(w);
  assert.equal(w.ledger.spentToday(), 39n * dem);
});

function releasePayment(w) {
  const key = reservationKey(order.purchaseId, 'payment');
  w.ledger.settle(key, 'release', w.ledger.keyed(key).parts, {release: true});
}

test("Midnight moves open debits under the cap and a ledger-only release blocks rollover", async t => {
  const w = await wallet(t);
  await reserve(w);
  const before = w.bytes();
  await roll(w);
  assert.deepEqual(w.bytes(), before);
  w.next();
  w.ledger.setUserLimit(0n);
  await assert.rejects(roll(w), {...capRefused,
    message: "purchase needs 39 DEM but only 0 DEM of today's 0 DEM cap remains (DEMOS_DAILY_CAP_DEM)"});
  assert.deepEqual(w.bytes(), before);
  w.ledger.setUserLimit(39n * dem);
  await roll(w);
  await roll(w);
  assert.equal(w.ledger.spentToday(), 39n * dem);
  releasePayment(w);
  const released = w.bytes();
  await assert.rejects(roll(w), withheld);
  await run(w, owner => assert.throws(() => w.lane.registerStep(owner, step), withheld));
  assert.deepEqual(w.bytes(), released);
  assert.equal(w.ledger.spentToday(), 39n * dem);
});

test("An undercounted day blocks both purchases in either order across restart", async t => {
  const w = await wallet(t, 78n);
  await reserve(w);
  await reserve(w, {...order, purchaseId: 'second'});
  const file = JSON.parse(readFileSync(w.file));
  file.days['1970-01-01'] = String(39n * dem);
  w.ledger.setUserLimit(39n * dem);
  let signs = 0;
  for (let i = 0; i < 2; i++) {
    file.keyedReservations.reverse();
    writeFileSync(w.file, JSON.stringify(file));
    const before = w.bytes();
    for (const {journal, lane} of [w, w.reopen()]) await journal.withLock(owner => {
      for (const purchaseId of [order.purchaseId, 'second']) {
        assert.throws(() => { lane.coverage({...pay, purchaseId}); lane.egressAllowed(pay); signs++; }, withheld);
        assert.throws(() => lane.registerStep(owner, {...step, purchaseId}), withheld);
      }
    });
    assert.deepEqual(w.bytes(), before);
  }
  assert.equal(signs, 0);
});

test("Each reserve and move counts its stage once and preserves other spending", async t => {
  for (const extra of [0n, dem]) {
    const w = await wallet(t, 40n);
    if (extra) w.ledger.reserve(legacy, 'other');
    const spent = [];
    for (const name of ['reserveKeyed', 'rollover']) {
      const write = w.ledger[name].bind(w.ledger);
      w.ledger[name] = (...args) => {
        const row = write(...args);
        spent.push(w.reopen().ledger.spentToday());
        return row;
      };
    }
    await reserve(w);
    w.next();
    await roll(w);
    assert.deepEqual(spent, [extra + 20n * dem, extra + 39n * dem, 20n * dem, 39n * dem]);
    assert.equal(JSON.parse(readFileSync(w.file)).days['1970-01-01'], String(extra));
    await reserve(w);
    assert.equal(w.ledger.spentToday(), 39n * dem);
  }
});

async function holdingWorker(t, w, point) {
  const proc = fork(worker, [w.dir, point], {timeout: 30000});
  t.after(() => { if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL'); });
  const done = once(proc, 'exit');
  assert.deepEqual(await Promise.race([once(proc, 'message').then(([msg]) => msg), done]), 'locked');
  return async () => {
    proc.kill('SIGKILL');
    assert.deepEqual(await done, [null, 'SIGKILL']);
  };
}

test("A second process cannot acquire the same wallet lock", async t => {
  const w = await wallet(t);
  await run(w, () => child(w, 'busy', null, 23));
});

test("Death inside either ledger write leaves both locks until operator recovery", {timeout: 90000}, async t => {
  for (const point of ['reserve-ledger', 'move-ledger']) {
    const w = await wallet(t);
    if (point === 'move-ledger') { await reserve(w); w.next(); }
    const kill = await holdingWorker(t, w, point);
    await kill();
    const before = w.bytes();
    await assert.rejects(reserve(w), {code: 'journal_locked'});
    assert.throws(() => w.ledger.reserve(legacy, 'other'), {code: 'purchase_budget_locked_reconcile_before_retry'});
    assert.deepEqual(w.bytes(), before);
    clearDeadLocks(w, true);
    for (let i = 0; i < 2; i++) {
      if (point === 'move-ledger') await roll(w);
      else await reserve(w);
      assert.equal(w.ledger.spentToday(), 39n * dem);
      assert.equal(w.ledger.keyedAll().length, 2);
    }
  }
});

test("Death before the ledger lock leaves only the wallet lock and no new authority", async t => {
  const w = await wallet(t);
  await reserve(w);
  const before = w.bytes();
  const kill = await holdingWorker(t, w, 'wallet');
  await kill();
  await assert.rejects(run(w, assert.fail), {code: 'journal_locked'});
  clearDeadLocks(w);
  for (let i = 0; i < 2; i++) await reserve(w.reopen());
  assert.deepEqual(w.bytes(), before);
});

test("A cap refusal closes only absent stages and a retry keeps the charged anchor", async t => {
  for (const stage of step.stages) {
    const w = await wallet(t);
    const original = w.ledger.reserveKeyed.bind(w.ledger);
    let id, charged;
    w.ledger.reserveKeyed = (key, ...args) => {
      if (key === reservationKey(order.purchaseId, stage)) {
        id = w.ledger.reserve({...legacy, priceOs: stage === 'anchor' ? 20n * dem : dem}, 'other');
        charged = w.bytes()[0];
      }
      return original(key, ...args);
    };
    await assert.rejects(reserve(w), capRefused);
    const fresh = w.reopen(), previous = (await fresh.journal.read()).reservations;
    assert.deepEqual(w.bytes()[0], charged);
    assert.deepEqual(previous.map(r => [r.state, r.code]), step.stages.map(s =>
      stage === 'payment' && s === 'anchor' ? ['open', undefined] : ['closed-refused', capRefused.code]));
    await run(fresh, () => assert.throws(() => fresh.lane.coverage(pay), invalid));
    fresh.ledger.release(id);
    await reserve(fresh);
    const rows = (await fresh.journal.read()).reservations;
    assert.equal(rows.length, stage === 'anchor' ? 4 : 3);
    assert.equal(new Set(rows.map(r => r.intentId)).size, rows.length);
    assert.equal(rows.filter(r => r.state === 'linked').length, 2);
    assert.equal(fresh.ledger.spentToday(), 39n * dem);
  }
});

test("A failed refusal write keeps the intent withheld until a matching retry", async t => {
  const w = await wallet(t);
  const update = w.journal.updateUnderOwner;
  let calls = 0;
  w.lane = createReservationLane({...w, journal: {...w.journal, updateUnderOwner(...args) {
    if (++calls === 2) throw new Error('write failed');
    return update(...args);
  }}});
  w.ledger.reserveKeyed = () => { throw Object.assign(new Error('cap'), capRefused); };
  await assert.rejects(reserve(w), withheld);
  const fresh = w.reopen();
  await run(fresh, owner => assertWithheld(fresh.lane, owner));
  await reserve(fresh);
  assert.equal(fresh.ledger.spentToday(), 39n * dem);
});

test("A journal save of uncertain outcome in closeRefused keeps its own error", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'uncertain-refusal-')));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keystorePath = join(dir, 'wallet');
  writeFileSync(keystorePath, 'fixture');
  const directories = new Set();
  let inRefusal = false;
  const fsImpl = {...nodeFs,
    openSync(path, ...rest) {
      const fd = nodeFs.openSync(path, ...rest);
      if (path === dir) directories.add(fd); else directories.delete(fd);
      return fd;
    },
    fsyncSync(fd) {
      if (inRefusal && directories.has(fd)) throw Object.assign(new Error('directory sync failed'), {code: 'EIO'});
      return nodeFs.fsyncSync(fd);
    },
  };
  const clock = () => new Date(0);
  const journal = createPurchaseJournal({keystorePath, fsImpl});
  await journal.open();
  const ledger = new SpendLedger(dir, 39n * dem, clock);
  const original = ledger.reserveKeyed.bind(ledger);
  ledger.reserveKeyed = (key, ...args) => {
    ledger.reserve({...legacy, priceOs: 20n * dem}, 'other');
    inRefusal = true;
    return original(key, ...args);
  };
  const lane = createReservationLane({ledger, journal, clock});
  await assert.rejects(journal.withLock(owner => lane.reserveForPurchase(owner, order)), {code: 'purchase_journal_commit_uncertain'});
  assert.equal(inRefusal, true);
  const saved = JSON.parse(readFileSync(keystorePath + '.purchases.json', 'utf8'));
  assert.deepEqual(saved.reservations.map(r => [r.state, r.code]),
    [['closed-refused', capRefused.code], ['closed-refused', capRefused.code]]);
});

test("A taken ledger lock leaves the journal unchanged across thirty retries, keeps open rows unchanged, and lets a late lock close", async t => {
  const fastClock = () => {
    const {now} = Date;
    const mock = t.mock.method(Date, 'now', () => now() + 1000 * mock.mock.callCount());
    return mock;
  };
  // Thirty tries on a fresh purchase leave the journal byte for byte the same; once cleared it reserves once.
  {
    const w = await wallet(t), mock = fastClock();
    const before = w.bytes(), rev = (await w.journal.read()).revision;
    writeFileSync(w.inner, '');
    for (let i = 0; i < 30; i++) {
      await assert.rejects(reserve(w), lockRefused);
      assert.deepEqual(w.bytes(), before);
      assert.equal((await w.journal.read()).revision, rev);
    }
    unlinkSync(w.inner);
    mock.mock.restore();
    await reserve(w);
    assert.equal(w.ledger.spentToday(), 39n * dem);
    assert.deepEqual((await w.journal.read()).reservations.map(r => r.state), ['linked', 'linked']);
  }
  // When the purchase already has open rows (two open rows or one open row after a refused payment), a taken lock changes nothing.
  for (const point of ['intents', 'anchor']) {
    const w = await wallet(t);
    cut(w, point);
    const before = w.bytes(), rev = (await w.journal.read()).revision, mock = fastClock();
    writeFileSync(w.inner, '');
    await assert.rejects(reserve(w), lockRefused);
    assert.deepEqual(w.bytes(), before);
    assert.equal((await w.journal.read()).revision, rev);
    unlinkSync(w.inner);
    mock.mock.restore();
    await reserve(w);
    assert.equal(w.ledger.spentToday(), 39n * dem);
    assert.equal((await w.journal.read()).reservations.length, 2);
  }
  // A purchase with both debits linked needs no ledger write: its repeat gives the same pair under a taken lock.
  {
    const w = await wallet(t), pair = await reserve(w), before = w.bytes(), mock = fastClock();
    writeFileSync(w.inner, '');
    assert.deepEqual(await reserve(w), pair);
    assert.deepEqual(w.bytes(), before);
    unlinkSync(w.inner);
    mock.mock.restore();
  }
  {
    const w = await wallet(t), original = w.ledger.reserveKeyed.bind(w.ledger);
    let blocker;
    w.ledger.reserveKeyed = (key, ...args) => {
      if (key === reservationKey(order.purchaseId, 'payment')) blocker = spend(w, 1n);
      return original(key, ...args);
    };
    await assert.rejects(reserve(w), capRefused);
    w.ledger.release(blocker);
    const fresh = w.reopen(), before = w.bytes(), rev = (await fresh.journal.read()).revision, mock = fastClock();
    writeFileSync(w.inner, '');
    await assert.rejects(reserve(fresh), lockRefused);
    assert.deepEqual(w.bytes(), before);
    assert.equal((await fresh.journal.read()).revision, rev);
    unlinkSync(w.inner);
    mock.mock.restore();
    await reserve(fresh);
    assert.equal(fresh.ledger.spentToday(), 39n * dem);
  }
  // When the lock is taken only between the initial lock check and the debit, today's closing path stays.
  {
    const w = await wallet(t), original = w.ledger.reserveKeyed.bind(w.ledger), mock = fastClock();
    w.ledger.reserveKeyed = (...args) => {
      if (!existsSync(w.inner)) writeFileSync(w.inner, '');
      return original(...args);
    };
    await assert.rejects(reserve(w), lockRefused);
    assert.deepEqual((await w.journal.read()).reservations.map(r => [r.state, r.code]),
      [['closed-refused', lockRefused.code], ['closed-refused', lockRefused.code]]);
    unlinkSync(w.inner);
    mock.mock.restore();
    const fresh = w.reopen();
    await reserve(fresh);
    assert.equal(fresh.ledger.spentToday(), 39n * dem);
    assert.equal((await fresh.journal.read()).reservations.filter(r => r.state === 'linked').length, 2);
  }
});

test("An open row left alone after a refused second debit shows a missing or older ledger, while normal states do not", async t => {
  const olderError = error => error.code === withheld.code && error.step === 'older-ledger' &&
    /^the spend ledger is missing or older than the purchase journal and lacks a reserved purchase or a finished move; .* until the current ledger file is put back$/.test(error.message) &&
    toolRefusal(error).code === 'purchase_ledger_outdated';
  // Half-reserved after a refused second debit: anchor is open with its debit, payment is closed-refused.
  // Another purchase, reserved first and still in the older ledger, is no partner of that anchor.
  for (const older of ['empty', 'deleted', 'with an earlier purchase']) {
    const earlier = older.startsWith('with') ? 39n : 0n, w = await wallet(t, 45n + earlier), original = w.ledger.reserveKeyed.bind(w.ledger);
    if (earlier) await reserve(w, {...order, purchaseId: 'earlier'});
    const old = earlier ? readFileSync(w.file, 'utf8') : JSON.stringify({version: 1, days: {}});
    let blocker;
    w.ledger.reserveKeyed = (key, ...args) => {
      if (key === reservationKey(order.purchaseId, 'payment')) blocker = spend(w, 7n);
      return original(key, ...args);
    };
    await assert.rejects(reserve(w), capRefused);
    w.ledger.release(blocker);
    assert.deepEqual((await w.journal.read()).reservations.filter(r => r.purchaseId === order.purchaseId).map(r => [r.stage, r.state]),
      [['anchor', 'open'], ['payment', 'closed-refused']]);
    const current = readFileSync(w.file, 'utf8');
    if (older === 'deleted') unlinkSync(w.file); else writeFileSync(w.file, old);
    const before = w.bytes(), fresh = w.reopen();
    await assert.rejects(reserve(fresh, {...order, purchaseId: 'other'}), olderError);
    await assert.rejects(reserve(fresh, order), olderError);
    assert.deepEqual(w.bytes(), before);
    writeFileSync(w.file, current);
    const restored = w.reopen();
    await assert.rejects(reserve(restored, {...order, purchaseId: 'other'}), capRefused);
    await reserve(restored, order);
    assert.equal(restored.ledger.spentToday(), (39n + earlier) * dem);
  }
  // Normal states: with the current ledger a half-reserved purchase still allows another purchase that fits,
  // and a purchase refused on its first debit (both closed-refused) allows another purchase too.
  {
    const w = await wallet(t, 100n), original = w.ledger.reserveKeyed.bind(w.ledger);
    let blocker;
    w.ledger.reserveKeyed = (key, ...args) => {
      if (key === reservationKey(order.purchaseId, 'payment')) blocker = spend(w, 70n);
      return original(key, ...args);
    };
    await assert.rejects(reserve(w), capRefused);
    w.ledger.release(blocker);
    const fresh = w.reopen();
    await reserve(fresh, {...order, purchaseId: 'other'});
    assert.equal(fresh.ledger.spentToday(), 59n * dem);
    await reserve(fresh, order);
    assert.equal(fresh.ledger.spentToday(), 78n * dem);
  }
  {
    const w = await wallet(t, 100n), original = w.ledger.reserveKeyed.bind(w.ledger);
    let blocker;
    w.ledger.reserveKeyed = (key, ...args) => {
      if (key === reservationKey(order.purchaseId, 'anchor')) blocker = spend(w, 90n);
      return original(key, ...args);
    };
    await assert.rejects(reserve(w), capRefused);
    w.ledger.release(blocker);
    const fresh = w.reopen();
    await reserve(fresh, {...order, purchaseId: 'other'});
    assert.equal(fresh.ledger.spentToday(), 39n * dem);
  }
});

test("An interrupted binding can be retried without changing the debit", async t => {
  const w = await wallet(t);
  await reserve(w);
  await run(w, async owner => {
    const error = new Error('write failed');
    const failing = createReservationLane({...w, journal: {...w.journal, updateUnderOwner() { throw error; }}});
    const before = w.bytes();
    await assert.rejects(failing.bindReservedWrite(owner, pay), error);
    assert.deepEqual(w.bytes(), before);
  });
  const fresh = w.reopen();
  await run(fresh, async owner => {
    fresh.lane.registerStep(owner, step);
    assert.throws(() => fresh.lane.egressAllowed(pay), unbound);
    await fresh.lane.bindReservedWrite(owner, pay);
    fresh.lane.egressAllowed(pay);
    assert.equal(fresh.ledger.spentToday(), 39n * dem);
  });
});

test("Only a matching immutable write binding permits the first byte", async t => {
  const w = await wallet(t), {lane} = w;
  await run(w, async owner => {
    await assert.rejects(lane.bindReservedWrite(owner, pay), {code: 'purchase_reservation_missing'});
    await lane.reserveForPurchase(owner, order);
    lane.registerStep(owner, step);
    for (const stage of step.stages) {
      const write = binding(stage), ledgerBytes = w.bytes()[0];
      let sent = 0;
      const send = () => { lane.egressAllowed(write); sent++; };
      assert.throws(send, unbound);
      assert.equal(sent, 0);
      assert.equal(await lane.bindReservedWrite(owner, write), undefined);
      send();
      assert.equal(sent, 1);
      const before = w.bytes();
      assert.deepEqual(before[0], ledgerBytes);
      assert.equal(w.journal.liveView().reservations.length, 2);
      await lane.bindReservedWrite(owner, write);
      const other = {...write, operationId: 'other'};
      await assert.rejects(lane.bindReservedWrite(owner, other), invalid);
      await assert.rejects(lane.bindReservedWrite(owner, {...write, reservedWriteId: write.reservedWriteId + '0'}), invalid);
      lane.registerStep(owner, {...step, operationId: 'other'}).release();
      assert.deepEqual(w.bytes(), before);
    }
    lane.registerStep(owner, {...step, operationId: 'other'});
    assert.throws(() => lane.egressAllowed({...pay, operationId: 'other'}), invalid);
  });
});

test("Egress requires a live step with the current day and revision", async t => {
  const w = await wallet(t), {lane} = w;
  const check = () => lane.egressAllowed(pay);
  assert.throws(check, invalid);
  await run(w, async owner => {
    await lane.reserveForPurchase(owner, order);
    await lane.bindReservedWrite(owner, pay);
    const handle = lane.registerStep(owner, step), before = w.bytes();
    assert.equal(check(), undefined);
    w.next();
    assert.throws(check, expired);
    await lane.bindReservedWrite(owner, pay);
    assert.deepEqual(w.bytes(), before);
    await lane.rolloverIfDue(owner, move);
    assert.throws(check, invalid);
    handle.release();
    handle.release();
    assert.throws(check, invalid);
    lane.registerStep(owner, step);
    assert.equal(check(), undefined);
  });
  assert.throws(check, invalid);
  await run(w, owner => lane.registerStep(owner, step));
});

const paymentOnly = {...step, stages: ['payment']};

test("Pre-open coverage omits binding and bind rechecks the registered snapshot", async t => {
  const w = await wallet(t), {lane} = w;
  assert.ok(!('stillCovers' in lane));
  await reserve(w);
  const late = await run(w, async owner => {
    const handle = lane.registerStep(owner, paymentOnly);
    assert.ok(Object.isFrozen(handle));
    const {stillCovers} = handle, before = w.bytes();
    assert.equal(stillCovers('payment'), undefined);
    for (const args of [[], [1], ['anchor'], ['other'], ['payment', 'extra']]) assert.throws(() => stillCovers(...args), invalid);
    assert.throws(() => lane.egressAllowed(pay), unbound);
    w.next();
    assert.throws(() => stillCovers('payment'), expired);
    await assert.rejects(lane.bindReservedWrite(owner, pay), expired);
    assert.deepEqual(w.bytes(), before);
    await lane.rolloverIfDue(owner, move);
    const moved = w.bytes();
    assert.throws(() => stillCovers('payment'), invalid);
    await assert.rejects(lane.bindReservedWrite(owner, pay), invalid);
    assert.deepEqual(w.bytes(), moved);
    handle.release();
    const fresh = lane.registerStep(owner, paymentOnly);
    assert.throws(() => stillCovers('payment'), invalid);
    await lane.bindReservedWrite(owner, pay);
    assert.equal(lane.egressAllowed(pay), undefined);
    releasePayment(w);
    assert.throws(() => fresh.stillCovers('payment'), withheld);
    assert.throws(() => lane.egressAllowed(pay), withheld);
    return fresh;
  });
  assert.throws(() => late.stillCovers('payment'), invalid);
});

test("A wallet opens only while the registered payment still has coverage", async t => {
  const w = await wallet(t), {lane} = w;
  let opens = 0;
  const open = (handle, stage = 'payment') => { handle.stillCovers(stage); opens++; };
  await reserve(w);
  const late = await run(w, async owner => {
    const handle = lane.registerStep(owner, paymentOnly);
    open(handle);
    assert.equal(opens, 1);
    opens = 0;
    assert.throws(() => open(handle, 'anchor'), invalid);
    handle.release();
    assert.throws(() => open(handle), invalid);
    const next = lane.registerStep(owner, paymentOnly);
    w.next();
    assert.throws(() => open(next), expired);
    await lane.rolloverIfDue(owner, move);
    assert.throws(() => open(next), invalid);
    next.release();
    const fresh = lane.registerStep(owner, paymentOnly);
    releasePayment(w);
    assert.throws(() => open(fresh), withheld);
    return fresh;
  });
  assert.throws(() => open(late), invalid);
  assert.equal(opens, 0);
});

test("released stages are reported only when nothing is held", async t => {
  const id = order.purchaseId, both = ['anchor', 'payment'], key = stage => reservationKey(id, stage);
  for (const nextDay of [false, true]) {
    const w = await wallet(t, 100n);
    const released = (purchaseId = id, lane = w.lane) => run(w, async () => lane.releasedStages()(purchaseId));
    const settle = (stage, settlementId, release) => w.ledger.settle(key(stage), settlementId, w.ledger.keyed(key(stage)).remaining, {release});
    /** What the lane says while one more row stands in a section of the journal. */
    const beside = async (section, row, purchaseId) => {
      await run(w, owner => w.journal.updateUnderOwner(owner, doc => { (doc[section] ??= []).push(row); }));
      const answer = await released(purchaseId);
      await run(w, owner => w.journal.updateUnderOwner(owner, doc => { doc[section].pop(); }));
      return answer;
    };
    assert.deepEqual(await released(), []);
    await reserve(w);
    // Another purchase stays held to the end and must not matter.
    await reserve(w, {...order, purchaseId: 'another'});
    if (nextDay) w.next();
    assert.equal(await released(), null);
    settle('anchor', 'done', true);
    assert.equal(await released(), null, 'the payment is still held');
    settle('payment', 'kept', false);
    assert.equal(await released(), null, 'a settlement without release ends nothing');
    settle('payment', 'done', true);
    const answer = await released();
    assert.deepEqual(answer, both);
    assert.ok(Object.isFrozen(answer));
    assert.equal(await released('another'), null);

    const [row] = await run(w, async () => w.journal.liveView().reservations);
    assert.equal(await beside('reservations', {...row, intentId: 'late', state: 'open'}), null);
    assert.deepEqual(await beside('reservations', {...row, intentId: 'late', state: 'closed-refused'}), both);
    const lost = {...row, purchaseId: 'lost', key: reservationKey('lost', 'anchor'), intentId: 'lost'};
    assert.equal(await beside('reservations', lost, 'lost'), null, 'a linked reservation without its debit');
    assert.deepEqual(await beside('reservations', {...lost, state: 'abandoned-no-write'}, 'lost'), []);
    const moving = {stage: 'payment', key: key('payment'), moveId: 'late:payment', state: 'open'};
    assert.equal(await beside('moves', moving), null);
    assert.deepEqual(await beside('moves', {...moving, state: 'done'}), both);
    const settling = {stage: 'payment', key: key('payment'), purchaseId: id, intentId: 'late', settlementId: 'late', release: true,
      retained: row.parts, historySeq: 1, expectedRevision: 1, state: 'open'};
    assert.equal(await beside('settlementIntents', settling), null);
    assert.deepEqual(await beside('settlementIntents', {...settling, state: 'done'}), both);
    assert.deepEqual(await beside('settlementIntents', {...settling, purchaseId: 'another'}), both);
    // The journal has no section for an operator's decision yet, so a stand-in shows one the way the live view will.
    for (const [state, purchaseId, expected] of [['pending', id, null], ['done', id, both], ['pending', 'another', both]]) {
      const journal = {...w.journal, liveView: () => ({...w.journal.liveView(), resolutionAudit: [{purchaseId, state}]})};
      assert.deepEqual(await released(id, createReservationLane({...w, journal})), expected);
    }
  }
});

test("Invalid inputs, duplicate steps and missing or expired owners grant no authority", async t => {
  const w = await wallet(t), foreign = await wallet(t);
  const hooks = {isVerifiedEvidence: assert.fail, currentHistorySeq: assert.fail};
  const lane = createReservationLane({...w, ...hooks});
  for (const name of ['clock', ...Object.keys(hooks)])
    for (const bad of [false, null, undefined]) assert.throws(() => createReservationLane({...w, [name]: bad}), invalid);
  for (const bad of [false, null, undefined, {}]) assert.throws(() => createReservationLane({...w, readUnsentStart: bad}), invalid);
  const noOwner = async owner => {
    await assert.rejects(lane.reserveForPurchase(owner, order), ownerRequired);
    await assert.rejects(lane.rolloverIfDue(owner, move), ownerRequired);
    await assert.rejects(lane.bindReservedWrite(owner, pay), ownerRequired);
    assert.throws(() => lane.registerStep(owner, step), ownerRequired);
  };
  await noOwner();
  const dead = await run(w, async owner => {
    await run(foreign, noOwner);
    await lane.reserveForPurchase(owner, order);
    await lane.rolloverIfDue(owner, move);
    const before = w.bytes();
    lane.registerStep(owner, step);
    assert.throws(() => lane.registerStep(owner, step), invalid);
    for (const bad of ['', 0, 'a'.repeat(257)]) {
      await assert.rejects(lane.reserveForPurchase(owner, {...order, purchaseId: bad}), invalid);
      await assert.rejects(lane.rolloverIfDue(owner, {...move, moveId: bad}), invalid);
      await assert.rejects(lane.bindReservedWrite(owner, {...pay, reservedWriteId: bad}), invalid);
      assert.throws(() => lane.registerStep(owner, {...step, operationId: bad}), invalid);
    }
    for (const bad of [0n, 1, -1n, null]) {
      await assert.rejects(lane.reserveForPurchase(owner, {...order, priceOs: bad}), invalid);
      if (bad !== 0n) await assert.rejects(lane.reserveForPurchase(owner, {...order, storageReserveOs: bad}), invalid);
    }
    for (const stages of [[], null, 'payment', ['other'], ['payment', 'payment']])
      assert.throws(() => lane.registerStep(owner, {...step, operationId: 'new', stages}), invalid);
    for (const bad of [null, [], {...pay, stage: 'other'}]) {
      assert.throws(() => lane.egressAllowed(bad), invalid);
      assert.throws(() => lane.coverage(bad), invalid);
      await assert.rejects(lane.bindReservedWrite(owner, bad), invalid);
    }
    for (const reservedWriteId of ['wrong', 'dem-transfer::1', 'dem-transfer:a:-1', 'dem-transfer:a:b:1'])
      await assert.rejects(lane.bindReservedWrite(owner, {...pay, reservedWriteId}), invalid);
    assert.throws(() => lane.egressAllowed(pay), unbound);
    assert.deepEqual(w.bytes(), before);
    return owner;
  });
  await noOwner(dead);
  assert.throws(() => lane.coverage(pay), ownerRequired);
  assert.throws(w.journal.liveView, ownerRequired);
});

test("A non-EEXIST lock failure at the debit closes both open rows without charging and lets the next Start pass", async t => {
  await t.test('journal save succeeds and closes both rows', async t => {
    const w = await wallet(t);
    const realOpenSync = fs.openSync;
    const injected = Object.assign(new Error('ENFILE: injected lock failure'), {code: 'ENFILE'});
    let lockOpens = 0;
    t.mock.method(fs, 'openSync', (...args) => {
      if (args[0] === w.inner && args[1] === 'wx' && ++lockOpens === 2) throw injected;
      return realOpenSync(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

    await assert.rejects(reserve(w), error => {
      assert.equal(error.code, lockRefused.code);
      assert.equal(error.cause, injected);
      assert.match(error.message, /failed to open.*ENFILE/);
      return true;
    });
    assert.equal(lockOpens, 2);
    const fresh = w.reopen();
    assert.equal(existsSync(w.file), false);
    assert.equal(fresh.ledger.spentToday(), 0n);
    const closed = (await fresh.journal.read()).reservations;
    assert.deepEqual(closed.map(r => [r.state, r.code]), [
      ['closed-refused', lockRefused.code],
      ['closed-refused', lockRefused.code],
    ]);
    assert.deepEqual(await atOpen(fresh), {matched: [], unmatched: []}, 'the purchase is readable after a restart and holds nothing');
    await reserve(fresh);
    assert.equal(fresh.ledger.spentToday(), 39n * dem);
    const after = (await fresh.journal.read()).reservations;
    assert.equal(after.length, 4);
    assert.deepEqual(after.map(r => r.state), ['closed-refused', 'closed-refused', 'linked', 'linked']);
  });

  await t.test('a failed journal save in closeRefused keeps both rows open and withholds', async t => {
    const w = await wallet(t);
    const realOpenSync = fs.openSync;
    const injected = Object.assign(new Error('ENFILE: injected lock failure'), {code: 'ENFILE'});
    let lockOpens = 0;
    t.mock.method(fs, 'openSync', (...args) => {
      if (args[0] === w.inner && args[1] === 'wx' && ++lockOpens === 2) throw injected;
      return realOpenSync(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const update = w.journal.updateUnderOwner;
    let saves = 0;
    w.lane = createReservationLane({...w, journal: {...w.journal, updateUnderOwner(...args) {
      if (++saves === 2) throw new Error('journal save failed');
      return update(...args);
    }}});

    await assert.rejects(reserve(w), withheld);
    assert.equal(lockOpens, 2);
    assert.equal(saves, 2);
    const fresh = w.reopen();
    assert.equal(existsSync(w.file), false);
    assert.equal(fresh.ledger.spentToday(), 0n);
    const open = (await fresh.journal.read()).reservations;
    assert.deepEqual(open.map(r => r.state), ['open', 'open']);

    // After a restart the purchase is shown as held. The same reservation, made again, charges it once and uses the saved rows.
    assert.deepEqual(await atOpen(fresh), {matched: [], unmatched: [{purchaseId: order.purchaseId, stage: 'anchor', reason: 'intent without record'}]});
    assert.equal(fresh.ledger.spentToday(), 0n);
    for (let i = 0; i < 2; i++) {
      await reserve(fresh);
      assert.equal(fresh.ledger.spentToday(), 39n * dem);
    }
    const linked = (await fresh.journal.read()).reservations;
    assert.deepEqual(linked.map(r => [r.intentId, r.state]), open.map(r => [r.intentId, 'linked']));
    assert.deepEqual((await atOpen(w.reopen())).unmatched, []);
  });
});
