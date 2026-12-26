/**
 * Non-numeric or negative DEMOS_DAILY_CAP_DEM values allow the server to start
 * for reads while refusing every spend path with purchase_limit_invalid and
 * never substituting a default cap.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config.js';
import { SpendLedger } from '../../src/spend.js';
import { harness, ADDR_B } from '../helpers.js';

const BAD_VALUES = ['abc', '-1', '1,5'];

for (const bad of BAD_VALUES) {
  test(`DEMOS_DAILY_CAP_DEM="${bad}" starts the server, keeps reads working, and refuses every spend`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'bad-cap-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cfg = loadConfig({ DEMOS_DAILY_CAP_DEM: bad, DEMOS_STATE_DIR: dir });
    assert.equal(cfg.dailyCapOs, null);
    assert.equal(cfg.purchaseDailyCapOs, undefined);

    const h = await harness({ DEMOS_DAILY_CAP_DEM: bad });
    t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
    const info = await h.call('demos_network_info');
    assert.equal(info.isError, false, info.text);
    assert.match(String(info.json.safety.daily_cap_dem), /invalid/);
    assert.match(String(info.json.safety.daily_cap_remaining_dem), /purchase_limit_invalid/);

    const pay = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
    assert.equal(pay.isError, true);
    assert.match(pay.text, /purchase_limit_invalid/);

    const att = await h.call('demos_identity_attest_prepare', { kind: 'domain', proof: 'example.com' });
    assert.equal(att.isError, true);
    assert.match(att.text, /purchase_limit_invalid/);

    assert.equal(h.wallet.prepares, 0);
    assert.throws(() => h.ledger.capOs, { code: 'purchase_limit_invalid' });
    assert.throws(() => h.ledger.configuredCapOs, { code: 'purchase_limit_invalid' });
    assert.throws(() => h.ledger.check(1n, 'test'), { code: 'purchase_limit_invalid' });
    assert.throws(() => h.ledger.reserve({ priceOs: 1n, networkFeeOs: 0n, storageFeeOs: 0n }, 'test'), { code: 'purchase_limit_invalid' });
    const purchaseLedger = new SpendLedger(join(dir, 'wallet.keystore.purchase-budget'), null, () => new Date(), dir);
    assert.throws(() => purchaseLedger.checkPurchase(0n, 'purchase'), { code: 'purchase_limit_invalid' });
  });
}
