// The source accepts RPC authentication within two minutes of its clock.
// A strict read/write transaction serializes issuance across tabs for one wallet.
import { EffectBoundaryRefusal, refuse } from './wallet-fence.mjs';

/** Maximum lead over local time, in milliseconds. */
export const RPC_AUTH_FRESHNESS_MS = 120_000;
/** Origin-local database for committed wallet timestamps. */
export const RPC_AUTH_CLOCK_DB_NAME = 'dacs-wallet-rpc-auth-clock-v1';
const STORE = 'timestamps';

function openClock(indexedDB) {
  return new Promise((resolve, reject) => {
    let blocked = false;
    const request = indexedDB.open(RPC_AUTH_CLOCK_DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(request.error);
    request.onblocked = () => { blocked = true; reject(new Error('clock database blocked')); };
    request.onsuccess = () => { if (blocked) request.result.close(); else resolve(request.result); };
  });
}

/** Returns a wallet clock whose next() issues only committed times or rejects with a storage or freshness refusal. */
export function createRpcAuthClock({ walletId, indexedDB = globalThis.indexedDB, now = () => Date.now() }) {
  async function next() {
    let db;
    try { db = await openClock(indexedDB); }
    catch (cause) { throw refuse('eb_indexeddb_unavailable', cause); }
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, 'readwrite', { durability: 'strict' });
        let issued, failure;
        tx.oncomplete = () => resolve(issued);
        tx.onabort = () => reject(failure ?? tx.error);
        if (tx.durability !== 'strict') {
          failure = refuse('eb_durability_unavailable');
          tx.abort();
          return;
        }
        const store = tx.objectStore(STORE), read = store.get(walletId);
        read.onsuccess = () => {
          try {
            const last = read.result, time = now();
            issued = last === undefined ? time : Math.max(time, last + 1);
            if (!Number.isSafeInteger(time) || time < 0 || !Number.isSafeInteger(issued)
              || (last !== undefined && (!Number.isSafeInteger(last) || last < 0)) || issued - time > RPC_AUTH_FRESHNESS_MS) {
              failure = refuse('wallet_auth_clock');
              tx.abort();
            } else store.put(issued, walletId);
          } catch (cause) { failure = refuse('eb_persist_failed', cause); tx.abort(); }
        };
      });
    } catch (cause) {
      throw cause instanceof EffectBoundaryRefusal ? cause : refuse('eb_persist_failed', cause);
    } finally { db.close(); }
  }
  return { next };
}
