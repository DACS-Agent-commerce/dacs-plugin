// End-to-end verification that an Agreement CREATE signed by the pinned Demos
// SDK keeps its signed content key order through the mounted relay, journal,
// and installed client bridge finish (directly and after app restart).
import { createEffect } from './helpers/wallet-check.mjs';
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL(globalThis.document.baseURI);

const [
  { canonicalize, compositeVerificationAddress, createFixedPriceAgreementSigningPlan, sha256Hex },
  { TP1_APPROVED_IDENTITY_RECORD },
  { DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE, DEVNET_NATIVE_BINDING_PATH, DEVNET_NATIVE_RPC_PATH, PAID_WRITE_FEE_CEILING_OS },
  { createKeylessPurchaseSource },
  { createPurchaseWalletBridge },
  { AGREEMENT_CREATE_RELAY_BROADCAST_HEADROOM_BYTES, AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES },
  { createAgreementCreateJournal },
  { boundedJson },
  { canonicalValue, utf8Length },
  { applyIntentHooks },
  { createWalletRpcRouter, WALLET_RPC_PATH },
  { RELAY_PHASES },
  { verifyDemosSignature },
  { default: c0 },
  { openSignedInPage, startHttpsApp },
  { createFakeIndexedDb },
  { nodeTook },
  { NODE2_REVIEWED_NODE_VERSION },
  { transport: tp1Transport },
  { HOUR },
  { createFakeClock, createFakeLocks },
  { approvePayment, createRequest, issue, lane, paymentContent, signedWorld },
  { Demos, validateMnemonic },
  { saveRow },
] = await Promise.all([
  import('@kynesyslabs/dacs'),
  import('@kynesyslabs/dacs/wire'),
  import('@kynesyslabs/dacs-client'),
  import('@kynesyslabs/dacs-client/node-wallet'),
  import('@kynesyslabs/dacs-client/purchase/wallet-bridge'),
  import('../public/portal/agreement-create-limits.mjs'),
  import('../public/portal/agreement-create-journal.mjs'),
  import('../public/portal/embedded-wallet/bounded-http.mjs'),
  import('../public/portal/embedded-wallet/canonical-value.mjs'),
  import('../src/portal/intent-hooks.mjs'),
  import('../src/portal/wallet-rpc.mjs'),
  import('../src/wallet/relay-access.mjs'),
  import('../src/wallet/demos-signature.mjs'),
  import('./fixtures/c0-agreement.json', { with: { type: 'json' } }),
  import('./helpers/https-page-world.mjs'),
  import('./helpers/indexeddb-double.mjs'),
  import('./helpers/node-broadcast-answer.mjs'),
  import('./helpers/node2-reviewed-build.mjs'),
  import('./helpers/portal-tp1.mjs'),
  import('./helpers/relay-world.mjs'),
  import('./helpers/wallet-fence-doubles.mjs'),
  import('./helpers/signed-relay-world.mjs'),
  import('../public/portal/embedded-wallet/demos-runtime.mjs'),
  import('./helpers/switch-on-world.mjs'),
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

// The app with its own routers at an https origin, and a purchase page there where the wallet of `mnemonic` is signed in.
async function startMountedWorld(t, mnemonic, { networkFee = 1, rpcFee = 0 } = {}) {
  const clock = { now: () => Date.now() };
  const node = createScriptedNode(clock, { networkFee, rpcFee });
  const relayLog = [];
  const journalLog = [];
  async function exchange({ path, body }, forward) {
    const answer = await forward(), entry = { path, status: answer.status, bodyLen: body.length };
    if (path.includes('/devnet-native-wallet-')) relayLog.push({ ...entry, errorBody: answer.status !== 200 ? answer.body.toString() : null });
    else if (path.endsWith('/agreement-create/journal')) journalLog.push(entry);
    return answer;
  }
  const { h, proxy } = await startHttpsApp(t, { node, now: clock.now, exchange });
  const buyer = new Demos();
  await buyer.connectWallet(mnemonic, { algorithm: 'ed25519' });
  const { accountId } = await openSignedInPage(t, { h, proxy }, buyer);
  return { h, node, clock, accountId, publicOrigin: proxy.origin, relayLog, journalLog };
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
  const buyerMnemonic = new Demos().newMnemonic(256);
  const world = await startMountedWorld(t, buyerMnemonic);
  const { h, node, clock, accountId, publicOrigin, relayLog } = world;

  const { buyerDemos, buyerAddress, buyerDid, sellerAddress, sellerDid, draft, artifact } =
    await makeSignedAgreement({ buyerMnemonic, jobId, targetBytes });

  // Seed purchase in the app's database so delivery.walletFactoryFor(opId) accepts bridge.anchor().
  const expiresAt = new Date(clock.now() + HOUR).toISOString();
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
  saveRow(h, { operationId: opId, accountId, wallet: buyerAddress });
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
  const binding = session.bindCreateJournal(adapter, opId);
  let passAnswer;
  try {
    adapter.useLane(binding.lane);
    session.setRelayAccess(claimed.relayAccess.capability);
    passAnswer = await session.request(
      { method: 'sendTransaction', params: [JSON.parse(reqText)], effect: createEffect(opId, ports.delivery) },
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
  const buyerMnemonic = new Demos().newMnemonic(256);
  const world = await startMountedWorld(t, buyerMnemonic);
  const { h, clock, accountId, publicOrigin } = world;
  const { buyerDemos, buyerAddress, buyerDid, sellerAddress, sellerDid, draft, artifact } =
    await makeSignedAgreement({ buyerMnemonic, jobId: c0.input.jobId });

  const expiresAt = new Date(clock.now() + HOUR).toISOString();
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const terms = { buyer: { accountId, wallet: buyerAddress }, seller: { claim: sellerDid, payee: sellerAddress }, network: NETWORK, protocol: { jobId: c0.input.jobId } };
  const { operation, handoffToken: token } = h.app.services.ops.createIdempotent({
    accountId, kind: 'purchase', idempotencyKey: 'nrt-' + c0.input.jobId, request: { jobId: c0.input.jobId },
    status: 'agreement_pending', terms, termsHash: sha256Hex(canonicalize(terms)), expiresAt,
    state: { protocol: { stage: 'agreement-signing', planned: { draft, plan } } },
  });
  const opId = operation.id;
  h.app.db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(new Date(Math.max(clock.now(), Date.now()) + HOUR).toISOString(), c0.input.jobId, opId);
  saveRow(h, { operationId: opId, accountId, wallet: buyerAddress });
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
  const buyerMnemonic = new Demos().newMnemonic(256);
  const world = await startMountedWorld(t, buyerMnemonic);
  const { h, node, clock, accountId, publicOrigin } = world;
  const { buyerDemos, buyerAddress, buyerDid, sellerAddress, sellerDid, draft, artifact } =
    await makeSignedAgreement({ buyerMnemonic, jobId: c0.input.jobId });

  const expiresAt = new Date(clock.now() + HOUR).toISOString();
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const terms = { buyer: { accountId, wallet: buyerAddress }, seller: { claim: sellerDid, payee: sellerAddress }, network: NETWORK, protocol: { jobId: c0.input.jobId } };
  const { operation, handoffToken: token } = h.app.services.ops.createIdempotent({
    accountId, kind: 'purchase', idempotencyKey: 'reorder-' + c0.input.jobId, request: { jobId: c0.input.jobId },
    status: 'agreement_pending', terms, termsHash: sha256Hex(canonicalize(terms)), expiresAt,
    state: { protocol: { stage: 'agreement-signing', planned: { draft, plan } } },
  });
  const opId = operation.id;
  h.app.db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(new Date(Math.max(clock.now(), Date.now()) + HOUR).toISOString(), c0.input.jobId, opId);
  saveRow(h, { operationId: opId, accountId, wallet: buyerAddress });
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
  const binding = session.bindCreateJournal(sortingGetAdapter, opId);
  let answer;
  try {
    realAdapter.useLane(binding.lane);
    session.setRelayAccess(claimed.relayAccess.capability);
    answer = await session.request({ method: 'sendTransaction', params: [JSON.parse(reqText)], effect: createEffect(opId, ports.delivery) }, { feeCeilingOs: served.delivery.feeCeilingOs });
  } finally {
    binding.unbind();
  }
  assert.equal(answer.success, false);
  assert.equal(answer.error.code, 'outcome_unknown');
  assert.equal(answer.error.cause, 'journal_error');
  assert.equal(node.broadcasts.length, 0, 'must not broadcast when readback sorted signedTransaction.content');
});

test('largest allowed Agreement passes mounted relay check and broadcast, and one byte over the pre-sign bound is refused before signing', async (t) => {
  // 1. Largest allowed Agreement at REQUEST_LIMIT (65,536 bytes, ~193.8 KiB confirmTx and ~194.6 KiB broadcastTx
  //    with full confirmation answer wrapper) signed by real Demos.sign() passes mounted relay check and broadcast.
  const buyerDemos = new Demos();
  const buyerMnemonic = buyerDemos.newMnemonic(256);
  await buyerDemos.connectWallet(buyerMnemonic, { algorithm: 'ed25519' });
  const buyerAddress = buyerDemos.getAddress().toLowerCase();
  const s = await signedWorld(t, {
    wallet: {
      address: buyerAddress,
      claim: `did:demos:agent:${buyerAddress.slice(2)}`,
      signHex: () => { throw new Error('use real Demos wallet'); },
    },
  });
  // Make the scripted node return a realistic full confirmation answer (reference_block, gas_operation, 512 B message, custom_charges).
  const baseFetch = s.node.fetch;
  s.node.fetch = async (url, init) => {
    const res = await baseFetch(url, init);
    if (init?.body && JSON.parse(init.body).params?.[0]?.extra === 'confirmTx') {
      const json = await res.json();
      json.response.data = {
        valid: true,
        reference_block: 41,
        message: 'm'.repeat(512),
        gas_operation: { fees: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0' } },
        custom_charges: null,
        transaction: json.response.data.transaction,
      };
      return Response.json(json);
    }
    return res;
  };

  class RealSignDemos extends Demos {
    async connect(url) { this.rpc_url = url; }
    async nodeCall(m) {
      if (m === 'getAddressNonce') return 0;
      if (m === 'getLastBlockNumber') return 41;
      if (m === 'getNetworkParameters') return { networkFee: 1, rpcFee: 0 };
      if (m === 'getNetworkInfo') return { chainId: 1, forks: { osDenomination: { activated: true, activationHeight: 0 }, signatureDomain: { activated: false } } };
      throw new Error(`unexpected nodeCall ${m}`);
    }
  }
  const realDemos = new RealSignDemos();
  await realDemos.connect('http://127.0.0.1/');
  await realDemos.connectWallet(buyerMnemonic, { algorithm: 'ed25519' });

  const { request } = createRequest(s);
  const op = request.transaction.content.data[1];
  op.metadata.pad = '';
  const room = 65536 - Buffer.byteLength(canonicalize(request));
  op.metadata.pad = '"'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
  assert.equal(Buffer.byteLength(canonicalize(request)), 65536);

  s.w.db.prepare("UPDATE operations SET terms=?, job_id=? WHERE id='purchase'").run(JSON.stringify({ ...s.w.load().terms, network: NETWORK }), request.jobId);
  await s.w.send(request);
  const start = s.w.start();
  assert.ok(s.w.delivery.bindStart({ operationId: 'purchase', start }));
  const claimed = s.w.delivery.claim({ operationId: 'purchase', start, consume() {}, mintRelay() { return issue(s.w, 'create', start.expiresAt); } });
  const relay = claimed.relayAccess;
  const reqFromStore = JSON.parse(Buffer.from(claimed.request, 'base64').toString('utf8'));
  const signedTx = await realDemos.sign(structuredClone(reqFromStore.transaction), { nonce: 1 });
  assert.notEqual(JSON.stringify(signedTx.content), canonicalize(signedTx.content));

  const confirmBody = JSON.stringify({ method: 'execute', params: [{ extra: 'confirmTx', data: signedTx }] });
  assert.ok(Buffer.byteLength(confirmBody) > 190_000, `expected >190 KiB confirmTx, got ${Buffer.byteLength(confirmBody)}`);
  assert.ok(Buffer.byteLength(confirmBody) <= AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES);

  let tick = 0;
  const realHeader = async () => {
    const identity = `ed25519:${buyerAddress}`;
    const timestamp = String(s.clock.now() + ++tick);
    const sig = await realDemos.signMessage(sha256Hex(`${identity}:${timestamp}`), { algorithm: 'ed25519', raw: true });
    return { identity, timestamp, signature: sig.data.replace(/^0x/, '') };
  };

  const l = lane(s, relay);
  const bound = await l.bind({ headers: await realHeader() });
  assert.equal(bound.status, 200, JSON.stringify(bound));
  const sig = await l.signature(bound.body.binding, undefined, { headers: await realHeader() });
  assert.equal(sig.status, 200, JSON.stringify(sig));

  const confirmed = await l.confirm(signedTx, { headers: await realHeader() });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed));
  const broadcastBody = JSON.stringify({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmed.body }] });
  assert.ok(Buffer.byteLength(broadcastBody) > Buffer.byteLength(confirmBody));
  assert.ok(Buffer.byteLength(broadcastBody) <= AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES);

  const claimRes = await l.claim(sig.body.leaseId, signedTx.hash, { headers: await realHeader() });
  assert.equal(claimRes.status, 200, JSON.stringify(claimRes));
  const bcast = await l.broadcast(confirmed.body, { headers: await realHeader() });
  assert.equal(bcast.status, 200, JSON.stringify(bcast));
  assert.equal(JSON.stringify(s.node.confirms[0]), JSON.stringify(signedTx));
  assert.equal(JSON.stringify(s.node.broadcasts[0]), JSON.stringify(signedTx));

  // 2. Page pre-sign bound check: 1 byte over (AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES - AGREEMENT_CREATE_RELAY_BROADCAST_HEADROOM_BYTES)
  //    is refused before the wallet signs with zero inner signatures and a plain sentence for the buyer.
  const overMnemonic = new Demos().newMnemonic(256);
  const world = await startMountedWorld(t, overMnemonic);
  const { h, node, clock, accountId, publicOrigin } = world;
  const jobId = '1'.repeat(26);
  const logicalAddress = `dacs3:agreement:${jobId}`;
  const programName = logicalAddress.replaceAll(':', '%3A');
  const nonce = 1;
  const { buyerDemos: overDemos, buyerAddress: overAddr, buyerDid: overDid, artifact: probeArt } = await makeSignedAgreement({ buyerMnemonic: overMnemonic, jobId });
  const to = 'stor-' + sha256Hex(`${overAddr}:${programName}:${nonce}:`).slice(0, 40);
  const startupBinding = h.app.services.switchOn.startupResult.binding;
  const makeOverReq = (art, padLen) => {
    const chash = sha256Hex(canonicalize(Object.fromEntries(Object.entries(art).filter(([k]) => k !== 'signatures'))));
    const ehash = sha256Hex(canonicalize(art));
    const netBinding = {
      source: 'devnet-agreement-transport/v1',
      bindingVersion: 'dacs-demos-network-binding/v1',
      network: NETWORK,
      chainIdentity: CHAIN,
      pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
      endpoint: startupBinding.local.endpoint,
      transportAuthority: startupBinding.local.transportAuthority,
      bindingId: sha256Hex(JSON.stringify(['dacs-demos-network-binding/v1', NETWORK, CHAIN, TP1_APPROVED_IDENTITY_RECORD.pinVersion, startupBinding.local.endpoint, startupBinding.local.transportAuthority])),
      settlementPublication: {
        policy: 'dacs-settlement-publication/v1',
        artifactKind: 'SettlementEvidence',
        phase: 'pay-dem',
        railId: 'demos-native:DEM',
        phaseIndex: 2,
        authority: 'TEST-' + 'a'.repeat(padLen),
      },
    };
    const metadata = { logicalAddress, contentHash: chash, envelopeHash: ehash, artifactKind: 'Agreement', networkBinding: netBinding };
    const opObj = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: to, programName, encoding: 'json', data: art, metadata, acl: { mode: 'public' }, salt: '', storageLocation: 'onchain' };
    const content = { type: 'storageProgram', from: overAddr, to, amount: 0, nonce, timestamp: clock.now(), network: NETWORK, chainIdentity: CHAIN, data: ['storageProgram', opObj], transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null } };
    return { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, network: NETWORK, owner: overDid, artifactKind: 'Agreement', jobId, logicalAddress, contentHash: chash, envelopeHash: ehash, transaction: { content, signature: null, hash: '', status: '', blockNumber: null } };
  };
  const candidateLimit = AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES - AGREEMENT_CREATE_RELAY_BROADCAST_HEADROOM_BYTES;
  const probeDemos = new RealSignDemos();
  await probeDemos.connect('http://127.0.0.1/');
  await probeDemos.connectWallet(overMnemonic, { algorithm: 'ed25519' });
  const baseSigned = await probeDemos.sign(structuredClone(makeOverReq(probeArt, 0).transaction), { nonce });
  baseSigned.signature = { type: 'ed25519', data: '0x' + '0'.repeat(128) };
  const baseSignedBytes = utf8Length(JSON.stringify(baseSigned));
  // Each byte added to artifact repeats 2x in signed.content; each byte added to authority repeats 3x.
  // Pick artifact pad (0..2 bytes) and authority pad so signedCandidate is EXACTLY candidateLimit + 1 bytes!
  const diff = candidateLimit + 1 - baseSignedBytes;
  const artExtra = diff % 3 === 1 ? 2 : diff % 3 === 2 ? 1 : 0;
  const { draft: exactDraft, artifact: exactArt } = await makeSignedAgreement({ buyerMnemonic: overMnemonic, jobId, targetBytes: utf8Length(canonicalize(probeArt)) + artExtra });
  const exactBaseSigned = await probeDemos.sign(structuredClone(makeOverReq(exactArt, 0).transaction), { nonce });
  exactBaseSigned.signature = { type: 'ed25519', data: '0x' + '0'.repeat(128) };
  const exactDiff = candidateLimit + 1 - utf8Length(JSON.stringify(exactBaseSigned));
  assert.equal(exactDiff % 3, 0);
  const overReq = makeOverReq(exactArt, exactDiff / 3);
  const overSigned = await probeDemos.sign(structuredClone(overReq.transaction), { nonce });
  overSigned.signature = { type: 'ed25519', data: '0x' + '0'.repeat(128) };
  assert.equal(utf8Length(JSON.stringify(overSigned)), candidateLimit + 1, 'signedCandidate must be exactly 1 byte over the pre-sign bound');
  assert.ok(utf8Length(canonicalize(overReq)) <= 96 * 1024, 'must fit wallet 96 KiB request cap so pre-sign relay bound is what refuses');

  const innerSigns = [];
  class CountingDemos extends Demos {
    async connectWallet(...args) {
      await super.connectWallet(...args);
      const rawSign = this.crypto.sign.bind(this.crypto);
      this.crypto.sign = async (...sArgs) => {
        if (!this._authing) innerSigns.push(sArgs[1]);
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
  }

  // Claims the purchase with the same Agreement and a short label, so the app's relay binds and leases and the refusal comes from
  // the size check before signing.
  const expiresAt = new Date(clock.now() + HOUR).toISOString();
  const { operation: overOp, handoffToken: overToken } = h.app.services.ops.createIdempotent({
    accountId, kind: 'purchase', idempotencyKey: 'over-relay-bound', request: { jobId }, status: 'agreement_pending',
    terms: { buyer: { accountId, wallet: overAddr }, network: NETWORK, protocol: { jobId } }, termsHash: 't', expiresAt,
    state: { protocol: { stage: 'agreement-signing', planned: { draft: exactDraft, plan: createFixedPriceAgreementSigningPlan(exactDraft) } } },
  });
  h.app.db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(expiresAt, jobId, overOp.id);
  const { switchOn, clientJournal } = h.app.services;
  saveRow(h, { operationId: overOp.id, accountId, wallet: overAddr });
  switchOn.reserveEffectIds({ operationId: overOp.id, accountId, wallet: overAddr, effect: 'agreementSubmit' });
  const { delivery, starts } = switchOn.createSwitchOnEvidencePorts({ journal: clientJournal });
  const queued = await delivery.walletFactoryFor(overOp.id)().request({ method: 'sendTransaction', params: [makeOverReq(exactArt, 0)] }, { feeCeilingOs: PAID_WRITE_FEE_CEILING_OS });
  assert.equal(queued.error.code, 'outcome_unknown', JSON.stringify(queued));
  const overStart = starts.issue(h.app.services.ops.get(accountId, overOp.id), overAddr);
  const ask = async (step, body) => (await boundedJson(`${publicOrigin}/portal/api/purchase/${encodeURIComponent(overOp.id)}/agreement-create/${step}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalValue({ token: overToken, ...body }), maxBytes: 98_304, accept: (j, { status }) => status === 200,
  })).json;
  const served = await ask('challenge', { start: overStart.id });
  const claimSig = await overDemos.signMessage(served.message, { algorithm: 'ed25519', raw: false });
  const { relayAccess: relayCap, journalCapability: overJournalCap } = await ask('claim', { challengeId: served.challengeId, signature: claimSig.data, feeCeilingOs: served.delivery.feeCeilingOs });

  const overSession = createSdkWalletSession({
    DemosCtor: CountingDemos, validateMnemonic, approve: async () => true,
    transactionTransport: tp1Transport(publicOrigin),
    indexedDB: createFakeIndexedDb(), locks: createFakeLocks(), clock: createFakeClock(),
  });
  t.after(() => overSession.lock());
  await overSession.importMnemonic(overMnemonic);
  const overJournal = createAgreementCreateJournal({ purchaseId: overOp.id, token: overToken, journalCapability: overJournalCap, boundedJson });
  overJournal.useLane(overSession.bindCreateJournal(overJournal, overOp.id).lane);
  overSession.setRelayAccess(relayCap.capability);

  const beforeSigns = innerSigns.length;
  const beforeConfirms = node.confirms.length;
  const beforeBroadcasts = node.broadcasts.length;
  const overAnswer = await overSession.request(
    { method: 'sendTransaction', params: [overReq], effect: createEffect(overOp.id, delivery) },
    { feeCeilingOs: PAID_WRITE_FEE_CEILING_OS },
  );
  assert.equal(overAnswer.success, false, JSON.stringify(overAnswer));
  assert.equal(overAnswer.error.code, 'agreement_too_large', JSON.stringify(overAnswer));
  assert.match(overAnswer.error.message, /too large/i);
  assert.match(overAnswer.error.message, /nothing was signed/i);
  assert.equal(innerSigns.length, beforeSigns, 'zero inner signatures when over relay size bound');
  assert.equal(node.confirms.length, beforeConfirms, 'zero confirmations');
  assert.equal(node.broadcasts.length, beforeBroadcasts, 'zero broadcasts');
});

test('large bodies on DEVNET_NATIVE_RPC_PATH get 64 KiB limit without a live Agreement grant, and payment with Agreement grant is refused', async (t) => {
  const s = await signedWorld(t);
  const { request, content } = createRequest(s);
  s.w.db.prepare("UPDATE operations SET terms=?, job_id=? WHERE id='purchase'").run(JSON.stringify({ ...s.w.load().terms, network: NETWORK }), request.jobId);
  await s.w.send(request);
  const start = s.w.start();
  assert.ok(s.w.delivery.bindStart({ operationId: 'purchase', start }));
  const claimed = s.w.delivery.claim({ operationId: 'purchase', start, consume() {}, mintRelay() { return issue(s.w, 'create', start.expiresAt); } });
  const createRelay = claimed.relayAccess;
  const largePad = { method: 'execute', params: [{ extra: 'confirmTx', data: { pad: 'x'.repeat(70_000) } }] };
  assert.ok(Buffer.byteLength(JSON.stringify(largePad)) > 65_536);

  // 1. Without any relay permission header -> 403 before body read; with a capability that has no grant -> 413 (64 KiB cap).
  const noPerm = await s.post(DEVNET_NATIVE_RPC_PATH, largePad, {});
  assert.equal(noPerm.status, 403);
  const plainCap = s.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES, expiresAt: start.expiresAt });
  const noGrant = await s.post(DEVNET_NATIVE_RPC_PATH, largePad, { capability: plainCap.capability });
  assert.equal(noGrant.status, 413, 'capability without create grant must stay at 64 KiB limit');

  // 2. With a live Agreement permission of another purchase (foreign account or wrong wallet identity) -> 413 (64 KiB cap).
  const savedAccount = s.state.account;
  s.state.account = 'acct-other';
  const foreignAcct = await s.post(DEVNET_NATIVE_RPC_PATH, largePad, { capability: createRelay.capability });
  assert.equal(foreignAcct.status, 413, 'foreign account presenting another purchase capability must get 64 KiB answer');
  s.state.account = savedAccount;

  const wrongWalletHeaders = { ...s.header(), identity: 'ed25519:0x' + '2'.repeat(64) };
  const wrongWallet = await s.post(DEVNET_NATIVE_RPC_PATH, largePad, { capability: createRelay.capability, headers: wrongWalletHeaders });
  assert.equal(wrongWallet.status, 413, 'mismatched wallet identity must get 64 KiB answer');

  // 3. Large body on DEVNET_NATIVE_BINDING_PATH even with live Agreement permission -> 413 (64 KiB cap).
  const largeBind = await s.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'bind', address: s.wallet.address, pad: 'x'.repeat(70_000) }, { capability: createRelay.capability });
  assert.equal(largeBind.status, 413, 'binding path must stay at 64 KiB limit');

  // 4. Over-bound (> AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES) even with live Agreement permission -> 413.
  const overMax = { method: 'execute', params: [{ extra: 'confirmTx', data: { pad: 'x'.repeat(AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES) } }] };
  const overMaxRes = await s.post(DEVNET_NATIVE_RPC_PATH, overMax, { capability: createRelay.capability });
  assert.equal(overMaxRes.status, 413, 'body over AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES must return 413');

  // Verify passive lookup saved/admitted/consumed nothing: signed_relay_auth has 0 rows and grant is still unsigned!
  assert.equal(s.w.db.prepare('SELECT count(*) AS n FROM signed_relay_auth').get().n, 0, 'passive lookup must save nothing');
  assert.equal(s.w.db.prepare('SELECT lane_stage FROM signed_relay_grants WHERE capability_hash=?').get(createRelay.capabilityHash).lane_stage, 'unsigned');

  // 5. Payment call with a live Agreement permission is refused as today (403, nothing sent to node).
  const createLane = lane(s, createRelay);
  const leaseId = await createLane.lease();
  const payTx = s.signTx(paymentContent(s.wallet.address));
  const payWithCreate = await createLane.confirm(payTx);
  assert.equal(payWithCreate.status, 403, 'payment call under Agreement grant must be refused');
  assert.equal(s.node.confirms.length, 0);
  assert.equal(s.node.broadcasts.length, 0);
  assert.ok(leaseId);

  // 6. Ended (expired) Agreement permission -> 413 (64 KiB cap).
  const savedNow = s.clock.at;
  s.clock.at += 2 * HOUR;
  const expiredRes = await s.post(DEVNET_NATIVE_RPC_PATH, largePad, { capability: createRelay.capability });
  assert.equal(expiredRes.status, 413, 'expired Agreement permission must get 64 KiB answer');
  s.clock.at = savedNow;

  // 7. Payment permission (`kind === 'pay'`) -> 413 (64 KiB cap).
  const sPay = await signedWorld(t);
  const proof = sPay.w.admission.preparePaymentGrant({ operationId: 'purchase' });
  approvePayment(sPay.w);
  const payRelay = issue(sPay.w, 'pay', undefined, proof);
  const payLarge = await sPay.post(DEVNET_NATIVE_RPC_PATH, largePad, { capability: payRelay.capability });
  assert.equal(payLarge.status, 413, 'live payment permission must stay at 64 KiB limit');

  // 8. Simulated WALLET_RPC_PATH stays at 64 KiB limit.
  const express = (await import('express')).default;
  const http = await import('node:http');
  const simApp = express().use(createWalletRpcRouter({
    config: { publicOrigin: 'http://127.0.0.1', embeddedWallet: { writes: 'simulated-loopback' }, chain: { rpcUrl: 'http://127.0.0.1:1', network: 'testnet', timeoutMs: 1000 } },
    fetchImpl: async () => { throw new Error('must not fetch'); },
  }));
  const simServer = http.createServer(simApp);
  await new Promise((r) => simServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { simServer.close(r); simServer.closeAllConnections(); }));
  const simRes = await fetch(`http://127.0.0.1:${simServer.address().port}${WALLET_RPC_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(largePad),
  });
  assert.equal(simRes.status, 413, 'WALLET_RPC_PATH must stay at 64 KiB limit');
  assert.ok(content);
});

test('DEVNET_NATIVE_RPC_PATH keeps the 64 KiB limit when only the grant hash differs or while writes are stopped', async (t) => {
  const s = await signedWorld(t);
  const { request } = createRequest(s);
  s.w.db.prepare("UPDATE operations SET terms=?, job_id=? WHERE id='purchase'").run(JSON.stringify({ ...s.w.load().terms, network: NETWORK }), request.jobId);
  await s.w.send(request);
  const start = s.w.start();
  assert.ok(s.w.delivery.bindStart({ operationId: 'purchase', start }));
  const claimed = s.w.delivery.claim({ operationId: 'purchase', start, consume() {}, mintRelay() { return issue(s.w, 'create', start.expiresAt); } });
  const createRelay = claimed.relayAccess;
  const largePad = { method: 'execute', params: [{ extra: 'confirmTx', data: { pad: 'x'.repeat(70_000) } }] };
  assert.ok(Buffer.byteLength(JSON.stringify(largePad)) > 65_536);

  // Control: with the live Agreement CREATE grant intact and writes open, the body passes the 64 KiB parser limit.
  const openLarge = await s.post(DEVNET_NATIVE_RPC_PATH, largePad, { capability: createRelay.capability });
  assert.equal(openLarge.status, 403, 'intact live grant passes the 64 KiB limit before admission checks');

  // While writes are stopped, a large body gets 413 without reading the account, and a small body gets 409 writes_stopped.
  let accountReads = 0;
  let currentAccount = 'acct-relay';
  Object.defineProperty(s.state, 'account', {
    configurable: true,
    get() { accountReads += 1; return currentAccount; },
    set(value) { currentAccount = value; },
  });
  s.state.stopped = true;
  const stoppedLarge = await s.post(DEVNET_NATIVE_RPC_PATH, largePad, { capability: createRelay.capability });
  assert.deepEqual([stoppedLarge.status, accountReads], [413, 0], 'stopped large body gets 413 without reading the account');
  const stoppedSmall = await s.post(DEVNET_NATIVE_RPC_PATH, { method: 'execute', params: [{ extra: 'confirmTx', data: {} }] }, { capability: createRelay.capability });
  assert.deepEqual([stoppedSmall.status, stoppedSmall.body.error], [409, 'writes_stopped']);
  assert.equal(accountReads, 0, 'stopped signed request reads no account');
  s.state.stopped = false;

  // With only the grant's approved_hash changed, a large body returns 413 (64 KiB limit).
  const originalHash = s.w.db.prepare('SELECT approved_hash FROM signed_relay_grants WHERE capability_hash=?').get(createRelay.capabilityHash).approved_hash;
  s.w.db.prepare('UPDATE signed_relay_grants SET approved_hash=? WHERE capability_hash=?').run('f'.repeat(64), createRelay.capabilityHash);
  const hashMismatch = await s.post(DEVNET_NATIVE_RPC_PATH, largePad, { capability: createRelay.capability });
  assert.equal(hashMismatch.status, 413, 'grant with differing approved_hash must stay at 64 KiB limit');
  // Restoring only approved_hash passes the 64 KiB parser limit again.
  s.w.db.prepare('UPDATE signed_relay_grants SET approved_hash=? WHERE capability_hash=?').run(originalHash, createRelay.capabilityHash);
  const restoredLarge = await s.post(DEVNET_NATIVE_RPC_PATH, largePad, { capability: createRelay.capability });
  assert.equal(restoredLarge.status, 403, 'restoring approved_hash passes the 64 KiB limit again');
  assert.equal(s.w.db.prepare('SELECT count(*) AS n FROM signed_relay_auth').get().n, 0, 'no authentication recorded');
});
