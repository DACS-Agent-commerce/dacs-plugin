// One public answer for a testnet-tp1 payment or Agreement CREATE that did not finish: its state comes from the lane's
// saved record kinds, and its code from a fixed list. No text from the node, the relay or the server is shown.
import { neverLeftWallet } from '../payment-notes.mjs';
import { EffectBoundaryRefusal } from './wallet-fence.mjs';
import { Tp1PinError } from './tp1-pin.mjs';

/** A wallet refusal with a fixed code; `data` holds the public fields of a transaction that may have been sent. */
export class EmbeddedWalletError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
/** The codes of the wallet's own refusal classes. */
export const TYPED_REFUSAL = /^(writes_stopped|stop_check_[a-z]+|wallet_auth_clock|signed_relay_recovery_unavailable|journal_envelope_too_large|journal_locked|evidence_conflict|agreement_too_large|tp1_[a-z0-9_]{1,48}|eb_[a-z0-9_]{1,48})$/;
/** Codes shown as the wallet's own; a code read from a relay answer is shown only when it is in RELAY_REFUSAL. */
export const WALLET_REFUSAL = new Set(['user_rejected', 'locked', 'busy', 'held_for_review', 'invalid_params', 'not_configured', 'unsupported', 'unsupported_node_fee', 'fee_limit_exceeded', 'identity_mismatch', 'wrong_wallet', 'stale_plan', 'payload_mismatch', 'approval_consumed', 'journal_error', 'transaction_preimage_refused', 'sdk_error', 'upstream_unavailable']);
/** Codes the operator's relay may answer. */
export const RELAY_REFUSAL = new Set(['payment_cancelled', 'network_binding_required', 'network_binding_unavailable', 'purchase_path_held', 'relay_access_denied', 'wrong_origin', 'wallet_auth_stale', 'wallet_auth_replayed', 'wallet_auth_busy', 'profile_not_admitted', 'transfer_mismatch', 'transfer_unreadable', 'fee_view_mismatch']);
/** Codes the relay answers to a bind before it admits it, so nothing was signed or paid in that step. */
const BIND_REFUSAL = new Set(['relay_busy', 'journal_capacity', 'signed_relay_payment_window_ended']);
/** A code read from a saved record is shown only when it is here: the wallet's stop codes and both lists above. Any other gives no `cause`. */
export const SAVED_CAUSES = new Set(['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout', 'wallet_auth_clock', 'journal_envelope_too_large', 'agreement_too_large', ...WALLET_REFUSAL, ...RELAY_REFUSAL]);
const CONFIRM_FAILURES = new Set(['confirm_rejected', 'confirm_unknown']);
const HASH = /^[0-9a-f]{64}$/;
const MESSAGES = { eb_persist_failed: 'The wallet could not save its record of this payment, so it sent nothing.',
  fee_limit_exceeded: "The network's fees for this step are above the limit you approved for it. Nothing was signed or sent. Cancel this purchase in ChatGPT.",
  agreement_too_large: 'This Agreement is too large to send. Nothing was signed or sent.',
  tp1_earlier_order_pending: "This purchase can't go on because of an earlier order from this wallet. Nothing was signed or sent. You can start a new purchase when that earlier order is finished.",
  journal_envelope_too_large: 'The wallet has no room to save this order. Nothing was signed or sent.',
  relay_busy: "This server's connection to the network was in use. Nothing was signed or paid in this step. Cancel this purchase in ChatGPT.",
  journal_capacity: 'This server has no room to record this step. Nothing was signed or paid in this step. Cancel this purchase in ChatGPT.',
  signed_relay_payment_window_ended: 'The time for this payment is over. Nothing was signed or paid in this step. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy.' };
const AGREEMENT_BIND_MESSAGES = {
  relay_busy: "This server's connection to the network was in use. Nothing was signed or paid in this step. Check the purchase page again.",
  journal_capacity: 'This server has no room to record this step. Nothing was signed or paid in this step. Check the purchase page again.',
};
const NOT_STARTED = 'The wallet could not save this step. Nothing was signed or sent. End this purchase to use the wallet again.';
// A lane whose signing started and whose signed bytes were not saved: never sent, and never signed again.
const USED_UP = {
  pay: 'This payment was not sent and will not be sent again. This purchase can\'t go on. The wallet stays held.',
  create: 'This Agreement was not sent and will not be sent again, and nothing was paid. This purchase can\'t go on. The wallet stays held.',
};
function refusalMessage(code, kinds, lane) {
  if (code === 'eb_lease_unknown' && kinds.length === 1 && kinds[0] === 'signing-started') {
    return "The wallet could not save this step. Nothing was signed or sent. This purchase can't go on. The wallet stays held.";
  }
  if (code === 'agreement_too_large') return MESSAGES.agreement_too_large;
  if (kinds.includes('signing-started') && !kinds.includes('signed')) return USED_UP[/^\["create"/.test(lane) ? 'create' : 'pay'];
  if (code === 'eb_persist_failed' && kinds.length === 0) return NOT_STARTED;
  if (BIND_REFUSAL.has(code) && /^\["create"/.test(lane)) {
    return Object.hasOwn(AGREEMENT_BIND_MESSAGES, code) ? AGREEMENT_BIND_MESSAGES[code] : 'The wallet refused this request. Nothing was sent.';
  }
  return MESSAGES[code] ?? 'The wallet refused this request. Nothing was sent.';
}
/** Whether a value is an object and not an array or null. */
export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const codeOf = (error) => { try { return typeof error?.code === 'string' ? error.code : null; } catch { return null; } };
/** The code of a refusal the wallet may show, or null. `atBind` marks a relay answer to the bind. */
export function knownRefusal(error) {
  const code = codeOf(error);
  if (code === null) return null;
  if (error.fromRelay === true || RELAY_REFUSAL.has(code)) return RELAY_REFUSAL.has(code) || (error.fromRelay === true && error.atBind === true && BIND_REFUSAL.has(code)) ? code : null;
  if (WALLET_REFUSAL.has(code)) return code;
  return TYPED_REFUSAL.test(code) && [EffectBoundaryRefusal, Tp1PinError, EmbeddedWalletError].some((own) => error instanceof own) ? code : null;
}
/** Classifies a confirmation answer or the error the runtime's confirm threw. */
export function confirmationClass(validityOrError) {
  if (validityOrError instanceof Error) {
    try { return /^\[Confirm\]/.test(String(validityOrError.message)) ? 'rejected' : 'unknown'; } catch { return 'unknown'; }
  }
  const data = validityOrError?.result === 200 && isObject(validityOrError.response) ? validityOrError.response.data : undefined;
  if (!isObject(data)) return 'unknown';
  if (data.valid === false) return 'rejected';
  const hash = data.valid === true && isObject(data.transaction) ? data.transaction.hash : undefined;
  return typeof hash === 'string' && HASH.test(hash.toLowerCase().replace(/^0x/, '')) ? 'valid' : 'unknown';
}
const reportsFailure = (part) => isObject(part) && (Object.hasOwn(part, 'error') || part.success === false || part.published === false);
/**
 * Whether a broadcast answer is the node's acceptance of the transaction sent with `hash`: it names that hash, in
 * `response` or beside the mempool disposition in `extra`, names no other one, carries no other disposition and reports
 * no failure.
 */
export function broadcastTaken(answer, hash) {
  const { result, response, extra } = answer ?? {};
  if (result !== 200 || [answer, response, extra].some(reportsFailure)) return false;
  if (extra?.disposition !== undefined && extra.disposition !== 'mempool') return false;
  const named = [response?.hash, response?.txHash, extra?.hash, extra?.txHash].filter((value) => value !== undefined);
  const fromExtra = extra?.hash !== undefined || extra?.txHash !== undefined;
  return named.length > 0 && named.every((value) => value === hash) && (!fromExtra || extra.disposition === 'mempool');
}
/** Maps a returned pass result or a thrown refusal, with the lane's saved record kinds, to one public answer. */
export function boundaryAnswer(result, { lane, hash, nonce, kinds, suspended } = {}) {
  const own = isObject(result?.data) ? result.data : {};
  const fields = { hash: hash ?? own.hash, nonce: nonce ?? (hash === undefined || hash === own.hash ? own.nonce : undefined) };
  const shown = suspended && SAVED_CAUSES.has(suspended.code) ? { lane: suspended.lane, kind: suspended.kind, code: suspended.code } : undefined;
  const data = { lane, ...(fields.hash !== undefined && { hash: fields.hash }), ...(fields.nonce !== undefined && { nonce: fields.nonce }), ...(shown && { suspended: shown }) };
  const latest = Array.isArray(result?.outcomes) ? result.outcomes.at(-1) : undefined;
  if (latest?.state === 'acknowledged') return { code: null, message: '', state: 'acknowledged', data };
  const code = latest ? null : codeOf(result), known = latest ? null : knownRefusal(result);
  // Only the direct signature reply and this pass's sole opening record establish this refusal.
  if (code === 'relay_busy' && result.fromRelay === true && result.atSignature === true && result.leaseGranted === false
    && result.leaseId === undefined && fields.hash === undefined && kinds?.length === 1 && kinds[0] === 'signing-started') {
    return { code, message: /^\["create"/.test(lane) ? AGREEMENT_BIND_MESSAGES.relay_busy : MESSAGES.relay_busy, state: 'withheld', data };
  }
  // Only the lane's saved records can show that nothing left the wallet. Records that cannot be read, a hash without
  // a clear outcome and a code that is not known all leave the state unknown.
  let state = 'unknown';
  if (known && kinds && neverLeftWallet(kinds)) state = 'withheld';
  else if (known && kinds && fields.hash === undefined && !kinds.includes('signed')) state = 'held';
  if (state !== 'unknown') {
    const cause = knownRefusal(result.cause);
    if (known === 'fee_limit_exceeded') Object.assign(data, { feesOs: own.feesOs, feeLimitOs: own.feeLimitOs });
    return { code: known, message: refusalMessage(known, kinds, lane), state, data, ...(cause && cause !== known && { cause }) };
  }
  const confirmation = !latest && result instanceof EmbeddedWalletError && !result.fromRelay && CONFIRM_FAILURES.has(code) ? code : null;
  const cause = confirmation ?? known ?? (code === 'outcome_unknown' ? knownRefusal(result.cause) : null) ?? (latest ? knownRefusal(latest.cause) : null) ?? shown?.code;
  const sent = typeof fields.hash === 'string' && HASH.test(fields.hash) ? ` as transaction ${fields.hash}` : '';
  return { code: 'outcome_unknown', message: `The payment may have been sent${sent}. It is not sent again; the purchase status shows whether it arrived.`, state, data, ...(cause && { cause }) };
}
