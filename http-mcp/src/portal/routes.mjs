import { WALLET_EXTENSION_PROBE_PATH, createWalletExtensionProbeRouter } from './wallet-extension-probe.mjs';
import { autoAdvancePortalPage, autoAdvancePortalSource } from './auto-advance-assets.mjs';
import { showcaseProgress } from '../mcp/showcase-progress.mjs';
import { createPurchasePoll } from './purchase-poll.mjs';
import { createPurchaseStepLog } from '../util/purchase-step-log.mjs';
// Trusted signing portal. ChatGPT links out here because wallet extensions
// cannot be assumed inside the ChatGPT iframe. Pages are static; all state
// changes go through this JSON API, and every state change requires a wallet
// signature checked against server-held bindings, except one that only ends work.
import express from 'express';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PURPOSES, ChallengeError } from '../wallet/challenges.mjs';
import { normalizeDemosAddress, WalletFormatError } from '../wallet/demos-signature.mjs';
import { canonicalize, createCoordinateStore, SellerRefusedError, SellerUnavailableError } from '@kynesyslabs/dacs-client';
import { OperationError } from '../operations.mjs';
import { closingEvidence, closingPurchase, purchaseReadAccess } from '../sdk/switch-on.mjs';
import { AccountError } from '../accounts.mjs';
import { OutboundError } from '../util/http.mjs';
import { allowlistedCause, sellerRefusalCode } from '../util/allowlisted-cause.mjs';
import { RELAY_PHASES, RelayAccessError, handoffExpiry } from '../wallet/relay-access.mjs';
import { paymentWindowEnd } from '../wallet/signed-relay-admission.mjs';
import { savedEvidenceView, savedField, savedStateView } from './saved-state-view.mjs';
import { handoffRefusal } from './handoff-refusal.mjs';
import { displayText } from '../util/display-text.mjs';
import { SCOPE_DESCRIPTIONS, RESOURCE_SCOPES } from '../auth/scopes.mjs';
import { transaction } from '../store/database.mjs';
import { createStopStateRouter } from './stop-state.mjs';
import { WritesStopped, createStopOwner } from '../stop-guard.mjs';
import { cutText } from '../util/text.mjs';
import { createRateLimiter } from '../util/rate-limit.mjs';
import { createWalletRpcRouter } from './wallet-rpc.mjs';
import { createProbeChainReader } from '../sdk/chain-reader.mjs';
import { paymentAccessRefused, signedGrantRefusal } from './signed-grant-refusal.mjs';
import { assertAgreementMode, assertPurchasePathOpen, purchasePathHeld } from '../sdk/purchase-hold.mjs';
import { createApprovalWithdrawal } from '../sdk/approval-withdrawal.mjs';
import { createHandoutMarks } from '../wallet/payment-handout-mark.mjs';
import { CLOSED_PURCHASE_STATUSES } from './agreement-create-delivery.mjs';
import { createPaymentNotSent } from '../sdk/payment-not-sent.mjs';
import { createRecoveryRows } from '../sdk/purchase-recovery.mjs';
import { CHAIN_UNPROVEN_TEXT, NODE_CHANGED_TEXT, RECORDED_PAYMENT_UNKNOWN_TEXT, WITHDRAWN_SIGNED_CREATE_TEXT, WITHDRAWN_UNKNOWN_TEXT, canReleaseRetired, deliveryOpenText, earlierVersionText, outcomeUnknownText, paymentOutcomeUnknownText, paymentStatusText, purchaseEndedText, purchaseRefusalText, recordedOrderEndedText, recordedOrderHeldText, suspendedPurchaseText, walletReleaseText, withdrawnFetchedText, withdrawnUnfetchedText } from '../sdk/purchase-refusals.mjs';
import { hasEnded, hasRunOut, paymentRefused, sellerReview, walletHolder } from '../sdk/unsent-agreement.mjs';
import { createStartIntents } from './start-intent.mjs';
import { AGREEMENT_SIGNATURE_UNKNOWN, agreementProgress, isSellerRefusal, sessionError } from './start-disposition.mjs';
import { intentHookedAssets, validateIntentAssets } from './intent-hooks.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(here, '..', '..', 'public', 'portal');
const INTENT_PUBLIC_DIR = join(here, '..', '..', 'public', 'portal-intent');
const PAGE = readFileSync(join(PUBLIC_DIR, 'index.html'), 'utf8');
// Read-only explainer pages, kept outside PUBLIC_DIR so /portal/assets never serves them.
// Misses fall through to the app's JSON 404 rather than Express's error page.
const SHOWCASE_DIR = join(here, '..', '..', 'public', 'showcase');

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

function securityHeaders(_req, res, next) {
  res.set({
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
    'cross-origin-opener-policy': 'same-origin',
  });
  next();
}

// The saved purchase members a portal answer repeats (see saved-state-view.mjs).
const TERMS_MEMBERS = ['profile', 'operation', 'network', 'rail', 'domain', 'buyer', 'seller', 'listing', 'price', 'preparedAt', 'approvalExpiresAt', 'protocol',
  'deadline', 'deadlineSecAfterCommit', 'acceptanceModel'];
const EVIDENCE_MEMBERS = ['listingMode', 'directoryMode', 'paymentMode', 'simulated', 'reportedTxHash', 'networkIdentity', 'commitment', 'receipt', 'next', 'actionable', 'protocol'];
// The client's payment start rule reserves seven minutes before the first approval expiry.
const PAYMENT_START_MIN_LEFT_MS = 7 * 60 * 1000;
function approvalPaymentEnd({ terms, expiresAt, state }) {
  const ends = [handoffExpiry(terms.approvalExpiresAt), handoffExpiry(expiresAt)];
  if (terms.protocol?.sellerTransport?.delegation) {
    ends.push(state?.protocol?.sessionBegin?.scope?.expiresAt, state?.protocol?.sessionDelegation?.payload?.expiresAt);
  }
  return ends.every(Number.isSafeInteger) ? Math.min(...ends) - PAYMENT_START_MIN_LEFT_MS : NaN;
}

// The end that the relay uses for a payment, or NaN when it cannot be read.
function relayPaymentEnd(operation) {
  try {
    return paymentWindowEnd({
      handoff_expires_at: operation.handoffExpiresAt, expires_at: operation.expiresAt, state: JSON.stringify(operation.state),
    });
  } catch { return NaN; }
}

export function paymentTimeView(operation, status) {
  if (status !== 'awaiting_approval' && status !== 'approved') return {};
  const agreement = operation.state?.protocol?.agreement;
  const deadline = agreement?.artifact?.terms?.deadline;
  if (agreement != null && !Number.isSafeInteger(deadline)) return {};
  const end = Math.min(relayPaymentEnd(operation), approvalPaymentEnd(operation), deadline ?? Infinity);
  return end > 0 ? { paymentPossibleUntil: end } : {};
}

function termsView(operation, status) {
  return { ...savedStateView(operation.terms, TERMS_MEMBERS), ...paymentTimeView(operation, status) };
}

// Purchase routes whose handler reads the purchase through the passive reader before any purchase action.
const PASSIVE_FIRST_ROUTES = ['protocol/recheck', 'wallet-check', 'intent/start', 'intent/begin', 'intent/delegation', 'intent/presentation', 'intent/context', 'intent/sign'].map((route) => `/portal/api/purchase/:id/${route}`);
// Purchase effect routes guarded before body parsing and authentication while writes are stopped.
const GUARDED_EFFECT_ROUTES = ['challenge', 'approve', 'handoff', 'native-payment/lane',
  'agreement/identity', 'agreement/plan', 'agreement/sign',
  'completion/request', 'completion/countersign', 'protocol/recheck'].map((route) => `/portal/api/purchase/:id/${route}`);
const PURCHASE_PREFIX = '/portal/api/purchase/:id/';
const READBACK_ROUTES = new Set(['view', 'report', 'auto/recheck', 'protocol/recheck', 'native-payment/readback']);
const standaloneHash = body => body?.walletError ? undefined : body?.txHash;
const asksToResume = body => body?.resume !== undefined || body?.resumeSuspensionId !== undefined;
const GUARDED_START_ROUTES = ['intent/start', 'intent/begin', 'intent/delegation', 'intent/presentation', 'intent/context', 'intent/sign'].map((route) => `/portal/api/purchase/:id/${route}`);
const REPORTABLE_STATUSES = new Set(['payment_handoff', 'payment_uncertain', 'broadcast_reported']);
const SDK_STOP_CODES = new Set(['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']);
// Refusals before a wallet report is recorded include session and journal binding checks.
const REPORT_NOT_RECORDED = /^(?:sdk_purchases_off|profile_not_admitted|buyer_journal_tie_refused|tp1_[a-z0-9_]{1,59})$/;

function errorStatus(error) {
  if (error instanceof OutboundError || error instanceof SellerUnavailableError) return 503;
  if (error instanceof ChallengeError || error instanceof WalletFormatError) return 400;
  if (error instanceof AccountError || isSellerRefusal(error)) return 409;
  if (error instanceof RelayAccessError) return error.httpStatus;
  // 202: a plan step still running past the page's wait (plan_in_progress).
  if (error instanceof OperationError) return error.code === 'not_found' ? 404 : error.code === 'not_configured' ? 503 : error.code === 'invalid_report' ? 400 : error.httpStatus === 202 ? 202 : 409;
  return 500;
}

const AGREEMENT_CONTEXT_DISP = /^the operator Agreement context is (absent|rejected|indeterminate) \([\s\S]*\); no Agreement was planned or signed$/;
const AGREEMENT_CONTEXT_VET_REFS = 'the derived Agreement does not carry the bound context Vet refs; no Agreement was planned or signed';
function planContextHeldError(error) {
  if (isSellerRefusal(error) || !(error instanceof OperationError) || error.code !== 'agreement_context_held') return error;
  const match = AGREEMENT_CONTEXT_DISP.exec(error.message ?? '');
  const message = match
    ? `The Agreement context is ${match[1]}; no Agreement was planned or signed.`
    : error.message === AGREEMENT_CONTEXT_VET_REFS
      ? AGREEMENT_CONTEXT_VET_REFS
      : 'The Agreement context is not ready or could not be used; no Agreement was planned or signed.';
  return new OperationError('agreement_context_held', message);
}

// The error body's code, message and cause. Seller errors carry no seller text: only the plugin's message and the cause code.
function errorBody(error, status) {
  // A saved refusal that the client throws can also stand for an answer the seller left open, so its sentence does not call it final.
  if (isSellerRefusal(error)) return { error: 'seller_refused', message: error instanceof SellerRefusedError ? 'the seller refused this request' : 'the seller did not accept this request', ...(sellerRefusalCode(error) ? { cause: error.code } : {}) };
  if (error instanceof SellerUnavailableError) return { error: 'seller_unavailable', message: 'the seller did not answer', cause: error.causeCode };
  const cause = error?.code === 'profile_not_admitted' ? allowlistedCause(error) : undefined;
  return { error: error instanceof OutboundError ? 'upstream_unavailable' : error.code ?? 'server_error', message: status === 500 ? 'internal error' : (error instanceof OperationError && purchaseRefusalText(error.code)) || error.message, ...(cause ? { cause } : {}) };
}

// A wallet link has three secrets of one server key, each with a label of its own, so none can stand for another: the token
// in the link, the separate code that the MCP result shows beside it, and the cookie of the browser that gave that code.
const linkMac = (secret, label, accountId, expires, nonce) => createHmac('sha256', secret).update(`${label}:${accountId}:${expires}:${nonce}`).digest();
export function linkToken(secret, accountId, expires, nonce) {
  return linkMac(secret, 'dacs-wallet-link', accountId, expires, nonce).toString('base64url');
}
/** The code a person types into the link page: 128 bits as 32 hex characters, never part of the link. */
export function linkProofCode(secret, accountId, expires, nonce) {
  return linkMac(secret, 'wallet-link-browser-proof-v1', accountId, expires, nonce).toString('hex', 0, 16);
}
const LINK_COOKIE = 'dacs-wallet-link';
const linkSession = (secret, accountId, expires, nonce) => linkMac(secret, 'wallet-link-session-v1', accountId, expires, nonce).toString('base64url');
function sameSecret(expected, given) {
  return typeof given === 'string' && Buffer.byteLength(given) === Buffer.byteLength(expected) && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

// timeline: the app's shared purchase step log (src/util/purchase-step-log.mjs).
// relayAccess: the native wallet relay's capabilities (src/wallet/relay-access.mjs); with it, an answer that hands the
// wallet a payment payload also carries a relay capability for that purchase.
// signedAdmission and signedTransport: the signed relay admission and its registered transport, both or neither; with
// them that capability also carries the purchase's payment grant, and the wallet router admits the signed phases.
// startIntents: the Start store (src/portal/start-intent.mjs), present only with DACS_INTENT_APPROVAL on; the app
// passes the one its Agreement CREATE routes share.
// startupRefusal(operationId, token): with SDK purchases on, the failed startup binding's error for a purchase its
// handoff token authenticates, else null. The routes that read the purchase through the passive reader before any
// action (recheck and the Start routes) answer it first.
// endPurchase({ accountId, operationId, why }): with SDK purchases on, ends a purchase whose request no wallet fetched and
// frees its wallet. Without it the decline route is not mounted and a page that ran out only shows its status.
// shownPurchase({ accountId, operationId, status }): with SDK purchases on, how a purchase read as `status` is shown.
// signedLane({ operationId, kind }): with SDK purchases on, the signed relay's own reader, 'signed', 'unsigned' or 'unknown'.
// journal: the client's wallet journal, which createDelivery reads before the client is asked about a fetched CREATE request.
// requestAccount(req, res): the existing account the request's own sign-in or bearer names, or null; it rejects for a failed or
// a second one. The link routes and, with `operations` (the operation store) and `accounts`, the native wallet relay ask it.
export function createPortalRouter({ config, db, authServer, accounts, challenges, purchases, identityActions, sellerIdentities, linkSecret, logger, authenticateProbeBearer, requestAccount = null, operations = null, chain, fetchImpl = globalThis.fetch, now = () => Date.now(), offlineAgreementBroker = null, timeline = createPurchaseStepLog({ logger }), relayAccess = null, createDelivery = null, journal = null,
  nativeTransportFor = null, nativeProfile = null, signedAdmission = null, signedTransport = null, busyWaitMs,
  stopped = null, stopSync = null, stopGuard = null, purchaseReportRecorder = null, restartCheck = null,
  startIntents = config.intentApproval === 'on' ? createStartIntents({ purchases, accounts, chain, now }) : null, startupRefusal = null, bindingState = null, agreementHold = null, endPurchase = null, shownPurchase = null, signedLane = null }) {
  const router = express.Router();
  const purchasePoll=createPurchasePoll({ now }),signTimes=new Map();
  router.drainPurchasePolls=(options)=>purchasePoll.drain(options);
  router.purchaseInProgress=purchasePoll.busy;
  router.use(securityHeaders);
  router.use(createStopStateRouter({ config, stopped, logger, limiter: createRateLimiter({ limit: 600, windowMs: 60_000, now }) }));
  const probeChain = config.walletExtensionProbe && config.authMode === 'builtin' && config.chain
    ? createProbeChainReader({ ...config.chain, fetchImpl, chain })
    : chain;
  router.use(WALLET_EXTENSION_PROBE_PATH, createWalletExtensionProbeRouter({ config, authServer, accounts, authenticateBearer: authenticateProbeBearer, chain: probeChain, logger }));
  // The two switches each rewrite portal.js for purchase pages; they are refused together (config.mjs).
  if (config.intentApproval === 'on' && config.portalAutoAdvance === 'on') throw new TypeError('DACS_INTENT_APPROVAL=on and DACS_PORTAL_AUTO_ADVANCE=on cannot be enabled together; turn one of them off');
  const autoPage=config.portalAutoAdvance==='on'?autoAdvancePortalPage(PAGE):PAGE;
  if(config.portalAutoAdvance==='on'){
    const autoSource=autoAdvancePortalSource(readFileSync(join(PUBLIC_DIR,'portal.js'),'utf8'));
    // The controller lives outside PUBLIC_DIR, so with the switch off the
    // asset routes are exactly main's.
    const controller=readFileSync(join(here,'purchase-auto-advance.mjs'),'utf8');
    router.get('/portal/assets/auto-portal.js',(_req,res)=>res.type('js').send(autoSource));
    router.get('/portal/assets/purchase-auto-advance.mjs',(_req,res)=>res.type('js').send(controller));
  }
  // DACS_INTENT_APPROVAL (default off). Off: nothing is added. On: the Start
  // modules, and portal.js / approval.mjs / the embedded-wallet bridge with their hooks inserted at
  // startup (src/portal/intent-hooks.mjs; refuses to start on any mismatch).
  validateIntentAssets(PUBLIC_DIR); // zero legacy markers in either mode
  if (startIntents) {
    router.use('/portal/assets/intent', express.static(INTENT_PUBLIC_DIR, { index: false, fallthrough: false, maxAge: 0 }));
    router.use('/portal/assets', intentHookedAssets(PUBLIC_DIR));
  }
  router.use('/portal/assets', express.static(PUBLIC_DIR, { index: false, fallthrough: false, maxAge: 0 }));
  if (config.showcaseWalkthrough === 'on') router.use('/portal/showcase', express.static(SHOWCASE_DIR, { index: 'index.html', fallthrough: true, maxAge: 0 }));
  // Embedded wallet profile + simulated-loopback-only SDK RPC relay.
  router.use(createWalletRpcRouter({ config, fetchImpl, logger, offlineAgreementBroker,
    nativeTransportFor, relayAccess, nativeProfile, requestAccount, operations, accounts, signedAdmission, signedTransport, stoppedNow: stopSync, busyWaitMs, now }));
  if (offlineAgreementBroker) router.use(offlineAgreementBroker.router);

  // The report view marks every shell, including the auto-advance purchase shell.
  const reportShell = (html) => (config.showcaseReportView === true ? html.replace('<body>', '<body data-showcase-report-view="1">') : html);
  const shellPage = reportShell(PAGE), purchasePage = reportShell(autoPage);
  const page = (req, res) => res.type('html').send(req.path.startsWith('/portal/purchase/')?purchasePage:shellPage);
  router.get(['/portal/authorize/:uid', '/portal/link', '/portal/purchase/:id', '/portal/identity/:id'], page);

  const json = express.json({ limit: '64kb' });
  // Bind the client's error check to the authenticated purchase that entered this action.
  const clientFor = (before) => async (id, token, call) => {
    try { return await call(); } catch (error) {
      throw sessionError(error, () => id && !(error.code === 'purchase_path_held' && purchasePathHeld()) && !stopGuard?.stoppedNow() ? operations?.getByHandoff(id, token) : null, before);
    }
  };
  // The purchase a page action names, for its timeline record. Without a passive purchase reader (SDK purchases
  // off) the read refuses not_configured: nothing is recorded, and the route's own call gives the answer.
  const actionPurchase = (req) => {
    try {
      return purchases.portalOperation(req.params.id, req.body?.token);
    } catch (error) {
      if (error?.code === 'not_configured') return null;
      throw error;
    }
  };
  // The client has authenticated the row. Only a live link may act on it.
  const readbackOnly = operation => operation && purchaseReadAccess(operation, now) === 'readback';
  const checkAccess = (operation, route, body) => {
    const access = operation && purchaseReadAccess(operation, now);
    if ((operation && operations && !access) || (access === 'readback' && (!READBACK_ROUTES.has(route) || asksToResume(body)))) {
      throw new OperationError('not_found', 'operation not found');
    }
    return access;
  };
  // The faults that a request was answered with, or that were logged when their check was collected.
  const toldFaults = new WeakSet();
  const logFault = (req, fault, status = errorStatus(fault)) => {
    if (status === 500) logger.error('portal_error', { path: req.route.path, message: 'portal_internal_error' });
  };
  const api = (handler, { read = false, beforeRead } = {}) => async (req, res) => {
    let operation;
    try {
      const path = req.route.path;
      const route = req.params.id && path.startsWith(PURCHASE_PREFIX) ? path.slice(PURCHASE_PREFIX.length) : null;
      if (route && beforeRead && readbackOnly(operations?.getByHandoff(req.params.id, req.body?.token))) {
        throw new OperationError('not_found', 'operation not found');
      }
      beforeRead?.(req);
      const found = route ? actionPurchase(req) : null;
      checkAccess(found, route, req.body);
      operation = found;
      // A refused read must leave no purchase or job details in the timeline.
      const received = operation && { purchaseId: operation.id, jobId: operation.terms.protocol?.jobId ?? null, timestampMs: now(),
        step: 'page-action-received', phase: 'complete', durationMs: 0, action: route };
      if (received && !read) timeline.record(received);
      const result = await handler(req, res, clientFor(operation));
      if (received && read) timeline.record(received);
      if(route) {
        for(const [field,kind] of [['signature','wallet-message'],['agreementSignature','Agreement'],['anchorSignature','anchor-authorization'],['bundleSignature','completed-bundle']]) {
          if(typeof req.body?.[field]==='string') {
            const started=signTimes.get(`${req.params.id}:${kind}`);signTimes.delete(`${req.params.id}:${kind}`);
            timeline.record({purchaseId:req.params.id,timestampMs:now(),step:'sign',phase:'received',artifactKind:kind,...(started===undefined?{}:{durationMs:Math.max(0,now()-started)}),action:route});
          }
        }
        // The intent routes (switch on only) start the same sign timers.
        const kind=result.signRequest?.kind==='agreement'||(result.agreement??result.start?.resume?.agreement)?.draft?'Agreement':result.signRequest?.kind==='completed-bundle'?'completed-bundle':result.signRequest||result.identity?.message||route==='challenge'?'wallet-message':null;
        if(kind) {
          if(signTimes.size>=256)signTimes.delete(signTimes.keys().next().value);
          signTimes.set(`${req.params.id}:${kind}`,now());
        }
      }
      res.json(result);
    } catch (error) {
      const status = errorStatus(error);
      logFault(req, error, status);
      if (error instanceof Error) toldFaults.add(error);
      if (read) {
        try {
          const final = collectFinal(req);
          if (final) return res.json(final);
        } catch (fault) { logFault(req, fault); /* An unreadable or changed purchase stays closed. */ }
      }
      // A click whose client call met the stop saves the pause, like a Start. A seller's refusal with such a code, just answered or saved, is no stop of this server.
      if (req.clicked && SDK_STOP_CODES.has(error?.code) && !isSellerRefusal(error)) stopGuard.commitObservation({ ...req.clicked, cause: error.code });
      const body = errorBody(error, status);
      body.message = savedField(body.message);
      res.status(status).json({ ...body, ...(error.details ? { details: savedField(error.details) } : {}),
        ...(error.buyerFunding ? { buyerFunding: savedField(error.buyerFunding) } : {}) });
    }
  };
  const address = (value) => normalizeDemosAddress(value);
  // A hash that came with a wallet error can name another payment of that wallet, so only one that was reported alone is this payment's.
  const latestRecordedHash = db.prepare('SELECT tx_hash FROM purchase_wallet_reports WHERE operation_id = ? AND tx_hash IS NOT NULL AND wallet_error IS NULL ORDER BY seq DESC LIMIT 1');
  const formatError = (error) => {
    const status = errorStatus(error), body = errorBody(error, status);
    body.message = savedField(body.message);
    return { status, body };
  };
  const stopMiddleware = stopGuard ? stopGuard.middleware({ formatError, authorize: createStopOwner({ purchases, operations, accounts, now }) }) : (_req, _res, next) => next();
  if (stopGuard) router.post(GUARDED_EFFECT_ROUTES, stopMiddleware);
  if (stopGuard && startIntents) router.post(GUARDED_START_ROUTES, stopMiddleware);
  // A signature answers an earlier click. Only a fresh click can resume a saved pause.
  const checkSignature = (req, route) => {
    const purchase = actionPurchase(req);
    if (!purchase) return;
    const step = { operationId: purchase.id, route, automatic: true };
    stopGuard?.afterAuthorization(step);
    if (purchase.state?.protocol?.sellerSuspension) throw new OperationError('seller_suspended', 'The seller steps are paused. Check the saved purchase.');
    if (stopGuard) req.clicked = step;
  };
  const resumeExplicit = (req, route) => {
    if (!stopGuard) return null;
    const operation = actionPurchase(req);
    if (!operation) return null;
    const clicked = { operationId: operation.id, route }, resume = stopGuard.beginResume(clicked);
    req.clicked = clicked;
    return resume;
  };
  async function observeSdkSuspension(operationId, tok, route, work) {
    let earlier = null;
    try { earlier = purchases.portalOperation(operationId, tok)?.state?.protocol?.sellerSuspension?.id ?? null; } catch { /* The call itself answers for it. */ }
    // A suspension that only names the stop code of the seller's refusal just met is no pause of this server.
    // One that this call saved is a new stop and renews a pause; one that was saved before is only seen again.
    const inspect = (refusedCode = null) => {
      if (!stopGuard) return;
      try {
        const current = purchases.portalOperation(operationId, tok);
        const s = current?.state?.protocol?.sellerSuspension, cause = s?.cause ?? 'seller_stopped';
        if (!s || typeof s.id !== 'string' || cause === refusedCode) return;
        const observed = { operationId: current.id, cause, route };
        if (s.id === earlier) stopGuard.noteObserved(observed);
        else stopGuard.commitObservation(observed);
      } catch (error) {
        if (error?.code !== 'not_configured' && error?.code !== 'not_found') stopGuard.commitObservation({ operationId, route, cause: 'observation_failed' });
      }
    };
    try {
      const result = await work();
      inspect();
      return result;
    } catch (error) {
      if (!SDK_STOP_CODES.has(error?.code)) inspect();
      else if (isSellerRefusal(error)) inspect(error.code);
      else stopGuard?.commitObservation({ operationId, route, cause: error.code });
      throw error;
    }
  }
  if (startupRefusal) {
    router.post(PASSIVE_FIRST_ROUTES, json, (req, res, next) => {
      const refusal = startupRefusal(req.params.id, req.body?.token);
      if (!refusal) return next();
      return res.status(errorStatus(refusal)).json(errorBody(refusal, errorStatus(refusal)));
    });
  }

  const readApi = handler => api(handler, { read: true });

  // ---- OAuth interaction: wallet login + consent for ChatGPT ----
  // These live under /portal/authorize/:uid because oidc-provider scopes the
  // _interaction cookie to exactly that path.
  async function interaction(req, res) {
    const details = await authServer.provider.interactionDetails(req, res);
    if (details.uid !== req.params.uid) throw new OperationError('not_found', 'interaction mismatch');
    logger.debug('oauth_interaction', { prompt: details.prompt.name, reasons: details.prompt.reasons, missing: JSON.stringify(details.prompt.details) });
    const requested = String(details.params.scope ?? '').split(' ').filter(Boolean);
    const resourceScopes = requested.filter((s) => RESOURCE_SCOPES.includes(s));
    const client = await authServer.provider.Client.find(details.params.client_id);
    // A native client declares its own type and name at open registration, and
    // DACS_ALLOW_LOOPBACK_REDIRECTS=1 lets a registered (DCR) native client return to
    // any port of its registered loopback callback; metadata-document clients match exactly.
    return { details, requested, resourceScopes, clientName: client?.clientName ?? details.params.client_id, selfDeclared: config.allowLoopbackRedirects && client?.applicationType === 'native' };
  }
  const loginBinding = (uid, details, resourceScopes) => ({
    interaction: uid,
    client: String(details.params.client_id),
    resource: config.mcpUrl,
    scopes: resourceScopes.join(' ') || '(none)',
  });

  if (authServer) {
    router.post('/portal/authorize/:uid/api/view', json, api(async (req, res) => {
      const { details, requested, resourceScopes, clientName, selfDeclared } = await interaction(req, res);
      return {
        prompt: details.prompt.name,
        clientName: displayText(clientName),
        ...(selfDeclared ? { clientNote: 'Unverified local app: it registered itself and chose this name. Continue only if you started this sign-in from that app.' } : {}),
        redirectOrigin: new URL(details.params.redirect_uri).origin,
        resource: config.mcpUrl,
        scopes: requested.map((s) => ({ scope: displayText(s), description: SCOPE_DESCRIPTIONS[s] ?? (s === 'openid' ? 'Confirm your account identity' : s === 'offline_access' ? 'Stay linked without signing in again' : displayText(s)) })),
        resourceScopes,
      };
    }));
    router.post('/portal/authorize/:uid/api/challenge', json, api(async (req, res) => {
      const { details, resourceScopes } = await interaction(req, res);
      return challenges.issue({ purpose: PURPOSES.LOGIN, address: address(req.body?.address), binding: loginBinding(req.params.uid, details, resourceScopes) });
    }));
    router.post('/portal/authorize/:uid/api/complete', json, api(async (req, res) => {
      const { details, requested, resourceScopes } = await interaction(req, res);
      const consumed = challenges.verifyAndConsume({
        challengeId: String(req.body?.challengeId ?? ''),
        purpose: PURPOSES.LOGIN,
        expectedBinding: loginBinding(req.params.uid, details, resourceScopes),
        signature: String(req.body?.signature ?? ''),
        consumedBy: `interaction:${req.params.uid}`,
      });
      const account = accounts.loginWithWallet({ address: consumed.address, challengeId: consumed.challengeId });
      const { provider } = authServer;
      // An expired or missing earlier grant falls back to a fresh one.
      const existingGrant = details.grantId ? await provider.Grant.find(details.grantId) : undefined;
      const grant = existingGrant ?? new provider.Grant({ accountId: account.id, clientId: details.params.client_id });
      if (grant.accountId !== account.id) throw new OperationError('invalid_state', 'grant belongs to another account');
      const oidc = requested.filter((s) => s === 'openid' || s === 'offline_access' || RESOURCE_SCOPES.includes(s));
      if (oidc.length) grant.addOIDCScope(oidc.join(' '));
      if (resourceScopes.length) grant.addResourceScope(config.mcpUrl, resourceScopes.join(' '));
      const grantId = await grant.save();
      const redirectTo = await provider.interactionResult(req, res, { login: { accountId: account.id }, consent: { grantId } }, { mergeWithLastSubmission: false });
      logger.info('account_linked', { account: account.id, client: details.params.client_id });
      return { redirectTo };
    }));
  }

  // ---- add a wallet to an existing account ----
  // The link alone authorizes nothing: `view` also takes the separate code of the MCP result and gives the browser the link
  // cookie for it, and the other two routes take that cookie only. A sign-in or bearer sent along must be of the link's own
  // account. Every failure is this one answer, with no cookie, account context, challenge or used nonce.
  const linkRefused = () => new OperationError('not_found', 'wallet link is invalid or expired');
  const linkCookie = (req) => (req.headers.cookie ?? '').split(';').map((pair) => pair.trim()).find((pair) => pair.startsWith(`${LINK_COOKIE}=`))?.slice(LINK_COOKIE.length + 1);
  // Resolves to a synchronous check of the link in the request's body, to run in the same tick as what the link allows.
  const linkCheck = async (req, res) => {
    let account;
    try { account = await requestAccount(req, res); } catch { throw linkRefused(); }
    return () => {
      const { accountId, token, nonce, proofCode } = req.body ?? {}, expires = Number(req.body?.expires);
      if (typeof accountId !== 'string' || typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(nonce) || !Number.isSafeInteger(expires)
        || !sameSecret(linkToken(linkSecret, accountId, expires, nonce), token) || !accounts.getAccount(accountId)) throw linkRefused();
      if (account !== null && account !== accountId) throw linkRefused();
      const session = linkSession(linkSecret, accountId, expires, nonce);
      return { accountId, expires, nonce, session, used: Boolean(usedLink.get(nonce)), live: expires >= now(),
        code: proofCode === undefined ? null : sameSecret(linkProofCode(linkSecret, accountId, expires, nonce), proofCode), cookie: sameSecret(session, linkCookie(req)) };
    };
  };
  const openLink = (check) => {
    const link = check();
    if (!link.cookie || !link.live || link.used) throw linkRefused();
    return link;
  };
  const usedLink = db.prepare('SELECT nonce FROM used_link_nonces WHERE nonce = ?');
  const useLink = db.prepare('INSERT INTO used_link_nonces (nonce, account_id, used_at) VALUES (?, ?, ?)');
  // Recognisable context in the wallet prompt, not just an opaque account id.
  const walletContext = (accountId) => {
    const wallets = accounts.listWallets(accountId);
    return wallets.length ? `${wallets.length} linked, first ${wallets[0].address.slice(0, 10)}…${wallets[0].address.slice(-6)}` : 'none linked yet';
  };
  // The link's state for rendering; it consumes and extends nothing. A code, when given, decides alone. Account context is only
  // returned for a link that is still usable, and only that answer to a code sets the cookie.
  router.post('/portal/api/link/view', json, api(async (req, res) => {
    const { accountId, expires, session, used, live, code, cookie } = (await linkCheck(req, res))();
    if (!(code ?? (cookie && live))) throw linkRefused();
    if (used) return { state: 'used' };
    const expiresAt = new Date(expires).toISOString();
    if (!live) return { state: 'expired', expiresAt };
    if (code) {
      res.append('set-cookie', `${LINK_COOKIE}=${session}; Max-Age=${Math.floor((expires - now()) / 1000)}; Path=/portal/api/link; HttpOnly; SameSite=Strict${config.publicOrigin.startsWith('https:') ? '; Secure' : ''}`);
    }
    return { state: 'valid', accountId, expiresAt, accountWallets: walletContext(accountId) };
  }));
  router.post('/portal/api/link/challenge', json, api(async (req, res) => {
    const { accountId, expires, nonce } = openLink(await linkCheck(req, res));
    return challenges.issue({ purpose: PURPOSES.LINK_WALLET, address: address(req.body?.address), accountId, binding: { 'link-expires': String(expires), 'link-nonce': nonce, 'account-wallets': walletContext(accountId) } });
  }));
  router.post('/portal/api/link/complete', json, api(async (req, res) => {
    const { accountId, expires, nonce } = openLink(await linkCheck(req, res));
    // Challenge consumption, link-nonce use and the link itself commit together.
    return transaction(db, () => {
      const consumed = challenges.verifyAndConsume({
        challengeId: String(req.body?.challengeId ?? ''),
        purpose: PURPOSES.LINK_WALLET,
        expectedBinding: { account: accountId, 'link-expires': String(expires), 'link-nonce': nonce },
        signature: String(req.body?.signature ?? ''),
        consumedBy: `link:${accountId}`,
      });
      useLink.run(nonce, accountId, new Date(now()).toISOString());
      return { ...accounts.linkWallet({ accountId, address: consumed.address, challengeId: consumed.challengeId }), address: consumed.address };
    });
  }));

  // ---- buyer purchase approval ----
  // Read from the displayed protocol view: a notSaved view is one
  // check's own unsaved copy and asks the buyer for nothing, so it is read again.
  const requiresSignature=(operation,progress)=>{
    const shown=purchases.portalEvidence(operation).protocol;
    return !shown?.notSaved&&(operation.status==='agreement_pending'?(shown?.stage==='identity'||progress.agreementSigningRevision!==undefined):shown?.stage==='awaiting-countersignature'?!operation.state.protocol.bundle?.buyerSignature:['awaiting_approval','approved'].includes(operation.status));
  };
  const deliveryView = operationId => {
    const retained = createDelivery?.forOperation(operationId);
    if (!retained) return null;
    const out = savedStateView(retained, ['id', 'state', 'feeCeilingOs', 'retirement']);
    if (typeof createDelivery.unsignedRequest === 'function') {
      try { out.canProveUnused = Boolean(createDelivery.unsignedRequest(operationId)); } catch { out.canProveUnused = false; }
    }
    if (out.state === 'claimed' && (out.canProveUnused || out.retirement === 'retired')) out.canReleaseRetired = canReleaseRetired;
    return out;
  };
  const historyOf = operation => operations?.history && (() => operations.history(operation.id));
  const shownAs = ({ accountId, id: operationId }, status) => shownPurchase?.({ accountId, operationId, status }) ?? { status };
  // Whether the purchase is over and nothing about it is open. One whose outcome is unknown keeps its pause.
  const isEnded = operation => hasEnded(operation) && !shownAs(operation, operation.status).outcomeUnknown;
  const withNext = (evidence, next) => (evidence.protocol ? { ...evidence, protocol: { ...evidence.protocol, next } } : evidence);
  // An unreadable history leaves the wallet held for display. Only a saved result can show its release.
  const walletHold = operation => {
    try { return walletHolder({ ops: operations, accountId: operation.accountId, wallet: operation.terms.buyer.wallet }) === operation.id; }
    catch { return 'unreadable'; }
  };
  // The purchase as the Start routes answer it: its own saved members under the shown status, with no passive result reader asked.
  const answerView = (operation, extra = {}, sellerIdentity = sellerIdentities?.cached(operation.terms.seller.claim), { status } = shownAs(operation, operation.status)) => ({
    id: operation.id,
    status,
    terms: termsView(operation, status),
    termsHash: operation.termsHash,
    delivery: deliveryView(operation.id),
    expiresAt: operation.expiresAt,
    ...(config.sellerIdentities === 'on' ? { sellerName: savedField(operation.state?.sellerDisplayName), ...(sellerIdentity ? { sellerIdentity: savedField(sellerIdentity) } : {}) } : {}),
    ...extra,
  });
  const purchaseView = (operation, extra = {}, sellerIdentity = sellerIdentities?.cached(operation.terms.seller.claim), read = operation.status, shown = shownAs(operation, read), { status, outcomeUnknown, paymentUnknown, deliveryOpen, earlierVersion, nodeChanged, suspendedProof } = shown,
    answer = answerView(operation, {}, sellerIdentity, shown), held = purchasePathHeld(),
    recoveryHeld = isRecoveryHeld(operation), linkChanged = isLinkChanged(operation),
    deliveryReadback = shown.linkReadbackOnly && status === 'settled_verified',
    paused = Boolean(stopGuard?.isSuspended(operation.id) || (deliveryReadback && operation.state?.protocol?.sellerSuspension)),
    paymentStopped = (status === 'awaiting_approval' || status === 'approved') && Boolean(stopGuard?.stoppedNow()),
    expiredPause = endPurchase && paused && status === 'expired' && !outcomeUnknown && !earlierVersion && hasRunOut(operation, now),
    cancelledPause = paused && status === 'cancelled' && !outcomeUnknown && !earlierVersion && !extra.walletRelease,
    holdsWallet = (expiredPause || cancelledPause) && operations && walletHold(operation),
    releaseNotice = holdsWallet === 'unreadable' ? ' The wallet release cannot be read.' : '',
    suspended = paused && !CLOSED_PURCHASE_STATUSES.has(status),
    stopped = Boolean((expiredPause || ((deliveryOpen || suspended || cancelledPause) && !earlierVersion && !held)) && stopGuard?.stoppedNow()),
    canCancelRecorded = shown.canCancelRecorded === true && !outcomeUnknown && !earlierVersion && !nodeChanged && !linkChanged && !suspended && !paymentStopped && !held && ['awaiting_approval', 'approved'].includes(status),
    pendingAction = endPurchase && !outcomeUnknown && status === 'agreement_pending',
    canDecline = answer.delivery?.state !== 'claimed' || answer.delivery.retirement === 'retired',
    notice = status === 'settled_verified' && paymentRefused(operation.state?.protocol) ? 'Paid. The seller refused the payment report.'
      : deliveryOpen && sellerReview(operation.state.protocol) ? 'The seller has to check this payment.'
      // The payment is reported again only under the purchase's own saved link, so a purchase without that row is not named here.
      : deliveryOpen && restartCheck && !isLinkChanged(operation, true) && !held && !stopped && !paused && !['delivery-ready', 'delivered'].includes(operation.state.protocol?.nativeEvidence?.delivery) ? 'Paid. We are still telling the seller.' : null,
    told = notice ? `${notice} Do not pay again. Keep your order number: ${operation.id}.`
      : earlierVersion ? earlierVersionText({ held, canDecline: Boolean(pendingAction && canDecline) })
      : cancelledPause && holdsWallet ? `This purchase was cancelled.${releaseNotice} Its wallet may still be locked. Do not send its request again.${held || stopped ? '' : ' Preparing another purchase in ChatGPT tries the release again.'}`
      : deliveryOpen || (deliveryReadback && paused) ? deliveryOpenText(operation.id, { held, stopped, paused, readOnly: shown.linkReadbackOnly })
      : suspended ? suspendedPurchaseText({ ...suspendedProof, held: held || Boolean(shown.held), stopped })
      : canCancelRecorded ? recordedOrderHeldText({ onPage: true })
      : shown.recordedOrderEnded ? recordedOrderEndedText(operation.id) : null,
    unknown = outcomeUnknown ? `${paymentUnknown ? paymentOutcomeUnknownText(operation.id) : outcomeUnknownText(operation.id, shown.timeOver, { request: shown.request, provable: shown.provable })}${!paymentUnknown && shown.request === 'anchored' ? ` ${RECORDED_PAYMENT_UNKNOWN_TEXT}` : ''}` : null,
    // The sentence about a changed node stands after the text of the state and never in its place. A paid purchase also names a network
    // that is not proven; an open payment names it with its payment status.
    // The client's text of an ended purchase does not stand beside an outcome that is not known.
    portalEvidence = purchases.portalEvidence(operation),
    evidence = outcomeUnknown && status === 'agreement_pending' && hasEnded(operation) ? withNext(portalEvidence, null) : portalEvidence,
    progress = agreementProgress(operation.state?.protocol, { status, outcomeUnknown, stage: evidence.protocol?.stage, revision: evidence.protocol?.revision, jobId: operation.terms.protocol?.jobId ?? null, history: historyOf(operation), delivery: answer.delivery }),
    // For an issued CREATE the client gives the specific readback instructions for that one request.
    advice = progress.advice && progress.agreementSignatureSaved && answer.delivery && evidence.protocol?.stage === 'agreement-signing'
      && operation.state.protocol.walletAnchorClaimed === true ? evidence.protocol.next ?? progress.advice : progress.advice,
    said = text => [text, nodeChanged ? NODE_CHANGED_TEXT : null, shown.chainUnproven && status === 'settled_verified' ? CHAIN_UNPROVEN_TEXT : null].filter(Boolean).join(' ')) => ({
    ...answer,
    ...(recoveryHeld || linkChanged ? { terms: withoutPaymentTime(answer.terms) } : {}),
    serverNow: now(),
    ...(recoveryHeld ? { recoveryHeld: true } : {}),
    ...(linkChanged ? { linkChanged: true } : {}),
    ...(paymentStopped ? { writesStopped: true } : {}),
    linkExpiresAt: operation.handoffExpiresAt ?? null,
    ...(shown.linkReadbackOnly ? { linkReadbackOnly: true } : {}),
    sellerSuspension: operation.state?.protocol?.sellerSuspension ? { id: operation.state.protocol.sellerSuspension.id, cause: operation.state.protocol.sellerSuspension.cause, at: operation.state.protocol.sellerSuspension.at } : null,
    writesSuspended: paused,
    ...(progress.agreementSigningRevision !== undefined ? { agreementSigningRevision: progress.agreementSigningRevision } : {}),
    agreementSignatureSaved: progress.agreementSignatureSaved,
    agreementWaitingForSeller: progress.agreementWaitingForSeller,
    // For a purchase that still waits for its Agreement: a stop that its next step would meet, and a Start that this server does not take since its restart.
    ...(status === 'agreement_pending' && !outcomeUnknown && stopGuard?.stoppedNow() ? { writesStopped: true } : {}),
    ...(status === 'agreement_pending' && !outcomeUnknown && answer.delivery?.state !== 'claimed' && startIntents?.restarted(operation) ? { startPossible: false } : {}),
    ...(nodeChanged ? { nodeChanged: true } : {}),
    // Only the report view shows the delivered report, so only then is it sent whole.
    evidence: { ...(config.showcaseReportView === true ? savedEvidenceView : savedStateView)(progress.agreementSignatureUnknown ? withNext(evidence, said(AGREEMENT_SIGNATURE_UNKNOWN)) : told || advice || nodeChanged || (unknown && !paymentUnknown) ? withNext(evidence, said(told ?? (paymentUnknown ? null : unknown) ?? advice ?? evidence.protocol?.next)) : evidence, EVIDENCE_MEMBERS),
      ...(notice ? { next: said(told) } : {}),
      ...(progress.agreementSignatureUnknown ? { outcomeUnknown: true, next: said(AGREEMENT_SIGNATURE_UNKNOWN) } : {}),
      ...(nodeChanged && !outcomeUnknown && !evidence.protocol ? { next: said(told ?? evidence.next) } : {}),
      ...(!outcomeUnknown && (canCancelRecorded || shown.recordedOrderEnded) ? { next: said(told) } : {}),
      ...((earlierVersion && status === 'expired') || (cancelledPause && holdsWallet) ? { next: said(told) } : {}),
      ...(expiredPause ? { next: said('The approval time has passed.' + (releaseNotice || (holdsWallet ? ' This purchase still holds your wallet.' : ''))) } : {}),
      ...(outcomeUnknown ? { outcomeUnknown, next: said(`${earlierVersion ? `${told} ` : ''}${unknown}`) } : {}) },
    // Only while this process runs the purchase's Agreement plan step.
    ...(purchases.planRunning?.(operation) ? { planRunning: true } : {}),
    ...(canCancelRecorded ? { canDecline: true } : pendingAction ? { canDecline } : expiredPause ? {
      canDecline: !held && !stopped,
      writesStopped: stopped,
      purchaseHeld: held,
      walletHeld: Boolean(holdsWallet),
    } : {}),
    ...(config.portalAutoAdvance==='on'?{autoAdvance:{requiresSignature:!shown.linkReadbackOnly&&!outcomeUnknown&&!progress.agreementSignatureUnknown&&requiresSignature(operation,progress)}}:{}),
    ...(config.showcaseLedger ? { showcaseProgress: savedField(showcaseProgress({ operation: { ...operation, status }, history: purchases.status(operation.accountId, operation.id).history, protocol: evidence.protocol, evidence })) } : {}),
    ...extra,
    ...(shown.paymentReview ? { paymentReview: shown.paymentReview } : {}),
  });
  // Says that a native payment was not sent, from saved facts only (payment-not-sent.mjs). Without signed admission nothing proves it.
  const provenNotSent = signedAdmission && signedLane ? createPaymentNotSent({ db, statusOf: purchases.status, hasPaymentGrant: signedAdmission.hasPaymentGrant, signedLane }) : () => false;
  const notSent = (operation, read = null) => (provenNotSent(operation, read) ? { paymentNotSent: true } : {});
  let coordinates;
  const paymentCoordinates = () => coordinates ??= createCoordinateStore({ db, now });
  const finalView = (initial, tok, { operation, verification }, extra = {}) => {
    if (!operations || !closingPurchase({ initial, operation, token: tok, ops: operations, accounts, now })) return null;
    const project = config.showcaseReportView === true ? savedEvidenceView : savedStateView;
    // A closed purchase has no next check, so its answer names no time of one.
    const rest = { ...verification };
    delete rest.retryAfterMs;
    const shown = shownAs(operation, operation.status);
    return answerView(operation, { linkClosed: true, verification: verification ? rest : null,
      ...(shown.paymentReview ? { paymentReview: shown.paymentReview } : {}),
      evidence: project(closingEvidence(operation, paymentCoordinates(), operations), [...EVIDENCE_MEMBERS, 'blockNumber', 'includedAt']),
      ...(config.portalAutoAdvance === 'on' ? { autoAdvance: { requiresSignature: false } } : {}), ...extra }, undefined, shown);
  };
  const pollKey = (id, readOnly) => readOnly ? id + ':read' : id;
  const checkContext = initial => ({ context: { initial } });
  // Either recheck can collect a closing answer. A saved final row can also
  // arrive before the check settles or while it is returning an error.
  function collectFinal(req) {
    const route = req.route.path.slice(PURCHASE_PREFIX.length);
    if (!operations || !req.route.path.startsWith(PURCHASE_PREFIX) || !['protocol/recheck', 'auto/recheck'].includes(route)
      || Object.keys(req.body ?? {}).some(key => key !== 'token' && key !== 'txHash')
      || (req.body?.txHash !== undefined && !(typeof req.body.txHash === 'string' && /^(?:0x)?[0-9a-fA-F]{64}$/.test(req.body.txHash)))) return null;
    const { id } = req.params, tok = req.body?.token;
    let best = null, bestRank = -1;
    const collect = ({ initial }, outcome) => {
      const saved = operations.getByHandoff(id, tok);
      if (!saved) return null;
      const fault = outcome?.error;
      if (fault instanceof Error && !toldFaults.has(fault)) { toldFaults.add(fault); logFault(req, fault); }
      const result = outcome?.value;
      const matches = result && !readbackOnly(result.operation) && isDeepStrictEqual(result.operation, saved);
      const view = finalView(initial, tok, matches ? result : { operation: saved });
      if (!view) return null;
      const rank = !matches || result.verification == null ? 0 : result.verification.outcome === 'verified' ? 2 : 1;
      if (rank > bestRank) { best = view; bestRank = rank; }
      return best;
    };
    purchasePoll.collect(id, collect);
    if (bestRank < 2) purchasePoll.collect(id + ':read', collect);
    return best;
  }
  if(config.portalAutoAdvance==='on')router.post('/portal/api/purchase/:id/auto/recheck',json,readApi(async(req, _res, callClient)=>{
    const operation=purchases.portalOperation(req.params.id,req.body?.token);
    // A check that met the stop attaches nothing, also when the stop is gone before the client looks. It has a poll of its own,
    // so that no later click is answered with it.
    const stopped = Boolean(stopGuard?.rawStopped());
    const readback = readbackOnly(operation);
    if (stopped) stopGuard.commitObservation({ operationId: operation.id, route: 'auto/recheck', cause: 'stopped' });
    else if (readback && stopGuard?.isSuspended(operation.id)) return pausedRead(operation, req.body?.token, 'auto/recheck');
    else stopGuard?.afterAuthorization({ operationId: operation.id, route: 'auto/recheck', automatic: true });
    const readOnly = stopped || (readback && purchasePathHeld()) || sellerReview(operation.state?.protocol);
    const delivery = !readOnly && restartCheck?.delivering?.(operation.id);
    const recheckWork = () => callClient(operation.id, req.body?.token, () => delivery
      ? delivery.then(() => ({ operation: purchases.portalOperation(operation.id, req.body?.token) }))
      : purchases.verifyDeal({ accountId: operation.accountId, operationId: operation.id, ...(readOnly ? {} : { txHash: standaloneHash(req.body), attachOnly: true }) }));
    const polled=await purchasePoll.poll(pollKey(operation.id, readOnly),()=>observeSdkSuspension(operation.id,req.body?.token,'auto/recheck',recheckWork),()=>({operation:purchases.portalOperation(operation.id,req.body?.token)}),checkContext(operation));
    // Both routes can join the same poll. Check this caller before showing even a retained result.
    const final = finalView(operation, req.body?.token, polled.result);
    if (final) return final;
    purchases.portalOperation(operation.id, req.body?.token);
    const unsent = notSent(polled.result.operation);
    return purchaseView(polled.result.operation,{verification:polled.result.verification??null,poll:{pending:polled.pending,afterMs:1000},...unsent});
  }));
  // Ends a purchase and answers what that did, as the page shows it; nothing when it changed nothing worth telling.
  const endBy = async ({ accountId, id: operationId }, why) => {
    const { ended, walletRelease } = await endPurchase({ accountId, operationId, why });
    // With an unknown outcome the page never says beside it that nothing was signed.
    const unknown = ended.state === 'ended' && shownAs({ accountId, id: operationId }, purchases.status(accountId, operationId).operation.status).outcomeUnknown;
    const text = [unknown ? null : (ended.recordedOrder && ended.message ? ended.message : purchaseEndedText(ended)), walletReleaseText(walletRelease)].filter(Boolean).join(' ');
    return { ...(text ? { ended: { state: ended.state, text } } : {}), ...(walletRelease ? { walletRelease: { state: walletRelease.state, purchaseId: walletRelease.purchaseId } } : {}) };
  };
  // The page of a purchase that ran out or ended frees its wallet without a click, unless that purchase is paused. A refusal never changes the page's own answer.
  const ranOut = async (operation) => {
    if (!endPurchase || !hasRunOut(operation, now) || stopGuard?.stoppedNow() || stopGuard?.isSuspended(operation.id)) return {};
    try { return await endBy(operation, 'expired'); } catch { return {}; }
  };
  router.post('/portal/api/purchase/:id/view', json, readApi(async (req) => {
    const operation = purchases.portalOperation(req.params.id, req.body?.token), ended = await ranOut(operation);
    const identity = config.sellerIdentities === 'on' ? await sellerIdentities.read(operation.terms.seller.claim) : undefined;
    // The client may show an expired window while the saved row still awaits approval.
    const snapshot = () => {
      const current = purchases.portalOperation(req.params.id, req.body?.token);
      const read = purchases.status(current.accountId, current.id);
      return { current, read, shown: shownAs(current, read.operation.status) };
    };
    const eligible = ({ current, shown }) => shown.recordedOrderCancelable && !shown.clientHeld
      && !shown.nodeChanged && !shown.earlierVersion && !shown.paymentUnknown && !isLinkChanged(current, true)
      && !stopGuard?.stoppedNow() && !stopGuard?.isSuspended(current.id) && !purchasePathHeld()
      && ['awaiting_approval', 'approved'].includes(shown.status);
    const before = snapshot();
    let latest = before;
    if (endPurchase?.canCancelRecorded && eligible(before)) {
      const { accountId, id: operationId, terms } = before.current;
      const proven = await endPurchase.canCancelRecorded({ accountId, operationId, wallet: terms?.buyer?.wallet }).catch(() => false);
      // A journal answer belongs to the order and link that requested it.
      latest = snapshot();
      if (proven && isDeepStrictEqual(latest.current, before.current) && latest.read.operation.status === before.read.operation.status
        && latest.shown.status === before.shown.status && eligible(latest)) {
        latest.shown = { ...latest.shown, outcomeUnknown: false, canCancelRecorded: true };
      }
    }
    const { current, read, shown } = latest;
    return purchaseView(current, { ...ended, ...notSent(current, read) }, identity, read.operation.status, shown);
  }));
  const agreementState = (operation, shown = shownAs(operation, operation.status)) => agreementProgress(operation.state?.protocol, {
    ...shown, jobId: operation.terms.protocol?.jobId ?? null, history: historyOf(operation), delivery: deliveryView(operation.id),
  });
  // Use issuance order even when two challenges have the same timestamp. A used challenge stays in that order.
  function currentChallenge(operation, approval, at, purpose) {
    const row = db.prepare(`SELECT * FROM challenges WHERE account_id = ? AND purpose = ?
      AND json_extract(binding, '$.operation') = ? ORDER BY rowid DESC LIMIT 1`)
      .get(operation.accountId, purpose, operation.id);
    const browser = purpose === PURPOSES.OFFLINE_AGREEMENT_BROKER;
    if (!row || (!browser && (row.id !== approval.challengeId || row.expires_at !== approval.expiresAt)) || row.consumed_at !== null || row.consumed_by !== null
      || row.message !== approval.message || !(handoffExpiry(row.expires_at) > at)) return false;
    return JSON.parse(row.binding);
  }
  function currentApproval(operation, approval, at) {
    const binding = currentChallenge(operation, approval, at, PURPOSES.APPROVE_PURCHASE), agreement = operation.state?.protocol?.agreement;
    return binding && binding.account === operation.accountId && binding.address === approval.wallet && binding['terms-hash'] === operation.termsHash
      && handoffExpiry(operation.terms.approvalExpiresAt) > at
      && (agreement == null || (Number.isSafeInteger(agreement.artifact?.terms?.deadline) && agreement.artifact.terms.deadline > at));
  }
  const completionStep = step => step === 'bundle' || step === 'bundleAnchor';
  async function currentSignature(operation, intent, request, at, token) {
    const p = operation.state?.protocol, staged = intent !== undefined, record = staged && startIntents?.get(intent);
    const future = time => Number.isSafeInteger(time) && time > at;
    if (!staged && request.step === 'payment') {
      const saved = paymentCoordinates().get(operation.id);
      return operation.status === 'payment_handoff' && !p?.notSaved && (!p?.agreement || future(p.agreement.artifact?.terms?.deadline))
        && (!signedAdmission || relayPaymentEnd(operation) > at)
        && saved?.kind === 'dem-transfer' && saved.operationId === operation.id && saved.from === request.wallet
        && !saved.reportedTxHash && !saved.verifiedAt && request.payload && isDeepStrictEqual(request.payload, saved.payload)
        && createHash('sha256').update(canonicalize(saved.payload)).digest('hex') === saved.payloadHash;
    }
    if (!staged && completionStep(request.step)) {
      // Only the simulated protocol offers step-by-step completion. SDK actions can open a buyer session.
      if (config.sdkPurchases === 'on' || operation.status !== 'settled_verified' || p?.stage !== 'awaiting-countersignature'
        || p.notSaved || !p.bundle || typeof p.bundle !== 'object' || Array.isArray(p.bundle)
        || Object.hasOwn(p.bundle, 'buyerSignature') || !request.wallet
        || typeof request.message !== 'string' || !request.message) return false;
      const answer = await purchases.completionRequest({ operationId: operation.id, token });
      const { bundleMessage, anchorMessage } = answer?.request ?? {};
      return typeof bundleMessage === 'string' && bundleMessage.length > 0
        && typeof anchorMessage === 'string' && anchorMessage.length > 0 && bundleMessage !== anchorMessage
        && request.message === (request.step === 'bundle' ? bundleMessage : anchorMessage)
        && isDeepStrictEqual(answer.operation, operation);
    }
    if (!p || p.notSaved || p.bootstrapEnd || operation.status !== 'agreement_pending'
      || (staged && (!record || record.wallet !== request.wallet || record.id !== intent))) return false;
    if (staged && request.step === 'agreementCreate') {
      const delivery = createDelivery?.forOperation(operation.id);
      return record.stage === 'sign' && p.stage === 'agreement-signing' && p.signatures?.agreement && future(p.planned?.draft?.terms?.deadline)
        && request.agreementHash && request.agreementHash === p.planned.plan?.agreementHash && delivery?.state === 'claimed'
        && delivery.retirement === null && request.deliveryId && request.deliveryId === delivery.id
        && request.requestHash && request.requestHash === delivery.requestHash;
    }
    if (!request.message) return false;
    if (!staged && request.step === 'brokerSession') {
      const binding = currentChallenge(operation, request, at, PURPOSES.OFFLINE_AGREEMENT_BROKER);
      return p.stage === 'agreement-signing' && future(p.planned?.draft?.terms?.deadline) && binding && binding.account === operation.accountId
        && binding.address === request.wallet && binding['terms-hash'] === operation.termsHash && binding['agreement-hash'] === p.planned.plan?.agreementHash;
    }
    if (request.step === 'createClaim') {
      const delivery = createDelivery?.forOperation(operation.id);
      if (record.stage !== 'sign' || p.stage !== 'agreement-signing' || !p.signatures?.agreement || !future(p.planned?.draft?.terms?.deadline)
        || !request.agreementHash || request.agreementHash !== p.planned.plan?.agreementHash || delivery?.state !== 'issued' || delivery.retirement) return false;
      const binding = currentChallenge(operation, request, at, PURPOSES.AGREEMENT_CREATE_CLAIM);
      return binding && binding.account === operation.accountId && binding.address === request.wallet && binding.start === intent
        && binding['terms-hash'] === operation.termsHash && binding['agreement-hash'] === request.agreementHash
        && binding.delivery === delivery.id && binding['request-hash'] === delivery.requestHash
        && binding['delivery-expires'] === String(Math.min(record.expiresAt, Date.parse(operation.expiresAt)));
    }
    if (p.stage !== 'identity' || p.planned || p.signatures || p.buyerBundle || deliveryView(operation.id)) return false;
    if (request.step === 'begin') return record.stage === 'begin' && !p.sessionBegin?.body && !p.sessionBegin?.claim
      && p.sessionBegin?.buyerProofMessage === request.message && future(p.sessionBegin.scope?.expiresAt);
    if (request.step === 'delegation') return (!staged || record.stage === 'delegation') && !p.sessionDelegation?.signature
      && p.delegationMessage === request.message && future(p.sessionDelegation?.payload?.expiresAt);
    if (request.step !== 'identity' || p.identity?.message !== request.message) return false;
    if (!p.challenge) return !staged;
    return future(p.challenge.expiresAt) && p.challenge.sessionNonce && p.challenge.sessionNonce === p.identity.bundle?.sessionNonce
      && (!staged || (record.stage === 'presentation' && p.challenge.sessionNonce === request.sessionNonce && p.challenge.expiresAt === request.expiresAt
        && Number.isSafeInteger(request.generatedAt) && p.challengeScope?.generatedAt === request.generatedAt));
  }
  // What the page asks before a purchase signature or payment.
  // It reads the saved purchase and answers whether that step still waits for the wallet. It hands nothing out, saves nothing and starts nothing.
  router.post('/portal/api/purchase/:id/wallet-check', json, readApi(async (req) => {
    const { id } = req.params, { token: given, intent, agreement, approval, signature: step } = req.body ?? {};
    if ((step !== undefined && (!step || agreement !== undefined || approval !== undefined))
      || (approval !== undefined && (intent !== undefined || agreement !== undefined))) throw new OperationError('invalid_request', 'Choose one signature step.');
    const pathOpen = () => {
      if (config.sdkPurchases === 'on') assertPurchasePathOpen();
      stopGuard?.checkEffect({ operationId: id, route: 'wallet-check', automatic: true });
    };
    if (intent !== undefined) {
      if (!startIntents) throw new OperationError('not_configured', 'this server runs no purchase start');
      if (step === undefined) {
        startIntents.check(id, given, intent, pathOpen);
        if (agreement === undefined && isLinkChanged(purchases.portalOperation(id, given), true)) {
          throw new OperationError('recovery_held', 'This purchase is on hold because the wallet link has changed.');
        }
      } else {
        startIntents.admit(id, given, intent);
        pathOpen();
      }
    }
    if (intent === undefined || agreement !== undefined || step !== undefined) {
      const operation = purchases.portalOperation(id, given);
      if (intent === undefined) pathOpen();
      const shown = shownAs(operation, operation.status);
      if (shown.paymentReview) throw new OperationError('recovery_held', shown.paymentReview);
      if (isRecoveryHeld(operation)) throw new OperationError('recovery_held', 'This purchase is on hold after a restart.');
      const signature = agreement !== undefined || approval !== undefined || step !== undefined;
      if (isLinkChanged(operation, signature)) throw new OperationError('recovery_held', 'This purchase is on hold because the wallet link has changed.');
      if (operation.state?.protocol?.sellerSuspension) throw new OperationError('seller_suspended', 'The seller steps of this purchase are paused. Use “Re-check DACS steps” to go on.');
      if (signature) {
        const request = agreement ?? approval ?? step, at = now();
        const offerEnd = handoffExpiry(operation.expiresAt);
        const completion = intent === undefined && completionStep(step?.step);
        if (request?.id !== id || operation.id !== id || !request.termsHash || operation.termsHash !== request.termsHash
          || !request.contentHash || operation.terms.listing?.contentHash !== request.contentHash || operation.terms.buyer.wallet !== request.wallet
          || shown.outcomeUnknown || shown.nodeChanged || shown.linkReadbackOnly || operation.status !== shown.status
          || !(handoffExpiry(operation.handoffExpiresAt) > at)
          || !(completion ? Number.isSafeInteger(offerEnd) : offerEnd > at)) {
          throw new OperationError('invalid_state', 'The saved purchase changed or expired.');
        }
        if (step !== undefined) {
          if (!await currentSignature(operation, intent, step, at, given)) throw new OperationError('invalid_state', 'The saved signature step changed or expired.');
          if (completion) {
            // The completion read can yield. Check the link, holds and saved state again before answering.
            pathOpen();
            const current = purchases.portalOperation(id, given);
            if (isRecoveryHeld(current) || isLinkChanged(current, true)) throw new OperationError('recovery_held', 'This purchase is on hold.');
            if (!isDeepStrictEqual(current, operation) || !isDeepStrictEqual(shownAs(current, current.status), shown)
              || purchaseReadAccess(current, now) !== 'live') throw new OperationError('invalid_state', 'The saved purchase changed or expired.');
          }
          return { id, ready: true };
        }
        if (approval !== undefined) {
          if (shown.status !== 'awaiting_approval' || !currentApproval(operation, approval, at)) throw new OperationError('invalid_state', 'The approval changed or expired.');
          return { id, ready: true };
        }
        const protocol = operation.state?.protocol, plan = protocol?.planned;
        const revision = agreementState(operation, shown).agreementSigningRevision;
        if (shown.status !== 'agreement_pending' || protocol?.stage !== 'agreement-signing' || protocol.notSaved || protocol.signatures || deliveryView(id)
          || revision === undefined || (intent === undefined && agreement.revision !== revision)
          || !Number.isSafeInteger(plan?.draft?.terms?.deadline) || plan.draft.terms.deadline <= at
          || !agreement.agreementHash || agreement.agreementHash !== plan.plan?.agreementHash
          || (intent !== undefined ? !isDeepStrictEqual(agreement.draft, plan.draft)
            : !agreement.agreementMessage
              || agreement.agreementMessage !== plan.agreementMessage || agreement.anchorMessage !== plan.anchorMessage)) {
          throw new OperationError('invalid_state', 'The saved Agreement or purchase step changed or expired.');
        }
      } else if (shown.outcomeUnknown || !['approved', 'payment_handoff'].includes(shown.status)) throw new OperationError('invalid_state', 'this purchase does not wait for its payment');
    }
    return { id, ready: true };
  }));
  // The buyer's No, before any wallet fetched the Agreement request. It signs nothing, so the link's token alone allows it.
  if (endPurchase) router.post('/portal/api/purchase/:id/decline', stopMiddleware, json, api(async (req) => {
    const read = () => purchases.portalOperation(req.params.id, req.body?.token), operation = read(), page = req.body?.page;
    if (page !== 'start' && page !== 'agreement') throw new OperationError('invalid_request', 'page is start or agreement');
    const clicked = { operationId: operation.id, route: 'decline' }, resume = stopGuard?.beginResume(clicked);
    if (stopGuard) req.clicked = clicked;
    const answer = await endBy(operation, page), after = read();
    // A pending wallet release keeps its pause through the next read.
    const release = answer.walletRelease?.state;
    if (answer.ended?.state === 'ended' && isEnded(after) && release !== 'try-again' && release !== 'uncertain') resume?.taken();
    return purchaseView(after, answer);
  }));
  router.post('/portal/api/purchase/:id/challenge', json, api(async (req, _res, callClient) => {
    const resume = resumeExplicit(req, 'challenge');
    const result = await callClient(req.params.id, req.body?.token, () => purchases.issueApprovalChallenge({ operationId: req.params.id, token: req.body?.token, address: address(req.body?.address) }));
    resume?.taken();
    return result;
  }));
  // A mounted delivery store can report an incomplete record. The withdrawal stays saved either way.
  const withdrawalNote = ({ id: operationId, accountId, state }, held) => {
    if (!createDelivery || state?.protocol?.agreement) return '';
    try {
      const saved = createDelivery?.releaseRecord?.({ accountId, operationId }), pathHeld = purchasePathHeld();
      if (saved?.complete !== true) return WITHDRAWN_UNKNOWN_TEXT;
      if (saved.delivery?.state === 'issued') return withdrawnUnfetchedText({ pathHeld, held });
      const onlyBound = createDelivery?.onlyBound?.(operationId);
      return [createDelivery?.signedCreate?.(operationId)?.mayBeSigned && !onlyBound && WITHDRAWN_SIGNED_CREATE_TEXT,
        createDelivery?.wasFetched?.(operationId) && withdrawnFetchedText({ recordMayCome: !onlyBound && !pathHeld && !held, provable: !pathHeld && !held && Boolean(createDelivery.unsignedRequest?.(operationId)) })].filter(Boolean).join(' ');
    } catch { return ''; }
  };
  // Only takes an approval back, so it also answers while the purchase path is held.
  const withdrawApproval = createApprovalWithdrawal({ db, now });
  router.post('/portal/api/purchase/:id/withdraw-approval', json, api(async (req) => {
    const operation = purchases.portalOperation(req.params.id, req.body?.token), held = isRecoveryHeld(operation);
    const note = transaction(db, () => {
      withdrawApproval(operation.id, operation.accountId);
      return withdrawalNote(operation, held);
    });
    return { withdrawn: true, ...(note ? { note } : {}) };
  }));
  const handoutMarks = createHandoutMarks({ db, now });
  // Before calling the client, ask signed admission for an in-process single-use proof that this purchase has no handoff
  // without a grant. It saves the mark that its grant names later; a signed or unknown lane refuses here before the client
  // runs. Without signed admission a server with SDK purchases on gives no payment out: it refuses a purchase that it can read
  // here, and leaves any other one to the client call, whose own refusal then is the answer, a failed startup binding's included.
  const withoutAccess = !signedAdmission && config.sdkPurchases === 'on';
  const assertPaymentAccess = () => {
    if (withoutAccess) throw new OperationError('not_configured', 'this server cannot give payment access to a wallet, so it gives no payment out', { part: 'signedAdmission' });
  };
  const paymentProof = (req, name) => {
    if (!signedAdmission) {
      if (withoutAccess && actionPurchase(req)) assertPaymentAccess();
      return null;
    }
    const operation = actionPurchase(req);
    if (endPurchase) assertAgreementMode(name, { operation });
    assertPurchasePathOpen();
    // The client hands nothing out before the approval step, or for a purchase that is already withdrawn or cancelled.
    if (!operation || operation.status === 'agreement_pending' || operation.status === 'cancelled'
      || db.prepare('SELECT withdrawn_at FROM operations WHERE id = ?').get(operation.id)?.withdrawn_at != null) return null;
    try {
      return signedAdmission.preparePaymentGrant({ operationId: req.params.id });
    } catch (error) { throw signedGrantRefusal(error); }
  };
  // With signed admission, the capability and its payment grant commit together while the purchase path is open; a lane
  // that already signed gets neither and answers signed_relay_recovery_unavailable.
  const paymentRelay = (operationId, proof) => {
    assertPaymentAccess();
    // Before a payment leaves without a grant, save that no mark speaks for it any more.
    if (!signedAdmission) return transaction(db, () => {
      if (!handoutMarks.ungranted(operationId)) throw paymentAccessRefused();
      return relayAccess?.mint({ operationId, phases: RELAY_PHASES });
    });
    assertPurchasePathOpen();
    try {
      return transaction(db, () => {
        const relay = relayAccess.mint({ operationId, phases: RELAY_PHASES });
        signedAdmission.grantPayment({ operationId, relay, proof });
        return relay;
      });
    } catch (error) { throw signedGrantRefusal(error); }
  };
  // A payload comes with a relay capability for this purchase; a refusal code with this plugin's explanation of it.
  const handoffAnswer = (req, result, proof) => {
    const relay = result.payload ? paymentRelay(req.params.id, proof) : null;
    return {
      payload: result.payload,
      ...(result.payload && result.paymentFeeCeilingOs !== undefined ? { paymentFeeCeilingOs: result.paymentFeeCeilingOs } : {}),
      // An end that cannot be read is null here, and the wallet then refuses the payment.
      ...(relay ? { relayAccess: relay, paymentEnd: relayPaymentEnd(result.operation) } : {}),
      ...(!result.payload && result.refused ? { refusal: handoffRefusal(result.refused, result.operation) } : {}),
    };
  };
  // The client refuses a handoff in its answer too, without a throw: nothing was offered then, and the pause stays.
  const wasTaken = ({ payload, refused }) => Boolean(payload || !refused);
  router.post('/portal/api/purchase/:id/approve', json, api(async (req, _res, callClient) => {
    checkSignature(req, 'approve');
    const proof = paymentProof(req, 'approve');
    const result = await callClient(req.params.id, req.body?.token, () => purchases.approve({ operationId: req.params.id, token: req.body?.token, challengeId: String(req.body?.challengeId ?? ''), signature: String(req.body?.signature ?? '') }));
    const extra = handoffAnswer(req, result, proof);
    return purchaseView(result.operation, extra);
  }));
  router.post('/portal/api/purchase/:id/handoff', json, api(async (req, _res, callClient) => {
    const resume = resumeExplicit(req, 'handoff'), proof = paymentProof(req, 'prepareHandoff');
    const result = await callClient(req.params.id, req.body?.token, () => purchases.prepareHandoff({ operationId: req.params.id, token: req.body?.token }));
    const extra = handoffAnswer(req, result, proof);
    if (wasTaken(result)) resume?.taken();
    return purchaseView(result.operation, extra);
  }));
  router.post('/portal/api/purchase/:id/native-payment/lane', json, readApi(async (req, _res, callClient) => {
    if (req.get('origin') !== config.publicOrigin) throw new OperationError('origin_mismatch', 'same-origin wallet lane reads are required');
    const resume = resumeExplicit(req, 'native-payment/lane');
    const result = await callClient(req.params.id, req.body?.token, () => purchases.nativePaymentLane({ operationId: req.params.id, token: req.body?.token, key: req.body?.key }));
    resume?.taken();
    return result;
  }));
  router.post('/portal/api/purchase/:id/native-payment/readback', json, readApi(async (req, _res, callClient) => {
    if (req.get('origin') !== config.publicOrigin) throw new OperationError('origin_mismatch', 'same-origin wallet lane reads are required');
    if (typeof purchases.nativePaymentLaneRead !== 'function') throw new OperationError('not_configured', 'native payment lane readback is not configured');
    const { record } = await callClient(req.params.id, req.body?.token, () => purchases.nativePaymentLaneRead({ operationId: req.params.id, token: req.body?.token, key: req.body?.key }));
    return { record };
  }));
  // walletErrorCode: the wallet's structured error code (portal.js pay()), recorded, never trusted alone.
  // With SDK purchases off, the client's hold, or a refused TP-1 or journal binding nothing records
  // the report: 503 not_configured, details.reason the refusal's own code. The server's purchase hold answers 409
  // purchase_path_held.
  const reportNotTaken = (error) => {
    if (isSellerRefusal(error) || !REPORT_NOT_RECORDED.test(error?.code ?? '')) throw error;
    throw new OperationError('not_configured', 'the wallet report is not recorded on this server', { reason: error.code });
  };
  // The text of a payment that a check did not prove. A result without an outcome has none.
  const isRecoveryHeld = (operation) => {
    if (restartCheck?.isHeld(operation.id)) return true;
    try { return purchases.status?.(operation.accountId, operation.id)?.recoveryHeld === true; } catch { return false; }
  };
  // Plan and sign can answer from saved progress before dispatch. Preserve the service's admission order there too.
  const checkAgreement = (operation, name) => {
    if (endPurchase) assertAgreementMode(name, { operation });
    if (config.sdkPurchases === 'on') assertPurchasePathOpen(name);
    const refusal = agreementHold?.(operation.id);
    if (refusal) throw refusal;
    if (isRecoveryHeld(operation)) throw new OperationError('recovery_held', 'This purchase is on hold after a restart.');
  };
  let recoveryRows;
  const isLinkChanged = (operation, requireCurrent = false) => {
    try {
      if (!db || typeof db.prepare !== 'function' || !accounts?.walletOwner || !accounts?.walletLinkGeneration) return requireCurrent;
      recoveryRows ??= createRecoveryRows({ db, now });
      const row = recoveryRows.get(operation.id);
      if (!row) return requireCurrent;
      if (requireCurrent && (row.account_id !== operation.accountId || row.wallet !== operation.terms.buyer.wallet)) return true;
      return accounts.walletOwner(row.wallet) !== row.account_id || accounts.walletLinkGeneration(row.wallet) !== row.binding_generation;
    } catch { return requireCurrent; }
  };
  const withoutPaymentTime = (terms) => {
    if (!Object.hasOwn(terms, 'paymentPossibleUntil')) return terms;
    const rest = { ...terms };
    delete rest.paymentPossibleUntil;
    return rest;
  };
  const paymentStatus = ({ operation, verification }) => {
    const text = verification?.outcome == null ? null : paymentStatusText({ operationId: operation.id, status: operation.status, outcome: verification.outcome, held: readbackOnly(operation) || isRecoveryHeld(operation) });
    return text ? { paymentStatus: text } : {};
  };
  const recordPassiveReport = (operation, req) => {
    if (!REPORTABLE_STATUSES.has(operation.status)) throw new OperationError('invalid_report', 'this purchase takes no wallet report');
    if (!purchaseReportRecorder) throw new OperationError('not_configured', 'the passive wallet report recorder is not configured', { reason: 'purchase_report_recorder_missing' });
    return purchaseReportRecorder.record({ operationId: operation.id, token: req.body?.token, txHash: req.body?.txHash, walletError: req.body?.walletError, walletErrorCode: req.body?.walletErrorCode }).walletReports;
  };
  const savedReports = db.prepare('SELECT seq, tx_hash AS txHash, wallet_error AS walletError, wallet_error_code AS walletErrorCode, recorded_at AS recordedAt FROM purchase_wallet_reports WHERE operation_id = ? ORDER BY seq');
  // A reported hash is saved before its payment is read, and that read waits while another wallet's signature holds the node
  // connection. Once the hash is saved the page gets its answer after one poll, and its check joins the same work. Until then,
  // for a report without a hash, and while another check of this purchase runs, the answer waits for the work itself.
  const reportAnswer = async ({ params, body }, operation, readback, work) => {
    if (!readback && !body?.txHash) return work();
    const current = () => { try { return purchases.portalOperation(params.id, body.token); } catch { return null; } };
    const attach = Boolean(body?.txHash && !(readback && body.walletError));
    const named = attach ? String(body.txHash).toLowerCase().replace(/^0x/, '') : null;
    const saved = (operation) => attach && Boolean(operation) && purchases.portalEvidence(operation).reportedTxHash === named;
    const { result, pending } = await purchasePoll.report(pollKey(params.id, readback), work, current, saved, checkContext(operation));
    return pending ? { operation: result, verification: { outcome: 'unavailable' }, poll: { pending: true, afterMs: 1000 } } : result;
  };
  router.post('/portal/api/purchase/:id/report', json, api(async (req, _res, callClient) => {
    const operation = actionPurchase(req);
    if (operation?.status === 'settled_verified') {
      const reports = savedReports.all(operation.id);
      const { txHash = null, walletError = null, walletErrorCode = null } = req.body;
      // Match the recorder's text limit and its representation of empty and unpaired characters.
      const text = walletError === null ? null : typeof walletError === 'string' && !walletError.includes('\0')
        ? cutText(walletError, 200).toWellFormed() || null : undefined;
      const repeatedHash = typeof txHash === 'string' && text === null && walletErrorCode === null
        && txHash === paymentCoordinates().get(operation.id)?.reportedTxHash;
      if (!repeatedHash && !reports.some(row => row.txHash === txHash && row.walletError === text && row.walletErrorCode === walletErrorCode)) {
        throw new OperationError('invalid_report', 'a settled purchase takes no new wallet report');
      }
      return purchaseView(operation, { verification: null, walletReports: reports });
    }
    let passiveOp = null, result = null;
    if (operation && stopGuard) {
      try { stopGuard.afterAuthorization({ operationId: operation.id, route: 'report', automatic: true }); }
      catch (error) { if (error instanceof WritesStopped) passiveOp = operation; else throw error; }
    }
    // A held path admits only passive verification. A stopped or recovered purchase keeps just the report.
    const readback = purchasePathHeld() && readbackOnly(operation);
    if (readback && isRecoveryHeld(operation)) passiveOp = operation;
    let reports;
    if (!passiveOp) {
      try {
        if (readback) reports = recordPassiveReport(operation, req);
        const work = readback
          ? () => callClient(operation.id, req.body?.token, () => purchases.verifyDeal({ accountId: operation.accountId, operationId: operation.id, txHash: standaloneHash(req.body) }))
          : () => callClient(req.params.id, req.body?.token, () => purchases.reportWalletResult({ operationId: req.params.id, token: req.body?.token, txHash: req.body?.txHash, walletError: req.body?.walletError, walletErrorCode: req.body?.walletErrorCode }));
        result = await reportAnswer(req, operation, readback, () => (operation && stopGuard ? observeSdkSuspension(operation.id, req.body?.token, 'report', work) : work())).catch(reportNotTaken);
      } catch (error) {
        if (isSellerRefusal(error)) throw error;
        // A report is kept for every purchase whose payment can be read back after a restart, also with a changed node.
        const restartHeld = ['recovery_held', 'purchase_path_held'].includes(error?.code) && restartCheck?.isHeld(req.params.id);
        if ((operation && stopGuard && SDK_STOP_CODES.has(error?.code)) || restartHeld) passiveOp = purchases.portalOperation(req.params.id, req.body?.token);
        else throw error;
      }
    }
    if (passiveOp) {
      // This report can name a hash itself, so it is kept first.
      const walletReports = recordPassiveReport(passiveOp, req), unsent = notSent(passiveOp);
      return purchaseView(passiveOp, { verification: null, walletReports, ...unsent });
    }
    const final = finalView(operation, req.body?.token, result, reports ? { walletReports: reports } : {});
    if (final) return final;
    const unsent = notSent(result.operation);
    return purchaseView(result.operation, { verification: result.verification, ...(reports ? { walletReports: reports } : {}), ...(result.poll ? { poll: result.poll } : {}), ...paymentStatus(result), ...unsent });
  }));

  // One Start approval for the embedded wallet (switch on only).
  const askClient = (operationId, ask, readBack, check) => (createDelivery?.askClient ? createDelivery.askClient({ operationId, journal, ask, readBack, check }) : (check(), ask()));
  // What a call meets again once the calls before it are over: the stop, and a pause. A click, which has a `resume`, is refused only by a pause saved since it came.
  const meetStop = (operationId, route, resume) => { stopGuard?.afterAuthorization({ operationId, route, automatic: !resume }); resume?.still(); };
  const savedOnly = (req) => ({ operation: purchases.portalOperation(req.params.id, req.body?.token), verification: { outcome: 'readback_only' } });
  startIntents?.mount(router, { api, json, answerView, address, ranOut, askClient, stopGuard, shownAs, historyOf });

  // ---- DACS protocol purchase steps (offline fixture builds only) ----
  // Each returns the exact messages the bound wallet signs next; the server
  // verifies every returned signature against that wallet before use.
  const id = (req) => req.params.id;
  const token = (req) => req.body?.token;
  const sig = (value) => String(value ?? '');
  router.post('/portal/api/purchase/:id/agreement/identity', json, api(async (req, _res, callClient) => {
    const resume = resumeExplicit(req, 'agreement/identity');
    const r = await callClient(id(req), token(req), () => purchases.agreementIdentity({ operationId: id(req), token: token(req), address: address(req.body?.address) }));
    resume?.taken();
    return purchaseView(r.operation, { signRequest: { kind: 'identity-presentation', message: r.message, ...(r.delegation ? { delegation: r.delegation } : {}) } });
  }));
  router.post('/portal/api/purchase/:id/agreement/plan', json, api(async (req, _res, callClient) => {
    const signed = Object.hasOwn(req.body ?? {}, 'signature') || Object.hasOwn(req.body ?? {}, 'delegationSignature');
    if (signed) checkSignature(req, 'agreement/plan');
    const before = actionPurchase(req);
    if (before) checkAgreement(before, 'agreementPlan');
    if (before?.status === 'agreement_pending') {
      const progress = agreementState(before);
      if (progress.agreementSignatureSaved || progress.agreementSignatureUnknown) return purchaseView(before);
    }
    const resume = signed ? null : resumeExplicit(req, 'agreement/plan');
    let r;
    try {
      r = await callClient(id(req), token(req), () => purchases.agreementPlan({ operationId: id(req), token: token(req), signature: sig(req.body?.signature), delegationSignature: req.body?.delegationSignature === undefined ? undefined : sig(req.body.delegationSignature) }));
    } catch (error) {
      throw planContextHeldError(error);
    }
    resume?.taken();
    const current = purchases.portalOperation(id(req), token(req)), progress = agreementState(current);
    if (progress.agreementSigningRevision === undefined) return purchaseView(current);
    const { planned } = current.state.protocol;
    if (r.operation.state?.protocol?.revision !== progress.agreementSigningRevision || r.request?.agreementHash !== planned.plan.agreementHash
      || r.request.agreementMessage !== planned.agreementMessage || r.request.anchorMessage !== planned.anchorMessage) {
      throw new OperationError('invalid_state', AGREEMENT_SIGNATURE_UNKNOWN);
    }
    const view = purchaseView(current);
    if (view.agreementSigningRevision !== progress.agreementSigningRevision) return view;
    return { ...view, signRequest: { kind: 'agreement', ...r.request } };
  }));
  router.post('/portal/api/purchase/:id/agreement/sign', json, api(async (req, _res, callClient) => {
    // The disabled service has no passive reader. Refuse the action before trying to read its signing revision.
    if (config.sdkPurchases === 'off') throw new OperationError('sdk_purchases_off', 'SDK purchases are off on this server, so this purchase action is refused');
    if (bindingState?.state === 'refused') throw new OperationError(bindingState.code, 'the TP-1 binding at startup failed, so purchase actions are refused until the server restarts');
    let expected = req.body?.revision, saved = false;
    const check = () => {
      checkSignature(req, 'agreement/sign');
      const current = purchases.portalOperation(id(req), token(req));
      checkAgreement(current, 'agreementSubmit');
      const shown = shownAs(current, current.status);
      const { agreementSignatureSaved, agreementSigningRevision: revision } = agreementState(current, shown);
      if (saved && agreementSignatureSaved && current.status === 'agreement_pending' && shown.status === 'expired' && !shown.outcomeUnknown) {
        throw new OperationError('invalid_state', 'The time to approve this purchase is over. Check it again to see where it stands.');
      }
      if (current.status === 'agreement_pending' && shown.status === 'agreement_pending' && !shown.outcomeUnknown && agreementSignatureSaved) {
        saved = true;
        return;
      }
      if (expected === undefined) expected = revision;
      if (saved || revision === undefined || revision !== expected) throw new OperationError('invalid_state', AGREEMENT_SIGNATURE_UNKNOWN);
    };
    check();
    // Keep repeats in the delivery queue so they see the first call's result. Never submit again after observing a signature.
    const read = () => savedOnly(req);
    const r = await askClient(id(req), () => saved ? read() : callClient(id(req), token(req), () => purchases.agreementSubmit({ operationId: id(req), token: token(req), agreementSignature: req.body?.agreementSignature === undefined ? undefined : sig(req.body.agreementSignature), anchorSignature: req.body?.anchorSignature === undefined ? undefined : sig(req.body.anchorSignature) })), read, check);
    return purchaseView(r.operation);
  }));
  router.post('/portal/api/purchase/:id/completion/request', json, api(async (req, _res, callClient) => {
    const resume = resumeExplicit(req, 'completion/request');
    const r = await callClient(id(req), token(req), () => purchases.completionRequest({ operationId: id(req), token: token(req) }));
    resume?.taken();
    return purchaseView(r.operation, { signRequest: { kind: 'completed-bundle', ...r.request } });
  }));
  router.post('/portal/api/purchase/:id/completion/countersign', json, api(async (req, _res, callClient) => {
    checkSignature(req, 'completion/countersign');
    const r = await callClient(id(req), token(req), () => purchases.completionCountersign({ operationId: id(req), token: token(req), bundleSignature: sig(req.body?.bundleSignature), anchorSignature: sig(req.body?.anchorSignature) }));
    return purchaseView(r.operation);
  }));
  async function pausedRead(operation, tok, route) {
    const { id: operationId, accountId } = operation;
    const work = () => observeSdkSuspension(operationId, tok, route, () => purchases.verifyDeal({ accountId, operationId }));
    const { result, pending } = await purchasePoll.poll(pollKey(operationId, true), work, () => ({ operation: purchases.portalOperation(operationId, tok) }), checkContext(operation));
    const final = finalView(operation, tok, result);
    if (final) return final;
    purchases.portalOperation(operationId, tok);
    return purchaseView(result.operation, { verification: result.verification ?? null, poll: { pending, afterMs: 1000 }, ...paymentStatus(result) });
  }
  router.post('/portal/api/purchase/:id/protocol/recheck', json, readApi(async (req, _res, callClient) => {
    const operation = purchases.portalOperation(id(req), token(req));
    const readback = checkAccess(operation, 'protocol/recheck', req.body) === 'readback';
    if (readback && stopGuard?.isSuspended(operation.id)) return pausedRead(operation, token(req), 'protocol/recheck');
    if (req.body?.resume !== undefined && req.body.resume !== true) throw new OperationError('invalid_request', 'resume must be true when present');
    const isResume = req.body?.resume === true, sdkSuspension = operation.state?.protocol?.sellerSuspension ?? null, givenId = req.body?.resumeSuspensionId;
    let resume = null, resuming = false;
    if (isResume) {
      if (sdkSuspension ? (typeof givenId !== 'string' || givenId !== sdkSuspension.id) : givenId !== undefined) throw new OperationError('invalid_request', 'resumeSuspensionId does not match the retained suspension');
      resume = stopGuard?.beginResume({ operationId: operation.id, route: 'protocol/recheck' });
    } else if (givenId !== undefined) throw new OperationError('invalid_request', 'resumeSuspensionId requires resume: true');
    const recordedHash = isResume && REPORTABLE_STATUSES.has(operation.status) && !purchases.portalEvidence(operation).reportedTxHash ? latestRecordedHash.get(operation.id)?.tx_hash ?? null : null;
    const check = async () => {
      // While purchases are held, even a click only reads the pending Agreement's receipt.
      const readAgreement = operation.status === 'agreement_pending' && purchasePathHeld();
      const held = restartCheck ? await restartCheck.recheck(operation, { resume: isResume && !readAgreement }) : null;
      // With nothing to read back, a held purchase gets the refusal of its hold below.
      if (held && !held.nothingToRead) {
        const saved = operations?.getByHandoff(operation.id, token(req));
        const final = saved && closingPurchase({ initial: operation, operation: saved, token: token(req), ops: operations, accounts, now });
        return { operation: final ? saved : purchases.portalOperation(operation.id, token(req)),
          verification: { outcome: held.outcome, ...(held.retryAfterMs != null ? { retryAfterMs: held.retryAfterMs } : {}) }, recheckHeld: true };
      }
      if (!isResume && purchasePathHeld() && readbackOnly(operation)) {
        const read = await callClient(operation.id, token(req), () => purchases.verifyDeal({ accountId: operation.accountId, operationId: operation.id }));
        return { ...read, recheckHeld: true };
      }
      if (recordedHash) {
        resuming = true;
        return callClient(operation.id, token(req), () => purchases.verifyDeal({ accountId: operation.accountId, operationId: operation.id, txHash: recordedHash, attachOnly: true }));
      }
      // While the saved request is with the wallet there is nothing to submit: this reads the purchase and leaves a pause in place.
      const review = readback && operation.status === 'settled_verified' && !sdkSuspension && sellerReview(operation.state.protocol);
      return askClient(operation.id, () => callClient(operation.id, token(req), () => review
        ? purchases.verifyDeal({ accountId: operation.accountId, operationId: operation.id, attachOnly: true })
        : purchases.protocolRecheck({ operationId: operation.id, token: token(req), ...(isResume ? { resume: true, ...(givenId ? { resumeSuspensionId: givenId } : {}) } : {}) })), () => savedOnly(req),
        () => { meetStop(operation.id, 'protocol/recheck', resume); resuming = isResume; });
    };
    // Whether the client may take this click: the purchase is not held, or only its node was changed and its payment is verified.
    const goesOn = () => !purchases.status?.(operation.accountId, operation.id).recoveryHeld || restartCheck?.deliversHeld(operation.id) === true;
    // A recorded, unpaid order that only its pause keeps from being cancelled. Its click ends that pause and nothing else: the hold stays.
    const pauseOnly = async () => !sdkSuspension && !purchasePathHeld() && stopGuard?.isSuspended(operation.id) === true
      && await endPurchase?.canCancelRecorded?.({ accountId: operation.accountId, operationId: operation.id, wallet: operation.terms.buyer.wallet, exceptPause: true }) === true;
    // The click's own call. The suspended row goes only when the client took it or the purchase ended: a refusal, a failure or a mere read leaves the row.
    // A click that is refused before its turn, or gave up its wait, took nothing.
    const resumed = async () => {
      let took = false, onlyRead = false;
      try {
        if (await pauseOnly()) {
          const saved = purchases.portalOperation(operation.id, token(req));
          took = isDeepStrictEqual(saved, operation) && !isLinkChanged(operation, true);
          return { operation: saved, pauseEnded: took };
        }
        const result = await check();
        onlyRead = result.verification?.outcome === 'readback_only' && !isEnded(result.operation);
        // A check of a held purchase took the click only if it proved the payment and ended the hold.
        const readBack = result.recheckHeld && (result.verification.outcome !== 'verified' || restartCheck.deliversHeld(operation.id));
        // A click ends the pause only under the wallet link that it came with, which can change while the client works.
        took = !onlyRead && !readBack && goesOn() && !isLinkChanged(operation, true);
        return result;
      } finally { resume?.ended(); if (took) resume?.taken(); else if (resuming && !onlyRead) resume?.kept(); resuming = false; }
    };
    // An automatic poll may collect what a click started. Only one that starts work of its own needs a purchase without a row.
    const work = () => {
      if (!isResume) stopGuard?.afterAuthorization({ operationId: operation.id, route: 'protocol/recheck', automatic: true });
      return observeSdkSuspension(operation.id, token(req), 'protocol/recheck', isResume ? resumed : check);
    };
    const readOnly = readback && purchasePathHeld();
    const polled=await purchasePoll.poll(pollKey(id(req), readOnly),work,()=>({operation:purchases.portalOperation(id(req),token(req))}),checkContext(operation));
    // The client still works on the click's call, except for a purchase that is held for readback. The row stays until `resumed` knows how the call ended.
    if (resuming && goesOn()) resume?.started();
    const final = finalView(operation, token(req), polled.result);
    if (final) return final;
    purchases.portalOperation(id(req), token(req));
    const saved = polled.result.operation, unsent = notSent(saved);
    // The proof that ended the pause also shows No, unless a pause was saved again since.
    const shown = polled.result.pauseEnded && !stopGuard.isSuspended(saved.id) ? { ...shownAs(saved, saved.status), outcomeUnknown: false, canCancelRecorded: true } : undefined;
    return purchaseView(saved,{poll:{pending:polled.pending,afterMs:1000},...(recordedHash||polled.result.recheckHeld?{verification:polled.result.verification??null}:{}),...paymentStatus(polled.result),...unsent},undefined,undefined,shown);
  }));

  // ---- identity add/remove (offline candidate; held unless fixture-only) ----
  // The server never signs or broadcasts. It hands the portal the single
  // provider request to make, records the wallet's reported envelope, and
  // decides completion only from chain readback.
  const identityView = (operation, extra = {}) => identityActions.portalView(operation, extra);
  router.post('/portal/api/identity/:id/view', json, api(async (req) => identityView(await identityActions.opened(req.params.id, req.body?.token))));
  router.post('/portal/api/identity/:id/connected', json, api(async (req) =>
    identityView(identityActions.connected({ id: req.params.id, token: req.body?.token, address: address(req.body?.address) }))));
  router.post('/portal/api/identity/:id/proof', json, api(async (req) =>
    identityView(await identityActions.submitProof({ id: req.params.id, token: req.body?.token, proofUrl: String(req.body?.proofUrl ?? '').trim() }))));
  router.post('/portal/api/identity/:id/request', json, api(async (req) => {
    const r = identityActions.request({ id: req.params.id, token: req.body?.token });
    return identityView(r.operation, { walletRequest: r.walletRequest });
  }));
  router.post('/portal/api/identity/:id/report', json, api(async (req) => {
    const r = await identityActions.report({ id: req.params.id, token: req.body?.token, outcome: req.body?.outcome });
    return identityView(r.operation);
  }));
  // Only before the wallet is asked; afterwards readback decides.
  router.post('/portal/api/identity/:id/cancel', json, api(async (req) => identityView(identityActions.cancel({ id: req.params.id, token: req.body?.token }))));

  return router;
}
