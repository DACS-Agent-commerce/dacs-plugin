// Non-browser verification of the recorded-RPC enabled fixture, first-boot
// harness cleanup, evidence-recorder handoff, public chain-reader forwarding,
// and missing-protocol purchase refusal. SIMULATED chain/directory fixtures
// with recorded testnet observations; supplies no live testnet evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { ConfigError } from '../src/config.mjs';
import { tp1EndpointFromConfig } from '../src/sdk/switch-on.mjs';
import { UI_RESOURCES, uiHtml } from '../src/mcp/ui.mjs';
import { startChainFixture } from './fixtures/chain-server.mjs';
import { startDirectoryFixture } from './fixtures/directory-server.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { startHarness } from './helpers/harness.mjs';
import { linkedUser, seedSellerListing, toolRaw } from './helpers/flows.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { cleanupStack } from './helpers/overnight-acceptance-browser.mjs';
import { accountOf, capturedClient } from './helpers/switch-on-world.mjs';
import {
  RECORDED_RPC_ORIGIN,
  TP1_REVIEWED_BLOCK_TWO_HASH,
  assertShippedForm,
  enabledConfig,
  recorderNamespace,
  startEnabledRpcFixture,
} from './helpers/enabled-rpc.mjs';
import { startUiHost } from './helpers/mcp-ui-host.mjs';

const HTTP_MCP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NODE_MODULES = join(HTTP_MCP_ROOT, 'node_modules');

function listFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function activeTcpServers() {
  return process.getActiveResourcesInfo().filter((name) => name === 'TCPServerWrap').length;
}

test('a harness whose first start fails leaves no listening server or data directory', async (t) => {
  // Addition beyond the card: verifies partial first-boot cleanup in startHarness.
  const cleanups = cleanupStack();
  t.after(() => cleanups.run());
  const chain = await startChainFixture();
  cleanups.add('chain close', 5_000, () => chain.close());
  const directory = await startDirectoryFixture();
  cleanups.add('directory close', 5_000, () => directory.close());

  const tempRoot = mkdtempSync(join(tmpdir(), 'harness-first-boot-'));
  cleanups.add('temp root removal', 5_000, () => rmSync(tempRoot, { recursive: true, force: true }));

  const previousTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = tempRoot;
  const serversBefore = activeTcpServers();
  try {
    await assert.rejects(
      startHarness({ chain, directory, env: { DACS_OAUTH_COOKIE_KEYS: 'short' } }),
      (error) => error instanceof ConfigError && /DACS_OAUTH_COOKIE_KEYS.*32/.test(error.message),
    );
  } finally {
    if (previousTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpdir;
  }

  assert.equal(activeTcpServers(), serversBefore, 'failed first boot leaves no listening TCP server');
  assert.deepEqual(readdirSync(tempRoot), [], 'failed first boot removes the harness-owned data directory');

  // Caller-supplied DACS_DATA_DIR remains the caller's on a first-boot failure.
  const callerDir = mkdtempSync(join(tempRoot, 'caller-owned-'));
  await assert.rejects(
    startHarness({ chain, directory, env: { DACS_DATA_DIR: callerDir, DACS_OAUTH_COOKIE_KEYS: 'short' } }),
    (error) => error instanceof ConfigError && /DACS_OAUTH_COOKIE_KEYS.*32/.test(error.message),
  );
  assert.deepEqual(readdirSync(tempRoot), [relative(tempRoot, callerDir)], 'caller-supplied data dir is kept');
});

test('enabled fixture validity: captures, identity, limits, shipped form, recorder handoff and source import guard', async (t) => {
  assertShippedForm();

  // Addition beyond the card: product modules must never import the test RPC adapter.
  for (const file of listFiles(join(HTTP_MCP_ROOT, 'src'))) {
    const source = readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /enabled-rpc\.mjs/, `${relative(HTTP_MCP_ROOT, file)} must not import enabled-rpc.mjs`);
  }

  const cleanups = cleanupStack();
  t.after(() => cleanups.run());
  const chain = await startChainFixture();
  cleanups.add('chain close', 5_000, () => chain.close());
  const directory = await startDirectoryFixture();
  cleanups.add('directory close', 5_000, () => directory.close());
  const seller = createEphemeralWallet();
  const { locator } = seedSellerListing({ chain, directory }, seller, { listingId: 'validity-listing', price: '1.75', title: 'Fixture validity listing' });

  // A mismatched identity record or missing/tampered capture fails fixture construction.
  assert.throws(
    () => startEnabledRpcFixture({ chain, directory, record: { ...TP1_APPROVED_IDENTITY_RECORD, chainIdentity: '0'.repeat(64) }, locator }),
    /capture|chainIdentity|identity/i,
  );
  assert.throws(
    () => startEnabledRpcFixture({ chain, directory, record: TP1_APPROVED_IDENTITY_RECORD, locator, overrides: { block2: null } }),
    /block2|capture/i,
  );

  const fixture = startEnabledRpcFixture({ chain, directory, record: TP1_APPROVED_IDENTITY_RECORD, locator });
  const { purchaseClientNamespace } = capturedClient();
  const h = await startHarness({
    chain,
    directory,
    fetchImpl: fixture.fetchImpl,
    configure: enabledConfig(),
    appOptions: { purchaseClientNamespace, recorderNamespace },
  });
  cleanups.add('harness close', 15_000, () => h.close({ keepFixtures: true }));

  assert.equal(h.config.sdkPurchases, 'on');
  assert.equal(h.config.intentApproval, 'on');
  assert.equal(h.config.portalAutoAdvance, 'off');
  assert.equal(h.config.chain.network, 'demos-testnet');
  assert.equal(h.config.embeddedWalletTestnet.profile, 'held');
  assert.equal(h.config.tp1TransportAuthority, 'recorded-rpc');
  assert.equal(tp1EndpointFromConfig(h.config), `${RECORDED_RPC_ORIGIN}/`);
  assert.deepEqual(h.config.purchaseLimits, { maxUnpaidPerAccount: 23, maxUnpaidPerWallet: 23, maxStartsPerHour: 23 });
  assert.equal(h.app.services.switchOn.startupResult.ok, true);

  // Recorder handoff check: createApp must receive the recorder namespace so evidence ports build a recorder.
  const ports = h.app.services.switchOn.createSwitchOnEvidencePorts({ journal: h.app.services.clientJournal });
  assert.notEqual(ports.recorder, null, 'evidence ports must carry a built recorder');

  // Verify startup reads occurred in the boot phase and no RPC or storage response retained x-dacs-simulation.
  const bootReads = fixture.trace.filter((entry) => entry.phase === 'boot' && entry.kind === 'rpc');
  assert.ok(bootReads.length > 0, 'startup binding reads recorded in boot phase');
  assert.ok(
    fixture.trace.filter((entry) => entry.kind === 'rpc' || entry.kind === 'storage').every((entry) => entry.responseHadSimulationHeader === false),
    'no RPC or storage response retains x-dacs-simulation',
  );

  // Direct capture verification on the canonical HTTPS RPC origin.
  fixture.markPhase('capture-check');
  const postRpc = async (message, data = {}) => {
    const res = await fixture.fetchImpl(`${RECORDED_RPC_ORIGIN}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'nodeCall', params: [{ type: 'nodeCall', message, data }] }),
    });
    assert.equal(res.headers.get('x-dacs-simulation'), null);
    return { status: res.status, json: await res.json() };
  };
  const b0 = await postRpc('getBlockByNumber', { blockNumber: 0 });
  assert.deepEqual([b0.status, b0.json.result], [200, 400]);
  const g0 = await postRpc('getBlockByNumber', { blockNumber: '0' });
  assert.deepEqual([g0.status, g0.json.result, g0.json.response.hash], [200, 200, TP1_APPROVED_IDENTITY_RECORD.chainIdentity]);
  const b1 = await postRpc('getBlockByNumber', { blockNumber: 1 });
  assert.deepEqual([b1.status, b1.json.result, b1.json.response.content.previousHash], [200, 200, TP1_APPROVED_IDENTITY_RECORD.chainIdentity]);
  const b2 = await postRpc('getBlockByNumber', { blockNumber: 2 });
  assert.deepEqual([b2.status, b2.json.result, b2.json.response.content.previousHash, b2.json.response.hash],
    [200, 200, b1.json.response.hash, TP1_REVIEWED_BLOCK_TWO_HASH]);
  const net = await postRpc('getNetworkInfo', {});
  assert.deepEqual([net.status, net.json.result], [200, 200]);

  // Refusals: unknown origin, write RPC method, wrong storage locator, non-allowlisted directory path.
  await assert.rejects(fixture.fetchImpl('https://other.example.invalid/', { method: 'GET' }), /origin/i);
  await assert.rejects(postRpc('broadcastTransaction', { raw: '00' }), /write|read-only|refused/i);
  await assert.rejects(fixture.fetchImpl(`${RECORDED_RPC_ORIGIN}/storage-program/stor-${'0'.repeat(40)}`, { method: 'GET' }), /locator/i);
  await assert.rejects(fixture.fetchImpl(`${directory.url}/api/dacs/register`, { method: 'POST', body: '{}' }), /directory|refused/i);
});

test('a Listing is read back through the injected fetch, and a purchase without the Agreement mode is refused and leaves nothing behind', async (t) => {
  assertShippedForm();
  const cleanups = cleanupStack();
  t.after(() => cleanups.run());
  const chain = await startChainFixture();
  cleanups.add('chain close', 5_000, () => chain.close());
  const directory = await startDirectoryFixture();
  cleanups.add('directory close', 5_000, () => directory.close());
  const seller = createEphemeralWallet();
  const listingId = 'widget-click-listing';
  const { locator } = seedSellerListing({ chain, directory }, seller, { listingId, price: '1.75', title: 'Widget click fixture' });

  const fixture = startEnabledRpcFixture({ chain, directory, record: TP1_APPROVED_IDENTITY_RECORD, locator });
  const { services, purchaseClientNamespace } = capturedClient();
  const h = await startHarness({
    chain,
    directory,
    fetchImpl: fixture.fetchImpl,
    configure: enabledConfig(),
    appOptions: { purchaseClientNamespace, recorderNamespace },
  });
  cleanups.add('harness close', 15_000, () => h.close({ keepFixtures: true }));

  // Listing forwarding leg: runs the installed verifier (no verifier double injected).
  fixture.markPhase('listing');
  const listed = await toolRaw(h, null, 'get_listing', { listingId, version: 1, seller: seller.claim });
  assert.notEqual(listed.isError, true, 'get_listing must succeed through injected fetch');
  const checks = new Map(listed.structuredContent.checks.map((c) => [c.name, c.ok]));
  assert.equal(checks.get('chain-anchor-present'), true, 'chain-anchor-present passes');
  assert.equal(checks.get('chain-readback-equals-directory-detail'), true, 'chain-readback-equals-directory-detail passes');
  assert.equal(checks.get('chain-anchor-owner-is-seller'), true, 'chain-anchor-owner-is-seller passes');

  const listingTrace = fixture.trace.filter((entry) => entry.phase === 'listing');
  assert.ok(listingTrace.some((e) => e.kind === 'directory' && e.origin === directory.url && e.path === '/api/dacs/listings'),
    'listing phase read GET /api/dacs/listings on exact directory origin');
  assert.ok(listingTrace.some((e) => e.kind === 'directory' && e.origin === directory.url && e.path === `/api/dacs/listings/${listingId}/1`),
    'listing phase read GET /api/dacs/listings/<id>/<version> on exact directory origin');
  const blockZeroIndex = listingTrace.findIndex((e) => e.kind === 'rpc' && e.origin === RECORDED_RPC_ORIGIN && e.rpcMessage === 'getBlockByNumber' && e.blockNumber === 0);
  const blockOneIndex = listingTrace.findIndex((e) => e.kind === 'rpc' && e.origin === RECORDED_RPC_ORIGIN && e.rpcMessage === 'getBlockByNumber' && e.blockNumber === 1);
  assert.ok(blockZeroIndex !== -1 && blockOneIndex !== -1 && blockZeroIndex < blockOneIndex,
    'listing phase read numeric getBlockByNumber(0) then getBlockByNumber(1)');
  assert.ok(listingTrace.some((e) => e.kind === 'storage' && e.origin === RECORDED_RPC_ORIGIN && e.locator === locator),
    'listing phase read GET /storage-program/<locator> on recorded RPC origin');
  assert.ok(
    listingTrace.filter((e) => e.kind === 'rpc' || e.kind === 'storage').every((e) => e.responseHadSimulationHeader === false),
    'no listing-phase RPC or storage response retained x-dacs-simulation',
  );

  // Negative probe on the same harness: omitting protocol is refused with zero side effects.
  const buyer = await linkedUser(h);
  const accountId = accountOf(h, buyer);
  fixture.markPhase('purchase');
  const rowsBefore = databaseRows(h.app.db);
  const servicesBefore = services.length;
  const journalBefore = await h.app.services.clientJournal.entries();
  const txsBefore = h.chain.txs.size;
  const nonceBefore = h.chain.nonceOf(buyer.wallet.address);
  const traceBefore = fixture.trace.length;

  const toolResult = await toolRaw(h, buyer, 'prepare_purchase', { listingId, version: 1, seller: seller.claim, idempotencyKey: 'neg-probe-tool' });
  assert.equal(toolResult.isError, true, 'prepare_purchase without protocol is refused by schema');
  assert.match(toolResult.content[0].text, /protocol/i);

  await assert.rejects(
    h.app.services.purchases.prepare({ accountId, listingId, version: 1, seller: seller.claim, idempotencyKey: 'neg-probe-facade' }),
    { code: 'agreement_mode_required', message: 'a purchase must name protocol dacs-sr2-wallet-agreement; nothing was prepared, signed or sent' },
  );

  assert.equal(databaseRows(h.app.db), rowsBefore, 'negative probe changes no database row');
  assert.equal(services.length, servicesBefore, 'negative probe opens no buyer session');
  assert.deepEqual(await h.app.services.clientJournal.entries(), journalBefore, 'negative probe writes no journal entry');
  assert.equal(h.chain.txs.size, txsBefore, 'negative probe sends no transaction');
  assert.equal(h.chain.nonceOf(buyer.wallet.address), nonceBefore, 'negative probe changes no buyer nonce');
  assert.equal(fixture.trace.length, traceBefore, 'negative probe makes no RPC or directory request');
});

test('UI host server serves the full browser bridge import graph, applies CSP and injects the refusing wallet provider before the UI script', async (t) => {
  const host = await startUiHost({ nodeModules: NODE_MODULES });
  t.after(() => host.close());

  const hostRes = await fetch(host.url);
  assert.equal(hostRes.status, 200);
  const hostHtml = await hostRes.text();
  const mapMatch = /<script type="importmap">([\s\S]*?)<\/script>/.exec(hostHtml);
  assert.ok(mapMatch, 'host page includes an import map');
  const { imports } = JSON.parse(mapMatch[1]);
  for (const required of ['@modelcontextprotocol/ext-apps/app-bridge', '@modelcontextprotocol/client', '@modelcontextprotocol/core', 'zod/v4']) {
    assert.ok(imports[required], `import map includes ${required}`);
  }
  for (const [spec, mapped] of Object.entries(imports)) {
    const modRes = await fetch(new URL(mapped, host.url));
    assert.equal(modRes.status, 200, `${spec} served`);
    assert.match(modRes.headers.get('content-type') ?? '', /javascript/i, `${spec} served with JS MIME type`);
  }

  const statusResource = UI_RESOURCES[1];
  const frameUrl = host.registerFrame(uiHtml(statusResource), statusResource.ui.csp);
  const frameRes = await fetch(frameUrl);
  assert.equal(frameRes.status, 200);
  const cspHeader = frameRes.headers.get('content-security-policy') ?? '';
  assert.match(cspHeader, /connect-src 'none'/);
  assert.match(cspHeader, /script-src[^;]*'unsafe-inline'/);
  const frameHtml = await frameRes.text();
  const providerIndex = frameHtml.indexOf('window.__demosProviderCaptured');
  const bridgeIndex = frameHtml.indexOf("rpc('ui/initialize'");
  assert.ok(providerIndex !== -1 && bridgeIndex !== -1 && providerIndex < bridgeIndex,
    'refusing wallet provider script is injected before the served UI inline script');
  assert.match(frameHtml, /wallet_request_refused/);
  assert.match(frameHtml, /window\.__walletRequests/);
});
