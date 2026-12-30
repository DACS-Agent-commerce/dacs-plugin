// One complete decision per wallet and transaction lane. A missing field is never evidence that the key was unused.
import { sha256Hex } from './canonical-value.mjs';
import { createWalletFence, refuse } from './wallet-fence.mjs';

const requireRecord = condition => { if (!condition) throw refuse('eb_lease_unknown'); };
const validCapability = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

/** Shared warning while the wallet is held, including an unconfirmed permission return. */
export const HELD_UNTIL = 'The wallet stays held. Do not send this request again.';
export const LOST_PERMISSION_MESSAGE = 'This page cannot find out whether permission was granted. Another open tab of this purchase may still know; look there first. ' + HELD_UNTIL;

const noGrant = row => ['not-requested', 'refused'].includes(row.state) || (row.state === 'unsaved' && row.leaseHash === null);

function open(indexedDB) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('dacs-wallet-leases', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('requests');
      request.result.createObjectStore('records');
    };
    request.onblocked = request.onerror = () => reject(refuse('eb_lease_unknown'));
    request.onsuccess = () => resolve(request.result);
  });
}

function committed(db, work, write = false) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['requests', 'records'], write ? 'readwrite' : 'readonly', { durability: 'strict' });
    tx.onabort = () => reject(refuse('eb_lease_unknown'));
    requireRecord(!write || tx.durability === 'strict');
    const result = work(tx.objectStore('requests'), tx.objectStore('records'), tx);
    tx.oncomplete = () => resolve(result?.());
  });
}

// The pass ID joins this record to the wallet's durable signing-started entry. A checksum covers every field.
export function createLeaseRecords({ address, lane, network, chainIdentity, bindingUrl, indexedDB = globalThis.indexedDB, locks = globalThis.navigator?.locks, clock }) {
  const key = JSON.stringify([address, lane]);
  requireRecord([network, chainIdentity, bindingUrl].every(value => typeof value === 'string' && value));
  const binding = JSON.stringify([network, chainIdentity, bindingUrl]);
  const fence = createWalletFence({ locks, clock, walletId: 'lease:' + key });
  const checksum = row => sha256Hex(JSON.stringify([key, row.binding, row.passId, row.state, row.leaseHash, row.capability]));

  function locked(work) {
    return fence.run(lane, async () => {
      const db = await open(indexedDB);
      try {
        let [asked, row] = await committed(db, (requests, records) => {
          const request = requests.get(key), decision = records.get(key);
          return () => [request.result, decision.result];
        });
        requireRecord(asked === row?.passId);
        if (row !== undefined) {
          requireRecord(row && Object.keys(row).length === 6 && row.binding === binding && typeof row.passId === 'string' && row.passId
            && (noGrant(row) ? row.leaseHash === null && row.capability === null
              : ['asked', 'unsaved', 'key-called', 'given-back', 'ended', 'closed'].includes(row.state)
                && (row.state === 'asked' && row.leaseHash === null || typeof row.leaseHash === 'string' && /^[a-f0-9]{64}$/.test(row.leaseHash)))
            && (row.capability === null ? !['given-back', 'unsaved'].includes(row.state) || noGrant(row)
              : ['asked', 'unsaved', 'given-back'].includes(row.state) && validCapability(row.capability))
            && row.checksum === await checksum(row));
        }
        const save = async next => {
          const value = { ...next, checksum: await checksum(next) };
          await committed(db, (requests, records, tx) => {
            const request = requests.get(key), decision = records.get(key);
            decision.onsuccess = () => {
              if (request.result !== asked || JSON.stringify(decision.result) !== JSON.stringify(row)) {
                tx.abort();
                return;
              }
              if (row) records.put(value, key);
              else {
                requests.add(next.passId, key);
                records.add(value, key);
              }
            };
          }, true);
          asked = value.passId;
          row = value;
          return value;
        };
        return await work(row, save);
      } finally { db.close(); }
    }).catch(error => {
      if (error?.code === 'tp1_fence_timeout' || error?.code === 'eb_fence_failed') throw error;
      throw refuse('eb_lease_unknown', error);
    });
  }

  // Access is useful across sessions only together with the saved grant hash.
  let pending;
  return {
    ask: (passId, capability) => locked(async (row, save) => {
      requireRecord(row === undefined && typeof passId === 'string' && passId && (capability === null || validCapability(capability)));
      await save({ passId, binding, state: 'asked', leaseHash: null, capability: null });
      pending = { passId, capability };
    }),
    unused: (passId, state, leaseHash = null) => locked((row, save) => {
      requireRecord(row?.passId === passId && row.state === 'asked' && row.leaseHash === null);
      if (leaseHash === null) {
        requireRecord(noGrant({ state, leaseHash }));
        return save({ ...row, state });
      }
      requireRecord(state === 'unsaved' && typeof leaseHash === 'string' && /^[a-f0-9]{64}$/.test(leaseHash)
        && pending?.passId === passId && validCapability(pending.capability));
      return save({ ...row, state, leaseHash, capability: pending.capability });
    }),
    granted: (passId, leaseId) => locked(async (row, save) => {
      requireRecord(row?.passId === passId && row.state === 'asked' && row.leaseHash === null
        && pending?.passId === passId && typeof leaseId === 'string' && leaseId && (pending.capability === null || /^[0-9a-f]{32}$/.test(leaseId)));
      pending.grant = await save({ ...row, leaseHash: await sha256Hex(leaseId), capability: pending.capability });
    }),
    callKey: passId => locked(async (row, save) => {
      requireRecord(row?.passId === passId && row.state === 'asked' && row.leaseHash);
      requireRecord(JSON.stringify(row) === JSON.stringify(pending?.grant));
      const marked = await save({ ...row, state: 'key-called', capability: null });
      pending = null;
      // Only the writer gets this receipt. Reopen under the lock and compare again in the write transaction.
      return () => locked(async (current, restore) => {
        requireRecord(JSON.stringify(current) === JSON.stringify(marked));
        await restore(row);
      });
    }),
    async giveBack(history, post, laneHeld, { unsaved, cancelledPurchase, onLost } = {}) {
      try {
        return await locked(async (row, save) => {
          const saved = await history();
          if (!row) {
            if (await laneHeld?.()) return 'unknown';
            requireRecord(saved?.lane === lane && saved.hash === null && saved.records.length === 1
              && saved.records[0].kind === 'signing-started');
            return 'missing';
          }
          requireRecord(saved?.lane === lane && saved.hash === null && saved.records.length === 1
            && saved.records[0].kind === 'signing-started' && saved.records[0].passId === row.passId);
          if (noGrant(row) || row.state === 'ended' || row.state === 'key-called') return row.state;
          // A cancellation can retire access, but is not an acknowledgement of this permission.
          if (!post && cancelledPurchase && cancelledPurchase === JSON.parse(lane)[1] && row.capability && !await laneHeld()) {
            requireRecord(row.leaseHash);
            await save({ ...row, state: 'closed', capability: null });
            return 'unknown';
          }
          // Only a session that still holds this pass can save or return a grant when both hash writes failed.
          let current = row;
          if (!current.leaseHash) {
            if (!unsaved || unsaved.passId !== current.passId || !validCapability(unsaved.capability)
              || !/^[a-f0-9]{64}$/.test(unsaved.leaseHash)) {
              if (!await laneHeld?.()) onLost?.();
              return 'unknown';
            }
            if (!post) return 'unsaved';
            const next = { ...current, state: 'unsaved', leaseHash: unsaved.leaseHash, capability: unsaved.capability };
            try {
              await save(next);
              current = next;
            } catch {
              if (unsaved.sent || await laneHeld?.()) return 'unknown';
              unsaved.sent = true;
              await post({ phase: 'give-back', address, leaseHash: unsaved.leaseHash }, unsaved.capability);
              return 'unknown';
            }
          }
          requireRecord(validCapability(current.capability));
          const pendingState = current.state === 'unsaved' ? 'unsaved' : 'held';
          if (!post || await laneHeld?.()) return pendingState;
          if (current.state === 'asked') await save({ ...current, state: 'given-back' });
          try {
            const answer = await post({ phase: 'give-back', address, leaseHash: current.leaseHash }, current.capability);
            if (answer?.givenBack !== true || answer.ended !== true || Object.keys(answer).length !== 2) return pendingState;
            await save({ ...current, state: 'ended', capability: null });
            return 'ended';
          } catch { return pendingState; }
        });
      } catch { return 'unknown'; }
    },
  };
}
