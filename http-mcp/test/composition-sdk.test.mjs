// The SDK purchases off composition. The app boots on the client's public entries; directory search, the account
// and the identity reads answer; listing verification and the purchase readers answer not_configured; and every
// purchase action refuses sdk_purchases_off with no seller request and no node submission.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TP1_APPROVED_IDENTITY_RECORD, TP1_REFUSED_CHAIN_IDENTITIES, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createPurchaseEvidenceRecorder } from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { renderedMessage } = await import('./helpers/model-report.mjs');
const { evidenceApp, claimEvidence, retirementNodeDouble } = await import('./helpers/create-evidence-world.mjs');
const { AGREEMENT_CREATE_JOURNAL_MAX_BYTES, AGREEMENT_CREATE_FINISH_HEADROOM_BYTES } = await import('../public/portal/agreement-create-limits.mjs');
const { startHarness } = await import('./helpers/harness.mjs');
const { linkedUser, seedSellerListing, tool, toolRaw } = await import('./helpers/flows.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { loadConfig } = await import('../src/config.mjs');
const { createApp } = await import('../src/app.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { composeSdkPurchasesOn, preflightSwitchOn } = await import('../src/sdk/switch-on.mjs');
const { FIXTURE_CHAIN, NODE_ORIGIN, accountOf, clientRefusal, postJson, prepareArgs, prepareRefused, routedFetch, seedHandoffPurchase, switchOnHarness, switchedOn, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { STORED_PAYMENT } = await import('./helpers/purchase-hold-world.mjs');
const { BINDING_PATH, RPC_PATH } = await import('./helpers/relay-world.mjs');

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PURCHASE_ID = 'pur_AAAAAAAAAAAAAAAA';
const PASSIVE_READER_MISSING = 'sdk_part_missing: P19';
// The portal routes of purchase actions that call the purchase service directly.
const PORTAL_ACTIONS = ['challenge', 'approve', 'handoff', 'native-payment/lane', 'agreement/identity', 'agreement/plan', 'agreement/sign',
  'completion/request', 'completion/countersign'];
// The seller wire paths the client's HTTPS seller client calls (dacs-client src/dacs/seller-http.mjs).
const SELLER_PATHS = ['/dacs/v1/agreements/proposals', '/dacs/v1/agreements/state', '/dacs/v1/commitments', '/dacs/v1/commitments/signature',
  '/dacs/v1/payments', '/dacs/v1/bundles/request', '/dacs/v1/bundles/countersignature', '/dacs/v1/bundles/buyer-copy'];
const SELLER_MODULE = /\/@kynesyslabs\/dacs-seller\/|\/seller-agent[^/]*\.m?js$|\/http-mcp\/src\/devnet-demo\//;

/** Boots the app as shipped (every switch off) on the chain and directory fixtures, recording the origin of each outbound request. */
async function offApp(t) {
  const origins = [];
  const fetchImpl = (input, init) => {
    origins.push(new URL(input instanceof Request ? input.url : String(input)).origin);
    return fetch(input, init);
  };
  const h = await startHarness({ fetchImpl });
  t.after(() => h.close());
  return { h, origins };
}

async function post(h, path, body, headers = {}) {
  const response = await fetch(`${h.origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: response.status, ...(await response.json()) };
}

test('with DACS_SDK_PURCHASES off the app boots, read-only tools answer, and every active purchase action refuses sdk_purchases_off with zero seller requests and zero node submissions', async (t) => {
  const { h, origins } = await offApp(t);
  assert.equal(h.config.sdkPurchases, 'off');
  seedSellerListing(h, createEphemeralWallet());
  const { results: [listing] } = await tool(h, null, 'search_agents', {});
  assert.equal(listing.verified, false);
  const user = await linkedUser(h);
  for (const [name, args] of [['get_profile', {}], ['get_account_status', {}], ['get_identities', {}]]) {
    const answer = await toolRaw(h, user, name, args);
    assert.ok(!answer.isError, `${name}: ${answer.content[0]?.text}`);
  }
  const verification = await tool(h, null, 'get_listing', { listingId: listing.listingId, version: listing.version, seller: listing.seller });
  assert.equal(verification.message, renderedMessage('listing verification is off while SDK purchases are off'));
  assert.deepEqual([verification.error, verification.details], ['not_configured', { reason: 'sdk_purchases_off' }]);

  const before = databaseRows(h.app.db);
  const prepared = await tool(h, user, 'prepare_purchase', { listingId: listing.listingId, version: listing.version, seller: listing.seller, idempotencyKey: 'off-composition-1', protocol: 'dacs-sr2-wallet-agreement' });
  assert.equal(prepared.error, 'sdk_purchases_off');
  assert.equal((await tool(h, user, 'cancel_wallet_handoff', { operationId: PURCHASE_ID })).error, 'sdk_purchases_off');
  const body = { token: 'handoff-token', address: user.wallet.address, challengeId: 'challenge', signature: 'signature', key: 'lane' };
  for (const action of PORTAL_ACTIONS) {
    const answer = await post(h, `/portal/api/purchase/${PURCHASE_ID}/${action}`, body, { origin: h.origin });
    assert.deepEqual([answer.status, answer.error], [409, 'sdk_purchases_off'], action);
  }
  assert.equal(databaseRows(h.app.db), before, 'a refused action writes nothing');
  assert.deepEqual([...new Set(origins)].filter((origin) => origin !== h.chain.url && origin !== h.directory.url), [], 'no request left for a seller');
  assert.equal(h.chain.txs.size, 0, 'no transaction reached the node');
});

test('as shipped, a saved and approved purchase gets neither its payment nor its Agreement CREATE: the server refuses each before a challenge to sign, an approval page with its terms, a relay call, a node submission or a write', async (t) => {
  const { h, origins } = await offApp(t);
  assert.deepEqual([h.config.sdkPurchases, h.config.embeddedWallet?.writes ?? 'off'], ['off', 'off']);
  const user = await linkedUser(h), address = user.wallet.address, headers = { origin: h.config.publicOrigin };
  for (const status of ['awaiting_approval', 'approved', 'payment_handoff']) {
    const { id, token } = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: address, key: status, status, state: { payment: STORED_PAYMENT } });
    const before = databaseRows(h.app.db), sent = origins.length;
    const refused = async (path, body, expected) => {
      const answer = await postJson(h, path, body, headers);
      assert.deepEqual([answer.status, answer.body.error], expected, `${status}: ${path}`);
      assert.doesNotMatch(JSON.stringify(answer.body), /stored-unsigned-payment|challengeId|"payload"|"terms"/, `${status}: ${path} hands out nothing to sign or send`);
    };
    const purchase = `/portal/api/purchase/${id}`;
    // The approval page asks for its content here.
    await refused(`${purchase}/view`, { token }, [503, 'not_configured']);
    for (const step of ['challenge', 'approve', 'handoff', 'native-payment/lane']) {
      await refused(`${purchase}/${step}`, { token, address, challengeId: 'challenge', signature: 'signature', key: 'lane' }, [409, 'sdk_purchases_off']);
    }
    for (const [step, body] of Object.entries({ challenge: { start: 's', token }, claim: { challengeId: 'c', feeCeilingOs: '1', signature: 's', token }, pass: { hash: 'h', history: [], start: 's', token } })) {
      await refused(`${purchase}/agreement-create/${step}`, body, [404, 'not_found']);
    }
    await refused(`${purchase}/agreement-create/pass`, { hash: 'h', history: [], token }, [404, 'not_found']);
    for (const path of [BINDING_PATH, RPC_PATH]) await refused(path, { phase: 'bind', address }, [404, 'not_found']);
    assert.equal(databaseRows(h.app.db), before, `${status}: nothing was written`);
    assert.equal(origins.length, sent, `${status}: no request left the server`);
  }
  assert.equal(h.chain.txs.size, 0, 'no transaction reached the node');
});

test('control: with purchases switched on, the server reads the same Agreement CREATE requests and refuses each for what it lacks', async (t) => {
  const { h } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' } });
  const user = await linkedUser(h), address = user.wallet.address, headers = { origin: h.config.publicOrigin };
  const { id, token } = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: address, key: 'approved', status: 'approved', state: { payment: STORED_PAYMENT } });
  // This purchase has no started Agreement and no saved delivery. Without a delivery `pass` answers not_found, as it does with purchases off, so a
  // `pass` without its `start` shows that the server reads it here.
  for (const [step, body, expected] of [['challenge', { start: 's', token }, [409, 'start_not_live']], ['claim', { challengeId: 'c', feeCeilingOs: '1', signature: 's', token }, [409, 'delivery_missing']],
    ['pass', { hash: 'h', history: [], start: 's', token }, [404, 'not_found']], ['pass', { hash: 'h', history: [], token }, [400, 'invalid_request']]]) {
    const answer = await postJson(h, `/portal/api/purchase/${id}/agreement-create/${step}`, body, headers);
    assert.deepEqual([answer.status, answer.body.error], expected, step);
  }
});

test('with DACS_SDK_PURCHASES off, purchase views, status, readback and /report answer 503 not_configured with zero writes when the installed client has no passive reader or recorder, and /health answers 200', async (t) => {
  const { h } = await offApp(t);
  const user = await linkedUser(h);
  const before = databaseRows(h.app.db);
  for (const route of ['view', 'protocol/recheck']) {
    const answer = await post(h, `/portal/api/purchase/${PURCHASE_ID}/${route}`, { token: 'handoff-token' });
    assert.deepEqual([answer.status, answer.error, answer.message], [503, 'not_configured', PASSIVE_READER_MISSING], route);
  }
  for (const name of ['get_purchase_status', 'verify_deal']) {
    const answer = await tool(h, user, name, { operationId: PURCHASE_ID });
    assert.deepEqual([answer.error, answer.message], ['not_configured', renderedMessage(PASSIVE_READER_MISSING)], name);
  }
  const report = await post(h, `/portal/api/purchase/${PURCHASE_ID}/report`, { token: 'handoff-token', txHash: `0x${'ab'.repeat(32)}` });
  assert.deepEqual([report.status, report.error, report.details], [503, 'not_configured', { reason: 'sdk_purchases_off' }]);
  assert.equal(databaseRows(h.app.db), before, 'nothing was recorded');

  const health = await fetch(`${h.origin}/health`);
  assert.equal(health.status, 200);
  const status = await health.json();
  assert.equal(status.status, 'ok');
  assert.deepEqual(status.sdkPurchases, { switch: 'off', evidence: 'unavailable' });
});

test('off returns 404 not_found without a delivery and writes nothing', async (t) => {
  const { h } = await offApp(t);
  const before = databaseRows(h.app.db);
  assert.equal(h.app.services.clientJournal, null);
  assert.equal(h.app.services.clientJournalOpens, 0);
  const token = 'handoff-token';
  for (const [route, body] of [['journal', { lane: 'empty', op: 'get', token }], ['result', { hash: 'a'.repeat(64), nonce: 1, state: 'unknown', token }]]) {
    const answer = await post(h, `/portal/api/purchase/${PURCHASE_ID}/agreement-create/${route}`, body);
    assert.deepEqual([answer.status, answer.error], [404, 'not_found']);
  }
  assert.equal(databaseRows(h.app.db), before);
});

/** The URL of every module that importing `entry` (a path under http-mcp) resolves, recorded in a child process. */
function loadedModules(entry) {
  const script = [
    "import { registerHooks } from 'node:module';",
    'const urls = new Set();',
    'registerHooks({ resolve(specifier, context, next) { const resolved = next(specifier, context); urls.add(resolved.url); return resolved; } });',
    `await import(${JSON.stringify(new URL(`../${entry}`, import.meta.url).href)});`,
    'process.stdout.write(JSON.stringify([...urls]));',
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: PACKAGE_ROOT, encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('the app has no in-process seller route and its module graph reaches no seller module', async (t) => {
  const { h } = await offApp(t);
  for (const path of SELLER_PATHS) {
    for (const method of ['GET', 'POST']) {
      const response = await fetch(`${h.origin}${path}`, { method, ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}) });
      assert.deepEqual([response.status, (await response.json()).error], [404, 'not_found'], `${method} ${path}`);
    }
  }
  const loaded = loadedModules('src/app.mjs');
  assert.ok(loaded.some((url) => url.endsWith('/http-mcp/src/app.mjs')), 'the scan saw the app itself');
  assert.ok(loaded.some((url) => url.includes('/@kynesyslabs/dacs-client/')), 'the scan followed the client package');
  assert.deepEqual(loaded.filter((url) => SELLER_MODULE.test(url)), []);
});

const filesUnder = (path) => (statSync(path).isDirectory() ? readdirSync(path).flatMap((name) => filesUnder(join(path, name))) : [path]);
const REFUSED_IDENTITIES = [...TP1_REFUSED_CHAIN_IDENTITIES, ...TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES].map((identity) => identity.toLowerCase().replace(/^0x/, ''));
// The embedded wallet's own storage-anchor pin is the one listed exception: the wallet, not the server, owns that value.
const WALLET_PIN = { file: 'public/portal/embedded-wallet/sdk-provider.mjs', line: /^export const DACS_STORAGE_ANCHOR_CHAIN_IDENTITY = '[0-9a-f]{64}';$/ };
const holdsRefusedIdentity = (text) => REFUSED_IDENTITIES.some((identity) => text.toLowerCase().includes(identity));

test('no identity on the SDK\'s refused list appears in http-mcp sources or served assets', () => {
  assert.ok(REFUSED_IDENTITIES.length > 0, 'the SDK names refused identities');
  const packed = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')).files;
  const scanned = [...packed, 'scripts'].map((entry) => join(PACKAGE_ROOT, entry)).filter((path) => statSync(path, { throwIfNoEntry: false })).flatMap(filesUnder);
  assert.ok(scanned.some((file) => file.endsWith('src/app.mjs')) && scanned.some((file) => file.endsWith('public/portal/portal.js')));
  const holding = scanned.filter((file) => holdsRefusedIdentity(readFileSync(file, 'latin1'))).map((file) => relative(PACKAGE_ROOT, file));
  assert.deepEqual(holding, [WALLET_PIN.file]);
  const lines = readFileSync(join(PACKAGE_ROOT, WALLET_PIN.file), 'utf8').split('\n').filter(holdsRefusedIdentity);
  assert.equal(lines.length, 1);
  assert.match(lines[0], WALLET_PIN.line);
});

const ADMISSION_INPUTS = ['identityRecord', 'record', 'profile', 'actionsAdmitted', 'admission', 'binding'];

test('no configuration key, environment variable or tool argument can supply an identity record, profile or admission flag to the client factories', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'composition-admission-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const env = { DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: dataDir };
  const injected = { DACS_IDENTITY_RECORD: '{}', DACS_TP1_IDENTITY_RECORD: '{}', DACS_TP1_PROFILE: 'testnet-tp1', DACS_PROFILE: 'testnet-tp1', DACS_ACTIONS_ADMITTED: '1',
    DACS_ADMISSION: '{}', identityRecord: '{}', actionsAdmitted: 'true', admission: '{}' };
  const config = loadConfig({ ...env, ...injected });
  assert.deepEqual(config, loadConfig(env), 'the environment names no admission input');

  const withKeys = { ...config, identityRecord: { revision: 2 }, profile: 'testnet-tp1', actionsAdmitted: true, admission: { binding: {} }, binding: {} };
  const app = await createApp({ config: withKeys, logger: createLogger({ level: 'error', sink: () => {} }) });
  t.after(() => app.close());
  await assert.rejects(app.services.purchases.prepare({ accountId: 'acct', listingId: 'listing', version: 1 }), (error) => error.code === 'sdk_purchases_off');

  const server = http.createServer(app.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const client = new Client({ name: 'composition-admission', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`)));
  t.after(() => client.close());
  for (const { name, inputSchema } of (await client.listTools()).tools) {
    assert.equal(inputSchema.additionalProperties, false, `${name} takes only its named arguments`);
    assert.deepEqual(Object.keys(inputSchema.properties ?? {}).filter((key) => ADMISSION_INPUTS.includes(key)), [], name);
  }
});

// ---- SDK purchases on: the startup binding and each session's binding ----

const healthOf = async (h) => (await (await fetch(`${h.origin}/health`)).json()).sdkPurchases;
// The approved record under an unapproved revision.
const REVISION_ONE = { ...TP1_APPROVED_IDENTITY_RECORD, recordId: 'dacs-demos-testnet-identity/revision-1', pinVersion: 'dacs-demos-testnet-identity/revision-1' };
const LOCAL = { endpoint: `${NODE_ORIGIN}/`, transportAuthority: 'tp1-node', connectionId: 'test-connection' };
// The origins of requests that went neither to the node double nor to the chain and directory fixtures.
const sellerOrigins = (h, origins) => origins.filter((origin) => ![NODE_ORIGIN, h.chain.url, h.directory.url].includes(origin));
// A listing the directory does not hold: a purchase of it ends at the verifier, before any seller request.
const ABSENT_LISTING = { listingId: 'absent-listing' };

/** The record checks the composition's binder makes before it reads the node: `record` is refused with `code`. */
async function assertRecordRefused(record, code) {
  const reads = [];
  await assert.rejects(bindTp1Profile({ record, local: LOCAL, readAuthority: async (scope) => { reads.push(scope); } }), (error) => error.code === code);
  assert.deepEqual(reads, [], 'refused before the authority was read');
}

test('the app binds only the SDK\'s approved identity record, and a revision-1 record is refused tp1_identity_unapproved before any signature', async (t) => {
  const { h, node } = await switchOnHarness(t);
  assert.deepEqual((await healthOf(h)).binding, { state: 'bound', recordId: TP1_APPROVED_IDENTITY_RECORD.recordId });
  assert.ok(node.reads.length > 0, 'the startup binding read the node');
  await assertRecordRefused(REVISION_ONE, 'tp1_identity_unapproved');
});

test('the composition refuses a fixture chain, a mainnet-labelled record and an http endpoint with their tp1 codes', async (t) => {
  for (const [label, options, code] of [['fixture chain', { node: tp1Node({ chainIdentity: FIXTURE_CHAIN }) }, 'tp1_connection_unverified'],
    ['http endpoint', { settings: { chain: { rpcUrl: 'http://node.chain.invalid', network: 'demos-testnet', timeoutMs: 1000 } } }, 'tp1_local_binding_invalid']]) {
    const { h, node } = await switchOnHarness(t, options);
    assert.deepEqual((await healthOf(h)).binding, { state: 'refused', code }, label);
    await assert.rejects(h.app.services.purchases.prepare({ accountId: 'acct_1', listingId: 'fixture-report', version: 1 }), (error) => error.code === code, label);
    if (label === 'http endpoint') assert.deepEqual(node.reads, [], 'an http endpoint is refused before any node read');
  }
  await assertRecordRefused({ ...TP1_APPROVED_IDENTITY_RECORD, network: 'demos-mainnet' }, 'tp1_identity_record_invalid');
});

/** A switch-on app with a linked user whose purchase session is already bound. */
async function boundSession(t) {
  const origins = [];
  const { h, node } = await switchOnHarness(t, { origins });
  const user = await linkedUser(h);
  await assert.rejects(h.app.services.purchases.prepare({ ...prepareArgs(h, user, 'bind-session'), ...ABSENT_LISTING }), prepareRefused);
  node.reset();
  return { h, node, user, origins, reads: node.reads.length, rows: databaseRows(h.app.db) };
}

test('after a successful startup binding, an authority reader naming the revision-1 chain makes prepare_purchase reject profile_not_admitted, with the original refusal as its cause and cause code tp1_connection_unverified, and zero seller requests', async (t) => {
  const { h, node, user, origins } = await boundSession(t);
  const lookup = t.mock.method(h.app.services.ops, 'findByKey');
  node.chainIdentity = PREVIOUS_CHAIN;
  const error = await clientRefusal(() => h.app.services.purchases.prepare({ ...prepareArgs(h, user), ...ABSENT_LISTING }));
  assert.deepEqual([error.code, error.cause?.code], ['profile_not_admitted', 'tp1_connection_unverified']);
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(sellerOrigins(h, origins), []);
});

test("after a successful startup binding, the first chain identity on the SDK's refused list makes prepare_purchase reject profile_not_admitted with a coded cause, zero seller requests and unchanged rows", async t => {
  const { h, node, user, origins, rows } = await boundSession(t);
  node.chainIdentity = TP1_REFUSED_CHAIN_IDENTITIES[0];
  const error = await clientRefusal(() => h.app.services.purchases.prepare({ ...prepareArgs(h, user), ...ABSENT_LISTING }));
  assert.equal(error.code, 'profile_not_admitted');
  assert.match(error.cause?.code, /^[a-z][a-z0-9_]+$/);
  assert.deepEqual(sellerOrigins(h, origins), []);
  assert.equal(databaseRows(h.app.db), rows);
});

test('after a successful startup binding, an authority reader that never answers makes prepare_purchase reject profile_not_admitted with cause code tp1_authority_timeout at 10,000 ms and zero action calls, and a late answer changes nothing', async (t) => {
  const { h, node, user, rows, origins } = await boundSession(t);
  const lookup = t.mock.method(h.app.services.ops, 'findByKey');
  node.mode = 'gated';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const refusal = clientRefusal(() => h.app.services.purchases.prepare({ ...prepareArgs(h, user), ...ABSENT_LISTING }));
  assert.equal(await Promise.race([refusal.then(() => false, () => false), node.requested.then(() => true)]), true);
  assert.equal(node.releases.length, 1);
  const turn = () => new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(9_999);
  assert.equal(await Promise.race([refusal.then(() => 'settled'), turn().then(() => 'pending')]), 'pending');
  t.mock.timers.tick(1);
  const error = await refusal;
  assert.deepEqual([error.code, error.cause?.code], ['profile_not_admitted', 'tp1_authority_timeout']);
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(databaseRows(h.app.db), rows);
  node.release();
  await turn();
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(sellerOrigins(h, origins), []);
  assert.equal(databaseRows(h.app.db), rows, 'no action ran, before or after the late answer');
});

// The previous testnet chain is absent from the current record's explicit refusal list.
const PREVIOUS_CHAIN = '83082fbb733d76475a33a9f52fe3700d667a976c2d46bef33a149f47057f7dd4';

/** A switch-on composition built directly over `h`'s parts, journal and node double; closed after the test. */
async function composeOver(t, h, node, origins) {
  const { db, services: { accounts, ops, coordinates, challenges, directory, chain, clientJournal } } = h.app;
  const composed = await composeSdkPurchasesOn({ config: h.config, db, accounts, ops, coordinates, challenges, directory, chain,
    fetchImpl: routedFetch(node, origins), now: () => Date.now(), logger: createLogger({ level: 'error', sink: () => {} }), stopped: () => false,
    preflight: await preflightSwitchOn({ config: h.config }) });
  composed.installRecoveryGate({ beforeAdmittedEffect: composed.reserveEffectIds });
  // Its buyer sessions build their sources over the harness journal.
  composed.createSwitchOnEvidencePorts({ journal: clientJournal });
  t.after(() => composed.close());
  return composed;
}

/**
 * A switch-on composition whose owner connection is closed after the startup binding and after linked user A's
 * session was bound by one prepare. Linked user B has no session yet.
 */
async function closedOwnerSession(t) {
  const origins = [];
  const { h, node } = await switchOnHarness(t, { origins });
  const [a, b] = [await linkedUser(h), await linkedUser(h)];
  const composed = await composeOver(t, h, node, origins);
  await assert.rejects(composed.purchases.prepare(prepareArgs(h, a, 'bind-a')), prepareRefused);
  await composed.close();
  return { h, node, a, b, composed, origins, reads: node.reads.length, rows: databaseRows(h.app.db) };
}

test('after a successful startup binding and with SDK purchase admission admitted, each refused-authority setup rejects profile_not_admitted with its cause, a bind after the owner closes is refused with transport_closed before any node read, and a bind over an open owner is not refused as held', async (t) => {
  for (const cause of ['tp1_connection_unverified', 'tp1_authority_timeout']) {
    const { h, node, user, origins, reads, rows } = await boundSession(t);
    if (cause === 'tp1_connection_unverified') node.chainIdentity = PREVIOUS_CHAIN;
    else {
      node.mode = 'silent';
      t.mock.timers.enable({ apis: ['setTimeout'] });
    }
    const refusal = assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, user)),
      error => error.code === 'profile_not_admitted' && error.cause?.code === cause);
    if (node.mode === 'silent') {
      await Promise.race([node.requested, refusal]);
      t.mock.timers.tick(10_000);
    }
    await refusal;
    if (node.mode === 'silent') t.mock.timers.reset();
    assert.deepEqual(node.reads.slice(reads), ['getBlockByNumber']);
    assert.deepEqual(sellerOrigins(h, origins), []);
    assert.equal(databaseRows(h.app.db), rows);
  }

  const { h, node, a, b, composed, origins, reads, rows } = await closedOwnerSession(t);
  // Closing retired A's session, so A's call binds again too and meets the same refusal as B's below.
  await assert.rejects(composed.purchases.prepare(prepareArgs(h, a)), error => error.code === 'tp1_authority_failed' && error.cause?.code === 'transport_closed');
  // B's session would bind after the close: the closed owner refuses it before any node read, and the client's
  // transport_closed, not a tp1 code, answers as the bare tp1_authority_failed.
  await assert.rejects(composed.purchases.prepare(prepareArgs(h, b, 'bind-b')), (error) => error.code === 'tp1_authority_failed' && error.cause?.code === 'transport_closed');
  assert.equal(node.reads.length, reads, 'no authority read after the close');
  assert.deepEqual(sellerOrigins(h, origins), []);
  assert.equal(databaseRows(h.app.db), rows);

  // A fresh owner lets B bind and reach the client.
  const open = await composeOver(t, h, node, origins);
  const opened = node.reads.length;
  await assert.rejects(open.purchases.prepare(prepareArgs(h, b, 'bind-b')), prepareRefused);
  assert.equal(node.reads.length - opened, 7, 'B binds, its source reads the authority, its admission checks it, its token and its evidence source do, and so do the purchase and its Listing check');
  assert.deepEqual(sellerOrigins(h, origins), []);
  assert.equal(databaseRows(h.app.db), rows);
});

test('after a successful startup binding, a closed owner connection makes prepare_purchase reject profile_not_admitted with cause code transport_closed and zero seller requests and zero action calls', async (t) => {
  const { h, a, composed, origins, rows } = await closedOwnerSession(t);
  const lookup = t.mock.method(h.app.services.ops, 'findByKey');
  const error = await clientRefusal(() => composed.purchases.prepare(prepareArgs(h, a)));
  // Closing retired A's session, so this call binds again and answers the code of a refused bind.
  assert.deepEqual([error.code, error.cause?.code], ['tp1_authority_failed', 'transport_closed']);
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(sellerOrigins(h, origins), []);
  assert.equal(databaseRows(h.app.db), rows, 'no action ran');
});

// ---- SDK purchases on: the chain reads of the Listing verifier and the purchase service ----

// Exercise the shared chain reader directly for anchor, transfer and nonce reads.
const SDK_READS = ['readStorageProgram', 'networkIdentity', 'getAddressNonce', 'observeTransfer'];
const PINNED = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
const BUYER_NONCE = 7;
const ANCHOR = `stor-${'a1'.repeat(20)}`;
const isMismatch = (error) => error.code === 'network_identity_mismatch';
const jsonAnswer = (body) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

/**
 * The TP-1 node double, also answering storage program reads from `programs` (locator to program) and every nonce
 * read with BUYER_NONCE. `node.reads` records each read: its node message, or `storage-program <locator>`.
 */
function readingNode(programs = new Map()) {
  const node = tp1Node();
  const blockReads = node.fetch;
  node.fetch = async (input, init) => {
    const locator = /^\/storage-program\/(stor-[0-9a-f]{40})$/.exec(new URL(String(input)).pathname)?.[1];
    if (locator) {
      node.reads.push(`storage-program ${locator}`);
      return jsonAnswer({ success: true, ...programs.get(locator) });
    }
    if (JSON.parse(init.body).params?.[0]?.message !== 'getAddressNonce') return blockReads(input, init);
    node.reads.push('getAddressNonce');
    return jsonAnswer({ result: 200, response: BUYER_NONCE });
  };
  return node;
}

test('with SDK purchases on the app\'s chain reader offers the SDK public reader\'s storage, chain identity, nonce and transfer reads, and with them off it offers none of them', async (t) => {
  const { h: on } = await switchOnHarness(t);
  const { h: off } = await offApp(t);
  assert.deepEqual(SDK_READS.filter((name) => typeof on.app.services.chain[name] === 'function'), SDK_READS);
  assert.deepEqual(SDK_READS.filter((name) => Object.hasOwn(off.app.services.chain, name)), []);
});

test('with SDK purchases on, a Listing anchor\'s storage read through the app\'s chain reader checks the node\'s chain against the SDK record and returns the anchored program from the node', async (t) => {
  const programs = new Map();
  const { h, node } = await switchOnHarness(t, { node: readingNode(programs) });
  const seller = createEphemeralWallet();
  const { listing, locator } = seedSellerListing(h, seller);
  programs.set(locator, { data: listing, owner: seller.address, programName: 'fixture' });
  const before = node.reads.length;
  assert.deepEqual(await h.app.services.chain.readStorageProgram(locator), { status: 'found', data: listing, owner: seller.address.toLowerCase(), programName: 'fixture' });
  assert.deepEqual(node.reads.slice(before), ['getBlockByNumber', `storage-program ${locator}`]);
});

test('with SDK purchases on, the app\'s chain reader answers the chain identity check and the buyer nonce read a saved payment handoff makes, from the node', async (t) => {
  const { h, node } = await switchOnHarness(t, { node: readingNode() });
  const { chain } = h.app.services;
  const before = node.reads.length;
  assert.deepEqual([await chain.networkIdentity(), chain.pinnedIdentity], [{ mode: 'public-chain-read', identity: PINNED }, PINNED]);
  assert.equal(await chain.getAddressNonce(createEphemeralWallet().address), BUYER_NONCE);
  assert.deepEqual(node.reads.slice(before), ['getBlockByNumber', 'getAddressNonce']);
});

test('with SDK purchases on, a transfer readback through the app\'s chain reader asks the node for the transaction status', async (t) => {
  const { h, node } = await switchOnHarness(t, { node: readingNode() });
  const before = node.reads.length;
  // The node double answers no status read, so the SDK reader reports the transfer unavailable.
  assert.deepEqual(await h.app.services.chain.observeTransfer('ab'.repeat(32)), { status: 'unavailable', reason: 'transaction status read failed' });
  assert.deepEqual(node.reads.slice(before), ['getBlockByNumber', 'getTransactionStatus']);
});

test('with SDK purchases on, the app\'s chain reader refuses a storage read and a nonce read with network_identity_mismatch, reading neither, from a node on another chain', async (t) => {
  const { h, node } = await switchOnHarness(t, { node: readingNode() });
  node.chainIdentity = FIXTURE_CHAIN;
  const { chain } = h.app.services;
  const before = node.reads.length;
  await assert.rejects(chain.readStorageProgram(ANCHOR), isMismatch);
  await assert.rejects(chain.getAddressNonce(createEphemeralWallet().address), isMismatch);
  assert.deepEqual(node.reads.slice(before), ['getBlockByNumber', 'getBlockByNumber']);
});

test('the app opens one bounded journal and serves retained evidence after an off restart', async t => {
  const app = await evidenceApp(t), { h } = app;
  const w = await claimEvidence(app), other = await claimEvidence(app, { nonce: 2 });
  assert.equal((await w.put(w.first)).stored, true);
  await app.restart(false);
  const { clientJournal: journal, clientJournalOpens } = h.app.services;
  assert.equal(clientJournalOpens, 1);
  const budget = AGREEMENT_CREATE_JOURNAL_MAX_BYTES + AGREEMENT_CREATE_FINISH_HEADROOM_BYTES;
  await journal.put('exact', 'a'.repeat(budget - 2));
  assert.equal(await journal.get('exact'), 'a'.repeat(budget - 2));
  await assert.rejects(journal.put('large', 'a'.repeat(budget - 1)), { code: 'journal-capacity' });
  assert.equal(await journal.get('large'), undefined);
  const body = { op: 'get', lane: w.lane };
  assert.equal((await w.send('journal', body, '')).status, 404);
  assert.equal((await w.send('journal', { ...body, token: 'wrong' })).status, 404);
  assert.deepEqual(await w.get(), { status: 200, record: w.first });
  assert.equal((await w.put(w.accepted)).stored, true);
  assert.deepEqual(await journal.get(w.key), w.pending);
  assert.equal((await w.result()).count, 1);
  assert.equal((await other.put(other.first)).error, 'sdk_purchases_off');
  assert.deepEqual(other.events(), []);
  assert.equal((await fetch(h.origin + '/portal/assets/agreement-create-limits.mjs')).status, 200);
  h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(w.address);
  assert.equal((await w.get()).status, 404);
  const config = h.config;
  journal.close();
  rmSync(journal.path);
  await assert.rejects(createApp({ config }), { code: 'journal-absent' });
  assert.ok(!readdirSync(config.dataDir).includes('wallet-journal.sqlite'));
});

test('the evidence router uses the seven switch-on ports and the passive reader without refreshing expiry', async t => {
  const calls = [];
  const namespace = { createPurchaseEvidenceRecorder(options) { calls.push(options); return createPurchaseEvidenceRecorder(options); } };
  for (const recorder of [namespace, null]) {
    const app = await evidenceApp(t, recorder), { h, ports } = app;
    const { switchOn, purchases, chain, clientJournal: journal, clientJournalOpens, ops } = h.app.services;
    assert.equal(clientJournalOpens, 1);
    assert.equal(switchOn.createSwitchOnEvidencePorts({ journal }), ports);
    assert.deepEqual(Object.keys(ports).sort(), ['chain', 'delivery', 'journal', 'purchases', 'readPurchase', 'recorder', 'starts']);
    for (const [name, value] of Object.entries({ journal, purchases, chain, delivery: switchOn.delivery, starts: switchOn.starts })) assert.equal(ports[name], value);
    assert.equal(calls.length, 1);
    if (recorder) assert.equal(calls[0].journal, journal);
    else assert.equal(ports.recorder, null);
    const w = await claimEvidence(app);
    assert.equal((await w.put(w.first)).stored, true);
    h.app.db.prepare("UPDATE operations SET handoff_expires_at = 'expired' WHERE id = ?").run(w.id);
    const before = ops.get('buyer', w.id), events = w.events();
    assert.deepEqual(ports.readPurchase(w.id, w.token), before);
    assert.deepEqual((await w.get()).record, w.first);
    assert.deepEqual(await journal.get(w.key), w.first);
    if (recorder) {
      assert.equal((await w.result()).count, 1);
      assert.equal((await ports.recorder.resultHistory(w.jobId)).length, 1);
    } else {
      for (const on of [true, false]) {
        if (!on) await app.restart(false);
        assert.equal((await w.send('result', w.report, '')).status, 404);
        assert.deepEqual(await w.result(), { status: 503, error: 'not_configured', message: 'sdk_part_missing: P19r createPurchaseEvidenceRecorder' });
      }
    }
    assert.deepEqual(h.app.services.ops.get('buyer', w.id), before);
    assert.deepEqual(w.events(), events);
  }
});

test("the off app's retire route reads the account nonce once per authenticated never-signed request through the pinned public reader bound to the retained request, and any failure leaves the retirement pending", async t => {
  const identity = 'c1'.repeat(32), node = retirementNodeDouble({ identity, nonce: 8 });
  const config = { chain: { rpcUrl: 'https://node.test/', network: 'testnet', timeoutMs: 1000 } };
  const app = await evidenceApp(t, undefined, { config, fetchImpl: node });
  const options = { network: 'testnet', chainIdentity: identity, nonce: 7 };
  const first = await claimEvidence(app, options);
  const second = await claimEvidence(app, { ...options, nonce: 6 });
  const devnet = await claimEvidence(app, { ...options, network: 'devnet', nonce: 5 });
  const failures = [{ identity: 'de'.repeat(32) }, { simulated: true }, { throws: true }, { status500: true },
    { nonce: -1 }, { nonce: '8' }, { nonce: 7 }];
  const cases = [];
  for (const [index, fault] of failures.entries()) {
    const jobId = String(index + 10).padStart(26, '0');
    cases.push({ fault, w: await claimEvidence(app, { ...options, jobId }) });
  }
  await app.restart(false);
  assert.deepEqual(node.calls, []);
  const body = { hash: null, history: [] };
  const retire = w => w.send('retire', body);
  assert.equal((await first.send('retire', { ...body, token: 'wrong' })).status, 404);
  assert.equal((await first.send('retire', body, second.capability)).status, 404);
  const db = app.h.app.db;
  db.exec('SAVEPOINT owner');
  db.prepare('DELETE FROM wallets WHERE address = ?').run(first.address);
  assert.equal((await retire(first)).status, 404);
  db.exec('ROLLBACK TO owner; RELEASE owner');
  assert.deepEqual(node.calls, []);
  assert.deepEqual(first.events(), []);
  for (const w of [first, second]) {
    const answer = await retire(w);
    assert.deepEqual(node.calls.splice(0), [{ message: 'getBlockByNumber', data: { blockNumber: 0 } },
      { message: 'getAddressNonce', data: { address: w.address } }]);
    assert.deepEqual(answer, { status: 200, retirement: { state: 'retired' } });
  }
  async function checkPending(w) {
    assert.deepEqual(await retire(w), { status: 200, retirement: { state: 'pending-retirement' } });
    assert.deepEqual(w.events().map(({ kind, state }) => [kind, state]), [['retirement', 'pending']]);
  }
  for (const { fault, w } of cases) {
    Object.assign(node, { identity, nonce: 8, simulated: false, throws: false, status500: false }, fault);
    await checkPending(w);
    assert.equal(node.calls[0].message, 'getBlockByNumber');
    node.calls.length = 0;
  }
  node.nonce = 8;
  await checkPending(devnet);
  config.chain = null;
  await app.restart(false);
  await checkPending(cases[0].w);
  assert.deepEqual(node.calls, []);
});

test("the off app's retire route refuses a request whose signed relay lane is signed and writes nothing, and retires it on a lane that is not", async t => {
  const identity = 'c1'.repeat(32), node = retirementNodeDouble({ identity, nonce: 8 });
  const app = await evidenceApp(t, undefined, { config: { chain: { rpcUrl: 'https://node.test/', network: 'testnet', timeoutMs: 1000 } }, fetchImpl: node });
  const w = await claimEvidence(app, { network: 'testnet', chainIdentity: identity, nonce: 7 }), retire = () => w.send('retire', { hash: null, history: [] });
  await app.restart(false);
  const { db } = app.h.app, at = app.clock.now();
  db.prepare(`INSERT INTO signed_relay_grants (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage, first_signed_phase, signed_at)
    VALUES ('TEST-capability', ?, 'buyer', ?, 'create', ?, 'claim', ?, 'signed', 'bind', ?)`).run(w.id, w.address, 'a'.repeat(64), at + 60_000, at);
  const { status, error } = await retire();
  assert.deepEqual([status, error, w.events()], [409, 'signed_relay_recovery_unavailable', []]);
  db.prepare("UPDATE signed_relay_grants SET lane_stage='unsigned', first_signed_phase=NULL, signed_at=NULL").run();
  assert.deepEqual(await retire(), { status: 200, retirement: { state: 'retired' } });
});

/** Boots a switch-on app with the evidence recorder over `config` and `node`, optionally timing out the startup binding. */
async function bootEvidenceApp(t, { config, node, clock, timeout = false }) {
  if (timeout) t.mock.timers.enable({ apis: ['setTimeout'] });
  const starting = createApp({ config, fetchImpl: routedFetch(node), logger: createLogger({ level: 'error', sink: () => {} }),
    recorderNamespace: { createPurchaseEvidenceRecorder }, now: clock.now });
  if (timeout) {
    try {
      if (await Promise.race([starting.then(() => false, () => false), node.requested.then(() => true)])) t.mock.timers.tick(10_000);
      await starting;
    } finally {
      t.mock.timers.reset();
    }
  }
  const app = await starting;
  const server = http.createServer(app.app);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (server.listening) await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await app.close();
  };
  t.after(close);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { app, origin: `http://127.0.0.1:${server.address().port}`, close };
}

test('with SDK purchases on and the startup binding refused or timed out, the CREATE journal and result routes still record retained evidence, and the journal route refuses a first dispatch record', async (t) => {
  const cases = [
    ['refused', () => tp1Node({ chainIdentity: FIXTURE_CHAIN }), false, 'tp1_connection_unverified'],
    ['timed out', () => tp1Node({ mode: 'gated' }), true, 'tp1_authority_timeout'],
  ];
  for (const [label, makeNode, timeout, code] of cases) {
    const dataDir = mkdtempSync(join(tmpdir(), 'switch-on-evidence-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const env = { DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64),
      DACS_DATA_DIR: dataDir, DACS_INTENT_APPROVAL: 'on' };
    const config = switchedOn({ chain: { rpcUrl: NODE_ORIGIN, network: 'demos-testnet', timeoutMs: 1000 } })(loadConfig(env));
    const at = Date.now(), clock = { now: () => at };

    const first = await bootEvidenceApp(t, { config, node: tp1Node(), clock });
    const firstPorts = first.app.services.switchOn.createSwitchOnEvidencePorts({ journal: first.app.services.clientJournal });
    const h = { app: first.app, origin: first.origin };
    const w = await claimEvidence({ h, clock, ports: firstPorts });
    const other = await claimEvidence({ h, clock, ports: firstPorts }, { nonce: 2 });
    assert.deepEqual(await w.put(w.first), { status: 200, record: w.first, stored: true }, label);
    await first.close();

    const node = makeNode();
    const second = await bootEvidenceApp(t, { config, node, clock, timeout });
    h.app = second.app;
    h.origin = second.origin;
    const { switchOn, clientJournal: journal, clientJournalOpens } = h.app.services;
    assert.deepEqual(switchOn.startupResult, { ok: false, binding: null, failureCode: code }, label);
    assert.deepEqual((await healthOf(h)).binding, { state: 'refused', code }, label);
    assert.equal(clientJournalOpens, 1, label);
    const readsAfterStartup = node.reads.length;

    assert.equal((await w.send('journal', { op: 'get', lane: w.lane }, '')).status, 404, label);
    assert.equal((await w.send('result', w.report, '')).status, 404, label);
    assert.deepEqual(await w.get(), { status: 200, record: w.first }, label);
    assert.deepEqual(await w.put(w.first), { status: 200, record: w.first, stored: false }, label);
    assert.deepEqual(await w.put(w.accepted), { status: 200, record: w.pending, stored: true }, label);
    assert.deepEqual(await w.current(), w.pending, label);
    assert.deepEqual(w.events().map((event) => event.record), [w.first, w.accepted], label);

    assert.deepEqual(await w.result(), { status: 200, recorded: true, count: 1 }, label);
    assert.deepEqual(await w.result(), { status: 200, recorded: true, count: 1 }, label);
    const ports = switchOn.createSwitchOnEvidencePorts({ journal });
    assert.deepEqual(await ports.recorder.resultHistory(w.jobId), [{ deliveryId: w.jobId, ...w.report, seq: 1, verified: false }], label);

    assert.deepEqual(await other.put(other.first), { status: 409, error: code, message: code }, label);
    assert.deepEqual(other.events(), [], label);
    assert.equal(node.reads.length, readsAfterStartup, label);

    if (timeout) {
      node.release();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(await w.result({ state: 'unknown' }), { status: 200, recorded: true, count: 2 }, label);
      assert.deepEqual(await other.put(other.first), { status: 409, error: code, message: code }, label);
    }
    await second.close();
  }
});
