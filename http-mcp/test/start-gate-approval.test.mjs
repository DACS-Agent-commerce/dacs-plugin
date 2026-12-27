import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalRevision } from '../public/portal-intent/effect-context.mjs';
import { createIntentGate, START_ANNOUNCEMENT } from '../public/portal-intent/gate.mjs';
import { createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement, sha256Hex } from '@kynesyslabs/dacs';
import { ebSign, ebTransmit } from '../public/portal/embedded-wallet/effect-boundary.mjs';
import { createWorld } from './helpers/effect-boundary-doubles.mjs';
import { buildIntent, canonicalJson, delegationMessage } from '../public/portal-intent/intent.mjs';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../public/portal/seller-session-delegation.mjs';
import c0 from './fixtures/c0-agreement.json' with { type: 'json' };
import { PURPOSES, renderChallengeMessage } from '../src/wallet/challenges.mjs';
import { now, party, purchase, tp1CreateContent } from './helpers/tp1-create-content.mjs';

const mismatch = (field) => ({ name: 'IntentMismatch', field });

async function fixture() {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  const { wallet } = input;
  const w = {
    input, wallet, intent: await buildIntent(input), time: now,
    dialogs: [], events: [], consents: [], approvals: [], signed: [], submitted: [],
    submit(...args) { w.submitted.push(args); return input.start.delegation; },
  };
  const gate = createIntentGate({
    checkSignature: async () => true,
    approve(request) { w.dialogs.push(request); return w.dialog?.(request) ?? true; },
    checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD,
    now: () => w.time,
    claimSignature(checked, step) {
      w.events.push(['claim', checked.record, checked.wallet, step]);
      return w.claim?.(step);
    },
  });
  gate.attach({
    isLocked: () => Boolean(w.locked),
    getPublicAccount: () => ({ address: wallet }),
    async request({ method, params, effect }) {
      if (method === 'readEffectHistory') {
        const { lane } = params[0];
        w.events.push(['history', lane]);
        return w.history?.(lane) ?? { success: true, data: { lane, identity: null, hash: null, records: [] } };
      }
      assert.equal(method, 'sign');
      const [message] = params;
      w.events.push(['sign', message]);
      w.effect = effect;
      const request = { method, address: wallet, message };
      await w.beforeConsent?.(request);
      const consent = await gate.approve(request);
      w.consents.push(consent);
      if (!consent) return { success: false, error: { code: 'user_rejected' } };
      const lane = JSON.stringify(['msg', effect.operationId, effect.purpose, sha256Hex(message)]);
      const world = createWorld({ operationId: effect.operationId, lane });
      world.checks.approval = (revision) => {
        assert.equal(revision, effect.approvalRevision);
        const answer = effect.approval();
        w.approvals.push(answer);
        return answer;
      };
      await w.setup?.(world);
      const bytes = new Uint8Array(64).fill(42);
      const sign = async () => { w.signed.push(message); return bytes; };
      const send = async (value) => effect.submit(Buffer.from(value).toString('hex'));
      const pass = await world.runPass({
        approvalRevision: effect.approvalRevision,
        sign: (handle) => ebSign(sign, handle)(),
        stages: [{ name: 'dispatch', send: (handle, value) => ebTransmit(send, handle)(value) }],
      });
      return { success: true, data: { signature: Buffer.from(bytes).toString('hex'), submitted: pass.outcomes[0].result } };
    },
  });
  return Object.assign(w, { gate, fence: gate.beginStart(wallet) });
}

function duringDigest(t, action) {
  const { subtle } = globalThis.crypto;
  const digest = subtle.digest.bind(subtle);
  let count = 0;
  t.mock.method(subtle, 'digest', async (...args) => {
    const bytes = await digest(...args);
    await action(++count);
    return bytes;
  });
}

test('the Start stays in its approval window until its revision is ready', async (t) => {
  const w = await fixture();
  const answers = [];
  duringDigest(t, async () => {
    answers.push(await w.gate.approve({ method: 'sign', address: w.wallet, message: 'unarmed' }));
    w.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: w.wallet });
  });
  const result = await w.gate.open(w.intent, { start: w.fence }).catch((error) => error);
  assert.deepEqual(answers, [false], 'no ordinary consent during the revision check');
  assert.equal(w.dialogs.length, 1);
  assert.equal(result.field, 'superseded', 'the other tab ends this Start');
  assert.equal(w.gate.active, false);
  assert.throws(() => w.gate.owned(w.fence), mismatch('superseded'));
});

test('a second Start in the same tab keeps its approval window when the first revision finishes', async (t) => {
  const w = await fixture();
  let second;
  duringDigest(t, (count) => {
    if (count === 1) second = w.gate.beginStart(w.wallet);
  });
  await assert.rejects(w.gate.open(w.intent, { start: w.fence }), mismatch('superseded'));
  assert.equal(w.dialogs.length, 1);
  w.gate.owned(second);
  const consent = await w.gate.approve({ method: 'sign', address: w.wallet, message: 'unarmed' });
  assert.equal(consent, false);
  assert.equal(w.dialogs.length, 1);
  await w.gate.open(w.intent, { start: second });
  assert.equal(w.dialogs.length, 2);
  assert.equal(w.gate.active, true);
  w.gate.owned(second);
});

function proof(w, needsProof = true) {
  const { view, start } = w.input;
  const { seller, protocol, listing } = view.terms;
  const { listingId, version, contentHash } = listing;
  const scope = {
    buyer: `did:demos:agent:${w.wallet.slice(2)}`, seller: seller.claim, jobId: protocol.jobId,
    listingPin: { listingId, version, contentHash }, contextScopeHash: 'b'.repeat(64),
    agreementHash: null, route: '/dacs/v1/sessions/begin', expiresAt: now + 1_800_000,
  };
  const { buyer, jobId, listingPin, expiresAt } = scope;
  const requestId = '11111111-2222-4333-8aaa-555555555555';
  const scopeHash = sha256Hex(canonicalJson(scope));
  const message = 'dacs-session-begin:v1:' + canonicalJson({ requestId, buyer, seller: seller.claim, jobId, listingPin, expiresAt, scopeHash });
  const resume = { kind: 'begin', needsProof, scope, message };
  const options = { start: { ...start, delegation: null, resume }, fence: w.fence, submit: w.submit };
  return { resume, run: () => w.gate.beginProof(view, options) };
}

for (const needsProof of [true, false]) {
  test(`one ${needsProof ? 'fresh' : 'saved'} proof owns the Start throughout validation`, async (t) => {
    const w = await fixture();
    const first = proof(w, needsProof), second = proof(w, needsProof);
    let other;
    duringDigest(t, async (count) => {
      if (count === 1) other = await second.run().catch((error) => error);
    });
    const answer = await first.run().catch((error) => error);
    assert.equal(other?.field, 'step', 'the overlapping proof is refused');
    assert.deepEqual(answer, w.input.start.delegation);
    assert.deepEqual(w.submitted, needsProof ? [['2a'.repeat(64), false]] : [[]]);
    assert.deepEqual([w.dialogs.length, w.signed.length], needsProof ? [1, 1] : [0, 0]);
    await assert.rejects(first.run(), mismatch('step'));
    assert.equal(w.submitted.length, 1);
  });
}

test('the proof uses the same purchase, record, scope and message from validation to dispatch', async (t) => {
  const w = await fixture();
  const { view, start } = w.input;
  const { run, resume } = proof(w);
  const scope = structuredClone(resume.scope), { message } = resume;
  const purchaseId = view.id, record = start.intent.id;
  const revision = 'begin:' + sha256Hex(canonicalJson({ purchase: purchaseId, termsHash: view.termsHash, wallet: w.wallet, message }));
  const lane = JSON.stringify(['msg', purchaseId, 'delegation', sha256Hex(message)]);
  duringDigest(t, (count) => {
    if (count === 1) {
      view.id = 'pur_later';
      start.intent.id = 'rec_bbbbbbbbbbbbbbbbbbbbbb';
    }
  });
  w.history = () => {
    resume.scope.listingPin.version += 1;
    resume.scope.expiresAt += 1000;
    resume.scope.contextScopeHash = 'd'.repeat(64);
  };
  await run();
  assert.equal(w.dialogs.length, 1);
  const [dialog] = w.dialogs;
  for (const shown of [purchaseId, w.wallet, canonicalJson(scope), message, scope.contextScopeHash, new Date(scope.expiresAt).toISOString()]) {
    assert.ok(dialog.message.includes(shown), 'checked proof detail displayed');
  }
  assert.ok(!dialog.message.includes(new Date(resume.scope.expiresAt).toISOString()), 'only the checked expiry is shown');
  assert.ok(!dialog.message.includes(resume.scope.contextScopeHash), 'only the checked context is shown');
  assert.match(dialog.purpose, /session begin request.*does not authorize delegation/);
  assert.deepEqual(w.events, [['history', lane], ['claim', record, w.wallet, 'begin'], ['sign', message]]);
  assert.equal(w.effect.approvalRevision, revision);
  assert.deepEqual(w.consents, [true]);
  assert.deepEqual(w.approvals, [true, true, true]);
  assert.deepEqual(w.signed, [message]);
  assert.equal(w.effect.approval(), 'approval_consumed');
  await assert.rejects(w.effect.submit('2a'.repeat(64)), { code: 'approval_consumed' });
  assert.equal(w.submitted.length, 1);
});

test('each proof digest checks the opening wallet and Start before continuing', async (t) => {
  let calls = 0, drop;
  duringDigest(t, () => { if (drop) { calls += 1; drop(calls); } });
  for (const [field, action] of [
    ['wallet', (w) => { w.locked = true; }],
    ['superseded', (w) => w.gate.beginStart(w.wallet)],
  ]) {
    for (const at of [1, 2, 3, 4]) {
      const w = await fixture();
      calls = 0;
      drop = (n) => { if (n === at) action(w); };
      await assert.rejects(proof(w).run(), mismatch(field));
      drop = null;
      assert.equal(calls, at, 'no more hashing after the Start ends');
      assert.deepEqual([w.dialogs, w.events, w.signed, w.submitted], [[], [], [], []]);
    }
  }
});

test('a saved proof requires the checked message and a fresh proof requires known history and a current dialog', async () => {
  const saved = await fixture(), invalid = proof(saved, false);
  invalid.resume.message += ' ';
  await assert.rejects(invalid.run(), mismatch('begin'));
  assert.deepEqual([saved.dialogs, saved.events, saved.submitted], [[], [], []]);

  const unknown = await fixture();
  unknown.history = () => ({ success: false });
  await assert.rejects(proof(unknown).run(), { ...mismatch('step'), outcomeUnknown: true });
  assert.deepEqual([unknown.dialogs, unknown.signed, unknown.submitted], [[], [], []]);
  assert.deepEqual(unknown.events.map(([kind]) => kind), ['history']);

  const peer = await fixture();
  peer.dialog = () => { peer.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: peer.wallet }); return true; };
  await assert.rejects(proof(peer).run(), mismatch('superseded'));
  assert.equal(peer.dialogs.length, 1);
  assert.deepEqual([peer.consents, peer.signed, peer.submitted], [[], [], []]);
});

async function open(w) {
  await w.gate.open(w.intent, { start: w.fence });
  const payload = w.input.start.delegation.payload;
  const { message } = delegationMessage(w.intent, payload, { now, check: checkSellerSessionDelegation });
  const sign = () => w.gate.signDelegation(payload, { message, submit: w.submit });
  return { message, sign };
}

test('a different consent request ends the fresh permit for a proof or delegation', async () => {
  for (const step of ['begin', 'delegation']) {
    const w = await fixture();
    const sign = step === 'begin' ? proof(w).run : (await open(w)).sign;
    const other = [];
    w.beforeConsent = async (request) => {
      const message = 'Submit the retained signature for message hash ' + sha256Hex(request.message);
      other.push(await w.gate.approve({ ...request, message }));
    };
    await assert.rejects(sign(), mismatch('step'), step);
    assert.deepEqual(other, [false]);
    assert.deepEqual(w.consents, [false], 'the original permit has ended');
    assert.equal(w.dialogs.length, 1);
    assert.deepEqual([w.signed, w.submitted], [[], []]);
  }
});

test('each unarmed request ends its own pending history check', async () => {
  for (const step of ['begin', 'delegation']) {
    for (const exact of [true, false]) {
      const w = await fixture();
      const p = proof(w);
      const { message, sign } = step === 'begin' ? { message: p.resume.message, sign: p.run } : await open(w);
      const answers = [];
      w.history = async (lane) => {
        answers.push(await w.gate.approve(exact ? { method: 'sign', address: w.wallet, message } : {}));
        return { success: true, data: { lane, identity: null, hash: null, records: [] } };
      };
      await assert.rejects(sign(), mismatch('step'));
      assert.deepEqual(answers, [false]);
      assert.equal(w.dialogs.length, step === 'begin' ? 0 : 1);
      assert.deepEqual(w.events.map(([kind]) => kind), ['history']);
      assert.deepEqual([w.signed, w.submitted], [[], []]);
    }
  }
});

test('only an exact empty history is followed by one claim and one wallet request', async () => {
  for (const patch of [{ lane: 'other' }, { identity: {} }, { hash: '' }, { records: {} }, { extra: null }]) {
    const w = await fixture();
    const { sign } = await open(w);
    w.history = (lane) => ({ success: true, data: { lane, identity: null, hash: null, records: [], ...patch } });
    await assert.rejects(sign(), { ...mismatch('step'), outcomeUnknown: true });
    assert.deepEqual(w.events.map(([kind]) => kind), ['history']);
    assert.deepEqual([w.consents, w.signed, w.submitted], [[], [], []]);
  }

  const w = await fixture();
  const { sign, message } = await open(w);
  const lane = JSON.stringify(['msg', w.intent.purchase, 'delegation', sha256Hex(message)]);
  let overlap;
  w.claim = async () => { w.claim = null; overlap = await sign().catch((error) => error); };
  await sign();
  assert.equal(overlap?.field, 'step', 'the claim runs once with the request reserved');
  assert.deepEqual(w.events, [['history', lane], ['claim', w.intent.record, w.wallet, 'delegation'], ['sign', message]]);
  assert.deepEqual(w.signed, [message]);
  assert.equal(w.submitted.length, 1);
});

test('a failed wallet pass consumes its consented step only in the Start that requested it', async () => {
  for (const replace of [false, true]) {
    const w = await fixture();
    const { sign } = await open(w);
    const stopped = new Error('pass stopped');
    w.setup = async () => {
      if (replace) {
        w.fence = w.gate.beginStart(w.wallet);
        await open(w);
      }
      throw stopped;
    };
    await assert.rejects(sign(), stopped);
    assert.deepEqual(w.consents, [true]);
    assert.deepEqual([w.signed, w.submitted], [[], []]);
    assert.equal(w.effect.approval(), 'approval_consumed');
    await assert.rejects(w.effect.submit('2a'.repeat(64)), { code: 'approval_consumed' });
    w.setup = null;
    if (replace) await sign();
    else await assert.rejects(sign(), mismatch('step'));
    assert.equal(w.consents.length, replace ? 2 : 1);
    assert.equal(w.submitted.length, replace ? 1 : 0);
  }
});

test('an unavailable history read gives an unknown outcome before any claim', async () => {
  const w = await fixture();
  const { sign } = await open(w);
  w.history = async () => { throw new Error('history unavailable'); };
  await assert.rejects(sign(), { ...mismatch('step'), outcomeUnknown: true, message: /Outcome unknown/ });
  assert.deepEqual(w.events.map(([kind]) => kind), ['history']);
  assert.deepEqual([w.signed, w.submitted], [[], []]);
});

async function issuedClaim(w, expiresAt) {
  await open(w);
  const { gate, intent, wallet } = w;
  const bundle = structuredClone(c0.input.buyer.identityBundle);
  delete bundle.presentation;
  await gate.noteIdentity(bundle, { challengeNonce: bundle.sessionNonce });
  const generatedAt = c0.input.generatedAt - 1;
  const draft = deriveFixedPriceAgreement({ ...structuredClone(c0.input), generatedAt });
  const plan = createFixedPriceAgreementSigningPlan(draft);
  gate.noteChallengeGeneratedAt(generatedAt);
  await gate.checkVetRefs({ buyer: c0.input.buyer.vetRecordRef, seller: c0.input.seller.vetRecordRef }, draft);
  await gate.noteAgreement(draft);
  gate.expectAgreementCreate();
  const debit = {
    storageFeeOs: '1000000000', sdkGasDem: '1', networkFeeDem: '1', rpcFeeDem: '2',
    additionalFeeDem: '0', sellerAmountDem: '0', transactionFeeOs: '4000000000', totalOs: '5000000000',
  };
  const content = tp1CreateContent(intent, plan, { artifactKind: 'Agreement', debit });
  assert.equal(await gate.approve({ method: 'sendTransaction', address: wallet, content }), true);
  const origin = 'https://portal.example', start = intent.record;
  const delivery = { id: 'd'.repeat(22), state: 'issued', requestHash: sha256Hex('request'), feeCeilingOs: intent.fees.perWriteOs, retirement: null };
  const binding = {
    operation: intent.purchase, 'terms-hash': intent.termsHash, 'agreement-hash': plan.agreementHash,
    start, delivery: delivery.id, 'request-hash': delivery.requestHash, 'delivery-expires': String(intent.expiresAt), account: intent.account,
  };
  const message = renderChallengeMessage({
    origin, purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: wallet, binding,
    nonce: 'n'.repeat(22), issuedAt: new Date(now).toISOString(), expiresAt,
  });
  const served = { challengeId: 'chl_' + 'c'.repeat(16), expiresAt, delivery, message };
  return () => gate.signCreateClaim(served, { origin, start, submit: w.submit });
}

test('the issued claim requires time left at wallet consent and at the signer', async () => {
  const end = now + 5000;
  for (const point of ['before', 'at', 'after', 'signer']) {
    const w = await fixture();
    const sign = await issuedClaim(w, new Date(end).toISOString());
    w.beforeConsent = () => { w.time = end + ({ before: -1, at: 0, after: 1, signer: -1 })[point]; };
    w.setup = (world) => {
      if (point === 'signer') world.on('authority', 3, () => { w.time = end; });
    };
    const result = await sign().catch((error) => error);
    assert.deepEqual(w.consents, [point === 'before' || point === 'signer'], point);
    if (point === 'before') {
      assert.equal(result.type, 'ed25519');
      assert.deepEqual(w.approvals, [true, true, true]);
      assert.deepEqual([w.signed.length, w.submitted.length], [1, 1]);
    } else {
      assert.ok(result instanceof Error, point);
      if (point === 'signer') assert.equal(result.code, 'approval_consumed');
      else assert.deepEqual([result.name, result.field], ['IntentMismatch', 'expiry']);
      assert.deepEqual([w.signed, w.submitted], [[], []], point);
      if (point === 'signer') assert.deepEqual(w.approvals, [true, true, 'approval_consumed']);
    }
    assert.equal(w.dialogs.length, 1);
  }
});

test('the revision covers the purchase and the approval covers the exact seller key and validity', async () => {
  const w = await fixture();
  const original = await open(w);
  const revision = await approvalRevision(w.intent);
  const { start, view } = w.input;
  const changed = { sessionPublicKey: party(9).raw, notBefore: now - 10_000 };
  const draft = (patch) => ({ ...start, delegation: { payload: { ...start.delegation.payload, ...patch } } });
  for (const [field, value] of Object.entries(changed)) {
    const next = draft({ [field]: value });
    const checked = await buildIntent({ ...w.input, start: next });
    assert.equal(await approvalRevision(checked), revision, field);
    const { payload } = next.delegation;
    const { message } = delegationMessage(checked, payload, { now, check: checkSellerSessionDelegation });
    await assert.rejects(w.gate.signDelegation(payload, { message, submit: w.submit }), mismatch('delegation'), field);
    assert.deepEqual([w.events, w.signed, w.submitted], [[], [], []]);
  }
  const replacement = draft(changed);
  replacement.intent = { ...start.intent, id: 'rec_bbbbbbbbbbbbbbbbbbbbbb' };
  const next = await buildIntent({ ...w.input, view: { ...view, id: 'pur_replacement' }, start: replacement });
  assert.notEqual(await approvalRevision(next), revision);
  await w.gate.open(next, { start: w.gate.beginStart(w.wallet) });
  await assert.rejects(original.sign(), mismatch('delegation'));
  assert.deepEqual([w.events, w.signed, w.submitted], [[], [], []]);
  const { payload } = replacement.delegation;
  const { message } = delegationMessage(next, payload, { now, check: checkSellerSessionDelegation });
  await w.gate.signDelegation(payload, { message, submit: w.submit });
  assert.equal(w.dialogs.length, 2);
  assert.deepEqual(w.signed, [message]);
  assert.equal(w.submitted.length, 1);
  assert.deepEqual(w.events[1], ['claim', next.record, w.wallet, 'delegation']);
});

test('withdrawing or replacing a Start during its delegation claim ends the request before consent', async () => {
  for (const replace of [false, true]) {
    const w = await fixture();
    const { sign } = await open(w);
    w.claim = () => { if (replace) w.gate.beginStart(w.wallet); else w.gate.finish(w.fence); };
    await assert.rejects(sign(), mismatch('superseded'));
    assert.deepEqual(w.events.map(([kind]) => kind), ['history', 'claim']);
    assert.deepEqual([w.consents, w.signed, w.submitted], [[], [], []]);
  }
});
