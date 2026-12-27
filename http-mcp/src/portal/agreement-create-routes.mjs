import express from 'express';
import { canonicalize } from '@kynesyslabs/dacs';
import { OperationError } from '../operations.mjs';
import { WritesStopped, createStopOwner } from '../stop-guard.mjs';
import { ChallengeError, PURPOSES } from '../wallet/challenges.mjs';
import { RELAY_PHASES, RelayAccessError } from '../wallet/relay-access.mjs';
import { CREATE_JOURNAL_HEADER } from './agreement-create-delivery.mjs';
import { canonicalWithPreserved } from './agreement-create-lane.mjs';
import { signedGrantRefusal } from './signed-grant-refusal.mjs';

const BODY_LIMIT = 64 * 1024;
const fail = code => { throw new OperationError(code, code); };

/** Returns the canonical object (optionally keeping one object's round-tripping key order) or throws invalid_request. */
export function readCanonicalBody(req, members, preserve) {
  try {
    const body = JSON.parse(req.body.toString('utf8'));
    const keys = typeof members === 'function' ? members(body) : members;
    const encoded = preserve ? canonicalWithPreserved(body, preserve(body)) : canonicalize(body);
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === keys.length
      && keys.every(key => Object.hasOwn(body, key)) && Buffer.from(encoded).equals(req.body)) return body;
  } catch { /* Malformed JSON or a value outside the canonical domain. */ }
  fail('invalid_request');
}

/** Returns the handoff purchase or throws not_found if the linked buyer no longer owns it. */
export function authenticate(readOperation, accounts, id, token) {
  const operation = readOperation(id, token);
  if (!operation || operation.id !== id || accounts.walletOwner(operation.terms.buyer.wallet) !== operation.accountId) fail('not_found');
  return operation;
}

/**
 * Returns the standalone challenge, one-use claim and recovery-pass router. No request bytes or capabilities are logged.
 * With `signedAdmission`, the claim's relay capability carries the CREATE grant inside the claim transaction.
 */
export function createAgreementCreateRouter({ delivery, challenges, purchases, operations = null, accounts, relayAccess, starts, signedAdmission = null, stopGuard = null, logger = null, now = () => Date.now() }) {
  const router = express.Router(), prefix = '/portal/api/purchase/:id/agreement-create';
  const raw = express.raw({ type: () => true, limit: BODY_LIMIT, inflate: false });
  const authorizeStop = createStopOwner({ purchases, operations, accounts, now });
  const stopMiddleware = stopGuard ? stopGuard.middleware({ authorize: authorizeStop }) : (_req, _res, next) => next();
  const binding = (operation, start, retained) => ({ operation: operation.id, 'terms-hash': operation.termsHash,
    'agreement-hash': operation.state.protocol.planned.plan.agreementHash, start: start.id, delivery: retained.id,
    'request-hash': retained.requestHash, 'delivery-expires': String(Math.min(start.expiresAt, Date.parse(operation.expiresAt))) });
  function route(action, members, handler) {
    router.post(`${prefix}/${action}`, stopMiddleware, raw, (req, res) => {
      let operation = null;
      try {
        const body = readCanonicalBody(req, members);
        if (members.some(key => key !== 'history' && typeof body[key] !== 'string')) fail('invalid_request');
        req.body = body;
        const refusal = delivery.gate();
        // The purchase hold and a failed startup TP-1 binding answer their own codes; any other binding cause stays profile_not_admitted.
        if (refusal === 'writes_stopped') throw new WritesStopped('writes_stopped');
        if (['sdk_purchases_off', 'purchase_path_held'].includes(refusal) || refusal?.startsWith('tp1_')) fail(refusal);
        if (refusal) {
          const error = new OperationError('profile_not_admitted', 'profile_not_admitted'); error.cause = { code: refusal }; throw error;
        }
        operation = authenticate(purchases.portalOperation, accounts, req.params.id, body.token);
        const answer = handler(req, operation);
        const status = ['closed', 'expired'].includes(answer.delivery?.state) ? 409 : 200;
        res.status(status).json(answer);
      } catch (thrown) {
        const error = signedGrantRefusal(thrown);
        if (error.code === 'writes_stopped') {
          const ownerId = operation?.id ?? (typeof req.body?.token === 'string' ? authorizeStop(req, req.body.token) : null);
          if (ownerId) stopGuard?.commitObservation({ operationId: ownerId, route: `agreement-create/${action}`, cause: 'stopped' });
        }
        // not_configured: the passive purchase reader that authenticates the purchase is not in the installed client.
        const status = error.code === 'not_found' ? 404 : error.code === 'invalid_request' || error instanceof ChallengeError ? 400
          : error.code === 'not_configured' ? 503 : error instanceof RelayAccessError ? 403 : error instanceof OperationError ? 409 : 500;
        if (status === 500) logger?.error('agreement_create_error', { code: 'server_error', path: req.route.path });
        res.status(status).json({ error: status === 500 ? 'server_error' : error.code, message: status === 500 ? 'internal error' : error instanceof WritesStopped ? error.message : error.code,
          ...(error.code === 'profile_not_admitted' && /^[a-z0-9_]{1,64}$/.test(error.cause?.code) ? { cause: error.cause.code } : {}) });
      }
    });
  }
  function current(operation, id) {
    const start = starts.current(operation.id);
    if (!start || start.id !== id || starts.get(id)?.id !== id || start.operationId !== operation.id || start.expiresAt <= now() || start.accountId !== operation.accountId || start.wallet !== operation.terms.buyer.wallet
      || start.termsHash !== operation.termsHash) fail('start_not_live');
    return start;
  }
  route('challenge', ['token', 'start'], (req, operation) => {
    const start = current(operation, req.body.start), retained = delivery.forOperation(operation.id);
    if (!retained) fail('delivery_missing');
    delivery.checkChallenge(operation.id);
    const resume = stopGuard?.beginResume({ operationId: operation.id, route: 'agreement-create/challenge' });
    if (retained.state === 'issued') {
      if (!delivery.bindStart({ operationId: operation.id, start, beforeBind: () => stopGuard?.checkEffect({ operationId: operation.id, route: 'agreement-create/challenge', automatic: false }) })) fail('start_not_live');
    }
    const issued = challenges.issue({ purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: start.wallet, accountId: operation.accountId,
      binding: binding(operation, start, retained) });
    if (!['closed', 'expired'].includes(retained.state)) resume?.taken();
    return { challengeId: issued.challengeId, message: issued.message, expiresAt: issued.expiresAt, delivery: retained };
  });
  const mint = (operation, start) => relayAccess.mint({ operationId: operation.id, phases: RELAY_PHASES, expiresAt: start.expiresAt });
  // A refused grant rolls the claim back with its capability. A recovery pass mints a capability with no grant.
  const claimRelay = (operation, start) => {
    const relay = mint(operation, start);
    try { signedAdmission?.grantCreate({ operationId: operation.id, relay, issuer: 'claim' }); } catch (error) {
      // A stop that the grant meets answers as a stop, and its pause is saved.
      stopGuard?.checkEffect({ operationId: operation.id, route: 'agreement-create/claim' });
      throw error;
    }
    return relay;
  };
  // The page repeats the saved fee limit that its wallet will keep; nothing is used up when it differs.
  route('claim', ['token', 'challengeId', 'signature', 'feeCeilingOs'], (req, operation) => {
    const retained = delivery.forOperation(operation.id), start = starts.current(operation.id);
    if (retained && req.body.feeCeilingOs !== retained.feeCeilingOs) fail('fee_limit_changed');
    return delivery.claim({ operationId: operation.id, start,
      consume: () => challenges.verifyAndConsume({ challengeId: req.body.challengeId, signature: req.body.signature,
        purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, expectedBinding: { ...binding(operation, start, retained), account: operation.accountId, address: start.wallet }, consumedBy: operation.id,
        beforeConsume: () => {
          stopGuard?.checkEffect({ operationId: operation.id, route: 'agreement-create/claim', automatic: true });
        } }),
      mintRelay: () => claimRelay(operation, start) });
  });
  route('pass', ['token', 'start', 'hash', 'history'], (req, operation) => {
    const retained = delivery.admitJournal({ operationId: operation.id, presented: req.get(CREATE_JOURNAL_HEADER) });
    const start = current(operation, req.body.start);
    const pass = delivery.appendPass({ operationId: operation.id, start, hash: req.body.hash, history: req.body.history,
      beforeAppend: () => stopGuard?.checkEffect({ operationId: operation.id, route: 'agreement-create/pass', automatic: true }),
      mintRelay: () => { relayAccess.revokeOperation(operation.id); return mint(operation, start); } });
    return { delivery: { id: retained.id, state: retained.state }, pass: { seq: pass.seq, expiresAt: pass.expiresAt }, relayAccess: pass.relayAccess };
  });
  route('resume', ['token', 'start'], (req, operation) => {
    const start = current(operation, req.body.start);
    if (start.recovery !== true) fail('start_not_recovery');
    const retained = delivery.forOperation(operation.id);
    if (retained?.state !== 'claimed') fail('not_claimed');
    delivery.admitJournal({ operationId: operation.id, presented: req.get(CREATE_JOURNAL_HEADER) });
    stopGuard?.beginResume({ operationId: operation.id, route: 'agreement-create/resume' }).taken();
    return { resumed: true };
  });
  router.use(prefix, (error, _req, res, next) => error ? res.status(400).json({ error: 'invalid_request', message: 'invalid_request' }) : next());
  return router;
}
