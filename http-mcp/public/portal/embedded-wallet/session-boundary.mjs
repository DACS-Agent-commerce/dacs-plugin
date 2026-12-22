import { createWalletFence, refuse } from './wallet-fence.mjs';
import { createDurableEffectBoundary, createDurableRecordStore } from './effect-records.mjs';
import { ebTransmit, passHoldFor } from './effect-boundary.mjs';
/** Returns the current pin and connection digest, or null for a missing or foreign endpoint. */
export function connectionDigest(pin, transportRpcUrl, rpcUrl) {
  try {
    const digest = pin.digest(), live = rpcUrl();
    if (typeof digest === 'string' && digest && typeof transportRpcUrl === 'string' && transportRpcUrl
      && (live === null || live === transportRpcUrl)) return JSON.stringify([digest, transportRpcUrl, live]);
  } catch { /* No current binding. */ }
  return null;
}
/** Creates message and transaction passes and public history for one unlock. Pass failures propagate as wallet refusals. */
export function createSessionBoundary({ address, pin, readStopped, liveness, innerSigner, rpcUrl, transportRpcUrl,
  indexedDB, locks = globalThis.navigator?.locks, clock }) {
  const store = createDurableRecordStore({ indexedDB, locks });
  let fence;
  const walletFence = () => fence ??= createWalletFence({ walletId: address, locks, clock });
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
  // The saved transaction whose broadcast started without a saved definite answer, or null.
  async function openBroadcast(lane) {
    const rows = await store.history(lane), last = rows.at(-1);
    if (last?.kind !== 'broadcast-started' && (last?.kind !== 'broadcast-unknown' || last.cause?.code === 'broadcast_rejected')) return null;
    const { hash, content } = JSON.parse(new TextDecoder().decode(rows[0].bytes));
    return { hash, nonce: content.nonce };
  }
  async function run({ lane, identity, purpose, bytes, approval, approvalRefresh, sign, submit,
    beforeConfirm, confirm, beforeBroadcast, broadcast }, resume, transaction = false) {
    const [kind, operationId, retainedPurpose] = JSON.parse(lane);
    const transactionLane = kind === 'pay' || kind === 'create';
    if (resume && transactionLane) throw refuse('signed_relay_recovery_unavailable');
    if (operationId !== identity.operationId || (transaction ? !transactionLane : kind !== 'msg' || purpose !== retainedPurpose)) {
      throw refuse('eb_resume_not_allowed');
    }
    let signedText;
    if (typeof approval !== 'function' || ((purpose === 'approval' || approvalRefresh !== undefined) && typeof approvalRefresh !== 'function')) {
      throw new TypeError('missing approval callbacks');
    }
    const checks = {
      stopped: readStopped,
      admission() { const live = liveness(); return live === true && active && active !== 'sign' ? approval() : live; },
      approval: (revision) => revision === identity.approvalRevision && approval(),
      connectionDigest: () => connectionDigest(pin, transportRpcUrl, rpcUrl),
      async readAuthority() {
        // The first authority check after signing precedes the confirm intent.
        if (signedText !== undefined) {
          const { signed } = await store.head(lane);
          if (new TextDecoder().decode(signed.bytes) !== signedText) throw refuse('payload_mismatch');
          signedText = undefined;
        }
        await pin.refresh();
        if (approvalRefresh) {
          try { if (await approvalRefresh() === true) return; } catch { /* A failed refresh consumes this approval. */ }
          throw refuse('approval_consumed');
        }
      },
    };
    const pass = createDurableEffectBoundary({ indexedDB, locks, clock, fence: walletFence(), checks });
    if (transaction) {
      function underFence(work, handle) {
        const hold = handle === undefined ? undefined : passHoldFor(handle, operationId);
        return walletFence().run(operationId, () => work(), hold?.capability);
      }
      // The nonce lane selects journal records. Only the enclosing operation owns the fence.
      function withWalletLock(_lane, work, handle) {
        return underFence(work, handle);
      }
      const journalLock = (lane, work, stepHandle) => withWalletLock(lane, work, stepHandle);
      const stage = (name, before, transmit) => ({ name, send: (handle, saved) => callback(name, async () => {
        await before(Uint8Array.from(saved));
        return ebTransmit(transmit, handle)(saved);
      }) });
      return pass.runPass({ ...identity, lane, sign: handle => callback('sign', async () => {
        const signed = await sign(handle, journalLock);
        signedText = JSON.stringify(signed) ?? '';
      }), stages: [stage('confirm', beforeConfirm, confirm), stage('broadcast', beforeBroadcast, broadcast)] });
    }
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
  return { transaction: spec => run(spec, false, true), replaceConnection: work => walletFence().replaceConnection(work),
    message: (spec) => run(spec, false), resume: (spec) => run(spec, true), history, openBroadcast, inCallback: () => Boolean(active) };
}
