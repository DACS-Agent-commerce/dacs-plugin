// The wallet of one approved step: opened from the keystore for this step alone and closed with it. The checks it is given and the installed
// client decide what is signed or sent. Nothing here keeps a key, a permit or a session between steps, and nothing is tried again.
import {AsyncLocalStorage} from 'node:async_hooks';
import {isAbsolute} from 'node:path';
import {normalizeDemosAddress, PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import {openKeystoreWalletSession} from '@kynesyslabs/dacs-client/node-wallet';
import {assertTp1Binding} from '@kynesyslabs/dacs/wire';

/** How long one pass may take, in milliseconds. The client accepts no longer one. */
export const PURCHASE_PASS_WINDOW_MS = 10_000;
/** What the client's keystore entry calls on its journal. */
const JOURNAL = ['get', 'put', 'entries', 'withWalletLock', 'appendUnderLock', 'withOwnedOrAcquiredLane'];
const STAGES = ['anchor', 'payment'], LIMITS = ['sessionCeilingOs', 'passCeilingOs'], WALLET = ['request', 'preparePaidWrite', 'authorizePaidWrite'];

const refusal = (code, details, cause) => Object.assign(new Error(code, cause && {cause}), {code}, details && {details});
const invalid = (field, cause) => refusal('purchase_composition_invalid', {field}, cause);
const closedNow = cause => refusal('purchase_composition_closed', undefined, cause);
const isFunction = value => typeof value === 'function', isObject = value => value !== null && typeof value === 'object', isText = value => typeof value === 'string' && value !== '';
const has = (value, ...names) => names.every(name => isFunction(value?.[name]));
const isAmount = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
const isWithin = (value, most) => isAmount(value) && isAmount(most) && BigInt(value) <= BigInt(most);
function isAddress(value) { try { return Boolean(normalizeDemosAddress(value)); } catch { return false; } }
/** A promise where a value is due is refused. Its own failure later must not end the program. */
const dropped = value => { if (value instanceof Promise) value.catch(() => {}); return value; };
/** Throws purchase_composition_invalid with the first name whose check failed. */
function requireAll(checks) { for (const [field, isValid] of Object.entries(checks)) if (!isValid) throw invalid(field); }

/**
 * Creates the one router between the seller transport and the wallet of the running pass. `withSession(effectBoundary, work)` runs `work` with
 * that boundary, and `signerFor(input, signer, options)` is that boundary's own. Outside such work, and once it has ended, `signerFor` throws
 * purchase_composition_invalid and the signer is not asked. The router holds no signer and no key.
 */
export function createStepBoundaryRouter() {
  const sessions = new AsyncLocalStorage();
  return Object.freeze({
    async withSession(effectBoundary, work) {
      const session = {effectBoundary};
      try { return await sessions.run(session, work); } finally { session.effectBoundary = null; }
    },
    signerFor(input, signer, options) {
      const boundary = sessions.getStore()?.effectBoundary;
      if (!boundary) throw invalid('signerFor');
      return boundary.signerFor(input, signer, options);
    },
  });
}

const bridgeScope = new AsyncLocalStorage();
/** Installs pass-scoped lookup on a mutable router draft `{withSession, trackStep, closing}` and returns frozen `{bridgeWalletFactory, getPublicAccount, getWriteProfile}`. */
export function stepBridgeFor(router) {
  requireAll({router: isObject(router), 'router.withSession': has(router, 'withSession'), 'router.trackStep': has(router, 'trackStep'), 'router.closing': has(router, 'closing')});
  const {withSession, trackStep, closing} = router, registered = new WeakMap();
  router.trackStep = composition => {
    const release = trackStep.call(router, composition), boundary = composition?.effectBoundary;
    let released = false;
    if (isObject(boundary)) registered.set(boundary, composition);
    return () => { if (!released) { released = true; if (isObject(boundary) && registered.get(boundary) === composition) registered.delete(boundary); release(); } };
  };
  router.withSession = (effectBoundary, work) => withSession.call(router, effectBoundary, () => {
    const scope = {router, effectBoundary};
    return bridgeScope.run(scope, async () => { try { return await work(); } finally { scope.effectBoundary = null; } });
  });
  const current = (field, ok) => {
    const scope = bridgeScope.getStore(), c = scope?.router === router && scope.effectBoundary ? registered.get(scope.effectBoundary) : undefined;
    if (!c || closing.call(router) || c.wallet?.isLocked?.() !== false || !ok(c)) throw invalid(field);
    return c;
  };
  // Only the factory's draft sees the transport, under the same live pass as its wallet.
  router.orderSource = () => current('orderSource', c => isFunction(c.transport?.rpc)).transport;
  return Object.freeze({ bridgeWalletFactory: o => current('bridgeWalletFactory', c => isFunction(c.walletFactory)).walletFactory(o),
    getPublicAccount: () => current('getPublicAccount', c => isFunction(c.wallet?.getPublicAccount)).wallet.getPublicAccount(),
    getWriteProfile: () => current('getWriteProfile', c => isFunction(c.wallet?.getWriteProfile)).wallet.getWriteProfile() });
}

/** The step's own values, with copies of its two lists, so that a later change by the caller has no effect. */
function checkedStep(lockOwner, {purchaseId, operationId, priceOs, stages, deadlineAt, approval, approve, startSending, synchronousChecks}) {
  const [kept, checks] = [stages, synchronousChecks].map(list => Object.freeze(Array.isArray(list) ? Array.from(list) : [undefined]));
  requireAll({
    lockOwner: isObject(lockOwner), purchaseId: isText(purchaseId), operationId: isText(operationId),
    stages: kept.every(stage => STAGES.includes(stage)) && new Set(kept).size === kept.length,
    priceOs: priceOs === undefined ? !kept.includes('payment') : typeof priceOs === 'bigint' && priceOs > 0n,
    deadlineAt: Number.isSafeInteger(deadlineAt) && deadlineAt > 0, approval: [1, 2, 'R'].includes(approval),
    approve: isFunction(approve), startSending: isFunction(startSending), synchronousChecks: checks.length === 2 && checks.every(isFunction),
  });
  return {purchaseId, operationId, priceOs, stages: kept, approve, startSending, synchronousChecks: checks};
}

/** The fee limits of the session and of its passes, asked for once. A payment's come from its saved purchase, which is read once before. */
function limitsOf({stepFeeCeilings, readOperation}, {purchaseId, operationId, priceOs, stages}) {
  let operation, limits;
  if (stages.includes('payment')) {
    try { operation = dropped(readOperation(purchaseId)); } catch (cause) { throw invalid('readOperation', cause); }
    if (operation?.id !== operationId) throw invalid('readOperation');
  }
  // The client's own refusal has a code and says more than this one.
  try { limits = {...dropped(stepFeeCeilings({stages, priceOs, operation}))}; } catch (error) { throw error?.code ? error : invalid('stepFeeCeilings', error); }
  requireAll(Object.fromEntries(LIMITS.map(field => [field, isWithin(limits[field], PAID_WRITE_FEE_CEILING_OS)])));
  return limits;
}

/**
 * Creates `openStepSession(lockOwner, step)`, which opens the wallet of one step and resolves its frozen {request, runStep, close,
 * preparePaidWrite, authorizePaidWrite}. The three wallet functions are the client's own. `closer` must provide `trackRenewal` along with
 * `trackStep`, `enterPass` and `closing`.
 * - A missing or malformed input throws purchase_composition_invalid with `details.field` before the keystore is read. So does a payment step
 *   without its saved purchase, and a fee limit above the installed one. A refusal of the client passes unchanged.
 * - `keystore.passphrase()` is asked once for each wallet, after every other check, and its answer is not kept. What it throws passes unchanged.
 * - runStep(work, {feeCeilingOs}) runs `work` in one pass, alone on the connection, under the step's fee limit or a lower one. After
 *   PURCHASE_PASS_WINDOW_MS a pass signs and sends nothing more. Right before each signature and each send the chain, the stop and the step's two
 *   checks are asked again.
 * - close() resolves once the session has closed, and is one close however often it is called. Later passes, and an opening or a pass while the
 *   purchase closes, refuse purchase_composition_closed.
 * An approved renewal of the operation is let go on every way out of its step once `openStepSession` runs; the caller still cancels an
 * approved renewal itself when the step is refused before the opener runs.
 */
export function createStepSessionOpener(inputs = {}) {
  const {owner, durableJournal, keystore, chain, stopped, clock, closer, router, stepFeeCeilings, readOperation} = inputs;
  const {identityRecord, listings, purchases, participantImplementations} = chain ?? {};

  function finalStop() {
    let isStopped;
    try { isStopped = dropped(stopped()); } catch (cause) { throw refusal('stop_check_failed', undefined, cause); }
    if (typeof isStopped !== 'boolean') throw refusal('stop_check_invalid');
    if (isStopped) throw refusal('writes_stopped');
  }

  async function openView(lockOwner, given, letGo) {
    requireAll({
      owner: has(owner, 'acquireConnectionFence', 'currentLocal', 'getContext'), durableJournal: has(durableJournal, ...JOURNAL),
      'keystore.path': isText(keystore?.path) && isAbsolute(keystore.path), 'keystore.passphrase': isFunction(keystore?.passphrase), 'keystore.address': isAddress(keystore?.address),
      'chain.identityRecord': isObject(identityRecord ?? null), 'chain.listings': has(listings, 'isRegistered'), 'chain.purchases': has(purchases, 'findByJobId'),
      'chain.participantImplementations': has(participantImplementations, 'entriesFor'), stopped: isFunction(stopped), clock: has(clock, 'now'),
      'router.signerFor': has(router, 'signerFor'), 'router.withSession': has(router, 'withSession'), stepFeeCeilings: isFunction(stepFeeCeilings), readOperation: isFunction(readOperation),
    });
    const step = checkedStep(lockOwner, given), {sessionCeilingOs, passCeilingOs} = limitsOf(inputs, step);
    if (closer.closing()) throw closedNow();
    const composition = await openKeystoreWalletSession({keystorePath: keystore.path, passphrase: keystore.passphrase(), expectedAddress: keystore.address, owner, journal: durableJournal,
      identityRecord, listings, purchases, participantImplementations, approve: step.approve, stopped, clock, feeCeilingOs: sessionCeilingOs});
    let release, ending;
    try {
      requireAll({wallet: has(composition.wallet, ...WALLET)});
      release = closer.trackStep(composition);
    } catch (error) {
      // The purchase began to close while the keystore opened. This session is not handed out.
      await composition.close().catch(cause => { error.cause ??= cause; });
      throw error;
    }

    async function runStep(work, {feeCeilingOs = passCeilingOs} = {}) {
      requireAll({work: isFunction(work), feeCeilingOs: isWithin(feeCeilingOs, passCeilingOs)});
      if (ending) throw closedNow();
      const leave = closer.enterPass();
      let fence;
      try {
        try { fence = await owner.acquireConnectionFence(); owner.currentLocal(); } catch (cause) { throw cause?.code === 'transport_closed' ? closedNow(cause) : cause; }
        if (ending || closer.closing()) throw closedNow();
        const pass = composition.effectPass({fence, deadline: clock.now() + PURCHASE_PASS_WINDOW_MS, synchronousChecks: step.synchronousChecks, feeCeilingOs,
          // The client awaits this before each signature and each request, and runs the two checks of the step after it.
          finalStop: async request => { finalStop(); await step.startSending(request); },
          refreshAuthority: () => assertTp1Binding(composition.binding, owner.currentLocal())});
        return await composition.runInEffectPass(pass, () => router.withSession(composition.effectBoundary, work));
      } finally { fence?.release(); leave(); }
    }
    const close = () => ending ??= (async () => { try { await composition.close(); } finally { release(); letGo(); } })();
    const {request, preparePaidWrite, authorizePaidWrite} = composition.wallet;
    return Object.freeze({request, runStep, close, preparePaidWrite, authorizePaidWrite});
  }

  return async function openStepSession(lockOwner, step) {
    requireAll(Object.fromEntries(['trackStep', 'enterPass', 'closing', 'trackRenewal'].map(name => [`closer.${name}`, has(closer, name)])));
    const letGo = step?.approval === 'R' ? closer.trackRenewal(step.operationId) : () => {};
    try { return await openView(lockOwner, step ?? {}, letGo); } catch (error) { letGo(); throw error; }
  };
}
