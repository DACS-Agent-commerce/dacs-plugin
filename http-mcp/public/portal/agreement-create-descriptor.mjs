// Keeps, per purchase, the claimed Agreement request with its journal and relay capabilities. `remove` deletes the record only
// on proof of its anchored Agreement or of a terminal retirement. The record stays in this browser's own database; URLs and logs never hold any part of it.
import { utf8Length } from './embedded-wallet/canonical-value.mjs';

export const CREATE_DESCRIPTOR_DB_NAME = 'dacs-create-descriptors-v1';
const STORE = 'descriptors', REQUEST_MAX_BYTES = 65_536;
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => typeof v === 'string' && v.length > 0, id = (v) => text(v) && v.length <= 128;
const hex = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v), capability = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
const FIELDS = {
  operationId: id, deliveryId: id, requestHash: hex, request: (v) => text(v) && utf8Length(v) <= REQUEST_MAX_BYTES, kind: text, agreementHash: text,
  approvalRevision: (v) => typeof v === 'string' && /^start:[0-9a-f]{64}$/.test(v), journalCapability: capability,
  relayCapabilities: (v) => Array.isArray(v) && v.length === 1 && plain(v[0]) && Object.keys(v[0]).sort().join() === 'capability,expiresAt' && capability(v[0].capability) && text(v[0].expiresAt),
  confirmation: (v) => v === null,
};
const refuse = (code, message, cause) => Object.assign(new Error(message, { cause }), { code });

function checked(record) {
  if (!plain(record)) throw new TypeError('a create descriptor must be an object');
  for (const key of new Set([...Object.keys(FIELDS), ...Object.keys(record)])) {
    if (!Object.hasOwn(FIELDS, key) || !Object.hasOwn(record, key) || !FIELDS[key](record[key])) throw new TypeError(`the create descriptor field ${key} is missing, unknown or malformed`);
  }
  const { relayCapabilities: [relay], ...rest } = record;
  return { ...rest, relayCapabilities: [{ capability: relay.capability, expiresAt: relay.expiresAt }] };
}
const same = (a, b) => Object.keys(FIELDS).every((key) => key === 'relayCapabilities'
  ? a[key][0].capability === b[key][0].capability && a[key][0].expiresAt === b[key][0].expiresAt : a[key] === b[key]);

const openDatabase = (indexedDB) => new Promise((resolve, reject) => {
  let failed = false;
  const fail = (cause) => { failed = true; reject(cause); };
  const request = indexedDB.open(CREATE_DESCRIPTOR_DB_NAME, 1);
  request.onupgradeneeded = () => { request.result.createObjectStore(STORE, { keyPath: 'operationId' }); };
  request.onsuccess = () => { if (failed) request.result.close(); else resolve(request.result); };
  request.onerror = () => fail(request.error);
  request.onblocked = () => fail(new Error('opening the create descriptors was blocked'));
});

/** `commit` saves one checked record per purchase, `read` gives it back or null, `remove` needs proof of its anchored Agreement or terminal retirement. */
export function createDescriptorStore({ indexedDB }) {
  // One connection and one transaction per call. `work` gets the store and the saved record; only `complete` resolves.
  async function transact(operationId, mode, work) {
    const unavailable = (cause) => refuse('descriptor_unavailable', 'the create descriptor store could not be used', cause);
    const database = await openDatabase(indexedDB).catch((cause) => { throw unavailable(cause); });
    try {
      return await new Promise((resolve, reject) => {
        const tx = database.transaction([STORE], mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
        let failure, result;
        tx.onabort = () => reject(failure ?? unavailable(tx.error));
        tx.oncomplete = () => resolve(result);
        if (mode === 'readwrite' && tx.durability !== 'strict') return tx.abort();
        const store = tx.objectStore(STORE), request = store.get(operationId);
        request.onsuccess = () => {
          try {
            let saved = null;
            try { if (request.result !== undefined) saved = checked(request.result); } catch (cause) { throw refuse('descriptor_unreadable', 'the saved create descriptor is not whole', cause); }
            result = work(store, saved);
          } catch (error) { failure = error; tx.abort(); }
        };
      });
    } catch (error) { throw error?.code?.startsWith?.('descriptor_') ? error : unavailable(error); } finally { database.close(); }
  }
  return {
    async commit(record) {
      const next = checked(record);
      await transact(next.operationId, 'readwrite', (store, saved) => {
        if (saved === null) store.put(next);
        else if (!same(saved, next)) throw refuse('descriptor_conflict', 'another create descriptor is saved for this purchase');
      });
    },
    read: (operationId) => transact(operationId, 'readonly', (_store, saved) => saved),
    // Checks the proof's shape and its hash or terminal retirement state. The caller first verifies the Agreement or retirement reply.
    async remove(operationId, proof) {
      const retired = plain(proof) && Object.keys(proof).length === 1 && Object.hasOwn(proof, 'retirement') && proof.retirement === 'retired';
      const { hash, anchorReceipt } = !retired && plain(proof) && Object.keys(proof).length === 1 && plain(proof.agreement) ? proof.agreement : {};
      if (!retired && (!text(hash) || !plain(anchorReceipt) || Object.keys(anchorReceipt).length === 0)) {
        throw Object.assign(new TypeError('the create descriptor stays without proof of its anchored Agreement or retirement'), { code: 'descriptor_proof' });
      }
      await transact(operationId, 'readwrite', (store, saved) => {
        if (retired) { if (saved !== null) store.delete(operationId); return; }
        if (saved === null || hash !== saved.agreementHash) throw refuse('descriptor_proof', 'the create descriptor stays without proof of its anchored Agreement');
        store.delete(operationId);
      });
    },
  };
}
