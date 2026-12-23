// The hold on the paid purchase path, and the one purchase mode this server runs.
//
// While the hold is set, every purchase action after `prepare`, payment relay grant
// issuance, and the routes that hand out a saved Agreement CREATE refuse with
// purchase_path_held, and signed phases of the native wallet relay refuse with
// 403 relay_access_denied (cause purchase_path_held). It is a constant: no
// setting, environment value, switch or createApp option opens it. `prepare` saves
// an unpaid purchase and asks no wallet and no seller, so it is not held. A purchase
// outside the Agreement mode is refused separately, with or without the hold.
import { OperationError } from '@kynesyslabs/dacs-client';

const PURCHASE_PATH_HELD = true;

/** The `protocol` a purchase must be prepared with. */
export const AGREEMENT_MODE = 'dacs-sr2-wallet-agreement';
/** The protocol profile saved in the terms of a purchase prepared in that mode. */
export const AGREEMENT_PROFILE = 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1';

/** Whether the paid purchase path is held. */
export const purchasePathHeld = () => PURCHASE_PATH_HELD;

/** Throws OperationError purchase_path_held while the paid purchase path is held, unless the purchase action `name` is prepare. */
export function assertPurchasePathOpen(name) {
  if (PURCHASE_PATH_HELD && name !== 'prepare') throw new OperationError('purchase_path_held', 'the paid purchase path is held, so this purchase action is refused');
}

/**
 * Throws OperationError agreement_mode_required unless the purchase action `name` is for an Agreement purchase: prepare
 * must name the Agreement mode as `args.protocol`, and every other action must name a saved purchase (`operation`)
 * whose terms have the Agreement profile. An absent or other value is refused, never replaced by a default.
 */
export function assertAgreementMode(name, { args, operation = null }) {
  if (name === 'prepare') {
    if (args?.protocol === AGREEMENT_MODE) return;
    throw new OperationError('agreement_mode_required', `a purchase must name protocol ${AGREEMENT_MODE}; nothing was prepared, signed or sent`);
  }
  if (operation?.terms?.protocol?.profile === AGREEMENT_PROFILE) return;
  throw new OperationError('agreement_mode_required', 'this purchase was not prepared in the Agreement mode, so this server refuses every action on it');
}
