// One public delivery id correlates one purchase with its retained CREATE bytes.
// Claim authority comes from a live Start and a wallet challenge; the hashed journal
// capability grants evidence access only. A recovery pass restores effect authority
// over retained signed bytes without moving the claim or handing out request bytes.
// The app database and the client's wallet journal share no transaction.
// A row moves only from issued to claimed; its events are append-only.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { agreementRequestHash, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, OperationError } from '@kynesyslabs/dacs-client';
import { canonicalWithPreserved, createLaneView, walletLane } from './agreement-create-lane.mjs';
import { signedStageMatchesRetained } from './signed-stage-proof.mjs';
import { APPROVAL_WITHDRAWN, isWithdrawn } from '../sdk/approval-withdrawal.mjs';
import { verifyDemosSignature } from '../wallet/demos-signature.mjs';
import { leaseNeverUsed } from '../wallet/lease-return.mjs';
import { claimedMark, relayRecord, spentProofMatches } from '../wallet/relay-record.mjs';
import { transaction } from '../store/database.mjs';

/** Maximum recovery passes retained for one delivery. */
export const CREATE_PASS_LIMIT = 8;
/** How long a call for a purchase waits for the calls before it. */
const ASK_WAIT_MS = 30_000;
/** The evidence capability header; it confers no claim or signing authority. */
export const CREATE_JOURNAL_HEADER = 'x-dacs-create-journal';
const REQUEST_LIMIT = 64 * 1024, HISTORY_LIMIT = 64;
/** Statuses that preclude a new Agreement CREATE, even if payment actions remain. */
export const CLOSED_PURCHASE_STATUSES = new Set(['settled_verified', 'payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'cancelled', 'superseded', 'agreement_rejected']);
const fail = code => { throw new OperationError(code, code); };
const view = row => row && ({ id: row.delivery_id, state: row.state, requestHash: row.request_hash, feeCeilingOs: row.fee_ceiling_os });
// A claimed CREATE can remain pending for readback after the client refused its authorization.
export const authorizationRefused = protocol => protocol?.walletAnchorClaimed === true && protocol.attempts?.some(
  attempt => attempt.step === 'agreement' && attempt.reason === 'agreement-anchor: authorization-required');
const capabilityHash = value => sha256Hex(`dacs-create-journal:${value}`);
const refused = code => ({ success: false, error: { code } });
// The text of a positive whole number of OS, at most 19 digits. The browser's readFeeLimit has the same rule.
const FEE_LIMIT = /^[1-9][0-9]{0,18}$/;

// A wallet saves `signing-started` before it uses its key, and then `signed` in the same pass. An older history opens with `signed`.
const signedAt = history => (history[0]?.kind === 'signing-started' ? 1 : 0);
/** Whether a history says only that signing started: no signed bytes were saved, so it comes without a transaction hash. */
export const onlySigningStarted = history => history.length === 1 && history[0]?.kind === 'signing-started';
const EMPTY_HISTORY_DIGEST = sha256Hex(canonicalize([]));
/** Whether a retained retirement event already named a signature or a non-empty history. */
export const retirementStarted = retained => retained.some(({ kind, body }) => kind === 'retirement' && body.state !== 'retired'
  && (body.hash !== null || body.historyDigest !== EMPTY_HISTORY_DIGEST));

// What a shape-checked presented history proves about dispatch. The server holds its own reading of the wallet's
// dispatch-history rule (the wallet's browser module is never loaded here); the test table keeps the two equal.
// Each intent is its own attempt, an outcome answers only the intent before it, and an outcome with no open intent
// counts as an unknown attempt. An unknown confirmation is never cleared by a later acknowledgement.
function dispatchVerdict(history) {
  const attempts = [];
  let observed = false;
  for (const { kind, stage, passId } of history) {
    if (kind === 'observed') observed = true;
    else if (stage && kind !== 'signed-held') {
      const phase = kind.slice(stage.length + 1), answered = phase === 'started' ? undefined
        : attempts.findLast(attempt => attempt.passId === passId && attempt.stage === stage && attempt.phase === 'started');
      if (phase === 'started') attempts.push({ passId, stage, phase });
      else if (answered) answered.phase = phase;
      else attempts.push({ passId, stage, phase: 'unknown' });
    }
  }
  const sent = stage => attempts.some(attempt => attempt.stage === stage && attempt.phase !== 'withheld');
  const unknown = attempts.some(attempt => attempt.stage === 'confirm' && ['started', 'unknown'].includes(attempt.phase));
  return { signed: history[signedAt(history)]?.kind === 'signed', neverDispatched: !observed && !sent('dispatch') && !sent('broadcast'), confirmation: unknown ? 'unknown' : 'known' };
}

// Whether the server's own retained browser stages leave a dispatch or broadcast attempt unproven. Every retained
// dispatch or broadcast record opens an attempt unless it is a withheld record for this hash answering the latest open
// attempt of the same pass. A presented history never answers a retained attempt.
function retainedAttemptOpen(retained, hash) {
  const open = [];
  for (const { kind, body } of retained) {
    const phase = kind === 'browser-stage' && /^(?:dispatch|broadcast)-([a-z]+)$/.exec(body.stage)?.[1];
    const answered = phase === 'withheld' && body.hash === hash ? open.findLastIndex(passId => passId === body.passId) : -1;
    if (answered >= 0) open.splice(answered, 1);
    else if (phase) open.push(body.passId);
  }
  return open.length > 0;
}

const validHash = hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);
const latestRetirement = retained => retained.findLast(event => event.kind === 'retirement')?.body;
const retirementBlocks = retained => ['pending', 'retired'].includes(latestRetirement(retained)?.state);

function historyShapeValid(history) {
  return Array.isArray(history) && history.length <= HISTORY_LIMIT
    && !history.some((record, index) => !record || record.seq !== index + 1 || typeof record.passId !== 'string' || !record.passId
      || typeof record.kind !== 'string' || (record.stage !== undefined && typeof record.stage !== 'string')
      || Object.keys(record).some(key => !['seq', 'kind', 'stage', 'passId'].includes(key))
      || (record.kind === 'signing-started' && index !== 0) || (record.kind === 'signed' && index !== signedAt(history))
      || (index === 1 && signedAt(history) === 1 && (record.kind !== 'signed' || record.passId !== history[0].passId))
      || !/^(signing-started|signed|signed-held|observed|(?:dispatch|confirm|broadcast)-(?:started|acknowledged|unknown|withheld))$/.test(record.kind)
      || (record.kind === 'signed-held' ? !['dispatch', 'confirm', 'broadcast'].includes(record.stage)
        : record.kind.includes('-') && record.kind !== 'signing-started' ? record.stage !== record.kind.split('-')[0] : record.stage !== undefined));
}

function unknownConfirmation(retained) {
  const saved = retained.flatMap(({ kind, body }) => {
    const match = kind === 'browser-stage' && /^(dispatch|confirm|broadcast)-(started|acknowledged|unknown|withheld)$/.exec(body.stage);
    return match ? [{ kind: body.stage, stage: match[1], passId: body.passId }] : [];
  });
  return dispatchVerdict(saved).confirmation === 'unknown';
}

function safeSignedHistory(history) {
  const verdict = dispatchVerdict(history);
  return verdict.signed && verdict.neverDispatched && verdict.confirmation !== 'unknown';
}

/** Returns the stored request's nonce binding, or null for missing or malformed request bytes. */
export function retainedRetirementBinding(row) {
  try {
    const { network, transaction } = JSON.parse(Buffer.from(row.request_bytes).toString('utf8'));
    const { chainIdentity, nonce: planned } = transaction.content;
    if (typeof network !== 'string' || !network || !validHash(chainIdentity) || !Number.isSafeInteger(planned) || planned < 0) return null;
    return { network, chainIdentity, planned, wallet: row.wallet };
  } catch { return null; }
}

// Whether `proofs` name the included transaction that used the account number of the request in `row`, its block, and a block from
// there on at which the request's address was read as empty.
function provesSpent(proofs, row) {
  try {
    return spentProofMatches(proofs, JSON.parse(Buffer.from(row.request_bytes).toString('utf8')).transaction.content);
  } catch { return false; }
}

/**
 * Creates the synchronous app store and the client's immediate wallet handoff. Store errors propagate. `signedLane` is
 * the signed relay's lane reader; without one the call throws TypeError. A recovery pass on a lane it reports signed is refused.
 */
export function createAgreementCreateDelivery({ db, starts, gates, signedLane, now = () => Date.now(), random = randomBytes, askWaitMs = ASK_WAIT_MS }) {
  if (typeof signedLane !== 'function') throw new TypeError('signed_lane_reader_missing');
  const stored = db.prepare('SELECT * FROM agreement_create_deliveries WHERE operation_id = ?');
  const signedPayment = db.prepare(`SELECT 1 FROM signed_relay_grants WHERE operation_id = ? AND kind = 'pay' AND wallet = ?
    AND lane_stage = 'signed' AND confirmed_hash = ?`);
  let claimingId = null, checkingClaim = null;
  const createRecord = id => relayRecord(db, id, 'create', { at: now(), spent: isSpent });
  const createGrant = db.prepare("SELECT 1 FROM signed_relay_grants WHERE operation_id = ? AND kind = 'create'");
  const purchase = db.prepare("SELECT * FROM operations WHERE id = ? AND kind = 'purchase'");
  const byJob = db.prepare("SELECT id FROM operations WHERE job_id = ? AND kind = 'purchase'");
  const createClaims = db.prepare("SELECT data FROM operation_events WHERE operation_id = ? AND type = 'protocol_wallet_anchor_claimed'");
  const insert = db.prepare(`INSERT INTO agreement_create_deliveries
    (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued', ?)`);
  const rebind = db.prepare(`UPDATE agreement_create_deliveries SET start_record_id = ?, claim_expires_at = ?
    WHERE operation_id = ? AND state = 'issued' AND start_record_id IS ?`);
  const take = db.prepare(`UPDATE agreement_create_deliveries SET state = 'claimed', journal_capability_hash = ?, claimed_at = ?
    WHERE operation_id = ? AND state = 'issued' AND start_record_id = ?`);
  const eventRows = db.prepare('SELECT * FROM agreement_create_events WHERE delivery_id = ? ORDER BY seq');
  const eventInsert = db.prepare('INSERT INTO agreement_create_events VALUES (?, ?, ?, ?, ?)');
  const asking = new Set();
  const expiry = (operation, start) => Math.min(start.expiresAt, Date.parse(operation.handoff_expires_at), Date.parse(operation.expires_at));
  const live = (operation, start) => Boolean(operation && start && starts.current(operation.id)?.id === start.id && starts.get(start.id)
    && start.operationId === operation.id && start.accountId === operation.account_id && start.termsHash === operation.terms_hash
    && start.wallet === JSON.parse(operation.terms).buyer.wallet && expiry(operation, start) > now());
  const closed = operation => !operation || CLOSED_PURCHASE_STATUSES.has(operation.status);
  const events = deliveryId => eventRows.all(deliveryId).map(row => ({ seq: row.seq, kind: row.kind, body: JSON.parse(row.body), createdAt: row.created_at }));
  function append(deliveryId, kind, body) {
    const seq = (db.prepare('SELECT max(seq) AS seq FROM agreement_create_events WHERE delivery_id = ?').get(deliveryId).seq ?? 0) + 1;
    const preserve = kind === 'browser-stage' ? body?.record?.signedTransaction?.content : null;
    eventInsert.run(deliveryId, seq, kind, canonicalWithPreserved(body, preserve), new Date(now()).toISOString());
    return seq;
  }
  // The purchase path is held unless its gate answers exactly false.
  const held = () => (gates.pathHeld?.() === false ? null : 'purchase_path_held');
  function requireOpen(operationId) {
    if (held()) fail('purchase_path_held');
    if (gates.recoveryHeld?.(operationId)) fail('recovery_held');
  }
  // Without a relay grant a wallet could fetch the request and never send it. Asked before anything is issued or used up.
  function requireRelay() {
    if (gates.grantMissing?.()) fail('not_configured');
  }
  // The purchase keeps the wallet link it was prepared under, so a wallet linked again gets no request, capability or pass
  // for it. Asked first inside each transaction below. A delivery built without this gate does not ask.
  function requireLink(operationId) {
    if (gates.linkCurrent && gates.linkCurrent(operationId) !== true) fail('recovery_generation_changed');
  }
  // The client's own suspension is lifted by its own button only. Until then no wallet gets a challenge, the request or a pass.
  function requireUnsuspended(operation) {
    if (operation && JSON.parse(operation.state).protocol?.sellerSuspension) fail('seller_suspended');
  }
  // Asked before a claim challenge is issued and a pause is lifted, for a request that is claimed too: a missing signed relay, then
  // a held purchase, a changed link and a suspension.
  function checkChallenge(operationId) {
    requireRelay();
    if (gates.recoveryHeld?.(operationId)) fail('recovery_held');
    requireLink(operationId);
    requireUnsuspended(purchase.get(operationId));
  }
  // The switch, the write stop, any binding cause and the purchase hold refuse, in that order; the stop is reported before
  // a binding cause so it is never hidden.
  function gate() {
    if (!gates.purchasesOn()) return 'sdk_purchases_off';
    if (gates.stopped()) return 'writes_stopped';
    const cause = gates.bindingCause();
    return cause == null ? held() : typeof cause === 'string' && cause ? cause : 'binding_unreadable';
  }
  const wasFetched = operationId => stored.get(operationId)?.state === 'claimed';
  // Whether the request in `row` has a retirement event that names its whole proof. An event that cannot be read proves nothing.
  function isSpent(row) { try { return provesSpent(latestRetirement(events(row.delivery_id))?.proofs, row); } catch { return false; } }
  function signedCreate(operationId) {
    try {
      const state = signedLane({ operationId, kind: 'create' });
      if (state === 'unsigned') return { provenSigned: false, mayBeSigned: false };
      if (state === 'signed') return { provenSigned: !createRecord(operationId).passSigned, mayBeSigned: true };
    } catch {}
    return { provenSigned: false, mayBeSigned: true };
  }
  // Whether the signed CREATE lane has no signature lease, or one that came back unused: after a withdrawal the relay refuses its every later step. False when unreadable.
  function onlyBound(operationId) {
    try {
      const { lane, grant, passSigned } = createRecord(operationId);
      return lane === 'signed' && !passSigned && grant?.lane_stage === 'signed' && leaseNeverUsed(db, { operationId, kind: 'create' });
    } catch { return false; }
  }
  // The fetch itself saves an unsigned grant. The first bind changes its stage before the wallet can ask for a lease.
  function unusedGrant(operationId) {
    const { lane, grant } = createRecord(operationId);
    if (!grant || grant.lane_stage !== lane || signedLane({ operationId, kind: 'create' }) !== lane) return false;
    return !db.prepare('SELECT 1 FROM signed_relay_keys WHERE capability_hash=?').get(grant.capability_hash)
      && leaseNeverUsed(db, { operationId, kind: 'create' });
  }
  function neverLeased(operationId) {
    const operation = purchase.get(operationId);
    return Boolean(operation) && unusedGrant(operationId)
      && (isWithdrawn(operation) || closed(operation) || Date.parse(operation.expires_at) <= now());
  }
  // Rebuild the same proof at commit and at readback. A swept or partial admission history cannot prove an unused signer.
  function unusedEvent(row, absence, prior, readback = false) {
    const id = row.operation_id, { grant } = createRecord(id);
    if (!unusedGrant(id) || signedLane({ operationId: id, kind: 'pay' }) !== 'unsigned') return null;
    const mark = claimedMark(db, purchase.get(id), row, readback);
    const { network, chainIdentity, wallet, nonce, nativeAddress } = mark;
    const lane = walletLane({ network, chainIdentity, address: wallet });
    const pending = { state: 'pending', hash: null, lane, nonce, historyDigest: EMPTY_HISTORY_DIGEST };
    if (prior.some(({ kind, body }) => kind !== 'retirement' || canonicalize(body) !== canonicalize(pending))
      || (grant.lane_stage === 'signed' && !db.prepare("SELECT 1 FROM signed_relay_auth WHERE capability_hash=? AND phase='bind' AND admitted_at=?").get(grant.capability_hash, grant.signed_at))
      || (grant.lease_hash && !db.prepare("SELECT 1 FROM signed_relay_auth WHERE capability_hash=? AND phase='signature'").get(grant.capability_hash))
      || absence?.storageAddress !== nativeAddress || !Number.isSafeInteger(absence.blockNumber) || absence.blockNumber < 0) return null;
    return { state: 'retired', hash: null, proofs: { lane: { signer: 'closed-unused', mark, grant: sha256Hex(canonicalize({ ...grant })) },
      nonce: { planned: nonce }, absence: { storageAddress: nativeAddress, blockNumber: absence.blockNumber } } };
  }
  function closedUnused(row, appended) {
    try {
      const prior = events(row.delivery_id), saved = prior.pop();
      if (saved?.kind !== 'retirement' || saved.body.proofs?.lane?.signer !== 'closed-unused'
        || (appended && canonicalize(saved.body) !== canonicalize(appended))
        || !['cancelled', 'expired', 'agreement_rejected'].includes(purchase.get(row.operation_id)?.status) || !neverLeased(row.operation_id)) return null;
      const expected = unusedEvent(row, saved.body.proofs.absence, prior, true);
      if (expected && canonicalize(saved.body) === canonicalize(expected)) return expected.proofs.lane.mark;
    } catch {}
    return null;
  }
  /**
   * The saved request of a purchase that a wallet fetched while no record here names a signature: `{ row, jobId, request, wallet }`, or
   * null. A lease that was given and did not come back unused, a signed lane that can still get one, a browser stage, a result, a pass, a started retirement, a hold, a closed gate
   * and a record that cannot be read each answer null, and so does a request that is retired.
   */
  function unsignedRequest(operationId, decline = false) {
    if (checkingClaim?.operationId === operationId) return checkingClaim;
    try {
      const row = stored.get(operationId), operation = purchase.get(operationId), retained = row ? events(row.delivery_id) : [];
      const protocol = operation && JSON.parse(operation.state).protocol;
      if (row?.state !== 'claimed' || gate() || gates.recoveryHeld?.(operationId) || !releaseRecord({ accountId: operation.account_id, operationId }).complete
        || protocol?.agreement || isSpent(row) || closedUnused(row)
        || retained.some(({ kind }) => kind !== 'retirement') || retirementStarted(retained)) return null;
      let mark;
      if (protocol?.walletAnchorDelivery === true && (decline === true ? unusedGrant(operationId) : neverLeased(operationId)) && createClaims.get(operationId)) {
        try { mark = claimedMark(db, operation, row); }
        catch (error) { if (error.closeCause !== 'record_unreadable') throw error; }
      }
      if (!mark && signedCreate(operationId).mayBeSigned && !neverLeased(operationId)) return null;
      return { row, jobId: operation.job_id, request: JSON.parse(Buffer.from(row.request_bytes).toString('utf8')), wallet: row.wallet, ...(mark && { mark }) };
    } catch { return null; }
  }
  // Whether a check of the purchase tries to prove a saved claim without its request spent (checkClaim). The client's plan is read then. False when unreadable.
  function provableClaim(operationId) {
    try {
      return Boolean(gates.readRequestProof) && !gate() && !gates.recoveryHeld?.(operationId)
        && signedLane({ operationId, kind: 'pay' }) === 'unsigned' && Boolean(createRecord(operationId).missingClaim);
    } catch { return false; }
  }
  function effectAuthority(operationId) {
    const refusal = gate();
    if (refusal) return { ok: false, reason: refusal };
    if (gates.recoveryHeld?.(operationId)) return { ok: false, reason: 'recovery_held' };
    const row = stored.get(operationId), operation = purchase.get(operationId), retained = row ? events(row.delivery_id) : [];
    const pass = retained.findLast(event => event.kind === 'pass');
    const start = row && starts.get(pass?.body.startRecordId ?? row.start_record_id);
    const withdrawn = isWithdrawn(operation) && !signedCreate(operationId).provenSigned;
    const reason = withdrawn ? APPROVAL_WITHDRAWN : row?.state !== 'claimed' ? 'not_claimed' : retirementBlocks(retained) ? 'evidence_conflict' : closed(operation) ? 'closed'
      : !live(operation, start) || (pass?.body.expiresAt ?? row.claim_expires_at) <= now() ? 'expired' : null;
    return reason ? { ok: false, reason } : { ok: true };
  }
  // A refused authorization permits readback and ending the order only.
  function requireMatchingRequest(operation, row) {
    const protocol = JSON.parse(operation.state)?.protocol;
    if (authorizationRefused(protocol) || row.terms_hash !== operation.terms_hash || row.wallet !== JSON.parse(operation.terms).buyer.wallet) fail('claim_conflict');
    if (protocol?.walletAnchorClaimed) {
      const claims = createClaims.all(operation.id);
      if (!claims.length || claims.some(({ data }) => JSON.parse(data).requestHash !== row.request_hash)) fail('claim_conflict');
      if (!releaseRecord({ accountId: operation.account_id, operationId: operation.id }).complete) {
        fail([...asking].some(call => call.operationId === operation.id) ? 'claim_conflict' : 'delivery_unbound');
      }
    }
  }
  function bindStart({ operationId, start, beforeBind = null }) {
    try {
      return transaction(db, () => {
        requireLink(operationId);
        const row = stored.get(operationId), operation = purchase.get(operationId);
        if (isWithdrawn(operation)) fail(APPROVAL_WITHDRAWN);
        if (!row || row.state !== 'issued' || closed(operation) || !live(operation, start)) return false;
        requireMatchingRequest(operation, row);
        beforeBind?.();
        if (!rebind.run(start.id, String(expiry(operation, start)), operationId, row.start_record_id).changes) return false;
        gates.followStart?.(operationId, start.id);
        return true;
      });
    } catch (error) {
      if (error.code === 'recovery_row_not_active') return false;
      throw error;
    }
  }
  function walletFactoryFor(operationId) {
    const operation = purchase.get(operationId);
    if (!operation) fail('delivery_unbound');
    const terms = JSON.parse(operation.terms);
    return () => ({
      // The client gives a limit only to a wallet that says it keeps one: it is saved here and the browser wallet refuses above it.
      enforcesFeeCeiling: true,
      getPublicAccount: () => ({ address: terms.buyer.wallet }),
      getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network: terms.network, transactionKinds: [DEVNET_AGREEMENT_KIND] }),
      request: (input, options) => request(input, operationId, options?.feeCeilingOs),
    });
  }
  // The client saves the claim and these same bytes together. Its later wallet request can only see the existing delivery.
  function onAgreementCreateClaimed({ operationId, accountId, jobId, request, requestHash, feeCeilingOs }) {
    const operation = purchase.get(operationId);
    if (!db.isTransaction || !operation || operation.account_id !== accountId || operation.job_id !== jobId
      || JSON.parse(operation.state).protocol?.walletAnchorDelivery !== true || stored.get(operationId)
      || !createClaims.get(operationId) || gate() || gates.recoveryHeld?.(operationId)) fail('delivery_unbound');
    requireLink(operationId);
    requireUnsuspended(operation);
    const refusal = saveRequest(request, operationId, feeCeilingOs, true);
    if (refusal || stored.get(operationId)?.request_hash !== requestHash) fail(refusal?.error.code ?? 'claim_conflict');
  }
  async function request(input, operationId, feeCeilingOs) {
    return saveRequest(input, operationId, feeCeilingOs) ?? refused('outcome_unknown');
  }
  function saveRequest({ method, params }, operationId, feeCeilingOs, claiming = false) {
    const value = Array.isArray(params) && params.length === 1 && params[0];
    if (method !== 'sendTransaction' || !value || typeof value !== 'object' || Array.isArray(value)
      || value.kind !== DEVNET_AGREEMENT_KIND || value.profile !== DEVNET_AGREEMENT_PROFILE || value.artifactKind !== 'Agreement') return refused('delivery_refused');
    const bytes = Buffer.from(canonicalize(value));
    if (bytes.length > REQUEST_LIMIT) return refused('delivery_refused');
    if (typeof feeCeilingOs !== 'string' || !FEE_LIMIT.test(feeCeilingOs)) return refused('fee_limit_missing');
    const save = () => {
      const operation = purchase.get(operationId ?? byJob.get(value.jobId)?.id ?? null);
      const terms = operation && JSON.parse(operation.terms);
      if (!operation || operation.job_id !== value.jobId || value.owner !== `did:demos:agent:${terms.buyer.wallet.slice(2)}`
        || value.network !== terms.network || closed(operation) || !(Date.parse(operation.handoff_expires_at) > now())) return refused('delivery_unbound');
      if (isWithdrawn(operation)) return refused(APPROVAL_WITHDRAWN);
      if (stored.get(operation.id)) return refused('outcome_unknown');
      const { protocol } = JSON.parse(operation.state);
      if (protocol?.stage !== 'agreement-signing') return refused('delivery_unbound');
      // A claim can supply bytes only to the same call that began before the client saved it.
      if (protocol.walletAnchorClaimed || createClaims.get(operation.id)) {
        const call = [...asking].find(entry => entry.operationId === operation.id && entry.firstRequest);
        const claims = createClaims.all(operation.id);
        if (!call || !protocol.walletAnchorClaimed || claims.length !== 1
          || JSON.parse(claims[0].data).requestHash !== agreementRequestHash(value)) return refused('outcome_unknown');
        call.firstRequest = false;
      }
      const deliveryId = gates.deliveryIdFor ? gates.deliveryIdFor(operation.id) : random(16).toString('base64url');
      insert.run(deliveryId, operation.id, operation.account_id, terms.buyer.wallet, operation.terms_hash,
        value.kind, bytes, agreementRequestHash(value), feeCeilingOs, new Date(now()).toISOString());
    };
    return claiming ? save() : transaction(db, save);
  }
  function claim({ operationId, start, consume, mintRelay }) {
    requireRelay();
    requireOpen(operationId);
    return transaction(db, () => {
      requireLink(operationId);
      const row = stored.get(operationId), operation = purchase.get(operationId);
      if (isWithdrawn(operation)) fail(APPROVAL_WITHDRAWN);
      requireUnsuspended(operation);
      if (!row) fail('delivery_missing');
      const state = closed(operation) ? 'closed' : row.state === 'claimed' ? 'claimed'
        : !live(operation, start) || row.start_record_id !== start.id || row.claim_expires_at <= now() ? 'expired' : null;
      if (state) return { delivery: { id: row.delivery_id, state } };
      if ([...asking].some(call => call.operationId === operationId)) fail('claim_conflict');
      requireMatchingRequest(operation, row);
      if (createRecord(operationId).lane !== 'unsigned') fail('delivery_unbound');
      consume();
      const journalCapability = random(32).toString('base64url');
      if (take.run(capabilityHash(journalCapability), new Date(now()).toISOString(), operationId, start.id).changes !== 1) fail('claim_conflict');
      // Only this synchronous claim can issue a grant between the two writes of this transaction.
      claimingId = operationId;
      let relayAccess;
      try { relayAccess = mintRelay(); } finally { claimingId = null; }
      return { delivery: { ...view(row), state: 'claimed', kind: row.kind }, request: Buffer.from(row.request_bytes).toString('base64'), journalCapability, relayAccess };
    });
  }
  function admitJournal({ operationId, presented }) {
    const row = stored.get(operationId);
    if (!row?.journal_capability_hash || typeof presented !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(presented)
      || !timingSafeEqual(Buffer.from(row.journal_capability_hash, 'hex'), Buffer.from(capabilityHash(presented), 'hex'))) fail('not_found');
    return { ...row, ...view(row) };
  }
  // The event can outlive a failed journal projection. A pass or a reported hash alone proves nothing. A payment hash
  // is associated only by the confirmation admission recorded for this wallet's own signed payment grant.
  async function hasReadbackHash({ operationId, wallet, hash, chainId }) {
    try {
      if (validHash(hash) && signedPayment.get(operationId, wallet, hash)) return true;
      const row = stored.get(operationId);
      if (!row || row.operation_id !== operationId || row.wallet !== wallet || row.state !== 'claimed' || !validHash(hash)) return false;
      const bytes = Buffer.from(row.request_bytes).toString('utf8');
      if (sha256Hex(bytes) !== row.request_hash) return false;
      const retained = JSON.parse(bytes);
      const { chainIdentity, nonce } = retained.transaction.content;
      const lane = walletLane({ network: retained.network, chainIdentity, address: wallet });
      const event = events(row.delivery_id).findLast(({ kind, body }) => kind === 'browser-stage' && body.hash === hash);
      if (!event) return false;
      const stage = event.body, { record } = stage;
      if (!['broadcast-started', 'broadcast-accepted'].includes(stage.stage) || stage.stage !== record.stage
        || stage.lane !== lane || record.lane !== lane || record.hash !== hash || stage.nonce !== nonce || record.nonce !== nonce
        || record.approved.nonce !== nonce || !['contentHash', 'envelopeHash', 'logicalAddress'].every(key => record.approved[key] === retained[key])) return false;
      return await signedStageMatchesRetained({ stage, retained, wallet, hash, chainId, savedRecord: true }) === true;
    } catch { return false; }
  }

  function forOperation(operationId) {
    const row = stored.get(operationId), delivery = view(row);
    if (!delivery) return null;
    // A mark that does not name its whole proof counts as pending.
    return { ...delivery, retirement: isSpent(row) || closedUnused(row) ? 'retired' : retirementBlocks(events(delivery.id)) ? 'pending-retirement' : null };
  }

  // The client's `readAgreementDelivery`: `delivery` is null only when the store was read and holds no request for the purchase. A
  // fetched request that is proven spent has the state `retired`.
  // A row of another account, or bytes that are not the hashed request, is not complete. A failed read throws.
  function deliveryProof({ accountId, operationId }) {
    const record = createRecord(operationId), row = record.delivery;
    if (record.lane === 'unknown' || record.accountId !== accountId) return { operationId, complete: false, delivery: null };
    if (record.retiredClaim) return { operationId, complete: true, delivery: { state: 'retired', requestHash: record.retiredClaim } };
    const mark = row && closedUnused(row);
    if (mark) return { operationId, complete: true, delivery: { state: 'retired', requestHash: row.request_hash, signer: 'closed-unused', mark } };
    const delivery = row && { state: isSpent(row) ? 'retired' : row.state, requestHash: row.request_hash };
    return { operationId, complete: true, delivery };
  }
  function releaseRecord(args) {
    const record = deliveryProof(args), { operationId } = args;
    if (record.complete && record.delivery?.state !== 'claimed' && signedLane({ operationId, kind: 'pay' }) !== 'unsigned') {
      return { operationId, complete: false, delivery: null };
    }
    return record;
  }
  /**
   * Whether the purchase only waits for its wallet to fetch the one saved request. The purchase, the claim the client saved for
   * this request and the request itself are read in the same tick and must agree: open and in time, not withdrawn, the Agreement
   * signed and no seller-side suspension. The Start that asked for the request may be open, over or replaced: the next one takes the
   * request over. False for anything else, a failed read included.
   */
  function awaitsFetch(operationId) {
    try {
      const row = stored.get(operationId), operation = purchase.get(operationId);
      if (row?.state !== 'issued' || operation?.status !== 'agreement_pending' || isWithdrawn(operation) || gate() || gates.recoveryHeld?.(operationId)) return false;
      if (![operation.expires_at, operation.handoff_expires_at].every(at => Date.parse(at) > now())) return false;
      const { protocol: p } = JSON.parse(operation.state), claims = createClaims.all(operationId);
      return p.stage === 'agreement-signing' && Boolean(p.signatures) && p.walletAnchorClaimed === true
        && !p.walletAnchorReceipt && !p.sellerSuspension && !p.bootstrapEnd
        && row.wallet === JSON.parse(operation.terms).buyer.wallet && row.terms_hash === operation.terms_hash
        && releaseRecord({ accountId: operation.account_id, operationId }).complete
        && claims.length === 1 && JSON.parse(claims[0].data).requestHash === row.request_hash;
    } catch { return false; }
  }
  // Whether a wallet has the request and its lane in `journal` holds neither the signed CREATE as the client takes it nor a later
  // one. The client would end such a purchase as rejected. A failed read counts, a request proven never signed does not. A held
  // purchase does not either: its hold refuses the step before the client is asked.
  async function fetchedUnproven(operationId, journal) {
    const row = stored.get(operationId), operation = purchase.get(operationId);
    if (held() || gates.recoveryHeld?.(operationId) || row?.state !== 'claimed' || operation?.status !== 'agreement_pending' || !(Date.parse(operation.expires_at) > now()) || forOperation(operationId).retirement === 'retired') return false;
    try {
      const request = JSON.parse(Buffer.from(row.request_bytes)), { content } = request.transaction;
      const record = await createLaneView({ journal }).get(walletLane({ network: request.network, chainIdentity: content.chainIdentity, address: row.wallet }));
      return !(record?.nonce > content.nonce || readableSignature(record, request, row.wallet));
    } catch { return true; }
  }
  function readableSignature({ stage, hash, approved, signedTransaction: signed } = {}, request, wallet) {
    return ['broadcast-started', 'sr2-readback-pending', 'broadcast-accepted'].includes(stage)
      && ['owner', 'logicalAddress', 'contentHash', 'envelopeHash', 'artifactKind'].every(key => approved[key] === request[key])
      && canonicalize(approved.transaction.content) === canonicalize(request.transaction.content) && signed.hash === hash
      && sha256Hex(JSON.stringify(signed.content)) === hash && signed.signature.type === 'ed25519'
      && verifyDemosSignature({ address: wallet, message: hash, signature: signed.signature.data });
  }
  /**
   * Ends an open purchase whose approval was withdrawn and whose request no wallet fetched, and frees its wallet. Resolves whether
   * it is over; a stop, a hold, a fetched request or a record that cannot be read leaves it as it is.
   */
  async function endWithdrawn(operationId) {
    const operation = purchase.get(operationId);
    if (!gates.endPurchase || !isWithdrawn(operation) || operation.status !== 'agreement_pending' || wasFetched(operationId) || gate() || gates.recoveryHeld?.(operationId)) return false;
    return (await gates.endPurchase({ accountId: operation.account_id, operationId, why: 'withdrawn' })).ended.state === 'ended';
  }
  // Ends a purchase whose fetched request is proven spent, and frees its wallet. A refusal or a failure leaves it as it is.
  async function endFetched(operationId) {
    if (!gates.endPurchase || !unsignedRequest(operationId)) return false;
    try { return (await gates.endPurchase({ accountId: purchase.get(operationId).account_id, operationId, why: 'fetched' })).ended.state === 'ended'; } catch { return false; }
  }
  // The client's issued plan supplies the exact request for the ordinary chain comparison. It is never offered for a fetch.
  async function checkClaim(binding, journal) {
    const { operationId, wallet, network, chainIdentity, planId, requestHash, logicalAddress, agreementHash, jobId, nonce, nativeAddress } = binding;
    const current = () => !gate() && !gates.recoveryHeld?.(operationId)
      && signedLane({ operationId, kind: 'pay' }) === 'unsigned'
      && canonicalize(createRecord(operationId).missingClaim ?? null) === canonicalize(binding);
    try {
      if (!current()) return null;
      const key = 'sr2/adapter/' + planId, plan = await journal.get(key);
      const view = createLaneView({ journal }), lane = walletLane({ network, chainIdentity, address: wallet });
      const record = await view.get(lane);
      const request = { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, network, owner: plan.writer,
        artifactKind: 'Agreement', jobId, logicalAddress, contentHash: agreementHash, envelopeHash: plan.envelopeHash, transaction: plan.payload };
      const { content } = request.transaction;
      if (plan.authorizationProfile !== 'embedded-storage-anchor-create'
        || plan.planId !== planId || plan.owner !== wallet || plan.writer !== 'did:demos:agent:' + wallet.slice(2)
        || plan.logicalAddress !== logicalAddress || plan.hash !== agreementHash || plan.nonce !== nonce || plan.nativeAddress !== nativeAddress
        || content.from !== wallet || content.nonce !== nonce || content.to !== nativeAddress || content.chainIdentity !== chainIdentity
        || content.network !== network || agreementRequestHash(request) !== requestHash || !current()) return null;
      if (plan.stage === 'verified' && validHash(plan.transactionHash)) return 'observe';
      if (['handoff-issued', 'authorization-issued'].includes(plan.stage) && readableSignature(record, request, wallet)) return 'observe';
      if (plan.stage !== 'handoff-issued' || 'authorizedTransaction' in plan || !gates.readRequestProof) return null;
      const laneHasOrder = entry => entry?.approved?.logicalAddress === logicalAddress
        || entry?.signedTransaction?.content?.to === nativeAddress
        || entry?.authorizedTransaction?.content?.to === nativeAddress;
      if (laneHasOrder(record)) return null;
      const snapshot = canonicalize(plan);
      // readRequestProof takes its input synchronously, before opening the source. Keep no candidate across the await.
      let reading;
      checkingClaim = { operationId, request, wallet };
      try { reading = gates.readRequestProof(operationId); } finally { checkingClaim = null; }
      const proofs = await reading;
      if (!spentProofMatches(proofs, content)) return null;
      return await view.withWalletLock(lane, async () => {
        if (canonicalize(await journal.get(key)) !== snapshot) return null;
        if (laneHasOrder(await view.get(lane))) return null;
        return transaction(db, () => {
          if (!current()) return null;
          const accountId = purchase.get(operationId).account_id;
          if (gates.endRetired?.({ accountId, operationId, missingClaim: true }) !== true) return null;
          append(binding.deliveryId, 'retirement', { state: 'retired', hash: null, claim: sha256Hex(canonicalize(binding)), proofs });
          if (createRecord(operationId).retiredClaim !== requestHash) fail('evidence_conflict');
          return 'retired';
        });
      });
    } catch { return null; }
  }
  // Whether `earlier`, which never rejects, is over within the limit of a wait.
  const isOver = earlier => new Promise(resolve => {
    const timer = setTimeout(resolve, askWaitMs, false);
    earlier.then(() => { clearTimeout(timer); resolve(true); });
  });
  // What can have come while a call waited: a hold, and the end of the time to approve, which the client saves when it is asked next.
  function requireStillOpen(operationId) {
    requireOpen(operationId);
    const operation = purchase.get(operationId);
    if (operation?.status === 'agreement_pending' && !(Date.parse(operation.expires_at) > now())) throw new OperationError('invalid_state', 'The time to approve this purchase is over. Check it again to see where it stands.');
  }
  /**
   * Resolves `ask()`, the client's own step for the purchase, or `readBack()` while its request is with the wallet or once a
   * withdrawal or the proof of a spent request ended it. The calls for one purchase run in the order they came, and each decides
   * from what the one before it saved, whether that one failed or not. No wallet fetches the request before the last of them is over. `check()` throws what
   * refuses the call: it runs after the wait, before anything ends, and again right before the client is asked. A call that waited
   * longer than the limit is refused and changes nothing, and the calls after it go on waiting for the ones before it.
   */
  async function askClient({ operationId, journal, check = () => {}, ask, readBack }) {
    const earlier = [...asking].findLast(other => other.operationId === operationId)?.promise, call = { operationId, startedAt: now() };
    call.promise = new Promise(resolve => { call.resolve = resolve; });
    let left;
    asking.add(call);
    try {
      if (earlier && !await isOver(earlier)) {
        left = earlier;
        throw new OperationError('purchase_busy', 'Another step of this purchase is still running. This request changed nothing. Check the purchase again in a moment.');
      }
      // The hold of a Start counts from here, not from the wait behind an earlier call.
      call.startedAt = now();
      check();
      if (earlier) requireStillOpen(operationId);
      if (!stored.get(operationId)) {
        const operation = purchase.get(operationId), protocol = operation && JSON.parse(operation.state).protocol;
        call.firstRequest = !protocol?.walletAnchorClaimed && !createClaims.get(operationId);
        if (!call.firstRequest && !protocol?.agreement) {
          const { missingClaim } = createRecord(operationId);
          if (!missingClaim) return await readBack();
          const outcome = await checkClaim(missingClaim, journal);
          if (outcome === 'retired') {
            try { await gates.endPurchase?.({ accountId: operation.account_id, operationId, why: 'fetched' }); } catch {}
            return await readBack();
          }
          if (outcome !== 'observe' || !createRecord(operationId).missingClaim || gate() || gates.recoveryHeld?.(operationId)) return await readBack();
          // With its saved claim event the client observes the retained plan, including a recorded Agreement.
        }
      }
      if (await endWithdrawn(operationId) || await endFetched(operationId) || awaitsFetch(operationId) || await fetchedUnproven(operationId, journal)) return await readBack();
      check();
      return await ask();
    } finally { asking.delete(call); call.resolve(left); }
  }
  /** Whether the purchase ended as declined, expired or rejected and its whole record says that no wallet fetched its request, or that it is spent. */
  function provenUnfetched(operationId) {
    const operation = purchase.get(operationId);
    if (!operation || !['cancelled', 'expired', 'agreement_rejected'].includes(operation.status)) return false;
    // Recovery checks the payment and the link together when reserving this release.
    const { complete, delivery } = deliveryProof({ accountId: operation.account_id, operationId });
    return complete && (delivery === null || delivery.state !== 'claimed');
  }

  /**
   * Saves that the fetched request can never be included, and the end of its purchase, in one transaction. `proof` is the answer of
   * `proveRequestSpent`; without the whole of it, under a stop, or while the purchase cannot end unpaid, the request stays pending.
   */
  function retire({ operationId, hash, history, lane, proof, decline = false, recovery = false }) {
    return transaction(db, () => {
      const row = stored.get(operationId);
      if (row?.state !== 'claimed') fail('not_found');
      const binding = retainedRetirementBinding(row);
      if (!binding) fail('evidence_conflict');
      if (!historyShapeValid(history)) fail('history_invalid');
      const retained = events(row.delivery_id), latest = latestRetirement(retained);
      // A concurrent request can finish while this one waits for the node.
      if (isSpent(row) || closedUnused(row)) return { state: 'retired' };
      if (latest?.proofs?.lane?.signer === 'closed-unused') fail('readback_only');
      if (proof?.mark) {
        requireLink(operationId);
        requireUnsuspended(purchase.get(operationId));
        const event = unusedEvent(row, proof.absence, retained);
        // A recovery tab can race a bind during the read. Only a buyer decision or expiry can close a bound request.
        const unbound = recovery === true && createRecord(operationId).lane === 'unsigned';
        if (hash !== null || (history.length && !onlySigningStarted(history)) || gate() || gates.recoveryHeld?.(operationId)
          || !event || canonicalize(event.proofs.lane.mark) !== canonicalize(proof.mark)
          || (decline !== true && !unbound && !neverLeased(operationId))
          || gates.endRetired?.({ accountId: row.account_id, operationId, unused: true }) !== true
          || !neverLeased(operationId)) fail('readback_only');
        append(row.delivery_id, 'retirement', event);
        if (!closedUnused(stored.get(operationId), event)) fail('readback_only');
        return { state: 'retired' };
      }
      const { planned } = binding, proven = !gates.stopped() && provesSpent(proof, row);
      // A signed lane passes only without a signature: its lease never came or came back unused, none can come, and the request is proven spent.
      const unsigned = proven && hash === null && (history.length === 0 || onlySigningStarted(history)) && signedCreate(operationId).provenSigned && neverLeased(operationId);
      // A request fetched without a relay grant has no lane to read: its own records and the whole proof decide.
      if (!unsigned && createGrant.get(operationId) && signedCreate(operationId).mayBeSigned) fail('signed_relay_recovery_unavailable');
      // A saved result, browser stage or hashed pass of a granted request is refused above by its lane. The checks of them here are a second guard.
      if (retained.some(({ kind, body }) => kind === 'result' || (kind === 'browser-stage' && body.stage === 'broadcast-accepted'))
        || retainedAttemptOpen(retained, hash) || unknownConfirmation(retained)
        || retained.some(({ kind, body }) => ['browser-stage', 'pass'].includes(kind) && (hash === null || body.hash !== hash))
        || (retirementStarted(retained) && ((hash === null && history.length === 0)
          || retained.some(({ kind, body }) => kind === 'retirement' && body.hash !== null && body.hash !== hash)))
        || (hash !== null && !safeSignedHistory(history))) fail('readback_only');

      const pending = { state: 'pending', hash, lane, nonce: planned, historyDigest: sha256Hex(canonicalize(history)) };
      if (latest?.state !== 'pending' || canonicalize(latest) !== canonicalize(pending)) append(row.delivery_id, 'retirement', pending);
      // A named signature stays pending: this proof is only for a request that no record says was signed.
      if (hash !== null || (history.length && !unsigned) || !proven
        || gates.endRetired?.({ accountId: row.account_id, operationId }) !== true) return { state: 'pending-retirement' };
      const { nonce: { transaction: { hash: usedBy, blockNumber } }, absence } = proof;
      append(row.delivery_id, 'retirement', { state: 'retired', hash: null, proofs: { lane: { browserStages: 0 },
        nonce: { planned, transaction: { hash: usedBy, blockNumber } }, absence: { storageAddress: absence.storageAddress, blockNumber: absence.blockNumber } } });
      return { state: 'retired' };
    });
  }

  function appendPass({ operationId, start, hash, history, mintRelay, beforeAppend = null }) {
    requireOpen(operationId);
    return transaction(db, () => {
      requireLink(operationId);
      const row = stored.get(operationId), operation = purchase.get(operationId);
      if (isWithdrawn(operation)) fail(APPROVAL_WITHDRAWN);
      requireUnsuspended(operation);
      // A lane that signed through the relay is read back only: no pass, no capability.
      const lane = signedLane({ operationId, kind: 'create' });
      const record = lane === 'signed' ? createRecord(operationId) : null;
      const passOnly = record?.lane === 'signed' && record.passSigned === true
        && record.grant?.lane_stage === 'unsigned' && record.grant.lease_hash === null;
      if (lane !== 'unsigned' && !passOnly) fail('signed_relay_recovery_unavailable');
      if (row?.state !== 'claimed') fail('not_claimed');
      if (closed(operation)) fail('closed');
      if (!live(operation, start)) fail('start_not_live');
      if (start.recovery !== true) fail('start_not_recovery');
      const retained = events(row.delivery_id);
      // With a saved browser stage the lane reads signed or unknown and is refused above. The checks of saved stages here are a second guard.
      if (retirementBlocks(retained) || retained.some(event => event.kind === 'browser-stage' && event.body.stage === 'broadcast-accepted')) fail('readback_only');
      if (!validHash(hash) || !historyShapeValid(history)
        || retained.some(event => ['browser-stage', 'pass'].includes(event.kind) && event.body.hash && event.body.hash !== hash)) fail('history_invalid');
      if (retainedAttemptOpen(retained, hash)) fail('broadcast_unproven');
      if (unknownConfirmation(retained) || !safeSignedHistory(history)) fail('readback_only');
      if (retained.filter(event => event.kind === 'pass').length >= CREATE_PASS_LIMIT) fail('pass_limit');
      beforeAppend?.();
      const expiresAt = expiry(operation, start);
      const seq = append(row.delivery_id, 'pass', { startRecordId: start.id, expiresAt, hash, withheldDigest: sha256Hex(canonicalize(history)) });
      return { seq, expiresAt, relayAccess: mintRelay() };
    });
  }
  // Read only the hashes belonging to other deliveries of this wallet, under the lane lock.
  const laneHashes = db.prepare(`SELECT DISTINCT json_extract(e.body, '$.hash') AS hash
    FROM agreement_create_events e JOIN agreement_create_deliveries d ON d.delivery_id = e.delivery_id
    WHERE e.kind = 'browser-stage' AND d.delivery_id <> ? AND d.wallet = ?
      AND json_extract(e.body, '$.lane') = ?`);
  function browserStageHashesForLane({ lane, excludeDeliveryId }) {
    const [, , wallet] = JSON.parse(lane);
    return transaction(db, () => new Set(laneHashes.all(excludeDeliveryId, wallet, lane).map(row => row.hash)));
  }
  /** Whether the oldest running call of this purchase is still within `askWaitMs` on the store's clock. */
  const isAsking = operationId => {
    for (const call of asking) {
      if (call.operationId !== operationId) continue;
      const elapsed = now() - call.startedAt;
      return elapsed >= 0 && elapsed < askWaitMs;
    }
    return false;
  };
  return { walletFactory: () => ({ request: (input, options) => request(input, undefined, options?.feeCeilingOs), getPublicAccount: () => null, getWriteProfile: () => null }), walletFactoryFor,
    onAgreementCreateClaimed, claiming: id => claimingId === id && db.isTransaction,
    forOperation, deliveryProof, releaseRecord, awaitsFetch, endWithdrawn, askClient, isAsking, provenUnfetched, hasReadbackHash, unsignedRequest, provableClaim, readRequestProof: gates.readRequestProof ?? null, retire, checkChallenge, bindStart, claim, admitJournal, appendPass, events, browserStageHashesForLane, effectAuthority, signedCreate, onlyBound, neverLeased, wasFetched, gate,
    appendEvent: ({ deliveryId, kind, body }) => transaction(db, () => {
      if (!['browser-stage', 'result', 'retirement'].includes(kind)) fail('invalid_event');
      if (kind === 'browser-stage') {
        if (retirementBlocks(events(deliveryId))) fail('evidence_conflict');
        const key = db.prepare(`SELECT k.tx_hash, k.reference_block FROM signed_relay_keys k
          JOIN signed_relay_grants g USING (capability_hash) JOIN agreement_create_deliveries d USING (operation_id)
          WHERE d.delivery_id=? AND g.kind='create'`).get(deliveryId);
        const tx = body?.record?.signedTransaction;
        if (key && (body.hash !== key.tx_hash || tx?.hash !== key.tx_hash || tx.content?.reference_block !== key.reference_block
          || sha256Hex(JSON.stringify(tx.content)) !== key.tx_hash)) fail('evidence_conflict');
      }
      return append(deliveryId, kind, body);
    }) };
}
