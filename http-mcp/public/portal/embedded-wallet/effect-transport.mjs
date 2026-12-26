// The testnet-tp1 wallet's HTTP path to its approved relay: bounded, retried node reads, and each signed confirmation
// or broadcast posted once, inside its live send step, with the pass's signed bytes and fresh authentication headers.
import { BoundedHttpError, boundedJson, boundedRetry } from './bounded-http.mjs';
import { ebTransmit } from './effect-boundary.mjs';
import { refuse } from './wallet-fence.mjs';
import { EmbeddedWalletError, broadcastTaken, isObject } from './outcome-classes.mjs';
import { sha256Hex } from './canonical-value.mjs';
import { AGREEMENT_CREATE_JOURNAL_MAX_BYTES } from '../agreement-create-limits.mjs';

/** Largest reply read, in bytes, except an effect reply on a `create` lane, which reads up to the Agreement CREATE bound. */
export const EFFECT_REPLY_MAX_BYTES = 65_536;
const MAX_ARRAY_LENGTH = 1_024;
const MAX_DEPTH = 32;
// The relay's answer to a confirmation or broadcast it had already taken: the first one may have reached the node, so it is
// kept as an unknown outcome under this code.
const ALREADY_FORWARDED = 'signed_relay_already_forwarded';
const EFFECT_STAGES = { confirmTx: 'confirm', broadcastTx: 'broadcast' };
const SIGNATURE_HEX = /^[0-9a-f]{128}$/;
const utf8 = new TextEncoder();
const sameBytes = (a, b) => a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((byte, i) => byte === b[i]);
const originOf = (url) => { try { return typeof url === 'string' ? new URL(url).origin : null; } catch { return null; } };
// No array longer than MAX_ARRAY_LENGTH and nothing nested deeper than MAX_DEPTH.
const bounded = (value, depth = 0) => value === null || typeof value !== 'object'
  || (depth < MAX_DEPTH && !(Array.isArray(value) && value.length > MAX_ARRAY_LENGTH) && Object.values(value).every((item) => bounded(item, depth + 1)));

// A node refusal (400-499) is left to the wallet's own answer; a confirmation must say valid or not, and name the
// transaction when valid; a broadcast must satisfy broadcastTaken. Anything else, a result of 500 or more included,
// is bounded_shape.
function effectReply(extra, sentHash) {
  return (json) => {
    if (!isObject(json) || !Number.isInteger(json.result) || !bounded(json) || json.result >= 500) return false;
    if (json.result >= 400) return true;
    if (extra === 'broadcastTx') return broadcastTaken(json, sentHash);
    const data = json.result === 200 && isObject(json.response) ? json.response.data : undefined;
    return isObject(data) && typeof data.valid === 'boolean' && (!data.valid || (isObject(data.transaction) && typeof data.transaction.hash === 'string'));
  };
}

/**
 * Fresh RPC authentication headers: the next timestamp of this wallet's sequence, the pass's authority and stop reads,
 * then this wallet's signature over SHA-256 of "ed25519:<address>:<timestamp>", armed for exactly those bytes and
 * checked again at the signer. `effectCall` marks the transport's own confirmation or broadcast, `claimCall` the
 * broadcast claim inside a live send step. Rejects with the refusal that stopped it; nothing is signed then.
 */
export async function authHeaders({ demos, address, rpcAuthClock, innerSigner, sessionBoundary, effectCall = false, claimCall = false }) {
  if (effectCall && claimCall) throw refuse('eb_inner_unsupported');
  if (claimCall && !sessionBoundary.sendStep()) throw refuse('eb_effect_outside_stage');
  const timestamp = await rpcAuthClock.next();
  const check = await sessionBoundary.authTail();
  const identity = `ed25519:${address}`, digest = await sha256Hex(`${identity}:${timestamp}`);
  innerSigner.armNested({ bytes: utf8.encode(digest), inCallback: () => sessionBoundary.inCallback(), check });
  const sign = (effectCall && demos.signEffectAuth) || (claimCall && demos.signClaimAuth) || demos.signMessage;
  let signed;
  try { signed = await sign.call(demos, digest, { algorithm: 'ed25519', raw: true }); } finally { innerSigner.disarm(); }
  const signature = String(signed?.data ?? '').toLowerCase().replace(/^0x/, '');
  if (signed?.type !== 'ed25519' || !SIGNATURE_HEX.test(signature)) throw new EmbeddedWalletError('sdk_error', 'the wallet could not authenticate this request; nothing was sent');
  return { identity, timestamp: String(timestamp), signature };
}

/**
 * Replaces the session instance's `_doPost` with the bounded transport and refuses the runtime's unbounded helpers.
 * Only the origin of `transportRpcUrl`, read once here, is posted to. Throws TypeError, changing nothing, when that URL
 * is not absolute or has no origin.
 */
export function installEffectTransport(demos, { address, rpcAuthClock, innerSigner, sessionBoundary, pin, transportRpcUrl, clock }) {
  const origin = originOf(transportRpcUrl);
  if (!origin || origin === 'null') throw new TypeError('the approved relay URL must be absolute and have an origin');
  const auth = { demos, address, rpcAuthClock, innerSigner, sessionBoundary };
  const ok = (status) => status >= 200 && status < 300;
  // One bounded POST. A status outside 200-299 rejects bounded_status, or ALREADY_FORWARDED when a 403 body names it,
  // whatever else the body holds or however it fails.
  async function post(url, { accept, ...request }) {
    let info, code = 'bounded_status';
    try {
      const { json } = await boundedJson(url, { ...request, clock, accept: (value, meta) => { info = meta; return !ok(meta.status) || accept(value); } });
      if (ok(info.status)) return { data: json };
      if (info.status === 403 && json?.error === ALREADY_FORWARDED) code = ALREADY_FORWARDED;
    } catch (error) {
      if (!error.status || ok(error.status)) throw error;
      info = error;
    }
    throw new BoundedHttpError(code, { invoked: true, status: info.status, retryAfterMs: info.retryAfterMs });
  }
  const read = (url, body, headers) => boundedRetry(() => post(url, { headers: { ...headers, ...pin.relayHeaders() },
    body: JSON.stringify(body), maxBytes: EFFECT_REPLY_MAX_BYTES, accept: (value) => bounded(value) }), { clock });
  // One signed request. A refusal thrown here before the transmitter posts leaves the stage withheld.
  async function send(step, url, body) {
    // Before any header, timestamp or signature is made: another address gets nothing of this wallet's.
    if (originOf(url) !== origin) throw refuse('tp1_local_binding_invalid');
    const { extra, data } = body?.params?.[0] ?? {}, text = JSON.stringify(body);
    let offered, sentHash;
    try {
      const tx = extra === 'broadcastTx' ? data.response.data.transaction : data;
      offered = utf8.encode(JSON.stringify(tx));
      sentHash = tx?.hash;
    } catch { offered = undefined; }
    // The body must carry, byte for byte, the transaction this pass signed and saved, for the stage that is open.
    if (EFFECT_STAGES[extra] !== step.stage || !sameBytes(offered, step.bytes)) throw refuse('eb_bytes_mismatch');
    const headers = { 'Content-Type': 'application/json', ...await authHeaders({ ...auth, effectCall: true }), ...pin.relayHeaders() };
    const maxBytes = JSON.parse(step.lane)[0] === 'create' ? AGREEMENT_CREATE_JOURNAL_MAX_BYTES : EFFECT_REPLY_MAX_BYTES;
    // The transmitter reads authority and stop once more and posts in the same tick: no await may come between them.
    return ebTransmit(() => post(url, { headers, body: text, maxBytes, accept: effectReply(extra, sentHash) }), step.handle)(offered);
  }
  demos._doPost = async (url, body, headers) => {
    if (body?.method === 'nodeCall') {
      if (originOf(url) !== origin) throw refuse('tp1_local_binding_invalid');
      return read(url, body, headers);
    }
    const step = sessionBoundary.sendStep();
    if (!step) throw refuse('eb_effect_outside_stage');
    try { return await send(step, url, body); } catch (error) { step.report(error); throw error; }
  };
  for (const name of ['payAndWait', 'transferAndWait', 'broadcastAndWait', 'store']) demos[name] = () => { throw refuse('eb_inner_unsupported'); };
  demos.storagePrograms = { ...demos.storagePrograms, read() { throw refuse('eb_inner_unsupported'); } };
}
