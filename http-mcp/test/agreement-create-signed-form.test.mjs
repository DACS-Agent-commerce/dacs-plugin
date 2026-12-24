// End-to-end verification that an Agreement CREATE signed by the pinned Demos
// SDK keeps its signed content key order through the mounted relay, journal,
// and installed client bridge finish (directly and after app restart).
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL(globalThis.document.baseURI);

const [
  { canonicalize, compositeVerificationAddress, contentHash, createFixedPriceAgreementSigningPlan, sha256Hex },
  { TP1_APPROVED_IDENTITY_RECORD },
  { PAID_WRITE_FEE_CEILING_OS },
  { createKeylessPurchaseSource },
  { createPurchaseWalletBridge },
  { createAgreementCreateJournal },
  { boundedJson },
  { canonicalValue, utf8Length },
  { applyIntentHooks },
  { createAgreementCreateRouter },
  { createPortalRouter },
  { verifyDemosSignature },
  { default: c0 },
  { createFakeIndexedDb },
  { nodeTook },
  { NODE2_REVIEWED_NODE_VERSION },
  { transport: tp1Transport },
  { HOUR },
  { switchOnHarness },
  { createFakeClock, createFakeLocks },
  { Demos, validateMnemonic },
] = await Promise.all([
  import('@kynesyslabs/dacs'),
  import('@kynesyslabs/dacs/wire'),
  import('@kynesyslabs/dacs-client'),
  import('@kynesyslabs/dacs-client/node-wallet'),
  import('@kynesyslabs/dacs-client/purchase/wallet-bridge'),
  import('../public/portal/agreement-create-journal.mjs'),
  import('../public/portal/embedded-wallet/bounded-http.mjs'),
  import('../public/portal/embedded-wallet/canonical-value.mjs'),
  import('../src/portal/intent-hooks.mjs'),
  import('../src/portal/agreement-create-routes.mjs'),
  import('../src/portal/routes.mjs'),
  import('../src/wallet/demos-signature.mjs'),
  import('./fixtures/c0-agreement.json', { with: { type: 'json' } }),
  import('./helpers/indexeddb-double.mjs'),
  import('./helpers/node-broadcast-answer.mjs'),
  import('./helpers/node2-reviewed-build.mjs'),
  import('./helpers/portal-tp1.mjs'),
  import('./helpers/relay-world.mjs'),
  import('./helpers/switch-on-world.mjs'),
  import('./helpers/wallet-fence-doubles.mjs'),
  import('../public/portal/embedded-wallet/demos-runtime.mjs'),
]);

const portalDir = new URL('../public/portal/', import.meta.url);
const hookedSdkSource = applyIntentHooks(fileURLToPath(portalDir)).get('embedded-wallet/sdk-provider.mjs').body.toString()
  .replaceAll("from './", "from '" + new URL('embedded-wallet/', portalDir).href)
  .replaceAll("from '../", "from '" + portalDir.href);
const { createSdkWalletSession } = await import('data:text/javascript;base64,' + Buffer.from(hookedSdkSource).toString('base64'));

const CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const NETWORK = TP1_APPROVED_IDENTITY_RECORD.network;

// Scripted TP-1 node: answers reads, confirmTx, broadcastTx, inclusion status and storage-program readback.
// Records the exact JSON text received for confirmTx and broadcastTx so the test verifies wire bytes verbatim.
function createScriptedNode(clock, { networkFee = 1, rpcFee = 0 } = {}) {
  const blockTimestamp = Math.floor(clock.now() / 1000);
  const node = {
    chainIdentity: CHAIN,
    nonce: 0,
    reads: [],
    confirmBodies: [],
    broadcastBodies: [],
    confirms: [],
    broadcasts: [],
    applied: new Map(),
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
    const rawBody = typeof init.body === 'string' ? init.body : Buffer.from(init.body).toString('utf8');
    const call = JSON.parse(rawBody).params?.[0] ?? {};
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
    if (message === 'getTransactionStatus') {
      return ok(node.applied.has(data.hash) ? { state: 'included', blockNumber: 42 } : { state: 'unknown' });
    }
    if (message === 'getTxByHash') {
      return node.applied.has(data.hash)
        ? ok({ ...node.applied.get(data.hash), status: 'confirmed', blockNumber: 42 })
        : Response.json({ result: 400, response: 'not found' });
    }
    if (call.extra === 'confirmTx') {
      node.confirmBodies.push(rawBody);
      node.confirms.push(structuredClone(call.data));
      return ok({ data: { valid: true, message: 'accepted', gas_operation: null, transaction: call.data } });
    }
    if (call.extra === 'broadcastTx') {
      node.broadcastBodies.push(rawBody);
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

// Boots the real app with mounted relay, journal, and evidence routes over HTTPS publicOrigin.
async function startMountedWorld(t, { networkFee = 1, rpcFee = 0 } = {}) {
  const clock = { now: () => Date.now() };
  const node = createScriptedNode(clock, { networkFee, rpcFee });
  const accountId = 'acct_signed_form';
  const publicOrigin = 'https://127.0.0.1:18443';
  const { h } = await switchOnHarness(t, {
    node,
    env: { DACS_INTENT_APPROVAL: 'on', DACS_TRUST_PROXY: '1' },
    settings: { publicOrigin, allowInsecureLocalhost: true, trustProxy: true, embeddedWallet: { writes: 'testnet-tp1' } },
    appOptions: {
      now: clock.now,
      routerFactories: {
        portal: (opts) => createPortalRouter({
          ...opts,
          requestAccount: async () => accountId,
          nativeTransportFor: async (access, request) => {
            if (request.phase === 'rpc') { request.check = () => {}; return opts.signedTransport; }
            return opts.nativeTransportFor(access, request);
          },
        }),
        agreementCreate: createAgreementCreateRouter,
      },
    },
  });

  const savedFetch = globalThis.fetch;
  const savedLocation = globalThis.location;
  const targetOrigin = new URL(publicOrigin);
  const relayLog = [];
  const journalLog = [];

  globalThis.fetch = async (input, init = {}) => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const fullUrl = rawUrl.startsWith('/') ? publicOrigin + rawUrl : rawUrl;
    const url = new URL(fullUrl);
    const headers = new Headers(init.headers);
    if (url.origin === publicOrigin && !headers.has('origin')) headers.set('origin', publicOrigin);
    let fetchTarget = fullUrl;
    if (url.origin === targetOrigin.origin && targetOrigin.origin !== h.origin) {
      headers.set('x-forwarded-proto', 'https');
      headers.set('x-forwarded-host', targetOrigin.host);
      headers.set('connection', 'close');
      fetchTarget = h.origin + url.pathname + url.search;
    }
    const resp = await savedFetch(fetchTarget, { ...init, headers });
    if (url.pathname.includes('/devnet-native-wallet-')) {
      const bodyLen = typeof init.body === 'string' ? Buffer.byteLength(init.body) : 0;
      relayLog.push({ path: url.pathname, status: resp.status, bodyLen, errorBody: resp.status !== 200 ? await resp.clone().text() : null });
    } else if (url.pathname.endsWith('/agreement-create/journal')) {
      journalLog.push({ path: url.pathname, status: resp.status, bodyLen: typeof init.body === 'string' ? Buffer.byteLength(init.body) : 0 });
    }
    return resp;
  };
  globalThis.location = new URL(`${publicOrigin}/portal/purchase/pur_signed_form`);
  t.after(() => {
    globalThis.fetch = savedFetch;
    if (savedLocation === undefined) delete globalThis.location; else globalThis.location = savedLocation;
  });

  return { h, node, clock, accountId, publicOrigin, relayLog, journalLog };
}

// Builds a real-shaped payee-bound Agreement signed by generated buyer and seller keys.
// When `targetBytes` is set, pads deliverable.schemaUrl with escaped quotes to reach `targetBytes`.
async function makeSignedAgreement({ buyerMnemonic, jobId, targetBytes = null }) {
  const buyerDemos = new Demos();
  await buyerDemos.connectWallet(buyerMnemonic, { algorithm: 'ed25519' });
  const buyerAddress = buyerDemos.getAddress().toLowerCase();
  const buyerDid = `did:demos:agent:${buyerAddress.slice(2)}`;

  const sellerDemos = new Demos();
  await sellerDemos.connectWallet(sellerDemos.newMnemonic(256), { algorithm: 'ed25519' });
  const sellerAddress = sellerDemos.getAddress().toLowerCase();
  const sellerDid = `did:demos:agent:${sellerAddress.slice(2)}`;

  const parties = [
    { role: 'buyer', primaryClaim: buyerDid, bundleHash: 'e'.repeat(64), vetRecordRef: { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, buyerDid) }, contentHash: 'f'.repeat(64) } },
    { role: 'seller', primaryClaim: sellerDid, bundleHash: 'e'.repeat(64), vetRecordRef: { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, sellerDid) }, contentHash: 'f'.repeat(64) } },
  ];
  const deliverable = { deliverableType: 'storage-program', hash: 'd'.repeat(64), schemaUrl: 'https://schema.invalid/agreement' };
  const draft = {
    payeeBoundAgreementVersion: '1',
    derivedFromPattern: 'fixed-price',
    jobId,
    listingRef: { listingId: c0.input.verifiedListing.pin.listingId, version: c0.input.verifiedListing.pin.version, contentHash: c0.input.verifiedListing.pin.contentHash },
    generatedAt: c0.input.generatedAt - 1,
    parties,
    terms: {
      deliverable,
      deadline: c0.input.generatedAt - 1 + 3_600_000,
      price: { currency: 'DEM', amount: '2.5' },
      rail: { railId: 'demos-native:DEM', railVersion: 1 },
      payoutBindings: [{ payeeAddress: sellerAddress, phaseIndex: 2, railId: 'demos-native:DEM' }],
    },
  };
  if (targetBytes !== null) {
    const placeholderSigs = parties.map(({ primaryClaim }) => ({ party: primaryClaim, algorithm: 'ed25519', value: 'x'.repeat(86) }));
    const remaining = targetBytes - utf8Length(canonicalize({ ...draft, signatures: placeholderSigs }));
    assert.ok(remaining >= 0, `targetBytes ${targetBytes} smaller than base draft`);
    deliverable.schemaUrl += '"'.repeat(Math.floor(remaining / 2)) + 'x'.repeat(remaining % 2);
  }
  const agreeMsg = `dacs-payee-bound-agreement:v1:${sha256Hex(canonicalize(draft))}`;
  const [bSig, sSig] = await Promise.all([
    buyerDemos.signMessage(agreeMsg, { algorithm: 'ed25519', raw: true }),
    sellerDemos.signMessage(agreeMsg, { algorithm: 'ed25519', raw: true }),
  ]);
  const artifact = {
    ...draft,
    signatures: [
      { party: buyerDid, algorithm: 'ed25519', value: Buffer.from(bSig.data.replace(/^0x/, ''), 'hex').toString('base64url') },
      { party: sellerDid, algorithm: 'ed25519', value: Buffer.from(sSig.data.replace(/^0x/, ''), 'hex').toString('base64url') },
    ],
  };
  if (targetBytes !== null) assert.equal(utf8Length(canonicalize(artifact)), targetBytes);
  return { buyerDemos, buyerAddress, buyerDid, sellerAddress, sellerDid, draft, artifact };
}

// Runs the real Agreement CREATE flow end-to-end with real Demos.sign() (no sorting),
// mounted relay, server journal, installed client bridge finish, and direct + restart readback.
async function runRealSignedAgreementFlow(t, { targetBytes = null, jobId = c0.input.jobId } = {}) {
  const world = await startMountedWorld(t);
  const { h, node, clock, accountId, publicOrigin, relayLog } = world;

  const buyerMnemonic = new Demos().newMnemonic(256);
  const { buyerDemos, buyerAddress, buyerDid, sellerAddress, sellerDid, draft, artifact } =
    await makeSignedAgreement({ buyerMnemonic, jobId, targetBytes });

  // Seed purchase in the app's database so delivery.walletFactoryFor(opId) accepts bridge.anchor().
  const at = new Date(clock.now()).toISOString();
  const expiresAt = new Date(clock.now() + HOUR).toISOString();
  h.app.db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, at);
  h.app.db.prepare("INSERT OR IGNORE INTO wallets VALUES (?, ?, 'ed25519', ?, ?)").run(buyerAddress, accountId, at, `linked-${buyerAddress}`);
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const terms = {
    buyer: { accountId, wallet: buyerAddress },
    seller: { claim: sellerDid, payee: sellerAddress },
    network: NETWORK,
    protocol: { jobId },
  };
  const { operation, handoffToken: token } = h.app.services.ops.createIdempotent({
    accountId,
    kind: 'purchase',
    idempotencyKey: `signed-form-${jobId}`,
    request: { jobId },
    status: 'agreement_pending',
    terms,
    termsHash: sha256Hex(canonicalize(terms)),
    expiresAt,
    state: { protocol: { stage: 'agreement-signing', planned: { draft, plan } } },
  });
  const opId = operation.id;
  const handoffExpiresAt = new Date(Math.max(clock.now(), Date.now()) + HOUR).toISOString();
  h.app.db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(handoffExpiresAt, jobId, opId);
  h.app.services.switchOn.reserveEffectIds({ operationId: opId, accountId, wallet: buyerAddress, effect: 'agreementSubmit' });

  const openedSources = [];
  t.after(async () => { for (const src of openedSources.splice(0).reverse()) await src.close(); });
  const makeBridge = async () => {
    const { switchOn, clientJournal } = h.app.services;
    const ports = switchOn.createSwitchOnEvidencePorts({ journal: clientJournal });
    const { sourceCapability } = await createKeylessPurchaseSource({
      admission: { binding: switchOn.startupResult.binding, currentLocal: switchOn.owner.currentLocal },
      owner: switchOn.owner,
      journal: clientJournal,
      stopped: () => false,
      feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
    });
    openedSources.push(sourceCapability);
    return createPurchaseWalletBridge({
      walletFactory: () => ({
        rpcUrl: sourceCapability.pins.endpoint,
        network: sourceCapability.pins.network,
        journal: clientJournal,
        sourceCapability,
        requestWallet: ports.delivery.walletFactoryFor(opId),
      }),
    });
  };
  const bridgeInput = {
    writer: buyerDid,
    logicalAddress: `dacs3:agreement:${jobId}`,
    artifactKind: 'Agreement',
    artifact,
  };

  // 1. Client bridge queues the unsigned CREATE handoff.
  const bridge = await makeBridge();
  const anchored = await bridge.anchor(bridgeInput, PAID_WRITE_FEE_CEILING_OS);
  assert.equal(anchored.status, 'indeterminate');
  assert.equal(anchored.code, 'outcome_unknown');

  // 2. Claim through the real mounted challenge and claim routes.
  const ports = h.app.services.switchOn.createSwitchOnEvidencePorts({ journal: h.app.services.clientJournal });
  const liveStart = ports.starts.issue(h.app.services.ops.get(accountId, opId), buyerAddress);
  const { status: chStatus, json: served } = await boundedJson(`${publicOrigin}/portal/api/purchase/${encodeURIComponent(opId)}/agreement-create/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: canonicalValue({ token, start: liveStart.id }),
    maxBytes: 4096,
    accept: (j, { status }) => status === 200 && Boolean(j?.challengeId),
  });
  assert.equal(chStatus, 200);
  const claimSig = await buyerDemos.signMessage(served.message, { algorithm: 'ed25519', raw: false });
  const { status: clStatus, json: claimed } = await boundedJson(`${publicOrigin}/portal/api/purchase/${encodeURIComponent(opId)}/agreement-create/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: canonicalValue({ token, challengeId: served.challengeId, signature: claimSig.data, feeCeilingOs: served.delivery.feeCeilingOs }),
    maxBytes: 98_304,
    accept: (j, { status }) => status === 200 && j?.delivery?.state === 'claimed',
  });
  assert.equal(clStatus, 200);
  const reqText = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(claimed.request, 'base64'));
  assert.equal(sha256Hex(reqText), claimed.delivery.requestHash);

  // 3. Real Demos.sign() with NO sorting of tx.content anywhere.
  let signCalls = 0;
  let signedFromDemos = null;
  class RealDemos extends Demos {
    async connect(url) { this.rpc_url = url; }
    async sign(tx, opts) {
      signCalls += 1;
      const result = await super.sign(tx, opts);
      signedFromDemos = structuredClone(result);
      return result;
    }
  }

  const session = createSdkWalletSession({
    DemosCtor: RealDemos,
    validateMnemonic,
    approve: async () => true,
    transactionTransport: tp1Transport(publicOrigin),
    indexedDB: createFakeIndexedDb(),
    locks: createFakeLocks(),
    clock: createFakeClock(),
  });
  t.after(() => session.lock());
  await session.importMnemonic(buyerMnemonic);

  const adapter = createAgreementCreateJournal({ purchaseId: opId, token, journalCapability: claimed.journalCapability, boundedJson });
  const binding = session.bindCreateJournal(adapter);
  let passAnswer;
  try {
    adapter.useLane(binding.lane);
    session.setRelayAccess(claimed.relayAccess.capability);
    passAnswer = await session.request(
      { method: 'sendTransaction', params: [JSON.parse(reqText)], effect: { operationId: opId } },
      { feeCeilingOs: served.delivery.feeCeilingOs },
    );
  } finally {
    binding.unbind();
  }

  assert.equal(passAnswer.success, true, `pass failed: ${JSON.stringify({ passAnswer, reqKeys: Object.keys(JSON.parse(reqText).transaction.content), signedKeys: signedFromDemos && Object.keys(signedFromDemos.content), reqFrom: JSON.parse(reqText).transaction.content.from, signedFrom: signedFromDemos?.content?.from, reqTo: JSON.parse(reqText).transaction.content.to, relayLog, refusedLogs: h.logs.filter((l) => l.includes('refused')) })}`);
  assert.equal(signCalls, 1, 'must sign exactly once');
  assert.equal(node.confirms.length, 1, 'must confirm exactly once');
  assert.equal(node.broadcasts.length, 1, 'must broadcast exactly once');

  // Verify the real Demos.sign() key order was genuinely unsorted and preserved verbatim to the node.
  const signedJson = JSON.stringify(signedFromDemos);
  assert.notEqual(JSON.stringify(signedFromDemos.content), canonicalize(signedFromDemos.content),
    'real Demos.sign() output must not be pre-sorted');
  assert.equal(JSON.stringify(node.confirms[0]), signedJson, 'node confirmTx must receive exact signed bytes');
  assert.equal(JSON.stringify(node.broadcasts[0]), signedJson, 'node broadcastTx must receive exact signed bytes');

  const walletKey = 'sr2/wallet/' + binding.lane;

  const verifyReadback = async (label, currentBridge) => {
    const directRow = await h.app.services.clientJournal.get(walletKey);
    const httpRow = await adapter.get(binding.lane);
    assert.ok(directRow, `${label}: journal row present`);
    assert.ok(httpRow, `${label}: HTTP readback row present`);

    for (const [source, row] of [['journal', directRow], ['http', httpRow]]) {
      const contentText = JSON.stringify(row.signedTransaction.content);
      assert.equal(sha256Hex(contentText), signedFromDemos.hash, `${label} (${source}): hash must match readback content order`);
      assert.equal(verifyDemosSignature({ address: buyerAddress, message: signedFromDemos.hash, signature: row.signedTransaction.signature.data }), true,
        `${label} (${source}): signature must verify over readback content hash`);
      assert.equal(contentText, JSON.stringify(signedFromDemos.content), `${label} (${source}): exact signed content key order preserved`);
    }

    const currentPorts = h.app.services.switchOn.createSwitchOnEvidencePorts({ journal: h.app.services.clientJournal });
    assert.equal(await currentPorts.delivery.hasReadbackHash({ operationId: opId, wallet: buyerAddress, hash: signedFromDemos.hash }), true,
      `${label}: delivery.hasReadbackHash must accept kept signed form`);

    const resumed = await currentBridge.resume(bridgeInput);
    assert.equal(resumed.status, 'native-read-visible', `${label}: bridge.resume failed: ${JSON.stringify(resumed)}`);
    assert.equal(resumed.plan.stage, 'verified', `${label}: plan must be verified`);
    assert.equal(resumed.plan.transactionHash, signedFromDemos.hash, `${label}: verified hash matches`);

    const finished = await h.app.services.clientJournal.get(walletKey);
    assert.equal(finished.stage, 'broadcast-accepted', `${label}: journal stage broadcast-accepted`);
    assert.equal(finished.observation, 'native-read-visible', `${label}: journal observation native-read-visible`);
    assert.equal(sha256Hex(JSON.stringify(finished.signedTransaction.content)), signedFromDemos.hash,
      `${label}: finished journal record keeps signed content order`);
    assert.equal(await currentBridge.verifyReceipt({ receipt: finished.anchorReceipt, ...bridgeInput, expectedWriter: buyerDid }), 'valid',
      `${label}: portable receipt must verify valid`);

    assert.equal(signCalls, 1, `${label}: nothing signed twice`);
    assert.equal(node.confirms.length, 1, `${label}: nothing confirmed twice`);
    assert.equal(node.broadcasts.length, 1, `${label}: nothing broadcast twice`);
    return { status: resumed.status, stage: resumed.plan.stage, transactionHash: resumed.plan.transactionHash, receiptHash: finished.anchorReceipt.transactionRef.value };
  };

  // 4. Direct readback and finish.
  const directState = await verifyReadback('direct', bridge);

  // 5. Restart the app over the same data directory and read back again.
  for (const src of openedSources.splice(0).reverse()) await src.close();
  await h.restart();
  const restartedBridge = await makeBridge();
  const restartedState = await verifyReadback('after-restart', restartedBridge);
  assert.deepEqual(restartedState, directState, 'direct and post-restart readbacks must reach the exact same state');

  return { world, signedFromDemos, directState, restartedState };
}

test('Agreement CREATE signed by pinned Demos.sign() keeps signed content key order through relay, journal, client finish, and restart', async (t) => {
  await runRealSignedAgreementFlow(t, { targetBytes: null });
});

test('non-roundtripping key order is refused before signing or sending, and tampered or sorted-only stored records stay held', async (t) => {
  // 1. Browser canonicalValue + adapter refuse a form whose key order would not survive JSON.parse (number-like keys moved).
  const nonRoundTrip = new Proxy({ a: 1, '0': 2 }, { ownKeys: () => ['a', '0'] });
  assert.throws(() => canonicalValue({ content: nonRoundTrip }, new Set([nonRoundTrip])), TypeError);

  const calls = [];
  const adapter = createAgreementCreateJournal({
    purchaseId: 'pur_nrt',
    token: 'tok_nrt',
    journalCapability: 'c'.repeat(43),
    boundedJson: async () => { calls.push(1); throw new Error('must not post'); },
  });
  adapter.useLane('["demos-testnet","chain","0x00"]');
  await assert.rejects(
    () => adapter.put('["demos-testnet","chain","0x00"]', { stage: 'broadcast-started', signedTransaction: { content: nonRoundTrip } }),
    { code: 'journal_error' },
  );
  assert.equal(calls.length, 0, 'non-roundtripping content must not send any HTTP request');

  // 2. Server refuses raw HTTP journal put whose signedTransaction.content has number-like keys out of JSON.parse order,
  //    and refuses tampered / legacy-sorted records as unreadable (409 evidence_conflict, never null) while hasReadbackHash stays readable.
  const world = await startMountedWorld(t);
  const { h, clock, accountId, publicOrigin } = world;
  const buyerMnemonic = new Demos().newMnemonic(256);
  const { buyerDemos, buyerAddress, buyerDid, sellerAddress, sellerDid, draft, artifact } =
    await makeSignedAgreement({ buyerMnemonic, jobId: c0.input.jobId });

  const at = new Date(clock.now()).toISOString();
  const expiresAt = new Date(clock.now() + HOUR).toISOString();
  h.app.db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, at);
  h.app.db.prepare("INSERT OR IGNORE INTO wallets VALUES (?, ?, 'ed25519', ?, ?)").run(buyerAddress, accountId, at, `linked-${buyerAddress}`);
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const terms = { buyer: { accountId, wallet: buyerAddress }, seller: { claim: sellerDid, payee: sellerAddress }, network: NETWORK, protocol: { jobId: c0.input.jobId } };
  const { operation, handoffToken: token } = h.app.services.ops.createIdempotent({
    accountId, kind: 'purchase', idempotencyKey: 'nrt-' + c0.input.jobId, request: { jobId: c0.input.jobId },
    status: 'agreement_pending', terms, termsHash: sha256Hex(canonicalize(terms)), expiresAt,
    state: { protocol: { stage: 'agreement-signing', planned: { draft, plan } } },
  });
  const opId = operation.id;
  h.app.db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(new Date(Math.max(clock.now(), Date.now()) + HOUR).toISOString(), c0.input.jobId, opId);
  h.app.services.switchOn.reserveEffectIds({ operationId: opId, accountId, wallet: buyerAddress, effect: 'agreementSubmit' });

  const { switchOn, clientJournal } = h.app.services;
  const ports = switchOn.createSwitchOnEvidencePorts({ journal: clientJournal });
  const { sourceCapability } = await createKeylessPurchaseSource({
    admission: { binding: switchOn.startupResult.binding, currentLocal: switchOn.owner.currentLocal },
    owner: switchOn.owner, journal: clientJournal, stopped: () => false, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
  });
  t.after(() => sourceCapability.close());
  const bridge = createPurchaseWalletBridge({
    walletFactory: () => ({ rpcUrl: sourceCapability.pins.endpoint, network: sourceCapability.pins.network, journal: clientJournal, sourceCapability, requestWallet: ports.delivery.walletFactoryFor(opId) }),
  });
  await bridge.anchor({ writer: buyerDid, logicalAddress: `dacs3:agreement:${c0.input.jobId}`, artifactKind: 'Agreement', artifact }, PAID_WRITE_FEE_CEILING_OS);

  const liveStart = ports.starts.issue(h.app.services.ops.get(accountId, opId), buyerAddress);
  const { json: served } = await boundedJson(`${publicOrigin}/portal/api/purchase/${encodeURIComponent(opId)}/agreement-create/challenge`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalValue({ token, start: liveStart.id }), maxBytes: 4096, accept: (j, { status }) => status === 200,
  });
  const claimSig = await buyerDemos.signMessage(served.message, { algorithm: 'ed25519', raw: false });
  const { json: claimed } = await boundedJson(`${publicOrigin}/portal/api/purchase/${encodeURIComponent(opId)}/agreement-create/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: canonicalValue({ token, challengeId: served.challengeId, signature: claimSig.data, feeCeilingOs: served.delivery.feeCeilingOs }),
    maxBytes: 98_304, accept: (j, { status }) => status === 200,
  });

  const journalUrl = `${publicOrigin}/portal/api/purchase/${encodeURIComponent(opId)}/agreement-create/journal`;
  const laneStr = JSON.stringify([NETWORK, CHAIN, buyerAddress]);
  const rawBadOrder = `{"lane":${JSON.stringify(laneStr)},"op":"put","record":{"approved":{},"hash":"${'a'.repeat(64)}","lane":${JSON.stringify(laneStr)},"nonce":1,"signedTransaction":{"content":{"a":1,"0":2},"hash":"${'a'.repeat(64)}"},"stage":"broadcast-started"},"token":${JSON.stringify(token)}}`;
  const badRes = await fetch(journalUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dacs-create-journal': claimed.journalCapability },
    body: rawBadOrder,
  });
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).error, 'invalid_request');

  // 3. Real Demos.sign() tx stored as a legacy sorted event (without kept key order):
  //    hasReadbackHash stays readable as today, while journal get refuses 409 evidence_conflict (keeps lane held, never returns null).
  class LocalDemos extends Demos {
    async connect(url) { this.rpc_url = url; }
    async nodeCall(m) {
      if (m === 'getAddressNonce') return 0;
      if (m === 'getLastBlockNumber') return 41;
      if (m === 'getNetworkParameters') return { networkFee: 1, rpcFee: 0 };
      if (m === 'getNetworkInfo') return { chainId: 7, forks: { osDenomination: { activated: true, activationHeight: 0 }, signatureDomain: { activated: false } } };
    }
  }
  const ld = new LocalDemos();
  await ld.connect('http://127.0.0.1/');
  await ld.connectWallet(buyerMnemonic, { algorithm: 'ed25519' });
  const reqObj = JSON.parse(Buffer.from(claimed.request, 'base64').toString('utf8'));
  const realSigned = await ld.sign(structuredClone(reqObj.transaction), { nonce: 1 });
  assert.notEqual(JSON.stringify(realSigned.content), canonicalize(realSigned.content));

  const legacyRecord = {
    lane: laneStr, stage: 'broadcast-started', nonce: 1, hash: realSigned.hash,
    signedTransaction: realSigned,
    approved: {
      logicalAddress: reqObj.logicalAddress, contentHash: reqObj.contentHash, envelopeHash: reqObj.envelopeHash, nonce: 1,
      debit: { storageFeeOs: '1000000000', gasOs: '1000000000', networkFeeOs: '1000000000', rpcFeeOs: '0', additionalFeeOs: '0', totalOs: '3000000000' },
    },
  };
  // Simulate an older DB row stored via canonicalize(body) without kept key order.
  h.app.db.prepare('INSERT INTO agreement_create_events VALUES (?, 1, ?, ?, ?)').run(
    claimed.delivery.id, 'browser-stage',
    canonicalize({ stage: 'broadcast-started', hash: realSigned.hash, nonce: 1, lane: laneStr, record: legacyRecord }),
    new Date(clock.now()).toISOString(),
  );
  assert.equal(await ports.delivery.hasReadbackHash({ operationId: opId, wallet: buyerAddress, hash: realSigned.hash }), true,
    'legacy sorted event stays readable in hasReadbackHash');
  const getLegacy = await fetch(journalUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dacs-create-journal': claimed.journalCapability },
    body: canonicalValue({ token, op: 'get', lane: laneStr }),
  });
  assert.equal(getLegacy.status, 409, 'legacy sorted record without kept form must stay held, never return null');
  assert.equal((await getLegacy.json()).error, 'evidence_conflict');

  // 4. Tampered event whose signed content hashes to a different Agreement (same key order, valid self-hash, wrong Agreement data) is also refused 409, never null.
  const wrongTx = structuredClone(realSigned);
  wrongTx.content.data[1].data.jobId = 'wrong-job-id';
  wrongTx.hash = sha256Hex(JSON.stringify(wrongTx.content));
  const wrongRecord = { ...legacyRecord, hash: wrongTx.hash, signedTransaction: wrongTx };
  h.app.db.prepare('DELETE FROM agreement_create_events WHERE delivery_id = ?').run(claimed.delivery.id);
  h.app.db.prepare('INSERT INTO agreement_create_events VALUES (?, 1, ?, ?, ?)').run(
    claimed.delivery.id, 'browser-stage',
    JSON.stringify({ stage: 'broadcast-started', hash: wrongTx.hash, nonce: 1, lane: laneStr, record: wrongRecord }),
    new Date(clock.now()).toISOString(),
  );
  const getWrong = await fetch(journalUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dacs-create-journal': claimed.journalCapability },
    body: canonicalValue({ token, op: 'get', lane: laneStr }),
  });
  assert.equal(getWrong.status, 409, 'mismatched Agreement in kept form must be refused as unreadable, never null');
  assert.equal((await getWrong.json()).error, 'evidence_conflict');
});

test('browser read-after-put refuses reordered signedTransaction.content with journal_error and zero broadcasts', async (t) => {
  const world = await startMountedWorld(t);
  const { h, node, clock, accountId, publicOrigin } = world;
  const buyerMnemonic = new Demos().newMnemonic(256);
  const { buyerDemos, buyerAddress, buyerDid, sellerAddress, sellerDid, draft, artifact } =
    await makeSignedAgreement({ buyerMnemonic, jobId: c0.input.jobId });

  const at = new Date(clock.now()).toISOString();
  const expiresAt = new Date(clock.now() + HOUR).toISOString();
  h.app.db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)").run(accountId, accountId, at);
  h.app.db.prepare("INSERT OR IGNORE INTO wallets VALUES (?, ?, 'ed25519', ?, ?)").run(buyerAddress, accountId, at, `linked-${buyerAddress}`);
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const terms = { buyer: { accountId, wallet: buyerAddress }, seller: { claim: sellerDid, payee: sellerAddress }, network: NETWORK, protocol: { jobId: c0.input.jobId } };
  const { operation, handoffToken: token } = h.app.services.ops.createIdempotent({
    accountId, kind: 'purchase', idempotencyKey: 'reorder-' + c0.input.jobId, request: { jobId: c0.input.jobId },
    status: 'agreement_pending', terms, termsHash: sha256Hex(canonicalize(terms)), expiresAt,
    state: { protocol: { stage: 'agreement-signing', planned: { draft, plan } } },
  });
  const opId = operation.id;
  h.app.db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(new Date(Math.max(clock.now(), Date.now()) + HOUR).toISOString(), c0.input.jobId, opId);
  h.app.services.switchOn.reserveEffectIds({ operationId: opId, accountId, wallet: buyerAddress, effect: 'agreementSubmit' });

  const { switchOn, clientJournal } = h.app.services;
  const ports = switchOn.createSwitchOnEvidencePorts({ journal: clientJournal });
  const { sourceCapability } = await createKeylessPurchaseSource({
    admission: { binding: switchOn.startupResult.binding, currentLocal: switchOn.owner.currentLocal },
    owner: switchOn.owner, journal: clientJournal, stopped: () => false, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
  });
  t.after(() => sourceCapability.close());
  const bridge = createPurchaseWalletBridge({
    walletFactory: () => ({ rpcUrl: sourceCapability.pins.endpoint, network: sourceCapability.pins.network, journal: clientJournal, sourceCapability, requestWallet: ports.delivery.walletFactoryFor(opId) }),
  });
  await bridge.anchor({ writer: buyerDid, logicalAddress: `dacs3:agreement:${c0.input.jobId}`, artifactKind: 'Agreement', artifact }, PAID_WRITE_FEE_CEILING_OS);

  const liveStart = ports.starts.issue(h.app.services.ops.get(accountId, opId), buyerAddress);
  const { json: served } = await boundedJson(`${publicOrigin}/portal/api/purchase/${encodeURIComponent(opId)}/agreement-create/challenge`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalValue({ token, start: liveStart.id }), maxBytes: 4096, accept: (j, { status }) => status === 200,
  });
  const claimSig = await buyerDemos.signMessage(served.message, { algorithm: 'ed25519', raw: false });
  const { json: claimed } = await boundedJson(`${publicOrigin}/portal/api/purchase/${encodeURIComponent(opId)}/agreement-create/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: canonicalValue({ token, challengeId: served.challengeId, signature: claimSig.data, feeCeilingOs: served.delivery.feeCeilingOs }),
    maxBytes: 98_304, accept: (j, { status }) => status === 200,
  });
  const reqText = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(claimed.request, 'base64'));

  class RealDemos extends Demos { async connect(url) { this.rpc_url = url; } }
  const session = createSdkWalletSession({
    DemosCtor: RealDemos, validateMnemonic, approve: async () => true,
    transactionTransport: tp1Transport(publicOrigin), indexedDB: createFakeIndexedDb(), locks: createFakeLocks(), clock: createFakeClock(),
  });
  t.after(() => session.lock());
  await session.importMnemonic(buyerMnemonic);

  const realAdapter = createAgreementCreateJournal({ purchaseId: opId, token, journalCapability: claimed.journalCapability, boundedJson });
  let sawPut = false;
  const sortingGetAdapter = {
    ...realAdapter,
    async put(l, rec) { sawPut = true; return realAdapter.put(l, rec); },
    async get(l) {
      const rec = await realAdapter.get(l);
      if (sawPut && rec?.signedTransaction?.content) {
        return { ...rec, signedTransaction: { ...rec.signedTransaction, content: JSON.parse(canonicalize(rec.signedTransaction.content)) } };
      }
      return rec;
    },
  };
  const binding = session.bindCreateJournal(sortingGetAdapter);
  let answer;
  try {
    realAdapter.useLane(binding.lane);
    session.setRelayAccess(claimed.relayAccess.capability);
    answer = await session.request({ method: 'sendTransaction', params: [JSON.parse(reqText)], effect: { operationId: opId } }, { feeCeilingOs: served.delivery.feeCeilingOs });
  } finally {
    binding.unbind();
  }
  assert.equal(answer.success, false);
  assert.equal(answer.error.code, 'outcome_unknown');
  assert.equal(answer.error.cause, 'journal_error');
  assert.equal(node.broadcasts.length, 0, 'must not broadcast when readback sorted signedTransaction.content');
});
