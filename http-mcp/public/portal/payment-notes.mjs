// Payments that may have been sent, remembered by this browser across tabs and reloads as `{ nonce, txHash }`.
// A note only withholds the payment actions. Whether anything was sent is read from the wallet's own record.
const NOT_RECORDED = 'This browser could not record the payment, so the wallet was not asked. Nothing was sent.';
const ALREADY_ASKED = 'A payment for this purchase may already have been sent, or another tab is asking a wallet for it. The wallet was not asked again.';
const keyOf = (id) => `dacs:payment:${id}`;

// The bytes left the wallet when its confirm request started, so only these records show that they never did.
const KEPT = new Set(['signed', 'signed-held', 'confirm-started', 'confirm-withheld']);
/** Whether the wallet's record of a signed payment proves that the payment never left the wallet. An empty record proves nothing. */
export const neverLeftWallet = (kinds) => kinds.includes('signed') && kinds.every((kind) => KEPT.has(kind))
  && (!kinds.includes('confirm-started') || kinds.includes('confirm-withheld'));

/** `storage()` and `locks()` return the browser's storage and lock manager; `storage()` may throw where it is blocked. */
export function createPaymentNotes(storage, locks) {
  // Holds the note for this page when the browser refuses to save it.
  const held = new Map();
  function saved(id) {
    try { return JSON.parse(storage().getItem(keyOf(id))); } catch { return null; }
  }
  const read = (id) => saved(id) ?? held.get(id) ?? null;
  function write(id, note) {
    held.set(id, note);
    try { storage().setItem(keyOf(id), JSON.stringify(note)); } catch { /* This page still holds it. */ }
  }
  function clear(id) {
    held.delete(id);
    try { storage().removeItem(keyOf(id)); } catch { /* A note that stays only withholds the payment actions. */ }
  }
  const alreadyAsked = () => Object.assign(new Error(ALREADY_ASKED), { code: 'payment_noted', outcomeUnknown: true, notAsked: true });
  /** Refuses when an earlier attempt left a note. */
  function refuseNoted(id) {
    if (read(id)) throw alreadyAsked();
  }
  /** Runs `work` while no other tab of this browser asks a wallet for this payment or reads its record; refuses when one does. */
  async function alone(id, work) {
    const manager = locks();
    if (typeof manager?.request !== 'function') throw new Error(NOT_RECORDED);
    return manager.request(keyOf(id), { ifAvailable: true }, (lock) => {
      if (!lock) throw alreadyAsked();
      return work();
    });
  }
  /** Notes a payment and then runs `send`. One tab at a time holds the check, the note and the whole wallet request. */
  const once = (id, nonce, send) => alone(id, () => {
    refuseNoted(id);
    write(id, { nonce, txHash: null });
    if (saved(id)) return send();
    clear(id);
    throw new Error(NOT_RECORDED);
  });
  return { read, write, clear, refuseNoted, alone, once };
}
