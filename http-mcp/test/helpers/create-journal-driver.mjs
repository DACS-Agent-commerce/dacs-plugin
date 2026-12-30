// The page side of one Agreement CREATE over the app's real routes: a scripted TP-1 node, a signed-in page with its gate and
// wallet session, and purchases whose Start is approved and whose request waits for the page.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL(globalThis.document.baseURI);

const [
  { canonicalize, compositeVerificationAddress, contentHash, createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement, fixedPriceAgreementSignedBytes, sha256Hex },
  { verifyDemosSignature },
  { TP1_APPROVED_IDENTITY_RECORD },
  { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, PAID_WRITE_FEE_CEILING_OS },
  { boundedJson },
  { canonicalValue },
  { applyIntentHooks },
  { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD },
  { createIntentGate },
  { buildIntent, canonicalJson, createClaimMessage, createFeeLimit },
  { default: c0 },
  { createFakeIndexedDb },
  { openSignedInPage, startHttpsApp },
  { nodeTook },
  { NODE2_REVIEWED_NODE_VERSION },
  { transport: tp1Transport },
  { HOUR },
  { party: tp1Party, purchase: makePurchaseFixture },
  { fixtureListing },
  { createFakeClock, createFakeLocks },
  { Demos, validateMnemonic },
  { saveRow },
  recorderNamespace,
] = await Promise.all([
  import('@kynesyslabs/dacs'),
  import(new URL('./signatures.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))),
  import('@kynesyslabs/dacs/wire'),
  import('@kynesyslabs/dacs-client'),
  import('../../public/portal/embedded-wallet/bounded-http.mjs'),
  import('../../public/portal/embedded-wallet/canonical-value.mjs'),
  import('../../src/portal/intent-hooks.mjs'),
  import('../../public/portal/seller-session-delegation.mjs'),
  import('../../public/portal-intent/gate.mjs'),
  import('../../public/portal-intent/intent.mjs'),
  import('../fixtures/c0-agreement.json', { with: { type: 'json' } }),
  import('./indexeddb-double.mjs'),
  import('./https-page-world.mjs'),
  import('./node-broadcast-answer.mjs'),
  import('./node2-reviewed-build.mjs'),
  import('./portal-tp1.mjs'),
  import('./relay-world.mjs'),
  import('./tp1-create-content.mjs'),
  import('../fixtures/listings.mjs'),
  import('./wallet-fence-doubles.mjs'),
  import('../../public/portal/embedded-wallet/demos-runtime.mjs'),
  import('./switch-on-world.mjs'),
  import('@kynesyslabs/dacs-client/purchase/evidence-recorder'),
]);

const portalDir = new URL('../../public/portal/', import.meta.url);
const hookedSdkSource = applyIntentHooks(fileURLToPath(portalDir)).get('embedded-wallet/sdk-provider.mjs').body.toString()
  .replaceAll("from './", "from '" + new URL('embedded-wallet/', portalDir).href)
  .replaceAll("from '../", "from '" + portalDir.href);
/** Where the wallet module that the server serves with intent approval on is loaded from here. */
export const hookedProviderUrl = 'data:text/javascript;base64,' + Buffer.from(hookedSdkSource).toString('base64');
export const { createSdkWalletSession, EmbeddedWalletError } = await import(hookedProviderUrl);

const CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const NETWORK = TP1_APPROVED_IDENTITY_RECORD.network;

// Scripted TP-1 node answering reads, confirmTx, broadcastTx, inclusion status and storage-program readback.
export function createAnsweringNode(clock, { networkFee = 1, rpcFee = 0 } = {}) {
  const blockTimestamp = Math.floor(clock.now() / 1000);
  const node = {
    chainIdentity: CHAIN,
    nonce: 0,
    reads: [],
    confirms: [],
    broadcasts: [],
    applied: new Map(),
    programs: new Map(),
    releases: [],
    reset() { node.requested = Promise.resolve(); },
    release() { for (const r of node.releases.splice(0)) r(); },
  };
  const ok = (response) => Response.json({ result: 200, response, require_reply: false, extra: null });
  node.fetch = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (!init?.body && url.pathname.startsWith('/storage-program/')) {
      const storageAddress = url.pathname.slice('/storage-program/'.length);
      const created = [...node.applied.values()].find((tx) => tx.content?.to === storageAddress && tx.content?.type === 'storageProgram');
      if (!created) return Response.json({}, { status: 404 });
      const op = created.content.data[1];
      return Response.json({
        success: true,
        storageAddress,
        owner: created.content.from,
        programName: op.programName,
        data: op.data,
        metadata: op.metadata,
        createdByTx: created.hash,
        interactionTxs: [created.hash],
      });
    }
    const call = JSON.parse(init.body).params?.[0] ?? {};
    const { message, data } = call;
    node.reads.push(message ?? call.extra);
    if (message === 'getBlockByNumber') {
      if (data.blockNumber === 0) return ok({ number: 0, status: 'confirmed', hash: CHAIN, content: {} });
      return ok({
        number: data.blockNumber,
        status: 'confirmed',
        hash: 'b'.repeat(64),
        content: { previousHash: CHAIN, timestamp: blockTimestamp, ordered_transactions: [...node.applied.keys()] },
        validation_data: { chainIdentity: CHAIN, status: 'confirmed' },
      });
    }
    if (message === 'getAddressNonce') return ok(node.nonce);
    if (message === 'getLastBlockNumber') return ok(41);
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
      const found = [...node.applied.values()]
        .filter((tx) => tx.content?.type === 'storageProgram' && (!targetName || tx.content.data?.[1]?.programName === targetName))
        .map((tx) => ({
          storageAddress: tx.content.to,
          owner: tx.content.from,
          programName: tx.content.data[1].programName,
          metadata: tx.content.data[1].metadata,
        }));
      return ok(found);
    }
    const checkedThroughBlock = node.applied.size ? 42 : 41;
    if (message === 'getTransactionStatus') {
      return node.applied.has(data.hash) ? ok({ state: 'included', blockNumber: 42 })
        : Response.json({ result: 404, response: { state: 'unknown', checkedThroughBlock }, require_reply: false, extra: { reason: 'not_found' } });
    }
    if (message === 'getTxByHash') {
      return node.applied.has(data.hash)
        ? ok({ ...node.applied.get(data.hash), status: 'confirmed', blockNumber: 42 })
        : Response.json({ result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock } });
    }
    if (call.extra === 'confirmTx') {
      node.confirms.push(structuredClone(call.data));
      return ok({ data: { valid: true, message: 'accepted', gas_operation: null, transaction: call.data } });
    }
    if (call.extra === 'broadcastTx') {
      const tx = call.data.response.data.transaction;
      node.broadcasts.push(structuredClone(tx));
      node.applied.set(tx.hash, structuredClone(tx));
      node.nonce = tx.content.nonce;
      return Response.json(nodeTook(tx));
    }
    throw new Error(`unscripted node RPC: ${message ?? call.extra}`);
  };
  return node;
}

// The app with its own routers at an https origin, a page there whose new buyer wallet is signed in, and that page's gate and
// wallet session. The recorded requests are those that reached the origin over TLS. `mutateJournalGet(record)` changes the record
// of a journal get on its way back. `relayAnswer({ text, node }, forward)` gives the answer to a relay request; `forward()` asks
// the app, as every relay request does without it.
export async function createDirectDriver(t, { clock = { now: () => Date.now() }, node = createAnsweringNode(clock), networkFee = 1, rpcFee = 0, mutateJournalGet = null, relayAnswer = (_request, forward) => forward() } = {}) {
  if (networkFee !== 1 || rpcFee !== 0) node = createAnsweringNode(clock, { networkFee, rpcFee });
  const journalRequests = [];
  const relayRequests = [];
  const claimRequests = [];
  const purchaseRequests = [];
  async function exchange(request, onward) {
    const { path, headers, body } = request, text = body.toString();
    const forward = async () => {
      const answer = await onward();
      if (path.startsWith('/portal/api/purchase/')) purchaseRequests.push({ path, headers, body: text, status: answer.status, answer: answer.body.toString() });
      return answer;
    };
    if (path.endsWith('/agreement-create/claim')) claimRequests.push({ path, body: text });
    if (path.endsWith('/agreement-create/journal')) {
      const { op, lane } = JSON.parse(text), answer = await forward();
      journalRequests.push({ path, headers, body: text, op, lane, status: answer.status });
      const record = mutateJournalGet && op === 'get' && answer.status === 200 ? JSON.parse(answer.body).record : null;
      return record ? { ...answer, body: JSON.stringify({ record: mutateJournalGet(record) }) } : answer;
    }
    if (!path.includes('/devnet-native-wallet-')) return forward();
    const entry = { path, headers, body: text };
    relayRequests.push(entry);
    const answer = await relayAnswer({ text, node }, forward);
    entry.status = answer.status;
    if (answer.status !== 200) entry.errorBody = answer.body.toString();
    return answer;
  }
  const { h, proxy, settings } = await startHttpsApp(t, { node, now: clock.now, exchange, appOptions: { recorderNamespace } }), publicOrigin = proxy.origin;
  const mnemonic = new Demos().newMnemonic(256);
  const signer = new Demos();
  await signer.connectWallet(mnemonic, { algorithm: 'ed25519' });
  const { accountId, address } = await openSignedInPage(t, { h, proxy }, signer);
  const { json: { transportBinding } } = await boundedJson(`${publicOrigin}/portal/api/devnet-native-wallet-profile`, { method: 'POST', maxBytes: 4096, accept: (j) => Boolean(j?.transportBinding) });

  const indexedDB = createFakeIndexedDb();
  const locks = createFakeLocks();
  const fakeClock = createFakeClock();
  const signEvents = [];
  const innerSignCalls = [];

  class DriverDemos extends Demos {
    async connectWallet(...args) {
      await super.connectWallet(...args);
      const rawSign = this.crypto.sign.bind(this.crypto);
      this.crypto.sign = async (...sArgs) => {
        if (!this._authing) innerSignCalls.push(sArgs[1]);
        return rawSign(...sArgs);
      };
    }
    async signMessage(msg, opts) {
      if (opts?.raw === true) {
        this._authing = true;
        try { return await super.signMessage(msg, opts); } finally { this._authing = false; }
      }
      return super.signMessage(msg, opts);
    }
    async connect(url) { this.rpc_url = url; }
    async sign(tx, opts) {
      signEvents.push({ nonce: tx?.content?.nonce });
      return super.sign(tx, opts);
    }
  }

  const gate = createIntentGate({
    approve: async () => true,
    checkDelegation: checkSellerSessionDelegation,
    sameWireProfile,
    tp1IdentityRecord: TP1_IDENTITY_RECORD,
    now: () => clock.now(),
  });
  const session = createSdkWalletSession({
    DemosCtor: gate.fenceSdk(DriverDemos, EmbeddedWalletError),
    validateMnemonic,
    approve: gate.approve,
    transactionTransport: tp1Transport(publicOrigin),
    indexedDB,
    locks,
    clock: fakeClock,
  });
  t.after(() => session.lock());
  gate.attach(session);
  assert.equal((await session.importMnemonic(mnemonic)).address, address);

  const { db, services: { ops, switchOn, clientJournal } } = h.app;
  const ports = switchOn.createSwitchOnEvidencePorts({ journal: clientJournal });
  // This fixture starts after context acceptance. Keep the sign stage only for the exact record issued here.
  const signedStarts = new WeakMap();
  for (const method of ['get', 'current']) {
    const read = ports.starts[method];
    ports.starts[method] = key => {
      const record = read(key);
      return signedStarts.get(record) ?? record;
    };
  }

  // Seeds an agreement-signing purchase whose request waits for a wallet: queued by the operation wallet, either directly or
  // through the client bridge. The server has a live Start for it, and no gate knows of it yet.
  async function seedPurchase({ jobId, agreementDraft, agreementArtifact, request, feeCeilingOs = PAID_WRITE_FEE_CEILING_OS, queueViaBridge = false, bridgeInput = null, bridge = null } = {}) {
    const expiresAt = new Date(clock.now() + HOUR).toISOString();
    const buyerDid = `did:demos:agent:${address.slice(2)}`;

    const sellerParty = tp1Party(2);
    const liveListing = fixtureListing(sellerParty, { now: clock.now() });
    const livePin = { listingId: liveListing.listingId, version: liveListing.listingVersion, contentHash: contentHash(liveListing) };
    const input = makePurchaseFixture(sameWireProfile, { verifiedListing: { listing: liveListing, pin: livePin } });
    const useJobId = jobId ?? input.view.terms.protocol.jobId;
    input.wallet = address;
    input.now = clock.now();
    input.view.terms.buyer = { ...input.view.terms.buyer, accountId, wallet: address };
    input.view.terms.protocol.jobId = useJobId;
    input.view.expiresAt = expiresAt;
    input.start.intent.expiresAt = expiresAt;
    input.start.delegation.payload = { ...input.start.delegation.payload, buyer: buyerDid, jobId: useJobId, notBefore: clock.now() - 30_000, expiresAt: clock.now() + HOUR };
    input.view.termsHash = sha256Hex(canonicalize(input.view.terms));

    const generatedAt = clock.now() - 1000;
    const bundle = {
      bundleVersion: '1',
      presentedBy: buyerDid,
      presentedAt: generatedAt - 500,
      sessionNonce: sha256Hex(`nonce:${useJobId}:${buyerDid}`),
      claims: [{ ref: buyerDid }],
    };
    const buyerPresSig = Buffer.from(
      (await new Demos().connectWallet(mnemonic, { algorithm: 'ed25519' }).then(async function () {
        const tmp = new Demos();
        await tmp.connectWallet(mnemonic, { algorithm: 'ed25519' });
        return tmp.signMessage(`dacs-bundle-presentation:v1:${sha256Hex(canonicalize(bundle))}`, { algorithm: 'ed25519', raw: true });
      })).data.replace(/^0x/, ''),
      'hex',
    ).toString('base64url');
    const buyerVetRef = { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(useJobId, buyerDid) }, contentHash: 'a1'.repeat(32), signer: sellerParty.claim };
    const sellerVetRef = { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(useJobId, sellerParty.claim) }, contentHash: 'b2'.repeat(32), signer: sellerParty.claim };
    const draft = agreementDraft ?? deriveFixedPriceAgreement({
      ...structuredClone(c0.input),
      jobId: useJobId,
      generatedAt,
      verifiedListing: { disposition: 'verified', listing: liveListing, pin: livePin },
      buyer: { identityBundle: { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: buyerDid, signature: buyerPresSig }] } }, vetRecordRef: buyerVetRef },
      seller: { identityBundle: liveListing.seller.identity, vetRecordRef: sellerVetRef },
    });
    const plan = createFixedPriceAgreementSigningPlan(draft);
    const agreementMessage = Buffer.from(fixedPriceAgreementSignedBytes(plan)).toString();
    const signed = await signer.signMessage(agreementMessage, { algorithm: 'ed25519', raw: true });
    const agreement = Buffer.from(signed.data.replace(/^0x/, ''), 'hex').toString('base64url');
    assert.equal(verifyDemosSignature({ address, message: agreementMessage, signature: agreement }), true);

    const { operation, handoffToken: token } = ops.createIdempotent({
      accountId,
      kind: 'purchase',
      idempotencyKey: `key-${useJobId}-${Math.random().toString(36).slice(2)}`,
      request: { jobId: useJobId },
      status: 'agreement_pending',
      terms: input.view.terms,
      termsHash: input.view.termsHash,
      expiresAt,
      state: { protocol: { stage: 'agreement-signing', revision: 8, planned: { draft, plan, agreementMessage }, signatures: { agreement } } },
    });
    const id = operation.id;
    const handoffExpiresAt = new Date(Math.max(clock.now(), Date.now()) + HOUR).toISOString();
    db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(handoffExpiresAt, useJobId, id);
    saveRow(h, { operationId: id, accountId, wallet: address });
    switchOn.reserveEffectIds({ operationId: id, accountId, wallet: address, effect: 'agreementSubmit' });

    // Queue unsigned delivery via operation wallet (or bridge.anchor).
    if (queueViaBridge) {
      const anchored = await bridge.anchor(bridgeInput, feeCeilingOs);
      assert.equal(anchored.status, 'indeterminate');
      assert.equal(anchored.code, 'outcome_unknown');
    } else {
      const reqValue = request ?? await buildValidCreateRequest({ address, buyerSignature: agreement, sellerParty, jobId: useJobId, draft, agreementArtifact, binding: transportBinding, nonce: node.nonce + 1, clock });
      const opWallet = ports.delivery.walletFactoryFor(id)();
      const queued = await opWallet.request({ method: 'sendTransaction', params: [reqValue] }, { feeCeilingOs });
      assert.equal(queued.success, false);
      assert.equal(queued.error.code, 'outcome_unknown');
    }

    // Issue live Start on server.
    const issued = ports.starts.issue(ops.get(accountId, id), address);
    const liveStart = Object.freeze({ ...issued, stage: 'sign' });
    signedStarts.set(issued, liveStart);
    input.view.id = id;
    input.start.intent = { id: liveStart.id, expiresAt: new Date(liveStart.expiresAt).toISOString() };
    input.start.wallet = { plannedNonce: node.nonce + 1 };
    return { id, token, liveStart, draft, plan, input, feeCeilingOs, bundle, generatedAt, vetRefs: { buyer: buyerVetRef, seller: sellerVetRef } };
  }

  // A seeded purchase whose Start is approved and whose Agreement is checked in this driver's gate. The Start approves
  // `approvedCeilingOs`, or the limit of the request itself without one.
  async function seedApproved(options) {
    const { id, token, liveStart, draft, plan, input, feeCeilingOs, bundle, generatedAt, vetRefs } = await seedPurchase(options);
    const intent = await buildIntent({ ...input, paidWriteFeeCeilingOs: options?.approvedCeilingOs ?? feeCeilingOs });
    const binding = { id, wallet: address, termsHash: input.view.termsHash, contentHash: input.view.terms.listing.contentHash };
    const startHandle = gate.beginStart(address, async (step, message, details) => {
      const signature = { ...binding, step, message, ...details }, sentAt = clock.now();
      const { status, json } = await boundedJson(`${publicOrigin}/portal/api/purchase/${encodeURIComponent(id)}/wallet-check`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ token, intent: liveStart.id, signature }), maxBytes: 65_536, deadlineMs: 10_000,
        accept: value => value?.id === id && value.ready === true && Object.keys(value).length === 2,
      });
      const at = clock.now();
      return status === 200 && json.ready === true && at < liveStart.expiresAt && at >= sentAt && at - sentAt < 10_000;
    });
    await gate.open(intent, { start: startHandle });
    gate.noteDelegation();
    gate.noteChallengeGeneratedAt(generatedAt);
    await gate.noteIdentity(bundle, { challengeNonce: bundle.sessionNonce });
    await gate.checkVetRefs(vetRefs, draft);
    await gate.noteAgreement(draft);

    return { id, token, liveStart, draft, plan };
  }

  // The seeded purchase after the page claimed its delivery.
  async function seedAndClaim(options) {
    const { id, token, liveStart, draft, plan } = await seedApproved(options);
    // Direct driver steps 1-3: checkedClaimContext -> /challenge -> createClaimMessage -> signCreateClaim -> /claim.
    const { intent: checkedIntent, agreementHash } = gate.checkedClaimContext();
    const { status: chStatus, json: served } = await boundedJson(`${publicOrigin}/portal/api/purchase/${encodeURIComponent(id)}/agreement-create/challenge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: canonicalValue({ token, start: liveStart.id }),
      maxBytes: 4096,
      accept: (j) => j !== null && typeof j === 'object',
    });
    assert.equal(chStatus, 200, JSON.stringify(served));
    const atSample = clock.now();
    const claimChecked = createClaimMessage(checkedIntent, served, { origin: publicOrigin, start: liveStart.id, agreementHash, now: atSample });
    assert.equal(claimChecked.message, served.message);
    assert.equal(claimChecked.deliveryId, served.delivery.id);
    assert.equal(claimChecked.requestHash, served.delivery.requestHash);
    assert.ok(claimChecked.deliveryExpires > atSample);

    const deliveryFeeCeiling = served.delivery.feeCeilingOs;
    createFeeLimit(checkedIntent, deliveryFeeCeiling);
    const signedClaim = await gate.signCreateClaim(served, {
      origin: publicOrigin,
      start: liveStart.id,
      submit: async (signature) => {
        const { status, json } = await boundedJson(`${publicOrigin}/portal/api/purchase/${encodeURIComponent(id)}/agreement-create/claim`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: canonicalValue({ token, challengeId: served.challengeId, signature, feeCeilingOs: deliveryFeeCeiling }),
          maxBytes: 98_304,
          accept: (j) => j !== null && typeof j === 'object',
        });
        assert.equal(status, 200, JSON.stringify(json));
        return json;
      },
    });
    const claimed = signedClaim.submitted;
    assert.equal(claimed.delivery.state, 'claimed');
    assert.equal(claimed.delivery.id, claimChecked.deliveryId);
    assert.equal(claimed.delivery.requestHash, claimChecked.requestHash);
    const requestText = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(claimed.request, 'base64'));
    assert.equal(canonicalJson(JSON.parse(requestText)), requestText);
    assert.equal(sha256Hex(requestText), claimChecked.requestHash);

    return { id, token, liveStart, claimed, requestText, feeCeilingOs: deliveryFeeCeiling, draft, plan };
  }

  // Start the competing call as soon as the covered CREATE enters the wallet after its HTTP check.
  function requestDuringCreate(input, options) {
    const request = session.request;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.mock.restore();
        reject(new Error('CREATE did not reach the wallet'));
      }, 10_000);
      const entry = t.mock.method(session, 'request', (first, limit) => {
        clearTimeout(timer);
        const active = request(first, limit);
        resolve(request(input, options));
        return active;
      }, { times: 1 });
      t.after(() => { clearTimeout(timer); assert.equal(entry.mock.calls[0]?.arguments[0].method, 'sendTransaction'); });
    });
  }

  return {
    h, settings, node, clock, publicOrigin, accountId, address, mnemonic, session, gate, ports, clientJournal, transportBinding, requestDuringCreate,
    indexedDB, locks, fakeClock, DriverDemos,
    journalRequests, relayRequests, claimRequests, purchaseRequests, signEvents, innerSignCalls,
    seedPurchase, seedApproved, seedAndClaim,
  };
}

// Builds a well-formed TP-1 Agreement CREATE request matching the checked draft.
export async function buildValidCreateRequest({ address, mnemonic, buyerSignature, sellerParty, jobId, draft, agreementArtifact, binding, nonce, clock }) {
  const buyerDid = `did:demos:agent:${address.slice(2)}`;
  const contentHashHex = sha256Hex(canonicalize(draft));
  const msg = `dacs-payee-bound-agreement:v1:${contentHashHex}`;
  if (!agreementArtifact && !buyerSignature) {
    const tmpBuyer = new Demos();
    await tmpBuyer.connectWallet(mnemonic, { algorithm: 'ed25519' });
    const signed = await tmpBuyer.signMessage(msg, { algorithm: 'ed25519', raw: true });
    buyerSignature = Buffer.from(signed.data.replace(/^0x/, ''), 'hex').toString('base64url');
  }
  const artifact = agreementArtifact ?? {
    ...draft,
    signatures: [
      { party: buyerDid, algorithm: 'ed25519', value: buyerSignature },
      { party: draft.parties[1].primaryClaim, algorithm: 'ed25519', value: sellerParty.signBytes(Buffer.from(msg)).toString('base64url') },
    ],
  };
  const envelopeHash = sha256Hex(canonicalize(artifact));
  const logicalAddress = `dacs3:agreement:${jobId}`;
  const programName = logicalAddress.replaceAll(':', '%3A');
  const to = 'stor-' + sha256Hex(`${address}:${programName}:${nonce}:`).slice(0, 40);
  const netBinding = {
    source: binding.source ?? 'devnet-agreement-transport/v1',
    bindingVersion: binding.bindingVersion ?? 'dacs-demos-network-binding/v1',
    network: binding.network ?? NETWORK,
    chainIdentity: binding.chainIdentity ?? CHAIN,
    pinVersion: binding.pinVersion ?? TP1_APPROVED_IDENTITY_RECORD.pinVersion,
    endpoint: binding.endpoint,
    transportAuthority: binding.transportAuthority,
    bindingId: binding.bindingId,
  };
  const metadata = { logicalAddress, contentHash: contentHashHex, envelopeHash, artifactKind: 'Agreement', networkBinding: netBinding };
  const op = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName, encoding: 'json', data: artifact, metadata, acl: { mode: 'public' }, salt: '', storageLocation: 'onchain' };
  const content = { type: 'storageProgram', from: address, to, amount: 0, nonce, timestamp: clock.now(), network: NETWORK, chainIdentity: CHAIN, data: ['storageProgram', op], transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null } };
  return { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, network: NETWORK, owner: buyerDid, artifactKind: 'Agreement', jobId, logicalAddress, contentHash: contentHashHex, envelopeHash, transaction: { content, signature: null, hash: '', status: '', blockNumber: null } };
}
