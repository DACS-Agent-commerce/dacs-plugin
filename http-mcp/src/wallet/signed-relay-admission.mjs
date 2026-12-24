import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import * as createLimits from '../../public/portal/agreement-create-limits.mjs';
import { transaction } from '../store/database.mjs';
import { APPROVAL_WITHDRAWN, isWithdrawn } from '../sdk/approval-withdrawal.mjs';
import { ALREADY_FORWARDED, handoffExpiry, RelayAccessError } from './relay-access.mjs';
import {
  authenticateWallet, checkSizes, checkTransfer, compareCreate, comparePayment, readBindingBody, readSignedTransaction, sameWallet,
} from './signed-relay-request.mjs';

const { AGREEMENT_CREATE_JOURNAL_MAX_BYTES, AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES } = createLimits;
const CREATE_RPC_MAX_BYTES = createLimits.AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES ?? 204800;

const SIGNED_RELAY_MAX_MS = 600000;
const AUTH_RETENTION_MS = SIGNED_RELAY_MAX_MS + 120000;
const SWEEP_INTERVAL_MS = 60000;
const SWEEP_LIMIT = 200;
const AUTH_LIMIT = 16;
const OS_PER_DEM = 1000000000n;
const FINISH_SIGNED_PHASES = new Set(['confirmTx', 'broadcast', 'broadcastTx']);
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

/** Returns the durable signed state reader. Invalid lane arguments and database errors throw. */
export function createSignedLaneReader({ db }) {
  return ({ operationId, kind }) => {
    if (typeof operationId !== 'string' || !['pay', 'create'].includes(kind)) throw new TypeError('signed_relay_input_invalid');
    return holder(db, operationId, kind) ? 'signed' : 'unsigned';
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

function validAccess(access) {
  return typeof access?.operationId === 'string' && isHash(access.capabilityHash) && typeof access.recheck === 'function';
}

/** Creates synchronous grant, admission and final authorization checks. Invalid dependencies throw TypeError. */
export function createSignedRelayAdmission({ db, relayAccess, accounts, delivery, signedLane, registeredNativeTransport,
  recoveryHeld = () => false, currentBinding, stopped, clientNamespace, feeCeilingOs, now } = {}) {
  const functions = [db?.prepare, relayAccess?.mint, relayAccess?.admit, accounts?.walletOwner, delivery?.effectAuthority,
    delivery?.events, signedLane, recoveryHeld, currentBinding, stopped, now];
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
  let nextSweep = 0;

  // One confirmation and one broadcast for each grant. Only a confirmation that this process knows was never let go may be
  // asked for again. After a restart, and for a broadcast, an earlier admission always counts as forwarded.
  function requireFirst({ capability_hash: key }, phase) {
    if (phase !== 'confirmTx' && phase !== 'broadcastTx') return;
    requireRelay(newestFirst.all(key, phase).every(row => phase === 'confirmTx' && released.get(row.auth_hash) === false), ALREADY_FORWARDED);
  }

  // Grant issuance and each subsequent authority check read the same approved rows.
  function paymentRows(operation, wallet, at) {
    requireRelay(!isWithdrawn(operation), APPROVAL_WITHDRAWN);
    const row = coordinates.get(operation.id), approved = approval.get(operation.id);
    const { seller, price } = JSON.parse(operation.terms);
    const expiry = handoffExpiry(operation.handoff_expires_at);
    requireRelay(operation.status === 'payment_handoff' && expiry > at && row?.kind === 'dem-transfer'
      && row.payload_hash === digest(JSON.parse(row.payload)) && approved?.terms_hash === operation.terms_hash
      && sameWallet(approved.signer_address, wallet) && sameWallet(row.from_address, wallet)
      && sameWallet(row.target, seller.payee) && typeof row.amount_os === 'string' && row.amount_os === price.amountOs);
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

  function grant(operationId, relay, kind, issuer) {
    requireRelay(signedLane({ operationId, kind }) === 'unsigned', 'signed_relay_recovery_unavailable');
    const at = now(), retained = authority(operationId, kind, at);
    const minted = capability.get(relay.capabilityHash);
    requireRelay(minted?.operation_id === operationId && minted.account_id === retained.accountId
      && sameWallet(minted.wallet, retained.wallet) && minted.expires_at === relay.expiresAt
      && issuer === (kind === 'pay' ? 'handoff' : 'claim'));
    const expiry = Math.min(handoffExpiry(relay.expiresAt), retained.expiry, at + SIGNED_RELAY_MAX_MS);
    requireRelay(expiry > at);
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(relay.capabilityHash, operationId, retained.accountId, retained.wallet, kind, retained.hash, issuer, expiry);
  }

  function live(access, signed = false, finishSigned = false) {
    requireRelay(stopped() === false && access.recheck() === true);
    const grant = grantByHash.get(access.capabilityHash), at = now();
    requireRelay(grant?.operation_id === access.operationId && grant.expires_at > at);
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

  function advance(grant, { phase, hash, leaseId, transaction }) {
    if (phase === 'bind') return;
    if (phase === 'signature') {
      requireRelay(hasPhase(grant, 'bind'));
      return;
    }
    requireRelay(isHash(grant.lease_hash));
    if (phase === 'broadcast') {
      requireRelay(grant.lease_hash === sha256Hex(leaseId) && grant.confirmed_hash === hash);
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
      db.prepare(`DELETE FROM signed_relay_auth WHERE auth_hash IN
        (SELECT auth_hash FROM signed_relay_auth WHERE admitted_at < ? ORDER BY admitted_at LIMIT ?)`)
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

  function admit({ access, rawBody, body, headers }, execute) {
    const initial = grantByHash.get(access.capabilityHash);
    const rawBodyLimit = execute && initial?.kind === 'create' ? CREATE_RPC_MAX_BYTES : undefined;
    checked(checkSizes({ rawBody, rawBodyLimit }));
    requireRelay(rawBody != null, 'signed_relay_body_invalid');
    const read = checked(execute ? readSignedTransaction({ body }) : readBindingBody({ body }));
    requireRelay(initial?.operation_id === access.operationId && access.recheck() === true);
    if (!execute) checkBinding(read, initial);
    const { grant, row } = live(access, false, FINISH_SIGNED_PHASES.has(read.phase));
    const address = execute ? read.transaction.content.from : read.address;
    const { wallet, kind } = grant;
    const { authHash } = checked(authenticateWallet({ headers, address, wallet, now: now() }));
    if (execute) compare(read, grant, row);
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
    grantPayment: guarded(({ operationId, relay }) => grant(operationId, relay, 'pay', 'handoff')),
    grantCreate: guarded(({ operationId, relay, issuer }) => grant(operationId, relay, 'create', issuer)),
    admitBinding: guarded(input => admit(input, false)),
    admitExecute: guarded(input => admit(input, true)),
    recordLease: guarded(recordLease),
    currentAuthorization,
  }, { hasLiveCreateGrant: { value: hasLiveCreateGrant }, hasPaymentGrant: { value: hasPaymentGrant } });
}
