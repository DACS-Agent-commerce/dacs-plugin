// The saved purchase, the request it approved and the relay's admissions are read together.
// A record that cannot establish either stage has no authority to release or dispatch.
import { agreementRequestHash, DEVNET_AGREEMENT_KIND } from '@kynesyslabs/dacs-client';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { CONFIRMED_PAYMENT_COPY_EVENT } from './confirmed-payment-copy.mjs';
import { sameWallet } from './signed-relay-request.mjs';

// Both numbers are part of the stored schema text (native_payment_record in store/database.mjs), which an existing file must match
// exactly. A change to either one needs a new store version.
export const AUTH_LIMIT = 16;
export const AUTH_RETENTION_MS = 720000;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = value => typeof value === 'string' && value.length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (row, keys) => Object.keys(row).length === keys.length && keys.every(key => Object.hasOwn(row, key));
const GRANT = ['capability_hash', 'operation_id', 'account_id', 'wallet', 'kind', 'approved_hash', 'issuer', 'expires_at',
  'lane_stage', 'first_signed_phase', 'signed_at', 'lease_hash', 'confirmed_hash', 'confirmed_canonical_hash', 'given_back_at', 'lease_ended_at'];
const AUTH = ['auth_hash', 'capability_hash', 'request_hash', 'phase', 'admitted_at'];
const BEFORE_HANDOFF = ['agreement_pending', 'awaiting_approval', 'approved', 'agreement_rejected', 'terms_changed', 'superseded', 'expired', 'cancelled'];

function need(ok, cause = 'record_unreadable') {
  if (!ok) throw Object.assign(new Error(cause), { closeCause: cause });
}
function parse(value) {
  need(text(value));
  return JSON.parse(value);
}

/** Returns ordered events, null for a broken history or undefined for invalid JSON. Store errors throw. */
export function paymentHistory(db, id) {
  const events = db.prepare('SELECT seq,type,data FROM operation_events WHERE operation_id=? ORDER BY seq').all(id);
  for (const [index, event] of events.entries()) {
    if (event.seq !== index + 1 || !text(event.type) || !text(event.data)) return null;
    try { event.data = JSON.parse(event.data); } catch { return undefined; }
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

/**
 * Whether the history's one close check is the client's own end of this saved payment: written with the cancellation that follows
 * it, both for this payment's fence. The client saves it also for a payment that no wallet request signed.
 */
function checkedEnd(operation, row, events) {
  const checks = events.filter(event => event.type === 'payment_close_checked'), [check] = checks;
  const end = events.find(event => event.seq === check?.seq + 1);
  return operation.status === 'cancelled' && checks.length === 1 && check.data.payloadHash === row.payload_hash
    && check.data.nonceFence === row.nonce_fence && end?.type === 'cancelled' && end.data.nonceFence === row.nonce_fence;
}

/** A missing purchase or a broken history cannot establish a state before handoff. */
export function beforeHandoff(operation, events) {
  return BEFORE_HANDOFF.includes(operation?.status) && Boolean(events) && !events.some(event => event.type === 'payment_handoff');
}

const laneGrants = (db, id, kind) => db.prepare('SELECT * FROM signed_relay_grants WHERE operation_id=? AND kind=?').all(id, kind);
const time = value => Number.isSafeInteger(value) && value > 0;

// Whether one row is complete by itself: its stage, lease, confirmation and two return times have their form and fit one another.
function completeGrant(grant) {
  const { lane_stage: stage, first_signed_phase: phase, signed_at: signedAt, lease_hash: lease, confirmed_hash: confirmed,
    confirmed_canonical_hash: canonical, given_back_at: givenBack, lease_ended_at: ended } = grant;
  return exact(grant, GRANT) && hash(grant.capability_hash) && Number.isSafeInteger(grant.expires_at) && grant.expires_at >= 0
    && (stage === 'signed' ? phase === 'bind' && time(signedAt) : stage === 'unsigned' && [phase, signedAt, lease].every(value => value === null))
    && (lease === null || hash(lease))
    && (confirmed === null ? canonical === null : hash(confirmed) && hash(canonical) && lease !== null && givenBack === null)
    && (givenBack === null ? ended === null : time(givenBack) && givenBack >= (signedAt ?? 1))
    && (ended === null || (lease !== null && time(ended) && ended >= givenBack));
}

/**
 * The lane's one saved grant with every column, or null for no grant, more than one and an incomplete row. It compares the row only
 * with itself: what the purchase and the admissions say with it is the answer of `relayRecord`. Store errors throw.
 */
export function savedGrant(db, id, kind) {
  const grants = laneGrants(db, id, kind);
  return grants.length === 1 && completeGrant(grants[0]) ? grants[0] : null;
}

function checkGrant(db, operation, kind, wallet, approved, grant, at, close, returning) {
  need(exact(grant, GRANT) && hash(grant.capability_hash) && grant.account_id === operation.account_id
    && grant.issuer === (kind === 'pay' ? 'handoff' : 'claim') && sameWallet(grant.wallet, wallet)
    && hash(approved) && grant.approved_hash === approved && Number.isSafeInteger(grant.expires_at) && grant.expires_at >= 0, 'grant_differs');
  const rows = db.prepare('SELECT * FROM signed_relay_auth WHERE capability_hash=? ORDER BY rowid').all(grant.capability_hash);
  const leased = grant.lease_hash !== null, confirmed = grant.confirmed_hash !== null;
  const { given_back_at: givenBack, lease_ended_at: ended } = grant, returned = leased && givenBack !== null && ended !== null;
  need((givenBack === null ? ended === null : Number.isSafeInteger(givenBack) && givenBack > 0 && !confirmed && grant.confirmed_canonical_hash === null)
    && (ended === null || (leased && Number.isSafeInteger(ended) && ended >= givenBack)), 'grant_differs');
  if (grant.lane_stage === 'unsigned') {
    need(!close, 'lane_unsigned');
    need(givenBack === null && grant.expires_at > 0 && grant.first_signed_phase === null && grant.signed_at === null && !leased && !confirmed
      && grant.confirmed_canonical_hash === null && !rows.length, 'grant_differs');
    return;
  }
  need(grant.lane_stage === 'signed' && grant.first_signed_phase === 'bind'
    && Number.isSafeInteger(grant.signed_at) && grant.signed_at > 0 && grant.signed_at <= at && (givenBack === null || givenBack >= grant.signed_at), 'grant_differs');
  if (close) need((!leased || returned) && !confirmed && grant.confirmed_canonical_hash === null, 'grant_leased');
  const aged = grant.expires_at <= at && grant.signed_at < at - AUTH_RETENTION_MS;
  // A swept payment confirmation still records signing. Close and return require their own admissions.
  const swept = aged && leased && grant.expires_at > 0 && (kind === 'create' || (!close && !returning)) && (
    (!rows.length && (kind === 'create' ? !confirmed : confirmed))
    || (rows.length === 1 && rows[0].phase === 'broadcastTx' && confirmed
      && rows[0].admitted_at < at - AUTH_RETENTION_MS));
  // An expired unleased CREATE may retain only a suffix of its binds and signature.
  // This is still a signed lane. Retirement requires independent proof that the request is spent.
  const suffix = kind === 'create' && aged && !leased && !confirmed && grant.confirmed_canonical_hash === null;
  need(rows.length <= AUTH_LIMIT && (swept || suffix || (rows.length > 0 && rows[0].phase === 'bind'
    && rows[0].admitted_at === grant.signed_at)), 'admissions_broken');
  let previous = grant.signed_at;
  for (const row of rows) {
    need(exact(row, AUTH) && hash(row.auth_hash) && hash(row.request_hash) && Number.isSafeInteger(row.admitted_at)
      && row.admitted_at <= at && row.admitted_at >= previous, 'admissions_broken');
    previous = row.admitted_at;
  }
  if (swept) {
    need(hash(grant.lease_hash) && (confirmed ? hash(grant.confirmed_hash) && hash(grant.confirmed_canonical_hash)
      : grant.confirmed_canonical_hash === null), 'admissions_broken');
    return;
  }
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

function checkPayment(db, operation, terms, wallet, events, grant, close, returning) {
  const { id } = operation;
  const row = db.prepare('SELECT * FROM write_coordinates WHERE operation_id=?').get(id);
  const report = db.prepare('SELECT tx_hash FROM purchase_wallet_reports WHERE operation_id=? ORDER BY tx_hash IS NULL').get(id);
  const used = db.prepare('SELECT 1 FROM wallet_nonce_consumptions WHERE operation_id=?').get(id);
  const handed = events.filter(event => event.type === 'payment_handoff'), [handoff] = handed;
  const copy = events.some(event => event.type === CONFIRMED_PAYMENT_COPY_EVENT);
  if (!row && !close && !returning) {
    need(beforeHandoff(operation, events) && !grant && !report && !used && !copy
      && !events.some(event => event.type === 'payment_handout_ungranted' || event.type === 'payment_close_checked'));
    return null;
  }
  need(operation.status !== 'agreement_pending', 'purchase_state');
  const approval = db.prepare('SELECT * FROM approvals WHERE operation_id=?').get(id);
  need(paymentAgrees(operation, row, approval, wallet) && row.network === terms.network
    && Number.isSafeInteger(row.nonce_fence) && row.nonce_fence >= 0 && row.expected_nonce === row.nonce_fence + 1
    && (!close || (row.payload_hash === close.payloadHash && row.nonce_fence === close.nonceFence)), 'payment_differs');
  const { content } = parse(row.payload);
  need(object(content) && content.type === 'native', 'payload_differs');
  const amount = typeof content.amount === 'string' && /^(0|[1-9][0-9]*)$/.test(content.amount) ? BigInt(content.amount)
    : Number.isSafeInteger(content.amount) && content.amount >= 0 ? BigInt(content.amount) * 1000000000n : null;
  need(content.nonce === row.expected_nonce && sameWallet(content.from, wallet) && sameWallet(content.to, row.target)
    && amount === BigInt(row.amount_os), 'payload_differs');
  need(handed.length === 1 && handoff.data.nonceFence === row.nonce_fence && handoff.data.expectedNonce === row.expected_nonce
    && handoff.data.payloadHash === row.payload_hash, 'history_broken');
  if (close || returning || grant?.lane_stage !== 'signed') {
    need(!db.prepare('SELECT 1 FROM returned_payment_reviews WHERE operation_id=?').get(id), 'payment_evidence');
    const ended = !close && !returning && checkedEnd(operation, row, events);
    need([row.reported_tx_hash, row.reported_at, row.observation, row.verified_at].every(value => value === null)
      && report?.tx_hash == null && !used && !events.some(({ type, seq, data }) => (type === 'payment_close_checked' && !ended)
        || (seq > handoff.seq && (data.txHash != null || data.hashNamed === true || data.nonce > row.nonce_fence))), 'payment_evidence');
  }
  if (copy && !close) need(grant?.lane_stage === 'signed' && hash(grant.confirmed_hash), 'payment_evidence');
  if (!grant) need(!close && !report && markedHandout(events), 'lane_unsigned');
  return { approved: row.payload_hash, content, copy };
}

/** Whether the saved proof names an included transaction and a subsequent empty address read for this CREATE. */
export function spentProofMatches(proofs, { nonce, to }) {
  const transaction = proofs?.nonce?.transaction, absence = proofs?.absence;
  return proofs?.nonce?.planned === nonce && text(to) && absence?.storageAddress === to && hash(transaction?.hash)
    && [transaction.blockNumber, absence.blockNumber].every(block => Number.isSafeInteger(block) && block >= 0)
    && absence.blockNumber >= transaction.blockNumber;
}

function claimBinding(operation, terms, protocol, events, saved, claim) {
  const wallet = terms.buyer.wallet, writer = 'did:demos:agent:' + wallet.slice(2);
  const { planId, requestHash, logicalAddress, agreementHash, nonce, nativeAddress } = claim.data;
  const anchor = events.findLast(event => ['protocol_wallet_anchor_intent', 'protocol_wallet_anchor_not_issued'].includes(event.type));
  const intent = protocol.walletAnchor, chainIdentity = terms.domain?.chainIdentity;
  need(saved?.account_id === operation.account_id && saved.wallet === wallet && text(saved.delivery_id)
    && contentHash(terms) === operation.terms_hash && terms.domain?.network === terms.network && hash(chainIdentity)
    && text(operation.job_id) && terms.protocol?.jobId === operation.job_id && hash(planId) && hash(requestHash)
    && text(logicalAddress) && hash(agreementHash) && Number.isSafeInteger(nonce) && nonce > 0 && text(nativeAddress)
    && protocol.planned?.plan?.agreementHash === agreementHash && protocol.planned.anchorAddress === logicalAddress
    && anchor?.data.logicalAddress === logicalAddress && anchor.data.agreementHash === agreementHash
    && !events.some(e => ['protocol_wallet_anchor_read_back', 'payment_handout_marked', 'payment_handoff'].includes(e.type)));
  const released = intent === null && anchor.type === 'protocol_wallet_anchor_not_issued' && anchor.seq > claim.seq;
  need(released || (anchor.type === 'protocol_wallet_anchor_intent' && anchor.seq < claim.seq
    && intent?.writer === writer && intent.logicalAddress === logicalAddress && intent.receiptContentHash === agreementHash
    && intent.jobId === operation.job_id && contentHash(intent.artifact) === agreementHash));
  const binding = { operationId: operation.id, termsHash: operation.terms_hash, planId, requestHash, nonce, nativeAddress,
    logicalAddress, agreementHash, wallet, network: terms.network, chainIdentity, jobId: operation.job_id, deliveryId: saved.delivery_id };
  return { binding, released };
}

// Only the one claim of this retained request can name an unused signer.
export function claimedMark(db, operation, row, readback = false) {
  const { protocol } = parse(operation.state), events = paymentHistory(db, operation.id);
  const claims = events.filter(event => event.type === 'protocol_wallet_anchor_claimed');
  const saved = db.prepare('SELECT delivery_id,account_id,wallet FROM purchase_session_recovery WHERE operation_id=?').get(operation.id);
  need(row.state === 'claimed' && saved?.delivery_id === row.delivery_id && protocol.walletAnchorClaimed === true
    && protocol.walletAnchorDelivery === true && protocol.walletAnchor && !protocol.walletAnchorReceipt && !protocol.agreement && claims.length === 1);
  // After verifying this mark the client keeps the original intent for late readback and appends its delivery id.
  const ended = events.filter(event => event.seq > claims[0].seq && event.type === 'protocol_wallet_anchor_not_issued');
  if (ended.length) {
    const [{ data }] = ended, { logicalAddress, agreementHash } = claims[0].data;
    need(readback && ended.length === 1 && canonicalize(data) === canonicalize({
      stage: protocol.stage, logicalAddress, agreementHash, reason: 'handoff-never-signed', hostDeliveryId: row.delivery_id }));
  }
  const history = ended.length ? events.filter(event => event !== ended[0]) : events;
  const { binding } = claimBinding(operation, parse(operation.terms), protocol, history, saved, claims[0]);
  const request = parse(Buffer.from(row.request_bytes).toString()), { content } = request.transaction;
  const { planId, nonce, nativeAddress, logicalAddress, agreementHash, requestHash } = binding;
  const claim = { planId, nonce, nativeAddress, logicalAddress, agreementHash, requestHash };
  if (Object.hasOwn(claims[0].data, 'feeCeilingOs')) claim.feeCeilingOs = row.fee_ceiling_os;
  need(canonicalize(claim) === canonicalize(claims[0].data) && requestHash === row.request_hash
    && request.logicalAddress === logicalAddress && request.contentHash === agreementHash && request.artifactKind === 'Agreement'
    && content.nonce === nonce && content.to === nativeAddress && content.from === binding.wallet && content.from_ed25519_address === binding.wallet
    && content.network === binding.network && content.chainIdentity === binding.chainIdentity && /^[1-9][0-9]{0,18}$/.test(row.fee_ceiling_os));
  return { ...binding, ...claim, accountId: operation.account_id, state: 'claimed' };
}

function missingClaim(operation, terms, protocol, events, saved, claim, stages) {
  const { binding, released } = claimBinding(operation, terms, protocol, events, saved, claim);
  const { requestHash, nonce, nativeAddress } = binding;
  if (!stages.length) {
    need(!released);
    return { lane: 'unknown', cause: 'record_unreadable', missingClaim: binding };
  }
  const body = parse(stages[0].body);
  need(stages.length === 1 && stages[0].kind === 'retirement' && body.state === 'retired' && body.hash === null
    && body.claim === sha256Hex(canonicalize(binding)) && spentProofMatches(body.proofs, { nonce, to: nativeAddress })
    && ['cancelled', 'expired', 'agreement_rejected'].includes(operation.status));
  return { retiredClaim: requestHash };
}

function checkCreate(db, operation, terms, protocol, events, grant, issuing, spent) {
  const { id } = operation;
  const delivery = db.prepare('SELECT * FROM agreement_create_deliveries WHERE operation_id=?').get(id);
  const saved = db.prepare('SELECT delivery_id,account_id,wallet FROM purchase_session_recovery WHERE operation_id=?').get(id);
  const claims = events.filter(event => event.type === 'protocol_wallet_anchor_claimed');
  need(object(protocol) && (protocol.walletAnchorClaimed === undefined || protocol.walletAnchorClaimed === true));
  const deliveryId = delivery?.delivery_id ?? saved?.delivery_id ?? id;
  const stages = db.prepare('SELECT seq,kind,body FROM agreement_create_events WHERE delivery_id=? ORDER BY seq').all(deliveryId);
  need(stages.every(({ seq, body }, index) => seq === index + 1 && object(parse(body))), 'history_broken');
  if (!delivery) {
    if (protocol.walletAnchorClaimed && claims.length === 1 && !protocol.walletAnchorReceipt && !protocol.agreement && !grant) {
      return missingClaim(operation, terms, protocol, events, saved, claims[0], stages);
    }
    need(!protocol.walletAnchorClaimed && !claims.length && !protocol.walletAnchorReceipt && !protocol.agreement && !grant && !stages.length);
    return { delivery: null };
  }
  need(text(delivery.delivery_id) && (!saved || saved.delivery_id === delivery.delivery_id) && delivery.account_id === operation.account_id
    && delivery.wallet === terms.buyer.wallet && delivery.terms_hash === operation.terms_hash && delivery.kind === DEVNET_AGREEMENT_KIND
    && delivery.request_bytes instanceof Uint8Array && sha256Hex(delivery.request_bytes) === delivery.request_hash);
  const request = parse(Buffer.from(delivery.request_bytes).toString());
  need(agreementRequestHash(request) === delivery.request_hash && request.kind === delivery.kind && request.jobId === operation.job_id
    && request.network === terms.network && request.owner === 'did:demos:agent:' + delivery.wallet.slice(2));
  // An earlier client could store the request without a claim. A saved claim always names this request.
  need(protocol.walletAnchorClaimed ? claims.length === 1 && claims[0].data.requestHash === delivery.request_hash : !claims.length);
  const started = text(delivery.start_record_id) && text(delivery.claim_expires_at) && /^[1-9][0-9]*$/.test(delivery.claim_expires_at)
    && Number.isSafeInteger(Number(delivery.claim_expires_at));
  let passSigned = false;
  if (delivery.state === 'issued') {
    need(!grant && !stages.length && !protocol.walletAnchorReceipt && !protocol.agreement && delivery.claimed_at === null && delivery.journal_capability_hash === null
      && (started || (delivery.start_record_id === null && delivery.claim_expires_at === null)));
  } else {
    need(delivery.state === 'claimed' && started && text(delivery.claimed_at) && Number.isFinite(Date.parse(delivery.claimed_at))
      && hash(delivery.journal_capability_hash) && (issuing ? !grant && !stages.length : grant || spent?.(delivery)));
    if (stages.some(({ kind, body }) => !['retirement', 'pass'].includes(kind) || (kind === 'retirement' && parse(body).hash != null))) {
      need(grant?.lane_stage === 'signed' && hash(grant.lease_hash) && grant.given_back_at === null);
    } else if (grant?.lane_stage === 'unsigned') {
      const passes = stages.filter(({ kind }) => kind === 'pass').map(({ body }) => parse(body).hash);
      if (passes.some(value => value != null)) {
        need(grant.lease_hash === null && !stages.some(({ kind }) => kind === 'retirement')
          && passes.every(value => hash(value) && value === passes[0]));
        passSigned = true;
      }
    } else if (stages.some(({ kind }) => kind === 'pass')) need(hash(grant?.lease_hash));
  }
  return { approved: delivery.request_hash, delivery, ...(passSigned ? { passSigned } : {}) };
}

/**
 * Returns the lane and its checked rows. Only the close also requires an unleased signed grant. More than one grant makes the lane
 * unknown. A fetched request without a grant is unknown too, unless `spent(delivery)` finds the whole proof that it can never be included.
 */
export function relayRecord(db, id, kind, { at = Date.now(), close, returning = false, issuing = false, spent } = {}) {
  try {
    const operation = db.prepare("SELECT * FROM operations WHERE id=? AND kind='purchase'").get(id);
    need(operation && text(operation.account_id), 'purchase_state');
    const terms = parse(operation.terms), wallet = terms.buyer?.wallet, state = parse(operation.state);
    need(object(state) && (!Object.hasOwn(state, 'protocol') || object(state.protocol)) && text(wallet) && (terms.buyer.accountId === undefined || terms.buyer.accountId === operation.account_id), 'buyer_differs');
    if (close || terms.protocol?.profile) need(contentHash(terms) === operation.terms_hash, 'terms_differ');
    const events = paymentHistory(db, id);
    need(events !== undefined, 'record_unreadable');
    need(events && (events.length || !terms.protocol?.profile), 'history_broken');
    const grants = laneGrants(db, id, kind);
    need(grants.length <= 1, 'grant_differs');
    const [grant] = grants;
    const record = kind === 'pay' ? checkPayment(db, operation, terms, wallet, events, grant, close, returning)
      : checkCreate(db, operation, terms, state.protocol, events, grant, issuing, spent);
    if (returning && kind === 'create') need(!db.prepare('SELECT 1 FROM agreement_create_events WHERE delivery_id=?').get(record.delivery?.delivery_id));
    if (grant) checkGrant(db, operation, kind, wallet, record?.approved, grant, at, close, returning);
    if (close || returning) need(!record.copy, 'payment_evidence');
    return { lane: record?.passSigned ? 'signed' : grant?.lane_stage ?? 'unsigned', accountId: operation.account_id, grant, ...record };
  } catch (error) {
    if (error?.code?.startsWith('ERR_SQLITE')) throw error;
    if (error.closeCause || error instanceof SyntaxError || error instanceof TypeError || error instanceof RangeError || error.code === 'ERR_OUT_OF_RANGE') {
      return { lane: 'unknown', cause: error.closeCause ?? 'record_unreadable' };
    }
    throw error;
  }
}
