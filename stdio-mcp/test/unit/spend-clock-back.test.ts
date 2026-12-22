import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reservationKey, SpendCapError, SpendLedger } from '../../src/spend.js';

const CAP = 39n;
const dayBefore = '2028-02-27', first = '2028-02-28', next = '2028-02-29', later = '2028-03-02';
const parts = (priceOs: bigint) => ({ priceOs, networkFeeOs: 0n, storageFeeOs: 0n });
const stage = reservationKey('purchase', 'payment'), other = reservationKey('other', 'payment');
const retryLater = 'purchase_budget_clock_behind_retry_later';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'spend-clock-back-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'spend-ledger.json');
  const at = (day: string) => new SpendLedger(dir, CAP, () => new Date(day));
  const stored = () => JSON.parse(readFileSync(path, 'utf8'));
  function refuses(code: string, action: () => unknown) {
    const bytes = existsSync(path) ? readFileSync(path, 'utf8') : null;
    assert.throws(action, (error) => error instanceof SpendCapError && error.code === code);
    assert.equal(existsSync(path) ? readFileSync(path, 'utf8') : null, bytes);
  }
  /** Every call that charges a day, or checks whether it could. */
  function refusesDebits(day: string) {
    refuses(retryLater, () => at(day).check(1n, 'spend'));
    refuses(retryLater, () => at(day).reserve(parts(1n), 'spend'));
    refuses(retryLater, () => at(day).reserveKeyed(other, parts(1n), 'spend'));
  }
  return { dir, path, at, stored, refuses, refusesDebits };
}

test('a day a stage moved off takes no new debit when the clock steps back onto it or before it', (t) => {
  const { at, stored, refusesDebits } = fixture(t);
  at(first).reserveKeyed(stage, parts(CAP), 'pay');
  at(next).rollover(stage, 'move');
  for (const day of [first, dayBefore]) refusesDebits(day);
  assert.deepEqual(stored().days, { [first]: '0', [next]: '39' });
  assert.throws(() => at(next).reserveKeyed(other, parts(1n), 'pay'), { code: 'purchase_budget_cap_exceeded' });
  assert.equal(at(later).reserveKeyed(other, parts(CAP), 'pay').day, later);
});

test('a stage does not move onto a day another stage moved off', (t) => {
  const { at, stored, refuses } = fixture(t);
  at(first).reserveKeyed(stage, parts(20n), 'pay');
  at(first).reserveKeyed(other, parts(19n), 'pay');
  at(next).rollover(other, 'move');
  at(later).rollover(other, 'again');
  refuses(retryLater, () => at(next).rollover(stage, 'move'));
  assert.equal(at(later).rollover(stage, 'move').day, later);
  assert.deepEqual(stored().days, { [first]: '0', [next]: '0', [later]: '39' });
});

test('settling and releasing work on the charged day while the clock is behind it', (t) => {
  const { at, stored, refusesDebits } = fixture(t);
  at(first).reserveKeyed(stage, parts(20n), 'pay');
  at(next).rollover(stage, 'move');
  const plain = at(next).reserve(parts(19n), 'spend');
  at(first).settle(stage, 'paid', parts(15n), { release: true });
  at(first).release(plain, parts(4n));
  assert.deepEqual(stored().days, { [first]: '0', [next]: '19' });
  refusesDebits(first);
});

test('a day whose total was removed takes no new debit when the clock steps back onto it', (t) => {
  const { at, stored, refusesDebits } = fixture(t);
  at(first).release(at(first).reserve(parts(38n), 'spend'), parts(38n));
  const open = at(first).reserve(parts(1n), 'spend');
  at(later).release(open);
  assert.deepEqual(stored().days, {});
  for (const day of [first, dayBefore]) refusesDebits(day);
  at(next).reserve(parts(CAP), 'spend');
  assert.deepEqual(stored().days, { [next]: '39' });
});

test('a damaged record of the removed days blocks writes', (t) => {
  const { at, path, stored, refuses } = fixture(t);
  at(first).reserve(parts(1n), 'spend');
  for (const prunedThrough of [7, '', 'today']) {
    writeFileSync(path, JSON.stringify({ ...stored(), prunedThrough }));
    refuses('purchase_budget_reconciliation_required', () => at(next).reserve(parts(1n), 'spend'));
  }
});

test('coverage says try later while the clock is behind the charged day, and day changed once it is past', (t) => {
  const { at, refuses } = fixture(t);
  at(next).reserveKeyed(stage, parts(CAP), 'pay');
  const snapshot = at(next).egressSnapshot(stage, 'payment');
  refuses(retryLater, () => at(first).egressSnapshot(stage, 'payment'));
  refuses(retryLater, () => at(first).stillCovers(stage, 'payment', snapshot));
  refuses('purchase_reservation_day_changed', () => at(later).egressSnapshot(stage, 'payment'));
});

test('a reservation is checked and charged on one day when midnight falls between', (t) => {
  const { dir, at, stored } = fixture(t);
  at(next).reserve(parts(CAP), 'spend');
  let reads = 0;
  const crossing = new SpendLedger(dir, CAP, () => new Date(reads++ ? next : first));
  crossing.reserve(parts(CAP), 'spend');
  assert.deepEqual(stored().days, { [first]: '39', [next]: '39' });
});
