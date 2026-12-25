// The Agreement creation stage of a Start: claims the prepared request once, saves it in this browser, has the wallet create the
// Agreement record once and reports what came of it. A purchase whose request was claimed before is only read back.
import { approvalRevision } from './effect-context.mjs';
import { IntentMismatch, canonicalJson, createClaimMessage, sha256Hex } from './intent.mjs';

const READBACK_ONLY_ANSWER = Object.freeze({ kind: 'recovery', answer: 'readback_only', code: 'not_read', scope: null, recheck: false });
const GATE_METHODS = ['checkedClaimContext', 'signCreateClaim', 'expectAgreementCreate', 'coverCreate', 'openReadbackOnly'];
const CLAIM_REPLY_MAX_BYTES = 98_304, SMALL_REPLY_MAX_BYTES = 4_096, REQUEST_MAX_BYTES = 65_536, DEADLINE_MS = 35_000, RETIRE_WAIT_MS = 2_000;
const defaultSetTimer = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const exactly = (v, keys) => plain(v) && Object.keys(v).length === keys.length && keys.every((key) => Object.hasOwn(v, key));
const isCapability = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v);
const publicCode = (error) => (typeof error?.code === 'string' && /^[a-z0-9_]{1,64}$/.test(error.code) ? error.code : null);

// The claimed request as text, or null unless it is strict base64 and UTF-8 of the canonical request with this hash.
async function readRequest(encoded, requestHash) {
  try {
    const binary = atob(encoded);
    if (btoa(binary) !== encoded || binary.length > REQUEST_MAX_BYTES) return null;
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
    return canonicalJson(JSON.parse(text)) === text && await sha256Hex(text) === requestHash ? text : null;
  } catch { return null; }
}
const isClaim = (v, expected) => exactly(v, ['delivery', 'request', 'journalCapability', 'relayAccess']) && exactly(v.delivery, ['id', 'state', 'requestHash', 'kind', 'feeCeilingOs'])
  && Object.entries(expected).every(([key, value]) => v.delivery[key] === value) && nonEmpty(v.delivery.kind) && nonEmpty(v.request) && isCapability(v.journalCapability)
  && exactly(v.relayAccess, ['capability', 'expiresAt']) && isCapability(v.relayAccess.capability) && nonEmpty(v.relayAccess.expiresAt);
const isView = (v, id) => plain(v) && v.id === id && nonEmpty(v.status) && nonEmpty(v.termsHash) && plain(v.evidence) && plain(v.terms)
  && ['listing', 'seller', 'price', 'buyer'].every((key) => plain(v.terms[key])) && nonEmpty(v.terms.network) && nonEmpty(v.terms.rail);

// What the wallet's answer to this one request proves. `report` holds this request's own hash and nonce, never another's.
function outcomeOf(answer, nonce) {
  const data = plain(answer?.data) ? answer.data : {}, code = publicCode(answer?.error), named = data.hash !== undefined && data.hash !== null;
  const pair = typeof data.hash === 'string' && /^[0-9a-f]{64}$/.test(data.hash) && Number.isSafeInteger(nonce) && nonce >= 0 && data.nonce === nonce ? { hash: data.hash, nonce } : null;
  const unsent = data.state === 'held' || data.state === 'withheld';
  const as = (outcome, shown, state) => ({ outcome, code: shown, report: pair && state ? { ...pair, state } : null });
  if (answer?.success === true && pair) return as('submitted', null, 'submitted');
  if (answer?.success !== false || code === null) return as('unknown', 'outcome_unknown', 'unknown');
  if (code === 'outcome_unknown' || code === 'confirm_unknown' || data.state === 'unknown') return as('unknown', code, 'unknown');
  if (pair && unsent) return as('rejected', code, 'rejected');
  if (!named && code !== 'internal_error' && (unsent || data.state === undefined)) return as('refused', code);
  return as('unknown', code, 'unknown');
}

/** Builds the stage 5 handler; recovery opens one read-only dialog with no network or signing calls. */
export function createStage5({ descriptors, makeJournal, boundedJson, session, now, setTimer = defaultSetTimer } = {}) {
  if (typeof now !== 'function') throw new TypeError('createStage5 needs a now function');
  return async function stage5({ id, token, address, gate, api, origin, start, recovery } = {}) {
    if (!nonEmpty(id)) throw new TypeError('stage5 needs a non-empty id');
    if (!nonEmpty(token)) throw new TypeError('stage5 needs a non-empty token');
    if (!nonEmpty(address)) throw new TypeError('stage5 needs a non-empty address');
    if (!nonEmpty(origin)) throw new TypeError('stage5 needs a non-empty origin');
    if (typeof api !== 'function') throw new TypeError('stage5 needs an api function');
    if (typeof boundedJson !== 'function') throw new TypeError('stage5 needs a boundedJson function');
    if (!gate || typeof gate !== 'object' || GATE_METHODS.some((m) => typeof gate[m] !== 'function')) {
      throw new TypeError('stage5 needs a gate with claim and recovery methods');
    }
    if (recovery !== undefined && recovery !== true) throw new TypeError('stage5 recovery must be true or absent');
    if (recovery !== true) return forward({ id, token, gate, api, origin, startId: start?.intent?.id });
    const delivery = start?.resume?.kind === 'create-recovery' ? start.resume.delivery : null;
    const wire = start?.intent?.expiresAt;
    const expiryMs = typeof wire === 'string' ? Date.parse(wire) : Number.NaN;
    if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery) || !nonEmpty(delivery.id) || delivery.state !== 'claimed'
      || !Number.isFinite(expiryMs) || new Date(expiryMs).toISOString() !== wire) {
      throw new IntentMismatch('recovery', 'this purchase has no claimed Agreement delivery to show', { prefix: 'Nothing was signed now: ' });
    }
    const next = Object.freeze({ wallet: address, expiresAt: expiryMs, answer: READBACK_ONLY_ANSWER });
    await gate.openReadbackOnly(next);
    return READBACK_ONLY_ANSWER;
  };

  // A refusal before the claim is sent is thrown. After that every way out gives one outcome with one last read of the purchase.
  async function forward({ id, token, gate, api, origin, startId }) {
    if (!nonEmpty(startId)) throw new TypeError('stage5 needs a start with its intent id');
    const post = (action, body, maxBytes, accept, headers = {}) => boundedJson(`/portal/api/purchase/${encodeURIComponent(id)}/agreement-create/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: canonicalJson(body), maxBytes, deadlineMs: DEADLINE_MS, accept, credentials: 'same-origin' });
    async function finish(outcome, code) {
      const view = await Promise.resolve().then(() => api(`/portal/api/purchase/${encodeURIComponent(id)}/view`, { token })).catch(() => null);
      return Object.freeze({ kind: 'create', outcome, code, view: isView(view, id) ? view : null });
    }
    const { intent, agreementHash } = gate.checkedClaimContext();
    let saved;
    try { saved = await descriptors.read(id); } catch { return finish('readback_only', 'descriptor_unreadable'); }
    if (saved !== null) return finish('readback_only', 'claim_already_made');

    const { json: served } = await post('challenge', { token, start: startId }, SMALL_REPLY_MAX_BYTES, (json, { status }) => status === 200 && plain(json))
      .catch((cause) => { throw Object.assign(new IntentMismatch('claim', 'the claim of the Agreement record could not be read'), { cause }); });
    const at = now();
    if (!Number.isSafeInteger(at)) throw new TypeError('stage5 clock gave a bad time');
    // Checks the message, both expiries and the fee limit against the approved Start.
    const { deliveryId, requestHash } = createClaimMessage(intent, served, { origin, start: startId, agreementHash, now: at });
    const { feeCeilingOs } = served.delivery;
    let sent = false, claimed;
    try {
      const signed = await gate.signCreateClaim(served, { origin, start: startId, submit: async (signature) => {
        sent = true;
        return (await post('claim', { token, challengeId: served.challengeId, signature, feeCeilingOs }, CLAIM_REPLY_MAX_BYTES, (json, { status }) => status === 200 && plain(json))).json;
      } });
      claimed = signed?.submitted;
    } catch (error) { if (!sent) throw error; }
    if (claimed === undefined) return finish('readback_only', 'claim_answer_missing');
    if (!isClaim(claimed, { id: deliveryId, state: 'claimed', requestHash, feeCeilingOs })) return finish('readback_only', 'claim_answer_mismatch');
    const request = await readRequest(claimed.request, requestHash);
    if (request === null) return finish('readback_only', 'claim_request_invalid');

    const { journalCapability, relayAccess } = claimed;
    try {
      await descriptors.commit({ operationId: id, deliveryId, requestHash, request, kind: claimed.delivery.kind, agreementHash, approvalRevision: await approvalRevision(intent),
        journalCapability, relayCapabilities: [relayAccess], confirmation: null });
    } catch { return finish('readback_only', 'descriptor_commit_failed'); }
    let binding, result = null, asked = false;
    try { binding = session.bindCreateJournal(makeJournal({ purchaseId: id, token, journalCapability, boundedJson }), id); } catch (error) { return finish('readback_only', publicCode(error) ?? 'unsupported'); }
    try {
      try { session.setRelayAccess(relayAccess.capability); } catch (error) { result = { outcome: 'readback_only', code: publicCode(error) ?? 'unsupported' }; }
      if (result === null) {
        const transaction = JSON.parse(request);
        gate.expectAgreementCreate();
        const tracked = { request: (args, options) => { asked = true; return session.request(args, options); } };
        result = outcomeOf(await gate.coverCreate(tracked).request({ method: 'sendTransaction', params: [transaction], effect: { operationId: id } }, { feeCeilingOs }), transaction.transaction?.content?.nonce);
      }
    } catch (error) {
      // Before the wallet is asked, IntentMismatch is a refusal; after, the outcome is unknown.
      result = !asked && error instanceof IntentMismatch ? { outcome: 'refused', code: error.code } : { outcome: 'unknown', code: 'outcome_unknown' };
    } finally { binding.unbind(); }
    if (result.report) {
      await post('result', { token, ...result.report }, SMALL_REPLY_MAX_BYTES, (json, { status }) => status === 200 && exactly(json, ['recorded', 'count']) && json.recorded === true && Number.isSafeInteger(json.count),
        { 'x-dacs-create-journal': journalCapability }).catch(() => {});
    } else if (result.outcome === 'refused' && result.code === 'user_rejected') {
      const report = post('retire', { token, hash: null, history: [] }, SMALL_REPLY_MAX_BYTES,
        (json, { status }) => status === 200 && exactly(json, ['retirement']) && plain(json.retirement) && typeof json.retirement.state === 'string',
        { 'x-dacs-create-journal': journalCapability }).catch(() => {});
      let cancel = () => {};
      await Promise.race([
        report,
        new Promise((resolve) => { cancel = setTimer(resolve, RETIRE_WAIT_MS); }),
      ]).finally(() => cancel());
    }
    return finish(result.outcome, result.code);
  }
}
