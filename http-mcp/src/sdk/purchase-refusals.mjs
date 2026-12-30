// Whether the client accepts a proven retired delivery for wallet release. Used only for buyer guidance.
export const canReleaseRetired = false;

// The fixed sentences for a purchase that is refused, ended or not proven, each with the buyer's next step.
const REFUSALS = Object.freeze({
  buyer_journal_tie_refused: 'Nothing was sent by this step. Do not pay again. Try again later.',
  'write-fee-cap': 'The fees, gas and storage of this purchase would pass its limit, or could not be read. Nothing was offered for signing by this step. Try again when the network fee is lower.',
  payment_recovery_uncertain: 'It is not known whether the payment was sent. Nothing was changed. Do not pay again. Check again later.',
});
// The way out of a lock whose request may have been signed: the request can only be recorded under its own account number. It is named
// only where a check of the purchase can read that proof.
const NUMBER_USED = canReleaseRetired
  ? 'If the request was never recorded, any other transaction from this wallet uses up the account number of that request. Once that happens, check'
  : 'If the request was never recorded, this version cannot free the wallet yet. Do not pay a fee to try to free it. Any other transaction from this wallet uses up the account number of that request. A check only records that the request can no longer be used and leaves the wallet locked. Check';
// The outcome of a purchase that keeps its wallet locked is unknown, so none of these sentences sends the buyer to another wallet.
// `provable`: a check of the purchase tries to prove that its request is spent, so another transaction is a way out too.
const reserved = provable => `The wallet stays reserved for this purchase at least until the order is found on the network${!provable ? '.'
  : canReleaseRetired ? ' or a check confirms that another transaction from this wallet used the same account number.'
  : '. A check can also confirm that another transaction from this wallet used the same account number, but this version cannot free the wallet from that yet.'}`;
const requestUnknown = (provable = false, unread = 'This status cannot tell you whether a wallet received this order request.') => `${unread} ${reserved(provable)}`;
const checkAgain = (chat = false) => (chat ? 'Check it again on its page.' : 'Check again later.');
const unreadableRecord = (id, provable) => `It cannot be read whether purchase ${id} reached the wallet, so this wallet stays locked. It is not known whether anything was signed or sent. Do not approve ${id}. ${requestUnknown(provable)} ${checkAgain()}`;
const RELEASES = Object.freeze({
  'may-have-been-sent': id => `Purchase ${id} may already have reached the wallet, so this wallet stays locked. Do not send it again. ${NUMBER_USED} that purchase again on its page.`,
  'stays-locked': id => `Purchase ${id} may already have reached the wallet, so this wallet stays locked. Do not send it again.`,
  'fetched-not-freed': id => `A wallet fetched the request of purchase ${id}. That request can no longer be recorded, but the wallet could not be freed from it now, so this wallet stays locked. Do not send it again. Asking again later may free it if the saved records and chain confirm that.`,
  'claim-not-freed': id => `The saved claim of purchase ${id} can no longer be recorded, but this version of the server cannot free the wallet from it yet, so this wallet stays locked.`,
  'record-unreadable': id => unreadableRecord(id),
  'cannot-be-proven': id => `It cannot be proven that purchase ${id} was never handed out. This wallet stays locked. The owner can still move the DEM with a wallet app.`,
  'held-by-another': id => `Purchase ${id} cannot be freed, because another open purchase also holds this wallet.`,
  'binding-changed': id => `This wallet stays locked for purchase ${id}. The saved plan needs its original verified connection. Repeating this check with the current settings cannot clear the plan. Nothing was paid for this purchase. Do not start a payment for it.`,
  'try-again': id => `Freeing the wallet from purchase ${id} was not started. Ask again shortly.`,
  uncertain: id => `It is not known whether the wallet was freed from purchase ${id}. Ask again; repeating is safe.`,
});
/** The states of a wallet release that a tool answer can hold. */
export const WALLET_RELEASE_STATES = Object.freeze(['free', ...Object.keys(RELEASES)]);
// The statuses with a payment that may have been sent. The client allows a cancel at the first and the last.
export const PAYMENT_OPEN_STATUSES = Object.freeze(['payment_handoff', 'broadcast_reported', 'payment_uncertain']);

/**
 * Returns the text of a purchase from before recovery rows were written by `prepare`. The page can offer No only when it shows the action.
 */
export const earlierVersionText = ({ held = false, canDecline = true } = {}) => `This purchase was started with an earlier version of this server. It is held. It cannot go on, and it cannot be cancelled from the chat.${held || !canDecline ? '' : ' While no wallet has fetched its request, you can end it with No on its page.'} The server does not know whether something was signed or paid for it. Do not pay again.`;
const restartProofText = ({ requestFetched = null, paymentHandedOut = null } = {}) => {
  const request = requestFetched === true ? 'A wallet fetched the Agreement request.'
    : requestFetched === false ? 'No wallet fetched the Agreement request.'
    : 'It is not known whether a wallet fetched the Agreement request.';
  const payment = paymentHandedOut === true ? 'The payment was handed out.'
    : paymentHandedOut === false ? 'No payment was handed out.'
    : 'It is not known whether a payment was handed out.';
  return `${request} ${payment}${requestFetched === null || paymentHandedOut === null ? ' It is not known whether anything was signed or sent.' : ''}`;
};
const NODE_CHANGED_LEAD = "This purchase is only read back, because the server's node or its settings were changed.";
export const CHAIN_UNPROVEN_TEXT = "The server's node did not prove its network, so nothing was checked. Do not pay again.";
/** The same beside a reading of the node, which another check gave. */
export const CHAIN_UNPROVEN_READ_TEXT = "The server's node did not prove its network at its last check. Do not pay again.";
/** The text of a purchase that is only read back because the server's node or its settings changed. */
export const NODE_CHANGED_TEXT = `${NODE_CHANGED_LEAD} Do not pay again.`;
/** Returns the text of a purchase held after a restart, stating what saved records prove and whether the server's node or its settings changed. */
export const restartHeldText = ({ requestFetched = null, paymentHandedOut = null, nodeChanged = false, canCancelPayment = false } = {}) => {
  const lead = !nodeChanged ? 'This purchase is on hold after a restart.'
    : canCancelPayment ? "This purchase is on hold because the server's node or its settings changed." : NODE_CHANGED_LEAD;
  const hint = canCancelPayment ? ' If the payment stopped before signing, you can ask to cancel this purchase.' : '';
  return `${lead} ${restartProofText({ requestFetched, paymentHandedOut })} Do not start or pay it a second time.${hint}`;
};
/** Returns the text of a cancel refused because the purchase is paused, stating what saved records prove. */
export const pausedCancelText = ({ requestFetched = null, paymentHandedOut = null } = {}) =>
  `this purchase is paused, so it was not cancelled; ${restartProofText({ requestFetched, paymentHandedOut })} The purchase page shows where it stands, and No there ends it only while that button is shown and no wallet has fetched the Agreement request`;

/** Describes a paused purchase from saved records. Only an active stop adds the reminder to check again when writes resume. */
export const suspendedPurchaseText = ({ requestFetched = null, paymentHandedOut = null, held = false, stopped = false } = {}) => {
  const request = requestFetched === true ? 'a wallet fetched its Agreement request'
    : requestFetched === false ? 'no wallet fetched its Agreement request'
    : 'it is not known whether a wallet fetched its Agreement request';
  const payment = paymentHandedOut === true ? 'and its payment was handed out'
    : paymentHandedOut === false ? 'and no payment was handed out'
    : 'and it is not known whether a payment was handed out';
  const action = requestFetched === false && paymentHandedOut === false && !held && !stopped
    ? 'open its page to continue or end it'
    : 'open its page to check where it stands and do not pay again';
  return `This purchase is paused and cannot go on by itself; ${request} ${payment}, so ${action}${stopped && !held ? '; this server has stopped purchase steps for now. When writes resume, check the purchase page again' : ''}.`;
};

/** Returns the fixed text of a purchase refusal code, or null for a code that keeps the client's message. */
export const purchaseRefusalText = code => (Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : null);

/** Returns the sentence of a wallet release, or null when there is none to tell: no release, or a wallet that is free. */
export const walletReleaseText = release => (release?.provable && release.state === 'record-unreadable' ? unreadableRecord(release.purchaseId, true)
  : release && RELEASES[release.state]?.(release.purchaseId)) ?? null;

/** Returns the result of an unproven network check or the status of an open payment. */
export function paymentStatusText({ status, outcome, held = false, operationId }) {
  if (outcome === 'payment_to_check') return `A payment was found for ${operationId ? 'purchase ' + operationId : 'this purchase'} and needs to be checked. Do not pay again.`;
  if (outcome === 'chain_unproven') return PAYMENT_OPEN_STATUSES.includes(status) ? `Payment status: unknown. ${CHAIN_UNPROVEN_TEXT}` : CHAIN_UNPROVEN_TEXT;
  if (outcome === 'verified' || !PAYMENT_OPEN_STATUSES.includes(status)) return null;
  return `Payment status: unknown. Do not pay again.${status === 'broadcast_reported' || held ? '' : ' You can ask to cancel; the cancel checks the wallet once more.'}`;
}

/** Returns the text of a cancel that leaves the payment open: the client's own sentence for a payment that it keeps held. */
export const paymentKeptText = id => `Not cancelled: nothing shows that this payment was never sent. ${id} is read back only (get_purchase_status, verify_deal); nothing is ever resent.`;

/** Describes an unknown outcome, naming the deadline only when it has passed and stating what the saved record shows. A recorded order has its own text. */
export const outcomeUnknownText = (id, elapsed = true, { request = 'unreadable', chat = false, provable = false } = {}) => {
  if (request === 'anchored') return `The order of this purchase is recorded on the network, but its payment was not approved in time. Do not pay for it. Keep your order number: ${id}. ${checkAgain(chat)}`;
  const detail = `${request === 'fetched' ? `A wallet fetched this order request. ${reserved(provable)}` : requestUnknown(provable)} ${checkAgain(chat)}`;
  return `${elapsed ? 'The time to approve this purchase is over. ' : ''}It is not known whether your wallet signed or sent something for it. Do not start or pay it a second time. Keep your order number: ${id}. ${detail}`;
};
export const RECORDED_PAYMENT_UNKNOWN_TEXT = 'It is not known whether your wallet signed or sent a payment for it. Do not start or pay it a second time.';

/** Returns the text of a purchase whose payment lane is unknown. */
export const paymentOutcomeUnknownText = (id) => `It is not known whether your wallet signed or sent this payment. The purchase stays held. Do not start or pay it a second time. Keep your order number: ${id}.`;

/** Describes a paid purchase with open delivery. Only a check on the purchase page can resume delivery. */
export const deliveryOpenText = (id, { place = 'on this page', held = false, stopped = false, paused = false, readOnly = false } = {}) => {
  const check = paused ? 'Deliveries are paused for this purchase. Use “Re-check DACS steps”' : 'Check again';
  const next = readOnly && paused ? 'Delivery is paused. This link can only read the saved status.'
    : held || stopped ? 'This server has paused deliveries.'
    : `${check} ${place} to read the delivery status. A check may resume delivery only while this server can still report your payment to the seller. If that access has ended, the seller must finish the delivery.`;
  return `Paid: one node shows your payment on the chain. The delivery is still open. Do not pay again. Keep your order number: ${id}. ${next}`;
};

/** Fixed sentence when a withdrawal follows the signature lease of an Agreement transaction, or when the relay's lane cannot be read. */
export const WITHDRAWN_SIGNED_CREATE_TEXT = 'The order record may still be written and cost its storage and network fees; no payment follows.';
/** The text when the saved record cannot tell what a withdrawn purchase's wallet did. It names no way to free the wallet, because none works without that record. */
export const WITHDRAWN_UNKNOWN_TEXT = 'It is not known whether your wallet signed or sent this request. Do not approve it again. If it was sent, the order record may still be written and cost its storage and network fees. This purchase cannot go on, and its wallet stays locked. Check it again later.';
/**
 * The text when a withdrawal follows a wallet's fetch of the Agreement request and no Agreement is recorded. `recordMayCome`: its order
 * record can still be found by a check. `provable`: a check can still prove the request spent.
 */
export const withdrawnFetchedText = ({ recordMayCome, provable = false }) => `This purchase cannot go on, and the wallet that fetched its request stays locked for it.${recordMayCome ? ' If its order record is on the chain, cancel the purchase in the chat and check it again: that frees the wallet.' : ''}${provable ? ` ${NUMBER_USED} this page again.` : ''}`;
/** The text when a withdrawal comes while no wallet fetched the saved Agreement request. It names only the steps that are open. */
export const withdrawnUnfetchedText = ({ pathHeld, held }) => `This purchase cannot go on. No wallet fetched its request.${pathHeld ? '' : held ? ' Say No on its page: that ends it.'
  : ' Say No on its page, or check the purchase again: that ends it, and its wallet can then be freed.'}`;

/** Returns the text of a purchase held after a restart whose order is recorded and the price was not paid. */
export const recordedOrderHeldText = ({ onPage = false } = {}) =>
  `This purchase is on hold after a restart. The order was recorded, and the price was not paid. ${onPage ? 'You can end this purchase here.' : 'You can end this purchase on its page or in ChatGPT.'}`;

/** Returns the text of a purchase ended after a restart whose order was recorded and the price was not paid. */
export const recordedOrderEndedText = (id) =>
  `Cancelled ${id}. The order was recorded, and the price was not paid. A new purchase can be prepared.`;

/** Returns what an attempt to end a purchase did (endAgreement's answer), or null when it changed nothing worth telling. */
export function purchaseEndedText({ state, page, retired = false, unused = false, missingClaim = false, provable = false, paymentSigned = false, recordedOrder = false }) {
  if (state === 'ended' && unused) return 'This purchase has ended. The wallet never signed the Agreement request and nothing was paid.';
  if (state === 'ended' && recordedOrder) return 'The order was recorded, and the price was not paid. This purchase has ended. A new purchase can be prepared.';
  // A wallet had the request, so this says what the chain shows and nothing about a signature.
  if (state === 'ended' && retired && missingClaim) return 'This purchase has ended and nothing was paid. Its saved claim can no longer be recorded: another transaction from that wallet used its account number.';
  if (state === 'ended' && retired) return 'This purchase has ended and nothing was paid. A wallet fetched its request, but it can no longer be recorded: another transaction from that wallet used its account number.';
  if (state === 'ended') return 'No transaction was signed and nothing was paid. This purchase has ended.';
  if (state === 'record-unreadable' && paymentSigned) return 'The wallet started signing the payment. Nothing was ended, and this wallet stays locked. Do not approve it again.';
  if (state === 'record-unreadable') return `It is not known whether your wallet signed or sent anything. Nothing was ended, and this wallet stays locked. Do not approve it. ${requestUnknown(provable, 'The saved record cannot show whether a wallet received this order request or a payment.')} ${checkAgain()}`;
  if (state !== 'already-started') return null;
  return page === 'start' ? 'The purchase already started. Nothing was ended. You can still say No on the Agreement page, as long as your wallet has not fetched the request.'
    : `The purchase already started: a wallet fetched the Agreement request and may have signed it. This wallet stays locked. Do not approve it again.${provable ? ` ${NUMBER_USED} this page again.` : ''}`;
}
