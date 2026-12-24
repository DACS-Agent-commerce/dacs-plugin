// Purchases through the real server and the real factory against a scripted seller, up to the recorded order. The purchase switch is open in this
// file. A row that also needs the held one runs once more in a second process of this file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const isHeld = process.env.DACS_TEST_SELLER_SWITCH === 'held';
Object.assign(process.env, { NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1',
  DACS_TEST_CLIENT_STATE_FILE: fileURLToPath(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))) });
if (!isHeld) await import('../helpers/activation-hook.mjs');
// This one comes before the world, whose own double of the whole connector then stays out.
const network = await import('../helpers/seller-connector-hook.mjs');
await import('../helpers/client-hold-hook.mjs');
const { entry } = await import('../helpers/keystore-entry-hook.mjs');
const { construction } = await import('../helpers/construction-observer-hook.mjs');
const { createFactoryWorld, DEM, SELLER, SELLER_ORIGIN, settle } = await import('../helpers/factory-world.mjs');
const { observeStart } = await import('../helpers/observed-start.mjs');
const { countRequests, effectsOf, filesUnder } = await import('../helpers/world-effects.mjs');
const { runInSecondProcess } = await import('../helpers/second-process.mjs');
const { expectResult } = await import('../helpers/tool-client.mjs');
const { row: listingRow } = await import('./fixtures/listing.mjs');
const { canonicalize, fixedPriceAgreementLogicalAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { STDIO_PURCHASE_ACTIVATION } = await import('../../src/activation.mjs');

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
    assert.equal(refused.code, code, refused.message);
    assert.deepEqual([w.seen(), readers.operationByKey(firstKeyOf(w.request)), w.budgetLedger().keyedAll()], [NOTHING, null, []]);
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
  assert.deepEqual([start.view?.status, start.view?.outcome.class], ['awaiting_approval', 'progress'], JSON.stringify(start.view ?? start.error?.code));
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
  const start = await observeStart(t, { onWorld(w) { world = w; network.sellers.set(elsewhere, { routes: {} }); }, directory({ pathname }) {
    if (!pathname.startsWith('/api/dacs/sellers/') && pathname !== '/api/dacs/listings') return undefined;
    const summary = { ...listingRow(world.listing, { anchor: world.listingAnchor, catalogObservedAt: world.clock.now() - 3_600_000, offering: { title: world.listing.offering.title }, pricing: { kind: 'fixed' } }), ...named };
    return Response.json(pathname === '/api/dacs/listings' ? { ...named, listings: [summary] } : { ...named, identity: world.listing.seller.identity, reputation: { ...named }, deals: [], listings: [summary] });
  } });
  assert.deepEqual([start.view?.status, world.listing.seller.publicEndpoint], ['awaiting_approval', SELLER_ORIGIN], JSON.stringify(start.view ?? start.error?.code));
  assert.ok(network.requests.length > 0 && network.requests.every(({ sent }) => sent));
  assert.deepEqual([...new Set(network.requests.map(({ origin }) => origin))], [SELLER_ORIGIN]);
});
