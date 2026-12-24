import { createWalletFence, refuse } from './wallet-fence.mjs';
import { createDurableEffectBoundary, createDurableRecordStore } from './effect-records.mjs';
import { ebTransmit, passHoldFor } from './effect-boundary.mjs';
import { BOUNDED_DEADLINE_MS, withDeadline } from './bounded-http.mjs';
/** Returns the current pin and connection digest, or null for a missing or foreign endpoint. */
export function connectionDigest(pin, transportRpcUrl, rpcUrl) {
  try {
    const digest = pin.digest(), live = rpcUrl();
    if (typeof digest === 'string' && digest && typeof transportRpcUrl === 'string' && transportRpcUrl
      && (live === null || live === transportRpcUrl)) return JSON.stringify([digest, transportRpcUrl, live]);
  } catch { /* No current binding. */ }
  return null;
}
/** Creates message and transaction passes and public history (with record causes in `savedCauses`) for one unlock. Pass failures propagate as wallet refusals. */
export function createSessionBoundary({ address, pin, readStopped, liveness, innerSigner, rpcUrl, transportRpcUrl,
  indexedDB, locks = globalThis.navigator?.locks, clock, savedCauses = new Set() }) {
  const store = createDurableRecordStore({ indexedDB, locks });
  let fence;
  const walletFence = () => fence ??= createWalletFence({ walletId: address, locks, clock });
  const laneFence = (lane) => createWalletFence({ walletId: `${address}:${lane}`, locks, clock });
  // A transaction holds the wallet's lock and, inside it, one named after its lane; the lane's is released first. So a
  // tab can ask whether another one works on the same lane, whatever else the wallet is busy with.
  const transactionFence = (lane) => ({ owns: walletFence().owns, get connectionGeneration() { return walletFence().connectionGeneration; },
    run: (operationId, work) => walletFence().run(operationId, (capability) => laneFence(lane).run(operationId, () => work(capability))) });
  // Whether another tab works on this lane now. A browser that cannot tell counts as yes.
  async function laneHeld(lane) {
    try { return await laneFence(lane).held(); } catch { return true; }
  }
  let active = false, step = null, tail = null;
  // The store keeps at most one signed record in a lane.
  const signedRow = (rows) => rows.find(({ kind }) => kind === 'signed');
  async function callback(stage, work) {
    active = stage;
    try { return await work(); } finally { innerSigner.disarm(); active = false; }
  }
  // The running pass's authority and stop reads, then a synchronous check of the wallet, its approval and connection.
  async function authTail() {
    const own = tail;
    if (!own || !active) throw refuse('eb_effect_outside_stage');
    await own.checks.readAuthority();
    const stopped = await own.checks.stopped();
    return () => {
      const live = tail === own && active ? liveness() : 'eb_inner_unarmed', approved = own.checks.approval(own.revision);
      if (live !== true) return live;
      if (approved !== true) return approved || 'approval_consumed';
      if (own.checks.connectionDigest() !== own.digest) return 'tp1_local_binding_changed';
      return stopped === false || (stopped === true ? 'writes_stopped' : 'stop_check_invalid');
    };
  }
  async function history(lane) {
    const rows = await store.history(lane);
    if (!rows.length) return { lane, identity: null, hash: null, records: [] };
    const { operationId, pinVersion, approvalRevision } = rows[0], signed = signedRow(rows);
    const tuple = JSON.parse(lane);
    const hash = tuple[0] === 'msg' ? tuple[3] : signed ? JSON.parse(new TextDecoder().decode(signed.bytes)).hash : null;
    const records = rows.map(({ seq, kind, stage, passId, cause }) => ({ seq, kind, ...(stage && { stage }), passId,
      ...(savedCauses.has(cause?.code) && { cause: { code: cause.code } }) }));
    return { lane, identity: { operationId, pinVersion, approvalRevision }, hash, records };
  }
  // The saved transaction whose broadcast started and was not saved as accepted or withheld, or null.
  async function openBroadcast(lane) {
    const rows = await store.history(lane), last = rows.at(-1);
    if (!['broadcast-started', 'broadcast-unknown'].includes(last?.kind)) return null;
    const { hash, content } = JSON.parse(new TextDecoder().decode(signedRow(rows).bytes));
    return { hash, nonce: content.nonce };
  }
  // `passId` names the records of a transaction's pass; without it the pass makes its own.
  async function run({ lane, identity, passId, purpose, bytes, approval, approvalRefresh, approvedHash, prepare, sign, submit,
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
    const pass = createDurableEffectBoundary({ indexedDB, locks, clock, fence: transaction ? transactionFence(lane) : walletFence(), checks, newPassId: passId && (() => passId) });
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
      // The runtime reaches the effect transport through sendStep() and turns its refusal into an answer: rethrow it.
      const stage = (name, before, transmit) => ({ name, send: (handle, saved) => callback(name, async () => {
        let reported;
        step = { handle, stage: name, lane, bytes: Uint8Array.from(saved), report(error) { reported ??= { error }; },
          journalLock: (journalLane, work) => withWalletLock(journalLane, work, handle) };
        try {
          await before(Uint8Array.from(saved));
          return await (async () => transmit())().finally(() => { if (reported) throw reported.error; });
        } finally { step = null; }
      }) });
      const own = tail = { checks, revision: identity.approvalRevision, digest: checks.connectionDigest() };
      return pass.runPass({ ...identity, lane, approvedHash, prepare: prepare && (() => callback('sign', prepare)), sign: handle => callback('sign', async () => {
        const signed = await sign(handle, journalLock);
        signedText = JSON.stringify(signed) ?? '';
      }), stages: [stage('confirm', beforeConfirm, confirm), stage('broadcast', beforeBroadcast, broadcast)] }).finally(() => { if (tail === own) tail = null; });
    }
    // A submission still open at the deadline ends its stage unknown and frees the wallet. Its late answer is dropped.
    const request = { ...identity, lane, stages: [{ name: 'dispatch', send: (handle, signed) =>
      callback('dispatch', () => ebTransmit((saved) => withDeadline(submit(Array.from(saved, (b) => b.toString(16).padStart(2, '0')).join('')),
        BOUNDED_DEADLINE_MS, clock), handle)(signed)) }] };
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
    message: (spec) => run(spec, false), resume: (spec) => run(spec, true), history, openBroadcast, laneHeld,
    inCallback: () => Boolean(active), sendStep: () => step, authTail };
}
