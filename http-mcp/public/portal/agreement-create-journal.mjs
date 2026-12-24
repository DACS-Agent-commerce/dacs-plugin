// Purchase-scoped journal adapter for one Agreement CREATE over the mounted journal route.
import { AGREEMENT_CREATE_FINISH_HEADROOM_BYTES, AGREEMENT_CREATE_JOURNAL_MAX_BYTES } from './agreement-create-limits.mjs';
import { BOUNDED_DEADLINE_MS } from './embedded-wallet/bounded-http.mjs';
import { canonicalValue, utf8Length } from './embedded-wallet/canonical-value.mjs';

const JOURNAL_REPLY_MAX_BYTES = AGREEMENT_CREATE_JOURNAL_MAX_BYTES + AGREEMENT_CREATE_FINISH_HEADROOM_BYTES + utf8Length('{"record":,"stored":false}');
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const fail = (code, message) => Object.assign(new Error(message), { code });
const errorBody = (json, code) => plain(json) && json.error === code && Object.keys(json).every((k) => k === 'error' || (k === 'message' && typeof json.message === 'string'));

/** Creates a purchase-scoped CREATE journal adapter bound once to a wallet anchor lane. */
export function createAgreementCreateJournal({ purchaseId, token, journalCapability, boundedJson }) {
  const url = `/portal/api/purchase/${encodeURIComponent(purchaseId)}/agreement-create/journal`;
  let permitted = null;
  const requireLane = (lane) => {
    if (permitted === null) throw fail('not_configured', 'the purchase journal has no bound wallet lane');
    if (lane !== permitted) throw fail('journal_lane', 'the lane does not match the bound wallet lane');
  };
  async function post(op, lane, record) {
    requireLane(lane);
    const preserve = op === 'put' && plain(record?.signedTransaction?.content) ? new Set([record.signedTransaction.content]) : undefined;
    let body;
    try { body = canonicalValue(op === 'put' ? { token, op, lane, record } : { token, op, lane }, preserve); }
    catch { throw fail('journal_error', 'the purchase journal request could not be serialized'); }
    if (utf8Length(body) > AGREEMENT_CREATE_JOURNAL_MAX_BYTES) throw fail('journal_envelope_too_large', 'the purchase journal request exceeds the maximum size');
    const accept = (json, { status } = {}) => {
      if (status === 503) return errorBody(json, 'journal_locked');
      if (status === 409) return errorBody(json, 'evidence_conflict');
      if (status !== 200 || !plain(json)) return false;
      const keys = Object.keys(json);
      if (op === 'get') return keys.length === 1 && Object.hasOwn(json, 'record') && (json.record === null || plain(json.record));
      return keys.length === 2 && Object.hasOwn(json, 'record') && Object.hasOwn(json, 'stored') && typeof json.stored === 'boolean' && (json.record === null || plain(json.record));
    };
    let reply;
    try {
      reply = await boundedJson(url, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-dacs-create-journal': journalCapability },
        body, maxBytes: JOURNAL_REPLY_MAX_BYTES, deadlineMs: BOUNDED_DEADLINE_MS, accept, credentials: 'same-origin',
      });
    } catch { throw fail('journal_error', 'the purchase journal request failed'); }
    if (reply.status === 503) throw fail('journal_locked', 'the purchase journal is busy');
    if (reply.status === 409) throw fail('evidence_conflict', 'the purchase journal rejected a conflicting record');
    return op === 'get' ? (reply.json.record ?? undefined) : reply.json;
  }
  return {
    useLane(lane) {
      if (permitted !== null) throw fail('journal_bound', 'the purchase journal lane is already bound');
      if (typeof lane !== 'string' || !lane) throw fail('journal_lane', 'a wallet lane is required');
      permitted = lane;
    },
    get: (lane) => post('get', lane),
    put: (lane, record) => post('put', lane, record),
    async withWalletLock(lane, work, step) {
      requireLane(lane);
      if (!step || typeof step !== 'object' || step.handle === undefined || step.handle === null || typeof step.journalLock !== 'function') {
        throw fail('tp1_fence_not_owned', 'the purchase journal lock requires a live wallet step');
      }
      return step.journalLock(lane, work, step.handle);
    },
  };
}
