// Payments that may have been sent, remembered by this browser across tabs and reloads as `{ nonce, txHash }`.
// A note only withholds the payment actions. Whether anything was sent is read from the wallet's own record.
const NOT_RECORDED = 'This browser could not record the payment, so the wallet was not asked. Nothing was sent.';
const keyOf = (id) => `dacs:payment:${id}`;

/** `storage()` returns the browser's storage and may throw where it is blocked. */
export function createPaymentNotes(storage) {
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
  /** Notes a payment before its wallet is asked. False when an earlier attempt already left a note. */
  function open(id, nonce) {
    if (read(id)) return false;
    write(id, { nonce, txHash: null });
    if (saved(id)) return true;
    clear(id);
    throw new Error(NOT_RECORDED);
  }
  return { read, write, clear, open };
}
