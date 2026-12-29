// The app commits the browser's two stages as immutable, unverified evidence.
// The client holds one snapshot per [network, chain identity, wallet]. Under
// its lock, project after the app commit and repair before returning a snapshot.
// Browser acceptance stays pending until the client writes a verified receipt.
// The public limits include every escaped artifact copy and reserve finish space.
import express from 'express';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../operations.mjs';
import { WritesStopped } from '../stop-guard.mjs';
import { CREATE_JOURNAL_HEADER, onlySigningStarted, retainedRetirementBinding, retirementStarted } from './agreement-create-delivery.mjs';
import { createLaneView, walletLane } from './agreement-create-lane.mjs';
import { authenticate, readCanonicalBody } from './agreement-create-routes.mjs';
import { AGREEMENT_CREATE_JOURNAL_MAX_BYTES as journalLimit, AGREEMENT_CREATE_RESULT_MAX_BYTES as resultLimit,
  AGREEMENT_CREATE_FINISH_HEADROOM_BYTES as headroom } from '../../public/portal/agreement-create-limits.mjs';

const started = 'broadcast-started', accepted = 'broadcast-accepted', pending = 'sr2-readback-pending';
const amounts = ['storageFeeOs', 'gasOs', 'networkFeeOs', 'rpcFeeOs', 'additionalFeeOs', 'totalOs'];
const fail = code => { throw new OperationError(code, code); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const equal = (left, right) => canonicalize(left) === canonicalize(right);
const sameRecord = (left, right) => equal(left, right)
  && (!object(left?.signedTransaction?.content) || JSON.stringify(left.signedTransaction.content) === JSON.stringify(right?.signedTransaction?.content));
const hashValid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const journalKeys = body => body.op === 'put' ? ['token', 'op', 'lane', 'record'] : ['token', 'op', 'lane'];

function checkSignedContent(record, request, wallet) {
  const content = record?.signedTransaction?.content;
  if (!object(content)) return;
  const exact = JSON.stringify(content);
  if (typeof exact !== 'string' || JSON.stringify(JSON.parse(exact)) !== exact || sha256Hex(exact) !== record.hash) fail('evidence_conflict');
  const approved = request?.transaction?.content;
  if (object(approved) && Array.isArray(approved.data)
    && (content.from !== wallet || content.to !== approved.to || content.nonce !== approved.nonce
      || content.network !== request.network || content.chainIdentity !== approved.chainIdentity
      || canonicalize(content.data) !== canonicalize(approved.data))) fail('evidence_conflict');
}

function parse(req, result) {
  const body = readCanonicalBody(req, result ? ['token', 'hash', 'nonce', 'state'] : journalKeys,
    result ? undefined : parsed => parsed.record?.signedTransaction?.content);
  if (typeof body.token !== 'string') fail('invalid_request');
  if (result) {
    if (!hashValid(body.hash) || !Number.isSafeInteger(body.nonce) || body.nonce < 0
      || !['submitted', 'rejected', 'unknown'].includes(body.state)) fail('invalid_request');
  } else {
    if (typeof body.lane !== 'string' || !(body.op === 'get' || (body.op === 'put' && object(body.record)))) fail('invalid_request');
    if (body.record && Buffer.byteLength(canonicalize(body.record)) + headroom > journalLimit + headroom) fail('too_large');
  }
  return body;
}

function parseRetirement(req) {
  const body = readCanonicalBody(req, ['token', 'hash', 'history']);
  if (typeof body.token !== 'string' || !Array.isArray(body.history)
    || (body.hash === null ? body.history.length !== 0 && !onlySigningStarted(body.history) : !hashValid(body.hash))) fail('invalid_request');
  return body;
}

async function requireNoStoredResults(recorder, deliveryId) {
  if (!recorder || typeof recorder.resultHistory !== 'function' || typeof deliveryId !== 'string' || !deliveryId) fail('readback_only');
  let results;
  try { results = await recorder.resultHistory(deliveryId); } catch { fail('readback_only'); }
  if (!Array.isArray(results) || results.length > 0) fail('readback_only');
}

// Serializes the final result check and retirement commit with recorder writes on the same lane.
async function underResultLock(journal, deliveryId, work) {
  let entered = false;
  try {
    return await journal.withWalletLock(`purchase-evidence/${deliveryId}`, async () => {
      entered = true;
      return work();
    });
  } catch (error) {
    if (entered || error?.code === 'journal-busy') throw error;
    fail('readback_only');
  }
}

/** Whether the wallet journal holds signed bytes of the request, in the wallet's lane or in the client's plan. */
export const hasSignedCopy = (entries, { logicalAddress, transaction: { content: { to } } }) => entries.some(([, value]) => value?.approved?.logicalAddress === logicalAddress
  || [value?.signedTransaction, value?.authorizedTransaction].some(signed => signed?.content?.to === to));

/**
 * Retires the fetched request in `row`, or leaves it pending. Only the proof that `readRequestProof(operationId)` reads from the chain
 * retires it. `mayRetire(proof)` is asked last, under the result lock: while it is false nothing is saved and the state is null.
 */
export async function retireRequest({ delivery, journal, recorder, jobId, row, hash = null, history = [], decline = false, recovery = false, readRequestProof, mayRetire = () => true }) {
  const binding = retainedRetirementBinding(row), operationId = row.operation_id;
  if (!binding) fail('evidence_conflict');
  const { network, chainIdentity, wallet } = binding;
  const lane = walletLane({ network, chainIdentity, address: wallet });
  const isRetired = () => delivery.forOperation(operationId).retirement === 'retired';
  if (isRetired()) return delivery.retire({ operationId, hash, history, lane, proof: null });
  const retained = delivery.events(row.delivery_id);
  let proof = null;
  // The proof releases only a request whose signing never started, or whose signature lease never came and cannot come; any
  // other stays pending without a read.
  if (hash === null && typeof readRequestProof === 'function'
    && (history.length === 0 ? !retirementStarted(retained) : delivery.neverLeased(operationId) || (decline && delivery.unsignedRequest(operationId, true)?.mark))
    && !retained.some(event => ['browser-stage', 'pass'].includes(event.kind))) {
    await requireNoStoredResults(recorder, jobId);
    try { proof = await readRequestProof(operationId, decline || recovery); } catch { /* A failed read leaves the request pending. */ }
  }
  const mark = proof?.mark;
  const finish = () => underResultLock(journal, jobId, async () => {
    if (!isRetired()) await requireNoStoredResults(recorder, jobId);
    const commit = () => mayRetire(proof) ? delivery.retire({ operationId, hash, history, lane, proof, decline, recovery }) : { state: null };
    if (!mark) return commit();
    return createLaneView({ journal }).withWalletLock(lane, async () => {
      const request = JSON.parse(Buffer.from(row.request_bytes)), { planId, logicalAddress, agreementHash, nativeAddress, nonce } = mark;
      const entries = await journal.entries(), plan = entries.find(([key]) => key === 'sr2/adapter/' + planId)?.[1];
      const keyCall = 'sr2/wallet/' + JSON.stringify([network, chainIdentity, wallet, nativeAddress]);
      if (hasSignedCopy(entries, request) || entries.some(([key]) => key === keyCall)
        || (plan && ('authorizedTransaction' in plan || 'signedTransaction' in plan || 'transactionHash' in plan))) fail('readback_only');
      if (proof.mark && (plan?.stage !== 'handoff-issued' || plan.handoffMark !== 1
        || plan.authorizationProfile !== 'embedded-storage-anchor-create' || plan.planId !== planId || plan.owner !== wallet || plan.writer !== request.owner
        || plan.logicalAddress !== logicalAddress || plan.hash !== agreementHash || plan.nativeAddress !== nativeAddress || plan.nonce !== nonce
        || plan.envelopeHash !== request.envelopeHash || canonicalize(plan.payload) !== canonicalize(request.transaction))) return null;
      return commit();
    });
  });
  const result = await finish();
  if (result !== null) return result;
  // The plan could not prove an unused signer. Read the spent proof outside both locks, then repeat the final checks.
  try { proof = await readRequestProof(operationId, false, true); } catch { fail('readback_only'); }
  if (proof?.mark || !proof?.nonce?.transaction) fail('readback_only');
  return finish();
}

function validDebit(debit) {
  return object(debit) && Object.keys(debit).length === amounts.length
    && amounts.every(key => typeof debit[key] === 'string' && /^(0|[1-9][0-9]*)$/.test(debit[key]));
}

function checkFirst(record, lane, request, wallet) {
  const { approved, nonce, hash, signedTransaction } = record;
  if (!['contentHash', 'envelopeHash', 'logicalAddress'].every(key => typeof request[key] === 'string' && request[key])) fail('evidence_conflict');
  if (record.stage !== started || record.lane !== lane || !hashValid(hash) || !object(signedTransaction)
    || signedTransaction.hash !== hash || !Number.isSafeInteger(nonce) || nonce < 1 || nonce !== request.transaction.content.nonce
    || !object(approved) || approved.nonce !== nonce || approved.contentHash !== request.contentHash
    || approved.envelopeHash !== request.envelopeHash || approved.logicalAddress !== request.logicalAddress
    || ('debit' in approved && !validDebit(approved.debit)) || 'anchorReceipt' in record || 'observation' in record) fail('evidence_conflict');
  checkSignedContent(record, request, wallet);
}

function released(current) {
  return current.stage === accepted && object(current.anchorReceipt) && current.observation === 'native-read-visible';
}

function canReplace(current, record, delivery, deliveryId) {
  return current.lane === record.lane && current.hash !== record.hash && released(current)
    && Number.isSafeInteger(current.nonce) && current.nonce < record.nonce
    && delivery.browserStageHashesForLane({ lane: record.lane, excludeDeliveryId: deliveryId }).has(current.hash);
}

// A first put can follow a released delivery. After a crash the same proof
// permits completing that projection. Older retries can only see the new lane.
async function project(view, delivery, deliveryId, current, record) {
  const { lane } = record;
  if (current !== undefined) {
    if (current.hash !== record.hash) {
      if (record.stage !== started || !canReplace(current, record, delivery, deliveryId)) return current;
    } else {
      if (released(current)) return current;
      if (sameRecord(current, record) || sameRecord(current, { ...record, stage: pending })) return current;
      if (!equal(current, record) && (record.stage !== accepted || !equal(current, { ...record, stage: started }))) fail('evidence_conflict');
    }
  }
  await view.put(lane, record);
  return view.get(lane);
}

function requireAuthority(delivery, row, stopGuard) {
  const authority = delivery.effectAuthority(row.operation_id);
  if (!authority.ok) {
    if (authority.reason === 'writes_stopped') {
      stopGuard.commitObservation({ operationId: row.operation_id, route: 'agreement-create/journal', cause: 'stopped' });
      throw new WritesStopped('writes_stopped');
    }
    fail(authority.reason);
  }
}

async function journalRequest(delivery, view, row, { lane, record }, now, checkRead, stopGuard) {
  const request = JSON.parse(Buffer.from(row.request_bytes).toString('utf8'));
  if (lane !== walletLane({ network: request.network, chainIdentity: request.transaction.content.chainIdentity, address: row.wallet })) fail('not_found');
  if (record?.stage === started && !delivery.events(row.id).some(event => event.kind === 'browser-stage')) {
    checkFirst(record, lane, request, row.wallet);
    requireAuthority(delivery, row, stopGuard);
  }
  return view.withWalletLock(lane, async () => {
    const history = delivery.events(row.id);
    const stages = history.filter(event => event.kind === 'browser-stage').map(event => event.body.record);
    if (stages.some(previous => !object(previous))) fail('evidence_conflict');
    const latest = stages.at(-1);
    if (latest) checkSignedContent(latest, request, row.wallet);
    if (record) checkSignedContent(record, request, row.wallet);
    const retry = record && stages.some(previous => sameRecord(previous, record));
    if (record && latest && !retry && (stages.length !== 1 || !sameRecord({ ...latest, stage: accepted }, record))) fail('evidence_conflict');
    let current = await view.get(lane);
    if (!record && latest) checkRead();
    if (latest) current = await project(view, delivery, row.id, current, latest);
    if (current !== undefined) checkSignedContent(current, latest && current.hash === latest.hash ? request : null, row.wallet);
    if (!record) return { record: current === undefined ? null : current };
    if (retry) return { record: current, stored: false };
    if (stages.length === 0) {
      checkFirst(record, lane, request, row.wallet);
      if (current !== undefined && !canReplace(current, record, delivery, row.id)) fail('evidence_conflict');
      requireAuthority(delivery, row, stopGuard);
      const pass = history.findLast(event => event.kind === 'pass');
      if (!((pass?.body.expiresAt ?? row.claim_expires_at) > now())) fail('expired');
      stopGuard.afterAuthorization({ operationId: row.operation_id, route: 'agreement-create/journal', automatic: true });
    }
    const { stage, hash, nonce } = record;
    delivery.appendEvent({ deliveryId: row.id, kind: 'browser-stage', body: { stage, hash, nonce, lane, record } });
    if (!latest) {
      await view.put(lane, record);
      return { record, stored: true };
    }
    return { record: await project(view, delivery, row.id, current, record), stored: true };
  });
}

async function resultRequest(res, recorder, deliveryId, { hash, nonce, state }) {
  if (!recorder) return res.status(503).json({ error: 'not_configured', message: 'sdk_part_missing: P19r createPurchaseEvidenceRecorder' });
  const result = await recorder.recordWalletResult({ deliveryId, hash, nonce, state });
  switch (result.status) {
    case 'recorded':
    case 'repeat': return res.json({ recorded: true, count: result.count });
    case 'evidence_limit': return res.status(409).json({ error: 'evidence_limit', count: result.count });
    case 'invalid_report': return fail('invalid_request');
    default: throw new Error('unexpected recorder status');
  }
}

/**
 * Returns the passive CREATE router. Only the initial dispatch intent needs live effect authority. `stopGuard` is required: it refuses
 * that first write of a paused purchase, so a composition without one ends at start. `readRequestProof` is the delivery's own by default;
 * without one no request is retired.
 */
export function createAgreementCreateEvidenceRouter({ delivery, journal, readPurchase, accounts, recorder = null, stopGuard,
  logger = null, now = () => Date.now(), readRequestProof = delivery.readRequestProof }) {
  if (typeof stopGuard?.afterAuthorization !== 'function' || typeof stopGuard.commitObservation !== 'function') {
    throw new TypeError('the evidence router requires a stop guard');
  }
  const router = express.Router(), prefix = '/portal/api/purchase/:id/agreement-create';
  const view = journal && createLaneView({ journal });
  function mount(action, limit) {
    const raw = express.raw({ type: () => true, limit, inflate: false });
    router.post(`${prefix}/${action}`, raw, async (req, res) => {
      const id = req.params.id;
      const body = action === 'retire' ? parseRetirement(req) : parse(req, action === 'result');
      const row = delivery.admitJournal({ operationId: id, presented: req.get(CREATE_JOURNAL_HEADER) });
      // Journal recovery survives expiry, but still needs the purchase token and the linked buyer.
      const checkRead = () => {
        const operation = authenticate(readPurchase, accounts, id, body.token);
        if (operation.kind !== 'purchase' || operation.accountId !== row.account_id || row.wallet !== operation.terms.buyer.wallet) fail('not_found');
        return operation;
      };
      const operation = checkRead();
      if (action === 'retire') return res.json({ retirement: await retireRequest({ delivery, journal, recorder, jobId: operation.terms?.protocol?.jobId, row, hash: body.hash, history: body.history, recovery: true, readRequestProof }) });
      if (action === 'result') return resultRequest(res, recorder, operation.terms.protocol.jobId, body);
      const answer = await journalRequest(delivery, view, row, body, now, checkRead, stopGuard);
      if (body.op === 'get') checkRead();
      res.json(answer);
    });
  }
  mount('journal', journalLimit);
  mount('result', resultLimit);
  mount('retire', resultLimit);
  router.use(prefix, (error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.type === 'encoding.unsupported' || error.type === 'request.size.invalid') return res.status(400).json({ error: 'invalid_request' });
    if (error.type === 'entity.too.large' || error.code === 'too_large') return res.status(413).json({ error: 'invalid_request' });
    if (error.code === 'journal-busy') return res.status(503).json({ error: 'journal_locked' });
    if (error instanceof OperationError) {
      const status = error.code === 'not_found' ? 404 : error.code === 'invalid_request' ? 400 : error.code === 'not_configured' ? 503 : 409;
      return res.status(status).json({ error: error.code, message: status === 503 || error instanceof WritesStopped ? error.message : error.code });
    }
    logger?.error('agreement_create_error', { code: 'server_error', path: req.route.path });
    res.status(500).json({ error: 'server_error' });
  });
  return router;
}
