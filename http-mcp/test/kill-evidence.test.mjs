// Mounted /report passive recording under KILL, during SDK stop-seam races, while suspended
// (including across restart), refusal status codes, absent adapter refusal, and explicit paid resume
// verifying the newest recorded transaction hash through verifyDeal.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { contentHash } from '@kynesyslabs/dacs';
import { OperationError } from '@kynesyslabs/dacs-client';
import { openDatabase } from '../src/store/database.mjs';
import { createAccountService } from '../src/accounts.mjs';
import { createOperationStore } from '../src/operations.mjs';
import { createChallengeService } from '../src/wallet/challenges.mjs';
import { createStopFileCheck, createStopFileCheckSync } from '../src/stop-file.mjs';
import { createStopGuard } from '../src/stop-guard.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createPurchaseReportRecorder } from '../src/portal/purchase-report-evidence.mjs';
import { createLogger } from '../src/util/log.mjs';
import { linkedUser } from './helpers/flows.mjs';
import { accountOf, postJson, purchaseArgs, switchOnHarness } from './helpers/switch-on-world.mjs';
import { BUYER, HOUR, PUBLIC_ORIGIN } from './helpers/relay-world.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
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

function reportWorld(t, { withRecorder = true, activeReport, verifyDealImpl, protocolRecheckImpl } = {}) {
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

  const tokens = new WeakMap();
  const calls = [];
  const baseTerms = {
    profile: 'dacs-chatgpt-plugin/fixed-price-dem-purchase/v1', operation: 'purchase',
    network: 'demos-testnet', rail: 'demos-native:DEM', domain: { mode: 'public-chain-read' },
    buyer: { accountId: account.id, wallet: BUYER },
    seller: { claim: 'did:demos:agent:' + 'c'.repeat(64), payee: '0x' + 'd'.repeat(64) },
    listing: { listingId: 'item-1', version: 1, contentHash: HASH_1, anchor: null },
    price: { amount: '1', amountOs: '1000000000' },
    preparedAt: new Date(now()).toISOString(),
    approvalExpiresAt: new Date(now() + HOUR).toISOString(),
    protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', jobId: 'job-r1' },
  };
  const seed = (key, status = 'payment_handoff') => {
    const { operation, handoffToken } = ops.createIdempotent({
      accountId: account.id, kind: 'purchase', idempotencyKey: key, request: { key },
      status, terms: baseTerms, termsHash: contentHash(baseTerms), expiresAt: new Date(now() + HOUR).toISOString(),
      state: { protocol: { stage: 'payment-handoff' } },
    });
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
      return { paymentMode: 'native', reportedTxHash: snapshot.state?.reportedTxHash ?? null, protocol: snapshot.state?.protocol ?? { stage: 'payment-handoff' } };
    },
    planRunning(snapshot) {
      if (!tokens.has(snapshot)) throw new OperationError('not_found', 'snapshot not from facade');
      return false;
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
    publicOrigin: PUBLIC_ORIGIN, dataDir, portalAutoAdvance: 'off', intentApproval: 'off',
    showcaseWalkthrough: 'off', showcaseReportView: false, showcaseLedger: false, sellerIdentities: 'off',
    embeddedWallet: { writes: 'off' }, identityWrites: 'held',
  };
  const router = createPortalRouter({
    config, db, authServer: null, accounts, challenges, purchases,
    identityActions: {}, sellerIdentities: null, linkSecret: 'l'.repeat(40),
    logger: SILENT_LOGGER, authenticateProbeBearer: null, chain: null, now,
    stopped: createStopFileCheck({ dataDir, logger: SILENT_LOGGER }),
    stopSync, stopGuard, purchaseReportRecorder,
  });
  const app = express();
  app.use(router);
  return { dataDir, db, ops, purchases, stopGuard, calls, seed, app };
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
      const updated = ops.get(args.accountId, args.operationId);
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
