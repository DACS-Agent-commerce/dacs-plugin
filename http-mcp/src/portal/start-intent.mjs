// Server side of the embedded wallet's one Start approval
// (DACS_INTENT_APPROVAL=on; default off). See public/portal-intent/.
//
// Switch off: nothing here is mounted, and every portal asset is the plain
// static file (the switch-on hooks are inserted by intent-hooks.mjs only when
// the switch is on), so every route, asset and wallet dialog is the build
// without this feature.
//
// Switch on: six purchase routes take a TP-1 purchase from its Start to the
// signed Agreement. `start` answers what the wallet checks and saves the
// unsigned begin message; `begin`, `delegation` and `presentation` each take
// one wallet signature for the seller session, `context` takes none and
// answers the Agreement draft, and `sign` takes the Agreement signature. Each
// runs the client's own step for it, with every check that step makes, and
// answers from the purchase as saved afterwards. They need the inputs of a
// server with SDK purchases on and, like every purchase action, an open
// purchase path: while it is held they refuse before they read the purchase.
//
// They add one binding: a short-lived Start record per purchase, tied to the
// purchase, its account, the bound wallet and the terms hash, with the one step
// that is open. A step is refused when its record is unknown, replaced by a
// newer Start, expired, at another step, or when the purchase, its account,
// wallet or terms changed; the same is checked again when its client call
// returns, so a late result moves nothing. The newest Start to arrive wins, but
// none is taken while a `begin`, `delegation` or `sign` request of the purchase
// runs, unless the purchase is over: ended, or its CREATE with the wallet. One
// staged request runs per purchase at a time, and none is sent again by itself:
// the saved purchase decides what a new request still has to do.
//
// The records are in memory only. After a restart a purchase whose seller
// session had begun gets no new Start here.
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { SellerUnavailableError } from '@kynesyslabs/dacs-client';
import { OperationError } from '../operations.mjs';
import { intentProfile } from '../../public/portal-intent/intent.mjs';
import { sameWireProfile } from '../../public/portal/tp1-profile.mjs';
import { assertPurchasePathOpen, purchasePathHeld } from '../sdk/purchase-hold.mjs';
import { invokeBuyerBegin } from '../sdk/switch-on.mjs';
import { decodeSignature } from '../wallet/demos-signature.mjs';
import { handoffExpiry } from '../wallet/relay-access.mjs';
import { authorizationRefused, CLOSED_PURCHASE_STATUSES } from './agreement-create-delivery.mjs';
import { AGREEMENT_SIGNATURE_UNKNOWN, contextUnknown, isSellerRefusal, sessionError, sessionKeyChanged, startPlan, stepsSaved } from './start-disposition.mjs';

export const START_INTENT_TTL_MS = 10 * 60 * 1000;
/** A signed presentation request answers within this time, before the wallet page's own ten seconds end. */
export const SIGNED_PRESENTATION_ANSWER_MS = 8000;
const ANSWER_LIMIT_BYTES = 64 * 1024;
const START_PATH = /^\/portal\/api\/purchase\/[^/]+\/intent\/(?:start|begin|delegation|presentation|context|sign)$/;
// The one signature each route takes; `start` and `context` take none.
const SIGNATURE_FIELD = { begin: 'buyerProofSignature', delegation: 'delegationSignature', presentation: 'signature', sign: 'agreementSignature' };
const STAGED_ACTIONS = ['agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit'];
// The step a Start opens for what it resumes with; a pending presentation or context names its own.
const OPENS = { begin: 'begin', 'reuse-delegation': 'delegation', accepted: 'sign', signed: 'sign', failed: 'failed', 'create-recovery': 'recovery' };
// The client's codes for a plan that is still running or waits for the seller's context, and what the page is told.
const UNFINISHED = new Map([['plan_in_progress', 'plan_in_progress'], ['agreement_context_held', 'context_attempt_pending']]);
const SDK_STOP_CODES = new Set(['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']);
// No Start goes on with a purchase at one of these.
const CLOSED_STATUSES = new Set([...CLOSED_PURCHASE_STATUSES, 'declined', 'failed']);

const refused = (reason) => new OperationError('intent_refused', `${reason}. Start again to go on from the saved steps.`);
// A purchase past its time that nothing has ended yet: it may still have an unknown outcome, and no new Start goes on with it.
const timeOver = () => new OperationError('intent_refused', 'The time to approve this purchase is over. Open the saved purchase to see where it stands.');
// The client's own suspension is lifted by its own button only; until then it refuses every seller request of the purchase.
const unsuspended = (operation) => {
  if (saved(operation).sellerSuspension) throw new OperationError('seller_suspended', 'The seller steps of this purchase are paused. Load this page again, use “Re-check DACS steps” there, and then start again. This request signed and sent nothing.');
  return operation;
};
const malformed = (field) => new OperationError('intent_refused', `malformed request: ${field}`);
const notConfigured = (part, cause) => new OperationError('not_configured', `this server cannot run the purchase start: ${part} is unavailable`, undefined, { cause });
const isSignedUnknownSellerStatus = (error) => error instanceof SellerUnavailableError
  && error.answerClass === 'unknown'
  && (error.causeCode === 'status-4xx' || error.causeCode === 'status-5xx');
const unfinished = (code, cause) => Object.assign(new OperationError(code, 'this step has not finished; ask again without a new signature', undefined, { cause }), { httpStatus: 202 });
const saved = (operation) => operation.state?.protocol ?? {};
const draftOf = ({ sessionDelegation, delegationMessage }) => (sessionDelegation?.payload && delegationMessage ? { payload: sessionDelegation.payload, message: delegationMessage } : null);
const keptPresentation = ({ buyerBundle }) => buyerBundle.presentation.signatures[0].signature;
// Whether both texts are the same 64 signature bytes; the client saves some as base64url and the wallet sends hex.
const sameSignature = (given, kept) => { try { return decodeSignature(given).equals(decodeSignature(kept)); } catch { return false; } };

/** The checked body of a Start route. Throws for a member the route does not take and for one that is missing, not text or too long. */
function readBody(action, body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw malformed('body');
  const signature = SIGNATURE_FIELD[action], limits = { token: 256, [action === 'start' ? 'address' : 'intent']: 128, ...(signature ? { [signature]: 300 } : {}) };
  if (Object.keys(body).some((name) => !Object.hasOwn(limits, name) && !(action === 'start' && name === 'buyerClick'))) throw malformed('body');
  if (action === 'start' && Object.hasOwn(body, 'buyerClick') && body.buyerClick !== true) throw malformed('buyerClick');
  for (const [name, limit] of Object.entries(limits)) {
    if (name === signature && !Object.hasOwn(body, name)) continue;
    if (typeof body[name] !== 'string' || !body[name] || body[name].length > limit) throw malformed(name);
  }
  return { ...body };
}

/**
 * Returns `{ mount, issue, admit, revoke, current, get }`. `purchases`, `accounts` and `now` are enough to keep and check records;
 * `revoke(operationId)` forgets a cancelled purchase's Start, so a request still running for it ends refused. A Start also needs
 * the parts of a server with SDK purchases on and refuses not_configured without one: `chain`'s nonce reader, `readPurchase` and
 * `admittedBindingFor` of the same composition as `purchases`, and the installed `paidWriteFeeCeilingOs`.
 * `endWithdrawn(id)` ends a withdrawn purchase that no wallet fetched and resolves whether it is over; a new Start asks it first.
 */
export function createStartIntents({ purchases, accounts, chain = null, reservedStartId, readPurchase = null, admittedBindingFor = null, paidWriteFeeCeilingOs = null,
  endWithdrawn = null, isAsking = null, now = () => Date.now(), ttlMs = START_INTENT_TTL_MS, maxRecords = 1024 }) {
  const records = new Map();
  // Evicting a Start must never make its old id available again in this process.
  const reservedTaken = new Set();
  const latest = new Map(); // operation id -> its one current Start record id
  // operation id -> the generation of the newest Start that arrived for it, allocated before any await so arrival order,
  // not completion, decides. An entry stays, so a purchase without one had no Start in this process.
  const arrivals = new Map();
  // operation id -> its one unfinished staged request, kept until the client call has settled.
  const flights = new Map();
  let generation = 0;
  function arrive(operationId) {
    arrivals.delete(operationId);
    arrivals.set(operationId, ++generation);
    while (arrivals.size > maxRecords) arrivals.delete(arrivals.keys().next().value);
    const previous = latest.get(operationId);
    if (previous) { records.delete(previous); latest.delete(operationId); }
  }

  // Only after arrive(), which already revoked the purchase's older record.
  function issue(operation, wallet) {
    while (records.size >= maxRecords) {
      const [oldest, record] = records.entries().next().value;
      records.delete(oldest);
      if (latest.get(record.operationId) === oldest) latest.delete(record.operationId);
    }
    const reserved = reservedTaken.has(operation.id) ? null : reservedStartId?.(operation.id);
    if (reserved != null) reservedTaken.add(operation.id);
    const id = reserved ?? randomBytes(16).toString('base64url');
    const record = Object.freeze({ id, operationId: operation.id, accountId: operation.accountId, wallet, termsHash: operation.termsHash,
      expiresAt: Math.min(now() + ttlMs, Date.parse(operation.expiresAt)), arrival: arrivals.get(operation.id), stage: 'start', resume: null, renewal: null });
    records.set(id, record);
    latest.set(operation.id, id);
    return record;
  }

  function linked(operation, wallet) {
    return operation.terms.buyer.wallet === wallet && accounts.walletOwner(wallet) === operation.accountId;
  }
  function revoke(operationId) {
    arrivals.delete(operationId);
    const previous = latest.get(operationId);
    if (previous) { records.delete(previous); latest.delete(operationId); }
  }
  // Without `readPurchase` this server runs no purchases, and the passive reader gives its own refusal.
  function authenticated(operationId, token) {
    if (!readPurchase) return purchases.portalOperation(operationId, token);
    const operation = readPurchase(operationId, token);
    if (!operation || !(handoffExpiry(operation.handoffExpiresAt) > Math.max(now(), Date.now()))) throw new OperationError('not_found', 'operation not found');
    return operation;
  }
  /** The purchase and its Start record, once every binding of the record holds and, if given, `stage` is its open step. `owned` runs once the token does. */
  function recordChecks(operationId, token, recordId, stage, owned = () => {}) {
    const operation = authenticated(operationId, token);
    owned();
    const record = typeof recordId === 'string' ? records.get(recordId) : undefined;
    // arrive() drops a purchase's previous record, so a replaced one is unknown.
    // A Start of another purchase or account answers as an unknown one.
    if (!record || record.arrival !== arrivals.get(record.operationId) || record.operationId !== operation.id || record.accountId !== operation.accountId) throw refused('this purchase start is unknown or was replaced');
    if (!linked(operation, record.wallet)) throw refused('the wallet is no longer linked to this purchase account');
    if (record.termsHash !== operation.termsHash) throw refused('the purchase terms changed');
    if (record.expiresAt <= now()) throw refused('this purchase start expired');
    if (stage !== undefined && record.stage !== stage) throw refused('this step is not open for this purchase start');
    return { operation, record };
  }
  function admit(operationId, token, recordId) {
    if (CLOSED_STATUSES.has(authenticated(operationId, token).status)) throw refused('this purchase is no longer open');
    return recordChecks(operationId, token, recordId).operation;
  }
  function dropIfCurrent(record) {
    if (records.get(latest.get(record.operationId)) !== record) return;
    records.delete(record.id);
    latest.delete(record.operationId);
  }
  /** Answers `answer` whole and gives the record its next step, or refuses an answer above the limit and moves nothing. */
  function advance(record, next, answer) {
    if (Buffer.byteLength(JSON.stringify(answer)) > ANSWER_LIMIT_BYTES) throw refused('answer too large');
    records.set(record.id, Object.freeze({ ...record, ...next }));
    return answer;
  }

  /** The first part a Start needs that this server lacks, or undefined. */
  const missingPart = () => [['the purchase reader', readPurchase], ['the buyer session selector', admittedBindingFor],
    ...STAGED_ACTIONS.map((name) => [name, typeof purchases[name] === 'function']),
    ['the installed fee ceiling', typeof paidWriteFeeCeilingOs === 'string' && /^[1-9][0-9]*$/.test(paidWriteFeeCeilingOs)],
    ['the wallet nonce reader', typeof chain?.getAddressNonce === 'function']].find(([, present]) => !present)?.[0];
  /** Holds the purchase's one place for a staged request while `run` runs, whatever its outcome. */
  async function alone(operationId, flight, run) {
    if (flights.has(operationId)) throw refused('another request for this purchase is still running');
    flights.set(operationId, flight);
    try { return await run(); } finally { flights.delete(operationId); }
  }
  /** Runs one client step of the record's purchase and resolves its result, which must be for that purchase. */
  async function clientStep({ operationId, accountId, wallet }, token, action, more) {
    const args = { operationId, token, ...more };
    const result = await (!action.startsWith('agreementBegin') ? purchases[action](args) : invokeBuyerBegin(purchases, { accountId, wallet, action, args })
      .catch((error) => { throw error instanceof TypeError ? notConfigured('the begin step', error) : error; }));
    if (result?.operation?.id !== operationId) throw refused('the purchase step answered for another purchase');
    return result;
  }

  // Both ways into the sign step remember the exact proposal this Start returned.
  const proposal = p => ({ revision: p.revision, hash: p.planned?.plan?.agreementHash });
  const sameProposal = (expected, p) => expected && expected.revision === p.revision && expected.hash === p.planned?.plan?.agreementHash;
  const hold = () => new OperationError('intent_refused', AGREEMENT_SIGNATURE_UNKNOWN);
  let currentPlan;

  // `answerView(operation, extra, sellerIdentity?)` is the purchase as a Start answers it. `ranOut(operation)` ends a purchase that ran out and frees its wallet.
  // `askClient(operationId, ask, readBack, check)` resolves `ask()`, the client's Agreement step, or `readBack()` while the saved CREATE request is with
  // the wallet. `check()` throws what refuses the step once the calls before it are over.
  function mount(router, { api, json, answerView, address, shownAs, historyOf, ranOut = async () => {}, askClient = (operationId, ask, readBack, check) => (check(), ask()), stopGuard = null }) {
    // Of the six routes only a clicked `start` lifts a pause; the later ones refuse a paused purchase, also with a fresh signature.
    // With `automatic` false only the stop is asked: before a replaced or late request is refused, so that it saves the pause too.
    const guard = (operationId, action, automatic = true) => { stopGuard?.afterAuthorization({ operationId, route: `intent/${action}`, automatic }); };
    const deliveryOf = (operation) => { const found = answerView(operation, {}, null).delivery; return found && { id: found.id, state: found.state }; };
    function planOf(operation, over = false) {
      const p = saved(operation), { terms } = operation, scope = p.sessionBegin?.scope;
      if (scope && (scope.jobId !== terms.protocol.jobId || scope.seller !== terms.seller.claim || scope.buyer !== `did:demos:agent:${terms.buyer.wallet.slice(2)}`)) {
        throw new OperationError('bootstrap_disposition_invalid', 'the saved begin step belongs to another purchase');
      }
      const shown = p.planned && shownAs?.(operation, operation.status);
      const classify = () => startPlan(p, { delivery: deliveryOf(operation), history: historyOf?.(operation), sessionGone: sessionKeyChanged(p) });
      if (!shown?.outcomeUnknown) return classify();
      // A fetched request can outlive approval. Only its read-only recovery can open while the outcome is unknown.
      if (over && shown.timeOver === true && shown.request === 'fetched') {
        try {
          const plan = classify();
          if (plan?.kind === 'create-recovery') return plan;
        } catch (error) {
          if (error.code !== 'bootstrap_disposition_invalid') throw error;
        }
      }
      throw hold();
    }
    currentPlan = planOf;
    // What a new Start classifies: an ended purchase, an ended session or an Agreement the wallet already took.
    function stillOpen(operation) {
      const ended = CLOSED_STATUSES.has(operation.status), claimed = deliveryOf(operation)?.state === 'claimed';
      if (ended && !claimed) throw new OperationError('intent_refused', 'This purchase has ended. Open the saved purchase to see where it stands.');
      if (saved(operation).bootstrapEnd || ended || claimed) throw refused('the purchase ended or moved on');
      if (operation.status === 'agreement_pending' && !(Date.parse(operation.expiresAt) > Math.max(now(), Date.now()))) throw timeOver();
      return operation;
    }
    // The body and the purchase hold come before any read of the purchase.
    const checks = (action) => ({ beforeRead(req) { req.startBody = readBody(action, req.body); if (readPurchase) assertPurchasePathOpen(); } });

    /** Selects the buyer's session, saves the begin message if none is, and reads the nonce; each result counts only while the Start does. `resume` is the click's. */
    async function prepareStart(first, token, operation, automatic, resume) {
      // A click lifts an older pause; one saved while it waits refuses it like a Start without a click.
      const unpaused = () => { guard(first.operationId, 'start', automatic); resume?.still(); };
      const fresh = () => {
        const read = unsuspended(stillOpen(recordChecks(first.operationId, token, first.id, undefined, () => guard(first.operationId, 'start', false)).operation));
        if (read.status !== operation.status) throw refused('the purchase ended or moved on');
        return read;
      };
      let binding = null, nonce = null;
      try { binding = await admittedBindingFor(operation); } catch { /* A failed selection admits nobody. */ }
      const checked = fresh();
      unpaused();
      if (!binding) throw notConfigured('an admitted buyer session');
      if (!stepsSaved(saved(checked))) {
        const result = await alone(first.operationId, { record: first }, () => clientStep(first, token, 'agreementBeginRequest', { address: first.wallet }))
          .catch((error) => {
            try { fresh(); } catch (afterError) {
              if (!automatic && SDK_STOP_CODES.has(error?.code) && !isSellerRefusal(error)) {
                stopGuard?.commitObservation({ operationId: first.operationId, route: 'intent/start', cause: error.code });
              }
              throw afterError;
            }
            unpaused();
            throw error;
          });
        const afterBegin = fresh();
        unpaused();
        const begin = saved(afterBegin).sessionBegin;
        if (!begin || result.message !== begin.buyerProofMessage || !isDeepStrictEqual(saved(result.operation).sessionBegin?.scope, begin.scope)) throw refused('the begin message or scope is not the saved one');
      }
      try { nonce = await chain.getAddressNonce(first.wallet); } catch { /* Refused below. */ }
      const row = fresh();
      unpaused();
      if (!Number.isSafeInteger(nonce) || nonce < 0 || !Number.isSafeInteger(nonce + 1)) throw notConfigured('the wallet nonce');
      return { row, plannedNonce: nonce + 1 };
    }

    /** Runs `work` as the one staged request of the purchase whose Start has `action` open, with the row read again after each client call. */
    async function staged(req, action, work) {
      const { token, intent } = req.startBody, id = req.params.id, field = SIGNATURE_FIELD[action], signature = req.startBody[field];
      const recordOf = (stage) => recordChecks(id, token, intent, stage, () => guard(id, action, false));
      const { operation, record } = recordOf(action), running = flights.get(id);
      stillOpen(operation);
      if (running?.record === record && running.signature === signature && action === 'delegation') {
        const answer = await running.done, landed = recordOf();
        if (landed.record !== running.landed) throw refused('this purchase start moved on');
        stillOpen(landed.operation);
        guard(id, action);
        return answer;
      }
      if (running?.record === record && action === 'presentation' && signature === undefined) {
        guard(id, action);
        throw unfinished('context_attempt_pending');
      }
      const flight = { record, signature, late: false };
      const current = () => {
        const read = recordOf(action);
        if (read.record !== record || flight.late) throw refused('this purchase start moved on');
        return read.operation;
      };
      const read = () => {
        const row = stillOpen(current());
        try { return { row, p: saved(row), plan: planOf(row) }; } catch (error) {
          if (error.code !== 'bootstrap_disposition_invalid' || isSellerRefusal(error)) throw error;
          throw error.message === AGREEMENT_SIGNATURE_UNKNOWN ? hold() : refused('the saved steps do not fit this one');
        }
      };
      const step = { record, signature, read, given: signature === undefined ? {} : { [field]: signature },
        guard: () => guard(id, action),
        need(met) { if (!met) throw refused('the saved purchase does not fit this step'); },
        // A copy of the signature the purchase holds is the same step, and goes on as if none was given.
        signs(needed, kept) {
          if (!needed && sameSignature(step.signature, kept)) Object.assign(step, { signature: undefined, given: {} });
          if (needed !== (step.signature !== undefined)) throw refused(needed ? `a ${action} signature is required` : 'the purchase already holds this signature');
        },
        async call(name, more = {}) {
          let result;
          try { result = await clientStep(record, token, name, more); } catch (caught) {
            const held = caught?.code === 'purchase_path_held' && purchasePathHeld();
            const error = sessionError(caught, () => held || stopGuard?.stoppedNow() ? null : authenticated(id, token), operation);
            // The client's own stop saves the pause, also when the stop is gone by now or a newer Start replaced this one.
            if (SDK_STOP_CODES.has(error?.code) && !isSellerRefusal(error)) stopGuard?.commitObservation({ operationId: id, route: `intent/${action}`, cause: error.code });
            current();
            guard(id, action);
            if (UNFINISHED.has(error?.code) && !isSellerRefusal(error)) throw unfinished(UNFINISHED.get(error.code), error);
            // The client throws a context answer that it saved as unknown with the seller's code, like a refusal.
            const open = isSignedUnknownSellerStatus(error) || (action === 'context' && isSellerRefusal(error) && contextUnknown(saved(current())));
            if (open && (action === 'presentation' || action === 'context')) {
              let canContinue = false;
              // The page asks for a presentation again without a signature, so the signed one must be saved: the client then sends the same request.
              try { const { p } = read(); canContinue = action === 'context' || Boolean(p.buyerBundle); } catch { /* The saved purchase does not go on. */ }
              if (canContinue) throw unfinished('context_attempt_pending', error);
            }
            throw error;
          }
          const state = read();
          guard(id, action);
          return { ...state, result };
        } };
      flight.done = alone(id, flight, async () => { const answer = await work(step); flight.landed = records.get(record.id); return answer; });
      if (action !== 'presentation' || signature === undefined) return flight.done;
      let timer;
      const cap = new Promise((_, reject) => { timer = setTimeout(() => { flight.late = true; reject(unfinished('context_attempt_pending')); }, SIGNED_PRESENTATION_ANSWER_MS); });
      try { return await Promise.race([flight.done, cap]); } finally { clearTimeout(timer); }
    }

    router.post('/portal/api/purchase/:id/intent/start', json, api(async (req) => {
      const { token, address: given, buyerClick } = req.startBody, { id } = req.params;
      function own() {
        const operation = authenticated(id, token), wallet = address(given);
        if (!linked(operation, wallet)) throw new OperationError('wrong_wallet', 'connect the wallet bound to this purchase and linked to its account');
        return operation;
      }
      await ranOut(own());
      let operation = own();
      guard(operation.id, 'start', false);
      const over = Boolean(saved(operation).bootstrapEnd) || deliveryOf(operation)?.state === 'claimed';
      if (!over) stillOpen(operation);
      if (intentProfile(operation.terms, { sdk: true, sameWireProfile })?.kind !== 'tp1') throw new OperationError('intent_unsupported', 'this purchase keeps per-step wallet approvals');
      if (!over && operation.status !== 'agreement_pending') throw refused('the purchase ended or moved on');
      const missing = missingPart();
      if (missing) throw notConfigured(missing);
      if (!over && stepsSaved(saved(operation)) && !arrivals.has(id)) throw new OperationError('intent_refused', 'The plugin restarted during this purchase, so it cannot be started again here. This request signed and sent nothing. Open the saved purchase to see where it stands.');
      const clicked = { operationId: operation.id, route: 'intent/start' };
      const resume = buyerClick === true ? stopGuard?.beginResume(clicked) : (guard(operation.id, 'start'), null);
      if (buyerClick === true && stopGuard) req.clicked = clicked;
      if (!over && endWithdrawn) {
        let ended;
        try { ended = await endWithdrawn(id); }
        finally {
          if (!ended) { guard(id, 'start', buyerClick !== true); resume?.still(); }
        }
        if (ended) resume?.taken();
        const fresh = stillOpen(own());
        if (fresh.accountId !== operation.accountId || fresh.termsHash !== operation.termsHash || fresh.status !== operation.status) throw refused('the purchase changed');
        operation = fresh;
      }
      if (!over) unsuspended(operation);
      // The older request may still save its signature, and until it ends the server takes no other one. So this Start asks the wallet for nothing and replaces no Start.
      if (!over && (['begin', 'delegation', 'presentation', 'sign'].includes(flights.get(id)?.record.stage) || isAsking?.(id))) throw new OperationError('intent_refused', 'An earlier step of this purchase is still being finished. This request signed and sent nothing. Try again shortly.');
      arrive(id);
      const first = issue(operation, operation.terms.buyer.wallet);
      try {
        const { row, plannedNonce } = over ? { row: operation, plannedNonce: null } : await prepareStart(first, token, operation, buyerClick !== true, resume), plan = planOf(row, over), p = saved(row);
        const next = { stage: plan === null ? 'delegation' : plan.next ?? OPENS[plan.kind], resume: plan?.kind ?? null, ...(plan?.kind === 'create-recovery' ? { recovery: true } : {}) };
        if (plan?.kind === 'accepted') {
          if (saved(operation).planned && !sameProposal(proposal(saved(operation)), p)) throw hold();
          next.proposal = proposal(p);
        }
        const answer = advance(first, next, answerView(row, { start: {
          intent: { id: first.id, expiresAt: new Date(first.expiresAt).toISOString() },
          // The Listing saved with the purchase, unchanged: the wallet checks its hash against the terms.
          listing: p.listing, delegation: over ? null : draftOf(p), wallet: { plannedNonce }, resume: plan,
        }, paidWriteFeeCeilingOs }));
        resume?.taken();
        return answer;
      } catch (error) { dropIfCurrent(first); throw error; }
    }, checks('start')));

    router.post('/portal/api/purchase/:id/intent/begin', json, api((req) => staged(req, 'begin', async (step) => {
      let { p, plan } = step.read(), result;
      step.need(plan?.kind === 'begin');
      step.signs(Boolean(plan.needsProof), p.sessionBegin.body?.buyerProof?.signature);
      step.guard();
      if (!p.sessionBegin.claim) {
        ({ p, plan, result } = await step.call('agreementBeginAccept', step.given));
        step.need(p.sessionBegin.claim && result.claim === p.sessionBegin.claim);
      }
      if (plan?.kind === 'begin') {
        ({ p, plan, result } = await step.call('agreementIdentity', { address: step.record.wallet }));
        step.need(isDeepStrictEqual(result.delegation, draftOf(p)));
      }
      step.need(plan === null);
      return advance(step.record, { stage: 'delegation' }, { delegation: draftOf(p) });
    }), checks('begin')));

    router.post('/portal/api/purchase/:id/intent/delegation', json, api((req) => staged(req, 'delegation', async (step) => {
      const { p: before, plan } = step.read();
      step.need(plan === null || plan.kind === 'reuse-delegation');
      step.signs(plan === null, before.sessionDelegation?.signature);
      step.guard();
      const { p, plan: reached, result } = await step.call('agreementDelegation', step.given);
      step.need(reached?.kind === 'reuse-delegation' && p.identity && result.message === p.identity.message);
      const { challenge: { sessionNonce, expiresAt }, challengeScope: { generatedAt }, identity: { bundle, message } } = p;
      return advance(step.record, { stage: 'presentation' }, { challenge: { sessionNonce, expiresAt }, challengeScope: { generatedAt }, identity: { bundle, message } });
    }), checks('delegation')));

    router.post('/portal/api/purchase/:id/intent/presentation', json, api((req) => staged(req, 'presentation', async (step) => {
      let { p, plan } = step.read();
      step.need(plan?.kind === 'pending' || (plan?.kind === 'reuse-delegation' && p.identity));
      // With no signature given or saved, the page reports that the challenge ran out. The client ends the purchase if it did.
      if (!p.buyerBundle && step.signature === undefined) {
        step.guard();
        await step.call('agreementDelegation');
      }
      step.signs(!p.buyerBundle, p.buyerBundle && keptPresentation(p));
      step.guard();
      if (plan.next !== 'context') ({ p, plan } = await step.call('agreementIdentityAccept', { presentationSignature: step.signature ?? keptPresentation(p) }));
      step.need(plan?.next === 'context');
      return advance(step.record, { stage: 'context' }, { next: 'context', challengeScope: { generatedAt: p.challengeScope.generatedAt } });
    }), checks('presentation')));

    router.post('/portal/api/purchase/:id/intent/context', json, api((req) => staged(req, 'context', async (step) => {
      let { row, p, plan } = step.read();
      step.need(plan?.next === 'context' || plan?.kind === 'accepted');
      step.guard();
      unsuspended(row);
      if (plan.next && !p.contextAcceptance?.resolved && !contextUnknown(p)) ({ p, plan } = await step.call('agreementContextAccept'));
      if (plan?.next) {
        step.need(p.contextAcceptance?.resolved || contextUnknown(p));
        const planned = await step.call('agreementPlan', { signature: keptPresentation(p), intentGeneratedAt: p.challengeScope.generatedAt });
        plan = planned.plan;
        const { request } = planned.result, stored = planned.p.planned;
        if (!stored || !request || request.agreementMessage !== stored.agreementMessage
          || request.agreementHash !== stored.plan?.agreementHash || request.anchorMessage !== stored.anchorMessage
          || saved(planned.result.operation).revision !== planned.p.revision) throw hold();
        p = planned.p;
      }
      step.need(plan?.kind === 'accepted');
      // The calls above can take a while, so the seller's pause is read again before the draft to sign is given out.
      const fresh = step.read();
      unsuspended(fresh.row);
      const next = { stage: 'sign', proposal: proposal(p) };
      if (fresh.plan?.kind !== 'accepted' || !sameProposal(next.proposal, fresh.p)) throw hold();
      return advance(step.record, next, { identity: plan.identity, challengeScope: plan.challengeScope, context: plan.context, agreement: plan.agreement });
    }), checks('context')));

    router.post('/portal/api/purchase/:id/intent/sign', json, api((req) => staged(req, 'sign', async (step) => {
      function fits() {
        const { row, p, plan } = step.read();
        step.need(['accepted', 'signed'].includes(plan?.kind));
        if (plan.kind === 'accepted' && !sameProposal(step.record.proposal, p)) throw hold();
        step.signs(plan.kind === 'accepted', p.signatures?.agreement);
        return row;
      }
      fits();
      step.guard();
      // While the saved request is with the wallet, the saved purchase is the answer and the client is not asked. This step may have
      // waited for another call of the purchase, so the stop, the pause, the Start, the purchase and its saved signature are read again.
      // As in `start`, this server's own stop and pause are told before a pause of the seller.
      // The delivery may finish with a saved answer without calling agreementSubmit.
      try {
        await askClient(step.record.operationId, () => step.call('agreementSubmit', step.given), step.read, () => { step.guard(); unsuspended(fits()); });
      } catch (error) {
        if (!SDK_STOP_CODES.has(error?.code) || isSellerRefusal(error)) step.guard();
        throw error;
      }
      const { row, plan: reached } = step.read();
      step.guard();
      if (saved(row).sellerSuspension) throw new OperationError('seller_suspended', 'The seller steps of this purchase are paused. Open the saved purchase and use “Re-check DACS steps” there, or “No, end this purchase” if no wallet fetched the request and the button is available. Do not sign again.');
      if (authorizationRefused(saved(row))) throw new OperationError('intent_refused', 'This purchase needs a check before it can go on. Open the saved purchase and use “Re-check DACS steps” or “No, end this purchase” if available. Do not sign again.');
      step.need(reached?.kind === 'signed');
      return advance(step.record, {}, answerView(row));
    }), checks('sign')));

    // A body the parser refuses answers like any other malformed one, on these six paths only.
    router.use((error, req, res, next) => (START_PATH.test(req.path) && typeof error?.type === 'string' && error.status >= 400 && error.status < 500
      ? res.status(409).json({ error: 'intent_refused', message: malformed('body').message }) : next(error)));
  }

  /** What the page asks right before its wallet signs the Agreement: throws unless this Start is current, waits for that signature and no side paused the purchase. `owned` runs once the token does. Changes nothing. */
  function check(operationId, token, recordId, owned) {
    const { operation, record } = recordChecks(operationId, token, recordId, 'sign', owned);
    if (CLOSED_STATUSES.has(operation.status) || saved(operation).bootstrapEnd) throw refused('this purchase is no longer open');
    unsuspended(operation);
    if (operation.status !== 'agreement_pending' || !sameProposal(record.proposal, saved(operation)) || currentPlan?.(operation)?.kind !== 'accepted') throw hold();
  }
  /** Whether `start` refuses this purchase because its seller session began before this process. */
  const restarted = (operation) => stepsSaved(saved(operation)) && !saved(operation).bootstrapEnd && !arrivals.has(operation.id)
    && intentProfile(operation.terms, { sdk: true, sameWireProfile })?.kind === 'tp1';

  return { mount, issue, admit, revoke, check, restarted, current: operationId => records.get(latest.get(operationId)) ?? null, get: recordId => records.get(recordId) ?? null };
}
