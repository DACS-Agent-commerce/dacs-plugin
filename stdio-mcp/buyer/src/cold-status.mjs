// The saved view of one purchase. It reads the keystore's public address and the wallet's own files, the purchase store through a handle that
// cannot write. It opens no wallet, takes no lock, asks no node and waits for no other part of the buyer. So it answers while purchases are held
// or stopped, and every answer says that it is not verified.
import {realpathSync} from 'node:fs';
import {OperationError} from '@kynesyslabs/dacs-client';
import {createPurchaseViewMapper} from './buyer-adapter.mjs';
import {withClaimMark} from './claim-mark.mjs';
import {createPurchaseJournal, isReserved, withMoved} from './journal.mjs';
import {readKeystoreAddress} from './keystore-address.mjs';
import {hasPaymentBinding, nameKept, outcomeOf, sayStart} from './outcomes.mjs';
import {firstPurchaseKey, isPurchaseId} from './purchase-id.mjs';
import {assertPurchaseRuntime, openSavedPurchases, PURCHASE_HANDOFF_TTL_MS} from './purchase-store.mjs';

const SAVED_ONLY = 'Saved record only. Not verified.', NOT_HTTPS = 'Saved record only. Not verified, because the node address is not HTTPS.';
const refuse = code => { throw new OperationError(code, code); };
const isHttps = address => { try { return new URL(address).protocol === 'https:'; } catch { return false; } };
/** The keystore's real path, resolved once in a call. The file may be gone since its address was read. */
const realPathOf = keystorePath => { try { return realpathSync(keystorePath); } catch { return refuse('keystore_address_unavailable'); } };

/**
 * Build `status(purchaseId)` over `{keystorePath, chainRpcUrl}`. It resolves the view of the saved purchase with `verified: false` and a fixed
 * `labels.verification`, whatever the node address is. `heldStep(purchaseId)` is a synchronous lookup that answers the step that holds the
 * purchase, null once the check at the opening found that nothing holds it, or undefined while that check has not run or its purchase part is
 * closed; it is handed to the view mapper as it is. Rejects with a `code`: runtime_unsupported, purchase_id_invalid,
 * keystore_address_unavailable, purchase_not_found, or a refusal of openSavedPurchases. A purchase without a readable history refuses
 * purchase_store_unavailable. Callers must have `heldStep` read a live factory without calling `get()`: `createPurchaseViewMapper` asks it
 * while it builds the view, and shows a purchase whose records do not match as `purchase_held_unmatched`.
 */
export function createColdStatus(config, heldStep) {
  if (typeof heldStep !== 'function') refuse('buyer_operation_refused');
  return async function status(purchaseId) {
    assertPurchaseRuntime();
    if (!isPurchaseId(purchaseId)) refuse('purchase_id_invalid');
    const {keystorePath, chainRpcUrl} = config, accountId = `local:${readKeystoreAddress(keystorePath)}`, keystoreRealPath = realPathOf(keystorePath);
    const journal = createPurchaseJournal({keystorePath}), saved = await openSavedPurchases({journal, keystoreRealPath}) ?? refuse('purchase_not_found');
    try {
      const operation = saved.operation(accountId, purchaseId) ?? refuse('purchase_not_found');
      // Read here, because the mapper takes an unreadable history for earlier work. The client writes the first entry with the purchase itself.
      const history = saved.history(purchaseId);
      if (!history.length) refuse('purchase_store_unavailable');
      const file = await journal.read();
      if (config.stateDir !== undefined) await withClaimMark(journal, config.stateDir, accountId.slice('local:'.length)).claimMark.check(file);
      const snapshot = withMoved(file, purchaseId);
      const mapPurchaseView = createPurchaseViewMapper({readers: {operation: id => saved.operation(accountId, id), history: () => history}, guard: {},
        guards: {effectsStoppedReason: () => null}, clock: {now: () => Date.now()}, handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, outcomeOf, heldStep,
        hasPaymentBinding: id => hasPaymentBinding(snapshot, id)});
      const view = nameKept(mapPurchaseView(operation), isReserved(snapshot, purchaseId));
      const shown = Object.freeze({...view, verified: false, labels: Object.freeze({...view.labels, verification: isHttps(chainRpcUrl) ? SAVED_ONLY : NOT_HTTPS})});
      return await sayStart(shown, () => { const held = heldStep(purchaseId); return {operation, history, snapshot, heldStep: held, isUnchecked: held === undefined}; });
    } finally { saved.close(); }
  };
}

/**
 * Resolve that view of the purchase that a `dacs_buy` request, as `purchaseInput` makes it, names or repeats, or null when none is saved. A
 * request for a new purchase repeats none. Only the folder check passes a time to include an overdue Start of that Listing.
 * It rejects like `status` when records cannot be read, and looks at the keystore only beside saved ones.
 */
export async function startedPurchase(config, heldStep, {purchaseId = null, newPurchase, ...listing}, overdueAt) {
  const {keystorePath} = config, saved = newPurchase ? null : await openSavedPurchases({journal: createPurchaseJournal({keystorePath}), keystoreRealPath: realPathOf(keystorePath)});
  if (!saved) return null;
  let id;
  try {
    const accountId = `local:${readKeystoreAddress(keystorePath)}`;
    id = saved.idOf(accountId, purchaseId, purchaseId ? null : firstPurchaseKey(listing));
    if (!id && !purchaseId && overdueAt !== undefined) id = saved.overdueStart(accountId, listing, overdueAt);
  } finally { saved.close(); }
  return id && createColdStatus(config, heldStep)(id);
}
