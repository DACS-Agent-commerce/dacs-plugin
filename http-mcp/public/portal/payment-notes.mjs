// Payments that may have been sent, remembered by this browser across tabs and reloads as `{ nonce, txHash }`.
// A note only withholds the payment actions. Whether anything was sent is read from the wallet's own record.
const NOT_RECORDED = 'This browser could not record the payment, so the wallet was not asked. This attempt sent nothing.';
const ALREADY_ASKED = 'A payment for this purchase may already have been sent, or another tab is asking a wallet for it. The wallet was not asked again.';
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
  function readSaved(id) {
    let raw;
    try { raw = storage().getItem(keyOf(id)); } catch { return { missing: true }; }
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
  // Thrown only before the wallet is asked.
  const notRecorded = () => Object.assign(new Error(NOT_RECORDED), { code: 'payment_not_recorded', notAsked: true });
  const alreadyAsked = () => Object.assign(new Error(ALREADY_ASKED), { code: 'payment_noted', outcomeUnknown: true, notAsked: true });
  /** Refuses when an earlier attempt left a note. */
  function refuseNoted(id) {
    if (read(id)) throw alreadyAsked();
  }
  /** Runs `work` with the browser's lock `name`, or with null when another tab holds it. */
  async function locked(name, work) {
    let answered = false;
    try {
      return await locks().request(name, { ifAvailable: true }, (lock) => {
        answered = true;
        return work(lock);
      });
    } catch (error) {
      // Without an answer from the lock manager `work` never ran.
      throw answered ? error : notRecorded();
    }
  }
  /** Runs `work` while no other tab of this browser asks a wallet for this payment or reads its record; refuses when one does. */
  const alone = (id, work) => locked(keyOf(id), (lock) => {
    if (!lock) throw alreadyAsked();
    return work();
  });
  /** Refuses when this browser cannot note a payment. Asked before the server hands one out. */
  const requireNotes = (id) => locked(`${keyOf(id)}:check`, (lock) => {
    // Another tab that holds the lock is making the same check.
    if (!lock) return;
    const key = `${keyOf(id)}:check`;
    let kept = null;
    try {
      storage().setItem(key, 'x');
      kept = storage().getItem(key);
      storage().removeItem(key);
    } catch { /* Not kept. */ }
    if (kept !== 'x') throw notRecorded();
  });
  /** Notes a payment and then runs `send`. One tab at a time holds the check, the note and the whole wallet request. */
  const once = (id, nonce, send, before) => alone(id, () => {
    refuseNoted(id);
    before?.();
    write(id, { nonce, txHash: null });
    if (readSaved(id).note) return send();
    clear(id);
    throw notRecorded();
  });
  return { read, write, clear, refuseNoted, requireNotes, alone, once };
}
