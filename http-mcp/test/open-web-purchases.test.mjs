// Web-only opening of DACS_SDK_PURCHASES: default and explicit off stay closed,
// setting on opens buying, and closing buying again preserves orders under way so
// they can finish (via KILL removal or restarting back to on after closing with off).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as installedClient from '@kynesyslabs/dacs-client';

const { ConfigError, SWITCHES, loadConfig } = await import('../src/config.mjs');
const { createApp } = await import('../src/app.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { deliveryOpen } = await import('../src/sdk/unsent-agreement.mjs');
const { startHarness } = await import('./helpers/harness.mjs');
const { linkedUser, tool } = await import('./helpers/flows.mjs');
const { NODE_ORIGIN, TRANSPORT_AUTHORITY, loadedOn, postJson, routedFetch, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { paidPurchase, until } = await import('./helpers/paid-readback-world.mjs');

const BASE_ENV = { DACS_PUBLIC_ORIGIN: NODE_ORIGIN, DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(32) };
const silentLogger = () => createLogger({ level: 'error', sink: () => {} });

function scratchDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('default (no value) and explicit DACS_SDK_PURCHASES=off stay closed', async (t) => {
  const setting = SWITCHES.find((s) => s.env === 'DACS_SDK_PURCHASES');
  assert.equal(setting.default, 'off');
  assert.equal(setting.deployValue, null);

  for (const [label, extra] of [['no value', {}], ['explicit off', { DACS_SDK_PURCHASES: 'off' }]]) {
    const dataDir = scratchDir(t, 'open-web-closed-');
    const config = loadConfig({ ...BASE_ENV, DACS_DATA_DIR: dataDir, ...extra });
    assert.equal(config.sdkPurchases, 'off', label);
    const app = await createApp({ config, logger: silentLogger() });
    t.after(() => app.close());
    assert.equal(app.services.switchOn, null, label);
    await assert.rejects(
      app.services.purchases.prepare({ accountId: 'acct_1', listingId: 'fixture-report', version: 1, protocol: 'dacs-sr2-wallet-agreement' }),
      (error) => error.code === 'sdk_purchases_off',
      label,
    );
    assert.throws(() => app.services.purchases.status('acct_1', 'pur_missing'), (error) => error.code === 'not_configured', label);
    assert.throws(() => app.services.purchases.verifyDeal({ accountId: 'acct_1', operationId: 'pur_missing' }), (error) => error.code === 'not_configured', label);
  }
});

test('DACS_SDK_PURCHASES=on opens buying when required operator settings are supplied', async (t) => {
  const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
  const node = tp1Node();
  const h = await startHarness({
    fetchImpl: routedFetch(node),
    configure: loadedOn(),
    appOptions: { purchaseClientNamespace: installedClient, recorderNamespace },
  });
  t.after(() => h.close());
  assert.equal(h.config.sdkPurchases, 'on');
  assert.equal(h.app.services.switchOn.startupResult.ok, true);
  assert.equal((await (await fetch(`${h.origin}/health`)).json()).sdkPurchases.switch, 'on');

  const user = await linkedUser(h);
  const prepared = await tool(h, user, 'prepare_purchase', {
    listingId: 'fixture-report',
    version: 1,
    seller: user.wallet.claim,
    idempotencyKey: 'open-web-on-1',
    protocol: 'dacs-sr2-wallet-agreement',
  });
  assert.equal(prepared.error, 'listing_not_transactable');
  assert.notEqual(prepared.error, 'sdk_purchases_off');
});

for (const [label, writes, directory] of [['default off', undefined, true], ['held', 'testnet-held', true], ['no directory', 'testnet-tp1', false]]) {
  test(`a successful binding alone does not offer a showcase purchase with ${label}`, async (t) => {
    const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
    const h = await startHarness({
      fetchImpl: routedFetch(tp1Node()),
      configure: config => loadConfig({ ...openingEnv(config), DACS_SHOWCASE_WALKTHROUGH: 'on',
        DACS_EMBEDDED_WALLET_WRITES: writes, DACS_DIRECTORY_ORIGIN: directory ? config.directory.origin : undefined }, { recorderNamespace }),
      appOptions: { recorderNamespace },
    });
    t.after(() => h.close());
    assert.equal(h.app.services.switchOn.startupResult.ok, true);
    const showcase = await tool(h, null, 'start_showcase', {});
    assert.equal(showcase.livePurchaseComposed, false);
    assert.equal(showcase.choices[1].realTransactions, false);
    assert.deepEqual(showcase.choices[1].startWith, []);
    if (directory) assert.match(showcase.choices[1].note, /wallet cannot pay/);
  });
}

test('enabled app with docs/SWITCHES.md settings and a valid test Listing reports live showcase and reaches first approval', async (t) => {
  const { default: http } = await import('node:http');
  const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
  const { createEnabledApp } = await import('../src/sdk/enabled-bin-startup.mjs');
  const { prepareSwitchOnOwner } = await import('../src/sdk/switch-on.mjs');
  const { startChainFixture } = await import('./fixtures/chain-server.mjs');
  const { startDirectoryFixture } = await import('./fixtures/directory-server.mjs');
  const { createDelegatedSeller } = await import('./helpers/agreement-request-start.mjs');
  const { serveSeller, assertSellerRedirected } = await import('./helpers/seller-connection.mjs');
  const { createIntentGate } = await import('../public/portal-intent/gate.mjs');
  const { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/wire');
  const { CALLBACK_ORIGIN } = await import('./helpers/harness.mjs');
  const { tokenFrom } = await import('./helpers/flows.mjs');
  const { noncedNode } = await import('./helpers/purchase-hold-world.mjs');
  const { publishListing } = await import('./helpers/switch-on-world.mjs');

  const chain = await startChainFixture();
  const directory = await startDirectoryFixture();
  t.after(() => chain.close());
  t.after(() => directory.close());
  const dataDir = scratchDir(t, 'open-web-journey-');
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));

  const config = loadConfig({
    DACS_PUBLIC_ORIGIN: origin,
    DACS_ALLOW_INSECURE_LOCALHOST: '1',
    DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64),
    DACS_DATA_DIR: dataDir,
    DACS_ALLOWED_REDIRECT_ORIGINS: CALLBACK_ORIGIN,
    DACS_DIRECTORY_ORIGIN: directory.url,
    DACS_SDK_PURCHASES: 'on',
    DACS_CHAIN_RPC_URL: NODE_ORIGIN,
    DACS_CHAIN_NETWORK: 'demos-testnet',
    DACS_EMBEDDED_WALLET_WRITES: 'testnet-tp1',
    DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY,
    DACS_INTENT_APPROVAL: 'on',
    DACS_PORTAL_AUTO_ADVANCE: 'off',
    DACS_SHOWCASE_WALKTHROUGH: 'on',
  }, { recorderNamespace });

  const node = noncedNode();
  let admission;
  const seller = createDelegatedSeller({ clock: { now: Date.now }, node, getAdmission: () => admission });
  await serveSeller(t, seller.answer);
  const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  const profile = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity, pinVersion };
  writeFileSync(join(dataDir, 'participant-enrollment.json'), JSON.stringify({ format: 'dacs-participant-enrollment/v1',
    entries: [{ claim: seller.claim, profile, modules: TESTNET_PROFILE_TP1.tuple, evidence: 'test enrollment', revoked: false }] }), { mode: 0o600 });
  const created = await createEnabledApp({
    config,
    recorderNamespace,
    prepareSwitchOnOwner,
    createApp: options => createApp({ ...options, listingVerifierFactory(args) {
      admission = args.admission;
      return installedClient.createListingVerifier(args);
    } }),
    logger: silentLogger(),
    fetchImpl: routedFetch(node),
  });
  t.after(() => created.close());
  server.on('request', created.app);
  const h = { app: created, config, origin, mcpUrl: `${origin}/mcp`, chain, directory };

  const { listing } = seller;
  publishListing(h, node, seller.wallet, listing);

  const showcase = await tool(h, null, 'start_showcase', {});
  assert.equal(showcase.livePurchaseComposed, true);
  assert.equal(showcase.choices[1].realTransactions, true);

  const user = await linkedUser(h);
  const prepared = await tool(h, user, 'prepare_purchase', {
    listingId: listing.listingId,
    version: listing.listingVersion,
    seller: seller.claim,
    idempotencyKey: 'open-web-valid-1',
    protocol: 'dacs-sr2-wallet-agreement',
  });
  assert.equal(prepared.error, undefined, prepared.message);
  assert.equal(prepared.created, true);
  assert.equal(prepared.status, 'agreement_pending');
  assert.ok(prepared.approvalUrl);

  const start = await postJson(h, `/portal/api/purchase/${prepared.operationId}/intent/start`, {
    token: tokenFrom(prepared.approvalUrl),
    address: user.wallet.address,
  });
  assert.equal(start.status, 200, JSON.stringify(start.body));
  assert.ok(start.body.start?.intent?.id);
  assert.equal(start.body.start?.listing?.listingId, listing.listingId);
  const { resume, intent } = start.body.start;
  assert.equal(resume.kind, 'begin');
  assert.equal(resume.needsProof, true);
  const { wallet } = user, prompts = [];
  const gate = createIntentGate({ approve(prompt) { prompts.push(prompt.method); return true; }, checkSignature: async () => true });
  gate.attach({
    isLocked: () => false, getPublicAccount: () => wallet,
    async request({ method, params, effect }) {
      if (method === 'readEffectHistory') return { success: true, data: { lane: params[0].lane, identity: null, hash: null, records: [] } };
      assert.equal(method, 'sign');
      assert.equal(params[0], resume.message);
      assert.equal(await gate.approve({ method, address: wallet.address, message: params[0] }), true);
      assert.equal(effect.approval(), true);
      const signature = wallet.signBytes(Buffer.from(params[0])).toString('hex');
      return { success: true, data: { signature, submitted: await effect.submit(signature) } };
    },
  });
  const begun = await gate.beginProof(start.body, { start: start.body.start, fence: gate.beginStart(wallet.address),
    submit(buyerProofSignature) {
      assertSellerRedirected();
      return postJson(h, `/portal/api/purchase/${prepared.operationId}/intent/begin`, {
        token: tokenFrom(prepared.approvalUrl), intent: intent.id, buyerProofSignature,
      });
    } });
  assert.deepEqual(prompts, ['approveSessionBeginProof']);
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  assert.ok(begun.body.delegation);
  assert.deepEqual(node.reads.filter((name) => /write|send|broadcast|confirm/i.test(name)), []);
});

test('closing buying via KILL pauses new writes, keeps readback open, and removing KILL lets a paid order finish', async (t) => {
  const p = await paidPurchase(t, {
    settings: { intentApproval: 'on', portalAutoAdvance: 'off' },
    delivery: async (operation) => {
      const { services, db } = p.w.h.app;
      const { state } = services.ops.get(operation.accountId, operation.id);
      db.prepare('UPDATE operations SET state = ? WHERE id = ?')
        .run(JSON.stringify({ ...state, protocol: { ...state.protocol, stage: 'delivered', delivery: { done: true } } }), operation.id);
    },
  });
  const { db, services } = p.w.h.app;
  const { state } = services.ops.get(p.accountId, p.operationId);
  db.prepare('UPDATE operations SET state = ? WHERE id = ?')
    .run(JSON.stringify({ ...state, protocol: { ...state.protocol, stage: 'seller-committed' } }), p.operationId);

  const killPath = join(p.w.h.config.dataDir, 'KILL');
  writeFileSync(killPath, 'stop\n');
  t.after(() => { if (existsSync(killPath)) unlinkSync(killPath); });

  assert.equal(await p.restart(), 'readback_only');
  const health = await (await fetch(`${p.w.h.origin}/health`)).json();
  assert.equal(health.writes, 'stopped');
  assert.equal(p.deliveries.length, 0, 'delivery must not start while KILL is present');

  const status = p.services().purchases.status(p.accountId, p.operationId);
  assert.equal(status.operation.status, 'broadcast_reported');

  await assert.rejects(
    p.services().purchases.protocolRecheck({ operationId: p.operationId, token: p.services().ops.handoffTokenFor(p.operationId) }),
    (error) => error.code === 'writes_stopped',
  );

  unlinkSync(killPath);
  const recheck = await postJson(
    p.w.h,
    `/portal/api/purchase/${p.operationId}/protocol/recheck`,
    { token: p.services().ops.handoffTokenFor(p.operationId), resume: true },
  );
  assert.equal(recheck.status, 200);
  await until(() => p.deliveries.includes(p.operationId));
  assert.ok(p.deliveries.includes(p.operationId), 'delivery runs after KILL is removed and purchase is resumed');
});

function openingEnv(config) {
  return {
    DACS_PUBLIC_ORIGIN: config.publicOrigin,
    DACS_ALLOW_INSECURE_LOCALHOST: '1',
    DACS_OAUTH_COOKIE_KEYS: config.cookieKeys.join(','),
    DACS_DATA_DIR: config.dataDir,
    DACS_DATABASE_PATH: config.databasePath,
    DACS_ALLOWED_REDIRECT_ORIGINS: config.allowedRedirectOrigins.join(','),
    ...(config.directory ? { DACS_DIRECTORY_ORIGIN: config.directory.origin } : {}),
    DACS_SDK_PURCHASES: 'on',
    DACS_EMBEDDED_WALLET_WRITES: 'testnet-tp1',
    DACS_INTENT_APPROVAL: 'on',
    DACS_PORTAL_AUTO_ADVANCE: 'off',
    DACS_CHAIN_RPC_URL: NODE_ORIGIN,
    DACS_CHAIN_NETWORK: 'demos-testnet',
    DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY,
  };
}

test('closing buying via DACS_SDK_PURCHASES=off requires DACS_EMBEDDED_WALLET_WRITES=off, logs and counts open orders without changing them, and reopening on finishes delivery', async (t) => {
  const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
  const p = await paidPurchase(t, {
    configure: (config) => loadConfig(openingEnv(config), { recorderNamespace }),
    delivery: async (operation) => {
      const { services, db } = p.w.h.app;
      const { state } = services.ops.get(operation.accountId, operation.id);
      db.prepare('UPDATE operations SET state = ? WHERE id = ?')
        .run(JSON.stringify({ ...state, protocol: { ...state.protocol, stage: 'delivered', delivery: { done: true } } }), operation.id);
    },
  });
  const { db, services } = p.w.h.app;
  const { state } = services.ops.get(p.accountId, p.operationId);
  db.prepare('UPDATE operations SET state = ? WHERE id = ?')
    .run(JSON.stringify({ ...state, protocol: { ...state.protocol, stage: 'seller-committed' } }), p.operationId);
  const onConfig = p.w.h.config;
  assert.equal(onConfig.sdkPurchases, 'on');
  assert.equal(onConfig.embeddedWallet.writes, 'testnet-tp1');
  const onState = { accountId: p.accountId, operationId: p.operationId };
  const sampleRow = db.prepare('SELECT * FROM operations WHERE id = ?').get(onState.operationId);
  const walletAddress = JSON.parse(sampleRow.terms).buyer?.wallet;
  assert.ok(walletAddress, 'expected buyer wallet address on sample purchase');

  // Seed one paid-undelivered, one paused paid-undelivered (sellerSuspension only), one delivered and one unpaid purchase alongside the handed-out order.
  const syntheticIds = ['pur_paid_undelivered', 'pur_paid_paused', 'pur_delivered', 'pur_unpaid'];
  const sellerSuspension = { id: 'susp-1', cause: 'writes_stopped', path: '/dacs/v1/payments', at: '2026-01-01T00:00:00.000Z' };
  const insertOp = db.prepare(`INSERT INTO operations
    (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at, handoff_expires_at, job_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertSynthetic = (id, status, protocolState) => insertOp.run(
    id, sampleRow.account_id, 'purchase', `key_${id}`, `req_${id}`, status, sampleRow.subject_id,
    sampleRow.terms, sampleRow.terms_hash, JSON.stringify({ protocol: protocolState }),
    `tok_${id}`, sampleRow.expires_at, sampleRow.created_at, sampleRow.updated_at, sampleRow.handoff_expires_at, `job_${id}`,
  );
  insertSynthetic(syntheticIds[0], 'settled_verified', { stage: 'seller-committed' });
  insertSynthetic(syntheticIds[1], 'settled_verified', { stage: 'seller-committed', sellerSuspension });
  insertSynthetic(syntheticIds[2], 'settled_verified', { stage: 'delivered' });
  insertSynthetic(syntheticIds[3], 'agreement_pending', { stage: 'agreement-signing' });

  // deliveryOpen keeps ignoring sellerSuspension-paused orders for its other callers.
  const parsedTerms = JSON.parse(sampleRow.terms);
  assert.equal(deliveryOpen({ status: 'settled_verified', terms: parsedTerms, state: { protocol: { stage: 'seller-committed' } } }), true);
  assert.equal(deliveryOpen({ status: 'settled_verified', terms: parsedTerms, state: { protocol: { stage: 'seller-committed', sellerSuspension } } }), false);

  const snapshot = () => db.prepare('SELECT id, status, terms, state, updated_at FROM operations ORDER BY id').all();
  const beforeRows = snapshot();
  const openEnv = openingEnv(onConfig);

  await p.w.h.app.close();
  p.w.h.app.close = async () => {};

  // Changing only DACS_SDK_PURCHASES=off while leaving DACS_EMBEDDED_WALLET_WRITES=testnet-tp1 refuses startup and names both settings.
  assert.throws(
    () => loadConfig({ ...openEnv, DACS_SDK_PURCHASES: 'off' }),
    (error) => error instanceof ConfigError
      && error.message.includes('DACS_EMBEDDED_WALLET_WRITES=testnet-tp1')
      && error.message.includes('DACS_SDK_PURCHASES=on'),
    'leaving testnet-tp1 with DACS_SDK_PURCHASES=off must refuse startup naming both settings',
  );

  // Closing requires setting DACS_EMBEDDED_WALLET_WRITES=off together with DACS_SDK_PURCHASES=off.
  const offConfig = loadConfig({
    ...openEnv,
    DACS_SDK_PURCHASES: 'off',
    DACS_EMBEDDED_WALLET_WRITES: 'off',
  });
  const logged = [];
  const offLogger = createLogger({ level: 'info', sink: (line) => logged.push(JSON.parse(line)) });
  const offApp = await createApp({ config: offConfig, logger: offLogger, recorderNamespace });
  assert.equal(offApp.services.switchOn, null);

  const openLogs = logged.filter((entry) => entry.event === 'sdk_purchases_off_open_orders');
  assert.equal(openLogs.length, 1, 'off startup with waiting orders must emit exactly one warning log line');
  assert.equal(openLogs[0].level, 'warn');
  assert.deepEqual(
    { paidUndelivered: openLogs[0].paidUndelivered, handedOut: openLogs[0].handedOut, paused: openLogs[0].paused },
    { paidUndelivered: 2, handedOut: 1, paused: 1 },
  );
  const logText = JSON.stringify(openLogs[0]);
  for (const id of [onState.operationId, ...syntheticIds]) assert.ok(!logText.includes(id), `log must not contain order id ${id}`);
  assert.ok(!logText.includes(walletAddress), 'log must not contain buyer wallet address');

  const server = offApp.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.deepEqual(health.sdkPurchases, {
      switch: 'off',
      evidence: 'unavailable',
      openOrders: { paidUndelivered: 2, handedOut: 1, paused: 1 },
    });
    const healthText = JSON.stringify(health);
    for (const id of [onState.operationId, ...syntheticIds]) assert.ok(!healthText.includes(id), `health must not contain order id ${id}`);
    assert.ok(!healthText.includes(walletAddress), 'health must not contain buyer wallet address');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  await assert.rejects(
    offApp.services.purchases.prepare({ accountId: onState.accountId, listingId: 'fixture-report', version: 1, protocol: 'dacs-sr2-wallet-agreement' }),
    (error) => error.code === 'sdk_purchases_off',
  );
  assert.throws(() => offApp.services.purchases.status(onState.accountId, onState.operationId), (error) => error.code === 'not_configured');
  assert.equal(offApp.services.ops.get(onState.accountId, onState.operationId).status, 'broadcast_reported');
  assert.equal(p.deliveries.length, 0, 'no delivery runs while DACS_SDK_PURCHASES is off');

  const afterRows = offApp.db.prepare('SELECT id, status, terms, state, updated_at FROM operations ORDER BY id').all();
  assert.deepEqual(afterRows, beforeRows, 'off start must not change any order');

  // Remove the synthetic rows before reopening with on so restart readback checks only the real order.
  for (const id of syntheticIds) offApp.db.prepare('DELETE FROM operations WHERE id = ?').run(id);
  await offApp.close();

  // Reopen with on: the paid order is verified and its delivery finishes.
  assert.equal(await p.restart(), 'verified');
  await until(() => p.deliveries.includes(onState.operationId));
  assert.ok(p.deliveries.includes(onState.operationId));
});

test('stopped first by KILL then closed with DACS_SDK_PURCHASES=off counts paused open orders and changes no order', async (t) => {
  const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
  const p = await paidPurchase(t, {
    configure: (config) => loadConfig(openingEnv(config), { recorderNamespace }),
    delivery: async (operation) => {
      const { services, db } = p.w.h.app;
      const { state } = services.ops.get(operation.accountId, operation.id);
      db.prepare('UPDATE operations SET state = ? WHERE id = ?')
        .run(JSON.stringify({ ...state, protocol: { ...state.protocol, stage: 'delivered', delivery: { done: true } } }), operation.id);
    },
  });
  const { db, services } = p.w.h.app;
  const { state } = services.ops.get(p.accountId, p.operationId);
  db.prepare('UPDATE operations SET state = ? WHERE id = ?')
    .run(JSON.stringify({ ...state, protocol: { ...state.protocol, stage: 'seller-committed' } }), p.operationId);
  const sampleRow = db.prepare('SELECT * FROM operations WHERE id = ?').get(p.operationId);
  const walletAddress = JSON.parse(sampleRow.terms).buyer?.wallet;
  assert.ok(walletAddress, 'expected buyer wallet address on sample purchase');

  const sellerSuspension = { id: 'susp-stop-1', cause: 'writes_stopped', path: '/dacs/v1/payments', at: '2026-01-01T00:00:00.000Z' };
  const syntheticIds = ['pur_paid_paused_stop', 'pur_delivered_stop', 'pur_unpaid_stop'];
  const insertOp = db.prepare(`INSERT INTO operations
    (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at, handoff_expires_at, job_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insertSynthetic = (id, status, protocolState) => insertOp.run(
    id, sampleRow.account_id, 'purchase', `key_${id}`, `req_${id}`, status, sampleRow.subject_id,
    sampleRow.terms, sampleRow.terms_hash, JSON.stringify({ protocol: protocolState }),
    `tok_${id}`, sampleRow.expires_at, sampleRow.created_at, sampleRow.updated_at, sampleRow.handoff_expires_at, `job_${id}`,
  );
  insertSynthetic(syntheticIds[0], 'settled_verified', { stage: 'seller-committed', sellerSuspension });
  insertSynthetic(syntheticIds[1], 'settled_verified', { stage: 'delivered' });
  insertSynthetic(syntheticIds[2], 'agreement_pending', { stage: 'agreement-signing' });

  // Stop first via KILL while buying is still on.
  const killPath = join(p.w.h.config.dataDir, 'KILL');
  writeFileSync(killPath, 'stop\n');
  t.after(() => { if (existsSync(killPath)) unlinkSync(killPath); });
  assert.equal(await p.restart(), 'readback_only');
  const stoppedHealth = await (await fetch(`${p.w.h.origin}/health`)).json();
  assert.equal(stoppedHealth.writes, 'stopped');
  assert.equal(p.deliveries.length, 0, 'delivery must not start while KILL is present');

  const onConfig = p.w.h.config;
  const openEnv = openingEnv(onConfig);
  const stoppedDb = p.w.h.app.db;
  const beforeRows = stoppedDb.prepare('SELECT id, status, terms, state, updated_at FROM operations ORDER BY id').all();
  const beforePauses = stoppedDb.prepare("SELECT operation_id, observed_at, cause, route FROM stop_suspensions WHERE operation_id <> '*' ORDER BY operation_id").all();
  assert.ok(beforePauses.some((r) => r.operation_id === p.operationId), 'expected stop_suspensions row for handed-out order');
  assert.ok(beforePauses.some((r) => r.operation_id === syntheticIds[0]), 'expected stop_suspensions row for paused paid order');

  await p.w.h.app.close();
  p.w.h.app.close = async () => {};
  unlinkSync(killPath);

  // Then close with the switch off (both settings off).
  const offConfig = loadConfig({
    ...openEnv,
    DACS_SDK_PURCHASES: 'off',
    DACS_EMBEDDED_WALLET_WRITES: 'off',
  });
  const logged = [];
  const offLogger = createLogger({ level: 'info', sink: (line) => logged.push(JSON.parse(line)) });
  const offApp = await createApp({ config: offConfig, logger: offLogger, recorderNamespace });
  t.after(() => offApp.close());

  const openLogs = logged.filter((entry) => entry.event === 'sdk_purchases_off_open_orders');
  assert.equal(openLogs.length, 1, 'off startup after KILL must emit exactly one warning log line');
  assert.equal(openLogs[0].level, 'warn');
  assert.deepEqual(
    { paidUndelivered: openLogs[0].paidUndelivered, handedOut: openLogs[0].handedOut, paused: openLogs[0].paused },
    { paidUndelivered: 1, handedOut: 1, paused: 2 },
  );
  const logText = JSON.stringify(openLogs[0]);
  for (const id of [p.operationId, ...syntheticIds]) assert.ok(!logText.includes(id), `log must not contain order id ${id}`);
  assert.ok(!logText.includes(walletAddress), 'log must not contain buyer wallet address');

  const server = offApp.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.deepEqual(health.sdkPurchases, {
      switch: 'off',
      evidence: 'unavailable',
      openOrders: { paidUndelivered: 1, handedOut: 1, paused: 2 },
    });
    const healthText = JSON.stringify(health);
    for (const id of [p.operationId, ...syntheticIds]) assert.ok(!healthText.includes(id), `health must not contain order id ${id}`);
    assert.ok(!healthText.includes(walletAddress), 'health must not contain buyer wallet address');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const afterRows = offApp.db.prepare('SELECT id, status, terms, state, updated_at FROM operations ORDER BY id').all();
  const afterPauses = offApp.db.prepare("SELECT operation_id, observed_at, cause, route FROM stop_suspensions WHERE operation_id <> '*' ORDER BY operation_id").all();
  assert.deepEqual(afterRows, beforeRows, 'off start after KILL must not change any order');
  assert.deepEqual(afterPauses, beforePauses, 'off start after KILL must not change any purchase stop_suspensions row');
});

test('a single paid-undelivered order paused by sellerSuspension is still counted and warned when buying is off', async (t) => {
  const dataDir = scratchDir(t, 'open-web-paused-only-');
  const config = loadConfig({ ...BASE_ENV, DACS_DATA_DIR: dataDir, DACS_SDK_PURCHASES: 'off' });
  const seedApp = await createApp({ config, logger: silentLogger() });
  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  const sellerSuspension = { id: 'susp-only-1', cause: 'writes_stopped', path: '/dacs/v1/payments', at: nowIso };
  seedApp.db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run('acct_1', 'issuer', 'sub_1', nowIso);
  seedApp.db.prepare(`INSERT INTO operations
    (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at, handoff_expires_at, job_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'pur_only_paused', 'acct_1', 'purchase', 'key_only_paused', 'req_only_paused', 'settled_verified', 'subj_1',
    JSON.stringify({ protocol: 'dacs-sr2-wallet-agreement', buyer: { wallet: 'wallet_only_paused' } }), 'th_1',
    JSON.stringify({ protocol: { stage: 'seller-committed', sellerSuspension } }),
    'tok_only_paused', futureIso, nowIso, nowIso, futureIso, 'job_only_paused',
  );
  const beforeRows = seedApp.db.prepare('SELECT id, status, terms, state, updated_at FROM operations ORDER BY id').all();
  await seedApp.close();

  const logged = [];
  const offLogger = createLogger({ level: 'info', sink: (line) => logged.push(JSON.parse(line)) });
  const offApp = await createApp({ config, logger: offLogger });
  t.after(() => offApp.close());

  const openLogs = logged.filter((entry) => entry.event === 'sdk_purchases_off_open_orders');
  assert.equal(openLogs.length, 1);
  assert.equal(openLogs[0].level, 'warn');
  assert.deepEqual(
    { paidUndelivered: openLogs[0].paidUndelivered, handedOut: openLogs[0].handedOut, paused: openLogs[0].paused },
    { paidUndelivered: 1, handedOut: 0, paused: 1 },
  );
  const logText = JSON.stringify(openLogs[0]);
  assert.ok(!logText.includes('pur_only_paused'));
  assert.ok(!logText.includes('wallet_only_paused'));

  const server = offApp.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.deepEqual(health.sdkPurchases, {
      switch: 'off',
      evidence: 'unavailable',
      openOrders: { paidUndelivered: 1, handedOut: 0, paused: 1 },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  const afterRows = offApp.db.prepare('SELECT id, status, terms, state, updated_at FROM operations ORDER BY id').all();
  assert.deepEqual(afterRows, beforeRows);
});

test('starting with DACS_SDK_PURCHASES=off while KILL is present counts pauses saved by stopGuard.start()', async (t) => {
  const dataDir = scratchDir(t, 'open-web-off-with-kill-');
  const config = loadConfig({ ...BASE_ENV, DACS_DATA_DIR: dataDir, DACS_SDK_PURCHASES: 'off', DACS_EMBEDDED_WALLET_WRITES: 'off' });
  const seedApp = await createApp({ config, logger: silentLogger() });
  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 3600_000).toISOString();
  const termsJson = JSON.stringify({ protocol: 'dacs-sr2-wallet-agreement', buyer: { wallet: 'wallet_off_kill' } });
  seedApp.db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run('acct_kill', 'issuer', 'sub_kill', nowIso);
  const insertOp = seedApp.db.prepare(`INSERT INTO operations
    (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at, handoff_expires_at, job_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertOp.run(
    'pur_off_kill_paid', 'acct_kill', 'purchase', 'key_off_kill_paid', 'req_off_kill_paid', 'settled_verified', 'subj_kill',
    termsJson, 'th_kill', JSON.stringify({ protocol: { stage: 'seller-committed' } }),
    'tok_off_kill_paid', futureIso, nowIso, nowIso, futureIso, 'job_off_kill_paid',
  );
  insertOp.run(
    'pur_off_kill_handed', 'acct_kill', 'purchase', 'key_off_kill_handed', 'req_off_kill_handed', 'payment_handoff', 'subj_kill',
    termsJson, 'th_kill', JSON.stringify({ protocol: { stage: 'payment-handoff' } }),
    'tok_off_kill_handed', futureIso, nowIso, nowIso, futureIso, 'job_off_kill_handed',
  );
  insertOp.run(
    'pur_off_kill_delivered', 'acct_kill', 'purchase', 'key_off_kill_delivered', 'req_off_kill_delivered', 'settled_verified', 'subj_kill',
    termsJson, 'th_kill', JSON.stringify({ protocol: { stage: 'delivered' } }),
    'tok_off_kill_delivered', futureIso, nowIso, nowIso, futureIso, 'job_off_kill_delivered',
  );
  const beforeRows = seedApp.db.prepare('SELECT id, status, terms, state, updated_at FROM operations ORDER BY id').all();
  const beforePauses = seedApp.db.prepare('SELECT operation_id FROM stop_suspensions ORDER BY operation_id').all();
  assert.deepEqual(beforePauses, []);
  await seedApp.close();

  const killPath = join(dataDir, 'KILL');
  writeFileSync(killPath, 'stop\n');
  t.after(() => { if (existsSync(killPath)) unlinkSync(killPath); });

  const logged = [];
  const offLogger = createLogger({ level: 'info', sink: (line) => logged.push(JSON.parse(line)) });
  const offApp = await createApp({ config, logger: offLogger });
  t.after(() => offApp.close());

  const openLogs = logged.filter((entry) => entry.event === 'sdk_purchases_off_open_orders');
  assert.equal(openLogs.length, 1);
  assert.equal(openLogs[0].level, 'warn');
  assert.deepEqual(
    { paidUndelivered: openLogs[0].paidUndelivered, handedOut: openLogs[0].handedOut, paused: openLogs[0].paused },
    { paidUndelivered: 1, handedOut: 1, paused: 2 },
  );
  const logText = JSON.stringify(openLogs[0]);
  for (const id of ['pur_off_kill_paid', 'pur_off_kill_handed', 'pur_off_kill_delivered', 'wallet_off_kill']) {
    assert.ok(!logText.includes(id), `log must not contain ${id}`);
  }

  const server = offApp.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(health.writes, 'stopped');
    assert.deepEqual(health.sdkPurchases, {
      switch: 'off',
      evidence: 'unavailable',
      openOrders: { paidUndelivered: 1, handedOut: 1, paused: 2 },
    });
    const healthText = JSON.stringify(health);
    for (const id of ['pur_off_kill_paid', 'pur_off_kill_handed', 'pur_off_kill_delivered', 'wallet_off_kill']) {
      assert.ok(!healthText.includes(id), `health must not contain ${id}`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  const afterRows = offApp.db.prepare('SELECT id, status, terms, state, updated_at FROM operations ORDER BY id').all();
  const afterPauseIds = offApp.db.prepare('SELECT operation_id FROM stop_suspensions ORDER BY operation_id').all().map((r) => r.operation_id);
  assert.deepEqual(afterRows, beforeRows);
  assert.deepEqual(afterPauseIds, ['*', 'pur_off_kill_delivered', 'pur_off_kill_handed', 'pur_off_kill_paid']);
});
