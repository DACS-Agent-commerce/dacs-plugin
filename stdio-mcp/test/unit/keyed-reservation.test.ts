import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as spend from '../../src/spend.js';
import { osToDem } from '../../src/amount.js';
import { readLedgerFile } from '../helpers.js';

const first = '2028-02-28', next = '2028-02-29', later = '2028-03-02';
const purchase = ' order "a" / é ';
const anchor = JSON.stringify([purchase, 'anchor']);
const payment = JSON.stringify([purchase, 'payment']);
const parts = (priceOs: bigint, networkFeeOs: bigint, storageFeeOs = 0n) => ({ priceOs, networkFeeOs, storageFeeOs });
const storage = parts(0n, 2n, 3n), price = parts(7n, 4n), fee = parts(0n, 1n), zero = parts(0n, 0n);
const close = { release: true };
const invalid = 'purchase_reservation_invalid';
const corrupt = 'purchase_budget_reconciliation_required';
const changed = 'purchase_reservation_day_changed';
const released = 'purchase_reservation_released';
const conflict = 'purchase_reservation_id_conflict';
const capError = 'purchase_budget_cap_exceeded';

function fixture(t: TestContext, cap = 100n) {
  const dir = mkdtempSync(join(tmpdir(), 'stage-spend-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'spend-ledger.json');
  const at = (day = first) => new spend.SpendLedger(dir, cap, () => new Date(day));
  function unchanged(action: () => void) {
    const bytes = existsSync(path) ? readFileSync(path) : undefined;
    const inode = bytes && statSync(path).ino;
    action();
    assert.deepEqual(existsSync(path) ? readFileSync(path) : undefined, bytes);
    if (bytes) assert.equal(statSync(path).ino, inode);
  }
  function refuses(code: string, action: () => unknown, message?: string) {
    unchanged(() => assert.throws(action, (err) => {
      assert.ok(err instanceof spend.SpendCapError);
      assert.equal(err.code, code);
      if (message) assert.equal(err.message, message);
      return true;
    }));
  }
  return { dir, path, lock: path + '.lock', at, unchanged, refuses };
}

test('each purchase stage reserves once even on replay at the cap after restart', (t) => {
  const { dir, at, unchanged, refuses } = fixture(t, 16n);
  assert.equal(spend.reservationKey(purchase, 'anchor'), anchor);
  assert.equal(spend.reservationKey(purchase, 'payment'), payment);
  const ledger = at();
  ledger.setUserLimit(5n);
  const original = ledger.reserveKeyed(anchor, storage, 'store');
  assert.deepEqual(original, { key: anchor, purchaseId: purchase, stage: 'anchor', day: first, revision: 0,
    parts: storage, remaining: storage, released: false, settlements: [], moves: [] });
  unchanged(() => assert.deepEqual(at().reserveKeyed(anchor, storage, 'retry'), original));
  refuses('purchase_reservation_key_conflict', () => at().reserveKeyed(anchor, fee, 'retry'));
  ledger.setUserLimit(16n);
  const paid = ledger.reserveKeyed(payment, price, 'pay');
  assert.deepEqual(at().keyedAll(), [original, paid]);
  original.remaining.storageFeeOs = 0n;
  assert.deepEqual(at().keyed(anchor)?.remaining, storage);
  assert.deepEqual(readLedgerFile(dir).days, { [first]: '16' });
});

test('replaying a closed stage restores neither debit nor permission to send', (t) => {
  const { at, unchanged, refuses } = fixture(t);
  at().reserveKeyed(anchor, storage, 'store');
  const settled = at().settle(anchor, 'done', fee, close);
  unchanged(() => assert.deepEqual(at().reserveKeyed(anchor, storage, 'retry'), settled));
  assert.equal(at().spentToday(), 1n);
  refuses(invalid, () => at().egressSnapshot(anchor, 'anchor'));
});

test('settlement charges the absolute retained parts once and shares event IDs with moves', (t) => {
  const { at, unchanged, refuses } = fixture(t);
  at().reserveKeyed(payment, price, 'pay');
  at(next).rollover(payment, 'move');
  at(next).reserve(storage, 'other');
  const result = at(later).settle(payment, 'paid', fee, close);
  assert.equal(result.revision, 2);
  assert.equal(result.released, true);
  assert.deepEqual(result.settlements, [{ id: 'paid', revision: 2, prior: price, retained: fee, released: true }]);
  assert.equal(at(next).spentToday(), 6n);
  assert.equal(at(later).spentToday(), 0n);
  unchanged(() => assert.deepEqual(at().settle(payment, 'paid', fee, close), result));
  refuses(conflict, () => at().settle(payment, 'paid', zero, close));
  refuses(conflict, () => at().settle(payment, 'paid', fee, { release: false }));
  refuses(conflict, () => at().settle(payment, 'move', fee, close));
});

test('settlement refuses missing stages, increased parts, partial open release and reopening', (t) => {
  const { at, refuses } = fixture(t);
  const ledger = at();
  ledger.reserveKeyed(payment, price, 'pay');
  refuses('purchase_reservation_missing', () => ledger.settle(anchor, 'absent', zero, close));
  refuses('purchase_reservation_missing', () => ledger.rollover(anchor, 'absent'));
  refuses('purchase_reservation_invalid_retention', () => ledger.settle(payment, 'raise', parts(8n, 0n), close));
  refuses('purchase_reservation_invalid_retention', () => ledger.settle(payment, 'lower', fee, {}));
  ledger.settle(payment, 'close', price, close);
  refuses(released, () => ledger.settle(payment, 'reopen', price, { release: false }));
});

test('rollover moves the open debit once and refuses backward or closed moves', (t) => {
  const { at, dir, refuses, unchanged } = fixture(t);
  at().reserve(fee, 'other');
  at().reserveKeyed(anchor, storage, 'store');
  at().settle(anchor, 'held', storage, {});
  refuses(conflict, () => at(next).rollover(anchor, 'held'));
  const moved = at(next).rollover(anchor, 'move');
  assert.deepEqual(moved.moves, [{ id: 'move', revision: 2, fromDay: first, toDay: next, amountOs: 5n }]);
  assert.equal(moved.revision, 2);
  assert.deepEqual(readLedgerFile(dir).days, { [first]: '1', [next]: '5' });
  unchanged(() => assert.deepEqual(at(later).rollover(anchor, 'move'), moved));
  unchanged(() => assert.deepEqual(at(next).rollover(anchor, 'again'), moved));
  refuses(invalid, () => at().rollover(anchor, 'back'));
  at(next).settle(anchor, 'executed', fee, close);
  refuses(released, () => at(later).rollover(anchor, 'another'));
});

function capMessage(what: string, debit: bigint, remaining: bigint, cap: bigint) {
  return `${what} needs ${osToDem(debit)} DEM but only ${osToDem(remaining)} DEM of today's ${osToDem(cap)} DEM cap remains (DEMOS_DAILY_CAP_DEM)`;
}

test('a full day leaves rollover resumable on the original day', (t) => {
  const { at, refuses } = fixture(t, 11n);
  const original = at().reserveKeyed(anchor, storage, 'store');
  const other = at(next).reserve(price, 'pay');
  refuses(capError, () => at(next).rollover(anchor, 'move'), capMessage('rollover', 5n, 0n, 11n));
  assert.deepEqual(at().keyed(anchor), original);
  at(next).release(other);
  assert.equal(at(next).rollover(anchor, 'move').day, next);
});

test('reserve and rollover enforce configured, lowered and unreadable limits to the last OS', (t) => {
  for (const limit of ['configured', 'lowered', 'unreadable']) {
    for (const operation of ['reserve', 'rollover']) {
      const { at, dir, refuses } = fixture(t, limit === 'configured' ? 11n : 20n);
      const ledger = at(next);
      if (operation === 'rollover') at().reserveKeyed(anchor, storage, 'store');
      ledger.reserve(storage, 'keep');
      const excess = ledger.reserve(parts(2n, 0n), 'other');
      if (limit === 'lowered') ledger.setUserLimit(11n);
      if (limit === 'unreadable') writeFileSync(join(dir, 'limits.json'), '{');
      const cap = limit === 'unreadable' ? 0n : 11n;
      const attempt = () => operation === 'reserve' ? ledger.reserveKeyed(anchor, storage, operation) : ledger.rollover(anchor, 'move');
      const message = (what: string) => capMessage(what, 5n, cap ? 4n : 0n, cap);
      refuses(capError, attempt, message(operation));
      refuses(capError, () => ledger.check(5n, 'check'), message('check'));
      refuses(capError, () => ledger.reserve(storage, 'other'), message('other'));
      ledger.release(excess, { priceOs: 1n });
      if (cap) {
        assert.equal(attempt().day, next);
        assert.equal(ledger.spentToday(), cap);
      } else refuses(capError, attempt, message(operation));
    }
  }
});

test('open reservations share the daily total and preserve additional recorded spending', (t) => {
  const { at, dir, path } = fixture(t);
  const other = at().reserve(storage, 'other');
  at().reserveKeyed(payment, price, 'pay');
  assert.equal(at().spentToday(), 16n);
  const file = readLedgerFile(dir);
  file.days[first] = '19';
  writeFileSync(path, JSON.stringify(file));
  at().reserveKeyed(anchor, storage, 'store');
  at().release(other);
  assert.equal(at().spentToday(), 19n);
});

test('every ledger authority refuses inconsistent history, missing debit and unreadable records', (t) => {
  const { at, dir, path, refuses } = fixture(t);
  const ledger = at(next);
  at().reserveKeyed(anchor, storage, 'store');
  ledger.rollover(anchor, 'move');
  ledger.settle(anchor, 'done', fee, close);
  ledger.reserveKeyed(payment, price, 'pay');
  ledger.reserve(storage, 'other');
  const snapshot = ledger.egressSnapshot(payment, 'payment');
  const authorities = [
    () => ledger.spentToday(), () => ledger.remainingToday(), () => ledger.check(1n, 'spend'),
    () => ledger.reserve(fee, 'other'), () => ledger.release('other'),
    () => ledger.keyed(payment), () => ledger.keyedAll(), () => ledger.reserveKeyed(payment, price, 'pay'),
    () => ledger.rollover(payment, 'move'), () => ledger.settle(payment, 'done', fee, close),
    () => ledger.egressSnapshot(payment, 'payment'), () => ledger.stillCovers(payment, 'payment', snapshot),
  ];
  function check(contents: string, message?: string) {
    writeFileSync(path, contents);
    for (const action of authorities) refuses(corrupt, action, message);
  }
  const original = readLedgerFile(dir);
  const aggregate = `spend ledger: the open reservations charged to ${next} add up to more than that day's total; ${next} needs reconciliation by the human; writes are blocked`;
  const badRecord = 'spend ledger is corrupted; writes are blocked';
  check('{', `spend ledger ${path} is unreadable; writes are blocked until it is repaired; do not remove it`);
  check('{"version":2}', `spend ledger ${path} has an unknown format; writes are blocked`);
  check(JSON.stringify({ ...original, reservations: [{}] }), badRecord);
  check(JSON.stringify({ ...original, days: { [first]: -1 } }), badRecord);
  check(JSON.stringify({ ...original, days: { [first]: '0', [next]: '16' } }), aggregate);
  check(JSON.stringify({ ...original, keyedReservations: {} }));
  const [row, open] = original.keyedReservations ?? [];
  assert.ok(row && open);
  const [move] = row.moves, [settlement] = row.settlements;
  assert.ok(move && settlement);
  const raised = { ...row.remaining, networkFeeOs: '3' };
  const altered = [
    { ...open }, { purchaseId: 'other' }, { stage: 'payment' }, { day: later },
    { parts: { ...row.parts, priceOs: '1' } }, { remaining: { ...row.remaining, extra: '0' } },
    { remaining: { ...row.remaining, priceOs: 0 } }, { parts: null }, { settlements: null },
    { revision: 3 }, { released: false }, { remaining: row.parts },
    { moves: [{ ...move, amountOs: '4' }] }, { moves: [{ ...move, fromDay: next }] },
    { moves: [{ ...move, toDay: later }] }, { moves: [{ ...move, revision: 2 }] },
    { moves: [{ ...move, revision: { toString: 1 } }] },
    { settlements: [{ ...settlement, id: 'move' }] }, { settlements: [{ ...settlement, id: '' }] },
    { settlements: [{ ...settlement, prior: row.remaining }] },
    { settlements: [{ ...settlement, retained: raised }], remaining: raised },
    { settlements: [{ ...settlement, released: false }], released: false },
    { settlements: [settlement, { ...settlement, revision: 3, id: 'open', prior: row.remaining, released: false }], revision: 3 },
    { settlements: [settlement, { ...settlement, revision: 3, prior: row.remaining }], revision: 3 },
    { moves: [move, { ...move, revision: 3, id: 'again', fromDay: next, toDay: later, amountOs: '1' }], day: later, revision: 3 },
  ];
  for (const change of altered) {
    check(JSON.stringify({ ...original, days: { [first]: '0', [next]: '100', [later]: '100' },
      keyedReservations: [{ ...row, ...change }, open] }));
  }
  check(JSON.stringify({ ...original, days: { [first]: '17', [next]: '0' } }));
  check(JSON.stringify({ ...original, days: { [next]: '17' } }));
});

test('settled charges and move history survive writes three days later', (t) => {
  const { at, dir } = fixture(t);
  at().reserveKeyed(anchor, storage, 'store');
  at().reserveKeyed(payment, price, 'pay');
  const closed = at().settle(anchor, 'done', fee, close);
  at(next).rollover(payment, 'move');
  at(later).reserve(fee, 'other');
  assert.deepEqual(at().keyed(anchor), closed);
  assert.deepEqual(readLedgerFile(dir).days, { [first]: '1', [next]: '11', [later]: '1' });
  at(later).rollover(payment, 'again');
  at('2028-03-05').reserve(fee, 'other');
  assert.equal(readLedgerFile(dir).days[next], '0');
  assert.equal(at(later).spentToday(), 12n);
});

function monitorFiles(t: TestContext, lock: string) {
  const opens = t.mock.method(fs, 'openSync');
  const reads = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  return {
    noLocks: () => assert.equal(opens.mock.calls.some((call) => call.arguments[0] === lock), false),
    readsOf: (path: string) => reads.mock.calls.filter((call) => call.arguments[0] === path).length,
  };
}

test('only canonical keys and the full mapped parts of an open stage give synchronous coverage', (t) => {
  const { at, lock, unchanged, refuses } = fixture(t);
  const ledger = at();
  assert.deepEqual(spend.STAGE_PARTS, { anchor: ['storageFeeOs', 'networkFeeOs'], payment: ['priceOs', 'networkFeeOs'] });
  refuses(invalid, () => spend.reservationKey('', 'payment'));
  // @ts-expect-error An unrecognized stage must fail at runtime.
  refuses(invalid, () => spend.reservationKey(purchase, 'other'));
  for (const key of ['', '{', anchor + ' ', '["","anchor"]', '["x","other"]', '["x","anchor",0]']) {
    refuses(invalid, () => ledger.reserveKeyed(key, storage, 'store'));
  }
  for (const amounts of [parts(-1n, 2n), parts(1n, 2n, 3n), zero, { ...storage, extra: 0n }]) {
    refuses(invalid, () => ledger.reserveKeyed(anchor, amounts, 'store'));
  }
  refuses(invalid, () => ledger.reserveKeyed(payment, parts(7n, 4n, 1n), 'pay'));
  ledger.reserveKeyed(anchor, storage, 'store');
  ledger.reserveKeyed(payment, price, 'pay');
  // @ts-expect-error The stored amounts cannot substitute for bigint input.
  refuses(invalid, () => ledger.settle(anchor, 'bad', { ...fee, priceOs: '0' }, close));
  refuses(invalid, () => ledger.settle(anchor, '', fee, close));
  refuses(invalid, () => ledger.rollover(anchor, ''));
  refuses(invalid, () => ledger.settle(anchor + ' ', 'done', fee, close));
  refuses(invalid, () => ledger.rollover(anchor + ' ', 'move'));
  const snapshot = { day: first, revision: 0 };
  const monitor = monitorFiles(t, lock);
  unchanged(() => {
    assert.deepEqual(ledger.egressSnapshot(anchor, 'anchor'), snapshot);
    assert.equal(ledger.stillCovers(anchor, 'anchor', snapshot), undefined);
  });
  refuses(invalid, () => ledger.egressSnapshot(payment, 'anchor'));
  refuses(invalid, () => ledger.stillCovers(payment, 'anchor', snapshot));
  refuses(changed, () => at(next).egressSnapshot(anchor, 'anchor'));
  monitor.noLocks();
  ledger.settle(anchor, 'used', fee, close);
  ledger.settle(payment, 'unused', zero, close);
  const closedMonitor = monitorFiles(t, lock);
  for (const [key, stage] of [[anchor, 'anchor'], [payment, 'payment']] as const) {
    refuses(invalid, () => ledger.egressSnapshot(key, stage));
    refuses(invalid, () => ledger.stillCovers(key, stage, snapshot));
  }
  closedMonitor.noLocks();
});

test('coverage rereads the charged day, revision and release state without taking a lock', (t) => {
  const { at, path, lock, refuses } = fixture(t);
  const ledger = at();
  ledger.reserveKeyed(anchor, storage, 'store');
  const snapshot = ledger.egressSnapshot(anchor, 'anchor');
  refuses(changed, () => at(next).stillCovers(anchor, 'anchor', snapshot));
  refuses(changed, () => ledger.stillCovers(anchor, 'anchor', { ...snapshot, day: next }));
  at().settle(anchor, 'keep', storage, {});
  refuses(invalid, () => ledger.stillCovers(anchor, 'anchor', snapshot));
  const current = ledger.egressSnapshot(anchor, 'anchor');
  at().settle(anchor, 'done', storage, close);
  const monitor = monitorFiles(t, lock);
  refuses(invalid, () => ledger.stillCovers(anchor, 'anchor', current));
  refuses(invalid, () => ledger.egressSnapshot(anchor, 'anchor'));
  writeFileSync(path, '{');
  refuses(corrupt, () => ledger.stillCovers(anchor, 'anchor', snapshot));
  monitor.noLocks();
});

test('a held ledger lock blocks all keyed writes without changing the ledger', (t) => {
  const { at, dir, lock, unchanged } = fixture(t);
  at().reserveKeyed(anchor, storage, 'store');
  writeFileSync(lock, 'held');
  const message = 'spend ledger is locked by another process. If it stays locked, ask the person running the server to check ' +
    'that no other process uses the state directory and only then to remove the lock file themselves. ' +
    `For safety, do not delete it yourself. Server state directory ${dir} (lock file ${lock}).`;
  const child = `
    import assert from 'node:assert/strict';
    import { SpendLedger, SpendCapError } from '${new URL('../../src/spend.ts', import.meta.url)}';
    const ledger = new SpendLedger(process.argv[1], 100n, () => new Date('${next}'));
    const key = process.argv[2];
    const parts = { priceOs: 0n, networkFeeOs: 2n, storageFeeOs: 3n };
    for (const action of [() => ledger.reserveKeyed(key, parts, 'store'),
        () => ledger.settle(key, 'keep', parts, {}), () => ledger.rollover(key, 'move')]) {
      assert.throws(action, err => err instanceof SpendCapError &&
        err.code === 'purchase_budget_locked_reconcile_before_retry' && err.message === process.argv[3]);
    }`;
  unchanged(() => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', child, dir, anchor, message],
      { encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(lock, 'utf8'), 'held');
  });
});

test('reserve uses one locked day and one ledger read when midnight falls at the cap check', (t) => {
  const { dir, at, path, lock } = fixture(t, 5n);
  at(next).reserve(storage, 'full');
  let day = first;
  class MidnightLedger extends spend.SpendLedger {
    override get capOs() {
      const cap = super.capOs;
      day = next;
      return cap;
    }
  }
  const clockReads: string[] = [];
  const ledger = new MidnightLedger(dir, 5n, () => {
    assert.ok(existsSync(lock));
    clockReads.push(day);
    return new Date(day);
  });
  const monitor = monitorFiles(t, lock);
  assert.equal(ledger.reserveKeyed(anchor, storage, 'store').day, first);
  assert.equal(day, next);
  assert.deepEqual(clockReads, [first]);
  assert.equal(monitor.readsOf(path), 1);
  assert.deepEqual(readLedgerFile(dir).days, { [first]: '5', [next]: '5' });
});

test('settlement prunes by the locked day and rollover charges that day after midnight', (t) => {
  const { at, dir, lock } = fixture(t);
  at().reserveKeyed(anchor, storage, 'store');
  at().reserveKeyed(payment, price, 'pay');
  at(next).release(at(next).reserve(fee, 'other'), fee);
  const days: string[] = [];
  const ledger = new spend.SpendLedger(dir, 100n, () => {
    const day = existsSync(lock) ? later : '2028-03-01';
    days.push(day);
    return new Date(day);
  });
  ledger.spentToday();
  ledger.settle(anchor, 'done', fee, close);
  assert.deepEqual(readLedgerFile(dir).days, { [first]: '12' });
  ledger.spentToday();
  assert.equal(ledger.rollover(payment, 'move').day, later);
  assert.deepEqual(days, ['2028-03-01', later, '2028-03-01', later]);
  assert.deepEqual(readLedgerFile(dir).days, { [first]: '1', [later]: '11' });
});

test('a failed ledger replacement leaves the previous debit intact for retry', (t) => {
  const { at, unchanged, lock } = fixture(t);
  at().reserve(fee, 'other');
  const failure = new Error('replacement failed');
  for (const action of [
    () => at().reserveKeyed(anchor, storage, 'store'),
    () => at(next).rollover(anchor, 'move'),
    () => at(next).settle(anchor, 'done', fee, close),
  ]) {
    const rename = t.mock.method(fs, 'renameSync', () => { throw failure; });
    syncBuiltinESMExports();
    try { unchanged(() => assert.throws(action, failure)); }
    finally { rename.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(existsSync(lock), false);
    assert.deepEqual(action(), action());
  }
  assert.equal(at().spentToday(), 1n);
  assert.equal(at(next).spentToday(), 1n);
});

test('a reservation whose save fails is not returned, stays charged once renamed and leaves no temporary file', (t) => {
  for (const [method, onFolder, charged] of [['writeFileSync', false, 1n], ['fsyncSync', false, 1n], ['fsyncSync', true, 6n]] as const) {
    const { at, dir, path } = fixture(t);
    at().reserve(fee, 'other');
    const failure = Object.assign(new Error('disk failed'), { code: 'EIO' }), original = fs[method] as (...args: unknown[]) => void;
    const fault = t.mock.method(fs, method, (target: number, ...rest: unknown[]) => {
      if (typeof target === 'number' && fs.fstatSync(target).isDirectory() === onFolder) throw failure;
      return original(target, ...rest);
    });
    syncBuiltinESMExports();
    try { assert.throws(() => at().reserve(storage, 'other'), failure); }
    finally { fault.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(at().spentToday(), charged);
    assert.deepEqual(fs.readdirSync(dir), ['spend-ledger.json']);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
});

test('release by an open reservation ID never frees a matching keyed debit', (t) => {
  const { at, dir, path, unchanged } = fixture(t);
  const original = at().reserveKeyed(anchor, storage, 'store');
  unchanged(() => at().release(anchor));
  at().reserve(fee, 'other');
  const file = readLedgerFile(dir);
  const [record] = file.reservations ?? [];
  assert.ok(record);
  record.id = anchor;
  writeFileSync(path, JSON.stringify(file));
  at().release(anchor);
  assert.equal(at().spentToday(), 5n);
  assert.deepEqual(at().keyed(anchor), original);
});

test('both stages charge their own network fee against the daily cap', (t) => {
  const dem = 1_000_000_000n;
  for (const cap of [39n, 36n, 19n]) {
    const { at, refuses } = fixture(t, cap * dem);
    const store = () => at().reserveKeyed(anchor, parts(0n, 18n * dem, 2n * dem), 'store');
    const pay = () => at().reserveKeyed(payment, parts(dem, 18n * dem), 'pay');
    if (cap === 19n) { refuses(capError, store); continue; }
    store();
    assert.equal(at().spentToday(), 20n * dem);
    if (cap === 36n) refuses(capError, pay);
    else { pay(); assert.equal(at().spentToday(), 39n * dem); }
  }
});

const DEM = 1_000_000_000n;
const unit = parts(0n, 1n);
/** A state folder with a limit of 5,000 DEM and purchase ledgers beside it, all on one clock. */
function shared(t: TestContext, now: string) {
  const dir = fs.realpathSync(mkdtempSync(join(tmpdir(), 'daily-count-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // These tests make many debits and are not about saving them, so the disk syncs are left out.
  const sync = t.mock.method(fs, 'fsyncSync', () => {});
  syncBuiltinESMExports();
  t.after(() => { sync.mock.restore(); syncBuiltinESMExports(); });
  const w = { now: Date.parse(now), stateDir: join(dir, 'state') }, cap = 10_000n * DEM, clock = () => new Date(w.now);
  const path = join(dir, 'wallet.purchase-budget', 'spend-ledger.json');
  const open = () => new spend.SpendLedger(join(dir, 'wallet.purchase-budget'), cap, clock, w.stateDir);
  const older = new spend.SpendLedger(w.stateDir, cap, clock);
  older.setUserLimit(5_000n * DEM);
  const key = (id: string | number, stage: 'anchor' | 'payment' = 'anchor') => spend.reservationKey(`purchase ${id}`, stage);
  const take = (id: string | number, ledger = open()) => ledger.reserveKeyed(key(id), unit, 'purchase');
  const fill = (from: number, to: number) => { const ledger = open(); for (let n = from; n <= to; n++) take(n, ledger); };
  const files = () => ['spend-ledger.json', 'purchase-budgets.json', 'limits.json'].map((name) => join(w.stateDir, name)).concat(path)
    .map((file) => existsSync(file) ? readFileSync(file, 'utf8') : null);
  function refuses(action: () => unknown, message: RegExp, code = capError) {
    const before = files();
    assert.throws(action, (err) => err instanceof spend.SpendCapError && err.code === code && message.test(err.message));
    assert.deepEqual(files(), before);
  }
  return Object.assign(w, { path, open, older, key, take, fill, refuses });
}
const full = (day: string) => new RegExp(`${day} already counts 40 purchases and the limit is 40 a day`);

// The calls here run one after another. Writers that really compete for the last place are in the buyer's wallet-integration tests.
test('a day accepts forty purchases and refuses the next before debit, even after restart', (t) => {
  const w = shared(t, '2027-03-01T12:00:00Z');
  w.fill(100, 100);
  w.now += 86_400_000;
  w.fill(1, 39);
  const one = w.open(), other = w.open();
  one.checkPurchase(1n, 'purchase');
  w.take(40, one);
  w.refuses(() => w.take(41, other), full('2027-03-02'));
  // The count says nothing against a purchase that needs no more. Its other stage and a repeat use no place either.
  other.checkPurchase(0n, 'purchase');
  w.refuses(() => other.checkPurchase(1n, 'purchase'), full('2027-03-02'));
  other.reserveKeyed(w.key(40, 'payment'), unit, 'purchase');
  w.take(40, other);
  for (const stage of ['anchor', 'payment'] as const) other.settle(w.key(40, stage), 'released', zero, close);
  assert.equal(other.spentToday(), 39n);

  const run = `import {SpendLedger, reservationKey} from ${JSON.stringify(new URL('../../src/spend.ts', import.meta.url).href)};
    const ledger = new SpendLedger(${JSON.stringify(join(w.path, '..'))}, ${10_000n * DEM}n, () => new Date(${w.now}), ${JSON.stringify(w.stateDir)});
    try { ledger.reserveKeyed(reservationKey('purchase fresh', 'anchor'), {priceOs: 0n, networkFeeOs: 1n, storageFeeOs: 0n}, 'purchase'); }
    catch (error) { console.log(error.code + ' ' + error.message); }`;
  const fresh = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', run], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.stdout, new RegExp(`^${capError} .*${full('2027-03-02').source}`));
  assert.equal(other.spentToday(), 39n);

  w.refuses(() => one.rollover(w.key(100), 'move'), full('2027-03-02'));
  assert.equal(one.keyed(w.key(100))!.day, '2027-03-01');
  w.now += 86_400_000;
  assert.equal(one.rollover(w.key(100), 'move').day, '2027-03-03');
  w.take(41, one);

  // A ledger of its own, without a state folder, has both limits over its own file.
  const own = fixture(t, 10_000n * DEM);
  for (let n = 0; n < 40; n++) own.at().reserveKeyed(w.key(n), unit, 'purchase');
  own.refuses(capError, () => own.at().reserveKeyed(w.key(40), unit, 'purchase'));
  own.refuses(capError, () => own.at().reserveKeyed(w.key(0, 'payment'), parts(4_000n * DEM, 1n), 'purchase'),
    `purchase needs ${osToDem(4_000n * DEM + 1n)} DEM but only ${osToDem(4_000n * DEM - 40n)} DEM of today's 4000 DEM cap remains (DEMOS_DAILY_CAP_DEM)`);
  own.at().reserveKeyed(w.key(0, 'payment'), parts(4_000n * DEM - 41n, 1n), 'purchase');
});

test('the daily limits continue into the new year and each day counts its own purchases', (t) => {
  const NEW_YEAR = '2027-01-01T00:00:00.000Z';
  const busy = shared(t, NEW_YEAR);
  busy.fill(1, 40);
  busy.refuses(() => busy.take(41), full('2027-01-01'));

  const costly = shared(t, NEW_YEAR), pay = (priceOs: bigint) => costly.open().reserveKeyed(costly.key('dear', 'payment'), parts(priceOs, 0n), 'purchase');
  costly.refuses(() => pay(4_000n * DEM + 1n), /only 4000 DEM of today's 4000 DEM cap remains/);
  pay(4_000n * DEM);
  costly.refuses(() => costly.take(2), /only 0 DEM of today's 4000 DEM cap remains/);

  for (const moved of [true, false]) {
    const w = shared(t, '2026-12-31T23:59:59.999Z');
    w.fill(1, 40);
    w.refuses(() => w.take(41), full('2026-12-31'));
    w.now += 1;
    w.take(41);
    if (moved) {
      for (let repeat = 0; repeat < 2; repeat++) assert.equal(w.open().rollover(w.key(1), 'move').day, '2027-01-01');
      w.fill(42, 79);
      w.refuses(() => w.take(80), full('2027-01-01'));
    }
    w.now -= 1;
    if (moved) w.refuses(() => w.take(90), /try again once the clock has caught up/, 'purchase_budget_clock_behind_retry_later');
    else w.refuses(() => w.take(90), full('2026-12-31'));
  }
});

test('checkDebitLock takes and releases the debit lock without charging or writing', (t) => {
  const locked = 'purchase_budget_locked_reconcile_before_retry';
  const own = fixture(t);
  own.unchanged(() => own.at().checkDebitLock());
  assert.equal(existsSync(own.path), false);
  assert.equal(existsSync(own.lock), false);

  const { now } = Date;
  const clock = t.mock.method(Date, 'now', () => now() + 1000 * clock.mock.callCount());
  writeFileSync(own.lock, '');
  own.refuses(locked, () => own.at().checkDebitLock());
  assert.equal(existsSync(own.lock), true);
  assert.equal(existsSync(own.path), false);
  fs.unlinkSync(own.lock);
  own.unchanged(() => own.at().checkDebitLock());
  assert.equal(existsSync(own.lock), false);

  const w = shared(t, '2027-03-01T12:00:00Z');
  const stateLock = join(w.stateDir, 'spend-ledger.json.lock'), budgetLock = w.path + '.lock';
  const before = [existsSync(w.path), existsSync(join(w.stateDir, 'spend-ledger.json'))];
  w.open().checkDebitLock();
  assert.deepEqual([existsSync(w.path), existsSync(join(w.stateDir, 'spend-ledger.json'))], before);
  assert.deepEqual([existsSync(stateLock), existsSync(budgetLock)], [false, false]);
  for (const lockFile of [stateLock, budgetLock]) {
    writeFileSync(lockFile, '');
    w.refuses(() => w.open().checkDebitLock(), /spend ledger is locked/, locked);
    assert.equal(existsSync(lockFile), true);
    fs.unlinkSync(lockFile);
    w.open().checkDebitLock();
    assert.equal(existsSync(lockFile), false);
  }
  assert.deepEqual([existsSync(w.path), existsSync(join(w.stateDir, 'spend-ledger.json'))], before);
});
