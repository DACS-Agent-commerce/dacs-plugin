// Tests for relay wallet journal capacity checks across the real routes and database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import express from 'express';
await import('./helpers/lift-purchase-hold.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const clientNamespace = await import('@kynesyslabs/dacs-client');
const { DEVNET_NATIVE_BINDING_PATH } = clientNamespace;
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createSignedLaneReader, createSignedRelayAdmission } = await import('../src/wallet/signed-relay-admission.mjs');
const { RELAY_ACCESS_HEADER, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { transaction } = await import('../src/store/database.mjs');
const { deliveryWorld } = await import('./helpers/create-delivery-world.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { OTHER_WALLET, PUBLIC_ORIGIN, openHeldTransport, testClock } = await import('./helpers/relay-world.mjs');
const {
  JOURNAL_FULL_CODE,
  JOURNAL_LIMITS,
  PURCHASE_EB_BYTES,
  ROWS_PER_PURCHASE,
  ROWS_PER_TX,
  PAY_TX_EB_BYTES,
  checkJournalRoom,
  journalHealth,
} = await import('../src/wallet/relay-journal-room.mjs');

// A purchase link is also checked against the real time, so the purchases start there.
const START = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const sha = (v) => createHash('sha256').update(v).digest('hex');
const payee = OTHER_WALLET;
const amountOs = '25000000000';
const feeCeilingOs = clientNamespace.PAID_WRITE_FEE_CEILING_OS;

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-jroom-'), { mode: 0o700 });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function paymentPayload(from, nonce = 3) {
  const content = {
    type: 'native', from, to: payee, amount: amountOs, nonce, timestamp: START,
    data: ['native', { nativeOperation: 'send', args: [payee, amountOs] }],
    transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null },
  };
  return JSON.stringify({ content, signature: null, hash: '', status: '', blockNumber: null });
}

function seedPayPurchase(w, id, { wallet = w.wallet.address, status = 'approved', expiresAt = START + 3_600_000 } = {}) {
  const payload = paymentPayload(wallet);
  const payloadHash = sha(canonicalize(JSON.parse(payload)));
  const terms = {
    buyer: { accountId: 'acct-relay', wallet },
    seller: { payee },
    price: { amountOs },
    network: 'testnet',
    approvalExpiresAt: iso(expiresAt),
    protocol: { jobId: `job-${id}` },
  };
  w.db.prepare("INSERT OR IGNORE INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('acct-relay', 'wallet', 'acct-relay', ?)").run(iso(START));
  w.db.prepare("INSERT OR IGNORE INTO wallets VALUES (?, 'acct-relay', 'ed25519', ?, ?)").run(wallet, iso(START), `link-${id}`);
  w.db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, state, handoff_token_hash, handoff_expires_at, expires_at, created_at, updated_at)
    VALUES (?, 'acct-relay', 'purchase', ?, 'req', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, id, status, canonicalize(terms), sha(canonicalize(terms)),
      JSON.stringify({ protocol: { stage: 'payment', sessionCommandCapability: { expiresAt } } }),
      sha(id), iso(expiresAt), iso(expiresAt), iso(START), iso(START));
  w.db.prepare("INSERT OR IGNORE INTO challenges VALUES (?, ?, 'approve', null, '{}', 'approval', ?, ?, null, null)").run(`ch-${id}`, `n-${id}`, iso(START), iso(expiresAt));
  w.db.prepare("INSERT INTO approvals VALUES (?, ?, ?, ?, ?, 'fixture', ?)").run(`ap-${id}`, id, `ch-${id}`, wallet, sha(canonicalize(terms)), iso(START));
  return { id, wallet, payload, payloadHash };
}

function recordHandoff(w, op) {
  w.db.prepare("UPDATE operations SET status='payment_handoff' WHERE id=?").run(op.id);
  w.db.prepare(`INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at)
    VALUES (?, 'dem-transfer', 'testnet', ?, 2, 3, ?, ?, ?, ?, ?)`).run(op.id, op.wallet, payee, amountOs, op.payload, op.payloadHash, iso(START));
  w.ops.record(op.id, 'payment_handoff', { nonceFence: 2, expectedNonce: 3, payloadHash: op.payloadHash });
}

async function fillHistory(journal, count, valueText = 'x'.repeat(32)) {
  for (let i = 0; i < count; i += 1) {
    await journal.put(`eb/fill/${i}/p1/signed`, { v: valueText });
  }
}

async function makeRelayWorld(t, { maxRecords = 64, maxTotalBytes = 4 * 1024 * 1024 } = {}) {
  const dir = tempDir(t);
  const journal = openDurableWalletJournal({ path: join(dir, 'wallet-journal.sqlite'), mode: 'create', maxRecords, maxValueBytes: 541_395, maxTotalBytes });
  t.after(() => journal.close());
  const w = deliveryWorld({ seed: false, clock: testClock(START) });
  t.after(() => w.close());
  const held = await openHeldTransport({
    feeCeilingOs,
    clock: w.clock,
    readNode: (_url, call) => {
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
  // `roomy(work)` runs a direct hand-out while the admission still sees an empty journal.
  let seen = journal;
  const roomy = (work) => { seen = { usage: () => ({ maxRecords, maxTotalBytes, rows: [] }) }; try { return work(); } finally { seen = journal; } };
  const signedAdmission = createSignedRelayAdmission({
    db: w.db,
    relayAccess: w.relayAccess,
    accounts: w.accounts,
    delivery: w.delivery,
    signedLane,
    registeredNativeTransport: held.transport,
    currentBinding: () => ({ current: true, binding: {} }),
    stopped: () => false,
    clientNamespace,
    feeCeilingOs,
    journalOf: () => seen,
    now: w.clock.now,
  });
  const portalPurchases = {
    ...w.purchases,
    portalOperation: (id, token) => w.purchases.portalOperation(id, token),
    prepareHandoff: async ({ operationId }) => {
      const op = w.load(operationId);
      const payload = paymentPayload(op.terms.buyer.wallet);
      recordHandoff(w, { id: operationId, wallet: op.terms.buyer.wallet, payload, payloadHash: sha(canonicalize(JSON.parse(payload))) });
      return { operation: w.load(operationId), payload: { ok: true } };
    },
  };
  const app = express();
  app.use(createPortalRouter({
    config: { publicOrigin: PUBLIC_ORIGIN, sdkPurchases: 'on' },
    db: w.db,
    accounts: w.accounts,
    challenges: w.challenges,
    purchases: portalPurchases,
    operations: w.ops,
    relayAccess: w.relayAccess,
    requestAccount: async () => 'acct-relay',
    createDelivery: w.delivery,
    journal,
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
  const post = async (path, body, headers = {}) => {
    const res = await fetch(origin + path, {
      method: 'POST',
      headers: { origin: PUBLIC_ORIGIN, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const authHeader = (wallet = w.wallet) => {
    const identity = `ed25519:${wallet.address}`;
    const timestamp = String(w.clock.now());
    return { identity, timestamp, signature: wallet.signHex(sha(`${identity}:${timestamp}`)) };
  };
  return { w, journal, signedAdmission, roomy, post, authHeader, app, server };
}

test('a journal with room for one purchase less than needed refuses new start and handoff before marking anything while the open purchase still ends', async (t) => {
  const maxRecords = 24;
  const ctx = await makeRelayWorld(t, { maxRecords });
  const open = seedPayPurchase(ctx.w, 'open-a');
  // Open A needs 6 eb/ rows for pay; a new purchase needs 12 eb/ rows (total 18).
  // Leave 17 free rows so starting a new purchase is refused while A keeps its room.
  await fillHistory(ctx.journal, maxRecords - (ROWS_PER_TX + ROWS_PER_PURCHASE - 1));
  const startRefused = checkJournalRoom({ journal: ctx.journal, db: ctx.w.db, phase: 'start' });
  assert.equal(startRefused.ok, false);
  assert.equal(startRefused.reason, 'capacity');

  // With 11 free rows and a second open purchase needing 6 rows, B is refused at handoff before anything is marked.
  const bWallet = createEphemeralWallet();
  const newcomer = seedPayPurchase(ctx.w, 'new-b', { wallet: bWallet.address });
  await fillHistory(ctx.journal, maxRecords - (ROWS_PER_TX * 2 - 1));
  const refused = await ctx.post('/portal/api/purchase/new-b/handoff', { token: 'new-b' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, JOURNAL_FULL_CODE);
  assert.match(refused.body.message, /can't take new purchases/i);
  assert.match(refused.body.message, /nothing was signed or paid/i);
  assert.equal(ctx.w.db.prepare('SELECT count(*) AS n FROM relay_capabilities WHERE operation_id=?').get('new-b').n, 0);
  assert.equal(ctx.w.db.prepare('SELECT count(*) AS n FROM signed_relay_grants WHERE operation_id=?').get('new-b').n, 0);

  // Removing the un-started newcomer row, open purchase A still gets its handoff and binds through the real route.
  ctx.w.db.prepare("UPDATE operations SET status='cancelled' WHERE id='new-b'").run();
  const allowed = await ctx.post('/portal/api/purchase/open-a/handoff', { token: 'open-a' });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.ok(allowed.body.relayAccess?.capability);
  const boundRes = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'bind', address: open.wallet }, {
    [RELAY_ACCESS_HEADER]: allowed.body.relayAccess.capability,
    ...ctx.authHeader(),
  });
  assert.equal(boundRes.status, 200, JSON.stringify(boundRes.body));

  // If a second purchase is re-opened and the journal drops below room for both, its bind refuses 409 before marking signed.
  ctx.w.db.prepare("UPDATE operations SET status='approved' WHERE id='new-b'").run();
  const newcomerGrant = ctx.roomy(() => transaction(ctx.w.db, () => {
    const relay = ctx.w.relayAccess.mint({ operationId: 'new-b', phases: RELAY_PHASES });
    const proof = ctx.signedAdmission.preparePaymentGrant({ operationId: 'new-b' });
    recordHandoff(ctx.w, newcomer);
    ctx.signedAdmission.grantPayment({ operationId: 'new-b', relay, proof });
    return relay;
  }));
  const deniedBind = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'bind', address: newcomer.wallet }, {
    [RELAY_ACCESS_HEADER]: newcomerGrant.capability,
    ...ctx.authHeader(bWallet),
  });
  assert.equal(deniedBind.status, 409, JSON.stringify(deniedBind.body));
  assert.equal(deniedBind.body.error, JOURNAL_FULL_CODE);
  assert.equal(ctx.w.db.prepare('SELECT lane_stage FROM signed_relay_grants WHERE capability_hash=?').get(newcomerGrant.capabilityHash).lane_stage, 'unsigned');
});

test('a journal with exact room lets the purchase hand off and bind to completion', async (t) => {
  const maxRecords = 20;
  const ctx = await makeRelayWorld(t, { maxRecords });
  const op = seedPayPurchase(ctx.w, 'exact-a');
  await fillHistory(ctx.journal, maxRecords - ROWS_PER_TX);

  const allowed = await ctx.post('/portal/api/purchase/exact-a/handoff', { token: 'exact-a' });
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.ok(allowed.body.relayAccess?.capability);
  const boundRes = await ctx.post(DEVNET_NATIVE_BINDING_PATH, { phase: 'bind', address: op.wallet }, {
    [RELAY_ACCESS_HEADER]: allowed.body.relayAccess.capability,
    ...ctx.authHeader(),
  });
  assert.equal(boundRes.status, 200, JSON.stringify(boundRes.body));
});

test('a journal short on bytes rather than rows refuses handoff and bind before marking anything', async (t) => {
  const maxTotalBytes = 541_395 + PAY_TX_EB_BYTES - 1;
  const ctx = await makeRelayWorld(t, { maxRecords: 1000, maxTotalBytes });
  seedPayPurchase(ctx.w, 'bytes-a');
  // Put large history rows leaving PAY_TX_EB_BYTES - 1 bytes free.
  const targetBytes = maxTotalBytes - (PAY_TX_EB_BYTES - 1);
  const overhead = Buffer.byteLength(JSON.stringify({ v: '' }));
  let left = targetBytes, i = 0;
  while (left > 0) {
    const chunk = Math.min(left, 500_000);
    await ctx.journal.put(`eb/big/${i++}/p1/signed`, { v: 'a'.repeat(chunk - overhead) });
    left -= chunk;
  }

  const refused = await ctx.post('/portal/api/purchase/bytes-a/handoff', { token: 'bytes-a' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, JOURNAL_FULL_CODE);
  assert.equal(ctx.w.db.prepare('SELECT count(*) AS n FROM signed_relay_grants WHERE operation_id=?').get('bytes-a').n, 0);
});

test('an unreadable journal usage report refuses handoff and bind without marking anything', async (t) => {
  const ctx = await makeRelayWorld(t, { maxRecords: 100 });
  seedPayPurchase(ctx.w, 'bad-usage');
  ctx.journal.close();

  const refused = await ctx.post('/portal/api/purchase/bad-usage/handoff', { token: 'bad-usage' });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, JOURNAL_FULL_CODE);
  assert.match(refused.body.message, /nothing was signed or paid/i);
  assert.equal(ctx.w.db.prepare('SELECT count(*) AS n FROM relay_capabilities WHERE operation_id=?').get('bad-usage').n, 0);
  assert.equal(ctx.w.db.prepare('SELECT count(*) AS n FROM signed_relay_grants WHERE operation_id=?').get('bad-usage').n, 0);
});

test('journalHealth warns at 80 percent and JOURNAL_LIMITS raises capacity above defaults', async (t) => {
  assert.ok(JOURNAL_LIMITS.maxRecords > 4096);
  assert.ok(JOURNAL_LIMITS.maxTotalBytes > 32 * 1024 * 1024);
  assert.equal(ROWS_PER_PURCHASE, 12);
  assert.ok(PURCHASE_EB_BYTES > PAY_TX_EB_BYTES);
  const dir = tempDir(t);
  const journal = openDurableWalletJournal({ path: join(dir, 'j.sqlite'), mode: 'create', maxRecords: 10, maxValueBytes: 541_395, maxTotalBytes: 1024 * 1024 });
  t.after(() => journal.close());
  const w = deliveryWorld({ seed: false });
  t.after(() => w.close());
  await fillHistory(journal, 7);
  const ok = journalHealth(journal, w.db);
  assert.equal(ok.warning, false);
  assert.equal(ok.status, 'ok');
  await journal.put('eb/extra/8/p1/signed', { v: 'z' });
  const warn = journalHealth(journal, w.db);
  assert.equal(warn.warning, true);
  assert.equal(warn.status, 'warning');
  assert.equal(warn.history.percent, 80);
});
