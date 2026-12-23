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
  IntentMismatch, describeIntent, identityMessage, delegationMessage, agreementMessage,
  anchorAuthorizationMessage, brokerChallengeMessage, checkAgreementCreate, checkPaymentRoom, createFeeLimit, TP1_KIND,
  canonicalJson, checkSellerChallenge, createClaimMessage,
  OPERATOR_AUTH_SIGNATURES, OPERATOR_AUTH_TOTAL, TP1_BROADCAST_CLAIM_AUTH_SIGNATURES,
} from './intent.mjs';

export const INTENT_APPROVAL_METHOD = 'approvePurchaseIntent';
// What one tab tells the others when it opens a Start (start.mjs channel).
export const START_ANNOUNCEMENT = 'dacs-chatgpt-plugin/start-intent/opened/v1';
// Requests that only sign a message; every other approval is for a wallet write.
const MESSAGE_METHODS = ['sign', 'getWeb2IdentityProofPayload'];
export { OPERATOR_AUTH_SIGNATURES, OPERATOR_AUTH_TOTAL };

// announce(message): optional, tells other tabs a Start is opening.
// sameWireProfile and tp1IdentityRecord: the approved testnet profile's comparator and record.
export function createIntentGate({ approve, checkDelegation = null, sameWireProfile = null, tp1IdentityRecord = null, now = () => Date.now(), announce = null, claimSignature = null } = {}) {
  if (typeof approve !== 'function') throw new TypeError('createIntentGate needs the wallet approve function');
  let session = null;
  let intent = null;
  let generation = 0; // advances on every open and every drop
  let opening = null; // the wallet of an open() still waiting for its dialog
  let used = new Set();
  let permit = null; // { step, message, address, expiresAt? } for the one signature in flight
  let holder = null; // the token of the Start that owns this gate (beginStart)
  // Testnet only: the checked seller challenge with its identity message, whether that
  // presentation was attempted, the retained challenge time and the checked Agreement draft.
  let presentation = null;
  let presented = false;
  let challengeTime = null;
  let vetted = null;
  let create = null; // { agreementHash } once the Agreement is checked
  let bundleHash = null;
  let presentedAt = null;
  let agreementHash = null;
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
    opening = null;
    holder = null;
    presentation = null;
    presented = false;
    challengeTime = null;
    vetted = null;
    used = new Set();
    permit = null;
    create = null;
    bundleHash = null;
    presentedAt = null;
    agreementHash = null;
    spentOs = 0n;
  }
  // Throws when a newer Start or a drop happened since `mine` was taken.
  function alive(mine) {
    if (mine !== generation) throw new IntentMismatch('superseded', 'a newer purchase start, a lock or another tab replaced this one; start again');
  }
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

  // The session's approval seam. Pass-through unless a Start is active.
  async function gatedApprove(request) {
    // The session runs one write at a time and issues each right after its
    // own approval, so a write approval replaces any earlier one.
    if (!MESSAGE_METHODS.includes(request?.method)) issuing = null;
    // A write inside this Start's CREATE request after the Start was dropped
    // gets no dialog: it is refused as the session's own error.
    if (createRequest && sdkError && !MESSAGE_METHODS.includes(request?.method)) holdCreate(createRequest, sdkError);
    if (!intent) return approve(request);
    try {
      current();
      const mine = generation;
      if (request?.method === 'sign') {
        if (!permit || request.message !== permit.message || request.address !== permit.address) throw new IntentMismatch('bytes', 'the wallet was asked to sign bytes it did not derive for this purchase');
        current(permit.step);
        // A deadline that is not a whole number of milliseconds never compares as reached, so it refuses too.
        if (permit.expiresAt !== undefined && !(Number.isSafeInteger(permit.expiresAt) && now() < permit.expiresAt)) throw new IntentMismatch('expiry', `the time to sign ${permit.step} is over`);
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

  // expiresAt: the last moment for this signature in epoch milliseconds, checked when the wallet asks for consent.
  async function signDerived(step, message, mine, expiresAt) {
    alive(mine);
    current(step);
    const checked = intent;
    if (claimSignature) await claimSignature(checked, step);
    alive(mine);
    current(step);
    const mineToSign = { step, message, address: intent.wallet, expiresAt };
    permit = mineToSign;
    refusal = null;
    let answer;
    try {
      answer = await session.request({ method: 'sign', params: [message] });
    } finally {
      if (permit === mineToSign) permit = null;
    }
    alive(mine);
    if (answer?.success === true && typeof answer.data?.signature === 'string') return answer.data.signature;
    if (refusal) throw refusal;
    throw new IntentMismatch('wallet', `the wallet did not sign (${answer?.error?.code ?? 'no answer'})`);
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
            const answer = await provider.request(args, limit === null ? options : Object.freeze({ feeCeilingOs: limit.toString() }));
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
        withWalletLock: (key, work) => journal.withWalletLock(key, work),
      };
    },
    sameWireProfile,
    tp1IdentityRecord,
    get active() { return Boolean(intent); },
    get lastRefusal() { return refusal; },
    // Called before a Start's first digest: drops any earlier Start, and returns the token open, owned and finish take.
    beginStart(wallet) {
      end();
      opening = wallet;
      holder = Object.freeze({ wallet, generation });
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
      opening = null;
      if (ok !== true) throw Object.assign(new IntentMismatch('rejected', 'you did not approve the purchase start'), { byBuyer: ok === 'rejected' });
      if (!session || session.isLocked() || session.getPublicAccount()?.address !== next.wallet || now() >= next.expiresAt) throw new IntentMismatch('wallet', 'the wallet was locked or replaced, or the start expired, during approval');
      intent = next;
      return intent;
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
    async signIdentity(bundle) {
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
        presented = true;
      }
      const signature = await signDerived('identity', derived.message, mine, recorded?.challenge.expiresAt);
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
    async signDelegation(payload) {
      const mine = generation;
      const { message } = delegationMessage(current('delegation'), payload, { now: now(), check: checkDelegation });
      return signDerived('delegation', message, mine, intent.delegation.expiresAt);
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
    async signAgreement(draft) {
      const checked = current('agreement');
      const mine = generation;
      const derived = await agreementFor(checked, draft);
      const signature = await signDerived('agreement', derived.message, mine);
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
    // Testnet: the claim of the one Agreement CREATE request, for the Agreement this gate checked.
    async signCreateClaim(served, { origin, start } = {}) {
      const checked = current('createClaim');
      const mine = generation;
      if (!agreementHash) throw new IntentMismatch('agreement', 'the Agreement was not checked first');
      const { message, deliveryExpires } = createClaimMessage(checked, served, { origin, start, agreementHash, now: now() });
      return signDerived('createClaim', message, mine, Math.min(Date.parse(served.expiresAt), deliveryExpires));
    },
    // Arms the one covered write for the Agreement this gate checked.
    expectAgreementCreate() {
      current('agreementCreate');
      if (!agreementHash) throw new IntentMismatch('agreement', 'the Agreement was not checked first');
      create = { agreementHash };
      refusal = null;
    },
    // With `start`, ends the gate only for the Start that owns it; without, ends whatever is current.
    finish(start) {
      if (start === undefined || (start !== null && start === holder)) end();
    },
  });
}
