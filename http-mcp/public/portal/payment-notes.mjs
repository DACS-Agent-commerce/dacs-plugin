// Payments that may have been sent, remembered by this browser across tabs and reloads as `{ nonce, txHash }`.
// A note only withholds the payment actions. Whether anything was sent is read from the wallet's own record.
import { MAX_RECORD_CHARS } from './approved-payment.mjs';

const GUIDANCE = 'The purchase stays held. Check the purchase status in ChatGPT. Do not buy it again.';
const NOT_RECORDED = `This browser could not record the payment, so the wallet was not asked. This attempt sent nothing. The browser's storage may be full; free some space before you try again. ${GUIDANCE}`;
const NOT_REQUESTED = `The approval was signed. The payment was not requested in this attempt. ${GUIDANCE}`;
const AFTER_APPROVAL = `This browser could not record the payment. ${NOT_REQUESTED}`;
// The handoff supplies the nonce. Allow for every digit of a safe integer before requesting it.
const TRIAL_NOTE = JSON.stringify({ nonce: Number.MAX_SAFE_INTEGER, txHash: null });
const CHECK_WAIT_MS = 250;
const CHECK_RETRY_MS = 25;
// Without a steady clock a busy check is not tried again.
const steadyNow = () => (typeof globalThis.performance?.now === 'function' ? performance.now() : NaN);
const BUSY = Symbol();
const UNCERTAIN = 'This browser cannot tell yet whether the payment was sent.';
const BLOCKED = 'This browser blocks or lacks the storage or the tab check that this page needs. Allow it, then try again.';
const UNKNOWN = `${UNCERTAIN} ${GUIDANCE}`;
const ALREADY_ASKED = `A payment for this purchase may already have been sent, or another tab is asking a wallet for it. ${UNKNOWN}`;
const keyOf = (id) => `dacs:payment:${id}`;

// The bytes left the wallet when its confirm request started, so only these records show that they never did.
const KEPT = new Set(['signing-started', 'signed', 'signed-held', 'confirm-started', 'confirm-withheld']);
const isNonce = (value) => (typeof value === 'string' && value.length > 0) || (Number.isSafeInteger(value) && value >= 0);
const isTxHash = (value) => value === null || (typeof value === 'string' && value.length > 0);
const isNote = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.hasOwn(value, 'nonce') && isNonce(value.nonce)
  && Object.hasOwn(value, 'txHash') && isTxHash(value.txHash);
/** Whether the wallet's record of a payment it started to sign proves that the payment never left the wallet. An empty record proves nothing. */
export const neverLeftWallet = (kinds) => ['signing-started', 'signed'].includes(kinds[0]) && kinds.every((kind) => KEPT.has(kind))
  && (!kinds.includes('confirm-started') || kinds.includes('confirm-withheld'));

/** `storage()` and `locks()` return the browser's storage and lock manager; `storage()` may throw where it is blocked. */
export function createPaymentNotes(storage, locks) {
  // Holds the note for this page when the browser refuses to save it.
  const held = new Map();
  const checking = new Set();
  function readSaved(id) {
    let raw;
    try { raw = storage().getItem(keyOf(id)); } catch { return { unavailable: true }; }
    if (raw === null) return { missing: true };
    try {
      const value = JSON.parse(raw);
      return isNote(value) ? { note: value } : { damaged: true };
    } catch {
      return { damaged: true };
    }
  }
  function read(id) {
    const entry = readSaved(id);
    if (entry.damaged) return held.get(id) ?? { nonce: null, txHash: null };
    return entry.note ?? held.get(id) ?? null;
  }
  function write(id, note) {
    if (readSaved(id).damaged) {
      if (held.has(id)) held.set(id, note);
      return;
    }
    held.set(id, note);
    try { storage().setItem(keyOf(id), JSON.stringify(note)); } catch { /* This page still holds it. */ }
  }
  function clear(id) {
    held.delete(id);
    try { storage().removeItem(keyOf(id)); } catch { /* A note that stays only withholds the payment actions. */ }
  }
  // notAsked refers to the payment request, independently of the approval signature.
  const notRecorded = (message) => Object.assign(new Error(message), { code: 'payment_not_recorded', notAsked: true });
  const alreadyAsked = () => Object.assign(new Error(ALREADY_ASKED), { code: 'payment_noted', outcomeUnknown: true, notAsked: true });
  /** Refuses when an earlier attempt left a note. */
  function refuseNoted(id, requireRead = false) {
    const entry = readSaved(id);
    if (entry.note || entry.damaged || held.has(id)) throw alreadyAsked();
    if (requireRead && entry.unavailable) throw notRecorded(`${UNKNOWN} ${BLOCKED}`);
  }
  // Only the action holding this browser's check can describe its own payment request.
  function requestStatus(id, evidence) {
    return checking.has(id) && !evidence?.outcomeUnknown && !evidence?.reportedTxHash && !held.has(id) && readSaved(id).missing
      ? NOT_REQUESTED : UNKNOWN;
  }
  /** Runs `work` with the browser's lock `name`, or with null when another tab holds it. */
  async function locked(name, work, failure = () => `${UNKNOWN} ${BLOCKED}`) {
    let answered = false;
    try {
      return await locks().request(name, { ifAvailable: true }, (lock) => {
        answered = true;
        return work(lock);
      });
    } catch (error) {
      // Without an answer from the lock manager `work` never ran.
      throw answered ? error : notRecorded(failure());
    }
  }
  /** Runs `work` while no other tab of this browser asks a wallet for this payment or reads its record; refuses when one does. */
  const alone = (id, work, failure) => locked(keyOf(id), (lock) => {
    if (!lock) throw alreadyAsked();
    return work();
  }, failure);
  /** Retry only a busy check. The tab that passes it keeps the lock through its handoff and wallet request. */
  async function requireNotes(id, status, work) {
    const failure = status === 'awaiting_approval' ? NOT_RECORDED
      : status === 'approved' || status === 'payment_handoff' ? AFTER_APPROVAL : UNKNOWN;
    const key = `${keyOf(id)}:check`;
    // Reserve room for both the max approval record and the payment note, including key sizes.
    const trial = status === 'awaiting_approval'
      ? `${TRIAL_NOTE}${'0'.repeat(MAX_RECORD_CHARS + 'dacs:approved:'.length + id.length - ':check'.length)}`
      : TRIAL_NOTE;
    const deadline = steadyNow() + CHECK_WAIT_MS;
    do {
      const result = await locked(key, async (lock) => {
        if (!lock) return BUSY;
        // A note may have arrived while this action waited for the other tab.
        refuseNoted(id, true);
        let kept = false;
        try {
          storage().setItem(key, trial);
          const value = storage().getItem(key);
          storage().removeItem(key);
          kept = value === trial;
        } catch { /* The trial requires all three operations. */ }
        if (!kept) {
          refuseNoted(id, true);
          throw notRecorded(failure);
        }
        checking.add(id);
        try { return await work(); }
        finally { checking.delete(id); }
      });
      if (result !== BUSY) return result;
      refuseNoted(id, true);
      await new Promise((resolve) => setTimeout(resolve, CHECK_RETRY_MS));
    } while (steadyNow() < deadline);
    throw Object.assign(new Error(`The payment check is busy in another tab, or another tab is asking a wallet for it. ${UNCERTAIN} Wait for the other tab to finish or close it. Then check the purchase status in ChatGPT. The purchase stays held. Do not start another purchase.`), { code: 'payment_check_busy', notAsked: true });
  }
  /** Notes a payment and then runs `send`. One tab at a time holds the check, the note and the whole wallet request. */
  const once = (id, nonce, send, before, evidence, refresh) => alone(id, async () => {
    refuseNoted(id, true);
    // Keep the last server read under the lock, before either the tab claim or the note.
    if (refresh) {
      await refresh();
      refuseNoted(id, true);
    }
    before?.();
    write(id, { nonce, txHash: null });
    const saved = readSaved(id);
    if (saved.note) return send();
    clear(id);
    throw notRecorded(saved.missing && checking.has(id) && !evidence?.outcomeUnknown && !evidence?.reportedTxHash
      ? AFTER_APPROVAL : `This browser could not record the payment. ${UNKNOWN}`);
  }, () => `This browser could not record the payment. ${requestStatus(id, evidence)}`);
  return { read, write, clear, refuseNoted, requireNotes, alone, once, requestStatus };
}
