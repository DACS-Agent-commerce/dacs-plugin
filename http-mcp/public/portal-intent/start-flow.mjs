// Staged testnet Start sequence for the embedded wallet (DACS_INTENT_APPROVAL=on).
// DOM-free: start.mjs and Node tests call runStart with injected boundedJson and sellerTextLine.
// Six ordered POSTs (start -> begin -> delegation -> presentation -> context -> sign), each with
// a per-route validator, bounded size/deadline, at most one signature, live-gate checks and stage5 handoff.
import { IntentMismatch, buildIntent, canonicalJson, sha256Hex } from './intent.mjs';
import { pendingClaim } from './create-stage.mjs';

const MAX_BYTES = 65_536;
const DEADLINE_SIGNED_MS = 35_000;
const DEADLINE_UNSIGNED_STAGE3_MS = 65_000;
const VIEW_READ_TIMEOUT_MS = 3_000;
const POLL_INTERVAL_MS = 2_000;
const defaultSetTimer = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};
const CODE = /^[a-z0-9_]{1,64}$/;
const SELLER_UNAVAILABLE_CAUSES = new Set(['response-auth', 'status-4xx', 'status-5xx', 'client-sign']);
const POSITIVE_OS = /^[1-9][0-9]*$/;
const ERROR_KEYS = new Set(['error', 'message', 'cause', 'details', 'buyerFunding']);
const FORBIDDEN_VIEW_KEYS = ['evidence', 'planRunning', 'autoAdvance', 'showcaseProgress'];
const VIEW_REQUIRED = ['id', 'status', 'terms', 'termsHash', 'delivery', 'expiresAt'];
const VIEW_OPTIONAL = ['sellerName', 'sellerIdentity'];

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const exactKeys = (v, keys) => plain(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const safeInt = (v) => Number.isSafeInteger(v) && !Object.is(v, -0);
const canonicalIso = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v;
const isCode = (v, feeCap) => typeof v === 'string' && ((feeCap && v === 'write-fee-cap') || CODE.test(v));
const isCause = (v) => isCode(v, false) || SELLER_UNAVAILABLE_CAUSES.has(v);
const isErrorStatus = (s) => Number.isInteger(s) && s >= 400 && s < 600;
const isDelegationPair = (d) => exactKeys(d, ['payload', 'message']) && plain(d.payload) && typeof d.message === 'string' && d.message.length > 0;
const isDelivery = (d) => plain(d) && typeof d.id === 'string' && typeof d.state === 'string';
const resumeDelivery = (d, state) => isDelivery(d) && d.state === state && exactKeys(d, ['id', 'state']);
const isScope = (c) => exactKeys(c, ['generatedAt']) && safeInt(c.generatedAt) && c.generatedAt >= 0;
const isNonce = (c) => exactKeys(c, ['sessionNonce']) && typeof c.sessionNonce === 'string';
const isVetRefs = (v) => exactKeys(v, ['buyer', 'seller']) && plain(v.buyer) && plain(v.seller);
const isBundleWrap = (b) => exactKeys(b, ['bundle']) && plain(b.bundle);

function isErrorBody(json) {
  return plain(json) && Object.keys(json).every((k) => ERROR_KEYS.has(k)) && isCode(json.error, true) && typeof json.message === 'string'
    && (json.cause === undefined || isCause(json.cause))
    && (json.details === undefined || plain(json.details)) && (json.buyerFunding === undefined || plain(json.buyerFunding));
}

function isStartView(json, extra = []) {
  if (!plain(json) || FORBIDDEN_VIEW_KEYS.some((k) => Object.hasOwn(json, k)) || !VIEW_REQUIRED.every((k) => Object.hasOwn(json, k))) return false;
  const allowed = new Set([...VIEW_REQUIRED, ...VIEW_OPTIONAL, ...extra]);
  return Object.keys(json).every((k) => allowed.has(k)) && typeof json.id === 'string' && typeof json.status === 'string'
    && plain(json.terms) && typeof json.termsHash === 'string' && (json.delivery === null || isDelivery(json.delivery)) && typeof json.expiresAt === 'string';
}

function isValidResume(r, d) {
  if (r === null) return isDelegationPair(d);
  if (!plain(r) || typeof r.kind !== 'string') return false;
  if (r.kind === 'begin') return d === null && exactKeys(r, ['kind', 'message', 'scope', 'needsProof']) && typeof r.message === 'string' && plain(r.scope) && typeof r.needsProof === 'boolean';
  if (r.kind === 'failed') return d === null && exactKeys(r, ['kind', 'code', 'freshPurchase']) && typeof r.code === 'string' && typeof r.freshPurchase === 'boolean';
  if (r.kind === 'create-recovery') return d === null && exactKeys(r, ['kind', 'delivery']) && resumeDelivery(r.delivery, 'claimed');
  if (r.kind === 'reuse-delegation') return isDelegationPair(d) && exactKeys(r, ['kind']);
  if (r.kind === 'pending') return isDelegationPair(d) && exactKeys(r, ['kind', 'next', 'identity', 'challenge', 'challengeScope']) && (r.next === 'presentation' || r.next === 'context') && isBundleWrap(r.identity) && isNonce(r.challenge) && isScope(r.challengeScope);
  if (r.kind === 'accepted' || r.kind === 'signed') {
    const keys = r.kind === 'signed' ? ['kind', 'identity', 'challenge', 'challengeScope', 'context', 'agreement', 'delivery'] : ['kind', 'identity', 'challenge', 'challengeScope', 'context', 'agreement'];
    return isDelegationPair(d) && exactKeys(r, keys) && isBundleWrap(r.identity) && isNonce(r.challenge) && isScope(r.challengeScope)
      && exactKeys(r.context, ['vetRefs']) && isVetRefs(r.context.vetRefs) && exactKeys(r.agreement, ['draft']) && plain(r.agreement.draft)
      && (r.kind !== 'signed' || r.delivery === null || resumeDelivery(r.delivery, 'issued'));
  }
  return false;
}

const acceptStart = (json, { status } = {}) => {
  if (isErrorStatus(status)) return isErrorBody(json);
  if (status !== 200 || !isStartView(json, ['start', 'paidWriteFeeCeilingOs']) || typeof json.paidWriteFeeCeilingOs !== 'string' || !POSITIVE_OS.test(json.paidWriteFeeCeilingOs)) return false;
  const s = json.start;
  const over = s?.resume?.kind === 'failed' || s?.resume?.kind === 'create-recovery';
  const walletOk = exactKeys(s?.wallet, ['plannedNonce'])
    && ((over && s.wallet.plannedNonce === null) || (safeInt(s.wallet.plannedNonce) && s.wallet.plannedNonce > 0));
  return exactKeys(s, ['intent', 'listing', 'delegation', 'wallet', 'resume'])
    && exactKeys(s.intent, ['id', 'expiresAt']) && typeof s.intent.id === 'string' && canonicalIso(s.intent.expiresAt)
    && plain(s.listing) && walletOk
    && isValidResume(s.resume, s.delegation);
};
const acceptBegin = (json, { status } = {}) => (isErrorStatus(status) ? isErrorBody(json) : status === 200 && exactKeys(json, ['delegation']) && isDelegationPair(json.delegation));
const acceptDelegation = (json, { status } = {}) => (isErrorStatus(status) ? isErrorBody(json)
  : status === 200 && exactKeys(json, ['challenge', 'challengeScope', 'identity'])
    && exactKeys(json.challenge, ['sessionNonce', 'expiresAt']) && typeof json.challenge.sessionNonce === 'string' && safeInt(json.challenge.expiresAt)
    && isScope(json.challengeScope) && exactKeys(json.identity, ['bundle', 'message']) && plain(json.identity.bundle) && typeof json.identity.message === 'string' && json.identity.message.length > 0);
const acceptPresentation = (json, { status } = {}) => (isErrorStatus(status) ? isErrorBody(json)
  : status === 202 ? isErrorBody(json) && json.error === 'context_attempt_pending'
    : status === 200 && exactKeys(json, ['next', 'challengeScope']) && json.next === 'context' && isScope(json.challengeScope));
const acceptContext = (json, { status } = {}) => (isErrorStatus(status) ? isErrorBody(json)
  : status === 202 ? isErrorBody(json) && (json.error === 'plan_in_progress' || json.error === 'context_attempt_pending')
    : status === 200 && exactKeys(json, ['identity', 'challengeScope', 'context', 'agreement']) && isBundleWrap(json.identity) && isScope(json.challengeScope)
      && exactKeys(json.context, ['vetRefs']) && isVetRefs(json.context.vetRefs) && exactKeys(json.agreement, ['draft']) && plain(json.agreement.draft));
const acceptSign = (json, { status } = {}) => (isErrorStatus(status) ? isErrorBody(json) : status === 200 && isStartView(json) && isDelivery(json.delivery));

function decodeError(status, json, sellerTextLine) {
  const clean = sellerTextLine(json.message || `request failed (${status})`);
  if (json.error === 'session_gone_reapprove') return Object.assign(new Error('The seller session ended or changed. Prepare a new unpaid purchase and approve both its session request proof and start again.'), { code: 'session_gone_reapprove', status });
  if (json.error === 'write-fee-cap') return Object.assign(new Error(clean), { code: 'write-fee-cap', status });
  return Object.assign(new Error(clean), { code: json.error, status, ...(json.cause ? { cause: sellerTextLine(json.cause) } : {}) });
}

// Once a signature was made, the server's advice to go on or do the step again and its word that nothing was signed no longer hold.
const OVERTAKEN = /\b(?:again|continue|nothing|prepare)\b/i;
// A signature that the wallet kept from an earlier Start: a later one may send it `again`, or this was its `last` send. Each holds for
// the step that sends it; a later step says `earlier` while the wallet made no signature of its own in this Start.
const KEPT_SENT = { earlier: 'Earlier in this start your wallet sent a signature it already had, and it does not sign or send it again in this start', again: 'Your wallet sent the signature it already had, and it does not sign or send it again in this start', last: 'Your wallet sent the signature it already had once more, and no further start in this browser signs or sends it' };
const DIRECTS_TO_RECHECK = /open the saved purchase\b[^.;]*[“"]Re-check DACS steps[”"]/i;
// The server's own stop and a pause it saved: the purchase stays as it is and goes on afterwards.
const PAUSES = new Set(['writes_stopped', 'writes_suspended', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']);
const WALLET_CHECK_DEADLINE_MS = 10_000;
const acceptWalletCheck = (json, { status } = {}) => (isErrorStatus(status) ? isErrorBody(json) : status === 200 && exactKeys(json, ['id', 'ready']) && json.ready === true);
function refusedAfterSignature(status, json, sellerTextLine, keptSent) {
  const clean = sellerTextLine(json.message);
  const recheck = json.error === 'seller_suspended' || DIRECTS_TO_RECHECK.test(clean);
  const reason = clean.split(/(?<=[.;])\s+/).filter((part) => !OVERTAKEN.test(part) && !DIRECTS_TO_RECHECK.test(part)).join(' ').replace(/[\s.;]+$/, '');
  const shown = json.error === 'seller_refused' && /^[a-z0-9_]{1,64}$/.test(json.cause ?? '') ? json.cause : json.error;
  // A Start that ran out and a step that waited too long behind another one end nothing.
  const stands = json.error === 'purchase_busy' || (json.error === 'intent_refused' && clean.startsWith('this purchase start expired'));
  const nextStep = PAUSES.has(json.error) ? 'This purchase is paused, and it goes on from its saved steps after the stop.'
    : stands ? 'Open the saved purchase to see where it stands.'
    : recheck ? 'Open the saved purchase and use “Re-check DACS steps”.' : 'End this purchase and prepare a new one.';
  return Object.assign(new Error(`The server refused this step (${shown})${reason && `: ${reason}`}. ${KEPT_SENT[keptSent] ?? 'Your wallet already made a signature in this start, and it does not sign or send it again in this start'}. Nothing was paid. ${nextStep}`),
    { code: json.error, status, ...(json.cause ? { cause: sellerTextLine(json.cause) } : {}) });
}

async function refusalForNotApproved(gate, purchaseId, purpose, message, byBuyer = false) {
  const empty = typeof gate.walletRecordsEmpty === 'function' ? await gate.walletRecordsEmpty(purchaseId, purpose, message) : false;
  const why = byBuyer ? 'step 1 was not approved' : 'the purchase was not approved in time';
  const text = empty
    ? `Nothing was sent: ${why} and the purchase will run out on the server.`
    : `Outcome unknown for purchase ${purchaseId}: wallet records could not be confirmed empty for this purchase. Check purchase ${purchaseId} status before starting again (${why}).`;
  return Object.assign(new Error(text), { code: 'not_approved_in_time', field: 'rejected', notSent: empty, ...(!empty ? { outcomeUnknown: true } : {}) });
}

function refusalForStep2NotApproved(purchaseId) {
  return Object.assign(
    new Error(`Step 2 was not approved. Nothing was paid, but the order record may already exist. Keep the order number ${purchaseId} and check its status before you start again.`),
    { code: 'not_approved_in_time', field: 'rejected', notSent: false },
  );
}

export async function runStart({
  id, token, address, gate, api, origin, sdk = false, boundedJson, sellerTextLine,
  stage5 = null, recheck = null, log = () => {}, now = () => Date.now(),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  setTimer = defaultSetTimer,
}) {
  if (typeof sdk !== 'boolean') throw new IntentMismatch('profile', 'the wallet profile is unknown; nothing is signed');
  if (typeof boundedJson !== 'function' || typeof sellerTextLine !== 'function') throw new TypeError('runStart requires boundedJson and sellerTextLine functions');
  const base = `/portal/api/purchase/${encodeURIComponent(id)}/intent`;

  const acceptStartFor = (json, info) => acceptStart(json, info) && (isErrorStatus(info?.status) || json.id === id);
  const acceptSignFor = (json, info) => acceptSign(json, info) && (isErrorStatus(info?.status) || json.id === id);

  const isSignedSend = (body) => Boolean(body && (body.buyerProofSignature !== undefined || body.delegationSignature !== undefined || body.signature !== undefined || body.agreementSignature !== undefined));
  let signatureMade = false; // in this Start
  let keptSent; // the member of KEPT_SENT that a refusal names, none once the wallet made a signature in this Start
  let newlyMade = false; // whether it did
  const signedUnknown = (stage, error, what = 'Connection lost') => {
    const msg = `${what} after signing (${stage}): outcome unknown, nothing is signed again. Check purchase ${id} status before starting again.`;
    log(msg, 'warn');
    return Object.assign(new Error(msg), { code: error?.code ?? 'bounded_shape', cause: error, ...(error?.status !== undefined ? { status: error.status } : {}), outcomeUnknown: true });
  };
  async function postRaw(stage, body, accept, deadlineMs) {
    const signedSend = isSignedSend(body);
    let reply;
    try {
      reply = await boundedJson(`${base}/${stage}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        maxBytes: MAX_BYTES, deadlineMs, accept, credentials: 'same-origin',
      });
    } catch (error) {
      if (signedSend) throw signedUnknown(stage, error);
      if (error?.code === 'bounded_timeout') {
        const msg = (stage === 'presentation' || stage === 'context')
          ? `Stage 3 timed out: outcome unknown; nothing is signed again. Check purchase ${id} status before starting again.`
          : `Request timed out (${stage}): outcome unknown. Check purchase ${id} status before starting again.`;
        log(msg, 'warn');
        throw Object.assign(new Error(msg), { code: 'bounded_timeout', cause: error, outcomeUnknown: true });
      }
      throw error;
    }
    if (!reply || !Number.isInteger(reply.status) || !accept(reply.json, { status: reply.status })) {
      const err = Object.assign(new Error('unexpected stage response shape'), { code: 'bounded_shape', status: reply?.status });
      throw signedSend ? signedUnknown(stage, err) : err;
    }
    if (isErrorStatus(reply.status)) {
      if (signatureMade && reply.status < 500) throw refusedAfterSignature(reply.status, reply.json, sellerTextLine, keptSent);
      const refusal = decodeError(reply.status, reply.json, sellerTextLine);
      throw signatureMade ? signedUnknown(stage, refusal, 'The server failed') : refusal;
    }
    return reply;
  }
  async function postOk(stage, body, accept, deadlineMs) {
    const reply = await postRaw(stage, body, accept, deadlineMs);
    if (reply.status === 200) return reply.json;
    const err = Object.assign(new Error(`unexpected stage status ${reply.status}`), { code: 'bounded_shape', status: reply.status });
    throw isSignedSend(body) ? signedUnknown(stage, err) : err;
  }
  // Gives `error` the purchase as it is saved now, read once, so that the page draws it before it offers a button again.
  async function withSavedView(error) {
    if (typeof api !== 'function') return error;
    let cancel = () => {};
    const view = await Promise.race([
      Promise.resolve().then(() => api(`/portal/api/purchase/${encodeURIComponent(id)}/view`, { token })).catch(() => null),
      new Promise((resolve) => { cancel = setTimer(() => resolve(null), VIEW_READ_TIMEOUT_MS); }),
    ]).finally(() => cancel());
    if (view && typeof view === 'object' && view.id === id) error.view = view;
    return Object.assign(error, { viewRead: true });
  }
  // The preflight and the final check use the same reviewed draft and hash.
  let reviewed = null, reviewDeadline;
  async function checkSignature(step, message, details) {
    const { intent } = started.start;
    const binding = { id, wallet: address, termsHash: started.termsHash, contentHash: started.terms.listing.contentHash };
    const agreement = step === 'agreement' ? reviewed : null;
    if (step === 'agreement' && (!agreement || details?.agreementHash !== agreement.agreementHash)) {
      throw Object.assign(new Error('The reviewed Agreement changed. Check the saved purchase.'), { notAsked: true });
    }
    const request = agreement ? { agreement } : { signature: { ...binding, step, message, ...details } };
    let reply = null;
    const sentAt = now();
    try {
      reply = await boundedJson(`/portal/api/purchase/${encodeURIComponent(id)}/wallet-check`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, intent: intent.id, ...request }),
        maxBytes: MAX_BYTES, deadlineMs: WALLET_CHECK_DEADLINE_MS, accept: acceptWalletCheck, credentials: 'same-origin',
      });
    } catch { /* Without an answer the step stays held. */ }
    const at = now(), answered = reply && acceptWalletCheck(reply.json, { status: reply.status });
    const expires = agreement ? reviewDeadline : Date.parse(intent.expiresAt);
    if (answered && reply.status === 200 && reply.json.id === id && at < expires && at >= sentAt && at - sentAt < WALLET_CHECK_DEADLINE_MS) return true;
    const code = !(at < expires) ? 'expired' : answered && isErrorStatus(reply.status) ? reply.json.error : 'wallet_check_failed';
    const state = code === 'recovery_held' ? 'This purchase is on hold. Check the linked wallet.'
      : code === 'writes_stopped' ? 'Purchase writes are stopped.'
        : PAUSES.has(code) || code === 'seller_suspended' ? 'This purchase is paused.'
          : code === 'expired' ? 'The Start or Agreement expired.'
            : ['invalid_state', 'intent_refused'].includes(code) ? 'The saved step, purchase or wallet link changed or expired.'
              : 'Purchase status is unknown.';
    throw await withSavedView(Object.assign(new Error(`${state} Your wallet was not asked to sign. Check the saved purchase.`), { code, state, notAsked: true }));
  }
  let signatureStarted = false;
  // Preserves typed HTTP refusals (such as 409 write-fee-cap or session_gone_reapprove) thrown inside a signed submit callback.
  async function withStageSubmit(run, post) {
    let stageError = null;
    try {
      return await run(async (sig, kept) => {
        // A submit without a signature sends none, so what is said of a kept one stays.
        const signed = sig !== undefined;
        if (signed) { signatureStarted = signatureMade = true; newlyMade ||= !kept; keptSent = kept; }
        try { return await post(sig); } catch (error) { stageError = signed ? await withSavedView(Object.assign(error, { signatureSent: true })) : error; throw error; } finally { if (signed) keptSent = newlyMade ? undefined : 'earlier'; }
      });
    } catch (error) {
      throw stageError ?? error;
    }
  }

  // Only the buyer's own Reject ends the purchase, not a replaced, locked, escaped, scripted or expired dialog.
  async function declineStart(error) {
    if (!error?.byBuyer) return null;
    const answer = await api(`/portal/api/purchase/${encodeURIComponent(id)}/decline`, { token, page: 'start' })
      .catch((refused) => { log(`This purchase may still be open: ${sellerTextLine(refused?.message ?? '')}`); return null; });
    if (!answer?.ended) return null;
    log(sellerTextLine(answer.ended.text));
    return answer;
  }

  async function runCreate(view, start, recovery = false) {
    const result = await stage5({ id, token, address, gate, api, origin, view, start, ...(recovery && { recovery }) });
    const current = result?.view;
    const pending = recovery ? view.status === 'agreement_pending' && result?.answer !== 'retired'
      : pendingClaim(current) || (result?.kind === 'create' && current === null);
    if (recovery && result?.code === 'start_superseded') log('Another Start is active. The recovery dialog was not opened.');
    else if (pending) {
      const outcome = recovery ? result?.answer : result?.outcome;
      const message = outcome === 'submitted' ? 'The Agreement request was submitted and is waiting for confirmation.'
        : outcome === 'refused' ? 'The Agreement request was refused.'
        : outcome === 'rejected' ? 'Your wallet signed the Agreement request but did not send it.'
        : outcome === 'signed-held' ? 'The signed Agreement request is held. No broadcast is recorded.'
        : outcome === 'pending-retirement' ? 'Withdrawal of the Agreement request is pending.'
        : 'The Agreement outcome is unknown.';
      log(`${message} This purchase stays on hold. Check its status again.`, 'warn');
    }
    return result;
  }

  const started = await postOk('start', { token, address, buyerClick: true }, acceptStartFor, DEADLINE_SIGNED_MS);
  const resume = started.start.resume;
  if (resume?.kind === 'failed') {
    const fresh = resume.freshPurchase === true;
    const err = new IntentMismatch('bootstrap', fresh ? 'this purchase bootstrap ended; prepare a fresh purchase' : 'this purchase bootstrap ended; no fresh purchase is offered');
    err.freshPurchase = fresh;
    err.bootstrapCode = sellerTextLine(resume.code);
    throw err;
  }
  if (resume?.kind === 'create-recovery') {
    if (!stage5) return recheck ? await recheck() : started;
    log('This can take up to about 40 seconds.');
    return await runCreate(started, started.start, true);
  }
  if (resume?.kind === 'resign-delegation') throw new IntentMismatch('delegation', 'resigning a delegation for an existing purchase is not supported');
  if (started.status !== 'agreement_pending') throw new IntentMismatch('purchase', 'this purchase is no longer awaiting an Agreement');
  const fence = gate.beginStart(address, checkSignature);
  try {
    signatureStarted = resume?.kind === 'reuse-delegation' || resume?.kind === 'pending' || resume?.kind === 'accepted' || resume?.kind === 'signed'
      || (resume?.kind === 'begin' && resume.needsProof === false);

    let startData = started.start;
    if (resume?.kind === 'begin') {
      try {
        const beginAnswer = await withStageSubmit(
          (submit) => gate.beginProof(started, { start: started.start, fence, submit }),
          (buyerProofSignature) => postOk('begin', { token, intent: started.start.intent.id, ...(buyerProofSignature !== undefined ? { buyerProofSignature } : {}) }, acceptBegin, DEADLINE_SIGNED_MS),
        );
        gate.owned(fence);
        if (!isDelegationPair(beginAnswer?.delegation)) throw new IntentMismatch('delegation', 'begin returned no valid delegation draft');
        startData = { ...started.start, delegation: beginAnswer.delegation, resume: null };
      } catch (error) {
        if (error?.name === 'IntentMismatch' && error.field === 'rejected') {
          const declined = await declineStart(error);
          if (declined) return declined;
          throw resume.needsProof === true ? await refusalForNotApproved(gate, started.id, 'delegation', resume.message, error.byBuyer === true) : refusalForStep2NotApproved(started.id);
        }
        throw error;
      }
    }

    if (!isDelegationPair(startData.delegation)) throw new IntentMismatch('delegation', 'the Start carries no delegation draft');
    const intent = await buildIntent({ view: started, start: startData, wallet: address, now: now(), sdk, sameWireProfile: gate.sameWireProfile, tp1IdentityRecord: gate.tp1IdentityRecord, paidWriteFeeCeilingOs: started.paidWriteFeeCeilingOs });
    gate.owned(fence);
    log('Review step 2 of 2 in your wallet to approve this purchase start.');
    let approved;
    try {
      approved = await gate.open(intent, { start: fence });
    } catch (error) {
      if (error?.name === 'IntentMismatch' && error.field === 'rejected') {
        const declined = await declineStart(error);
        if (declined) return declined;
        throw refusalForStep2NotApproved(started.id);
      }
      throw error;
    }
    const stillLive = gate.captureLive(), recordId = approved.record;

    async function pollPresentation(expectedTime) {
      for (;;) {
        stillLive();
        if (now() >= approved.expiresAt) throw new IntentMismatch('expiry', 'the purchase start expired while waiting for identity acceptance');
        await wait(POLL_INTERVAL_MS);
        stillLive();
        const reply = await postRaw('presentation', { token, intent: recordId }, acceptPresentation, DEADLINE_UNSIGNED_STAGE3_MS);
        stillLive();
        if (reply.status === 200) {
          if (reply.json.challengeScope.generatedAt !== expectedTime) throw new IntentMismatch('agreement', 'the presentation challenge time changed');
          return reply.json;
        }
        log(sellerTextLine(reply.json.message || 'Identity acceptance still pending; polling again.'));
      }
    }

    async function signAndFinish(draft) {
      log(`Agreement checked: deliverable ${sellerTextLine(approved.agreement.deliverable.hash)}.`);
      const bytes = canonicalJson(draft);
      reviewDeadline = Math.min(approved.expiresAt, draft.terms.deadline);
      reviewed = { id, wallet: address, termsHash: approved.termsHash, contentHash: approved.listing.contentHash,
        agreementHash: await sha256Hex(bytes), draft: JSON.parse(bytes) };
      await checkSignature('agreement', null, reviewed);
      stillLive();
      const sigRes = await withStageSubmit(
        (submit) => gate.signAgreement(draft, { submit }),
        (agreementSignature) => postOk('sign', { token, intent: recordId, agreementSignature }, acceptSignFor, DEADLINE_SIGNED_MS),
      );
      stillLive();
      return stage5 ? await runCreate(sigRes.submitted, startData) : (recheck ? await recheck() : sigRes.submitted);
    }

    async function runContextAndSign(expectedBundle, expectedTime) {
      let ctx;
      for (;;) {
        stillLive();
        if (now() >= approved.expiresAt) throw new IntentMismatch('expiry', 'the purchase start expired while waiting for context');
        const reply = await postRaw('context', { token, intent: recordId }, acceptContext, DEADLINE_UNSIGNED_STAGE3_MS);
        stillLive();
        if (reply.status === 200) { ctx = reply.json; break; }
        if (reply.json.error === 'context_attempt_pending') {
          const msg = sellerTextLine(reply.json.message || 'Context attempt is pending; read back the purchase status.');
          log(msg, 'warn');
          throw Object.assign(new Error(msg), { code: 'context_attempt_pending', status: 202, readbackOnly: true });
        }
        log(sellerTextLine(reply.json.message || 'Agreement plan still running; polling again.'));
        await wait(POLL_INTERVAL_MS);
      }
      if (canonicalJson(ctx.identity.bundle) !== canonicalJson(expectedBundle)) throw new IntentMismatch('identity', 'the context identity bundle differs from the retained presentation');
      if (ctx.challengeScope.generatedAt !== expectedTime) throw new IntentMismatch('agreement', 'the context challenge time differs from the retained time');
      gate.noteChallengeGeneratedAt(ctx.challengeScope.generatedAt);
      await gate.checkVetRefs(ctx.context.vetRefs, ctx.agreement.draft);
      stillLive();
      return signAndFinish(ctx.agreement.draft);
    }

    const kind = resume?.kind ?? null;
    if (kind === 'signed' || kind === 'accepted' || kind === 'pending') {
      gate.noteDelegation();
      gate.noteChallengeGeneratedAt(resume.challengeScope.generatedAt);
      await gate.noteIdentity(resume.identity.bundle, { challengeNonce: resume.challenge.sessionNonce });
      if (kind === 'pending') {
        stillLive();
        if (resume.next === 'presentation') {
          const first = await postRaw('presentation', { token, intent: recordId }, acceptPresentation, DEADLINE_UNSIGNED_STAGE3_MS);
          stillLive();
          if (first.status === 202) await pollPresentation(resume.challengeScope.generatedAt);
          else if (first.json.challengeScope.generatedAt !== resume.challengeScope.generatedAt) throw new IntentMismatch('agreement', 'the presentation challenge time changed');
        }
        return await runContextAndSign(resume.identity.bundle, resume.challengeScope.generatedAt);
      }
      await gate.checkVetRefs(resume.context.vetRefs, resume.agreement.draft);
      if (kind === 'accepted') { stillLive(); return await signAndFinish(resume.agreement.draft); }
      await gate.noteAgreement(resume.agreement.draft);
      stillLive();
      const view = await postOk('sign', { token, intent: recordId }, acceptSignFor, DEADLINE_SIGNED_MS);
      stillLive();
      return stage5 ? await runCreate(view, startData) : (recheck ? await recheck() : view);
    }

    let delAnswer;
    if (kind === 'reuse-delegation') {
      gate.noteDelegation();
      delAnswer = await postOk('delegation', { token, intent: recordId }, acceptDelegation, DEADLINE_SIGNED_MS);
      stillLive();
    } else {
      const delRes = await withStageSubmit(
        (submit) => gate.signDelegation(startData.delegation.payload, { message: startData.delegation.message, submit }),
        (delegationSignature) => postOk('delegation', { token, intent: recordId, delegationSignature }, acceptDelegation, DEADLINE_SIGNED_MS),
      );
      stillLive();
      delAnswer = delRes.submitted;
    }

    gate.noteChallengeGeneratedAt(delAnswer.challengeScope.generatedAt);
    try {
      await gate.checkChallenge(delAnswer.challenge, delAnswer.identity.bundle);
    } catch (error) {
      if (safeInt(delAnswer.challenge?.expiresAt) && now() >= delAnswer.challenge.expiresAt) {
        stillLive();
        await postRaw('presentation', { token, intent: recordId }, acceptPresentation, DEADLINE_SIGNED_MS).catch(() => {});
        stillLive();
      }
      throw error;
    }
    stillLive();
    const presRes = await withStageSubmit(
      (submit) => gate.signIdentity(delAnswer.identity.bundle, { message: delAnswer.identity.message, submit }),
      (signature) => postRaw('presentation', { token, intent: recordId, signature }, acceptPresentation, DEADLINE_SIGNED_MS),
    );
    stillLive();
    if (presRes.submitted.status === 202) await pollPresentation(delAnswer.challengeScope.generatedAt);
    else if (presRes.submitted.json.challengeScope.generatedAt !== delAnswer.challengeScope.generatedAt) throw new IntentMismatch('agreement', 'the presentation challenge time changed');
    return await runContextAndSign(delAnswer.identity.bundle, delAnswer.challengeScope.generatedAt);
  } catch (error) {
    if (signatureStarted && error?.name === 'IntentMismatch' && !error.outcomeUnknown && !error.signatureNotKept) {
      throw Object.assign(new IntentMismatch(error.field, `Outcome unknown for purchase ${id}: ${error.message.replace(/^Nothing was signed:\s*/i, '')}. Nothing is signed again. Check purchase ${id} status before starting again.`, { prefix: '' }), { outcomeUnknown: true });
    }
    throw error;
  } finally {
    gate.finish(fence);
  }
}
