// Terminal-attached shutdown checks for the shipped buyer entry. No automatic test run starts this file because its name does not end in .test.mjs.
// Run by hand on a Unix host with python3:
//   from stdio-mcp:       node --test --test-concurrency=1 buyer/test/buyer/entry-shutdown-paid.mjs
//   from stdio-mcp/buyer: node --test --test-concurrency=1 test/buyer/entry-shutdown-paid.mjs
// Covers the status-read checks (32c: plain HTTP, HTTPS open, HTTPS ended), the open-approval shutdown leg (30e approval leg plus decline control),
// the payment-confirm and seller-context shutdown legs (30e), shared pending shutdown on close notice (31e), and all four stop events with a purchase (32).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { coords, startDoubles, startSellerDouble } from '../helpers/entry-observation/doubles.mjs';
import { beginBuy, purchaseEndedBefore, startEntry } from '../helpers/entry-observation/entry-child.mjs';
import { trustedNode } from '../helpers/enrollment-proof-fixture.mjs';
import { createStartSeller, signedListing } from '../helpers/start-seller.mjs';
import { party } from './purchase-world.mjs';

const self = fileURLToPath(import.meta.url);
const launcher = fileURLToPath(new URL('../helpers/pty-launcher.py', import.meta.url));
const LEG_LIMIT_MS = 240_000;
const PAGE_LIMIT_MS = 10_000;
const ORDER = ['factory-close-start', 'factory-close-settled', 'transport-close-start', 'transport-close-settled', 'done'];
const APPROVAL_ORIGIN = 'https://buyer.invalid';
const SELLER_ORIGIN = 'https://seller.example.com';
const LISTING_ID = 'fixture-report';
const PASSPHRASE = 'TEST-entry-shutdown-passphrase';
const DEM = 1_000_000_000n;
const UNKNOWN_PURCHASE_ID = 'pur_' + 'f'.repeat(16);
const LINK_RE = /http:\/\/127\.0\.0\.1:\d+\/a\/([\w-]{43})/;
const EXACT_LINK_RE = /^http:\/\/127\.0\.0\.1:\d+\/a\/([\w-]{43})$/;
const SAVED_ONLY = 'Saved record only. Not verified.';
const NOT_HTTPS = 'Saved record only. Not verified, because the node address is not HTTPS.';
const ordered = events => events.filter(name => ORDER.includes(name));
const sha256Hex = text => createHash('sha256').update(text).digest('hex');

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

function readLink(child, masterFd, readerState = null) {
  const deadline = Date.now() + LEG_LIMIT_MS;
  const buf = Buffer.alloc(512);
  const state = readerState ?? { text: '' };
  return new Promise((resolve, reject) => {
    let timer;
    child.ended.then(() => {
      clearTimeout(timer);
      reject(new Error('the entry ended before the approval link was read'));
    });
    const step = () => {
      const existing = LINK_RE.exec(state.text);
      if (existing) {
        state.text = state.text.slice(existing.index + existing[0].length);
        return resolve(existing[0]);
      }
      try {
        const n = readSync(masterFd, buf, 0, buf.length, null);
        if (n > 0) {
          state.text += buf.toString('utf8', 0, n);
          const found = LINK_RE.exec(state.text);
          if (found) {
            state.text = state.text.slice(found.index + found[0].length);
            return resolve(found[0]);
          }
        }
      } catch (error) {
        if (error?.code !== 'EAGAIN') return reject(error);
      }
      if (Date.now() >= deadline) return reject(new Error('timed out waiting for approval link'));
      timer = setTimeout(step, 20);
    };
    step();
  });
}

async function postDecision(url, action) {
  const response = await fetch(`${url}/${action}`, {
    method: 'POST',
    headers: { origin: new URL(url).origin },
    redirect: 'error',
    signal: AbortSignal.timeout(PAGE_LIMIT_MS),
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
      out[name] = db.prepare(sql).all();
    }
    return out;
  } finally { db.close(); }
}

function readSavedRecords(keystoreRealPath) {
  const storePath = `${keystoreRealPath}.purchases.sqlite`;
  const walletJournalPath = `${keystoreRealPath}.wallet-journal.sqlite`;
  return {
    store: readSqliteTables(storePath, {
      operations: 'SELECT * FROM operations ORDER BY id',
      events: 'SELECT * FROM operation_events ORDER BY operation_id, seq',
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
    limitMs: LEG_LIMIT_MS,
    activation: 'testnet-tp1',
    env: { DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: keystorePath, DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE, DEMOS_DAILY_CAP_DEM: '1000' },
    flags: { DACS_TEST_ENTRY_PURCHASE_CONFIG: JSON.stringify(purchaseConfig) },
  });
  await started(child);
  const beforeFiles = directorySnapshot(stateDir);
  const status = await child.call('dacs_purchase_status', { purchaseId: heldId });
  const afterStatusFiles = directorySnapshot(stateDir);
  assert.equal(status.structuredContent.purchaseId, heldId);
  assert.deepEqual(lockFiles(stateDir), []);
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
  const { createColdStatus } = await import('../../src/cold-status.mjs');
  const saved = createColdStatus({ keystorePath, chainRpcUrl: 'https://rpc.invalid/' }, () => null);
  const a = await saved(heldId), b = await saved(matchedId);
  const purchaseConfig = { trustedNode, approvalOrigin: APPROVAL_ORIGIN };
  const child = await startEntry(scope, doubles, {
    limitMs: LEG_LIMIT_MS,
    activation: 'testnet-tp1',
    env: { DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: keystorePath, DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE, DEMOS_DAILY_CAP_DEM: '1000' },
    flags: { DACS_TEST_ENTRY_PURCHASE_CONFIG: JSON.stringify(purchaseConfig) },
  });
  await started(child);
  const buyPromise = beginBuy(child, { purchaseId: UNKNOWN_PURCHASE_ID });
  await duringBuy(child, buyPromise, reached.promise, 'node hold');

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
  assert.equal(snapBefore1.factories[0].built, false);
  assert.equal(snapAfter1.factories[0].heldStepCalls - snapBefore1.factories[0].heldStepCalls, 2, 'one lookup per status during setup');
  assert.deepEqual(a1.structuredContent, a);
  assert.deepEqual(b1.structuredContent, b);

  // Release the node hold and wait for the buy to finish (publishing the factory, then refusing the unknown ID).
  release.resolve();
  const buy = await buyPromise;
  if (buy.error) throw buy.error;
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
  assert.equal(a2.structuredContent.purchaseId, heldId);
  assert.deepEqual(b2.structuredContent, b);
  const heldAfter2 = snapAfter2.factories[0]?.heldStepCalls ?? 0;

  // The display reader still follows the block-zero fallback after publication.
  assert.equal(snapPublished.factories[0].built, true);
  const blocks = doubles.counts['node: block 2'] ?? 0;
  const enrollments = doubles.counts['node: block 0 enrollment'] ?? 0;
  const shown = await child.call('dacs_get_listing', coords);
  assert.equal(shown.isError ?? false, false);
  assert.equal(doubles.counts['node: block 0 enrollment'] ?? 0, enrollments);
  assert.ok(doubles.counts['node: block 2'] > blocks);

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
  assert.deepEqual(a3.structuredContent, a);
  assert.deepEqual([snapAfter3.permitEntries, snapAfter3.walletLocks], [0, []]);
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
    limitMs: LEG_LIMIT_MS,
    activation: 'testnet-tp1',
    prepare,
    flags: { DACS_TEST_ENTRY_PURCHASE_CONFIG: JSON.stringify(purchaseConfig) },
  });
  await started(child);

  const pendingBuy = beginBuy(child, coords);
  const linkSnap = await duringBuy(child, pendingBuy, child.waitFor('entry-observation-link-written', 1), 'first approval');
  assert.equal(linkSnap.redirects.terminal, true);
  assert.ok(doubles.counts['node: block 0 enrollment'] > 0);
  assert.ok(!JSON.stringify(linkSnap).includes('/a/'), 'snapshot must never contain an approval link');

  const rawLink = await readLink(child, masterFd);
  const match = EXACT_LINK_RE.exec(rawLink);
  assert.ok(match, `expected valid approval URL, got ${rawLink.length} bytes`);
  const url = match[0], token = match[1];
  const pageResponse = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(PAGE_LIMIT_MS) });
  const pageStatus = pageResponse.status;
  await pageResponse.text();

  const before = readSavedRecords(keystoreRealPath);
  let approveAfterCloseStatus = null, declineStatus = null, end;
  if (!decline) {
    child.endInput();
    end = await child.end();
    approveAfterCloseStatus = await postDecision(url, 'approve');
  } else {
    declineStatus = await postDecision(url, 'deny');
    const buy = await pendingBuy;
    if (buy.error) throw buy.error;
    child.endInput();
    end = await child.end();
  }
  const after = readSavedRecords(keystoreRealPath);
  const result = {
    decline,
    pageStatus,
    approveAfterCloseStatus,
    declineStatus,
    walletLocks: end.snapshot.walletLocks,
    permits: end.snapshot.permitEntries,
    recordsEqual: JSON.stringify(before) === JSON.stringify(after),
    beforeCounts: {
      operations: before.store?.operations.length ?? 0,
      events: before.store?.events.length ?? 0,
      approvals: before.store?.approvals.length ?? 0,
      savedPurchases: before.store?.savedPurchases.length ?? 0,
      charges: before.store?.charges.length ?? 0,
    },
    afterCounts: {
      operations: after.store?.operations.length ?? 0,
      events: after.store?.events.length ?? 0,
      approvals: after.store?.approvals.length ?? 0,
      savedPurchases: after.store?.savedPurchases.length ?? 0,
      charges: after.store?.charges.length ?? 0,
    },
    beforeStatuses: before.store?.operations.map(row => row.status) ?? [],
    afterStatuses: after.store?.operations.map(row => row.status) ?? [],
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

function makeDoubleFetch(doubles) {
  return (input, init) => {
    const asked = new URL(input?.url ?? input);
    const origin = asked.origin;
    const base = origin === 'https://rpc.invalid' ? doubles.node : origin === 'https://directory.invalid' ? doubles.directory : null;
    if (!base) throw new Error(`unexpected fetch origin: ${origin}`);
    const headers = new Headers(init?.headers);
    if (init?.method === 'POST' || init?.body !== undefined) {
      const isEnrollment = /verified-enrollment-reader/.test(new Error().stack ?? '');
      headers.set('x-dacs-test-reader', isEnrollment ? 'enrollment' : Object.keys(init?.headers ?? {})[0] === 'content-type' ? 'admission' : 'authority');
    }
    return fetch(base + asked.pathname + asked.search, { ...init, headers }).then(res => Object.defineProperty(res, 'url', { value: asked.href }));
  };
}

function readBudgetReservations(keystoreRealPath) {
  const file = `${keystoreRealPath}.purchase-budget/spend-ledger.json`;
  const data = readJsonIfExists(file);
  if (!data) return [];
  const entries = Array.isArray(data.keyedReservations) ? data.keyedReservations : [];
  return entries.map(row => ({ purchaseId: row.purchaseId, stage: row.stage, released: row.released, remaining: row.remaining, parts: row.parts }));
}

function readWalletJournalRecords(keystoreRealPath) {
  const file = `${keystoreRealPath}.wallet-journal.sqlite`;
  const tables = readSqliteTables(file, {
    records: 'SELECT key, seq, digest, bytes FROM records ORDER BY seq',
  });
  return tables?.records ?? [];
}

function readOperationState(keystoreRealPath) {
  const storePath = `${keystoreRealPath}.purchases.sqlite`;
  const tables = readSqliteTables(storePath, {
    ops: 'SELECT id, kind, status, terms, state FROM operations ORDER BY id',
  });
  return (tables?.ops ?? []).map(row => ({
    id: row.id,
    kind: row.kind,
    status: row.status,
    terms: row.terms ? JSON.parse(row.terms) : null,
    state: row.state ? JSON.parse(row.state) : null,
  }));
}

async function duringBuy(child, buy, promise, label) {
  const purchaseEnded = buy.then(result => { throw purchaseEndedBefore(result, label); });
  const entryEnded = child.ended.then(() => { throw new Error(`the entry ended before ${label}`); });
  let timer;
  const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), LEG_LIMIT_MS); });
  try { return await Promise.race([promise, purchaseEnded, entryEnded, late]); } finally { clearTimeout(timer); }
}

async function runPurchaseLeg(scope, { leg, stopEvent = 'SIGTERM', notifyWhileHeld = false }) {
  const masterFd = Number(process.env.DEMO_MASTER);
  assert.ok(Number.isInteger(masterFd) && masterFd >= 0, 'DEMO_MASTER fd required');
  const { fixedPriceAgreementLogicalAddress } = await import('@kynesyslabs/dacs');
  const { PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs } = await import('@kynesyslabs/dacs-client');
  const { createNodeAuthorityCapability, createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
  const { DACS_SELLER_HTTP_PATHS, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/wire');
  const { osToDem } = await import('../../../dist/amount.js');
  const { bindStdioTestnet } = await import('../../src/guards.mjs');
  const { claimForAddress } = await import('../../src/listing-terms.mjs');

  const sellerParty = party('entry shutdown seller');
  const listing = signedListing(sellerParty, { listingId: LISTING_ID, origin: SELLER_ORIGIN, now: Date.now() });
  const locator = `stor-${sha256Hex(`${sellerParty.claim} ${LISTING_ID} entry`).slice(0, 40)}`;
  const buyCoords = { listingId: LISTING_ID, version: 1, seller: sellerParty.claim };

  const barrierReached = Promise.withResolvers();
  const barrierRelease = Promise.withResolvers();
  let barrierHeld = false;
  let cutSellerConnection = false;

  const doubles = await startDoubles(scope, {
    customListing: { listing, locator, sellerAddress: sellerParty.address },
    async beforeNodeAnswer(label, { txType }) {
      if (leg === 'pay' && !barrierHeld && label === 'confirmTx' && txType !== 'storageProgram') {
        barrierHeld = true;
        barrierReached.resolve();
        await barrierRelease.promise;
      }
    },
  });

  const doubleFetch = makeDoubleFetch(doubles);
  let activeBuyerAddress = null;
  let activeBuyerClaim = null;
  const sellerProfile = {
    id: TP1_PROFILE_ID,
    revision: TP1_PROFILE_REVISION,
    base: TP1_BASE_REVISION,
    chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
    pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
  };
  const sellerOwner = createNodeTransportOwner({
    endpoint: 'https://rpc.invalid/',
    transportAuthority: 'dacs-stdio-buyer',
    fetchImpl: doubleFetch,
    chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
  });
  scope.after(() => sellerOwner.close());
  const sellerAuthority = createNodeAuthorityCapability({ owner: sellerOwner, claim: () => activeBuyerClaim });
  const { createAuthorityReader } = await import('@kynesyslabs/dacs-client');
  const sellerReadAuthority = createAuthorityReader({
    authority: sellerAuthority,
    identityRecord: TP1_APPROVED_IDENTITY_RECORD,
    claim: () => activeBuyerClaim,
    listings: { isRegistered: () => true },
    purchases: {
      findByJobId: jobId => (activeBuyerAddress
        ? { terms: { protocol: { jobId }, buyer: { wallet: activeBuyerAddress } }, state: { protocol: { listing: { seller: { identity: { presentedBy: sellerParty.claim } } } } } }
        : null),
    },
    participantImplementations: {
      entriesFor: peer => (peer === sellerParty.claim
        ? [{ claim: peer, revoked: false, evidence: 'seller-double', profile: sellerProfile, modules: { ...TESTNET_PROFILE_TP1.tuple } }]
        : []),
    },
  });
  const binding = await bindStdioTestnet({ local: sellerOwner.currentLocal(), readAuthority: sellerReadAuthority });

  let child = null;
  let committedCount = 0;
  const pendingAgreements = [];
  const seller = createStartSeller({
    party: sellerParty,
    listings: new Map([[LISTING_ID, listing]]),
    binding,
    currentLocal: sellerOwner.currentLocal,
    clock: { now: Date.now },
    origin: SELLER_ORIGIN,
    committed(jobId, anchored) {
      committedCount++;
      const { data, storageAddress, metadata } = anchored.content.data[1];
      const saved = {
        hash: metadata.contentHash,
        nativeAddress: storageAddress,
        createHash: anchored.hash,
        calls: {},
        unread: false,
        commitment: {
          address: `dacs2:commitment:${jobId}`,
          contentHash: sha256Hex(`commitment ${data.jobId}`),
          signer: sellerParty.claim,
          committedAt: new Date().toISOString(),
          anchored: { jobId, by: sellerParty.claim },
        },
      };
      pendingAgreements.push(child.agreement({ jobId, logicalAddress: fixedPriceAgreementLogicalAddress(jobId), saved }));
    },
  });
  if (leg === 'seller') {
    seller.before(DACS_SELLER_HTTP_PATHS.context, async () => {
      if (!barrierHeld) {
        barrierHeld = true;
        barrierReached.resolve();
        await barrierRelease.promise;
        cutSellerConnection = true;
      }
    });
  }

  const sellerErrors = [];
  const sellerDouble = await startSellerDouble(scope, sellerErrors,
    async (raw, response) => {
      const { origin, method, path, headers, body } = JSON.parse(raw);
      const route = `${method} ${path}`;
      const handler = seller.routes[route];
      assert.equal(typeof handler, 'function', `seller double has no route ${route}`);
      const out = await handler({ origin, method, path, headers, body: body ? Buffer.from(body, 'base64') : new Uint8Array() });
      if (pendingAgreements.length > 0) await Promise.all(pendingAgreements.splice(0));
      if (leg === 'seller' && cutSellerConnection) {
        cutSellerConnection = false;
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ close: true }));
        return;
      }
      if (out.hold || out.close) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        status: out.status,
        headers: out.headers,
        body: out.body ? Buffer.from(out.body).toString('base64') : '',
        rest: out.rest ?? 'end',
      }));
    });

  let keystoreRealPath = null;
  let stateDirPath = null;
  const prepare = async dir => {
    const stateDir = join(dir, 'state');
    stateDirPath = stateDir;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const keystorePath = join(dir, 'buyer.keystore');
    const created = await createBuyerKeystore(dir, doubleFetch, keystorePath);
    activeBuyerAddress = created.address;
    activeBuyerClaim = claimForAddress(created.address);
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
  child = await startEntry(scope, doubles, {
    limitMs: LEG_LIMIT_MS,
    activation: 'testnet-tp1',
    prepare,
    withSeller: true,
    sellerDouble,
    sellerOrigin: SELLER_ORIGIN,
    flags: { DACS_TEST_ENTRY_PURCHASE_CONFIG: JSON.stringify(purchaseConfig) },
  });
  await started(child);

  const readerState = { text: '' };
  const seenUrls = [];
  const seenTokens = [];
  const pageHtmls = [];
  let afterStartPermitEntries = null;

  const buyCall = beginBuy(child, buyCoords);
  const waitForLink = async count => {
    await duringBuy(child, buyCall, child.waitFor('entry-observation-link-written', count), `link ${count}`);
    const url = await readLink(child, masterFd, readerState);
    const match = EXACT_LINK_RE.exec(url);
    assert.ok(match, `expected valid approval URL for link ${count}`);
    assert.ok(!seenUrls.includes(url), `link ${count} must be fresh`);
    seenUrls.push(url);
    seenTokens.push(match[1]);
    const pageResponse = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(PAGE_LIMIT_MS) });
    assert.equal(pageResponse.status, 200);
    const html = await pageResponse.text();
    pageHtmls.push(html);
    return url;
  };

  // Page 1: Approval 1; Page 2: CREATE order record; Page 3: payment step; Page 4: exact payment pass.
  const url1 = await waitForLink(1);
  assert.equal(await postDecision(url1, 'approve'), 200);
  if (leg === 'pay') {
    const url2 = await waitForLink(2);
    assert.equal(await postDecision(url2, 'approve'), 200);
    const url3 = await waitForLink(3);
    afterStartPermitEntries = (await child.snapshot()).permitEntries;
    assert.equal(await postDecision(url3, 'approve'), 200);
    const url4 = await waitForLink(4);
    assert.equal(await postDecision(url4, 'approve'), 200);
  }

  await duringBuy(child, buyCall, barrierReached.promise, leg === 'pay' ? 'payment confirmTx hold' : 'seller context hold');

  const barrierSnap = await child.snapshot();
  const barrierCounts = {
    permitEntries: barrierSnap.permitEntries,
    afterStartPermitEntries,
    confirms: doubles.state.confirms,
    broadcasts: doubles.state.broadcasts,
    sellerRequests: seller.requests.length,
    committedCount,
  };
  const opsAtBarrier = readOperationState(keystoreRealPath);
  const savedLimitOs = leg === 'pay' && opsAtBarrier[0]?.state ? paymentFeeCeilingOs(opsAtBarrier[0], PAID_WRITE_FEE_CEILING_OS) : null;
  const savedLimitDem = savedLimitOs ? osToDem(BigInt(savedLimitOs)) : null;
  const escapedLimit = savedLimitDem ? savedLimitDem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : null;
  const writeLimitShows18 = leg === 'pay' ? [pageHtmls[2], pageHtmls[3]].map(html => /Fee limit for this write[\s\S]{0,160}\b18(?:\.0+)?\s*DEM\b/i.test(html)) : [];
  const pageMatchesSavedLimit = leg === 'pay' && escapedLimit
    ? [pageHtmls[2], pageHtmls[3]].map(html => new RegExp(`Fee limit for this write[\\s\\S]{0,160}${escapedLimit}`).test(html))
    : [];
  const recordsAtBarrier = readSavedRecords(keystoreRealPath);
  const reservationsAtBarrier = readBudgetReservations(keystoreRealPath);
  const walletRecordsAtBarrier = readWalletJournalRecords(keystoreRealPath);

  if (stopEvent === 'endInput') child.endInput();
  else if (stopEvent === 'closeTransport') child.closeTransport();
  else child.signal(stopEvent);
  const heldSnap = await child.waitFor('factory-close-start');
  const whileHeld = {
    factoryCloseCalls: heldSnap.factories[0]?.closeCalls ?? 0,
    factoryCloseState: heldSnap.factories[0]?.closeState ?? null,
    transportCloseCalls: heldSnap.transports[0]?.closeCalls ?? 0,
    closeIsFactoryClose: heldSnap.wiring[0]?.closeIsFactoryClose ?? null,
  };
  if (notifyWhileHeld) await child.notifyClose();

  barrierRelease.resolve();
  let doneSnap = null;
  if (notifyWhileHeld) {
    doneSnap = await child.waitFor('done');
    child.endInput();
  }
  const end = await child.end();
  await buyCall;
  assert.deepEqual(sellerErrors, []);
  const finalSnap = doneSnap ?? end.snapshot;

  const linkStatusesAfterClose = await Promise.all(seenUrls.map(url => postDecision(url, 'approve')));
  const recordsAfter = readSavedRecords(keystoreRealPath);
  const reservationsAfter = readBudgetReservations(keystoreRealPath);
  const walletRecordsAfter = readWalletJournalRecords(keystoreRealPath);
  const keystoreDir = realpathSync(join(keystoreRealPath, '..'));
  const locksAfter = [
    ...readdirSync(keystoreDir).filter(name => name.endsWith('.purchase-lock')),
    ...readdirSync(stateDirPath).filter(name => name.endsWith('.purchase-lock')),
  ];

  const [purchase] = recordsAtBarrier.store.operations;
  const { createColdStatus } = await import('../../src/cold-status.mjs');
  const status = await createColdStatus({ keystorePath: keystoreRealPath, chainRpcUrl: 'https://rpc.invalid/' }, () => null)(purchase.id);
  const result = {
    walletLocks: [barrierSnap.walletLocks, finalSnap.walletLocks],
    historyKept: recordsAtBarrier.store.events.length > 0
      && JSON.stringify(recordsAfter.store.events.slice(0, recordsAtBarrier.store.events.length)) === JSON.stringify(recordsAtBarrier.store.events),
    samePurchase: status.purchaseId === purchase.id && reservationsAfter.every(row => row.purchaseId === purchase.id),
    paymentState: leg === 'pay' ? [status.outcome.class, recordsAfter.journal.entries[purchase.id].payment, recordsAfter.journal.approvals[purchase.id][2].closed] : null,
    leg,
    stopEvent,
    notifyWhileHeld,
    linksCount: seenUrls.length,
    linkStatusesAfterClose,
    savedLimitOs,
    savedLimitDem,
    installedCeilingOs: PAID_WRITE_FEE_CEILING_OS,
    writeLimitShows18,
    pageMatchesSavedLimit,
    barrierFactories: barrierSnap.factories,
    barrierCounts,
    whileHeld,
    afterCounts: {
      permitEntries: end.snapshot.permitEntries,
      confirms: doubles.state.confirms,
      broadcasts: doubles.state.broadcasts,
      sellerRequests: seller.requests.length,
      committedCount,
    },
    sellerRequestsList: seller.requests,
    blocksCount: doubles.state.blocks.length,
    blockTxTypes: doubles.state.blocks.map(b => b.signed?.content?.type ?? null),
    locksAfter,
    reservationsAtBarrier,
    reservationsAfter,
    opCountBefore: recordsAtBarrier.store?.operations?.length ?? 0,
    opCountAfter: recordsAfter.store?.operations?.length ?? 0,
    eventsBefore: recordsAtBarrier.store?.events?.length ?? 0,
    eventsAfter: recordsAfter.store?.events?.length ?? 0,
    walletJournalBefore: recordsAtBarrier.walletJournal,
    walletJournalAfter: recordsAfter.walletJournal,
    walletRecordKeysBefore: walletRecordsAtBarrier.map(row => row.key),
    walletRecordKeysAfter: walletRecordsAfter.map(row => row.key),
    walletRemovedKeys: walletRecordsAtBarrier.filter(before => !walletRecordsAfter.some(after => after.key === before.key)).map(row => row.key),
    walletChangedKeys: walletRecordsAtBarrier.filter(before => walletRecordsAfter.some(after => after.key === before.key && after.digest !== before.digest)).map(row => row.key),
    journalBeforeKeys: Object.keys(recordsAtBarrier.journal?.useIntents ?? {}).length,
    journalAfterKeys: Object.keys(recordsAfter.journal?.useIntents ?? {}).length,
    unexpected: doubles.unexpected,
    foreignRequests: end.snapshot.foreignRequests,
    factories: finalSnap.factories,
    wiring: finalSnap.wiring,
    transports: finalSnap.transports,
    events: ordered(finalSnap.events),
    code: end.code,
    signal: end.signal,
    stderr: end.stderr,
  };
  for (const token of seenTokens) {
    assert.ok(!end.stderr.includes(token), 'stderr must not contain approval link token');
    assert.ok(!JSON.stringify(result).includes(token), 'result must not contain approval link token');
  }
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
    else if (leg.kind === 'pay-stop') result = await runPurchaseLeg(scope, { leg: 'pay' });
    else if (leg.kind === 'seller-stop') result = await runPurchaseLeg(scope, { leg: 'seller' });
    else if (leg.kind === 'purchase-stop') result = await runPurchaseLeg(scope, { leg: leg.leg, stopEvent: leg.stopEvent, notifyWhileHeld: leg.notifyWhileHeld });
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
    { env: { PATH: process.env.PATH, TMPDIR: tmpdir() }, timeout: LEG_LIMIT_MS + 90_000, maxBuffer: 4 * 1024 * 1024 },
  );
  assert.equal(stderr, '');
  return JSON.parse(stdout);
}

function assertStepClosed(r) {
  const [before, after] = r.walletLocks;
  assert.ok(Array.isArray(before) && before.at(-1) === false, 'the active wallet is unlocked at the barrier');
  assert.deepEqual(after, before.map(() => true), 'the same step wallets are locked at completion');
  assert.equal(r.factories[0].closeCalls, 1);
  assert.equal(r.historyKept, true, 'the original events are kept in order');
  assert.equal(r.samePurchase, true);
  assert.deepEqual(r.reservationsAfter, r.reservationsAtBarrier);
  if (r.leg === 'pay') assert.deepEqual(r.paymentState, ['unknown', 'issued', false]);
}

function assertDrainedPurchase(r, { leg, stopEvent = 'SIGTERM', notifyWhileHeld = false }) {
  assert.deepEqual([r.code, r.signal], [0, null], r.stderr);
  assert.equal(r.barrierFactories.length, 1);
  assertStepClosed(r);
  assert.ok(r.barrierFactories[0].getCalls >= 1);
  assert.equal(r.barrierFactories[0].built, true);
  assert.equal(r.whileHeld.factoryCloseCalls, 1);
  assert.equal(r.whileHeld.factoryCloseState, 'pending');
  assert.equal(r.whileHeld.closeIsFactoryClose, true);
  if (stopEvent !== 'closeTransport') assert.equal(r.whileHeld.transportCloseCalls, 0);
  if (notifyWhileHeld) {
    assert.deepEqual(r.events, ['factory-close-start', 'factory-close-settled', 'done']);
    assert.equal(r.transports[0].closeCalls, 0);
  } else if (stopEvent === 'closeTransport') {
    assert.ok(r.events.includes('transport-close-start'));
    assert.ok(r.events.includes('transport-close-settled'));
    assert.ok(r.events.includes('factory-close-settled'));
    assert.ok(r.events.indexOf('factory-close-settled') < r.events.indexOf('done'), r.events.join());
    assert.equal(r.transports[0].closeCalls, 1);
  } else {
    assert.deepEqual(r.events, ORDER);
    assert.equal(r.transports[0].closeCalls, 1);
  }
  assert.deepEqual(r.wiring.map(({ closeCalls, closeIsFactoryClose, doneCalls }) => [closeCalls, closeIsFactoryClose, doneCalls]), [[1, true, 1]]);
  assert.equal(r.transports[0].mcpCloseCallbackCalls, 1);
  assert.deepEqual(r.afterCounts, {
    permitEntries: r.barrierCounts.permitEntries,
    confirms: r.barrierCounts.confirms,
    broadcasts: r.barrierCounts.broadcasts,
    sellerRequests: r.barrierCounts.sellerRequests,
    committedCount: r.barrierCounts.committedCount,
  }, 'no further permit, confirm, broadcast, seller command or effect after the barrier');
  assert.deepEqual(r.locksAfter, [], 'wallet lock is released on shutdown');
  assert.ok(r.linkStatusesAfterClose.every(status => status === 0), 'every approval page link is closed after shutdown');
  assert.equal(r.opCountAfter, r.opCountBefore);
  assert.ok(r.opCountAfter >= 1 && r.eventsAfter >= r.eventsBefore, 'purchase history is kept');
  assert.equal(r.reservationsAfter.length, 2, 'both reservations exist');
  assert.deepEqual(r.reservationsAfter.map(row => [row.stage, row.released, row.remaining]), r.reservationsAtBarrier.map(row => [row.stage, row.released, row.remaining]));
  assert.ok(r.reservationsAfter.every(row => row.released === false), 'no reservation is released');
  assert.deepEqual(r.walletRemovedKeys, [], 'no wallet journal record is removed after shutdown');
  if (leg === 'pay') {
    assert.equal(r.linksCount, 4);
    assert.deepEqual(
      [r.barrierCounts.permitEntries - r.barrierCounts.afterStartPermitEntries, r.barrierCounts.confirms, r.barrierCounts.broadcasts],
      [1, 2, 1],
    );
    assert.deepEqual(r.blockTxTypes, ['storageProgram'], 'payment bytes are never included on the node');
    assert.ok(r.savedLimitOs && BigInt(r.savedLimitOs) > 0n && BigInt(r.savedLimitOs) < BigInt(r.installedCeilingOs), 'payment limit comes from saved purchase below 18 DEM');
    assert.deepEqual(r.writeLimitShows18, [false, false], 'payment write fee limit is not flat 18 DEM');
    assert.deepEqual(r.pageMatchesSavedLimit, [true, true], 'payment pages show the saved payment fee ceiling');
    const paymentRow = r.reservationsAfter.find(row => row.stage === 'payment');
    assert.deepEqual([paymentRow.released, paymentRow.remaining], [false, paymentRow.parts], 'payment reservation stays fully held');
    const removedOrCleared = r.walletChangedKeys.filter(key => /hold|intent|debit|reservation/i.test(key));
    assert.deepEqual(removedOrCleared, [], `hold/intent records unchanged: ${JSON.stringify(r.walletChangedKeys)}`);
  } else {
    assert.equal(r.linksCount, 1);
    assert.ok(r.sellerRequestsList.includes('/dacs/v1/agreements/context'), 'seller context request reached and counted');
    assert.deepEqual(
      [r.barrierCounts.permitEntries, r.barrierCounts.confirms, r.barrierCounts.broadcasts, r.barrierCounts.committedCount],
      [0, 0, 0, 0],
    );
  }
  assert.deepEqual([r.unexpected, r.foreignRequests], [[], 0]);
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
        assert.equal(r.beforeCounts.operations, 1);
        assert.ok(r.beforeCounts.events > 0);
        assert.deepEqual([r.permits, r.walletLocks], [0, []]);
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

    test('shutdown drains the active purchase before transport close', async t => {
      await t.test('payment leg', async () => {
        const r = await runInPty({ kind: 'pay-stop' });
        assertStepClosed(r);
        assert.deepEqual([r.code, r.signal], [0, null], r.stderr);
        assert.equal(r.linksCount, 4);
        assert.deepEqual(r.linkStatusesAfterClose, [0, 0, 0, 0], 'every approval page link is closed after shutdown');
        assert.equal(r.barrierFactories.length, 1);
        assert.ok(r.barrierFactories[0].getCalls >= 1);
        assert.equal(r.barrierFactories[0].built, true);
        assert.deepEqual(
          [r.barrierCounts.permitEntries - r.barrierCounts.afterStartPermitEntries, r.barrierCounts.confirms, r.barrierCounts.broadcasts],
          [1, 2, 1],
          'one payment permit, one payment confirmTx held, and no payment broadcast at the barrier',
        );
        assert.deepEqual(r.whileHeld, {
          factoryCloseCalls: 1,
          factoryCloseState: 'pending',
          transportCloseCalls: 0,
          closeIsFactoryClose: true,
        });
        assert.deepEqual(r.afterCounts, {
          permitEntries: r.barrierCounts.permitEntries,
          confirms: r.barrierCounts.confirms,
          broadcasts: r.barrierCounts.broadcasts,
          sellerRequests: r.barrierCounts.sellerRequests,
          committedCount: r.barrierCounts.committedCount,
        }, 'no further permit, confirm, broadcast, seller command or effect after the barrier');
        assert.deepEqual(r.blockTxTypes, ['storageProgram'], 'payment bytes are never included on the node');
        assert.deepEqual(r.locksAfter, [], 'wallet lock is released on shutdown');
        assert.deepEqual(r.events, ORDER);
        assert.deepEqual(r.wiring.map(({ closeCalls, closeIsFactoryClose, doneCalls }) => [closeCalls, closeIsFactoryClose, doneCalls]), [[1, true, 1]]);
        assert.equal(r.transports[0].closeCalls, 1);
        assert.equal(r.transports[0].mcpCloseCallbackCalls, 1);
        assert.equal(r.opCountAfter, r.opCountBefore);
        assert.ok(r.opCountAfter >= 1 && r.eventsAfter >= r.eventsBefore, 'purchase history is kept');
        assert.ok(r.savedLimitOs && BigInt(r.savedLimitOs) > 0n && BigInt(r.savedLimitOs) < BigInt(r.installedCeilingOs), 'payment limit comes from saved purchase below 18 DEM');
        assert.deepEqual(r.writeLimitShows18, [false, false], 'payment write fee limit is not flat 18 DEM');
        assert.deepEqual(r.pageMatchesSavedLimit, [true, true], 'payment pages show the saved payment fee ceiling');
        assert.ok(r.reservationsAfter.some(row => row.stage === 'payment'), 'payment reservation exists');
        assert.equal(r.reservationsAfter.length, 2, 'both reservations exist');
        assert.deepEqual(r.reservationsAfter.map(row => [row.stage, row.released, row.remaining]), r.reservationsAtBarrier.map(row => [row.stage, row.released, row.remaining]));
        const paymentRow = r.reservationsAfter.find(row => row.stage === 'payment');
        assert.deepEqual([paymentRow.released, paymentRow.remaining], [false, paymentRow.parts], 'payment reservation stays fully held');
        assert.ok(r.walletRecordKeysAfter.length >= r.walletRecordKeysBefore.length && r.walletRecordKeysBefore.length > 0, 'wallet journal records are kept');
        assert.deepEqual(r.walletRemovedKeys, [], 'no wallet journal record is removed after shutdown');
        const removedOrCleared = r.walletChangedKeys.filter(key => /hold|intent|debit|reservation/i.test(key));
        assert.deepEqual(removedOrCleared, [], `hold/intent records unchanged: ${JSON.stringify(r.walletChangedKeys)}`);
        assert.deepEqual([r.unexpected, r.foreignRequests], [[], 0]);
      });

      await t.test('seller leg', async () => {
        const r = await runInPty({ kind: 'seller-stop' });
        assertStepClosed(r);
        assert.deepEqual([r.code, r.signal], [0, null], r.stderr);
        assert.equal(r.linksCount, 1);
        assert.deepEqual(r.linkStatusesAfterClose, [0], 'every approval page link is closed after shutdown');
        assert.equal(r.barrierFactories.length, 1);
        assert.ok(r.barrierFactories[0].getCalls >= 1);
        assert.equal(r.barrierFactories[0].built, true);
        assert.ok(r.sellerRequestsList.includes('/dacs/v1/agreements/context'), 'seller context request reached and counted');
        assert.deepEqual(
          [r.barrierCounts.permitEntries, r.barrierCounts.confirms, r.barrierCounts.broadcasts, r.barrierCounts.committedCount],
          [0, 0, 0, 0],
          'no permit, confirm, broadcast, or commitment on the seller leg',
        );
        assert.deepEqual(r.whileHeld, {
          factoryCloseCalls: 1,
          factoryCloseState: 'pending',
          transportCloseCalls: 0,
          closeIsFactoryClose: true,
        });
        assert.deepEqual(r.afterCounts, {
          permitEntries: 0,
          confirms: 0,
          broadcasts: 0,
          sellerRequests: r.barrierCounts.sellerRequests,
          committedCount: 0,
        }, 'no further permit, confirm, broadcast, seller command or effect after the barrier');
        assert.deepEqual(r.locksAfter, [], 'wallet lock is released on shutdown');
        assert.deepEqual(r.events, ORDER);
        assert.deepEqual(r.wiring.map(({ closeCalls, closeIsFactoryClose, doneCalls }) => [closeCalls, closeIsFactoryClose, doneCalls]), [[1, true, 1]]);
        assert.equal(r.transports[0].closeCalls, 1);
        assert.equal(r.transports[0].mcpCloseCallbackCalls, 1);
        assert.equal(r.opCountAfter, r.opCountBefore);
        assert.ok(r.opCountAfter >= 1 && r.eventsAfter >= r.eventsBefore, 'purchase history is kept');
        assert.equal(r.reservationsAfter.length, 2, 'both reservations exist');
        assert.deepEqual(r.reservationsAfter.map(row => [row.stage, row.released, row.remaining]), r.reservationsAtBarrier.map(row => [row.stage, row.released, row.remaining]));
        assert.ok(r.reservationsAfter.every(row => row.released === false), 'no reservation is released');
        assert.deepEqual(r.walletRemovedKeys, [], 'no wallet journal record is removed after shutdown');
        assert.deepEqual([r.unexpected, r.foreignRequests], [[], 0]);
      });
    });

    test('a close notification shares the pending shutdown', async t => {
      for (const leg of ['pay', 'seller']) await t.test(`${leg} leg`, async () => {
        const r = await runInPty({ kind: 'purchase-stop', leg, stopEvent: 'SIGTERM', notifyWhileHeld: true });
        assertDrainedPurchase(r, { leg, stopEvent: 'SIGTERM', notifyWhileHeld: true });
      });
    });

    test('the active wallet locks without late effects', async t => {
      for (const leg of ['pay', 'seller']) {
        for (const stopEvent of ['endInput', 'closeTransport', 'SIGINT', 'SIGTERM']) {
          await t.test(`${leg} leg on ${stopEvent}`, async () => {
            const r = await runInPty({ kind: 'purchase-stop', leg, stopEvent, notifyWhileHeld: false });
            assertDrainedPurchase(r, { leg, stopEvent });
          });
        }
      }
    });
  }
}
