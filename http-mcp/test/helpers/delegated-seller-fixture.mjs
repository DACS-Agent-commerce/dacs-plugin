// Ephemeral loopback HTTPS fixture seller for delegated session begin tests.
// Holds distinct seller identity and delegated session keys, serves a signed
// fixed-price testnet DEM Listing with an origin-only HTTPS endpoint, checks
// buyer begin proofs and signs session answers with the seller identity key.
import assert from 'node:assert/strict';
import https from 'node:https';
import { once } from 'node:events';
import { canonicalize, contentHash, isDacsPublicAddressV1, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_FORMAT, DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_V1, DACS_SELLER_SESSION_PATHS, TP1_CAPABILITIES, discoverySigningBytes, isPublicEndpoint } from '@kynesyslabs/dacs/wire';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { createLoopbackTestTlsMaterial } from './loopback-test-tls.mjs';
import { SELLER_ADDRESS } from './seller-connection.mjs';

const { addressForClaim, verifyDemosSignature } = await import(new URL('./signatures.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
const { verifySessionAnswer } = await import(new URL('./dacs/session-answer-proof.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));

const BEGIN_PATH = DACS_SELLER_SESSION_PATHS.begin;
const BEGIN_PROOF_DOMAIN = 'dacs-session-begin:v1:';
const SESSION_ANSWER_DOMAIN = 'dacs-session-answer:v1:';
const SESSION_ANSWER_HEADER = 'x-dacs-session-answer';
const ANSWER_LIFETIME_MS = 30_000;
const SYNTHETIC_PUBLIC_IP = SELLER_ADDRESS;
const HTTPS_PORT = 443;

const BEGIN_BODY_KEYS = ['buyerProof', 'challengeScope', 'requestId', 'scope'];
const PROOF_KEYS = ['payload', 'signature'];
const PROOF_PAYLOAD_KEYS = ['buyer', 'expiresAt', 'jobId', 'listingPin', 'requestId', 'scopeHash', 'seller'];
const SCOPE_KEYS = ['agreementHash', 'buyer', 'contextScopeHash', 'expiresAt', 'jobId', 'listingPin', 'route', 'seller'];

function hasExactKeys(value, sortedKeys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join() === sortedKeys.join();
}

function loopbackLookup(_hostname, options, callback) {
  if (typeof options === 'object' && options !== null && options.all === true) {
    callback(null, [Object.freeze({ address: '127.0.0.1', family: 4 })]);
  } else {
    callback(null, '127.0.0.1', 4);
  }
}

/**
 * Starts a local HTTPS fixture seller on loopback for `hostname` (default
 * `fixture-seller.example`), returning its Listing, connector dependencies,
 * proof helper, captured requests, answer verifier and idempotent close.
 */
export async function startDelegatedSellerFixture(t, {
  binding,
  clock = () => Date.now(),
  signBuyerMessage,
  hostname = 'fixture-seller.example',
  discovery = null,
  onRequest,
  onBeforeAnswer,
} = {}) {
  if (typeof clock !== 'function') throw new TypeError('clock must be a function');
  if (typeof signBuyerMessage !== 'function') throw new TypeError('signBuyerMessage must be a function');
  assert.ok(isDacsPublicAddressV1(SYNTHETIC_PUBLIC_IP), 'synthetic DNS answer is a public address');

  const origin = `https://${hostname}`;
  assert.ok(isPublicEndpoint(origin), 'fixture seller origin is a public HTTPS endpoint');

  let identityWallet = createEphemeralWallet();
  let delegatedWallet = createEphemeralWallet();
  assert.notEqual(delegatedWallet.claim, identityWallet.claim, 'delegated key differs from seller identity key');
  assert.ok(delegatedWallet.claim.startsWith('did:demos:agent:'), 'delegated claim uses agent prefix');

  const sellerClaim = identityWallet.claim;
  const sellerWallet = identityWallet.address;
  const delegatedClaim = delegatedWallet.claim;
  const listing = fixtureListing(identityWallet, { now: clock(), publicEndpoint: origin });
  const listingPin = Object.freeze({ listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) });

  const tlsMaterial = createLoopbackTestTlsMaterial({
    san: `DNS:${hostname}`,
    subject: `/CN=${hostname}`,
  });

  const authenticatedRequests = [];
  const otherRequests = [];
  let firstBytes = 0;
  let discoveryRequests = 0;
  let buyerProofSignatures = 0;
  let sellerAnswerSignatures = 0;

  function signAnswer(requestBytes, responseBytes, requestId, status) {
    if (!identityWallet) throw new Error('fixture seller identity key is retired');
    const issuedAt = clock();
    const expiresAt = issuedAt + ANSWER_LIFETIME_MS;
    const signedFields = {
      version: '1',
      seller: sellerClaim,
      endpoint: origin,
      path: BEGIN_PATH,
      requestId,
      requestHash: sha256Hex(requestBytes),
      status,
      bodyHash: sha256Hex(responseBytes),
      issuedAt,
      expiresAt,
    };
    const signature = identityWallet
      .signBytes(Buffer.from(`${SESSION_ANSWER_DOMAIN}${canonicalize(signedFields)}`, 'utf8'))
      .toString('base64url');
    const header = canonicalize({ ...signedFields, signature });
    assert.ok(Buffer.byteLength(header, 'utf8') <= DACS_SELLER_HTTP_LIMITS.maxHeaderLength, 'session answer header fits the wire bound');
    sellerAnswerSignatures += 1;
    return { header, signedFields, signature };
  }

  function handleBegin(req, requestBytes, res) {
    const rawText = requestBytes.toString('utf8');
    const parsed = JSON.parse(rawText);
    assert.equal(canonicalize(parsed), rawText, 'begin request body is canonical JSON');
    assert.ok(hasExactKeys(parsed, BEGIN_BODY_KEYS), 'begin request has exact fields');
    const { requestId, scope, challengeScope, buyerProof } = parsed;
    assert.ok(hasExactKeys(scope, SCOPE_KEYS), 'begin scope has exact fields');
    assert.ok(hasExactKeys(buyerProof, PROOF_KEYS), 'buyerProof has exact fields');
    const { payload, signature } = buyerProof;
    assert.ok(hasExactKeys(payload, PROOF_PAYLOAD_KEYS), 'buyerProof payload has exact fields');
    assert.equal(scope.seller, sellerClaim, 'scope names the fixture seller');
    assert.equal(scope.route, BEGIN_PATH, 'scope names the begin path');
    assert.equal(scope.agreementHash, null, 'begin scope has null agreementHash');
    assert.equal(scope.contextScopeHash, sha256Hex(canonicalize(challengeScope)), 'scope contextScopeHash matches challengeScope');
    assert.equal(canonicalize(scope.listingPin), canonicalize(listingPin), 'scope pins the fixture Listing');
    assert.equal(payload.requestId, requestId);
    assert.equal(payload.jobId, scope.jobId);
    assert.equal(payload.buyer, scope.buyer);
    assert.equal(payload.seller, scope.seller);
    assert.equal(canonicalize(payload.listingPin), canonicalize(scope.listingPin));
    assert.equal(payload.scopeHash, sha256Hex(canonicalize(scope)), 'payload scopeHash matches canonical scope');
    assert.equal(payload.expiresAt, scope.expiresAt);
    assert.ok(
      verifyDemosSignature({
        address: addressForClaim(scope.buyer),
        message: `${BEGIN_PROOF_DOMAIN}${canonicalize(payload)}`,
        signature,
      }),
      'buyer proof signature verifies for the linked buyer wallet',
    );

    const requestProjection = {
      requestId,
      method: 'POST',
      path: BEGIN_PATH,
      route: BEGIN_PATH,
      bodyHash: sha256Hex(requestBytes),
      wireBodyHash: null,
      jobId: scope.jobId,
      buyer: scope.buyer,
      seller: scope.seller,
      listingPin: scope.listingPin,
      contextScopeHash: scope.contextScopeHash,
      agreementHash: null,
      nonce: null,
      expiresAt: scope.expiresAt,
      generation: null,
    };
    const responseObject = { claim: delegatedClaim, request: requestProjection };
    let responseBytes = Buffer.from(canonicalize(responseObject), 'utf8');
    let status = 200;
    let { header: answerHeader, signedFields, signature: answerSignature } = signAnswer(requestBytes, responseBytes, requestId, status);

    if (onBeforeAnswer) {
      const modified = onBeforeAnswer({
        binding,
        request: parsed,
        requestBytes,
        responseObject,
        responseBytes,
        status,
        answerHeader,
        signedFields,
        answerSignature,
        delegatedWallet,
        identityWallet,
      });
      if (modified) {
        if (modified.responseBytes !== undefined) responseBytes = modified.responseBytes;
        if (modified.status !== undefined) status = modified.status;
        if (modified.answerHeader !== undefined) answerHeader = modified.answerHeader;
      }
    }

    authenticatedRequests.push(Object.freeze({
      method: req.method,
      path: req.url,
      headers: Object.freeze({ ...req.headers }),
      requestBytes: Uint8Array.from(requestBytes),
      body: parsed,
      status,
      answerHeader,
      responseBytes: Uint8Array.from(responseBytes),
      response: responseObject,
      signedFields: Object.freeze(signedFields),
      signature: answerSignature,
    }));

    res.writeHead(status, {
      'content-type': 'application/json',
      [SESSION_ANSWER_HEADER]: answerHeader,
      connection: 'close',
    });
    res.end(responseBytes);
  }

  const server = https.createServer({ key: tlsMaterial.key, cert: tlsMaterial.cert }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const requestBytes = Buffer.concat(chunks);
    if (req.method === 'GET' && req.url === DACS_SELLER_DISCOVERY_PATH && typeof discovery === 'function') {
      try {
        const ctx = discovery();
        const issuedAt = clock();
        const payload = {
          format: DACS_SELLER_DISCOVERY_FORMAT,
          profile: ctx.binding.profile,
          seller: sellerClaim,
          publicEndpoint: origin,
          transport: [DACS_SELLER_HTTP_V1],
          listings: [listingPin],
          capabilities: TP1_CAPABILITIES,
          ready: true,
          issuedAt,
          expiresAt: issuedAt + 300_000,
        };
        const signature = identityWallet.signBytes(discoverySigningBytes(payload)).toString('base64url');
        const doc = Buffer.from(canonicalize({ payload, signature }), 'utf8');
        discoveryRequests += 1;
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(doc);
        return;
      } catch (error) {
        otherRequests.push(Object.freeze({ method: req.method, path: req.url, error: error.message }));
        res.writeHead(500, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: 'discovery_failed' }));
        return;
      }
    }
    if (req.method !== 'POST' || req.url !== BEGIN_PATH) {
      otherRequests.push(Object.freeze({ method: req.method, path: req.url, bytes: requestBytes.byteLength }));
      res.writeHead(404, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    try {
      handleBegin(req, requestBytes, res);
    } catch (error) {
      otherRequests.push(Object.freeze({ method: req.method, path: req.url, error: error.message }));
      res.writeHead(400, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: 'bad_request', message: error.message }));
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    identityWallet = null;
    delegatedWallet = null;
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  }
  t.after(close);

  async function resolveHost(askedHost) {
    assert.equal(askedHost, hostname, 'connector only resolves the fixture seller hostname');
    return [SYNTHETIC_PUBLIC_IP];
  }

  function request(options, callback) {
    assert.equal(options.hostname, hostname, 'connector only contacts the fixture seller hostname');
    assert.equal(options.port, HTTPS_PORT, 'connector targets standard HTTPS port 443');
    assert.equal(options.servername, hostname, 'connector preserves TLS SNI hostname');
    assert.equal(options.rejectUnauthorized, true, 'connector retains TLS certificate verification');
    const req = https.request({
      ...options,
      port,
      ca: tlsMaterial.cert,
      lookup: loopbackLookup,
      agent: false,
    }, callback);
    const originalEnd = req.end.bind(req);
    req.end = (chunk, ...rest) => {
      const bodyBytes = chunk === undefined || chunk === null
        ? new Uint8Array(0)
        : (chunk instanceof Uint8Array ? Uint8Array.from(chunk) : Buffer.from(String(chunk), 'utf8'));
      if (options.method !== 'GET') {
        onRequest?.({ options, body: bodyBytes });
        firstBytes += 1;
      }
      return originalEnd(chunk, ...rest);
    };
    return req;
  }

  async function buyerApprovalProof(message) {
    const sig = await signBuyerMessage(message);
    assert.equal(typeof sig, 'string', 'buyer proof signature is a string');
    buyerProofSignatures += 1;
    return sig;
  }

  function verifyAnswer(answer) {
    assert.ok(authenticatedRequests.length > 0, 'no captured seller answer to verify');
    const captured = answer?.requestId
      ? authenticatedRequests.find((entry) => entry.body.requestId === answer.requestId)
      : authenticatedRequests.at(-1);
    assert.ok(captured, 'matching captured seller request not found');
    const verified = verifySessionAnswer({
      header: captured.answerHeader,
      status: captured.status,
      bodyBytes: captured.responseBytes,
      requestBytes: captured.requestBytes,
      requestId: captured.body.requestId,
      path: BEGIN_PATH,
      endpoint: origin,
      seller: sellerClaim,
      now: clock,
    });
    assert.equal(Buffer.compare(Buffer.from(verified.bodyBytes), Buffer.from(captured.responseBytes)), 0);
    if (answer?.claim !== undefined) assert.equal(answer.claim, captured.response.claim);
    return verified;
  }

  return Object.freeze({
    origin,
    sellerClaim,
    sellerWallet,
    delegatedClaim,
    listing,
    resolveHost,
    request,
    buyerApprovalProof,
    requests: () => [...authenticatedRequests],
    otherRequests: () => [...otherRequests],
    counts: () => Object.freeze({
      authenticatedRequests: authenticatedRequests.length,
      otherRequests: otherRequests.length,
      firstBytes,
      buyerProofSignatures,
      sellerAnswerSignatures,
    }),
    discoveryCount: () => discoveryRequests,
    verifyAnswer,
    close,
  });
}
