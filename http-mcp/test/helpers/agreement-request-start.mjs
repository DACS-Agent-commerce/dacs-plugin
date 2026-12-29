// Helpers for Agreement request Start tests over the hooked purchase page, real Start flow, real gate and real stage.
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto';
import vm from 'node:vm';
import {
  canonicalize, compositeVerificationAddress, contentHash, finalityCommitmentAddress, fixedPriceAgreementLogicalAddress,
  identityBundleHash, logicalToStorageProgramName, respondToFixedPriceAgreementProposalDurable, sha256Hex, signedBytes,
  createInMemoryFencedSessionStore,
} from '@kynesyslabs/dacs';
import {
  DACS_SELLER_DISCOVERY_FORMAT, DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_HEADER,
  DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_HTTP_V1, DACS_SELLER_SESSION_PATHS,
  TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_CAPABILITIES, bindTp1Profile, signDiscoveryDocument,
  signWireResponse, verifySellerSessionDelegation, wireEnvelopeSigningBytes,
} from '@kynesyslabs/dacs/wire';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { nodeTook } from './node-broadcast-answer.mjs';
import { NODE2_REVIEWED_NODE_VERSION } from './node2-reviewed-build.mjs';
import { portalHarness } from './portal-auto-harness.mjs';
import { HOUR } from './relay-world.mjs';
import { SELLER_ADDRESS } from './seller-connection.mjs';

const CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const NETWORK = TP1_APPROVED_IDENTITY_RECORD.network;
const FIRST_BLOCK = 8;
const RAIL = { railId: 'demos-native:DEM', railVersion: 1 };
const PAYMENT_PHASE = 2;
const OS_PER_DEM = 1_000_000_000n;
const SESSION_ANSWER_DOMAIN = 'dacs-session-answer:v1:';
const SESSION_ANSWER_HEADER = 'x-dacs-session-answer';
const BEGIN_PROOF_DOMAIN = 'dacs-session-begin:v1:';

const publicKeyOf = (claim) => createPublicKey({
  format: 'jwk',
  key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(claim.split(':').at(-1), 'hex').toString('base64url') },
});
const verifies = (claim, bytes, signature) => verify(null, Buffer.from(bytes), publicKeyOf(claim), signature);
const osOf = (amount) => {
  const [whole, frac = ''] = String(amount).split('.');
  return BigInt(whole) * OS_PER_DEM + BigInt(frac.padEnd(9, '0'));
};

/** A promise whose settlement is controlled by the caller. */
export function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * Simulated TP-1 node answering identity, per-address nonces, fees, confirmTx, broadcastTx, transaction status,
 * block readback and storage-program readback for both buyer and seller writes.
 */
export function createTp1NodeDouble(clock, { networkFee = 1, rpcFee = 0 } = {}) {
  const blocks = [];
  const byHash = (hash) => blocks.find(({ signed }) => signed.hash === hash);
  const nonceOf = (address) => Math.max(0, ...blocks.filter(({ signed }) => signed.content.from === address).map(({ signed }) => signed.content.nonce));
  const programs = () => blocks.map(({ signed: { hash, content } }) => {
    const { data, metadata, programName, storageAddress } = content.data[1];
    return { success: true, storageAddress, programName, owner: content.from, data, metadata, createdByTx: hash, interactionTxs: [hash] };
  });
  const ok = (response) => Response.json({ result: 200, response, require_reply: false, extra: null });
  const node = {
    chainIdentity: CHAIN,
    reads: [],
    confirms: [],
    broadcasts: [],
    releases: [],
    programs: new Map(),
    reset() { node.requested = Promise.resolve(); },
    release() { for (const r of node.releases.splice(0)) r(); },
    nonceOf,
    include(signed) {
      assert.equal(sha256Hex(JSON.stringify(signed.content)), signed.hash);
      assert.equal(signed.content.nonce, nonceOf(signed.content.from) + 1);
      blocks.push({ signed: structuredClone(signed), number: FIRST_BLOCK + blocks.length, timestamp: Math.floor(clock.now() / 1000) });
    },
    holds(tx) {
      const found = byHash(tx.hash);
      return Boolean(found && canonicalize(found.signed.signature) === canonicalize(tx.signature));
    },
  };
  node.fetch = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (!init?.body && url.pathname.startsWith('/storage-program/')) {
      const storageAddress = url.pathname.slice('/storage-program/'.length);
      const found = programs().find((p) => p.storageAddress === storageAddress);
      return found ? Response.json(found) : Response.json({ success: false }, { status: 404 });
    }
    const call = JSON.parse(init.body).params?.[0] ?? {};
    const { message, data } = call;
    node.reads.push(message ?? call.extra);
    if (message === 'getBlockByNumber') {
      if (data.blockNumber === 0) return ok({ number: 0, status: 'confirmed', hash: CHAIN, content: {} });
      const block = blocks[data.blockNumber - FIRST_BLOCK];
      if (block) {
        return ok({
          number: block.number,
          status: 'confirmed',
          hash: sha256Hex(`block-${block.number}`),
          content: { previousHash: CHAIN, timestamp: block.timestamp, ordered_transactions: [block.signed.hash] },
          validation_data: { chainIdentity: CHAIN, status: 'confirmed' },
        });
      }
      return ok({
        number: data.blockNumber,
        status: 'confirmed',
        hash: 'b'.repeat(64),
        content: { previousHash: CHAIN, timestamp: Math.floor(clock.now() / 1000), ordered_transactions: [] },
        validation_data: { chainIdentity: CHAIN, status: 'confirmed' },
      });
    }
    if (message === 'getAddressNonce') return ok(nonceOf(data?.address));
    if (message === 'getLastBlockNumber') return ok(Math.max(41, FIRST_BLOCK + blocks.length));
    if (message === 'getAddressInfo') return ok({ balance: '100000000000000000000' });
    if (message === 'getNetworkParameters') return ok({ networkFee, rpcFee, additionalFee: 0 });
    if (message === 'getNetworkInfo') {
      return ok({
        chainId: 7,
        forkScheduleDigest: 'f0'.repeat(32),
        nodeVersion: structuredClone(NODE2_REVIEWED_NODE_VERSION),
        forks: {
          osDenomination: { activationHeight: 0, activated: true, currentHeight: 41 },
          signatureDomain: { activationHeight: null, activated: false, currentHeight: 41 },
        },
      });
    }
    if (message === 'searchStoragePrograms') {
      const targetName = data?.query ?? data?.programName;
      return ok(programs().filter((p) => !targetName || p.programName === targetName)
        .map(({ storageAddress, owner, programName, metadata }) => ({ storageAddress, owner, programName, metadata })));
    }
    if (message === 'getTransactionStatus') {
      const found = byHash(data?.hash);
      return ok(found ? { state: 'included', blockNumber: found.number } : { state: 'unknown' });
    }
    if (message === 'getTxByHash') {
      const found = byHash(data?.hash);
      return found
        ? ok({ ...found.signed, status: 'confirmed', blockNumber: found.number })
        : Response.json({ result: 400, response: 'not found' });
    }
    if (call.extra === 'confirmTx') {
      node.confirms.push(structuredClone(call.data));
      return ok({ data: { valid: true, message: 'accepted', gas_operation: null, transaction: call.data, reference_block: FIRST_BLOCK - 1 } });
    }
    if (call.extra === 'broadcastTx') {
      const tx = call.data.response.data.transaction;
      node.broadcasts.push(structuredClone(tx));
      node.include(tx);
      return Response.json(nodeTook(tx));
    }
    throw new Error(`unscripted node RPC: ${message ?? call.extra}`);
  };
  return node;
}

/**
 * Simulated delegated seller answering all four delegated session routes (begin, bootstrap, identity, commands)
 * and the command routes (contextChallenge, context, state, proposals, commitments) over `serveSeller`.
 */
export function createDelegatedSeller({ clock, node, getAdmission, origin = `https://${SELLER_ADDRESS}` }) {
  const wallet = createEphemeralWallet();
  const { claim: sellerClaim, address: sellerAddress } = wallet;
  const listing = fixtureListing(wallet, { now: clock.now(), publicEndpoint: origin });
  const listingPin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const sellerSigner = { claim: sellerClaim, sign: (bytes) => wallet.signBytes(bytes) };
  const requests = [];
  const sessionsByJob = new Map();
  const sessionsByCap = new Map();
  let sellerBinding = null, boundAdmission;
  async function getSellerBinding() {
    // The restarted app owns a new connection. Bind the test seller to that admission before its next command.
    const admission = getAdmission(), local = admission.currentLocal();
    if (admission !== boundAdmission) {
      sellerBinding = await bindTp1Profile({
        record: TP1_APPROVED_IDENTITY_RECORD,
        local,
        readAuthority: async (scope) => ({
          local: { ...scope.local },
          chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
          provenance: 'TEST-seller',
          sessionId: scope.sessionId,
          participants: scope.participants.map((claim) => ({ claim, profile: sellerBinding.profile, modules: TESTNET_PROFILE_TP1.tuple })),
        }),
      });
      boundAdmission = admission;
    }
    return { binding: sellerBinding, local };
  }

  function signSessionAnswer(path, requestId, requestBytes, responseBytes, status = 200) {
    const issuedAt = clock.now();
    const fields = {
      version: '1', seller: sellerClaim, endpoint: origin, path, requestId,
      requestHash: sha256Hex(requestBytes), status, bodyHash: sha256Hex(responseBytes),
      issuedAt, expiresAt: issuedAt + 30_000,
    };
    const signature = wallet.signBytes(Buffer.from(`${SESSION_ANSWER_DOMAIN}${canonicalize(fields)}`, 'utf8')).toString('base64url');
    return canonicalize({ ...fields, signature });
  }

  function sessionResponse(path, requestId, requestBytes, payload, status = 200) {
    const body = Buffer.from(canonicalize(payload), 'utf8');
    const header = signSessionAnswer(path, requestId, requestBytes, body, status);
    return { status, headers: { 'content-type': 'application/json', [SESSION_ANSWER_HEADER]: header, connection: 'close' }, body };
  }

  function agreementInputFor(buyerBundle, jobId, generatedAt) {
    const { identity } = listing.seller;
    const vetRef = (partyClaim) => ({
      anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, partyClaim) },
      contentHash: sha256Hex(`TEST-vet-${jobId}-${partyClaim}`),
      signer: sellerClaim,
    });
    return {
      jobId,
      verifiedListing: { disposition: 'verified', listing, pin: listingPin },
      selectedRail: RAIL,
      generatedAt,
      buyer: { identityBundle: buyerBundle, vetRecordRef: vetRef(buyerBundle.presentedBy) },
      seller: { identityBundle: identity, vetRecordRef: vetRef(sellerClaim) },
      payoutBindings: [{ railId: RAIL.railId, phaseIndex: PAYMENT_PHASE, payeeAddress: sellerAddress }],
    };
  }

  function signCommitmentTx(record, logicalAddress, networkBinding) {
    const nonce = node.nonceOf(sellerAddress) + 1;
    const programName = logicalToStorageProgramName(logicalAddress);
    const storageAddress = `stor-${sha256Hex(`${sellerAddress}:${programName}:${nonce}:`).slice(0, 40)}`;
    const metadata = { logicalAddress, contentHash: contentHash(record), envelopeHash: sha256Hex(canonicalize(record)), artifactKind: 'FinalityCommitmentRecord', networkBinding };
    const variables = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress, programName, encoding: 'json', data: record, metadata, acl: { mode: 'public' }, salt: '', storageLocation: 'onchain' };
    const edit = (type, operation, amount) => ({ type, operation, amount, account: sellerAddress, isRollback: false, txhash: '' });
    const content = {
      type: 'storageProgram', from: sellerAddress, from_ed25519_address: sellerAddress, to: storageAddress, amount: '0',
      nonce, timestamp: clock.now(), network: NETWORK, chainIdentity: CHAIN, reference_block: FIRST_BLOCK - 1,
      transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
      gcr_edits: [
        edit('balance', 'remove', '3000000000'),
        { type: 'storageProgram', target: storageAddress, isRollback: false, txhash: '', context: { operation: variables.operation, sender: sellerAddress, data: { variables, metadata } } },
        edit('balance', 'remove', '1000000000'),
        edit('nonce', 'add', 1),
      ],
      data: ['storageProgram', variables],
    };
    const hash = sha256Hex(JSON.stringify(content));
    const signature = { type: 'ed25519', data: `0x${wallet.signBytes(hash).toString('hex')}` };
    const signed = { hash, content, signature, status: '', blockNumber: null };
    node.include(signed);
    return signed;
  }

  function includeCommitment({ content: { data: [, { data, metadata }] } }) {
    const jobId = data.jobId, session = sessionsByJob.get(jobId);
    if (!session.commitment) {
      const logicalAddress = finalityCommitmentAddress(jobId);
      const draft = {
        finalityCommitmentVersion: '1', jobId, agreementHash: contentHash(data), listingRef: data.listingRef,
        parties: data.parties.map(({ primaryClaim }) => primaryClaim), pattern: 'fixed-price', createdAt: clock.now(),
      };
      const value = wallet.signBytes(signedBytes('dacs-finality-commitment:v1:', contentHash(draft))).toString('base64url');
      session.commitment = signCommitmentTx({ ...draft, signature: { algorithm: 'ed25519', signer: sellerClaim, value } }, logicalAddress, metadata.networkBinding);
    }
    return session.commitment;
  }

  async function handleCommand(requestBytes) {
    const raw = requestBytes.toString('utf8');
    const command = JSON.parse(raw);
    const { requestId, scope, delegation, body: { route, jobId, payload: inner }, bodyHash } = command;
    const { binding, local } = await getSellerBinding();
    const session = sessionsByCap.get(command.capability);
    assert.ok(session, `unknown seller command capability for ${route}`);
    await verifySellerSessionDelegation(Buffer.from(canonicalize(delegation)), {
      binding, local, buyer: scope.buyer, seller: sellerClaim, listingPin, jobId, time: clock.now(),
    });
    requests.push({ path: DACS_SELLER_SESSION_PATHS.commands, route, jobId });

    let answer;
    let signedHash = session.agreementHash ?? scope.contextScopeHash;
    if (route === DACS_SELLER_HTTP_PATHS.contextChallenge) {
      answer = { sessionNonce: session.sessionNonce, expiresAt: session.challengeExpiresAt };
    } else if (route === DACS_SELLER_HTTP_PATHS.context) {
      const wireScope = { ...session.challengeScope, buyerBundleHash: identityBundleHash(session.buyerIdentityBundle) };
      const input = agreementInputFor(session.buyerIdentityBundle, jobId, session.challengeScope.generatedAt);
      answer = { disposition: 'present', value: { scope: wireScope, input } };
      signedHash = sha256Hex(canonicalize(wireScope));
    } else if (route === DACS_SELLER_HTTP_PATHS.state) {
      signedHash = inner.transportIdentity.agreementHash;
      answer = session.proposal?.proposalHash === inner.transportIdentity.proposalHash
        ? { proposal: session.proposal, contribution: session.contribution }
        : { proposal: null, contribution: null };
    } else if (route === DACS_SELLER_HTTP_PATHS.proposals) {
      signedHash = inner.transportIdentity.agreementHash;
      let published = null;
      const progress = await respondToFixedPriceAgreementProposalDurable(
        { proposal: inner.proposal, transportIdentity: inner.transportIdentity, seller: { party: sellerClaim, algorithm: 'ed25519', sign: (bytes) => wallet.signBytes(bytes) } },
        {
          store: createInMemoryFencedSessionStore(),
          workerId: 'TEST-seller',
          leaseTtlMs: 60_000,
          resolveAuthenticatedAgreementContext: ({ candidateDraft: { generatedAt } }) => ({
            disposition: 'present', value: agreementInputFor(inner.buyerIdentityBundle, jobId, generatedAt),
          }),
          verifyContribution: ({ party, value, signedBytes: bytes }) => (verifies(party, bytes, Buffer.from(value, 'base64url')) ? 'valid' : 'invalid'),
          reconcileSellerSignature: () => ({ disposition: 'absent', reason: 'not signed yet' }),
          transport: {
            publishSellerContribution(contribution) { published = structuredClone(contribution); return { disposition: 'submitted' }; },
            reconcileSellerContributionPublication: () => (published ? { disposition: 'present', value: published } : { disposition: 'absent', reason: 'not published' }),
          },
        },
      );
      assert.equal(progress.disposition, 'complete', JSON.stringify(progress));
      session.proposal = inner.proposal;
      session.contribution = progress.result.sellerContribution;
      session.agreementHash = inner.transportIdentity.agreementHash;
      answer = { disposition: 'complete', contribution: session.contribution };
    } else if (route === DACS_SELLER_HTTP_PATHS.commitments) {
      const anchored = JSON.parse(inner.signedProjectionText);
      const { content, hash, signature } = anchored;
      const { data, metadata } = content.data[1];
      assert.equal(sha256Hex(JSON.stringify(content)), hash);
      assert.ok(verifies(session.scope.buyer, hash, Buffer.from(signature.data.replace(/^0x/, ''), 'hex')));
      assert.ok(node.holds(anchored), 'simulated node holds the anchored Agreement');
      assert.deepEqual([contentHash(data), metadata.logicalAddress], [session.agreementHash, fixedPriceAgreementLogicalAddress(jobId)]);
      includeCommitment(anchored);
      const reservedMaximumOs = osOf(data.terms.price.amount) + 2_000_000_000n;
      signedHash = session.agreementHash;
      answer = {
        status: 'committed',
        sellerReceipt: { agreementHash: session.agreementHash, reservedMaximumOs: String(reservedMaximumOs) },
        publicSignedCreates: { [finalityCommitmentAddress(jobId)]: JSON.stringify(session.commitment) },
      };
    } else {
      throw new Error(`unscripted seller command route: ${route}`);
    }

    const wireBodyHash = sha256Hex(canonicalize(inner));
    const nonce = randomBytes(16).toString('base64url');
    const expiresAt = clock.now() + DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs;
    const wire = {
      version: '1', kind: 'request', method: 'POST', path: route, bodyHash: wireBodyHash, jobId,
      buyer: scope.buyer, seller: sellerClaim, listingPin, agreementHash: signedHash, nonce, expiresAt, profile: binding.profile,
    };
    const envelope = {
      payload: wire,
      signature: sign(null, wireEnvelopeSigningBytes(wire), session.privateKey).toString('base64url'),
      delegation,
    };
    const request = {
      requestId, method: 'POST', path: route, route, bodyHash, wireBodyHash, jobId,
      buyer: scope.buyer, seller: sellerClaim, listingPin, contextScopeHash: scope.contextScopeHash,
      agreementHash: session.agreementHash, nonce, expiresAt, generation: session.generation,
    };
    const body = canonicalize({ request, result: { answer } });
    const peer = await signWireResponse(wire, 200, body, {
      signer: sellerSigner, binding, local, purchaseProfile: binding.profile, now: clock.now(),
    });
    return {
      status: 200,
      headers: {
        'content-type': 'application/json',
        [DACS_SELLER_HTTP_HEADER]: peer,
        'x-dacs-derived-request': Buffer.from(canonicalize({ envelope, request })).toString('base64url'),
        connection: 'close',
      },
      body: Buffer.from(body, 'utf8'),
    };
  }

  async function answer({ method, path, body: requestBytes }) {
    if (method === 'GET' && path === DACS_SELLER_DISCOVERY_PATH) {
      const { binding, local } = await getSellerBinding(), issuedAt = clock.now();
      const body = Buffer.from(await signDiscoveryDocument({
        format: DACS_SELLER_DISCOVERY_FORMAT, profile: binding.profile, seller: sellerClaim,
        publicEndpoint: origin, transport: [DACS_SELLER_HTTP_V1], listings: [listingPin],
        capabilities: TP1_CAPABILITIES, ready: true, issuedAt, expiresAt: issuedAt + 600_000,
      }, sellerSigner, binding, local));
      requests.push({ path });
      return { status: 200, headers: { 'content-type': 'application/json', connection: 'close' }, body };
    }
    assert.equal(method, 'POST');
    if (path === DACS_SELLER_SESSION_PATHS.commands) return handleCommand(requestBytes);
    const parsed = JSON.parse(requestBytes.toString('utf8'));
    requests.push({ path, jobId: parsed.scope?.jobId });

    if (path === DACS_SELLER_SESSION_PATHS.begin) {
      const { requestId, scope, challengeScope, buyerProof } = parsed;
      assert.ok(verifies(scope.buyer, Buffer.from(`${BEGIN_PROOF_DOMAIN}${canonicalize(buyerProof.payload)}`, 'utf8'), Buffer.from(buyerProof.signature, 'base64url')));
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const sessionPubHex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
      const sessionClaim = `did:demos:agent:${sessionPubHex}`;
      sessionsByJob.set(scope.jobId, {
        scope, challengeScope, sessionClaim, privateKey, generation: 1,
        sessionNonce: null, challengeExpiresAt: null, agreementHash: null, proposal: null, contribution: null, commitment: null,
      });
      const request = {
        requestId, method: 'POST', path, route: path, bodyHash: sha256Hex(requestBytes), wireBodyHash: null,
        jobId: scope.jobId, buyer: scope.buyer, seller: scope.seller, listingPin: scope.listingPin,
        contextScopeHash: scope.contextScopeHash, agreementHash: null, nonce: null, expiresAt: scope.expiresAt, generation: null,
      };
      return sessionResponse(path, requestId, requestBytes, { claim: sessionClaim, request });
    }

    if (path === DACS_SELLER_SESSION_PATHS.bootstrap) {
      const { requestId, scope, claim, delegation } = parsed;
      const { binding, local } = await getSellerBinding();
      const session = sessionsByJob.get(scope.jobId);
      assert.ok(session && session.sessionClaim === claim);
      await verifySellerSessionDelegation(Buffer.from(canonicalize(delegation)), {
        binding, local, buyer: scope.buyer, seller: sellerClaim, listingPin, jobId: scope.jobId, time: clock.now(),
      });
      session.sessionNonce = randomBytes(32).toString('hex');
      session.challengeExpiresAt = clock.now() + 2 * HOUR;
      const request = {
        requestId, method: 'POST', path, route: path, bodyHash: sha256Hex(requestBytes), wireBodyHash: null,
        jobId: scope.jobId, buyer: scope.buyer, seller: scope.seller, listingPin: scope.listingPin,
        contextScopeHash: scope.contextScopeHash, agreementHash: null, nonce: session.sessionNonce,
        expiresAt: session.challengeExpiresAt, generation: null,
      };
      return sessionResponse(path, requestId, requestBytes, { sessionNonce: session.sessionNonce, expiresAt: session.challengeExpiresAt, request });
    }

    if (path === DACS_SELLER_SESSION_PATHS.identity) {
      const { requestId, scope, claim, sessionNonce, buyerIdentityBundle } = parsed;
      const session = sessionsByJob.get(scope.jobId);
      assert.ok(session && session.sessionClaim === claim && session.sessionNonce === sessionNonce);
      const sig = buyerIdentityBundle.presentation.signatures.find(({ ref }) => ref === buyerIdentityBundle.presentedBy);
      assert.ok(verifies(buyerIdentityBundle.presentedBy, signedBytes('dacs-bundle-presentation:v1:', identityBundleHash(buyerIdentityBundle)), Buffer.from(sig.signature, 'base64url')));
      session.buyerIdentityBundle = buyerIdentityBundle;
      const capability = randomBytes(32).toString('base64url');
      const expiresAt = scope.expiresAt;
      const capScope = { jobId: scope.jobId, buyer: scope.buyer, seller: sellerClaim, listingPin, contextScopeHash: scope.contextScopeHash, agreementHash: null, expiresAt };
      sessionsByCap.set(capability, session);
      const request = {
        requestId, method: 'POST', path, route: path, bodyHash: sha256Hex(requestBytes), wireBodyHash: null,
        jobId: scope.jobId, buyer: scope.buyer, seller: scope.seller, listingPin: scope.listingPin,
        contextScopeHash: scope.contextScopeHash, agreementHash: null, nonce: sessionNonce, expiresAt, generation: session.generation,
      };
      return sessionResponse(path, requestId, requestBytes, { capability, scope: capScope, generation: session.generation, expiresAt, request });
    }

    throw new Error(`unscripted seller session path: ${path}`);
  }

  return {
    wallet,
    claim: sellerClaim,
    address: sellerAddress,
    listing,
    listingPin,
    requests,
    includeCommitment,
    answer,
    verifiedOffer: () => ({
      transactable: true,
      listingId: listing.listingId,
      version: listing.listingVersion,
      seller: sellerClaim,
      disposition: 'valid',
      checks: [],
      evidence: { chainMode: 'public-chain-read' },
      contentHash: listingPin.contentHash,
      anchor: { kind: 'storage-program', locator: `stor-${listingPin.contentHash.slice(0, 40)}` },
      price: { amount: listing.pricing.price.amount, currency: listing.pricing.price.currency, amountOs: String(osOf(listing.pricing.price.amount)) },
      payee: sellerAddress,
      listing,
    }),
  };
}

/**
 * Mounts the hooked purchase page for one purchase and wires its embedded wallet and Start module to `session` and `startIntent`.
 * `fetchImpl` handles every page `api()` call (by default forwarding relative URLs through `globalThis.fetch` and `globalThis.location`).
 */
export async function mountHookedPurchasePage({ id, token, address, session, startIntent, fetchImpl } = {}) {
  const transport = fetchImpl ?? ((url, init) => globalThis.fetch(new URL(url, globalThis.location), init));
  const h = portalHarness(null, async () => ({ ok: true, data: {} }), { page: 'hooked', pageSdk: true, token, transport, fixture: { id, address } });
  h.context.realProvider = {
    isDacsEmbeddedWallet: true,
    isLocked: () => session.isLocked(),
    writeProfile: () => session.getWriteProfile?.() ?? null,
    request: (args, opts) => session.request(args, opts),
    setRelayAccess: (capability) => session.setRelayAccess(capability),
  };
  h.context.realStartIntent = startIntent;
  vm.runInContext('provider = realProvider; walletSource = "embedded"; startIntent = realStartIntent;', h.context);
  await h.start(id);
  const flow = h.document.getElementById('flow');
  const logNode = h.document.getElementById('log');
  const button = (buttonId) => flow.querySelectorAll('button').find((node) => node.attributes.id === buttonId) ?? null;
  const clickButton = (buttonId) => {
    const target = button(buttonId);
    assert.ok(target, `button ${buttonId} is present on the purchase page`);
    return target.fire('click');
  };
  return {
    h,
    flow,
    log: () => logNode.text,
    nodes: () => [...flow.children],
    button,
    clickStart: () => clickButton('dacs-sign-agreement'),
    clickRecheck: () => clickButton('dacs-recheck'),
  };
}

/**
 * Wraps a real intent gate with a pass-through observer that records `beginStart` and `finish` calls and their tokens
 * without altering any gate method or return value.
 */
export function observeGate(rawGate, events = []) {
  const finishes = [];
  const begins = [];
  const gate = Object.freeze({
    ...rawGate,
    get active() { return rawGate.active; },
    get lastRefusal() { return rawGate.lastRefusal; },
    get fencesSdk() { return rawGate.fencesSdk; },
    beginStart(wallet, check) {
      const fence = rawGate.beginStart(wallet, check);
      begins.push(fence);
      events.push(['gate:begin', fence]);
      return fence;
    },
    finish(fence) {
      finishes.push(fence);
      events.push(['gate:finish', fence]);
      return rawGate.finish(fence);
    },
  });
  return { gate, begins, finishes, events };
}

/**
 * Wraps a real stage5 function with a pass-through observer that records each invocation, holds its resolved result until
 * `hold()` (if returned) settles, and returns the exact object that `rawStage5` returned.
 */
export function observeStage5(rawStage5, { events = [], onResult = null } = {}) {
  const calls = [];
  const stage5 = async (args) => {
    const entry = { args, keys: Object.keys(args).sort(), result: undefined, error: undefined };
    calls.push(entry);
    events.push(['stage5:enter', entry]);
    try {
      const result = await rawStage5(args);
      entry.result = result;
      events.push(['stage5:raw', result]);
      if (onResult) await onResult(result, entry);
      events.push(['stage5:resolved', result]);
      return result;
    } catch (error) {
      entry.error = error;
      events.push(['stage5:rejected', error]);
      throw error;
    }
  };
  return { stage5, calls, events };
}
