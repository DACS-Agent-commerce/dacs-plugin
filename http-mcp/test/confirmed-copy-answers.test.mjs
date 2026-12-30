// What the server answers about a purchase whose payment is confirmed: the history names the confirmed hash, and the saved
// signed copy stays in the database. The chat's tools, the purchase page and the log are read over the real stores, the
// installed client's purchase service, the chat server and the page's router.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const { createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { WritesStopped } = await import('../src/stop-guard.mjs');
const { createCoordinateStore, createPurchaseService, PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
const { createKeylessPurchaseSource } = await import('@kynesyslabs/dacs-client/node-wallet');
const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { purchaseStore, transaction } = await import('../src/store/database.mjs');
const { createChallengeService, PURPOSES } = await import('../src/wallet/challenges.mjs');
const { RelayAccessError } = await import('../src/wallet/relay-access.mjs');
const { createConfirmedCopyReader, createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { saveConfirmedPaymentCopy } = await import('../src/wallet/confirmed-payment-copy.mjs');
const { RELAY_ACCESS_HEADER } = await import('../src/wallet/relay-access.mjs');
const { sellerValue } = await import('./helpers/model-report.mjs');
const { BINDING_PATH, PUBLIC_ORIGIN, RPC_PATH } = await import('./helpers/relay-world.mjs');
const { confirm: confirmRpc, payable, sendCreate, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { CHAIN, COPY_EVENT, NETWORK, buildChainReader, completeTerms, confirmWithoutBroadcast, copyEvents, digest, makePurchaseService } = await import('./helpers/confirmed-copy-world.mjs');

const READ_ONLY = { http: { authInfo: { scopes: [SCOPES.ACCOUNT_READ], extra: { issuer: 'wallet', subject: 'acct-relay' } } } };
const READ_WRITE = { http: { authInfo: { scopes: [SCOPES.ACCOUNT_READ, SCOPES.PURCHASES_WRITE], extra: { issuer: 'wallet', subject: 'acct-relay' } } } };
const VIEWS = [{}, { showcaseLedger: true }, { showcaseReportView: true }];
const NO_STOP = { afterAuthorization() {}, commitObservation() {}, rawStopped: () => false, isSuspended: () => false, beginResume: () => ({ started() {}, ended() {}, taken() {}, kept() {}, still() {} }), middleware: () => (_req, _res, next) => next() };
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

const SETTLE_DEADLINE_MS = 30_000;

/** Repeats a recheck, which may answer with the pending view, until it shows a settled purchase or the deadline passes. `ask` checks each answer. */
async function untilSettled(ask) {
  const deadline = performance.now() + SETTLE_DEADLINE_MS;
  for (;;) {
    const answer = await ask();
    if (answer.status === 'settled_verified' || performance.now() > deadline) return answer;
  }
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

test('the chat, the purchase list, the page and the log hold no part of the signed copy, and the chat\'s history names its hash, also after a restart and after the payment is settled', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  completeTerms(s.w.db, { seller: { claim: 'did:demos:agent:' + 'c2'.repeat(32), payee: p.tx.content.to }, price: { amount: '25', amountOs: p.tx.content.amount },
    approvalExpiresAt: new Date(s.clock.now() + 3600_000).toISOString() });
  await readAll(s, p, await surfaces(t, s), 'confirmed');

  await s.restart();
  const restarted = await surfaces(t, s);
  await readAll(s, p, restarted, 'after a restart');

  s.node.applied.set(p.tx.hash, p.tx);
  const settled = await untilSettled(async () => {
    const answer = await restarted.page('auto/recheck', { txHash: p.tx.hash });
    assertNoCopy(answer, p, 'the page\'s recheck');
    return answer;
  });
  assert.equal(settled.status, 'settled_verified', JSON.stringify(settled));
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

test('error texts from failed copy saves, damaged or doubled copies, unparseable events and wrong tokens keep the copy out', async (t) => {
  // Confirm save failures: second copy, mismatch, full database, locked database.
  for (const kind of ['second-copy', 'mismatch', 'full', 'locked']) {
    const s = await signedWorld(t);
    const p = await payable(s, await sendCreate(s));
    p.leaseId = await p.steps.lease(p.transfer);
    const { db, clock } = s.w;
    let locker = null;
    if (kind === 'second-copy') {
      transaction(db, () => saveConfirmedPaymentCopy({ db, operationId: 'purchase', capabilityHash: p.relay.capabilityHash,
        wallet: s.wallet.address, hash: p.tx.hash, canonicalHash: digest(p.tx), transaction: p.tx, now: clock.now }));
      assert.throws(() => transaction(db, () => saveConfirmedPaymentCopy({ db, operationId: 'purchase', capabilityHash: p.relay.capabilityHash,
        wallet: s.wallet.address, hash: p.tx.hash, canonicalHash: digest(p.tx), transaction: p.tx, now: clock.now })),
      (err) => { assertNoCopy(err.message, p, 'second-copy direct throw'); return /confirmed_payment_copy_exists/.test(err.message); });
    } else if (kind === 'mismatch') {
      const badTx = { ...p.tx, signature: { ...p.tx.signature, data: '00'.repeat(64) } };
      assert.throws(() => transaction(db, () => saveConfirmedPaymentCopy({ db, operationId: 'purchase', capabilityHash: p.relay.capabilityHash,
        wallet: s.wallet.address, hash: p.tx.hash, canonicalHash: digest(p.tx), transaction: badTx, now: clock.now })),
      (err) => { assertNoCopy(err.message, p, 'mismatch direct throw'); return /confirmed_payment_copy_mismatch/.test(err.message); });
    } else if (kind === 'full') {
      db.exec(`CREATE TEMP TRIGGER fail_full BEFORE INSERT ON operation_events
        WHEN NEW.type = '${COPY_EVENT}' BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    } else if (kind === 'locked') {
      db.exec('PRAGMA busy_timeout = 50');
      locker = new DatabaseSync(join(s.dir, 'app.sqlite'));
      t.after(() => { try { locker.exec('ROLLBACK'); } catch {} locker.close(); });
      locker.exec('BEGIN IMMEDIATE');
    }
    const txToSend = kind === 'mismatch' ? { ...p.tx, signature: { ...p.tx.signature, data: '00'.repeat(64) } } : p.tx;
    const response = await fetch(`${s.w.origin}${RPC_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: PUBLIC_ORIGIN, [RELAY_ACCESS_HEADER]: p.relay.capability, ...s.header() },
      body: JSON.stringify(confirmRpc(txToSend)),
    });
    assert.notEqual(response.status, 200, `${kind}: confirm fails`);
    await readChecked(response, p, `confirm failure (${kind})`);
    assertNoCopy([...s.logger.lines, ...s.w.logger.lines].join('\n'), p, `confirm failure log (${kind})`);
    if (locker) { try { locker.exec('ROLLBACK'); } catch {} db.exec('PRAGMA busy_timeout = 5000'); }
  }

  // Reader on damaged or doubled copy, and unparseable events across chat, page and ops health.
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  completeTerms(s.w.db, { seller: { claim: 'did:demos:agent:' + 'c2'.repeat(32), payee: p.tx.content.to }, price: { amount: '25', amountOs: p.tx.content.amount },
    approvalExpiresAt: new Date(s.clock.now() + 3600_000).toISOString() });
  const [original] = copyEvents(s.w.db);
  s.node.applied.set(p.tx.hash, p.tx);
  const copyReader = createConfirmedCopyReader({ db: s.w.db, wallet: s.wallet.address });
  const { reader, close } = await buildChainReader(s);
  t.after(close);
  const restore = () => {
    s.w.db.prepare('DELETE FROM operation_events WHERE operation_id=? AND type=?').run('purchase', COPY_EVENT);
    s.w.db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?,?,?,?,?)')
      .run('purchase', original.seq, new Date(s.clock.now()).toISOString(), COPY_EVENT, original.data);
  };

  // Doubled copy row.
  const nextSeq = s.w.db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM operation_events WHERE operation_id='purchase'").get().seq;
  s.w.db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?,?,?,?,?)')
    .run('purchase', nextSeq, new Date(s.clock.now()).toISOString(), COPY_EVENT, original.data);
  assert.equal(copyReader(p.tx.hash), null, 'doubled copy reader returns null');
  assertNoCopy(await reader.observePurchaseTransfer(p.tx.hash), p, 'doubled copy chain reader');
  assertNoCopy(s.w.ops.history('purchase'), p, 'doubled copy ops.history');
  restore();

  // Unparseable JSON embedding the raw copy bytes.
  const broken = `{broken${original.data}`;
  s.w.db.prepare('UPDATE operation_events SET data=? WHERE operation_id=? AND type=?').run(broken, 'purchase', COPY_EVENT);
  assert.equal(copyReader(p.tx.hash), null, 'damaged copy reader returns null');
  assertNoCopy(await reader.observePurchaseTransfer(p.tx.hash), p, 'damaged copy chain reader');
  assert.throws(() => s.w.ops.history('purchase'), (err) => { assertNoCopy(err.message, p, 'unparseable ops.history'); return true; });
  const brokenSurfaces = await allSurfaces(t, s);
  for (const name of ['get_purchase_status', 'get_account_status']) {
    const res = await brokenSurfaces.chat({ showcaseLedger: true }, name, name === 'get_account_status' ? {} : { operationId: 'purchase' }, READ_ONLY, { allowError: true });
    assertNoCopy(res, p, `unparseable chat ${name}`);
  }
  const brokenView = await brokenSurfaces.post('view', { token: brokenSurfaces.token });
  assert.equal(brokenView.status, 500, 'unparseable view returns 500');
  await readChecked(brokenView, p, 'unparseable page view');
  const { opsDir, databasePath } = opsSnapshot(t, s.w.db, s.clock.now());
  const cwd = resolve(dirname(new URL(import.meta.url).pathname), '..');
  for (const [label, args] of [['text', []], ['json', ['--json']]]) {
    const run = spawnSync(process.execPath, ['bin/dacs-ops-health.mjs', '--database', databasePath, '--operator-state', opsDir, ...args],
      { cwd, encoding: 'utf8', timeout: 30_000 });
    assert.equal(run.status, 2, `unparseable ops health ${label} exit 2`);
    assertNoCopy(run.stdout, p, `unparseable ops health ${label} stdout`);
    assertNoCopy(run.stderr, p, `unparseable ops health ${label} stderr`);
  }
  restore();

  // Wrong token refusals on page routes and unauthenticated/foreign chat calls.
  const surf = await allSurfaces(t, s);
  const wrongToken = 'wrong-token-0000000000000000';
  for (const [route, body] of [
    ['view', { token: wrongToken }],
    ['auto/recheck', { token: wrongToken }],
    ['report', { token: wrongToken, walletError: 'x' }],
    ['protocol/recheck', { token: wrongToken }],
    ['handoff', { token: wrongToken }],
    ['decline', { token: wrongToken, page: 'start' }],
    ['withdraw-approval', { token: wrongToken }],
    ['challenge', { token: wrongToken, address: s.wallet.address }],
    ['approve', { token: wrongToken, challengeId: 'c', signature: 's' }],
    ['agreement-create/challenge', { token: wrongToken, start: 's' }],
    ['agreement-create/journal', { token: wrongToken, op: 'get', lane: 'lane' }],
  ]) {
    const res = await surf.post(route, body);
    assert.ok(res.status >= 400, `wrong token ${route} refused`);
    await readChecked(res, p, `wrong token ${route}`);
  }
  const foreignAuth = { http: { authInfo: { scopes: [SCOPES.ACCOUNT_READ, SCOPES.PURCHASES_WRITE], extra: { issuer: 'wallet', subject: 'other-account' } } } };
  for (const [name, args] of [['get_purchase_status', { operationId: 'purchase' }], ['get_account_status', {}], ['verify_deal', { operationId: 'purchase' }]]) {
    const res = await surf.chat({}, name, args, foreignAuth, { allowError: true });
    if (name === 'get_account_status') assert.deepEqual(res.structuredContent.purchases, [], 'foreign account sees no purchases');
    else assert.equal(res.isError, true, `foreign account ${name} refused`);
    assertNoCopy(res, p, `foreign account ${name}`);
    const unauth = await surf.chat({}, name, args, {}, { allowError: true });
    assert.equal(unauth.isError, true, `unauthenticated ${name} refused`);
    assertNoCopy(unauth, p, `unauthenticated ${name}`);
  }
  assertNoCopy([...s.logger.lines, ...s.w.logger.lines].join('\n'), p, 'error paths log');
});

test('relay route answers keep the copy out of headers, log and every non-echo body', async (t) => {
  const s = await signedWorld(t);
  const p = await payable(s, await sendCreate(s));
  const rawPost = (path, body, { capability = p.relay.capability, origin = PUBLIC_ORIGIN, headers = s.header() } = {}) => fetch(`${s.w.origin}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(origin && { origin }), ...(capability && { [RELAY_ACCESS_HEADER]: capability }), ...headers },
    body: JSON.stringify(body),
  });

  const bound = await rawPost(BINDING_PATH, { phase: 'bind', address: s.wallet.address });
  assert.equal(bound.status, 200);
  const boundBody = await readChecked(bound, p, 'relay bind');

  const leased = await rawPost(BINDING_PATH, { phase: 'signature', address: s.wallet.address, binding: boundBody.binding, transfer: p.transfer });
  assert.equal(leased.status, 200);
  const leasedBody = await readChecked(leased, p, 'relay signature');
  p.leaseId = leasedBody.leaseId;

  // Successful confirmTx echoes the caller's own submitted tx from the node; check headers, log and absence of relay secrets.
  const confirmed = await rawPost(RPC_PATH, confirmRpc(p.tx));
  assert.equal(confirmed.status, 200);
  assertNoCopy(Object.fromEntries(confirmed.headers.entries()), p, 'relay confirmTx 200 headers');
  const confirmRaw = await confirmed.text();
  for (const [name, value] of Object.entries({ capability: p.relay.capability, capabilityHash: p.relay.capabilityHash, canonicalHash: digest(p.tx) })) {
    assert.ok(!confirmRaw.includes(value), `relay confirmTx 200 body: ${name}`);
  }

  // Repeated confirmTx, bad capability, bad origin, bad auth signature, stopped state and readback all omit the copy.
  const repeat = await rawPost(RPC_PATH, confirmRpc(p.tx));
  assert.equal(repeat.status, 403);
  await readChecked(repeat, p, 'relay confirmTx repeat');

  const badCap = await rawPost(RPC_PATH, confirmRpc(p.tx), { capability: 'A'.repeat(43) });
  assert.equal(badCap.status, 403);
  await readChecked(badCap, p, 'relay confirmTx wrong capability');

  const badOrigin = await rawPost(RPC_PATH, confirmRpc(p.tx), { origin: 'https://other.invalid' });
  assert.equal(badOrigin.status, 403);
  await readChecked(badOrigin, p, 'relay confirmTx wrong origin');

  const badSig = await rawPost(RPC_PATH, confirmRpc(p.tx), { headers: { ...s.header(), signature: '00'.repeat(64) } });
  assert.equal(badSig.status, 403);
  await readChecked(badSig, p, 'relay confirmTx bad signature');

  s.state.stopped = true;
  const stoppedRes = await rawPost(RPC_PATH, confirmRpc(p.tx));
  assert.equal(stoppedRes.status, 409);
  await readChecked(stoppedRes, p, 'relay confirmTx stopped');
  s.state.stopped = false;

  const released = await rawPost(BINDING_PATH, { phase: 'release', address: s.wallet.address, leaseId: p.leaseId });
  assert.equal(released.status, 403);
  await readChecked(released, p, 'relay release (route refusal)');
  assertNoCopy(await s.w.nativeTransport.walletBinding({ phase: 'release', address: s.wallet.address, leaseId: p.leaseId }, s.header()), p, 'relay release (transport)');

  const readback = await rawPost(BINDING_PATH, { phase: 'readback', address: s.wallet.address, hash: p.tx.hash });
  await readChecked(readback, p, 'relay readback');

  // Dropped node confirmation answer after commit also keeps body, headers and log free of the copy.
  const s2 = await signedWorld(t);
  const p2 = await payable(s2, await sendCreate(s2));
  p2.leaseId = await p2.steps.lease(p2.transfer);
  s2.node.mode = 'drop-confirm';
  const dropped = await fetch(`${s2.w.origin}${RPC_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: PUBLIC_ORIGIN, [RELAY_ACCESS_HEADER]: p2.relay.capability, ...s2.header() },
    body: JSON.stringify(confirmRpc(p2.tx)),
  });
  assert.equal(dropped.status, 500);
  await readChecked(dropped, p2, 'relay confirmTx dropped');

  assertNoCopy([...s.logger.lines, ...s.w.logger.lines].join('\n'), p, 'relay log');
  assertNoCopy([...s2.logger.lines, ...s2.w.logger.lines].join('\n'), p2, 'relay dropped log');
});

test('the passive database copy of a restart leaves nothing on disk and keeps the copy out of every recheck answer', async (t) => {
  const s = await signedWorld(t);
  const { p } = await confirmWithoutBroadcast(s);
  completeTerms(s.w.db, { seller: { claim: 'did:demos:agent:' + 'c2'.repeat(32), payee: p.tx.content.to }, price: { amount: '25', amountOs: p.tx.content.amount },
    approvalExpiresAt: new Date(s.clock.now() + 3600_000).toISOString() });
  // Seed the recovery row and put the signed payment into the wallet journal so restart-readback exercises copyOf + verifyDealOver.
  const at = new Date(s.clock.now()).toISOString();
  s.w.db.prepare(`INSERT INTO purchase_session_recovery (operation_id, account_id, wallet, binding_generation, startup_binding_digest, delivery_id, start_id, state, revision, created_at, updated_at)
    VALUES ('purchase', ?, ?, 'link-1', ?, 'del-1', 'start-1', 'recovered', 1, ?, ?)`).run(s.state.account, s.wallet.address, 'a'.repeat(64), at, at);
  const { sourceCapability } = await createKeylessPurchaseSource({ admission: { binding: s.w.binding, currentLocal: s.w.owner.currentLocal },
    owner: s.w.owner, journal: s.w.journal, stopped: () => s.state.stopped, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS });
  t.after(() => sourceCapability.close());
  await s.w.journal.put(nativeWalletLaneKey({ network: NETWORK, chainIdentity: CHAIN }, s.wallet.address), {
    hash: p.tx.hash, nonce: p.tx.content.nonce, stage: 'broadcast-accepted', signedTransaction: structuredClone(p.tx), networkBinding: await sourceCapability.observeBinding(),
  });

  const { reader, close } = await buildChainReader(s, { useRealSource: true });
  t.after(close);
  const coordinates = createCoordinateStore({ db: s.w.db, now: s.clock.now });
  const held = new Map([['purchase', 'recovery_readback_only']]);
  let failCopyVerify = false, nowMs = s.clock.now();
  const verifyDealOver = ({ db: targetDb, ops: targetOps, coordinates: targetCoords, chain }) => async (req) => {
    const isCopy = targetDb !== s.w.db;
    if (isCopy) {
      assert.equal(targetDb.prepare("SELECT COUNT(*) AS n FROM operation_events WHERE operation_id='purchase' AND type=?").get(COPY_EVENT).n, 1);
      if (failCopyVerify) throw new Error('simulated copy check failure');
    }
    return createPurchaseService({
      admission: { binding: s.w.binding, currentLocal: s.w.owner.currentLocal },
      db: targetDb,
      store: purchaseStore,
      ops: targetOps,
      coordinates: targetCoords,
      chain,
      stopped: () => s.state.stopped,
      feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
      now: () => nowMs,
      verifier: { verify: async () => { throw new Error('unused'); } },
      protocol: null,
      accounts: { walletOwner: s.w.accounts.walletOwner, listWallets: () => [{ address: s.wallet.address }] },
      challenges: createChallengeService({ db: targetDb, origin: PUBLIC_ORIGIN, ttlSeconds: 60, now: () => nowMs }),
      purposes: PURPOSES,
      config: { publicOrigin: PUBLIC_ORIGIN, demAmountEncoding: 'os-string' },
    }).verifyDeal(req);
  };
  const rc = createRestartCheck({
    parts: {
      chain: { ...reader, network: NETWORK, pinnedIdentity: CHAIN },
      openSource: async () => ({ chainReader: () => ({ observePassiveTransfer: (hash, opts) => reader.observePurchaseTransfer(hash, opts) }), close: async () => {} }),
      verifyDealOver,
      pathHeld: () => true,
    },
    db: s.w.db, ops: s.w.ops, coordinates, journal: s.w.journal, held, deliver: async () => {}, now: () => nowMs, paused: () => false, stopped: () => false,
  });
  t.after(() => rc.close());

  // From here on this process has a temporary folder of its own: other test files that run at the same time fill the shared one.
  const sharedTmp = process.env.TMPDIR, ownTmp = mkdtempSync(join(tmpdir(), 'copy-answers-'));
  process.env.TMPDIR = ownTmp;
  t.after(() => {
    if (sharedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = sharedTmp;
    rmSync(ownTmp, { recursive: true, force: true });
  });
  assert.equal(tmpdir(), ownTmp);

  const dirBefore = new Set(readdirSync(s.dir));
  const tmpBefore = new Set(readdirSync(tmpdir()));
  const op = s.w.ops.get(s.state.account, 'purchase');

  // 1) Awaiting inclusion: copy opens in memory, closes cleanly, answer omits copy.
  const waiting = await rc.recheck(op);
  assert.equal(waiting.outcome, 'awaiting_inclusion');
  assertNoCopy(waiting, p, 'restart recheck awaiting_inclusion');

  // 2) Simulated throw during verifyDealOver on the copy: still leaves nothing on disk and throws no copy.
  failCopyVerify = true;
  nowMs += waiting.retryAfterMs;
  await assert.rejects(() => rc.recheck(op), (err) => { assertNoCopy(err.message, p, 'restart recheck thrown error'); return true; });
  failCopyVerify = false;

  // 3) Included on chain: HTTP protocol/recheck settles via restartCheck and omits copy in body, headers and log.
  s.node.applied.set(p.tx.hash, p.tx);
  nowMs += 60_000;
  const surf = await allSurfaces(t, s, { extraPortal: { restartCheck: rc } });
  const settledBody = await untilSettled(async () => {
    const response = await surf.post('protocol/recheck', { token: surf.token });
    assert.equal(response.status, 200);
    return readChecked(response, p, 'restart protocol/recheck');
  });
  assert.equal(settledBody.status, 'settled_verified');
  assert.equal(rc.isHeld('purchase'), false);

  // Verify no extra files remained on disk in the data directory or temp directory.
  const extraDir = readdirSync(s.dir).filter((name) => !dirBefore.has(name));
  const extraTmp = readdirSync(tmpdir()).filter((name) => !tmpBefore.has(name) && /sqlite|restart|dacs|copy/i.test(name));
  assert.deepEqual(extraDir, [], 'no passive database copy stayed in data dir');
  assert.deepEqual(extraTmp, [], 'no passive database copy stayed in tmpdir');
  const appBytes = readdirSync(s.dir).filter((name) => name === 'app.sqlite' || name === 'app.sqlite-wal')
    .map((name) => readFileSync(join(s.dir, name)).toString('latin1')).join('');
  assert.ok(appBytes.includes(p.tx.hash), 'the real database holds the confirmed hash');
  assertNoCopy([...s.logger.lines, ...s.w.logger.lines].join('\n'), p, 'restart recheck log');
});
