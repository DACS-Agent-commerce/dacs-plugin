// The one purchase mode this server runs. A purchase outside the Agreement mode is refused.
import { OperationError } from '@kynesyslabs/dacs-client';

/** The `protocol` a purchase must be prepared with. */
export const AGREEMENT_MODE = 'dacs-sr2-wallet-agreement';
/** The protocol profile saved in the terms of a purchase prepared in that mode. */
export const AGREEMENT_PROFILE = 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1';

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
