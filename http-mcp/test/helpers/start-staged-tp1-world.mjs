// Shared offline test world for staged testnet Start browser tests.
// Uses the real gate, real intent checks, real boundedJson, real sellerTextLine and real effect-boundary doubles.
import { canonicalize, compositeVerificationAddress, createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement, sha256Hex } from '@kynesyslabs/dacs';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../../public/portal/seller-session-delegation.mjs';
import { boundedJson } from '../../public/portal/embedded-wallet/bounded-http.mjs';
import { ebSign, ebTransmit } from '../../public/portal/embedded-wallet/effect-boundary.mjs';
import { createSdkWalletSession } from '../../public/portal/embedded-wallet/sdk-provider.mjs';
import { createIntentGate } from '../../public/portal-intent/gate.mjs';
import * as portal from '../../public/portal-intent/intent.mjs';
import { sellerTextLine } from '../../public/portal/seller-text.mjs';
import { PURPOSES, renderChallengeMessage } from '../../src/wallet/challenges.mjs';
import c0 from '../fixtures/c0-agreement.json' with { type: 'json' };
import { createWorld } from './effect-boundary-doubles.mjs';
import { createFakeIndexedDb } from './indexeddb-double.mjs';
import { authority, transport } from './portal-tp1.mjs';
import { now, party, purchase } from './tp1-create-content.mjs';
import { createFakeClock, createFakeLocks } from './wallet-fence-doubles.mjs';

export const ORIGIN = 'https://portal.example';
export const UUID_V4 = '11111111-2222-4333-8aaa-555555555555';
export const CONTEXT_HASH = 'c'.repeat(64);
const hexOf = (bytes) => Buffer.from(bytes).toString('hex');
const emptyHistory = (lane) => ({ success: true, data: { lane, identity: null, hash: null, records: [] } });

/** Builds one coherent TP-1 purchase and all six stage answers matching the server contract. */
export async function makeStagedFixture({
  needsProof = true, resumeKind = 'begin', feeCeilingOs = PAID_WRITE_FEE_CEILING_OS,
  sessionKeySeed = 3, buyerAddress = null, jobId = null, purchaseId = null, recordId = null,
} = {}) {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  if (purchaseId) input.view.id = purchaseId;
  if (recordId) input.start.intent.id = recordId;
  if (jobId) {
    input.view.terms.protocol.jobId = jobId;
    input.view.termsHash = sha256Hex(canonicalize(input.view.terms));
    input.start.delegation.payload = { ...input.start.delegation.payload, jobId };
  }
  if (buyerAddress) {
    const claim = `did:demos:agent:${buyerAddress.slice(2)}`;
    input.wallet = buyerAddress;
    input.view.terms.buyer.wallet = buyerAddress;
    input.view.termsHash = sha256Hex(canonicalize(input.view.terms));
    input.start.delegation.payload = { ...input.start.delegation.payload, buyer: claim };
  }
  if (sessionKeySeed !== 3) {
    input.start.delegation.payload = { ...input.start.delegation.payload, sessionPublicKey: party(sessionKeySeed).raw };
  }
  const intent = await portal.buildIntent({ ...input, paidWriteFeeCeilingOs: feeCeilingOs });
  const delegationPayload = input.start.delegation.payload;
  const delegationMessage = portal.delegationMessage(intent, delegationPayload, { now, check: checkSellerSessionDelegation }).message;
  const delegation = { payload: delegationPayload, message: delegationMessage };

  const t = input.view.terms;
  const scope = {
    buyer: `did:demos:agent:${input.wallet.slice(2)}`,
    seller: t.seller.claim,
    jobId: t.protocol.jobId,
    listingPin: { listingId: t.listing.listingId, version: t.listing.version, contentHash: t.listing.contentHash },
    contextScopeHash: CONTEXT_HASH,
    agreementHash: null,
    route: '/dacs/v1/sessions/begin',
    expiresAt: now + 30 * 60 * 1000,
  };
  const scopeHash = await portal.sha256Hex(portal.canonicalJson(scope));
  const proofBody = { requestId: UUID_V4, jobId: scope.jobId, buyer: scope.buyer, seller: scope.seller, listingPin: scope.listingPin, scopeHash, expiresAt: scope.expiresAt };
  const proofMessage = `dacs-session-begin:v1:${portal.canonicalJson(proofBody)}`;

  const agreementInput = structuredClone(c0.input);
  if (jobId) {
    agreementInput.jobId = jobId;
    agreementInput.buyer.vetRecordRef.anchor = { kind: 'storage-program', locator: compositeVerificationAddress(jobId, buyerAddress ? scope.buyer : agreementInput.buyer.identityBundle.presentedBy) };
    agreementInput.seller.vetRecordRef.anchor = { kind: 'storage-program', locator: compositeVerificationAddress(jobId, agreementInput.seller.identityBundle.presentedBy) };
  }
  if (buyerAddress) {
    agreementInput.buyer.identityBundle.presentedBy = scope.buyer;
    agreementInput.buyer.identityBundle.claims = [{ ref: scope.buyer }];
    agreementInput.buyer.vetRecordRef.anchor = { kind: 'storage-program', locator: compositeVerificationAddress(t.protocol.jobId, scope.buyer) };
  }
  const bundle = structuredClone(agreementInput.buyer.identityBundle);
  delete bundle.presentation;
  const identityMessage = `dacs-bundle-presentation:v1:${await portal.sha256Hex(portal.canonicalJson(bundle))}`;
  const generatedAt = agreementInput.generatedAt - 1;
  const draft = deriveFixedPriceAgreement({ ...agreementInput, generatedAt });
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const challenge = { sessionNonce: bundle.sessionNonce, expiresAt: now + 60_000 };
  const challengeScope = { generatedAt };
  const vetRefs = { buyer: agreementInput.buyer.vetRecordRef, seller: agreementInput.seller.vetRecordRef };
  const delivery = { id: 'd'.repeat(22), state: 'issued' };

  const baseView = {
    id: input.view.id,
    status: 'agreement_pending',
    terms: input.view.terms,
    termsHash: input.view.termsHash,
    delivery: null,
    expiresAt: input.view.expiresAt,
  };

  let resume = null;
  let startDelegation = delegation;
  if (resumeKind === 'begin') {
    resume = { kind: 'begin', message: proofMessage, scope, needsProof };
    startDelegation = null;
  } else if (resumeKind === 'reuse-delegation') {
    resume = { kind: 'reuse-delegation' };
  } else if (resumeKind === 'pending-presentation') {
    resume = { kind: 'pending', next: 'presentation', identity: { bundle }, challenge: { sessionNonce: challenge.sessionNonce }, challengeScope };
  } else if (resumeKind === 'pending-context') {
    resume = { kind: 'pending', next: 'context', identity: { bundle }, challenge: { sessionNonce: challenge.sessionNonce }, challengeScope };
  } else if (resumeKind === 'accepted') {
    resume = { kind: 'accepted', identity: { bundle }, challenge: { sessionNonce: challenge.sessionNonce }, challengeScope, context: { vetRefs }, agreement: { draft } };
  } else if (resumeKind === 'signed') {
    resume = { kind: 'signed', identity: { bundle }, challenge: { sessionNonce: challenge.sessionNonce }, challengeScope, context: { vetRefs }, agreement: { draft }, delivery };
  } else if (resumeKind === 'failed-fresh') {
    resume = { kind: 'failed', code: 'context_challenge_expired', freshPurchase: true };
    startDelegation = null;
  } else if (resumeKind === 'failed-vet') {
    resume = { kind: 'failed', code: 'party_vet_non_pass', freshPurchase: false };
    startDelegation = null;
  } else if (resumeKind === 'failed-validator-lost') {
    resume = { kind: 'failed', code: 'context_challenge_failed', freshPurchase: true };
    startDelegation = null;
  } else if (resumeKind === 'create-recovery') {
    resume = { kind: 'create-recovery', delivery: { id: delivery.id, state: 'claimed' } };
    startDelegation = null;
  } else if (resumeKind === 'draft') {
    resume = null;
  }

  const answers = {
    start: {
      status: 200,
      json: {
        ...baseView,
        paidWriteFeeCeilingOs: feeCeilingOs,
        start: {
          intent: input.start.intent,
          listing: input.start.listing,
          delegation: startDelegation,
          wallet: input.start.wallet,
          resume,
        },
      },
    },
    begin: { status: 200, json: { delegation } },
    delegation: { status: 200, json: { challenge, challengeScope, identity: { bundle, message: identityMessage } } },
    presentation: { status: 200, json: { next: 'context', challengeScope } },
    context: { status: 200, json: { identity: { bundle }, challengeScope, context: { vetRefs }, agreement: { draft } } },
    'wallet-check': { status: 200, json: { id: baseView.id, ready: true } },
    sign: { status: 200, json: { ...baseView, status: 'awaiting_approval', delivery } },
  };

  return { input, intent, delegation, scope, proofMessage, bundle, identityMessage, generatedAt, draft, plan, challenge, challengeScope, vetRefs, delivery, baseView, answers };
}

export const isWalletCheck = (url) => String(url).endsWith('/wallet-check');
/**
 * The server's answer to the check right before the wallet is asked: yes, or what `w.onCheck(body, count)` returns, a `{ status, json }`
 * or an Error for a lost one. The bodies are kept in `w.checks`, apart from the Start's own requests.
 */
export const walletCheckFetch = (w) => async (url, init) => {
  const body = JSON.parse(init.body);
  (w.checks ??= []).push(body);
  const reply = (await w.onCheck?.(body, w.checks.length)) ?? { json: { id: decodeURIComponent(String(url).split('/').at(-2)), ready: true } };
  if (reply instanceof Error) throw reply;
  return Response.json(reply.json, { status: reply.status ?? 200 });
};

/** Creates a recording gate + real boundedJson transport + fake clock for offline runStart tests. */
export function makeStagedWorld(fixture, { dialog = () => true, onStage, onHistory, onWorld, stage5, recheck = null, announce = null } = {}) {
  const wallet = fixture.input.wallet;
  const w = {
    time: now,
    wallet,
    locked: false,
    dialogs: [],
    signed: [],
    posts: [],
    checks: [],
    boundedCalls: [],
    logs: [],
    waits: [],
    stage5Calls: [],
    historyCalls: [],
  };

  w.gate = createIntentGate({
    approve: async (request) => { w.dialogs.push(request); return dialog(request, w.dialogs.length); },
    checkDelegation: checkSellerSessionDelegation,
    sameWireProfile,
    tp1IdentityRecord: TP1_IDENTITY_RECORD,
    now: () => w.time,
    announce,
  });

  w.gate.attach({
    isLocked: () => w.locked,
    getPublicAccount: () => (w.locked ? null : { address: wallet }),
    request: async ({ method, params, effect }) => {
      if (method === 'readEffectHistory') {
        const lane = params[0].lane;
        w.historyCalls.push(lane);
        return onHistory ? onHistory(lane) : emptyHistory(lane);
      }
      if (method !== 'sign') return { success: false, error: { code: 'unexpected_method' } };
      const message = params[0];
      const ok = await w.gate.approve({ method: 'sign', address: wallet, message });
      if (ok !== true) return { success: false, error: { code: 'user_rejected' } };
      const hash = await portal.sha256Hex(message);
      const lane = JSON.stringify(['msg', effect.operationId, effect.purpose, hash]);
      const world = createWorld({ operationId: effect.operationId, lane });
      onWorld?.(world, effect);
      world.checks.approval = () => effect.approval();
      const sigBytes = new Uint8Array(64).fill(0x21 + w.signed.length);
      const innerSign = async () => { w.signed.push({ purpose: effect.purpose, message }); return sigBytes; };
      const innerSend = async (bytes) => effect.submit(hexOf(bytes));
      try {
        const pass = await world.runPass({
          approvalRevision: effect.approvalRevision,
          sign: (handle) => ebSign(innerSign, handle)(),
          stages: [{ name: 'dispatch', send: (handle, bytes) => ebTransmit(innerSend, handle)(bytes) }],
        });
        const outcome = pass.outcomes[0];
        if (outcome?.state !== 'acknowledged') return { success: false, error: { code: 'dispatch_not_acknowledged' } };
        return { success: true, data: { signature: hexOf(sigBytes), type: 'ed25519', address: wallet, submitted: outcome.result } };
      } catch (error) {
        return { success: false, error: { code: error.code ?? 'pass_failed', message: error.message } };
      }
    },
  });

  const fetchImpl = async (url, init) => {
    const stage = String(url).split('/').at(-1);
    const body = JSON.parse(init.body);
    w.posts.push({ stage, url: String(url), body });
    const reply = onStage ? await onStage(stage, body, w.posts.length) : fixture.answers[stage];
    if (reply instanceof Error) throw reply;
    const raw = typeof reply.raw === 'string' ? reply.raw : JSON.stringify(reply.json);
    return new Response(raw, { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
  };

  w.boundedJson = (url, options) => {
    if (isWalletCheck(url)) return boundedJson(url, { ...options, fetchImpl: walletCheckFetch(w) });
    w.boundedCalls.push({ url, maxBytes: options.maxBytes, deadlineMs: options.deadlineMs, credentials: options.credentials, acceptType: typeof options.accept });
    return boundedJson(url, { ...options, fetchImpl });
  };

  w.stage5 = stage5 ?? (async (args) => { w.stage5Calls.push(args); return args.view; });
  w.runArgs = () => ({
    id: fixture.input.view.id,
    token: 'tok_test',
    address: wallet,
    gate: w.gate,
    api: async () => { throw new Error('unexpected passive api call'); },
    origin: ORIGIN,
    sdk: true,
    boundedJson: w.boundedJson,
    sellerTextLine,
    stage5: w.stage5,
    recheck,
    log: (text, cls) => w.logs.push({ text, cls }),
    now: () => w.time,
    wait: async (ms) => { w.waits.push(ms); w.time += ms; },
  });
  return w;
}

/** Creates a staged Start world backed by the real createSdkWalletSession and real Demos runtime (no sign stand-in). */
export async function makeRealWalletStagedWorld(t, { needsProof = true, resumeKind = 'begin', dialog = () => true, onStage, stage5, recheck = null } = {}) {
  globalThis.window ??= globalThis;
  globalThis.document ??= { baseURI: `${ORIGIN}/portal/assets/embedded-wallet/`, currentScript: null };
  const prevLocation = globalThis.location;
  globalThis.location = new URL(`${ORIGIN}/`);
  t.after(() => { globalThis.location = prevLocation; });
  const { Demos, validateMnemonic } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');

  const profile = transport(ORIGIN);
  const clock = createFakeClock();
  const indexedDB = createFakeIndexedDb();
  const locks = createFakeLocks();
  const w = {
    time: now,
    dialogs: [],
    signed: [],
    posts: [],
    checks: [],
    boundedCalls: [],
    logs: [],
    waits: [],
    stage5Calls: [],
  };

  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === '/portal/api/stop-state') return Response.json({ stopped: false });
    if (String(url) === profile.authorityUrl) return Response.json(authority());
    throw new Error(`unexpected fetch: ${url}`);
  });

  class ObservedDemos extends Demos {
    async signMessage(message, options) {
      const res = await super.signMessage(message, options);
      w.signed.push({ message, options, signature: String(res.data).replace(/^0x/, '').toLowerCase() });
      return res;
    }
  }

  w.gate = createIntentGate({
    checkSignature: async () => true,
    approve: async (request) => { w.dialogs.push(request); return dialog(request, w.dialogs.length); },
    checkDelegation: checkSellerSessionDelegation,
    sameWireProfile,
    tp1IdentityRecord: TP1_IDENTITY_RECORD,
    now: () => w.time,
  });

  w.session = createSdkWalletSession({
    DemosCtor: ObservedDemos,
    validateMnemonic,
    approve: w.gate.approve,
    transactionTransport: profile,
    indexedDB,
    locks,
    clock,
  });
  t.after(() => w.session.lock());
  const { address } = await w.session.create();
  w.wallet = address;
  w.gate.attach(w.session);

  const fixture = await makeStagedFixture({ needsProof, resumeKind, buyerAddress: address });
  w.fixture = fixture;

  const fetchImpl = async (url, init) => {
    const stage = String(url).split('/').at(-1);
    const body = JSON.parse(init.body);
    w.posts.push({ stage, url: String(url), body });
    const reply = onStage ? await onStage(stage, body, w.posts.length) : fixture.answers[stage];
    if (reply instanceof Error) throw reply;
    const raw = typeof reply.raw === 'string' ? reply.raw : JSON.stringify(reply.json);
    return new Response(raw, { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
  };

  w.boundedJson = (url, options) => {
    if (isWalletCheck(url)) return boundedJson(url, { ...options, fetchImpl: walletCheckFetch(w) });
    w.boundedCalls.push({ url, maxBytes: options.maxBytes, deadlineMs: options.deadlineMs, credentials: options.credentials, acceptType: typeof options.accept });
    return boundedJson(url, { ...options, fetchImpl });
  };

  w.stage5 = stage5 ?? (async (args) => { w.stage5Calls.push(args); return args.view; });
  w.runArgs = () => ({
    id: fixture.input.view.id,
    token: 'tok_test',
    address: w.wallet,
    gate: w.gate,
    api: async () => { throw new Error('unexpected passive api call'); },
    origin: ORIGIN,
    sdk: true,
    boundedJson: w.boundedJson,
    sellerTextLine,
    stage5: w.stage5,
    recheck,
    log: (text, cls) => w.logs.push({ text, cls }),
    now: () => w.time,
    wait: async (ms) => { w.waits.push(ms); w.time += ms; },
  });
  return w;
}

/** Builds one valid Agreement CREATE claim challenge for testing gate.signCreateClaim restoration. */
export function makeServedClaim(fx, { time = now, ttl = 300_000, state = 'issued', origin = ORIGIN } = {}) {
  const delivery = { id: fx.delivery.id, state, requestHash: sha256Hex('request'), feeCeilingOs: '4000000000', retirement: null };
  const expiresAt = new Date(time + ttl).toISOString();
  const binding = {
    operation: fx.intent.purchase, 'terms-hash': fx.intent.termsHash, 'agreement-hash': fx.plan.agreementHash,
    start: fx.intent.record, delivery: delivery.id, 'request-hash': delivery.requestHash,
    'delivery-expires': String(fx.intent.expiresAt), account: fx.intent.account,
  };
  return {
    challengeId: `chl_${'c'.repeat(16)}`, expiresAt, delivery,
    message: renderChallengeMessage({
      origin, purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: fx.input.wallet, binding,
      nonce: 'n'.repeat(22), issuedAt: new Date(time).toISOString(), expiresAt,
    }),
  };
}

export { sha256Hex, PAID_WRITE_FEE_CEILING_OS, sellerTextLine };
