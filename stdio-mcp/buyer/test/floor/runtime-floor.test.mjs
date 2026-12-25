import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

// These tests are about the oldest Node the read-only tools support. On any other version the whole file fails.
assert.match(process.version, /^v20\.19\.\d+$/, 'runtime-floor.test.mjs needs Node 20.19');

const buyer = fileURLToPath(new URL('../..', import.meta.url));
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const load = () => import('../../src/runtime-floor.mjs');

const admitted = ['22.13.0', '22.13.1', '22.23.3', '22.100.0', '23.4.0', '23.11.1', '24.0.0', '24.15.0', '25.0.0', '100.0.0'];
const refused = ['0.12.0', '18.0.0', '20.19.0', '21.20.0', '22.0.0', '22.12.0', '22.12.9', '23.0.0', '23.3.0', '23.3.9'];
const malformed = ['', 'v', '22', '22.13', '22.13.0.1234', '22.13.0-rc.1', 'vv22.13.0', ' 22.13.0', '22.x.0', 'latest', null, 24];

function refuses(run, version) {
  assert.throws(run, error => {
    assert.equal(error.code, 'runtime_unsupported');
    assert.ok(error.message.includes(String(version)), error.message);
    return true;
  }, `admitted ${version}`);
}

test('purchases run from Node 22.13 and from 23.4, and on no version between or below', async () => {
  const {PURCHASE_NODE_RANGE, purchaseRuntimeSupported, requirePurchaseRuntime} = await load();
  assert.equal(PURCHASE_NODE_RANGE, '^22.13.0 || >=23.4.0');
  for (const version of admitted.flatMap(plain => [plain, 'v' + plain])) {
    assert.equal(purchaseRuntimeSupported(version), true, version);
    assert.equal(requirePurchaseRuntime(version), undefined);
  }
  for (const version of refused.flatMap(plain => [plain, 'v' + plain])) {
    assert.equal(purchaseRuntimeSupported(version), false, version);
    refuses(() => requirePurchaseRuntime(version), version);
  }
});

test('text that is not a Node release version is refused', async () => {
  const {purchaseRuntimeSupported, requirePurchaseRuntime} = await load();
  for (const version of malformed) {
    assert.equal(purchaseRuntimeSupported(version), false, String(version));
    refuses(() => requirePurchaseRuntime(version), version);
  }
});

test('without an argument the check refuses the running Node 20.19 and names it', async () => {
  const {purchaseRuntimeSupported, requirePurchaseRuntime} = await load();
  assert.equal(purchaseRuntimeSupported(), false);
  refuses(() => requirePurchaseRuntime(), process.versions.node);
});

test('the packed buyer installs on Node 20.19 and its floor loads there without another module', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'buyer-floor-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const [{filename}] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--offline', '--pack-destination', dir],
    {cwd: buyer, encoding: 'utf8', timeout: 60_000}));
  execFileSync('tar', ['-xzf', filename], {cwd: dir, timeout: 30_000});

  const engines = {node: '^20.19.0 || >=22.12.0'};
  assert.deepEqual(readJson(join(dir, 'package/package.json')).engines, engines);
  assert.deepEqual(readJson(join(buyer, 'package-lock.json')).packages[''].engines, engines);

  // Nothing is installed next to the unpacked files.
  const {requirePurchaseRuntime} = await import(pathToFileURL(join(dir, 'package/src/runtime-floor.mjs')).href);
  refuses(() => requirePurchaseRuntime(), process.versions.node);
  assert.doesNotMatch(readFileSync(join(buyer, 'src/runtime-floor.mjs'), 'utf8'), /\bimport\b|\bfrom\s*['"]/);
});

const DIRECTORY = 'https://directory.invalid', RPC = 'https://rpc.invalid/', NOW = 1_800_000_000_000;
const STATUS = ['dacs_purchase_status', {purchaseId: 'pur_' + 'a'.repeat(16)}], RESUME = ['dacs_buy', {purchaseId: 'pur_' + 'a'.repeat(16)}];

/** The settings of a buyer with a wallet mode, a daily limit and no keystore file. */
function keystoreBuyer(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'buyer-entry-'))), stateDir = join(dir, 'state'), key = join(dir, 'buyer.keystore');
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(stateDir, {mode: 0o700});
  writeFileSync(join(stateDir, 'limits.json'), JSON.stringify({version: 1, dailyCapOs: String(1_000n * 10n ** 9n), setAt: '2023-11-14T22:13:20.000Z'}) + '\n');
  const env = {DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '100',
    DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: key, DEMOS_KEYSTORE_PASSPHRASE: 'TEST-floor-password', DEMOS_RPC_URL: RPC, DACS_DIRECTORY_ORIGIN: DIRECTORY};
  return {dir, env, assertUntouched() { assert.deepEqual([readdirSync(dir).sort(), readdirSync(stateDir)], [['state'], ['limits.json']]); }};
}
/** What buy and status answer on this Node version, as the one list of refusals has it. */
async function unsupported() {
  const {OUTWARD_REFUSALS} = await import('../../src/seller-output.mjs'), message = OUTWARD_REFUSALS.runtime_unsupported;
  assert.ok(message.includes(process.version), message);
  return {code: 'runtime_unsupported', message};
}

test('on Node 20.19 a search answers, a Listing gives only the closed refusal, and buy and status say that this Node version is not supported', async t => {
  const {createBuyerServerFromEnv} = await import('../../src/server.mjs'), {createPurchaseRuntime} = await import('../../src/runtime.mjs');
  const {createChainReader} = await import('../../src/chain-reader.mjs'), {createListingVerifier} = await import('../../src/listing.mjs'), {DEC16_TESTNET} = await import('../../src/admission.mjs'), {BLOCK_ONE_HASH} = await import('../helpers/block-one.mjs');
  const {CLAIM, record, row, signedListing} = await import('../buyer/fixtures/listing.mjs'), {trustedNode} = await import('../helpers/enrollment-proof-fixture.mjs');
  const {connectTools, expectResult} = await import('../helpers/tool-client.mjs');
  const locators = ['a', 'b'].map(letter => 'stor-' + letter.repeat(40)), listings = ['first-report', 'second-report'].map(listingId => signedListing({listingId}));
  const rows = listings.map((listing, index) => row(listing, {anchor: {kind: 'storage-program', locator: locators[index]}}));
  const hashes = [DEC16_TESTNET.chainIdentity, BLOCK_ONE_HASH, 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5'];
  const accepted = response => ({result: 200, response, require_reply: false, extra: ''}), asked = {directory: 0, block: 0, record: 0};
  const blockAt = number => number === 0 ? {result: 400, response: 'error', extra: 'Block number not provided', require_reply: false}
    : number === '0' ? accepted({number: 0, hash: hashes[0]})
    : accepted({id: number + 1, number, hash: hashes[number], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {}, content: {previousHash: hashes[number - 1],
      timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {}, per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {}}});
  const fetchImpl = async (input, init) => {
    const url = String(input), reply = body => Object.defineProperty(Response.json(body), 'url', {value: url});
    if (url.startsWith(DIRECTORY)) {
      asked.directory++;
      return reply(url.includes('/api/dacs/sellers/') ? {identity: {bundleVersion: 1, presentedBy: CLAIM, claims: [{ref: CLAIM}], presentation: {}}, reputation: {}, deals: [], listings: rows} : {listings: rows});
    }
    const {message, data} = JSON.parse(init.body).params[0];
    if (message === 'getBlockByNumber') { asked.block++; return reply(blockAt(data.blockNumber)); }
    assert.equal(message, 'getStorageProgram');
    asked.record++;
    const index = locators.indexOf(data.storageAddress);
    return reply({result: 200, response: record(listings[index], {storageAddress: locators[index]})});
  };
  const w = keystoreBuyer(t), now = () => NOW, runtimeDeps = more => ({fetchImpl, now, purchaseConfig: {trustedNode, approvalOrigin: 'https://buyer.invalid', ...more}});
  const open = async more => connectTools(t, await createBuyerServerFromEnv(w.env, {clock: now, runtimeDeps: runtimeDeps(more)}));
  const coordinates = listings.map(({listingId}) => ({listingId, version: 1, seller: CLAIM})), call = await open();

  const found = await call('dacs_search', {});
  assert.deepEqual([found.isError ?? false, found.structuredContent.listings.map(({listingId, version, status}) => [listingId, version, status])], [false, rows.map(({listingId}) => [listingId, 1, 'active'])]);
  // Two Listings, two raw reads. What the reader finds is verified, and the tool still shows none of it.
  asked.record = 0;
  for (const wanted of coordinates) {
    const shown = await call('dacs_get_listing', wanted);
    expectResult(shown, {code: 'buyer_operation_refused'}, true);
    assert.deepEqual(shown.content, [{type: 'text', text: '{"code":"buyer_operation_refused"}'}]);
  }
  assert.equal(asked.record, 2);
  const runtime = await createPurchaseRuntime(w.env, runtimeDeps()), chain = createChainReader(runtime);
  const reader = createListingVerifier({directory: runtime.directory, chain, now, walletMode: 'keystore'});
  for (const wanted of coordinates) { const {verified, reason} = await reader.getListing(wanted); assert.deepEqual([verified, reason], [true, undefined]); }

  Object.assign(asked, {directory: 0, block: 0, record: 0});
  const listed = await unsupported();
  for (const [name, args] of [['dacs_buy', coordinates[0]], RESUME, STATUS]) expectResult(await call(name, args), listed, true);
  // The version comes before the address of the node.
  const plain = await open({chainRpcUrl: 'http://h/'});
  for (const [name, args] of [['dacs_buy', coordinates[0]], STATUS]) expectResult(await plain(name, args), listed, true);
  assert.deepEqual(asked, {directory: 0, block: 0, record: 0});
  w.assertUntouched();
});

test('the real entry starts on Node 20.19 in keystore mode without a keystore and loads no wallet part, and a refused buy or status loads no wallet of the buyer', async t => {
  const {Client} = await import('@modelcontextprotocol/sdk/client/index.js'), {StdioClientTransport} = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const {expectResult} = await import('../helpers/tool-client.mjs'), listed = await unsupported();
  const ownWallet = /\/buyer\/src\/(?:wallet|wallet-seam|step-wallet)\.mjs$|\/durable-journal\.mjs$|\/demosdk\/build\/websdk\/|sqlite:/;
  for (const [calls, walletParts] of [[[], RegExp(ownWallet.source + '|\\/node-wallet-session\\.mjs$|\\/demosdk\\/')], [[RESUME, STATUS], ownWallet]]) {
    const w = keystoreBuyer(t), seen = mkdtempSync(join(tmpdir(), 'buyer-loaded-'));
    t.after(() => rmSync(seen, {recursive: true, force: true}));
    // Node itself writes down every module that the process ran.
    const client = new Client({name: 'floor-test', version: '1'});
    await client.connect(new StdioClientTransport({command: process.execPath, args: [join(buyer, 'src/server.mjs')], env: {...process.env, ...w.env, NODE_V8_COVERAGE: seen}}));
    assert.deepEqual((await client.listTools()).tools.map(({name}) => name), ['dacs_search', 'dacs_get_listing', 'dacs_buy', 'dacs_purchase_status']);
    for (const [name, args] of calls) expectResult(await client.callTool({name, arguments: args}), listed, true);
    await client.close();
    const loaded = readdirSync(seen).flatMap(name => readJson(join(seen, name)).result.map(({url}) => url));
    for (const name of ['server.mjs', 'runtime.mjs']) assert.ok(loaded.includes(pathToFileURL(join(buyer, 'src', name)).href), `${name} is on the list`);
    assert.deepEqual(loaded.filter(url => walletParts.test(url)), []);
    w.assertUntouched();
  }
});
