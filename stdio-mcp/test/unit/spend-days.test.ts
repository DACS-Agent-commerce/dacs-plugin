import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { reservationKey, SpendCapError, SpendLedger } from '../../src/spend.js';

const first = '2028-02-28', leap = '2028-02-29', later = '2028-03-02';
const key = reservationKey('order', 'payment'), other = reservationKey('another', 'payment');
const parts = (priceOs: bigint) => ({ priceOs, networkFeeOs: 0n, storageFeeOs: 0n });
const damaged = { name: 'SpendCapError', code: 'purchase_budget_reconciliation_required', step: 'spend-ledger' };
function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ledger-days-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'spend-ledger.json');
  const at = (day: string) => new SpendLedger(root, 100n, () => new Date(day));
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  return { root, path, at, read };
}

test('absent and empty ledgers and version one totals are readable without writing', t => {
  const { path, at, read } = fixture(t);
  assert.equal(at(first).spentToday(), 0n);
  assert.equal(existsSync(path), false);
  writeFileSync(path, JSON.stringify({ version: 1, days: {} }));
  assert.deepEqual(read(), { version: 1, days: {} });
  assert.equal(at(first).spentToday(), 0n);
  writeFileSync(path, JSON.stringify({ version: 2, days: {}, prunedThrough: [first] }));
  assert.throws(() => at(first).spentToday(), damaged);
  const old = JSON.stringify({ version: 1, days: { [leap]: '12' } });
  writeFileSync(path, old);
  assert.equal(at(leap).spentToday(), 12n);
  assert.equal(readFileSync(path, 'utf8'), old);
  writeFileSync(path, '');
  assert.throws(() => at(first).spentToday(), damaged);
  assert.equal(readFileSync(path).length, 0);
});

test('version two keeps a pruned day and the days of a moved debit', t => {
  const { at, read } = fixture(t);
  const id = at(first).reserve(parts(3n), 'spend');
  at(first).release(id, parts(3n));
  at(leap).reserveKeyed(key, parts(7n), 'pay');
  at(later).rollover(key, 'move');
  assert.deepEqual([read().version, read().prunedThrough, read().days], [2, first, { [leap]: '0', [later]: '7' }]);
  assert.equal(at(later).spentToday(), 7n);
  assert.equal(at(later).keyed(key)?.moves[0]?.fromDay, leap);
  assert.throws(() => at(first).reserve(parts(1n), 'spend'), { code: 'purchase_budget_clock_behind_retry_later' });
});

for (const day of ['2028-2-29', '2028-02-31', '2027-02-29', '2028-13-01', '2028-02-29T00:00:00Z']) {
  test(`each ledger day is a calendar date with fixed width, including ${day}`, t => {
    const { path, at } = fixture(t);
    const zero = { id: 'open', day, priceOs: '0', storageFeeOs: '0', networkFeeOs: '0' };
    for (const fields of [{ days: { [day]: '8' } }, { prunedThrough: day }, { reservations: [zero] }, { sends: { [day]: 1 } }]) {
      const bytes = JSON.stringify({ version: 2, days: {}, ...fields });
      writeFileSync(path, bytes);
      assert.throws(() => at(first).spentToday(), damaged);
      assert.equal(readFileSync(path, 'utf8'), bytes);
    }
  });
}

for (const field of ['days', 'prunedThrough', 'reservations']) {
  test(`a damaged date in ${field} preserves both debits through every ledger operation`, t => {
    const { path, at, read } = fixture(t), ledger = at(first);
    const id = ledger.reserve(parts(11n), 'spend');
    ledger.reserveKeyed(key, parts(17n), 'pay');
    const snapshot = ledger.egressSnapshot(key, 'payment');
    const record = read();
    if (field === 'days') record.days['not-a-day'] = '5';
    if (field === 'prunedThrough') record.prunedThrough = '2027-02-29';
    if (field === 'reservations') record.reservations.push({ ...record.reservations[0], priceOs: '0', id: 'empty', day: '2028-02-31' });
    const bytes = Buffer.from(JSON.stringify(record, null, 2) + '\n');
    writeFileSync(path, bytes);
    ledger.saveAgain();
    assert.deepEqual(readFileSync(path), bytes);
    for (const action of [
      () => ledger.reserve(parts(1n), 'spend'), () => ledger.reserveKeyed(other, parts(1n), 'pay'),
      () => ledger.check(1n, 'spend'), () => ledger.stillWithinLimits(id), () => ledger.stillCovers(key, 'payment', snapshot),
      () => ledger.spentToday(), () => ledger.remainingToday(), () => ledger.keyed(key), () => ledger.keyedAll(),
      () => ledger.egressSnapshot(key, 'payment'), () => at(leap).rollover(key, 'move'), () => ledger.release(id),
      () => ledger.settle(key, 'release', parts(0n), { release: true }),
    ]) {
      assert.throws(action, damaged);
      assert.deepEqual(readFileSync(path), bytes);
      const stored = read();
      assert.deepEqual([stored.days[first], stored.reservations[0].priceOs, stored.keyedReservations[0].remaining.priceOs], ['28', '11', '17']);
    }
  });
}

test('the shared limit counts every ledger and requires valid days in each one', t => {
  const { root, path, at } = fixture(t), common = at(first);
  common.setUserLimit(100n);
  const wallet = (name: string) => join(root, name + '.purchase-budget');
  const buyer = (name: string) => new SpendLedger(wallet(name), 100n, () => new Date(first), root);
  const a = buyer('one'), b = buyer('two');
  const id = common.reserve(parts(10n), 'spend');
  a.reserveKeyed(key, parts(20n), 'purchase');
  b.reserveKeyed(other, parts(30n), 'purchase');
  b.checkPurchase(40n, 'purchase');
  assert.throws(() => a.checkPurchase(41n, 'purchase'), error => error instanceof SpendCapError && error.code === 'purchase_budget_cap_exceeded');
  const files = [path, join(wallet('one'), 'spend-ledger.json'), join(wallet('two'), 'spend-ledger.json')] as const;
  const bad = JSON.parse(readFileSync(files[1], 'utf8'));
  bad.days['2028-02-31'] = '9';
  writeFileSync(files[1], JSON.stringify(bad));
  const bytes = () => files.map(file => readFileSync(file)), before = bytes();
  for (const action of [() => b.checkPurchase(0n, 'purchase'), () => common.stillWithinLimits(id), () => common.reserve(parts(1n), 'spend')]) {
    assert.throws(action, damaged);
    assert.deepEqual(bytes(), before);
  }
});
