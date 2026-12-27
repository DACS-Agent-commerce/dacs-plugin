// The gate of one testnet Start: which check comes before which signature, and which Start owns the gate.
// `signed` holds what the wallet signed after the gate's consent, so an empty list means zero signer calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compositeVerificationAddress, contentHash, createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement, identityBundleHash, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { PAID_WRITE_FEE_CEILING_OS as ceiling } from '@kynesyslabs/dacs-client';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../public/portal/seller-session-delegation.mjs';
import { createIntentGate, START_ANNOUNCEMENT } from '../public/portal-intent/gate.mjs';
import * as portal from '../public/portal-intent/intent.mjs';
import { createSignatureJournal } from '../public/portal-intent/signature-journal.mjs';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { sellerTextLine } from '../public/portal/seller-text.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { createChallengeService, PURPOSES, renderChallengeMessage } from '../src/wallet/challenges.mjs';
import express from 'express';
import c0 from './fixtures/c0-agreement.json' with { type: 'json' };
import { deliveryWorld } from './helpers/create-delivery-world.mjs';
import { UNREADABLE_FEE_LIMITS } from './helpers/fee-limits.mjs';
import { spentProof } from './helpers/spent-proof.mjs';
import { captureWalletDebit, now, offlinePurchase, party, purchase, tp1CreateContent } from './helpers/tp1-create-content.mjs';

const ORIGIN = 'https://portal.example';
const mismatch = (field) => ({ name: 'IntentMismatch', field });
const tick = () => new Promise((resolve) => setImmediate(resolve));
const later = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

/** One gate over a wallet that signs whatever the gate lets through. */
function walletGate({ claimSignature, dialog = () => true } = {}) {
  const wallet = party(1).address, w = { time: now, signed: [], dialogs: [], wallet };
  w.gate = createIntentGate({ checkSignature: async () => true, approve: async (request) => { w.dialogs.push(request); return dialog(request, w.dialogs.length); }, checkDelegation: checkSellerSessionDelegation,
    sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => w.time, claimSignature });
  w.gate.attach({ isLocked: () => false, getPublicAccount: () => ({ address: wallet }), request: async ({ method, params, effect }) => {
    if (method === 'readEffectHistory') return { success: true, data: { lane: params[0].lane, identity: null, hash: null, records: [] } };
    if (await w.gate.approve({ method, address: wallet, message: params[0] }) !== true) return { success: false, error: { code: 'user_rejected' } };
    w.signed.push(params[0]);
    const signature = `signature-${w.signed.length}`;
    const submitted = effect ? await effect.submit(signature) : undefined;
    return { success: true, data: { signature, type: 'ed25519', address: wallet, ...(effect ? { submitted } : {}) } };
  } });
  return w;
}

const okSubmit = async (sig) => sig;

/** An approved testnet Start, brought up to `stage` (open, identity, agreement). `deadlineSec` is the delivery time its Listing gives. */
async function started(stage = 'open', { record, deadlineSec, ...options } = {}) {
  const verifiedListing = structuredClone(c0.input.verifiedListing);
  if (deadlineSec) {
    const { listing, pin } = verifiedListing;
    listing.terms.deadlineSecAfterCommit = deadlineSec;
    pin.contentHash = contentHash(listing);
    listing.signature.value = party(2).signBytes(signedBytes('dacs-listing:v1:', pin.contentHash)).toString('base64url');
  }
  const input = purchase(sameWireProfile, { verifiedListing });
  if (record) input.start.intent.id = record;
  const w = walletGate(options), intent = await portal.buildIntent(input);
  const bundle = structuredClone(c0.input.buyer.identityBundle);
  delete bundle.presentation;
  const generatedAt = c0.input.generatedAt - 1, draft = deriveFixedPriceAgreement({ ...structuredClone(c0.input), verifiedListing, generatedAt });
  const idMessage = `dacs-bundle-presentation:v1:${identityBundleHash(c0.input.buyer.identityBundle)}`;
  const delMessage = portal.delegationMessage(intent, input.start.delegation.payload, { now, check: checkSellerSessionDelegation }).message;
  Object.assign(w, { intent, bundle, generatedAt, draft, plan: createFixedPriceAgreementSigningPlan(draft), challenge: { sessionNonce: bundle.sessionNonce, expiresAt: now + 60_000 },
    vetRefs: { buyer: c0.input.buyer.vetRecordRef, seller: c0.input.seller.vetRecordRef }, idMessage, delMessage });
  w.start = w.gate.beginStart(w.wallet);
  await w.gate.open(intent, { start: w.start });
  if (stage === 'open') return w;
  await w.gate.checkChallenge(w.challenge, bundle);
  await w.gate.signIdentity(bundle, { message: idMessage, submit: okSubmit });
  if (stage === 'identity') return w;
  w.gate.noteChallengeGeneratedAt(generatedAt);
  await w.gate.checkVetRefs(w.vetRefs, draft);
  await w.gate.signAgreement(draft, { submit: okSubmit });
  return w;
}

/** The claim answer as the server renders it for this Start. `line` changes one binding line, `ttl` the challenge's life. */
function served(w, { ttl = 300_000, state = 'issued', line = {}, statement = PURPOSES.AGREEMENT_CREATE_CLAIM, origin = ORIGIN, address = w.wallet, issuedAt = w.time, nonce = 'n'.repeat(22) } = {}) {
  const delivery = { id: 'd'.repeat(22), state, requestHash: sha256Hex('request'), feeCeilingOs: '4000000000', retirement: null };
  const expiresAt = new Date(w.time + ttl).toISOString();
  const binding = { operation: w.intent.purchase, 'terms-hash': w.intent.termsHash, 'agreement-hash': w.plan.agreementHash, start: w.intent.record, delivery: delivery.id,
    'request-hash': delivery.requestHash, 'delivery-expires': String(w.intent.expiresAt), account: w.intent.account, ...line };
  return { challengeId: `chl_${'c'.repeat(16)}`, expiresAt, delivery, message: renderChallengeMessage({ origin, purpose: statement, address, binding, nonce, issuedAt: new Date(issuedAt).toISOString(), expiresAt }) };
}
const claim = (w, answer, args = {}) => w.gate.signCreateClaim(answer, { origin: ORIGIN, start: w.intent.record, submit: okSubmit, ...args });
const text = (from, to) => (answer) => { assert.ok(answer.message.includes(from), from); return { ...answer, message: answer.message.replace(from, () => to) }; };
const has = (delivery) => (answer) => ({ ...answer, delivery: { ...answer.delivery, ...delivery } });
const without = (object, key) => Object.fromEntries(Object.entries(object).filter(([name]) => name !== key));
const iso = (at) => new Date(at).toISOString();

test('an identity presentation is signed only when its nonce is the checked challenge\'s and it presents this buyer', async () => {
  const w = await started(), { gate, bundle, challenge } = w;
  await assert.rejects(gate.signIdentity(bundle), mismatch('challenge'));
  await assert.rejects(gate.checkChallenge({ ...challenge, sessionNonce: sha256Hex('another challenge') }, bundle), mismatch('job'));
  await assert.rejects(gate.checkChallenge({ ...challenge, job: w.intent.job }, bundle), mismatch('challenge'));
  const other = party(3).claim;
  await assert.rejects(gate.checkChallenge(challenge, { ...bundle, presentedBy: other, claims: [{ ref: other }] }), mismatch('parties'));
  const selfDerived = { ...bundle, sessionNonce: sha256Hex(`dacs-chatgpt-plugin:${w.intent.purchase}:${w.intent.job}:${w.intent.buyer}:${bundle.presentedAt}`) };
  await assert.rejects(gate.checkChallenge(challenge, selfDerived), mismatch('job'));
  // A refused check leaves no earlier one behind.
  await gate.checkChallenge(challenge, bundle);
  await assert.rejects(gate.checkChallenge(challenge, selfDerived), mismatch('job'));
  await assert.rejects(gate.signIdentity(bundle), mismatch('challenge'));
  await gate.checkChallenge(challenge, bundle);
  await assert.rejects(gate.signIdentity({ ...bundle, presentedAt: bundle.presentedAt - 1 }, { message: w.idMessage, submit: okSubmit }), mismatch('identity'));
  assert.deepEqual(w.signed, []);
  assert.equal((await gate.signIdentity(bundle, { message: w.idMessage, submit: okSubmit })).signature, 'signature-1');
  assert.deepEqual(w.signed, [`dacs-bundle-presentation:v1:${identityBundleHash(c0.input.buyer.identityBundle)}`]);
});

test('a challenge at or past its expiry gets no identity signature', async () => {
  for (const expiresAt of [now, now - 1]) {
    const w = await started();
    await assert.rejects(w.gate.checkChallenge({ ...w.challenge, expiresAt }, w.bundle), mismatch('expiry'));
    await assert.rejects(w.gate.signIdentity(w.bundle), mismatch('challenge'));
    assert.deepEqual(w.signed, []);
  }
  for (const late of [0, 1]) {
    const w = await started();
    await w.gate.checkChallenge(w.challenge, w.bundle);
    w.time = w.challenge.expiresAt + late;
    await assert.rejects(w.gate.signIdentity(w.bundle), mismatch('expiry'));
    assert.deepEqual(w.signed, []);
  }
});

test('a challenge that expires while the signer prepares gets no signature, and a new challenge is accepted only before a presentation attempt', async () => {
  const held = later(), asked = later();
  const w = await started('open', { claimSignature: async () => { asked.resolve(); await held.promise; } });
  await w.gate.checkChallenge({ ...w.challenge, expiresAt: now + 1 }, w.bundle);
  await w.gate.checkChallenge(w.challenge, w.bundle);
  const pending = assert.rejects(w.gate.signIdentity(w.bundle, { message: w.idMessage, submit: okSubmit }), mismatch('expiry'));
  await asked.promise;
  w.time = w.challenge.expiresAt;
  held.resolve();
  await pending;
  assert.deepEqual(w.signed, []);
  await assert.rejects(w.gate.checkChallenge({ ...w.challenge, expiresAt: w.time + 60_000 }, w.bundle), mismatch('step'));
  await assert.rejects(w.gate.signIdentity(w.bundle, { message: w.idMessage, submit: okSubmit }), mismatch('step'));
  assert.deepEqual(w.signed, []);
});

test('an app-session authorization that expires while the signer prepares gets no signature', async () => {
  const held = later(), asked = later();
  const w = walletGate({ claimSignature: async () => { asked.resolve(); await held.promise; } });
  const input = purchase(sameWireProfile);
  input.start.delegation.payload.expiresAt = now + 1000;
  const intent = await portal.buildIntent(input);
  const delMsg = portal.delegationMessage(intent, input.start.delegation.payload, { now, check: checkSellerSessionDelegation }).message;
  await w.gate.open(intent, { start: w.gate.beginStart(w.wallet) });
  const pending = assert.rejects(w.gate.signDelegation(input.start.delegation.payload, { message: delMsg, submit: okSubmit }), mismatch('expiry'));
  await asked.promise;
  w.time = now + 1000;
  held.resolve();
  await pending;
  assert.deepEqual(w.signed, []);
});

test('a resumed identity bundle must carry the matching challenge nonce, and an equal nonce past its expiry is accepted', async () => {
  const w = await started(), { gate, bundle, challenge } = w;
  w.time = challenge.expiresAt + 1;
  for (const options of [undefined, {}, { challengeNonce: null }, { challengeNonce: sha256Hex('another challenge') }, { challengeNonce: bundle.sessionNonce.toUpperCase() }]) {
    await assert.rejects(gate.noteIdentity(bundle, options), mismatch('identity_nonce'));
  }
  gate.noteChallengeGeneratedAt(w.generatedAt);
  await assert.rejects(gate.checkVetRefs(w.vetRefs, w.draft), mismatch('parties'), 'a refused bundle binds nothing');
  await gate.noteIdentity(bundle, { challengeNonce: challenge.sessionNonce });
  await gate.checkVetRefs(w.vetRefs, w.draft);
  await assert.rejects(gate.signIdentity(bundle), mismatch('step'));
  await assert.rejects(gate.checkChallenge({ ...challenge, expiresAt: w.time + 60_000 }, bundle), mismatch('step'));
  assert.deepEqual(w.signed, []);
});

test('noteIdentity refuses a second bundle after a signed, failed or noted presentation, and noteAgreement refuses a second Agreement', async () => {
  const other = (bundle) => ({ ...bundle, presentedAt: bundle.presentedAt - 1 });
  // After a signed presentation.
  const signed = await started('identity');
  await assert.rejects(signed.gate.noteIdentity(other(signed.bundle), { challengeNonce: signed.challenge.sessionNonce }), mismatch('step'));
  signed.gate.noteChallengeGeneratedAt(signed.generatedAt);
  await signed.gate.checkVetRefs(signed.vetRefs, signed.draft);
  // After a failed presentation attempt.
  const held = later(), asked = later();
  const failed = await started('open', { claimSignature: async () => { asked.resolve(); await held.promise; } });
  await failed.gate.checkChallenge(failed.challenge, failed.bundle);
  const pending = assert.rejects(failed.gate.signIdentity(failed.bundle, { message: failed.idMessage, submit: okSubmit }), mismatch('expiry'));
  await asked.promise;
  failed.time = failed.challenge.expiresAt;
  held.resolve();
  await pending;
  await assert.rejects(failed.gate.noteIdentity(failed.bundle, { challengeNonce: failed.challenge.sessionNonce }), mismatch('step'));
  // After a noted presentation.
  const noted = await started();
  await noted.gate.noteIdentity(noted.bundle, { challengeNonce: noted.challenge.sessionNonce });
  await assert.rejects(noted.gate.noteIdentity(other(noted.bundle), { challengeNonce: noted.challenge.sessionNonce }), mismatch('step'));
  noted.gate.noteChallengeGeneratedAt(noted.generatedAt);
  await noted.gate.checkVetRefs(noted.vetRefs, noted.draft);
  await noted.gate.noteAgreement(noted.draft);
  await assert.rejects(noted.gate.noteAgreement(noted.draft), mismatch('step'));
  // After a signed Agreement.
  const agreed = await started('agreement');
  await assert.rejects(agreed.gate.noteAgreement(agreed.draft), mismatch('step'));
  assert.deepEqual([failed.signed, noted.signed], [[], []]);
});

test('after a pending, an accepted and a signed resume the Agreement draft is still checked against the retained time and the Listing\'s bundles, and a signed resume asks for no new Agreement signature', async () => {
  for (const resume of ['pending', 'accepted', 'signed']) {
    const w = await started(), { gate, draft, vetRefs, generatedAt } = w;
    const resumed = { challengeNonce: w.challenge.sessionNonce };
    if (resume !== 'pending') gate.noteChallengeGeneratedAt(generatedAt);
    await gate.noteIdentity(w.bundle, resumed);
    if (resume === 'pending') {
      await assert.rejects(gate.checkVetRefs(vetRefs, draft), mismatch('agreement'), 'no retained time was noted');
      gate.noteChallengeGeneratedAt(generatedAt);
    }
    const moved = deriveFixedPriceAgreement({ ...structuredClone(c0.input), generatedAt: generatedAt - 1 });
    await assert.rejects(gate.checkVetRefs(vetRefs, moved), mismatch('agreement'));
    const otherSeller = { ...draft, parties: [draft.parties[0], { ...draft.parties[1], bundleHash: identityBundleHash(c0.freshSellerBundle) }] };
    await assert.rejects(gate.checkVetRefs(vetRefs, otherSeller), mismatch('parties'));
    await assert.rejects(resume === 'signed' ? gate.noteAgreement(draft) : gate.signAgreement(draft, { submit: okSubmit }), mismatch('agreement'));
    await gate.checkVetRefs(vetRefs, draft);
    if (resume === 'signed') await gate.noteAgreement(draft);
    else await gate.signAgreement(draft, { submit: okSubmit });
    assert.deepEqual(w.signed, resume === 'signed' ? [] : [Buffer.from(w.plan.signedBytes).toString()], resume);
    await assert.rejects(gate.signAgreement(draft, { submit: okSubmit }), mismatch('step'));
    // The checked Agreement is the one a claim binds, whichever way it was restored.
    await claim(w, served(w));
    assert.equal(w.signed.length, resume === 'signed' ? 1 : 2);
  }
});

test('an Agreement is not signed once its delivery deadline is over, and one signed before is still read back', async () => {
  for (const [late, step] of [[-1, 'sign'], [0, 'sign'], [1, 'sign'], [1, 'note']]) {
    // This seller gives five minutes, so its deadline ends inside the Start's own ten.
    const w = await started('open', { deadlineSec: 300 }), { gate, draft } = w;
    await gate.noteIdentity(w.bundle, { challengeNonce: w.challenge.sessionNonce });
    gate.noteChallengeGeneratedAt(w.generatedAt);
    await gate.checkVetRefs(w.vetRefs, draft);
    w.time = draft.terms.deadline + late;
    if (step === 'note') await gate.noteAgreement(draft);
    else if (late < 0) await gate.signAgreement(draft, { submit: okSubmit });
    else await assert.rejects(gate.signAgreement(draft, { submit: okSubmit }), mismatch('expiry'));
    assert.equal(w.signed.length, step === 'sign' && late < 0 ? 1 : 0, `${step} ${late}`);
  }
});

test('the purchase\'s challenge time is kept once: a second different or an unreadable one is refused', async () => {
  const w = await started('identity'), { gate } = w;
  for (const value of [undefined, null, '1', 1.5, -1, NaN]) assert.throws(() => gate.noteChallengeGeneratedAt(value), mismatch('agreement'));
  gate.noteChallengeGeneratedAt(w.generatedAt);
  gate.noteChallengeGeneratedAt(w.generatedAt);
  assert.throws(() => gate.noteChallengeGeneratedAt(w.generatedAt + 1), mismatch('agreement'));
  const moved = deriveFixedPriceAgreement({ ...structuredClone(c0.input), generatedAt: w.generatedAt + 1 });
  await assert.rejects(gate.checkVetRefs(w.vetRefs, moved), mismatch('agreement'));
  await assert.rejects(gate.signAgreement(moved), mismatch('agreement'));
  assert.equal(w.signed.length, 1, 'only the identity');
});

test('another purchase\'s Vet reference never reaches the signer', async () => {
  const w = await started('identity'), { gate, draft, vetRefs } = w;
  gate.noteChallengeGeneratedAt(w.generatedAt);
  const locator = compositeVerificationAddress('01M4F1QVZYWQKAXBWNQPHZXXZT', w.intent.buyer);
  const foreign = { ...vetRefs, buyer: { ...vetRefs.buyer, anchor: { kind: 'storage-program', locator } } };
  const naming = { ...draft, parties: [{ ...draft.parties[0], vetRecordRef: foreign.buyer }, draft.parties[1]] };
  for (const [refs, tried] of [[foreign, draft], [foreign, naming], [vetRefs, naming], [{ ...vetRefs, buyer: { ...vetRefs.buyer, signer: w.intent.buyer } }, draft], [undefined, draft]]) {
    await assert.rejects(gate.checkVetRefs(refs, tried), mismatch('agreement'));
    await assert.rejects(gate.signAgreement(tried), mismatch('agreement'));
  }
  assert.equal(w.signed.length, 1, 'only the identity');
});

test('a Vet ref or context arriving after the Agreement was signed adds no permit and a different draft is not signed', async () => {
  const w = await started('identity'), { gate, draft, vetRefs } = w;
  gate.noteChallengeGeneratedAt(w.generatedAt);
  await gate.checkVetRefs(vetRefs, draft);
  const different = { ...draft, terms: { ...draft.terms, deadline: draft.terms.deadline + 1 } };
  await assert.rejects(gate.signAgreement(different, { submit: okSubmit }), mismatch('agreement'));
  assert.equal(w.signed.length, 1);
  await gate.signAgreement(draft, { submit: okSubmit });
  assert.deepEqual(w.signed.slice(1), [Buffer.from(w.plan.signedBytes).toString()]);
  await assert.rejects(gate.checkVetRefs(vetRefs, draft), mismatch('step'));
  await assert.rejects(gate.signAgreement(draft, { submit: okSubmit }), mismatch('step'));
  assert.equal(w.signed.length, 2);
});

test('a refused checkVetRefs clears an earlier checked draft so signAgreement signs nothing', async () => {
  const w = await started('identity'), { gate, draft, vetRefs } = w;
  gate.noteChallengeGeneratedAt(w.generatedAt);
  await gate.checkVetRefs(vetRefs, draft);
  await assert.rejects(gate.checkVetRefs(undefined, draft), mismatch('agreement'));
  await assert.rejects(gate.signAgreement(draft), mismatch('agreement'));
  assert.equal(w.signed.length, 1, 'only the identity');
});

test('an interrupted checkChallenge await leaves no checked challenge on the replacing Start', async (t) => {
  const w = await started(), digest = heldDigest(t);
  const stale = settledOf(w.gate.checkChallenge(w.challenge, w.bundle));
  await digest.reached;
  await w.gate.open(w.intent, { start: w.gate.beginStart(w.wallet) });
  digest.release();
  const { error } = await stale;
  assert.deepEqual([error?.name, error?.field], ['IntentMismatch', 'superseded']);
  await assert.rejects(w.gate.signIdentity(w.bundle), mismatch('challenge'));
  assert.deepEqual(w.signed, []);
});

test('an interrupted checkVetRefs await leaves no checked draft on the replacing Start', async (t) => {
  const w = await started('identity');
  w.gate.noteChallengeGeneratedAt(w.generatedAt);
  const digest = heldDigest(t);
  const stale = settledOf(w.gate.checkVetRefs(w.vetRefs, w.draft));
  await digest.reached;
  await w.gate.open(w.intent, { start: w.gate.beginStart(w.wallet) });
  await w.gate.noteIdentity(w.bundle, { challengeNonce: w.challenge.sessionNonce });
  w.gate.noteChallengeGeneratedAt(w.generatedAt);
  digest.release();
  const { error } = await stale;
  assert.deepEqual([error?.name, error?.field], ['IntentMismatch', 'superseded']);
  await assert.rejects(w.gate.signAgreement(w.draft), mismatch('agreement'));
  assert.equal(w.signed.length, 1, 'only the first Start identity');
});

test('each signing step opens a permit only after its own check and signs once', async () => {
  const w = await started(), { gate, bundle, draft } = w;
  const refusals = async (expected) => {
    for (const [name, call] of Object.entries({ identity: () => gate.signIdentity(bundle, { message: w.idMessage, submit: okSubmit }), agreement: () => gate.signAgreement(draft, { submit: okSubmit }), claim: () => claim(w, served(w)) })) {
      if (expected[name]) await assert.rejects(call(), mismatch(expected[name]), name);
    }
    assert.equal(await gate.approve({ method: 'sign', address: w.wallet, message: 'anything' }), false, 'no permit is open between the steps');
  };
  await refusals({ identity: 'challenge', agreement: 'parties', claim: 'agreement' });
  await gate.signDelegation(w.intent.delegation, { message: w.delMessage, submit: okSubmit });
  await assert.rejects(gate.signDelegation(w.intent.delegation, { message: w.delMessage, submit: okSubmit }), mismatch('step'));
  await gate.checkChallenge(w.challenge, bundle);
  await refusals({ agreement: 'parties', claim: 'agreement' });
  await gate.signIdentity(bundle, { message: w.idMessage, submit: okSubmit });
  await refusals({ identity: 'step', agreement: 'agreement', claim: 'agreement' });
  gate.noteChallengeGeneratedAt(w.generatedAt);
  await gate.checkVetRefs(w.vetRefs, draft);
  await refusals({ identity: 'step', claim: 'agreement' });
  await gate.signAgreement(draft, { submit: okSubmit });
  await claim(w, served(w));
  await refusals({ identity: 'step', agreement: 'step', claim: 'step' });
  assert.deepEqual(w.signed.map((message) => message.split(/[\n{]/)[0].replace(/[0-9a-f]{64}$/, '')), ['dacs-seller-http:v1:delegation:', 'dacs-bundle-presentation:v1:', 'dacs-payee-bound-agreement:v1:', 'portal.example requests a DACS wallet signature']);
});

test('the claim the wallet derives is the server\'s own message for the same inputs', async () => {
  const w = await started('agreement'), answer = served(w);
  assert.deepEqual(portal.createClaimMessage(w.intent, answer, { origin: ORIGIN, start: w.intent.record, agreementHash: w.plan.agreementHash, now }),
    { message: answer.message, deliveryId: answer.delivery.id, requestHash: answer.delivery.requestHash, deliveryExpires: w.intent.expiresAt });
  assert.equal((await claim(w, answer)).signature, 'signature-3');
  assert.equal(w.signed[2], answer.message);
});

/** The answer of the app's own claim route for the Start of `w`, over a saved request whose withdrawal events have these `states`. */
async function routeAnswer(t, w, states = []) {
  const world = deliveryWorld({ clock: { at: now, now: () => w.time } }), { intent } = w; t.after(() => world.close());
  const request = { ...world.request, transaction: { content: { nonce: 1, to: `stor-${'0'.repeat(40)}` } } };
  assert.equal((await world.send(request, { feeCeilingOs: '4000000000' })).error.code, 'outcome_unknown', 'the request is saved');
  const { delivery_id: id } = world.db.prepare('SELECT delivery_id FROM agreement_create_deliveries').get();
  states.forEach((state, at) => world.db.prepare("INSERT INTO agreement_create_events VALUES (?, ?, 'retirement', ?, ?)").run(id, at + 1, JSON.stringify({ state, ...(state === 'retired' && { hash: null, proofs: spentProof(world.db, 'purchase') }) }), iso(now)));
  world.db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(intent.account, intent.account, iso(now));
  // The purchase, its account and its Start are this gate's; the saved request, the route and the challenge service are the app's.
  const operation = { id: intent.purchase, accountId: intent.account, termsHash: intent.termsHash, expiresAt: iso(intent.expiresAt),
    terms: { buyer: { wallet: w.wallet } }, state: { protocol: { planned: { plan: { agreementHash: w.plan.agreementHash } } } } };
  const start = { id: intent.record, operationId: operation.id, accountId: operation.accountId, wallet: w.wallet, termsHash: operation.termsHash, expiresAt: intent.expiresAt };
  const app = express().use(createAgreementCreateRouter({ delivery: { ...world.delivery, bindStart: () => true, forOperation: () => world.delivery.forOperation('purchase') },
    challenges: createChallengeService({ db: world.db, origin: ORIGIN, ttlSeconds: 300, now: () => w.time }), purchases: { portalOperation: () => operation },
    accounts: { walletOwner: () => operation.accountId }, relayAccess: world.relayAccess, starts: { current: () => start, get: () => start }, now: () => w.time }));
  const server = app.listen(0, '127.0.0.1'); t.after(() => { server.close(); server.closeAllConnections(); });
  await new Promise((resolve) => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/${operation.id}/agreement-create/challenge`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: portal.canonicalJson({ start: start.id, token: 'purchase' }) });
  const answer = await response.json();
  assert.equal(response.status, 200, JSON.stringify(answer));
  return answer;
}

test('the wallet signs the answer of the app\'s own claim route, and none for a request that is being withdrawn or was', async (t) => {
  for (const [states, retirement] of [[[], null], [['pending'], 'pending-retirement'], [['pending', 'retired'], 'retired']]) {
    const w = await started('agreement'), answer = await routeAnswer(t, w, states);
    assert.deepEqual([answer.delivery.state, answer.delivery.retirement], ['issued', retirement]);
    assert.deepEqual(Object.keys(answer.delivery).sort(), Object.keys(served(w).delivery).sort(), 'the hand-made answer of this file has the same members');
    if (retirement === null) await claim(w, answer); else await assert.rejects(claim(w, answer), mismatch('claim'));
    assert.deepEqual(w.signed.slice(2), retirement === null ? [answer.message] : []);
  }
});

const statement = 'Claim this purchase\'s one Agreement record request with this wallet.';
const refusedClaims = {
  'the answer is missing': ['claim', () => null],
  'the answer is a list': ['claim', (answer) => [answer]],
  'the answer has an extra member': ['claim', (answer) => ({ ...answer, relayAccess: {} })],
  'the answer has no expiry': ['claim', (answer) => without(answer, 'expiresAt')],
  'the challenge id has another form': ['claim', (answer) => ({ ...answer, challengeId: 'chl_short' })],
  'the delivery has an extra member': ['claim', has({ kind: 'other' })],
  'the delivery has no fee limit member': ['claim', (answer) => ({ ...answer, delivery: without(answer.delivery, 'feeCeilingOs') })],
  'the delivery does not say whether it was withdrawn': ['claim', (answer) => ({ ...answer, delivery: without(answer.delivery, 'retirement') })],
  'the delivery is being withdrawn': ['claim', has({ retirement: 'pending-retirement' })],
  'the delivery was withdrawn': ['claim', has({ retirement: 'retired' })],
  'the delivery\'s withdrawal is unknown': ['claim', has({ retirement: undefined })],
  'the delivery id has another form': ['claim', has({ id: 'd' })],
  'the delivery\'s request hash is not a hash': ['claim', has({ requestHash: 'A'.repeat(64) })],
  'the delivery state is claimed': ['claim', has({ state: 'claimed' })],
  'the delivery state is closed': ['claim', has({ state: 'closed' })],
  'the delivery state is expired': ['claim', has({ state: 'expired' })],
  'the delivery state is unknown': ['claim', has({ state: 'pending' })],
  'the delivery\'s fee limit is above the approved Start\'s': ['fee', has({ feeCeilingOs: String(BigInt(ceiling) + 1n) })],
  'the message is not text': ['claim', (answer) => ({ ...answer, message: [answer.message] })],
  'the message is over 4096 characters': ['claim', (answer) => ({ ...answer, message: answer.message + ' '.repeat(4097 - answer.message.length) })],
  'the message holds a carriage return': ['claim', text('\nnonce', '\r\nnonce')],
  'the nonce line is missing': ['claim', text(`nonce: ${'n'.repeat(22)}\n`, '')],
  'the nonce line is there twice': ['claim', text('nonce: ', `nonce: ${'m'.repeat(22)}\nnonce: `)],
  'the nonce has another form': ['claim', text(`nonce: ${'n'.repeat(22)}`, 'nonce: short')],
  'the issue time is missing': ['claim', text(`issued-at: ${iso(now)}\n`, '')],
  'the issue time is not canonical': ['claim', text(`issued-at: ${iso(now)}`, `issued-at: ${iso(now).replace('.000Z', 'Z')}`)],
  'the expiry is not canonical': ['claim', (answer) => ({ ...text(answer.expiresAt, answer.expiresAt.replace('.000Z', 'Z'))(answer), expiresAt: answer.expiresAt.replace('.000Z', 'Z') })],
  'the claim has expired': ['expiry', (_answer, w) => served(w, { ttl: 0 })],
  'the claim was issued more than five minutes ahead': ['expiry', (_answer, w) => served(w, { issuedAt: w.time + 300_001 })],
  'the answer\'s expiry differs from the message\'s': ['claim', (answer) => ({ ...answer, expiresAt: iso(now + 299_999) })],
  'the answer\'s expiry is a number': ['claim', (answer) => ({ ...answer, expiresAt: Date.parse(answer.expiresAt) })],
  'the message names another delivery': ['claim', (_answer, w) => served(w, { line: { delivery: 'e'.repeat(22) } })],
  'the message names another request': ['claim', (_answer, w) => served(w, { line: { 'request-hash': sha256Hex('other') } })],
  'the delivery\'s expiry is not a whole number': ['claim', (_answer, w) => served(w, { line: { 'delivery-expires': iso(now + 1) } })],
  'the delivery\'s expiry is too large': ['claim', (_answer, w) => served(w, { line: { 'delivery-expires': '9'.repeat(17) } })],
  'the delivery has expired': ['expiry', (_answer, w) => served(w, { line: { 'delivery-expires': String(w.time) } })],
  'the message has an extra line': ['claim', text('\nnonce: ', '\nmemo: hello\nnonce: ')],
  'two lines changed places': ['claim', (answer, w) => text(`delivery: ${answer.delivery.id}\ndelivery-expires: ${w.intent.expiresAt}`, `delivery-expires: ${w.intent.expiresAt}\ndelivery: ${answer.delivery.id}`)(answer)],
  'the header names another host': ['claim', text('portal.example requests', 'other.example requests')],
  'a blank line is missing': ['claim', text('\n\norigin', '\norigin')],
  'the message is for another origin': ['claim', (_answer, w) => served(w, { origin: 'https://other.example' })],
  'the message has another purpose': ['claim', text(`purpose: ${PURPOSES.AGREEMENT_CREATE_CLAIM}`, `purpose: ${PURPOSES.LOGIN}`)],
  'the message has another statement': ['claim', text(statement, 'Approve this payment.')],
  'the message is for another wallet': ['claim', (_answer, w) => served(w, { address: party(3).address })],
  'the message is for another account': ['claim', (_answer, w) => served(w, { line: { account: 'acct_other' } })],
  'the message is for another purchase': ['claim', (_answer, w) => served(w, { line: { operation: 'pur_other' } })],
  'the message is for other terms': ['claim', (_answer, w) => served(w, { line: { 'terms-hash': sha256Hex('other') } })],
  'the message is for another Agreement': ['claim', (_answer, w) => served(w, { line: { 'agreement-hash': sha256Hex('other') } })],
  'the message is for another Start': ['claim', (_answer, w) => served(w, { line: { start: 'rec_bbbbbbbbbbbbbbbbbbbbbb' } })],
  'the caller names another Start': ['claim', (_answer, w) => served(w, { line: { start: 'rec_bbbbbbbbbbbbbbbbbbbbbb' } }), { start: 'rec_bbbbbbbbbbbbbbbbbbbbbb' }],
  'the caller\'s origin has a path': ['claim', (_answer, w) => served(w, { origin: `${ORIGIN}/portal` }), { origin: `${ORIGIN}/portal` }],
  'the caller\'s origin is missing': ['claim', (answer) => answer, { origin: undefined }],
};
for (const [row, [field, change, args]] of Object.entries(refusedClaims)) {
  test(`a claim challenge that differs from the re-derived one, or has a bad envelope or input, gets no signature: ${row}`, async () => {
    const w = await started('agreement');
    await assert.rejects(claim(w, change(served(w), w), args), mismatch(field));
    assert.equal(w.signed.length, 2, 'only the identity and the Agreement');
    // Nothing was used up: the server's own answer is still signed, once.
    await claim(w, served(w));
    assert.equal(w.signed.length, 3);
  });
}

test('a claim challenge that differs from the re-derived one, or has a bad envelope or input, gets no signature: the fee limit cannot be read', async () => {
  const w = await started('agreement');
  for (const feeCeilingOs of UNREADABLE_FEE_LIMITS) await assert.rejects(claim(w, has({ feeCeilingOs })(served(w))), mismatch('fee'), String(feeCeilingOs));
  assert.equal(w.signed.length, 2);
});

test('a claim challenge that differs from the re-derived one, or has a bad envelope or input, gets no signature: the Agreement was not checked, or the Start covers no claim', async () => {
  const w = await started('identity');
  await assert.rejects(claim(w, served(w)), mismatch('agreement'));
  assert.equal(w.signed.length, 1);
  const older = walletGate(), devnet = await portal.buildIntent(offlinePurchase(portal, true));
  await older.gate.open(devnet);
  await assert.rejects(older.gate.signCreateClaim(served(w), { origin: ORIGIN, start: devnet.record }), mismatch('step'));
  assert.deepEqual(older.signed, []);
});

/** The signature claims of one browser profile, kept across reloads. */
function storage() {
  const claims = new Set();
  return createSignatureJournal({ indexedDB: { open() {
    const request = {};
    queueMicrotask(() => { request.result = { transaction() {
      const tx = { objectStore: () => ({ add(_value, key) { queueMicrotask(() => { if (claims.has(key)) { tx.error = new Error('ConstraintError'); tx.onabort(); } else { claims.add(key); tx.oncomplete(); } }); } }) };
      return tx;
    } }; request.onsuccess(); });
    return request;
  } } });
}
/** A reload or a new Start on the same browser: the identity and the Agreement come back from the server, already signed. */
async function resumedAt(claimSignature, record) {
  const w = await started('open', { claimSignature, record });
  w.gate.noteChallengeGeneratedAt(w.generatedAt);
  await w.gate.noteIdentity(w.bundle, { challengeNonce: w.challenge.sessionNonce });
  await w.gate.checkVetRefs(w.vetRefs, w.draft);
  await w.gate.noteAgreement(w.draft);
  return w;
}

test('a second claim signature under one approval is refused, also after a reload', async () => {
  const claimSignature = storage(), w = await resumedAt(claimSignature);
  await claim(w, served(w));
  await assert.rejects(claim(w, served(w, { nonce: 'm'.repeat(22) })), mismatch('step'));
  assert.equal(w.signed.length, 1);
  const reloaded = await resumedAt(claimSignature);
  await assert.rejects(claim(reloaded, served(reloaded)), mismatch('journal'));
  assert.deepEqual(reloaded.signed, []);
});

test('after a claim signature that was never sent, a new start signs a fresh claim only while the saved delivery state is issued', async () => {
  const claimSignature = storage(), first = await resumedAt(claimSignature);
  await claim(first, served(first));
  const next = await resumedAt(claimSignature, 'rec_bbbbbbbbbbbbbbbbbbbbbb');
  for (const state of ['claimed', 'closed', 'expired']) await assert.rejects(claim(next, served(next, { state })), mismatch('claim'), state);
  assert.deepEqual(next.signed, []);
  await claim(next, served(next, { nonce: 'm'.repeat(22) }));
  assert.equal(next.signed.length, 1);
});

test('a claim challenge whose challenge or delivery deadline passes after it was checked and before the signer reaches the consent seam gets no signature', async () => {
  for (const make of [(w) => served(w, { ttl: 1000 }), (w) => served(w, { ttl: 60_000, line: { 'delivery-expires': String(w.time + 1000) } })]) {
    let waiting = null;
    const w = await started('agreement', { claimSignature: async (_intent, step) => { if (step === 'createClaim') { waiting.asked.resolve(); await waiting.held.promise; } } });
    waiting = { asked: later(), held: later() };
    const pending = assert.rejects(claim(w, make(w)), mismatch('expiry'));
    await waiting.asked.promise;
    w.time += 1000;
    waiting.held.resolve();
    await pending;
    assert.equal(w.signed.length, 2, 'only the identity and the Agreement');
    assert.equal(await w.gate.approve({ method: 'sign', address: w.wallet, message: served(w).message }), false, 'no permit is left');
  }
});

test('createClaimMessage refuses a clock value that is not a safe integer', async () => {
  const w = await started('agreement'), answer = served(w);
  for (const bad of [undefined, null, NaN, Infinity, 1.5, String(now), Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => portal.createClaimMessage(w.intent, answer, { origin: ORIGIN, start: w.intent.record, agreementHash: w.plan.agreementHash, now: bad }), mismatch('expiry'), String(bad));
  }
});

test('from a Start whose approved intent is exactly what buildIntent gives, a CREATE that leaves exactly the payment\'s room is accepted through the gate, and one OS over it, or a total debit of 19 DEM, is refused for its fee with no signature', async (t) => {
  // The wallet's own debit: 1 DEM of storage, gas 1, RPC 2 and the given network fee.
  const fits = await captureWalletDebit(t, 5), above = await captureWalletDebit(t, 15);
  assert.equal(above.debit.totalOs, '19000000000');
  // Whole-DEM fees cannot meet the limit exactly: 9.5 DEM and the payment's fee, taken as the same 8.5 DEM, are 18 DEM.
  const exact = { ...fits.debit, networkFeeDem: '5.5', transactionFeeOs: '8500000000', totalOs: '9500000000', totalDem: '9.5' };
  const over = { ...exact, storageFeeOs: '1000000001', storageFeeDem: '1.000000001', totalOs: '9500000001', totalDem: '9.500000001' };
  const armed = async () => {
    const w = await started('agreement');
    assert.equal(w.intent.fees.totalOs, ceiling);
    w.gate.expectAgreementCreate();
    w.write = (content) => w.gate.approve({ method: 'sendTransaction', address: w.wallet, content: tp1CreateContent(w.intent, w.plan, content) });
    return w;
  };
  for (const content of [fits, { ...fits, debit: exact }]) assert.equal(await (await armed()).write(content), true);
  const w = await armed();
  for (const content of [{ ...fits, debit: over }, above]) {
    assert.equal(await w.write(content), false);
    assert.equal(w.gate.lastRefusal.field, 'fee', w.gate.lastRefusal.message);
  }
  assert.equal(w.signed.length, 2, 'only the identity and the Agreement');
  // The approved testnet record decides the network, and without one nothing is accepted.
  assert.equal(await w.write(fits), true);
  const bare = walletGate();
  assert.deepEqual([createIntentGate({ approve: async () => true }).tp1IdentityRecord, bare.gate.tp1IdentityRecord, bare.gate.sameWireProfile], [null, TP1_IDENTITY_RECORD, sameWireProfile]);
});

test('a second gate write on the same checked step is refused by the one-use rule, before any fee check', async () => {
  const w = await started('agreement');
  w.gate.expectAgreementCreate();
  const debit = { storageFeeOs: '1000000000', sdkGasDem: '1', networkFeeDem: '1', rpcFeeDem: '2', additionalFeeDem: '0', sellerAmountDem: '0', transactionFeeOs: '4000000000', totalOs: '5000000000' };
  const write = () => w.gate.approve({ method: 'sendTransaction', address: w.wallet, content: tp1CreateContent(w.intent, w.plan, { artifactKind: 'Agreement', debit }) });
  assert.equal(await write(), true);
  assert.equal(await write(), false);
  assert.equal(w.gate.lastRefusal.field, 'write');
});

// ---------------------------------------------------------------- one gate, two Starts

/** Runs the shipped Start sequence of one purchase; `hold(step)` can keep a server answer back. */
function flow(w, { record, hold = () => null, sdk = true } = {}) {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) }), posts = [];
  if (record) input.start.intent.id = record;
  const bundle = structuredClone(c0.input.buyer.identityBundle);
  delete bundle.presentation;
  const generatedAt = c0.input.generatedAt - 1, draft = deriveFixedPriceAgreement({ ...structuredClone(c0.input), generatedAt });
  const challenge = { sessionNonce: bundle.sessionNonce, expiresAt: now + 60_000 }, challengeScope = { generatedAt };
  const vetRefs = { buyer: c0.input.buyer.vetRecordRef, seller: c0.input.seller.vetRecordRef };
  const delMessage = `dacs-seller-http:v1:delegation:${portal.canonicalJson(input.start.delegation.payload)}`;
  const idMessage = `dacs-bundle-presentation:v1:${identityBundleHash(c0.input.buyer.identityBundle)}`;
  const delivery = { id: 'd'.repeat(22), state: 'issued' };
  const view = { id: input.view.id, status: 'agreement_pending', terms: input.view.terms, termsHash: input.view.termsHash, delivery: null, expiresAt: input.view.expiresAt };
  const answers = {
    start: { ...view, paidWriteFeeCeilingOs: ceiling, start: { intent: input.start.intent, listing: input.start.listing, delegation: { payload: input.start.delegation.payload, message: delMessage }, wallet: input.start.wallet, resume: { kind: 'reuse-delegation' } } },
    delegation: { challenge, challengeScope, identity: { bundle, message: idMessage } },
    presentation: { next: 'context', challengeScope },
    context: { identity: { bundle }, challengeScope, context: { vetRefs }, agreement: { draft } },
    'wallet-check': { id: view.id, ready: true },
    sign: { ...view, status: 'awaiting_approval', delivery },
  };
  const boundedJson = async (url) => { const step = String(url).split('/').at(-1); posts.push(step); await hold(step); assert.ok(answers[step], step); return { status: 200, json: answers[step] }; };
  const run = runStart({ id: input.view.id, token: 'token', address: w.wallet, gate: w.gate, api: async () => ({}), origin: ORIGIN, now: () => w.time, sdk, boundedJson, sellerTextLine });
  return { posts, run };
}
const settledOf = (run) => run.then((next) => ({ next }), (error) => ({ error }));

/** Holds the first digest that starts after this call until `release()`. */
function heldDigest(t) {
  const { subtle } = globalThis.crypto, held = later(), reached = later(), digest = subtle.digest.bind(subtle);
  let first = true;
  Object.defineProperty(subtle, 'digest', { configurable: true, writable: true, value: async (...args) => {
    if (first) { first = false; reached.resolve(); await held.promise; }
    return digest(...args);
  } });
  t.after(() => { delete subtle.digest; });
  return { reached: reached.promise, release: held.resolve };
}

test('a digest that finishes after a newer start replaced it opens no dialog and leaves the newer start intact', async (t) => {
  // Only the newer start's dialog waits: a second one would be answered at once and carry the older start on.
  const answer = later(), w = walletGate({ dialog: (_request, count) => (count === 1 ? answer.promise : true) }), digest = heldDigest(t);
  const older = flow(w), stale = settledOf(older.run);
  await digest.reached;
  const newer = flow(w, { record: 'rec_bbbbbbbbbbbbbbbbbbbbbb' });
  while (!w.dialogs.length) await tick();
  digest.release();
  const { error } = await stale;
  assert.deepEqual([error?.name, error?.field], ['IntentMismatch', 'superseded']);
  assert.deepEqual(older.posts, ['start'], 'it asked the server for nothing more and ended no purchase');
  assert.equal(w.dialogs.length, 1, 'only the newer start showed a dialog');
  assert.deepEqual(w.signed, []);
  answer.resolve(true);
  assert.equal((await newer.run).status, 'awaiting_approval');
  assert.equal(w.signed.length, 2);
});

test('a digest that finishes after the start was dropped by another tab or by finish opens no dialog', async (t) => {
  for (const drop of [(w) => w.gate.finish(), (w) => w.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: w.wallet })]) {
    const w = walletGate(), digest = heldDigest(t), { run, posts } = flow(w), stale = settledOf(run);
    await digest.reached;
    drop(w);
    digest.release();
    const { error } = await stale;
    assert.deepEqual([error?.name, error?.field], ['IntentMismatch', 'superseded']);
    assert.deepEqual([w.dialogs, w.signed, posts], [[], [], ['start']]);
  }
});

test('a digest that finishes after the start\'s expiry opens no dialog', async (t) => {
  const w = walletGate(), digest = heldDigest(t), { run } = flow(w), stale = settledOf(run);
  await digest.reached;
  w.time = now + portal.INTENT_MAX_TTL_MS;
  digest.release();
  const { error } = await stale;
  assert.deepEqual([error?.name, error?.field], ['IntentMismatch', 'expiry']);
  assert.deepEqual([w.dialogs, w.signed], [[], []]);
});

test('an older start that completes a stage after a newer start began leaves the newer start active and able to continue', async () => {
  const plan = later(), asked = later(), answer = later();
  const w = walletGate({ dialog: (_request, count) => (count === 1 ? true : answer.promise) });
  const older = flow(w, { hold: (step) => { if (step !== 'context') return null; asked.resolve(); return plan.promise; } }), stale = settledOf(older.run);
  await asked.promise;
  assert.equal(w.signed.length, 1, 'the older start signed its identity');
  const newer = flow(w, { record: 'rec_bbbbbbbbbbbbbbbbbbbbbb' });
  while (w.dialogs.length < 2) await tick();
  plan.resolve();
  const { error } = await stale;
  assert.deepEqual([error?.name, error?.field], ['IntentMismatch', 'superseded']);
  assert.deepEqual(older.posts, ['start', 'delegation', 'wallet-check', 'presentation', 'context']);
  assert.equal(w.signed.length, 1);
  answer.resolve(true);
  assert.equal((await newer.run).status, 'awaiting_approval');
  assert.equal(w.signed.length, 3);
});

test('an older start whose answer arrives after the newer start was approved signs nothing with the newer approval', async () => {
  const plan = later(), asked = later(), newerPlan = later(), newerAsked = later(), w = walletGate();
  const older = flow(w, { hold: (step) => { if (step !== 'context') return null; asked.resolve(); return plan.promise; } }), stale = settledOf(older.run);
  await asked.promise;
  const newer = flow(w, { record: 'rec_bbbbbbbbbbbbbbbbbbbbbb', hold: (step) => { if (step !== 'context') return null; newerAsked.resolve(); return newerPlan.promise; } });
  await newerAsked.promise;
  assert.equal(w.signed.length, 2, 'one identity each');
  plan.resolve();
  const { error } = await stale;
  assert.deepEqual([error?.name, error?.field], ['IntentMismatch', 'superseded']);
  assert.equal(w.signed.length, 2, 'the older start took no signature of the newer approval');
  assert.equal(w.gate.active, true);
  newerPlan.resolve();
  assert.equal((await newer.run).status, 'awaiting_approval');
  assert.equal(w.signed.length, 3);
});

test('a start that completes normally ends the gate and leaves no permit', async () => {
  const w = walletGate(), { run, posts } = flow(w);
  assert.equal((await run).status, 'awaiting_approval');
  assert.deepEqual(posts, ['start', 'delegation', 'wallet-check', 'presentation', 'context', 'wallet-check', 'wallet-check', 'sign']);
  assert.equal(w.gate.active, false);
  assert.equal(w.dialogs.length, 1);
  await assert.rejects(w.gate.signIdentity({}), mismatch('intent'));
  // With no Start active a request is an ordinary one again: it goes to the normal dialog.
  await w.gate.approve({ method: 'sign', address: w.wallet, message: 'later' });
  assert.equal(w.dialogs.length, 2);
});

test('only the start that holds the gate opens or ends it', async () => {
  const w = await started(), { gate, intent, start } = w;
  assert.ok(Object.isFrozen(start));
  await assert.rejects(gate.open(intent, { start }), mismatch('superseded'), 'a start opens once');
  for (const other of [null, {}, { ...start }]) {
    await assert.rejects(gate.open(intent, { start: other }), mismatch('superseded'));
    gate.finish(other);
    assert.equal(gate.active, true);
  }
  const newer = gate.beginStart(w.wallet);
  assert.equal(gate.active, false, 'a newer start drops the older approval at once');
  gate.finish(start);
  assert.throws(() => gate.owned({ ...newer }), mismatch('superseded'), 'a copied token is not the start');
  await assert.rejects(gate.open(intent, { start: { ...newer } }), mismatch('superseded'));
  await assert.rejects(gate.open({ ...intent, wallet: party(3).address }, { start: newer }), mismatch('wallet'));
  await gate.open(intent, { start: newer });
  gate.finish(newer);
  assert.equal(gate.active, false);
  assert.equal(w.dialogs.length, 2);
  // The checks of an ended start are gone with it.
  await gate.open(intent);
  await assert.rejects(gate.signIdentity(w.bundle), mismatch('challenge'));
  gate.finish();
  assert.equal(gate.active, false);
});

test('with no WebCrypto the start refuses by name before the dialog and before any signature', async (t) => {
  const crypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  t.after(() => Object.defineProperty(globalThis, 'crypto', crypto));
  const w = walletGate(), run = flow(w);
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: undefined });
  await assert.rejects(run.run, mismatch('crypto_unavailable'));
  assert.deepEqual([w.dialogs, w.signed], [[], []]);
});

test('the start sequence passes on whether the page uses SDK purchases, and refuses before the first request or gate drop when that is unknown', async () => {
  for (const sdk of [null, 'off']) {
    const w = await started(), before = w.dialogs.length;
    const attempt = flow(w, { sdk });
    await assert.rejects(attempt.run, mismatch('profile'));
    assert.deepEqual([attempt.posts, w.gate.active, w.dialogs.length, w.signed], [[], true, before, []]);
  }
  const wrong = walletGate();
  await assert.rejects(flow(wrong, { sdk: false }).run, mismatch('profile'));
  assert.deepEqual([wrong.dialogs, wrong.signed], [[], []]);
  const w = walletGate();
  assert.equal((await flow(w, { sdk: true }).run).status, 'awaiting_approval');
});

/** Runs the staged Start sequence with a stage5 CREATE handoff spy; `hold(step)` pauses a stage answer. */
function stagedStage5Flow(w, { record, hold = () => null } = {}) {
  const approved = [];
  const stage5 = async ({ view }) => { approved.push(record ?? 'first'); return view; };
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  if (record) input.start.intent.id = record;
  const bundle = structuredClone(c0.input.buyer.identityBundle);
  delete bundle.presentation;
  const generatedAt = c0.input.generatedAt - 1, draft = deriveFixedPriceAgreement({ ...structuredClone(c0.input), generatedAt });
  const challenge = { sessionNonce: bundle.sessionNonce, expiresAt: now + 60_000 }, challengeScope = { generatedAt };
  const vetRefs = { buyer: c0.input.buyer.vetRecordRef, seller: c0.input.seller.vetRecordRef };
  const delMessage = `dacs-seller-http:v1:delegation:${portal.canonicalJson(input.start.delegation.payload)}`;
  const idMessage = `dacs-bundle-presentation:v1:${identityBundleHash(c0.input.buyer.identityBundle)}`;
  const delivery = { id: 'd'.repeat(22), state: 'issued' };
  const view = { id: input.view.id, status: 'agreement_pending', terms: input.view.terms, termsHash: input.view.termsHash, delivery: null, expiresAt: input.view.expiresAt };
  const answers = {
    start: { ...view, paidWriteFeeCeilingOs: ceiling, start: { intent: input.start.intent, listing: input.start.listing, delegation: { payload: input.start.delegation.payload, message: delMessage }, wallet: input.start.wallet, resume: { kind: 'reuse-delegation' } } },
    delegation: { challenge, challengeScope, identity: { bundle, message: idMessage } },
    presentation: { next: 'context', challengeScope },
    context: { identity: { bundle }, challengeScope, context: { vetRefs }, agreement: { draft } },
    'wallet-check': { id: view.id, ready: true },
    sign: { ...view, status: 'awaiting_approval', delivery },
  };
  const boundedJson = async (url) => { const step = String(url).split('/').at(-1); await hold(step); assert.ok(answers[step], step); return { status: 200, json: answers[step] }; };
  const run = runStart({ id: input.view.id, token: 'token', address: w.wallet, gate: w.gate, api: async () => ({}), origin: ORIGIN, now: () => w.time, sdk: true, boundedJson, sellerTextLine, stage5 });
  return { run, approved };
}

test('an older staged start cannot sign identity under a newer start\'s approval', async () => {
  const olderGate = later(), olderAt = later(), newerGate = later(), newerAt = later(), w = walletGate();
  const older = stagedStage5Flow(w, { hold: (step) => (step === 'delegation' ? (olderAt.resolve(), olderGate.promise) : null) }), stale = settledOf(older.run);
  await olderAt.promise;
  const newer = stagedStage5Flow(w, { record: 'rec_bbbbbbbbbbbbbbbbbbbbbb', hold: (step) => (step === 'delegation' ? (newerAt.resolve(), newerGate.promise) : null) });
  await newerAt.promise;
  assert.equal(w.signed.length, 0);
  olderGate.resolve();
  const { error } = await stale;
  assert.deepEqual([error?.name, error?.field], ['IntentMismatch', 'superseded']);
  assert.equal(w.signed.length, 0, 'the older start did not sign identity under the newer approval');
  assert.equal(w.gate.active, true);
  newerGate.resolve();
  await newer.run;
  assert.deepEqual([w.signed.length, older.approved, newer.approved], [2, [], ['rec_bbbbbbbbbbbbbbbbbbbbbb']]);
});

test('an older staged start cannot hand off Agreement CREATE with a newer start\'s approval', async () => {
  const olderGate = later(), olderAt = later(), newerGate = later(), newerAt = later(), w = walletGate();
  const older = stagedStage5Flow(w, { hold: (step) => (step === 'sign' ? (olderAt.resolve(), olderGate.promise) : null) }), stale = settledOf(older.run);
  await olderAt.promise;
  const newer = stagedStage5Flow(w, { record: 'rec_bbbbbbbbbbbbbbbbbbbbbb', hold: (step) => (step === 'sign' ? (newerAt.resolve(), newerGate.promise) : null) });
  await newerAt.promise;
  assert.equal(w.signed.length, 4, 'identity and Agreement for each');
  olderGate.resolve();
  const { error } = await stale;
  assert.deepEqual([error?.name, error?.field], ['IntentMismatch', 'superseded']);
  assert.deepEqual([older.approved, w.gate.active], [[], true]);
  newerGate.resolve();
  await newer.run;
  assert.deepEqual(newer.approved, ['rec_bbbbbbbbbbbbbbbbbbbbbb']);
});
