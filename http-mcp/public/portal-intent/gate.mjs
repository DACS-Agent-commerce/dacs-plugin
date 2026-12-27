// Wallet-side gate for one approved purchase intent (DACS_INTENT_APPROVAL=on).
//
// It wraps the embedded wallet UI's approve(request) for exactly one SDK
// session (sdk-provider.mjs createSdkWalletSession). Outside a Start every
// request goes to the normal dialog unchanged. During a Start:
//  - the buyer sees one dialog with the intent in plain words (intent.mjs);
//  - each later signature is allowed only for a message this gate derived
//    itself from a structured draft it checked against the intent, once, for
//    this wallet address, before the intent expires;
//  - the one covered wallet write (the Agreement CREATE) is allowed only when
//    the wallet's own approval request matches the intent and the Agreement
//    this gate checked, within the fee ceiling and at the planned nonce, and
//    the session issues it only if no drop happened since (fenceJournal);
//  - anything else is refused without a dialog, and the reason is kept.
// The intent lives only in this gate's memory: a lock, a new session, a
// reload, the end of the Start, a newer Start (in this tab or, through
// announce/peerStarted, another tab with the same wallet) drops it, and the
// next Start asks again. Every drop advances a generation: a dialog, a check,
// a signature or an approved write still pending from an older Start can
// neither revive its intent, nor sign under the newer one, nor be issued.
// A step whose signature the wallet kept is not signed again: when the server
// still asks for exactly that message, one Start sends the kept signature once,
// and it goes out at most twice in all.
// The one exception to "derived and checked" is the operator RPC auth
// signatures the SDK session makes inside the Agreement CREATE request
// (intent.mjs OPERATOR_AUTH_SIGNATURES): the wallet builds those bytes itself
// from its address and clock, and the dialog lists them. Until the session
// issues the CREATE, fenceSdk holds every step of that request to this Start:
// each SDK signature, node request and source phase (except the lease
// release) is checked before it starts and again before its answer is used.
// A dropped or expired Start gets nothing more signed and no new request,
// except lease release; an in-flight request and its SDK retries cannot be
// recalled. Its answer is discarded. The Start gets no write
// dialog, and no issuance. Once issued, the CREATE is broadcast once and read
// back as before; a later drop changes nothing about it.
// beginStart hands out the one token that owns this gate until the next Start,
// a drop or its own finish: an older Start neither opens, uses nor ends a newer
// one. On testnet the caller first shows this gate the seller's challenge, the
// purchase's challenge time and the seller-signed Vet references; the identity,
// the Agreement and the claim of its CREATE are signed only for what was checked.
import {
  IntentMismatch, describeIntent, describeRecovery, identityMessage, delegationMessage, agreementMessage,
  anchorAuthorizationMessage, brokerChallengeMessage, checkAgreementCreate, checkPaymentRoom, createFeeLimit, TP1_KIND,
  canonicalJson, sha256Hex, checkSellerChallenge, createClaimMessage,
  OPERATOR_AUTH_SIGNATURES, OPERATOR_AUTH_TOTAL, TP1_BROADCAST_CLAIM_AUTH_SIGNATURES,
} from './intent.mjs';
import { approvalRevision, beginProofRevision, effectFor } from './effect-context.mjs';

export const INTENT_APPROVAL_METHOD = 'approvePurchaseIntent';
export const BEGIN_PROOF_APPROVAL_METHOD = 'approveSessionBeginProof';
// What one tab tells the others when it opens a Start (start.mjs channel).
export const START_ANNOUNCEMENT = 'dacs-chatgpt-plugin/start-intent/opened/v1';
// Requests that only sign a message; every other approval is for a wallet write.
const MESSAGE_METHODS = ['sign', 'getWeb2IdentityProofPayload'];
const RETAINED_SIGNATURE_PREFIX = 'Submit the retained signature for message hash ';
const BEGIN_PROOF_PREFIX = 'dacs-session-begin:v1:';
const BEGIN_ROUTE = '/dacs/v1/sessions/begin';
// The steps a new Start asks for again while the server holds no signature for them.
const START_STEPS = ['begin', 'delegation', 'identity', 'agreement'];
// The last record of a kept signature that may be sent once more: none of them says that the server answered. A wallet lane
// holds 64 records (MAX_LANE_RECORDS), and a send needs two of them.
const SEND_AGAIN = ['signed', 'signed-held', 'dispatch-withheld', 'dispatch-started', 'dispatch-unknown'];
const LANE_ROOM = 62;
// A message goes out at most twice in all, counted in the wallet's own records. The wallet counts again under its lock.
const MESSAGE_SENDS = 2;
const SENT_TWICE = 'Your wallet may have sent its signature for this step twice, but the server did not have it when this start began. The wallet does not sign or send it again, so this start cannot go on. Nothing was paid. End this purchase and prepare a new one.';
const NOT_KEPT = 'Your wallet already signed this step once, but the server did not have the signature when this start began. The wallet does not sign or send it again, so this start cannot go on. Nothing was paid. End this purchase and prepare a new one.';
const HEX64 = /^[0-9a-f]{64}$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const JOB_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const LISTING_ID = /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/;
const PURCHASE_ID = /^pur_[A-Za-z0-9_-]{1,64}$/;
const RECORD_ID = /^[A-Za-z0-9_-]{16,64}$/;
const ADDRESS = /^0x[0-9a-f]{64}$/;
const DID = /^did:demos:agent:[0-9a-f]{64}$/;
const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const exactKeys = (v, keys) => plain(v) && JSON.stringify(Object.keys(v).sort()) === JSON.stringify(keys);
const safeInt = (v) => Number.isSafeInteger(v) && !Object.is(v, -0);
const canonicalIso = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v;
const RECOVERY_ANSWERS = new Set(['signed-held', 'broadcast-unknown', 'readback_only', 'pending-retirement', 'retired']);
export { OPERATOR_AUTH_SIGNATURES, OPERATOR_AUTH_TOTAL };

// announce(message): optional, tells other tabs a Start is opening.
// sameWireProfile and tp1IdentityRecord: the approved testnet profile's comparator and record.
export function createIntentGate({ approve, checkDelegation = null, sameWireProfile = null, tp1IdentityRecord = null, now = () => Date.now(), announce = null, claimSignature = null, checkSignature = null } = {}) {
  if (typeof approve !== 'function') throw new TypeError('createIntentGate needs the wallet approve function');
  let session = null;
  let intent = null;
  let revision = null;
  let generation = 0; // advances on every open and every drop
  let opening = null; // the wallet of an open() still waiting for its dialog
  let used = new Set();
  let permit = null; // { step, message, address, expiresAt? } for the one non-TP-1 signature in flight
  let messageToken = null; // active per-invocation token for one TP-1 message or begin proof pass
  const pendingSigns = new Set(); // in-flight TP-1 sign tokens, kept until session.request settles
  let holder = null; // the token of the Start that owns this gate (beginStart)
  let resentIn = null; // the Start that sent a kept signature. Not reset by a drop: each Start is a new token
  // Testnet only: the checked seller challenge with its identity message, whether that
  // presentation was attempted, the retained challenge time and the checked Agreement draft.
  let presentation = null;
  let presented = false;
  let challengeTime = null;
  let vetted = null;
  let create = null; // { agreementHash } once the Agreement is checked
  let bundleHash = null;
  let presentedAt = null;
  let agreementHash = null, claimedDelivery = null;
  let spentOs = 0n;
  let refusal = null;
  let sdkError = null; // the session's EmbeddedWalletError class, once fenceSdk ran
  // Generation of the covered write this gate approved, until the session
  // issues it. Not reset by a drop: a drop is what it is checked against.
  let issuing = null;
  // The scope of the Agreement CREATE request in flight (coverCreate), until
  // the wallet answers it. Not reset by a drop either, for the same reason.
  let createRequest = null;

  const live = () => Boolean(session && !session.isLocked() && session.getPublicAccount()?.address === intent?.wallet);
  function end() {
    generation += 1;
    intent = null;
    revision = null;
    opening = null;
    holder = null;
    presentation = null;
    presented = false;
    challengeTime = null;
    vetted = null;
    used = new Set();
    permit = null;
    if (messageToken) messageToken.revoked = true;
    messageToken = null;
    create = null;
    bundleHash = null;
    presentedAt = null;
    agreementHash = null;
    claimedDelivery = null;
    spentOs = 0n;
  }
  // Throws when a newer Start or a drop happened since `mine` was taken.
  function alive(mine) {
    if (mine !== generation) throw new IntentMismatch('superseded', 'a newer purchase start, a lock or another tab replaced this one; start again');
  }
  const unknownMismatch = (field, id, reason) => Object.assign(new IntentMismatch(field, `Outcome unknown for purchase ${id}: ${reason}. Nothing is signed again. Check purchase ${id} status before starting again.`, { prefix: '' }), { outcomeUnknown: true });
  // Throws unless `start` is the Start that owns this gate now.
  function owned(start) {
    if (!start || start !== holder) alive(null);
  }
  function current(step) {
    if (!intent) throw new IntentMismatch('intent', 'no purchase start is approved in this wallet session');
    if (now() >= intent.expiresAt) { end(); throw new IntentMismatch('expiry', 'the approved purchase start expired; start again'); }
    if (!live()) { end(); throw new IntentMismatch('wallet', 'the wallet was locked or replaced; start again'); }
    if (step && !intent.steps.includes(step)) throw new IntentMismatch('step', `this purchase start does not cover ${step}`);
    if (step && used.has(step)) throw new IntentMismatch('step', `${step} was already signed under this approval`);
    return intent;
  }

  function tokenAlive(tok, requireConsented) {
    if (!tok || tok !== messageToken || tok.revoked || tok.mine !== generation) return false;
    if (requireConsented && !tok.consented) return false;
    if (tok.expiresAt !== undefined && !(safeInt(tok.expiresAt) && now() < tok.expiresAt)) return false;
    if (tok.proof) {
      return Boolean(tok.fence && tok.fence === holder && session && !session.isLocked() && session.getPublicAccount()?.address === tok.wallet && !used.has(tok.step));
    }
    return Boolean(intent && now() < intent.expiresAt && live() && tok.revision === revision && intent.steps.includes(tok.step) && !used.has(tok.step));
  }

  function assertTokenReady(tok) {
    if (tok.proof) {
      owned(tok.fence);
      alive(tok.mine);
      if (tok !== messageToken || tok.revoked) throw new IntentMismatch('step', 'this signature request is no longer active');
      if (!session || session.isLocked() || session.getPublicAccount()?.address !== tok.wallet) throw new IntentMismatch('wallet', 'the wallet was locked or replaced; start again');
      if (!safeInt(tok.expiresAt) || now() >= tok.expiresAt) throw new IntentMismatch('expiry', 'the time to sign the session request proof is over');
      if (used.has(tok.step)) throw new IntentMismatch('step', `${tok.step} was already used under this approval`);
      return;
    }
    alive(tok.mine);
    current(tok.step);
    if (tok !== messageToken || tok.revoked) throw new IntentMismatch('step', 'this signature request is no longer active');
    if (tok.expiresAt !== undefined && !(safeInt(tok.expiresAt) && now() < tok.expiresAt)) throw new IntentMismatch('expiry', `the time to sign ${tok.step} is over`);
  }

  // Resolves false for an empty lane. `step`: the step the server asks for now. With the wallet's own record of it, the server did
  // not keep that signature: resolves `again`, or `last` for its last send, when this Start may send it once more, else throws, as for any other record.
  async function readLane(lane, operationId, rev, hash, step) {
    let answer;
    try { answer = await session.request({ method: 'readEffectHistory', params: [{ lane }] }); }
    catch { answer = null; }
    if (answer?.success !== true || !plain(answer.data)) throw unknownMismatch('step', operationId, 'wallet signature history could not be read');
    const h = answer.data;
    if (exactKeys(h, ['hash', 'identity', 'lane', 'records']) && h.lane === lane && h.identity === null && h.hash === null && Array.isArray(h.records) && h.records.length === 0) return false;
    if (h.lane === lane && h.identity?.operationId === operationId && h.identity?.approvalRevision === rev && h.hash === hash && Array.isArray(h.records) && h.records.length > 0) {
      if (START_STEPS.includes(step) && h.records.some((record) => record?.kind === 'signed')) {
        const count = (kind) => h.records.filter((record) => record?.kind === kind).length, sent = count('dispatch-started') - count('dispatch-withheld');
        // `holder`: a purchase start opened without the token of a Start sends none.
        if (sent < MESSAGE_SENDS && holder && resentIn !== holder && SEND_AGAIN.includes(h.records.at(-1).kind) && h.records.length <= LANE_ROOM) return sent + 1 < MESSAGE_SENDS ? 'again' : 'last';
        throw Object.assign(new IntentMismatch('step', sent < MESSAGE_SENDS ? NOT_KEPT : SENT_TWICE, { prefix: '' }), { signatureNotKept: true });
      }
      throw unknownMismatch('step', operationId, 'this message already has a wallet record');
    }
    throw unknownMismatch('step', operationId, 'the wallet signature history does not match this purchase request');
  }
  const laneEmpty = (tok) => Boolean(session && !session.isLocked()) && readLane(tok.lane, tok.operationId, tok.revision, tok.hash).then(() => true, () => false);
  // The step's one wallet request: its signature, or the kept one sent once more without a signature.
  function requestStep(tok, effect, confirm) {
    effect = Object.freeze({ ...effect, async approvalRefresh() {
      if (!tokenAlive(tok, true) || tok.dispatched) return false;
      try { await confirm(); } catch (error) {
        tok.revoked = true;
        tok.held = error;
        return false;
      }
      return tokenAlive(tok, true) && !tok.dispatched;
    } });
    tok.armed = true;
    pendingSigns.add(tok);
    if (!tok.kept) return session.request({ method: 'sign', params: [tok.message], effect });
    resentIn = holder;
    return session.request({ method: 'resumeEffect', params: [{ lane: tok.lane }], effect });
  }

  // The session's approval seam. Pass-through unless a Start is active.
  async function gatedApprove(request) {
    // A kept signature is sent only for the step this Start armed it for; every other such request is refused, whatever the Start state.
    if (!(messageToken?.kept && messageToken.armed) && request?.method === 'sign' && typeof request.message === 'string' && request.message.startsWith(RETAINED_SIGNATURE_PREFIX)) {
      if (messageToken) messageToken.revoked = true;
      refusal = new IntentMismatch('step', 'a retained wallet signature is never sent again; read back the purchase status instead');
      return false;
    }
    // The session runs one write at a time and issues each right after its
    // own approval, so a write approval replaces any earlier one.
    if (!MESSAGE_METHODS.includes(request?.method)) issuing = null;
    // A write inside this Start's CREATE request after the Start was dropped
    // gets no dialog: it is refused as the session's own error.
    if (createRequest && sdkError && !MESSAGE_METHODS.includes(request?.method)) holdCreate(createRequest, sdkError);
    // Handle pending and revoked TP-1 message/proof requests before the no-intent fallback.
    if (messageToken) {
      const tok = messageToken;
      try {
        if (request?.method !== 'sign') throw new IntentMismatch('step', 'only the armed purchase signature may run now');
        if (!tok.armed || tok.consented || tok.revoked) throw new IntentMismatch('step', 'no fresh wallet signature permit is armed for this request');
        if (request.message !== (tok.kept ? RETAINED_SIGNATURE_PREFIX + tok.hash : tok.message) || request.address !== tok.wallet) throw new IntentMismatch('bytes', 'the wallet was asked to sign bytes it did not derive for this purchase');
        assertTokenReady(tok);
        tok.armed = false;
        tok.consented = true;
        return true;
      } catch (error) {
        tok.revoked = true;
        refusal = error instanceof IntentMismatch ? error : new IntentMismatch('internal', 'the request could not be checked');
        return false;
      }
    }
    if (!intent) {
      if ([...pendingSigns].some((t) => t.revoked && request?.method === 'sign' && request.message === t.message && request.address === t.wallet)) {
        refusal = new IntentMismatch('step', 'no fresh wallet signature permit is armed for this request');
        return false;
      }
      if (opening !== null) {
        refusal = new IntentMismatch('step', 'no wallet signature is armed while opening a purchase start');
        return false;
      }
      return approve(request);
    }
    try {
      current();
      const mine = generation;
      if (request?.method === 'sign') {
        if (!permit || request.message !== permit.message || request.address !== permit.address) throw new IntentMismatch('bytes', 'the wallet was asked to sign bytes it did not derive for this purchase');
        current(permit.step);
        // A deadline that is not a whole number of milliseconds never compares as reached, so it refuses too.
        if (permit.expiresAt !== undefined && !(Number.isSafeInteger(permit.expiresAt) && now() < permit.expiresAt)) throw new IntentMismatch('expiry', `the time to sign ${permit.step} is over`);
        permit.consented = true;
        used.add(permit.step);
        permit = null;
        return true;
      }
      if (request?.method === 'sendTransaction' && request.content?.kind !== undefined) {
        if (!create || used.has('agreementCreate')) throw new IntentMismatch('write', 'no wallet write is expected now');
        current('agreementCreate');
        if (request.address !== intent.wallet) throw new IntentMismatch('parties', 'the wallet write is for a different wallet');
        if (intent.profile === TP1_KIND) checkPaymentRoom(intent, request.content.debit, spentOs);
        const { chargedOs } = await checkAgreementCreate(intent, request.content, { agreementHash: create.agreementHash, spentOs, tp1IdentityRecord });
        alive(mine);
        current('agreementCreate');
        spentOs += chargedOs;
        used.add('agreementCreate');
        create = null;
        issuing = mine;
        return true;
      }
      throw new IntentMismatch('step', `the wallet was asked for ${typeof request?.method === 'string' ? request.method : 'an unknown action'}, which this purchase start does not cover`);
    } catch (error) {
      refusal = error instanceof IntentMismatch ? error : new IntentMismatch('internal', 'the request could not be checked');
      permit = null;
      return false;
    }
  }

  function makeLiveAndSubmit(tok, submit) {
    const isLive = () => {
      if (tokenAlive(tok, true)) return true;
      tok.revoked = true;
      return false;
    };
    const guardedSubmit = (signature) => {
      if (tok.dispatched || !isLive()) {
        tok.revoked = true;
        return Promise.reject(Object.assign(new Error('approval_consumed'), { code: 'approval_consumed' }));
      }
      tok.dispatched = true;
      try { return Promise.resolve(submit(signature, tok.kept)); } catch (error) { return Promise.reject(error); }
    };
    return { isLive, guardedSubmit };
  }

  const claimOrUnknown = async (arg, step, id) => {
    if (claimSignature) try { await claimSignature(arg, step); } catch { throw unknownMismatch('journal', id, `the ${step} signature was already requested under this approval, or durable storage failed`); }
  };
  async function finishSignedPass(tok, answer, checkLive) {
    if (tok.held) throw heldDuringQuestion(tok.held);
    const id = tok.operationId, emptyAfter = async () => !tok.dispatched && answer?.error?.code !== 'eb_persist_failed' && await laneEmpty(tok);
    try { checkLive(); } catch (error) {
      if (tok.consented || !(await emptyAfter())) throw unknownMismatch(error?.field ?? 'superseded', id, 'a signature may already have been made or sent before this start ended');
      throw error;
    }
    if (answer?.success === true && (tok.kept || typeof answer.data?.signature === 'string')) return answer;
    if (!tok.consented && await emptyAfter()) throw refusal ?? new IntentMismatch('wallet', `the wallet did not sign (${answer?.error?.code ?? 'no answer'})`);
    throw unknownMismatch(refusal?.field ?? 'wallet', id, `the wallet signing outcome could not be confirmed (${answer?.error?.code ?? 'no answer'})`);
  }

  function heldDuringQuestion(error) {
    const state = error.state ?? 'Purchase status is unknown.';
    const hold = claimSignature ? ' The signature claim stays held.' : '';
    return Object.assign(new Error(`${state}${hold} Check the saved purchase before doing anything else.`),
      { code: error.code, view: error.view, viewRead: error.viewRead, outcomeUnknown: true });
  }

  // Keep the check with the Start that reviewed these bytes, including across wallet waits.
  function signatureCheck(step, message, details) {
    const check = holder ? holder.check : checkSignature;
    const hold = claimSignature && step !== 'agreementCreate'
      ? ' The signature claim stays held. Do not repeat this request. Check the saved purchase before a new Start.' : '';
    return async (kept = false) => {
      try {
        if (typeof check === 'function' && await check(step, message, details) === true) return true;
      } catch (error) {
        if (error?.notAsked) {
          if (kept) {
            error.outcomeUnknown = true;
            error.message += ' The earlier signature outcome is unknown.';
          }
          error.message += hold;
          throw error;
        }
      }
      throw Object.assign(new Error(`The purchase check did not confirm this step. Status is unknown.${hold || ' Check the saved purchase.'}`), { notAsked: true, ...(kept && { outcomeUnknown: true }) });
    };
  }

  // expiresAt: the last moment for this signature in epoch milliseconds, checked when the wallet asks for consent.
  async function signDerived(step, message, mine, expiresAt, { purpose, submit, details } = {}) {
    alive(mine);
    const checked = current(step);
    const confirm = signatureCheck(step, message, details);
    if (checked.profile !== TP1_KIND) {
      if (claimSignature) await claimSignature(checked, step);
      alive(mine);
      current(step);
      await confirm();
      alive(mine);
      current(step);
      if (expiresAt !== undefined && !(safeInt(expiresAt) && now() < expiresAt)) throw new IntentMismatch('expiry', `the time to sign ${step} is over`);
      const mineToSign = { step, message, address: checked.wallet, expiresAt };
      permit = mineToSign;
      refusal = null;
      let answer;
      try {
        const approval = () => generation === mine && mineToSign.consented === true && live() && now() < checked.expiresAt
          && (expiresAt === undefined || now() < expiresAt);
        let held;
        const approvalRefresh = async () => {
          if (!approval()) return false;
          try { return await confirm(); } catch (error) { held = error; return false; }
        };
        answer = await session.request({ method: 'sign', params: [message], effect: { operationId: checked.purchase, approval, approvalRefresh } });
        if (held) throw heldDuringQuestion(held);
      } finally {
        if (permit === mineToSign) permit = null;
      }
      alive(mine);
      if (answer?.success === true && typeof answer.data?.signature === 'string') return answer.data.signature;
      if (refusal) throw refusal;
      throw new IntentMismatch('wallet', `the wallet did not sign (${answer?.error?.code ?? 'no answer'})`);
    }
    if (typeof submit !== 'function') throw new IntentMismatch('step', `${step} requires a submit callback`);
    if (messageToken) throw new IntentMismatch('step', 'another wallet signature request is already running');
    const tok = { mine, proof: false, fence: null, wallet: checked.wallet, operationId: checked.purchase, revision, step, purpose, message, expiresAt, lane: null, hash: null, armed: false, consented: false, dispatched: false, revoked: false };
    messageToken = tok;
    refusal = null;
    try {
      const hash = await sha256Hex(message);
      assertTokenReady(tok);
      tok.hash = hash;
      tok.lane = JSON.stringify(['msg', checked.purchase, purpose, hash]);
      tok.kept = await readLane(tok.lane, checked.purchase, revision, hash, step);
      assertTokenReady(tok);
      await claimOrUnknown(checked, step, checked.purchase);
      assertTokenReady(tok);
      await confirm(tok.kept);
      assertTokenReady(tok);
      const { isLive, guardedSubmit } = makeLiveAndSubmit(tok, submit);
      const effect = effectFor(checked, purpose, { revision, submit: guardedSubmit, live: isLive, again: tok.kept });
      const answer = await requestStep(tok, effect, confirm);
      const done = await finishSignedPass(tok, answer, () => { alive(mine); current(); });
      return { signature: done.data.signature, type: done.data.type ?? 'ed25519', address: done.data.address ?? checked.wallet, submitted: done.data.submitted };
    } finally {
      pendingSigns.delete(tok);
      if (tok.consented && generation === mine) used.add(step);
      tok.revoked = true;
      if (messageToken === tok) messageToken = null;
    }
  }

  function firstPresentation() {
    if (presented) throw new IntentMismatch('step', 'the identity presentation was already attempted under this approval');
  }

  // The Agreement message for `draft`: on testnet the one checkVetRefs recorded for exactly these bytes, else derived here.
  async function agreementFor(checked, draft) {
    if (!bundleHash) throw new IntentMismatch('parties', 'the identity presentation was not checked first');
    if (checked.profile !== TP1_KIND) return agreementMessage(checked, draft, { bundleHash, presentedAt, now: now() });
    if (!vetted || canonicalJson(draft) !== vetted.draft) throw new IntentMismatch('agreement', 'this Agreement draft and its Vet references were not checked first');
    return vetted;
  }

  // A refusal of the covered write: kept as the reason the buyer is told, and
  // returned as the session's own error. The broker has already handed this
  // write to the wallet, so the refusal closes the purchase as rejected: the
  // session must report it as its own error, not as an internal failure.
  function decline(error, WalletError, reason = null) {
    refusal = error instanceof IntentMismatch ? error : new IntentMismatch('internal', 'the request could not be checked');
    const why = reason ?? (refusal.field === 'superseded' ? 'a newer purchase start, a lock or another tab replaced this one while the wallet was preparing the Agreement record' : refusal.message.slice('Nothing was signed: '.length));
    refusal.message = `Nothing was sent: ${why}. The wallet declined the write, so this purchase is closed and nothing was paid; prepare a new purchase if you still want it`;
    return new WalletError(refusal.field, refusal.message);
  }

  // Called by the session's journal immediately before it records the write
  // as issued and broadcasts it once: the last check. The Start that approved
  // the write must still be the current one, live and unexpired. Inside the
  // CREATE request this is also where its scope becomes issued: from here on
  // the fence lets the one broadcast and its readback run as before.
  function beforeIssue(WalletError) {
    const approvedIn = issuing;
    issuing = null;
    const scope = createRequest && !createRequest.issued ? createRequest : null;
    if (approvedIn !== null && approvedIn !== generation) {
      const stopped = decline(new IntentMismatch('superseded', ''), WalletError, 'a newer purchase start, a lock or another tab replaced this one after the wallet write was approved');
      if (scope) scope.stopped ??= refusal;
      throw stopped;
    }
    if (approvedIn !== null && !scope) {
      try { current(); } catch (error) { throw decline(error, WalletError); }
    }
    if (scope) {
      holdCreate(scope, WalletError);
      scope.issued = true;
    }
  }

  // Inside the CREATE request until it is issued: before each step the
  // request makes without a dialog (an SDK signature, node request or source
  // phase; auth names the operator RPC auth signature it makes, if any), again
  // before that step's answer is used, before the write's own approval and at
  // issuance. A Start dropped, locked or expired meanwhile gets nothing more
  // signed or sent, has an answer that arrives after the drop discarded, and
  // gets no write dialog; once one step is refused, so is every later one.
  // After issuance only the auth-signature bound applies.
  function holdCreate(scope, WalletError, auth = null) {
    if (scope.stopped) throw new WalletError(scope.stopped.field, scope.stopped.message);
    try {
      if (!scope.issued) {
        alive(scope.mine);
        current();
      }
      if (auth !== null) {
        const used = (scope.auth.get(auth) ?? 0) + 1;
        const bound = auth === 'broadcastClaim' ? TP1_BROADCAST_CLAIM_AUTH_SIGNATURES : Object.hasOwn(OPERATOR_AUTH_SIGNATURES, auth) ? OPERATOR_AUTH_SIGNATURES[auth] : 0;
        if (used > bound) throw new IntentMismatch('step', `the wallet was asked for more than the ${OPERATOR_AUTH_TOTAL + (scope.tp1 ? TP1_BROADCAST_CLAIM_AUTH_SIGNATURES : 0)} operator RPC auth signatures the Agreement record uses (another ${auth} one)`);
        // broadcastTx only once the record is issued; the others only before.
        if ((auth === 'broadcastTx') !== scope.issued) throw new IntentMismatch('step', `the wallet was asked for the ${auth} operator RPC auth signature ${scope.issued ? 'after' : 'before'} the Agreement record was issued`);
        scope.auth.set(auth, used);
      }
    } catch (error) {
      // After issuance only the refused request fails: the issued record is
      // read back as before, and the purchase is not declined.
      if (scope.issued) throw new WalletError(error.field ?? 'internal', error.message);
      const stopped = decline(error, WalletError);
      scope.stopped = refusal;
      throw stopped;
    }
  }

  return Object.freeze({
    approve: gatedApprove,
    // The session's SDK class with every step of the Agreement CREATE request
    // fenced by this gate (start.mjs passes it through the hooked
    // embedded-wallet bridge). Outside that request it works as DemosCtor does.
    // WalletError: that session's EmbeddedWalletError class.
    fenceSdk(DemosCtor, WalletError) {
      if (typeof DemosCtor !== 'function' || typeof WalletError !== 'function') throw new TypeError('fenceSdk needs the SDK class and the wallet session error class');
      sdkError = WalletError;
      // Checked before the step starts and again before its answer is used.
      const fenced = async (step, auth = null) => {
        const scope = createRequest;
        if (!scope) return step();
        holdCreate(scope, WalletError, auth);
        const answer = await step();
        holdCreate(scope, WalletError);
        return answer;
      };
      return class FencedDemos extends DemosCtor {
        #effect = null; #claim = null;
        // The source bind and signature auth (sdk-provider.mjs sourceAuthHeaders).
        async signMessage(message, options) { return fenced(() => super.signMessage(message, options), 'source'); }
        // Every node request the SDK makes: reads (nodeCall), and confirmTx and
        // broadcastTx, which carry one operator RPC auth signature each (on
        // testnet-tp1 made by the effect transport through signEffectAuth).
        async call(method, message, data, extra, ...rest) {
          const auth = method === 'nodeCall' ? null : String(extra), outer = this.#effect;
          return fenced(async () => {
            this.#effect = auth;
            try { return await super.call(method, message, data, extra, ...rest); } finally { this.#effect = outer; }
          }, auth);
        }
        // The effect transport's authentication, counted by the confirmTx or broadcastTx call around it.
        async signEffectAuth(message, options) {
          if (this.#effect !== 'confirmTx' && this.#effect !== 'broadcastTx') throw new WalletError('eb_effect_outside_stage', 'the wallet authenticates a node request only inside its confirmation or broadcast');
          return DemosCtor.prototype.signMessage.call(this, message, options);
        }
        // The testnet-tp1 broadcast claim's authentication. In a CREATE request it needs that request's own broadcast phase.
        async signClaimAuth(message, options) {
          const scope = createRequest;
          if (scope && (this.#claim !== scope || scope.issued)) throw new IntentMismatch('step', 'the wallet was asked for a broadcast claim signature outside the Agreement record\'s broadcast phase');
          return fenced(() => super.signMessage(message, options), 'broadcastClaim');
        }
        async connect(url) { return fenced(() => super.connect(url)); }
        // The CREATE transaction's own signature.
        async sign(transaction, options) { return fenced(() => super.sign(transaction, options)); }
        // Each source phase, through sdk-provider.mjs's switch-on hook
        // (src/portal/intent-hooks.mjs), before anything is sent. bind,
        // signature and broadcast are held to the Start. release is not: it
        // only frees the source lease, signs nothing and sends nothing for the
        // record, and must still run after a refusal. On testnet-tp1 the
        // broadcast phase opens the one claim scope; `finish` closes it.
        holdSourcePhase(phase, { tp1 = false, finish = false } = {}) {
          const scope = createRequest;
          if (!scope || phase === 'release') return;
          if (tp1 && phase === 'broadcast') {
            if (!finish && this.#claim) throw new IntentMismatch('step', 'the Agreement record\'s broadcast phase is already open');
            scope.tp1 = true;
            this.#claim = finish ? null : scope;
          }
          holdCreate(scope, WalletError);
        }
      };
    },
    get fencesSdk() { return sdkError !== null; },
    // The provider the broker hands this Start's one Agreement CREATE to:
    // the same request(), with every step inside it fenced by this Start
    // (fenceSdk) until it is issued. One-shot: its scope, and with it the
    // auth-signature bound, is taken here, so a second invocation is refused
    // instead of starting a fresh allowance. A testnet CREATE is passed on only
    // with a fee limit this Start allows; the wallet keeps that limit.
    coverCreate(provider) {
      const approved = current('agreementCreate');
      const scope = { mine: generation, auth: new Map(), issued: false, stopped: null };
      let invoked = false;
      return Object.freeze({
        request: async (args, options) => {
          if (invoked) throw new IntentMismatch('step', 'this start\'s Agreement CREATE was already handed to the wallet once; it is never requested again');
          // Read once: the wallet gets the checked limit itself, never the caller's object, which could change after the check.
          const limit = approved.profile === TP1_KIND ? createFeeLimit(approved, options?.feeCeilingOs) : null;
          invoked = true;
          if (createRequest) throw new IntentMismatch('step', 'another Agreement CREATE request is still running in this wallet');
          createRequest = scope;
          try {
            const confirm = signatureCheck('agreementCreate', undefined, { agreementHash, ...claimedDelivery });
            const approvalRefresh = async () => {
              alive(scope.mine);
              current();
              await confirm();
              alive(scope.mine);
              current();
              return !scope.stopped && !scope.issued;
            };
            await approvalRefresh();
            alive(scope.mine);
            current('agreementCreate');
            const effect = { ...args.effect, operationId: approved.purchase, purpose: 'agreementCreate', approvalRefresh };
            const answer = await provider.request({ ...args, effect }, limit === null ? options : Object.freeze({ feeCeilingOs: limit.toString() }));
            // The session can wrap a refused node read, confirm or signature
            // in its own failure (nodeRead and confirmed catch them); report
            // the fence's reason, as the buyer is told.
            if (scope.stopped && !scope.issued && answer?.success === false && answer.data == null) return { success: false, data: null, error: { code: scope.stopped.field, message: scope.stopped.message } };
            return answer;
          } finally {
            if (createRequest === scope) createRequest = null;
          }
        },
      });
    },
    attach(value) { session = value; },
    // The session's anchor journal (sdk-provider.mjs get/put/withWalletLock),
    // with the issuance of a write approved under a dropped Start stopped.
    // WalletError: that session's EmbeddedWalletError class.
    fenceJournal(journal, WalletError) {
      if (!journal) return journal;
      if (typeof WalletError !== 'function') throw new TypeError('fenceJournal needs the wallet session error class');
      return {
        get: (key) => journal.get(key),
        put: async (key, value) => { beforeIssue(WalletError); return journal.put(key, value); },
        withWalletLock: (key, work, step) => journal.withWalletLock(key, work, step),
      };
    },
    sameWireProfile,
    tp1IdentityRecord,
    get active() { return Boolean(intent); },
    get lastRefusal() { return refusal; },
    // Called before a Start's first digest: drops any earlier Start, and returns the token open, owned and finish take.
    beginStart(wallet, check = checkSignature) {
      end();
      opening = wallet;
      holder = Object.freeze({ wallet, generation, check });
      if (typeof wallet === 'string') announce?.({ type: START_ANNOUNCEMENT, wallet });
      return holder;
    },
    // For the caller's own steps after each wait: throws once `start` no longer owns this gate.
    owned,
    // The one Start dialog. Resolves only when the person approves it and no
    // newer Start or drop happened while the dialog was open. With `start`, only
    // the Start that still owns the gate gets a dialog, once, and keeps the gate.
    async open(next, { start } = {}) {
      if (start !== undefined) {
        owned(start);
        alive(start.generation);
        if (next?.wallet !== start.wallet) throw new IntentMismatch('wallet', 'the purchase start is for a different wallet');
      }
      end();
      holder = start ?? null;
      const mine = generation;
      if (!session || session.isLocked() || session.getPublicAccount()?.address !== next?.wallet) throw new IntentMismatch('wallet', 'connect and unlock the wallet bound to this purchase');
      if (now() >= next.expiresAt) throw new IntentMismatch('expiry', 'the purchase start expired before approval');
      opening = next.wallet;
      announce?.({ type: START_ANNOUNCEMENT, wallet: next.wallet });
      const ok = await approve({ method: INTENT_APPROVAL_METHOD, address: next.wallet, purpose: `Approve one bounded purchase start. Each later purchase signature is checked automatically against exactly these values${next.steps?.includes('agreementCreate') ? '; the operator RPC auth signatures listed with the Agreement record are built by the wallet itself' : ''}.`, message: describeIntent(next) });
      alive(mine);
      let rev;
      try {
        if (ok !== true) throw Object.assign(new IntentMismatch('rejected', 'you did not approve the purchase start'), { byBuyer: ok === 'rejected' });
        rev = await approvalRevision(next);
      } finally {
        if (mine === generation) opening = null;
      }
      alive(mine);
      if (!session || session.isLocked() || session.getPublicAccount()?.address !== next.wallet || now() >= next.expiresAt) throw new IntentMismatch('wallet', 'the wallet was locked or replaced, or the start expired, during approval');
      intent = next;
      revision = rev;
      return intent;
    },
    // Synchronous liveness closure for this approved Start, checked after each stage POST.
    captureLive() {
      current();
      const mine = generation;
      return () => { alive(mine); current(); return true; };
    },
    // Step 1 of 2 on the begin branch: verify the exact begin proof scope and message,
    // approve only those bytes on an empty message lane, sign once and submit, or omit when already saved.
    async beginProof(view, { start, fence, submit } = {}) {
      owned(fence);
      alive(fence.generation);
      if (intent) throw new IntentMismatch('step', 'a purchase start is already approved');
      if (typeof submit !== 'function') throw new IntentMismatch('step', 'begin proof requires a submit callback');
      if (messageToken) throw new IntentMismatch('step', 'another wallet signature request is already running');
      if (used.has('begin')) throw new IntentMismatch('step', 'begin was already used under this approval');
      const wallet = fence.wallet;
      if (!ADDRESS.test(wallet ?? '') || !session || session.isLocked() || session.getPublicAccount()?.address !== wallet) {
        throw new IntentMismatch('wallet', 'connect and unlock the wallet bound to this purchase');
      }
      const bad = (field, reason) => { throw new IntentMismatch(field, reason); };
      if (!plain(view) || typeof view.id !== 'string' || !PURCHASE_ID.test(view.id) || typeof view.termsHash !== 'string' || !HEX64.test(view.termsHash) || !plain(view.terms) || !Number.isFinite(Date.parse(view.expiresAt))) {
        bad('purchase', 'the purchase view for begin proof is malformed');
      }
      const t = view.terms, buyer = `did:demos:agent:${wallet.slice(2)}`, seller = t.seller?.claim, jobId = t.protocol?.jobId, listing = t.listing;
      if (t.buyer?.wallet !== wallet) bad('wallet', 'the purchase is bound to a different wallet');
      if (typeof seller !== 'string' || !DID.test(seller) || seller === buyer) bad('seller', 'the seller DID is malformed');
      if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) bad('job', 'the purchase job is malformed');
      if (!plain(listing) || typeof listing.listingId !== 'string' || !LISTING_ID.test(listing.listingId) || !safeInt(listing.version) || listing.version < 1 || typeof listing.contentHash !== 'string' || !HEX64.test(listing.contentHash)) bad('listing', 'the Listing reference is malformed');
      const rec = start?.intent, res = start?.resume;
      if (!plain(start) || !plain(rec) || typeof rec.id !== 'string' || !RECORD_ID.test(rec.id) || !canonicalIso(rec.expiresAt)) bad('purchase', 'the Start record for begin proof is malformed');
      if (!exactKeys(res, ['kind', 'message', 'needsProof', 'scope']) || res.kind !== 'begin' || typeof res.needsProof !== 'boolean' || typeof res.message !== 'string') bad('begin', 'the begin projection is malformed');
      const s = res.scope;
      if (!exactKeys(s, ['agreementHash', 'buyer', 'contextScopeHash', 'expiresAt', 'jobId', 'listingPin', 'route', 'seller'])
        || s.buyer !== buyer || s.seller !== seller || s.jobId !== jobId || s.agreementHash !== null || s.route !== BEGIN_ROUTE
        || typeof s.contextScopeHash !== 'string' || !HEX64.test(s.contextScopeHash) || !safeInt(s.expiresAt)
        || !exactKeys(s.listingPin, ['contentHash', 'listingId', 'version'])
        || s.listingPin.listingId !== listing.listingId || s.listingPin.version !== listing.version || s.listingPin.contentHash !== listing.contentHash) {
        bad('begin', 'the begin proof scope does not match this purchase');
      }
      if (!res.message.startsWith(BEGIN_PROOF_PREFIX)) bad('begin', 'the begin proof message has an unexpected prefix');
      let parsed;
      try { parsed = JSON.parse(res.message.slice(BEGIN_PROOF_PREFIX.length)); } catch { bad('begin', 'the begin proof message is not valid JSON'); }
      if (!exactKeys(parsed, ['buyer', 'expiresAt', 'jobId', 'listingPin', 'requestId', 'scopeHash', 'seller'])
        || typeof parsed.requestId !== 'string' || !UUID_V4.test(parsed.requestId)) bad('begin', 'the begin proof message is malformed');
      const deadline = Math.min(s.expiresAt, Date.parse(rec.expiresAt), Date.parse(view.expiresAt));
      if (!safeInt(deadline) || now() >= deadline) bad('expiry', 'the session request proof has expired');
      // Reserve this Start for the checked projection before either digest, including a saved proof.
      const scope = Object.freeze({ ...s, listingPin: Object.freeze({ ...s.listingPin }) });
      const checked = Object.freeze({
        purchase: view.id, termsHash: view.termsHash, wallet, record: rec.id, requestId: parsed.requestId,
        scope, message: res.message, needsProof: res.needsProof, expiresAt: deadline,
      });
      const mine = fence.generation;
      const tok = { mine, proof: true, fence, wallet, operationId: checked.purchase, revision: null, step: 'begin', purpose: 'delegation', message: checked.message, expiresAt: checked.expiresAt, lane: null, hash: null, armed: false, consented: false, dispatched: false, revoked: false };
      messageToken = tok;
      refusal = null;
      try {
        const termsHash = await sha256Hex(canonicalJson(t));
        assertTokenReady(tok);
        if (termsHash !== checked.termsHash) bad('terms', 'the purchase terms do not match their terms hash');
        const scopeHash = await sha256Hex(canonicalJson(scope));
        assertTokenReady(tok);
        const expected = BEGIN_PROOF_PREFIX + canonicalJson({ requestId: checked.requestId, jobId, buyer, seller, listingPin: scope.listingPin, scopeHash, expiresAt: scope.expiresAt });
        if (checked.message !== expected) bad('begin', 'the begin proof message does not match the checked scope');
        if (!checked.needsProof) {
          used.add('begin');
          const answer = await submit();
          owned(fence);
          alive(mine);
          return answer;
        }
        const rev = await beginProofRevision({ purchase: checked.purchase, termsHash: checked.termsHash, wallet, message: checked.message });
        assertTokenReady(tok);
        const hash = await sha256Hex(checked.message);
        assertTokenReady(tok);
        tok.revision = rev;
        tok.hash = hash;
        tok.lane = JSON.stringify(['msg', checked.purchase, 'delegation', hash]);
        tok.kept = await readLane(tok.lane, checked.purchase, rev, hash, 'begin');
        assertTokenReady(tok);
        const dialogText = [
          `Step 1 of 2: Approve this session request proof (purchase ${checked.purchase}).`,
          ...(tok.kept ? ['Your wallet already signed this proof. It sends that signature once more and signs nothing new.'] : []),
          'This authorizes only the session begin request below; it does not authorize delegation, the Agreement or payment.',
          '', `Purchase: ${checked.purchase}`, `Your wallet: ${wallet}`, `Buyer: ${buyer}`, `Seller: ${seller}`,
          `Listing: ${scope.listingPin.listingId}, version ${scope.listingPin.version}`, `Listing hash: ${scope.listingPin.contentHash}`,
          `Job: ${jobId}`, `Request ID: ${checked.requestId}`, `Route: ${scope.route}`, `Context scope hash: ${scope.contextScopeHash}`,
          `Valid until: ${new Date(scope.expiresAt).toISOString()}`, `Scope: ${canonicalJson(checked.scope)}`, `Exact proof: ${checked.message}`,
        ].join('\n');
        announce?.({ type: START_ANNOUNCEMENT, wallet });
        const ok = await approve({ method: BEGIN_PROOF_APPROVAL_METHOD, address: wallet, purpose: 'Step 1 of 2: Approve this session request proof only. This authorizes only the session begin request and does not authorize delegation, the Agreement or payment.', message: dialogText });
        try { assertTokenReady(tok); } catch (error) {
          if (!(await laneEmpty(tok))) throw unknownMismatch(error?.field ?? 'superseded', checked.purchase, 'this start ended while waiting for step 1 approval');
          throw error;
        }
        if (ok !== true) throw Object.assign(new IntentMismatch('rejected', 'you did not approve the session request proof'), { byBuyer: ok === 'rejected' });
        await claimOrUnknown({ record: checked.record, wallet }, 'begin', checked.purchase);
        assertTokenReady(tok);
        const confirm = signatureCheck('begin', checked.message);
        await confirm(tok.kept);
        assertTokenReady(tok);
        const { isLive, guardedSubmit } = makeLiveAndSubmit(tok, submit);
        const effect = effectFor({ purchase: checked.purchase }, 'delegation', { revision: rev, submit: guardedSubmit, live: isLive, again: tok.kept });
        const answer = await requestStep(tok, effect, confirm);
        const done = await finishSignedPass(tok, answer, () => { owned(fence); alive(mine); if (!session || session.isLocked() || session.getPublicAccount()?.address !== wallet) throw new IntentMismatch('wallet', 'the wallet was locked or replaced; start again'); });
        return done.data.submitted;
      } finally {
        pendingSigns.delete(tok);
        if (tok.consented && generation === mine) used.add('begin');
        tok.revoked = true;
        if (messageToken === tok) messageToken = null;
      }
    },
    // Another tab opened a Start: one Start per wallet across tabs.
    peerStarted(message) {
      if (message?.type === START_ANNOUNCEMENT && typeof message.wallet === 'string' && (message.wallet === intent?.wallet || message.wallet === opening)) end();
    },
    // Each takes the server's structured draft, never bytes.
    // Testnet: the seller's challenge for this bundle, before it is signed. A new check replaces the last one until a
    // presentation was attempted.
    async checkChallenge(value, bundle) {
      const checked = current('identity');
      const mine = generation;
      firstPresentation();
      presentation = null;
      const challenge = checkSellerChallenge(checked, value, now());
      const { message } = await identityMessage(checked, bundle, { now: now(), challenge });
      alive(mine);
      firstPresentation();
      presentation = { challenge, message };
    },
    // The time the purchase's challenge was made, from its saved row: kept once, and the only time its Agreement may carry.
    noteChallengeGeneratedAt(value) {
      current();
      if (!Number.isSafeInteger(value) || value < 0 || (challengeTime ?? value) !== value) throw new IntentMismatch('agreement', 'the purchase\'s challenge time is malformed or changed');
      challengeTime = value;
    },
    async signIdentity(bundle, { message: servedMessage, submit } = {}) {
      const checked = current('identity');
      const mine = generation;
      const tp1 = checked.profile === TP1_KIND;
      const recorded = presentation;
      if (tp1) {
        firstPresentation();
        if (!recorded) throw new IntentMismatch('challenge', 'the seller challenge was not checked first');
      }
      const derived = await identityMessage(checked, bundle, { now: now(), ...(tp1 ? { challenge: recorded.challenge } : {}) });
      if (tp1) {
        alive(mine);
        firstPresentation();
        if (derived.message !== recorded.message) throw new IntentMismatch('identity', 'the identity bundle is not the one checked with the seller challenge');
        if (servedMessage !== derived.message) throw new IntentMismatch('identity', 'the served identity message differs from the checked bytes');
        presented = true;
      }
      const signature = await signDerived('identity', derived.message, mine, recorded?.challenge.expiresAt, {
        purpose: 'identity-presentation', submit, details: tp1 ? { ...recorded.challenge, generatedAt: challengeTime } : undefined,
      });
      bundleHash = derived.bundleHash;
      presentedAt = derived.presentedAt;
      return signature;
    },
    // Already presented (resume): checked and bound, nothing signed. Testnet: challengeNonce is the nonce saved with it.
    async noteIdentity(bundle, { challengeNonce } = {}) {
      const checked = current('identity');
      const mine = generation;
      firstPresentation();
      const derived = await identityMessage(checked, bundle, { now: now(), resumeNonce: challengeNonce });
      alive(mine);
      current('identity');
      firstPresentation();
      presented = true;
      bundleHash = derived.bundleHash;
      presentedAt = derived.presentedAt;
      used.add('identity');
    },
    async signDelegation(payload, { message: servedMessage, submit } = {}) {
      const checked = current('delegation');
      const mine = generation;
      const { message } = delegationMessage(checked, payload, { now: now(), check: checkDelegation });
      if ((checked.profile === TP1_KIND || servedMessage !== undefined) && servedMessage !== message) {
        throw new IntentMismatch('delegation', 'the served delegation message differs from the derived bytes');
      }
      return signDerived('delegation', message, mine, checked.delegation.expiresAt, { purpose: 'delegation', submit });
    },
    noteDelegation() {
      current();
      used.add('delegation');
    },
    // Testnet: the seller-signed Vet references and the draft that carries them, before that draft is signed.
    async checkVetRefs(vetRefs, draft) {
      const checked = current('agreement');
      const mine = generation;
      if (!bundleHash) throw new IntentMismatch('parties', 'the identity presentation was not checked first');
      vetted = null;
      const bytes = canonicalJson(draft);
      const derived = await agreementMessage(checked, draft, { bundleHash, presentedAt, now: now(), vetRefs, challengeGeneratedAt: challengeTime });
      alive(mine);
      vetted = { ...derived, draft: bytes };
    },
    async signAgreement(draft, { submit } = {}) {
      const checked = current('agreement');
      const mine = generation;
      const derived = await agreementFor(checked, draft);
      // Testnet: no new signature once the delivery deadline is over. noteAgreement still reads back an Agreement signed before.
      const expiresAt = checked.profile === TP1_KIND ? draft.terms.deadline : undefined;
      const signature = await signDerived('agreement', derived.message, mine, expiresAt, { purpose: 'agreement', submit, details: { agreementHash: derived.agreementHash } });
      agreementHash = derived.agreementHash;
      return signature;
    },
    async noteAgreement(draft) {
      const checked = current('agreement');
      const mine = generation;
      const derived = await agreementFor(checked, draft);
      alive(mine);
      current('agreement');
      agreementHash = derived.agreementHash;
      used.add('agreement');
    },
    async signAnchorAuthorization() {
      const mine = generation;
      return signDerived('anchorAuthorization', anchorAuthorizationMessage(current('anchorAuthorization'), agreementHash).message, mine);
    },
    async signBrokerChallenge(message, { origin }) {
      const mine = generation;
      const derived = brokerChallengeMessage(current('brokerSession'), message, { origin, agreementHash, now: now() });
      return signDerived('brokerSession', derived.message, mine);
    },
    // Returns the checked Start intent and Agreement hash without signing or taking a permit.
    checkedClaimContext() {
      const checked = current();
      if (!agreementHash) throw new IntentMismatch('agreement', 'the Agreement was not checked first');
      return Object.freeze({ intent: checked, agreementHash });
    },
    // Validates a read-only recovery hand-off, checks wallet and expiry, and shows one dialog. An earlier Start ends when
    // the dialog is shown; a dialog that was not shown is a refusal. The purchase may have been signed before, so each
    // refusal speaks only of now.
    async openReadbackOnly(next) {
      const refuse = (field, reason) => { throw new IntentMismatch(field, reason, { prefix: 'Nothing was signed now: ' }); };
      const ans = next?.answer;
      if (!exactKeys(next, ['answer', 'expiresAt', 'wallet']) || typeof next.wallet !== 'string' || !next.wallet
        || typeof next.expiresAt !== 'number' || !Number.isFinite(next.expiresAt)
        || !exactKeys(ans, ['answer', 'code', 'kind', 'recheck', 'scope']) || ans.kind !== 'recovery'
        || !RECOVERY_ANSWERS.has(ans.answer) || (ans.code !== null && typeof ans.code !== 'string')
        || (ans.scope !== null && !plain(ans.scope)) || typeof ans.recheck !== 'boolean') {
        throw new TypeError('openReadbackOnly needs { wallet, expiresAt, answer }');
      }
      if (!session || session.isLocked() || session.getPublicAccount()?.address !== next.wallet) {
        refuse('wallet', 'connect and unlock the wallet bound to this purchase');
      }
      if (now() >= next.expiresAt) refuse('expiry', 'the purchase start expired');
      let shown = false;
      await approve({
        method: 'showRecoveryReadback',
        informationOnly: true,
        address: next.wallet,
        purpose: 'Read-only information about this purchase. Nothing here can be approved.',
        message: describeRecovery(ans),
        onShown: () => { shown = true; end(); },
      });
      if (!shown) refuse('dialog', 'the information about this purchase could not be shown; close any other wallet dialog and open the purchase again');
    },
    // Testnet: the claim of the one Agreement CREATE request, for the Agreement this gate checked.
    async signCreateClaim(served, { origin, start, submit } = {}) {
      const checked = current('createClaim');
      const mine = generation;
      if (!agreementHash) throw new IntentMismatch('agreement', 'the Agreement was not checked first');
      const { message, deliveryExpires, deliveryId, requestHash } = createClaimMessage(checked, served, { origin, start, agreementHash, now: now() });
      const signed = await signDerived('createClaim', message, mine, Math.min(Date.parse(served.expiresAt), deliveryExpires), {
        purpose: 'create-claim', submit, details: { agreementHash, challengeId: served.challengeId, expiresAt: served.expiresAt },
      });
      alive(mine);
      claimedDelivery = { deliveryId, requestHash };
      return signed;
    },
    // Arms the one covered write for the Agreement this gate checked.
    expectAgreementCreate() {
      current('agreementCreate');
      if (!agreementHash) throw new IntentMismatch('agreement', 'the Agreement was not checked first');
      create = { agreementHash };
      refusal = null;
    },
    // Reads this tab's wallet history for one message lane; returns true only when read and empty.
    async walletRecordsEmpty(purchaseId, purpose, message) {
      if (!session || session.isLocked() || typeof purchaseId !== 'string' || typeof purpose !== 'string' || typeof message !== 'string') return false;
      try {
        const lane = JSON.stringify(['msg', purchaseId, purpose, await sha256Hex(message)]);
        const answer = await session.request({ method: 'readEffectHistory', params: [{ lane }] });
        const h = answer?.success === true && plain(answer.data) ? answer.data : null;
        return Boolean(h && exactKeys(h, ['hash', 'identity', 'lane', 'records']) && h.lane === lane && h.identity === null && h.hash === null && Array.isArray(h.records) && h.records.length === 0);
      } catch {
        return false;
      }
    },
    // With `start`, ends the gate only for the Start that owns it; without, ends whatever is current.
    finish(start) {
      if (start === undefined || (start !== null && start === holder)) end();
    },
  });
}
