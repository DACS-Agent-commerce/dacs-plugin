import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reservationKey, SpendCapError, SpendLedger } from '../../src/spend.js';
import { harness, readLedgerFile, ADDR_B } from '../helpers.js';

const CAP = 39n;
const dayBefore = '2028-02-27', first = '2028-02-28', next = '2028-02-29', later = '2028-03-02';
const parts = (priceOs: bigint) => ({ priceOs, networkFeeOs: 0n, storageFeeOs: 0n });
const stage = reservationKey('purchase', 'payment'), other = reservationKey('other', 'payment');
const retryLater = 'purchase_budget_clock_behind_retry_later';

/** `folder` names the ledger's own folder. Only one named like a wallet's budget folder can share a daily limit. */
function fixture(t: TestContext, folder = '') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'spend-clock-back-'))), dir = join(root, folder);
  t.after(() => rmSync(root, { recursive: true, force: true }));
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

test('settling and releasing wait while the clock is behind the charged day', (t) => {
  const { at, stored, refuses, refusesDebits } = fixture(t);
  at(first).reserveKeyed(stage, parts(20n), 'pay');
  at(next).rollover(stage, 'move');
  const plain = at(next).reserve(parts(19n), 'spend');
  const settle = (day: string) => at(day).settle(stage, 'paid', parts(15n), { release: true });
  const release = (day: string) => at(day).release(plain, parts(4n));
  for (const day of [first, dayBefore]) {
    refuses(retryLater, () => settle(day));
    refuses(retryLater, () => release(day));
  }
  assert.deepEqual(stored().days, { [first]: '0', [next]: '39' });
  settle(next);
  release(later);
  assert.deepEqual(stored().days, { [first]: '0', [next]: '19' });
  refusesDebits(first);
});

test('a recorded settlement is answered with its record while the clock is behind the charged day', (t) => {
  const { at, path } = fixture(t);
  at(next).reserveKeyed(stage, parts(20n), 'pay');
  const settle = (day: string) => at(day).settle(stage, 'paid', parts(15n), { release: true });
  const record = settle(next), bytes = readFileSync(path, 'utf8');
  assert.deepEqual(settle(first), record);
  assert.equal(readFileSync(path, 'utf8'), bytes);
});

/** The format check of a reader that knows only version 1. It comes before anything else in the file is used. */
const versionOneReaderRefuses = (f: any): boolean =>
  f?.version !== 1 || typeof f.days !== 'object' || f.days === null || Array.isArray(f.days);

type At = (day: string) => SpendLedger;
/** The two ways a day closes. `first` is the closed day afterwards. */
const CLOSINGS: [string, (at: At) => void][] = [
  ['a stage moved off', (at) => { at(first).reserveKeyed(stage, parts(CAP), 'pay'); at(next).rollover(stage, 'move'); }],
  ['whose total was removed', (at) => { const open = at(first).reserve(parts(CAP), 'spend'); at(later).release(open, parts(CAP)); }],
];
for (const [name, close] of CLOSINGS) {
  test(`a ledger that records a day ${name} is written as version 2, which a reader of version 1 refuses`, (t) => {
    const { at, stored } = fixture(t);
    at(first).release(at(first).reserve(parts(1n), 'spend'));
    assert.equal(stored().version, 1);
    assert.equal(versionOneReaderRefuses(stored()), false);
    close(at);
    assert.equal(stored().version, 2);
    assert.equal(versionOneReaderRefuses(stored()), true);
  });

  test(`a version 1 ledger that holds a day ${name} keeps it closed and is written back as version 2`, (t) => {
    const { at, path, stored, refusesDebits } = fixture(t);
    close(at);
    const { days } = stored();
    writeFileSync(path, JSON.stringify({ ...stored(), version: 1 }));
    refusesDebits(first);
    at('2028-03-03').reserve(parts(1n), 'spend');
    assert.equal(stored().version, 2);
    assert.deepEqual(stored().days, { ...days, '2028-03-03': '1' });
    refusesDebits(first);
  });
}

test('a version 2 ledger stays version 2', (t) => {
  const { at, path, stored } = fixture(t);
  writeFileSync(path, JSON.stringify({ version: 2, days: {} }));
  at(first).release(at(first).reserve(parts(1n), 'spend'));
  assert.equal(stored().version, 2);
});

test('a ledger of any other version blocks writes', (t) => {
  const { at, path, refuses } = fixture(t);
  for (const version of [0, 3, '1', '2', null, undefined]) {
    writeFileSync(path, JSON.stringify({ version, days: {} }));
    refuses('purchase_budget_reconciliation_required', () => at(next).reserve(parts(1n), 'spend'));
  }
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

test('removing a day removes its send count and keeps another day', (t) => {
  const { at, stored } = fixture(t);
  at(first).release(at(first).reserve(parts(1n), 'spend'));
  at(later).reserve(parts(1n), 'spend');
  assert.deepEqual(stored().sends, { [later]: 1 });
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

test('a purchase that crosses midnight never charges a day whose total in both ledgers was not checked', (t) => {
  for (const readsBefore of [1, 2, 3, 4]) {
    const { dir, path } = fixture(t, 'wallet.purchase-budget'), onboarding = join(dir, 'onboarding');
    const server = new SpendLedger(onboarding, CAP, () => new Date(next));
    server.setUserLimit(CAP);
    server.reserve(parts(1n), 'spend');
    let reads = 0;
    const crossing = new SpendLedger(dir, CAP, () => new Date(reads++ < readsBefore ? first : next), onboarding);
    try {
      crossing.reserve(parts(CAP), 'purchase');
    } catch (error) {
      assert.ok(error instanceof SpendCapError && error.code === 'purchase_budget_cap_exceeded');
    }
    const days = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).days : {};
    assert.equal(days[next], undefined, `midnight after ${readsBefore} clock reads`);
  }
});

test('a purchase is refused after one repeat when the day keeps changing', (t) => {
  const { dir, path } = fixture(t, 'wallet.purchase-budget'), onboarding = join(dir, 'onboarding');
  new SpendLedger(onboarding, CAP, () => new Date(first)).setUserLimit(CAP);
  let day = Date.parse(first), checks = 0;
  const crossing = new SpendLedger(dir, CAP, () => new Date(day), onboarding);
  const checkPurchase = crossing.checkPurchase.bind(crossing);
  crossing.checkPurchase = (...args) => { checkPurchase(...args); checks++; day += 86_400_000; };
  assert.throws(() => crossing.reserve(parts(1n), 'purchase'), { code: 'purchase_reservation_day_changed' });
  assert.equal(checks, 2);
  assert.equal(existsSync(path), false);
});

const DEM = 1_000_000_000n;
const PAY = { to: ADDR_B, amount_dem: '1' }; // 1 DEM and a quoted fee of 2 DEM
const CHARGED = '2026-10-05', BEHIND = Date.parse('2026-10-04T23:59:58Z');
const heldRow = { day: CHARGED, priceOs: String(DEM), networkFeeOs: String(2n * DEM), storageFeeOs: '0' };

/** What the ledger file charges to the day of the payment, and its open reservations without their ids. */
function held(stateDir: string) {
  const { days, reservations = [] } = readLedgerFile(stateDir);
  return { days, open: reservations.map(({ id: _, ...row }) => row) };
}

for (const state of ['included', 'failed'] as const) {
  test(`a sent payment that is ${state} keeps its receipt and its whole charge when the clock steps back before the release`, async () => {
    const h = await harness();
    h.wallet.feeOs = DEM;
    const broadcast = h.wallet.broadcast.bind(h.wallet);
    h.wallet.broadcast = async (p) => {
      const sent = await broadcast(p);
      h.setNow(BEHIND);
      return { ...sent, state };
    };
    const prepared = await h.call('demos_tx_prepare', PAY);
    const submit = { prepared_id: prepared.json.prepared_id, confirmation_code: h.channel.last().code };
    const answer = await h.call('demos_tx_submit', submit);
    assert.equal(answer.isError, false, answer.text);
    assert.equal(answer.json.status, state);
    assert.equal(answer.json.receipt.chain.tx_hash, h.wallet.broadcasts[0]!.hash);
    assert.equal(answer.json.warning, "The transaction was sent and its receipt is below, but this computer's clock is behind the day it was charged to, "
      + 'so its spend-cap reservation was not closed: the whole reserved amount stays charged to that day until you clear it by hand (see SECURITY.md). '
      + 'Do not resubmit; prepare another write only once the clock is right again.');
    assert.deepEqual(held(h.config.stateDir), { days: { [CHARGED]: String(3n * DEM) }, open: [heldRow] });

    const again = await h.call('demos_tx_submit', submit);
    assert.match(again.text, /already-used prepared_id/);
    assert.equal(h.wallet.broadcasts.length, 1);

    // The same release works once the clock has caught up.
    h.setNow(Date.parse('2026-10-05T12:00:05Z'));
    const [open] = readLedgerFile(h.config.stateDir).reservations ?? [];
    h.ledger.release(open!.id, { priceOs: DEM, networkFeeOs: DEM });
    assert.deepEqual(held(h.config.stateDir), { days: { [CHARGED]: String(2n * DEM) }, open: [] });
  });
}

test('a payment refused before sending keeps its reason and its charge when the clock steps back', async () => {
  const h = await harness();
  h.wallet.preparePay = async () => {
    h.setNow(BEHIND);
    throw new Error('the node offered no fee');
  };
  const prepared = await h.call('demos_tx_prepare', PAY);
  const answer = await h.call('demos_tx_submit', { prepared_id: prepared.json.prepared_id, confirmation_code: h.channel.last().code });
  assert.equal(answer.isError, true);
  assert.match(answer.text, /^Error: the node offered no fee \(nothing was sent; its reserved amount stays charged: the clock reads 2026-10-04,/);
  assert.equal(h.wallet.broadcasts.length, 0);
  assert.deepEqual(held(h.config.stateDir), { days: { [CHARGED]: String(3n * DEM) }, open: [heldRow] });
});
