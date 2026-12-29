// What the answers say about a Start that has not finished or that ended with nothing sent, word for word.

/** The sentence about an amount that stays reserved. */
const KEPT = 'The reserved amount still counts toward the daily limit of the day it is counted for.';
/** The sentence with the saved end of a purchase, given in milliseconds. */
export const freeFrom = end => `From ${new Date(end).toISOString()} (UTC) on, it does not block a new purchase.`;
/** The message of a Start whose order record was never claimed, while its amounts stay reserved. */
export const unclaimedText = end => `This purchase has not finished its start. Nothing was paid. ${freeFrom(end)} ${KEPT}`;
/** The message of a Start whose order record may have been sent, or is recorded. It names no time. */
export const CLAIMED_TEXT = `This purchase has not finished its start. The seller was not paid. ${KEPT}`;
const UNKNOWN_DISPATCH = 'It is not known whether its order record was sent to the network. If its dacs_buy call is still running, wait for it. If the purchase is still open after that, restart this server and call dacs_buy with its purchase ID. If the answer stays unknown, the wallet stays blocked.';
export const OPEN_CLAIM_TEXT = CLAIMED_TEXT.replace(KEPT, UNKNOWN_DISPATCH + ' ' + KEPT);
export const unknownDispatchText = id => 'Purchase ' + id + ' has ended. The seller was not paid. ' + UNKNOWN_DISPATCH + ' You can buy with another wallet.';
/** The whole answer to an order for a new purchase while the Start `id` is open. */
export const blockedBy = (id, end, { isReserved = true } = {}) => ({ code: 'purchase_in_progress',
  message: `Purchase ${id} has not finished its start, so no other purchase can start yet. Nothing was paid for it. ${freeFrom(end)}${isReserved ? ` ${KEPT}` : ''}`, blockingPurchaseId: id });
/** The message of a purchase that ended, whose amounts were freed on the proof that its order record was never sent. */
export const unsentText = id => `Purchase ${id} has ended. Its order record was not sent to the network. The seller was not paid.`;
/** The message of a purchase that ended without that proof. */
export const unknownText = id => `Purchase ${id} has ended. The seller was not paid. This computer cannot tell whether the order was recorded.`;
/** What no answer says while an amount stays reserved. */
export const FREED = /\b(freed|released)\b|available again|free again|no longer counts?/i;
