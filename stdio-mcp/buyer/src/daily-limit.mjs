// The two wallet settings a purchase cannot start without. This only checks that they are set; the wallet's spend ledger does the counting.
import {markRefusalProof} from './seller-output.mjs';
const refusal = code => markRefusalProof(Object.assign(new Error(code), {code}), 'before-approval');

/**
 * Throws `purchase_limit_invalid` unless `dailyCapOs` is a bigint of zero or more, in the smallest unit, and `keystore_path_required`
 * without a keystore path. There is no default limit. Other wallet options, such as `stateDir` and `now`, may be passed along; they are not used.
 */
export function assertDailyLimit({keystorePath, dailyCapOs} = {}) {
  if (typeof dailyCapOs !== 'bigint' || dailyCapOs < 0n) throw refusal('purchase_limit_invalid');
  if (typeof keystorePath !== 'string' || !keystorePath) throw refusal('keystore_path_required');
}
