import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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
