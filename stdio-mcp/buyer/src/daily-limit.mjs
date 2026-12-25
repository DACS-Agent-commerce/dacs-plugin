// The daily-limit check in front of the purchase factory: validates the cap, keystore path and state folder,
// previews every counted spend ledger without taking a lock or writing, and refuses an effective zero limit.
import {realpathSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {SpendLedger} from '../dist/spend.js';
import {limitRefusal} from './outcomes.mjs';
import {markRefusalProof} from './seller-output.mjs';

const LIMIT_REFUSALS = new WeakSet();
const refusal = (code, cause) => { const error = markRefusalProof(Object.assign(new Error(code, cause && {cause}), {code}), 'before-approval'); LIMIT_REFUSALS.add(error); return error; };
/** Whether `assertDailyLimit` itself made this error. Another refusal with the same code is not one of them. */
export const isLimitRefusal = error => LIMIT_REFUSALS.has(error);

/**
 * Throws `purchase_limit_invalid` unless `dailyCapOs` is a non-negative bigint, `stateDir` is an absolute path, and every counted
 * spend ledger is readable and well formed; `keystore_path_required` without a keystore path; `keystore_address_unavailable` (with the
 * system error as `cause`) when `keystorePath` cannot be resolved; `purchase_limit_missing` without an onboarding limit file and
 * `purchase_limit_damaged` for one that cannot be read or used; `purchase_budget_cap_exceeded` when the limit is exceeded or effectively
 * zero. Preserves other typed ledger holds. Takes no lock and creates no file or folder.
 */
export function assertDailyLimit({stateDir, keystorePath, dailyCapOs} = {}, now = () => new Date()) {
  if (typeof dailyCapOs !== 'bigint' || dailyCapOs < 0n) throw refusal('purchase_limit_invalid');
  if (typeof keystorePath !== 'string' || !keystorePath) throw refusal('keystore_path_required');
  if (typeof stateDir !== 'string' || !isAbsolute(stateDir)) throw refusal('purchase_limit_invalid');
  let realKeystorePath;
  try {
    realKeystorePath = realpathSync(keystorePath);
  } catch (cause) {
    throw refusal('keystore_address_unavailable', cause);
  }
  const buyerDir = `${realKeystorePath}.purchase-budget`;
  const buyerLedger = new SpendLedger(buyerDir, dailyCapOs, now, stateDir);
  try {
    buyerLedger.checkPurchase(0n, 'purchase');
  } catch (error) {
    if (error?.code === 'purchase_budget_reconciliation_required' && error?.step === 'spend-ledger') {
      throw refusal('purchase_limit_invalid', error);
    }
    if (typeof error?.code === 'string' && error.code) throw refusal(limitRefusal(error), error);
    throw error;
  }
  if (buyerLedger.capOs === 0n || new SpendLedger(stateDir, dailyCapOs, now).capOs === 0n) throw refusal('purchase_budget_cap_exceeded');
}
