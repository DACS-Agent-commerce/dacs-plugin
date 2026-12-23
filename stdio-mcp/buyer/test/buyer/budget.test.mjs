import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fork, spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';
import {assertWithheld, binding, invalid, move, order, step, withheld} from './wallet-worker.mjs';

import * as fees from '../../src/fees.mjs';
import {PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import {SpendLedger, SpendCapError, reservationKey} from '../../../dist/spend.js';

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
    (rows, w) => {
      const file = JSON.parse(readFileSync(w.file));
      file.keyedReservations.shift();
      rows[0].binding = pair;
      writeFileSync(w.file, JSON.stringify(file));
    },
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
    message: "rollover needs 20 DEM but only 0 DEM of today's 0 DEM cap remains (DEMOS_DAILY_CAP_DEM)"});
  assert.deepEqual((await w.journal.read()).moves.map(x => x.state), ['open', 'open']);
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
