// Vault stores for the experimental embedded wallet. A store holds at most one
// vault record: get() -> record | null, create(record) refuses with vault_exists
// when one is stored, put(record), forget(address) deletes the record unless it is
// another wallet's, and answers whether none is left. Every write goes through
// assertVaultRecord, so only ciphertext and public fields are ever stored. Neither store is durable across devices or ChatGPT sessions; the
// exported encrypted backup file is the portable recovery path.
import { assertVaultRecord, VaultError } from './vault.mjs';

// No record, and one that cannot be read as a wallet, is no other wallet.
const isOtherWallet = (value, address) => {
  try { return assertVaultRecord(value).address !== address; } catch { return false; }
};

// Tab memory only: gone when the page closes. Used by tests and as the
// fallback when site storage is unavailable.
export function createMemoryVaultStore(initial = null) {
  let record = initial ? assertVaultRecord(initial) : null;
  return {
    kind: 'memory',
    async get() {
      return record;
    },
    async create(value) {
      if (record !== null) throw new VaultError('vault_exists', 'a wallet is already stored');
      record = assertVaultRecord(value);
    },
    async put(value) {
      record = assertVaultRecord(value);
    },
    async forget(address) {
      if (isOtherWallet(record, address)) return false;
      record = null;
      return true;
    },
  };
}

// Optional origin-local IndexedDB store, ciphertext only. Browsers may clear
// it at any time: private windows, storage pressure, site-data clearing, and
// third-party/partitioned storage in embedded frames (such as a ChatGPT
// iframe) can each make it disappear or never persist at all.
export function createIndexedDbVaultStore({ dbName = 'dacs-embedded-wallet-experimental', indexedDB = globalThis.indexedDB } = {}) {
  const STORE = 'vault';
  const KEY = 'current';
  const unavailable = (cause) => new VaultError('storage_unavailable', `browser storage is unavailable${cause?.name ? ` (${cause.name})` : ''}`);
  let opening = null;
  const open = () => {
    opening ??= new Promise((resolve, reject) => {
      if (!indexedDB?.open) return reject(unavailable());
      let req;
      try {
        req = indexedDB.open(dbName, 1);
      } catch (error) {
        return reject(unavailable(error));
      }
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(unavailable(req.error));
      req.onblocked = () => reject(unavailable());
    }).catch((error) => {
      opening = null; // allow a later retry
      throw error;
    });
    return opening;
  };
  // `then` runs in the same transaction as `action`, with its result; what it returns is the answer.
  const run = async (mode, action, mapError = unavailable, then = (value) => value) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      let result;
      let reqError;
      let tx;
      try {
        tx = db.transaction(STORE, mode);
        const store = tx.objectStore(STORE), req = action(store);
        req.onsuccess = () => {
          result = then(req.result, store);
        };
        req.onerror = () => {
          reqError = req.error;
        };
      } catch (error) {
        return reject(mapError(error));
      }
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(mapError(tx.error ?? reqError));
      tx.onabort = () => reject(mapError(tx.error ?? reqError));
    });
  };
  return {
    kind: 'indexeddb',
    async get() {
      const value = await run('readonly', (store) => store.get(KEY));
      return value == null ? null : assertVaultRecord(value);
    },
    async create(value) {
      const record = assertVaultRecord(value);
      const mapError = (cause) => (cause?.name === 'ConstraintError'
        ? new VaultError('vault_exists', 'a wallet is already stored')
        : unavailable(cause));
      await run('readwrite', (store) => store.add(JSON.parse(JSON.stringify(record)), KEY), mapError);
    },
    async put(value) {
      const record = assertVaultRecord(value);
      await run('readwrite', (store) => store.put(JSON.parse(JSON.stringify(record)), KEY));
    },
    // One transaction, so no other tab can save a wallet between the read and the delete.
    async forget(address) {
      return run('readwrite', (store) => store.get(KEY), unavailable, (value, store) => {
        if (isOtherWallet(value, address)) return false;
        store.delete(KEY);
        return true;
      });
    },
  };
}
