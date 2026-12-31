// Mounted /report passive recording under KILL, during SDK stop-seam races, while suspended
// (including across restart), refusal status codes, absent adapter refusal, and explicit paid resume
// verifying the newest recorded transaction hash through verifyDeal.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { contentHash } from '@kynesyslabs/dacs';
import { createCoordinateStore, OperationError } from '@kynesyslabs/dacs-client';
import { openDatabase } from '../src/store/database.mjs';
import { createAccountService } from '../src/accounts.mjs';
import { createOperationStore } from '../src/operations.mjs';
import { createChallengeService } from '../src/wallet/challenges.mjs';
import { createRelayAccess } from '../src/wallet/relay-access.mjs';
import { createStopFileCheck, createStopFileCheckSync } from '../src/stop-file.mjs';
import { createStopGuard } from '../src/stop-guard.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createPurchaseReportRecorder } from '../src/portal/purchase-report-evidence.mjs';
import { createRecoveryRows } from '../src/sdk/purchase-recovery.mjs';
import { createLogger } from '../src/util/log.mjs';
import { linkedUser } from './helpers/flows.mjs';
import { postJson, purchaseArgs, switchOnHarness } from './helpers/switch-on-world.mjs';
import { BUYER, HOUR, PUBLIC_ORIGIN } from './helpers/relay-world.mjs';
import { matchingPayment } from './helpers/approved-record.mjs';
import { portalHarness, tabStorage } from './helpers/portal-auto-harness.mjs';

const SILENT_LOGGER = createLogger({ level: 'error', sink: () => {} });
const HASH_1 = '1'.repeat(64);
const HASH_2 = '2'.repeat(64);

function listenApp(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({
      origin: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((done) => { server.close(done); server.closeAllConnections?.(); }),
    });
  }));
}

async function postJsonRaw(origin, path, body) {
  const response = await fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

function reportWorld(t, { withRecorder = true, activeReport, verifyDealImpl, protocolRecheckImpl, portalAutoAdvance = 'off', domain = { mode: 'public-chain-read' } } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dacs-kill-report-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const db = openDatabase(join(dataDir, 'state.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const now = () => Date.now();
  const accounts = createAccountService({ db, builtinIssuer: 'builtin', now });
  const ops = createOperationStore({ db, handoffSecret: 'r'.repeat(40), now });
  const challenges = createChallengeService({ db, origin: PUBLIC_ORIGIN, ttlSeconds: 300, now });
  const stopSync = createStopFileCheckSync({ dataDir, logger: SILENT_LOGGER });
  const stopGuard = createStopGuard({ stopped: stopSync, db, dataDir, now, logger: SILENT_LOGGER });
  stopGuard.start();
  const account = accounts.resolveFromToken({ issuer: 'external', subject: 'buyer-report' });
  const ch = challenges.issue({ purpose: 'link-wallet', address: BUYER, accountId: account.id, binding: { a: '1' } });
  db.prepare('INSERT INTO wallets (address, account_id, scheme, linked_at, link_challenge_id) VALUES (?, ?, ?, ?, ?)')
    .run(BUYER, account.id, 'ed25519', new Date(now()).toISOString(), ch.challengeId);

  // The evidence of the purchases in `unshown` names no protocol.
  const tokens = new WeakMap(), held = new Set(), unshown = new Set();
  const links = createRecoveryRows({ db, now }), payments = createCoordinateStore({ db, now });
  const calls = [];
  const baseTerms = {
    profile: 'dacs-chatgpt-plugin/fixed-price-dem-purchase/v1', operation: 'purchase',
    network: 'demos-testnet', rail: 'demos-native:DEM', domain,
    buyer: { accountId: account.id, wallet: BUYER },
    seller: { claim: 'did:demos:agent:' + 'c'.repeat(64), payee: '0x' + 'd'.repeat(64) },
    listing: { listingId: 'item-1', version: 1, contentHash: HASH_1, anchor: null },
    price: { amount: '1', amountOs: '1000000000' },
    preparedAt: new Date(now()).toISOString(),
    approvalExpiresAt: new Date(now() + HOUR).toISOString(),
    protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', jobId: 'job-r1' },
  };
  const seed = (key, status = 'payment_handoff', protocol = {}) => {
    const { operation, handoffToken } = ops.createIdempotent({
      accountId: account.id, kind: 'purchase', idempotencyKey: key, request: { key },
      status, terms: baseTerms, termsHash: contentHash(baseTerms), expiresAt: new Date(now() + HOUR).toISOString(),
      state: { protocol: { stage: 'payment-handoff', sessionBegin: { scope: { expiresAt: now() + HOUR } }, ...protocol } },
    });
    if (protocol === null) unshown.add(operation.id);
    // A prepared purchase has its wallet link saved with it.
    links.create({ operationId: operation.id, accountId: account.id, wallet: BUYER, accounts, currentBindingDigest: () => '0'.repeat(64) });
    return { id: operation.id, token: handoffToken, accountId: account.id };
  };

  // Facade enforces identity-tracked portalEvidence, just like the enabled switch-on facade.
  const purchases = {
    portalOperation(operationId, token) {
      const op = ops.getByHandoff(operationId, token);
      if (!op || op.kind !== 'purchase') throw new OperationError('not_found', 'operation not found');
      tokens.set(op, token);
      return op;
    },
    portalEvidence(snapshot) {
      if (!tokens.has(snapshot)) throw new OperationError('not_found', 'snapshot not from facade');
      const protocol = unshown.has(snapshot.id) ? null : Object.hasOwn(snapshot.state ?? {}, 'protocol') ? snapshot.state.protocol : { stage: 'payment-handoff' };
      return { paymentMode: 'native', reportedTxHash: snapshot.state?.reportedTxHash ?? null, protocol,
        ...(snapshot.status === 'settled_verified' ? { receipt: { txHash: snapshot.state.reportedTxHash, verifiedAt: snapshot.updatedAt } } : {}) };
    },
    // The native payment is handed out once, as the terms name it, and saved as it is handed out.
    async prepareHandoff({ operationId, token }) {
      const payload = matchingPayment(baseTerms, BUYER, { nonce: 7 }), { to: target, amount: amountOs } = payload.content;
      const { changes } = db.prepare("UPDATE operations SET status = 'payment_handoff' WHERE id = ? AND status = 'approved'").run(operationId);
      if (changes) payments.save({ operationId, kind: 'dem-transfer', network: baseTerms.network, from: BUYER, nonceFence: 6, expectedNonce: 7, target, amountOs, payload });
      return { operation: purchases.portalOperation(operationId, token), payload };
    },
    planRunning(snapshot) {
      if (!tokens.has(snapshot)) throw new OperationError('not_found', 'snapshot not from facade');
      return false;
    },
    status(accountId, id) {
      return { operation: purchases.portalOperation(id, ops.handoffTokenFor(id)), history: ops.history(id), recoveryHeld: held.has(id) };
    },
    async reportWalletResult(args) {
      calls.push(['reportWalletResult', args]);
      if (activeReport) return activeReport(args);
      return { operation: purchases.portalOperation(args.operationId, args.token), verification: { outcome: 'verified' } };
    },
    async verifyDeal(args) {
      calls.push(['verifyDeal', args]);
      if (verifyDealImpl) return verifyDealImpl(args, purchases, ops, db);
      const op = ops.get(args.accountId, args.operationId);
      tokens.set(op, ops.handoffTokenFor(op.id));
      return { operation: op, verification: { outcome: 'verified', txHash: args.txHash } };
    },
    async protocolRecheck(args) {
      calls.push(['protocolRecheck', args]);
      if (protocolRecheckImpl) return protocolRecheckImpl(args);
      return { operation: purchases.portalOperation(args.operationId, args.token), verification: null };
    },
  };
  const purchaseReportRecorder = withRecorder ? createPurchaseReportRecorder({ db, ops, now }) : null;
  const config = {
    publicOrigin: PUBLIC_ORIGIN, dataDir, portalAutoAdvance, intentApproval: 'off',
    showcaseWalkthrough: 'off', showcaseReportView: false, showcaseLedger: false, sellerIdentities: 'off',
    embeddedWallet: { writes: 'off' }, identityWrites: 'held',
  };
  const router = createPortalRouter({
    config, db, authServer: null, accounts, challenges, purchases,
    identityActions: {}, sellerIdentities: null, linkSecret: 'l'.repeat(40),
    logger: SILENT_LOGGER, authenticateProbeBearer: null, chain: null, now,
    stopped: createStopFileCheck({ dataDir, logger: SILENT_LOGGER }),
    stopSync, stopGuard, purchaseReportRecorder, relayAccess: createRelayAccess({ db, now }),
  });
  const app = express();
  app.use(router);
  return { dataDir, db, ops, purchases, stopGuard, calls, seed, app, held };
}

test('/report records passively under KILL on the enabled app without active continuation, handles SDK stop-seam races, maps refusal codes, and refuses when recorder is absent', async (t) => {
  // Mounted on real createApp(on): portalOperation returns the facade's operation so purchaseView never answers 404.
  const { h } = await switchOnHarness(t);
  const user = await linkedUser(h);
  const { operation: op1, handoffToken: tok1 } = h.app.services.ops.createIdempotent({ ...purchaseArgs(h, user, { key: 't17-report' }), status: 'payment_handoff' });
  const p = { id: op1.id, token: tok1 };
  writeFileSync(join(h.dataDir, 'KILL'), '');

  const stoppedRes = await postJson(h, `/portal/api/purchase/${p.id}/report`, { token: p.token, txHash: HASH_1 });
  assert.equal(stoppedRes.status, 200);
  assert.equal(stoppedRes.body.id, p.id);
  assert.equal(stoppedRes.body.verification, null);
  assert.equal(stoppedRes.body.walletReports.length, 1);
  assert.equal(stoppedRes.body.walletReports[0].txHash, HASH_1);
  assert.equal(stoppedRes.body.status, 'payment_handoff');

  // Refusal mappings: invalid_report -> 400, not_found -> 404, evidence_limit -> 409.
  const badHash = await postJson(h, `/portal/api/purchase/${p.id}/report`, { token: p.token, txHash: 'not-hex' });
  assert.equal(badHash.status, 400);
  assert.equal(badHash.body.error, 'invalid_report');

  const badToken = await postJson(h, `/portal/api/purchase/${p.id}/report`, { token: 'x'.repeat(43), txHash: HASH_1 });
  assert.equal(badToken.status, 404);
  assert.equal(badToken.body.error, 'not_found');

  for (let i = 2; i <= 8; i++) {
    const r = await postJson(h, `/portal/api/purchase/${p.id}/report`, { token: p.token, txHash: String(i).repeat(64) });
    assert.equal(r.status, 200);
  }
  const ninth = await postJson(h, `/portal/api/purchase/${p.id}/report`, { token: p.token, txHash: '9'.repeat(64) });
  assert.equal(ninth.status, 409);
  assert.equal(ninth.body.error, 'evidence_limit');

  // SDK stop-seam refusal during active call: falls back once to passive recorder without retrying active reporter.
  for (const code of ['writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']) {
    const raceWorld = reportWorld(t, {
      activeReport: async () => { throw new OperationError(code, `sdk ${code}`); },
    });
    const server = await listenApp(raceWorld.app);
    t.after(() => server.close());
    const pr = raceWorld.seed(`race-${code}`, 'payment_uncertain');
    const res = await postJsonRaw(server.origin, `/portal/api/purchase/${pr.id}/report`, { token: pr.token, txHash: HASH_1 });
    assert.equal(res.status, 200, code);
    assert.equal(res.body.verification, null, code);
    assert.equal(res.body.walletReports[0].txHash, HASH_1, code);
    assert.equal(raceWorld.calls.length, 1, `${code}: active reporter called once, never retried`);
    assert.equal(raceWorld.stopGuard.isSuspended(pr.id), true, `${code}: suspension committed`);
  }

  // Absent adapter answers 503 not_configured (purchase_report_recorder_missing) without calling active reporter.
  const noRec = reportWorld(t, { withRecorder: false });
  const noRecServer = await listenApp(noRec.app);
  t.after(() => noRecServer.close());
  const pNo = noRec.seed('no-recorder', 'broadcast_reported');
  writeFileSync(join(noRec.dataDir, 'KILL'), '');
  const missingRes = await postJsonRaw(noRecServer.origin, `/portal/api/purchase/${pNo.id}/report`, { token: pNo.token, txHash: HASH_1 });
  assert.equal(missingRes.status, 503);
  assert.equal(missingRes.body.error, 'not_configured');
  assert.equal(missingRes.body.details.reason, 'purchase_report_recorder_missing');
  assert.deepEqual(noRec.calls, [], 'active reporter is never a fallback');
});

test('/report records passively for a suspended purchase after KILL removal and restart, refuses non-reportable status, and explicit paid resume verifies the newest recorded hash via verifyDeal', async (t) => {
  const world = reportWorld(t, {
    verifyDealImpl: async (args, _purchases, ops, db) => {
      db.prepare("UPDATE operations SET status = 'settled_verified', state = json_set(state, '$.reportedTxHash', ?) WHERE id = ?").run(args.txHash, args.operationId);
      // Register through portalOperation so facade identity holds.
      const facadeOp = world.purchases.portalOperation(args.operationId, ops.handoffTokenFor(args.operationId));
      return { operation: facadeOp, verification: { outcome: 'verified', txHash: args.txHash } };
    },
  });
  const server = await listenApp(world.app);
  t.after(() => server.close());

  // Non-reportable status keeps 400 invalid_report and writes nothing.
  const nonReportable = world.seed('non-reportable', 'awaiting_approval');
  writeFileSync(join(world.dataDir, 'KILL'), '');
  const badStatus = await postJsonRaw(server.origin, `/portal/api/purchase/${nonReportable.id}/report`, { token: nonReportable.token, txHash: HASH_1 });
  assert.equal(badStatus.status, 400);
  assert.equal(badStatus.body.error, 'invalid_report');
  assert.deepEqual(world.db.prepare('SELECT * FROM purchase_wallet_reports WHERE operation_id = ?').all(nonReportable.id), []);

  // Suspend a payment_handoff purchase under KILL, remove KILL, then record two reports while suspended.
  const p = world.seed('suspended-report', 'payment_handoff');
  assert.equal((await postJsonRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token })).body.error, 'writes_stopped');
  rmSync(join(world.dataDir, 'KILL'));

  const firstRep = await postJsonRaw(server.origin, `/portal/api/purchase/${p.id}/report`, { token: p.token, txHash: HASH_1 });
  assert.equal(firstRep.status, 200);
  assert.equal(firstRep.body.verification, null);
  assert.equal(firstRep.body.walletReports.length, 1);
  assert.equal(firstRep.body.status, 'payment_handoff');
  assert.equal(world.stopGuard.isSuspended(p.id), true, 'report leaves suspension row');
  assert.deepEqual(world.calls, [], 'zero active calls for suspended report');

  // Record a second newer hash.
  const secondRep = await postJsonRaw(server.origin, `/portal/api/purchase/${p.id}/report`, { token: p.token, txHash: HASH_2 });
  assert.equal(secondRep.status, 200);
  assert.equal(secondRep.body.walletReports.length, 2);

  // Automatic poll stays suspended and never calls verifyDeal.
  const pollRes = await postJsonRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token });
  assert.equal(pollRes.status, 409);
  assert.equal(pollRes.body.error, 'writes_suspended');
  assert.deepEqual(world.calls, []);

  // Clean restart durability check on a separate suspended purchase with report.
  const { h } = await switchOnHarness(t);
  const user = await linkedUser(h);
  const { operation: opR, handoffToken: tokR } = h.app.services.ops.createIdempotent({ ...purchaseArgs(h, user, { key: 't18-restart' }), status: 'payment_uncertain' });
  const pRestart = { id: opR.id, token: tokR };
  writeFileSync(join(h.dataDir, 'KILL'), '');
  const beforeRestart = await postJson(h, `/portal/api/purchase/${pRestart.id}/report`, { token: pRestart.token, txHash: HASH_1 });
  assert.equal(beforeRestart.status, 200);
  rmSync(join(h.dataDir, 'KILL'));
  await h.restart();
  const automatic = await postJson(h, `/portal/api/purchase/${pRestart.id}/protocol/recheck`, { token: pRestart.token });
  assert.deepEqual([automatic.status, automatic.body.error], [409, 'writes_suspended'], 'an automatic call refuses after the restart');
  const afterRestart = await postJson(h, `/portal/api/purchase/${pRestart.id}/report`, { token: pRestart.token, txHash: HASH_2 });
  assert.equal(afterRestart.status, 200);
  assert.equal(afterRestart.body.verification, null);
  assert.deepEqual(afterRestart.body.walletReports.map((r) => r.txHash), [HASH_1, HASH_2]);
  assert.equal(afterRestart.body.status, 'payment_uncertain');

  // Explicit buyer resume click reaches verifyDeal with the newest recorded hash (HASH_2) instead of protocolRecheck.
  const resumeRes = await postJsonRaw(server.origin, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token, resume: true });
  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.body.status, 'settled_verified');
  assert.equal(resumeRes.body.verification.outcome, 'verified');
  assert.equal(world.calls.length, 1);
  assert.equal(world.calls[0][0], 'verifyDeal');
  assert.equal(world.calls[0][1].txHash, HASH_2, 'newest recorded hash reaches verifyDeal');
  assert.equal(world.calls[0][1].attachOnly, true);
});

test('a hash that was reported with a wallet error is not taken for this payment by the click after a stop', async (t) => {
  const world = reportWorld(t), server = await listenApp(world.app), kill = join(world.dataDir, 'KILL');
  t.after(() => server.close());
  const post = (p, route, body) => postJsonRaw(server.origin, `/portal/api/purchase/${p.id}/${route}`, { token: p.token, ...body });
  const withError = { txHash: HASH_2, walletError: 'TEST unknown', walletErrorCode: 'outcome_unknown' };
  for (const [key, reports, expected] of [
    ['error-only', [withError], ['protocolRecheck', undefined]],
    ['alone-first', [{ txHash: HASH_1 }, withError], ['verifyDeal', HASH_1]],
    ['alone-last', [withError, { txHash: HASH_1 }], ['verifyDeal', HASH_1]],
    ['same-hash-again-alone', [withError, { txHash: HASH_2 }], ['verifyDeal', HASH_2]],
  ]) {
    const p = world.seed(key);
    writeFileSync(kill, '');
    for (const report of reports) assert.equal((await post(p, 'report', report)).status, 200, key);
    assert.equal((await post(p, 'protocol/recheck', {})).body.error, 'writes_stopped', key);
    rmSync(kill);
    world.calls.length = 0;
    assert.equal((await post(p, 'protocol/recheck', { resume: true })).status, 200, key);
    assert.deepEqual(world.calls.map(([name, args]) => [name, args.txHash]), [expected], key);
  }
});

const CHAIN = 'b'.repeat(64);
const PINNED = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'demos-testnet', chainIdentity: CHAIN, methods: ['sendTransaction'] };
const LAYERS = { transfer: 'not-observed', dacsPurchase: 'not-evidenced', service: 'not-delivered', completedCopies: 'not-exchanged', humanAcceptance: 'not-recorded' };
const RECHECK = 'Re-check DACS steps';
const PAGES = [['plain', 'off'], ['auto-advance', 'on']];

// The mounted router with a purchase that carries a native payment, and `open()`: the shipped page over HTTP to that router.
async function pageWorld(t, portalAutoAdvance, page, { beforeVerify = async () => {}, ...impl } = {}) {
  const world = reportWorld(t, {
    portalAutoAdvance, domain: { mode: 'public-chain-read', network: PINNED.network, chainIdentity: CHAIN }, ...impl,
    verifyDealImpl: async (args, purchases, ops, db) => {
      await beforeVerify(args);
      // As the client does: only a call that may attach the hash it names settles the purchase.
      const settles = args.attachOnly === true && args.txHash !== undefined;
      if (settles) db.prepare("UPDATE operations SET status = 'settled_verified', state = json_set(state, '$.reportedTxHash', ?) WHERE id = ?").run(args.txHash, args.operationId);
      return { operation: purchases.portalOperation(args.operationId, ops.handoffTokenFor(args.operationId)),
        verification: { outcome: settles ? 'verified' : args.attachOnly ? 'not_broadcast' : 'readback_only' } };
    },
  });
  const server = await listenApp(world.app), kill = join(world.dataDir, 'KILL');
  t.after(() => server.close());
  async function open(p, { noted = false, onSend = () => {}, onRoute = () => {}, reply = { success: true, data: { hash: HASH_1 } } } = {}) {
    const { status, terms, termsHash } = world.ops.get(p.accountId, p.id), sent = [], shared = tabStorage();
    if (noted) shared.setItem(`dacs:payment:${p.id}`, JSON.stringify({ nonce: 7, txHash: HASH_1 }));
    const h = portalHarness({ status }, null, { page, shared, token: p.token, profile: PINNED, fixture: { id: p.id, terms, termsHash, address: BUYER },
      transport: (path, options) => {
        const route = path.split('/').slice(5).join('/');
        sent.push([route, JSON.parse(options.body)]);
        const override = onRoute(route, path, options);
        return override !== undefined ? override : fetch(`${server.origin}${path}`, options);
      } });
    h.context.fakeProvider.request = async (request) => {
      h.wallet.push(request);
      if (request.method === 'readEffectHistory') return { success: true, data: { lane: request.params[0].lane, hash: null, records: [] } };
      onSend();
      return reply;
    };
    t.after(() => h.destroy());
    const flow = h.document.getElementById('flow'), buttons = () => flow.querySelectorAll('button');
    await h.start();
    return { h, sent, text: () => flow.text, labels: () => buttons().map((button) => button.text),
      button: (label) => buttons().find((button) => button.text === label),
      click: (label) => buttons().find((button) => button.text === label).fire('click') };
  }
  const post = (p, route, body = {}) => postJsonRaw(server.origin, `/portal/api/purchase/${p.id}/${route}`, { token: p.token, ...body });
  return { world, open, post, stop: () => writeFileSync(kill, ''), go: () => rmSync(kill),
    seed: (key, status, protocol = { nativePayment: {}, layers: LAYERS }) => world.seed(key, status, protocol) };
}

for (const [page, portalAutoAdvance] of PAGES) {
  test(`${page} page: a payment reported while the stop file is there is verified after the removal by one click, and by nothing before it`, async (t) => {
    const w = await pageWorld(t, portalAutoAdvance, page), p = w.seed('page-resume', 'approved');
    const { h, sent, text, labels, click } = await w.open(p, { onSend: w.stop });
    await click('Send payment from wallet');
    assert.deepEqual(sent.at(-1), ['report', { token: p.token, txHash: HASH_1 }]);
    assert.deepEqual(w.world.db.prepare('SELECT tx_hash FROM purchase_wallet_reports WHERE operation_id = ?').all(p.id).map((row) => row.tx_hash), [HASH_1]);
    assert.ok(text().includes('Payment outcome unknown'), 'the payment is noted on the page');
    assert.deepEqual(labels(), [RECHECK], 'one click is offered beside the noted payment');

    // Under the stop a click only learns that writes are stopped, and after the removal time alone resumes nothing.
    await click(RECHECK);
    assert.deepEqual(w.world.ops.get(p.accountId, p.id).status, 'payment_handoff');
    w.go();
    const before = sent.length;
    for (let i = 0; i < 4; i++) await h.clock.advance(10000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(sent.slice(before).every(([route, body]) => ['auto/recheck', 'view'].includes(route) && body.resume === undefined), JSON.stringify(sent));
    assert.equal(w.world.calls.some(([, args]) => args.attachOnly), false, 'nothing resumes without a click');
    assert.equal(w.world.stopGuard.isSuspended(p.id), true);
    assert.deepEqual(labels(), [RECHECK]);

    await click(RECHECK);
    assert.deepEqual(sent.filter(([, body]) => body.resume).at(-1), ['protocol/recheck', { token: p.token, resume: true }]);
    assert.deepEqual(w.world.calls.filter(([, args]) => args.attachOnly).map(([name, args]) => [name, args.txHash]), [['verifyDeal', HASH_1]]);
    assert.equal(w.world.ops.get(p.accountId, p.id).status, 'settled_verified');
    assert.ok(text().includes('settled_verified') && text().includes(HASH_1), text());
    assert.equal(w.world.stopGuard.isSuspended(p.id), false);
    assert.equal(h.wallet.length, 1, 'the wallet was asked for one payment');
  });

  test(`${page} page: each native payment status offers the resuming click only while its row is there, also beside a noted payment`, async (t) => {
    const w = await pageWorld(t, portalAutoAdvance, page), auto = page === 'auto-advance';
    for (const status of ['payment_handoff', 'payment_uncertain', 'broadcast_reported']) for (const noted of [false, true]) {
      const label = `${status} noted=${noted}`, open = w.seed(`open-${label}`, status), paused = w.seed(`paused-${label}`, status);
      // Without a row both pages offer Re-check without paused text and without sending resume: true.
      const plain = await w.open(open, { noted });
      assert.deepEqual(plain.labels(), [RECHECK], label);
      assert.ok(!plain.text().includes('was paused while writes were stopped'), label);
      await plain.click(RECHECK);
      assert.deepEqual(plain.sent.at(-1), [auto ? 'auto/recheck' : 'protocol/recheck', { token: open.token }], label);
      w.stop();
      assert.equal((await w.post(paused, 'report', { txHash: HASH_2 })).status, 200, label);
      w.go();
      const shown = await w.open(paused, { noted });
      assert.deepEqual(shown.labels(), [RECHECK], label);
      assert.ok(shown.text().includes('was paused while writes were stopped'), label);
      w.world.calls.length = 0;
      await shown.click(RECHECK);
      assert.deepEqual([shown.sent.at(-1), w.world.calls.length, w.world.ops.get(paused.accountId, paused.id).status],
        [['protocol/recheck', { token: paused.token, resume: true }], 1, 'settled_verified'], label);
    }
  });
}

test('a page that was open during the stop shows the saved pause after a refused click, and the next click resumes the purchase', async (t) => {
  const w = await pageWorld(t, 'off', 'plain');
  for (const status of ['agreement_pending', 'payment_handoff']) for (const refusal of ['writes_stopped', 'writes_suspended']) {
    const label = `${status} ${refusal}`, p = w.seed(`open-${label}`, status), { sent, labels, click, h } = await w.open(p);
    const buttons = labels();
    w.stop();
    if (refusal === 'writes_suspended') {
      // Another request met the stop, and the page learns of it only after the removal.
      assert.equal((await w.post(p, 'protocol/recheck')).body.error, 'writes_stopped', label);
      w.go();
    }
    await click(RECHECK);
    assert.deepEqual(sent.slice(-2), [['protocol/recheck', { token: p.token }], ['view', { token: p.token }]], label);
    assert.match(h.document.getElementById('log').text, refusal === 'writes_stopped' ? /stopped/ : /paused|suspended/, label);
    assert.deepEqual(labels(), buttons, label);
    assert.equal(w.world.stopGuard.isSuspended(p.id), true, label);
    if (refusal === 'writes_stopped') w.go();

    w.world.calls.length = 0;
    await click(RECHECK);
    assert.deepEqual(sent.at(-1), ['protocol/recheck', { token: p.token, resume: true }], label);
    assert.deepEqual(w.world.calls.map(([name]) => name), ['protocolRecheck'], label);
    assert.equal(w.world.stopGuard.isSuspended(p.id), false, label);
    assert.equal(h.wallet.length, 0, label);
  }
});

for (const [page, portalAutoAdvance] of PAGES) test(`${page} page: each stop refusal of a Re-check click draws the saved pause with one button, and the next click resumes the purchase`, async (t) => {
  const w = await pageWorld(t, portalAutoAdvance, page), first = page === 'auto-advance' ? 'auto/recheck' : 'protocol/recheck';
  for (const code of ['writes_stopped', 'writes_suspended', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']) {
    const p = w.seed(`click-${code}`, 'payment_uncertain');
    let refusing = false;
    const { h, sent, text, labels, click } = await w.open(p, { onRoute: (route) => {
      if (!refusing || !route.endsWith('/recheck')) return undefined;
      refusing = false;
      w.world.stopGuard.commitObservation({ operationId: p.id, route: 'protocol/recheck', cause: 'stopped' });
      return Promise.resolve({ ok: false, status: 409, json: async () => ({ error: code, message: `TEST ${code}` }) });
    } });
    assert.deepEqual([labels(), text().includes('was paused while writes were stopped')], [[RECHECK], false], code);
    refusing = true;
    await click(RECHECK);
    assert.deepEqual(sent.slice(-2), [[first, { token: p.token }], ['view', { token: p.token }]], code);
    assert.deepEqual([labels(), text().includes('was paused while writes were stopped')], [[RECHECK], true], code);
    // The automatic page reads a saved pause as the state of the purchase, not as an error.
    assert.equal(h.document.getElementById('log').text.includes(`TEST ${code}`), !(page === 'auto-advance' && code === 'writes_suspended'), code);

    await click(RECHECK);
    assert.deepEqual(sent.at(-1), ['protocol/recheck', { token: p.token, resume: true }], code);
    assert.equal(w.world.stopGuard.isSuspended(p.id), false, code);
    assert.equal(h.wallet.length, 0, code);
    h.destroy();
  }
});

test('an automatic check that met the stop only reads, also when the stop goes away while it waits, and a click meanwhile starts its own work', async (t) => {
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const w = await pageWorld(t, 'on', 'auto-advance', { beforeVerify: () => waiting }), p = w.seed('auto-read', 'payment_handoff');
  w.stop();
  const first = await w.post(p, 'auto/recheck', { txHash: HASH_1 });
  assert.deepEqual([first.status, first.body.poll?.pending, first.body.writesSuspended], [200, true, true]);
  assert.equal(w.world.db.prepare('SELECT route FROM stop_suspensions WHERE operation_id = ?').get(p.id).route, 'auto/recheck', 'the automatic check writes the row itself');
  w.go();
  assert.equal((await w.post(p, 'protocol/recheck', { resume: true })).status, 200);
  release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(w.world.calls[0], ['verifyDeal', { accountId: p.accountId, operationId: p.id }], 'nothing to attach is handed to the client');
  assert.equal(w.world.ops.get(p.accountId, p.id).status, 'payment_handoff', 'the check that met the stop continued nothing');
  assert.deepEqual(w.world.calls.slice(1).map(([name]) => name), ['protocolRecheck'], 'the click ran its own work');
});

test('the suspended row goes only when the client took the resumed call: a refusal, a failure, an older result, a held purchase or a new stop leaves it, and the next report is still saved', async (t) => {
  let recheck, verify;
  const world = reportWorld(t, { protocolRecheckImpl: (args) => recheck(args), verifyDealImpl: (args) => verify(args) });
  const server = await listenApp(world.app), kill = join(world.dataDir, 'KILL');
  t.after(() => server.close());
  const post = (p, route, body = {}) => postJsonRaw(server.origin, `/portal/api/purchase/${p.id}/${route}`, { token: p.token, ...body });
  const click = (p) => post(p, 'protocol/recheck', { resume: true }), poll = (p) => post(p, 'protocol/recheck');
  const rowOf = (p) => world.db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').get(p.id);
  const done = (args) => ({ operation: world.purchases.portalOperation(args.operationId, args.token), verification: null });
  const settled = () => new Promise((resolve) => setTimeout(resolve, 50));
  // Holds a client call until `open()`.
  const gate = () => { let open; const opened = new Promise((resolve) => { open = resolve; }); return { opened, open }; };
  async function stopAt(p) {
    writeFileSync(kill, '');
    assert.equal((await poll(p)).body.error, 'writes_stopped');
    rmSync(kill);
  }
  async function suspended(key) { const p = world.seed(key, 'payment_uncertain'); await stopAt(p); return p; }
  async function savesReport(p, label) {
    const active = () => world.calls.filter(([name]) => name === 'reportWalletResult').length, before = active();
    const { status, body } = await post(p, 'report', { txHash: HASH_1 });
    assert.deepEqual([status, body.walletReports?.map((report) => report.txHash), active()], [200, [HASH_1], before], label);
  }

  await t.test('a refusal at once never touches the row', async () => {
    const p = await suspended('refused'), row = rowOf(p);
    let during;
    recheck = async () => { during = rowOf(p); throw new OperationError('recovery_held', 'TEST held'); };
    const refused = await click(p);
    assert.deepEqual([refused.status, refused.body.error], [409, 'recovery_held']);
    assert.deepEqual([during, rowOf(p)], [row, row], 'the row is there while the client decides and after it refused');
    await savesReport(p, 'refused');
  });

  await t.test('a refusal after a pending answer leaves the row as it was, and the waiting page gets that refusal', async () => {
    const p = await suspended('late'), row = rowOf(p), held = gate();
    recheck = async () => { await held.opened; throw new OperationError('listing_not_transactable', 'TEST refused later'); };
    const pending = await click(p);
    assert.deepEqual([pending.body.poll.pending, pending.body.writesSuspended, rowOf(p)], [true, false, row], 'the row stays saved while the client works, and the page can follow the work');
    // A server that starts on the same database while the client works, or after a stop of this one, still finds the pause.
    assert.equal(createStopGuard({ stopped: () => false, db: world.db, dataDir: world.dataDir }).isSuspended(p.id), true);
    held.open(); await settled();
    assert.deepEqual(rowOf(p), row, 'the same time, cause and route');
    assert.equal((await poll(p)).body.error, 'listing_not_transactable');
    assert.equal((await poll(p)).body.error, 'writes_suspended', 'no automatic check starts work of its own');
    await savesReport(p, 'late');
  });

  await t.test('an older result answers the click without removing the row', async () => {
    const p = world.seed('older', 'payment_uncertain'), held = gate();
    recheck = async (args) => { await held.opened; return done(args); };
    assert.equal((await poll(p)).body.poll.pending, true);
    await stopAt(p);
    const row = rowOf(p), joined = await click(p);
    assert.deepEqual([joined.body.poll.pending, joined.body.writesSuspended, rowOf(p)], [true, true, row], 'work from before the stop is still running');
    held.open(); await settled();
    const older = await click(p);
    assert.deepEqual([older.status, older.body.writesSuspended, rowOf(p)], [200, true, row], 'its result is kept for the next poll');
    const own = await click(p);
    assert.deepEqual([own.status, own.body.writesSuspended, rowOf(p)], [200, false, undefined], 'the next click runs its own call');
  });

  await t.test('a purchase held for readback keeps its row, also while its read is slow', async () => {
    const p = await suspended('held'), row = rowOf(p), held = gate();
    await savesReport(p, 'held');
    world.held.add(p.id);
    verify = async (args) => { await held.opened; return { operation: world.purchases.portalOperation(args.operationId, p.token), verification: { outcome: 'readback_only' } }; };
    const pending = await click(p);
    assert.deepEqual([pending.body.poll.pending, pending.body.writesSuspended, rowOf(p)], [true, true, row]);
    held.open(); await settled();
    assert.deepEqual([(await click(p)).body.verification, rowOf(p)], [{ outcome: 'readback_only' }, row]);
    await savesReport(p, 'held');
  });

  await t.test('a success after a pending answer removes the row once the client is done', async () => {
    const p = await suspended('late-success'), row = rowOf(p), held = gate();
    recheck = async (args) => { await held.opened; return done(args); };
    assert.deepEqual([(await click(p)).body.poll.pending, rowOf(p)], [true, row]);
    held.open(); await settled();
    assert.equal(rowOf(p), undefined);
    assert.deepEqual([(await poll(p)).body.poll.pending, world.stopGuard.isSuspended(p.id)], [false, false]);
  });

  await t.test('a stop recorded while the client works stays recorded after its success', async () => {
    const p = await suspended('again'), held = gate();
    recheck = async (args) => { await held.opened; return done(args); };
    assert.equal((await click(p)).body.poll.pending, true);
    assert.equal(world.stopGuard.isSuspended(p.id), false);
    await stopAt(p);
    assert.equal(world.stopGuard.isSuspended(p.id), true, 'the new stop counts at once');
    held.open(); await settled();
    assert.equal(rowOf(p)?.cause, 'stopped');
  });

  await t.test('a seller suspension noted while the client works counts at once, and the row stays as it was', async () => {
    const p = await suspended('noted'), row = rowOf(p), held = gate();
    recheck = async (args) => { await held.opened; return done(args); };
    assert.equal((await click(p)).body.poll.pending, true);
    assert.equal(world.stopGuard.isSuspended(p.id), false);
    world.stopGuard.noteObserved({ operationId: p.id, cause: 'seller_stopped', route: 'protocol/recheck' });
    assert.deepEqual([world.stopGuard.isSuspended(p.id), rowOf(p)], [true, row]);
    held.open(); await settled();
    assert.deepEqual([world.stopGuard.isSuspended(p.id), rowOf(p)], [true, row]);
  });

  await t.test('a stop that no other check saw keeps the row when the client succeeds', async () => {
    const p = await suspended('unseen'), row = rowOf(p);
    recheck = async (args) => { writeFileSync(kill, ''); return done(args); };
    assert.equal((await click(p)).status, 200);
    rmSync(kill);
    assert.deepEqual(rowOf(p), row);
  });
});

for (const [page, portalAutoAdvance] of PAGES) {
  test(`${page} page: a wallet refusal reported while the stop file is there never names cancelled terms as the reason`, async (t) => {
    const w = await pageWorld(t, portalAutoAdvance, page), p = w.seed('page-refusal', 'approved');
    const { sent, text, labels, click } = await w.open(p, { onSend: w.stop, reply: { success: false, data: null, error: { code: 'user_rejected', message: 'TEST rejected' } } });
    await click('Send payment from wallet');
    assert.equal(sent.at(-1)[0], 'report');
    assert.ok(text().includes(`The price was not sent to the seller. Recording the order may already have cost storage and network fees. You can ask to cancel this purchase. Keep your order number: ${p.id}.`), text());
    assert.ok(!text().includes('same terms as a cancelled payment'), text());
    assert.deepEqual(labels(), [RECHECK]);
  });

  test(`${page} page: a payment_recovery_uncertain refusal on resume ends the unsent proof and never offers a payment`, async (t) => {
    const w = await pageWorld(t, portalAutoAdvance, page, {
      protocolRecheckImpl: async () => { throw new OperationError('payment_recovery_uncertain', 'TEST journal unreadable'); },
    }), p = w.seed('page-refusal-uncertain', 'approved');
    const { h, sent, text, labels, click } = await w.open(p, { onSend: w.stop, reply: { success: false, data: null, error: { code: 'user_rejected', message: 'TEST rejected' } } });
    const logText = () => h.document.getElementById('log').text;
    await click('Send payment from wallet');
    assert.equal(sent.at(-1)[0], 'report');
    assert.ok(text().includes(`The price was not sent to the seller. Recording the order may already have cost storage and network fees. You can ask to cancel this purchase. Keep your order number: ${p.id}.`), text());
    assert.deepEqual(labels(), [RECHECK]);

    // While the stop file is still there, writes_stopped does not end the proof.
    await click(RECHECK);
    assert.ok(text().includes('The price was not sent to the seller. Recording the order may already have cost storage and network fees.'), text());
    assert.deepEqual(labels(), [RECHECK]);

    // After removing the stop file, clicking Re-check hits payment_recovery_uncertain:
    // the log shows the unknown-payment refusal, the unsent price text is gone, and no payment is offered.
    w.go();
    await click(RECHECK);
    assert.ok(logText().includes('It is not known whether the payment was sent. Nothing was changed. Do not pay again. Check again later.'), logText());
    assert.ok(!text().includes('The price was not sent') && !text().includes('Nothing was sent') && !text().includes('Nothing was paid'), text());
    assert.ok(text().includes('Payment status: unknown. Do not pay again.'), text());
    assert.doesNotMatch(text(), /Send payment from wallet|Approve exact terms/);
    assert.deepEqual(labels(), [RECHECK]);
    assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1);
    assert.equal(w.world.stopGuard.isSuspended(p.id), true);
  });
}

for (const trigger of ['automatic', 'click']) {
  test(`auto-advance page (not paused): a payment_recovery_uncertain refusal on /auto/recheck (${trigger}) ends the unsent proof and never offers a payment`, async (t) => {
    let w;
    w = await pageWorld(t, 'on', 'auto-advance', {
      activeReport: async (args) => ({ operation: w.world.purchases.portalOperation(args.operationId, args.token), verification: { outcome: 'no_transaction_reported' } }),
      beforeVerify: async () => { throw new OperationError('payment_recovery_uncertain', 'TEST journal unreadable'); },
    });
    const p = w.seed(`auto-uncertain-${trigger}`, 'approved');
    const { h, sent, text, labels, click } = await w.open(p, {
      reply: { success: false, data: null, error: { code: 'user_rejected', message: 'TEST rejected' } },
    });
    const logText = () => h.document.getElementById('log').text;
    await click('Send payment from wallet');
    assert.equal(sent.at(-1)[0], 'report');
    assert.ok(text().includes(`The price was not sent to the seller. Recording the order may already have cost storage and network fees. You can ask to cancel this purchase. Keep your order number: ${p.id}.`), text());
    assert.deepEqual(labels(), [RECHECK]);
    assert.equal(w.world.stopGuard.isSuspended(p.id), false);

    if (trigger === 'automatic') {
      await h.clock.advance(500);
      for (let i = 0; i < 200 && !logText().includes('It is not known'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    } else {
      await click(RECHECK);
    }

    assert.ok(sent.some(([route]) => route === 'auto/recheck'), JSON.stringify(sent));
    assert.ok(!sent.some(([route]) => route === 'protocol/recheck'), JSON.stringify(sent));
    assert.ok(logText().includes('It is not known whether the payment was sent. Nothing was changed. Do not pay again. Check again later.'), logText());
    assert.ok(!text().includes('The price was not sent') && !text().includes('Nothing was sent') && !text().includes('Nothing was paid'), text());
    assert.ok(text().includes('Payment status: unknown. Do not pay again.'), text());
    assert.doesNotMatch(text(), /Send payment from wallet|Approve exact terms/);
    assert.deepEqual(labels(), [RECHECK]);
    assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1);
    assert.equal(w.world.stopGuard.isSuspended(p.id), false);
  });
}

test('plain page: after an unclear wallet answer with a hash, a pending report keeps checking until the settled payment appears without a reload', async (t) => {
  let openGate, w;
  const gate = new Promise((resolve) => { openGate = resolve; });
  t.after(() => openGate());
  w = await pageWorld(t, 'off', 'plain', {
    activeReport: async (args) => {
      w.world.db.prepare("UPDATE operations SET state = json_set(state, '$.reportedTxHash', ?) WHERE id = ?").run(args.txHash, args.operationId);
      await gate;
      w.world.db.prepare("UPDATE operations SET status = 'settled_verified' WHERE id = ?").run(args.operationId);
      return { operation: w.world.purchases.portalOperation(args.operationId, args.token), verification: { outcome: 'verified' } };
    },
  });
  const p = w.seed('plain-unknown-pending', 'approved');
  const { h, sent, text, click } = await w.open(p, {
    reply: { success: false, data: { hash: HASH_1, nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } },
    onRoute: (route) => { if (route === 'protocol/recheck') openGate(); },
  });
  await click('Send payment from wallet');
  const afterReport = sent.slice(sent.findIndex(([route]) => route === 'report') + 1).map(([route]) => route);
  assert.deepEqual(afterReport, ['protocol/recheck']);
  assert.ok(text().includes('settled_verified') && text().includes(HASH_1), text());
  assert.doesNotMatch(text(), /Send payment from wallet|Approve exact terms/);
  assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1);
});

test('plain page: when the follow-up check of a pending report is refused by the stop file, the page reads /view once, shows Re-check, asks the wallet nothing and does not loop', async (t) => {
  let openGate, w;
  const gate = new Promise((resolve) => { openGate = resolve; });
  t.after(() => openGate());
  w = await pageWorld(t, 'off', 'plain', {
    activeReport: async (args) => {
      w.world.db.prepare("UPDATE operations SET state = json_set(state, '$.reportedTxHash', ?) WHERE id = ?").run(args.txHash, args.operationId);
      await gate;
      return { operation: w.world.purchases.portalOperation(args.operationId, args.token), verification: { outcome: 'unavailable' } };
    },
  });
  const p = w.seed('plain-pending-stop', 'approved');
  const { h, sent, text, labels, click } = await w.open(p, {
    reply: { success: true, data: { hash: HASH_1 } },
    onRoute: (route) => { if (route === 'protocol/recheck') w.stop(); },
  });
  await click('Send payment from wallet');
  const afterReport = sent.slice(sent.findIndex(([route]) => route === 'report') + 1).map(([route]) => route);
  assert.deepEqual(afterReport, ['protocol/recheck', 'view']);
  assert.deepEqual(labels(), [RECHECK]);
  assert.ok(text().includes('was paused while writes were stopped'), text());
  assert.doesNotMatch(text(), /Send payment from wallet|Approve exact terms/);
  assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1);
  assert.equal(h.clock.timers.size, 0);
  assert.equal(w.world.stopGuard.isSuspended(p.id), true);
  openGate();
});

for (const [page, portalAutoAdvance] of [['plain', 'off'], ['auto-advance', 'on'], ['hooked', 'off']]) {
  test(`${page} page: the wallet's unknown-outcome error is shown before follow-up starts and stays through settlement, failure and stop refusal`, async (t) => {
    const unknownReply = { success: false, data: { hash: HASH_1, nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } };
    const followRoute = page === 'auto-advance' ? 'auto/recheck' : 'protocol/recheck';

    for (const outcome of ['settled', 'failed', 'stopped']) {
      let openGate, w, logAtFollowStart = null;
      const gate = new Promise((resolve) => { openGate = resolve; });
      t.after(() => openGate());
      w = await pageWorld(t, portalAutoAdvance, page, {
        activeReport: async (args) => {
          w.world.db.prepare("UPDATE operations SET status = 'broadcast_reported', state = json_set(state, '$.reportedTxHash', ?) WHERE id = ?").run(args.txHash, args.operationId);
          await gate;
          if (outcome === 'stopped' && page === 'auto-advance') {
            w.world.stopGuard.commitObservation({ operationId: args.operationId, route: 'auto/recheck', cause: 'stopped' });
            throw new OperationError('writes_stopped', 'writes are stopped while the stop file is present');
          }
          if (outcome === 'settled') w.world.db.prepare("UPDATE operations SET status = 'settled_verified' WHERE id = ?").run(args.operationId);
          return { operation: w.world.purchases.portalOperation(args.operationId, args.token), verification: { outcome: outcome === 'settled' ? 'verified' : 'unavailable' } };
        },
      });
      const p = w.seed(`err-kept-${page}-${outcome}`, 'approved');
      let opened = null;
      const onRoute = (route) => {
        if (route === followRoute && logAtFollowStart === null) {
          logAtFollowStart = opened.h.document.getElementById('log').text;
          if (outcome === 'settled') openGate();
          else if (outcome === 'stopped' && page === 'auto-advance') setTimeout(openGate, 20);
          else if (outcome === 'stopped') w.stop();
        }
        if (outcome === 'failed' && route === followRoute) return Promise.reject(new Error('TEST fetch failed'));
      };
      opened = await w.open(p, { reply: unknownReply, onRoute });
      const { h, text, labels, button, click } = opened;
      const logText = () => h.document.getElementById('log').text;
      await click('Send payment from wallet');
      assert.ok(logAtFollowStart && logAtFollowStart.includes(HASH_1) && logAtFollowStart.includes('Do not start another payment'),
        `${page}/${outcome}: wallet error must be shown before follow-up starts; got: ${logAtFollowStart}`);
      assert.ok(logText().includes(HASH_1) && logText().includes('Do not start another payment'),
        `${page}/${outcome}: wallet error must stay after follow-up; got: ${logText()}`);
      if (outcome === 'settled') {
        assert.ok(text().includes('settled_verified') && text().includes(HASH_1), text());
      } else if (outcome === 'stopped') {
        assert.ok(logText().includes('writes are stopped'), `${page}/stopped: ${logText()}`);
        assert.ok(text().includes('was paused while writes were stopped'), `${page}/stopped: ${text()}`);
        assert.deepEqual(labels(), [RECHECK], `${page}/stopped`);
        assert.notEqual(button(RECHECK).disabled, true, `${page}/stopped button enabled`);
      }
      assert.doesNotMatch(text(), /Send payment from wallet|Approve exact terms/);
      assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1);
      openGate();
    }
  });
}

test('auto-advance page: Re-check DACS steps stays enabled and works after a pending wallet-error follow-up settles in an ended stage, or hits payment_recovery_uncertain or writes_stopped', async (t) => {
  const unknownReply = { success: false, data: { hash: HASH_1, nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } };
  for (const mode of ['settled-ended', 'uncertain', 'stopped']) {
    let openGate, w;
    const gate = new Promise((resolve) => { openGate = resolve; });
    t.after(() => openGate());
    const deferredProtocol = { nativePayment: {}, layers: LAYERS, stage: 'delivery-ready', delivery: { evidencePublication: 'deferred-to-explicit-sdk-finaliser' } };
    w = await pageWorld(t, 'on', 'auto-advance', {
      activeReport: async (args) => {
        w.world.db.prepare("UPDATE operations SET status = 'broadcast_reported', state = json_set(state, '$.reportedTxHash', ?) WHERE id = ?").run(args.txHash, args.operationId);
        await gate;
        if (mode === 'uncertain') throw new OperationError('payment_recovery_uncertain', 'TEST journal unreadable');
        if (mode === 'stopped') {
          w.world.stopGuard.commitObservation({ operationId: args.operationId, route: 'auto/recheck', cause: 'stopped' });
          throw new OperationError('writes_stopped', 'writes are stopped while the stop file is present');
        }
        w.world.db.prepare("UPDATE operations SET status = 'settled_verified', state = json_set(state, '$.protocol', json(?)) WHERE id = ?")
          .run(JSON.stringify(deferredProtocol), args.operationId);
        return { operation: w.world.purchases.portalOperation(args.operationId, args.token), verification: { outcome: 'verified' } };
      },
    });
    const p = w.seed(`auto-recheck-${mode}`, 'approved');
    const { h, sent, text, labels, button, click } = await w.open(p, {
      reply: unknownReply,
      onRoute: (route) => { if (route === 'auto/recheck') setTimeout(openGate, 20); },
    });
    const logText = () => h.document.getElementById('log').text;
    await click('Send payment from wallet');
    assert.deepEqual(labels(), [RECHECK], mode);
    assert.notEqual(button(RECHECK).disabled, true, `${mode}: Re-check button must stay enabled`);
    if (mode === 'settled-ended') assert.ok(text().includes('settled_verified') && text().includes(HASH_1), text());
    if (mode === 'uncertain') assert.ok(logText().includes('It is not known whether the payment was sent'), logText());
    if (mode === 'stopped') {
      assert.ok(logText().includes('writes are stopped'), logText());
      assert.ok(text().includes('was paused while writes were stopped'), text());
    }

    const beforeClick = sent.length;
    await click(RECHECK);
    const afterClick = sent.slice(beforeClick).map(([route]) => route);
    assert.ok(afterClick.includes(mode === 'stopped' ? 'protocol/recheck' : 'auto/recheck'),
      `${mode}: clicking Re-check must send a request; got ${JSON.stringify(afterClick)}`);
    assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1);
    openGate();
  }
});

// A settled purchase in a stage where the automatic checks stop.
const SETTLED_DEFERRED = { nativePayment: {}, layers: LAYERS, stage: 'delivery-ready', delivery: { evidencePublication: 'deferred-to-explicit-sdk-finaliser' } };
const settleDeferred = (world, id) => world.db.prepare("UPDATE operations SET status = 'settled_verified', state = json_set(state, '$.reportedTxHash', ?, '$.protocol', json(?)) WHERE id = ?")
  .run(HASH_1, JSON.stringify(SETTLED_DEFERRED), id);

for (const answered of ['not found yet', 'settled']) {
  test(`auto-advance page: a report answered at once (${answered}) keeps the warning not to pay again and its hash in the log, and Re-check DACS steps works`, async (t) => {
    let w;
    w = await pageWorld(t, 'on', 'auto-advance', {
      activeReport: async (args) => {
        if (answered === 'settled') settleDeferred(w.world, args.operationId);
        else w.world.db.prepare("UPDATE operations SET status = 'broadcast_reported', state = json_set(state, '$.reportedTxHash', ?) WHERE id = ?").run(args.txHash, args.operationId);
        return { operation: w.world.purchases.portalOperation(args.operationId, args.token), verification: { outcome: answered === 'settled' ? 'verified' : 'unavailable' } };
      },
    });
    const p = w.seed('auto-answered-at-once', 'approved');
    const { h, sent, text, labels, button, click } = await w.open(p, {
      reply: { success: false, data: { hash: HASH_1, nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } },
    });
    const logText = () => h.document.getElementById('log').text, checks = () => sent.filter(([route]) => route === 'auto/recheck').length;
    const warned = () => logText().includes(HASH_1) && logText().includes('Do not start another payment');
    await click('Send payment from wallet');
    assert.equal(sent.at(-1)[0], 'report');
    assert.ok(warned(), logText());

    if (answered === 'settled') {
      assert.ok(text().includes('settled_verified') && text().includes(HASH_1), text());
      assert.equal(h.clock.timers.size, 0);
    } else {
      assert.ok(logText().includes('Checking purchase state. Nothing is signed or resent.'), logText());
      await h.clock.advance(500);
      for (let i = 0; i < 200 && !text().includes('settled_verified'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(checks(), 1);
      assert.ok(warned(), logText());
    }
    assert.deepEqual(labels(), [RECHECK]);
    assert.notEqual(button(RECHECK).disabled, true, 'Re-check button must stay enabled');
    const before = checks();
    await click(RECHECK);
    assert.equal(checks(), before + 1);
    assert.doesNotMatch(text(), /Send payment from wallet|Approve exact terms/);
    assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1);
  });
}

test('auto-advance page: after a check of a settled purchase is dropped, Re-check DACS steps works again', async (t) => {
  const w = await pageWorld(t, 'on', 'auto-advance'), p = w.seed('auto-dropped-check', 'settled_verified');
  settleDeferred(w.world, p.id);
  let down = false;
  const { h, sent, text, labels, button, click } = await w.open(p, { onRoute: () => (down ? Promise.reject(new Error('TEST connection down')) : undefined) });
  const shown = text();
  assert.ok(shown.includes('settled_verified') && shown.includes(HASH_1), shown);
  assert.deepEqual(labels(), [RECHECK]);

  down = true;
  await click(RECHECK);
  assert.deepEqual(sent.slice(-2).map(([route]) => route), ['auto/recheck', 'view']);
  assert.equal(text(), shown);
  assert.notEqual(button(RECHECK).disabled, true, 'Re-check button must stay enabled');
  assert.ok(h.document.getElementById('log').text.includes('TEST connection down'), h.document.getElementById('log').text);

  down = false;
  await click(RECHECK);
  assert.equal(sent.at(-1)[0], 'auto/recheck');
  assert.equal(text(), shown);
  assert.notEqual(button(RECHECK).disabled, true);
  assert.deepEqual(h.wallet, []);
});

for (const [page, portalAutoAdvance] of PAGES) {
  test(`${page} page: a /report refused with payment_recovery_uncertain ends the unsent proof so an unsent price never stands beside It is not known`, async (t) => {
    const w = await pageWorld(t, portalAutoAdvance, page, {
      activeReport: async () => { throw new OperationError('payment_recovery_uncertain', 'TEST journal unreadable'); },
    });
    const p = w.seed(`report-uncertain-${page}`, 'approved');
    const { h, text, click } = await w.open(p, {
      reply: { success: false, data: null, error: { code: 'user_rejected', message: 'TEST rejected' } },
    });
    const logText = () => h.document.getElementById('log').text;
    await click('Send payment from wallet');
    assert.ok(logText().includes('It is not known whether the payment was sent. Nothing was changed. Do not pay again. Check again later.'), logText());
    assert.ok(!text().includes('The price was not sent') && !text().includes('Nothing was sent') && !text().includes('Nothing was paid'), text());
    assert.ok(!logText().includes('Nothing was sent') && !logText().includes('Nothing was paid'), logText());
    assert.ok(logText().includes('This payment may have been sent. Do not pay again.'), logText());
    assert.doesNotMatch(text(), /Send payment from wallet|Approve exact terms/);
    assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1);
  });
}

test('plain page: after the time limit of a pending read on a non-paused native payment, Re-check DACS steps is drawn once and works', async (t) => {
  let openGate, w, polls = 0;
  const gate = new Promise((resolve) => { openGate = resolve; });
  t.after(() => openGate());
  w = await pageWorld(t, 'off', 'plain', {
    activeReport: async (args) => {
      w.world.db.prepare("UPDATE operations SET status = 'broadcast_reported', state = json_set(state, '$.reportedTxHash', ?) WHERE id = ?").run(args.txHash, args.operationId);
      await gate;
      w.world.db.prepare("UPDATE operations SET status = 'settled_verified' WHERE id = ?").run(args.operationId);
      return { operation: w.world.purchases.portalOperation(args.operationId, args.token), verification: { outcome: 'verified' } };
    },
  });
  const p = w.seed('plain-deadline-recheck', 'approved');
  let fakeNow = Date.now();
  const opened = await w.open(p, {
    reply: { success: false, data: { hash: HASH_1, nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } },
    onRoute: (route) => {
      if (route === 'protocol/recheck') {
        polls += 1;
        if (polls === 2) fakeNow += 95000;
      }
    },
  });
  const { h, text, labels, click } = opened;
  h.context.Date = class extends Date { static now() { return fakeNow; } };
  // Only the waits between two reads are shortened. The 90 second limit of one read stays a real timer, which its answer clears.
  h.context.setTimeout = (fn, ms = 0) => { if (ms > 60000) return setTimeout(fn, ms).unref(); fakeNow += ms; return setImmediate(fn); };
  const logText = () => h.document.getElementById('log').text;
  await click('Send payment from wallet');
  assert.ok(logText().includes('Use “Re-check DACS steps” to look again.'), logText());
  assert.deepEqual(labels(), [RECHECK], 'Re-check button must be drawn once at deadline');
  assert.doesNotMatch(text(), /Send payment from wallet|Approve exact terms/);

  openGate();
  await click(RECHECK);
  assert.ok(text().includes('settled_verified') && text().includes(HASH_1), text());
  assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1);
});

test('plain page: when a resuming click is answered pending and the stop file returns, the page reads /view once and restores Re-check DACS steps', async (t) => {
  let openGate, w, polls = 0;
  const gate = new Promise((resolve) => { openGate = resolve; });
  t.after(() => openGate());
  w = await pageWorld(t, 'off', 'plain', {
    protocolRecheckImpl: async (args) => {
      await gate;
      return { operation: w.world.purchases.portalOperation(args.operationId, args.token), verification: null };
    },
  });
  const p = w.seed('plain-resume-stop-returns', 'payment_uncertain');
  w.stop();
  assert.equal((await w.post(p, 'protocol/recheck')).body.error, 'writes_stopped');
  w.go();

  const { h, sent, text, labels, click } = await w.open(p, {
    onRoute: (route) => {
      if (route === 'protocol/recheck') {
        polls += 1;
        if (polls === 2) w.stop();
      }
    },
  });
  h.context.setTimeout = (fn, ms = 0) => (ms > 60000 ? setTimeout(fn, ms).unref() : setImmediate(fn));
  assert.deepEqual(labels(), [RECHECK]);
  const beforeClick = sent.length;
  await click(RECHECK);
  const afterClick = sent.slice(beforeClick).map(([route]) => route);
  assert.deepEqual(afterClick, ['protocol/recheck', 'protocol/recheck', 'view']);
  assert.deepEqual(labels(), [RECHECK], 'Re-check button must be restored without a reload');
  assert.ok(text().includes('was paused while writes were stopped'), text());
  assert.equal(h.wallet.length, 0);
  openGate();
});

test('plain page: a payment without the DACS protocol keeps the first pending report answer and follows it to settlement', async (t) => {
  let openGate, w;
  const gate = new Promise((resolve) => { openGate = resolve; });
  t.after(() => openGate());
  w = await pageWorld(t, 'off', 'plain', {
    activeReport: async (args) => {
      if (args.txHash) {
        w.world.db.prepare("UPDATE operations SET status = 'broadcast_reported', state = json_set(state, '$.reportedTxHash', ?) WHERE id = ?").run(args.txHash, args.operationId);
        await gate;
        w.world.db.prepare("UPDATE operations SET status = 'settled_verified' WHERE id = ?").run(args.operationId);
        return { operation: w.world.purchases.portalOperation(args.operationId, args.token), verification: { outcome: 'verified' } };
      }
      return { operation: w.world.purchases.portalOperation(args.operationId, args.token), verification: { outcome: 'unavailable' } };
    },
  });
  const p = w.seed('plain-non-dacs-pending', 'approved', null);
  let logAtFollowStart = null, opened = null;
  opened = await w.open(p, {
    reply: { success: false, data: { hash: HASH_1, nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } },
    onRoute: (route) => {
      if (route === 'protocol/recheck') {
        logAtFollowStart = opened.h.document.getElementById('log').text;
        openGate();
      }
    },
  });
  const { h, sent, text, click } = opened;
  await click('Send payment from wallet');
  const reports = sent.filter(([route]) => route === 'report').map(([, body]) => body);
  assert.equal(reports.length, 2, 'non-DACS payment sends hash report then error report');
  assert.equal(reports[0].txHash, HASH_1);
  assert.equal(reports[1].txHash, undefined);
  const lastReportIdx = sent.findLastIndex(([route]) => route === 'report');
  assert.deepEqual(sent.slice(lastReportIdx + 1).map(([route]) => route), ['protocol/recheck']);
  assert.ok(logAtFollowStart && logAtFollowStart.includes('Do not start another payment'), logAtFollowStart);
  assert.ok(text().includes('settled_verified') && text().includes(HASH_1), text());
  assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1);
  openGate();
});

test('plain page: every stop refusal code during follow-up reads /view once and shows Re-check DACS steps', async (t) => {
  for (const code of ['writes_stopped', 'writes_suspended', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']) {
    let openGate, w;
    const gate = new Promise((resolve) => { openGate = resolve; });
    t.after(() => openGate());
    w = await pageWorld(t, 'off', 'plain', {
      activeReport: async (args) => {
        w.world.db.prepare("UPDATE operations SET state = json_set(state, '$.reportedTxHash', ?) WHERE id = ?").run(args.txHash, args.operationId);
        await gate;
        return { operation: w.world.purchases.portalOperation(args.operationId, args.token), verification: { outcome: 'unavailable' } };
      },
    });
    const p = w.seed(`plain-stop-code-${code}`, 'approved');
    const { h, sent, text, labels, click } = await w.open(p, {
      reply: { success: true, data: { hash: HASH_1 } },
      onRoute: (route) => {
        if (route === 'protocol/recheck') {
          w.world.stopGuard.commitObservation({ operationId: p.id, route: 'protocol/recheck', cause: 'stopped' });
          return Promise.resolve({ ok: false, status: 409, json: async () => ({ error: code, message: `TEST ${code}` }) });
        }
      },
    });
    await click('Send payment from wallet');
    const afterReport = sent.slice(sent.findIndex(([route]) => route === 'report') + 1).map(([route]) => route);
    assert.deepEqual(afterReport, ['protocol/recheck', 'view'], code);
    assert.deepEqual(labels(), [RECHECK], code);
    assert.ok(text().includes('was paused while writes were stopped'), `${code}: ${text()}`);
    assert.doesNotMatch(text(), /Send payment from wallet|Approve exact terms/, code);
    assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1, code);
    assert.equal(h.clock.timers.size, 0, code);
    openGate();
  }
});
