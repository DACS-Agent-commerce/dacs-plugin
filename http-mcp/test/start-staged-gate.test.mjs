// Gate, effect-context and message-lane tests for a staged testnet Start.
// Drives the real gate, effect boundary doubles and SDK wallet session directly without routes or page code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement, sha256Hex } from '@kynesyslabs/dacs';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../public/portal/seller-session-delegation.mjs';
import { ebSign, ebTransmit } from '../public/portal/embedded-wallet/effect-boundary.mjs';
import { createSdkWalletSession } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { createIntentGate, START_ANNOUNCEMENT } from '../public/portal-intent/gate.mjs';
import { approvalRevision, beginProofRevision, effectFor } from '../public/portal-intent/effect-context.mjs';
import * as portal from '../public/portal-intent/intent.mjs';
import { PURPOSES, renderChallengeMessage } from '../src/wallet/challenges.mjs';
import { verifyDemosSignature } from '../src/wallet/demos-signature.mjs';
import c0 from './fixtures/c0-agreement.json' with { type: 'json' };
import { createWorld } from './helpers/effect-boundary-doubles.mjs';
import { makeRealWalletStagedWorld } from './helpers/start-staged-tp1-world.mjs';
import { captureWalletDebit, now, party, purchase, tp1CreateContent } from './helpers/tp1-create-content.mjs';

const ORIGIN = 'https://portal.example';
const UUID_V4 = '11111111-2222-4333-8aaa-555555555555';
const CONTEXT_HASH = 'c'.repeat(64);
const mismatch = (field) => ({ name: 'IntentMismatch', field });
const later = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const emptyHistory = (lane) => ({ success: true, data: { lane, identity: null, hash: null, records: [] } });
const hexOf = (bytes) => Buffer.from(bytes).toString('hex');

async function makeBeginFixture(input, { requestId = UUID_V4, scopeOverrides = {}, messageOverride, needsProof = true } = {}) {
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
    ...scopeOverrides,
  };
  const scopeHash = await portal.sha256Hex(portal.canonicalJson(scope));
  const body = { requestId, jobId: scope.jobId, buyer: scope.buyer, seller: scope.seller, listingPin: scope.listingPin, scopeHash, expiresAt: scope.expiresAt };
  const message = messageOverride ?? `dacs-session-begin:v1:${portal.canonicalJson(body)}`;
  const start = { ...input.start, delegation: null, resume: { kind: 'begin', message, scope, needsProof } };
  return { scope, scopeHash, message, start, requestId };
}

function makeServedClaim(w, { ttl = 300_000, state = 'issued' } = {}) {
  const delivery = { id: 'd'.repeat(22), state, requestHash: sha256Hex('request'), feeCeilingOs: '4000000000', retirement: null };
  const expiresAt = new Date(w.time + ttl).toISOString();
  const binding = {
    operation: w.intent.purchase, 'terms-hash': w.intent.termsHash, 'agreement-hash': w.plan.agreementHash,
    start: w.intent.record, delivery: delivery.id, 'request-hash': delivery.requestHash,
    'delivery-expires': String(w.intent.expiresAt), account: w.intent.account,
  };
  return {
    challengeId: `chl_${'c'.repeat(16)}`, expiresAt, delivery,
    message: renderChallengeMessage({
      origin: ORIGIN, purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: w.wallet, binding,
      nonce: 'n'.repeat(22), issuedAt: new Date(w.time).toISOString(), expiresAt,
    }),
  };
}

/** Attaches a session wired to the real effect-boundary world (consent before pass, two refreshes + signer tail + one submit). */
function boundaryGate({ dialog = () => true, claimSignature, onHistory, onWorld, onResume } = {}) {
  const wallet = party(1).address;
  const w = {
    time: now, wallet, locked: false, address: wallet, dialogs: [], claims: [], historyCalls: [],
    sessionCalls: [], signed: [], resumed: [], submits: [], approvalTrace: [], lastEffect: null, lastWorld: null,
  };
  w.gate = createIntentGate({
    checkSignature: async () => true,
    approve: async (request) => { w.dialogs.push(request); return dialog(request, w.dialogs.length); },
    checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD,
    now: () => w.time,
    claimSignature: claimSignature ?? (async (checked, step) => { w.claims.push({ record: checked.record, wallet: checked.wallet, step }); }),
  });
  w.gate.attach({
    isLocked: () => w.locked,
    getPublicAccount: () => (w.locked ? null : { address: w.address }),
    request: async ({ method, params, effect }) => {
      w.sessionCalls.push({ method, params });
      if (method === 'readEffectHistory') {
        const lane = params[0].lane;
        w.historyCalls.push(lane);
        return onHistory ? onHistory(lane) : emptyHistory(lane);
      }
      if (method === 'resumeEffect') {
        // As the wallet: its own consent request for the lane's hash, then the kept signature through the effect. It never signs.
        await onResume?.();
        const ask = { method: 'sign', address: w.address, message: `Submit the retained signature for message hash ${JSON.parse(params[0].lane)[3]}` };
        if (await w.gate.approve(ask) !== true || effect.approval() !== true) return { success: false, error: { code: 'user_rejected' } };
        w.resumed.push({ lane: params[0].lane, again: effect.again });
        return { success: true, data: { submitted: await effect.submit('42'.repeat(64)) } };
      }
      if (method !== 'sign') return { success: false, error: { code: 'unexpected_method' } };
      const message = params[0];
      const ok = await w.gate.approve({ method: 'sign', address: w.address, message });
      if (ok !== true) return { success: false, error: { code: 'user_rejected' } };
      const hash = await portal.sha256Hex(message);
      const lane = JSON.stringify(['msg', effect.operationId, effect.purpose, hash]);
      const world = createWorld({ operationId: effect.operationId, lane });
      w.lastEffect = effect;
      w.lastWorld = world;
      world.checks.approval = (rev) => {
        assert.equal(rev, effect.approvalRevision);
        const answer = effect.approval();
        w.approvalTrace.push(answer);
        return answer;
      };
      onWorld?.(world, effect, lane);
      const sigBytes = new Uint8Array(64).fill(0x42);
      const innerSign = async () => { w.signed.push(message); return sigBytes; };
      const innerSend = async (bytes) => {
        const submitted = await effect.submit(hexOf(bytes));
        w.submits.push({ hex: hexOf(bytes), submitted });
        return submitted;
      };
      try {
        const pass = await world.runPass({
          approvalRevision: effect.approvalRevision,
          sign: (handle) => ebSign(innerSign, handle)(),
          stages: [{ name: 'dispatch', send: (handle, bytes) => ebTransmit(innerSend, handle)(bytes) }],
        });
        const outcome = pass.outcomes[0];
        if (outcome?.state !== 'acknowledged') return { success: false, error: { code: 'dispatch_not_acknowledged' } };
        return { success: true, data: { signature: hexOf(sigBytes), type: 'ed25519', address: w.address, submitted: outcome.result } };
      } catch (error) {
        return { success: false, error: { code: error.code ?? 'pass_failed', message: error.message } };
      }
    },
  });
  return w;
}

async function openTestnet(options = {}) {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  const w = boundaryGate(options);
  const intent = await portal.buildIntent(input);
  const bundle = structuredClone(c0.input.buyer.identityBundle);
  delete bundle.presentation;
  const generatedAt = c0.input.generatedAt - 1;
  const draft = deriveFixedPriceAgreement({ ...structuredClone(c0.input), generatedAt });
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const challenge = { sessionNonce: bundle.sessionNonce, expiresAt: now + 60_000 };
  const vetRefs = { buyer: c0.input.buyer.vetRecordRef, seller: c0.input.seller.vetRecordRef };
  const delegationMsg = portal.delegationMessage(intent, input.start.delegation.payload, { now, check: checkSellerSessionDelegation }).message;
  Object.assign(w, { input, intent, bundle, generatedAt, draft, plan, challenge, vetRefs, delegationMsg });
  w.fence = w.gate.beginStart(w.wallet);
  await w.gate.open(intent, { start: w.fence });
  return w;
}

test('approvalRevision binds the immutable scope and ignores record id, clocks and per-key delegation fields', async () => {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  const intent = await portal.buildIntent(input);
  const rev = await approvalRevision(intent);
  assert.match(rev, /^start:[0-9a-f]{64}$/);
  assert.equal(rev.length, 70);

  // Per-key delegation members, record id, approvedAt and Start expiry do not change the revision.
  const same = await approvalRevision({
    ...intent,
    record: 'rec_bbbbbbbbbbbbbbbbbbbbbb',
    approvedAt: intent.approvedAt + 5000,
    expiresAt: intent.expiresAt + 5000,
    delegation: { ...intent.delegation, sessionPublicKey: party(9).raw, notBefore: intent.delegation.notBefore + 1000 },
  });
  assert.equal(same, rev);

  // Advancing planned nonce changes writes and therefore the revision.
  const nextNonce = await approvalRevision({ ...intent, writes: [{ step: 'agreementCreate', nonce: intent.writes[0].nonce + 1 }] });
  assert.notEqual(nextNonce, rev);

  // Changing each immutable member singly changes the digest.
  const mutations = [
    ['version', { version: 'other' }],
    ['purchase', { purchase: 'pur_other' }],
    ['account', { account: 'acct_other' }],
    ['wallet', { wallet: party(4).address }],
    ['buyer', { buyer: party(4).claim }],
    ['termsHash', { termsHash: 'e'.repeat(64) }],
    ['profile', { profile: 'devnet' }],
    ['job', { job: '01J00000000000000000000000' }],
    ['listing', { listing: { ...intent.listing, version: intent.listing.version + 1 } }],
    ['anchor', { anchor: { ...intent.anchor, locator: 'stor-' + 'a'.repeat(40) } }],
    ['seller', { seller: { ...intent.seller, did: party(5).claim } }],
    ['price', { price: { ...intent.price, amountOs: '3500000000' } }],
    ['network', { network: { ...intent.network, name: 'other-net' } }],
    ['agreement', { agreement: { ...intent.agreement, deadlineAfterMs: intent.agreement.deadlineAfterMs + 1000 } }],
    ...Object.entries({
      version: '2', kind: 'other-kind', buyer: party(4).claim, seller: party(5).claim,
      listingPin: { ...intent.delegation.listingPin, version: intent.delegation.listingPin.version + 1 }, jobId: '01J00000000000000000000000',
    }).map(([member, value]) => [`delegation.${member}`, { delegation: { ...intent.delegation, [member]: value } }]),
    ['delegation.expiresAt', { delegation: { ...intent.delegation, expiresAt: intent.delegation.expiresAt + 1000 } }],
    ['delegation.profile', { delegation: { ...intent.delegation, profile: { ...intent.delegation.profile, revision: 'TP-2' } } }],
    ['vet', { vet: { mode: 'placeholder' } }],
    ['steps', { steps: [...intent.steps, 'extra'] }],
    ['writes', { writes: [{ step: 'agreementCreate', nonce: 99 }] }],
    ['fees', { fees: { ...intent.fees, totalOs: '19000000000' } }],
  ];
  for (const [label, patch] of mutations) {
    assert.notEqual(await approvalRevision({ ...intent, ...patch }), rev, label);
  }

  // effectFor is synchronous and maps live() false or throw to approval_consumed.
  let ok = true;
  const eff = effectFor(intent, 'delegation', { revision: rev, submit: async () => 'ok', live: () => { if (ok === 'throw') throw new Error('boom'); return ok; } });
  assert.equal(eff.operationId, intent.purchase);
  assert.equal(eff.approvalRevision, rev);
  assert.equal(eff.purpose, 'delegation');
  assert.equal(eff.approval(), true);
  ok = false;
  assert.equal(eff.approval(), 'approval_consumed');
  ok = 'throw';
  assert.equal(eff.approval(), 'approval_consumed');

  const proofRev = await beginProofRevision({ purchase: intent.purchase, termsHash: intent.termsHash, wallet: intent.wallet, message: 'dacs-session-begin:v1:{}' });
  assert.match(proofRev, /^begin:[0-9a-f]{64}$/);
  assert.equal(proofRev.length, 70);
});

test('one wallet consent stays valid through two refreshes and signer tail, permits one submit, and refuses invalidation or reuse', async () => {
  const w = await openTestnet();
  let submitCalls = 0;
  let liveDuplicateRejected = false;
  const res = await w.gate.signDelegation(w.input.start.delegation.payload, {
    message: w.delegationMsg,
    submit: async (sig) => {
      submitCalls += 1;
      if (submitCalls === 1) {
        // While tok is still live inside the first send, a second submit must reject via tok.dispatched.
        assert.equal(w.lastEffect.approval(), true);
        await assert.rejects(w.lastEffect.submit(sig), { code: 'approval_consumed' });
        liveDuplicateRejected = true;
      }
      return { accepted: sig };
    },
  });
  assert.equal(liveDuplicateRejected, true);
  assert.equal(res.type, 'ed25519');
  assert.equal(res.address, w.wallet);
  assert.deepEqual(res.submitted, { accepted: res.signature });
  assert.deepEqual(w.approvalTrace, [true, true, true]);
  assert.equal(w.signed.length, 1);
  assert.equal(submitCalls, 1);
  // Retained callbacks stay refused after settlement.
  assert.equal(w.lastEffect.approval(), 'approval_consumed');
  await assert.rejects(w.lastEffect.submit('ab'.repeat(64)), { code: 'approval_consumed' });
  assert.equal(submitCalls, 1);

  // Invalidate at authority read 3 (before signer tail): finish, replace, peerStarted, lock, expiry, repeat consent.
  const invalidators = [
    ['finish', (x) => x.gate.finish(x.fence)],
    ['replace', (x) => x.gate.beginStart(x.wallet)],
    ['peerStarted', (x) => x.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: x.wallet })],
    ['lock', (x) => { x.locked = true; }],
    ['expire', (x) => { x.time = x.intent.expiresAt; }],
    ['repeatConsent', async (x) => {
      const second = await x.gate.approve({ method: 'sign', address: x.wallet, message: x.delegationMsg });
      assert.equal(second, false);
    }],
  ];
  for (const [label, breakIt] of invalidators) {
    let calls = 0;
    const x = await openTestnet({
      onWorld: (world) => world.on('authority', 3, () => breakIt(x)),
    });
    await assert.rejects(
      x.gate.signDelegation(x.input.start.delegation.payload, { message: x.delegationMsg, submit: async () => { calls += 1; } }),
      IntentMismatchErrorOrSuperseded,
      label,
    );
    assert.equal(x.signed.length, 0, `${label}: zero signatures`);
    assert.equal(calls, 0, `${label}: zero submits`);
    // Even after a fresh Start with the same revision, the failed pass's callback stays refused.
    const oldEffect = x.lastEffect;
    x.locked = false;
    x.time = now;
    const freshFence = x.gate.beginStart(x.wallet);
    await x.gate.open(x.intent, { start: freshFence });
    assert.equal(oldEffect.approval(), 'approval_consumed', `${label}: old callback stays refused`);
    await assert.rejects(oldEffect.submit('cd'.repeat(64)), { code: 'approval_consumed' });
  }

  // Invalidate between signing and submit: zero submits.
  let postSignSubmits = 0;
  const z = await openTestnet({
    onWorld: (world) => world.on('authority', 4, () => z.gate.finish(z.fence)),
  });
  await assert.rejects(
    z.gate.signDelegation(z.input.start.delegation.payload, { message: z.delegationMsg, submit: async () => { postSignSubmits += 1; } }),
    mismatch('superseded'),
  );
  assert.equal(z.signed.length, 1);
  assert.equal(postSignSubmits, 0);
});

const NOT_KEPT = 'Your wallet already signed this step once, but the server did not have the signature when this start began. The wallet does not sign or send it again, so this start cannot go on. Nothing was paid. End this purchase and prepare a new one.';
const SENT_TWICE = 'Your wallet may have sent its signature for this step twice, but the server did not have it when this start began. The wallet does not sign or send it again, so this start cannot go on. Nothing was paid. End this purchase and prepare a new one.';

function IntentMismatchErrorOrSuperseded(err) {
  return err && err.name === 'IntentMismatch';
}

test('a kept signature without a saved answer goes out once more unsigned; answered, mismatched or unreadable message lanes refuse before claim or signing with zero resends', async () => {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  const intent = await portal.buildIntent(input);
  const rev = await approvalRevision(intent);
  const delegationMsg = portal.delegationMessage(intent, input.start.delegation.payload, { now, check: checkSellerSessionDelegation }).message;
  const hash = await portal.sha256Hex(delegationMsg);
  const lane = JSON.stringify(['msg', intent.purchase, 'delegation', hash]);
  const identity = { operationId: intent.purchase, pinVersion: 'pin-1', approvalRevision: rev };

  const histories = [
    ['signed', { success: true, data: { lane, identity, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }] } }],
    ['signed-held', { success: true, data: { lane, identity, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }, { seq: 2, kind: 'signed-held', stage: 'dispatch', passId: 'p1' }] } }],
    ['dispatch-withheld', { success: true, data: { lane, identity, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }, { seq: 2, kind: 'dispatch-started', stage: 'dispatch', passId: 'p1' }, { seq: 3, kind: 'dispatch-withheld', stage: 'dispatch', passId: 'p1' }] } }],
    ['dispatch-started', { success: true, data: { lane, identity, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }, { seq: 2, kind: 'dispatch-started', stage: 'dispatch', passId: 'p1' }] } }],
    ['dispatch-unknown', { success: true, data: { lane, identity, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }, { seq: 2, kind: 'dispatch-unknown', stage: 'dispatch', passId: 'p1' }] } }],
    ['dispatch-acknowledged', { success: true, data: { lane, identity, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }, { seq: 2, kind: 'dispatch-acknowledged', stage: 'dispatch', passId: 'p1' }] } }],
    ['observed', { success: true, data: { lane, identity, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }, { seq: 2, kind: 'observed', passId: 'p1' }] } }],
    ['changed-hash', { success: true, data: { lane, identity, hash: '0'.repeat(64), records: [{ seq: 1, kind: 'signed', passId: 'p1' }] } }],
    ['changed-revision', { success: true, data: { lane, identity: { ...identity, approvalRevision: 'start:' + 'f'.repeat(64) }, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }] } }],
    ['other-purchase', { success: true, data: { lane, identity: { ...identity, operationId: 'pur_other' }, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }] } }],
    ['no-signature', { success: true, data: { lane, identity, hash, records: [{ seq: 1, kind: 'signing-started', passId: 'p1' }] } }],
    ['unreadable', { success: false, error: { code: 'eb_indexeddb_unavailable' } }],
  ];
  const UNKNOWN = ['changed-hash', 'changed-revision', 'other-purchase', 'no-signature', 'unreadable'];
  const SENT_AGAIN = ['signed', 'signed-held', 'dispatch-withheld', 'dispatch-started', 'dispatch-unknown'];
  for (const [label, answer] of histories) {
    let submits = 0;
    const w = await openTestnet({ onHistory: () => answer });
    w.dialogs.length = 0;
    w.sessionCalls.length = 0;
    if (SENT_AGAIN.includes(label)) {
      // Its second send is its last one.
      const send = label === 'dispatch-started' ? 'last' : 'again';
      const sent = [], signed = () => w.gate.signDelegation(w.input.start.delegation.payload, { message: w.delegationMsg, submit: async (...given) => { sent.push(given); return 'taken'; } });
      assert.equal((await signed()).submitted, 'taken', label);
      await assert.rejects(signed(), mismatch('step'), `${label}: once under this approval`);
      assert.deepEqual(w.sessionCalls, [{ method: 'readEffectHistory', params: [{ lane }] }, { method: 'resumeEffect', params: [{ lane }] }], label);
      assert.deepEqual([sent, w.resumed, w.signed, w.dialogs], [[['42'.repeat(64), send]], [{ lane, again: true }], [], []], label);
      assert.deepEqual(w.claims, [{ record: intent.record, wallet: intent.wallet, step: 'delegation' }], `${label}: a send needs a claim too`);
      continue;
    }
    const laneErr = await w.gate.signDelegation(w.input.start.delegation.payload, { message: w.delegationMsg, submit: async () => { submits += 1; } }).then(() => null, (e) => e);
    assert.ok(laneErr && laneErr.name === 'IntentMismatch' && laneErr.field === 'step', label);
    if (UNKNOWN.includes(label)) {
      assert.equal(laneErr.outcomeUnknown, true, `${label}: outcomeUnknown`);
      assert.match(laneErr.message, /outcome unknown/i, `${label}: says outcome unknown`);
      assert.ok(laneErr.message.includes(intent.purchase), `${label}: includes order number`);
      assert.match(laneErr.message, /check purchase .* status before starting again/i, `${label}: advises status check`);
      assert.doesNotMatch(laneErr.message, /nothing was (signed|sent|paid)/i, `${label}: never claims nothing was signed/sent/paid`);
    } else {
      // The wallet's own record of exactly this step: the server asks for it again, so it had no signature when this Start began.
      assert.deepEqual([laneErr.message, laneErr.outcomeUnknown], [NOT_KEPT, undefined], label);
    }
    assert.deepEqual(w.sessionCalls.map((c) => c.method), ['readEffectHistory'], `${label}: no session call after read`);
    assert.equal(w.claims.length, 0, `${label}: zero claims`);
    assert.equal(w.dialogs.length, 0, `${label}: zero dialogs`);
    assert.equal(w.signed.length, 0, `${label}: zero signatures`);
    assert.equal(submits, 0, `${label}: zero submits`);
  }
});

test('gate.approve refuses retained-signature requests (including real session resumeEffect) and unarmed probes in every state', async (t) => {
  // Real sdk-provider resumeEffect with gate.approve as approve: tests live Start, before any Start, and after finish.
  t.mock.method(Date, 'now', () => now);
  const wallet = party(1).address;
  const dialogs = [];
  const gate = createIntentGate({
    checkSignature: async () => true,
    approve: async (req) => { dialogs.push(req); return true; },
    checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => now,
  });
  const transport = {
    profile: 'testnet-tp1', network: TP1_IDENTITY_RECORD.network, chainIdentity: TP1_IDENTITY_RECORD.chainIdentity,
    pinVersion: TP1_IDENTITY_RECORD.pinVersion,
    rpcUrl: `${ORIGIN}/portal/api/devnet-native-wallet-rpc`,
    bindingUrl: `${ORIGIN}/portal/api/devnet-native-wallet-binding`,
    authorityUrl: `${ORIGIN}/portal/api/tp1/authority`,
  };
  const authorityBody = JSON.stringify({
    profile: 'testnet-tp1', network: TP1_IDENTITY_RECORD.network, chainIdentity: TP1_IDENTITY_RECORD.chainIdentity,
    pinVersion: TP1_IDENTITY_RECORD.pinVersion, observedAt: now,
    recordDigest: (await import('../public/portal/tp1-identity-record.mjs')).TP1_IDENTITY_RECORD_DIGEST,
  });
  const prevOrigin = globalThis.location;
  const prevFetch = globalThis.fetch;
  globalThis.location = new URL(`${ORIGIN}/`);
  globalThis.fetch = async () => new Response(authorityBody, { status: 200, headers: { 'content-type': 'application/json' } });
  let resumedDispatches = 0;
  class FakeDemos {
    crypto = { sign: async () => ({ algorithm: 'ed25519', signature: new Uint8Array(64) }) };
    async connect() {}
    async connectWallet() { return wallet; }
    getAddress() { return wallet; }
    disconnect() {}
    async call() { return {}; }
    async sign() { return {}; }
    async signMessage() { return { type: 'ed25519', data: 'aa'.repeat(64) }; }
  }
  const realSession = createSdkWalletSession({
    DemosCtor: FakeDemos,
    validateMnemonic: () => true,
    approve: gate.approve,
    transactionTransport: transport,
    clock: { now: () => now, setTimer: (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return () => clearTimeout(timer); } },
    locks: { request: (_n, _o, fn) => fn({}) },
  });
  gate.attach(realSession);
  try {
    await realSession.importMnemonic('test '.repeat(12).trim());
    const hash = 'a'.repeat(64);
    const lane = JSON.stringify(['msg', 'pur_test', 'delegation', hash]);
    const effect = { operationId: 'pur_test', approvalRevision: 'start:' + 'b'.repeat(64), purpose: 'delegation', approval: () => true, submit: async () => { resumedDispatches += 1; return {}; } };

    // State 1: before any Start (real sdk-provider resumeEffect!).
    const rBefore = await realSession.request({ method: 'resumeEffect', params: [{ lane }], effect });
    assert.equal(rBefore.success, false);
    assert.equal(rBefore.error.code, 'user_rejected');
    assert.equal(dialogs.length, 0);
    assert.equal(resumedDispatches, 0);

    // State 2: during a live Start (real sdk-provider resumeEffect!).
    const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
    const intent = await portal.buildIntent(input);
    const fence = gate.beginStart(wallet);
    await gate.open(intent, { start: fence });
    dialogs.length = 0;
    const rDuring = await realSession.request({ method: 'resumeEffect', params: [{ lane }], effect });
    assert.equal(rDuring.success, false);
    assert.equal(rDuring.error.code, 'user_rejected');
    assert.equal(dialogs.length, 0);
    assert.equal(resumedDispatches, 0);

    // State 3: after finish (real sdk-provider resumeEffect!).
    gate.finish(fence);
    const rAfter = await realSession.request({ method: 'resumeEffect', params: [{ lane }], effect });
    assert.equal(rAfter.success, false);
    assert.equal(rAfter.error.code, 'user_rejected');
    assert.equal(dialogs.length, 0);
    assert.equal(resumedDispatches, 0);
  } finally {
    realSession.lock();
    globalThis.location = prevOrigin;
    globalThis.fetch = prevFetch;
  }

  // Unarmed probes while readEffectHistory is paused during live signDelegation and during begin-proof opening (no intent).
  const paused = later();
  const asked = later();
  const w = await openTestnet({ onHistory: async (lane) => { asked.resolve(); await paused.promise; return emptyHistory(lane); } });
  w.dialogs.length = 0;
  const pending = w.gate.signDelegation(w.input.start.delegation.payload, { message: w.delegationMsg, submit: async () => ({}) });
  await asked.promise;
  assert.equal(await w.gate.approve({ method: 'sign', address: w.wallet, message: w.delegationMsg }), false);
  assert.equal(await w.gate.approve({}), false);
  assert.equal(w.dialogs.length, 0);
  paused.resolve();
  await assert.rejects(pending, mismatch('step'));
  assert.equal(w.signed.length, 0);

  // Repeat unarmed probe during begin-proof opening (no intent installed).
  const p2 = later(), a2 = later();
  const w2 = boundaryGate({ onHistory: async (lane) => { a2.resolve(); await p2.promise; return emptyHistory(lane); } });
  const input2 = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  const fx = await makeBeginFixture(input2);
  const fence2 = w2.gate.beginStart(w2.wallet);
  const pendingProof = w2.gate.beginProof(input2.view, { start: fx.start, fence: fence2, submit: async () => ({ delegation: input2.start.delegation }) });
  await a2.promise;
  assert.equal(await w2.gate.approve({ method: 'sign', address: w2.wallet, message: fx.message }), false);
  assert.equal(await w2.gate.approve({}), false);
  assert.equal(w2.dialogs.length, 0);
  p2.resolve();
  await assert.rejects(pendingProof, mismatch('step'));
  assert.equal(w2.signed.length, 0);
});

test('beginProof checks every scope/message field, requires approval of exact bytes, runs the effect pass, and omits signing when needsProof is false', async () => {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });

  // Negative variations: each must reject before dialog or permit.
  const badVariants = [
    ['wrong prefix', async () => makeBeginFixture(input, { messageOverride: 'dacs-other:v1:{}' })],
    ['non-canonical message', async () => {
      const f = await makeBeginFixture(input);
      const body = f.message.slice('dacs-session-begin:v1:'.length);
      return { ...f, start: { ...f.start, resume: { ...f.start.resume, message: `dacs-session-begin:v1:${body.replace('{', '{ ')}` } } };
    }],
    ['mismatched scopeHash inside message', async () => {
      const f = await makeBeginFixture(input);
      const body = JSON.parse(f.message.slice('dacs-session-begin:v1:'.length));
      body.scopeHash = '0'.repeat(64);
      return { ...f, start: { ...f.start, resume: { ...f.start.resume, message: `dacs-session-begin:v1:${portal.canonicalJson(body)}` } } };
    }],
    ['non-v4 requestId', async () => makeBeginFixture(input, { requestId: '11111111-2222-1333-8444-555555555555' })],
    ['uppercase requestId', async () => makeBeginFixture(input, { requestId: UUID_V4.toUpperCase() })],
    ['wrong job', async () => makeBeginFixture(input, { scopeOverrides: { jobId: '01J00000000000000000000000' } })],
    ['wrong buyer', async () => makeBeginFixture(input, { scopeOverrides: { buyer: party(4).claim } })],
    ['wrong seller', async () => makeBeginFixture(input, { scopeOverrides: { seller: party(5).claim } })],
    ['wrong listing', async () => makeBeginFixture(input, { scopeOverrides: { listingPin: { ...input.view.terms.listing, version: 99 } } })],
    ['bad context hash', async () => makeBeginFixture(input, { scopeOverrides: { contextScopeHash: 'Z'.repeat(64) } })],
    ['non-null agreementHash', async () => makeBeginFixture(input, { scopeOverrides: { agreementHash: 'a'.repeat(64) } })],
    ['wrong route', async () => makeBeginFixture(input, { scopeOverrides: { route: '/dacs/v1/sessions/other' } })],
    ['expired scope', async () => makeBeginFixture(input, { scopeOverrides: { expiresAt: now } })],
  ];
  for (const [label, buildFx] of badVariants) {
    const w = boundaryGate();
    const fx = await buildFx();
    const fence = w.gate.beginStart(w.wallet);
    let submits = 0;
    await assert.rejects(w.gate.beginProof(input.view, { start: fx.start, fence, submit: async () => { submits += 1; } }), IntentMismatchErrorOrSuperseded, label);
    assert.equal(w.dialogs.length, 0, `${label}: zero dialogs`);
    assert.equal(w.signed.length, 0, `${label}: zero signatures`);
    assert.equal(submits, 0, `${label}: zero submits`);
  }

  // Malformed Listing id at step 1 uses the same format check as step 2 (refuses newline, space, dots-only, >128 chars).
  for (const badListingId of ['bad\nid', 'bad id', '..', 'a'.repeat(129)]) {
    const badInput = { ...input, view: structuredClone(input.view), start: structuredClone(input.start) };
    badInput.view.terms.listing.listingId = badListingId;
    badInput.view.termsHash = await portal.sha256Hex(portal.canonicalJson(badInput.view.terms));
    const fx = await makeBeginFixture(badInput);
    const w = boundaryGate();
    const fence = w.gate.beginStart(w.wallet);
    let submits = 0;
    await assert.rejects(w.gate.beginProof(badInput.view, { start: fx.start, fence, submit: async () => { submits += 1; } }), mismatch('listing'), JSON.stringify(badListingId));
    assert.equal(w.dialogs.length, 0, JSON.stringify(badListingId));
    assert.equal(w.signed.length, 0, JSON.stringify(badListingId));
    assert.equal(submits, 0, JSON.stringify(badListingId));
  }

  // Tampered termsHash at step 1 refuses before any dialog or step 1 proof signature.
  {
    const badInput = { ...input, view: structuredClone(input.view), start: structuredClone(input.start) };
    badInput.view.termsHash = badInput.view.termsHash.replace(/^./, (c) => (c === '0' ? '1' : '0'));
    const fx = await makeBeginFixture(badInput);
    const w = boundaryGate();
    const fence = w.gate.beginStart(w.wallet);
    let submits = 0;
    await assert.rejects(w.gate.beginProof(badInput.view, { start: fx.start, fence, submit: async () => { submits += 1; } }), mismatch('terms'), 'mismatched termsHash at step 1');
    assert.equal(w.dialogs.length, 0, 'mismatched termsHash: zero dialogs');
    assert.equal(w.signed.length, 0, 'mismatched termsHash: zero signatures');
    assert.equal(submits, 0, 'mismatched termsHash: zero submits');
  }

  // A purchase bound to another wallet, with its own terms hash and a proof for the connected wallet.
  {
    const other = { ...input, view: structuredClone(input.view) };
    other.view.terms.buyer.wallet = party(4).address;
    other.view.termsHash = await portal.sha256Hex(portal.canonicalJson(other.view.terms));
    const fx = await makeBeginFixture(other), w = boundaryGate(), fence = w.gate.beginStart(w.wallet);
    let submits = 0;
    await assert.rejects(w.gate.beginProof(other.view, { start: fx.start, fence, submit: async () => { submits += 1; } }), { ...mismatch('wallet'), message: /bound to a different wallet/ });
    assert.deepEqual([w.dialogs.length, w.historyCalls.length, w.signed.length, submits], [0, 0, 0, 0], 'another wallet: no dialog, no signature, no submit');
  }

  // Cancel, replace, peerStarted or lock during proof dialog -> zero signatures/submits.
  for (const [label, action] of [
    ['rejected', () => 'rejected'],
    ['cancelled', () => false],
    ['replaced', (w) => { w.gate.beginStart(w.wallet); return true; }],
    ['locked', (w) => { w.locked = true; return true; }],
  ]) {
    const w = boundaryGate({ dialog: () => action(w) });
    const fx = await makeBeginFixture(input);
    const fence = w.gate.beginStart(w.wallet);
    let submits = 0;
    await assert.rejects(w.gate.beginProof(input.view, { start: fx.start, fence, submit: async () => { submits += 1; } }), IntentMismatchErrorOrSuperseded, label);
    assert.equal(w.signed.length, 0, label);
    assert.equal(submits, 0, label);
  }

  // Retained lane refuses BEFORE proof dialog!
  {
    const fx = await makeBeginFixture(input);
    const proofRev = await beginProofRevision({ purchase: input.view.id, termsHash: input.view.termsHash, wallet: input.wallet, message: fx.message });
    const hash = await portal.sha256Hex(fx.message);
    const lane = JSON.stringify(['msg', input.view.id, 'delegation', hash]);
    const w = boundaryGate({
      onHistory: () => ({ success: true, data: { lane, identity: { operationId: input.view.id, pinVersion: 'pin-1', approvalRevision: proofRev }, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }, { seq: 2, kind: 'dispatch-acknowledged', stage: 'dispatch', passId: 'p1' }] } }),
    });
    const fence = w.gate.beginStart(w.wallet);
    await assert.rejects(w.gate.beginProof(input.view, { start: fx.start, fence, submit: async () => ({}) }), mismatch('step'));
    assert.equal(w.dialogs.length, 0, 'retained lane stops before proof dialog');
  }

  // Positive needsProof: true -> displays fields, 1 claim (begin), 1 effect pass, 1 sig, 1 submit, does not confer delegation authority.
  {
    const fx = await makeBeginFixture(input);
    const w = boundaryGate();
    const fence = w.gate.beginStart(w.wallet);
    const expectedAnswer = { delegation: input.start.delegation };
    let submittedSig = null;
    const answer = await w.gate.beginProof(input.view, {
      start: fx.start, fence,
      submit: async (sig) => { submittedSig = sig; return expectedAnswer; },
    });
    assert.deepEqual(answer, expectedAnswer);
    assert.equal(w.dialogs.length, 1);
    assert.match(w.dialogs[0].message, new RegExp(UUID_V4));
    assert.match(w.dialogs[0].message, new RegExp(CONTEXT_HASH));
    assert.ok(w.dialogs[0].message.includes(fx.message));
    assert.deepEqual(w.claims, [{ record: input.start.intent.id, wallet: input.wallet, step: 'begin' }]);
    assert.deepEqual(w.signed, [fx.message]);
    assert.deepEqual(w.approvalTrace, [true, true, true]);
    assert.equal(typeof submittedSig, 'string');
    // Proof approval never authorizes delegation without full Approval 1.
    await assert.rejects(w.gate.signDelegation(input.start.delegation.payload, { message: 'x', submit: async () => ({}) }), mismatch('intent'));
  }

  // Positive needsProof: false -> zero dialogs, zero lane reads, zero signatures, calls submit() once without arg.
  {
    const fx = await makeBeginFixture(input, { needsProof: false });
    const w = boundaryGate();
    const fence = w.gate.beginStart(w.wallet);
    const argsSeen = [];
    const answer = await w.gate.beginProof(input.view, {
      start: fx.start, fence,
      submit: async (...args) => { argsSeen.push(args); return { delegation: input.start.delegation }; },
    });
    assert.deepEqual(answer, { delegation: input.start.delegation });
    assert.equal(w.dialogs.length, 0);
    assert.equal(w.historyCalls.length, 0);
    assert.equal(w.claims.length, 0);
    assert.equal(w.signed.length, 0);
    assert.deepEqual(argsSeen, [[]]);
  }
});

test('a Start dropped while its begin proof is hashed asks for nothing, and one dropped between the consent and the last check signs and submits nothing', async (t) => {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  const { subtle } = globalThis.crypto, digest = subtle.digest.bind(subtle);
  let onDigest = null;
  t.mock.method(subtle, 'digest', async (...args) => { const hashed = await digest(...args); onDigest?.(); return hashed; });
  // Asks for the proof of a new Start; `drop` runs after digest number `atDigest` of that request.
  async function prove(w, { needsProof = true, atDigest = 0, drop } = {}) {
    const fx = await makeBeginFixture(input, { needsProof });
    let digests = 0, submits = 0;
    w.fence = w.gate.beginStart(w.wallet);
    onDigest = () => { if ((digests += 1) === atDigest) drop(w); };
    const error = await w.gate.beginProof(input.view, { start: fx.start, fence: w.fence, submit: async () => { submits += 1; return {}; } }).then(() => null, (e) => e);
    onDigest = null;
    return { error, submits };
  }

  // The terms and the scope are hashed for every proof, its revision and its message only for one that is signed.
  for (const [needsProof, hashes] of [[false, 2], [true, 4]]) {
    for (let atDigest = 1; atDigest <= hashes; atDigest += 1) {
      const label = `needsProof ${needsProof}, digest ${atDigest}`, w = boundaryGate();
      const { error, submits } = await prove(w, { needsProof, atDigest, drop: (x) => x.gate.finish(x.fence) });
      assert.deepEqual([error?.name, error?.field], ['IntentMismatch', 'superseded'], label);
      assert.deepEqual([w.dialogs.length, w.historyCalls.length, w.signed.length, submits], [0, 0, 0, 0], label);
    }
  }

  for (const [label, drop] of [
    ['finish', (w) => w.gate.finish(w.fence)],
    ['replace', (w) => w.gate.beginStart(w.wallet)],
    ['peerStarted', (w) => w.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: w.wallet })],
    ['lock', (w) => { w.locked = true; }],
    ['another wallet', (w) => { w.address = party(4).address; }],
    ['expire', (w) => { w.time = now + 30 * 60 * 1000; }],
  ]) {
    let dropped = 0;
    const w = boundaryGate({ onWorld: (world) => world.on('authority', 3, () => { dropped += 1; drop(w); }) });
    const { error, submits } = await prove(w);
    assert.deepEqual([w.dialogs.length, w.claims.length, dropped], [1, 1, 1], `${label}: dropped after the consent`);
    assert.deepEqual([error?.name, error?.outcomeUnknown], ['IntentMismatch', true], label);
    assert.deepEqual([w.signed.length, submits], [0, 0], `${label}: no signature and no submit`);
    assert.equal(w.lastEffect.approval(), 'approval_consumed', `${label}: the consent is used up`);
  }
});

test('captureLive passes in a live Start and refuses after finish, peerStarted, replacement, lock and expiry', async () => {
  for (const [label, drop] of [
    ['finish', (w) => w.gate.finish(w.fence)],
    ['peerStarted', (w) => w.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: w.wallet })],
    ['replace', (w) => w.gate.beginStart(w.wallet)],
    ['lock', (w) => { w.locked = true; }],
    ['expire', (w) => { w.time = w.intent.expiresAt; }],
  ]) {
    const w = await openTestnet();
    const stillLive = w.gate.captureLive();
    assert.equal(stillLive(), true, `${label}: live before drop`);
    drop(w);
    assert.throws(() => stillLive(), IntentMismatchErrorOrSuperseded, `${label}: refuses after drop`);
    assert.equal(w.signed.length, 0);
  }
});

test('signIdentity, signAgreement and signCreateClaim run effect passes and enforce the claim deadline', async (t) => {
  const debitContent = await captureWalletDebit(t, 1);
  const w = await openTestnet();

  // Without submit, TP-1 signing refuses before any wallet work.
  await assert.rejects(w.gate.signDelegation(w.input.start.delegation.payload, { message: w.delegationMsg }), mismatch('step'));
  // Mismatched served delegation message refuses before signing.
  await assert.rejects(w.gate.signDelegation(w.input.start.delegation.payload, { message: `${w.delegationMsg} `, submit: async () => ({}) }), mismatch('delegation'));

  // Identity pass after checkChallenge.
  await w.gate.checkChallenge(w.challenge, w.bundle);
  const idMsg = `dacs-bundle-presentation:v1:${await portal.sha256Hex(portal.canonicalJson(w.bundle))}`;
  await assert.rejects(w.gate.signIdentity(w.bundle, { message: `${idMsg}x`, submit: async () => ({}) }), mismatch('identity'));
  let idSubmits = 0;
  w.approvalTrace.length = 0;
  const idRes = await w.gate.signIdentity(w.bundle, { message: idMsg, submit: async (sig) => { idSubmits += 1; return { next: 'context', sig }; } });
  assert.equal(idSubmits, 1);
  assert.equal(idRes.submitted.next, 'context');
  assert.deepEqual(w.approvalTrace, [true, true, true]);

  // Agreement pass after noteChallengeGeneratedAt and checkVetRefs.
  w.gate.noteChallengeGeneratedAt(w.generatedAt);
  await w.gate.checkVetRefs(w.vetRefs, w.draft);
  let agSubmits = 0;
  w.approvalTrace.length = 0;
  const agRes = await w.gate.signAgreement(w.draft, { submit: async (sig) => { agSubmits += 1; return { delivery: { id: 'd'.repeat(22), state: 'issued' }, sig }; } });
  assert.equal(agSubmits, 1);
  assert.equal(agRes.submitted.delivery.state, 'issued');
  assert.deepEqual(w.approvalTrace, [true, true, true]);

  // Check CREATE through gate.approve, then reach signCreateClaim with state 'issued'.
  w.gate.expectAgreementCreate();
  assert.equal(await w.gate.approve({ method: 'sendTransaction', address: w.wallet, content: tp1CreateContent(w.intent, w.plan, debitContent) }), true);
  let claimSubmits = 0;
  w.approvalTrace.length = 0;
  const served = makeServedClaim(w, { state: 'issued' });
  const claimRes = await w.gate.signCreateClaim(served, { origin: ORIGIN, start: w.intent.record, submit: async (sig) => { claimSubmits += 1; return { claimed: true, sig }; } });
  assert.equal(claimSubmits, 1);
  assert.equal(claimRes.submitted.claimed, true);
  assert.deepEqual(w.approvalTrace, [true, true, true]);

  // Claim deadline at served.expiresAt and +1 ms refuses at consent; deadline reached before signer tail refuses there.
  for (const offset of [0, 1]) {
    let calls = 0;
    const x = await openTestnet();
    await x.gate.checkChallenge(x.challenge, x.bundle);
    const msg = `dacs-bundle-presentation:v1:${await portal.sha256Hex(portal.canonicalJson(x.bundle))}`;
    await x.gate.signIdentity(x.bundle, { message: msg, submit: async () => ({}) });
    x.gate.noteChallengeGeneratedAt(x.generatedAt);
    await x.gate.checkVetRefs(x.vetRefs, x.draft);
    await x.gate.signAgreement(x.draft, { submit: async () => ({}) });
    const s = makeServedClaim(x, { ttl: 5000 });
    const expireAt = Date.parse(s.expiresAt);
    // Advance clock inside claimSignature (after createClaimMessage, before consent).
    const heldClaim = boundaryGate({
      claimSignature: async () => { heldClaim.time = expireAt + offset; },
    });
    const fence = heldClaim.gate.beginStart(heldClaim.wallet);
    await heldClaim.gate.open(x.intent, { start: fence });
    await heldClaim.gate.noteIdentity(x.bundle, { challengeNonce: x.challenge.sessionNonce });
    heldClaim.gate.noteChallengeGeneratedAt(x.generatedAt);
    await heldClaim.gate.checkVetRefs(x.vetRefs, x.draft);
    await heldClaim.gate.noteAgreement(x.draft);
    await assert.rejects(heldClaim.gate.signCreateClaim(s, { origin: ORIGIN, start: x.intent.record, submit: async () => { calls += 1; } }), mismatch('expiry'));
    assert.equal(heldClaim.signed.length, 0);
    assert.equal(calls, 0);
  }
  {
    let calls = 0;
    const x = await openTestnet();
    const s = makeServedClaim(x, { ttl: 5000 });
    const expireAt = Date.parse(s.expiresAt);
    const y = boundaryGate({ onWorld: (world) => world.on('authority', 3, () => { y.time = expireAt; }) });
    await y.gate.open(x.intent, { start: y.gate.beginStart(y.wallet) });
    await y.gate.noteIdentity(x.bundle, { challengeNonce: x.challenge.sessionNonce });
    y.gate.noteChallengeGeneratedAt(x.generatedAt);
    await y.gate.checkVetRefs(x.vetRefs, x.draft);
    await y.gate.noteAgreement(x.draft);
    await assert.rejects(y.gate.signCreateClaim(s, { origin: ORIGIN, start: x.intent.record, submit: async () => { calls += 1; } }), mismatch('wallet'));
    assert.equal(y.signed.length, 0);
    assert.equal(calls, 0);
  }
});

test('a new seller key needs its own Start approval; old approval and changed bytes sign nothing', async () => {
  const input1 = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  const input2 = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  input2.view.id = 'pur_fresh_replacement';
  input2.start.intent.id = 'rec_fresh_replacement1111';
  input2.start.delegation.payload = { ...input2.start.delegation.payload, sessionPublicKey: party(9).raw, notBefore: now - 10_000 };

  const intent1 = await portal.buildIntent(input1);
  const intent2 = await portal.buildIntent(input2);
  const msg1 = portal.delegationMessage(intent1, input1.start.delegation.payload, { now, check: checkSellerSessionDelegation }).message;
  const msg2 = portal.delegationMessage(intent2, input2.start.delegation.payload, { now, check: checkSellerSessionDelegation }).message;

  const w = boundaryGate();
  // No approval -> refuses.
  await assert.rejects(w.gate.signDelegation(input2.start.delegation.payload, { message: msg2, submit: async () => ({}) }), mismatch('intent'));

  // Open purchase 1; try purchase 2's key under purchase 1's approval -> refuses.
  await w.gate.open(intent1, { start: w.gate.beginStart(w.wallet) });
  let submits = 0;
  await assert.rejects(w.gate.signDelegation(input2.start.delegation.payload, { message: msg2, submit: async () => { submits += 1; } }), mismatch('delegation'));
  await assert.rejects(w.gate.signDelegation(input1.start.delegation.payload, { message: msg2, submit: async () => { submits += 1; } }), mismatch('delegation'));
  assert.equal(w.signed.length, 0);
  assert.equal(submits, 0);

  // Decline replacement dialog -> zero signatures.
  const declined = boundaryGate({ dialog: () => 'rejected' });
  await assert.rejects(declined.gate.open(intent2, { start: declined.gate.beginStart(declined.wallet) }), mismatch('rejected'));
  await assert.rejects(declined.gate.signDelegation(input2.start.delegation.payload, { message: msg2, submit: async () => { submits += 1; } }), mismatch('intent'));
  assert.equal(declined.signed.length, 0);

  // Fresh exact approval on purchase 2 permits one signature and submit, and rejects old bytes thereafter.
  await w.gate.open(intent2, { start: w.gate.beginStart(w.wallet) });
  const ok = await w.gate.signDelegation(input2.start.delegation.payload, { message: msg2, submit: async (sig) => { submits += 1; return { sig }; } });
  assert.equal(ok.submitted.sig, ok.signature);
  assert.equal(w.signed.length, 1);
  assert.equal(submits, 1);
  await assert.rejects(w.gate.signDelegation(input1.start.delegation.payload, { message: msg1, submit: async () => { submits += 1; } }), mismatch('step'));
  assert.equal(submits, 1);
});

test('a Start that runs out while its dialog is open is not approved and signs nothing', async () => {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  const intent = await portal.buildIntent(input), { payload } = input.start.delegation;
  const { message } = portal.delegationMessage(intent, payload, { now, check: checkSellerSessionDelegation });
  const w = boundaryGate({ dialog: () => { w.time = intent.expiresAt; return true; } });
  let submits = 0;
  await assert.rejects(w.gate.open(intent, { start: w.gate.beginStart(w.wallet) }), { ...mismatch('wallet'), message: /the start expired, during approval/ });
  assert.deepEqual([w.dialogs.length, w.gate.active], [1, false]);
  await assert.rejects(w.gate.signDelegation(payload, { message, submit: async () => { submits += 1; } }), mismatch('intent'));
  assert.deepEqual([w.claims.length, w.signed.length, submits], [0, 0, 0]);
});

test('real createSdkWalletSession signs all four Start messages made by the real gate and refuses begin-proof near misses', async (t) => {
  const w = await makeRealWalletStagedWorld(t, { resumeKind: 'begin', needsProof: true });
  const fx = w.fixture;

  // Real gate step 1: begin proof signed through real createSdkWalletSession.
  const fence = w.gate.beginStart(w.wallet);
  let proofSig = null;
  const beginRes = await w.gate.beginProof(fx.input.view, {
    start: fx.answers.start.json.start,
    fence,
    submit: async (sig) => { proofSig = sig; return fx.answers.begin.json; },
  });
  assert.deepEqual(beginRes, fx.answers.begin.json);
  assert.equal(verifyDemosSignature({ address: w.wallet, message: fx.proofMessage, signature: proofSig }), true);

  // Real gate step 2: open Start, then delegation, identity presentation, and Agreement through real createSdkWalletSession.
  await w.gate.open(fx.intent, { start: fence });
  const delRes = await w.gate.signDelegation(fx.delegation.payload, {
    message: fx.delegation.message,
    submit: async (sig) => ({ delegationSignature: sig }),
  });
  assert.equal(verifyDemosSignature({ address: w.wallet, message: fx.delegation.message, signature: delRes.signature }), true);

  await w.gate.checkChallenge(fx.challenge, fx.bundle);
  const idRes = await w.gate.signIdentity(fx.bundle, {
    message: fx.identityMessage,
    submit: async (sig) => ({ signature: sig }),
  });
  assert.equal(verifyDemosSignature({ address: w.wallet, message: fx.identityMessage, signature: idRes.signature }), true);

  w.gate.noteChallengeGeneratedAt(fx.generatedAt);
  await w.gate.checkVetRefs(fx.vetRefs, fx.draft);
  const agRes = await w.gate.signAgreement(fx.draft, {
    submit: async (sig) => ({ agreementSignature: sig }),
  });
  const agMessage = `dacs-payee-bound-agreement:v1:${fx.plan.agreementHash}`;
  assert.equal(verifyDemosSignature({ address: w.wallet, message: agMessage, signature: agRes.signature }), true);

  assert.equal(w.signed.length, 4);
  assert.deepEqual(w.signed.map((s) => s.message), [fx.proofMessage, fx.delegation.message, fx.identityMessage, agMessage]);
  assert.equal(w.dialogs.length, 2);

  // Near misses on the real wallet session are refused before consent.
  w.gate.finish(fence);
  const dialogsBefore = w.dialogs.length;
  const signedBefore = w.signed.length;
  const prefix = 'dacs-session-begin:v1:';
  const body = JSON.parse(fx.proofMessage.slice(prefix.length));
  const effect = { operationId: fx.input.view.id, approvalRevision: 'rev', purpose: 'delegation', approval: () => true, submit: async () => ({}) };
  for (const bad of [
    `\uFEFF${fx.proofMessage}`,
    fx.proofMessage.replace('dacs-session-begin', 'dacs-Session-begin'),
    fx.proofMessage.replace(':v1:', ':v2:'),
    prefix,
    `${prefix}[]`,
    `${prefix}${portal.canonicalJson({ ...body, extra: 1 })}`,
  ]) {
    const res = await w.session.request({ method: 'sign', params: [bad], effect });
    assert.equal(res.success, false, bad);
    assert.equal(res.error.code, 'transaction_preimage_refused', bad);
  }
  assert.equal(w.dialogs.length, dialogsBefore);
  assert.equal(w.signed.length, signedBefore);
});

test('a Start dropped after sign starts but before wallet consent shows no normal wallet dialog', async () => {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  const intent = await portal.buildIntent(input);
  const delegationMsg = portal.delegationMessage(intent, input.start.delegation.payload, { now, check: checkSellerSessionDelegation }).message;
  const dialogs = [];
  const gate = createIntentGate({
    checkSignature: async () => true,
    approve: async (req) => { dialogs.push(req); return true; },
    checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => now,
  });
  const beforeApprove = later();
  const continueSign = later();
  let approveReturned = null;
  gate.attach({
    isLocked: () => false,
    getPublicAccount: () => ({ address: input.wallet }),
    request: async ({ method, params }) => {
      if (method === 'readEffectHistory') return emptyHistory(params[0].lane);
      if (method === 'sign') {
        beforeApprove.resolve();
        await continueSign.promise;
        approveReturned = await gate.approve({ method: 'sign', address: input.wallet, message: params[0] });
        return { success: false, error: { code: 'user_rejected' } };
      }
      return { success: false, error: { code: 'unexpected' } };
    },
  });
  const fence = gate.beginStart(input.wallet);
  await gate.open(intent, { start: fence });
  dialogs.length = 0;
  let submits = 0;
  const pending = gate.signDelegation(input.start.delegation.payload, { message: delegationMsg, submit: async () => { submits += 1; } });
  await beforeApprove.promise;
  // Second tab announces after session.request('sign') started, before gate.approve runs.
  gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: input.wallet });
  continueSign.resolve();
  await assert.rejects(pending, mismatch('superseded'));
  assert.equal(approveReturned, false, 'dropped Start sign request is refused');
  assert.equal(dialogs.length, 0, 'normal wallet dialog is never shown for dropped Start');
  assert.equal(submits, 0);
});

test('gate never says "Nothing was signed" or "the wallet did not sign" after signing started or when records cannot be confirmed empty', async () => {
  // Post-send persist failure (eb_persist_failed) on real effect-boundary records -> outcome unknown with order number.
  {
    const w = await openTestnet({
      onWorld: (world) => {
        const origAppend = world.records.append;
        world.records.append = async (lane, rev, rec) => {
          if (rec.kind === 'dispatch-acknowledged') throw new Error('disk full');
          return origAppend(lane, rev, rec);
        };
      },
    });
    let submits = 0;
    const err = await w.gate.signDelegation(w.input.start.delegation.payload, {
      message: w.delegationMsg,
      submit: async () => { submits += 1; return { ok: true }; },
    }).then(() => null, (e) => e);
    assert.ok(err && err.name === 'IntentMismatch' && err.field === 'wallet');
    assert.equal(err.outcomeUnknown, true);
    assert.equal(w.signed.length, 1);
    assert.equal(submits, 1);
    assert.match(err.message, /outcome unknown/i);
    assert.ok(err.message.includes(w.intent.purchase));
    assert.match(err.message, /check purchase .* status before starting again/i);
    assert.doesNotMatch(err.message, /nothing was (signed|sent|paid)|the wallet did not sign/i);
  }

  // Wallet locked or second tab while submit is in flight (answer.success === true) -> outcome unknown with order number.
  for (const [label, drop, expectedField] of [
    ['second tab during submit', (w) => w.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: w.wallet }), 'superseded'],
    ['wallet locked during submit', (w) => { w.locked = true; }, 'wallet'],
    ['finish during submit', (w) => w.gate.finish(w.fence), 'superseded'],
  ]) {
    const w = await openTestnet();
    let submits = 0;
    const err = await w.gate.signDelegation(w.input.start.delegation.payload, {
      message: w.delegationMsg,
      submit: async () => { submits += 1; drop(w); return { ok: true }; },
    }).then(() => null, (e) => e);
    assert.ok(err && err.name === 'IntentMismatch' && err.field === expectedField, label);
    assert.equal(err.outcomeUnknown, true, label);
    assert.equal(w.signed.length, 1, label);
    assert.equal(submits, 1, label);
    assert.match(err.message, /outcome unknown/i, label);
    assert.ok(err.message.includes(w.intent.purchase), label);
    assert.match(err.message, /check purchase .* status before starting again/i, label);
    assert.doesNotMatch(err.message, /nothing was (signed|sent|paid)|the wallet did not sign/i, label);
  }

  // Journal failure on TP-1 -> outcome unknown with order number, never "Nothing was signed".
  {
    const w = await openTestnet({
      claimSignature: async () => { throw new Error('ConstraintError'); },
    });
    const err = await w.gate.signDelegation(w.input.start.delegation.payload, {
      message: w.delegationMsg,
      submit: async () => ({ ok: true }),
    }).then(() => null, (e) => e);
    assert.ok(err && err.name === 'IntentMismatch' && err.field === 'journal');
    assert.equal(err.outcomeUnknown, true);
    assert.equal(w.signed.length, 0);
    assert.match(err.message, /outcome unknown/i);
    assert.ok(err.message.includes(w.intent.purchase));
    assert.doesNotMatch(err.message, /nothing was (signed|sent|paid)|the wallet did not sign/i);
  }

  // Contrast: a wallet refusal before consent with confirmed empty wallet records keeps the "Nothing was signed" prefix.
  {
    const w = await openTestnet();
    const origReq = w.gate;
    assert.ok(origReq);
    w.gate.attach({
      isLocked: () => false,
      getPublicAccount: () => ({ address: w.wallet }),
      request: async ({ method, params }) => {
        if (method === 'readEffectHistory') return emptyHistory(params[0].lane);
        if (method === 'sign') return { success: false, error: { code: 'tp1_authority_failed' } };
        return { success: false, error: { code: 'unexpected' } };
      },
    });
    const err = await w.gate.signDelegation(w.input.start.delegation.payload, {
      message: w.delegationMsg,
      submit: async () => ({ ok: true }),
    }).then(() => null, (e) => e);
    assert.ok(err && err.name === 'IntentMismatch' && err.field === 'wallet');
    assert.equal(err.outcomeUnknown, undefined);
    assert.match(err.message, /^Nothing was signed: the wallet did not sign \(tp1_authority_failed\)$/);
  }
});

test('a matching wallet record of the Agreement record claim, which is no step the server asks for again at a Start, stays an unknown outcome', async () => {
  let claimLane = false;
  const w = await openTestnet({ onHistory: async (lane) => {
    if (!claimLane) return emptyHistory(lane);
    const [, operationId, , hash] = JSON.parse(lane);
    return { success: true, data: { lane, identity: { operationId, pinVersion: 'pin-1', approvalRevision: await approvalRevision(w.intent) }, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }] } };
  } });
  await w.gate.noteIdentity(w.bundle, { challengeNonce: w.challenge.sessionNonce });
  w.gate.noteChallengeGeneratedAt(w.generatedAt);
  await w.gate.checkVetRefs(w.vetRefs, w.draft);
  await w.gate.noteAgreement(w.draft);
  claimLane = true;
  const err = await w.gate.signCreateClaim(makeServedClaim(w), { origin: ORIGIN, start: w.intent.record, submit: async () => ({}) }).then(() => null, (e) => e);
  assert.equal(err?.outcomeUnknown, true);
  assert.match(err.message, /^Outcome unknown for purchase .*this message already has a wallet record/);
  assert.equal(w.signed.length, 0);
});

/** Every lane of the wallet holds a signature sent before without a saved answer, or the records `kinds`, under the revision this Start approves. */
const sentBefore = (input, revisionOf, kinds = ['signed', 'dispatch-started', 'dispatch-unknown']) => async (lane) => {
  const [, operationId, , hash] = JSON.parse(lane);
  return { success: true, data: { lane, identity: { operationId, pinVersion: 'pin-1', approvalRevision: await revisionOf(hash) }, hash,
    records: kinds.map((kind, i) => ({ seq: i + 1, kind, passId: 'p1', ...(i ? { stage: 'dispatch' } : {}) })) } };
};

test('one Start sends one kept signature, and the next Start may send the next one', async () => {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) }), intent = await portal.buildIntent(input), fx = await makeBeginFixture(input);
  const proofHash = await portal.sha256Hex(fx.message), proofRev = await beginProofRevision({ purchase: input.view.id, termsHash: input.view.termsHash, wallet: input.wallet, message: fx.message });
  const w = boundaryGate({ onHistory: sentBefore(input, async (hash) => (hash === proofHash ? proofRev : approvalRevision(intent))) });
  const message = portal.delegationMessage(intent, input.start.delegation.payload, { now, check: checkSellerSessionDelegation }).message;
  const delegation = () => w.gate.signDelegation(input.start.delegation.payload, { message, submit: async () => 'taken' });
  const fence = w.gate.beginStart(w.wallet);
  assert.equal(await w.gate.beginProof(input.view, { start: fx.start, fence, submit: async () => 'begun' }), 'begun');
  await w.gate.open(intent, { start: fence });
  await assert.rejects(delegation(), { message: NOT_KEPT });
  assert.deepEqual([w.resumed.length, w.signed], [1, []]);
  await w.gate.open(intent, { start: w.gate.beginStart(w.wallet) });
  assert.equal((await delegation()).submitted, 'taken');
  assert.deepEqual([w.resumed.length, w.signed], [2, []]);
});

test('a kept signature that went out twice is not sent by any later Start, which says what the buyer can do; a send that was held back does not count', async () => {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) }), intent = await portal.buildIntent(input);
  const started = 'dispatch-started', unknown = 'dispatch-unknown', held = [started, 'dispatch-withheld'];
  for (const [kinds, allowed] of [[['signed', ...held, ...held, ...held], true], [['signed', started, unknown, ...held], true], [['signed', started, unknown, 'signed-held'], true],
    [['signed', started, unknown, started, unknown], false], [['signed', started, unknown, started], false], [['signed', started, started, unknown], false],
    [['signed', started, unknown, ...held, started, unknown], false], [['signed', started, unknown, started, 'dispatch-acknowledged'], false]]) {
    const sent = [], w = await openTestnet({ onHistory: sentBefore(input, () => approvalRevision(intent), kinds) });
    w.dialogs.length = 0;
    const send = w.gate.signDelegation(w.input.start.delegation.payload, { message: w.delegationMsg, submit: async (signature) => { sent.push(signature); return 'taken'; } });
    if (allowed) assert.equal((await send).submitted, 'taken', kinds.join());
    else {
      const refusal = await send.then(() => null, (error) => error);
      assert.deepEqual([refusal?.name, refusal?.field, refusal?.message, refusal?.signatureNotKept, refusal?.outcomeUnknown], ['IntentMismatch', 'step', SENT_TWICE, true, undefined], kinds.join());
    }
    assert.deepEqual([sent.length, w.claims.length, w.signed, w.dialogs], [Number(allowed), Number(allowed), [], []], kinds.join());
  }
});

test('a purchase start that is opened without the token of a Start sends no kept signature, also after a Start that sent one', async () => {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) }), intent = await portal.buildIntent(input);
  const w = await openTestnet({ onHistory: sentBefore(input, () => approvalRevision(intent)) });
  const send = () => w.gate.signDelegation(w.input.start.delegation.payload, { message: w.delegationMsg, submit: async () => 'taken' });
  assert.equal((await send()).submitted, 'taken');
  await w.gate.open(w.intent);
  await assert.rejects(send(), { message: NOT_KEPT });
  assert.deepEqual([w.resumed.length, w.signed], [1, []]);
});

test('while a kept signature is armed, the wallet may neither sign its message nor send the signature of another one', async () => {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) }), intent = await portal.buildIntent(input);
  for (const message of [null, `Submit the retained signature for message hash ${'0'.repeat(64)}`]) {
    let sent = 0;
    const w = await openTestnet({ onHistory: sentBefore(input, () => approvalRevision(intent)),
      onResume: async () => assert.equal(await w.gate.approve({ method: 'sign', address: w.wallet, message: message ?? w.delegationMsg }), false) });
    await assert.rejects(w.gate.signDelegation(w.input.start.delegation.payload, { message: w.delegationMsg, submit: async () => { sent += 1; } }), { name: 'IntentMismatch', outcomeUnknown: true });
    assert.deepEqual([sent, w.signed, w.resumed], [0, [], []]);
  }
});
