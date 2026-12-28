// A seller that answers the installed client's session commands with the public functions of the core and wire packages and
// its own test keys. It checks every command as a seller does, and signs only what it checked. A command that fails a check
// gets no answer. It never decides for the client: the client authenticates each answer and each chain record itself.
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { canonicalize, compositeVerificationAddress, contentHash, createFixedPriceAgreementSigningPlan, createInMemoryFencedSessionStore, deriveFixedPriceAgreement,
  finalityCommitmentAddress, fixedPriceAgreementLogicalAddress, fixedPriceAgreementSignedBytes, identityBundleHash, logicalToStorageProgramName,
  respondToFixedPriceAgreementProposalDurable, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, signSellerSessionDelegation, signWireResponse,
  verifySellerSessionDelegation, wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';
import { createDevnetNativeCommitmentCapability, DEVNET_NATIVE_COMMITMENT_MARKER } from '@kynesyslabs/dacs-client';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { fixtureIdentityBundle, fixtureListing } from '../fixtures/listings.mjs';
import { signingNode } from './create-evidence-world.mjs';
import { SELLER_ENDPOINT } from './seller-connection.mjs';
import { HOUR } from './relay-world.mjs';

const RAIL = { railId: 'demos-native:DEM', railVersion: 1 }, PAYMENT_PHASE = 2, OS_PER_DEM = 1_000_000_000n;
/** The most canonical bytes a Listing may have. */
const LISTING_LIMIT = 16 * 1024;
const COMMAND_NAMES = ['body', 'bodyHash', 'capability', 'delegation', 'requestId', 'scope'];
/** The buyer's own limits for a payable purchase, in OS: the most it pays in fees for each write, and its mandate cap. */
export const BUYER_LIMITS = { receiptFeeCeilings: { payFeeCeilingOs: '1000000000', anchorFeeCeilingOs: '1000000000' }, buyerMandateCapOs: '10000000000' };

const publicKeyOf = claim => createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(claim.split(':').at(-1), 'hex').toString('base64url') } });
const verifies = (claim, bytes, signature) => verify(null, Buffer.from(bytes), publicKeyOf(claim), signature);
const pinOf = listing => ({ listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) });
const canonicalBytes = value => Buffer.byteLength(canonicalize(value));
const digest = value => sha256Hex(canonicalize(value));
// JSON escapes a quote, so each one costs two bytes, and more again in every string that holds the JSON.
const quotes = room => '"'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);

/** What each side derives the Agreement from. The seller calls this with its own Listing, not with the buyer's proposal. With `signedVet` the Vet references name the seller as their signer. */
export function agreementInput({ listing, buyerBundle, jobId, generatedAt, vetNote = '', signedVet = false }) {
  const { identity } = listing.seller;
  const vetRecordRef = claim => ({ anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, claim) + vetNote }, contentHash: sha256Hex('TEST-no-vet-record'), ...(signedVet ? { signer: identity.presentedBy } : {}) });
  return { jobId, verifiedListing: { disposition: 'verified', listing, pin: pinOf(listing) }, selectedRail: RAIL, generatedAt,
    buyer: { identityBundle: buyerBundle, vetRecordRef: vetRecordRef(buyerBundle.presentedBy) },
    seller: { identityBundle: identity, vetRecordRef: vetRecordRef(identity.presentedBy) },
    payoutBindings: [{ railId: RAIL.railId, phaseIndex: PAYMENT_PHASE, payeeAddress: '0x' + identity.presentedBy.split(':').at(-1) }] };
}

function assertPresented(bundle) {
  const { signature } = bundle.presentation.signatures.find(({ ref }) => ref === bundle.presentedBy);
  assert.ok(verifies(bundle.presentedBy, signedBytes('dacs-bundle-presentation:v1:', identityBundleHash(bundle)), Buffer.from(signature, 'base64url')));
}

/**
 * Creates a seller with one Listing. `held` is the buyer's held transport, whose network and wire profile both sides use, and
 * `node` the storage node that holds the buyer's Agreement and gets the seller's commitment. `agreementBytes` is the size of each
 * signed Agreement, by default the size its terms need. `price` is the Listing's price in DEM, by default the fixture's, and
 * `limits` the buyer's limits its receipt reserves. `answer` serves `serveSeller`, `inputFor` returns what an Agreement is
 * derived from, and `openSession` returns what a purchase saves when its buyer opens a session with this seller. `signedVet` is as
 * for `agreementInput`.
 */
export function createAnsweringSeller({ held, clock, node, agreementBytes, price, limits = BUYER_LIMITS, signedVet = false }) {
  const wallet = createEphemeralWallet(), { claim } = wallet, { binding, currentLocal } = held.admission, now = clock.now();
  const { schemaUrl, vetNote } = agreementBytes ? agreementPadding(wallet, now, agreementBytes) : {};
  const listing = fixtureListing(wallet, { now, publicEndpoint: SELLER_ENDPOINT, schemaUrl, ...(price ? { price } : {}) }), listingPin = pinOf(listing);
  const inputFor = (buyerBundle, jobId, generatedAt) => agreementInput({ listing, buyerBundle, jobId, generatedAt, vetNote, signedVet });
  const sessions = new Map(), commands = [];
  let refusedJob;
  function refuseProposalFor(jobId) { refusedJob = jobId; }

  async function openSession({ buyer, jobId }) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519'), notBefore = clock.now(), expiresAt = notBefore + 2 * HOUR;
    const sessionPublicKey = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    const scope = { jobId, buyer: buyer.claim, seller: claim, listingPin, contextScopeHash: sha256Hex('TEST-context-' + jobId), agreementHash: null, expiresAt };
    const delegation = await signSellerSessionDelegation({ version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, sessionPublicKey, seller: claim, listingPin,
      jobId, notBefore, expiresAt, profile: binding.profile }, { claim: buyer.claim, sign: bytes => buyer.signBytes(bytes) }, binding, currentLocal());
    const capability = { token: randomBytes(32).toString('base64url'), scope, generation: 1, expiresAt };
    sessions.set(capability.token, { scope, generation: capability.generation, privateKey, agreementHash: null, proposal: null, contribution: null, commitment: null });
    return { sessionBegin: { scope }, sessionCommandCapability: capability, sessionDelegation: delegation };
  }

  async function checkedCommand({ method, path, headers, body }) {
    assert.deepEqual([method, path, headers['content-type']], ['POST', DACS_SELLER_SESSION_PATHS.commands, 'application/json']);
    const command = JSON.parse(body), { bodyHash, ...unhashed } = command, { delegation, scope } = command;
    assert.equal(canonicalize(command), body.toString());
    assert.deepEqual(Object.keys(command).sort(), COMMAND_NAMES);
    assert.equal(sha256Hex(canonicalize(unhashed)), bodyHash);
    const session = sessions.get(command.capability), { route, jobId } = command.body;
    assert.ok([null, session.agreementHash].includes(scope.agreementHash));
    assert.deepEqual(scope, { ...session.scope, route, agreementHash: scope.agreementHash });
    assert.equal(jobId, session.scope.jobId);
    await verifySellerSessionDelegation(Buffer.from(canonicalize(delegation)), { binding, local: currentLocal(), buyer: scope.buyer, seller: claim, listingPin, jobId, time: clock.now() });
    return { command, session };
  }

  async function propose(session, { proposal, transportIdentity, buyerIdentityBundle }) {
    const { jobId, buyer } = session.scope;
    assert.deepEqual([transportIdentity.jobId, transportIdentity.buyer, buyerIdentityBundle.presentedBy], [jobId, buyer, buyer]);
    assertPresented(buyerIdentityBundle);
    if (jobId === refusedJob) return { disposition: 'rejected', reason: 'seller declined this proposal' };
    let published = null;
    const progress = await respondToFixedPriceAgreementProposalDurable({ proposal, transportIdentity, seller: { party: claim, algorithm: 'ed25519', sign: bytes => wallet.signBytes(bytes) } }, {
      store: createInMemoryFencedSessionStore(), workerId: 'TEST-seller', leaseTtlMs: 60_000,
      resolveAuthenticatedAgreementContext: ({ candidateDraft: { generatedAt } }) => Math.abs(generatedAt - clock.now()) > HOUR
        ? { disposition: 'rejected', reason: 'the proposal is not recent' }
        : { disposition: 'present', value: inputFor(buyerIdentityBundle, jobId, generatedAt) },
      verifyContribution: ({ party, value, signedBytes: bytes }) => (verifies(party, bytes, Buffer.from(value, 'base64url')) ? 'valid' : 'invalid'),
      reconcileSellerSignature: () => ({ disposition: 'absent', reason: 'not signed yet' }),
      transport: {
        publishSellerContribution(contribution) { published = structuredClone(contribution); return { disposition: 'submitted' }; },
        reconcileSellerContributionPublication: () => (published ? { disposition: 'present', value: published } : { disposition: 'absent', reason: 'not published' }),
      },
    });
    assert.equal(progress.disposition, 'complete', JSON.stringify(progress));
    Object.assign(session, { proposal, contribution: progress.result.sellerContribution, agreementHash: transportIdentity.agreementHash });
    return { disposition: 'complete', contribution: session.contribution };
  }

  // The seller commits only to the finalized Agreement that the buyer's wallet wrote and the node holds.
  async function commit(session, { jobId, signedProjectionText }) {
    const anchored = JSON.parse(signedProjectionText), { content, hash, signature } = anchored, { data, metadata } = content.data[1];
    assert.equal(sha256Hex(JSON.stringify(content)), hash);
    assert.ok(verifies(session.scope.buyer, hash, Buffer.from(signature.data.slice(2), 'hex')));
    assert.ok(node.holds(anchored), 'the node does not hold the Agreement');
    assert.deepEqual([contentHash(data), metadata.logicalAddress], [session.agreementHash, fixedPriceAgreementLogicalAddress(jobId)]);
    session.commitment ??= await writeCommitment(data);
    const { amount } = data.terms.price, reservedMaximumOs = Object.values(limits.receiptFeeCeilings).reduce((sum, value) => sum + BigInt(value), osOf(amount));
    return { status: 'committed', sellerReceipt: { agreementHash: session.agreementHash, reservedMaximumOs: String(reservedMaximumOs) },
      publicSignedCreates: { [finalityCommitmentAddress(jobId)]: JSON.stringify(session.commitment) } };
  }

  async function writeCommitment(agreement) {
    const { jobId } = agreement, logicalAddress = finalityCommitmentAddress(jobId);
    const draft = { finalityCommitmentVersion: '1', jobId, agreementHash: contentHash(agreement), listingRef: agreement.listingRef,
      parties: agreement.parties.map(({ primaryClaim }) => primaryClaim), pattern: 'fixed-price', createdAt: clock.now() };
    const value = wallet.signBytes(signedBytes('dacs-finality-commitment:v1:', contentHash(draft))).toString('base64url');
    const record = { ...draft, signature: { algorithm: 'ed25519', signer: claim, value } };
    const { transport } = held, { network, chainIdentity } = transport.pins, { address } = wallet, nonce = node.nonceOf(address) + 1;
    const programName = logicalToStorageProgramName(logicalAddress), storageAddress = 'stor-' + sha256Hex(`${address}:${programName}:${nonce}:`).slice(0, 40);
    const metadata = { logicalAddress, contentHash: contentHash(record), envelopeHash: sha256Hex(canonicalize(record)), artifactKind: 'FinalityCommitmentRecord', networkBinding: transport.transportBinding };
    const signed = await new (signingNode(wallet, nonce, 7))().sign({ content: { type: 'storageProgram', from: address, to: storageAddress, amount: 0, nonce, timestamp: clock.now(), network, chainIdentity,
      data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', storageAddress, programName, encoding: 'json', data: record, metadata, acl: { mode: 'public' }, salt: '', storageLocation: 'onchain' }] } });
    node.include(signed);
    return signed;
  }

  const routes = {
    [DACS_SELLER_HTTP_PATHS.state]: ({ proposal, contribution }, { transportIdentity }) =>
      (proposal?.proposalHash === transportIdentity.proposalHash ? { proposal, contribution } : { proposal: null, contribution: null }),
    [DACS_SELLER_HTTP_PATHS.proposals]: propose,
    [DACS_SELLER_HTTP_PATHS.commitments]: commit,
  };

  async function answer(httpRequest) {
    const { command, session } = await checkedCommand(httpRequest), { route, payload } = command.body;
    const result = { answer: await routes[route](session, payload) };
    commands.push(route);
    const { jobId, buyer, contextScopeHash } = session.scope, wireBodyHash = sha256Hex(canonicalize(payload)), nonce = randomBytes(16).toString('base64url');
    const expiresAt = clock.now() + DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs, signedHash = payload.transportIdentity?.agreementHash ?? session.agreementHash;
    const wire = { version: '1', kind: 'request', method: 'POST', path: route, bodyHash: wireBodyHash, jobId, buyer, seller: claim, listingPin, agreementHash: signedHash, nonce, expiresAt, profile: binding.profile };
    const envelope = { payload: wire, signature: sign(null, wireEnvelopeSigningBytes(wire), session.privateKey).toString('base64url'), delegation: command.delegation };
    const request = { requestId: command.requestId, method: 'POST', path: route, route, bodyHash: command.bodyHash, wireBodyHash, jobId, buyer, seller: claim, listingPin, contextScopeHash,
      agreementHash: session.agreementHash, nonce, expiresAt, generation: session.generation };
    const body = canonicalize({ request, result });
    const peer = await signWireResponse(wire, 200, body, { signer: { claim, sign: bytes => wallet.signBytes(bytes) }, binding, local: currentLocal(), purchaseProfile: binding.profile, now: clock.now() });
    return { status: 200, body, headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: peer, 'x-dacs-derived-request': Buffer.from(canonicalize({ envelope, request })).toString('base64url') } };
  }

  return { wallet, listing, listingPin, inputFor, answer, openSession, commands, refuseProposalFor };
}

// The text that makes a signed Agreement with `wallet` as its seller exactly `size` canonical bytes long. The Listing's schema URL
// takes as much as a Listing may hold, and the vet references of the two parties take the rest.
function agreementPadding(wallet, now, size) {
  const base = 'https://schema.invalid/', listingWith = schemaUrl => fixtureListing(wallet, { now, publicEndpoint: SELLER_ENDPOINT, schemaUrl });
  const schemaUrl = base + quotes(LISTING_LIMIT - canonicalBytes(listingWith(base))), buyer = createEphemeralWallet();
  const draft = deriveFixedPriceAgreement(agreementInput({ listing: listingWith(schemaUrl), buyerBundle: fixtureIdentityBundle(buyer, now), jobId: '1'.repeat(26), generatedAt: now }));
  const signatures = [buyer, wallet].map(({ claim }) => ({ party: claim, algorithm: 'ed25519', value: 'x'.repeat(86) }));
  const room = size - canonicalBytes({ ...draft, signatures });
  assert.equal(room % 2, 0);
  return { schemaUrl, vetNote: quotes(room / 2) };
}

const osOf = amount => { const [whole, part = ''] = amount.split('.'); return BigInt(whole) * OS_PER_DEM + BigInt(part.padEnd(9, '0')); };

/**
 * The client's own parts for a purchase that becomes payable: the seller's commitment on chain and native payment. `dacsProtocol`
 * and `options` go to `createProtocolPurchases`; `terms` are the protocol terms that name them. `limits` are the buyer's limits.
 */
export function payableParts(held, limits = BUYER_LIMITS) {
  const nativeSellerCommitment = createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-seller-commitment' });
  return { dacsProtocol: { nativeSellerCommitment, nativeAgreementPayment: held.transport }, options: { ...limits, buyerAccess: { assertWallet() {} } },
    terms: { sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER, sellerAgreementProjection: nativeSellerCommitment.publicProjection,
      nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment' } };
}

/**
 * Stores a purchase of `wallet` that has opened a session with `seller` and planned its Agreement, through the app's operation
 * store. `endpoint` is the seller endpoint its terms pin, and `protocolTerms` adds protocol terms. The wallet handoff ends after
 * one hour, before the purchase and its seller session. Returns the purchase id, its handoff token and the message the buyer signs.
 */
export async function seedDelegatedPurchase({ db, ops, clock }, held, seller, { wallet, jobId, sellerTransport, accountId = 'acct-relay', endpoint = SELLER_ENDPOINT, protocolTerms = {} }) {
  const { listing, listingPin } = seller, now = clock.now(), buyerBundle = fixtureIdentityBundle(wallet, now), { transport } = held, at = new Date(now).toISOString();
  db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, at);
  db.prepare("INSERT OR IGNORE INTO wallets VALUES (?, ?, 'ed25519', ?, ?)").run(wallet.address, accountId, at, 'linked-' + wallet.address);
  const draft = deriveFixedPriceAgreement(seller.inputFor(buyerBundle, jobId, now)), plan = createFixedPriceAgreementSigningPlan(draft);
  const agreementMessage = Buffer.from(fixedPriceAgreementSignedBytes(plan)).toString(), { amount, currency } = draft.terms.price, { network, chainIdentity } = transport.pins;
  const approvalExpiresAt = new Date(now + 2 * HOUR).toISOString();
  const terms = { approvalExpiresAt, buyer: { accountId, wallet: wallet.address }, seller: { claim: seller.wallet.claim, payee: seller.wallet.address }, listing: listingPin, rail: RAIL.railId,
    price: { amount, currency, amountOs: String(osOf(amount)) }, network, domain: { network, rail: RAIL.railId, mode: 'public-chain-read', chainIdentity },
    protocol: { jobId, profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', sellerAgent: new URL(endpoint).origin, sellerTransport: sellerTransport.declaration,
      transportBinding: transport.transportBinding, ...protocolTerms } };
  const protocol = { stage: 'agreement-signing', revision: 1, listing, buyerBundle, ...await seller.openSession({ buyer: wallet, jobId }),
    planned: { draft, plan, agreementMessage, anchorAddress: fixedPriceAgreementLogicalAddress(jobId), anchorMessage: null } };
  const { operation: { id }, handoffToken: token } = ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: jobId, request: { jobId }, status: 'agreement_pending', terms, termsHash: contentHash(terms),
    expiresAt: approvalExpiresAt, state: { protocol } });
  // The client saves this approval when the session begins and the wallet signs the delegation, and checks it before each seller request.
  const { sessionBegin, sessionDelegation } = protocol, deadline = now + 2 * HOUR;
  sessionBegin.approvalSnapshot = { purchaseId: id, buyer: wallet.claim, bindingDigest: digest(held.admission.binding), signedRev: digest(sessionDelegation),
    originalDeadline: deadline, currentDeadline: deadline, expiresAt: sessionBegin.scope.expiresAt, approved: null };
  db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ?, state = ? WHERE id = ?').run(new Date(now + HOUR).toISOString(), jobId, JSON.stringify({ protocol }), id);
  return { id, token, agreementMessage, read: () => ops.get(accountId, id), history: type => ops.history(id).filter(event => event.type === type).map(event => event.data) };
}
