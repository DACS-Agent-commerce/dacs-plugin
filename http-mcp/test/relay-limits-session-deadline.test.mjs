// Tests for seller-session and payment deadline enforcement on relay payment grants, sign and confirm.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import express from 'express';
await import('./helpers/lift-purchase-hold.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const clientNamespace = await import('@kynesyslabs/dacs-client');
const { DEVNET_NATIVE_BINDING_PATH, DEVNET_NATIVE_RPC_PATH } = clientNamespace;
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createSignedLaneReader, createSignedRelayAdmission, PAYMENT_REPORT_MARGIN_MS, PAYMENT_WINDOW_ENDED } = await import('../src/wallet/signed-relay-admission.mjs');
const { RELAY_ACCESS_HEADER, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { transaction } = await import('../src/store/database.mjs');
const { deliveryWorld } = await import('./helpers/create-delivery-world.mjs');
const { emptyJournalOf } = await import('./helpers/empty-journal.mjs');
const { OTHER_WALLET, PUBLIC_ORIGIN, START, openHeldTransport } = await import('./helpers/relay-world.mjs');

const iso = (ms) => new Date(ms).toISOString();
const sha = (v) => createHash('sha256').update(v).digest('hex');
const payee = OTHER_WALLET;
const amountOs = '25000000000';
const feeCeilingOs = clientNamespace.PAID_WRITE_FEE_CEILING_OS;
const fees = (network_fee, rpc_fee = 0, additional_fee = 0) => ({ network_fee, rpc_fee, additional_fee, rpc_address: null });
const transfer = { nonce: 3, to: payee, amountOs, payloadDigest: 'd3'.repeat(32) };

function makePayment(from) {
  const content = {
    type: 'native', from, to: payee, amount: amountOs, nonce: 3, timestamp: START,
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

function seedPurchase(w, id, { sessionExpiresAt, handoffExpiresAt = START + 3_600_000, savedExpiresAt = START + 3_600_000, stateOverride } = {}) {
  const wallet = w.wallet.address;
  const payment = makePayment(wallet);
  const terms = {
    buyer: { accountId: 'acct-relay', wallet },
    seller: { payee },
    price: { amountOs },
    network: 'testnet',
    approvalExpiresAt: iso(handoffExpiresAt),
    protocol: { jobId: `job-${id}` },
  };
  const state = stateOverride !== undefined
    ? stateOverride
    : { protocol: { stage: 'payment', ...(sessionExpiresAt !== undefined ? { sessionCommandCapability: { expiresAt: sessionExpiresAt } } : {}) } };
  w.db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('acct-relay', 'wallet', 'acct-relay', ?)").run(iso(START));
  w.db.prepare("INSERT OR IGNORE INTO wallets VALUES (?, 'acct-relay', 'ed25519', ?, ?)").run(wallet, iso(START), `link-${id}`);
  w.db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, state, handoff_token_hash, handoff_expires_at, expires_at, created_at, updated_at)
    VALUES (?, 'acct-relay', 'purchase', ?, 'req', 'approved', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, id, canonicalize(terms), sha(canonicalize(terms)),
      typeof state === 'string' ? state : JSON.stringify(state),
      sha(id), iso(handoffExpiresAt), iso(savedExpiresAt), iso(START), iso(START));
  w.db.prepare("INSERT OR IGNORE INTO challenges VALUES (?, ?, 'approve', null, '{}', 'approval', ?, ?, null, null)").run(`ch-${id}`, `n-${id}`, iso(START), iso(handoffExpiresAt));
  w.db.prepare("INSERT INTO approvals VALUES (?, ?, ?, ?, ?, 'fixture', ?)").run(`ap-${id}`, id, `ch-${id}`, wallet, sha(canonicalize(terms)), iso(START));
  return { id, wallet, ...payment };
}

async function setup(t) {
  const w = deliveryWorld({ seed: false });
  t.after(() => w.close());
  const nodeCalls = [];
  const held = await openHeldTransport({
    feeCeilingOs,
    clock: w.clock,
    readNode: (_url, call) => {
      nodeCalls.push(call.message);
      if (call.message === 'getBlockByNumber') {
        return { result: 200, response: { number: call.data.blockNumber, status: 'confirmed', hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, content: {} } };
      }
      if (call.message === 'getAddressNonce') return { result: 200, response: 2 };
      if (call.message === 'getNetworkParameters') return { result: 200, response: { gasFee: 1 } };
      return undefined;
    },
  });
  t.after(() => held.close());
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
    now: w.clock.now,
    timeline: { record() {} },
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let tick = 0;
  const auth = () => {
    const identity = `ed25519:${w.wallet.address}`;
    const timestamp = String(w.clock.now() + ++tick);
    return { identity, timestamp, signature: w.wallet.signHex(sha(`${identity}:${timestamp}`)) };
  };
  const post = async (path, body, capability) => {
    const res = await fetch(origin + path, {
      method: 'POST',
      headers: { origin: PUBLIC_ORIGIN, 'content-type': 'application/json', [RELAY_ACCESS_HEADER]: capability, ...auth() },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const grant = (id) => transaction(w.db, () => {
    const relay = w.relayAccess.mint({ operationId: id, phases: RELAY_PHASES });
    const proof = signedAdmission.preparePaymentGrant({ operationId: id });
    const p = makePayment(w.wallet.address);
    w.db.prepare("UPDATE operations SET status='payment_handoff' WHERE id=?").run(id);
    w.db.prepare(`INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at)
      VALUES (?, 'dem-transfer', 'testnet', ?, 2, 3, ?, ?, ?, ?, ?)`).run(id, w.wallet.address, payee, amountOs, p.payload, p.payloadHash, iso(START));
    w.ops.record(id, 'payment_handoff', { nonceFence: 2, expectedNonce: 3, payloadHash: p.payloadHash });
    signedAdmission.grantPayment({ operationId: id, relay, proof });
    return { relay, payment: p };
  });
  return { w, held, signedAdmission, post, grant, nodeCalls, auth };
}

test('clock past seller session end minus margin between handoff and signature refuses signing with clear message', async (t) => {
  const ctx = await setup(t);
  const sessionEnd = START + PAYMENT_REPORT_MARGIN_MS + 10_000;
  seedPurchase(ctx.w, 'p-sign-exp', { sessionExpiresAt: sessionEnd });
  const { relay } = ctx.grant('p-sign-exp');
  const bindRes = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'bind', address: ctx.w.wallet.address }, relay.capability);
  assert.equal(bindRes.status, 200, JSON.stringify(bindRes.body));

  // Advance clock past sessionEnd - margin before signature.
  ctx.w.clock.at = sessionEnd - PAYMENT_REPORT_MARGIN_MS;
  const sigRes = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'signature', address: ctx.w.wallet.address, binding: bindRes.body.binding, transfer }, relay.capability);
  assert.equal(sigRes.status, 409, JSON.stringify(sigRes.body));
  assert.equal(sigRes.body.error, PAYMENT_WINDOW_ENDED);
  assert.match(sigRes.body.message, /time.*over/i);
  assert.match(sigRes.body.message, /nothing was paid/i);
  assert.match(sigRes.body.message, /cancel.*prepare/i);
  assert.equal(ctx.w.db.prepare('SELECT lease_hash FROM signed_relay_grants WHERE capability_hash=?').get(relay.capabilityHash).lease_hash, null);
});

test('clock past seller session end minus margin between signature and confirm refuses confirm and sends nothing', async (t) => {
  const ctx = await setup(t);
  const sessionEnd = START + PAYMENT_REPORT_MARGIN_MS + 10_000;
  seedPurchase(ctx.w, 'p-conf-exp', { sessionExpiresAt: sessionEnd });
  const { relay, payment } = ctx.grant('p-conf-exp');
  const bindRes = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'bind', address: ctx.w.wallet.address }, relay.capability);
  assert.equal(bindRes.status, 200, JSON.stringify(bindRes.body));
  const sigRes = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'signature', address: ctx.w.wallet.address, binding: bindRes.body.binding, transfer }, relay.capability);
  assert.equal(sigRes.status, 200, JSON.stringify(sigRes.body));

  ctx.w.clock.at = sessionEnd - PAYMENT_REPORT_MARGIN_MS;
  const confRes = await ctx.post(DEVNET_NATIVE_RPC_PATH, { method: 'execute', params: [{ extra: 'confirmTx', data: payment.signedTx }] }, relay.capability);
  assert.equal(confRes.status, 409, JSON.stringify(confRes.body));
  assert.equal(confRes.body.error, PAYMENT_WINDOW_ENDED);
  assert.match(confRes.body.message, /nothing was paid/i);
  assert.equal(ctx.nodeCalls.includes('confirmTx'), false);
});

test('one second before seller session end minus margin allows bind and signature', async (t) => {
  const ctx = await setup(t);
  const sessionEnd = START + PAYMENT_REPORT_MARGIN_MS + 10_000;
  seedPurchase(ctx.w, 'p-one-sec', { sessionExpiresAt: sessionEnd });
  const { relay } = ctx.grant('p-one-sec');
  const bindRes = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'bind', address: ctx.w.wallet.address }, relay.capability);
  assert.equal(bindRes.status, 200, JSON.stringify(bindRes.body));

  ctx.w.clock.at = sessionEnd - PAYMENT_REPORT_MARGIN_MS - 1_000;
  const sigRes = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'signature', address: ctx.w.wallet.address, binding: bindRes.body.binding, transfer }, relay.capability);
  assert.equal(sigRes.status, 200, JSON.stringify(sigRes.body));
  assert.ok(sigRes.body.leaseId);
});

test('missing or unreadable seller session time refuses grant', async (t) => {
  const ctx = await setup(t);
  seedPurchase(ctx.w, 'p-missing', { stateOverride: { protocol: { stage: 'payment' } } });
  assert.throws(() => ctx.grant('p-missing'), (error) => error?.causeCode === PAYMENT_WINDOW_ENDED);
  seedPurchase(ctx.w, 'p-bad', { sessionExpiresAt: 'not-a-timestamp' });
  assert.throws(() => ctx.grant('p-bad'), (error) => error?.causeCode === PAYMENT_WINDOW_ENDED);
});
