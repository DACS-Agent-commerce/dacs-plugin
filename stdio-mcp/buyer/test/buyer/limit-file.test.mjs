import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {SpendLedger} from '../../dist/spend.js';
import {assertDailyLimit, isLimitRefusal} from '../../src/daily-limit.mjs';
import {limitRefusal} from '../../src/outcomes.mjs';

function limits(t) {
  const root = mkdtempSync(join(tmpdir(), 'daily-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const stateDir = join(root, 'state'), keystorePath = join(root, 'key'), dailyCapOs = 10n;
  writeFileSync(keystorePath, '{}', {mode: 0o600});
  const other = new SpendLedger(stateDir, dailyCapOs), buyer = new SpendLedger(keystorePath + '.purchase-budget', dailyCapOs, undefined, stateDir);
  const check = () => assertDailyLimit({stateDir, keystorePath, dailyCapOs});
  function refused(limitCode) {
    assert.throws(check, error => isLimitRefusal(error) && error.code === limitCode);
    assert.throws(() => buyer.checkPurchase(0n, 'purchase'), {code: 'purchase_budget_cap_exceeded', limitCode});
  }
  return {stateDir, target: join(root, 'target'), other, check, refused};
}

test('absent and damaged daily limits have distinct file codes on the budget refusal', t => {
  const {stateDir, other, refused} = limits(t);
  refused('purchase_limit_missing');
  assert.equal(other.userLimitOs(), null);
  mkdirSync(stateDir, {mode: 0o700});
  writeFileSync(join(stateDir, 'limits.json'), '{');
  refused('purchase_limit_damaged');
  assert.equal(other.userLimitOs(), 0n);
  assert.throws(() => other.setUserLimit(1n), {limitCode: 'purchase_limit_damaged'});
});

test('a state folder link distinguishes an unavailable target from an absent or saved limit', t => {
  const {stateDir, target, other, check, refused} = limits(t);
  symlinkSync(target, stateDir, 'dir');
  refused('purchase_limit_damaged');
  assert.equal(other.capOs, 0n);
  mkdirSync(target, {mode: 0o700});
  refused('purchase_limit_missing');
  other.setUserLimit(3n);
  check();
  assert.equal(other.capOs, 3n);
  other.setUserLimit(0n);
  assert.throws(check, {code: 'purchase_budget_cap_exceeded'});
});

test('the daily limit refusal uses the ledger code independently of the wording', () => {
  const code = 'purchase_budget_cap_exceeded', message = 'limit does not exist; purchases are blocked';
  for (const limitCode of ['purchase_limit_missing', 'purchase_limit_damaged']) {
    assert.equal(limitRefusal({code, limitCode, message: 'daily limit'}), limitCode);
    assert.equal(limitRefusal({code, limitCode, message}), limitCode);
    assert.equal(limitRefusal({code, limitCode, answerClass: 'definite'}), 'buyer_operation_refused');
  }
  assert.equal(limitRefusal({code, message}), code);
  assert.equal(limitRefusal({code, limitCode: 'other', message}), code);
  assert.equal(limitRefusal({code: 'writes_stopped', limitCode: 'purchase_limit_missing'}), 'writes_stopped');
});
