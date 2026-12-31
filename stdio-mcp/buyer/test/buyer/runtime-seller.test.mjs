// Purchases through the real server and the real factory against a scripted seller, up to the recorded order. The purchase switch is open in this
// file. A row that also needs the held one runs once more in a second process of this file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setTimeout as later } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const isHeld = process.env.DACS_TEST_SELLER_SWITCH === 'held';
Object.assign(process.env, { NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1', DACS_TEST_FACTORY_SWITCH: isHeld ? 'held' : 'open',
  DACS_TEST_CLIENT_STATE_FILE: fileURLToPath(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))) });
await import(isHeld ? '../helpers/held-switch.mjs' : '../helpers/activation-hook.mjs');
// This one comes before the world, whose own double of the whole connector then stays out.
const network = await import('../helpers/seller-connector-hook.mjs');
await import('../helpers/client-hold-hook.mjs');
const { entry } = await import('../helpers/keystore-entry-hook.mjs');
const { construction } = await import('../helpers/construction-observer-hook.mjs');
const { createFactoryWorld, DEM, LISTING_ID, SELLER, SELLER_ORIGIN, settle } = await import('../helpers/factory-world.mjs');
const { noteSellerRequests, observeStart } = await import('../helpers/observed-start.mjs');
const { countRequests, effectsOf, filesUnder } = await import('../helpers/world-effects.mjs');
const { runInSecondProcess } = await import('../helpers/second-process.mjs');
const { MARKER, MOST, shortenLimit } = await import('../helpers/bad-answer.mjs');
const { createShownListing, MARKER_LOCATOR, revocationOf } = await import('../helpers/shown-listing.mjs');
const { signedListing } = await import('../helpers/start-seller.mjs');
const { expectResult } = await import('../helpers/tool-client.mjs');
const { row: listingRow } = await import('./fixtures/listing.mjs');
const { canonicalize, fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_HEADER, DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { STDIO_PURCHASE_ACTIVATION } = await import('../../src/activation.mjs');
const { listingPortFor } = await import('../../src/runtime.mjs');

assert.equal(STDIO_PURCHASE_ACTIVATION, isHeld ? 'held' : 'testnet-tp1');

/** A world with the client's own seller connector, and `seen()`: what happened in it since its start or since the last `mark()`. */
async function sellerWorld(t, options = {}) {
  const asked = countRequests(), w = await createFactoryWorld(t, { connector: 'real', ...asked, ...options });
  let before;
  const now = () => effectsOf(w, { entry, asked, network }), mark = () => { before = now(); construction.clear(); };
  mark();
  return { ...w, asked, mark, seen: () => Object.fromEntries(Object.entries(now()).map(([name, count]) => [name, count - before[name]])) };
}
/** The key under which the adapter saves the first purchase of a Listing. */
const firstKeyOf = ({ listingId, version, seller }) => `stdio-first:${createHash('sha256').update(JSON.stringify([listingId, version, seller])).digest('hex')}`;
const NOTHING = { openings: 0, pages: 0, messageSignatures: 0, transactionSignatures: 0, nodeRequests: 0, directoryRequests: 0, sellerRequests: 0, broadcasts: 0 };

test('with stdio held and the SDK admitted, session signing and retained-byte egress are refused and dacs_buy refuses before any approval', async t => {
  const code = 'funded_purchase_unavailable';
  if (isHeld) {
    const w = await sellerWorld(t), call = await w.serverTools(), files = filesUnder(w.dir);
    expectResult(await call('dacs_buy', w.request), { code }, true);
    assert.deepEqual([w.seen(), construction.gets.length, filesUnder(w.dir)], [NOTHING, 0, files]);

    const { adapter, readers } = await w.factory.get();
    w.mark();
    const refused = await settle(adapter.buy(w.request));
    assert.equal(refused.code, code, refused.error?.message);
    assert.deepEqual([w.seen(), readers.operationByKey(firstKeyOf(w.request)), w.reserved()], [NOTHING, null, []]);
    return;
  }
  // With the open switch the server asks its factory once, checks the same Listing and shows it to the person, who declines here.
  const answers = ['deny', 'approve', 'deny'], w = await sellerWorld(t, { answer: ({ number }) => answers[number - 1] }), call = await w.serverTools();
  const { structuredContent: shown } = await call('dacs_buy', w.request);
  assert.deepEqual([shown.outcome.code, construction.gets.length, w.seen().pages], ['approval_declined', 1, 1], JSON.stringify(shown));
  await call.close();
  w.mark();
  // The factory's own adapter opens the wallet once for the same purchase after a yes, and its first request leaves. The order itself is declined.
  const { adapter, readers } = await w.factory.get(), { value: ended } = await settle(adapter.buy({ ...w.request, newPurchase: true }));
  await Promise.allSettled(w.visits);
  const { openings, pages, transactionSignatures } = w.seen();
  assert.deepEqual([ended?.outcome.code, openings, pages, transactionSignatures], ['approval_declined', 1, 2, 0]);
  assert.equal(readers.operationByKey(firstKeyOf(w.request)).id, shown.purchaseId, 'a first purchase is saved under this key');
  assert.deepEqual([network.requests[0].path, network.requests[0].sent], [DACS_SELLER_SESSION_PATHS.begin, true]);
  await runInSecondProcess(t, import.meta.url, { DACS_TEST_SELLER_SWITCH: 'held' });
});

let started;
/** One whole Start up to the recorded order. The three rows below read the same notes of it. */
const wholeStart = t => started ??= observeStart(t);
const namesOf = (events, ...kinds) => events.filter(({ what }) => kinds.includes(what)).map(({ what, name, pass }) => [pass, name === undefined ? what : `${what} ${name}`]);

test("the SDK bridge's exact CREATE uses its anchorJournal view for preview and one send, then adopts the signed record as native-read-visible", async t => {
  const start = await wholeStart(t);
  // The start is over here. The payment step that follows gets no fee from the node, so it stops before its page.
  assert.deepEqual([start.view?.status, start.view?.outcome.class, start.pages.length], ['awaiting_approval', 'unknown', 2], JSON.stringify(start.view ?? start.error?.code));
  const { operation, previews: [{ content }] } = start, { anchorReceipt } = operation.state.protocol.agreement;
  // The preview and the page come between the two passes. The permit, the send and the one use of the key are in the second.
  assert.deepEqual(namesOf(start.events, 'preview', 'page', 'permit', 'request', 'key').slice(1),
    [[0, 'preview'], [0, 'page anchor'], [2, 'permit'], [2, 'request sendTransaction'], [2, 'key sign'], [2, 'key confirmTx'], [2, 'key broadcastTx']]);
  assert.deepEqual([start.previews.length, start.permits.length, start.sends.length, start.sends[0][1].paidApproval === start.permits[0]], [1, 1, 1, true]);
  assert.deepEqual([start.signatures.transactions, start.confirms, start.broadcasts, start.passes.length], [1, 1, 1, 2]);
  assert.ok(start.pages[1].html.includes(sha256Hex(canonicalize(content)).slice(0, 16)), 'the page shows the digest of exactly this content');
  const slots = Object.entries(start.saved.useIntents[operation.id]).filter(([, { writeState }]) => writeState);
  assert.deepEqual(slots.map(([name, { writeState }]) => [name, writeState]), [['1:anchor-create', 'issued']], 'the write is claimed once');

  // The bridge wrote through the view of the wallet's own journal. That journal has the one signed CREATE of this purchase, as the bridge read it back.
  assert.deepEqual([start.journals, start.isWalletJournal], [1, true]);
  const kept = start.walletRows.filter(({ anchorReceipt: receipt, observation }) => receipt || observation), creates = start.walletRows.filter(({ kind }) => kind === 'create');
  assert.deepEqual(kept.map(({ observation, stage, hash }) => [observation, stage, hash]), [['native-read-visible', 'broadcast-accepted', anchorReceipt.transactionRef.value]]);
  assert.equal(new Set(creates.map(({ artifactHash }) => artifactHash)).size, 1);
  const [{ signedTransaction: { content: signed } }] = kept, { metadata } = signed.data[1];
  assert.deepEqual([metadata.logicalAddress, metadata.contentHash], [fixedPriceAgreementLogicalAddress(operation.terms.protocol.jobId), operation.state.protocol.agreement.hash]);
  assert.equal(canonicalize(signed.data[1]), canonicalize(start.sends[0][0].params[0].transaction.content.data[1]), 'the signed record is the one that was shown and sent');
});

test('the wired Start admits seller begin, bootstrap, identity, context and plan requests inside one live effect pass', async t => {
  const { events, passes } = await wholeStart(t);
  const planned = ['begin', 'description', 'bootstrap', 'identity', 'agreements/context/challenge', 'agreements/context', 'agreements/state', 'agreements/proposals', 'agreements/state', 'agreements/state'];
  const resumed = ['agreements/state', 'agreements/state', 'commitments'];
  assert.deepEqual(namesOf(events, 'seller'), [...planned.map(name => [1, `seller ${name}`]), ...resumed.map(name => [2, `seller ${name}`])]);
  assert.equal(passes.length, 2);
});

test('the order is sent once with the fee limit that the client named for it', async t => {
  const start = await wholeStart(t), { events, limits: [limit], operation } = start;
  // The client reads the wallet's nonce once from the chain before the purchase is saved.
  const nonces = events.filter(({ what, name }) => what === 'node' && name === 'getAddressNonce').map(({ isSaved }) => isSaved);
  assert.deepEqual([nonces[0], nonces.slice(1).every(Boolean)], [false, true]);
  // The client's own transport sends the order: each send follows its question to the wallet's authority, and there is no other one.
  const isSend = ({ what, name }) => what === 'key' || ['confirmTx', 'broadcastTx'].includes(name);
  assert.deepEqual(namesOf(events.filter(isSend), 'key', 'node'), [[2, 'key sign'], [2, 'key confirmTx'], [2, 'node confirmTx'], [2, 'key broadcastTx'], [2, 'node broadcastTx']]);
  assert.deepEqual([start.signatures.transactions, start.confirms, start.broadcasts], [1, 1, 1]);
  assert.ok(start.walletRows.some(({ kind, state }) => kind === 'create' && state === 'dispatch-acknowledged'), 'the send is in the journal of that transport');
  // One number everywhere, as text: the client's, the preview's, the page's, the send pass's and the saved approval's.
  assert.match(limit, /^[1-9][0-9]*$/);
  const shown = /Fee limit for this write<\/td><td>([^<]+)</.exec(start.pages[1].html)?.[1], [whole, rest] = [BigInt(limit) / DEM, BigInt(limit) % DEM];
  assert.equal(rest, 0n, 'the node of this world asks for whole amounts');
  assert.deepEqual([start.previews[0].content.content.feeCeilingOs, shown, start.passes[1], start.saved.useIntents[operation.id]['1:anchor-create'].materialHashes.feeCeilingOs],
    [limit, `${whole} DEM`, limit, sha256Hex(canonicalize(limit))]);
});

test('a purchase talks only to the endpoint of its verified Listing, never to one the Directory names', async t => {
  const elsewhere = 'https://other-seller.example.com', named = { publicEndpoint: elsewhere, endpoint: elsewhere, sellerEndpoint: elsewhere };
  let world;
  const start = await observeStart(t, { onWorld(w) { world = w; network.sellers.set(elsewhere, { routes: {} }); t.after(() => network.sellers.delete(elsewhere)); }, directory({ pathname }) {
    if (!pathname.startsWith('/api/dacs/sellers/') && pathname !== '/api/dacs/listings') return undefined;
    const summary = { ...listingRow(world.listing, { anchor: { kind: 'storage-program', locator: world.locator }, catalogObservedAt: world.clock.now() - 3_600_000, offering: { title: world.listing.offering.title }, pricing: { kind: 'fixed' } }), ...named };
    return Response.json(pathname === '/api/dacs/listings' ? { ...named, listings: [summary] } : { ...named, identity: world.listing.seller.identity, reputation: { ...named }, deals: [], listings: [summary] });
  } });
  assert.deepEqual([start.view?.status, world.listing.seller.publicEndpoint], ['awaiting_approval', SELLER_ORIGIN], JSON.stringify(start.view ?? start.error?.code));
  assert.ok(network.requests.length > 0 && network.requests.every(({ sent }) => sent));
  assert.deepEqual([...new Set(network.requests.map(({ origin }) => origin))], [SELLER_ORIGIN]);
});

const BEGIN = `POST ${DACS_SELLER_SESSION_PATHS.begin}`, DESCRIPTION = 'GET /.well-known/dacs-seller.json';
/** Each reserved amount of a world as `[stage, state, isWhole]`, where `isWhole` says that all of it still counts toward the daily limit. */
function amountsOf(w) {
  const { reservations = [] } = JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8')), debits = w.reserved();
  return reservations.map(({ stage, state, key }) => { const debit = debits.find(row => row.key === key); return [stage, state, !debit.released && isDeepStrictEqual(debit.parts, debit.remaining)]; }).sort();
}
const BOTH_HELD = [['anchor', 'linked', true], ['payment', 'linked', true]];

/**
 * Buys in a world of its own whose seller describes itself as `describe(answer, w)` says, where `answer()` is the seller's own signed description.
 * Gives `{w, view, requests, begins, effects}`: the requests as `METHOD path`, the bodies of `begin`, and what the purchase opened, showed, signed and sent.
 */
async function buyFromDescribed(t, describe) {
  const w = await sellerWorld(t), { adapter } = await w.factory.get(), { routes } = w.sellers.at(-1), { [BEGIN]: begin, [DESCRIPTION]: own } = routes, begins = [];
  routes[BEGIN] = given => { begins.push(JSON.parse(Buffer.from(given.body).toString('utf8'))); return begin(given); };
  routes[DESCRIPTION] = given => describe(() => own(given), w);
  w.mark();
  const { value: view, error } = await settle(adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  assert.ok(view, error?.stack);
  const { openings, pages, messageSignatures, transactionSignatures, broadcasts } = w.seen();
  return { w, view, requests: network.requests.filter(({ sent }) => sent).map(({ method, path }) => `${method} ${path}`), begins, effects: { openings, pages, messageSignatures, transactionSignatures, broadcasts } };
}
/** The Start stopped at the description. One `begin` left before it, and one signature was made, for that request. Nothing was ordered, delegated or paid. */
function assertStoppedAtDescription({ requests, begins, effects }) {
  assert.deepEqual(requests, [BEGIN, DESCRIPTION]);
  assert.deepEqual(effects, { openings: 1, pages: 1, messageSignatures: 1, transactionSignatures: 0, broadcasts: 0 });
  // The seller of this world checked the one signature as the buyer's over exactly this session's proof.
  const [{ buyerProof: { payload, signature }, challengeScope, scope, requestId, ...more }] = begins;
  assert.deepEqual([more, typeof signature, requestId, scope.agreementHash], [{}, 'string', payload.requestId, null]);
  assert.deepEqual(Object.keys(payload).sort(), ['buyer', 'expiresAt', 'jobId', 'listingPin', 'requestId', 'scopeHash', 'seller']);
  assert.deepEqual(Object.keys(challengeScope).sort(), ['buyer', 'generatedAt', 'jobId', 'listingPin', 'payee', 'price', 'rail', 'seller', 'source', 'wallet']);
}
/** The same signature with one changed byte. */
function changeByte(signature) {
  const bytes = Buffer.from(signature, 'base64url');
  bytes[10] ^= 1;
  return bytes.toString('base64url');
}

test('a seller description that cannot be checked stops the Start before the wallet signs a delegation', async t => {
  function changeSignature(answer) {
    const { payload, signature } = JSON.parse(Buffer.from(answer.body).toString('utf8'));
    return { ...answer, body: Buffer.from(canonicalize({ payload, signature: changeByte(signature) })) };
  }
  for (const [name, code, describe] of [
    ['another status', 'discovery_status_invalid', async answer => ({ ...await answer(), status: 503 })],
    ['another content type', 'discovery_content_type_invalid', async answer => ({ ...await answer(), headers: { 'content-type': 'text/html' } })],
    ['one changed byte in the signature', 'discovery_signature_invalid', async answer => changeSignature(await answer())],
    ['a description that has run out', 'discovery_expired', (answer, w) => { w.sellers.at(-1).describe({ issuedAt: w.clock.now() - 600_001 }); return answer(); }],
  ]) await t.test(name, async t => {
    const bought = await buyFromDescribed(t, describe), { w, view: { status, outcome } } = bought;
    assertStoppedAtDescription(bought);
    assert.deepEqual([status, outcome.class, outcome.code, amountsOf(w)], ['agreement_pending', 'unknown', code, BOTH_HELD]);
  });
});

test('an oversized or stalled read ends before anything is decoded or sent to the seller', async t => {
  const CHAIN_LIMIT_MS = 10_000, DESCRIPTION_LIMIT_MS = 15_000, WAIT_MS = 20_000;
  /** What `work` answers, or a failure when it answers nothing for longer than any limit. The limit of `ms` runs at one hundredth in a stalled case. */
  async function answered(work, kind, ms) {
    const restore = kind === 'stalled' ? shortenLimit(ms) : () => {}, waited = new AbortController();
    try { return await Promise.race([settle(work()), later(WAIT_MS, null, { signal: waited.signal }).then(() => assert.fail('the read did not end'))]); } finally { waited.abort(); restore(); }
  }
  // Two programs on chain. The purchase reads each with the plugin's own reader. The check right before a purchase reads them once more with the
  // client's, which is asked directly here, because the purchase stops at the first.
  const market = createShownListing(), w = await sellerWorld(t, { directory: market.directory, chain: market.chain }), revoked = revocationOf(w.listing, SELLER, w.clock.now());
  market.attach(w);
  const { adapter, readers } = await w.factory.get(), { verifier } = await listingPortFor(w.config).ready();
  for (const [what, locator, shown] of [['copy', w.locator, {}], ['revocation marker', MARKER_LOCATOR, { rows: [revoked.row], marker: revoked.marker }]]) for (const kind of ['stalled', 'oversized']) {
    for (const [reader, work] of [['purchase', () => adapter.buy(w.request)], ['check', () => verifier.verify({ ...w.request, fresh: true })]]) await t.test(`the ${what} on chain, ${kind}, read by the ${reader}`, async () => {
      const seen = { sent: 0, cancelled: false };
      market.show({ ...shown, bad: { locator, kind, seen } });
      w.mark();
      const { value, code, error } = await answered(work, kind, CHAIN_LIMIT_MS);
      assert.equal(reader === 'purchase' ? code : value?.transactable ?? code, reader === 'purchase' ? 'listing_not_transactable' : false, error?.message);
      assert.deepEqual([seen.sent > 0 && seen.sent < MOST, seen.cancelled, JSON.stringify([value, error?.message]).includes(MARKER)], [true, true, false], `${seen.sent} bytes`);
      assert.deepEqual({ ...w.seen(), nodeRequests: 0, directoryRequests: 0 }, NOTHING);
      assert.deepEqual([readers.operationByKey(firstKeyOf(w.request)), amountsOf(w)], [null, []]);
    });
  }
  for (const [kind, rest, cause] of [['stalled', 'stall', 'timeout'], ['oversized', 'repeat', 'oversized']]) await t.test(`the seller's description, ${kind}`, async t => {
    const body = Buffer.from(MARKER.repeat(100)), { value: bought } = await answered(() => buyFromDescribed(t, async answer => ({ ...await answer(), body, rest })), kind, DESCRIPTION_LIMIT_MS);
    assertStoppedAtDescription(bought);
    const { w: described, view } = bought, { status, outcome } = view;
    assert.deepEqual([status, outcome.class, outcome.code, outcome.cause, amountsOf(described)], ['agreement_pending', 'unknown', 'seller_https_failed', cause, BOTH_HELD]);
    assert.deepEqual([network.requests[1].cancelled, JSON.stringify(view).includes(MARKER)], [true, false]);
  });
});

/** The registered tools of one server, a person who declines each page, and what the Directory and the node say about the Listing. */
async function marketTools(t) {
  const market = createShownListing(), w = await sellerWorld(t, { directory: market.directory, chain: market.chain, answer: () => 'deny' }), call = await w.serverTools();
  market.attach(w);
  return { w, market, call, savedPurchases: () => construction.named('buildPurchaseService')[0].args[0].db.prepare('SELECT count(*) AS saved FROM operations').get().saved };
}
/** The Listing is shown with `reason` as not for sale, and a purchase of it refuses before it saves, reserves, shows, signs or sends anything. */
async function assertNotForSale({ w, call, savedPurchases }, name, reason) {
  const { structuredContent: shown } = await call('dacs_get_listing', w.request);
  assert.deepEqual([shown.purchasable, shown.reason ?? shown.purchaseReason], [false, reason], name);
  expectResult(await call('dacs_buy', w.request), { code: 'listing_not_transactable' }, true);
  assert.deepEqual({ ...w.seen(), nodeRequests: 0, directoryRequests: 0 }, NOTHING, name);
  assert.deepEqual([savedPurchases(), amountsOf(w)], [0, []], name);
}
/** The Listing opens the first page of a purchase, which the person declines. */
async function assertForSale({ w, call, savedPurchases }) {
  const { structuredContent: shown } = await call('dacs_buy', w.request);
  assert.deepEqual([shown.outcome?.code ?? shown.code, w.links.length, savedPurchases()], ['approval_declined', 1, 1]);
}

test('only a Listing that can be bought reaches the first approval', async t => {
  const tools = await marketTools(t), { w, market } = tools, now = w.clock.now(), { offering, pipeline } = w.listing, revoked = revocationOf(w.listing, SELLER, now);
  const signed = changes => ({ listing: signedListing(SELLER, { listingId: LISTING_ID, origin: SELLER_ORIGIN, now, changes }) });
  for (const [name, shown, reason] of [
    ['a changed copy on chain', { stored: { ...w.listing, offering: { ...offering, title: 'Another title' } } }, 'listing_hash_mismatch'],
    ['a revoked Listing', { rows: [revoked.row], marker: revoked.marker }, 'listing_revoked'],
    ['a Listing outside its time window', signed({ validity: { notBefore: now - 7_200_000, notAfter: now - 3_600_000 } }), 'listing_outside_validity'],
    ['a price in another currency', signed({ pricing: { kind: 'fixed', price: { amount: '2.5', currency: 'USDC' } } }), 'currency_not_dem'],
    ['a delivery that the buyer does not support', signed({ pipeline: [...pipeline.slice(0, -1), { kind: 'deliver-entitlement' }],
      offering: { ...offering, deliverable: { kind: 'entitlement', durationSec: 86_400, renewable: false } } }), 'purchase_unsupported_pipeline'],
  ]) {
    market.show(shown);
    await assertNotForSale(tools, name, reason);
  }
  market.show();
  await assertForSale(tools);
});

test('a second Directory row with a missing, malformed or stale observation stops a purchase in either order', async t => {
  const tools = await marketTools(t), { w, market } = tools, fresh = {};
  for (const [name, catalogObservedAt] of [['missing', undefined], ['malformed', 'yesterday'], ['stale', w.clock.now() - 400 * 86_400_000]]) for (const isFirst of [true, false]) {
    market.show({ rows: isFirst ? [{ catalogObservedAt }, fresh] : [fresh, { catalogObservedAt }] });
    await assertNotForSale(tools, `${name}, ${isFirst ? 'before' : 'after'} the fresh row`, 'listing_revocation_indeterminate');
  }
  market.show();
  await assertForSale(tools);
});

/** The path of every value in `value` that is not an object, for example `['anchor', 'locator']`. */
const pathsIn = (value, path = []) => value !== null && typeof value === 'object' ? Object.entries(value).flatMap(([key, part]) => pathsIn(part, [...path, key])) : [path];
/** A copy of `row` with one value changed, or left out. */
function rowWith(row, path, isLeftOut) {
  const copy = structuredClone(row), last = path.at(-1), holder = path.slice(0, -1).reduce((part, key) => part[key], copy);
  // As undefined it also leaves out the helper's own value, and the answer's JSON has no such field.
  if (isLeftOut) holder[last] = undefined;
  else holder[last] = typeof holder[last] === 'number' ? holder[last] - 1 : `${holder[last].slice(0, -1)}${holder[last].endsWith('0') ? '1' : '0'}`;
  return copy;
}

test('two equal fresh Directory rows for one Listing count as one, and rows that differ in any value or a third row are refused by the client, with no effect', async t => {
  const market = createShownListing(), w = await sellerWorld(t, { directory: market.directory, chain: market.chain, answer: () => 'deny' });
  market.attach(w);
  const { adapter, readers } = await w.factory.get(), { verifier } = await listingPortFor(w.config).ready(), check = () => settle(verifier.verify({ ...w.request, fresh: true }));
  assert.equal((await check()).value?.transactable, true, 'the client accepts one row');
  const { listings: [fresh] } = await market.directory({ pathname: '/api/dacs/listings' }).json(), paths = pathsIn(fresh);
  // A row with another value here is a row of another Listing, version or seller.
  const names = new Set(['listingId', 'version', 'seller.primaryClaim']), others = paths.filter(path => !names.has(path.join('.')));
  assert.equal(paths.length - others.length, names.size);
  for (const name of ['contentHash', 'status', 'catalogObservedAt', 'anchor.locator', 'seller.displayName', 'offering.title', 'pricing.kind']) assert.ok(others.some(path => path.join('.') === name), name);
  const differing = [['one more value', { ...fresh, note: 'x' }], ...others.flatMap(path => [[`${path.join('.')} changed`, rowWith(fresh, path)], [`${path.join('.')} left out`, rowWith(fresh, path, true)]])];
  const shownRows = [['a third equal row', [fresh, fresh, fresh]], ...differing.flatMap(([name, row]) => [[`${name}, after`, [fresh, row]], [`${name}, before`, [row, fresh]]])];
  w.mark();
  for (const [name, rows] of shownRows) {
    market.show({ rows });
    const { value: { transactable, checks } } = await check();
    assert.deepEqual([transactable, checks.map(({ name: checked, ok, detail }) => [checked, ok, detail.split(':')[0]])], [false, [['directory-row-contract', false, 'directory_row_ambiguous']]], name);
  }
  market.show({ rows: [{}, { title: 'Another title' }] });
  assert.equal((await settle(adapter.buy(w.request))).code, 'listing_mismatch');
  assert.deepEqual({ ...w.seen(), nodeRequests: 0, directoryRequests: 0 }, NOTHING);
  assert.deepEqual([readers.operationByKey(firstKeyOf(w.request)), amountsOf(w)], [null, []]);
  // With two equal rows the client accepts the Listing, and the same purchase opens its first page, which the person declines.
  market.show({ rows: [{}, {}] });
  assert.equal((await check()).value?.transactable, true, 'the client accepts two equal rows');
  const { value: shown } = await settle(adapter.buy(w.request));
  assert.deepEqual([shown?.outcome.code, w.links.length], ['approval_declined', 1]);
});

const SESSION_PROOF = 'x-dacs-session-answer';
/** An answer whose proof has one changed byte in its signature. A session answer carries the proof as JSON, the answer to a command carries it encoded. */
function changeProof(answer) {
  const name = [SESSION_PROOF, DACS_SELLER_HTTP_HEADER].find(header => answer.headers[header]), encoding = name === SESSION_PROOF ? 'utf8' : 'base64url';
  const proof = JSON.parse(Buffer.from(answer.headers[name], encoding).toString('utf8'));
  return { ...answer, headers: { ...answer.headers, [name]: Buffer.from(canonicalize({ ...proof, signature: changeByte(proof.signature) })).toString(encoding) } };
}
/** A session answer that the seller signed once more, with these members in its proof. */
function signAgain(answer, changes) {
  const proof = { ...JSON.parse(answer.headers[SESSION_PROOF]), ...changes };
  delete proof.signature;
  const signature = SELLER.sign(`dacs-session-answer:v1:${canonicalize(proof)}`).toString('base64url');
  return { ...answer, headers: { ...answer.headers, [SESSION_PROOF]: canonicalize({ ...proof, signature }) } };
}

/**
 * Buys in a world of its own. `answers` has functions by the short names of the requests, and each gives the seller's answer to its request, made from
 * `answer()`, the seller's own one, and `sent`, every request so far as `{name, body}`.
 */
async function buyWithAnswers(t, answers) {
  const w = await sellerWorld(t), { adapter, readers } = await w.factory.get(), sent = [];
  noteSellerRequests(w, (name, { body = '' }, answer) => { sent.push({ name, body: Buffer.from(body) }); return answers[name]?.(answer, sent); });
  const { value: view, error } = await settle(adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  assert.ok(view, error?.stack);
  return { w, adapter, readers, view, sent };
}
/** The last request counts as sent: it is saved with its exact bytes and without an answer, both amounts are held, and buying again asks the seller nothing. */
async function assertKeptAsSent({ w, adapter, readers, view, sent }, name) {
  const { purchaseId } = view, last = network.requests.at(-1), count = network.requests.length, savedOf = () => Object.values(readers.operation(purchaseId).state.protocol.sellerRequests);
  assert.deepEqual([view.status, view.outcome.class, view.outcome.retry], ['agreement_pending', 'unknown', 'none'], JSON.stringify(view));
  assert.deepEqual([sent.at(-1).name, sent.filter(request => request.name === name).length, last.sent], [name, 1, true]);
  const saved = savedOf(), own = saved.filter(({ bodyB64 }) => Buffer.from(bodyB64, 'base64url').equals(sent.at(-1).body));
  assert.deepEqual(own.map(({ bodyHash, lastClass, answer }) => [bodyHash, lastClass, answer]), [[last.bodyHash, 'unknown', undefined]]);
  assert.deepEqual([amountsOf(w), w.sigs.transactions, w.node.broadcasts], [BOTH_HELD, 0, 0]);

  // Once more in this process, and then through the tool of a server that starts on the same files.
  const { value: again } = await settle(adapter.buy(w.request));
  assert.deepEqual([again?.purchaseId, again?.outcome.class, savedOf()], [purchaseId, 'unknown', saved]);
  await w.factory.close();
  const call = await w.serverTools(), { structuredContent: shown } = await call('dacs_buy', w.request);
  assert.deepEqual([shown.purchaseId, shown.outcome?.class], [purchaseId, 'unknown'], JSON.stringify(shown));
  assert.deepEqual([network.requests.length, w.links.length, amountsOf(w)], [count, 1, BOTH_HELD]);
}

test('a bad seller answer after a sent request keeps the purchase unknown with the request saved', async t => {
  const invalid = 'seller_session_answer_invalid', broken = Buffer.from('{"request":'), changed = async answer => changeProof(await answer());
  for (const [name, what, change, code, cause] of [
    ['bootstrap', 'a changed signature', changed, invalid],
    ['bootstrap', 'a signature over another request', async (answer, [first]) => signAgain(await answer(), { requestHash: sha256Hex(first.body) }), invalid],
    ['bootstrap', 'broken JSON', async answer => ({ ...signAgain(await answer(), { bodyHash: sha256Hex(broken) }), body: broken }), invalid],
    ['bootstrap', "a server error without the seller's proof", () => ({ status: 500, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":"internal"}') }), invalid],
    ['bootstrap', 'a closed connection', () => ({ close: true }), 'seller_https_failed', 'network'],
    ['begin', 'a changed signature', changed, invalid],
    ['identity', 'a changed signature', changed, invalid],
    ['agreements/context', 'a changed signature', changed, 'peer_signature_invalid'],
    ['agreements/proposals', 'a changed signature', changed, 'purchase_in_progress'],
  ]) await t.test(`${what} for ${name}`, async t => {
    const bought = await buyWithAnswers(t, { [name]: change }), { view: { purchaseId, outcome }, readers } = bought;
    assert.deepEqual([outcome.code, outcome.cause], [code, cause]);
    // A failed plan has its cause in the saved attempt.
    const { attempts } = readers.operation(purchaseId).state.protocol, isPlan = name === 'agreements/proposals';
    assert.deepEqual(attempts.map(({ outcome: ended, reason }) => [ended, reason]), isPlan ? [['indeterminate', 'proposal-publication: peer_signature_invalid']] : []);
    await assertKeptAsSent(bought, name);
  });
});

test('a request that gets no answer in time counts as sent', async t => {
  let restore = () => {};
  t.after(() => restore());
  // The connector's limit is short for the requests after the description.
  const bought = await buyWithAnswers(t, { bootstrap: () => ({ hold: true }), async description(answer) {
    const own = await answer();
    restore = shortenLimit(15_000);
    return own;
  } });
  restore();
  const { code, cause } = bought.view.outcome;
  assert.deepEqual([code, cause, network.requests.at(-1).cancelled], ['seller_https_failed', 'timeout', true]);
  await assertKeptAsSent(bought, 'bootstrap');
});

// The purchase is read back from its saved files. Asking the network what became of the order is a step of its own, which these tests do not run.
test('an order that is in no block and whose answer was lost is read back and never sent again', async t => {
  const w = await sellerWorld(t);
  w.node.isLost = true;
  const { adapter } = await w.factory.get(), { value: view, error } = await settle(adapter.buy(w.request));
  assert.deepEqual([view?.status, view?.outcome.class, w.links.length], ['agreement_pending', 'unknown', 2], error?.stack ?? JSON.stringify(view));
  const countsOf = () => [w.node.confirms, w.node.broadcasts, w.sigs.transactions, w.sigs.messages, w.links.length, network.requests.length], counts = countsOf(), debits = w.reserved();
  assert.deepEqual([counts.slice(0, 3), amountsOf(w)], [[1, 1, 1], BOTH_HELD]);
  await w.factory.close();

  const { adapter: next } = await w.openFactory().factory.get(), { value: again } = await settle(next.buy(w.request));
  assert.deepEqual([again?.purchaseId, again?.status, again?.outcome.class], [view.purchaseId, 'agreement_pending', 'unknown']);
  assert.deepEqual([countsOf(), amountsOf(w), w.reserved()], [counts, BOTH_HELD, debits]);
});
