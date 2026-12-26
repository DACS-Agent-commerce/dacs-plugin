import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '@kynesyslabs/dacs-client';
import * as createLimits from '../../public/portal/agreement-create-limits.mjs';
import { transaction } from '../store/database.mjs';
import { APPROVAL_WITHDRAWN, isWithdrawn } from '../sdk/approval-withdrawal.mjs';
import { assertSameContext } from '../sdk/purchase-recovery.mjs';
import { createHandoutMarks, handoutMarked, paymentHandedOut } from './payment-handout-mark.mjs';
import { CONFIRMED_PAYMENT_COPY_EVENT, osString, readConfirmedPaymentCopy, saveConfirmedPaymentCopy } from './confirmed-payment-copy.mjs';
import { ALREADY_FORWARDED, handoffExpiry, RELAY_PHASES, RelayAccessError } from './relay-access.mjs';
import { checkJournalRoom, JOURNAL_FULL_RELAY_CAUSE } from './relay-journal-room.mjs';
import {
  authenticateWallet, checkSizes, checkTransfer, compareCreate, comparePayment, readBindingBody, readSignedTransaction, sameWallet,
} from './signed-relay-request.mjs';

const { AGREEMENT_CREATE_JOURNAL_MAX_BYTES, AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES } = createLimits;
const CREATE_RPC_MAX_BYTES = createLimits.AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES ?? 204800;

const SIGNED_RELAY_MAX_MS = 600000;
/** Margin reserved for telling the seller after payment. The client keeps its own, longer limits before it starts a purchase or a payment. */
export const PAYMENT_REPORT_MARGIN_MS = 5 * 60 * 1000;
export const PAYMENT_WINDOW_ENDED = 'signed_relay_payment_window_ended';
export const PAYMENT_WINDOW_ENDED_MESSAGE = 'The time for this payment or the seller session is over. Nothing was paid to the seller. Cancel this purchase and prepare a new one if you still want to buy.';
const AUTH_RETENTION_MS = SIGNED_RELAY_MAX_MS + 120000;
const SWEEP_INTERVAL_MS = 60000;
const SWEEP_LIMIT = 200;
const AUTH_LIMIT = 16;
const OS_PER_DEM = 1000000000n;
const FINISH_SIGNED_PHASES = new Set(['confirmTx', 'broadcast', 'broadcastTx']);
// The states from which the client's approval and hand-out steps give a payment out.
const HANDED_OUT_FROM = new Set(['awaiting_approval', 'approved']);
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => sha256Hex(canonicalize(value));

function refusal(causeCode) {
  const error = new RelayAccessError();
  error.causeCode = causeCode;
  return error;
}

function requireRelay(condition, cause = 'signed_relay_refused') {
  if (!condition) throw refusal(cause);
}

function checked(result) {
  requireRelay(result.ok, result.cause);
  return result;
}

// Store faults and exceptions from the injected authority checks also deny access.
function guarded(work) {
  return (...args) => {
    try { return work(...args); }
    catch (error) {
      if (error instanceof RelayAccessError && Object.hasOwn(error, 'causeCode')) throw error;
      throw refusal('signed_relay_refused');
    }
  };
}

function holder(db, operationId, kind) {
  return db.prepare("SELECT * FROM signed_relay_grants WHERE operation_id=? AND kind=? AND lane_stage='signed'").get(operationId, kind);
}

function payGrant(db, operationId) {
  return db.prepare("SELECT 1 FROM signed_relay_grants WHERE operation_id=? AND kind='pay' AND lane_stage='unsigned'").get(operationId);
}

/** Whether a purchase has a payment grant, signed or not. Database errors throw. */
export const hasPayGrant = (db, operationId) => Boolean(db.prepare("SELECT 1 FROM signed_relay_grants WHERE operation_id=? AND kind='pay'").get(operationId));

/**
 * Returns the durable signed state reader. A payment handed out without a grant is 'unsigned' when its saved history shows
 * that no page got it (payment-handout-mark.mjs), else 'unknown'. Invalid lane arguments and database errors throw.
 */
export function createSignedLaneReader({ db }) {
  return ({ operationId, kind }) => {
    if (typeof operationId !== 'string' || !['pay', 'create'].includes(kind)) throw new TypeError('signed_relay_input_invalid');
    if (holder(db, operationId, kind)) return 'signed';
    if (kind === 'pay' && !payGrant(db, operationId) && paymentHandedOut(db, operationId) && !handoutMarked(db, operationId)) return 'unknown';
    return 'unsigned';
  };
}

/** Returns whether a signed CREATE fits the journal with its wrapper. Unserializable input throws. */
export function journalFits(transaction) {
  return Buffer.byteLength(JSON.stringify(transaction)) + AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES <= AGREEMENT_CREATE_JOURNAL_MAX_BYTES;
}

function claimExpiry(value) {
  requireRelay(typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value)
    && Number.isSafeInteger(Number(value)), 'signed_relay_expiry_unreadable');
  return Number(value);
}

// Signed numbers count whole DEM. Strings already count OS.
function os(value) {
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) return BigInt(value);
  requireRelay(Number.isSafeInteger(value) && value >= 0);
  return BigInt(value) * OS_PER_DEM;
}

function charge({ content }, create) {
  const { transaction_fee: fee, gcr_edits: edits } = content;
  requireRelay(fee.rpc_address === null);
  return os(fee.network_fee) + os(fee.rpc_fee) + os(fee.additional_fee)
    + os(edits[2].amount) + (create ? os(edits[0].amount) : 0n);
}

// Whether the saved payment, its approval and the purchase's own terms name the same transfer.
function paymentAgrees(operation, row, approved, wallet) {
  const { seller, price } = JSON.parse(operation.terms);
  return row?.kind === 'dem-transfer' && row.payload_hash === digest(JSON.parse(row.payload)) && approved?.terms_hash === operation.terms_hash
    && sameWallet(approved.signer_address, wallet) && sameWallet(row.from_address, wallet)
    && sameWallet(row.target, seller.payee) && typeof row.amount_os === 'string' && row.amount_os === price.amountOs;
}

const exactly = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const CLOSE_KEYS = ['step', 'operationId', 'accountId', 'payer', 'network', 'chainIdentity', 'payloadHash', 'payloadDigest', 'nonceFence', 'ownEntry'];
const ENTRY_KEYS = ['nonce', 'to', 'amountOs', 'payloadDigest', 'operationId', 'cancelledAt'];

/** The client's digest of a transfer's content, by which its source journal names it. A content without its addresses throws. */
export function transferDigest({ type, from, to, amount, data, nonce, timestamp }) {
  const address = value => '0x' + value.toLowerCase().replace(/^0x/, '');
  return digest({ type, from: address(from), to: address(to), amount, data, nonce, timestamp });
}

/**
 * Returns the frozen synchronous function `closePayment`, which takes the right to pay away from a payment that stopped
 * before signing. `recovery.get(id)` reads the purchase's recovery row, `binding()` the current startup binding digest,
 * and `signedLane` is the one lane reader. Invalid dependencies throw TypeError.
 *
 * `closePayment` takes exactly CLOSE_KEYS. Step 'close' returns 'closed' only after its own transaction committed, so it
 * refuses inside another one. It sets the grant's expiry to 0 and deletes its capability; on a closed payment it changes nothing.
 * Step 'finish' returns 'checked' and only reads, inside the caller's status transaction. `ownEntry` is the source
 * journal's own cancellation entry or null; a first close takes only null. Any doubt throws OperationError
 * payment_close_refused, changes nothing and logs the cause.
 */
export function createPaymentClose({ db, accounts, recovery, binding, signedLane, now, log } = {}) {
  const functions = [db?.prepare, accounts?.walletOwner, accounts?.walletLinkGeneration, recovery?.get, binding, signedLane, now, log?.warn];
  if (!functions.every(fn => typeof fn === 'function')) throw new TypeError('payment_close_input_invalid');
  const one = sql => { const statement = db.prepare(sql); return id => statement.get(id); };
  const all = sql => { const statement = db.prepare(sql); return id => statement.all(id); };
  const purchase = one("SELECT * FROM operations WHERE id=? AND kind='purchase'"), coordinates = one('SELECT * FROM write_coordinates WHERE operation_id=?');
  const approval = one('SELECT * FROM approvals WHERE operation_id=?'), capability = one('SELECT * FROM relay_capabilities WHERE capability_hash=?');
  const reportedHash = one('SELECT 1 FROM purchase_wallet_reports WHERE operation_id=? AND tx_hash IS NOT NULL');
  const usedNonce = one('SELECT 1 FROM wallet_nonce_consumptions WHERE operation_id=?');
  const history = all('SELECT seq, type, data FROM operation_events WHERE operation_id=? ORDER BY seq');
  const payGrants = all("SELECT * FROM signed_relay_grants WHERE operation_id=? AND kind='pay'");
  const admissions = all('SELECT * FROM signed_relay_auth WHERE capability_hash=? ORDER BY rowid');
  const close = db.prepare(`UPDATE signed_relay_grants SET expires_at=0 WHERE capability_hash=? AND operation_id=? AND account_id=? AND approved_hash=?
    AND kind='pay' AND issuer='handoff' AND lane_stage='signed' AND first_signed_phase='bind' AND expires_at=? AND expires_at>0
    AND lease_hash IS NULL AND confirmed_hash IS NULL AND confirmed_canonical_hash IS NULL`);
  const revoke = db.prepare('DELETE FROM relay_capabilities WHERE capability_hash=? AND operation_id=?');
  const need = (condition, cause) => { if (!condition) throw Object.assign(new Error(cause), { closeCause: cause }); };

  // The buyer, the wallet link and the startup binding are still those the purchase was reserved with.
  function checkBuyer(input, operation, wallet) {
    const { operationId, accountId } = input, row = recovery.get(operationId), walletOwner = accounts.walletOwner(wallet);
    need(operation.account_id === accountId && walletOwner === accountId && sameWallet(wallet, input.payer), 'buyer_differs');
    need(['active', 'recovered'].includes(row?.state), 'recovery_row_unusable');
    assertSameContext(row, { accountId, wallet, walletOwner, linkGeneration: accounts.walletLinkGeneration(wallet), bindingDigest: binding() });
  }

  // The handed-over payment is the one named, whole and unchanged, and nothing on record shows that it was sent.
  function checkPayment(input, operation, terms, wallet) {
    const { operationId, network, payloadHash, nonceFence, ownEntry } = input, row = coordinates(operationId), expectedNonce = nonceFence + 1;
    need(contentHash(terms) === operation.terms_hash && terms.network === network && terms.domain.network === network
      && terms.domain.chainIdentity === input.chainIdentity, 'terms_differ');
    need(paymentAgrees(operation, row, approval(operationId), wallet) && row.network === network && row.payload_hash === payloadHash
      && row.nonce_fence === nonceFence && row.expected_nonce === expectedNonce, 'payment_differs');
    const { content } = JSON.parse(row.payload), { payee } = terms.seller, { amountOs } = terms.price;
    need(content.nonce === expectedNonce && sameWallet(content.from, wallet) && sameWallet(content.to, payee) && os(content.amount) === BigInt(amountOs)
      && transferDigest(content) === input.payloadDigest, 'payload_differs');
    need([row.reported_tx_hash, row.reported_at, row.observation, row.verified_at].every(value => value === null)
      && !reportedHash(operationId) && !usedNonce(operationId), 'payment_evidence');
    const events = history(operationId).map(event => ({ ...event, data: JSON.parse(event.data) }));
    const handed = events.filter(({ type }) => type === 'payment_handoff'), [handoff] = handed;
    need(handed.length === 1 && events.every(({ seq, data }, index) => seq === index + 1 && object(data)) && handoff.data.nonceFence === nonceFence
      && handoff.data.expectedNonce === expectedNonce && handoff.data.payloadHash === payloadHash, 'history_broken');
    need(!events.some(({ seq, type, data }) => type === 'payment_close_checked' || (seq > handoff.seq
      && (data.txHash != null || data.hashNamed === true || data.nonce > nonceFence))), 'payment_evidence');
    need(ownEntry === null || (exactly(ownEntry, ENTRY_KEYS) && ownEntry.nonce === expectedNonce && sameWallet(ownEntry.to, payee) && ownEntry.amountOs === amountOs
      && ownEntry.payloadDigest === input.payloadDigest && ownEntry.operationId === operationId
      && new Date(ownEntry.cancelledAt).toISOString() === ownEntry.cancelledAt), 'own_entry_differs');
  }

  // The purchase's only pay grant, with a bind as its first admission and nothing beyond one signature request.
  function heldGrant({ operationId, accountId, payloadHash }, wallet) {
    const grants = payGrants(operationId), [grant] = grants, at = now();
    need(signedLane({ operationId, kind: 'pay' }) === 'signed', 'lane_unsigned');
    need(grants.length === 1 && isHash(grant.capability_hash) && grant.issuer === 'handoff' && grant.lane_stage === 'signed' && grant.first_signed_phase === 'bind'
      && Number.isSafeInteger(grant.signed_at) && grant.signed_at > 0 && grant.signed_at <= at && grant.account_id === accountId
      && sameWallet(grant.wallet, wallet) && grant.approved_hash === payloadHash, 'grant_differs');
    need(grant.lease_hash === null && grant.confirmed_hash === null && grant.confirmed_canonical_hash === null, 'grant_leased');
    const rows = admissions(grant.capability_hash);
    need(rows.length > 0 && rows.length <= AUTH_LIMIT && rows[0].phase === 'bind' && rows[0].admitted_at === grant.signed_at
      && rows.every((row, index) => isHash(row.auth_hash) && isHash(row.request_hash) && Number.isSafeInteger(row.admitted_at) && row.admitted_at <= at
        && (index === 0 || row.admitted_at >= rows[index - 1].admitted_at)), 'admissions_broken');
    need(rows.every(({ phase }) => phase === 'bind' || phase === 'signature') && rows.filter(({ phase }) => phase === 'signature').length <= 1, 'admitted_beyond_signature');
    return grant;
  }

  function run(input) {
    need(exactly(input, CLOSE_KEYS) && ['close', 'finish'].includes(input.step) && ['operationId', 'accountId', 'payer', 'network', 'chainIdentity']
      .every(key => typeof input[key] === 'string' && input[key]) && isHash(input.payloadHash) && isHash(input.payloadDigest)
      && Number.isSafeInteger(input.nonceFence) && input.nonceFence >= 0, 'input_invalid');
    const { step, operationId, accountId, payloadHash } = input;
    need(db.isTransaction === (step === 'finish'), 'transaction_misplaced');
    return transaction(db, () => {
      const operation = purchase(operationId);
      need(operation && ['payment_handoff', 'payment_uncertain'].includes(operation.status), 'purchase_state');
      const terms = JSON.parse(operation.terms), { wallet } = terms.buyer;
      checkBuyer(input, operation, wallet);
      checkPayment(input, operation, terms, wallet);
      const grant = heldGrant(input, wallet), key = grant.capability_hash, relay = capability(key);
      need(!history(operationId).some(({ type }) => type === CONFIRMED_PAYMENT_COPY_EVENT), 'payment_evidence');
      if (grant.expires_at === 0) {
        need(relay === undefined, 'half_closed');
        return step === 'close' ? 'closed' : 'checked';
      }
      need(step === 'close' && input.ownEntry === null, 'not_closed');
      need(relay?.account_id === accountId && relay.operation_id === operationId && sameWallet(relay.wallet, wallet)
        && relay.phases === RELAY_PHASES.join(','), 'capability_differs');
      need(close.run(key, operationId, accountId, payloadHash, grant.expires_at).changes === 1 && revoke.run(key, operationId).changes === 1, 'close_lost');
      return 'closed';
    });
  }

  return Object.freeze(function closePayment(input) {
    try { return run(input); }
    catch (error) {
      log.warn('payment_close_refused', { step: input?.step === 'finish' ? 'finish' : 'close', cause: error?.closeCause ?? (error instanceof OperationError ? error.code : 'record_unreadable') });
      throw new OperationError('payment_close_refused', 'This payment is still unresolved. The wallet remains held.');
    }
  });
}

function validAccess(access) {
  return typeof access?.operationId === 'string' && isHash(access.capabilityHash) && typeof access.recheck === 'function';
}

/** Creates synchronous grant, admission and final authorization checks. Invalid dependencies throw TypeError. */
export function createSignedRelayAdmission({ db, relayAccess, accounts, delivery, signedLane, registeredNativeTransport,
  recoveryHeld = () => false, journalOf, currentBinding, stopped, clientNamespace, feeCeilingOs, now } = {}) {
  const functions = [db?.prepare, relayAccess?.mint, relayAccess?.admit, accounts?.walletOwner, delivery?.effectAuthority,
    delivery?.events, signedLane, recoveryHeld, journalOf, currentBinding, stopped, now];
  if (!functions.every(fn => typeof fn === 'function') || !object(registeredNativeTransport)) {
    throw new TypeError('signed_relay_input_invalid');
  }
  if (typeof feeCeilingOs !== 'string' || !/^[1-9][0-9]*$/.test(feeCeilingOs)
    || !object(clientNamespace) || clientNamespace.PAID_WRITE_FEE_CEILING_OS !== feeCeilingOs) {
    throw new TypeError('fee_ceiling_unavailable');
  }

  const grantByHash = db.prepare('SELECT * FROM signed_relay_grants WHERE capability_hash=?');
  const capability = db.prepare('SELECT * FROM relay_capabilities WHERE capability_hash=?');
  const purchase = db.prepare("SELECT * FROM operations WHERE id=? AND kind='purchase'");
  const coordinates = db.prepare('SELECT * FROM write_coordinates WHERE operation_id=?');
  const approval = db.prepare('SELECT * FROM approvals WHERE operation_id=?');
  const deliveries = db.prepare('SELECT * FROM agreement_create_deliveries WHERE operation_id=?');
  const phaseRow = db.prepare('SELECT 1 FROM signed_relay_auth WHERE capability_hash=? AND phase=?');
  const hasPhase = (grant, phase) => Boolean(phaseRow.get(grant.capability_hash, phase));
  const authorization = db.prepare(`SELECT a.auth_hash, a.phase, g.confirmed_hash FROM signed_relay_auth a
    JOIN signed_relay_grants g USING (capability_hash) WHERE a.capability_hash=? AND a.request_hash=? ORDER BY a.rowid DESC`);
  const authRow = db.prepare('SELECT 1 FROM signed_relay_auth WHERE auth_hash=?');
  const newestFirst = db.prepare('SELECT auth_hash FROM signed_relay_auth WHERE capability_hash=? AND phase=? ORDER BY rowid DESC');
  // Per confirmation whose final check this process made, by authentication: whether that check ever let it go to the node.
  // The registered transport asks the node only after its check answered true. No entry means that nothing is known.
  const released = new Map();
  // Single-use in-process proofs created before a payment handoff, each with the id of the mark it saved; nothing outside this
  // admission is accepted.
  const paymentProofs = new WeakMap(), marks = createHandoutMarks({ db, now });
  let nextSweep = 0;

  // One confirmation and one broadcast for each grant. Only a confirmation that this process knows was never let go may be
  // asked for again. After a restart, and for a broadcast, an earlier admission always counts as forwarded.
  function requireFirst({ capability_hash: key }, phase) {
    if (phase === 'bind') return;
    // The broadcast outlives the other admissions. Only this process can recognize a claim for a confirmation it let through.
    if (phaseRow.get(key, 'broadcastTx')) {
      if (phase === 'broadcast') requireRelay(released.get(newestFirst.get(key, 'confirmTx')?.auth_hash) === true);
      throw refusal(ALREADY_FORWARDED);
    }
    if (phase === 'confirmTx') requireRelay(newestFirst.all(key, phase).every(row => released.get(row.auth_hash) === false), ALREADY_FORWARDED);
  }

  function paymentWindowEnd(operation) {
    const handoff = handoffExpiry(operation.handoff_expires_at), saved = handoffExpiry(operation.expires_at);
    requireRelay(Number.isSafeInteger(handoff) && Number.isSafeInteger(saved), PAYMENT_WINDOW_ENDED);
    let protocol;
    try { protocol = JSON.parse(operation.state)?.protocol; } catch { throw refusal(PAYMENT_WINDOW_ENDED); }
    const rawEnds = [
      protocol?.sessionCommandCapability?.expiresAt,
      protocol?.sessionDelegation?.payload?.expiresAt,
      protocol?.sessionBegin?.scope?.expiresAt,
    ].filter(value => value !== undefined);
    requireRelay(rawEnds.length > 0 && rawEnds.every(value => Number.isSafeInteger(value) && value > 0), PAYMENT_WINDOW_ENDED);
    return Math.min(handoff, saved, ...rawEnds) - PAYMENT_REPORT_MARGIN_MS;
  }

  // Grant issuance and each subsequent authority check read the same approved rows.
  function paymentRows(operation, wallet, at) {
    requireRelay(!isWithdrawn(operation), APPROVAL_WITHDRAWN);
    const row = coordinates.get(operation.id), expiry = paymentWindowEnd(operation);
    requireRelay(expiry > at, PAYMENT_WINDOW_ENDED);
    requireRelay(operation.status === 'payment_handoff' && paymentAgrees(operation, row, approval.get(operation.id), wallet));
    return { row, hash: row.payload_hash, expiry };
  }

  function createRows(operation, wallet, at, finishSigned = false) {
    if (isWithdrawn(operation)) {
      requireRelay(finishSigned && signedLane({ operationId: operation.id, kind: 'create' }) === 'signed', APPROVAL_WITHDRAWN);
    }
    const row = deliveries.get(operation.id);
    requireRelay(row?.state === 'claimed', 'signed_relay_not_claimed');
    const expiry = claimExpiry(row.claim_expires_at);
    checked(checkSizes({ retainedRequest: row.request_bytes }));
    requireRelay(expiry > at && row.account_id === operation.account_id && sameWallet(row.wallet, wallet)
      && row.terms_hash === operation.terms_hash && sha256Hex(row.request_bytes) === row.request_hash
      && delivery.effectAuthority(operation.id)?.ok === true);
    return { row, hash: row.request_hash, expiry };
  }

  function authority(operationId, kind, at, finishSigned = false) {
    // Both grants and every live check, including the final send check, use this same recovery decision.
    requireRelay(recoveryHeld(operationId) === false, 'recovery_held');
    const operation = purchase.get(operationId);
    requireRelay(operation);
    const wallet = JSON.parse(operation.terms).buyer.wallet;
    requireRelay(typeof wallet === 'string' && accounts.walletOwner(wallet) === operation.account_id);
    const approved = kind === 'pay' ? paymentRows(operation, wallet, at) : createRows(operation, wallet, at, finishSigned);
    return { ...approved, accountId: operation.account_id, wallet };
  }

  function requireRoom(operationId, kind) {
    requireRelay(checkJournalRoom({ journal: journalOf(), db, operationId, phase: kind, now }).ok, JOURNAL_FULL_RELAY_CAUSE);
  }

  // A payment whose broadcast was admitted may be out. No answer refuses it for its time, the room or a busy connection: this is named instead.
  function refuseAfterBroadcast({ capabilityHash }, waiting) {
    if (!phaseRow.get(capabilityHash, 'broadcastTx')) return;
    // A waiting bind or signature has not reached admission. Check it without consuming its authentication.
    if (waiting) readRequest(waiting, false);
    throw refusal(ALREADY_FORWARDED);
  }

  function preparePaymentGrant({ operationId }) {
    requireRelay(typeof operationId === 'string' && operationId.length > 0);
    requireRelay(signedLane({ operationId, kind: 'pay' }) === 'unsigned', 'signed_relay_recovery_unavailable');
    // A payment that was handed out already is asked for no time and no room: the client gives nothing out again and says so.
    if (!paymentHandedOut(db, operationId)) {
      const operation = purchase.get(operationId);
      // The time that the grant asks. Here the approval, the wallet's number and the mark are still unused. A held or withdrawn purchase
      // keeps its own answer.
      if (HANDED_OUT_FROM.has(operation?.status) && !isWithdrawn(operation) && recoveryHeld(operationId) === false) requireRelay(paymentWindowEnd(operation) > now(), PAYMENT_WINDOW_ENDED);
      requireRoom(operationId, 'pay');
    }
    const markId = marks.mark(operationId);
    // A payment that has its grant gets no mark: the client then gives nothing out again, and this proof can never grant.
    requireRelay(markId !== null || payGrant(db, operationId), 'signed_relay_recovery_unavailable');
    const proof = Object.freeze(Object.create(null));
    paymentProofs.set(proof, { operationId, markId, used: false });
    return proof;
  }

  function grant(operationId, relay, kind, issuer, proof) {
    const lane = signedLane({ operationId, kind });
    requireRelay(lane !== 'signed', 'signed_relay_recovery_unavailable');
    let record = null;
    if (kind === 'pay') {
      record = object(proof) ? paymentProofs.get(proof) : null;
      requireRelay(record && record.operationId === operationId && record.used === false);
      // Only for a payment that is handed out and has no grant, after this proof's own open mark.
      requireRelay(!hasPayGrant(db, operationId) && marks.grantable(operationId, record.markId), 'signed_relay_recovery_unavailable');
    } else {
      requireRelay(lane === 'unsigned', 'signed_relay_recovery_unavailable');
    }
    const at = now(), retained = authority(operationId, kind, at);
    const minted = capability.get(relay.capabilityHash);
    requireRelay(minted?.operation_id === operationId && minted.account_id === retained.accountId
      && sameWallet(minted.wallet, retained.wallet) && minted.expires_at === relay.expiresAt
      && issuer === (kind === 'pay' ? 'handoff' : 'claim'));
    const expiry = Math.min(handoffExpiry(relay.expiresAt), retained.expiry, at + SIGNED_RELAY_MAX_MS);
    requireRelay(expiry > at);
    if (record) record.used = true;
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(relay.capabilityHash, operationId, retained.accountId, retained.wallet, kind, retained.hash, issuer, expiry);
  }

  // `check` of the time or the room of a request. What it refuses after an admitted broadcast is answered as forwarded.
  function unlessForwarded(access, check) {
    try { return check(); }
    catch (error) {
      if ([PAYMENT_WINDOW_ENDED, JOURNAL_FULL_RELAY_CAUSE].includes(error?.causeCode)) refuseAfterBroadcast(access);
      throw error;
    }
  }

  const live = (access, signed = false, finishSigned = false) => unlessForwarded(access, () => checkLive(access, signed, finishSigned));

  function checkLive(access, signed, finishSigned) {
    requireRelay(stopped() === false && access.recheck() === true);
    const grant = grantByHash.get(access.capabilityHash), at = now();
    requireRelay(grant?.operation_id === access.operationId);
    if (!(grant.expires_at > at)) {
      refuseAfterBroadcast(access);
      if (grant.kind === 'pay' && grant.expires_at > 0) {
        const operation = purchase.get(grant.operation_id);
        if (operation && paymentWindowEnd(operation) <= at) throw refusal(PAYMENT_WINDOW_ENDED);
      }
      throw refusal('signed_relay_refused');
    }
    const winner = holder(db, grant.operation_id, grant.kind);
    requireRelay(winner ? winner.capability_hash === grant.capability_hash : !signed && grant.lane_stage === 'unsigned');
    const retained = authority(grant.operation_id, grant.kind, at, finishSigned && grant.kind === 'create' && Boolean(winner));
    requireRelay(retained.accountId === grant.account_id && sameWallet(retained.wallet, grant.wallet)
      && retained.hash === grant.approved_hash);
    return { grant, row: retained.row };
  }

  // The journal is canonical JSON. Only the server's second digest binds its reordered signed bytes.
  function createCharge(operationId) {
    try {
      const confirmed = holder(db, operationId, 'create'), row = deliveries.get(operationId);
      requireRelay(isHash(confirmed?.confirmed_hash) && isHash(confirmed.confirmed_canonical_hash));
      const match = delivery.events(row.delivery_id).find(event => {
        if (event.kind !== 'browser-stage') return false;
        const tx = event.body.record?.signedTransaction;
        return tx?.hash === confirmed.confirmed_hash && digest(tx) === confirmed.confirmed_canonical_hash;
      });
      requireRelay(match);
      return charge(match.body.record.signedTransaction, true);
    } catch { throw refusal('signed_relay_create_unreadable'); }
  }

  function compare(read, grant, row) {
    const { wallet, kind } = grant, { transaction } = read;
    const input = { transaction, wallet, feeCeilingOs };
    if (kind === 'create') {
      requireRelay(journalFits(transaction), 'signed_relay_journal_bound');
      checked(compareCreate({ ...input, requestBytes: row.request_bytes }));
    } else {
      checked(comparePayment({ ...input, payload: row.payload, expectedNonce: row.expected_nonce }));
    }
    const total = charge(transaction, kind === 'create') + (kind === 'pay' ? createCharge(grant.operation_id) : 0n);
    requireRelay(total <= BigInt(feeCeilingOs), 'signed_relay_fee_refused');
  }

  function checkBinding({ address, phase, transfer }, grant) {
    requireRelay(sameWallet(address, grant.wallet), 'signed_relay_header_invalid');
    if (phase !== 'signature') return;
    if (grant.kind === 'pay') {
      const row = coordinates.get(grant.operation_id);
      const coordinate = { expectedNonce: row.expected_nonce, target: row.target, amountOs: row.amount_os };
      checked(checkTransfer({ transfer, coordinate }));
    } else requireRelay(transfer === null, 'signed_relay_body_invalid');
  }

  function checkClaim(grant, hash, leaseId) {
    requireRelay(grant.lease_hash === sha256Hex(leaseId) && grant.confirmed_hash === hash);
  }

  function advance(grant, { phase, hash, leaseId, transaction }) {
    if (phase === 'bind') return;
    if (phase === 'signature') {
      requireRelay(hasPhase(grant, 'bind'));
      return;
    }
    requireRelay(isHash(grant.lease_hash));
    if (phase === 'broadcast') {
      checkClaim(grant, hash, leaseId);
      return;
    }
    // The hash covers the content only. The canonical digest covers the signature and every other field too.
    const claimed = hasPhase(grant, 'broadcast'), canonical = digest(transaction);
    const confirmed = grant.confirmed_hash === hash && grant.confirmed_canonical_hash === canonical;
    if (phase === 'broadcastTx') {
      requireRelay(claimed && confirmed);
      return;
    }
    requireRelay(phase === 'confirmTx' && !claimed);
    if (grant.confirmed_hash !== null) {
      requireRelay(confirmed);
      return;
    }
    requireRelay(db.prepare(`UPDATE signed_relay_grants SET confirmed_hash=?, confirmed_canonical_hash=?
      WHERE capability_hash=? AND confirmed_hash IS NULL`).run(hash, canonical, grant.capability_hash).changes === 1);
    if (grant.kind === 'pay') {
      try {
        saveConfirmedPaymentCopy({
          db,
          operationId: grant.operation_id,
          capabilityHash: grant.capability_hash,
          wallet: grant.wallet,
          hash,
          canonicalHash: canonical,
          transaction,
          now,
        });
      } catch { throw refusal('signed_relay_copy_unsaved'); }
    }
  }

  // The unique indexes choose the lane holder and consume each signature and claim before dispatch.
  function reserve(access, read, requestHash, authHash) {
    const sweptAt = transaction(db, () => {
      const { grant } = live(access, false, FINISH_SIGNED_PHASES.has(read.phase)), at = now(), key = grant.capability_hash;
      requireFirst(grant, read.phase);
      const count = db.prepare('SELECT count(*) AS n FROM signed_relay_auth WHERE capability_hash=?').get(key);
      requireRelay(count.n < AUTH_LIMIT);
      db.prepare(`INSERT INTO signed_relay_auth (auth_hash, capability_hash, request_hash, phase, admitted_at)
        VALUES (?,?,?,?,?)`).run(authHash, key, requestHash, read.phase, at);
      if (grant.lane_stage === 'unsigned') {
        requireRelay(db.prepare(`UPDATE signed_relay_grants SET lane_stage='signed', first_signed_phase=?, signed_at=?
          WHERE capability_hash=? AND lane_stage='unsigned'`).run(read.phase, at, key).changes === 1);
      }
      advance(grant, read);
      if (at < nextSweep) return null;
      // A signed payment without a lease keeps its admissions: createPaymentClose needs its first bind. At most AUTH_LIMIT rows each.
      // The one admitted broadcast of a grant stays too: it says for good that the transaction may be out.
      db.prepare(`DELETE FROM signed_relay_auth WHERE auth_hash IN
        (SELECT a.auth_hash FROM signed_relay_auth a WHERE a.admitted_at < ? AND a.phase <> 'broadcastTx' AND NOT EXISTS (SELECT 1 FROM signed_relay_grants g
          WHERE g.capability_hash = a.capability_hash AND g.kind = 'pay' AND g.lane_stage = 'signed' AND g.lease_hash IS NULL)
          ORDER BY a.admitted_at LIMIT ?)`)
        .run(at - AUTH_RETENTION_MS, SWEEP_LIMIT);
      return at;
    });
    if (sweptAt === null) return;
    nextSweep = sweptAt + SWEEP_INTERVAL_MS;
    for (const hash of released.keys()) if (!authRow.get(hash)) released.delete(hash);
  }

  // Passive read-only lookup for body-limit selection before parsing: uses up, admits and saves nothing.
  function hasLiveCreateGrant(access) {
    try {
      if (!validAccess(access) || access.recheck() !== true) return false;
      const grant = grantByHash.get(access.capabilityHash), at = now();
      if (grant?.kind !== 'create' || grant.operation_id !== access.operationId || !(grant.expires_at > at)) return false;
      const winner = holder(db, grant.operation_id, 'create');
      if (winner ? winner.capability_hash !== grant.capability_hash : grant.lane_stage !== 'unsigned') return false;
      const retained = authority(grant.operation_id, 'create', at, Boolean(winner));
      return retained.accountId === grant.account_id && sameWallet(retained.wallet, grant.wallet)
        && retained.hash === grant.approved_hash;
    } catch { return false; }
  }

  // Passive read-only lookup: whether a handoff of this purchase's payment was ever granted here, also after that grant ran out.
  const paymentGrant = db.prepare("SELECT 1 FROM signed_relay_grants WHERE operation_id=? AND kind='pay' AND issuer='handoff' LIMIT 1");
  const hasPaymentGrant = operationId => Boolean(paymentGrant.get(operationId));

  function readRequest({ access, rawBody, body, headers }, execute) {
    const initial = grantByHash.get(access.capabilityHash);
    const rawBodyLimit = execute && initial?.kind === 'create' ? CREATE_RPC_MAX_BYTES : undefined;
    checked(checkSizes({ rawBody, rawBodyLimit }));
    requireRelay(rawBody != null, 'signed_relay_body_invalid');
    const read = checked(execute ? readSignedTransaction({ body }) : readBindingBody({ body }));
    requireRelay(initial?.operation_id === access.operationId && access.recheck() === true);
    if (!execute) checkBinding(read, initial);
    const address = execute ? read.transaction.content.from : read.address;
    const { authHash } = checked(authenticateWallet({ headers, address, wallet: initial.wallet, now: now() }));
    if (read.phase === 'broadcast') checkClaim(initial, read.hash, read.leaseId);
    if (execute && hasPhase(initial, 'broadcastTx')) {
      requireRelay(initial.confirmed_hash === read.hash && initial.confirmed_canonical_hash === digest(read.transaction), 'signed_relay_request_mismatch');
    }
    return { read, authHash };
  }

  function admit(input, execute) {
    const { access, rawBody } = input, { read, authHash } = readRequest(input, execute);
    const { grant, row } = live(access, false, FINISH_SIGNED_PHASES.has(read.phase));
    const { wallet, kind } = grant;
    if (execute) compare(read, grant, row);
    if (!execute && read.phase === 'bind') unlessForwarded(access, () => requireRoom(access.operationId, kind));
    const requestHash = sha256Hex(rawBody);
    reserve(access, read, requestHash, authHash);
    return { wallet, kind, phase: read.phase, requestHash };
  }

  function recordLease({ access, leaseId }) {
    requireRelay(typeof leaseId === 'string' && /^[a-f0-9]{32}$/.test(leaseId));
    transaction(db, () => {
      const { grant } = live(access, true);
      requireRelay(hasPhase(grant, 'signature'));
      requireRelay(db.prepare('UPDATE signed_relay_grants SET lease_hash=? WHERE capability_hash=? AND lease_hash IS NULL')
        .run(sha256Hex(leaseId), grant.capability_hash).changes === 1);
    });
  }

  function currentAuthorization({ access, requestHash, nativeTransport }) {
    if (!validAccess(access) || !isHash(requestHash)) throw new TypeError('signed_relay_input_invalid');
    function read() {
      try { return authorization.get(access.capabilityHash, requestHash); }
      catch { return null; }
    }
    const admitted = read(), confirms = admitted?.phase === 'confirmTx';
    if (confirms && !released.has(admitted.auth_hash)) released.set(admitted.auth_hash, false);
    return guarded(() => {
      requireRelay(Object.is(nativeTransport, registeredNativeTransport));
      const verdict = currentBinding();
      requireRelay(object(verdict) && [Object.prototype, null].includes(Object.getPrototypeOf(verdict))
        && Object.keys(verdict).length === 2 && typeof verdict.then !== 'function'
        && verdict.current === true && object(verdict.binding));
      const { grant } = transaction(db, () => live(access, true, true));
      requireRelay(isHash(admitted?.confirmed_hash) && grant.confirmed_hash === admitted.confirmed_hash
        && ['confirmTx', 'broadcastTx'].includes(admitted.phase)
        && newestFirst.get(access.capabilityHash, admitted.phase)?.auth_hash === admitted.auth_hash
        && hasPhase(grant, 'broadcast') === (admitted.phase === 'broadcastTx'));
      if (confirms) released.set(admitted.auth_hash, true);
      return true;
    });
  }

  return Object.defineProperties({
    preparePaymentGrant: guarded(preparePaymentGrant),
    grantPayment: guarded(({ operationId, relay, proof }) => grant(operationId, relay, 'pay', 'handoff', proof)),
    grantCreate: guarded(({ operationId, relay, issuer }) => grant(operationId, relay, 'create', issuer)),
    admitBinding: guarded(input => admit(input, false)),
    admitExecute: guarded(input => admit(input, true)),
    recordLease: guarded(recordLease),
    currentAuthorization,
  }, { hasLiveCreateGrant: { value: hasLiveCreateGrant }, hasPaymentGrant: { value: hasPaymentGrant }, refuseAfterBroadcast: { value: guarded(refuseAfterBroadcast) } });
}

/** Returns the read-only function that gives the confirmed hash of a purchase's one signed pay grant, else null. */
export function createConfirmedHashReader({ db }) {
  return (operationId) => {
    try {
      const matches = db.prepare("SELECT confirmed_hash FROM signed_relay_grants WHERE operation_id=? AND kind='pay' AND lane_stage='signed'").all(operationId);
      return matches.length === 1 && isHash(matches[0].confirmed_hash) ? matches[0].confirmed_hash : null;
    } catch { return null; }
  };
}

/**
 * Returns a frozen read-only function that looks up and verifies the signed payment copy saved
 * alongside a signed pay grant's confirmation. Optionally scoped to one `operationId` and/or
 * `wallet`. Returns the verified signed transaction object, or null when missing, damaged,
 * duplicated, ambiguous or belonging to another purchase. Without an `operationId` it is also null
 * while another purchase with the same payer, nonce, payee and amount names the same hash, since
 * the payment's facts then don't tell the two apart. Invalid options throw TypeError.
 */
export function createConfirmedCopyReader({ db, operationId = null, wallet = null } = {}) {
  if (typeof db?.prepare !== 'function'
    || (operationId !== null && (typeof operationId !== 'string' || !operationId))
    || (wallet !== null && (typeof wallet !== 'string' || !wallet))) {
    throw new TypeError('confirmed_copy_input_invalid');
  }
  return Object.freeze(function readConfirmedCopy(hash) {
    try {
      if (!isHash(hash)) return null;
      const matches = db.prepare(`SELECT capability_hash, operation_id, account_id, wallet, confirmed_hash, confirmed_canonical_hash
        FROM signed_relay_grants WHERE kind='pay' AND lane_stage='signed' AND confirmed_hash=?`).all(hash);
      if (matches.length !== 1) return null;
      const [grant] = matches;
      if (operationId !== null && grant.operation_id !== operationId) return null;
      if (wallet !== null && !sameWallet(grant.wallet, wallet)) return null;
      if (!isHash(grant.confirmed_canonical_hash)) return null;
      const operation = db.prepare("SELECT account_id FROM operations WHERE id=? AND kind='purchase'").get(grant.operation_id);
      if (!operation || operation.account_id !== grant.account_id) return null;
      const coords = db.prepare('SELECT from_address, expected_nonce, target, amount_os FROM write_coordinates WHERE operation_id=?').get(grant.operation_id);
      if (!coords || !sameWallet(coords.from_address, grant.wallet)) return null;
      const copy = readConfirmedPaymentCopy({
        db,
        operationId: grant.operation_id,
        capabilityHash: grant.capability_hash,
        wallet: grant.wallet,
        confirmedHash: grant.confirmed_hash,
        confirmedCanonicalHash: grant.confirmed_canonical_hash,
      });
      if (!copy) return null;
      const { content } = copy;
      if (content.nonce !== coords.expected_nonce || !sameWallet(content.to, coords.target)
        || osString(content.amount) !== coords.amount_os) {
        return null;
      }
      if (operationId === null) {
        const others = db.prepare(`SELECT from_address, target FROM write_coordinates
          WHERE reported_tx_hash=? AND operation_id<>? AND expected_nonce=? AND amount_os=?`).all(hash, grant.operation_id, coords.expected_nonce, coords.amount_os);
        if (others.some((other) => sameWallet(other.from_address, coords.from_address) && sameWallet(other.target, coords.target))) return null;
      }
      return copy;
    } catch {
      return null;
    }
  });
}
