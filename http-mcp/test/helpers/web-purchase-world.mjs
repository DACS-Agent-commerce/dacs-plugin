import './lift-purchase-hold.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const client = await import('@kynesyslabs/dacs-client');
const { createKeylessPurchaseSource } = await import('@kynesyslabs/dacs-client/node-wallet');
const { openInstalledPurchases } = await import('./installed-purchases.mjs');
const { installedBridge } = await import('./create-delivery-world.mjs');
const { buyerRequests, lane, fee } = await import('./signed-relay-world.mjs');
const { PUBLIC_ORIGIN, RPC_PATH } = await import('./relay-world.mjs');
const { nodeTook } = await import('./node-broadcast-answer.mjs');
const { createPortalRouter } = await import('../../src/portal/routes.mjs');
const { clientLaneReader } = await import('../../src/sdk/switch-on.mjs');
const { createRecoveryRows, watchClosings } = await import('../../src/sdk/purchase-recovery.mjs');
const { createConfirmedCopyReader, createSignedLaneReader, createSignedRelayAdmission } = await import('../../src/wallet/signed-relay-admission.mjs');
const { createDemosChainReader, readNode } = await import('../../src/sdk/chain-reader.mjs');
const { RELAY_PHASES } = await import('../../src/wallet/relay-access.mjs');
const { createLaneView, walletLane } = await import('../../src/portal/agreement-create-lane.mjs');
const { nativePayloadDigest } = await import(new URL('./wallet/payload-helpers.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));

const accountId = 'buyer';
const currentBindingDigest = () => sha256Hex('binding');
const envelope = (response, result = 200, extra = null) => ({ response, result, require_reply: false, extra });

// Keep the real seller, transport, approvals and two orders of the installed-client
// fixture. The node records each send.
function blocks(w) {
  const { node, clock, held: { transport: { pins } } } = w, read = node.readNode;
  const blockHash = n => n ? sha256Hex('block-' + n) : pins.chainIdentity;
  Object.assign(node, { head: 7, sent: [], signatures: [], confirmations: [] });
  node.readNode = (url, call) => {
    const { message, data, extra } = call;
    if (extra === 'confirmTx') {
      node.confirmations.push(data);
      return envelope({ data: { valid: true, transaction: data, reference_block: node.head, gas_operation: null } });
    }
    if (extra === 'broadcastTx') {
      const tx = data.response.data.transaction;
      node.sent.push(tx.hash);
      node.include(tx);
      return nodeTook(tx);
    }
    if (message === 'getNetworkInfo') return envelope({ chainId: 1, nodeVersion: { version: node.version ?? '1.0.0-rc.33' }, forks: {
      referenceBlockRoom10: { activated: true }, osDenomination: { activated: true, activationHeight: 0 },
      nonceEnforcement: { activated: true, activationHeight: 0 }, signatureDomain: { activated: false } } });
    if (message === 'getLastBlockNumber') return envelope(node.head);
    if (message === 'getNetworkParameters') return envelope({ networkFee: 1, rpcFee: 0, additionalFee: 0 });
    if (message === 'getTransactionHistory') return envelope([]);
    const answer = read(url, call);
    if (message === 'getBlockByNumber') {
      const n = data.blockNumber;
      const content = answer?.response?.content ?? { ordered_transactions: [], timestamp: Math.floor(clock.now() / 1000) };
      return envelope({ number: n, status: 'confirmed', hash: blockHash(n), content: n ? { ...content, previousHash: blockHash(n - 1) } : {},
        validation_data: { chainIdentity: pins.chainIdentity } });
    }
    if (message === 'getTransactionStatus' && answer.response.state === 'unknown') {
      return envelope({ state: 'unknown', checkedThroughBlock: node.head }, 404, { reason: 'not_found' });
    }
    if (message === 'getTxByHash' && !answer.response) return envelope(null, 404, { reason: 'not_found', checkedThroughBlock: node.head });
    if (url.pathname.startsWith('/storage-program/') && !answer.success) return Response.json({ success: false, errorCode: 'NOT_FOUND' }, { status: 404 });
    return answer?.result ? envelope(answer.response) : answer;
  };
}

export async function web({ world, held, journal, chain, buyer, now }) {
  const { db, ops, delivery, gates, accounts } = world, { owner, admission } = held;
  const openSource = journal => createKeylessPurchaseSource({ admission, owner, journal,
    stopped: () => false, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS });
  const { sourceCapability: transport } = await openSource(journal);
  const { endpoint, network } = transport.pins;
  const rows = createRecoveryRows({ db, now }), signedLane = createSignedLaneReader({ db, now });
  gates.deliveryIdFor = id => rows.get(id).delivery_id;
  gates.followStart = rows.followStart;
  accounts.walletLinkGeneration = address => db.prepare('SELECT link_challenge_id FROM wallets WHERE address=?').get(address)?.link_challenge_id;
  watchClosings({ ops, rows, logger: world.logger });
  const { networkIdentity, getTransactionFees, getAddressBalance, getAddressNonce } = chain;
  const copy = createConfirmedCopyReader({ db, wallet: buyer.address });
  const reader = createDemosChainReader({ rpcUrl: endpoint, network, fetchImpl: owner.fetchImpl,
    chainReads: { ...transport.chainReader(), networkIdentity, getTransactionFees, getAddressBalance, getAddressNonce, evidenceMode: 'public-chain-read' },
    confirmedCopy: copy,
    transactionStatus: (hash, options) => readNode(transport, 'getTransactionStatus', { hash }, options?.signal) });
  Object.assign(chain, { rpcOrigin: new URL(endpoint).origin, evidenceMode: 'public-chain-read',
    observeTransfer: reader.observeTransfer, observePurchaseTransfer: reader.observePurchaseTransfer,
    observePassiveTransfer: reader.observePassiveTransfer, getTransaction: reader.getTransaction });
  return { rows, close: transport.close, protocol: { nativeAgreementPayment: transport, signedLane: clientLaneReader(signedLane), walletAgreement: { rpcUrl: endpoint, network, journal,
    bridgeFor: operation => installedBridge(world, { transport }, operation.id, journal), sourceCapability: transport,
    readAgreementDelivery: delivery.releaseRecord } } };
}

export async function setup(t, session = web) {
  let close;
  t.after(async () => close?.());
  const w = await openInstalledPurchases(t, { sharedJournal: true, web: session });
  const { buyer, purchase, second, opened, clock, node, held } = w, { address } = buyer, now = clock.now;
  blocks(w);
  await new Promise(resolve => setTimeout(resolve, Math.max(0, clock.at - Date.now())));
  close = async () => {
    if (!w.server) return;
    await new Promise(resolve => { w.server.close(resolve); w.server.closeAllConnections(); });
    await w.transport.close();
    await opened.session.close();
    w.server = null;
  };
  async function mount() {
    const { db, ops, world, session: { rows }, journal, signedLane, service } = opened;
    const { relayAccess, accounts, delivery, logger } = world, feeCeilingOs = client.PAID_WRITE_FEE_CEILING_OS;
    const stopped = () => false, { nativeTransport } = await client.createKeylessSignedRelayTransport({
      admission: held.admission, owner: held.owner, journal, stopped, feeCeilingOs });
    w.transport = nativeTransport;
    const admission = opened.admission = createSignedRelayAdmission({ db, relayAccess, accounts, delivery, signedLane,
      registeredNativeTransport: nativeTransport, currentBinding: () => ({ current: true, binding: held.admission.binding }),
      stopped, clientNamespace: client, feeCeilingOs, journalOf: () => journal, now });
    const endPurchase = () => assert.fail('unexpected unsigned release');
    const purchases = { ...service, portalEvidence: operation => service.portalEvidence(operation.id, ops.handoffTokenFor(operation.id)) };
    const router = createPortalRouter({ config: { publicOrigin: PUBLIC_ORIGIN }, db, logger, purchases, now, relayAccess,
      requestAccount: async () => accountId, operations: ops, accounts, timeline: { record() {} }, createDelivery: delivery,
      endPurchase, journal, nativeProfile: {}, nativeTransportFor: async () => assert.fail('unexpected signing source'),
      signedAdmission: admission, signedTransport: nativeTransport, signedLane });
    w.drain = () => router.drainPurchasePolls();
    const server = w.server = http.createServer(express().use(router));
    // A slow journal drain can outlast an idle socket shared by RPC and polling.
    server.maxRequestsPerSocket = 1;
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  }
  await mount();

  for (const { id } of [purchase, second]) opened.session.rows.create({ operationId: id, accountId, wallet: address, accounts: opened.world.accounts, currentBindingDigest });
  // RPC authentication uses wall time even while the test chain stands still.
  const requests = buyerRequests({ wallet: () => buyer, clock: Date, origin: () => 'http://127.0.0.1:' + w.server.address().port, publicOrigin: PUBLIC_ORIGIN });
  const edit = (type, operation, account, amount) => ({ type, operation, account, amount, isRollback: false, txhash: '' });
  // The seeded orders start after prepare. Reproduce its write reservation
  // and verifier evidence before the host claims the CREATE.
  async function prepare(order, valuesDigest) {
    const { terms, state } = order.read();
    const { buildAnchorWrite } = await import(new URL('./dacs/protocol-purchases.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
    if (valuesDigest) state.protocol.sessionBegin.approvalSnapshot.valuesDigest = valuesDigest;
    const anchorWrite = buildAnchorWrite({ network: terms.network, from: address, nonceFence: node.nonceOf(address), jobId: order.jobId });
    opened.ops.transition(order.id, 'agreement_pending', 'agreement_pending', { event: 'test_prepared',
      state: { preparedVerification: { evidence: { chainMode: terms.domain.mode } }, protocol: { ...state.protocol, anchorWrite } } });
  }
  async function send(order, create) {
    const { id } = order, { world, journal, admission } = opened, { delivery, starts, relayAccess } = world;
    let relay, content, transfer, deliveryId, request;
    if (create) {
      if (!order.read().state.protocol.anchorWrite) await prepare(order);
      await delivery.askClient({ operationId: id, journal, ask: order.submit, readBack: order.read });
      const start = starts.issue(order.read(), address);
      assert.equal(delivery.bindStart({ operationId: id, start }), true, JSON.stringify(order.read().state.protocol.attempts));
      const claim = delivery.claim({ operationId: id, start, consume() {}, mintRelay() {
        const grant = relayAccess.mint({ operationId: id, phases: RELAY_PHASES, expiresAt: start.expiresAt });
        admission.grantCreate({ operationId: id, relay: grant, issuer: 'claim' });
        return grant;
      } });
      relay = claim.relayAccess;
      deliveryId = claim.delivery.id;
      const bytes = opened.db.prepare('SELECT request_bytes FROM agreement_create_deliveries WHERE operation_id=?').get(id).request_bytes;
      request = JSON.parse(Buffer.from(bytes));
      content = structuredClone(request.transaction.content);
      content.amount = '0';
    } else {
      const answer = await order.approve();
      relay = answer.relay;
      content = structuredClone(answer.payload.content);
      transfer = { nonce: content.nonce, to: content.to, amountOs: opened.coordinates.get(id).amountOs, payloadDigest: await nativePayloadDigest(content) };
    }
    const steps = lane({ ...requests, wallet: buyer }, relay), leaseId = await steps.lease(transfer);
    const variables = content.data[1], cost = String(Math.ceil(Buffer.byteLength(canonicalize(variables.data ?? {})) / 10240) * 1e9);
    const storage = { type: 'storageProgram', target: content.to, isRollback: false, txhash: '',
      context: { operation: variables.operation, sender: address, data: { variables, metadata: variables.metadata } } };
    Object.assign(content, { from: address, from_ed25519_address: address, reference_block: node.head, transaction_fee: fee(),
      gcr_edits: [edit('balance', 'remove', address, create ? cost : content.amount), create ? storage : edit('balance', 'add', content.to, content.amount),
        edit('balance', 'remove', address, '1000000000'), edit('nonce', 'add', address, 1)] });
    const hash = sha256Hex(JSON.stringify(content)), name = create ? ['create', id] : ['pay', id, content.nonce];
    const save = patch => requests.post(RPC_PATH, { method: 'saveKey', lane: JSON.stringify(name), leaseId, hash, content,
      referenceBlock: content.reference_block, ...patch }, { capability: relay.capability });
    const mark = await save();
    assert.equal(mark.status, 200, JSON.stringify(mark.body));
    assert.equal(JSON.stringify(mark.body.content), JSON.stringify(content));
    const issued = opened.db.prepare('SELECT data FROM operation_events WHERE operation_id=? AND type=?').get(id, 'web_key_issued_' + name[0]);
    const key = opened.db.prepare("SELECT k.* FROM signed_relay_keys k JOIN signed_relay_grants g USING (capability_hash) WHERE operation_id=? AND kind=?").get(id, name[0]);
    assert.deepEqual(JSON.parse(issued.data), { source: 'host-issued-content', contentHash: sha256Hex(JSON.stringify(mark.body.content)),
      referenceBlock: content.reference_block, capabilityHash: key.capability_hash, leaseHash: sha256Hex(leaseId), nonce: content.nonce, keyCalledAt: key.key_called_at, ...(!create && { content }) });
    const tx = requests.signTx(mark.body.content);
    tx.signature.data = '0x' + tx.signature.data;
    node.signatures.push(hash);
    const confirmed = await steps.confirm(tx);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    assert.equal((await steps.claim(leaseId, hash)).status, 200);
    const sent = await steps.broadcast(confirmed.body);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    node.head++;
    if (create) {
      const name = walletLane({ ...held.transport.pins, address }), view = createLaneView({ journal });
      await view.withWalletLock(name, () => view.put(name, { lane: name, stage: 'broadcast-accepted', signedTransaction: tx, hash,
        approved: { ...request, nonce: content.nonce }, nonce: content.nonce, signatureDomain: { activated: false, chainId: null } }));
      delivery.appendEvent({ deliveryId, kind: 'browser-stage', body: { stage: 'broadcast-accepted', hash, nonce: content.nonce,
        record: { stage: 'broadcast-accepted', signedTransaction: tx } } });
      await order.recheck();
      assert.equal(order.status(), 'awaiting_approval', JSON.stringify(order.read().state.protocol.attempts));
      node.head++;
    } else {
      await order.report({ success: true, txHash: hash });
      assert.equal(order.status(), 'settled_verified');
    }
    return tx;
  }
  async function reviewPrior() {
    const { createPaidOrderCheck } = await import(new URL('./dacs/open-paid-orders.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
    const { db, ops, service } = opened, { id: operationId, token } = second;
    const review = createPaidOrderCheck({ db, ops }).list(second.read());
    assert.deepEqual(review.map(row => row.operationId), [purchase.id]);
    await service.acknowledgePaidOrders({ operationId, token, operationIds: [purchase.id] }, review);
  }
  async function settle(order) {
    const before = [node.signatures.length, node.sent.length];
    await send(order, true);
    const payment = await send(order, false);
    assert.deepEqual(order.history('settled_verified').map(event => event.txHash), [payment.hash]);
    assert.deepEqual([node.signatures.length, node.sent.length], before.map(n => n + 2));
  }
  return Object.assign(w, { settle, reviewPrior });
}
