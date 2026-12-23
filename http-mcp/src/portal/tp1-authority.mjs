// The embedded wallet's testnet pin (DACS_EMBEDDED_WALLET_WRITES=testnet-tp1) on the server: the profile answer that
// announces it, and GET /portal/api/tp1/authority, the unsigned reading the wallet admits before it signs anything.
// The route answers what the process reader observed on the node; the wallet trusts it only when it equals the
// browser's own record copy (public/portal/embedded-wallet/tp1-pin.mjs). The route takes no lease, sends no relay
// call and writes nothing.
import express from 'express';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { DEVNET_NATIVE_BINDING_PATH, DEVNET_NATIVE_RPC_PATH, NetworkBindingError, OperationError } from '@kynesyslabs/dacs-client';
import { TP1_AUTHORITY_MAX_BYTES, TP1_AUTHORITY_PATH, TP1_TRANSPORT_PROFILE } from '../../public/portal/embedded-wallet/tp1-pin.mjs';

export { TP1_AUTHORITY_MAX_AGE_MS, TP1_AUTHORITY_PATH } from '../../public/portal/embedded-wallet/tp1-pin.mjs';

// The allowed code characters and JSON envelope are all single-byte ASCII.
const MAX_CODE_BYTES = TP1_AUTHORITY_MAX_BYTES - JSON.stringify({ error: '' }).length;
const UNAPPROVED_CHAIN = new Set(['identity_mismatch', 'conflicting_identity']);
const tp1RefusalCode = (code) => typeof code === 'string' && /^tp1_[a-z0-9_]+$/.test(code) ? code : 'tp1_authority_failed';
const tp1CodeOf = (error) => error instanceof NetworkBindingError && UNAPPROVED_CHAIN.has(error.code)
  ? 'tp1_identity_unapproved' : tp1RefusalCode(error?.code);

/**
 * Returns `readAuthority()`, one fresh node observation per call through `observer` (the client's createNodeObserver
 * over the process's node connection). It resolves `{ network, chainIdentity, pinVersion, recordDigest, observedAt }`:
 * the record's network and pin version, the observed chain identity, `recordDigest` unchanged and `now()` taken before
 * the read. Rejects OperationError with a tp1_* code (the cause kept): the observer's own tp1_* code,
 * tp1_identity_unapproved for another chain, tp1_authority_failed for anything else. Keeps nothing between calls.
 */
export function createTp1ProcessReader({ observer, record, recordDigest, now = () => Date.now() }) {
  return async function readAuthority() {
    const observedAt = now();
    let observation;
    try {
      observation = await observer.observe();
    } catch (error) {
      throw new OperationError(tp1CodeOf(error), 'the testnet authority could not be read from the node', undefined, { cause: error });
    }
    return { network: record.network, chainIdentity: observation.chainIdentity, pinVersion: record.pinVersion, recordDigest, observedAt };
  };
}

/**
 * Returns the router of GET /portal/api/tp1/authority: 200 `{ profile, network, chainIdentity, pinVersion, recordDigest,
 * observedAt }` with no-store, from `readAuthority()` alone; 403 wrong_origin for another Origin; 429 from `limiter`;
 * 409 `{ error }` with the reader's tp1_* code, or tp1_authority_stale for an observation outside 0..`maxAgeMs` ms of
 * `now()`. The request's query, body and headers are not read. Throws TypeError without a `maxAgeMs`.
 */
export function createTp1AuthorityRouter({ config, readAuthority, limiter, logger, maxAgeMs, now = () => Date.now() }) {
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0) throw new TypeError('the authority route needs its maxAgeMs');
  const router = express.Router();
  const sameOrigin = (req, res, next) => (!req.get('origin') || req.get('origin') === config.publicOrigin ? next() : res.status(403).json({ error: 'wrong_origin' }));
  router.get(TP1_AUTHORITY_PATH, sameOrigin, limiter, async (_req, res) => {
    res.set('cache-control', 'no-store');
    let reading;
    try {
      reading = await readAuthority();
    } catch (error) {
      const refusal = tp1CodeOf(error);
      const code = refusal.length <= MAX_CODE_BYTES ? refusal : 'tp1_authority_failed';
      logger?.info('tp1_authority_refused', { code });
      return res.status(409).json({ error: code });
    }
    const age = now() - reading.observedAt;
    if (!(age >= 0 && age <= maxAgeMs)) return res.status(409).json({ error: 'tp1_authority_stale' });
    const { network, chainIdentity, pinVersion, recordDigest, observedAt } = reading;
    return res.json({ profile: TP1_TRANSPORT_PROFILE, network, chainIdentity, pinVersion, recordDigest, observedAt });
  });
  return router;
}

/**
 * Returns the frozen embedded-wallet profile answer that announces the testnet pin: `writes` and `profile`
 * testnet-tp1, the SDK record's network, chain identity and pin version, and the RPC, binding and authority URLs on
 * the public origin. Returns null unless SDK purchases are on and DACS_EMBEDDED_WALLET_WRITES is testnet-tp1.
 */
export function tp1ProfileAnswer(config) {
  if (config.sdkPurchases !== 'on' || config.embeddedWallet?.writes !== TP1_TRANSPORT_PROFILE) return null;
  const { network, chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  return Object.freeze({ writes: TP1_TRANSPORT_PROFILE, profile: TP1_TRANSPORT_PROFILE, network, chainIdentity, pinVersion,
    rpcUrl: `${config.publicOrigin}${DEVNET_NATIVE_RPC_PATH}`, bindingUrl: `${config.publicOrigin}${DEVNET_NATIVE_BINDING_PATH}`,
    authorityUrl: `${config.publicOrigin}${TP1_AUTHORITY_PATH}` });
}
