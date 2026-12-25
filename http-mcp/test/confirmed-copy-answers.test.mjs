// What the server answers about a purchase whose payment is confirmed: the history names the confirmed hash, and the saved
// signed copy stays in the database. The chat's tools, the purchase page and the log are read over the real stores, the
// installed client's purchase service, the chat server and the page's router.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import './helpers/lift-purchase-hold.mjs';

const { sha256Hex } = await import('@kynesyslabs/dacs');
const { createAccountService } = await import('../src/accounts.mjs');
const { SCOPES } = await import('../src/auth/scopes.mjs');
const { createMcpServerFactory } = await import('../src/mcp/server.mjs');
const { sellerContentForModel } = await import('../src/mcp/seller-content.mjs');
const { formatOpsHealth, opsHealth } = await import('../src/ops/health.mjs');
const { formatTimeline, purchaseTimeline } = await import('../src/ops/purchase-timeline.mjs');
const { createPurchaseStepLog } = await import('../src/util/purchase-step-log.mjs');
const { createAgreementCreateEvidenceRouter } = await import('../src/portal/agreement-create-evidence.mjs');
const { createAgreementCreateRouter } = await import('../src/portal/agreement-create-routes.mjs');
const { createPurchaseReportRecorder } = await import('../src/portal/purchase-report-evidence.mjs');
const { buildPurchaseReceipt, exportPurchaseEvidence } = await import('../src/portal/purchase-receipt.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { AGREEMENT_MODE } = await import('../src/sdk/purchase-hold.mjs');
const { WritesStopped } = await import('../src/stop-guard.mjs');
const { createChallengeService } = await import('../src/wallet/challenges.mjs');
const { RelayAccessError } = await import('../src/wallet/relay-access.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { sellerValue } = await import('./helpers/model-report.mjs');
const { PUBLIC_ORIGIN } = await import('./helpers/relay-world.mjs');
const { signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { COPY_EVENT, buildChainReader, completeTerms, confirmWithoutBroadcast, copyEvents, digest, makePurchaseService } = await import('./helpers/confirmed-copy-world.mjs');

const READ_ONLY = { http: { authInfo: { scopes: [SCOPES.ACCOUNT_READ], extra: { issuer: 'wallet', subject: 'acct-relay' } } } };
const READ_WRITE = { http: { authInfo: { scopes: [SCOPES.ACCOUNT_READ, SCOPES.PURCHASES_WRITE], extra: { issuer: 'wallet', subject: 'acct-relay' } } } };
const VIEWS = [{}, { showcaseLedger: true }, { showcaseReportView: true }];
const NO_STOP = { afterAuthorization() {}, commitObservation() {}, rawStopped: () => false, isSuspended: () => false, beginResume: () => ({ taken() {}, kept() {}, still() {} }), middleware: () => (_req, _res, next) => next() };
// No answer about a purchase repeats this many characters of the signed content in a row; an address alone is shorter.
const RUN = 90;

/** Fails when `answer` holds the signature, a member of the saved record or a run of the signed content, escaped or not. */
function assertNoCopy(answer, { tx, relay }, label) {
  const text = (typeof answer === 'string' ? answer : JSON.stringify(answer)).replaceAll('\\', '');
  const signature = tx.signature.data, content = JSON.stringify(tx.content);
  for (let at = 0; at < signature.length; at += 16) assert.ok(!text.includes(signature.slice(at, at + 16)), `${label}: a part of the signature`);
  for (const name of ['transaction', 'capabilityHash', 'canonicalHash', ...Object.keys(tx.content).filter((key) => /_/.test(key))]) {
    assert.ok(!text.includes(`"${name}"`), `${label}: the member ${name}`);
  }
  for (const [name, value] of Object.entries({ capability: relay.capability, capabilityHash: relay.capabilityHash, canonicalHash: digest(tx) })) {
    assert.ok(!text.includes(value), `${label}: the value of ${name}`);
  }
  for (let at = 0; at + RUN <= content.length; at += 1) assert.ok(!text.includes(content.slice(at, at + RUN)), `${label}: signed content`);
}

/** Checks a fetch response's body and headers with assertNoCopy and returns the parsed body (or raw text). */
async function readChecked(response, p, label) {
  const headers = Object.fromEntries(response.headers.entries());
  assertNoCopy(headers, p, `${label} (headers)`);
  const raw = await response.text();
  assertNoCopy(raw, p, `${label} (body)`);
  try { return JSON.parse(raw); } catch { return raw; }
}

/** Opens the purchase page's token for the seeded purchase, whose saved token hash belongs to the test world. */
function openPage(s) {
  const token = s.w.ops.handoffTokenFor('purchase');
  s.w.db.prepare("UPDATE operations SET handoff_token_hash=? WHERE id='purchase'").run(sha256Hex(`dacs-handoff-hash:${token}`));
  return token;
}

/** The chat's read-only tools and the page's reads over the world as it is open now, all writing to the world's log. */
async function surfaces(t, s) {
  const { reader, close } = await buildChainReader(s, { useRealSource: true });
  t.after(close);
  const { service: client } = makePurchaseService(s, reader), accounts = createAccountService({ db: s.w.db }), token = openPage(s);
  // As the composition does, the evidence of a purchase is read by its id and its own token.
  const service = { ...client, portalEvidence: ({ id }) => client.portalEvidence(id, s.w.ops.handoffTokenFor(id)) };
  const chat = async (view, name, args) => {
    const server = createMcpServerFactory({ config: { publicOrigin: PUBLIC_ORIGIN, authMode: 'fixture', ...view }, logger: s.logger,
      services: { accounts, agents: { list: () => [] }, purchases: service, ops: s.w.ops } })();
    try {
      const result = await server._registeredTools[name].handler(args, READ_ONLY);
      assert.ok(!result.isError, JSON.stringify(result));
      return result;
    } finally { await server.close(); }
  };
  const app = express().use(createPortalRouter({ config: { publicOrigin: PUBLIC_ORIGIN, showcaseLedger: true, portalAutoAdvance: 'on' }, db: s.w.db, accounts,
    purchases: service, operations: s.w.ops, logger: s.logger, relayAccess: s.w.relayAccess, createDelivery: s.w.delivery, requestAccount: async () => s.state.account,
    nativeTransportFor: async () => { throw new RelayAccessError(); }, nativeProfile: {}, signedAdmission: s.w.admission, signedTransport: s.w.nativeTransport, signedLane: createSignedLaneReader({ db: s.w.db }), now: s.clock.now }));
  const listening = http.createServer(app);
  await new Promise((resolve) => listening.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { listening.close(resolve); listening.closeAllConnections(); }));
  const page = async (path, body = {}) => {
    const response = await fetch(`http://127.0.0.1:${listening.address().port}/portal/api/purchase/purchase/${path}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, ...body }) });
    const answer = await response.json();
    assert.equal(response.status, 200, JSON.stringify(answer));
    return answer;
  };
  return { chat, page };
}

/** Reads every surface once and checks each answer, the history the chat gets and the stored record. */
async function readAll(s, p, { chat, page }, label) {
  for (const view of VIEWS) {
    const named = `${label}, ${Object.keys(view)[0] ?? 'plain'}`;
    const status = await chat(view, 'get_purchase_status', { operationId: 'purchase' });
    assertNoCopy(status, p, `${named}: get_purchase_status`);
    const { history } = status.structuredContent;
    assert.deepEqual(history.map(({ seq }) => seq), history.map((_event, index) => index + 1), `${named}: every event keeps its place`);
    assert.deepEqual(history.filter(({ type }) => type === COPY_EVENT).map(({ data }) => data), [{ confirmedHash: p.tx.hash }], named);
    const listed = await chat(view, 'get_account_status', {});
    assert.deepEqual(listed.structuredContent.purchases.map(({ operationId }) => operationId), ['purchase']);
    assertNoCopy(listed, p, `${named}: get_account_status`);
  }
  assertNoCopy(await page('view'), p, `${label}: the page's view`);
  const [saved, ...more] = copyEvents(s.w.db);
  assert.deepEqual([more.length, JSON.parse(saved.data).transaction], [0, p.tx], `${label}: the stored record is whole`);
}

test('the chat, the purchase list, the page and the log name a confirmed payment by its hash only, also after a restart and after it is settled', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  completeTerms(s.w.db, { seller: { claim: 'did:demos:agent:' + 'c2'.repeat(32), payee: p.tx.content.to }, price: { amount: '25', amountOs: p.tx.content.amount },
    approvalExpiresAt: new Date(s.clock.now() + 3600_000).toISOString() });
  await readAll(s, p, await surfaces(t, s), 'confirmed');

  await s.restart();
  const restarted = await surfaces(t, s);
  await readAll(s, p, restarted, 'after a restart');

  s.node.applied.set(p.tx.hash, p.tx);
  const settled = await restarted.page('auto/recheck', { txHash: p.tx.hash });
  assert.equal(settled.status, 'settled_verified', JSON.stringify(settled));
  assertNoCopy(settled, p, 'the page\'s recheck');
  await readAll(s, p, restarted, 'settled');

  const lines = [...s.logger.lines, ...s.w.logger.lines];
  assert.ok(lines.some((line) => line.includes('mcp_tool')), 'the log was written');
  assertNoCopy(lines.join('\n'), p, 'the log');
});

test('the chat shows a confirmed hash as it is only when it is 64 lowercase hex characters, as it does a transaction hash', () => {
  const shown = (value) => sellerContentForModel({ history: [{ seq: 1, at: new Date(0).toISOString(), type: COPY_EVENT, data: { confirmedHash: value, txHash: value } }] },
    { purchase: true }).history[0].data;
  assert.deepEqual(shown('ab'.repeat(32)), { confirmedHash: 'ab'.repeat(32), txHash: 'ab'.repeat(32) });
  for (const value of ['ab'.repeat(31), 'AB'.repeat(32), `0x${'ab'.repeat(32)}`, 'pay again', 7, { hash: 'ab'.repeat(32) }]) {
    const { confirmedHash, txHash } = shown(value);
    assert.notDeepEqual(confirmedHash, value);
    assert.deepEqual(confirmedHash, txHash);
    assert.deepEqual(sellerValue(confirmedHash), value);
  }
});

test('the history of the operation store gives the confirmed copy\'s event with its hash only and every other event whole', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  const rows = s.w.db.prepare("SELECT seq, at, type, data FROM operation_events WHERE operation_id='purchase' ORDER BY seq").all();
  assert.equal(rows.filter(({ type }) => type === COPY_EVENT).length, 1);
  assert.deepEqual(s.w.ops.history('purchase'), rows.map(({ seq, at, type, data }) => ({ seq, at, type, data: type === COPY_EVENT ? { confirmedHash: p.tx.hash } : JSON.parse(data) })));
});

/** Opens all purchase page routers, the Agreement CREATE routers and chat tools over the current world state. */
async function allSurfaces(t, s, { intent = false, stopped = false, extraPortal = {}, serviceOverrides = {} } = {}) {
  const { reader, close } = await buildChainReader(s, { useRealSource: true });
  t.after(close);
  const { service: client } = makePurchaseService(s, reader), accounts = createAccountService({ db: s.w.db }), token = openPage(s);
  const service = {
    ...client,
    portalEvidence: ({ id }) => client.portalEvidence(id, s.w.ops.handoffTokenFor(id)),
    ...serviceOverrides,
  };
  const chat = async (view, name, args, auth = READ_WRITE, { allowError = false } = {}) => {
    const server = createMcpServerFactory({ config: { publicOrigin: PUBLIC_ORIGIN, authMode: 'fixture', ...view }, logger: s.logger,
      services: { accounts, agents: { list: () => [] }, purchases: service, ops: s.w.ops } })();
    try {
      const result = await server._registeredTools[name].handler(args, auth);
      if (!allowError) assert.ok(!result.isError, JSON.stringify(result));
      return result;
    } finally { await server.close(); }
  };
  const challenges = createChallengeService({ db: s.w.db, origin: PUBLIC_ORIGIN, ttlSeconds: 60, now: s.clock.now });
  const stopGuard = { ...NO_STOP, rawStopped: () => stopped, ...(stopped ? { afterAuthorization() { throw new WritesStopped('writes stopped'); } } : {}) };
  const recorder = createPurchaseReportRecorder({ db: s.w.db, ops: s.w.ops, now: s.clock.now });
  const app = express();
  app.use(createAgreementCreateRouter({ delivery: s.w.delivery, challenges, purchases: service, operations: s.w.ops, accounts,
    relayAccess: s.w.relayAccess, starts: s.w.starts, signedAdmission: s.w.admission, stopGuard: NO_STOP, logger: s.logger, now: s.clock.now }));
  app.use(createAgreementCreateEvidenceRouter({ delivery: s.w.delivery, journal: s.w.journal, readPurchase: (id, tok) => service.portalOperation(id, tok),
    accounts, recorder: null, stopGuard: NO_STOP, logger: s.logger, now: s.clock.now }));
  app.use(createPortalRouter({
    config: { publicOrigin: PUBLIC_ORIGIN, showcaseLedger: true, ...(intent ? { intentApproval: 'on', portalAutoAdvance: 'off' } : { portalAutoAdvance: 'on' }) },
    db: s.w.db, accounts, purchases: service, operations: s.w.ops, logger: s.logger, challenges, relayAccess: s.w.relayAccess,
    createDelivery: s.w.delivery, journal: s.w.journal, requestAccount: async () => s.state.account,
    nativeTransportFor: async () => { throw new RelayAccessError(); }, nativeProfile: {}, signedAdmission: s.w.admission,
    signedTransport: s.w.nativeTransport, signedLane: createSignedLaneReader({ db: s.w.db }), stopGuard,
    purchaseReportRecorder: recorder, now: s.clock.now,
    endPurchase: async () => ({ ended: { state: 'not-pending' } }),
    restartCheck: { isHeld: () => false, recheck: async () => ({ outcome: 'awaiting_inclusion', retryAfterMs: 2000 }) },
    ...extraPortal,
  }));
  const listening = http.createServer(app);
  await new Promise((resolve) => listening.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { listening.close(resolve); listening.closeAllConnections(); }));
  const port = listening.address().port;
  const post = async (path, body = {}, headers = {}) => fetch(`http://127.0.0.1:${port}/portal/api/purchase/purchase/${path}`,
    { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { chat, post, token, service, accounts };
}

test('every other chat tool and page route that can answer for a confirmed payment keeps the copy out of its answer, headers and log, also after a restart', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  const seller = 'did:demos:agent:' + 'c2'.repeat(32);
  completeTerms(s.w.db, { seller: { claim: seller, payee: p.tx.content.to }, price: { amount: '25', amountOs: p.tx.content.amount },
    approvalExpiresAt: new Date(s.clock.now() + 3600_000).toISOString() });

  const checkPass = async (label, { stopped = false } = {}) => {
    const { chat, post, token, service } = await allSurfaces(t, s, {
      stopped,
      serviceOverrides: {
        prepare: async () => ({ operation: s.w.ops.get(s.state.account, 'purchase'), created: false, approvalUrl: null }),
        prepareHandoff: async () => ({ operation: s.w.ops.get(s.state.account, 'purchase'), payload: null, refused: 'already_handed_off' }),
        protocolRecheck: async () => ({ operation: s.w.ops.get(s.state.account, 'purchase') }),
      },
    });
    for (const view of VIEWS) {
      const named = `${label}, ${Object.keys(view)[0] ?? 'plain'}`;
      assertNoCopy(await chat(view, 'get_purchase_status', { operationId: 'purchase' }, READ_WRITE), p, `${named}: get_purchase_status (write scope)`);
      assertNoCopy(await chat(view, 'verify_deal', { operationId: 'purchase' }, READ_WRITE, { allowError: true }), p, `${named}: verify_deal`);
      assertNoCopy(await chat(view, 'verify_deal', { operationId: 'purchase', txHash: p.tx.hash }, READ_WRITE, { allowError: true }), p, `${named}: verify_deal (hash)`);
      assertNoCopy(await chat(view, 'prepare_purchase', { listingId: 'listing-1', version: 1, seller, idempotencyKey: 'idem-confirmed-1', protocol: AGREEMENT_MODE }, READ_WRITE), p, `${named}: prepare_purchase replay`);
      const cancelled = await chat(view, 'cancel_wallet_handoff', { operationId: 'purchase' }, READ_WRITE, { allowError: true });
      assert.equal(cancelled.isError, true, `${named}: cancel_wallet_handoff refuses confirmed payment`);
      assertNoCopy(cancelled, p, `${named}: cancel_wallet_handoff`);
    }

    const report = await post('report', { token, walletError: stopped ? 'passive report' : 'user rejected' });
    assert.equal(report.status, 200, `${label}: report status`);
    const reportBody = await readChecked(report, p, `${label}: report`);
    assertNoCopy(reportBody, p, `${label}: report parsed`);
    if (stopped) assert.ok(Array.isArray(reportBody.walletReports) && reportBody.walletReports.length >= 1, `${label}: passive report recorded`);

    const handoff = await post('handoff', { token });
    assert.equal(handoff.status, 409, `${label}: handoff refuses confirmed payment`);
    await readChecked(handoff, p, `${label}: handoff`);

    const decline = await post('decline', { token, page: 'start' });
    assert.equal(decline.status, 200, `${label}: decline status`);
    await readChecked(decline, p, `${label}: decline`);

    const protoRecheck = await post('protocol/recheck', { token });
    assert.equal(protoRecheck.status, 200, `${label}: protocol/recheck status`);
    await readChecked(protoRecheck, p, `${label}: protocol/recheck`);

    for (const [route, body, headers] of [
      ['withdraw-approval', { token }],
      ['challenge', { token, address: s.wallet.address }],
      ['approve', { token, challengeId: 'c', signature: 's' }],
      ['native-payment/lane', { token, key: 'k' }, { origin: PUBLIC_ORIGIN }],
      ['native-payment/readback', { token, key: 'k' }, { origin: PUBLIC_ORIGIN }],
      ['agreement/identity', { token, address: s.wallet.address }],
      ['agreement/plan', { token, signature: 's' }],
      ['agreement/sign', { token }],
      ['completion/request', { token }],
      ['completion/countersign', { token, bundleSignature: 's', anchorSignature: 's' }],
      ['agreement-create/challenge', { token, start: 'missing-start' }],
      ['agreement-create/claim', { token, challengeId: 'c', signature: 's', feeCeilingOs: '1' }],
      ['agreement-create/pass', { token, start: 's', hash: p.tx.hash, history: [] }],
      ['agreement-create/resume', { token, start: 's' }],
      ['agreement-create/journal', { token, op: 'get', lane: 'lane' }],
      ['agreement-create/result', { token, hash: p.tx.hash, nonce: 2, state: 'submitted' }],
      ['agreement-create/retire', { token, hash: null, history: [] }],
    ]) {
      const response = await post(route, body, headers);
      await readChecked(response, p, `${label}: ${route}`);
    }
    assert.equal(service.portalOperation('purchase', token).id, 'purchase');
  };

  await checkPass('before restart');
  await s.restart();
  await checkPass('after restart');
  // Passive wallet report path (stopped) also calls purchaseView and records without revealing the copy.
  const passive = await allSurfaces(t, s, { stopped: true });
  const passiveReport = await passive.post('report', { token: passive.token, walletError: 'passive report' });
  assert.equal(passiveReport.status, 200, 'stopped passive report status');
  const passiveBody = await readChecked(passiveReport, p, 'stopped passive report');
  assert.ok(Array.isArray(passiveBody.walletReports) && passiveBody.walletReports.length >= 1, 'passive report recorded');

  // Intent start route (separate router because intentApproval and portalAutoAdvance cannot run together).
  const intentApp = await allSurfaces(t, s, { intent: true });
  for (const route of ['intent/start', 'intent/begin', 'intent/delegation', 'intent/presentation', 'intent/context', 'intent/sign']) {
    const body = route === 'intent/start' ? { token: intentApp.token, address: s.wallet.address } : { token: intentApp.token, intent: 'missing-intent' };
    await readChecked(await intentApp.post(route, body), p, route);
  }

  assertNoCopy([...s.logger.lines, ...s.w.logger.lines].join('\n'), p, 'all surfaces log');
});

test('the purchase receipt and evidence export keep the confirmed copy out of their outputs', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  completeTerms(s.w.db, {
    buyer: { accountId: s.state.account, wallet: s.wallet.address },
    seller: { claim: 'did:demos:agent:' + 'c2'.repeat(32), payee: p.tx.content.to },
    listing: { listingId: 'listing-1', version: 1, contentHash: 'a'.repeat(64), anchor: { kind: 'storage-program', locator: 'dacs4:listing:purchase-job' } },
    price: { amount: '25', amountOs: p.tx.content.amount, currency: 'DEM' },
    approvalExpiresAt: new Date(s.clock.now() + 3600_000).toISOString(),
  });
  const op = s.w.ops.get(s.state.account, 'purchase');
  const withProfile = (candidate) => ({ ...candidate, terms: { ...candidate.terms, protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', jobId: 'job-purchase' } } });
  const exportOpts = { accountId: s.state.account, enabled: true, now: s.clock.now };
  const [savedCopy] = copyEvents(s.w.db);
  assert.ok(savedCopy);
  const withCopyAside = { ...withProfile(op), state: { ...op.state, attempts: [JSON.parse(savedCopy.data)] }, history: s.w.ops.history('purchase') };

  const checkEvidence = (evidence, label) => {
    assert.equal(evidence.schema, 'dacs-chatgpt-plugin/purchase-evidence/v1');
    // The evidence schema uses reference.transaction for null or { kind, value }; validate its shape and rename so assertNoCopy still checks every value.
    const checked = {
      ...evidence,
      artifacts: evidence.artifacts.map((artifact) => {
        const ref = artifact.reference?.transaction;
        assert.ok(ref === null || (ref && typeof ref === 'object' && Object.keys(ref).sort().join(',') === 'kind,value'), `${label}: reference.transaction shape`);
        return { ...artifact, reference: { storage: artifact.reference.storage, nativeStorage: artifact.reference.nativeStorage, txRef: ref } };
      }),
    };
    assertNoCopy(checked, p, label);
  };

  for (const [label, candidate] of [['confirmed operation', withProfile(op)], ['operation with copy beside it', withCopyAside]]) {
    const receipt = buildPurchaseReceipt(candidate, exportOpts);
    assert.equal(receipt.schema, 'dacs-chatgpt-plugin/purchase-receipt/v1');
    assertNoCopy(receipt, p, `${label}: buildPurchaseReceipt`);
    checkEvidence(exportPurchaseEvidence(candidate, exportOpts), `${label}: exportPurchaseEvidence`);
  }

  // Also after settlement.
  s.node.applied.set(p.tx.hash, p.tx);
  const { reader, close } = await buildChainReader(s, { useRealSource: true });
  t.after(close);
  const { service } = makePurchaseService(s, reader);
  const settled = await service.verifyDeal({ accountId: s.state.account, operationId: 'purchase', txHash: p.tx.hash });
  assert.equal(settled.verification.outcome, 'verified');
  const settledOp = withProfile(s.w.ops.get(s.state.account, 'purchase'));
  assertNoCopy(buildPurchaseReceipt(settledOp, exportOpts), p, 'settled: buildPurchaseReceipt');
  checkEvidence(exportPurchaseEvidence(settledOp, exportOpts), 'settled: exportPurchaseEvidence');
});

/** Copies the world's SQLite database to `<opsDir>/app/dacs-chatgpt.sqlite` with the purchase renamed to a `pur_` id. */
function opsSnapshot(t, db, nowMs, purchaseId = 'pur_confirmedcopy001') {
  const opsDir = mkdtempSync(join(tmpdir(), 'confirmed-copy-ops-'));
  t.after(() => rmSync(opsDir, { recursive: true, force: true }));
  const appDir = join(opsDir, 'app');
  mkdirSync(appDir, { mode: 0o700 });
  const databasePath = join(appDir, 'dacs-chatgpt.sqlite');
  db.exec(`VACUUM INTO '${databasePath.replaceAll("'", "''")}'`);
  const copy = new DatabaseSync(databasePath);
  try {
    copy.exec('PRAGMA foreign_keys = OFF');
    copy.prepare("UPDATE operations SET id=?, updated_at=? WHERE id='purchase'").run(purchaseId, new Date(nowMs).toISOString());
    for (const table of ['operation_events', 'write_coordinates', 'approvals', 'agreement_create_deliveries']) {
      copy.prepare(`UPDATE ${table} SET operation_id=? WHERE operation_id='purchase'`).run(purchaseId);
    }
    copy.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { copy.close(); }
  return { opsDir, databasePath, purchaseId };
}

test('the ops health report and the purchase timeline command keep the confirmed copy out of text, JSON and stderr', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  completeTerms(s.w.db, { seller: { claim: 'did:demos:agent:' + 'c2'.repeat(32), payee: p.tx.content.to }, price: { amount: '25', amountOs: p.tx.content.amount },
    approvalExpiresAt: new Date(s.clock.now() + 3600_000).toISOString() });
  const { opsDir, databasePath, purchaseId } = opsSnapshot(t, s.w.db, s.clock.now());

  // Write a real server log with both debug purchase_step and info purchase_timeline entries.
  const logLines = [];
  const stepLog = createPurchaseStepLog({ logger: {
    debug: (event, fields) => logLines.push(JSON.stringify({ at: new Date(s.clock.now()).toISOString(), level: 'debug', event, ...fields })),
    info: (event, fields) => logLines.push(JSON.stringify({ at: new Date(s.clock.now()).toISOString(), level: 'info', event, ...fields })),
  } });
  stepLog.record({ purchaseId, jobId: 'job-purchase', timestampMs: s.clock.now(), step: 'page-action-received', phase: 'complete', durationMs: 0, action: 'view' });
  stepLog.record({ purchaseId, jobId: 'job-purchase', timestampMs: s.clock.now() + 10, step: 'stage-change', phase: 'complete', durationMs: 0, stage: 'payment_handoff', status: 'payment_handoff', fromStage: 'approved', fromStatus: 'approved' });
  stepLog.close();
  const logText = [...logLines, ...s.logger.lines, ...s.w.logger.lines].join('\n');
  const logPath = join(opsDir, 'server.log');
  writeFileSync(logPath, `${logText}\n`, { mode: 0o600 });

  // Library API: opsHealth and formatOpsHealth.
  const report = opsHealth({ databasePath, operatorState: opsDir, logPath, now: s.clock.now() });
  assert.equal(report.format, 'dacs-ops-health/v2');
  assert.equal(report.purchases.length, 1);
  assert.equal(report.purchases[0].purchaseId, purchaseId);
  assertNoCopy(report, p, 'opsHealth report');
  assertNoCopy(formatOpsHealth(report), p, 'formatOpsHealth text');

  // CLI: bin/dacs-ops-health.mjs as text and JSON.
  const cwd = resolve(dirname(new URL(import.meta.url).pathname), '..');
  for (const [label, args] of [['text', []], ['json', ['--json']]]) {
    const run = spawnSync(process.execPath, ['bin/dacs-ops-health.mjs', '--database', databasePath, '--operator-state', opsDir, '--log', logPath, ...args],
      { cwd, encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, report.healthy ? 0 : 1, `${label}: ${run.stderr || run.stdout}`);
    assertNoCopy(run.stdout, p, `dacs-ops-health ${label} stdout`);
    assertNoCopy(run.stderr, p, `dacs-ops-health ${label} stderr`);
    if (label === 'json') assert.equal(JSON.parse(run.stdout).purchases[0].purchaseId, purchaseId);
  }

  // Timeline library and CLI over the written log.
  const timeline = purchaseTimeline(logText);
  assert.ok(timeline.has(purchaseId));
  assertNoCopy([...timeline.entries()], p, 'purchaseTimeline');
  assertNoCopy(formatTimeline(logText), p, 'formatTimeline');
  const timelineRun = spawnSync(process.execPath, ['scripts/purchase-timeline.mjs', logPath], { cwd, encoding: 'utf8', timeout: 30_000 });
  assert.equal(timelineRun.status, 0, timelineRun.stderr);
  assert.ok(timelineRun.stdout.includes(purchaseId));
  assertNoCopy(timelineRun.stdout, p, 'purchase-timeline stdout');
  assertNoCopy(timelineRun.stderr, p, 'purchase-timeline stderr');
});
