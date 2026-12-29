// Same-origin RPC relays for the EXPERIMENTAL embedded (extension-free) wallet. The native relay over the client's
// transport is described at createNativeRelayRouter; this note describes the simulated-loopback relay.
// Enabled only by DACS_EMBEDDED_WALLET_WRITES=simulated-loopback, which config
// accepts only with a loopback DACS_CHAIN_RPC_URL; production/live enabling is
// held for the independent security and live gates.
//
// Why it exists: the portal CSP is connect-src 'self', and the upstream
// @kynesyslabs/demosdk 4.0.35 sends every node call through axios to the
// Demos instance's rpc_url (set by its public connect(rpc_url)). Pointing that
// rpc_url at this route keeps the browser same-origin without CDN, CSP or
// axios changes. The browser keeps the key: it signs locally and this route
// only carries the SDK's own public request bodies.
//
// Narrow by construction:
//  - one fixed destination (the configured chain RPC), no redirects, timeout,
//    64 KiB request bodies and 4 MiB responses at most, no retry;
//  - only the SDK calls the embedded wallet makes: nodeCall getNetworkInfo,
//    getNetworkParameters, getAddressNonce, getLastBlockNumber, getTweet, and execute
//    confirmTx/broadcastTx (native send, identity change and the
//    storage-program create that publishes a seller listing; the fixture
//    validates each); anything else is refused with 403;
//  - the held testnet profile (DACS_EMBEDDED_WALLET_WRITES=testnet-held) never
//    mounts this relay, so nothing can reach a real node through it;
//  - every upstream answer must carry the fixture simulation header, else
//    nothing is passed through (409 not_simulated);
//  - upstream failure answers HTTP 500, never 502/503/504: the SDK's _doPost
//    automatically retries those statuses, and a broadcast whose outcome is
//    unknown must not be re-sent;
//  - only the SDK's identity/signature/timestamp auth headers are forwarded,
//    and only when well-formed; bodies and headers are never logged.
import express from 'express';
import { DEVNET_NATIVE_BINDING_PATH, DEVNET_NATIVE_RPC_PATH, rpcAuthRefusal, transferRefusal } from '@kynesyslabs/dacs-client';
import { isDevnetAgreementTransport } from '@kynesyslabs/dacs-client/node-wallet';
import { fetchBoundedJson, OutboundError } from '../util/http.mjs';
import { allowlistedCause } from '../util/allowlisted-cause.mjs';
import { AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES } from '../../public/portal/agreement-create-limits.mjs';
import { ALREADY_FORWARDED, RELAY_ACCESS_HEADER, RelayAccessError } from '../wallet/relay-access.mjs';
import { BOUNDED_DEADLINE_MS, withDeadline } from '../../public/portal/embedded-wallet/bounded-http.mjs';
import { JOURNAL_FULL_CODE, JOURNAL_FULL_MESSAGE, JOURNAL_FULL_RELAY_CAUSE } from '../wallet/relay-journal-room.mjs';
import { PAYMENT_WINDOW_ENDED, PAYMENT_WINDOW_ENDED_MESSAGE } from '../wallet/signed-relay-admission.mjs';
import { sameWallet } from '../wallet/signed-relay-request.mjs';
import { purchasePathHeld } from '../sdk/purchase-hold.mjs';
import { tp1ProfileAnswer } from './tp1-authority.mjs';

const PROFILE_PATH = '/portal/api/embedded-wallet/profile';

export const WALLET_RPC_PATH = '/portal/api/wallet-rpc';
// The header a simulated fixture chain puts on every answer (the client's chain reader checks the same name).
const SIMULATION_HEADER = 'x-dacs-simulation';
// A relay capability's form: 32 bytes in unpadded base64url.
const CAPABILITY_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const NODE_CALLS = new Set(['getNetworkInfo', 'getNetworkParameters', 'getAddressNonce', 'getLastBlockNumber', 'getTweet']);
const EXECUTE_EXTRAS = new Set(['confirmTx', 'broadcastTx']);
const AUTH_HEADERS = {
  identity: /^(ed25519|falcon|ml-dsa):(0x)?[0-9a-f]*$/i,
  signature: /^(0x)?[0-9a-f]*$/i,
  timestamp: /^[0-9]{0,16}$/,
};
const GITHUB_HANDLE = /^[A-Za-z0-9-]{1,39}$/;
const RESPONSE_LIMIT = 4 * 1024 * 1024;
// The wallet phases that need signed admission: the two signing phases and the claim of a confirmed hash for broadcast.
const SIGNED_BINDING_PHASES = new Set(['bind', 'signature', 'broadcast']);
const PLAIN_CODE = /^[a-z0-9_]{1,64}$/;
const WRITES_STOPPED = Object.freeze({ error: 'writes_stopped', message: 'writes are stopped while the stop file is present; readback stays available' });
const RELAY_BUSY_WAIT_MS = BOUNDED_DEADLINE_MS - 1000;
const LEASE_RELEASE_MS = 500;
const RELAY_BUSY = Object.freeze({ error: 'relay_busy', message: 'The node connection is in use right now. Nothing was signed or paid in this step. You can cancel this purchase.' });

class RelayBusy extends Error {
  constructor() { super(RELAY_BUSY.message); this.code = RELAY_BUSY.error; }
}
class RelayAborted extends Error {
  constructor() { super('request aborted'); this.code = 'relay_aborted'; }
}

// The relay's own stop, before a request is admitted. A stop met later, on the way to the node, keeps the answer that the outcome is unknown.
class RelayStopped extends Error {
  constructor() { super(WRITES_STOPPED.message); this.code = WRITES_STOPPED.error; }
}

function validateStoppedNow(stoppedNow) {
  if (stoppedNow === null) return () => false;
  if (typeof stoppedNow !== 'function' || Object.prototype.toString.call(stoppedNow) === '[object AsyncFunction]') {
    throw new TypeError('stoppedNow must be a synchronous function');
  }
  const check = () => { try { return stoppedNow() !== false; } catch { return true; } };
  let first;
  try { first = stoppedNow(); } catch { return check; }
  if (typeof first?.then === 'function') Promise.resolve(first).catch(() => {});
  if (typeof first !== 'boolean') throw new TypeError('stoppedNow must return a boolean synchronously');
  return check;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Which of the SDK's request bodies may pass, or null.
export function relayedCall(body) {
  const call = Array.isArray(body?.params) && body.params.length === 1 ? body.params[0] : null;
  if (!isObject(body) || !isObject(call)) return null;
  if (body.method === 'nodeCall' && typeof call.message === 'string' && NODE_CALLS.has(call.message)) return `nodeCall:${call.message}`;
  if (body.method === 'execute' && typeof call.extra === 'string' && EXECUTE_EXTRAS.has(call.extra) && isObject(call.data)) return `execute:${call.extra}`;
  return null;
}

const authHeaders = (req) => {
  const headers = {};
  for (const [name, pattern] of Object.entries(AUTH_HEADERS)) {
    const value = req.get(name);
    if (typeof value === 'string' && value.length <= 512 && pattern.test(value)) headers[name] = value;
  }
  return headers;
};

// The native relay's answer to a failed call: the relay's own refusal, the client's held-profile refusal, a refused
// RPC auth set (stale clock, replay, busy) or transfer as 409, and anything else as 500 (`unknown`), never retried.
// A confirmation or broadcast already taken for its grant is the one refusal with a code of its own, as its first request may
// have reached the node.
function relayFailure(res, error, unknown) {
  if (error instanceof RelayStopped) return res.status(409).json(WRITES_STOPPED);
  if (error instanceof RelayBusy) return res.status(409).json(error.leaseGranted === false ? { ...RELAY_BUSY, leaseGranted: false } : RELAY_BUSY);
  if (error instanceof RelayAccessError && error.causeCode === JOURNAL_FULL_RELAY_CAUSE) {
    return res.status(409).json({ error: JOURNAL_FULL_CODE, message: JOURNAL_FULL_MESSAGE });
  }
  if (error instanceof RelayAccessError && error.causeCode === PAYMENT_WINDOW_ENDED) {
    return res.status(409).json({ error: PAYMENT_WINDOW_ENDED, message: PAYMENT_WINDOW_ENDED_MESSAGE });
  }
  if (error instanceof RelayAccessError && error.causeCode === ALREADY_FORWARDED) {
    return res.status(error.httpStatus).json({ error: ALREADY_FORWARDED, message: 'this request was already taken for this grant; read back, never resend' });
  }
  if (error instanceof RelayAccessError) return res.status(error.httpStatus).json({ error: error.code, message: error.message });
  if (error?.code === 'profile_not_admitted') {
    const cause = allowlistedCause(error);
    return res.status(409).json({ error: error.code, message: error.message, ...(cause ? { cause } : {}) });
  }
  const refusal = rpcAuthRefusal(error) ?? transferRefusal(error);
  return refusal ? res.status(refusal[0]).json(refusal[1]) : res.status(500).json(unknown(error));
}

/** Returns the wallet origin guard. Non-browser callers may omit Origin. */
export { originGuard as sameOrigin };
const originGuard = (config) => (req, res, next) => (!req.get('origin') || req.get('origin') === config.publicOrigin ? next() : res.status(403).json({ error: 'wrong_origin' }));

// The embedded wallet's profile answer without a simulated chain: the testnet pin (testnet-tp1) with its record and URLs,
// the held testnet profile (writes stay off, so the portal can say why nothing can be sent), or writes off. Public and
// non-secret. The portal page opens no wallet until it has read one of these.
function embeddedProfileAnswer(config) {
  const tp1Profile = tp1ProfileAnswer(config);
  if (tp1Profile) return tp1Profile;
  const testnet = config.embeddedWalletTestnet;
  if (testnet?.profile !== 'held') return { writes: 'off' };
  return {
    writes: 'off',
    testnet: {
      profile: 'held',
      executable: false,
      network: testnet.network,
      reason: 'held. The external security review is on hold. Live gates are not met; no testnet writes in this build.',
      gates: ['external-security-review', 'live-wallet-compatibility', 'testnet-network-identity', 'human-approval'],
    },
  };
}

// Each passive buyer call uses a registered keyless view; signed calls use the registered signed transport. The public profile comes from the process binding.
// Every call needs a relay capability (src/wallet/relay-access.mjs) in the x-dacs-relay-access header, checked before the
// body is parsed and again just before the transport is called, after any wait behind the same purchase's earlier call.
// Retained readback and lease return survive expiry. The keyless route refuses lease release before selecting a view; a fixed
// registered transport still takes it. Bind, signature, broadcast claims and execute are refused 403 unless the router has
// signed admission and the registered
// transport. Then each one is admitted once at its turn in the purchase's queue and sent to that transport in the same tick;
// the purchase hold refuses them first. Bodies are capped at 64 KiB, except a live Agreement CREATE grant on
// DEVNET_NATIVE_RPC_PATH while writes are open (up to 200 KiB, AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES);
// failures are never 502/503/504, never retried, and never logged with a capability.
// With a resolver, as the app mounts it, it also answers the embedded-wallet profile route; with a fixed transport, only
// for the testnet pin (tp1ProfileAnswer).
//
// Every capability call also needs the request's own account proof (`requestAccount`), and that account must be the
// capability's: the owner of its purchase and of the wallet the purchase is bound to. The proof is read before the queue, at the
// turn, before the transport is called and before the answer leaves. A missing, failed or foreign proof is the capability's own
// refusal.
function createNativeRelayRouter({ config, logger, nativeTransport, nativeTransportFor, nativeProfile, relayAccess, requestAccount, operations, accounts, signedAdmission, signedTransport, isStopped = () => false, busyWaitMs = RELAY_BUSY_WAIT_MS, now = () => Date.now() }) {
  if (nativeTransport !== null && (nativeTransportFor !== null || !isDevnetAgreementTransport(nativeTransport))) {
    throw new TypeError('the native wallet relay requires one registered transport or one resolver');
  }
  if (signedTransport !== null && (nativeTransportFor === null || !isDevnetAgreementTransport(signedTransport))) {
    throw new TypeError('the signed relay requires the resolver and the registered transport');
  }
  if (!relayAccess) throw new TypeError('the native wallet relay requires relayAccess');
  if ([requestAccount, operations?.get, accounts?.walletOwner].some((part) => typeof part !== 'function')) {
    throw new TypeError('the native wallet relay requires requestAccount, operations and accounts');
  }
  const router = express.Router();
  const profile = nativeTransportFor ? embeddedProfileAnswer(config) : tp1ProfileAnswer(config);
  if (profile) router.post(PROFILE_PATH, (_req, res) => res.json(profile));
  // Signed admission hashes the exact bytes the parser read.
  const json = express.json({ limit: '64kb', verify: (req, _res, bytes) => { req.rawBody = bytes; } });
  const createJson = express.json({ limit: AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES, verify: (req, _res, bytes) => { req.rawBody = bytes; } });
  const sameOrigin = originGuard(config);
  const presented = (req) => req.get(RELAY_ACCESS_HEADER);
  // Checked before the body is parsed, so a caller without a capability never gets a body read.
  const capabilityShape = (req, res, next) => (CAPABILITY_SHAPE.test(presented(req) ?? '') ? next() : relayFailure(res, new RelayAccessError()));
  // One queue per purchase: a call reaches the transport only after the purchase's earlier call settled.
  const queues = new Map();
  // Who uses the node connection: the call or lease of one purchase, or null. Each call works on the object it took itself and ends
  // the shared one only while it is still that object.
  let holder = null;
  // The calls that want the connection, in the order they came. Each keeps its place until it takes the connection or leaves.
  const line = [];
  const wakeLine = () => { for (const place of [...line]) place.wake?.(); };
  function endHolder(own) {
    clearTimeout(own.timer);
    if (holder !== own) return;
    holder = null;
    wakeLine();
  }
  // Ends a lease at its own end, unless a call of its purchase is under way.
  function scheduleExpiry(own) {
    if (holder !== own || own.busy > 0 || !Number.isFinite(own.expiresAt)) return;
    clearTimeout(own.timer);
    const delay = own.expiresAt - now();
    if (delay <= 0) return endHolder(own);
    own.timer = setTimeout(() => scheduleExpiry(own), delay).unref();
  }
  const isBusy = () => {
    if (holder && holder.busy === 0 && holder.expiresAt <= now()) endHolder(holder);
    return holder !== null;
  };
  // Takes the connection for one bind or signature and returns the account that `proof` named last, with the call's own holder object.
  // Everything that waits comes before the check. "It is free", "this call is the next" and "it is mine" are one step.
  async function takeConnection(request, signal, proof, phase) {
    const { access } = request;
    if (signal.aborted) throw new RelayAborted();
    const place = { deadline: Date.now() + busyWaitMs, wake: null };
    // One deadline covers every account proof and wait for the line to move.
    let timer, onAbort;
    const interrupted = new Promise((_, reject) => {
      onAbort = () => reject(new RelayAborted());
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => reject(new RelayBusy()), busyWaitMs);
    });
    line.push(place);
    try {
      for (;;) {
        const account = await Promise.race([proof(), interrupted]);
        if (signal.aborted) throw new RelayAborted();
        if (Date.now() >= place.deadline) throw new RelayBusy();
        if (!isBusy() && line[0] === place) {
          const own = holder = { operationId: access.operationId, expiresAt: Infinity, busy: 1, timer: null };
          return [account, own];
        }
        // A payment that may be out is not answered as busy, so it does not wait either.
        signedAdmission.refuseAfterBroadcast?.(access, request);
        const changed = new Promise(resolve => { place.wake = resolve; });
        await Promise.race([changed, interrupted]);
        place.wake = null;
      }
    } catch (error) {
      if (error instanceof RelayBusy) {
        signedAdmission.refuseAfterBroadcast?.(access, request);
        if (phase === 'signature' && signedAdmission.signatureNotAdmitted?.(access) === true) error.leaseGranted = false;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      line.splice(line.indexOf(place), 1);
      wakeLine();
    }
  }
  function inQueue(operationId, work) {
    const run = (queues.get(operationId) ?? Promise.resolve()).then(work);
    const tail = run.then(() => {}, () => {});
    queues.set(operationId, tail);
    tail.then(() => { if (queues.get(operationId) === tail) queues.delete(operationId); });
    return run;
  }
  // The account that the request's own proof names now, or null.
  const provenAccount = async (req, res) => { try { return await requestAccount(req, res); } catch { return null; } };
  // `access` when `account` is its account and still owns its purchase and the wallet that purchase is bound to.
  function ownedBy(account, access) {
    if (account === null || access.accountId !== account) throw new RelayAccessError();
    const operation = operations.get(access.accountId, access.operationId);
    if (operation?.kind !== 'purchase' || operation.terms?.buyer?.wallet !== access.wallet || accounts.walletOwner(access.wallet) !== access.accountId) throw new RelayAccessError();
    return access;
  }
  function sameAccess(access, first) {
    if (access.operationId !== first.operationId || access.accountId !== first.accountId || access.wallet !== first.wallet) throw new RelayAccessError();
    return access;
  }
  // What `work` gives once `check` has passed after it; a failed check drops the result or the error.
  async function checkedAfter(work, check) {
    try { return await work(); } finally { await check(); }
  }
  async function relayed(req, res, { wallet, phase, hash }, call) {
    const admit = () => {
      const access = relayAccess.admit({ presented: presented(req), wallet, phase });
      if (phase === 'rpc' && !access.live) throw new RelayAccessError();
      return access;
    };
    // A fresh proof, then the capability and the stores in the same tick.
    const confirm = async () => ownedBy(await provenAccount(req, res), admit());
    const first = await confirm(), again = async () => sameAccess(await confirm(), first);
    return inQueue(first.operationId, async () => {
      const access = await again();
      if (nativeTransport) return checkedAfter(() => call(nativeTransport), again);
      if (!nativeProfile) throw new RelayAccessError();
      const request = { phase, hash, admit };
      try {
        const view = await nativeTransportFor(access, request);
        if (!isDevnetAgreementTransport(view)) throw new RelayAccessError();
        await again();
        request.check();
        try { return await call(view); }
        finally {
          request.check();
          if (request.verify) await request.verify();
        }
      } finally {
        await request.close?.();
        await again();
        request.check?.();
      }
    });
  }
  // The readback link may have expired. The account and purchase must still agree when the return reaches the queue.
  async function giveBack(req, res, { address, leaseHash }) {
    if (typeof address !== 'string' || typeof leaseHash !== 'string' || !/^[a-f0-9]{64}$/.test(leaseHash)
      || Object.keys(req.body).length !== 3) throw new RelayAccessError();
    const check = async () => ownedBy(await provenAccount(req, res),
      relayAccess.admit({ presented: presented(req), wallet: address, phase: 'readback' }));
    const first = await check();
    return inQueue(first.operationId, async () => {
      const access = sameAccess(await check(), first);
      if (typeof signedAdmission?.giveBackLease !== 'function') {
        throw Object.assign(new RelayAccessError(), { causeCode: 'give_back_unavailable' });
      }
      return signedAdmission.giveBackLease({ access, address, leaseHash });
    });
  }

  // A signed call: the hold, the stop check, the exact Origin, the account proof and a live capability before the queue; the proof,
  // the stop check and the capability again, then admission once at the turn (it burns the authentication), then `send` in the same tick.
  // A stop throws RelayStopped; every other refusal before the send is RelayAccessError. A proof lost after it drops the answer and leaves the outcome unknown, never refused.
  async function signedRelayed(req, res, { wallet, phase }, admitSigned, send) {
    if (purchasePathHeld()) throw Object.assign(new RelayAccessError(), { causeCode: 'purchase_path_held' });
    // Asked once before the queue, on the RPC path before the body is read, and again at the turn.
    if (req.writesStopped ?? isStopped()) throw new RelayStopped();
    if (req.get('origin') !== config.publicOrigin) throw new RelayAccessError();
    const headers = { identity: req.get('identity'), timestamp: req.get('timestamp'), signature: req.get('signature') };
    const admit = () => {
      const access = relayAccess.admit({ presented: presented(req), wallet, phase });
      if (!access.live) throw new RelayAccessError();
      return access;
    };
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.once('close', onClose);
    const first = ownedBy(await provenAccount(req, res), admit());
    try {
      return await inQueue(first.operationId, async () => {
        const request = { access: first, rawBody: req.rawBody, body: req.body, headers };
        const proof = () => provenAccount(req, res);
        const [account, own] = phase === 'bind' || phase === 'signature' ? await takeConnection(request, abort.signal, proof, phase) : [await proof(), null];
        let access, requestHash, receipt;
        try {
          if (abort.signal.aborted) throw new RelayAborted();
          if (isStopped()) throw new RelayStopped();
          access = sameAccess(ownedBy(account, admit()), first);
          ({ requestHash, receipt } = admitSigned({ ...request, access }));
        } catch (error) {
          if (own) endHolder(own);
          throw error;
        }
        return checkedAfter(() => send({ access, headers, requestHash, receipt, signal: abort.signal, own }), async () => {
          if (await provenAccount(req, res) !== access.accountId) throw Object.assign(new Error('the account proof ended before the answer'), { code: 'account_proof_ended' });
        });
      });
    } finally {
      res.removeListener('close', onClose);
    }
  }
  // The lease of a signature answer is recorded before the answer leaves; a refused record drops the answer.
  const signedBinding = (body) => async ({ access, headers, signal, own }) => {
    if (body.phase === 'bind') {
      try { return await signedTransport.walletBinding(body, headers); }
      finally { endHolder(own); }
    }
    if (body.phase === 'signature') {
      let answer;
      try {
        answer = await signedTransport.walletBinding(body, headers);
        if (signal?.aborted) throw new RelayAborted();
        own.expiresAt = Number.isSafeInteger(answer?.expiresAt) ? answer.expiresAt : now() + 30_000;
        try {
          signedAdmission.recordLease({ access, leaseId: answer?.leaseId });
          own.capabilityHash = access.capabilityHash;
        } catch { throw new Error('signature permission outcome unknown'); }
      } catch (error) {
        // Keep the connection until the client returns the unsaved lease or its release budget ends.
        try {
          if (typeof answer?.leaseId === 'string') {
            await withDeadline(signedTransport.walletBinding({ phase: 'release', address: body.address, leaseId: answer.leaseId }, {}), LEASE_RELEASE_MS);
          }
        } catch {
          logger?.warn('native_wallet_lease_release_failed', { phase: 'signature' });
        } finally {
          endHolder(own);
        }
        throw error;
      }
      own.busy = 0;
      scheduleExpiry(own);
      return answer;
    }
    return signedTransport.walletBinding(body, headers);
  };
  const signedExecute = (body) => async ({ access, headers, requestHash }) => {
    // The lease of this purchase, while it still holds the connection: it does not end under its own call.
    const own = holder?.operationId === access.operationId ? holder : null;
    if (own) { own.busy += 1; clearTimeout(own.timer); }
    try {
      return await signedTransport.rpc(body, headers,
        { currentAuthorization: signedAdmission.currentAuthorization({ access, requestHash, nativeTransport: signedTransport }) });
    } finally {
      if (own) {
        own.busy -= 1;
        if (body.params?.[0]?.extra === 'broadcastTx') endHolder(own);
        else scheduleExpiry(own);
      }
    }
  };
  // Logs only the phase and a plain cause code: admission's own cause for a refusal, else the transport's code.
  function signedRefused(phase, error) {
    const code = error instanceof RelayAccessError ? error.causeCode : error?.code;
    logger?.warn('native_wallet_signed_refused', { phase, cause: PLAIN_CODE.test(code ?? '') ? code : 'signed_relay_refused' });
  }

  router.post('/portal/api/devnet-native-wallet-profile', sameOrigin, (_req, res) => {
    if (nativeTransport) return res.json(nativeTransport.profile(config.publicOrigin));
    return nativeProfile ? res.json(nativeProfile) : relayFailure(res, new RelayAccessError());
  });
  router.get(DEVNET_NATIVE_RPC_PATH, (_req, res) => res.json({ result: 200, response: { relay: 'dacs-native-only', profile: 'devnet-native' } }));
  router.post(DEVNET_NATIVE_BINDING_PATH, sameOrigin, capabilityShape, json, async (req, res) => {
    const body = isObject(req.body) ? req.body : {};
    const { phase, address, hash } = body;
    if (phase === 'give-back') {
      try { return res.json(await giveBack(req, res, body)); }
      catch (error) {
        if (error?.causeCode === 'give_back_unavailable') return res.status(409).json({ error: 'give_back_unavailable' });
        return res.status(403).json({ error: 'relay_access_denied' });
      }
    }
    // Lane-resolution proofs are server-only (cancel/settlement); the browser reads back {phase,address,hash}.
    if (['failedNonceFence', 'consumedByHash'].some((name) => Object.hasOwn(body, name))) return res.status(400).json({ error: 'invalid_params' });
    if (signedAdmission && SIGNED_BINDING_PHASES.has(phase)) {
      try {
        return res.json(await signedRelayed(req, res, { wallet: address, phase }, signedAdmission.admitBinding, signedBinding(body)));
      } catch (error) {
        if (error instanceof RelayAborted && (res.writableEnded || res.destroyed)) return undefined;
        signedRefused(phase, error);
        return relayFailure(res, error, () => ({ error: 'network_binding_unavailable', message: 'native transport binding failed or its outcome is unknown; nothing is retried' }));
      }
    }
    try {
      // A broadcast claim can authorize a send. Like bind and signature it requires signed admission.
      if (phase !== 'readback' && !(nativeTransport && phase === 'release')) throw new RelayAccessError();
      if (nativeTransportFor && (typeof address !== 'string' || Object.keys(body).length !== 3)) throw new RelayAccessError();
      return res.json(await relayed(req, res, { wallet: address, phase, hash }, view => phase === 'readback'
        ? view.binding({ phase, address, hash }) : view.walletBinding(body, authHeaders(req))));
    } catch (error) {
      logger?.info('native_wallet_binding_held', { code: error.code ?? 'unavailable' });
      return relayFailure(res, error, (cause) => ({ error: cause.code ?? 'network_binding_unavailable', message: 'native transport binding/readback is held; nothing is retried' }));
    }
  });
  // On DEVNET_NATIVE_RPC_PATH the request body limit rises from 64 KiB to 200 KiB only for a live Agreement CREATE grant
  // owned by this request's account and wallet. Uses up, admits and saves nothing; full checks run after parsing.
  // While writes are stopped it reads no account and answers false. signedRelayed takes this answer of the stop.
  async function allowsLargeCreateRpc(req, res) {
    if (!signedAdmission || typeof signedAdmission.hasLiveCreateGrant !== 'function' || purchasePathHeld()) return false;
    req.writesStopped = isStopped();
    if (req.writesStopped || req.get('origin') !== config.publicOrigin) return false;
    const identity = req.get('identity');
    if (typeof identity !== 'string' || !/^ed25519:/i.test(identity)) return false;
    try {
      const access = relayAccess.admit({ presented: presented(req), wallet: null, phase: 'rpc' });
      if (!access.live || !sameWallet(identity.slice('ed25519:'.length), access.wallet)) return false;
      ownedBy(await provenAccount(req, res), access);
      return signedAdmission.hasLiveCreateGrant(access);
    } catch { return false; }
  }
  const rpcJson = async (req, res, next) => ((await allowsLargeCreateRpc(req, res)) ? createJson : json)(req, res, next);
  const executeUnknown = () => ({ result: 500, response: 'native transport held or outcome unknown; read back, never resend', require_reply: false, extra: null });
  router.post(DEVNET_NATIVE_RPC_PATH, sameOrigin, capabilityShape, rpcJson, async (req, res) => {
    if (signedAdmission && req.body?.method === 'saveKey') {
      try {
        const key = { phase: 'rpc', wallet: req.body.content?.from };
        const save = request => {
          if (!isBusy() || holder.capabilityHash !== request.access.capabilityHash) throw new RelayAccessError();
          return { receipt: signedAdmission.saveKey({ ...request, leaseMs: holder.expiresAt - now() }) };
        };
        return res.json(await signedRelayed(req, res, key, save, ({ receipt }) => receipt));
      } catch (error) {
        signedRefused('saveKey', error);
        return relayFailure(res, error, () => ({ error: 'key_save_unavailable' }));
      }
    }
    const method = relayedCall(req.body);
    if (signedAdmission && method?.startsWith('execute:')) {
      try {
        return res.json(await signedRelayed(req, res, { wallet: null, phase: 'rpc' }, signedAdmission.admitExecute, signedExecute(req.body)));
      } catch (error) {
        signedRefused(method.slice('execute:'.length), error);
        return relayFailure(res, error, executeUnknown);
      }
    }
    try {
      if (!method?.startsWith('nodeCall:') || method === 'nodeCall:getTweet') throw new RelayAccessError();
      const wallet = method === 'nodeCall:getAddressNonce' ? req.body.params[0].data?.address : null;
      if (method === 'nodeCall:getAddressNonce' && typeof wallet !== 'string') throw new RelayAccessError();
      return res.json(await relayed(req, res, { wallet, phase: 'rpc' }, view => view.rpc(req.body, authHeaders(req))));
    } catch (error) {
      logger?.info('native_wallet_rpc_held', { code: error.code ?? 'unavailable' });
      return relayFailure(res, error, executeUnknown);
    }
  });
  return router;
}

/**
 * Returns one native router with a per-session resolver, separate native profile and embedded-wallet profile
 * route, or with a fixed registered transport and that route only for the testnet pin. With the resolver,
 * `signedAdmission` and `signedTransport` (the registered transport admission checks)
 * together turn on the signed phases; with both null they stay refused. Either native router also takes
 * `requestAccount(req, res)` (resolves the request's own existing account or null), the operation store and the account service.
 * Throws TypeError for conflicting transports, missing access or one of those three, only one of the two signed options,
 * signed options without the resolver, or an unregistered signedTransport.
 * Without a transport the embedded wallet keeps its profile route and configured simulated or held routes.
 */
export function createWalletRpcRouter({ config, fetchImpl = globalThis.fetch, logger, offlineAgreementBroker = null,
  nativeTransport = null, nativeTransportFor = null, relayAccess = null, nativeProfile = null, requestAccount = null, operations = null, accounts = null,
  signedAdmission = null, signedTransport = null, stoppedNow = null, busyWaitMs, now }) {
  const isStopped = validateStoppedNow(stoppedNow);
  if ((signedAdmission === null) !== (signedTransport === null)) throw new TypeError('signed relay needs both signedAdmission and signedTransport');
  if (signedTransport !== null && nativeTransport === null && nativeTransportFor === null) throw new TypeError('the signed relay requires the native wallet relay');
  if (nativeTransport !== null || nativeTransportFor !== null) {
    return createNativeRelayRouter({ config, logger, nativeTransport, nativeTransportFor, relayAccess, nativeProfile, requestAccount, operations, accounts, signedAdmission, signedTransport, isStopped, busyWaitMs, now });
  }
  const router = express.Router();
  const enabled = config.embeddedWallet?.writes === 'simulated-loopback' && Boolean(config.chain);
  const rpcUrl = enabled ? config.chain.rpcUrl : null;
  const rpcOrigin = enabled ? new URL(rpcUrl).origin : null;
  const json = express.json({ limit: '64kb' });

  // Public, non-secret description of what this server enables.
  router.post(PROFILE_PATH, (_req, res) => {
    if (!enabled) return res.json(embeddedProfileAnswer(config));
    return res.json({
      writes: 'simulated-loopback',
      rpcUrl: `${config.publicOrigin}${WALLET_RPC_PATH}`,
      network: config.chain.network,
      evidenceMode: 'simulated-fixture',
      githubLookup: Boolean(config.embeddedWallet.githubApiOrigin),
      label: 'SIMULATED loopback fixture (not Demos testnet)',
      capabilities: { payment: true, identity: config.identityWrites === 'simulated-fixture-only', publication: false },
      ...(offlineAgreementBroker ? { agreementBroker: offlineAgreementBroker.profile } : {}),
    });
  });

  if (!enabled) return router;

  // The SDK's Demos.connect(rpc_url) only needs an HTTP 200 here.
  router.get(WALLET_RPC_PATH, (_req, res) => res.json({ result: 200, response: { relay: 'dacs-embedded-wallet', profile: 'simulated-loopback' } }));

  async function upstream(url, init) {
    let simulated = false;
    const observing = async (input, options) => {
      const response = await fetchImpl(input, options);
      if (response.headers.get(SIMULATION_HEADER)) simulated = true;
      return response;
    };
    const body = await fetchBoundedJson(url, { ...init, fetchImpl: observing, timeoutMs: config.chain.timeoutMs, maxBytes: RESPONSE_LIMIT, expectedOrigin: new URL(url).origin });
    return { body, simulated };
  }

  // A write (execute) is forwarded only after an earlier relayed answer from
  // this chain carried the simulation header; reads establish it first.
  let fixtureObserved = false;
  router.post(WALLET_RPC_PATH, json, async (req, res) => {
    const kind = relayedCall(req.body);
    if (!kind) return res.status(403).json({ result: 403, response: 'not relayed', require_reply: false, extra: null });
    if (kind.startsWith('execute:') && isStopped()) {
      logger?.warn('wallet_rpc_writes_stopped', { call: kind });
      return res.status(409).json(WRITES_STOPPED);
    }
    if (kind.startsWith('execute:') && !fixtureObserved) {
      return res.status(409).json({ result: 409, response: 'not_simulated: the configured chain has not been observed as a simulated fixture', require_reply: false, extra: null });
    }
    const headers = {};
    for (const [name, pattern] of Object.entries(AUTH_HEADERS)) {
      const value = req.get(name);
      if (typeof value === 'string' && value.length <= 512 && pattern.test(value)) headers[name] = value;
    }
    try {
      const { body, simulated } = await upstream(rpcUrl, { method: 'POST', body: req.body, headers });
      if (!simulated) {
        logger?.warn('wallet_rpc_not_simulated', { call: kind, rpcOrigin });
        return res.status(409).json({ result: 409, response: 'not_simulated: the configured chain is not a simulated fixture', require_reply: false, extra: null });
      }
      fixtureObserved = true;
      return res.json(body);
    } catch (error) {
      logger?.info('wallet_rpc_upstream_failed', { call: kind, kind: error instanceof OutboundError ? error.kind : 'error' });
      return res.status(500).json({ result: 500, response: 'relay: the configured chain did not answer; the outcome of a sent request is unknown', require_reply: false, extra: null });
    }
  });

  // GitHub user lookup that SDK 4.0.35 addGithubIdentity performs directly
  // against api.github.com (GET /users/<name> -> login, id). The portal CSP
  // forbids that origin, so in this simulated profile the server reads the one
  // configured loopback origin instead and returns only {login, id}.
  router.post(`${WALLET_RPC_PATH}/github-user`, json, async (req, res) => {
    const origin = config.embeddedWallet.githubApiOrigin;
    if (!origin) return res.status(503).json({ error: 'not_configured', message: 'GitHub user lookup is not configured for the simulated profile' });
    const username = String(req.body?.username ?? '');
    if (!GITHUB_HANDLE.test(username)) return res.status(400).json({ error: 'invalid_username', message: 'not a GitHub handle' });
    try {
      const { body, simulated } = await upstream(`${origin}/users/${encodeURIComponent(username)}`, { method: 'GET' });
      if (!simulated) return res.status(409).json({ error: 'not_simulated', message: 'the configured GitHub lookup is not a simulated fixture' });
      if (typeof body?.login !== 'string' || !GITHUB_HANDLE.test(body.login) || !Number.isSafeInteger(body?.id)) {
        return res.status(500).json({ error: 'invalid_response', message: 'GitHub user lookup returned an unexpected shape' });
      }
      return res.json({ login: body.login, id: body.id });
    } catch (error) {
      const status = error instanceof OutboundError && error.kind === 'not-found' ? 404 : 500;
      return res.status(status).json({ error: status === 404 ? 'not_found' : 'upstream_unavailable', message: 'GitHub user lookup failed' });
    }
  });

  return router;
}
