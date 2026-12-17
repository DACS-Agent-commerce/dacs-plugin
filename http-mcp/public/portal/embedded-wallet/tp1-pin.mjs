// The embedded wallet's testnet pin (TP-1). A server announces the testnet-tp1
// profile; the wallet admits it only when it names exactly the network, chain
// identity and pin version of the browser's own record copy
// (../tp1-identity-record.mjs). Before anything is signed or relayed, the pin
// reads the server's unsigned authority route and admits its answer only when
// it equals the record, carries the record copy's digest and was observed less
// than TP1_AUTHORITY_MAX_AGE_MS ago. Each later binding answer of a native send
// is compared with the record again. The record copy is the only authority: a
// server answer, URL or stored value can at most equal it.
import { TP1_IDENTITY_RECORD, TP1_IDENTITY_RECORD_DIGEST } from '../tp1-identity-record.mjs';

export const TP1_TRANSPORT_PROFILE = 'testnet-tp1';
export const TP1_EVIDENCE_MODE = 'testnet-tp1-pinned';
export const TP1_AUTHORITY_PATH = '/portal/api/tp1/authority';
export const TP1_AUTHORITY_MAX_BYTES = 4096;
export const TP1_AUTHORITY_DEADLINE_MS = 10_000;
/** How old an authority reading may be, both from the browser's read and from the server's observation; the route uses the same bound. */
export const TP1_AUTHORITY_MAX_AGE_MS = 10_000;
/** The one message of every pin refusal; no server text or cause is copied into it. */
export const TP1_PIN_REFUSAL_MESSAGE = 'the testnet authority could not be verified; nothing was signed or relayed';

const ANNOUNCED_KEYS = Object.freeze(['authorityUrl', 'bindingUrl', 'chainIdentity', 'network', 'pinVersion', 'profile', 'rpcUrl']);
const AUTHORITY_KEYS = Object.freeze(['chainIdentity', 'network', 'observedAt', 'pinVersion', 'profile', 'recordDigest']);
export const RELAY_ACCESS_HEADER = 'x-dacs-relay-access';
const ANNOUNCED_PATHS = Object.freeze({ rpcUrl: '/portal/api/devnet-native-wallet-rpc', bindingUrl: '/portal/api/devnet-native-wallet-binding', authorityUrl: TP1_AUTHORITY_PATH });
const PAGE_ORIGIN = /^https?:\/\/[^/?#@]+$/;
const TP1_CODE = /^tp1_[a-z0-9_]{1,59}$/;
// The fixture chain identity each approved transport was read with; createTp1Pin takes only these transports.
const fixtureOfApproved = new WeakMap();

/** A pin refusal: `code` is a tp1_* code and the message is TP1_PIN_REFUSAL_MESSAGE; `cause`, when given, stays on the error only. */
export class Tp1PinError extends Error {
  constructor(code, cause) {
    super(TP1_PIN_REFUSAL_MESSAGE, cause === undefined ? undefined : { cause });
    this.code = code;
  }
}

const hasExactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === keys.join();
const matchesRecord = (value) => value.network === TP1_IDENTITY_RECORD.network && value.chainIdentity === TP1_IDENTITY_RECORD.chainIdentity
  && value.pinVersion === TP1_IDENTITY_RECORD.pinVersion;

/**
 * Reads an announced testnet-tp1 profile (an object) for the page at `origin`. Returns a frozen transport, never null:
 * approved `{ profile, network, chainIdentity, pinVersion, rpcUrl, bindingUrl, authorityUrl, held: false, devnetNative:
 * true, tp1: true }`, or refused `{ profile, network, held: true, refused }`. The refusal is tp1_identity_fixture for the
 * fixture chain identity, tp1_profile_malformed for any other key set, profile or URL than the seven announced members
 * with the page's origin and fixed paths, and tp1_identity_unapproved when they differ from the record copy.
 */
export function readTp1Transport(candidate, origin, fixtureChainIdentity) {
  const network = typeof candidate.network === 'string' && candidate.network ? candidate.network : 'unconfigured';
  const refused = (code) => Object.freeze({ profile: TP1_TRANSPORT_PROFILE, network, held: true, refused: code });
  if (candidate.chainIdentity === fixtureChainIdentity) return refused('tp1_identity_fixture');
  if (!hasExactKeys(candidate, ANNOUNCED_KEYS) || candidate.profile !== TP1_TRANSPORT_PROFILE || typeof origin !== 'string' || !PAGE_ORIGIN.test(origin)
    || Object.entries(ANNOUNCED_PATHS).some(([key, path]) => candidate[key] !== `${origin}${path}`)) return refused('tp1_profile_malformed');
  if (!matchesRecord(candidate)) return refused('tp1_identity_unapproved');
  const { profile, chainIdentity, pinVersion, rpcUrl, bindingUrl, authorityUrl } = candidate;
  const approved = Object.freeze({ profile, network, chainIdentity, pinVersion, rpcUrl, bindingUrl, authorityUrl, held: false, devnetNative: true, tp1: true });
  fixtureOfApproved.set(approved, fixtureChainIdentity);
  return approved;
}

// Reads a reply body as text, refusing it as soon as it passes TP1_AUTHORITY_MAX_BYTES.
async function readCappedText(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '', size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > TP1_AUTHORITY_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error('the authority answer is over the byte limit');
    }
    text += decoder.decode(value, { stream: true });
  }
}

/**
 * Creates the pin of an approved transport from readTp1Transport (throws TypeError for any other). `clock.now()` is its
 * time and `setTimer`/`clearTimer` its deadline timer. Returns `{ ensure, refresh, check, digest, generation, reset, setRelayAccess, relayHeaders }`:
 * ensure() resolves the cached binding while it is fresh and otherwise reads the authority route; refresh() always
 * reads; check(binding) returns a binding answer whose network, chain identity and pin version equal the record;
 * digest() names the cached binding and its generation; generation() counts dropped bindings; reset() drops the binding and relay access.
 * Every refusal is a Tp1PinError: tp1_binding_required, tp1_authority_timeout, tp1_authority_failed, tp1_authority_stale,
 * tp1_identity_fixture, tp1_identity_unapproved, tp1_local_binding_changed or the server's own tp1_* code.
 */
export function createTp1Pin({ transport, fetchImpl = fetch, clock = { now: () => Date.now() }, setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (!fixtureOfApproved.has(transport)) throw new TypeError('createTp1Pin needs an approved transport from readTp1Transport');
  const fixtureChainIdentity = fixtureOfApproved.get(transport);
  let capability;
  let cached = null;
  let dropped = 0;
  const drop = () => { cached = null; dropped += 1; };
  const young = (at) => { const age = clock.now() - at; return age >= 0 && age <= TP1_AUTHORITY_MAX_AGE_MS; };

  function admit(answer) {
    if (!hasExactKeys(answer, AUTHORITY_KEYS) || answer.profile !== TP1_TRANSPORT_PROFILE || !Number.isSafeInteger(answer.observedAt)) throw new Tp1PinError('tp1_authority_failed');
    if (answer.chainIdentity === fixtureChainIdentity) throw new Tp1PinError('tp1_identity_fixture');
    if (!matchesRecord(answer) || answer.recordDigest !== TP1_IDENTITY_RECORD_DIGEST) throw new Tp1PinError('tp1_identity_unapproved');
    if (!young(answer.observedAt)) throw new Tp1PinError('tp1_authority_stale');
    return Object.freeze({ ...answer });
  }

  async function answerOf(signal) {
    let response, text, answer;
    try {
      response = await fetchImpl(transport.authorityUrl, { method: 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal });
      text = await readCappedText(response.body);
      answer = JSON.parse(text);
    } catch (error) {
      throw new Tp1PinError('tp1_authority_failed', error);
    }
    if (!response.ok) throw new Tp1PinError(TP1_CODE.test(answer?.error ?? '') ? answer.error : 'tp1_authority_failed');
    return admit(answer);
  }

  // One authority read under its own deadline timer: when the timer fires the request is aborted and the read
  // rejects tp1_authority_timeout at once; an answer that arrives later is ignored.
  async function readWithinDeadline() {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_resolve, reject) => {
      timer = setTimer(() => { controller.abort(); reject(new Tp1PinError('tp1_authority_timeout')); }, TP1_AUTHORITY_DEADLINE_MS);
    });
    try {
      return await Promise.race([answerOf(controller.signal), deadline]);
    } finally {
      clearTimer(timer);
    }
  }

  // Reads and caches a binding. A failure drops the cached one; a reset during the read installs nothing.
  async function read() {
    const started = dropped;
    const fetchedAt = clock.now();
    let binding;
    try {
      binding = await readWithinDeadline();
    } catch (error) {
      if (started !== dropped) throw new Tp1PinError('tp1_binding_required', error);
      drop();
      throw error;
    }
    if (started !== dropped) throw new Tp1PinError('tp1_binding_required');
    cached = { binding, fetchedAt };
    return binding;
  }

  return Object.freeze({
    ensure: async () => (cached && young(cached.fetchedAt) && young(cached.binding.observedAt) ? cached.binding : read()),
    refresh: () => read(),
    check(binding) {
      if (!cached) throw new Tp1PinError('tp1_binding_required');
      if (binding === null || typeof binding !== 'object' || !matchesRecord(binding)) {
        drop();
        throw new Tp1PinError('tp1_local_binding_changed');
      }
      return binding;
    },
    digest() {
      if (!cached) throw new Tp1PinError('tp1_binding_required');
      const { network, chainIdentity, pinVersion } = cached.binding;
      return JSON.stringify([network, chainIdentity, pinVersion, dropped]);
    },
    generation: () => dropped,
    setRelayAccess(value) {
      if (typeof value === 'string' && value) capability = value;
    },
    relayHeaders: () => capability ? { [RELAY_ACCESS_HEADER]: capability } : {},
    reset() {
      drop();
      capability = undefined;
    },
  });
}
