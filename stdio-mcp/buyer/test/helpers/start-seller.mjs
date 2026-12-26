// A seller for tests of a purchase start. It holds the session key, answers the buyer's session and Agreement requests with the public functions
// of the protocol packages, and signs every answer. The installed client checks each answer itself; nothing here decides for it.
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import { canonicalize, compositeVerificationAddress, contentHash, createInMemoryFencedSessionStore, fixedPriceAgreementLogicalAddress, identityBundleHash, respondToFixedPriceAgreementProposalDurable,
  sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_FORMAT, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_HTTP_V1, DACS_SELLER_SESSION_PATHS, signDiscoveryDocument, signWireResponse,
  TP1_CAPABILITIES, verifySellerSessionDelegation, wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';
import { supportedListing } from './listing-verifier.mjs';

const JSON_TYPE = { 'content-type': 'application/json' }, PAYMENT_PHASE = 2, DISCOVERY = 'GET /.well-known/dacs-seller.json';
/** The most a buyer reserves for the fees of one write, in OS. The seller's receipt names two of them besides the price. */
const WRITE_FEES_OS = 18_000_000_000n;
const hashOf = value => sha256Hex(canonicalize(value));
const publicKeyOf = claim => createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(claim.split(':').at(-1), 'hex').toString('base64url') } });
const verifies = (claim, bytes, signature) => verify(null, Buffer.from(bytes), publicKeyOf(claim), signature);

/** A supported Listing of `party`, with the seller's signatures on its identity and on the whole, valid for a week from `now`. `changes` are signed with it. */
export function signedListing(party, { listingId, origin, now, deadlineSecAfterCommit, changes = {} } = {}) {
  const listing = supportedListing({ listingId, version: 1, seller: party.claim }), signed = (domain, hash) => party.sign(signedBytes(domain, hash)).toString('base64url');
  if (deadlineSecAfterCommit !== undefined) listing.terms.deadlineSecAfterCommit = deadlineSecAfterCommit;
  const identity = { bundleVersion: '1', presentedBy: party.claim, presentedAt: now - 1000, sessionNonce: 'a'.repeat(64), claims: [{ ref: party.claim }] };
  const presentation = { kind: 'per-claim', signatures: [{ ref: party.claim, signature: signed('dacs-bundle-presentation:v1:', hashOf(identity)) }] };
  Object.assign(listing, { seller: { ...listing.seller, identity: { ...identity, presentation }, publicEndpoint: origin }, validity: { notBefore: now - 3_600_000, notAfter: now + 7 * 86_400_000 }, ...changes });
  return { ...listing, signature: { algorithm: 'ed25519', signer: party.claim, value: signed('dacs-listing:v1:', contentHash(listing)) } };
}
const pinOf = listing => ({ listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) });

/**
 * Create the seller. `party` is its key, `listings` a map from listing ID to Listing and `origin` its public endpoint.
 * - routes is what the seller connector of the buyer calls, one function for `METHOD path`.
 * - requests holds every request in order: a session path, or the inner route of a command.
 * - refuse(name, answer) lets the seller refuse the named request, signed, until `refuse(name, null)`. `answer` is `{status, error, message}`.
 * - before(name, fn) runs `fn` before the seller answers the named request.
 * - describe(members) puts these members into the seller's signed description of itself, in place of its own ones. An issue time gives it ten minutes.
 *   A function gets the time of each question and returns the members.
 * - answer(name, fn) lets the seller answer the named command, signed, with what `fn(session, payload)` gives. It has no answer to a payment without it.
 * - committed(jobId, anchored) is called when the seller commits, with the signed CREATE that the buyer sent it.
 * - sessionSecrets(jobId) is what only the two ends of a session know, `capability` and the seller's key `seed`, with the key's `publicKey`.
 */
export function createStartSeller({ party, listings, binding, currentLocal, clock, origin, committed = () => {}, receiptMaximumOs }) {
  const sessions = new Map(), requests = [], refusals = new Map(), hooks = new Map(), own = { claim: party.claim, sign: party.sign };
  let described = {};
  const wire = () => ({ binding, local: currentLocal() });

  /** A session answer with the seller's proof over the request bytes and the answer. */
  function proven(path, sent, requestId, status, value) {
    const body = Buffer.from(canonicalize(value)), issuedAt = clock.now();
    const proof = { version: '1', seller: party.claim, endpoint: origin, path, requestId, requestHash: sha256Hex(sent), status, bodyHash: sha256Hex(body), issuedAt, expiresAt: issuedAt + 30_000 };
    const signature = party.sign(`dacs-session-answer:v1:${canonicalize(proof)}`).toString('base64url');
    return { status, headers: { ...JSON_TYPE, 'x-dacs-session-answer': canonicalize({ ...proof, signature }) }, body };
  }
  const sessionRoute = (name, answer) => async ({ body: sent }) => {
    const path = DACS_SELLER_SESSION_PATHS[name], request = JSON.parse(Buffer.from(sent).toString('utf8')), { scope } = request;
    requests.push(name);
    await hooks.get(name)?.();
    const refusal = refusals.get(name);
    if (refusal) return proven(path, sent, request.requestId, refusal.status, { error: refusal.error, message: refusal.message });
    const { members, ...more } = await answer(request);
    const named = { requestId: request.requestId, method: 'POST', path, route: path, bodyHash: hashOf(request), wireBodyHash: null, jobId: scope.jobId, buyer: scope.buyer, seller: scope.seller,
      listingPin: scope.listingPin, contextScopeHash: scope.contextScopeHash, agreementHash: null, nonce: null, expiresAt: null, generation: null, ...members };
    return proven(path, sent, request.requestId, 200, { ...more, request: named });
  };

  function begin({ scope, challengeScope, buyerProof: { payload, signature } }) {
    assert.ok(verifies(scope.buyer, `dacs-session-begin:v1:${canonicalize(payload)}`, Buffer.from(signature, 'base64url')), 'the buyer signed the begin request');
    assert.deepEqual([payload.scopeHash, hashOf(challengeScope), scope.listingPin], [hashOf(scope), scope.contextScopeHash, pinOf(listings.get(scope.listingPin.listingId))]);
    const { publicKey, privateKey } = generateKeyPairSync('ed25519'), claim = 'did:demos:agent:' + publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    sessions.set(scope.jobId, { scope, challengeScope, claim, privateKey, listing: listings.get(scope.listingPin.listingId), agreementHash: null, proposal: null, contribution: null });
    return { claim, members: { expiresAt: scope.expiresAt } };
  }
  async function bootstrap({ scope, claim, delegation }) {
    const session = sessions.get(scope.jobId);
    assert.equal(claim, session.claim);
    await verifySellerSessionDelegation(Buffer.from(canonicalize(delegation)), { ...wire(), buyer: scope.buyer, seller: party.claim, listingPin: scope.listingPin, jobId: scope.jobId, time: clock.now() });
    Object.assign(session, { sessionNonce: randomBytes(32).toString('hex'), challengeEnd: clock.now() + 600_000 });
    return { sessionNonce: session.sessionNonce, expiresAt: session.challengeEnd, members: { nonce: session.sessionNonce, expiresAt: session.challengeEnd } };
  }
  function identity({ scope, sessionNonce, buyerIdentityBundle }) {
    const session = sessions.get(scope.jobId), { presentedBy, presentation } = buyerIdentityBundle;
    assert.deepEqual([sessionNonce, buyerIdentityBundle.sessionNonce, presentedBy], [session.sessionNonce, session.sessionNonce, scope.buyer]);
    const { signature } = presentation.signatures.find(({ ref }) => ref === presentedBy);
    assert.ok(verifies(presentedBy, signedBytes('dacs-bundle-presentation:v1:', identityBundleHash(buyerIdentityBundle)), Buffer.from(signature, 'base64url')), 'the buyer signed its identity');
    Object.assign(session, { buyerBundle: buyerIdentityBundle, capability: randomBytes(32).toString('base64url'), generation: 1 });
    return { capability: session.capability, scope, generation: 1, expiresAt: scope.expiresAt, members: { nonce: sessionNonce, expiresAt: scope.expiresAt, generation: 1 } };
  }

  const contextScope = ({ challengeScope, buyerBundle }) => ({ ...challengeScope, buyerBundleHash: identityBundleHash(buyerBundle) });
  /** What the Agreement is derived from, out of the seller's own Listing and session. */
  function inputOf(session, generatedAt = session.challengeScope.generatedAt) {
    const { listing, buyerBundle, scope: { jobId }, challengeScope } = session, { identity: sellerBundle } = listing.seller;
    const vetRecordRef = claim => ({ anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, claim) }, contentHash: sha256Hex('TEST-vet-record'), signer: party.claim });
    return { jobId, verifiedListing: { disposition: 'verified', listing, pin: pinOf(listing) }, selectedRail: challengeScope.rail, generatedAt,
      buyer: { identityBundle: buyerBundle, vetRecordRef: vetRecordRef(buyerBundle.presentedBy) }, seller: { identityBundle: sellerBundle, vetRecordRef: vetRecordRef(party.claim) },
      payoutBindings: [{ railId: challengeScope.rail.railId, phaseIndex: PAYMENT_PHASE, payeeAddress: party.address }] };
  }
  async function propose(session, { proposal, transportIdentity }) {
    let published = null;
    const progress = await respondToFixedPriceAgreementProposalDurable({ proposal, transportIdentity, seller: { party: party.claim, algorithm: 'ed25519', sign: party.sign } }, {
      store: createInMemoryFencedSessionStore(), workerId: 'TEST-seller', leaseTtlMs: 60_000,
      resolveAuthenticatedAgreementContext: ({ candidateDraft: { generatedAt } }) => ({ disposition: 'present', value: inputOf(session, generatedAt) }),
      verifyContribution: ({ party: claim, value, signedBytes: bytes }) => verifies(claim, bytes, Buffer.from(value, 'base64url')) ? 'valid' : 'invalid',
      reconcileSellerSignature: () => ({ disposition: 'absent', reason: 'not signed yet' }),
      transport: {
        publishSellerContribution(contribution) { published = structuredClone(contribution); return { disposition: 'submitted' }; },
        reconcileSellerContributionPublication: () => published ? { disposition: 'present', value: published } : { disposition: 'absent', reason: 'not published' },
      },
    });
    assert.equal(progress.disposition, 'complete', JSON.stringify(progress));
    Object.assign(session, { proposal, contribution: progress.result.sellerContribution, agreementHash: transportIdentity.agreementHash });
    return { disposition: 'complete', contribution: session.contribution };
  }
  function commit(session, { jobId, signedProjectionText }) {
    const anchored = JSON.parse(signedProjectionText), { data, metadata } = anchored.content.data[1];
    assert.deepEqual([sha256Hex(JSON.stringify(anchored.content)), contentHash(data), metadata.logicalAddress], [anchored.hash, session.agreementHash, fixedPriceAgreementLogicalAddress(jobId)]);
    committed(jobId, anchored);
    return { status: 'committed', sellerReceipt: { agreementHash: session.agreementHash, reservedMaximumOs: receiptMaximumOs ?? String(BigInt(session.challengeScope.price.amountOs) + 2n * WRITE_FEES_OS) } };
  }
  const { context, contextChallenge, state, proposals, commitments } = DACS_SELLER_HTTP_PATHS;
  const commands = {
    [contextChallenge]: ({ sessionNonce, challengeEnd }) => ({ sessionNonce, expiresAt: challengeEnd }),
    [context]: session => ({ disposition: 'present', value: { scope: contextScope(session), input: inputOf(session) } }),
    [state]: ({ proposal, contribution }, { transportIdentity }) => proposal?.proposalHash === transportIdentity.proposalHash ? { proposal, contribution } : { proposal: null, contribution: null },
    [proposals]: propose, [commitments]: commit,
  };
  /** Answer one command as the seller's own wire request, signed with the session key, and its response, signed by the seller. */
  async function command({ body: sent }) {
    const asked = JSON.parse(Buffer.from(sent).toString('utf8')), { bodyHash, ...unhashed } = asked, { scope, delegation, body: { route, payload } } = asked, session = sessions.get(scope.jobId);
    assert.deepEqual([asked.capability, bodyHash], [session.capability, hashOf(unhashed)]);
    requests.push(route);
    await hooks.get(route)?.();
    const refusal = refusals.get(route), status = refusal?.status ?? 200, answer = refusal ? { error: refusal.error, message: refusal.message } : await commands[route](session, payload);
    const { jobId, buyer, listingPin, contextScopeHash } = session.scope, wireBodyHash = hashOf(payload), nonce = randomBytes(16).toString('base64url'), expiresAt = clock.now() + DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs;
    const signedHash = payload.transportIdentity?.agreementHash ?? session.agreementHash ?? (route === context ? hashOf(contextScope(session)) : contextScopeHash);
    const wireRequest = { version: '1', kind: 'request', method: 'POST', path: route, bodyHash: wireBodyHash, jobId, buyer, seller: party.claim, listingPin, agreementHash: signedHash, nonce, expiresAt, profile: binding.profile };
    const envelope = { payload: wireRequest, signature: sign(null, wireEnvelopeSigningBytes(wireRequest), session.privateKey).toString('base64url'), delegation };
    const request = { requestId: asked.requestId, method: 'POST', path: route, route, bodyHash, wireBodyHash, jobId, buyer, seller: party.claim, listingPin, contextScopeHash, agreementHash: session.agreementHash,
      nonce, expiresAt, generation: session.generation };
    const body = canonicalize({ request, result: { answer } });
    const peer = await signWireResponse(wireRequest, status, body, { signer: own, ...wire(), purchaseProfile: binding.profile, now: clock.now() });
    return { status, body: Buffer.from(body), headers: { ...JSON_TYPE, [DACS_SELLER_HTTP_HEADER]: peer, 'x-dacs-derived-request': Buffer.from(canonicalize({ envelope, request })).toString('base64url') } };
  }

  const routes = {
    async [DISCOVERY]() {
      const now = clock.now(), members = typeof described === 'function' ? described(now) : described, { issuedAt = now } = members;
      return { status: 200, headers: JSON_TYPE, body: await signDiscoveryDocument({ format: DACS_SELLER_DISCOVERY_FORMAT, profile: { ...binding.profile }, seller: party.claim, publicEndpoint: origin,
        transport: [DACS_SELLER_HTTP_V1], listings: [...listings.values()].map(pinOf), capabilities: TP1_CAPABILITIES, ready: true, issuedAt, expiresAt: issuedAt + 600_000, ...members }, own, binding, currentLocal()) };
    },
    [`POST ${DACS_SELLER_SESSION_PATHS.begin}`]: sessionRoute('begin', begin),
    [`POST ${DACS_SELLER_SESSION_PATHS.bootstrap}`]: sessionRoute('bootstrap', bootstrap),
    [`POST ${DACS_SELLER_SESSION_PATHS.identity}`]: sessionRoute('identity', identity),
    [`POST ${DACS_SELLER_SESSION_PATHS.commands}`]: command,
  };
  function sessionSecrets(jobId) {
    const { privateKey, capability } = sessions.get(jobId);
    return { capability, seed: privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32), publicKey: createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32) };
  }
  return { party, routes, calls: {}, requests, sessionSecrets, answer: (name, fn) => { if (fn) commands[name] = fn; else delete commands[name]; }, before: (name, fn) => hooks.set(name, fn),
    describe(members) { described = members; }, refuse: (name, answer) => answer ? refusals.set(name, answer) : refusals.delete(name) };
}
