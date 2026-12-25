// Terminal-attached shutdown checks for the shipped buyer entry. No automatic test run starts this file because its name does not end in .test.mjs.
// Run by hand on a Unix host with python3:
//   from stdio-mcp:       node --test --test-concurrency=1 buyer/test/buyer/entry-shutdown-paid.mjs
//   from stdio-mcp/buyer: node --test --test-concurrency=1 test/buyer/entry-shutdown-paid.mjs
// Covers the status-read checks (32c: plain HTTP, HTTPS open, HTTPS ended) and the open-approval shutdown leg (30e approval leg plus decline control).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { coords, startDoubles } from '../helpers/entry-observation/doubles.mjs';
import { startEntry } from '../helpers/entry-observation/entry-child.mjs';
import { trustedNode } from '../helpers/enrollment-proof-fixture.mjs';

const self = fileURLToPath(import.meta.url);
const launcher = fileURLToPath(new URL('../helpers/pty-launcher.py', import.meta.url));
const ORDER = ['factory-close-start', 'factory-close-settled', 'transport-close-start', 'transport-close-settled', 'done'];
const APPROVAL_ORIGIN = 'https://buyer.invalid';
const PASSPHRASE = 'TEST-entry-shutdown-passphrase';
const DEM = 1_000_000_000n;
const UNKNOWN_PURCHASE_ID = 'pur_' + 'f'.repeat(16);
const LINK_RE = /^http:\/\/127\.0\.0\.1:\d+\/a\/([\w-]{43})$/;
const SAVED_ONLY = 'Saved record only. Not verified.';
const NOT_HTTPS = 'Saved record only. Not verified, because the node address is not HTTPS.';
const ordered = events => events.filter(name => ORDER.includes(name));

function makeScope() {
  const cleanups = [];
  return {
    after: fn => { cleanups.push(fn); },
    async close() {
      for (const fn of cleanups.reverse()) await fn();
    },
  };
}

/** Derive a deterministic buyer keystore in a fresh temporary folder and remove the helper folder afterward. */
async function createBuyerKeystore(rootDir, fetchImpl, keystorePath) {
  const { PAID_WRITE_FEE_CEILING_OS } = await import('@kynesyslabs/dacs-client');
  const { composeNodeWalletSession, createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
  const { entropyToMnemonic } = await import('@scure/bip39');
  const { wordlist } = await import('@scure/bip39/wordlists/english.js');
  const { encryptMnemonic, writeKeystore } = await import('../../../dist/keystore.js');

  const phrase = entropyToMnemonic(new Uint8Array(32).fill(5), wordlist);
  const key = new TextEncoder().encode(phrase);
  const bootDir = join(rootDir, 'boot');
  mkdirSync(bootDir, { recursive: true, mode: 0o700 });
  const owner = createNodeTransportOwner({ endpoint: 'https://rpc.invalid/', transportAuthority: 'dacs-stdio-buyer', fetchImpl });
  const journal = openDurableWalletJournal({ path: join(bootDir, 'boot.sqlite'), mode: 'create' });
  let bootstrap;
  try {
    bootstrap = await composeNodeWalletSession({
      owner, journal, key, identityRecord: TP1_APPROVED_IDENTITY_RECORD, clock: { now: Date.now },
      stopped: () => false, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
      listings: { isRegistered: () => false }, purchases: { findByJobId: () => null },
      participantImplementations: { entriesFor: () => [] }, approve: async () => false,
    });
    const address = bootstrap.wallet.getPublicAccount().address;
    writeKeystore(keystorePath, encryptMnemonic(phrase, PASSPHRASE, { N: 2 ** 14, address }));
    return { keystorePath, address };
  } finally {
    key.fill(0);
    await bootstrap?.close();
    journal.close();
    await owner.close();
    rmSync(bootDir, { recursive: true, force: true });
  }
}

function readLink(masterFd, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  const buf = Buffer.alloc(256);
  return new Promise((resolve, reject) => {
    const step = () => {
      try {
        const n = readSync(masterFd, buf, 0, buf.length, null);
        if (n > 0) return resolve(buf.toString('utf8', 0, n));
      } catch (error) {
        if (error?.code !== 'EAGAIN') return reject(error);
      }
      if (Date.now() >= deadline) return reject(new Error('timed out waiting for approval link'));
      setTimeout(step, 20);
    };
    step();
  });
}

async function postDecision(url, action) {
  const response = await fetch(`${url}/${action}`, {
    method: 'POST',
    headers: { origin: new URL(url).origin },
    redirect: 'error',
    signal: AbortSignal.timeout(2000),
  }).catch(() => null);
  return response?.status ?? 0;
}

function readJsonIfExists(file) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

function readSqliteTables(file, queries) {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const out = {};
    for (const [name, sql] of Object.entries(queries)) {
      try { out[name] = db.prepare(sql).all(); } catch { out[name] = null; }
    }
    return out;
  } finally { db.close(); }
}

function readSavedRecords(keystoreRealPath) {
  const storePath = `${keystoreRealPath}.purchases.sqlite`;
  const walletJournalPath = `${keystoreRealPath}.wallet-journal.sqlite`;
  return {
    store: readSqliteTables(storePath, {
      operations: 'SELECT id, account_id, kind, status, terms_hash, job_id, withdrawn_at FROM operations ORDER BY id',
      events: 'SELECT operation_id, seq, type, data FROM operation_events ORDER BY operation_id, seq',
      approvals: 'SELECT * FROM approvals ORDER BY rowid',
      savedPurchases: 'SELECT purchase_id, revision, record FROM stdio_saved_purchases ORDER BY purchase_id',
      charges: 'SELECT purchase_id, charged_os FROM stdio_purchase_charges ORDER BY purchase_id',
    }),
    journal: readJsonIfExists(`${keystoreRealPath}.purchases.json`),
    approvalsArchive: readJsonIfExists(`${keystoreRealPath}.purchase-approvals.json`),
    ledger: readJsonIfExists(`${keystoreRealPath}.purchase-budget/spend-ledger.json`),
    walletJournal: readSqliteTables(walletJournalPath, {
      tables: "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
    }),
  };
}

function directorySnapshot(dir) {
  const names = readdirSync(dir, { recursive: true }).sort();
  const content = {};
  for (const name of names) {
    if (name.endsWith('-shm') || name.endsWith('-wal')) continue;
    const full = join(dir, name);
    try { content[name] = readFileSync(full).toString('base64'); } catch { content[name] = '<dir>'; }
  }
  const walSizes = {};
  for (const name of names) {
    if (!name.endsWith('-wal')) continue;
    try { walSizes[name] = readFileSync(join(dir, name)).length; } catch { walSizes[name] = -1; }
  }
  return { names: names.filter(name => !name.endsWith('-shm') && !name.endsWith('-wal')), content, walSizes };
}

function sameDataFiles(before, after) {
  if (JSON.stringify(before.names) !== JSON.stringify(after.names)) return false;
  if (JSON.stringify(before.content) !== JSON.stringify(after.content)) return false;
  for (const [name, size] of Object.entries(after.walSizes)) {
    const prev = before.walSizes[name] ?? 0;
    if (size !== prev) return false;
  }
  return true;
}

function lockFiles(dir) {
  return readdirSync(dir, { recursive: true }).filter(name => /lock/i.test(name)).sort();
}

async function started(child) {
  await Promise.all([child.waitFor('entry-observation-connected'), child.waitFor('entry-observation-wired')]);
  const seen = await child.snapshot();
  assert.deepEqual(
    [seen.redirects.entryEvents, seen.redirects.stdio, seen.redirects.mcp, seen.redirects.runtime, seen.redirects.terminal],
    [true, true, true, true, true],
  );
  assert.deepEqual([seen.factories, seen.ports, seen.events], [[], [], []]);
  assert.deepEqual(seen.transports.map(({ connected, closeCalls }) => [connected, closeCalls]), [[true, 0]]);
  assert.deepEqual(seen.wiring.map(({ transportIsObserved, closeCalls }) => [transportIsObserved, closeCalls]), [[true, 0]]);
  assert.equal(seen.handlers.dacs_buy, true);
  assert.equal(seen.handlers.dacs_purchase_status, true);
  return seen;
}

async function makeReconcileState(scope, { ended = false } = {}) {
  const { world: reconcileWorld, endCancelled } = await import('./reconcile-fixture.mjs');
  const { SpendLedger } = await import('../../dist/spend.js');
  const DAY = 86_400_000;
  const w = await reconcileWorld(scope);
  chmodSync(w.dir, 0o700);
  const heldId = await w.buy('held');
  const matchedId = await w.buy('matched');
  writeFileSync(w.keystorePath, JSON.stringify({ version: 1, address: w.wallet.address }), { mode: 0o600 });
  w.clock.offset += DAY;
  const origRollover = w.ledger.rollover.bind(w.ledger);
  w.ledger.rollover = () => { throw Error('stopped'); };
  await assert.rejects(w.locked(owner => w.lanes.rolloverIfDue(owner, { purchaseId: heldId, moveId: 'day-two' })), { message: 'stopped' });
  w.ledger.rollover = origRollover;
  await w.start();
  await w.run();
  assert.equal(w.reconciliation.heldStep(heldId), 'unmatched-reservation');
  assert.equal(w.reconciliation.heldStep(matchedId), null);
  if (ended) {
    endCancelled(w, heldId);
    assert.equal(w.readers.operation(heldId).status, 'cancelled');
    assert.equal(w.reconciliation.heldStep(heldId), 'unmatched-reservation');
  }
  new SpendLedger(w.dir, 10_000n * DEM, () => new Date()).setUserLimit(1_000n * DEM);
  w.close();
  return { stateDir: w.dir, keystorePath: w.keystorePath, heldId, matchedId };
}

async function runStatusHttp(scope) {
  const doubles = await startDoubles(scope);
  const { stateDir, keystorePath, heldId } = await makeReconcileState(scope);
  const purchaseConfig = { trustedNode, approvalOrigin: APPROVAL_ORIGIN, chainRpcUrl: 'http://127.0.0.1:53550/' };
  const child = await startEntry(scope, doubles, {
    activation: 'testnet-tp1',
    env: { DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: keystorePath, DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE, DEMOS_DAILY_CAP_DEM: '1000' },
    flags: { DACS_TEST_ENTRY_PURCHASE_CONFIG: JSON.stringify(purchaseConfig) },
  });
  await started(child);
  const beforeFiles = directorySnapshot(stateDir);
  const status = await child.call('dacs_purchase_status', { purchaseId: heldId });
  const afterStatusFiles = directorySnapshot(stateDir);
  const buy = await child.call('dacs_buy', coords);
  const snapBeforeEnd = await child.snapshot();
  child.endInput();
  const end = await child.end();
  return {
    status: status.structuredContent,
    statusIsError: status.isError ?? false,
    buy: buy.structuredContent,
    buyIsError: buy.isError ?? false,
    filesUnchangedByStatus: sameDataFiles(beforeFiles, afterStatusFiles),
    locksAfterStatus: lockFiles(stateDir),
    factories: snapBeforeEnd.factories,
    feesRedirected: snapBeforeEnd.redirects.fees,
    counts: doubles.counts,
    unexpected: doubles.unexpected,
    foreignRequests: end.snapshot.foreignRequests,
    events: ordered(end.snapshot.events),
    code: end.code,
    signal: end.signal,
    stderr: end.stderr,
  };
}

async function runStatusHttps(scope, { ended = false } = {}) {
  let heldOnce = false;
  const reached = Promise.withResolvers();
  const release = Promise.withResolvers();
  const doubles = await startDoubles(scope, {
    async beforeNodeAnswer(label) {
      if (!heldOnce && label === 'block 0') {
        heldOnce = true;
        reached.resolve();
        await release.promise;
      }
    },
  });
  const { stateDir, keystorePath, heldId, matchedId } = await makeReconcileState(scope, { ended });
  const purchaseConfig = { trustedNode, approvalOrigin: APPROVAL_ORIGIN };
  const child = await startEntry(scope, doubles, {
    activation: 'testnet-tp1',
    env: { DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: keystorePath, DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE, DEMOS_DAILY_CAP_DEM: '1000' },
    flags: { DACS_TEST_ENTRY_PURCHASE_CONFIG: JSON.stringify(purchaseConfig) },
  });
  await started(child);
  const buyPromise = child.call('dacs_buy', { purchaseId: UNKNOWN_PURCHASE_ID });
  const timer = setTimeout(() => reached.reject(new Error('node hold was not reached in time')), 20_000);
  try { await reached.promise; } finally { clearTimeout(timer); }

  // Phase 1: while get() is held at the node double, status returns the saved view for both A and B.
  const countsBefore1 = structuredClone(doubles.counts);
  const filesBefore1 = directorySnapshot(stateDir);
  const snapBefore1 = await child.snapshot();
  const a1 = await child.call('dacs_purchase_status', { purchaseId: heldId });
  const b1 = await child.call('dacs_purchase_status', { purchaseId: matchedId });
  const countsAfter1 = structuredClone(doubles.counts);
  const filesAfter1 = directorySnapshot(stateDir);
  const locks1 = lockFiles(stateDir);
  const snapAfter1 = await child.snapshot();

  // Release the node hold and wait for the buy to finish (publishing the factory, then refusing the unknown ID).
  release.resolve();
  const buy = await buyPromise;
  const snapPublished = await child.snapshot();

  // Phase 2: factory is published; A shows purchase_held_unmatched, B shows its saved view.
  const countsBefore2 = structuredClone(doubles.counts);
  const filesBefore2 = directorySnapshot(stateDir);
  const heldBefore2 = snapPublished.factories[0]?.heldStepCalls ?? 0;
  const a2 = await child.call('dacs_purchase_status', { purchaseId: heldId });
  const b2 = await child.call('dacs_purchase_status', { purchaseId: matchedId });
  const countsAfter2 = structuredClone(doubles.counts);
  const filesAfter2 = directorySnapshot(stateDir);
  const locks2 = lockFiles(stateDir);
  const snapAfter2 = await child.snapshot();
  const heldAfter2 = snapAfter2.factories[0]?.heldStepCalls ?? 0;

  // Phase 3: after factory-close-settled (with done held), A returns its saved view again via callHandler.
  await child.arm({ holdDone: true });
  child.endInput();
  await child.waitFor('factory-close-settled');
  const countsBefore3 = structuredClone(doubles.counts);
  const filesBefore3 = directorySnapshot(stateDir);
  const heldBefore3 = (await child.snapshot()).factories[0]?.heldStepCalls ?? 0;
  const a3 = await child.callHandler('dacs_purchase_status', { purchaseId: heldId });
  const countsAfter3 = structuredClone(doubles.counts);
  const filesAfter3 = directorySnapshot(stateDir);
  const locks3 = lockFiles(stateDir);
  const snapAfter3 = await child.snapshot();
  const heldAfter3 = snapAfter3.factories[0]?.heldStepCalls ?? 0;
  await child.release('releaseDone');
  const end = await child.end();

  return {
    ended,
    buy: { isError: buy.isError ?? false, structuredContent: buy.structuredContent },
    linksWritten: child.linksWritten(),
    phase1: {
      a: a1.structuredContent, b: b1.structuredContent,
      noNodeCalls: JSON.stringify(countsBefore1) === JSON.stringify(countsAfter1),
      filesUnchanged: sameDataFiles(filesBefore1, filesAfter1),
      locks: locks1,
      getDelta: (snapAfter1.factories[0]?.getCalls ?? 0) - (snapBefore1.factories[0]?.getCalls ?? 0),
    },
    published: {
      factoryCount: snapPublished.factories.length,
      built: snapPublished.factories[0]?.built,
      getCalls: snapPublished.factories[0]?.getCalls,
    },
    phase2: {
      a: a2.structuredContent, b: b2.structuredContent,
      noNodeCalls: JSON.stringify(countsBefore2) === JSON.stringify(countsAfter2),
      filesUnchanged: sameDataFiles(filesBefore2, filesAfter2),
      locks: locks2,
      heldStepDelta: heldAfter2 - heldBefore2,
      getCalls: snapAfter2.factories[0]?.getCalls,
    },
    phase3: {
      a: a3.structuredContent,
      noNodeCalls: JSON.stringify(countsBefore3) === JSON.stringify(countsAfter3),
      filesUnchanged: sameDataFiles(filesBefore3, filesAfter3),
      locks: locks3,
      heldStepDelta: heldAfter3 - heldBefore3,
      getCalls: snapAfter3.factories[0]?.getCalls,
    },
    nodeState: { confirms: doubles.state.confirms, broadcasts: doubles.state.broadcasts },
    unexpected: doubles.unexpected,
    foreignRequests: end.snapshot.foreignRequests,
    events: ordered(end.snapshot.events),
    code: end.code,
    signal: end.signal,
    stderr: end.stderr,
  };
}

async function runApprovalLeg(scope, { decline = false } = {}) {
  const masterFd = Number(process.env.DEMO_MASTER);
  assert.ok(Number.isInteger(masterFd) && masterFd >= 0, 'DEMO_MASTER fd required');
  const doubles = await startDoubles(scope);
  let keystoreRealPath = null;
  const prepare = async dir => {
    const stateDir = join(dir, 'state');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const keystorePath = join(dir, 'buyer.keystore');
    const nodeFetch = (input, init) => {
      const asked = new URL(input?.url ?? input);
      const headers = new Headers(init?.headers);
      if (init?.method === 'POST' || init?.body !== undefined) {
        const isEnrollment = /verified-enrollment-reader/.test(new Error().stack ?? '');
        headers.set('x-dacs-test-reader', isEnrollment ? 'enrollment' : Object.keys(init?.headers ?? {})[0] === 'content-type' ? 'admission' : 'authority');
      }
      return fetch(doubles.node + asked.pathname + asked.search, { ...init, headers });
    };
    await createBuyerKeystore(dir, nodeFetch, keystorePath);
    keystoreRealPath = realpathSync(keystorePath);
    writeFileSync(join(stateDir, 'limits.json'), JSON.stringify({ version: 1, dailyCapOs: String(1000n * DEM), setAt: '2023-11-14T22:13:20.000Z' }) + '\n', { mode: 0o600 });
    return {
      DEMOS_STATE_DIR: stateDir,
      DEMOS_KEYSTORE: keystorePath,
      DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE,
      DEMOS_DAILY_CAP_DEM: '1000',
    };
  };
  const purchaseConfig = { trustedNode, approvalOrigin: APPROVAL_ORIGIN };
  const child = await startEntry(scope, doubles, {
    activation: 'testnet-tp1',
    prepare,
    flags: { DACS_TEST_ENTRY_PURCHASE_CONFIG: JSON.stringify(purchaseConfig) },
  });
  await started(child);

  const pendingBuy = child.call('dacs_buy', coords).catch(() => null);
  const linkSnap = await child.waitFor('entry-observation-link-written');
  assert.equal(linkSnap.redirects.terminal, true);
  assert.ok(!JSON.stringify(linkSnap).includes('/a/'), 'snapshot must never contain an approval link');

  const rawLink = await readLink(masterFd);
  const match = LINK_RE.exec(rawLink);
  assert.ok(match, `expected valid approval URL, got ${rawLink.length} bytes`);
  const url = match[0], token = match[1];
  const pageResponse = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2000) });
  const pageStatus = pageResponse.status;
  await pageResponse.text();

  const before = readSavedRecords(keystoreRealPath);
  let approveAfterCloseStatus = null, declineStatus = null, end = null;
  if (!decline) {
    child.endInput();
    end = await child.end();
    approveAfterCloseStatus = await postDecision(url, 'approve');
  } else {
    declineStatus = await postDecision(url, 'deny');
    await pendingBuy;
    child.endInput();
    end = await child.end();
  }
  const after = readSavedRecords(keystoreRealPath);
  const result = {
    decline,
    pageStatus,
    approveAfterCloseStatus,
    declineStatus,
    recordsEqual: JSON.stringify(before) === JSON.stringify(after),
    beforeCounts: {
      operations: before.store?.operations?.length ?? 0,
      events: before.store?.events?.length ?? 0,
      approvals: before.store?.approvals?.length ?? 0,
      savedPurchases: before.store?.savedPurchases?.length ?? 0,
      charges: before.store?.charges?.length ?? 0,
    },
    afterCounts: {
      operations: after.store?.operations?.length ?? 0,
      events: after.store?.events?.length ?? 0,
      approvals: after.store?.approvals?.length ?? 0,
      savedPurchases: after.store?.savedPurchases?.length ?? 0,
      charges: after.store?.charges?.length ?? 0,
    },
    beforeStatuses: before.store?.operations?.map(row => row.status) ?? [],
    afterStatuses: after.store?.operations?.map(row => row.status) ?? [],
    nodeState: { confirms: doubles.state.confirms, broadcasts: doubles.state.broadcasts },
    counts: doubles.counts,
    unexpected: doubles.unexpected,
    foreignRequests: end.snapshot.foreignRequests,
    factories: end.snapshot.factories,
    wiring: end.snapshot.wiring,
    transports: end.snapshot.transports,
    events: ordered(end.snapshot.events),
    code: end.code,
    signal: end.signal,
    stderr: end.stderr,
  };
  assert.ok(!end.stderr.includes(token), 'stderr must not contain approval link token');
  assert.ok(!JSON.stringify(result).includes(token), 'result must not contain approval link token');
  return result;
}

async function controller(leg) {
  const scope = makeScope();
  try {
    let result;
    if (leg.kind === 'status-http') result = await runStatusHttp(scope);
    else if (leg.kind === 'status-https') result = await runStatusHttps(scope, { ended: leg.ended });
    else if (leg.kind === 'approval-stop') result = await runApprovalLeg(scope, { decline: false });
    else if (leg.kind === 'approval-decline') result = await runApprovalLeg(scope, { decline: true });
    else throw new Error(`unknown leg: ${leg.kind}`);
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally {
    await scope.close();
  }
}

async function runInPty(leg) {
  const { stdout, stderr } = await promisify(execFile)(
    'python3',
    [launcher, process.execPath, '--disable-warning=ExperimentalWarning', self, JSON.stringify(leg)],
    { env: { PATH: process.env.PATH, TMPDIR: tmpdir() }, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
  );
  assert.equal(stderr, '');
  return JSON.parse(stdout);
}

if (process.argv[1] === self) {
  if (process.argv[2]) {
    await controller(JSON.parse(process.argv[2]));
  } else {
    test('a status read over plain HTTP never starts the purchase setup', async () => {
      const r = await runInPty({ kind: 'status-http' });
      assert.deepEqual([r.code, r.signal], [0, null], r.stderr);
      assert.deepEqual(r.events, ORDER);
      assert.equal(r.statusIsError, false);
      assert.equal(r.status.verified, false);
      assert.equal(r.status.labels.verification, NOT_HTTPS);
      assert.equal(r.buyIsError, true);
      assert.equal(r.buy.code, 'purchase_https_required');
      assert.deepEqual(r.factories, []);
      assert.equal(r.feesRedirected, false);
      assert.equal(r.filesUnchangedByStatus, true);
      assert.deepEqual(r.locksAfterStatus, []);
      assert.deepEqual([r.counts, r.unexpected, r.foreignRequests], [{}, [], 0]);
    });

    test('a status read never starts the purchase setup and keeps the held answer', async t => {
      for (const ended of [false, true]) await t.test(ended ? 'ended held purchase' : 'open held purchase', async () => {
        const r = await runInPty({ kind: 'status-https', ended });
        assert.deepEqual([r.code, r.signal], [0, null], r.stderr);
        assert.deepEqual(r.events, ORDER);
        assert.equal(r.buy.isError, true, 'the setup buy ends refused');
        assert.equal(r.linksWritten, 0);
        assert.deepEqual(r.nodeState, { confirms: 0, broadcasts: 0 });
        assert.deepEqual([r.unexpected, r.foreignRequests], [[], 0]);
        assert.deepEqual(r.published, { factoryCount: 1, built: true, getCalls: 1 });

        assert.equal(r.phase1.a.verified, false);
        assert.equal(r.phase1.a.labels.verification, SAVED_ONLY);
        assert.notEqual(r.phase1.a.outcome.code, 'purchase_held_unmatched');
        assert.equal(r.phase1.b.verified, false);
        assert.notEqual(r.phase1.b.outcome.code, 'purchase_held_unmatched');
        assert.deepEqual([r.phase1.noNodeCalls, r.phase1.filesUnchanged, r.phase1.locks, r.phase1.getDelta], [true, true, [], 0]);

        assert.equal(r.phase2.a.verified, false);
        assert.deepEqual(r.phase2.a.outcome, { class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: null });
        assert.equal(r.phase2.b.verified, false);
        assert.notEqual(r.phase2.b.outcome.code, 'purchase_held_unmatched');
        assert.deepEqual([r.phase2.noNodeCalls, r.phase2.filesUnchanged, r.phase2.locks, r.phase2.heldStepDelta, r.phase2.getCalls], [true, true, [], 2, 1]);

        assert.equal(r.phase3.a.verified, false);
        assert.notEqual(r.phase3.a.outcome.code, 'purchase_held_unmatched');
        assert.deepEqual([r.phase3.noNodeCalls, r.phase3.filesUnchanged, r.phase3.locks, r.phase3.heldStepDelta, r.phase3.getCalls], [true, true, [], 1, 1]);
      });
    });

    test('shutdown during an approval leaves the purchase unchanged', async t => {
      await t.test('stopping while Approval 1 is open leaves every saved record unchanged', async () => {
        const r = await runInPty({ kind: 'approval-stop' });
        assert.deepEqual([r.code, r.signal], [0, null], r.stderr);
        assert.equal(r.pageStatus, 200);
        assert.equal(r.approveAfterCloseStatus, 0, 'the page link is closed after shutdown');
        assert.deepEqual(r.events, ORDER);
        assert.deepEqual(r.wiring.map(({ closeCalls, closeIsFactoryClose, doneCalls }) => [closeCalls, closeIsFactoryClose, doneCalls]), [[1, true, 1]]);
        assert.equal(r.transports[0].closeCalls, 1);
        assert.equal(r.transports[0].mcpCloseCallbackCalls, 1);
        assert.equal(r.factories.length, 1);
        assert.deepEqual([r.factories[0].built, r.factories[0].closeCalls], [true, 1]);
        assert.deepEqual(r.nodeState, { confirms: 0, broadcasts: 0 });
        assert.equal(r.beforeCounts.approvals, 0);
        assert.equal(r.afterCounts.approvals, 0);
        assert.equal(r.recordsEqual, true, 'saved purchase, events, approvals and reservations stay unchanged');
        assert.deepEqual([r.unexpected, r.foreignRequests], [[], 0]);
      });

      await t.test('declining Approval 1 changes the saved records', async () => {
        const r = await runInPty({ kind: 'approval-decline' });
        assert.deepEqual([r.code, r.signal], [0, null], r.stderr);
        assert.equal(r.pageStatus, 200);
        assert.equal(r.declineStatus, 200);
        assert.deepEqual(r.events, ORDER);
        assert.equal(r.recordsEqual, false, 'declining the page changes the saved records');
        assert.deepEqual(r.nodeState, { confirms: 0, broadcasts: 0 });
        assert.deepEqual([r.unexpected, r.foreignRequests], [[], 0]);
      });
    });
  }
}
