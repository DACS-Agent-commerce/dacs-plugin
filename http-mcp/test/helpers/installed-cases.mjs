// What the installed SDK packages must do for a purchase, one function per case. sdk-installed-behaviour.test.mjs names and runs
// them, and client-cut.mjs runs single ones again on a changed client. No case reads the SDK's source tree.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as client from '@kynesyslabs/dacs-client';
import { createPurchaseWalletBridge } from '@kynesyslabs/dacs-client/purchase/wallet-bridge';
import { createDemosPublicChainReader } from '@kynesyslabs/dacs-client/substrate/demos';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { startDirectoryFixture } from '../fixtures/directory-server.mjs';
import { fixtureListing, fixtureLocator, summaryFor } from '../fixtures/listings.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { WORLD_NETWORK_FEE_OS } from './create-delivery-world.mjs';
import { databaseRows } from './database-rows.mjs';
import { openInstalledPurchases } from './installed-purchases.mjs';
import { limitKeepingWallet } from './limit-keeping-wallet.mjs';
import { bridgeReads, nodeRead, openHeldTransport } from './relay-world.mjs';
import { FIXTURE_CHAIN, NODE_ORIGIN, tp1Node } from './switch-on-world.mjs';

const AGREEMENT_MODE = 'dacs-sr2-wallet-agreement', NOT_ISSUED = 'protocol_wallet_anchor_not_issued';
/** The fee per write at which a purchase's two writes and its storage reserve come to exactly 18 DEM, in OS. */
const HIGHEST_FEE_OS = 7_500_000_000n;
const UNKNOWN_OUTCOME = { success: false, error: { code: 'outcome_unknown' } };
const refusal = code => error => error instanceof client.OperationError && error.code === code;
const sends = ({ node }) => node.reads.filter(name => name === 'broadcastTx').length;
const signatures = ({ wallets }) => wallets.reduce((sum, { seen }) => sum + seen.signatures, 0);
const journalText = async ({ opened }) => JSON.stringify(await opened.journal.entries());
const lastReason = purchase => purchase.read().state.protocol.attempts.at(-1).reason;

// The second purchase of the wallet cannot plan its Agreement while the first one's plan is open.
async function assertSecondWaits({ second }) {
  await second.submit();
  assert.match(lastReason(second), /wallet-fenced/, 'the second purchase waits for the open plan');
  assert.equal(second.history(NOT_ISSUED).at(-1).reason, 'wallet-fenced');
}

async function assertSecondPlans({ second }) {
  await second.submit();
  assert.equal(second.status(), 'awaiting_approval', 'the same wallet buys again');
}

// Plans the first purchase's Agreement and stops before the wallet is asked: the node fails the nonce read of the handoff.
async function planUnsent(world) {
  world.node.fail = { message: 'getAddressNonce', after: 1 };
  await world.purchase.submit();
  world.node.fail = null;
  assert.equal(signatures(world), 0);
  assert.ok(world.purchase.read().state.protocol.walletAnchor, 'the purchase keeps its planned Agreement');
}

const packageRoot = name => { const at = fileURLToPath(import.meta.resolve(name)); return at.slice(0, at.indexOf(`/node_modules/${name}/`) + `/node_modules/${name}`.length); };

// A folder with the client's two loading modules beside a demosdk whose GCRGeneration.js has one more comment line.
function changedDemosCopy(t) {
  const root = mkdtempSync(join(tmpdir(), 'changed-demosdk-')), clientSource = dirname(fileURLToPath(import.meta.resolve('@kynesyslabs/dacs-client')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const demosdk = packageRoot('@kynesyslabs/demosdk'), installed = dirname(dirname(demosdk)), modules = join(root, 'node_modules'), copy = join(modules, '@kynesyslabs/demosdk');
  mkdirSync(join(copy, 'build'), { recursive: true });
  for (const name of readdirSync(installed)) if (!name.startsWith('.') && name !== '@kynesyslabs') symlinkSync(join(installed, name), join(modules, name));
  for (const name of ['dacs', 'dacs-node']) symlinkSync(join(installed, '@kynesyslabs', name), join(modules, '@kynesyslabs', name));
  copyFileSync(join(demosdk, 'package.json'), join(copy, 'package.json'));
  symlinkSync(join(demosdk, 'node_modules'), join(copy, 'node_modules'));
  for (const name of readdirSync(join(demosdk, 'build'))) {
    if (name === 'websdk') cpSync(join(demosdk, 'build', name), join(copy, 'build', name), { recursive: true });
    else symlinkSync(join(demosdk, 'build', name), join(copy, 'build', name));
  }
  appendFileSync(join(copy, 'build/websdk/GCRGeneration.js'), '\n// one more comment line\n');
  mkdirSync(join(root, 'src/wallet'), { recursive: true });
  for (const path of ['client-errors.mjs', 'wallet/node-demos-loading.mjs', 'wallet/demos-quiet-hooks.mjs']) copyFileSync(join(clientSource, path), join(root, 'src', path));
  return root;
}

// The code with which the loading module of the copy at `root` refuses its demosdk, from a process of its own.
function loadingRefusal(root) {
  const entry = pathToFileURL(join(root, 'src/wallet/node-demos-loading.mjs')).href;
  const runner = fileURLToPath(new URL('./load-demos-copy.mjs', import.meta.url));
  const { stdout, stderr, status, error } = spawnSync(process.execPath, [runner, entry], { encoding: 'utf8', timeout: 60_000 });
  assert.ifError(error);
  assert.equal(status, 0, stderr);
  return stdout.trim();
}

/** The held transport opens on the installed Demos SDK, and the same loading modules refuse a changed copy of it. */
export async function reviewedDemosSdk(t) {
  const held = await openHeldTransport({ readNode: (url, call) => call.message === 'getBlockByNumber' && call.data.blockNumber === 0
    ? bridgeReads(url, call) : undefined });
  t.after(() => held.close());
  assert.deepEqual(await held.transport.readRpc('/', nodeRead), { result: 200, response: { chainId: 1 }, require_reply: false, extra: null });
  assert.deepEqual(held.nodeRequests.map(({ body }) => JSON.parse(body)), [
    { method: 'nodeCall', params: [{ message: 'getBlockByNumber', data: { blockNumber: 0 } }] }, nodeRead,
  ]);
  const root = changedDemosCopy(t);
  assert.equal(loadingRefusal(root), 'node_wallet_sdk_unreviewed');
  // Without its review of the source the same copy is not refused for that reason, so the check above can fail.
  const hooks = join(root, 'src/wallet/demos-quiet-hooks.mjs'), source = readFileSync(hooks, 'utf8'), review = 'if (!targetUrls.has(url)) return result;';
  assert.equal(source.split(review).length, 2);
  writeFileSync(hooks, source.replace(review, 'return result;'));
  assert.notEqual(loadingRefusal(root), 'node_wallet_sdk_unreviewed');
}

/** The installed client says how much of the purchase's 18 DEM is left for its payment. */
export function namesPaymentCeiling() {
  assert.equal(client.PAID_WRITE_FEE_CEILING_OS, '18000000000');
  assert.equal(typeof client.paymentFeeCeilingOs, 'function', 'the client exports paymentFeeCeilingOs');
}

// An Agreement submission without the buyer's signature. The client reads the fee first and refuses the missing signature next.
const unsigned = ({ opened, purchase: { id: operationId, token } }) => opened.service.agreementSubmit({ operationId, token });

/** Both writes at the highest fee come to exactly 18 DEM and go on; one OS more for each write is refused, with nothing saved. */
export async function purchaseTotal(t) {
  const world = await openInstalledPurchases(t, { networkFeeOs: HIGHEST_FEE_OS }), { opened, fees } = world;
  await assert.rejects(unsigned(world), error => refusal('invalid_state')(error) && error.message === 'sign the Agreement first');
  const rows = databaseRows(opened.db), entries = await journalText(world);
  fees.networkFeeOs = HIGHEST_FEE_OS + 1n;
  await assert.rejects(unsigned(world), refusal('write-fee-cap'), 'one OS above 18 DEM in total is refused');
  assert.equal(databaseRows(opened.db), rows);
  assert.equal(await journalText(world), entries);
  assert.equal(signatures(world), 0);
}

/** The fee is within the limit when the purchase starts and above it when the wallet is asked, so the wallet signs nothing. */
export async function risingFee(t) {
  const world = await openInstalledPurchases(t, { networkFeeOs: HIGHEST_FEE_OS + 1n }), { fees, purchase, page } = world;
  fees.once.push(HIGHEST_FEE_OS);
  const outcome = await purchase.submit().then(() => lastReason(purchase), error => error.code);
  assert.equal(signatures(world), 0, 'the wallet signs nothing after the fee rose');
  assert.match(outcome, /write-fee-cap/);
  assert.deepEqual(page.sent, []);
  assert.equal(sends(world), 0);
}

/** While the node reports an additional fee, which no wallet signs, no purchase can be prepared. Without it the same call saves one. */
export async function additionalFee(t) {
  for (const additional of [1, 0]) {
    const node = tp1Node({ fees: { networkFee: 1, rpcFee: 0, additionalFee: additional } });
    const reader = createDemosPublicChainReader({ rpcUrl: NODE_ORIGIN, network: 'testnet', pinnedIdentity: node.chainIdentity, fetchImpl: node.fetch });
    const world = await openInstalledPurchases(t, { readFees: options => reader.getTransactionFees(options) }), { opened, purchase, second, seller } = world;
    const purchases = () => opened.db.prepare('SELECT count(*) AS count FROM operations').get().count;
    // The two saved purchases fill the account's limit, which is checked first.
    for (const saved of [purchase, second]) assert.equal((await saved.cancel()).cancelled, true);
    const rows = databaseRows(opened.db), entries = await journalText(world), before = purchases();
    const outcome = await opened.service.prepare({ accountId: 'buyer', listingId: seller.listing.listingId, version: 1, seller: seller.wallet.claim,
      idempotencyKey: 'another-purchase', protocol: AGREEMENT_MODE }).then(({ created }) => created, error => error.code);
    assert.equal(outcome, additional ? 'additional_fee_unsupported' : true, `an additional fee of ${additional} at the start`);
    if (additional) assert.equal(databaseRows(opened.db), rows);
    assert.equal(purchases(), additional ? before : before + 1);
    assert.equal(await journalText(world), entries);
    assert.equal(signatures(world), 0);
  }
}

// Reads one correct DEM Listing with the installed verifier, on a node with `live` as its identity and a reader pinned to `pinned`.
async function readDemListing(t, { pinned, live }) {
  const seller = createEphemeralWallet(), listing = fixtureListing(seller), locator = fixtureLocator(seller.address), node = tp1Node({ chainIdentity: live });
  const directory = await startDirectoryFixture(), held = await openHeldTransport();
  t.after(async () => { await directory.close(); await held.close(); });
  node.programs.set(locator, { data: listing, owner: seller.address });
  directory.add(summaryFor(listing, locator), listing);
  const chain = createDemosPublicChainReader({ rpcUrl: NODE_ORIGIN, network: 'testnet', ...(pinned ? { pinnedIdentity: pinned } : {}), fetchImpl: node.fetch });
  const verifier = client.createListingVerifier({ admission: held.admission, directory: client.createDirectoryClient({ origin: directory.url }), chain });
  return verifier.verify({ listingId: listing.listingId, version: 1, seller: seller.claim });
}
const APPROVED = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;

/** A correct DEM Listing on the approved testnet is payable. */
export async function payableOnTestnet(t) {
  const { transactable, checks } = await readDemListing(t, { pinned: APPROVED, live: APPROVED });
  assert.deepEqual(checks.filter(({ ok }) => !ok), [], 'every check of a DEM Listing on the approved testnet passes');
  assert.equal(transactable, true);
}

/** Another pinned identity or another live identity keeps the same Listing closed, and without a pinned identity there is no reader. */
export async function closedElsewhere(t) {
  for (const [label, identities] of [['another pinned identity', { pinned: FIXTURE_CHAIN, live: APPROVED }], ['another live identity', { pinned: APPROVED, live: FIXTURE_CHAIN }]]) {
    const { transactable, checks } = await readDemListing(t, identities);
    assert.equal(transactable, false, label);
    assert.equal(checks.find(({ name }) => name === 'chain-anchor-present').ok, false, `${label}: nothing is read from that chain`);
  }
  await assert.rejects(readDemListing(t, { live: APPROVED }), /needs the 64-hex chain identity pinned for testnet/);
}

/** A cancelled purchase whose Agreement never reached the wallet gives the wallet back. */
export async function releasesUnsent(t) {
  const world = await openInstalledPurchases(t), { purchase } = world;
  await planUnsent(world);
  await assertSecondWaits(world);
  assert.equal((await purchase.cancel()).cancelled, true);
  assert.deepEqual(purchase.history(NOT_ISSUED), []);
  assert.deepEqual(await purchase.retire(), { retired: true });
  assert.equal(purchase.history(NOT_ISSUED).length, 1);
  world.reopen();
  assert.deepEqual(await purchase.retire(), { retired: true });
  await assertSecondPlans(world);
}

/** An Agreement the wallet was asked to sign keeps the wallet, whatever the purchase's state. */
export async function keepsHandedOver(t) {
  const world = await openInstalledPurchases(t), { purchase, page } = world;
  page.answers.push(UNKNOWN_OUTCOME);
  await purchase.submit();
  assert.equal((await purchase.cancel()).cancelled, true);
  const entries = await journalText(world);
  await assert.rejects(purchase.retire(), refusal('agreement_handoff_issued'), 'an Agreement that reached the wallet is not released');
  assert.equal(await journalText(world), entries);
  await assertSecondWaits(world);
}

async function handedOverPayment(t, options) {
  const world = await openInstalledPurchases(t, options);
  await world.purchase.submit();
  const { operation, payload } = await world.purchase.approve();
  assert.equal(operation.status, 'payment_handoff');
  return { ...world, payload };
}

/** A payment withheld at the last check before its send was already confirmed, so the node holds its signed bytes: the wallet stays held. */
export async function keepsWithheld(t) {
  const world = await handedOverPayment(t), { purchase, second, stop, payload } = world, before = sends(world);
  stop.atSend = true;
  await assert.rejects(world.pay(payload), { code: 'writes_stopped' });
  stop.atSend = stop.on = false;
  assert.equal(sends(world), before);
  assert.equal((await purchase.recheck()).verification?.outcome, 'chain_unavailable', 'the withheld payment is not read as unsent');
  assert.equal(purchase.status(), 'broadcast_reported');
  await assert.rejects(purchase.cancel(), refusal('invalid_state'));
  await assert.rejects(second.submit(), refusal('unresolved_payment'));
  assert.equal(sends(world), before);
}

/** A payment stopped once it was signed, before its confirmation was asked, never left the wallet's process: a cancel frees the wallet. */
export async function releasesUnasked(t) {
  const world = await handedOverPayment(t), { purchase, second, node, stop, payload } = world;
  const asked = () => node.reads.filter(name => ['confirmTx', 'broadcastTx'].includes(name)).length, before = asked();
  stop.atSigned = true;
  await assert.rejects(world.pay(payload), { code: 'writes_stopped' });
  stop.atSigned = stop.on = false;
  assert.equal((await purchase.recheck()).verification?.outcome, 'no_transaction_reported');
  await assert.rejects(second.submit(), refusal('unresolved_payment'));
  assert.equal((await purchase.cancel()).cancelled, true, 'the payment that never left is cancelled');
  assert.equal(asked(), before);
  await assertSecondPlans(world);
}

/** A signed payment whose confirmation was asked and not answered stays uncertain, since the node may hold its signed bytes. */
export async function keepsUnrecorded(t) {
  const world = await handedOverPayment(t), { purchase, node, payload } = world, before = sends(world);
  node.fail = { message: 'confirmTx', after: 0 };
  await assert.rejects(world.pay(payload));
  node.fail = null;
  await assert.rejects(purchase.recheck(), refusal('payment_recovery_uncertain'));
  assert.equal(purchase.status(), 'payment_handoff');
  assert.equal(sends(world), before);
}

/** The host's own record proves that a CREATE request was never fetched, and only that record frees the wallet. */
export async function releasesUnfetched(t) {
  assert.equal(typeof client.agreementRequestHash, 'function', 'the client exports agreementRequestHash');
  for (const neverCreated of [false, true]) {
    let record;
    const world = await openInstalledPurchases(t, { walletAgreement: { readAgreementDelivery: () => record } }), { purchase, page, wallets } = world;
    page.answers.push(UNKNOWN_OUTCOME);
    await purchase.submit();
    assert.equal((await purchase.cancel()).cancelled, true);
    const [request] = wallets.at(-1).seen.passedOn[0].params, requestHash = client.agreementRequestHash(request);
    const unfetched = { operationId: purchase.id, complete: true, delivery: neverCreated ? null : { state: 'issued', requestHash } };
    for (const [code, answer] of [['agreement_handoff_issued', { ...unfetched, delivery: { state: 'claimed', requestHash } }],
      ['agreement_delivery_unproven', { ...unfetched, complete: false }], ['agreement_delivery_unproven', { ...unfetched, operationId: world.second.id }],
      ['agreement_delivery_unproven', { ...unfetched, delivery: { state: 'issued', requestHash: 'f'.repeat(64) } }]]) {
      record = answer;
      const entries = await journalText(world);
      await assert.rejects(purchase.retire(), refusal(code), JSON.stringify(answer));
      assert.equal(await journalText(world), entries);
      await assertSecondWaits(world);
    }
    record = unfetched;
    if (neverCreated) { // The client issued its request, so a host without a record of it proves nothing.
      await assert.rejects(purchase.retire(), refusal('agreement_delivery_unproven'));
      await assertSecondWaits(world);
      continue;
    }
    assert.deepEqual(await purchase.retire(), { retired: true });
    await assertSecondPlans(world);
  }
}

/** A stop that refuses an ended purchase's next step is saved, since its payment can still land, and it survives a restart. */
export async function savesStop(t) {
  for (const status of ['superseded', 'payment_failed']) {
    const world = await handedOverPayment(t), { purchase, opened, stop } = world, suspension = () => purchase.read().state.protocol.sellerSuspension;
    // The host's store ends the purchase, as the client does for a payment that another purchase replaced or that failed.
    opened.ops.transition(purchase.id, 'payment_handoff', status);
    stop.on = true;
    await assert.rejects(purchase.recheck(), refusal('writes_stopped'));
    assert.equal(suspension()?.cause, 'writes_stopped', `the stop after ${status} is saved`);
    const saved = suspension();
    world.reopen();
    assert.deepEqual(suspension(), saved);
    stop.on = false;
    const entries = await journalText(world);
    await assert.rejects(purchase.retire(), refusal('invalid_state'));
    assert.equal(await journalText(world), entries);
  }
}

/** A payment that the wallet declined leaves the purchase open to a cancel, and the same wallet then buys again. */
export async function cancelsDeclined(t) {
  for (const walletErrorCode of ['user_denied', 'fee_unavailable']) {
    const world = await handedOverPayment(t), { purchase, second, opened } = world, handoff = { operationId: purchase.id, token: purchase.token };
    const signed = signatures(world), before = sends(world);
    await purchase.report({ walletError: 'the wallet stopped', walletErrorCode });
    assert.equal(purchase.status(), 'payment_handoff', `a payment declined with ${walletErrorCode} stays open to a cancel`);
    await assert.rejects(second.submit(), refusal('unresolved_payment'));
    assert.equal((await opened.service.prepareHandoff(handoff)).payload, null);
    world.reopen();
    assert.equal((await purchase.cancel()).cancelled, true);
    await assert.rejects(world.opened.service.prepareHandoff(handoff), refusal('invalid_state'));
    assert.deepEqual([signatures(world), sends(world)], [signed, before]);
    await assertSecondPlans(world);
    assert.equal((await second.approve()).operation.status, 'payment_handoff');
  }
}

/** A payment whose transfer the wallet has already claimed is not cancelled. */
export async function keepsClaimed(t) {
  const world = await handedOverPayment(t), { purchase, payload } = world;
  await world.claim(payload);
  await purchase.report({ walletError: 'the wallet stopped', walletErrorCode: 'user_denied' });
  assert.equal((await purchase.cancel()).cancelled, false);
  assert.equal(purchase.status(), 'payment_uncertain');
}

// The client's public wallet bridge for the first purchase, over `requestWallet`.
function bridgeOver({ held, opened: { journal } }, requestWallet) {
  const { network, endpoint: rpcUrl } = held.transport.pins;
  return createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl, network, journal, sourceCapability: held.transport, requestWallet }) });
}

/** The client hands a CREATE to the server's own wallet object with its limit, and nothing to one that does not say it keeps limits. */
export async function serverKeepsLimit(t) {
  const world = await openInstalledPurchases(t), { purchase, opened } = world;
  await planUnsent(world);
  const input = purchase.read().state.protocol.walletAnchor, entries = await journalText(world);
  const own = opened.world.delivery.walletFactoryFor(purchase.id), limitOs = String(WORLD_NETWORK_FEE_OS);
  const silent = bridgeOver(world, options => ({ ...own(options), enforcesFeeCeiling: undefined }));
  await assert.rejects(silent.anchor(input, limitOs), { code: 'paid-write-limit-unsupported' }, 'the client refuses a wallet that does not keep the limit');
  assert.equal(opened.world.delivery.forOperation(purchase.id), null);
  assert.equal(await journalText(world), entries);
  assert.equal((await bridgeOver(world, own).anchor(input, limitOs)).code, 'outcome_unknown');
  assert.equal(opened.world.delivery.forOperation(purchase.id).feeCeilingOs, limitOs);
}

/** Through the client, the wallet double passes a CREATE on once at its limit, and refuses it one OS below. */
export async function limitThroughClient(t) {
  for (const [limitOs, passed] of [[WORLD_NETWORK_FEE_OS, 1], [WORLD_NETWORK_FEE_OS - 1n, 0]]) {
    const world = await openInstalledPurchases(t), { purchase, opened, buyer } = world, made = [];
    await planUnsent(world);
    const bridge = bridgeOver(world, options => {
      made.push(limitKeepingWallet(opened.world.delivery.walletFactoryFor(purchase.id)(options), { signer: buyer, feesOs: () => WORLD_NETWORK_FEE_OS }));
      return made[0];
    });
    await bridge.anchor(purchase.read().state.protocol.walletAnchor, String(limitOs));
    assert.deepEqual(made[0].seen.limits, [String(limitOs)], 'the client names the limit of the CREATE');
    assert.deepEqual([made[0].seen.signatures, made[0].seen.passedOn.length], [passed, passed]);
    assert.equal(opened.world.delivery.forOperation(purchase.id) !== null, passed === 1);
  }
}

/** The wallet double itself signs and passes on at its limit, and does neither one OS above it. */
export async function doubleKeepsLimit() {
  const signed = [], passedOn = [], buyer = createEphemeralWallet(), request = { method: 'sendTransaction', params: [{ kind: 'TEST-write' }] };
  const signer = { signBytes(bytes) { signed.push(bytes); return buyer.signBytes(bytes); } };
  const inner = { async request(value) { passedOn.push(value); return { success: true }; } };
  const wallet = limitKeepingWallet(inner, { signer, feesOs: () => WORLD_NETWORK_FEE_OS });
  assert.deepEqual(await wallet.request(request, { feeCeilingOs: String(WORLD_NETWORK_FEE_OS) }), { success: true });
  assert.deepEqual([signed.length, passedOn, wallet.seen.signatures], [1, [request], 1]);
  const refused = await wallet.request(request, { feeCeilingOs: String(WORLD_NETWORK_FEE_OS - 1n) });
  assert.deepEqual([refused.success, refused.error.code], [false, 'write-fee-cap']);
  assert.deepEqual([signed.length, passedOn.length, wallet.seen.passedOn.length], [1, 1, 1]);
}

/** A purchase without the Agreement mode is refused before a read or a write; the same call with the mode gets past that check. */
export async function needsAgreementMode(t) {
  const world = await openInstalledPurchases(t), { opened, seller, node, calls } = world, rows = databaseRows(opened.db), reads = node.reads.length;
  const args = { accountId: 'buyer', listingId: seller.listing.listingId, version: 1, seller: seller.wallet.claim, idempotencyKey: 'another-purchase' };
  await assert.rejects(opened.service.prepare(args), refusal('agreement_required'), 'a purchase without the Agreement mode is refused');
  assert.equal(databaseRows(opened.db), rows);
  assert.deepEqual([calls, node.reads.length], [[], reads]);
  await assert.rejects(opened.service.prepare({ ...args, protocol: AGREEMENT_MODE }), refusal('unpaid_purchase_account_limit'));
}
