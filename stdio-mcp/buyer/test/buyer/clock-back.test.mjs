// Moves of a reserved purchase when the clock steps back over midnight UTC. Real journal, real ledger, injected clock.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';
import {SpendLedger} from '../../dist/spend.js';

const dem = 1_000_000_000n;
const DAY1 = '2028-02-28', DAY2 = '2028-02-29', DAY3 = '2028-03-01';
const SECOND = 1_000, HOUR = 3_600_000, DAY = 86_400_000;
const midnight = Date.parse(DAY2);
const STEPS = [['two seconds', 2 * SECOND], ['an hour', HOUR], ['a whole day', DAY]];
const PURCHASE = 39n;
const later = {code: 'purchase_budget_clock_behind_retry_later'};
const withheld = {code: 'purchase_budget_reconciliation_required'};
const capRefused = {code: 'purchase_budget_cap_exceeded'};
const stopped = {code: 'stopped'};
const stored = JSON.parse(readFileSync(new URL('./fixtures/untaken-moves.json', import.meta.url), 'utf8'));

/** One wallet's files, a clock the test sets, and the lane's calls. `state` starts from stored files, `limitOs` adds an onboarding ledger. */
async function wallet(t, now, {cap = PURCHASE, state, limitOs} = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'clock-back-')));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const keystorePath = join(dir, 'wallet'), journalPath = keystorePath + '.purchases.json';
  // The folder the wallet itself uses. Only a folder of that name can share the daily limit.
  const budget = keystorePath + '.purchase-budget', ledgerPath = join(budget, 'spend-ledger.json');
  mkdirSync(budget);
  writeFileSync(keystorePath, 'fixture');
  if (state) {
    writeFileSync(journalPath, JSON.stringify(state.journal));
    writeFileSync(keystorePath + '.purchase-initialized', '');
    if (state.ledger) writeFileSync(ledgerPath, JSON.stringify(state.ledger));
  }
  const w = {now, journalPath};
  const clock = () => new Date(w.now);
  const onboardingDir = limitOs === undefined ? undefined : join(dir, 'onboarding');
  if (onboardingDir) {
    w.onboarding = new SpendLedger(onboardingDir, cap * dem, clock);
    w.onboarding.setUserLimit(limitOs);
    w.onboardingPath = join(onboardingDir, 'spend-ledger.json');
  }
  w.restart = () => {
    w.journal = createPurchaseJournal({keystorePath});
    w.ledger = new SpendLedger(budget, cap * dem, clock, onboardingDir);
    w.lane = createReservationLane({ledger: w.ledger, journal: w.journal, clock});
  };
  w.restart();
  await w.journal.open();
  w.run = fn => w.journal.withLock(fn);
  w.reserve = (purchaseId = 'purchase') => w.run(owner => w.lane.reserveForPurchase(owner, {purchaseId, priceOs: dem, storageReserveOs: 2n * dem}));
  w.move = (moveId = 'first', purchaseId = 'purchase') => w.run(owner => w.lane.rolloverIfDue(owner, {purchaseId, moveId}));
  w.covered = (purchaseId = 'purchase') => w.run(owner => {
    for (const stage of ['anchor', 'payment']) w.lane.coverage({purchaseId, stage});
    w.lane.registerStep(owner, {purchaseId, operationId: 'pay', stages: ['anchor', 'payment']}).release();
  });
  w.bytes = () => [journalPath, ledgerPath].map(path => existsSync(path) ? readFileSync(path, 'utf8') : null);
  w.files = () => w.bytes().map(text => JSON.parse(text));
  return w;
}

/**
 * Counts the budget and the holds: DEM charged per day, one full hold per stage, and done rows equal to the ledger's moves.
 * `refused` names every intent that an earlier refusal closed, as [purchase, stage, code]. There is no other one.
 */
function assertCharged(w, charged, purchases = {purchase: Object.keys(charged)[0]}, refused = []) {
  const [journal, ledger] = w.files();
  const totals = Object.entries(ledger.days).filter(([, total]) => total !== '0').map(([day, total]) => [day, BigInt(total) / dem]);
  assert.deepEqual(Object.fromEntries(totals), charged);
  const holds = Object.entries(purchases).flatMap(([id, day]) => [[id, 'anchor', day, 20n], [id, 'payment', day, 19n]]);
  const sum = parts => Object.values(parts).reduce((total, part) => total + BigInt(part), 0n) / dem;
  assert.deepEqual(ledger.keyedReservations.map(r => [r.purchaseId, r.stage, r.day, sum(r.remaining)]).sort(), holds.sort());
  assert.ok(ledger.keyedReservations.every(r => !r.released && !r.settlements.length));
  assert.deepEqual(journal.reservations.map(r => [r.purchaseId, r.stage, r.state, r.code]).sort(),
    [...holds.map(([id, stage]) => [id, stage, 'linked', undefined]), ...refused.map(([id, stage, code]) => [id, stage, 'closed-refused', code])].sort());
  const taken = ledger.keyedReservations.flatMap(r => r.moves.map(m => [r.key, m.id, 'done']));
  assert.deepEqual((journal.moves ?? []).map(m => [m.key, m.moveId, m.state]).sort(), taken.sort());
}

/** Stops the next move before its nth effect. The effects are: save the rows, move the anchor, move the payment, mark done. */
function stopBefore(w, nth) {
  let left = nth;
  const effect = act => (...args) => {
    if (left-- === 0) throw Object.assign(new Error('stopped'), stopped);
    return act(...args);
  };
  const ledger = Object.assign(Object.create(w.ledger), {rollover: effect(w.ledger.rollover.bind(w.ledger))});
  const journal = {...w.journal, updateUnderOwner: effect(w.journal.updateUnderOwner)};
  w.lane = createReservationLane({ledger, journal, clock: () => new Date(w.now)});
}

test('a reservation on day 1 moves to day 2 once', async t => {
  const w = await wallet(t, midnight - 5 * SECOND);
  await w.reserve();
  w.now = midnight + SECOND;
  await assert.rejects(w.covered(), {code: 'purchase_reservation_day_changed'});
  await w.move();
  await w.move();
  await w.covered();
  assertCharged(w, {[DAY2]: PURCHASE});
});

for (const [name, step] of STEPS) {
  test(`a purchase charged after midnight waits while the clock is back by ${name} and goes on once it has passed`, async t => {
    const w = await wallet(t, midnight + SECOND);
    await w.reserve();
    const before = w.bytes();
    w.now -= step;
    for (const moveId of ['first', 'first', 'second']) await assert.rejects(w.move(moveId), later);
    await assert.rejects(w.covered(), later);
    assert.deepEqual(w.bytes(), before);
    w.now += step + SECOND;
    await w.covered();
    for (const moveId of ['first', 'second']) await w.move(moveId);
    await w.covered();
    assertCharged(w, {[DAY2]: PURCHASE});
    w.now = midnight + DAY + SECOND;
    await w.move('third');
    await w.covered();
    assertCharged(w, {[DAY3]: PURCHASE});
  });

  test(`a move stopped before the ledger is withdrawn while the clock is back by ${name} and taken after midnight`, async t => {
    const w = await wallet(t, midnight - 5 * SECOND);
    await w.reserve();
    w.now = midnight + SECOND;
    stopBefore(w, 1);
    await assert.rejects(w.move(), stopped);
    w.restart();
    w.now -= step;
    await w.move();
    await w.covered();
    assertCharged(w, {[DAY1]: PURCHASE});
    w.now = midnight + 3 * SECOND;
    for (const moveId of ['first', 'second']) await w.move(moveId);
    await w.covered();
    assertCharged(w, {[DAY2]: PURCHASE});
  });
}

const STOPS = ['before the rows are saved', 'after the rows are saved', 'after the anchor moved', 'after both stages moved', 'after the rows are done'];
const CLOCKS = [...STEPS.map(([name, step]) => [name + ' back', SECOND - step]), ['unchanged', SECOND], ['a day forward', DAY + SECOND]];
for (const [nth, point] of STOPS.entries()) {
  test(`a move stopped ${point} goes on after a restart with the clock back or forward`, async t => {
    for (const [name, offset] of CLOCKS) await t.test(name, async t => {
      const w = await wallet(t, midnight - 5 * SECOND);
      await w.reserve();
      w.now = midnight + SECOND;
      stopBefore(w, nth);
      if (nth < 4) await assert.rejects(w.move(), stopped);
      else await w.move();
      w.restart();
      w.now = midnight + offset;
      const before = w.bytes();
      if (offset < 0 && nth >= 2) {
        await assert.rejects(w.move(), later);
        assert.deepEqual(w.bytes(), before);
      } else await w.move();
      if (offset < 0) w.now = midnight + 10 * SECOND;
      await w.move();
      // An id the ledger took on day 2 moves nothing on day 3, so that case needs a second id.
      await w.move('second');
      await w.covered();
      assertCharged(w, {[offset > DAY ? DAY3 : DAY2]: PURCHASE});
    });
  });
}

for (const [nth, point] of [[1, 'the saved move'], [2, 'the first stage']]) {
  test(`a clock that steps back between ${point} and the ledger leaves the move open until midnight has passed again`, async t => {
    const w = await wallet(t, midnight - 5 * SECOND);
    await w.reserve();
    w.now = midnight + SECOND;
    let effects = 0;
    const stepBack = act => async (...args) => {
      const result = await act(...args);
      if (++effects === nth) w.now -= 2 * SECOND;
      return result;
    };
    const rollover = w.ledger.rollover.bind(w.ledger);
    const ledger = Object.assign(Object.create(w.ledger), {rollover(...args) {
      const row = rollover(...args);
      if (++effects === nth) w.now -= 2 * SECOND;
      return row;
    }});
    const journal = {...w.journal, updateUnderOwner: stepBack(w.journal.updateUnderOwner)};
    w.lane = createReservationLane({ledger, journal, clock: () => new Date(w.now)});
    await assert.rejects(w.move(), later);
    assert.deepEqual(w.files()[0].moves.map(m => m.state), ['open', 'open']);
    w.now = midnight + 3 * SECOND;
    await w.move();
    await w.covered();
    assertCharged(w, {[DAY2]: PURCHASE});
  });
}

test('two moves at once charge the purchase once, with the clock back and after it has passed', async t => {
  for (const ids of [['first', 'first'], ['first', 'second']]) {
    const w = await wallet(t, midnight - 5 * SECOND);
    await w.reserve();
    w.now = midnight + SECOND;
    await Promise.all(ids.map(id => w.move(id)));
    assertCharged(w, {[DAY2]: PURCHASE});
    w.now -= 2 * SECOND;
    await Promise.all(ids.map(id => assert.rejects(w.move(id), later)));
    w.now = midnight + DAY + SECOND;
    // Under one owner the second call sees that the journal has changed.
    await w.run(owner => {
      const move = moveId => w.lane.rolloverIfDue(owner, {purchaseId: 'purchase', moveId});
      return Promise.all([move('third'), assert.rejects(move('fourth'), {code: 'purchase_journal_conflict'})]);
    });
    await w.move('fourth');
    await w.covered();
    assertCharged(w, {[DAY3]: PURCHASE});
  }
});

test('a purchase that stopped between its two moves takes one place in the day\'s count, and a second purchase finds none', async t => {
  const limitOs = 3n * PURCHASE * dem, w = await wallet(t, midnight - 5 * SECOND, {cap: 3n * PURCHASE, limitOs});
  await w.reserve();
  // Written by hand, as the count is. The amount leaves room for three purchases.
  writeFileSync(join(w.onboardingPath, '..', 'limits.json'),
    JSON.stringify({version: 1, dailyCapOs: String(limitOs), setAt: new Date(w.now).toISOString(), dailyPurchases: 1}));
  w.now = midnight + SECOND;
  stopBefore(w, 2);
  await assert.rejects(w.move(), stopped);
  assert.deepEqual(chargedDays(w), [DAY2, DAY1]);
  w.restart();
  const full = {...capRefused, message: /already counts 1 purchases and the limit is 1 a day$/}, before = w.bytes();
  await assert.rejects(w.reserve('other'), full);
  assert.deepEqual(w.bytes(), before);
  await w.move();
  await w.covered();
  assertCharged(w, {[DAY2]: PURCHASE});
  await assert.rejects(w.reserve('other'), full);
  assertCharged(w, {[DAY2]: PURCHASE});
});

test('two purchases moved at once keep one charge each', async t => {
  const w = await wallet(t, midnight - 5 * SECOND, {cap: 2n * PURCHASE});
  for (const id of ['purchase', 'other']) await w.reserve(id);
  w.now = midnight + SECOND;
  await Promise.all(['purchase', 'other'].map(id => w.move('first', id)));
  for (const id of ['purchase', 'other']) await w.covered(id);
  assertCharged(w, {[DAY2]: 2n * PURCHASE}, {purchase: DAY2, other: DAY2});
});

test('a step back does not give another purchase the budget of the day that was moved off', async t => {
  const w = await wallet(t, midnight - 5 * SECOND);
  await w.reserve();
  w.now = midnight + SECOND;
  await w.move();
  const before = w.bytes();
  w.now -= 2 * SECOND;
  await assert.rejects(w.reserve('other'), later);
  assert.deepEqual(w.bytes(), before);
  w.now = midnight + SECOND;
  await assert.rejects(w.reserve('other'), capRefused);
  assert.deepEqual(w.bytes(), before);
  w.now = midnight + DAY + SECOND;
  await w.reserve('other');
  assertCharged(w, {[DAY2]: PURCHASE, [DAY3]: PURCHASE}, {purchase: DAY2, other: DAY3});
});

test('a purchase does not move onto a day another purchase was moved off', async t => {
  const w = await wallet(t, midnight - 5 * SECOND, {cap: 2n * PURCHASE});
  for (const id of ['purchase', 'other']) await w.reserve(id);
  for (const [now, moveId] of [[midnight + SECOND, 'first'], [midnight + DAY + SECOND, 'second']]) {
    w.now = now;
    await w.move(moveId, 'other');
  }
  const before = w.bytes();
  w.now -= 2 * SECOND;
  await assert.rejects(w.move(), later);
  assert.deepEqual(w.bytes(), before);
  w.now += 3 * SECOND;
  await w.move();
  for (const id of ['purchase', 'other']) await w.covered(id);
  assertCharged(w, {[DAY3]: 2n * PURCHASE}, {purchase: DAY3, other: DAY3});
});

test('a purchase does not move onto a day the onboarding ledger has closed', async t => {
  const w = await wallet(t, midnight - 5 * SECOND, {limitOs: PURCHASE * dem});
  await w.reserve();
  writeFileSync(w.onboardingPath, JSON.stringify({version: 2, days: {}, prunedThrough: DAY2}));
  const before = w.bytes();
  w.now = midnight + SECOND;
  await assert.rejects(w.move(), later);
  assert.deepEqual(w.bytes(), before);
  w.now = midnight + DAY + SECOND;
  await w.move();
  await w.covered();
  assertCharged(w, {[DAY3]: PURCHASE});
});

const SHARED = (PURCHASE + 1n) * dem;
const onboardingSpend = (w, priceOs) => w.onboarding.reserve({priceOs, networkFeeOs: 0n, storageFeeOs: 0n}, 'other');
/** Refuses the move at one unit above the shared limit and changes nothing. Raising the limit by that unit makes room. */
async function refusedUntilRoom(w) {
  const before = w.bytes();
  await assert.rejects(w.move(), capRefused);
  assert.deepEqual(w.bytes(), before);
  w.onboarding.setUserLimit(SHARED + 1n);
}

test('a purchase moves when both ledgers together are exactly at the daily limit, and one unit more refuses', async t => {
  for (const more of [0n, 1n]) {
    const w = await wallet(t, midnight - 5 * SECOND, {cap: 2n * PURCHASE, limitOs: SHARED});
    await w.reserve();
    w.now = midnight + SECOND;
    onboardingSpend(w, dem + more);
    if (more) await refusedUntilRoom(w);
    await w.move();
    await w.covered();
    assertCharged(w, {[DAY2]: PURCHASE});
  }
});

test('a move stopped between its stages counts only the stage still due against the shared limit', async t => {
  for (const more of [0n, 1n]) {
    const w = await wallet(t, midnight - 5 * SECOND, {cap: 2n * PURCHASE, limitOs: SHARED});
    await w.reserve();
    w.now = midnight + SECOND;
    onboardingSpend(w, dem);
    stopBefore(w, 2);
    await assert.rejects(w.move(), stopped);
    w.restart();
    assert.deepEqual(w.ledger.keyedAll().map(r => [r.stage, r.day]), [['anchor', DAY2], ['payment', DAY1]]);
    if (more) {
      onboardingSpend(w, more);
      await refusedUntilRoom(w);
    }
    await w.move();
    await w.covered();
    assertCharged(w, {[DAY2]: PURCHASE});
  }
});

test('stored open moves the ledger never took go on', async t => {
  const w = await wallet(t, midnight - SECOND, {state: stored.openAfterStepBack}), before = w.bytes();
  await assert.rejects(w.covered(), withheld);
  await assert.rejects(w.move(), later);
  assert.deepEqual(w.bytes(), before);
  w.now = midnight + 2 * SECOND;
  await w.move();
  await w.covered();
  assertCharged(w, {[DAY2]: PURCHASE});
  w.now = midnight + DAY;
  await w.move('third');
  await w.covered();
  assertCharged(w, {[DAY3]: PURCHASE});
});

/** Every call that could move, reserve, bind or free an amount refuses, and both files stay as they are. */
async function staysHeld(w, request = {purchaseId: 'purchase', operationId: 'pay', bindingClosedRevision: 1}) {
  const before = w.bytes();
  for (const moveId of ['first', 'second', 'third']) await assert.rejects(w.move(moveId), withheld);
  for (const id of ['purchase', 'other']) await assert.rejects(w.reserve(id), withheld);
  await assert.rejects(w.covered(), withheld);
  await assert.rejects(w.run(owner => w.lane.releaseUnsentStart(owner, request)), {code: 'purchase_release_unproven'});
  assert.deepEqual(w.bytes(), before);
}
for (const name of ['doneAfterStop', 'doneAfterStepBack']) {
  test(`a stored finished move that the ledger lacks holds its own purchase too and changes nothing: ${name}`, async t => {
    for (const now of [midnight - SECOND, midnight + 2 * SECOND, midnight + DAY]) await staysHeld(await wallet(t, now, {state: stored[name], cap: 3n * PURCHASE}));
  });
}

test('an older copy of the ledger that lacks only the last day move of a purchase frees and reserves nothing after a restart, and the current one goes on', async t => {
  for (const moves of [1, 2]) {
    // Two purchases of 39 DEM do not fit one day of 45.
    const w = await wallet(t, midnight - 5 * SECOND, {cap: 45n}), ledgerPath = w.journalPath.replace(/\.purchases\.json$/, '.purchase-budget/spend-ledger.json');
    await w.reserve();
    let older;
    for (let day = 0; day < moves; day++) {
      older = readFileSync(ledgerPath, 'utf8');
      w.now = midnight + day * DAY + SECOND;
      await w.move(`move-${day}`);
    }
    const current = readFileSync(ledgerPath, 'utf8');
    writeFileSync(ledgerPath, older);
    w.restart();
    await staysHeld(w);
    w.now += DAY;
    await staysHeld(w);
    w.now -= DAY;
    writeFileSync(ledgerPath, current);
    w.restart();
    await w.covered();
    await assert.rejects(w.reserve('other'), capRefused);
    assertCharged(w, {[moves === 1 ? DAY2 : DAY3]: PURCHASE});
  }
});

test('an open move the ledger never took refuses another move id', async t => {
  const w = await wallet(t, midnight + 2 * SECOND, {state: stored.openAfterStepBack}), before = w.bytes();
  await assert.rejects(w.move('second'), withheld);
  assert.deepEqual(w.bytes(), before);
});

const rows = w => w.files()[0].moves.map(m => [m.moveId, m.state]);
/** A purchase whose move to day 2 stopped after the ledger took it, so its rows are still open. */
async function takenButOpen(t) {
  const w = await wallet(t, midnight - 5 * SECOND);
  await w.reserve();
  w.now = midnight + SECOND;
  stopBefore(w, 3);
  await assert.rejects(w.move('first'), stopped);
  assert.deepEqual(rows(w), [['first:anchor', 'open'], ['first:payment', 'open']]);
  w.restart();
  return w;
}
for (const [nth, point] of [[1, 'after its rows are saved'], [2, 'after the anchor moved'], [3, 'after both stages moved']]) {
  test(`a move the ledger took is completed before another move id is saved, with a second stop ${point}`, async t => {
    const w = await takenButOpen(t);
    w.now = midnight + DAY + SECOND;
    stopBefore(w, nth);
    await assert.rejects(w.move('second'), stopped);
    assert.deepEqual(rows(w), [['first:anchor', 'done'], ['first:payment', 'done'], ['second:anchor', 'open'], ['second:payment', 'open']]);
    w.restart();
    await w.move('second');
    await w.covered();
    assertCharged(w, {[DAY3]: PURCHASE});
  });
}

/** Saves a second open row for each stage beside the first. */
function addOpenRows({moves}, moveId) {
  moves.push(...moves.map(row => ({...row, moveId: moveId + ':' + row.stage})));
}
for (const taken of ['the first', 'both']) {
  test(`two open rows of one stage go on when the ledger took ${taken}`, async t => {
    const w = await takenButOpen(t);
    const [journal, {keyedReservations}] = w.files();
    addOpenRows(journal, 'second');
    writeFileSync(w.journalPath, JSON.stringify(journal));
    w.now = midnight + DAY + SECOND;
    if (taken === 'both') for (const {key, stage} of keyedReservations) w.ledger.rollover(key, 'second:' + stage);
    const before = w.bytes();
    for (const refused of [w.covered, w.reserve]) await assert.rejects(refused(), withheld);
    if (taken === 'the first') await assert.rejects(w.move('third'), withheld);
    w.now = midnight - SECOND;
    await assert.rejects(w.move('second'), later);
    assert.deepEqual(w.bytes(), before);
    w.now = midnight + DAY + SECOND;
    await w.move('second');
    await w.covered();
    assertCharged(w, {[DAY3]: PURCHASE});
  });
}
for (const [name, moveId] of [['another move id', 'second'], ['the same move id', 'first']]) {
  test(`two open rows of one stage stay held when the ledger took neither, with ${name}`, async t => {
    const state = structuredClone(stored.openAfterStepBack);
    addOpenRows(state.journal, moveId);
    for (const now of [midnight + 2 * SECOND, midnight + DAY]) {
      const w = await wallet(t, now, {state}), before = w.bytes();
      for (const id of ['first', 'second']) await assert.rejects(w.move(id), withheld);
      await assert.rejects(w.covered(), withheld);
      assert.deepEqual(w.bytes(), before);
    }
  });
}

test('a repeated reservation waits while the clock is behind the day it is charged to', async t => {
  const w = await wallet(t, midnight - 5 * SECOND);
  const pair = await w.reserve();
  assert.deepEqual(await w.reserve(), pair);
  w.now = midnight + SECOND;
  await w.move();
  const before = w.bytes();
  w.now = midnight - SECOND;
  await assert.rejects(w.reserve(), later);
  assert.deepEqual(w.bytes(), before);
  w.now = midnight + DAY + SECOND;
  assert.deepEqual(Object.values(await w.reserve()).map(r => r.day), [DAY2, DAY2]);
  assert.deepEqual(w.bytes(), before);
});

/** Reserves `purchaseId` up to its first debit, stops there and starts the wallet again. */
async function reserveFirstOnly(w, purchaseId) {
  const reserveKeyed = w.ledger.reserveKeyed.bind(w.ledger);
  w.ledger.reserveKeyed = (key, ...args) => {
    if (JSON.parse(key)[1] === 'payment') throw Object.assign(new Error('stopped'), stopped);
    return reserveKeyed(key, ...args);
  };
  await assert.rejects(w.reserve(purchaseId), stopped);
  w.restart();
}

test('a reservation stopped after its first stage waits while the clock is behind that stage', async t => {
  const w = await wallet(t, midnight + SECOND);
  await reserveFirstOnly(w);
  const before = w.bytes();
  w.now = midnight - SECOND;
  await assert.rejects(w.reserve(), later);
  assert.deepEqual(w.bytes(), before);
  w.now = midnight + 3 * SECOND;
  await w.reserve();
  await w.covered();
  assertCharged(w, {[DAY2]: PURCHASE});
});

/** Sets the clock to `now` after the nth effect of the lane's next call. The effects are journal saves and the ledger calls `name`. */
function clockAfter(w, nth, name, now) {
  let effects = 0;
  const tick = result => { if (++effects === nth) w.now = now; return result; };
  const charge = w.ledger[name].bind(w.ledger);
  const ledger = Object.assign(Object.create(w.ledger), {[name]: (...args) => tick(charge(...args))});
  const journal = {...w.journal, updateUnderOwner: async (...args) => tick(await w.journal.updateUnderOwner(...args))};
  w.lane = createReservationLane({ledger, journal, clock: () => new Date(w.now)});
}
/** A wallet at `now` whose onboarding ledger has already spent `os` on a later day. */
async function spentLater(t, now, laterTime, os) {
  const w = await wallet(t, laterTime, {cap: 2n * PURCHASE, limitOs: SHARED});
  onboardingSpend(w, os);
  w.now = now;
  return w;
}
const chargedDays = w => w.ledger.keyedAll().map(r => r.day);

test('midnight between the budget check and the first debit checks the new day and charges all of it or nothing', async t => {
  for (const more of [0n, 1n]) {
    const w = await spentLater(t, midnight - 5 * SECOND, midnight + SECOND, dem + more);
    clockAfter(w, 1, 'reserveKeyed', midnight + SECOND);
    if (more) {
      await assert.rejects(w.reserve(), capRefused);
      assert.equal(w.bytes()[1], null);
      assert.deepEqual(JSON.parse(w.bytes()[0]).reservations.map(r => r.state), ['closed-refused', 'closed-refused']);
      w.onboarding.setUserLimit(SHARED + 1n);
    }
    await w.reserve();
    assert.deepEqual(chargedDays(w), [DAY2, DAY2]);
    await w.covered();
  }
});

test('a clock that crosses midnight between the two debits leaves both on the day that was checked', async t => {
  const back = await wallet(t, midnight + SECOND);
  clockAfter(back, 2, 'reserveKeyed', midnight - SECOND);
  await back.reserve();
  assert.deepEqual(chargedDays(back), [DAY2, DAY2]);
  await assert.rejects(back.covered(), later);

  const w = await spentLater(t, midnight - 5 * SECOND, midnight + SECOND, dem + 1n);
  clockAfter(w, 2, 'reserveKeyed', midnight + SECOND);
  await w.reserve();
  assert.deepEqual(chargedDays(w), [DAY1, DAY1]);
  await assert.rejects(w.covered(), {code: 'purchase_reservation_day_changed'});
  await refusedUntilRoom(w);
  await w.move();
  await w.covered();
  assertCharged(w, {[DAY2]: PURCHASE});
});

test('midnight between the check of a move and its first debit checks the new day before anything moves', async t => {
  const nextDay = midnight + DAY + SECOND;
  for (const more of [0n, 1n]) {
    const w = await spentLater(t, midnight - 5 * SECOND, nextDay, dem + more);
    await w.reserve();
    w.now = midnight + DAY - 5 * SECOND;
    clockAfter(w, 1, 'rollover', nextDay);
    if (more) {
      const before = w.bytes()[1];
      await assert.rejects(w.move(), capRefused);
      assert.equal(w.bytes()[1], before);
      w.onboarding.setUserLimit(SHARED + 1n);
    }
    await w.move();
    await w.covered();
    assertCharged(w, {[DAY3]: PURCHASE});
  }
});

for (const [name, then] of [['a day back', midnight + DAY - SECOND], ['a day forward', midnight + 2 * DAY + SECOND]]) {
  test(`a missing debit joins the one that moved over midnight, with the clock ${name} right after the move`, async t => {
    const w = await wallet(t, midnight - 5 * SECOND, {cap: 2n * PURCHASE});
    await reserveFirstOnly(w);
    w.now = midnight + DAY - 5 * SECOND;
    // The call begins on day 2. Midnight passes before the first move, so the move is asked for again and goes to day 3.
    const rollover = w.ledger.rollover.bind(w.ledger), clocks = [midnight + DAY + SECOND, then];
    const ledger = Object.assign(Object.create(w.ledger), {rollover: (...args) => {
      if (clocks.length === 2) w.now = clocks.shift();
      const record = rollover(...args);
      w.now = clocks.shift();
      return record;
    }});
    w.lane = createReservationLane({ledger, journal: w.journal, clock: () => new Date(w.now)});
    await w.reserve();
    assert.deepEqual([w.now, clocks], [then, []]);
    assertCharged(w, {[DAY3]: PURCHASE});
    w.now = midnight + DAY + 2 * SECOND;
    w.restart();
    await w.covered();
  });
}

test('midnight between the two debits of a move leaves both on the day that was checked', async t => {
  const w = await wallet(t, midnight - 5 * SECOND);
  await w.reserve();
  w.now = midnight + DAY - 5 * SECOND;
  clockAfter(w, 2, 'rollover', midnight + DAY + SECOND);
  await w.move();
  assert.deepEqual(chargedDays(w), [DAY2, DAY2]);
  await assert.rejects(w.covered(), {code: 'purchase_reservation_day_changed'});
  await w.move('second');
  await w.covered();
  assertCharged(w, {[DAY3]: PURCHASE});
});

test('a clock that steps back onto a closed day between the budget check and the first debit charges nothing', async t => {
  const w = await wallet(t, midnight - 5 * SECOND, {cap: 2n * PURCHASE});
  await w.reserve();
  w.now = midnight + SECOND;
  await w.move();
  const before = w.bytes()[1];
  clockAfter(w, 1, 'reserveKeyed', midnight - SECOND);
  await assert.rejects(w.reserve('other'), later);
  assert.equal(w.bytes()[1], before);
  w.now = midnight + 3 * SECOND;
  await w.reserve('other');
  await w.covered('other');
  assertCharged(w, {[DAY2]: 2n * PURCHASE}, {purchase: DAY2, other: DAY2}, ['anchor', 'payment'].map(stage => ['other', stage, later.code]));
});

const PAIR = ['purchase', 'other'], ORDERS = [PAIR, [...PAIR].reverse()];
/** Two purchases of one wallet, each stopped after its first debit on day 1. Day 2 has begun. Both servers together may spend `limitOs` a day. */
async function twoStopped(t, limitOs) {
  const w = await wallet(t, midnight - 5 * SECOND, {cap: 3n * PURCHASE, limitOs});
  for (const id of PAIR) await reserveFirstOnly(w, id);
  assert.deepEqual(w.files()[1].days, {[DAY1]: String(40n * dem)});
  w.now = midnight + SECOND;
  return w;
}
const assertBothOnDay2 = (w, refused) => assertCharged(w, {[DAY2]: 2n * PURCHASE}, {purchase: DAY2, other: DAY2}, refused);

test('two purchases that stopped after their first debit both go on the next day, in either order', async t => {
  for (const ids of ORDERS) {
    const w = await twoStopped(t, 2n * PURCHASE * dem);
    for (const [n, id] of ids.entries()) {
      const pair = await w.reserve(id);
      w.restart();
      assert.deepEqual(await w.reserve(id), pair);
      await w.covered(id);
      assert.deepEqual(w.files()[1].days, {[DAY1]: String(n ? 0n : 20n * dem), [DAY2]: String(BigInt(n + 1) * PURCHASE * dem)});
    }
    assertBothOnDay2(w);
  }
});

test('the second of two stopped purchases is refused whole when both servers together leave no room for it', async t => {
  const limit = (2n * PURCHASE + 1n) * dem;
  for (const [first, second] of ORDERS) {
    const w = await twoStopped(t, limit);
    onboardingSpend(w, dem + 1n);
    await w.reserve(first);
    const before = w.bytes(), other = readFileSync(w.onboardingPath, 'utf8');
    // The refusal names both amounts, not the missing debit alone.
    await assert.rejects(w.reserve(second), {...capRefused, message: /^purchase needs 39 DEM but only 38\.999999999 DEM /});
    assert.deepEqual([w.bytes(), readFileSync(w.onboardingPath, 'utf8')], [before, other]);
    assert.deepEqual(w.ledger.keyedAll().filter(r => r.purchaseId === second).map(r => [r.stage, r.day]), [['anchor', DAY1]]);
    await w.covered(first);
    w.onboarding.setUserLimit(limit + 1n);
    await w.reserve(second);
    await w.covered(second);
    assertBothOnDay2(w);
  }
});

test('a refused move takes back only its own saved row, and the stopped move of another purchase goes on', async t => {
  for (const [first, second] of ORDERS) {
    const w = await twoStopped(t, 2n * PURCHASE * dem);
    // The first one stops again, after its move to day 2 is saved and before the ledger takes it.
    stopBefore(w, 1);
    await assert.rejects(w.reserve(first), stopped);
    w.restart();
    const saved = () => w.files()[0].moves, waiting = saved();
    assert.deepEqual(waiting.map(m => [JSON.parse(m.key), m.moveId, m.state]), [[[first, 'anchor'], `restart:${DAY2}:anchor`, 'open']]);
    // Other spending takes the room of the second one after its own move is saved.
    const {rollover} = w.ledger;
    let sent;
    w.ledger.rollover = (...args) => {
      assert.equal(saved().length, 2);
      sent = onboardingSpend(w, 59n * dem);
      return rollover.apply(w.ledger, args);
    };
    await assert.rejects(w.reserve(second), capRefused);
    assert.deepEqual(saved(), waiting);
    assert.deepEqual(chargedDays(w), [DAY1, DAY1]);
    w.onboarding.release(sent);
    w.restart();
    for (const id of [first, second]) { await w.reserve(id); await w.covered(id); }
    assertBothOnDay2(w, [[second, 'payment', capRefused.code]]);
  }
});

test('a move stopped at any step leaves room for another purchase', async t => {
  for (const nth of [1, 2, 3]) {
    const w = await wallet(t, midnight - 5 * SECOND, {cap: 2n * PURCHASE});
    await w.reserve();
    w.now = midnight + SECOND;
    stopBefore(w, nth);
    await assert.rejects(w.move(), stopped);
    w.restart();
    await w.reserve('other');
    await w.covered('other');
    await w.move();
    await w.covered();
    assertBothOnDay2(w);
  }
});

test('no order of the steps of two purchases keeps a third one from being reserved', async t => {
  const steps = {purchase: ['reserve', 'move', 'move'], other: ['reserve', 'move', 'settle']}, orders = [];
  /** Every order that keeps the steps of each purchase in their own order. */
  (function weave(order, a, b) {
    if (!a.length && !b.length) orders.push(order);
    if (a.length) weave([...order, ['purchase', a[0]]], a.slice(1), b);
    if (b.length) weave([...order, ['other', b[0]]], a, b.slice(1));
  })([], steps.purchase, steps.other);
  assert.equal(orders.length, 20);
  for (const order of orders) {
    const w = await wallet(t, midnight - 5 * SECOND, {cap: 1000n}), {ledger, journal} = w;
    w.lane = createReservationLane({ledger, journal, clock: () => new Date(w.now), isVerifiedEvidence: () => true, currentHistorySeq: () => 5});
    for (const [n, [purchaseId, step]] of order.entries()) {
      const stage = 'anchor';
      if (step === 'reserve') {
        await w.reserve(purchaseId);
        await w.run(owner => w.lane.bindReservedWrite(owner, {purchaseId, stage, operationId: 'start-' + purchaseId, reservedWriteId: 'create-' + purchaseId}));
      }
      if (step === 'move') { w.now += DAY; await w.move('move' + n, purchaseId); }
      if (step === 'settle') await w.run(owner => w.lane.settleStage(owner, {purchaseId, stage, settlementId: 'paid', outcome: {kind: 'executed', feeOs: dem},
        historySeq: 5, expectedRevision: journal.liveView().revision}));
      const spent = ledger.spentToday();
      await w.reserve('third' + n);
      assert.equal(ledger.spentToday(), spent + PURCHASE * dem, order.slice(0, n + 1).join(' '));
    }
  }
});

test('with the clock set back after one of two stopped purchases moved, nothing more is debited and every amount stays counted', async t => {
  for (const [first, second] of ORDERS) {
    const w = await twoStopped(t, 3n * PURCHASE * dem);
    await w.reserve(first);
    const before = w.bytes(), counted = {[DAY1]: String(20n * dem), [DAY2]: String(PURCHASE * dem)};
    w.now = midnight - SECOND;
    for (const id of [second, 'new', first]) await assert.rejects(w.reserve(id), later);
    assert.throws(() => onboardingSpend(w, dem), later);
    await assert.rejects(w.covered(first), later);
    assert.deepEqual(w.bytes(), before);
    assert.equal(existsSync(w.onboardingPath), false);
    assert.deepEqual(w.files()[1].days, counted);
    // Once the clock has caught up, all of them count on day 2 against the limit of that day.
    w.now = midnight + 2 * SECOND;
    onboardingSpend(w, dem);
    await w.reserve(second);
    await assert.rejects(w.reserve('new'), capRefused);
    for (const id of PAIR) await w.covered(id);
    assertBothOnDay2(w);
  }
});

test('a clock set back at any step of the second purchase leaves each of its debits on one compared day', async t => {
  // The steps: the move is saved, taken by the ledger and marked done, then both debits are linked.
  for (const nth of [1, 2, 3, 4]) {
    const w = await twoStopped(t, 2n * PURCHASE * dem);
    await w.reserve('purchase');
    clockAfter(w, nth, 'rollover', midnight - SECOND);
    if (nth === 1) await assert.rejects(w.reserve('other'), later);
    else await w.reserve('other');
    assert.deepEqual(w.files()[1].days, nth === 1 ? {[DAY1]: String(20n * dem), [DAY2]: String(PURCHASE * dem)}
      : {[DAY1]: '0', [DAY2]: String(2n * PURCHASE * dem)});
    w.restart();
    const ledger = w.bytes()[1];
    await assert.rejects(w.reserve('other'), later);
    await assert.rejects(w.covered('purchase'), later);
    assert.equal(w.bytes()[1], ledger);
    w.now = midnight + 2 * SECOND;
    await w.reserve('other');
    for (const id of PAIR) await w.covered(id);
    assertBothOnDay2(w, nth === 1 ? [['other', 'payment', later.code]] : []);
  }
});

test('a clock that shows another day after every budget check is refused after one repeat', async t => {
  /** Moves the clock one day ahead after every check. Returns how many checks ran. */
  function moving(w) {
    let checks = 0;
    const ledger = Object.assign(Object.create(w.ledger), {check: (...args) => { w.ledger.check(...args); checks++; w.now += DAY; }});
    w.lane = createReservationLane({ledger, journal: w.journal, clock: () => new Date(w.now)});
    return () => checks;
  }
  const changed = {code: 'purchase_reservation_day_changed'};
  const fresh = await wallet(t, midnight - 5 * SECOND), reserved = moving(fresh);
  await assert.rejects(fresh.reserve(), changed);
  assert.equal(reserved(), 2);
  assert.equal(fresh.bytes()[1], null);

  const w = await wallet(t, midnight - 5 * SECOND);
  await w.reserve();
  w.now = midnight + SECOND;
  const before = w.bytes()[1], moves = moving(w);
  await assert.rejects(w.move(), changed);
  assert.equal(moves(), 2);
  assert.equal(w.bytes()[1], before);
});

/** Appends a move to a stage's ledger record, as the ledger stores one. */
function takeMove(record, id) {
  record.moves.push({id, revision: ++record.revision, fromDay: DAY2, toDay: DAY3, amountOs: '20000000000'});
  record.day = DAY3;
}
for (const [reason, change] of [
  ['the ledger file is missing', state => { state.ledger = null; }],
  ['a stage has no ledger record', ({ledger}) => { ledger.keyedReservations.pop(); }],
  ['the ledger is older than the link', ({journal}) => { journal.reservations[0].ledgerRevision = 1; }],
  ['the ledger holds a move the journal does not know', ({ledger}) => {
    takeMove(ledger.keyedReservations[0], 'unknown');
    ledger.days = {[DAY2]: '19000000000', [DAY3]: '20000000000'};
  }],
  ['the ledger holds a later move but not this one', ({journal, ledger}) => {
    takeMove(ledger.keyedReservations[0], 'second:anchor');
    ledger.days = {[DAY2]: '19000000000', [DAY3]: '20000000000'};
    journal.moves.push({...journal.moves[0], moveId: 'second:anchor'});
  }],
]) {
  test(`a move marked done stays held when ${reason}`, async t => {
    const state = structuredClone(stored.doneAfterStepBack);
    change(state);
    for (const now of [midnight - SECOND, midnight + 2 * SECOND, midnight + DAY]) {
      const w = await wallet(t, now, {state}), before = w.bytes();
      for (const moveId of ['first', 'third']) await assert.rejects(w.move(moveId), withheld);
      await assert.rejects(w.covered(), withheld);
      assert.deepEqual(w.bytes(), before);
    }
  });
}
