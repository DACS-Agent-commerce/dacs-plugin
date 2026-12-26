// The saved purchase, the request it approved and the relay's admissions are read together.
// A record that cannot establish either stage has no authority to release or dispatch.
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { CONFIRMED_PAYMENT_COPY_EVENT } from './confirmed-payment-copy.mjs';
import { sameWallet } from './signed-relay-request.mjs';

export const AUTH_LIMIT = 16;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = value => typeof value === 'string' && value.length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (row, keys) => Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key));
const GRANT = ['capability_hash', 'operation_id', 'account_id', 'wallet', 'kind', 'approved_hash', 'issuer', 'expires_at',
  'lane_stage', 'first_signed_phase', 'signed_at', 'lease_hash', 'confirmed_hash', 'confirmed_canonical_hash'];
const AUTH = ['auth_hash', 'capability_hash', 'request_hash', 'phase', 'admitted_at'];
const BEFORE_HANDOFF = ['agreement_pending', 'awaiting_approval', 'approved', 'agreement_rejected', 'terms_changed', 'superseded', 'expired', 'cancelled'];

function need(ok, cause = 'record_unreadable') {
  if (!ok) throw Object.assign(new Error(cause), { closeCause: cause });
}
function parse(value) {
  need(text(value));
  return JSON.parse(value);
}

/** Returns the purchase events in sequence, or null for unreadable data or a gap. Store errors throw. */
export function paymentHistory(db, id) {
  const events = db.prepare('SELECT seq,type,data FROM operation_events WHERE operation_id=? ORDER BY seq').all(id);
  for (const [index, event] of events.entries()) {
    if (event.seq !== index + 1 || !text(event.type) || !text(event.data)) return null;
    try { event.data = JSON.parse(event.data); } catch { return null; }
    if (!object(event.data)) return null;
    if (event.type === 'payment_handout_marked' && (!exact(event.data, ['markId']) || !text(event.data.markId))) return null;
  }
  return events;
}

/** A handout with no grant can only be accounted for by a preceding mark and no ungranted answer. */
export function markedHandout(events) {
  const handed = events.filter(event => event.type === 'payment_handoff');
  return handed.length === 1 && events.some(event => event.type === 'payment_handout_marked' && event.seq < handed[0].seq)
    && !events.some(event => event.type === 'payment_handout_ungranted');
}

/** A missing purchase or a broken history cannot establish a state before handoff. */
export function beforeHandoff(operation, events) {
  return BEFORE_HANDOFF.includes(operation?.status) && Boolean(events) && !events.some(event => event.type === 'payment_handoff');
}

function checkGrant(db, operation, kind, wallet, approved, grant, at, close) {
  need(exact(grant, GRANT) && hash(grant.capability_hash) && grant.account_id === operation.account_id
    && grant.issuer === (kind === 'pay' ? 'handoff' : 'claim') && sameWallet(grant.wallet, wallet)
    && hash(approved) && grant.approved_hash === approved && Number.isSafeInteger(grant.expires_at) && grant.expires_at >= 0, 'grant_differs');
  const rows = db.prepare('SELECT * FROM signed_relay_auth WHERE capability_hash=? ORDER BY rowid').all(grant.capability_hash);
  const leased = grant.lease_hash !== null, confirmed = grant.confirmed_hash !== null;
  if (grant.lane_stage === 'unsigned') {
    need(!close, 'lane_unsigned');
    need(grant.expires_at > 0 && grant.first_signed_phase === null && grant.signed_at === null && !leased && !confirmed
      && grant.confirmed_canonical_hash === null && !rows.length, 'grant_differs');
    return;
  }
  need(grant.lane_stage === 'signed' && grant.first_signed_phase === 'bind'
    && Number.isSafeInteger(grant.signed_at) && grant.signed_at > 0 && grant.signed_at <= at, 'grant_differs');
  if (close) need(!leased && !confirmed && grant.confirmed_canonical_hash === null, 'grant_leased');
  need(rows.length > 0 && rows.length <= AUTH_LIMIT && rows[0].phase === 'bind' && rows[0].admitted_at === grant.signed_at
    && rows.every((row, index) => exact(row, AUTH) && hash(row.auth_hash) && hash(row.request_hash)
      && Number.isSafeInteger(row.admitted_at) && row.admitted_at <= at
      && (!index || row.admitted_at >= rows[index - 1].admitted_at)), 'admissions_broken');
  let signature = false, confirmation = false, broadcast = false, sent = false;
  for (const { phase } of rows) {
    if (phase === 'bind') continue;
    if (phase === 'signature' && !signature) signature = true;
    else if (phase === 'confirmTx' && leased && signature && !broadcast) confirmation = true;
    else if (phase === 'broadcast' && confirmation && !broadcast) broadcast = true;
    else if (phase === 'broadcastTx' && broadcast && !sent) sent = true;
    else need(false, 'admitted_beyond_signature');
  }
  need((!leased || (hash(grant.lease_hash) && signature)) && confirmed === confirmation
    && (confirmed ? hash(grant.confirmed_hash) && hash(grant.confirmed_canonical_hash) : grant.confirmed_canonical_hash === null), 'admissions_broken');
}

/** Compares the approved transfer and the purchase's payment terms. */
export function paymentAgrees(operation, row, approved, wallet) {
  const { seller, price } = parse(operation.terms);
  return row?.kind === 'dem-transfer' && row.payload_hash === sha256Hex(canonicalize(parse(row.payload))) && approved?.terms_hash === operation.terms_hash
    && sameWallet(approved?.signer_address, wallet) && sameWallet(row.from_address, wallet)
    && sameWallet(row.target, seller.payee) && typeof row.amount_os === 'string' && row.amount_os === price.amountOs;
}

function checkPayment(db, operation, terms, wallet, events, grant, close) {
  const { id } = operation;
  const row = db.prepare('SELECT * FROM write_coordinates WHERE operation_id=?').get(id);
  const report = db.prepare('SELECT tx_hash FROM purchase_wallet_reports WHERE operation_id=? ORDER BY tx_hash IS NULL').get(id);
  const used = db.prepare('SELECT 1 FROM wallet_nonce_consumptions WHERE operation_id=?').get(id);
  const handed = events.filter(event => event.type === 'payment_handoff'), [handoff] = handed;
  const copy = events.some(event => event.type === CONFIRMED_PAYMENT_COPY_EVENT);
  if (!row && !close) {
    need(beforeHandoff(operation, events) && !grant && !report && !used && !copy
      && !events.some(event => event.type === 'payment_handout_ungranted' || event.type === 'payment_close_checked'));
    return null;
  }
  const approval = db.prepare('SELECT * FROM approvals WHERE operation_id=?').get(id);
  need(paymentAgrees(operation, row, approval, wallet) && row.network === terms.network
    && Number.isSafeInteger(row.nonce_fence) && row.nonce_fence >= 0 && row.expected_nonce === row.nonce_fence + 1
    && (!close || (row.payload_hash === close.payloadHash && row.nonce_fence === close.nonceFence)), 'payment_differs');
  const { content } = parse(row.payload);
  const amount = typeof content.amount === 'string' && /^(0|[1-9][0-9]*)$/.test(content.amount) ? BigInt(content.amount)
    : Number.isSafeInteger(content.amount) && content.amount >= 0 ? BigInt(content.amount) * 1000000000n : null;
  need(content.nonce === row.expected_nonce && sameWallet(content.from, wallet) && sameWallet(content.to, row.target)
    && amount === BigInt(row.amount_os), 'payload_differs');
  need(handed.length === 1 && handoff.data.nonceFence === row.nonce_fence && handoff.data.expectedNonce === row.expected_nonce
    && handoff.data.payloadHash === row.payload_hash, 'history_broken');
  if (close || grant?.lane_stage !== 'signed') {
    need([row.reported_tx_hash, row.reported_at, row.observation, row.verified_at].every(value => value === null)
      && report?.tx_hash == null && !used && !copy && !events.some(({ type, seq, data }) => type === 'payment_close_checked'
        || (seq > handoff.seq && (data.txHash != null || data.hashNamed === true || data.nonce > row.nonce_fence))), 'payment_evidence');
  }
  if (!grant) need(!close && !report && markedHandout(events), 'lane_unsigned');
  return { approved: row.payload_hash, content };
}

/** Returns the lane and its checked rows. Only the close also requires an unleased signed grant. */
export function relayRecord(db, id, kind, { at = Date.now(), close } = {}) {
  try {
    const operation = db.prepare("SELECT * FROM operations WHERE id=? AND kind='purchase'").get(id);
    need(operation && text(operation.account_id), 'purchase_state');
    const terms = parse(operation.terms), wallet = terms.buyer?.wallet, state = parse(operation.state);
    need(object(state) && text(wallet) && (terms.buyer.accountId === undefined || terms.buyer.accountId === operation.account_id), 'buyer_differs');
    if (close || terms.protocol?.profile) need(contentHash(terms) === operation.terms_hash, 'terms_differ');
    const events = paymentHistory(db, id);
    need(events, 'history_broken');
    const grants = db.prepare('SELECT * FROM signed_relay_grants WHERE operation_id=? AND kind=?').all(id, kind);
    need(grants.length <= 1, 'grant_differs');
    const [grant] = grants;
    const record = kind === 'pay' ? checkPayment(db, operation, terms, wallet, events, grant, close) : null;
    if (grant) checkGrant(db, operation, kind, wallet, record?.approved, grant, at, close);
    return { lane: grant?.lane_stage ?? 'unsigned', grant, ...record };
  } catch (error) {
    if (error.closeCause || error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError || error.code === 'ERR_OUT_OF_RANGE') {
      return { lane: 'unknown', cause: error.closeCause ?? 'record_unreadable' };
    }
    throw error;
  }
}
