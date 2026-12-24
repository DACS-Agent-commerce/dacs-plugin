// The saved view of one purchase. It reads the keystore's public address and the wallet's own files, the purchase store through a handle that
// cannot write. It opens no wallet, takes no lock, asks no node and waits for no other part of the buyer. So it answers while purchases are held
// or stopped, and every answer says that it is not verified.
import {realpathSync} from 'node:fs';
import {OperationError} from '@kynesyslabs/dacs-client';
import {createPurchaseViewMapper} from './buyer-adapter.mjs';
import {createPurchaseJournal} from './journal.mjs';
import {readKeystoreAddress} from './keystore-address.mjs';
import {outcomeOf} from './outcomes.mjs';
import {isPurchaseId} from './purchase-id.mjs';
import {assertPurchaseRuntime, openSavedPurchases, PURCHASE_HANDOFF_TTL_MS} from './purchase-store.mjs';

const SAVED_ONLY = 'Saved record only. Not verified.', NOT_HTTPS = 'Saved record only. Not verified, because the node address is not HTTPS.';
const refuse = code => { throw new OperationError(code, code); };
const isHttps = address => { try { return new URL(address).protocol === 'https:'; } catch { return false; } };
/** The keystore's real path, resolved once in a call. The file may be gone since its address was read. */
const realPathOf = keystorePath => { try { return realpathSync(keystorePath); } catch { return refuse('keystore_address_unavailable'); } };

/**
 * Build `status(purchaseId)` over `{keystorePath, chainRpcUrl}`. It resolves the view of the saved purchase with `verified: false` and a fixed
 * `labels.verification`, whatever the node address is. `heldStep(purchaseId)` is a synchronous lookup that answers the step that holds the
 * purchase, or null; it is handed to the view mapper as it is. Rejects with a `code`: runtime_unsupported, purchase_id_invalid,
 * keystore_address_unavailable, purchase_not_found, or a refusal of openSavedPurchases. A purchase without a readable history refuses
 * purchase_store_unavailable. Callers must have `heldStep` read a live factory without calling `get()`, and note that
 * `createPurchaseViewMapper` does not yet read `heldStep` and `toolRefusal` currently collapses store, journal and runtime codes to the
 * general refusal.
 */
export function createColdStatus(config, heldStep) {
  if (typeof heldStep !== 'function') refuse('buyer_operation_refused');
  return async function status(purchaseId) {
    assertPurchaseRuntime();
    if (!isPurchaseId(purchaseId)) refuse('purchase_id_invalid');
    const {keystorePath, chainRpcUrl} = config, accountId = `local:${readKeystoreAddress(keystorePath)}`, keystoreRealPath = realPathOf(keystorePath);
    const saved = await openSavedPurchases({journal: createPurchaseJournal({keystorePath}), keystoreRealPath}) ?? refuse('purchase_not_found');
    try {
      const operation = saved.operation(accountId, purchaseId) ?? refuse('purchase_not_found');
      // Read here, because the mapper takes an unreadable history for earlier work. The client writes the first entry with the purchase itself.
      const history = saved.history(purchaseId);
      if (!history.length) refuse('purchase_store_unavailable');
      const mapPurchaseView = createPurchaseViewMapper({readers: {operation: id => saved.operation(accountId, id), history: () => history}, guard: {},
        guards: {effectsStoppedReason: () => null}, clock: {now: () => Date.now()}, handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, outcomeOf, heldStep});
      const view = mapPurchaseView(operation);
      return Object.freeze({...view, verified: false, labels: Object.freeze({...view.labels, verification: isHttps(chainRpcUrl) ? SAVED_ONLY : NOT_HTTPS})});
    } finally { saved.close(); }
  };
}
