// A purchase start whose process stops, or that meets a second one on the same wallet. The stopped starts run in a child that is killed at one
// exact point; what follows runs in a new process over the same files. A CREATE whose answer is unknown is never sent again.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertHeld, BOTH, finished, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { CEILING_OS, createStartWorld, DEM, HOUR, LISTING_ID, settle, START } from '../helpers/start-world.mjs';
import { OPEN_CLAIM_TEXT } from '../helpers/start-answers.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { assertClientClaim, fileRecords, REAL, standing, stillHeld } from '../helpers/unsent-anchor.mjs';

const NEW = { newPurchase: true }, OTHER = 'another-report';
function newHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-restart-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
/** Open the wallet again after its process is gone, a little later. */
const reopen = (t, home, options) => createStartWorld(t, { home, startAt: START + HOUR / 60, ...options });
/** The same after a kill. The lock that the process left refuses every start, until the person removes it as BUYER.md says. */
async function reopenKilled(t, home, options) {
  const { createPurchaseJournal } = await import('../../src/journal.mjs'), LOCK = '.purchase-lock', file = join(home, readdirSync(home, { recursive: true }).find(name => name.endsWith(LOCK)));
  await assert.rejects(createPurchaseJournal({ keystorePath: file.slice(0, -LOCK.length) }).open(), { code: 'journal_locked' });
  rmSync(file);
  return reopen(t, home, options);
}
/** No page, reservation, wallet, signature or seller request of a new purchase. */
const assertNothingNew = world => assert.deepEqual([world.pages.length, world.count('lane.reserveForPurchase'), world.effects().keystoreEntries, sentOf(world.effects()), world.effects().sellerRequests], [0, 0, 0, NOTHING, 0]);
/** Every new purchase of this wallet is refused and names the one that blocks it. */
async function assertBlocked(world, id) {
  const before = world.pages.length, reserved = world.count('lane.reserveForPurchase'), sent = sentOf(world.effects());
  for (const listingId of [LISTING_ID, OTHER]) {
    const { code, error } = await world.buy(listingId, NEW);
    assert.deepEqual([code, error.details], ['purchase_wallet_blocked', { blockingPurchaseId: id, stage: 'anchor', paying: false }], listingId);
  }
  assert.deepEqual([world.pages.length, world.count('lane.reserveForPurchase'), sentOf(world.effects()), world.newest().id], [before, reserved, sent, id]);
}

/**
 * The wallet's own budget check refuses the payment of the newest purchase and writes nothing. Its store answers with the record that a finished
 * Start saves, so the entry that the journal does not have decides alone.
 */
async function assertNoBudgetForPay(world) {
  const { createKeystoreWalletActions } = await import('../../src/wallet-seam.mjs'), { CREATE_STORAGE_RESERVE_OS } = await import('@kynesyslabs/dacs-client');
  const { id, termsHash, terms: { price, seller: { payee } } } = world.newest(), keystorePath = world.journalFile.replace(/\.purchases\.json$/, '');
  const record = { state: 'started', agreementAnchor: 'done', payment: 'approved', termsHash, amountOs: price.amountOs, feeCeilingOs: CEILING_OS, payee, reservation: id };
  const store = { savePurchase: async () => assert.fail('savePurchase'), listPurchases: async () => assert.fail('listPurchases'), getPurchase: async () => record };
  const wallet = await createKeystoreWalletActions({ stateDir: join(world.home, 'state'), config: { network: 'testnet', keystorePath, dailyCapOs: 10_000n * DEM, writesEnabled: true },
    admitTestnet: async () => true, now: () => new Date(world.clock.now()), purchaseStore: store });
  const files = () => [world.journalFile, join(`${keystorePath}.purchase-budget`, 'spend-ledger.json')].map(file => readFileSync(file, 'utf8')), before = files();
  await assert.rejects(wallet.checkBudget({ price: { amount: price.amount }, payee }, CEILING_OS, BigInt(CREATE_STORAGE_RESERVE_OS), id), { code: 'purchase_reservation_invalid', field: 'record' });
  assert.deepEqual([files(), sentOf(world.effects())], [before, NOTHING]);
}

test('a process that stops between the signature of the CREATE and its answer never sends it again, and only the readback decides', async t => {
  const STOPS = {
    'after the plugin claim, before the client claim': { killAt: { name: 'guard.claimPreparedWrite', when: 'after' }, taken: 0, writeState: 'claimed' },
    'after the claim, before the signature': { killAt: { name: 'bridgeWallet.request', when: 'before' }, taken: 0, writeState: 'claimed' },
    'after the signature, before the send': { killAt: { name: 'guard.finalCheck', phase: 'confirmTx', when: 'before' }, taken: 0 },
    'after the send, before its answer': { killAt: { name: 'sent' }, taken: 1 },
  };
  for (const [name, { killAt, taken, writeState = 'issued' }] of Object.entries(STOPS)) await t.test(name, async t => {
    const home = newHome(t), { signal, log } = await startChild(t, { home, killAt }).ended;
    assert.equal(signal, 'SIGKILL', log);
    const world = await reopenKilled(t, home), { id, status, state: { protocol } } = world.newest();
    // The restart alone asks nothing, signs nothing and sends nothing.
    assert.deepEqual([world.node.included.length, world.node.calls.filter(({ method }) => method === 'execute'), status, protocol.walletAnchor?.jobId], [taken, [], 'agreement_pending', world.newest().terms.protocol.jobId]);
    const saved = await world.saved(id);
    assert.deepEqual([saved.writeState, saved.held, saved.entry, saved.record, saved.approval1.closed === true], [writeState, BOTH, null, null, false]);
    // The purchase is unknown to its buyer, and neither asking for it again nor continuing it by its ID starts anything.
    const [view, again, resumed] = [await world.buyer.status(id), await world.buy(), await settle(world.buyer.resume({ purchaseId: id }))];
    assert.deepEqual([again.code, resumed.code], [null, null]);
    for (const { outcome, purchaseId } of [view, again.value, resumed.value]) assert.deepEqual([outcome.class, outcome.retry, purchaseId], ['unknown', 'none', id]);
    assert.equal(resumed.value.message, OPEN_CLAIM_TEXT);
    await assertBlocked(world, id);
    assertNothingNew(world);
    const after = await world.saved(id);
    assert.deepEqual([after.revision, after.writeState, world.node.included.length, world.node.broadcasts], [saved.revision, writeState, taken, 0]);
    await assertNoBudgetForPay(world);
    // The wallet can end a claim from an earlier process only with verified evidence of withholding.
    if (writeState !== 'claimed') return;
    await world.close();
    const held = await reopen(t, home, REAL);
    assert.deepEqual(await standing(held, id), stillHeld({ writeState, heldStep: 'anchor-readback-unavailable' }));
    const claimed = killAt.name === 'bridgeWallet.request';
    if (claimed) assertClientClaim(held, id);
    else assert.deepEqual([protocol.walletAnchorClaimed === true, held.history(id).includes('protocol_wallet_anchor_claimed')], [false, false]);
    await fileRecords(held, id, ['p1:signed', 'p1:confirm-started', 'p1:confirm-withheld']);
    await held.close();
    const next = await reopen(t, home, REAL);
    // A local confirm-withheld record cannot retire a CREATE with a signed copy.
    const expected = stillHeld({ writeState, heldStep: 'anchor-readback-unavailable' });
    if (claimed) Object.assign(expected, { status: 'cancelled', writeState: 'unsent', ends: 1 });
    assert.deepEqual(await standing(next, id), expected);
    await assertBlocked(next, id);
    assertNothingNew(next);
  });
});

test('a wallet whose order record may be out starts nothing new in this process, after a restart or from a second process until the readback settles it', async t => {
  const HIDDEN = { program: { success: false }, getTransactionStatus: { state: 'unknown' }, searchStoragePrograms: [] };
  const run = await runStart(t, { before(world) { world.node.mode = 'lost'; world.node.changeRead = (name, answer) => name === 'getTxByHash' ? null : HIDDEN[name] ?? answer; } }), { world, id } = run;
  assertHeld(run);
  assert.deepEqual([sentOf(run.effects), world.node.included.length], [ONE_CREATE, 1]);
  await assertBlocked(world, id);
  // A second process of the same wallet, while the first one is still there.
  const { result: second, log } = await startChild(t, { home: world.home, startAt: world.clock.now(), buy: { listingId: OTHER, more: NEW } }).ended;
  assert.ok(second, log);
  assert.deepEqual([second.code, second.id, second.reserved, second.effects.pages, second.effects.keystoreEntries, sentOf(second.effects)], ['purchase_wallet_blocked', id, [], 0, 0, NOTHING]);
  await world.close();
  const again = await reopen(t, world.home, { answer: () => 'deny' });
  await assertBlocked(again, id);
  assertNothingNew(again);
  // The readback of a later step saves that the record is there. Then the wallet is free.
  await again.journal.update(document => { document.entries[id] = { agreementAnchor: 'done', payment: 'approved' }; });
  const next = await finished(again, await again.buy(OTHER, NEW));
  assert.deepEqual([next.view?.outcome.code, again.pages.length, next.id === id], ['approval_declined', 1, false]);
});

test('two processes on one keystore let one Start reach the wallet and refuse the other before any wallet effect', async t => {
  // Both are open before either one buys. The first one then stays right before its first signature.
  const home = newHome(t), other = startChild(t, { home, holdAt: { name: 'open' }, buy: { listingId: OTHER } });
  await other.held;
  const first = startChild(t, { home, refuseBegin: true, holdAt: { name: 'guard.expect' } });
  await first.held;
  other.go();
  const { result: second, log } = await other.ended;
  assert.ok(second, log);
  assert.deepEqual([second.code, second.effects.keystoreEntries, second.effects.messages, second.effects.sellerRequests, sentOf(second.effects), second.reserved], ['journal_locked', 0, 0, 0, NOTHING, []]);
  first.go();
  const { result: winner, log: firstLog } = await first.ended;
  assert.ok(winner, firstLog);
  assert.deepEqual([winner.effects.keystoreEntries, winner.effects.messages, winner.effects.sellerRequests], [1, 1, 1]);
  // Once the first one is over, the other purchase reaches the wallet too.
  const { result: later, log: laterLog } = await startChild(t, { home, startAt: START + HOUR / 60, refuseBegin: true, buy: { listingId: OTHER } }).ended;
  assert.ok(later, laterLog);
  assert.deepEqual([later.effects.keystoreEntries, later.effects.sellerRequests], [1, 1]);
});

test('two matching Start calls create one operation, one Approval 1 card and one reservation pair', async t => {
  const world = await createStartWorld(t, { answer: ({ kind }) => kind === 'start' ? 'approve' : 'deny' }), answers = await Promise.all([world.buy(), world.buy()]);
  const starts = () => world.pages.filter(({ kind }) => kind === 'start').length, operations = () => world.db.prepare('SELECT count(*) AS n FROM operations').get().n, { id } = world.newest();
  assert.deepEqual([operations(), starts(), world.count('guard.recordApproval1'), world.count('lane.reserveForPurchase'), (await world.saved(id)).reservations.length], [1, 1, 1, 1, 2]);
  assert.deepEqual(answers.map(({ code }) => code), [null, null]);
  assert.deepEqual(answers.map(({ value }) => value.purchaseId), [id, id]);
  // A purchase that is asked for as a new one is another purchase.
  await world.buy(undefined, NEW);
  assert.deepEqual([operations(), starts(), world.newest().id === id], [2, 2, false]);
});

test('a reservation left half done is not touched by time, a status call or another purchase', async t => {
  // The process stops after the reservation is saved and before the anchor ID is bound.
  const home = newHome(t), { signal, log } = await startChild(t, { home, killAt: { name: 'lane.reserveForPurchase', when: 'after' } }).ended;
  assert.equal(signal, 'SIGKILL', log);
  const world = await reopenKilled(t, home, { answer: () => 'deny' }), { id } = world.newest();
  const kept = async () => { const { reservations, debits, approval1, slots, entry } = await world.saved(id); return { reservations, debits, approval1, slots, entry }; }, before = await kept();
  assert.deepEqual([before.reservations.map(({ stage, binding }) => [stage, binding ?? null]), before.debits.length, before.approval1.closed === true], [[['anchor', null], ['payment', null]], 2, false]);
  await world.buyer.status(id);
  assert.deepEqual(await kept(), before);
  world.advance(60_000);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(await kept(), before);
  const other = await finished(world, await world.buy(OTHER, NEW));
  assert.deepEqual([other.view?.outcome.code, other.id === id, await kept()], ['approval_declined', false, before]);
  assert.deepEqual([world.count('lane.reserveForPurchase'), world.count('lane.bindReservedWrite'), world.effects().keystoreEntries], [0, 0, 0]);
});

test('dacs_buy with the purchase ID alone continues via resume, refuses bad or mixed forms, and preserves stops and no-wallet refusal', async t => {
  const { OperationError } = await import('@kynesyslabs/dacs-client');
  const { isPurchaseId } = await import('../../src/purchase-id.mjs');
  const { createBuyerServer, createBuyerServerFromEnv, TOOL_NAMES } = await import('../../src/server.mjs');
  const { createBuyerAdapter, createPurchaseTools, unboundPurchasePorts } = await import('../../src/buyer-adapter.mjs');
  const { connectTools, expectResult } = await import('../helpers/tool-client.mjs');

  const validId = 'pur_' + 'a'.repeat(16), unknownId = 'pur_' + '0'.repeat(16);
  const seller = 'did:demos:agent:' + 'a'.repeat(64);
  const coords = { listingId: 'fixture-report', version: 1, seller };
  const dummyView = Object.freeze({
    purchaseId: validId,
    outcome: Object.freeze({ class: 'unknown', code: 'agreement_pending', retry: 'resume', transportInvoked: null }),
    status: 'agreement_pending',
    stage: 'agreement-signing',
    approvals: Object.freeze({ 1: 'approved', 2: 'none' }),
    labels: Object.freeze({
      network: 'genesis ' + 'b'.repeat(64),
      status: "Open the approval link to review and sign the DACS Agreement with your wallet. Nothing is paid until the seller's finalized commitment is read back and you approve the payment.",
    }),
    next: 'resume',
    message: null,
  });
  const shownView = { ...JSON.parse(JSON.stringify(dummyView)), labels: { ...dummyView.labels, status: "Open the approval link to review and sign the DACS Agreement with your wallet. The seller is not paid until the seller's finalized commitment is read back and you approve the payment; recording the order has its own DEM fee. If the link is gone, call dacs_buy with this purchase ID to look it up. Do not buy again." } };

  // 1. Registered ID-form dispatch with a test-only stand-in resume: receiver preserved, frozen {purchaseId}, zero buy/getListing.
  const calls = [], reads = [];
  let resumeBehavior = async function (arg) {
    calls.push(['resume', this === adapter, arg, Object.isFrozen(arg)]);
    reads.push(arg.purchaseId);
    if (arg.purchaseId === unknownId) throw new OperationError('purchase_not_found', 'purchase_not_found');
    return dummyView;
  };
  const adapter = {
    async buy(arg) { calls.push(['buy', this === adapter, arg]); return dummyView; },
    async resume(arg) { return resumeBehavior.call(this, arg); },
    async status(id) {
      if (!isPurchaseId(id)) throw new OperationError('purchase_id_invalid', 'purchase_id_invalid');
      calls.push(['status', this === adapter, id]); reads.push(id); return dummyView;
    },
  };
  const call = await connectTools(t, createBuyerServer({
    buyer: adapter,
    directoryClient: { async search() { return { listings: [] }; } },
    async getListing(arg) { calls.push(['getListing', arg]); return {}; },
    projectListing: async r => r,
  }));

  expectResult(await call('dacs_buy', { purchaseId: validId }), shownView, false);
  assert.deepEqual(calls, [['resume', true, { purchaseId: validId }, true]]);
  assert.deepEqual(reads, [validId]);

  calls.length = reads.length = 0;
  expectResult(await call('dacs_buy', { purchaseId: unknownId }), { code: 'purchase_not_found' }, true);
  assert.deepEqual(calls, [['resume', true, { purchaseId: unknownId }, true]]);
  assert.deepEqual(reads, [unknownId]);

  // 2. Wrong values for ID-only buy and status: zero reads, zero dispatch.
  calls.length = reads.length = 0;
  for (const bad of ['', 1, null, {}, '550e8400-e29b-41d4-a716-446655440000', 'bad_' + 'a'.repeat(16)]) {
    expectResult(await call('dacs_buy', { purchaseId: bad }), { code: 'purchase_id_invalid' }, true);
  }
  for (const bad of [{}, { purchaseId: '' }, { purchaseId: 7 }, { purchaseId: null }, { purchaseId: {} }]) {
    expectResult(await call('dacs_purchase_status', bad), { code: 'buyer_operation_refused' }, true);
  }
  for (const bad of ['550e8400-e29b-41d4-a716-446655440000', 'bad_' + 'a'.repeat(16)]) {
    expectResult(await call('dacs_purchase_status', { purchaseId: bad }), { code: 'purchase_id_invalid' }, true);
  }
  assert.deepEqual([calls, reads], [[], []]);

  // 3. Mixed forms through registered dacs_buy: buy_input_invalid with sole row {field:null,problem:'extra'}, zero dispatch.
  const extraMsg = 'The request has a field that this tool does not know. Nothing was signed or paid.';
  for (const mixed of [
    { purchaseId: validId, listingId: coords.listingId },
    { purchaseId: validId, version: coords.version },
    { purchaseId: validId, seller: coords.seller },
    { purchaseId: validId, new_purchase: false },
    { purchaseId: validId, new_purchase: true },
    { purchaseId: validId, newPurchase: false },
    { purchaseId: validId, extra: 'x' },
    { purchaseId: validId, ...coords },
  ]) {
    expectResult(await call('dacs_buy', mixed), { code: 'buy_input_invalid', message: extraMsg, fields: [{ field: null, problem: 'extra' }] }, true);
  }
  assert.deepEqual([calls, reads], [[], []]);

  // 4. Same stops: 'held' activation (the real buyer in a child of its own with purchases switched off), local stop, unbound ports, and missing resume member.
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { stdout: heldOut } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../helpers/held-tools-child.mjs', import.meta.url)), JSON.stringify([{ purchaseId: validId }, coords, { purchaseId: 'x' }])], { timeout: 30_000 });
  const { activation, answers: [idAns, listAns, badAns], calls: heldCalls } = JSON.parse(heldOut);
  assert.deepEqual([activation, heldCalls], ['held', []]);
  expectResult(idAns, { code: 'funded_purchase_unavailable' }, true);
  expectResult(listAns, { code: 'funded_purchase_unavailable' }, true);
  // The input is checked first.
  expectResult(badAns, { code: 'purchase_id_invalid' }, true);

  // Local stop refuses both forms equally before any port opens.
  const stoppedCall = await connectTools(t, createBuyerServer({
    buyer: {
      async buy() { throw new OperationError('writes_stopped', 'writes_stopped'); },
      async resume() { throw new OperationError('writes_stopped', 'writes_stopped'); },
      async status() { return dummyView; },
    },
    directoryClient: { async search() { return { listings: [] }; } },
    getListing: () => assert.fail('getListing'),
    projectListing: async r => r,
  }));
  expectResult(await stoppedCall('dacs_buy', { purchaseId: validId }), { code: 'writes_stopped' }, true);
  expectResult(await stoppedCall('dacs_buy', coords), { code: 'writes_stopped' }, true);

  // The real adapter without ports: a stop answers both forms alike, and without a stop both meet the missing purchase store.
  for (const [isStopped, code] of [[true, 'writes_stopped'], [false, 'purchase_store_unavailable']]) {
    const unbound = createBuyerAdapter({
      ...unboundPurchasePorts(), getListing: () => assert.fail('getListing'),
      page: { prepare: () => assert.fail('page') }, terminal: { acquire: () => assert.fail('terminal') },
      guards: { effectsStopped: () => isStopped, effectsStoppedReason: () => isStopped ? 'plugin_held' : null }, mode: 'keystore', clock: { now: () => 0 },
    });
    const unboundCall = await connectTools(t, createBuyerServer({
      buyer: unbound, directoryClient: { async search() { return { listings: [] }; } },
      getListing: () => assert.fail('getListing'), projectListing: async r => r,
    }));
    for (const args of [{ purchaseId: validId }, coords]) expectResult(await unboundCall('dacs_buy', args), { code }, true);
  }

  // Missing resume member on buyer refuses both dacs_buy and dacs_purchase_status with buyer_operation_refused.
  assert.throws(() => createPurchaseTools({ buy() {}, status() {} }), { code: 'buyer_operation_refused' });
  const missingResumeCall = await connectTools(t, createBuyerServer({
    buyer: { buy: async () => dummyView, status: async () => dummyView },
    directoryClient: { async search() { return { listings: [] }; } },
    getListing: () => assert.fail('getListing'), projectListing: async r => r,
  }));
  expectResult(await missingResumeCall('dacs_buy', coords), { code: 'buyer_operation_refused' }, true);
  expectResult(await missingResumeCall('dacs_purchase_status', { purchaseId: validId }), { code: 'buyer_operation_refused' }, true);

  // 5. Latched delegate fixture: resume keeps receiver, status answers while latched.
  let factoryBuilt = 0;
  const latched = Object.freeze({
    async buy() { factoryBuilt++; return dummyView; },
    async resume(arg) { factoryBuilt++; return adapter.resume(arg); },
    async status() { return dummyView; },
  });
  const latchedCall = await connectTools(t, createBuyerServer({
    buyer: latched, directoryClient: { async search() { return { listings: [] }; } },
    getListing: () => assert.fail('getListing'), projectListing: async r => r,
  }));
  expectResult(await latchedCall('dacs_purchase_status', { purchaseId: validId }), shownView, false);
  assert.equal(factoryBuilt, 0);
  calls.length = 0;
  expectResult(await latchedCall('dacs_buy', { purchaseId: validId }), shownView, false);
  assert.equal(factoryBuilt, 1);
  assert.deepEqual(calls, [['resume', true, { purchaseId: validId }, true]]);

  // 6. Repeated Listing order and status never call resume.
  calls.length = 0;
  expectResult(await call('dacs_buy', coords), shownView, false);
  expectResult(await call('dacs_purchase_status', { purchaseId: validId }), shownView, false);
  assert.deepEqual(calls.map(([m]) => m), ['buy', 'status']);

  // 7. No wallet mode answers wallet_mode_required for the ID form too, before input check.
  const noModeServer = await createBuyerServerFromEnv({ DACS_DIRECTORY_ORIGIN: 'https://directory.invalid' });
  const noModeCall = await connectTools(t, noModeServer);
  for (const args of [{ purchaseId: validId }, { purchaseId: '' }, { purchaseId: validId, ...coords }]) {
    expectResult(await noModeCall('dacs_buy', args), { code: 'wallet_mode_required' }, true);
  }
  assert.deepEqual(TOOL_NAMES, ['dacs_search', 'dacs_get_listing', 'dacs_buy', 'dacs_purchase_status']);
});
