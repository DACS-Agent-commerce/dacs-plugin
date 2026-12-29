import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '@kynesyslabs/dacs-client';
import * as createLimits from '../../public/portal/agreement-create-limits.mjs';
import { transaction } from '../store/database.mjs';
import { APPROVAL_WITHDRAWN, isWithdrawn } from '../sdk/approval-withdrawal.mjs';
import { assertSameContext } from '../sdk/purchase-recovery.mjs';
import { createLeaseReturn, leaseNeverUsed } from './lease-return.mjs';
import { createHandoutMarks, paymentHandedOut } from './payment-handout-mark.mjs';
import { AUTH_LIMIT, AUTH_RETENTION_MS, paymentAgrees, relayRecord } from './relay-record.mjs';
import { osString, readConfirmedPaymentCopy, saveConfirmedPaymentCopy } from './confirmed-payment-copy.mjs';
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
export const PAYMENT_WINDOW_ENDED_MESSAGE = 'The time for this payment or the seller session is over. Nothing was paid to the seller. Cancel this purchase in ChatGPT and prepare a new one if you still want to buy.';
const SWEEP_INTERVAL_MS = 60000;
const SWEEP_LIMIT = 200;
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
 * Reads the purchase, request, grant and admissions together through relayRecord.
 * Returns 'unsigned', 'signed' or 'unknown'. Invalid lane arguments and database errors throw.
 */
export function createSignedLaneReader({ db, now = Date.now }) {
  return ({ operationId, kind }) => {
    if (typeof operationId !== 'string' || !operationId || !['pay', 'create'].includes(kind)) throw new TypeError('signed_relay_input_invalid');
    return relayRecord(db, operationId, kind, { at: now() }).lane;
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
 * A payment that got a lease closes only on the whole saved proof that the lease came back unused (`leaseNeverUsed`).
 * Step 'finish' returns 'checked' and only reads, inside the caller's status transaction. `ownEntry` is the source
 * journal's own cancellation entry or null; a first close takes only null. Any doubt throws OperationError
 * payment_close_refused, changes nothing and logs the cause.
 */
export function createPaymentClose({ db, accounts, recovery, binding, signedLane, now, log } = {}) {
  const functions = [db?.prepare, accounts?.walletOwner, accounts?.walletLinkGeneration, recovery?.get, binding, signedLane, now, log?.warn];
  if (!functions.every(fn => typeof fn === 'function')) throw new TypeError('payment_close_input_invalid');
  const one = sql => { const statement = db.prepare(sql); return id => statement.get(id); };
  const purchase = one("SELECT * FROM operations WHERE id=? AND kind='purchase'");
  const capability = one('SELECT * FROM relay_capabilities WHERE capability_hash=?');
  const close = db.prepare(`UPDATE signed_relay_grants SET expires_at=0 WHERE capability_hash=? AND operation_id=? AND account_id=? AND approved_hash=?
    AND kind='pay' AND issuer='handoff' AND lane_stage='signed' AND first_signed_phase='bind' AND expires_at=? AND expires_at>0
    AND (lease_hash IS NULL OR (given_back_at IS NOT NULL AND lease_ended_at IS NOT NULL)) AND confirmed_hash IS NULL AND confirmed_canonical_hash IS NULL`);
  const revoke = db.prepare('DELETE FROM relay_capabilities WHERE capability_hash=? AND operation_id=?');
  const need = (condition, cause) => { if (!condition) throw Object.assign(new Error(cause), { closeCause: cause }); };

  // The buyer, the wallet link and the startup binding are still those the purchase was reserved with.
  function checkBuyer(input, operation, wallet) {
    const { operationId, accountId } = input, row = recovery.get(operationId), walletOwner = accounts.walletOwner(wallet);
    need(operation.account_id === accountId && walletOwner === accountId && sameWallet(wallet, input.payer), 'buyer_differs');
    need(['active', 'recovered'].includes(row?.state), 'recovery_row_unusable');
    assertSameContext(row, { accountId, wallet, walletOwner, linkGeneration: accounts.walletLinkGeneration(wallet), bindingDigest: binding(), closeInput: input, operation });
  }

  // Compare the caller's journal entry and digest with the same record that the lane reader checks.
  function heldGrant(input, terms) {
    const { operationId, network, nonceFence, ownEntry } = input, { payee } = terms.seller, { amountOs } = terms.price;
    need(terms.network === network && terms.domain.network === network && terms.domain.chainIdentity === input.chainIdentity, 'terms_differ');
    const record = relayRecord(db, operationId, 'pay', { at: now(), close: input });
    need(record.lane === 'signed', record.cause ?? 'lane_unsigned');
    need(transferDigest(record.content) === input.payloadDigest, 'payload_differs');
    need(ownEntry === null || (exactly(ownEntry, ENTRY_KEYS) && ownEntry.nonce === nonceFence + 1 && sameWallet(ownEntry.to, payee) && ownEntry.amountOs === amountOs
      && ownEntry.payloadDigest === input.payloadDigest && ownEntry.operationId === operationId
      && new Date(ownEntry.cancelledAt).toISOString() === ownEntry.cancelledAt), 'own_entry_differs');
    need(signedLane({ operationId, kind: 'pay' }) === 'signed', 'lane_unsigned');
    need(leaseNeverUsed(db, { operationId, kind: 'pay' }), 'grant_leased');
    return record.grant;
  }

  function run(input) {
    need(exactly(input, CLOSE_KEYS) && ['close', 'finish', 'failure'].includes(input.step) && ['operationId', 'accountId', 'payer', 'network', 'chainIdentity']
      .every(key => typeof input[key] === 'string' && input[key]) && isHash(input.payloadHash) && isHash(input.payloadDigest)
      && Number.isSafeInteger(input.nonceFence) && input.nonceFence >= 0, 'input_invalid');
    const { step, operationId, accountId, payloadHash } = input;
    need(db.isTransaction === (step !== 'close'), 'transaction_misplaced');
    return transaction(db, () => {
      const operation = purchase(operationId);
      need(operation && (['payment_handoff', 'payment_uncertain'].includes(operation.status)
        || (step === 'failure' && operation.status === 'broadcast_reported')), 'purchase_state');
      const terms = JSON.parse(operation.terms), { wallet } = terms.buyer;
      checkBuyer(input, operation, wallet);
      if (step === 'failure') {
        need(input.ownEntry === null, 'own_entry_differs');
        need(recovery.get(operationId).state === 'recovered' && terms.network === input.network
          && terms.domain.network === input.network && terms.domain.chainIdentity === input.chainIdentity, 'terms_differ');
        const record = relayRecord(db, operationId, 'pay', { at: now() });
        need(record.lane === 'signed' && record.copy && record.approved === payloadHash
          && isHash(record.grant.lease_hash) && record.grant.expires_at > 0, 'payment_evidence');
        const copy = createConfirmedCopyReader({ db, operationId, wallet })(record.grant.confirmed_hash);
        need(copy && copy.content.nonce === input.nonceFence + 1 && transferDigest(record.content) === input.payloadDigest
          && transferDigest(copy.content) === input.payloadDigest, 'payload_differs');
        return copy;
      }
      const grant = heldGrant(input, terms), key = grant.capability_hash, relay = capability(key);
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
      log.warn('payment_close_refused', { step: ['finish', 'failure'].includes(input?.step) ? input.step : 'close', cause: error?.closeCause ?? (error instanceof OperationError ? error.code : 'record_unreadable') });
      throw new OperationError('payment_close_refused', 'This payment is still unresolved. The wallet remains held.');
    }
  });
}

function validAccess(access) {
  return typeof access?.operationId === 'string' && isHash(access.capabilityHash) && typeof access.recheck === 'function';
}

export function paymentWindowEnd(operation) {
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
  const keyUse = db.prepare('SELECT * FROM signed_relay_keys WHERE capability_hash=?');
  const capability = db.prepare('SELECT * FROM relay_capabilities WHERE capability_hash=?');
  const purchase = db.prepare("SELECT * FROM operations WHERE id=? AND kind='purchase'");
  const paused = db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id=?');
  const link = db.prepare('SELECT account_id, wallet, binding_generation FROM purchase_session_recovery WHERE operation_id=?');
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

  // Grant issuance and each subsequent authority check read the same approved rows.
  function paymentRows(operation, wallet, at) {
    requireRelay(!isWithdrawn(operation), APPROVAL_WITHDRAWN);
    const row = coordinates.get(operation.id), expiry = paymentWindowEnd(operation);
    requireRelay(expiry > at, PAYMENT_WINDOW_ENDED);
    requireRelay(operation.status === 'payment_handoff' && paymentAgrees(operation, row, approval.get(operation.id), wallet));
    return { row, hash: row.payload_hash, expiry };
  }

  // `finishSigned` says that the caller found the lane's signed grant. For a withdrawn purchase effectAuthority below needs a lane that reads as signed.
  function createRows(operation, wallet, at, finishSigned = false) {
    if (isWithdrawn(operation)) requireRelay(finishSigned, APPROVAL_WITHDRAWN);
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
    // A CREATE is granted only inside its open claim. Outside it a purchase whose record says unsigned is refused as withdrawn or as held.
    if (kind === 'create' && delivery.claiming?.(operationId) !== true) {
      requireRelay(signedLane({ operationId, kind }) === 'unsigned', 'signed_relay_recovery_unavailable');
      requireRelay(!isWithdrawn(purchase.get(operationId)), APPROVAL_WITHDRAWN);
      throw refusal(recoveryHeld(operationId) === false ? 'signed_relay_recovery_unavailable' : 'recovery_held');
    }
    const lane = kind === 'create'
      ? relayRecord(db, operationId, kind, { at: now(), issuing: true }).lane : signedLane({ operationId, kind });
    requireRelay(lane === 'unsigned', 'signed_relay_recovery_unavailable');
    let record = null;
    if (kind === 'pay') {
      record = object(proof) ? paymentProofs.get(proof) : null;
      requireRelay(record && record.operationId === operationId && record.used === false);
      // Only for a payment that is handed out and has no grant, after this proof's own open mark.
      requireRelay(!hasPayGrant(db, operationId) && marks.grantable(operationId, record.markId), 'signed_relay_recovery_unavailable');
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
    requireRelay(grant.given_back_at === null, 'lease_given_back');
    if (!(grant.expires_at > at)) {
      refuseAfterBroadcast(access);
      if (grant.kind === 'pay' && grant.expires_at > 0) {
        const operation = purchase.get(grant.operation_id);
        if (operation && paymentWindowEnd(operation) <= at) throw refusal(PAYMENT_WINDOW_ENDED);
      }
      throw refusal('signed_relay_refused');
    }
    if (signedLane({ operationId: grant.operation_id, kind: grant.kind }) !== grant.lane_stage) {
      // Every request is refused here. A new one whose broadcast was admitted is still named as forwarded.
      if (!signed) refuseAfterBroadcast(access);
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
    const saved = keyUse.get(grant.capability_hash);
    if (saved) requireRelay(saved.lease_hash === grant.lease_hash && saved.tx_hash === hash
      && saved.reference_block === transaction.content.reference_block, 'signed_relay_request_mismatch');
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

  // Read the saved pauses and wallet link in the reservation transaction and at transport handoff.
  function checkPurchase(grant) {
    const id = grant.operation_id, row = link.get(id);
    requireRelay(!paused.get(id) && !JSON.parse(purchase.get(id).state).protocol?.sellerSuspension);
    if (row) requireRelay(row.account_id === grant.account_id && row.wallet === grant.wallet
      && row.binding_generation && accounts.walletLinkGeneration(row.wallet) === row.binding_generation);
    // The installed delivery also requires a current recovery row for this purchase.
    delivery.checkChallenge?.(id);
  }

  // The unique indexes choose the lane holder and consume each signature and claim before dispatch.
  function reserve(access, read, requestHash, authHash) {
    const sweptAt = transaction(db, () => {
      const { grant } = live(access, false, FINISH_SIGNED_PHASES.has(read.phase)), at = now(), key = grant.capability_hash;
      checkPurchase(grant);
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
      // An unconfirmed grant keeps its admissions for close or retirement. At most AUTH_LIMIT rows each.
      // Count whole groups in order of their newest row. A group crossing the budget waits for the next sweep.
      // The one admitted broadcast of a grant stays: it says for good that the transaction may be out. A group with only that row is left out.
      db.prepare(`DELETE FROM signed_relay_auth WHERE phase <> 'broadcastTx' AND capability_hash IN (
        SELECT capability_hash FROM (
          SELECT a.capability_hash, sum(count(*)) OVER (ORDER BY max(a.admitted_at), a.capability_hash) AS total
          FROM signed_relay_auth a JOIN signed_relay_grants g USING (capability_hash)
          WHERE g.lease_hash IS NOT NULL AND g.confirmed_hash IS NOT NULL
          GROUP BY a.capability_hash HAVING max(a.admitted_at) < ? AND sum(a.phase <> 'broadcastTx') > 0
        ) WHERE total <= ?)`)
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
      if (grant?.kind !== 'create' || grant.given_back_at !== null || grant.operation_id !== access.operationId || !(grant.expires_at > at)) return false;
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

  // The key may be called as soon as the answer leaves. No confirmation, retry or return can replace this fact.
  function saveKey({ access, rawBody, body, leaseMs }) {
    requireRelay(!db.isTransaction && validAccess(access) && rawBody != null && object(body)
      && body.method === 'saveKey' && Object.keys(body).length === 6);
    const { lane, leaseId, content } = body;
    const hash = object(content) && sha256Hex(JSON.stringify(content)), referenceBlock = content?.reference_block;
    requireRelay(typeof leaseId === 'string' && /^[a-f0-9]{32}$/.test(leaseId)
      && isHash(hash) && body.hash === hash
      && Number.isSafeInteger(referenceBlock) && referenceBlock >= 0 && referenceBlock === body.referenceBlock);
    const leaseHash = sha256Hex(leaseId);
    return transaction(db, () => {
      const { grant, row } = live(access, true);
      checkPurchase(grant);
      const validForMs = Math.min(leaseMs, Math.min(grant.expires_at, Date.parse(access.expiresAt)) - now());
      requireRelay(Number.isSafeInteger(validForMs) && validForMs > 0);
      const create = grant.kind === 'create';
      checked(checkSizes({ rawBody, rawBodyLimit: create ? CREATE_RPC_MAX_BYTES : undefined }));
      requireRelay(lane === JSON.stringify(create ? ['create', grant.operation_id] : ['pay', grant.operation_id, content.nonce])
        && grant.lease_hash === leaseHash && hasPhase(grant, 'signature') && grant.confirmed_hash === null
        && !keyUse.get(grant.capability_hash));
      // Include the eventual signature's size when checking the CREATE journal bound.
      const signature = { type: 'ed25519', data: '0x' + '0'.repeat(128) };
      compare({ transaction: { content, hash, signature, status: '', blockNumber: null } }, grant, row);
      const { capability_hash: capabilityHash, operation_id: id } = grant, keyCalledAt = now(), { nonce } = content;
      const mark = { source: 'host-issued-content', contentHash: hash, referenceBlock, capabilityHash, leaseHash, nonce, keyCalledAt };
      requireRelay(db.prepare(`INSERT INTO signed_relay_keys
        (capability_hash,lease_hash,tx_hash,reference_block,nonce,key_called_at) VALUES (?,?,?,?,?,?)`)
        .run(capabilityHash, leaseHash, hash, referenceBlock, nonce, keyCalledAt).changes === 1);
      requireRelay(db.prepare(`INSERT INTO operation_events (operation_id,seq,at,type,data)
        SELECT ?,COALESCE(MAX(seq),0)+1,?,?,? FROM operation_events WHERE operation_id=?`)
        .run(id, new Date(keyCalledAt).toISOString(), 'web_key_issued_' + grant.kind, JSON.stringify(create ? mark : { ...mark, content }), id).changes === 1);
      return { saved: true, hash, content, referenceBlock, lane, leaseHash, validForMs };
    });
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

  // The page supplies a readback capability. Restart can only finish an already saved return.
  const returns = typeof registeredNativeTransport.giveBackLease === 'function' && createLeaseReturn({
    db, now, giveBackLease: input => registeredNativeTransport.giveBackLease(input),
    checkGrant(row, { key, address, leaseHash, fromPage }) {
      requireRelay(row.capability_hash === key && !keyUse.get(key) && isHash(leaseHash) && row.lease_hash === leaseHash
        && row.wallet === address && accounts.walletOwner(address) === row.account_id
        && row.confirmed_hash === null && row.confirmed_canonical_hash === null);
      if (fromPage) {
        const link = capability.get(key);
        requireRelay(link && link.wallet === address && link.account_id === row.account_id && link.operation_id === row.operation_id
          && link.phases.split(',').includes('readback'));
      } else requireRelay(row.given_back_at !== null);
      const record = relayRecord(db, row.operation_id, row.kind, { at: now(), returning: true });
      requireRelay(record.lane === 'signed' && record.grant.capability_hash === key);
    },
  });

  const beginReturn = guarded(({ access, address, leaseHash }) => {
    requireRelay(!db.isTransaction && validAccess(access));
    requireRelay(returns, 'give_back_unavailable');
    const { capabilityHash: key, accountId, operationId } = access;
    const input = { accountId, operationId, kind: grantByHash.get(key)?.kind, key, address, leaseHash, fromPage: true };
    requireRelay(returns.giveBack(input).givenBack);
    return input;
  });

  async function endLease(input) {
    try {
      const answer = await returns.endLease(input);
      if (answer.ended) return { givenBack: true, ended: true };
      if (answer.reason !== 'unknown' && answer.reason !== 'grant-unreadable') return { givenBack: true, ...answer };
    } catch { /* The committed return is still pending. */ }
    return { givenBack: true, ended: false, reason: 'unreadable' };
  }

  async function resumeLeaseReturns() {
    if (!returns) return;
    const pending = db.prepare(`SELECT account_id AS accountId, operation_id AS operationId, kind,
      capability_hash AS key, wallet AS address, lease_hash AS leaseHash FROM signed_relay_grants
      WHERE given_back_at IS NOT NULL AND lease_ended_at IS NULL`).all();
    for (const input of pending) await endLease(input);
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
      const { grant } = transaction(db, () => {
        const current = live(access, true, true);
        checkPurchase(current.grant);
        return current;
      });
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
    saveKey: guarded(saveKey),
    recordLease: guarded(recordLease),
    giveBackLease: async input => endLease(beginReturn(input)),
    resumeLeaseReturns,
    currentAuthorization,
  }, { hasLiveCreateGrant: { value: hasLiveCreateGrant }, hasPaymentGrant: { value: hasPaymentGrant }, refuseAfterBroadcast: { value: guarded(refuseAfterBroadcast) } });
}

// A returned payment can still be found by the payer's nonce. Keep it for review under the original purchase.
// No claim, verification, delivery or new purchase is made by this read.
export function createReturnedPaymentReview({ db, chain, now, logger }) {
  const returned = "FROM signed_relay_grants g WHERE kind='pay' AND given_back_at IS NOT NULL";
  const pending = db.prepare(`SELECT operation_id AS operationId ${returned}
    AND NOT EXISTS (SELECT 1 FROM returned_payment_reviews WHERE operation_id=g.operation_id) ORDER BY given_back_at`);
  const saved = db.prepare('SELECT tx_hash FROM returned_payment_reviews WHERE operation_id=?');
  const held = db.prepare(`SELECT 1 ${returned} AND operation_id=?`);
  const coordinate = db.prepare(`SELECT c.*, o.terms FROM write_coordinates c JOIN operations o ON c.operation_id=o.id
    WHERE c.operation_id=?`);
  const current = id => {
    const { lane, grant } = relayRecord(db, id, 'pay', { at: now() });
    if (lane !== 'signed' || grant.given_back_at === null) return null;
    const row = coordinate.get(id), { domain } = JSON.parse(row.terms);
    return chain?.evidenceMode === 'public-chain-read' && chain.network === row.network && domain?.network === row.network
      && domain.chainIdentity === chain.pinnedIdentity ? row : null;
  };
  async function check({ operationId: id }, signal) {
    try {
      if (saved.get(id)) return 'payment_to_check';
      const row = current(id);
      if (!row) return 'unknown';
      const { from_address: wallet, expected_nonce: nonce, target, amount_os: amount } = row;
      const slot = await chain.findTransferAtNonce(wallet, nonce, { signal });
      if (slot?.status !== 'found' || !isHash(slot.hash)) return 'unknown';
      const { hash } = slot, seen = await chain.observeTransfer(hash, { signal });
      if (seen?.status !== 'included' || seen.txHash !== hash || !sameWallet(seen.payer, wallet)
        || !sameWallet(seen.payee, target) || seen.amountOs !== amount || !Number.isSafeInteger(seen.blockNumber)
        || (seen.nonce !== undefined && String(seen.nonce) !== String(nonce))
        || (seen.execution !== undefined && seen.execution !== 'executed')) return 'unknown';
      const body = await chain.getTransaction(hash, { signal }), content = body?.content;
      if (signal?.aborted || body?.status !== 'confirmed' || body.hash !== hash || body.blockNumber !== seen.blockNumber
        || content?.type !== 'native' || !sameWallet(content.from, wallet) || !sameWallet(content.to, target)
        || !sameWallet(content.from_ed25519_address ?? wallet, wallet)
        || String(content.nonce) !== String(nonce) || os(content.amount) !== BigInt(amount)) return 'unknown';
      const inserted = transaction(db, () => {
        if (current(id)?.payload_hash !== row.payload_hash) return false;
        return db.prepare('INSERT OR IGNORE INTO returned_payment_reviews (operation_id,tx_hash) VALUES (?,?)').run(id, hash).changes === 1;
      });
      if (inserted) {
        try { logger?.warn('returned_payment_found'); } catch { /* The review is already saved. */ }
      }
      return saved.get(id)?.tx_hash === hash ? 'payment_to_check' : 'unknown';
    } catch { return 'unknown'; }
  }
  return Object.freeze({ check, found: id => Boolean(saved.get(id)), covers: id => Boolean(held.get(id)), due: () => pending.all(),
    list: () => db.prepare('SELECT operation_id AS operationId, tx_hash AS txHash FROM returned_payment_reviews ORDER BY operation_id').all() });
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
