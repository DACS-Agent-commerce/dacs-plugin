// The embedded wallet checks the testnet-tp1 profile and each native binding
// against the browser's own record. Before signing or relaying, it also needs
// a fresh unsigned authority reading matching the record and its digest.
import { boundedJson } from './bounded-http.mjs';
import { TP1_IDENTITY_RECORD, TP1_IDENTITY_RECORD_DIGEST } from '../tp1-identity-record.mjs';

export const TP1_TRANSPORT_PROFILE = 'testnet-tp1';
export const TP1_EVIDENCE_MODE = 'testnet-tp1-pinned';
export const TP1_AUTHORITY_PATH = '/portal/api/tp1/authority';
export const TP1_AUTHORITY_MAX_BYTES = 4096;
export const TP1_AUTHORITY_DEADLINE_MS = 10_000;
/** How old an authority reading may be, both from the browser's read and from the server's observation; the route uses the same bound. */
export const TP1_AUTHORITY_MAX_AGE_MS = 10_000;
// How far the server's observation time may be ahead of this device's clock. A device set slightly slow sees a fresh
// reading as a future one. A fast clock already gets up to 10 s from the age bound; this gives a slow one the same.
const OBSERVED_AHEAD_LIMIT_MS = 10_000;
/** The message of every pin refusal but tp1_clock_mismatch; no server text or cause is copied into it. */
export const TP1_PIN_REFUSAL_MESSAGE = 'the testnet authority could not be verified; nothing was signed or relayed';
const CLOCK_MISMATCH = 'tp1_clock_mismatch';
const CLOCK_MISMATCH_MESSAGE = 'this device\'s clock and the server\'s differ too much; check this device\'s date and time, then try again; nothing was signed or relayed';

const ANNOUNCED_KEYS = Object.freeze(['authorityUrl', 'bindingUrl', 'chainIdentity', 'network', 'pinVersion', 'profile', 'rpcUrl']);
const AUTHORITY_KEYS = Object.freeze(['chainIdentity', 'network', 'observedAt', 'pinVersion', 'profile', 'recordDigest']);
export const RELAY_ACCESS_HEADER = 'x-dacs-relay-access';
const ANNOUNCED_PATHS = Object.freeze({ rpcUrl: '/portal/api/devnet-native-wallet-rpc', bindingUrl: '/portal/api/devnet-native-wallet-binding', authorityUrl: TP1_AUTHORITY_PATH });
const PAGE_ORIGIN = /^https?:\/\/[^/?#@]+$/;
// The fixture chain identity each approved transport was read with; createTp1Pin takes only these transports.
const fixtureOfApproved = new WeakMap();

/** Returns the server's TP-1 code or tp1_authority_failed for a missing or malformed value, without coercion. */
const tp1RefusalCode = (code) => typeof code === 'string' && /^tp1_[a-z0-9_]+$/.test(code) ? code : 'tp1_authority_failed';

/** A pin refusal: `code` is a tp1_* code and the message is one of the two fixed texts; `cause`, when given, stays on the error only. */
export class Tp1PinError extends Error {
  constructor(code, cause) {
    super(code === CLOCK_MISMATCH ? CLOCK_MISMATCH_MESSAGE : TP1_PIN_REFUSAL_MESSAGE, cause === undefined ? undefined : { cause });
    this.code = code;
  }
}

const hasExactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Reflect.ownKeys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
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

/**
 * Creates the pin of an approved transport from readTp1Transport (throws TypeError for any other). `clock.now()` is its
 * time, the optional `clock.elapsed()` a time that never runs backwards, and `setTimer`/`clearTimer` its deadline timer. Returns `{ ensure, refresh, check, digest, generation, reset, setRelayAccess, relayHeaders }`:
 * ensure() resolves the cached binding while it is fresh and otherwise reads the authority route; refresh() always
 * reads; check(binding) returns a binding answer whose network, chain identity and pin version equal the record;
 * digest() names the cached binding and its generation; generation() counts dropped bindings; reset() drops the binding and relay access.
 * Every refusal is a Tp1PinError: tp1_binding_required, tp1_authority_timeout, tp1_authority_failed, tp1_authority_stale,
 * tp1_clock_mismatch (observed more than 10 s ahead of this device's clock), tp1_identity_fixture, tp1_identity_unapproved,
 * tp1_local_binding_changed or the server's own tp1_* code.
 */
export function createTp1Pin({ transport, fetchImpl = fetch, clock = { now: () => Date.now(), elapsed: () => performance.now() }, setTimer = setTimeout, clearTimer = clearTimeout }) {
  if (!fixtureOfApproved.has(transport)) throw new TypeError('createTp1Pin needs an approved transport from readTp1Transport');
  const fixtureChainIdentity = fixtureOfApproved.get(transport);
  let capability;
  let cached = null;
  let dropped = 0;
  const drop = () => { cached = null; dropped += 1; };
  // A time that never runs backwards, for the age of this device's own reading right before a signature.
  const elapsed = () => (clock.elapsed ?? clock.now)();
  // `aheadMs` is for a time from the server's clock; a time from this device's own clock gets none.
  const young = (at, aheadMs = 0) => { const age = clock.now() - at; return age >= -aheadMs && age <= TP1_AUTHORITY_MAX_AGE_MS; };

  function admit(answer) {
    if (!hasExactKeys(answer, AUTHORITY_KEYS) || answer.profile !== TP1_TRANSPORT_PROFILE) throw new Tp1PinError('tp1_authority_failed');
    if (answer.chainIdentity === fixtureChainIdentity) throw new Tp1PinError('tp1_identity_fixture');
    if (!Number.isSafeInteger(answer.observedAt)) throw new Tp1PinError('tp1_authority_failed');
    if (!matchesRecord(answer) || answer.recordDigest !== TP1_IDENTITY_RECORD_DIGEST) throw new Tp1PinError('tp1_identity_unapproved');
    if (answer.observedAt - clock.now() > OBSERVED_AHEAD_LIMIT_MS) throw new Tp1PinError(CLOCK_MISMATCH);
    if (!young(answer.observedAt, OBSERVED_AHEAD_LIMIT_MS)) throw new Tp1PinError('tp1_authority_stale');
    return Object.freeze({ ...answer });
  }

  async function readWithinDeadline() {
    let reply;
    try {
      reply = await boundedJson(transport.authorityUrl, {
        method: 'GET', cache: 'no-store', fetchImpl, maxBytes: TP1_AUTHORITY_MAX_BYTES, deadlineMs: TP1_AUTHORITY_DEADLINE_MS,
        clock: { now: () => clock.now(), setTimer(callback, ms) {
          const timer = setTimer(callback, ms);
          return () => clearTimer(timer);
        } },
        accept: answer => answer !== null && typeof answer === 'object' && !Array.isArray(answer),
      });
    } catch (error) {
      throw new Tp1PinError(error.code === 'bounded_timeout' ? 'tp1_authority_timeout' : 'tp1_authority_failed', error);
    }
    const { status, json } = reply;
    if (status < 200 || status >= 300) throw new Tp1PinError(tp1RefusalCode(json.error));
    return admit(json);
  }

  // Reads and caches a binding. A failure drops the cached one; a reset during the read installs nothing.
  async function read() {
    const started = dropped;
    const fetchedAt = clock.now(), readAt = elapsed();
    let binding;
    try {
      binding = await readWithinDeadline();
    } catch (error) {
      if (started !== dropped) throw new Tp1PinError('tp1_binding_required', error);
      drop();
      throw error;
    }
    if (started !== dropped) throw new Tp1PinError('tp1_binding_required');
    cached = { binding, fetchedAt, readAt };
    return binding;
  }

  return Object.freeze({
    ensure: async () => (cached && young(cached.fetchedAt) && young(cached.binding.observedAt, OBSERVED_AHEAD_LIMIT_MS) ? cached.binding : read()),
    refresh: () => read(),
    // Synchronous, for the moment before a signature: a small step back of this device's time is not an old reading.
    current: (binding) => {
      if (cached === null || cached.binding !== binding) return false;
      const age = elapsed() - cached.readAt;
      return age >= 0 && age <= TP1_AUTHORITY_MAX_AGE_MS && clock.now() - cached.fetchedAt <= TP1_AUTHORITY_MAX_AGE_MS
        && young(binding.observedAt, OBSERVED_AHEAD_LIMIT_MS);
    },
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
