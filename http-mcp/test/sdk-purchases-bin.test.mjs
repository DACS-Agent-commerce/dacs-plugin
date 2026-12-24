// The installed server bin with DACS_SDK_PURCHASES=on over a scripted TP-1 node on real HTTPS (test/helpers/enabled-https-node.mjs).
// Each child sees only its own environment: no injected fetch, node object or module, except where a row loads the
// client-call counting hook or lifts the purchase hold with --import. These rows prove startup, refusals and routing, never a purchase.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { openDatabase } from '../src/store/database.mjs';
import { createAccountService } from '../src/accounts.mjs';
import { createOperationStore } from '../src/operations.mjs';
import { startDirectoryFixture } from './fixtures/directory-server.mjs';
import { linkedUser, tool } from './helpers/flows.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { postJson, seedHandoffPurchase } from './helpers/switch-on-world.mjs';
import { enabledBinEnv, spawnBin, startEnabledHttpsNode } from './helpers/enabled-https-node.mjs';
import { START_ROUTES } from './helpers/start-routes.mjs';
import { registrationArgs } from './helpers/count-client-calls.mjs';

const BIN = fileURLToPath(new URL('../bin/dacs-chatgpt-plugin.mjs', import.meta.url));
// Node arguments that lift the purchase hold in the child, for the rows on what lies behind it.
const HOLD_LIFTED = ['--import', fileURLToPath(new URL('./helpers/lift-purchase-hold.mjs', import.meta.url))];
const DATABASE_FILE = 'dacs-chatgpt.sqlite';
const LISTENING = '"event":"listening"';
const BINDING_REFUSED = '"event":"tp1_startup_binding_refused"';
const BOUND = { switch: 'on', evidence: 'unavailable', binding: { state: 'bound', recordId: TP1_APPROVED_IDENTITY_RECORD.recordId } };
// Portal routes that read the purchase before any action; with a refused startup binding they answer its bare code.
const PASSIVE_FIRST_ROUTES = ['protocol/recheck', ...START_ROUTES];
const CREATE_ROUTES = (token) => ({ challenge: { start: 's', token }, claim: { challengeId: 'c', feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, signature: 's', token }, pass: { hash: 'h', history: [], start: 's', token } });
const INTENT_ROUTES = { DACS_INTENT_APPROVAL: 'on', DACS_PORTAL_AUTO_ADVANCE: 'off' };

function scratchDir(t, prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** A scripted HTTPS node in `mode` and an empty data directory, both removed after the test. */
async function world(t, mode = 'answer') {
  const directory = scratchDir(t, 'sdk-bin-');
  const node = await startEnabledHttpsNode({ mode, directory });
  t.after(() => node.close());
  const dataDir = join(directory, 'data');
  mkdirSync(dataDir);
  return { node, dataDir };
}

/** Spawns the enabled bin over `node`; stopped with SIGTERM after the test. */
async function spawnEnabled(t, { node, dataDir, settings = {}, execArgv = [] }) {
  const port = await freePort();
  const run = spawnBin({ binPath: BIN, env: enabledBinEnv({ node, dataDir, port, settings }), execArgv });
  t.after(async () => {
    if (run.child.exitCode === null && run.child.signalCode === null) run.child.kill('SIGTERM');
    await run.closed;
  });
  const origin = `http://127.0.0.1:${port}`;
  return { ...run, origin, mcpUrl: `${origin}/mcp`, dataDir, stop: async () => { run.child.kill('SIGTERM'); return (await run.closed)[0]; } };
}

/** Spawns the enabled bin and waits for it to listen. */
async function startEnabled(t, options) {
  const bin = await spawnEnabled(t, options);
  assert.equal(await bin.listening, true, bin.lines.join('\n'));
  return bin;
}

// An empty directory lets the admitted client run its Listing checks.
async function startWithDirectory(t, node, dataDir, settings = {}, execArgv = []) {
  const directory = await startDirectoryFixture();
  t.after(() => directory.close());
  return startEnabled(t, { node, dataDir, execArgv, settings: { ...settings, DACS_DIRECTORY_ORIGIN: directory.url } });
}

/** Resolves 'node read' at the node's first request, or 'bin exited' if the bin exits first. */
const firstOf = (node, bin) => Promise.race([node.requested.then(() => 'node read'), bin.closed.then(() => 'bin exited')]);

const health = async (bin) => (await (await fetch(`${bin.origin}/health`)).json()).sdkPurchases;

/** A second connection to the child's database, with the stores the child built over it. Closed after the test. */
function childStore(t, bin) {
  const db = openDatabase(join(bin.dataDir, DATABASE_FILE));
  t.after(() => db.close());
  const handoffSecret = db.prepare("SELECT value FROM secrets WHERE name = 'handoff-hmac-key'").get().value;
  const accounts = createAccountService({ db, builtinIssuer: `${bin.origin}/oauth` });
  const ops = createOperationStore({ db, handoffSecret });
  /** Saves a held purchase of `user`'s wallet as the child would have; returns its `{ id, token }`. */
  const seed = (user, options = {}) => seedHandoffPurchase({ app: { db, services: { ops } } },
    { accountId: accounts.walletOwner(user.wallet.address), wallet: user.wallet.address, ...options });
  return { db, seed };
}

const prepare = (bin, user, idempotencyKey) => tool(bin, user, 'prepare_purchase', { listingId: 'fixture-report', version: 1, seller: user.wallet.claim, idempotencyKey, protocol: 'dacs-sr2-wallet-agreement' });

test('the enabled testnet bin listens only after the pinned SDK inputs and startup binding settle', async (t) => {
  const { node, dataDir } = await world(t, 'gated');
  const bin = await spawnEnabled(t, { node, dataDir });
  assert.equal(await firstOf(node, bin), 'node read', bin.lines.join('\n'));
  await assert.rejects(fetch(`${bin.origin}/health`), 'no listener while the startup binding is open');
  assert.equal(bin.lines.some((line) => line.includes(LISTENING)), false);
  node.release();
  assert.equal(await bin.listening, true);
  assert.deepEqual(await health(bin), BOUND);
  assert.deepEqual(node.unexpected, [], 'only block reads');
  assert.ok(node.requests.length > 0);
  assert.equal(await bin.stop(), 0);
});

test('an enabled bin killed during its startup binding starts again on the same data directory and binds once', async (t) => {
  const { node: stalled, dataDir } = await world(t, 'gated');
  const killed = await spawnEnabled(t, { node: stalled, dataDir });
  assert.equal(await firstOf(stalled, killed), 'node read', killed.lines.join('\n'));
  killed.child.kill('SIGKILL');
  assert.deepEqual(await killed.closed, [null, 'SIGKILL']);
  const node = await startEnabledHttpsNode({ directory: scratchDir(t, 'sdk-bin-restart-') });
  t.after(() => node.close());
  const bin = await startEnabled(t, { node, dataDir });
  assert.deepEqual(await health(bin), BOUND);
  assert.deepEqual([...stalled.unexpected, ...node.unexpected], [], 'only block reads, before and after the restart');
  assert.equal(bin.lines.filter((line) => line.includes(BINDING_REFUSED)).length, 0);
  assert.equal(await bin.stop(), 0);
});

test('the enabled bin hands the recorder namespace it imported to the app by reference', async (t) => {
  const { node, dataDir } = await world(t);
  const handoffLog = join(scratchDir(t, 'sdk-bin-handoff-'), 'handoff.jsonl');
  const bin = await startEnabled(t, { node, dataDir, execArgv: registrationArgs({ handoffLog }) });
  assert.deepEqual(await health(bin), BOUND);
  assert.equal(await bin.stop(), 0);
  const lines = readFileSync(handoffLog, 'utf8').trim().split('\n');
  assert.deepEqual(lines.map((line) => JSON.parse(line)), [{ watched: true, sameNamespace: true, factoryIsFunction: true }]);
});

test('pre-app enabled bin failures exit with their own code and no listening socket', async (t) => {
  const rows = [
    ['a malformed authority', { DACS_TP1_TRANSPORT_AUTHORITY: 'not a token!' }, 'startup error: tp1_local_binding_invalid'],
    ['no authority', { DACS_TP1_TRANSPORT_AUTHORITY: undefined }, 'startup error: tp1_local_binding_invalid'],
    ['no network with wallet writes off', { DACS_CHAIN_NETWORK: undefined, DACS_EMBEDDED_WALLET_WRITES: 'off' },
      'configuration error: sdk_purchases_network_invalid: DACS_SDK_PURCHASES=on needs DACS_CHAIN_NETWORK=demos-testnet'],
    // Regression coverage of the order: the held testnet wallet profile refuses an unset network first.
    ['no network with the held testnet wallet', { DACS_CHAIN_NETWORK: undefined },
      'configuration error: DACS_EMBEDDED_WALLET_WRITES=testnet-held requires an explicit DACS_CHAIN_NETWORK label ([a-z0-9._-], at most 64)'],
  ];
  for (const [label, settings, line] of rows) {
    const { node, dataDir } = await world(t);
    const bin = await spawnEnabled(t, { node, dataDir, settings });
    const [status] = await bin.closed;
    assert.equal(status, 2, `${label}: ${bin.lines.join('\n')}`);
    assert.equal(bin.lines.at(-1), line, label);
    assert.equal(bin.lines.some((entry) => entry.includes(LISTENING)), false, label);
    assert.deepEqual(readdirSync(dataDir), [], `${label}: no database file`);
    assert.deepEqual(node.requests, [], `${label}: no node request`);
  }

  // A startup binding that settles as a refusal keeps the bin up, latched on its own code, after one attempt.
  const settled = [['a silent node', 'silent', null, 'tp1_authority_timeout'], ['an unreachable node', 'unreachable', null, 'tp1_authority_failed'],
    ['an unreadable enrollment file', 'answer', 'participant-enrollment.json', 'tp1_enrollment_unreadable']];
  for (const [label, mode, enrollmentDirectory, code] of settled) {
    const { node, dataDir } = await world(t, mode);
    if (enrollmentDirectory) mkdirSync(join(dataDir, enrollmentDirectory));
    const bin = await startEnabled(t, { node, dataDir });
    assert.deepEqual((await health(bin)).binding, { state: 'refused', code }, label);
    const readsAtStartup = node.requests.length;
    assert.equal(readsAtStartup > 0, enrollmentDirectory === null, `${label}: the startup reads reached the node only when the binding ran`);
    const user = await linkedUser(bin);
    const { db } = childStore(t, bin);
    const rows = databaseRows(db);
    assert.equal((await prepare(bin, user, `settled-${mode}`)).error, code, `${label}: a purchase action answers the bare code`);
    assert.equal(databaseRows(db), rows, `${label}: nothing written`);
    assert.equal(node.requests.length, readsAtStartup, `${label}: no node read after the refusal`);
    assert.deepEqual(node.unexpected, [], label);
    assert.equal(bin.lines.filter((line) => line.includes(BINDING_REFUSED)).length, 1, `${label}: one binding attempt`);
  }
});

test('the enabled bin refuses an unusable installed fee ceiling before the database opens and names the required fee ceiling', async (t) => {
  for (const rootCeiling of ['0', '18 DEM']) {
    const { node, dataDir } = await world(t);
    const bin = await spawnEnabled(t, { node, dataDir, execArgv: registrationArgs({ rootCeiling }) });
    const [status] = await bin.closed;
    assert.equal(status, 2, bin.lines.join('\n'));
    assert.equal(bin.lines.at(-1), 'configuration error: sdk_part_missing: fee ceiling PAID_WRITE_FEE_CEILING_OS');
    assert.equal(bin.lines.some((line) => line.includes(LISTENING)), false);
    assert.deepEqual(readdirSync(dataDir), [], 'no database file');
    assert.deepEqual(node.requests, [], 'no node request');
  }
});

test('a real KILL file stops CREATE delivery while the bin remains live', async (t) => {
  const { node, dataDir } = await world(t);
  writeFileSync(join(dataDir, 'KILL'), '');
  const bin = await startWithDirectory(t, node, dataDir, INTENT_ROUTES, HOLD_LIFTED);
  const user = await linkedUser(bin);
  const store = childStore(t, bin);
  const purchase = store.seed(user, { key: 'kill' });
  const others = () => JSON.parse(databaseRows(store.db)).filter(([name]) => name !== 'stop_suspensions'), rows = others();
  const readsBefore = node.requests.length;
  for (const [route, body] of Object.entries(CREATE_ROUTES(purchase.token))) {
    const answer = await postJson(bin, `/portal/api/purchase/${purchase.id}/agreement-create/${route}`, body);
    assert.deepEqual([answer.status, answer.body.error], [409, 'writes_stopped'], route);
  }
  assert.equal(node.requests.length, readsBefore, 'the stopped routes read nothing');
  assert.equal((await prepare(bin, user, 'enabled-kill-1')).error, 'writes_stopped');
  // Opening the buyer's session reads the chain five times: its binding, its source, its admission, its token and its
  // evidence source. The client then checks the stop before its own binding read.
  assert.deepEqual(node.requests.slice(readsBefore), Array(5).fill('getBlockByNumber'));
  assert.deepEqual(node.unexpected, [], 'no write reached the node');
  assert.deepEqual(others(), rows, 'no purchase or journal row');
  assert.deepEqual(store.db.prepare('SELECT operation_id FROM stop_suspensions ORDER BY operation_id').all().map((row) => row.operation_id), ['*', purchase.id], 'the stopped purchase is saved as paused');
  assert.equal((await fetch(`${bin.origin}/health`)).status, 200);
});

test('the enabled bin preserves each settled startup refusal on every effect entry', async (t) => {
  const { node, dataDir } = await world(t, 'unreachable');
  const bin = await startEnabled(t, { node, dataDir, settings: INTENT_ROUTES });
  const user = await linkedUser(bin);
  const store = childStore(t, bin);
  const purchase = store.seed(user, { key: 'refused' });
  const rows = databaseRows(store.db);
  const readsAtStartup = node.requests.length;
  const body = { address: user.wallet.address, intent: 'intent', signature: 'signature', agreementSignature: 'signature', anchorSignature: 'signature', token: purchase.token };
  for (const route of PASSIVE_FIRST_ROUTES) {
    const answer = await postJson(bin, `/portal/api/purchase/${purchase.id}/${route}`, body);
    assert.deepEqual([answer.status, answer.body.error], [409, 'tp1_authority_failed'], route);
  }
  assert.equal((await prepare(bin, user, 'refused-1')).error, 'tp1_authority_failed', 'prepare_purchase');
  assert.equal(node.requests.length, readsAtStartup, 'no node request after startup');
  assert.equal(databaseRows(store.db), rows, 'no seller, action or journal write');
});

test('the enabled bin holds the purchase path after session authority and expiry, before any node read', async (t) => {
  const { node, dataDir } = await world(t);
  const bin = await startEnabled(t, { node, dataDir });
  const [a, b] = [await linkedUser(bin), await linkedUser(bin)];
  const store = childStore(t, bin);
  const own = store.seed(a, { key: 'own' });
  const reads = node.requests.length;
  const handoff = await postJson(bin, `/portal/api/purchase/${own.id}/handoff`, { token: own.token });
  assert.deepEqual([handoff.status, handoff.body.error, handoff.body.cause], [409, 'purchase_path_held', undefined], 'A\'s own purchase');
  assert.equal(node.requests.length, reads, 'the held call read nothing');
  assert.equal((await tool(bin, b, 'cancel_wallet_handoff', { operationId: own.id })).error, 'not_found', 'B cannot name A\'s purchase');
  assert.equal(node.requests.length, reads, 'B\'s refusal reads nothing');
  const expired = store.seed(a, { key: 'expired', handoffExpiresAt: new Date(Date.now() - 60_000).toISOString() });
  const late = await postJson(bin, `/portal/api/purchase/${expired.id}/handoff`, { token: expired.token });
  assert.deepEqual([late.status, late.body.error], [404, 'not_found'], 'an expired handoff');
  assert.equal(node.requests.length, reads, 'the expired handoff reads nothing');
  store.db.prepare('DELETE FROM wallets WHERE address = ?').run(a.wallet.address);
  const unlinked = await postJson(bin, `/portal/api/purchase/${own.id}/handoff`, { token: own.token });
  assert.deepEqual([unlinked.status, unlinked.body.error], [404, 'not_found'], 'A no longer owns the wallet');
  assert.deepEqual(node.unexpected, []);
});

test('the enabled bin reads the Listing before it prepares and refuses one that no directory lists', async (t) => {
  const { node, dataDir } = await world(t);
  const bin = await startWithDirectory(t, node, dataDir);
  assert.equal((await health(bin)).switch, 'on');
  const user = await linkedUser(bin);
  const { db } = childStore(t, bin);
  const rows = databaseRows(db), reads = node.requests.length;
  assert.equal((await prepare(bin, user, 'enabled-listing-1')).error, 'listing_not_transactable');
  // Five reads build the session; the client checks authority for the purchase and for its Listing check.
  assert.deepEqual(node.requests.slice(reads), Array(7).fill('getBlockByNumber'));
  assert.equal(databaseRows(db), rows);
  assert.deepEqual(node.unexpected, []);
});
