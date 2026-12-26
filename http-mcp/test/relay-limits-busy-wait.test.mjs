// Tests for busy-wait handling when one buyer waits on the shared node connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import express from 'express';
await import('./helpers/lift-purchase-hold.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const clientNamespace = await import('@kynesyslabs/dacs-client');
const { DEVNET_NATIVE_BINDING_PATH } = clientNamespace;
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createSignedLaneReader, createSignedRelayAdmission } = await import('../src/wallet/signed-relay-admission.mjs');
const { RELAY_ACCESS_HEADER, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { transaction } = await import('../src/store/database.mjs');
const { deliveryWorld } = await import('./helpers/create-delivery-world.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { emptyJournalOf } = await import('./helpers/empty-journal.mjs');
const { OTHER_WALLET, PUBLIC_ORIGIN, START, openHeldTransport } = await import('./helpers/relay-world.mjs');

const iso = (ms) => new Date(ms).toISOString();
const sha = (v) => createHash('sha256').update(v).digest('hex');
const payee = OTHER_WALLET;
const amountOs = '25000000000';
const feeCeilingOs = clientNamespace.PAID_WRITE_FEE_CEILING_OS;
const fees = (network_fee, rpc_fee = 0, additional_fee = 0) => ({ network_fee, rpc_fee, additional_fee, rpc_address: null });
const transfer = { nonce: 3, to: payee, amountOs, payloadDigest: 'd3'.repeat(32) };

function makePayment(from, nonce = 3) {
  const content = {
    type: 'native', from, to: payee, amount: amountOs, nonce, timestamp: START,
    data: ['native', { nativeOperation: 'send', args: [payee, amountOs] }],
    transaction_fee: fees(0),
  };
  const tx = { content, signature: null, hash: '', status: '', blockNumber: null };
  const payload = JSON.stringify(tx);
  const edit = (operation, account, amount, type = 'balance') => ({ type, operation, account, amount, txhash: '', isRollback: false });
  const signedContent = {
    ...content,
    from_ed25519_address: from,
    reference_block: 41,
    gcr_edits: [edit('remove', from, amountOs), edit('add', payee, amountOs), edit('remove', from, 1), edit('add', from, 1, 'nonce')],
    transaction_fee: fees(1),
  };
  const signedTx = { content: signedContent, signature: { type: 'ed25519', data: 'fixture' }, hash: sha(JSON.stringify(signedContent)), status: '', blockNumber: null };
  return { payload, payloadHash: sha(canonicalize(JSON.parse(payload))), signedTx };
}

function seedPurchase(w, id, wallet) {
  const expiresAt = START + 3_600_000;
  const terms = {
    buyer: { accountId: 'acct-relay', wallet: wallet.address },
    seller: { payee },
    price: { amountOs },
    network: 'testnet',
    approvalExpiresAt: iso(expiresAt),
    protocol: { jobId: `job-${id}` },
  };
  w.db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('acct-relay', 'wallet', 'acct-relay', ?)").run(iso(START));
  w.db.prepare("INSERT OR IGNORE INTO wallets VALUES (?, 'acct-relay', 'ed25519', ?, ?)").run(wallet.address, iso(START), `link-${id}`);
  w.db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, state, handoff_token_hash, handoff_expires_at, expires_at, created_at, updated_at)
    VALUES (?, 'acct-relay', 'purchase', ?, 'req', 'approved', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, id, canonicalize(terms), sha(canonicalize(terms)),
      JSON.stringify({ protocol: { stage: 'payment', sessionCommandCapability: { expiresAt } } }),
      sha(id), iso(expiresAt), iso(expiresAt), iso(START), iso(START));
  w.db.prepare("INSERT OR IGNORE INTO challenges VALUES (?, ?, 'approve', null, '{}', 'approval', ?, ?, null, null)").run(`ch-${id}`, `n-${id}`, iso(START), iso(expiresAt));
  w.db.prepare("INSERT INTO approvals VALUES (?, ?, ?, ?, ?, 'fixture', ?)").run(`ap-${id}`, id, `ch-${id}`, wallet.address, sha(canonicalize(terms)), iso(START));
}

function grantPayment(w, signedAdmission, id, wallet) {
  return transaction(w.db, () => {
    const relay = w.relayAccess.mint({ operationId: id, phases: RELAY_PHASES });
    const proof = signedAdmission.preparePaymentGrant({ operationId: id });
    const p = makePayment(wallet.address);
    w.db.prepare("UPDATE operations SET status='payment_handoff' WHERE id=?").run(id);
    w.db.prepare(`INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at)
      VALUES (?, 'dem-transfer', 'testnet', ?, 2, 3, ?, ?, ?, ?, ?)`).run(id, wallet.address, payee, amountOs, p.payload, p.payloadHash, iso(START));
    w.ops.record(id, 'payment_handoff', { nonceFence: 2, expectedNonce: 3, payloadHash: p.payloadHash });
    signedAdmission.grantPayment({ operationId: id, relay, proof });
    return { relay, payment: p };
  });
}

async function setup(t, { busyWaitMs = 200 } = {}) {
  const w = deliveryWorld({ seed: false });
  t.after(() => w.close());
  const gate = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const signedBroadcasts = [];
  const held = await openHeldTransport({
    feeCeilingOs,
    clock: w.clock,
    readNode: (_url, call) => {
      if (call.message === 'getBlockByNumber') {
        return { result: 200, response: { number: call.data.blockNumber, status: 'confirmed', hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, content: {} } };
      }
      if (call.message === 'getAddressNonce') return { result: 200, response: 2 };
      if (call.message === 'getNetworkParameters') return { result: 200, response: { gasFee: 1 } };
      if (call.message === 'getTransactionStatus') {
        entered.resolve();
        return gate.promise.then(() => ({ result: 200, response: { state: 'included', blockNumber: 42 } }));
      }
      if (call.message === 'confirmTx') {
        return { result: 200, response: { data: { valid: true, transaction: signedBroadcasts.at(-1) } } };
      }
      return undefined;
    },
  });
  t.after(() => { gate.resolve(); return held.close(); });
  const signedLane = createSignedLaneReader({ db: w.db });
  const signedAdmission = createSignedRelayAdmission({
    db: w.db,
    relayAccess: w.relayAccess,
    accounts: w.accounts,
    delivery: w.delivery,
    signedLane,
    registeredNativeTransport: held.transport,
    journalOf: emptyJournalOf,
    currentBinding: () => ({ current: true, binding: {} }),
    stopped: () => false,
    clientNamespace,
    feeCeilingOs,
    now: w.clock.now,
  });
  const app = express();
  app.use(createPortalRouter({
    config: { publicOrigin: PUBLIC_ORIGIN, sdkPurchases: 'on' },
    db: w.db,
    accounts: w.accounts,
    challenges: w.challenges,
    purchases: w.purchases,
    operations: w.ops,
    relayAccess: w.relayAccess,
    requestAccount: async () => 'acct-relay',
    createDelivery: w.delivery,
    nativeTransportFor: async () => held.transport,
    nativeProfile: { profile: 'devnet-native' },
    signedAdmission,
    signedTransport: held.transport,
    busyWaitMs,
    now: w.clock.now,
    timeline: { record() {} },
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let tick = 0;
  const auth = (wallet) => {
    const identity = `ed25519:${wallet.address}`;
    const timestamp = String(w.clock.now() + ++tick);
    return { identity, timestamp, signature: wallet.signHex(sha(`${identity}:${timestamp}`)) };
  };
  const post = async (path, body, capability, wallet) => {
    const res = await fetch(origin + path, {
      method: 'POST',
      headers: { origin: PUBLIC_ORIGIN, 'content-type': 'application/json', [RELAY_ACCESS_HEADER]: capability, ...auth(wallet) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { w, held, signedLane, signedAdmission, post, origin, auth, gate, entered, signedBroadcasts };
}

test('while buyer A holds a signature lease, buyer B bind is refused as busy within the limit, stays unsigned, and works after A ends', async (t) => {
  const ctx = await setup(t, { busyWaitMs: 250 });
  const walletA = ctx.w.wallet;
  const walletB = createEphemeralWallet();
  seedPurchase(ctx.w, 'buyer-a', walletA);
  seedPurchase(ctx.w, 'buyer-b', walletB);
  const a = grantPayment(ctx.w, ctx.signedAdmission, 'buyer-a', walletA);
  const b = grantPayment(ctx.w, ctx.signedAdmission, 'buyer-b', walletB);

  // Buyer A binds and takes a signature lease (holding the shared node connection).
  const aBind = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'bind', address: walletA.address }, a.relay.capability, walletA);
  assert.equal(aBind.status, 200, JSON.stringify(aBind.body));
  const aSig = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'signature', address: walletA.address, binding: aBind.body.binding, transfer }, a.relay.capability, walletA);
  assert.equal(aSig.status, 200, JSON.stringify(aSig.body));
  assert.ok(aSig.body.leaseId);

  // Buyer B calls bind while A holds the connection: refused as busy inside the deadline, lane stays unsigned.
  const started = Date.now();
  const bRefused = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'bind', address: walletB.address }, b.relay.capability, walletB);
  const elapsed = Date.now() - started;
  assert.equal(bRefused.status, 409, JSON.stringify(bRefused.body));
  assert.equal(bRefused.body.error, 'relay_busy');
  assert.ok(elapsed < 2_000, `expected fast busy refusal, got ${elapsed}ms`);
  assert.equal(ctx.signedLane({ operationId: 'buyer-b', kind: 'pay' }), 'unsigned');
  assert.equal(ctx.w.db.prepare('SELECT count(*) AS n FROM signed_relay_auth WHERE capability_hash=?').get(b.relay.capabilityHash).n, 0);
  assert.equal(ctx.w.db.prepare('SELECT lease_hash FROM signed_relay_grants WHERE capability_hash=?').get(b.relay.capabilityHash).lease_hash, null);

  // B can still be cancelled while unsigned (nothing signed or leased).
  assert.equal(ctx.w.db.prepare('SELECT lane_stage FROM signed_relay_grants WHERE capability_hash=?').get(b.relay.capabilityHash).lane_stage, 'unsigned');

  // Once buyer A's lease ends (release or expiry past leaseMs), buyer B can bind and sign once.
  ctx.w.clock.at += 31_000;
  // Advance past A's 30s lease without passing seller session expiry (which is +1h).
  const bBind = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'bind', address: walletB.address }, b.relay.capability, walletB);
  assert.equal(bBind.status, 200, JSON.stringify(bBind.body));
  const bSig = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'signature', address: walletB.address, binding: bBind.body.binding, transfer }, b.relay.capability, walletB);
  assert.equal(bSig.status, 200, JSON.stringify(bSig.body));
  assert.equal(ctx.signedLane({ operationId: 'buyer-b', kind: 'pay' }), 'signed');
});

test('a bind aborted by the client while waiting marks nothing', async (t) => {
  const ctx = await setup(t, { busyWaitMs: 5_000 });
  const walletA = ctx.w.wallet;
  const walletB = createEphemeralWallet();
  seedPurchase(ctx.w, 'abort-a', walletA);
  seedPurchase(ctx.w, 'abort-b', walletB);
  const a = grantPayment(ctx.w, ctx.signedAdmission, 'abort-a', walletA);
  const b = grantPayment(ctx.w, ctx.signedAdmission, 'abort-b', walletB);

  const aBind = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'bind', address: walletA.address }, a.relay.capability, walletA);
  const aSig = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'signature', address: walletA.address, binding: aBind.body.binding, transfer }, a.relay.capability, walletA);
  assert.equal(aSig.status, 200);

  const controller = new AbortController();
  const pending = fetch(ctx.origin + DEVNET_NATIVE_BINDING_PATH, {
    method: 'POST',
    signal: controller.signal,
    headers: { origin: PUBLIC_ORIGIN, 'content-type': 'application/json', [RELAY_ACCESS_HEADER]: b.relay.capability, ...ctx.auth(walletB) },
    body: JSON.stringify({ phase: 'bind', address: walletB.address }),
  });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ctx.signedLane({ operationId: 'abort-b', kind: 'pay' }), 'unsigned');
  assert.equal(ctx.w.db.prepare('SELECT count(*) AS n FROM signed_relay_auth WHERE capability_hash=?').get(b.relay.capabilityHash).n, 0);
});
