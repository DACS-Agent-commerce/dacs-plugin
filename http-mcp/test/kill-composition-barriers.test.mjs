// Composition wiring of the raw synchronous stop callback across delivery, SDK factories,
// stop guard, and wallet relay, separate from the async browser stop-state reader, plus
// signed native relay phases refusing while stopped when open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as evidenceRecorder from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { createApp } from '../src/app.mjs';
import { loadConfig } from '../src/config.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createAgreementCreateEvidenceRouter } from '../src/portal/agreement-create-evidence.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { createEnabledApp } from '../src/sdk/enabled-bin-startup.mjs';
import { prepareSwitchOnOwner } from '../src/sdk/switch-on.mjs';
import { createLogger } from '../src/util/log.mjs';
import { NODE_ORIGIN, TRANSPORT_AUTHORITY, recordingClient, routedFetch, tp1Node } from './helpers/switch-on-world.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));

test('the raw stop callback reaches delivery, the pinned SDK factories, guard and relay', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-kill-c3-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const config = loadConfig({
    DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9',
    DACS_ALLOW_INSECURE_LOCALHOST: '1',
    DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64),
    DACS_DATA_DIR: dataDir,
    DACS_SDK_PURCHASES: 'on',
    DACS_INTENT_APPROVAL: 'on',
    DACS_CHAIN_RPC_URL: NODE_ORIGIN,
    DACS_CHAIN_NETWORK: 'demos-testnet',
    DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY,
  }, { recorderNamespace: evidenceRecorder });

  const node = tp1Node();
  const fetchImpl = routedFetch(node);
  const logger = createLogger({ level: 'error', sink: () => {} });
  const recorded = recordingClient();
  const captured = {};
  let createAppArgs = null;
  let preparedHandle = null;

  const app = await createEnabledApp({
    config,
    recorderNamespace: evidenceRecorder,
    prepareSwitchOnOwner: (args) => {
      preparedHandle = prepareSwitchOnOwner(args);
      return preparedHandle;
    },
    createApp: (args) => {
      createAppArgs = args;
      return createApp({
        ...args,
        purchaseClientNamespace: recorded.purchaseClientNamespace,
        routerFactories: {
          portal: (opts) => { captured.portal = opts; return createPortalRouter(opts); },
          agreementCreate: (opts) => { captured.agreementCreate = opts; return createAgreementCreateRouter(opts); },
          evidence: createAgreementCreateEvidenceRouter,
        },
      });
    },
    logger,
    fetchImpl,
  });
  t.after(() => app.close());

  // createEnabledApp handoff assertions.
  assert.equal(createAppArgs.config, config);
  assert.equal(createAppArgs.recorderNamespace, evidenceRecorder);
  assert.equal(createAppArgs.preparedOwner, preparedHandle);
  assert.equal(createAppArgs.logger, logger);
  assert.equal(createAppArgs.fetchImpl, fetchImpl);
  assert.equal(createAppArgs.tp1Relay, null);
  assert.equal(Object.hasOwn(createAppArgs, 'walletBridgeNamespace'), false);

  const rawStop = captured.portal.stopSync;
  assert.equal(typeof rawStop, 'function', 'raw synchronous stop callback supplied to portal');
  assert.equal(rawStop(), false, 'raw stop callback returns synchronous boolean');
  assert.notEqual(captured.portal.stopped, rawStop, 'browser stop-state route uses separate async reader');
  const asyncResult = captured.portal.stopped();
  assert.equal(typeof asyncResult?.then, 'function', 'browser stop reader is async');
  assert.equal(await asyncResult, false);

  // Trigger lazy passive SDK factory construction and verify factory callback identity.
  const acct = app.services.accounts.resolveFromToken({ issuer: 'external', subject: 'c3-buyer' });
  const ch = app.services.challenges.issue({ purpose: 'link-wallet', address: '0x' + 'b1'.repeat(32), accountId: acct.id, binding: { a: '1' } });
  app.db.prepare('INSERT INTO wallets (address, account_id, scheme, linked_at, link_challenge_id) VALUES (?, ?, ?, ?, ?)')
    .run('0x' + 'b1'.repeat(32), acct.id, 'ed25519', new Date().toISOString(), ch.challengeId);
  const { operation, handoffToken } = app.services.ops.createIdempotent({
    accountId: acct.id, kind: 'purchase', idempotencyKey: 'c3-k', request: { k: 'c3' },
    status: 'awaiting_approval',
    terms: {
      buyer: { accountId: acct.id, wallet: '0x' + 'b1'.repeat(32) },
      seller: { claim: 'did:demos:agent:' + 'c'.repeat(64), payee: '0x' + 'd'.repeat(64) },
      listing: { listingId: 'l1', version: 1, contentHash: 'a'.repeat(64), anchor: null },
      price: { amount: '1', amountOs: '1000000000' },
      protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', jobId: null },
    },
    termsHash: 'h', expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });

  // Synchronous portalOperation works under KILL, and passive reader factories share rawStop by identity.
  writeFileSync(join(dataDir, 'KILL'), '');
  const snapshot = app.services.purchases.portalOperation(operation.id, handoffToken);
  assert.equal(snapshot.id, operation.id);
  app.services.purchases.portalEvidence(snapshot);
  assert.ok(recorded.factories.length >= 2, 'both protocol and purchase service factories built');
  for (const options of recorded.factories) {
    assert.equal(options.stopped, rawStop, 'SDK factory receives raw synchronous stop callback by identity');
  }
  assert.equal(app.services.switchOn.delivery.gate(), 'writes_stopped', 'delivery gate sees KILL');
  assert.equal(captured.portal.stopGuard.stoppedNow(), true, 'stopGuard uses the same stop check');
  assert.equal(captured.agreementCreate.stopGuard, captured.portal.stopGuard, 'agreementCreate router receives the same stopGuard by identity');

  // Latching the stopGuard does not change rawStop or the async browser reader.
  app.db.exec('PRAGMA query_only = ON');
  captured.portal.stopGuard.commitObservation({ operationId: operation.id, route: 'handoff', cause: 'stopped' });
  app.db.exec('PRAGMA query_only = OFF');
  rmSync(join(dataDir, 'KILL'));
  assert.equal(captured.portal.stopGuard.stoppedNow(), true, 'guard latch stays active');
  assert.equal(rawStop(), false, 'rawStop itself is unlatched');
  assert.equal(await captured.portal.stopped(), false, 'async browser reader is unlatched');
});

test('signed native relay phases refuse writes_stopped while KILL is present once the purchase hold is open', () => {
  const script = `
    import assert from 'node:assert/strict';
    import http from 'node:http';
    import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import express from 'express';
    import { createStopFileCheckSync } from './src/stop-file.mjs';
    import { createWalletRpcRouter } from './src/portal/wallet-rpc.mjs';
    import { createLogger } from './src/util/log.mjs';
    import { openDatabase } from './src/store/database.mjs';
    import { createRelayAccess, RELAY_ACCESS_HEADER } from './src/wallet/relay-access.mjs';
    import { createAccountService } from './src/accounts.mjs';
    import { createOperationStore } from './src/operations.mjs';
    import { BINDING_PATH, BUYER, PUBLIC_ORIGIN, RPC_PATH, openHeldTransport, seedPurchase, testClock } from './test/helpers/relay-world.mjs';

    const dataDir = mkdtempSync(join(tmpdir(), 'dacs-kill-signed-relay-'));
    const clock = testClock();
    const db = openDatabase(join(dataDir, 'state.db'));
    const held = await openHeldTransport({ clock });
    const logger = createLogger({ level: 'error', sink: () => {} });
    seedPurchase(db, { operationId: 'op-signed' });
    const relayAccess = createRelayAccess({ db, now: clock.now });
    const cap = relayAccess.mint({ operationId: 'op-signed', accountId: 'acct-relay', wallet: BUYER, phases: ['bind', 'signature', 'broadcast', 'rpc', 'readback'] });
    const stopSync = createStopFileCheckSync({ dataDir, logger });
    let admitted = 0;
    const signedAdmission = {
      admitBinding() { admitted++; return { requestHash: 'a'.repeat(64) }; },
      admitExecute() { admitted++; return { requestHash: 'a'.repeat(64) }; },
      recordLease() {},
      currentAuthorization() { return () => true; },
    };
    const app = express();
    app.use(createWalletRpcRouter({
      config: { publicOrigin: PUBLIC_ORIGIN }, logger,
      nativeTransportFor: async () => held.transport,
      nativeProfile: { profile: 'test' },
      relayAccess,
      requestAccount: async () => 'acct-relay',
      operations: createOperationStore({ db, handoffSecret: 'h'.repeat(40), now: clock.now }),
      accounts: createAccountService({ db }),
      signedAdmission,
      signedTransport: held.transport,
      stoppedNow: stopSync,
    }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const origin = 'http://127.0.0.1:' + server.address().port;
    try {
      writeFileSync(join(dataDir, 'KILL'), '');
      const headers = { 'content-type': 'application/json', origin: PUBLIC_ORIGIN, [RELAY_ACCESS_HEADER]: cap.capability };
      for (const [path, body] of [
        [BINDING_PATH, { phase: 'bind', address: BUYER }],
        [BINDING_PATH, { phase: 'signature', address: BUYER }],
        [BINDING_PATH, { phase: 'broadcast', address: BUYER, hash: 'a'.repeat(64) }],
        [RPC_PATH, { method: 'execute', params: [{ extra: 'confirmTx', data: {} }] }],
        [RPC_PATH, { method: 'execute', params: [{ extra: 'broadcastTx', data: {} }] }],
      ]) {
        const resp = await fetch(origin + path, { method: 'POST', headers, body: JSON.stringify(body) });
        const json = await resp.json();
        assert.equal(resp.status, 409, path + ' ' + (body.phase ?? body.params[0].extra));
        assert.equal(json.error, 'writes_stopped');
      }
      assert.equal(admitted, 0, 'signed admission never ran while stopped');
    } finally {
      server.close(); server.closeAllConnections?.();
      await held.close(); db.close(); rmSync(dataDir, { recursive: true, force: true });
    }
  `;
  const child = spawnSync(process.execPath, ['--import', './test/helpers/lift-purchase-hold.mjs', '--input-type=module', '-e', script], {
    cwd: join(HERE, '..'),
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
});

test('admitAction and dispatchBuyerBegin check stopGuard.stoppedNow between buyer check and reservation without opening a session or reading the node', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import * as recorderNamespace from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
    import { createApp } from './src/app.mjs';
    import { loadConfig } from './src/config.mjs';
    import { createPortalRouter } from './src/portal/routes.mjs';
    import { createAgreementCreateEvidenceRouter } from './src/portal/agreement-create-evidence.mjs';
    import { createAgreementCreateRouter } from './src/portal/agreement-create-routes.mjs';
    import { invokeBuyerBegin } from './src/sdk/switch-on.mjs';
    import { createLogger } from './src/util/log.mjs';
    import { NODE_ORIGIN, TRANSPORT_AUTHORITY, routedFetch, seedHandoffPurchase, tp1Node } from './test/helpers/switch-on-world.mjs';
    import { createEphemeralWallet } from './test/fixtures/wallet.mjs';

    const dataDir = mkdtempSync(join(tmpdir(), 'dacs-kill-admit-'));
    const node = tp1Node();
    let capturedPortal = null;
    const config = loadConfig({
      DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9',
      DACS_ALLOW_INSECURE_LOCALHOST: '1',
      DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64),
      DACS_DATA_DIR: dataDir,
      DACS_SDK_PURCHASES: 'on',
      DACS_INTENT_APPROVAL: 'on',
      DACS_CHAIN_RPC_URL: NODE_ORIGIN,
      DACS_CHAIN_NETWORK: 'demos-testnet',
      DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY,
    }, { recorderNamespace });
    const app = await createApp({
      config,
      recorderNamespace,
      fetchImpl: routedFetch(node),
      logger: createLogger({ level: 'error', sink: () => {} }),
      routerFactories: {
        portal: (opts) => { capturedPortal = opts; return createPortalRouter(opts); },
        agreementCreate: (opts) => createAgreementCreateRouter(opts),
        evidence: createAgreementCreateEvidenceRouter,
      },
    });
    try {
      const { accounts, purchases, switchOn } = app.services;
      const { stopGuard } = capturedPortal;
      const wallet = createEphemeralWallet().address;
      const acct = accounts.resolveFromToken({ issuer: 'external', subject: 'admit-buyer' });
      const ch = app.services.challenges.issue({ purpose: 'link-wallet', address: wallet, accountId: acct.id, binding: { a: '1' } });
      app.db.prepare('INSERT INTO wallets (address, account_id, scheme, linked_at, link_challenge_id) VALUES (?, ?, ?, ?, ?)')
        .run(wallet, acct.id, 'ed25519', new Date().toISOString(), ch.challengeId);
      const { id, token } = seedHandoffPurchase({ app }, { accountId: acct.id, wallet, jobId: 'job-admit', status: 'agreement_pending', state: { protocol: { stage: 'identity' } } });
      const killPath = join(dataDir, 'KILL');
      const recRows = () => app.db.prepare('SELECT * FROM purchase_session_recovery WHERE operation_id = ?').all(id);
      // The one row that was saved with the purchase; no call here may change it or add one.
      const savedRows = recRows();
      assert.deepEqual(savedRows.map(({ state, revision }) => [state, revision]), [['active', 1]]);
      const startBefore = switchOn.starts.current(id);

      const stagedCalls = [
        ['agreementBeginRequest', () => invokeBuyerBegin(purchases, { accountId: acct.id, wallet, action: 'agreementBeginRequest', args: { operationId: id, token, address: wallet } })],
        ['agreementBeginAccept', () => invokeBuyerBegin(purchases, { accountId: acct.id, wallet, action: 'agreementBeginAccept', args: { operationId: id, token, buyerProofSignature: 'ab'.repeat(64) } })],
        ['agreementIdentity', () => purchases.agreementIdentity({ operationId: id, token, address: wallet })],
        ['agreementDelegation', () => purchases.agreementDelegation({ operationId: id, token, delegationSignature: 'ab'.repeat(64) })],
        ['agreementIdentityAccept', () => purchases.agreementIdentityAccept({ operationId: id, token, presentationSignature: 'ab'.repeat(64) })],
        ['agreementContextAccept', () => purchases.agreementContextAccept({ operationId: id, token })],
        ['agreementPlan', () => purchases.agreementPlan({ operationId: id, token, signature: 'ab'.repeat(64) })],
        ['agreementSubmit', () => purchases.agreementSubmit({ operationId: id, token, agreementSignature: 'ab'.repeat(64) })],
      ];

      // 1. Stop file appears right after the buyer wallet check (between admitBuyer and admitEffect) in each staged step.
      const origWalletOwner = accounts.walletOwner;
      let armKill = false;
      accounts.walletOwner = (addr) => {
        const owner = origWalletOwner(addr);
        if (armKill) { armKill = false; writeFileSync(killPath, ''); }
        return owner;
      };
      for (const [label, run] of stagedCalls) {
        rmSync(killPath, { force: true });
        const readsBefore = node.reads.length;
        armKill = true;
        await assert.rejects(run(), (err) => err?.code === 'writes_stopped', label + ': stop between buyer check and reservation');
        assert.deepEqual(recRows(), savedRows, label + ': the recovery row is unchanged');
        assert.equal(switchOn.starts.current(id), startBefore, label + ': Start record unchanged');
        assert.equal(node.reads.length, readsBefore, label + ': zero node reads');
      }
      accounts.walletOwner = origWalletOwner;

      // 2. Latched stop (KILL removed while KILL.unrecorded is active -> rawStop() is false, stopGuard.stoppedNow() is true).
      writeFileSync(killPath, '');
      app.db.exec('PRAGMA query_only = ON');
      stopGuard.commitObservation({ operationId: id, route: 'intent/start', cause: 'stopped' });
      app.db.exec('PRAGMA query_only = OFF');
      rmSync(killPath, { force: true });
      assert.equal(capturedPortal.stopSync(), false, 'raw stop file is absent');
      assert.equal(stopGuard.stoppedNow(), true, 'guard latch stays active');

      for (const [label, run] of stagedCalls) {
        const readsBefore = node.reads.length;
        await assert.rejects(run(), (err) => err?.code === 'writes_stopped', label + ': latched stop refused');
        assert.deepEqual(recRows(), savedRows, label + ': latched stop leaves the recovery row unchanged');
        assert.equal(switchOn.starts.current(id), startBefore, label + ': latched stop leaves Start record');
        assert.equal(node.reads.length, readsBefore, label + ': latched stop does zero node reads');
      }
    } finally {
      await app.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  `;
  const child = spawnSync(process.execPath, ['--import', './test/helpers/lift-purchase-hold.mjs', '--input-type=module', '-e', script], {
    cwd: join(HERE, '..'),
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
});
