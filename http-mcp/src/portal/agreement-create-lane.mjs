import { canonicalize } from '@kynesyslabs/dacs';

/** The client identifies a wallet lane by this ordered JSON tuple. */
export function walletLane({ network, chainIdentity, address }) {
  return JSON.stringify([network, chainIdentity, address]);
}

/** Encodes `value` canonically except `preserve` (a plain object whose key order is kept and must survive JSON.parse). */
export function canonicalWithPreserved(value, preserve) {
  if (!preserve || typeof preserve !== 'object' || Array.isArray(preserve)) return canonicalize(value);
  canonicalize(preserve);
  const exact = JSON.stringify(preserve);
  if (typeof exact !== 'string' || JSON.stringify(JSON.parse(exact)) !== exact) throw new TypeError('non-roundtripping key order');
  const walk = (v) => {
    if (v === preserve) return exact;
    if (v === null || typeof v !== 'object') return canonicalize(v);
    if (Array.isArray(v)) return '[' + v.map(walk).join(',') + ']';
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + walk(v[k])).join(',') + '}';
  };
  return walk(value);
}

const walletKey = lane => 'sr2/wallet/' + lane;

/** Use the same key as the client's receipt writes for both storage and locking. */
export function createLaneView({ journal }) {
  return {
    get(lane) {
      return journal.get(walletKey(lane));
    },
    async put(lane, record) {
      // Only client readback can turn a browser acceptance into a receipt.
      const value = record.stage === 'broadcast-accepted' ? { ...record, stage: 'sr2-readback-pending' } : record;
      const key = walletKey(lane);
      const expected = JSON.stringify(value);
      await journal.put(key, value);
      if (JSON.stringify(await journal.get(key)) !== expected) {
        throw Object.assign(new Error('Wallet journal readback mismatch'), { code: 'journal-error' });
      }
    },
    withWalletLock(lane, work) {
      return journal.withWalletLock(walletKey(lane), work);
    },
  };
}
