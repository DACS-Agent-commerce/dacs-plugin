import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {OUTWARD_REFUSALS, toToolError} from '../../src/seller-output.mjs';
import {SpendLedger, reservationKey} from '../../../dist/spend.js';

const before = '2026-12-31', after = '2027-01-01', dem = 1_000_000_000n;
const parts = priceOs => ({priceOs, networkFeeOs: 0n, storageFeeOs: 0n});
const key = id => reservationKey(String(id), 'payment');

function budget(t, configured = 5_000n) {
  const dir = mkdtempSync(join(tmpdir(), 'daily-purchases-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  let time = Date.parse(before + 'T23:59:59.999Z');
  const open = () => new SpendLedger(dir, configured * dem, () => new Date(time));
  const file = () => readFileSync(join(dir, 'spend-ledger.json'), 'utf8');
  function unchanged(action) {
    const saved = file();
    action();
    assert.equal(file(), saved);
  }
  const reserve = (id, amount = 1n) => open().reserveKeyed(key(id), parts(amount), 'purchase');
  return {
    open, reserve, unchanged, midnight() { time++; },
    days: () => JSON.parse(file()).days,
    fill(n) { for (let id = 1; id <= n; id++) reserve(id); },
    full(action) {
      unchanged(() => assert.throws(action, {code: 'purchase_budget_cap_exceeded'}));
    },
  };
}

test('The daily limits stay the same after the year ends.', t => {
  for (const day of [before, after]) {
    const counted = budget(t);
    if (day === after) counted.midnight();
    counted.fill(39);
    assert.equal(counted.reserve(40).day, day);
    counted.unchanged(() => counted.reserve(40));
    counted.full(() => counted.reserve(41));
    assert.equal(counted.open().spentToday(), 40n);
    for (const cap of [10n, 4_000n, 5_000n]) {
      const effective = (cap > 4_000n ? 4_000n : cap) * dem;
      for (const extra of [0n, 1n]) {
        const w = budget(t, cap);
        if (day === after) w.midnight();
        w.reserve('first', effective - dem + extra);
        if (extra) w.full(() => w.reserve('last', dem));
        else {
          assert.equal(w.reserve('last', dem).day, day);
          w.unchanged(() => w.reserve('last', dem));
        }
        assert.equal(w.open().spentToday(), extra ? effective - dem + extra : effective);
      }
    }
  }
});

test('Each purchase counts once when the year ends.', t => {
  const w = budget(t);
  w.fill(40);
  w.full(() => w.reserve(41));
  const request = w.open();
  w.midnight();
  assert.equal(request.reserveKeyed(key(41), parts(9n), 'purchase').day, after);
  assert.deepEqual(w.days(), {[before]: '40', [after]: '9'});
  const release = () => w.open().settle(key(1), 'confirmed', parts(0n), {release: true});
  release();
  w.unchanged(release);
  assert.deepEqual(w.days(), {[before]: '39', [after]: '9'});
  assert.equal(w.open().spentToday(), 9n);
  for (let id = 42; id <= 80; id++) w.reserve(id);
  w.full(() => w.reserve(81));
  assert.deepEqual(w.days(), {[before]: '39', [after]: '48'});
});

test('An open reservation moved to the new day counts there once.', t => {
  for (const count of [39, 40]) {
    const w = budget(t);
    const anchor = reservationKey('open', 'anchor');
    w.open().reserveKeyed(anchor, {...parts(0n), storageFeeOs: 2n}, 'purchase');
    w.reserve('open', 3n);
    w.midnight();
    w.fill(count);
    for (const stage of [anchor, key('open')]) {
      const move = () => w.open().rollover(stage, 'move');
      if (count === 40) w.full(move);
      else {
        const moved = move();
        assert.equal(moved.day, after);
        w.unchanged(() => assert.deepEqual(move(), moved));
      }
    }
    w.full(() => w.reserve('next'));
    const expected = count === 39 ? 44n : 40n;
    assert.equal(w.open().spentToday(), expected);
    assert.deepEqual(w.days(), {[before]: count === 39 ? '0' : '5', [after]: String(expected)});
  }
});

const fixture = readFileSync(new URL('./fixtures/refusal-codes.json', import.meta.url), 'utf8');
const limitCode = code => /limit|cap|ceiling|exceed/.test(code);
const internal = JSON.parse(fixture).hidden.flatMap(group => group.codes).filter(limitCode);

test('Internal limit refusals give the buyer a fixed reply', t => {
  t.mock.method(process.stderr, 'write', () => true);
  for (const code of internal) {
    const reply = toToolError('dacs_buy', {code});
    assert.equal(reply.isError, true, code);
    assert.deepEqual(reply.structuredContent, {code: 'buyer_operation_refused'}, code);
  }
});

test('Each purchase limit and wallet lock has a named check', () => {
  const cases = [
    ['daily amount and count', 'plugin-limits', ['The daily limits stay the same after the year ends.', 'Each purchase counts once when the year ends.', 'An open reservation moved to the new day counts there once.'], ['purchase_budget_cap_exceeded']],
    ['saved limit', 'approval', 'a missing, damaged or used-up daily limit refuses before the first page', ['purchase_limit_missing', 'purchase_limit_damaged']],
    ['explicit limit', 'plugin-settings', 'Only both modes select the buyer and only an explicit daily limit travels with its password settings', ['purchase_limit_invalid']],
    ['charge cap', 'purchase-gates', 'storage and two fees together may reach the limit and may not pass it', ['purchase_charge_cap']],
    ['one write', 'fee-ceilings', 'the whole limit is the reserved network fee of each write, and reading a limit changes no reservation', ['write-fee-cap']],
    ['fee format', 'budget', 'the fee modules follow the installed ceiling: a changed value changes both network fees, and a malformed, zero or missing value is refused', ['fee_ceiling_invalid']],
    ['fee source', 'purchase-service', 'Pay reads the current fee from its own service', ['fee_ceiling_required']],
    ['price', 'listing', 'discovery and planning share price, pipeline and deadline support limits', ['price_exceeds_limit']],
    ['approval rounds', 'approval-records', 'new renewal round replaces the old round atomically', ['approval_round_limit']],
    ['journal size', 'wallet-journal', 'the largest journal records reopen whole and an extra byte leaves them unchanged', ['journal-capacity']],
    ['open order', 'start-endings', 'an order for a new purchase names the open Start in words that only this server can give', ['unpaid_purchase_account_limit']],
    ['one purchase', 'purchase-gates', 'a paid write that may have left blocks every new purchase until the chain has answered', ['purchase_wallet_blocked']],
    ['wallet lock', 'buyer-adapter', 'one purchase with an unknown outcome blocks every new purchase on the wallet, also after a restart and from another process', ['purchase_wallet_locked_reconcile_before_retry']],
    ['internal replies', 'plugin-limits', 'Internal limit refusals give the buyer a fixed reply', [
      'buyer_mandate_cap_invalid', 'fee_ceiling_above_session', 'fee_ceiling_refused', 'paid-write-limit-unsupported',
      'purchase_start_limit', 'receipt_fee_ceilings_invalid', 'reopen_capability_invalid', 'seller_rate_limited',
      'seller_request_limit', 'unpaid_purchase_wallet_limit',
    ]],
  ];
  const inventory = new Set(Object.keys(OUTWARD_REFUSALS));
  for (const [, code] of fixture.matchAll(/"([a-z][a-z0-9_-]*)"/g)) inventory.add(code);
  const src = new URL('../../src/', import.meta.url);
  for (const file of readdirSync(src, {recursive: true}).filter(name => name.endsWith('.mjs'))) {
    const text = readFileSync(new URL(file, src), 'utf8');
    for (const [, code] of text.matchAll(/['"]([a-z][a-z0-9]*(?:[_-][a-z0-9]+)+)['"]/g)) inventory.add(code);
  }
  const required = code => limitCode(code) || /^purchase_wallet_(blocked|locked)/.test(code);
  for (const code of Object.keys(OUTWARD_REFUSALS).filter(required)) {
    assert.equal(toToolError('dacs_buy', {code}).structuredContent.code, code);
  }
  function verify(rows, available) {
    const codes = new Set();
    for (const [limit, file, titles, refusals] of rows) {
      const source = readFileSync(new URL('./' + file + '.test.mjs', import.meta.url), 'utf8');
      for (const title of [titles].flat()) {
        assert.ok(source.split('\n').some(line => line.startsWith("test('" + title + "',")), limit);
      }
      for (const code of refusals) codes.add(code);
    }
    assert.deepEqual(codes, new Set([...available].filter(required)));
  }
  verify(cases, inventory);
  for (const row of cases) assert.throws(() => verify(cases.filter(item => item !== row), inventory), assert.AssertionError);
  for (const code of ['purchase_limit_other', 'purchase_fee_limit', 'new_cap', 'step-ceiling', 'amount_exceeded']) {
    assert.throws(() => verify(cases, [...inventory, code]), assert.AssertionError, code);
  }
  const renamed = structuredClone(cases);
  renamed[0][2] = 'another title';
  assert.throws(() => verify(renamed, inventory), assert.AssertionError);
});
