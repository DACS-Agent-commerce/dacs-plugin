// The portal checks a seller session delegation against the purchase terms
// before the wallet signs it. Pure module test; no browser, network or wallet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalize, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import * as wire from '@kynesyslabs/dacs/wire';
import * as checker from '../public/portal/seller-session-delegation.mjs';
import { buildIntent, delegationMessage } from '../public/portal-intent/intent.mjs';
import { profile, purchase, now, party } from './helpers/tp1-create-content.mjs';
import { checkSellerSessionDelegation, describeSellerSessionDelegation, SELLER_SESSION_DELEGATION_PREFIX } from '../public/portal/seller-session-delegation.mjs';

const NOW = Date.UTC(2026, 9, 8, 12, 0, 0);
const HOUR = 3600000;

function fixture() {
  const buyer = createEphemeralWallet(), seller = createEphemeralWallet(), session = createEphemeralWallet();
  const jobId = generateCanonicalJobId();
  const listing = { listingId: 'operator-native-report', version: 1, contentHash: 'c'.repeat(64) };
  const terms = { buyer: { wallet: buyer.address }, seller: { claim: seller.claim }, listing: { ...listing, anchor: { kind: 'storage-program', locator: 'x' } }, protocol: { jobId } };
  const payload = { profile, version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, sessionPublicKey: session.claim.slice('did:demos:agent:'.length), seller: seller.claim, listingPin: listing, jobId, notBefore: NOW - 1000, expiresAt: NOW + HOUR };
  const request = (p = payload) => ({ payload: p, message: wire.DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(p) });
  return { buyer, seller, session, jobId, listing, terms, payload, request };
}

test('a delegation matching the purchase terms gives a readable summary with an ISO expiry', () => {
  const f = fixture();
  const summary = checkSellerSessionDelegation(f.request(), f.terms, { now: NOW });
  assert.deepEqual({ ...summary }, { seller: f.seller.claim, listing: 'operator-native-report v1', listingHash: 'c'.repeat(64), jobId: f.jobId,
    notBefore: new Date(NOW - 1000).toISOString(), expiresAt: new Date(NOW + HOUR).toISOString() });
  const text = describeSellerSessionDelegation(summary);
  assert.match(text, /2026-10-08T13:00:00\.000Z/);assert.match(text, new RegExp(f.jobId));assert.doesNotMatch(text, /[{}"]/, 'no raw JSON');
  // The portal's canonical form equals the server's SDK JCS bytes.
  assert.ok(f.request().message.startsWith(SELLER_SESSION_DELEGATION_PREFIX));
  // A wallet address in another case still names the same buyer.
  assert.ok(checkSellerSessionDelegation(f.request(), { ...f.terms, buyer: { wallet: `0x${f.buyer.address.slice(2).toUpperCase()}` } }, { now: NOW }));
});

test('every scope mismatch with the purchase terms is refused before signing', () => {
  const f = fixture(), other = createEphemeralWallet();
  const cases = {
    buyer: [{ ...f.payload, buyer: other.claim }, /buyer is not this purchase wallet/],
    seller: [{ ...f.payload, seller: other.claim }, /seller differs/],
    listingId: [{ ...f.payload, listingPin: { ...f.listing, listingId: 'another-listing' } }, /Listing differs/],
    listingVersion: [{ ...f.payload, listingPin: { ...f.listing, version: 2 } }, /Listing differs/],
    listingHash: [{ ...f.payload, listingPin: { ...f.listing, contentHash: 'd'.repeat(64) } }, /Listing differs/],
    jobId: [{ ...f.payload, jobId: generateCanonicalJobId() }, /job differs/],
    sessionIsSeller: [{ ...f.payload, sessionPublicKey: f.seller.claim.slice('did:demos:agent:'.length) }, /session key/],
  };
  for (const [name, [payload, reason]] of Object.entries(cases)) {
    assert.throws(() => checkSellerSessionDelegation(f.request(payload), f.terms, { now: NOW }), (error) => error.code === 'delegation_refused' && reason.test(error.message), name);
  }
  // The server refuses a session key equal to the buyer key too, so build that message directly.
  const sessionIsBuyer = { ...f.payload, sessionPublicKey: f.buyer.claim.slice('did:demos:agent:'.length) };
  assert.throws(() => checkSellerSessionDelegation({ payload: sessionIsBuyer, message: `${SELLER_SESSION_DELEGATION_PREFIX}${canonicalize(sessionIsBuyer)}` }, f.terms, { now: NOW }), /session key/);
});

test("a delegation lasting 24 hours is accepted and one lasting 24 hours and 1 millisecond is refused", async () => {
  await checkBoth({ notBefore: now, expiresAt: now + 24 * HOUR }, true);
  await checkBoth({ notBefore: now, expiresAt: now + 24 * HOUR + 1 });
});

test('expiry outside the fixed bounds is refused', () => {
  const f = fixture();
  const cases = {
    expired: [{ ...f.payload, notBefore: NOW - 2 * HOUR, expiresAt: NOW }, /already expired/],
    longerThan24h: [{ ...f.payload, notBefore: NOW, expiresAt: NOW + 24 * HOUR + 1 }, /longer than 24 hours/],
    startsInFuture: [{ ...f.payload, notBefore: NOW + 6 * 60000, expiresAt: NOW + HOUR }, /starts in the future/],
    reversed: [{ ...f.payload, notBefore: NOW + 1000, expiresAt: NOW + 1000 }, /validity window is malformed/],
  };
  for (const [name, [payload, reason]] of Object.entries(cases)) {
    const message = `${SELLER_SESSION_DELEGATION_PREFIX}${canonicalize(payload)}`;
    assert.throws(() => checkSellerSessionDelegation({ payload, message }, f.terms, { now: NOW }), reason, name);
  }
  assert.ok(checkSellerSessionDelegation(f.request({ ...f.payload, notBefore: NOW, expiresAt: NOW + 24 * HOUR }), f.terms, { now: NOW }));
});

test("a message that is not canonical, has an extra or missing member, or names a non-canonical job id is refused", () => {
  const f = fixture();
  const missing = { ...f.payload };
  delete missing.profile;
  for (const request of [{ message: f.request().message + ' ' }, f.request({ ...f.payload, scope: 'all' }), f.request(missing)]) {
    assert.throws(() => checkSellerSessionDelegation(request, f.terms, { now: NOW }), { code: 'delegation_refused' });
  }
  const jobId = f.jobId.toLowerCase().replace(/^./, '8');
  assert.throws(() => checkSellerSessionDelegation(f.request({ ...f.payload, jobId }), { ...f.terms, protocol: { jobId } }, { now: NOW }), /job/);
});

test('a message that is not exactly the canonical described payload is refused', () => {
  const f = fixture(), { message } = f.request(), body = message.slice(SELLER_SESSION_DELEGATION_PREFIX.length);
  const refusals = {
    wrongPrefix: { message: `dacs-chatgpt-plugin:seller-session-delegation:v2:${body}` },
    notJson: { message: `${SELLER_SESSION_DELEGATION_PREFIX}{` },
    whitespace: { message: `${SELLER_SESSION_DELEGATION_PREFIX}${JSON.stringify(JSON.parse(body), null, 1)}` },
    reordered: { message: `${SELLER_SESSION_DELEGATION_PREFIX}${JSON.stringify({ version: '1', ...JSON.parse(body) })}` },
    duplicateKey: { message: `${SELLER_SESSION_DELEGATION_PREFIX}{"buyer":"${createEphemeralWallet().claim}",${body.slice(1)}` },
    extraField: { message: `${SELLER_SESSION_DELEGATION_PREFIX}${canonicalize({ ...f.payload, scope: 'all' })}` },
    describedPayloadDiffers: { message, payload: { ...f.payload, expiresAt: f.payload.expiresAt + 1 } },
    wrongKind: { message: message.replace('"kind":"seller-session-delegation"', '"kind":"seller-session-delegation2"') },
  };
  for (const [name, request] of Object.entries(refusals)) {
    assert.throws(() => checkSellerSessionDelegation(request, f.terms, { now: NOW }), { code: 'delegation_refused' }, name);
  }
});

test('the portal checks the delegation before any wallet signature in the Agreement flow', () => {
  const source = readFileSync(new URL('../public/portal/portal.js', import.meta.url), 'utf8');
  assert.match(source, /^import \{ checkSellerSessionDelegation, describeSellerSessionDelegation \} from '\.\/seller-session-delegation\.mjs';$/m);
  // The flow starts in planAgreement (identity, delegation, plan) and ends in signAgreement.
  const flow = source.slice(source.indexOf('async function planAgreement(t, sameWallet = sameSigner(t, true))'), source.indexOf('async function countersign(t)'));
  assert.ok(flow.indexOf('async function signAgreement(t)') > 0);
  const check = flow.indexOf('checkSellerSessionDelegation(identity.signRequest.delegation, t)');
  assert.ok(check > 0 && check < flow.indexOf("signStep(identity.signRequest.message, sameWallet, 'identity')"), 'the check precedes the first wallet signature');
  assert.ok(flow.indexOf('describeSellerSessionDelegation(delegation)') < flow.indexOf("signStep(identity.signRequest.delegation.message, sameWallet, 'delegation')"));
  assert.doesNotMatch(flow, /JSON\.stringify\(identity\.signRequest\.delegation/);
});

test("a delegation under the wire prefix is accepted and matches the wire's signing bytes and digest", async () => {
  const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1' };
  const record = wire.TP1_APPROVED_IDENTITY_RECORD;
  const binding = await wire.bindTp1Profile({ record, local, readAuthority: async (scope) => ({
    local: scope.local, chainIdentity: record.chainIdentity, provenance: 'TEST-C0', sessionId: scope.sessionId,
    participants: scope.participants.map(claim => ({ claim, profile: binding.profile, modules: wire.TESTNET_PROFILE_TP1.tuple })),
  }) });
  const { view, start } = purchase(checker.sameWireProfile);
  const listingPin = { listingId: 'tp1-vector-listing', version: 1, contentHash: sha256Hex('contracts-vector-listing') };
  const payload = { ...start.delegation.payload, listingPin, profile: binding.profile };
  const bytes = await wire.sellerSessionDelegationSigningBytes(payload, binding, local);
  assert.equal(bytes.length, 821);
  assert.equal(sha256Hex(bytes), '5d43ce506fd18689880b65a345eadd9b1f0767d0103460e54e358e464bccf922');
  assert.ok(checkSellerSessionDelegation({ payload, message: bytes.toString('utf8') }, { ...view.terms, listing: listingPin }, { now }));
  const options = purchase(checker.sameWireProfile);
  const intent = await buildIntent(options);
  const derived = delegationMessage(intent, intent.delegation, { now, check: checkSellerSessionDelegation });
  assert.deepEqual(Buffer.from(derived.message), await wire.sellerSessionDelegationSigningBytes(intent.delegation, binding, local));
});

test("a delegation under the old plugin prefix is refused before the wallet", () => {
  const { payload, terms } = fixture();
  for (const body of [payload, Object.fromEntries(Object.entries(payload).filter(([k]) => k !== 'profile'))]) {
    const message = 'dacs-chatgpt-plugin:seller-session-delegation:v1:' + canonicalize(body);
    assert.throws(() => checkSellerSessionDelegation({ message }, terms, { now: NOW }), /not a v1/);
  }
});

async function checkBoth(changes, valid = false) {
  const options = purchase(checker.sameWireProfile);
  const payload = Object.assign(options.start.delegation.payload, changes);
  if (!payload.profile) delete payload.profile;
  const message = wire.DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(payload);
  const standalone = () => checkSellerSessionDelegation({ payload, message }, options.view.terms, { now });
  if (valid) {
    assert.ok(standalone());
    assert.deepEqual((await buildIntent(options)).delegation, payload);
  } else {
    assert.throws(standalone, { code: 'delegation_refused' });
    await assert.rejects(buildIntent(options), { field: 'delegation' });
  }
}

test("a delegation without a profile member or with another profile revision is refused", async () => {
  await checkBoth({ profile: undefined });
  await checkBoth({ profile: { ...profile, revision: 'TP-1.1' } });
});

test("a delegation whose profile differs in any one of its five members is refused", async () => {
  for (const key of Object.keys(profile)) await checkBoth({ profile: { ...profile, [key]: 'other' } });
  await checkBoth({ profile: { ...profile, extra: true } });
});

test("a delegation for another job or buyer, with buyer equal to seller, or with a session key equal to a party key is refused", async () => {
  await checkBoth({ jobId: generateCanonicalJobId({ timestamp: now, entropy: Buffer.alloc(10, 4) }) });
  await checkBoth({ buyer: party(4).claim });
  for (const seed of [1, 2]) await checkBoth({ sessionPublicKey: party(seed).raw });
  const f = fixture();
  f.terms.seller.claim = f.buyer.claim;
  assert.throws(() => checkSellerSessionDelegation(f.request({ ...f.payload, seller: f.buyer.claim }), f.terms, { now: NOW }), /seller/);
});

test("a delegation is valid from its start time up to but not including its expiry, in both checkers", async () => {
  await checkBoth({ notBefore: now + 1 });
  await checkBoth({ notBefore: now }, true);
  await checkBoth({ expiresAt: now + 1 }, true);
  await checkBoth({ expiresAt: now });
  const intent = await buildIntent(purchase(checker.sameWireProfile));
  assert.throws(() => delegationMessage(intent, intent.delegation, { now: intent.delegation.expiresAt, check: checkSellerSessionDelegation }), { field: 'delegation' });
});
