// Retained acceptance for the purchase widget's "Open wallet approval" button:
// each ordinary mouse click sends exactly one ui/open-link with that purchase's
// returned approvalUrl, in reused and freshly mounted frames, with zero
// served-frame wallet-provider requests and no extra bridge messages.
//
// In-process MCP Apps UI host (test/helpers/mcp-ui-host.mjs, official ext-apps
// AppBridge); NOT ChatGPT's renderer. Recorded TP-1 observations over SIMULATED
// chain/directory fixtures (test/helpers/enabled-rpc.mjs, with
// x-dacs-simulation stripped only inside the test adapter); NOT live testnet
// evidence.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { getToolUiResourceUri } from '@modelcontextprotocol/ext-apps/app-bridge';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { startUiHost } from '../helpers/mcp-ui-host.mjs';
import { startHarness } from '../helpers/harness.mjs';
import { startChainFixture } from '../fixtures/chain-server.mjs';
import { startDirectoryFixture } from '../fixtures/directory-server.mjs';
import { linkedUser, toolRaw, seedSellerListing } from '../helpers/flows.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { databaseRows } from '../helpers/database-rows.mjs';
import { browserPrerequisites, cleanupStack, launchBrowser } from '../helpers/overnight-acceptance-browser.mjs';
import { unique } from '../helpers/overnight-acceptance-flows.mjs';
import { accountOf, capturedClient } from '../helpers/switch-on-world.mjs';
import { fixtureVerifier } from '../helpers/admitted-session.mjs';
import {
  RECORDED_RPC_ORIGIN,
  assertShippedForm,
  enabledConfig,
  recorderNamespace,
  startEnabledRpcFixture,
} from '../helpers/enabled-rpc.mjs';

assertShippedForm();

const NODE_MODULES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules');
const SAME_FRAME_ATTEMPTS = 12;
const FRESH_FRAME_ATTEMPTS = 8;
const DOM_TIMEOUT_MS = 5_000;
const root = cleanupStack();
let h;
let fixture;
let capturedServices;
let host;
let page;
const pageErrors = [];
let html;
let csp;
let buyer;
let seller;
let probeResult;
// What the browser context did beside the host page: other pages it opened, and requests under /portal/. Only counted, since an address can hold a token.
const browserActivity = { pages: 0, portalRequests: 0 };
const listingId = 'widget-click-listing';

async function runListingLeg({ chain, directory, locator }) {
  const listingFixture = startEnabledRpcFixture({ chain, directory, record: TP1_APPROVED_IDENTITY_RECORD, locator });
  const { purchaseClientNamespace } = capturedClient();
  const listingHarness = await startHarness({
    chain,
    directory,
    fetchImpl: listingFixture.fetchImpl,
    configure: enabledConfig(),
    appOptions: { purchaseClientNamespace, recorderNamespace },
  });
  try {
    listingFixture.markPhase('listing');
    const listed = await toolRaw(listingHarness, null, 'get_listing', { listingId, version: 1, seller: seller.claim });
    assert.notEqual(listed.isError, true, 'get_listing must succeed through injected fetch');
    const checks = new Map(listed.structuredContent.checks.map((c) => [c.name, c.ok]));
    assert.equal(checks.get('chain-anchor-present'), true, 'chain-anchor-present passes');
    assert.equal(checks.get('chain-readback-equals-directory-detail'), true, 'chain-readback-equals-directory-detail passes');
    assert.equal(checks.get('chain-anchor-owner-is-seller'), true, 'chain-anchor-owner-is-seller passes');

    const listingTrace = listingFixture.trace.filter((entry) => entry.phase === 'listing');
    assert.ok(listingTrace.some((e) => e.kind === 'directory' && e.origin === directory.url && e.path === '/api/dacs/listings'),
      'listing phase read GET /api/dacs/listings on exact directory origin');
    assert.ok(listingTrace.some((e) => e.kind === 'directory' && e.origin === directory.url && e.path === `/api/dacs/listings/${listingId}/1`),
      'listing phase read GET /api/dacs/listings/<id>/<version> on exact directory origin');
    const b0 = listingTrace.findIndex((e) => e.kind === 'rpc' && e.origin === RECORDED_RPC_ORIGIN && e.rpcMessage === 'getBlockByNumber' && e.blockNumber === 0);
    const b1 = listingTrace.findIndex((e) => e.kind === 'rpc' && e.origin === RECORDED_RPC_ORIGIN && e.rpcMessage === 'getBlockByNumber' && e.blockNumber === 1);
    assert.ok(b0 !== -1 && b1 !== -1 && b0 < b1, 'listing phase read numeric getBlockByNumber(0) then getBlockByNumber(1)');
    assert.ok(listingTrace.some((e) => e.kind === 'storage' && e.origin === RECORDED_RPC_ORIGIN && e.locator === locator),
      'listing phase read GET /storage-program/<locator> on recorded RPC origin');
    assert.ok(
      listingTrace.filter((e) => e.kind === 'rpc' || e.kind === 'storage').every((e) => e.responseHadSimulationHeader === false),
      'no listing-phase RPC or storage response retained x-dacs-simulation',
    );
  } finally {
    await listingHarness.close({ keepFixtures: true });
  }
}

before(async () => {
  assert.deepEqual(browserPrerequisites(), [], 'browser prerequisites');
  const chain = await startChainFixture();
  root.add('chain close', 5_000, () => chain.close());
  const directory = await startDirectoryFixture();
  root.add('directory close', 5_000, () => directory.close());
  seller = createEphemeralWallet();
  const { listing, locator } = seedSellerListing({ chain, directory }, seller, { listingId, price: '1.75', title: 'Widget click fixture', publicEndpoint: 'https://seller.example' });

  // T2x: installed verifier leg (no verifier double).
  await runListingLeg({ chain, directory, locator });

  // Purchase harness with fixture verifier double and recorded-capture RPC fixture.
  fixture = startEnabledRpcFixture({ chain, directory, record: TP1_APPROVED_IDENTITY_RECORD, locator });
  const { purchaseClientNamespace, services } = capturedClient();
  capturedServices = services;
  h = await startHarness({
    chain,
    directory,
    fetchImpl: fixture.fetchImpl,
    configure: enabledConfig(),
    appOptions: {
      purchaseClientNamespace,
      recorderNamespace,
      listingVerifierFactory: () => fixtureVerifier([], { getOffer: () => ({ listing, seller: seller.claim, payee: seller.address }) }),
    },
  });
  root.add('harness close', 15_000, () => h.close({ keepFixtures: true }));

  const ports = h.app.services.switchOn.createSwitchOnEvidencePorts({ journal: h.app.services.clientJournal });
  assert.notEqual(ports.recorder, null, 'evidence ports must carry a built recorder');

  buyer = await linkedUser(h);
  const accountId = accountOf(h, buyer);

  // F15 negative probe: omitting protocol is refused with zero side effects.
  fixture.markPhase('negative-probe');
  const rowsBefore = databaseRows(h.app.db);
  const servicesBefore = capturedServices.length;
  const journalBefore = await h.app.services.clientJournal.entries();
  const txsBefore = h.chain.txs.size;
  const nonceBefore = h.chain.nonceOf(buyer.wallet.address);
  const traceBefore = fixture.trace.length;

  const refusedTool = await toolRaw(h, buyer, 'prepare_purchase', { listingId, version: 1, seller: seller.claim, idempotencyKey: unique('widget-neg') });
  assert.equal(refusedTool.isError, true, 'prepare_purchase without protocol is refused by schema');
  assert.match(refusedTool.content[0].text, /protocol/i);
  await assert.rejects(
    h.app.services.purchases.prepare({ accountId, listingId, version: 1, seller: seller.claim, idempotencyKey: unique('widget-neg-facade') }),
    { code: 'agreement_mode_required', message: 'a purchase must name protocol dacs-sr2-wallet-agreement; nothing was prepared, signed or sent' },
  );
  assert.equal(databaseRows(h.app.db), rowsBefore, 'negative probe changes no database row');
  assert.equal(capturedServices.length, servicesBefore, 'negative probe opens no buyer session');
  assert.deepEqual(await h.app.services.clientJournal.entries(), journalBefore, 'negative probe writes no journal entry');
  assert.equal(h.chain.txs.size, txsBefore, 'negative probe sends no transaction');
  assert.equal(h.chain.nonceOf(buyer.wallet.address), nonceBefore, 'negative probe changes no buyer nonce');
  assert.equal(fixture.trace.length, traceBefore, 'negative probe makes no RPC or directory request');

  // G8 enabled positive probe before any browser mount.
  fixture.markPhase('purchase');
  probeResult = await toolRaw(h, buyer, 'prepare_purchase', {
    listingId,
    version: 1,
    seller: seller.claim,
    idempotencyKey: unique('widget-probe'),
    protocol: 'dacs-sr2-wallet-agreement',
  });
  assert.notEqual(probeResult.isError, true, 'positive probe prepare_purchase succeeds');
  assert.equal(typeof probeResult.structuredContent.approvalUrl, 'string', 'positive probe returns approvalUrl');
  const probeStatus = await toolRaw(h, buyer, 'get_purchase_status', { operationId: probeResult.structuredContent.operationId });
  assert.notEqual(probeStatus.isError, true, 'positive probe get_purchase_status succeeds');
  assert.equal(probeStatus.structuredContent.operationId, probeResult.structuredContent.operationId);
  assert.equal(probeStatus.structuredContent.status, probeResult.structuredContent.status);
  const purchaseTrace = fixture.trace.filter((e) => e.phase === 'purchase' && e.kind === 'rpc');
  const pb0 = purchaseTrace.findIndex((e) => e.rpcMessage === 'getBlockByNumber' && e.blockNumber === 0);
  const pb1 = purchaseTrace.findIndex((e) => e.rpcMessage === 'getBlockByNumber' && e.blockNumber === 1);
  const pb2 = purchaseTrace.findIndex((e) => e.rpcMessage === 'getBlockByNumber' && e.blockNumber === 2);
  assert.ok(pb0 !== -1 && pb1 !== -1 && pb0 < pb1, 'purchase phase read numeric block 0 then block 1');
  assert.ok(pb2 !== -1, 'purchase phase read block 2');

  const client = new Client({ name: 'widget-click', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(h.mcpUrl)));
  try {
    const { tools } = await client.listTools();
    const uri = getToolUiResourceUri(tools.find((x) => x.name === 'prepare_purchase'));
    const { contents } = await client.readResource({ uri });
    html = contents[0].text;
    csp = contents[0]._meta?.ui?.csp;
  } finally {
    await client.close();
  }
  host = await startUiHost({ nodeModules: NODE_MODULES });
  root.add('host server close', 10_000, () => host.close());
  const { browser } = await launchBrowser(root);
  const context = await browser.newContext();
  root.add('context close', 10_000, () => context.close());
  page = await context.newPage();
  // Registered after the host page, so any page counted here was opened by something else.
  context.on('page', () => { browserActivity.pages += 1; });
  context.on('request', (request) => { if (new URL(request.url()).pathname.startsWith('/portal/')) browserActivity.portalRequests += 1; });
  page.on('pageerror', (error) => pageErrors.push(String(error?.message ?? error)));
  await page.goto(host.url);
  await page.waitForFunction(() => window.__hostReady === true, null, { timeout: 10_000 });
});
after(async () => root.run());

async function mount() {
  const url = host.registerFrame(html, csp);
  const frameId = await page.evaluate(([u, ms]) => window.__host.mount(u, ms), [url, 10_000]);
  const frame = page.frames().find((f) => f.url() === url);
  await frame.evaluate(() => {
    window.__clicks = 0;
    window.__otherClicks = 0;
    window.__renders = 0;
    window.addEventListener('click', (e) => {
      if (e.target.closest?.('button[data-link]')) window.__clicks += 1;
      else window.__otherClicks += 1;
    }, true);
    const app = document.getElementById('app');
    if (app) new MutationObserver(() => { window.__renders += 1; }).observe(app, { childList: true });
  });
  return { frame, frameId };
}

// The server keeps at most eight prepared purchases per account, so another buyer takes over there. The probe is the first.
let preparedForBuyer = 1;
// The purchases prepared for the clicks, each with its buyer. An approvalUrl holds a token, so no message prints one.
const purchases = [];
async function preparePurchase() {
  if (preparedForBuyer === 8) {
    buyer = await linkedUser(h);
    preparedForBuyer = 0;
  }
  preparedForBuyer += 1;
  const prepared = await toolRaw(h, buyer, 'prepare_purchase', {
    listingId,
    version: 1,
    seller: seller.claim,
    idempotencyKey: unique('widget-click'),
    protocol: 'dacs-sr2-wallet-agreement',
  });
  assert.notEqual(prepared.isError, true, 'prepare_purchase succeeds');
  const { operationId, status, approvalUrl } = prepared.structuredContent;
  purchases.push({ user: buyer, operationId, status, approvalUrl });
  return prepared;
}

/** After the clicks, each of `clicked` still has the status that prepare_purchase answered. */
async function assertStatusesKept(clicked) {
  for (const [i, { user, operationId, status }] of clicked.entries()) {
    const answer = await toolRaw(h, user, 'get_purchase_status', { operationId });
    assert.notEqual(answer.isError, true, `get_purchase_status of purchase ${i} succeeds after the clicks`);
    assert.deepEqual([answer.structuredContent.operationId, answer.structuredContent.status], [operationId, status], `purchase ${i} keeps its status`);
  }
}

async function attempt({ frame, frameId }, supplied = null) {
  const prepared = supplied ?? await preparePurchase();
  await page.evaluate(([r, id]) => window.__host.sendToolResult(r, id), [prepared, frameId]);
  await frame.waitForFunction((m) => document.getElementById('app')?.innerText.includes(m), `Purchase ${prepared.structuredContent.operationId}`, { timeout: DOM_TIMEOUT_MS });
  const counters = async () => ({
    ...(await frame.evaluate(() => ({
      clicks: window.__clicks,
      otherClicks: window.__otherClicks,
      renders: window.__renders,
      walletRequests: Array.isArray(window.__walletRequests) ? window.__walletRequests.length : 0,
    }))),
    openLinks: await page.evaluate(() => window.__host.openLinks.length),
    frameMessages: await page.evaluate((id) => window.__host.messages.filter((m) => m.frameId === id).length, frameId),
    txs: h.chain.txs.size,
    nonce: h.chain.nonceOf(buyer.wallet.address),
    sessions: capturedServices.length,
    ...browserActivity,
  });
  const start = await counters();
  const button = frame.locator('button[data-link]').filter({ hasText: 'Open wallet approval' });
  const handle = await button.elementHandle();
  const deadlineAt = performance.now() + DOM_TIMEOUT_MS;
  await button.click();
  // Wait through the full monotonic 5,000 ms deadline so late duplicates are observed.
  const remaining = Math.max(0, Math.ceil(deadlineAt - performance.now()));
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  const end = await counters();
  const connected = await handle.evaluate((b) => b.isConnected).catch(() => 'unknown');
  await handle.dispose();
  const openLinks = end.openLinks - start.openLinks;
  const newMethods = await page.evaluate(
    ([id, from]) => window.__host.messages.filter((m) => m.frameId === id).slice(from).map((m) => m.method),
    [frameId, start.frameMessages],
  );
  const outcome = openLinks === 0 ? 'timeout' : 'open_link';
  const exact = openLinks === 1 && (await page.evaluate(() => window.__host.openLinks.at(-1))) === prepared.structuredContent.approvalUrl;
  return {
    outcome,
    exact,
    clicks: end.clicks - start.clicks,
    otherClicks: end.otherClicks - start.otherClicks,
    renders: end.renders - start.renders,
    openLinks,
    nonOpenLinkMessages: newMethods.filter((m) => m !== 'ui/open-link').length,
    walletRequests: end.walletRequests - start.walletRequests,
    txs: end.txs - start.txs,
    nonceDelta: end.nonce - start.nonce,
    sessionsDelta: end.sessions - start.sessions,
    pagesOpened: end.pages - start.pages,
    portalRequests: end.portalRequests - start.portalRequests,
    connected,
  };
}

test('browser bridge module-load smoke loads AppBridge and PostMessageTransport without errors', async () => {
  const ready = await page.evaluate(() => ({
    hostReady: window.__hostReady,
    appBridge: typeof window.__hostBridgeExports?.AppBridge,
    postMessageTransport: typeof window.__hostBridgeExports?.PostMessageTransport,
    mount: typeof window.__host?.mount,
    sendToolResult: typeof window.__host?.sendToolResult,
  }));
  assert.deepEqual(pageErrors, [], 'no pageerror during host module load');
  assert.deepEqual(ready, {
    hostReady: true,
    appBridge: 'function',
    postMessageTransport: 'function',
    mount: 'function',
    sendToolResult: 'function',
  });
});

test(`${SAME_FRAME_ATTEMPTS + FRESH_FRAME_ATTEMPTS} mouse clicks on "Open wallet approval" each send exactly one ui/open-link with the returned URL`, { timeout: 300_000 }, async (t) => {
  const results = [];
  const first = purchases.length;
  const same = await mount();
  for (let i = 0; i < SAME_FRAME_ATTEMPTS; i += 1) results.push({ frame: 'same', ...(await attempt(same)) });
  for (let i = 0; i < FRESH_FRAME_ATTEMPTS; i += 1) {
    // Take the earlier frames away: a click after a scroll can still land in the frame that was there before.
    await page.evaluate(() => document.getElementById('frames').replaceChildren());
    results.push({ frame: 'fresh', ...(await attempt(await mount())) });
  }
  const timeouts = results.filter((r) => r.outcome === 'timeout');
  t.diagnostic(`attempts ${results.length}; open-link ${results.length - timeouts.length}; timeouts ${timeouts.length}`);
  for (const [i, r] of results.entries()) {
    if (r.outcome !== 'open_link' || !r.exact || r.clicks !== 1 || r.openLinks !== 1 || r.walletRequests !== 0 || r.nonOpenLinkMessages !== 0 || r.pagesOpened !== 0 || r.portalRequests !== 0) {
      t.diagnostic(`attempt ${i} (${r.frame} frame): ${JSON.stringify(r)}`);
    }
  }
  assert.deepEqual(timeouts, [], 'a mouse click produced no ui/open-link within 5 s (counts above)');
  assert.ok(
    results.every((r) => r.exact && r.clicks === 1 && r.openLinks === 1 && r.walletRequests === 0 && r.nonOpenLinkMessages === 0 && r.txs === 0 && r.nonceDelta === 0 && r.sessionsDelta === 0),
    'every click reached the button once, sent only one ui/open-link with the exact approval URL, made zero wallet requests and sent nothing',
  );
  assert.equal(results.filter((r) => r.pagesOpened !== 0 || r.portalRequests !== 0).length, 0, 'no click opened another page or popup, or requested anything under /portal/');
  // Different approval URLs make the exact match above name the purchase of each click.
  const clicked = purchases.slice(first), attempts = SAME_FRAME_ATTEMPTS + FRESH_FRAME_ATTEMPTS;
  assert.deepEqual([clicked.length, new Set(clicked.map(({ approvalUrl }) => approvalUrl)).size], [attempts, attempts], 'the approval URLs of all attempts are pairwise distinct');
  await assertStatusesKept(clicked);
});

test('two mounted frames keep two purchases isolated and open only their own approval URLs', { timeout: 300_000 }, async (t) => {
  const frameA = await mount();
  const frameB = await mount();
  const purchaseA = await preparePurchase();
  const purchaseB = await preparePurchase();
  assert.notEqual(purchaseA.structuredContent.operationId, purchaseB.structuredContent.operationId);
  const urlsDistinct = purchaseA.structuredContent.approvalUrl !== purchaseB.structuredContent.approvalUrl;
  assert.equal(urlsDistinct, true, 'two purchases carry distinct approval URLs');

  const resA = await attempt(frameA, purchaseA);
  const resB = await attempt(frameB, purchaseB);
  t.diagnostic(`isolation A: ${JSON.stringify(resA)}`);
  t.diagnostic(`isolation B: ${JSON.stringify(resB)}`);
  for (const [label, r] of [['A', resA], ['B', resB]]) {
    assert.equal(r.outcome, 'open_link', `frame ${label} opened a link`);
    assert.equal(r.exact, true, `frame ${label} opened its own exact approval URL`);
    assert.equal(r.clicks, 1, `frame ${label} recorded one click`);
    assert.equal(r.openLinks, 1, `frame ${label} dispatched exactly one ui/open-link`);
    assert.equal(r.walletRequests, 0, `frame ${label} made zero wallet requests`);
    assert.equal(r.nonOpenLinkMessages, 0, `frame ${label} sent only ui/open-link messages`);
    assert.equal(r.txs, 0, `frame ${label} sent no chain transaction`);
    assert.equal(r.nonceDelta, 0, `frame ${label} changed no buyer nonce`);
    assert.equal(r.sessionsDelta, 0, `frame ${label} opened no extra session`);
    assert.deepEqual([r.pagesOpened, r.portalRequests], [0, 0], `frame ${label} opened no other page and requested nothing under /portal/`);
  }
  await assertStatusesKept(purchases.slice(-2));
});
