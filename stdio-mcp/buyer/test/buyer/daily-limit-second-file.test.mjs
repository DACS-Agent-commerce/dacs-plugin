import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SpendLedger } from '../../dist/spend.js';
import { assertDailyLimit, isLimitRefusal } from '../../src/daily-limit.mjs';

const DEM = 1_000_000_000n;
const NOW = () => new Date('2026-10-05T12:00:00.000Z');
const VALID_LIMIT = JSON.stringify({ version: 1, dailyCapOs: String(100n * DEM), setAt: '2026-10-05T00:00:00.000Z' }) + '\n';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'daily-limit-second-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(join(stateDir, 'limits.json'), VALID_LIMIT, { mode: 0o600 });
  const keystorePath = join(root, 'wallet.keystore.json');
  writeFileSync(keystorePath, JSON.stringify({ version: 1 }), { mode: 0o600 });
  const buyerDir = `${keystorePath}.purchase-budget`;
  mkdirSync(buyerDir, { mode: 0o700 });
  return { root, stateDir, keystorePath, buyerDir, buyerLimit: join(buyerDir, 'limits.json') };
}

function debitErrorCode({ stateDir, buyerDir }) {
  const ledger = new SpendLedger(buyerDir, 100n * DEM, NOW, stateDir);
  try {
    ledger.reserveKeyed(JSON.stringify(['pur_probe', 'payment']), { priceOs: 1n, networkFeeOs: 0n, storageFeeOs: 0n }, 'purchase');
    return null;
  } catch (error) {
    return error?.code ?? null;
  }
}

test('a second limit file beside the wallet with zero or unusable content is refused at startup with the debit code', (t) => {
  const cases = [
    ['dailyCapOs zero', ({ buyerLimit }) => writeFileSync(buyerLimit, JSON.stringify({ version: 1, dailyCapOs: '0', setAt: '2026-10-05T00:00:00.000Z' }), { mode: 0o600 })],
    ['malformed json', ({ buyerLimit }) => writeFileSync(buyerLimit, '{broken', { mode: 0o600 })],
    ['dangling symlink', ({ root, buyerLimit }) => symlinkSync(join(root, 'missing-target'), buyerLimit)],
    ['directory', ({ buyerLimit }) => mkdirSync(buyerLimit, { mode: 0o700 })],
  ];
  if (process.getuid?.() !== 0) {
    cases.push([
      'unreadable file',
      ({ buyerLimit }) => {
        writeFileSync(buyerLimit, VALID_LIMIT, { mode: 0o600 });
        chmodSync(buyerLimit, 0o000);
        t.after(() => { try { chmodSync(buyerLimit, 0o600); } catch {} });
      },
    ]);
  }

  for (const [name, install] of cases) {
    const h = setup(t);
    install(h);
    const debitCode = debitErrorCode(h);
    assert.equal(debitCode, 'purchase_budget_cap_exceeded', name);
    assert.equal(existsSync(join(h.buyerDir, 'spend-ledger.json')), false, name);

    assert.throws(
      () => assertDailyLimit({ stateDir: h.stateDir, keystorePath: h.keystorePath, dailyCapOs: 100n * DEM }, NOW),
      (error) => {
        assert.equal(error.code, debitCode, name);
        assert.equal(error.message, debitCode, name);
        assert.equal(isLimitRefusal(error), true, name);
        return true;
      },
      name,
    );
    assert.equal(existsSync(join(h.buyerDir, 'spend-ledger.json')), false, name);
  }
});

test('controls: absent or valid non-zero second limit file passes startup check, and damaged spend ledger keeps priority', (t) => {
  const absent = setup(t);
  assert.equal(assertDailyLimit({ stateDir: absent.stateDir, keystorePath: absent.keystorePath, dailyCapOs: 100n * DEM }, NOW), undefined);

  const nonZero = setup(t);
  writeFileSync(nonZero.buyerLimit, JSON.stringify({ version: 1, dailyCapOs: String(5n * DEM), setAt: '2026-10-05T00:00:00.000Z' }), { mode: 0o600 });
  assert.equal(assertDailyLimit({ stateDir: nonZero.stateDir, keystorePath: nonZero.keystorePath, dailyCapOs: 100n * DEM }, NOW), undefined);
  assert.equal(debitErrorCode(nonZero), null);

  const damagedLedger = setup(t);
  writeFileSync(damagedLedger.buyerLimit, JSON.stringify({ version: 1, dailyCapOs: '0', setAt: '2026-10-05T00:00:00.000Z' }), { mode: 0o600 });
  writeFileSync(join(damagedLedger.buyerDir, 'spend-ledger.json'), '{corrupt', { mode: 0o600 });
  assert.throws(
    () => assertDailyLimit({ stateDir: damagedLedger.stateDir, keystorePath: damagedLedger.keystorePath, dailyCapOs: 100n * DEM }, NOW),
    (error) => error.code === 'purchase_limit_invalid' && isLimitRefusal(error),
  );
});
