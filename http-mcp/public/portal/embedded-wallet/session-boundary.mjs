import { createWalletFence, refuse } from './wallet-fence.mjs';
import { createDurableEffectBoundary, createDurableRecordStore } from './effect-records.mjs';
import { ebTransmit } from './effect-boundary.mjs';
/** Returns the current pin and connection digest, or null for a missing or foreign endpoint. */
export function connectionDigest(pin, transportRpcUrl, rpcUrl) {
  try {
    const digest = pin.digest(), live = rpcUrl();
    if (typeof digest === 'string' && digest && typeof transportRpcUrl === 'string' && transportRpcUrl
      && (live === null || live === transportRpcUrl)) return JSON.stringify([digest, transportRpcUrl, live]);
  } catch { /* No current binding. */ }
  return null;
}
/** Creates message passes and public history for one unlock. Pass failures propagate as wallet refusals. */
export function createSessionBoundary({ address, pin, readStopped, liveness, innerSigner, rpcUrl, transportRpcUrl,
  indexedDB, locks = globalThis.navigator?.locks, clock }) {
  const store = createDurableRecordStore({ indexedDB, locks });
  let active = false;
  async function callback(stage, work) {
    active = stage;
    try { return await work(); } finally { innerSigner.disarm(); active = false; }
  }
  async function history(lane) {
    const rows = await store.history(lane);
    if (!rows.length) return { lane, identity: null, hash: null, records: [] };
    const { operationId, pinVersion, approvalRevision, bytes } = rows[0];
    const tuple = JSON.parse(lane);
    const hash = tuple[0] === 'msg' ? tuple[3] : JSON.parse(new TextDecoder().decode(bytes)).hash;
    const records = rows.map(({ seq, kind, stage, passId }) => ({ seq, kind, ...(stage && { stage }), passId }));
    return { lane, identity: { operationId, pinVersion, approvalRevision }, hash, records };
  }
  async function run({ lane, identity, purpose, bytes, approval, approvalRefresh, sign, submit }, resume) {
    const [kind, operationId, retainedPurpose] = JSON.parse(lane);
    if (kind !== 'msg') throw refuse('held_for_review');
    if (purpose !== retainedPurpose || operationId !== identity.operationId) throw refuse('eb_resume_not_allowed');
    if (typeof approval !== 'function' || ((purpose === 'approval' || approvalRefresh !== undefined) && typeof approvalRefresh !== 'function')) {
      throw new TypeError('missing message approval callbacks');
    }
    const checks = {
      stopped: readStopped,
      admission() { const live = liveness(); return live === true && active === 'dispatch' ? approval() : live; },
      approval: (revision) => revision === identity.approvalRevision && approval(),
      connectionDigest: () => connectionDigest(pin, transportRpcUrl, rpcUrl),
      async readAuthority() {
        await pin.refresh();
        if (approvalRefresh) {
          try { if (await approvalRefresh() === true) return; } catch { /* A failed refresh consumes this approval. */ }
          throw refuse('approval_consumed');
        }
      },
    };
    const fence = createWalletFence({ walletId: address, locks, clock });
    const pass = createDurableEffectBoundary({ indexedDB, locks, clock, fence, checks });
    const request = { ...identity, lane, stages: [{ name: 'dispatch', send: (handle, signed) =>
      callback('dispatch', () => ebTransmit((saved) => submit(Array.from(saved, (b) => b.toString(16).padStart(2, '0')).join('')), handle)(signed)) }] };
    if (resume) {
      const { signed } = await store.head(lane);
      if (!signed || signed.operationId !== operationId || signed.approvalRevision !== identity.approvalRevision
        || signed.pinVersion !== identity.pinVersion) throw refuse('eb_resume_not_allowed');
      request.retained = { bytes: signed.bytes };
    } else {
      request.sign = (handle) => callback('sign', () => sign(() => innerSigner.armStep({ handle, kind: 'message', bytes })));
    }
    return pass.runPass(request);
  }
  return { message: (spec) => run(spec, false), resume: (spec) => run(spec, true), history, inCallback: () => Boolean(active) };
}
