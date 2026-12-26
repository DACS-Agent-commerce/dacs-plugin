import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalize, compositeVerificationAddress, contentHash, sha256Hex, generateCanonicalJobId, identityBundleHash,
  deriveFixedPriceAgreement, createFixedPriceAgreementSigningPlan,
} from '@kynesyslabs/dacs';
import { PAID_WRITE_FEE_CEILING_OS as ceiling } from '@kynesyslabs/dacs-client';
import { TP1_APPROVED_IDENTITY_RECORD as record } from '@kynesyslabs/dacs/wire';
import * as checker from '../public/portal/seller-session-delegation.mjs';
import * as portal from '../public/portal-intent/intent.mjs';
import { createIntentGate } from '../public/portal-intent/gate.mjs';
import { fixtureIdentityBundle } from './fixtures/listings.mjs';
// Exported from dacs-sdk bac497604b30ab88a35a8baa93498f649c88b80f, test/kit-client/fixtures.mjs:
// { input: contextInput({ listing: await k4Listing() }), freshSellerBundle: freshSellerBundle(), wirePin: LISTING_PIN }.
import c0 from './fixtures/c0-agreement.json' with { type: 'json' };
import { purchase, offlinePurchase, now, party, profile, captureWalletDebit, tp1CreateContent } from './helpers/tp1-create-content.mjs';

const options = (fields) => purchase(checker.sameWireProfile, fields);
const build = (overrides = {}) => portal.buildIntent({ ...options(), ...overrides });
const mismatch = (field) => ({ name: 'IntentMismatch', field });
const room = (intent, total = BigInt(ceiling) * 2n) => ({ ...intent, fees: { ...intent.fees, totalOs: String(total) } });
const debit = { storageFeeOs: '1000000000', sdkGasDem: '1', networkFeeDem: '15', rpcFeeDem: '2', additionalFeeDem: '0',
  sellerAmountDem: '0', transactionFeeOs: '18000000000', totalOs: '19000000000', totalDem: '19', storageFeeDem: '1' };
const over = { ...debit, networkFeeDem: '15.000000001', transactionFeeOs: '18000000001', totalOs: '19000000001', totalDem: '19.000000001' };

async function vector(offset = 1) {
  const input = structuredClone(c0.input);
  const intent = await portal.buildIntent(purchase(checker.sameWireProfile, { verifiedListing: input.verifiedListing }));
  const { listing } = input.verifiedListing;
  const buyer = input.buyer.identityBundle;
  const bundle = { ...buyer };
  delete bundle.presentation;
  const challenge = { sessionNonce: bundle.sessionNonce, expiresAt: now + 600000 };
  const vetRefs = { buyer: input.buyer.vetRecordRef, seller: input.seller.vetRecordRef };
  const generatedAt = input.generatedAt - offset;
  const draft = deriveFixedPriceAgreement({ ...input, generatedAt });
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const context = { challengeGeneratedAt: generatedAt, bundleHash: identityBundleHash(buyer), presentedAt: buyer.presentedAt, now, vetRefs };
  const checkContent = (scope, content, spentOs = 0n) => portal.checkAgreementCreate(scope, content,
    { agreementHash: plan.agreementHash, spentOs, tp1IdentityRecord: record });
  const check = (scope, block, spentOs = 0n, changes = {}) => checkContent(scope,
    { ...tp1CreateContent(scope, plan, { artifactKind: 'Agreement', debit: block }), ...changes }, spentOs);
  return { intent, context, draft, plan, check, checkContent, listing, buyer, bundle, challenge };
}

test("the installed SDK's exported fee ceiling equals the ceiling the portal's rows are sized for, and a CREATE whose whole transaction fee is exactly that ceiling passes the portal's per-write check (test-only session total) while one OS over, or a whole fee above it with the network part within it, is refused for its fee", async (t) => {
  assert.equal(ceiling, '18000000000');
  const { checkContent, intent, plan } = await vector();
  const exact = await captureWalletDebit(t, 15), high = await captureWalletDebit(t, 17);
  assert.equal(exact.debit.transactionFeeOs, ceiling);
  assert.equal(high.debit.transactionFeeOs, '20000000000');
  assert.equal(high.debit.networkFeeDem, '17');
  assert.equal(tp1CreateContent(intent, plan, { ...exact, artifactKind: 'Deliverable' }).artifactKind, 'Deliverable');
  const overrides = ['kind', 'network', 'chainIdentity', 'jobId', 'logicalAddress', 'owner', 'wallet', 'nonce', 'contentHash', 'exactStorageBytes'];
  const checkWallet = (source) => {
    const content = tp1CreateContent(intent, plan, source);
    assert.ok(Object.hasOwn(source, 'storageBytes') && Object.hasOwn(source, 'exactCreate'));
    for (const key of Object.keys(source)) if (!overrides.includes(key)) assert.deepEqual(content[key], source[key], key);
    return checkContent(room(intent), content);
  };
  assert.deepEqual(await checkWallet(exact), { chargedOs: 19000000000n });
  for (const source of [{ ...exact, debit: over }, high]) await assert.rejects(checkWallet(source), { field: 'fee', message: /ceiling per write/ });
});

test("a start whose buyer wallet is also the seller is refused before the dialog", async () => {
  const input = options();
  input.view.terms.seller = { claim: party(1).claim, payee: input.wallet };
  input.view.termsHash = sha256Hex(canonicalize(input.view.terms));
  await assert.rejects(portal.buildIntent(input), mismatch('seller'));
});

test("a seller challenge with exactly a session nonce and a future expiry is accepted and any other shape or an expired one is refused", async () => {
  const { intent, challenge } = await vector();
  const checked = portal.checkSellerChallenge(intent, challenge, now);
  assert.ok(Object.isFrozen(checked));
  assert.deepEqual(checked, challenge);
  for (const bad of [null, {}, { ...challenge, job: intent.job }, { ...challenge, sessionNonce: 'A'.repeat(64) },
    { ...challenge, sessionNonce: 'a'.repeat(63) }, { ...challenge, expiresAt: '100' }, { ...challenge, expiresAt: 1.1 }]) {
    assert.throws(() => portal.checkSellerChallenge(intent, bad, now), mismatch('challenge'));
  }
  for (const expiresAt of [now, now - 1]) assert.throws(() => portal.checkSellerChallenge(intent, { ...challenge, expiresAt }, now), mismatch('expiry'));
});

test("a well-shaped challenge object that the checker never returned is refused by the identity message builder", async () => {
  const { intent, bundle, challenge } = await vector();
  const checked = portal.checkSellerChallenge(intent, challenge, now);
  await assert.rejects(portal.identityMessage(intent, bundle, { now, challenge: Object.freeze({ ...checked }) }), mismatch('challenge'));
  assert.ok(await portal.identityMessage(intent, bundle, { now, challenge: checked }));
  const other = { ...bundle, sessionNonce: sha256Hex('another challenge') };
  await assert.rejects(portal.identityMessage(intent, other, { now, challenge: checked }), mismatch('job'));
  await assert.rejects(portal.identityMessage(intent, bundle, { now, challenge: checked, resumeNonce: bundle.sessionNonce }), mismatch('challenge'));
  await assert.rejects(portal.identityMessage(intent, bundle, { now: checked.expiresAt, challenge: checked }), mismatch('expiry'));
});

test("the Agreement the portal derives with the seller-signed Vet refs equals the SDK's derivation for the same inputs", async () => {
  const { intent, context, listing, buyer: presentation, draft, plan } = await vector();
  const { jobId, verifiedListing, buyer, seller } = c0.input;
  assert.equal(intent.job, jobId);
  assert.deepEqual(intent.listing, verifiedListing.pin);
  assert.deepEqual(listing, verifiedListing.listing);
  assert.deepEqual(listing.seller.identity, seller.identityBundle);
  assert.deepEqual(presentation, buyer.identityBundle);
  assert.equal(context.bundleHash, identityBundleHash(buyer.identityBundle));
  assert.deepEqual(context.vetRefs, { buyer: buyer.vetRecordRef, seller: seller.vetRecordRef });
  // The wire delegation's synthetic pin cannot identify the signed K4 Listing.
  await assert.rejects(portal.agreementMessage(intent, { ...draft, listingRef: c0.wirePin }, context), mismatch('listing'));
  const result = await portal.agreementMessage(intent, draft, context);
  assert.equal(result.agreementHash, plan.agreementHash);
  assert.deepEqual(Buffer.from(result.message), Buffer.from(plan.signedBytes));
});

test("the Agreement hash the portal recomputes equals the SDK's hash for the shared vectors", async () => {
  for (const offset of [0, 1, 2000, 60000]) {
    const { intent, context, plan, draft, listing } = await vector(offset);
    assert.equal(intent.agreement.sellerBundleHash, identityBundleHash(listing.seller.identity));
    const reordered = Object.fromEntries(Object.entries(draft).reverse());
    assert.equal((await portal.agreementMessage(intent, reordered, context)).agreementHash, plan.agreementHash);
  }
});

async function acceptedVector() {
  const v = await vector();
  const result = await portal.agreementMessage(v.intent, v.draft, v.context);
  assert.ok(result);
  assert.equal(result.agreementHash, v.plan.agreementHash);
  return v;
}

test("an Agreement draft generated at the retained challenge time, before the identity presentation, is accepted", async () => {
  const { context, draft } = await acceptedVector();
  assert.ok(draft.generatedAt < context.presentedAt);
});

test("an Agreement draft with another generation time, no retained time or a time outside the Listing window is refused", async () => {
  const { intent, context, draft } = await acceptedVector();
  for (const challengeGeneratedAt of [undefined, now]) {
    await assert.rejects(portal.agreementMessage(intent, draft, { ...context, challengeGeneratedAt }), mismatch('agreement'));
  }
  const { notBefore, notAfter } = intent.agreement.validity;
  for (const [generatedAt, clock] of [[notBefore - 1, now], [now + 300001, now], [notAfter + 1, notAfter + 1]]) {
    const terms = { ...draft.terms, deadline: generatedAt + intent.agreement.deadlineAfterMs };
    await assert.rejects(portal.agreementMessage(intent, { ...draft, generatedAt, terms }, { ...context, now: clock, challengeGeneratedAt: generatedAt }), mismatch('agreement'));
  }
});

test("an Agreement draft that binds a fresh or re-signed seller presentation, or another seller bundle than the Listing's, is refused as a party mismatch", async () => {
  const { intent, context, draft, listing } = await acceptedVector();
  for (const hash of [identityBundleHash(c0.freshSellerBundle), identityBundleHash(fixtureIdentityBundle(party(2), now)),
    sha256Hex(canonicalize(listing.seller.identity)), identityBundleHash(fixtureIdentityBundle(party(4), now))]) {
    const changed = structuredClone(draft);
    changed.parties[1].bundleHash = hash;
    await assert.rejects(portal.agreementMessage(intent, changed, context), mismatch('parties'));
  }
});

test("the start dialog line is the exported seller-signed Vet label word for word, and that label is the sentence written out in this test", async () => {
  const intent = await build();
  assert.equal(portal.TP1_VET_LABEL, 'On this testnet the seller writes and signs both Vet records as orchestrator; a buyer-written Vet is not available yet.');
  assert.ok(portal.describeIntent(intent).split('\n').includes(portal.TP1_VET_LABEL));
  assert.deepEqual(intent.vet, { mode: 'seller-signed' });
});

test("a Vet ref with other keys, another job's or party's address, the buyer as signer or the not-performed placeholder is refused", async () => {
  const { intent, context, draft } = await acceptedVector();
  const otherJob = generateCanonicalJobId({ timestamp: now, entropy: Buffer.alloc(10, 0x12) });
  for (const [index, role] of ['buyer', 'seller'].entries()) {
    const { anchor } = context.vetRefs[role];
    const party = draft.parties[index].primaryClaim;
    const placeholder = sha256Hex(canonicalize({ marker: 'dacs-chatgpt-plugin/vet-not-performed/v1', jobId: intent.job, party }));
    for (const patch of [{ extra: true }, { signer: intent.buyer }, { signer: undefined }, { contentHash: placeholder }, { contentHash: 'A'.repeat(64) },
      { anchor: { ...anchor, extra: true } }, { anchor: { ...anchor, kind: 'other' } }, { anchor: { ...anchor, locator: anchor.locator.replace(intent.job, 'another') } },
      { anchor: { ...anchor, locator: anchor.locator.replace(intent.job, otherJob) } },
      { anchor: draft.parties[1 - index].vetRecordRef.anchor }]) {
      const bad = { ...context.vetRefs[role], ...patch };
      if (!bad.signer) delete bad.signer;
      const changed = structuredClone(draft);
      changed.parties[index].vetRecordRef = bad;
      await assert.rejects(portal.agreementMessage(intent, changed, { ...context, vetRefs: { ...context.vetRefs, [role]: bad } }), mismatch('agreement'));
    }
  }
  for (const vetRefs of [null, {}, { ...context.vetRefs, other: true }]) await assert.rejects(portal.agreementMessage(intent, draft, { ...context, vetRefs }), mismatch('agreement'));
});

test("the approval's fee ceiling is the installed SDK's ceiling string, and a missing or malformed ceiling refuses before the dialog", async () => {
  const intent = await build();
  assert.deepEqual(intent.fees, { perWriteOs: ceiling, totalOs: ceiling });
  assert.equal(intent.identity, null);
  assert.deepEqual(intent.writes, [{ step: 'agreementCreate', nonce: 1 }]);
  assert.ok(Object.isFrozen(intent.agreement) && Object.isFrozen(intent.delegation));
  assert.ok(!('generatedAt' in intent.agreement || 'deadline' in intent.agreement));
  const dialog = portal.describeIntent(intent);
  assert.match(dialog, /Limit for this whole purchase, .*18 DEM\. The price is paid on top\./);
  assert.match(dialog, /the one-time claim of this purchase's Agreement record request/);
  assert.match(dialog, /Buyer identity: presented later, to the seller's challenge/);
  assert.match(dialog, /Delivery deadline: 1 hour\(s\) after generation, from the Listing/);
  assert.doesNotMatch(dialog, /Agreement generated at/);
  for (const paidWriteFeeCeilingOs of [undefined, 18, '01', '0', '-1', '1.0', ' 1']) await assert.rejects(build({ paidWriteFeeCeilingOs }), mismatch('fee'));
  assert.equal((await build({ paidWriteFeeCeilingOs: '42' })).fees.totalOs, '42');
});

test("the per-write check alone (test-only session total with room, see the fixture note; not the approval contract): a CREATE whose whole transaction fee equals the ceiling passes even when its total debit is higher, and one OS over is refused", async () => {
  const { check, intent } = await vector();
  assert.deepEqual(await check(room(intent), debit), { chargedOs: 19000000000n });
  await assert.rejects(check(room(intent), over), { field: 'fee', message: /ceiling per write/ });
});

test("a CREATE whose transaction fee is within the ceiling is refused when its total debit takes the session total one OS over, and is accepted when it fits exactly", async () => {
  const { check, intent } = await vector();
  const total = BigInt(debit.totalOs);
  for (const scope of [room(intent, total - 1n), intent]) await assert.rejects(check(scope, debit), { field: 'fee', message: /would exceed the approved total fee ceiling/ });
  assert.deepEqual(await check(room(intent, total), debit), { chargedOs: total });
});

test("checkAgreementCreate called directly with a non-zero spentOs and content that passes every other check: a write whose total debit takes the session one OS past the approved total is refused, and one that fits exactly is accepted", async () => {
  const { check, intent } = await vector();
  const small = { ...debit, networkFeeDem: '1', transactionFeeOs: '4000000000', totalOs: '5000000000', totalDem: '5' };
  const remaining = BigInt(ceiling) - BigInt(small.totalOs);
  assert.deepEqual(await check(intent, small, remaining), { chargedOs: BigInt(small.totalOs) });
  await assert.rejects(check(intent, small, remaining + 1n), { field: 'fee', message: /approved total/ });
});

test("the page refuses an Agreement CREATE that leaves no room for the payment by one OS, before anything is signed, and its text says the limit covers the whole purchase", async () => {
  const tp1 = await build(), dialog = portal.describeIntent(tp1);
  assert.match(dialog, /limit for this whole purchase, the Agreement record and the payment together, with fees, gas and storage: 18 DEM\. The price is paid on top\./i);
  assert.match(dialog, /^Reject signs nothing in this step and asks to end this purchase\. If that doesn't work, the purchase runs out by itself\.$/m);
  // 1 DEM of storage and a fee of 8.5 DEM; the payment's fee is taken as the same 8.5 DEM, so the sum is exactly the 18 DEM limit.
  const full = { ...debit, networkFeeDem: '5.5', transactionFeeOs: '8500000000', totalOs: '9500000000', totalDem: '9.5' };
  const oneOver = { ...full, storageFeeOs: '1000000001', storageFeeDem: '1.000000001', totalOs: '9500000001', totalDem: '9.500000001' };
  const unread = [undefined, 9.5, '01', '9.5', ''].flatMap(value => [{ ...full, totalOs: value }, { ...full, transactionFeeOs: value }]);
  assert.doesNotThrow(() => portal.checkPaymentRoom(tp1, full, 0n));
  for (const [block, spentOs] of [[oneOver, 0n], [full, 1n], [undefined, 0n], ...unread.map(block => [block, 0n])]) {
    assert.throws(() => portal.checkPaymentRoom(tp1, block, spentOs), { ...mismatch('fee'), message: /^Nothing was signed: / });
  }

  // No Start on the testnet profile gets this far in the gate yet, so an offline Start arms the write and then takes that profile.
  const input = offlinePurchase(portal, true), { wallet, start } = input, { listing } = start, intent = { ...await portal.buildIntent(input) }, { jobId } = input.view.terms.protocol;
  const vetRecordRef = async claim => ({ anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, claim) }, contentHash: sha256Hex(canonicalize({ marker: 'dacs-chatgpt-plugin/vet-not-performed/v1', jobId, party: claim })) });
  const draft = deriveFixedPriceAgreement({ jobId, verifiedListing: { disposition: 'verified', listing, pin: { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) } }, selectedRail: { railId: 'demos-native:DEM', railVersion: 1 },
    generatedAt: now, buyer: { identityBundle: { ...start.identity.bundle, presentation: fixtureIdentityBundle(party(1), now).presentation }, vetRecordRef: await vetRecordRef(party(1).claim) },
    seller: { identityBundle: listing.seller.identity, vetRecordRef: await vetRecordRef(party(2).claim) }, payoutBindings: [{ railId: 'demos-native:DEM', phaseIndex: 2, payeeAddress: party(2).address }] });
  const signed = [], gate = createIntentGate({ approve: async () => true, now: () => now });
  gate.attach({ isLocked: () => false, getPublicAccount: () => ({ address: wallet }), request: async asked => { signed.push(asked); } });
  await gate.open(intent);
  await gate.noteIdentity(start.identity.bundle);
  await gate.noteAgreement(draft);
  gate.expectAgreementCreate();
  Object.assign(intent, { profile: portal.TP1_KIND, fees: tp1.fees });
  for (const [block, field] of [[full, 'network'], [oneOver, 'fee'], ...unread.map(block => [block, 'fee'])]) {
    const content = tp1CreateContent(intent, createFixedPriceAgreementSigningPlan(draft), { artifactKind: 'Agreement', debit: block });
    assert.equal(await gate.approve({ method: 'sendTransaction', address: wallet, content }), false);
    assert.equal(gate.lastRefusal.field, field, `${JSON.stringify(block)}: ${gate.lastRefusal.message}`);
  }
  assert.deepEqual(signed, []);
});

test('a CREATE with the checked Agreement hash and another Agreement’s bytes is refused before signing', async () => {
  const { plan: other } = await vector(0);
  const { intent, context, bundle, draft, plan } = await vector();
  assert.notEqual(other.agreementHash, plan.agreementHash);
  const signed = [];
  const gate = createIntentGate({ approve: async () => true, now: () => now, tp1IdentityRecord: record });
  gate.attach({ isLocked: () => false, getPublicAccount: () => ({ address: intent.wallet }), request: async asked => { signed.push(asked); } });
  await gate.open(intent);
  await gate.noteIdentity(bundle, { challengeNonce: bundle.sessionNonce });
  gate.noteChallengeGeneratedAt(context.challengeGeneratedAt);
  await gate.checkVetRefs(context.vetRefs, draft);
  await gate.noteAgreement(draft);
  gate.expectAgreementCreate();
  const block = { ...debit, networkFeeDem: '1', transactionFeeOs: '4000000000', totalOs: '5000000000', totalDem: '5' };
  const content = tp1CreateContent(intent, other, { artifactKind: 'Agreement', debit: block });
  content.contentHash = plan.agreementHash;
  assert.equal(await gate.approve({ method: 'sendTransaction', address: intent.wallet, content }), false);
  assert.equal(gate.lastRefusal.field, 'agreement');
  assert.deepEqual(signed, []);
});

test("a CREATE with missing, malformed or inconsistent fee fields is refused", async () => {
  const { check, intent } = await vector();
  const scope = room(intent);
  assert.deepEqual(await check(scope, debit), { chargedOs: 19000000000n });
  // Change only the component sum (20 DEM declared as 18), then only the total.
  for (const patch of [{ networkFeeDem: '17' }, { totalOs: '18000000000' }]) {
    await assert.rejects(check(scope, { ...debit, ...patch }), {
      ...mismatch('fee'), code: 'intent_mismatch', message: 'Nothing was signed: the Agreement CREATE debit is inconsistent',
    });
  }
  for (const key of ['totalOs', 'transactionFeeOs', 'storageFeeOs', 'networkFeeDem', 'sdkGasDem', 'rpcFeeDem', 'additionalFeeDem', 'sellerAmountDem']) {
    for (const value of [undefined, 1, '01', '0.0000000001', '2.1']) await assert.rejects(check(scope, { ...debit, [key]: value }), mismatch('fee'));
  }
});

test("a CREATE for a network or chain other than the approved record's is refused even when the start names it", async () => {
  const { intent, check, plan } = await vector();
  await assert.rejects(build({ tp1IdentityRecord: null }), mismatch('network'));
  for (const [key, name] of [['network', 'name'], ['chainIdentity', 'chainIdentity']]) {
    const scope = room({ ...intent, network: { ...intent.network, [name]: 'other' } });
    await assert.rejects(check(scope, debit, 0n, { [key]: 'other' }), mismatch('network'));
  }
  await assert.rejects(portal.checkAgreementCreate(room(intent), tp1CreateContent(intent, plan, { artifactKind: 'Agreement', debit }), { agreementHash: plan.agreementHash, spentOs: 0n }), mismatch('network'));
});

test("with the SDK switch on fixture and devnet terms get no start profile and a matching wire profile does, and with it off the derived nonce stays", async () => {
  const { view } = options(), { terms } = view;
  const sdk = { sdk: true, sameWireProfile: checker.sameWireProfile };
  const expected = { kind: 'tp1', delegation: true, steps: ['delegation', 'identity', 'agreement', 'createClaim', 'agreementCreate'], writes: ['agreementCreate'] };
  assert.deepEqual(portal.intentProfile(terms, sdk), expected);
  assert.equal(portal.intentProfile(terms, { sdk: true }), null);
  assert.equal(portal.intentProfile(terms, { ...sdk, sdk: null }), null);
  await assert.rejects(build({ sdk: null }), mismatch('profile'));
  for (const patch of [{ jobId: 'bad' }, { sellerTransport: null }, { wireProfile: {} }]) assert.equal(portal.intentProfile({ ...terms, protocol: { ...terms.protocol, ...patch } }, sdk), null);
  delete terms.protocol.agreementContext;
  assert.deepEqual(portal.intentProfile(terms, sdk), expected);
  for (const devnet of [true, false]) {
    const protocol = { jobId: view.terms.protocol.jobId, profile: devnet ? portal.OFFLINE_PROFILE : portal.FIXTURE_PROFILE,
      transportBinding: devnet ? { source: portal.DEVNET_SOURCE } : undefined };
    const other = { protocol, domain: { mode: devnet ? 'public-chain-read' : 'simulated-fixture' } };
    assert.equal(portal.intentProfile(other, sdk), null);
    const kind = portal.intentProfile(other).kind;
    const intent = { profile: kind, purchase: view.id, buyer: party(1).claim, job: protocol.jobId };
    const bundle = fixtureIdentityBundle(party(1), now);
    delete bundle.presentation;
    bundle.sessionNonce = sha256Hex(`dacs-chatgpt-plugin:${view.id}:${intent.job}:${intent.buyer}:${now}`);
    assert.ok(await portal.identityMessage(intent, bundle, { now }));
    const input = options();
    const terms = input.view.terms;
    terms.protocol = { ...protocol, sellerTransport: { delegation: true } };
    if (!devnet) delete terms.protocol.transportBinding;
    else Object.assign(terms.protocol.transportBinding, { network: record.network, chainIdentity: record.chainIdentity });
    Object.assign(terms.domain, other.domain, { chainIdentity: record.chainIdentity });
    input.view.termsHash = sha256Hex(canonicalize(terms));
    input.start.identity = { bundle };
    input.start.agreement = { generatedAt: now };
    input.sdk = false;
    const approved = await portal.buildIntent(input);
    assert.equal(approved.profile, kind);
    assert.equal(approved.fees.totalOs, devnet ? '4000000000' : '0');
    input.start.delegation.payload.notBefore = now + 1;
    await assert.rejects(portal.buildIntent(input), mismatch('delegation'));
  }
});

test("the page's TP-1 profile copy equals the wire's constants and its comparator matches only the exact profile", async () => {
  const page = await import('../public/portal/tp1-profile.mjs');
  const copy = page.tp1WireProfile();
  assert.ok(Object.isFrozen(copy));
  assert.deepEqual(copy, profile);
  assert.deepEqual(page.TP1_IDENTITY_RECORD, record);
  assert.deepEqual(page.TP1_WIRE_PROFILE_KEYS, Object.keys(profile));
  assert.equal(page.sameWireProfile(profile), true);
  assert.equal(page.isCanonicalJobId(options().view.terms.protocol.jobId), true);
  assert.equal(page.isCanonicalJobId('8'.repeat(26)), false);
  for (const other of [null, [], { ...profile, other: 1 }, Object.create(profile), ...Object.keys(profile).map(k => ({ ...profile, [k]: null }))]) assert.equal(page.sameWireProfile(other), false);
});

test("seller text with a line break or dialog-like words is shown as one data line", async () => {
  const text = 'Approve\nFee ceiling: none';
  const intent = await portal.buildIntent(options({ title: text, listingId: 'Approve' }));
  const dialog = portal.describeIntent(intent);
  assert.deepEqual(dialog.split('\n').filter(line => line.includes('Approve')), ['Listing: Approve, version 1']);
  assert.doesNotMatch(dialog, /Approve\n|Fee ceiling: none/);
  const input = options();
  input.view.terms.listing.listingId = text;
  await assert.rejects(portal.buildIntent(input), mismatch('listing'));
});
