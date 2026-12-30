// The purchase store over the real journal, ledger, lane and wallet seam, on real files. No key is loaded, and nothing signs or sends.
import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {setImmediate as turn} from 'node:timers/promises';
import {inspect} from 'node:util';
import ts from 'typescript';
import {createLocalPurchaseAccount, createPurchaseOperations, PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import * as spendModule from '../../dist/spend.js';
import {addBinding, addIntent, closeSlots, keptRequest, markIssued} from '../../src/approval-records.mjs';
import * as journalModule from '../../src/journal.mjs';
import * as storeModule from '../../src/purchase-store.mjs';
import {observe} from '../helpers/wallet-spies.mjs';
import {approvalsOf, DAY, fillTo, paidRequest} from './approval-archive-child.mjs';
import {dem, gate} from './settlement-fixture.mjs';
import {FIELDS, foreignLock, forwardingStore, fullEntry, openStore, purchaseId, refusal, storeWorld} from './store-fixture.mjs';

const {openPurchaseStore} = storeModule, {reservationKey, SpendLedger} = spendModule;
const conflict = refusal('purchase_journal_conflict'), ownerRequired = refusal('purchase_lane_owner_required');
const refused = refusal('purchase_record_refused'), locked = refusal('journal_locked');
const clock = {now: () => Date.now()};
const textOf = path => fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : null;
const CREATE = '1:anchor-create';
/** The real transitions of one paid CREATE: bound and saved, claimed for sending, and closed. */
const bound = id => section => addIntent(addBinding(section, {purchaseId: id, approval: 1, binding: approvalsOf(id).approval1}),
  {purchaseId: id, slot: CREATE, kept: keptRequest(paidRequest(id, 'anchor-create'))});
const sent = id => section => markIssued(section, {purchaseId: id, slot: CREATE});
const transitions = (journal, ...steps) => journal.withLock(async owner => {
  for (const step of steps) await journal.updateApprovals(owner, step);
});

/** The names a source file exports. The file is not run. */
function exportedNames(url) {
  const {statements} = ts.createSourceFile('module.mjs', fs.readFileSync(url, 'utf8'), ts.ScriptTarget.Latest, true);
  return statements.flatMap(node => node.exportClause?.elements?.map(element => element.name.text)
    ?? (node.modifiers?.some(({kind}) => kind === ts.SyntaxKind.ExportKeyword) ? (node.declarationList?.declarations ?? [node]).map(({name}) => name.text) : []));
}

// Every name below is a read unless it says which lock its write holds. A new export or member fails until it is added here.
const READ = 'read', JOURNAL_LOCK = 'wallet lock', LEDGER_LOCK = 'ledger lock', IN_LOCK = 'its caller holds the ledger lock';
const CONTRACTS = {
  'journal.mjs': {JOURNAL_RECORD_SCHEMA: READ, PURCHASE_JOURNAL_MAX_BYTES: READ, afterMove: READ, archivableStages: READ, checkArchivedAccounting: READ, checkPurchaseRecord: READ, createPurchaseJournal: JOURNAL_LOCK, isArchivedEntry: READ, savedApprovalSection: READ,
    durableWrite: 'its caller holds the lock of that file', hasWalletLock: READ, withheldOrder: READ, isReserved: READ, laneView: READ, purchaseRoom: READ, readWalletJournalIdentity: READ,
    recordWalletJournalIdentity: JOURNAL_LOCK, requireRoom: READ, sentNothing: READ, validateJournal: READ, withMoved: READ},
  journal: {open: JOURNAL_LOCK, read: READ, archivedBlock: READ, update: JOURNAL_LOCK, withLock: JOURNAL_LOCK, updateUnderOwner: JOURNAL_LOCK, isLive: READ, isLockLost: READ, isInOwnerCallback: READ,
    liveView: READ, paymentLane: READ, releaseIssuedAnchor: JOURNAL_LOCK, releaseIssuedPayment: JOURNAL_LOCK, withdrawPaymentClaim: JOURNAL_LOCK, approvalView: READ, updateApprovals: JOURNAL_LOCK, archiveApprovals: JOURNAL_LOCK, archivedApproval: READ},
  'purchase-store.mjs': {APPROVAL_CHALLENGE_PURPOSE: READ, APPROVAL_CHALLENGE_TTL_MS: READ, HOST_STOPS: READ, PAYMENT_OUT: READ, PURCHASE_FINISHED_STATUSES: READ, PURCHASE_HANDOFF_TTL_MS: READ,
    PURCHASE_ROW_TTL_MS: READ, PURCHASE_SERVICE_MEMBERS: READ, assertPurchaseRuntime: READ, buildPurchaseService: "the client's own transactions",
    canReadIssuance: READ, mayCancelRecorded: READ, recordedEnd: READ, recordedGuard: READ, recordedTermsChange: READ, recordedWithdrawal: READ,
    openPurchaseStore: JOURNAL_LOCK, openSavedPurchases: READ, createAuthorityJobLookup: READ, paymentIssued: READ, readPaymentNetworkFeeOs: READ, stoppedDelivery: READ},
  savedPurchases: {savePurchase: JOURNAL_LOCK, getPurchase: READ, listPurchases: READ, saveCharge: JOURNAL_LOCK, getCharge: READ},
  'spend.js': {STAGE_PARTS: READ, SpendCapError: READ, SpendLedger: LEDGER_LOCK, reservationKey: READ},
  ledger: {constructor: READ, requireConfigCap: READ, capOs: READ, configuredCapOs: READ, userLimitOs: READ, setUserLimit: LEDGER_LOCK, requiredLimit: READ, savedLimit: READ, budgetDirs: READ, parseList: READ, badList: READ, day: READ, read: READ,
    write: IN_LOCK, withLock: LEDGER_LOCK, withDebitLock: LEDGER_LOCK, checkDebitLock: LEDGER_LOCK, saveAgain: LEDGER_LOCK, registerBudget: IN_LOCK, spentToday: READ, remainingToday: READ, check: READ, checkCap: READ, checkCombined: READ, stillWithinLimits: READ, covered: READ, checkPurchase: READ,
    checkReservations: READ, debit: IN_LOCK, reserve: LEDGER_LOCK, reserveLocked: IN_LOCK, release: LEDGER_LOCK, keyed: READ, keyedAll: READ,
    requireStepDay: READ, reserveKeyed: LEDGER_LOCK, settle: LEDGER_LOCK, rollover: LEDGER_LOCK, egressSnapshot: READ, stillCovers: READ},
};

test('every writer of the journal, the ledger and the purchase store is classified, and each store writer needs the wallet lock', async t => {
  const w = await storeWorld(t), {savedPurchases} = await w.open(), id = purchaseId('one');
  const inventory = {'journal.mjs': Object.keys(journalModule), journal: Object.keys(w.journal), 'purchase-store.mjs': Object.keys(storeModule),
    savedPurchases: Object.keys(savedPurchases), 'spend.js': Object.keys(spendModule),
    ledger: Object.getOwnPropertyNames(SpendLedger.prototype)};
  for (const [name, members] of Object.entries(inventory)) assert.deepEqual(members.toSorted(), Object.keys(CONTRACTS[name]).sort(), name);

  const src = new URL('../../src/', import.meta.url), files = fs.readdirSync(src).filter(name => name.endsWith('.mjs'));
  assert.ok(exportedNames(new URL('journal.mjs', src)).includes('createPurchaseJournal'));
  for (const name of files) assert.deepEqual(exportedNames(new URL(name, src)).filter(name => ['savePurchase', 'createPurchaseStore'].includes(name)), [], name);

  const args = {savePurchase: [id, {status: 'started'}], getPurchase: [id], listPurchases: [], saveCharge: [id, '1'], getCharge: [id]};
  const foreign = await foreignLock(t, w.keystorePath);
  const outcome = async name => savedPurchases[name](...args[name]).then(() => READ, error => { assert.equal(error.code, 'journal_locked'); return JOURNAL_LOCK; });
  for (const [name, contract] of Object.entries(CONTRACTS.savedPurchases)) assert.equal(await outcome(name), contract, name);
  await foreign.release();
  assert.deepEqual([w.rows('stdio_saved_purchases'), w.rows('stdio_purchase_charges')], [[], []]);
});

test('a journal write with the expected revision commits once under its owner, and no older snapshot overwrites it', async t => {
  const w = await storeWorld(t), {journal} = w, second = w.another(), {revision: R} = await second.read();
  const add = tag => document => { document.entries[purchaseId(tag)] = fullEntry(purchaseId(tag)); };
  await journal.withLock(outer => journal.withLock(owner => journal.update(add('first'), {expectedRevision: R, owner}), {owner: outer}));
  let before = w.journalBytes();
  await assert.rejects(second.update(add('late')), conflict);
  assert.deepEqual(w.journalBytes(), before);
  await second.read();
  assert.equal((await second.update(add('retry'))).revision, R + 2);

  // The second handle of this process waits for the first one. It then finds its snapshot is old.
  const held = gate(), ran = [];
  const holder = journal.withLock(async owner => {
    await held.pause();
    await journal.update(add('holder'), {expectedRevision: R + 2, owner});
  });
  await held.reached;
  before = w.journalBytes();
  const waiting = assert.rejects(second.update(document => { ran.push('mutator'); add('waiting')(document); }), conflict);
  await turn();
  assert.deepEqual([ran, w.journalBytes()], [[], before]);
  held.release();
  await holder;
  before = w.journalBytes();
  await waiting;
  assert.deepEqual([ran, w.journalBytes(), w.saved().revision], [[], before, R + 3]);

  const foreign = await foreignLock(t, w.keystorePath);
  for (const attempt of [() => journal.withLock(() => { ran.push('callback'); }), () => second.update(add('foreign'))]) await assert.rejects(attempt, locked);
  assert.deepEqual([ran, w.journalBytes()], [[], before]);
  await foreign.release();
});

test('opening a store records its identity in one revision, and two opens or two writers make one store and one row', async t => {
  const w = await storeWorld(t), {journal} = w;
  const store = await journal.withLock(async owner => {
    const {revision} = journal.liveView();
    const opened = await openPurchaseStore({owner, journal, keystoreRealPath: w.keystorePath, clock});
    assert.equal(journal.liveView().revision, revision + 1);
    assert.equal((await journal.updateUnderOwner(owner, document => { document.reservations = []; })).revision, revision + 2);
    return opened;
  });
  t.after(() => store.close());
  assert.deepEqual((await journal.read()).store, {identity: store.identity});

  const race = await storeWorld(t), other = race.another();
  await other.open();
  const opened = await Promise.all([race.open(), race.open(other)]);
  assert.deepEqual(opened.map(({identity}) => identity), Array(2).fill(race.saved().store.identity));
  assert.deepEqual([race.saved().revision, race.rows('stdio_store_identity').length], [1, 1]);

  const [handoffSecret, wallet] = ['a'.repeat(64), '0x' + 'b'.repeat(64)];
  const writers = opened.map(({db, store}) => ({ops: createPurchaseOperations({db, store, handoffSecret, handoffTtlMs: DAY}),
    ...createLocalPurchaseAccount({db, store, wallet})}));
  const create = ({ops, accountId}, request) => ops.createIdempotent({accountId, kind: 'purchase', idempotencyKey: 'one', request, status: 'started',
    terms: {}, termsHash: 'c'.repeat(64), expiresAt: new Date(Date.now() + DAY).toISOString()});
  const [first, repeat] = await Promise.all(writers.map(async writer => create(writer, {item: 1})));
  assert.deepEqual([first.created, repeat.created, repeat.operation.id], [true, false, first.operation.id]);
  assert.throws(() => create(writers[1], {item: 2}), {code: 'idempotency_conflict'});
  assert.deepEqual([race.rows('operations').length, race.rows('operation_events').length], [1, 1]);
});

test("the ledger's keyed writes repeat without a second debit, and a stale snapshot no longer covers a write", t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'ledger-writes-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  let now = Date.UTC(2026, 0, 1);
  const [a, b] = [1, 2].map(() => new SpendLedger(dir, 100n * dem, () => new Date(now))), file = join(dir, 'spend-ledger.json');
  const key = reservationKey(purchaseId('ledger'), 'payment'), parts = {priceOs: dem, networkFeeOs: 18n * dem, storageFeeOs: 0n};
  const kept = {...parts, networkFeeOs: 4n * dem};
  /** Runs one write through the first handle, its repeat through the second, and a changed one that is refused. */
  function once(run, revision, spent, [change, code]) {
    assert.equal(run(a).revision, revision);
    const before = fs.readFileSync(file);
    assert.equal(run(b).revision, revision);
    if (change) assert.throws(change, {code});
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual([a.spentToday(), b.keyedAll().length], [spent, 1]);
  }
  const stale = (snapshot, code) => assert.throws(() => a.stillCovers(key, 'payment', snapshot), {code});
  once(ledger => ledger.reserveKeyed(key, parts, 'purchase'), 0, 19n * dem, [() => b.reserveKeyed(key, kept, 'purchase'), 'purchase_reservation_key_conflict']);
  const yesterday = a.egressSnapshot(key, 'payment');
  a.stillCovers(key, 'payment', yesterday);
  now += DAY;
  once(ledger => ledger.rollover(key, 'move'), 1, 19n * dem, []);
  stale(yesterday, 'purchase_reservation_day_changed');
  const today = a.egressSnapshot(key, 'payment');
  // A settlement that keeps every part still changes the revision.
  once(ledger => ledger.settle(key, 'kept', parts, {release: false}), 2, 19n * dem, [() => b.settle(key, 'kept', kept, {release: true}), 'purchase_reservation_id_conflict']);
  stale(today, 'purchase_reservation_invalid');
  once(ledger => ledger.settle(key, 'paid', kept, {release: true}), 3, 5n * dem, [() => b.settle(key, 'paid', parts, {release: true}), 'purchase_reservation_id_conflict']);
});

test('the charge of a first write can change until that write is claimed, and never after', async t => {
  const w = await storeWorld(t), first = await w.open(), id = purchaseId('charge'), other = w.another();
  await other.open();
  const second = await w.open(other), charges = () => w.rows('stdio_purchase_charges');
  for (let i = 0; i < 2; i++) await first.savedPurchases.saveCharge(id, '100');
  assert.deepEqual(charges(), [{purchase_id: id, charged_os: '100'}]);
  // Both handles save for one write that is not sent. The second waits, and the last value stays.
  const held = gate(), holder = w.journal.withLock(async owner => {
    await held.pause();
    await first.savedPurchases.saveCharge(id, '200', {owner});
  });
  await held.reached;
  const waiting = second.savedPurchases.saveCharge(id, '300');
  held.release();
  await Promise.all([holder, waiting]);
  assert.equal(await first.savedPurchases.getCharge(id), '300');

  // The first handle has read the charge before the owner claims the write. The journal has no entry for the purchase yet, as in Start.
  await transitions(w.journal, bound(id), sent(id));
  assert.deepEqual(w.saved().entries, {});
  const before = [charges(), w.journalBytes()];
  for (const {savedPurchases} of [first, second]) for (const value of ['300', '400']) {
    await assert.rejects(savedPurchases.saveCharge(id, value), conflict);
    assert.deepEqual([charges(), w.journalBytes()], before);
  }
});

const PAYEE = '0x' + 'a'.repeat(64), ORDER = ['state', 'agreementAnchor', 'payment', 'amountOs', 'feeCeilingOs', 'payee', 'reservation'];
const ID = purchaseId('paid'), OTHER = purchaseId('other');
// One other valid value for each field Pay compares.
const CHANGED = {state: 'starting', agreementAnchor: 'approved', payment: 'failed', amountOs: String(dem + 1n), feeCeilingOs: '1', payee: '0x' + 'c'.repeat(64), reservation: OTHER};
const invalid = field => ({...refusal('purchase_reservation_invalid'), field});

/**
 * The real wallet seam on its own keystore, with a store that is opened over the wallet's journal and bound afterwards.
 * `seen` counts the reads of the cap, the lane's calls and the store's lookups. A signature or a send fails the test.
 */
async function payWorld(t) {
  const {createKeystoreWalletActions} = await import('../../src/wallet-seam.mjs');
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'pay-lookup-'))), keystorePath = join(dir, 'key'), stateDir = join(dir, 'state');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  fs.mkdirSync(stateDir);
  fs.writeFileSync(keystorePath, JSON.stringify({address: '0x' + 'b'.repeat(64)}));
  const now = () => new Date(0), cap = 39n * dem, seen = {cap: 0, lane: [], lookups: 0, effects: []};
  new SpendLedger(stateDir, cap, now).setUserLimit(cap);
  const {checkPurchase} = SpendLedger.prototype;
  t.mock.method(SpendLedger.prototype, 'checkPurchase', function (...args) { seen.cap++; return checkPurchase.apply(this, args); });
  observe(t, 'createReservationLane', (real, options) => {
    const lane = real(options);
    return {...lane, reserveForPurchase(...args) { seen.lane.push('reserve'); return lane.reserveForPurchase(...args); },
      coverage(request) { seen.lane.push(request.stage); return lane.coverage(request); }};
  });
  const effect = name => () => { seen.effects.push(name); throw Error(name); };
  const forwarding = forwardingStore(), files = ['.purchases.json', '.purchase-budget/spend-ledger.json'].map(suffix => keystorePath + suffix);
  const counted = {...forwarding.store, getPurchase(id, options) {
    if (options) {
      seen.lookups++;
      assert.ok(w.wallet.journal.isInOwnerCallback(options.owner));
    }
    return forwarding.store.getPurchase(id, options);
  }};
  const w = {keystorePath, seen, forwarding,
    create: extra => createKeystoreWalletActions({config: {network: 'testnet', writesEnabled: true, stateDir, keystorePath, dailyCapOs: cap}, stateDir, now,
      admitTestnet: effect('admission'), bindTestnet: effect('binding'), loadKeystore: effect('key load'), openWallet: effect('wallet open'),
      fences: {beforeSignature: effect('signature'), beforeBroadcast: effect('send')}, ...extra}),
    async openStore() { w.store = await openStore(w.wallet.journal, keystorePath); forwarding.bind(w.store.savedPurchases); },
    close() { forwarding.dispose(); w.store.close(); },
    check: (id = ID, wallet = w.wallet) => wallet.checkBudget({price: {amount: '1'}, payee: PAYEE}, PAID_WRITE_FEE_CEILING_OS, 2n * dem, id),
    /** Pay refuses with exactly this error, after `lookups` reads of the store and before anything else. */
    async refuses(expected, {id = ID, wallet, lookups = 1} = {}) {
      const before = structuredClone([seen, files.map(textOf)]);
      await assert.rejects(w.check(id, wallet), error => {
        assert.deepEqual({...error, message: error.message}, expected);
        return true;
      });
      before[0].lookups += lookups;
      assert.deepEqual([seen, files.map(textOf)], before);
    },
    entry: (id, change) => w.wallet.journal.withLock(owner => w.wallet.journal.updateUnderOwner(owner, document => { change(document.entries[id], document); })),
    sql(text, ...values) { w.store.db.prepare(text).run(...values); },
  };
  w.wallet = await w.create({purchaseStore: counted});
  await w.openStore();
  t.after(() => w.close());
  return w;
}
const entryOf = (id, changes) => fullEntry(id, {feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, ...changes});
/** Writes a full entry and saves the one the journal accepted, unchanged and under the same owner, as the end of Start does. */
const start = (w, id = ID) => w.wallet.journal.withLock(async owner => {
  const {entries} = await w.wallet.journal.updateUnderOwner(owner, document => { document.entries[id] = entryOf(id); document.active = id; });
  await w.wallet.store.savePurchase(id, entries[id], {owner});
  return entries[id];
});

test('Pay refuses when the saved purchase is missing, malformed, unbound or different, before the cap, the lane or any debit', async t => {
  const w = await payWorld(t), {store} = w.wallet, unavailable = refusal('purchase_store_unavailable');
  // A stop between the two saves at the end of Start leaves the journal's entry without a saved record. Saving both again ends that.
  await w.entry(ID, (_, document) => { document.entries[ID] = entryOf(ID); document.active = ID; });
  await w.refuses(invalid('record'));
  const entry = await start(w);
  // No store at all, a store that is not open yet, and one that was closed again.
  const none = await w.create();
  await w.refuses(unavailable, {wallet: none, lookups: 0});
  for (const [name, args] of Object.entries({savePurchase: [ID, entry], getPurchase: [ID], listPurchases: []})) await assert.rejects(none.store[name](...args), unavailable);
  await w.refuses(unavailable, {wallet: await w.create({purchaseStore: forwardingStore().store}), lookups: 0});
  w.close();
  await w.refuses(unavailable);
  await w.openStore();

  const fresh = join(fs.mkdtempSync(join(tmpdir(), 'pay-options-')), 'key'), {savePurchase, getPurchase} = store;
  t.after(() => fs.rmSync(join(fresh, '..'), {recursive: true, force: true}));
  fs.writeFileSync(fresh, '{}');
  for (const purchaseStore of [null, {}, 'store', {savePurchase, getPurchase}, {savePurchase, getPurchase, listPurchases: []}])
    await assert.rejects(w.create({purchaseStore, config: {network: 'testnet', writesEnabled: true, keystorePath: fresh, dailyCapOs: 1n}}),
      {name: 'TypeError', message: 'wallet_purchase_store_invalid'});
  assert.equal(fs.existsSync(fresh + '.purchases.json'), false);

  await w.refuses(invalid('record'), {id: OTHER});
  for (const id of ['bad-id', randomUUID(), '', null, 7]) await w.refuses(invalid('record'), {id, lookups: 0});
  const put = value => w.sql('UPDATE stdio_saved_purchases SET record = ? WHERE purchase_id = ?', value, ID);
  for (const text of ['{', JSON.stringify({...entry, note: 'x'}), ...FIELDS.map(name => JSON.stringify({...entry, [name]: undefined}))]) {
    put(text);
    await w.refuses(refused);
  }
  // Each comparison alone. The journal's entry has only the two write states and they equal the record's, so only the record can refuse.
  const bare = purchaseId('bare'), saveBare = async changes => {
    const record = entryOf(bare, changes), {payment, agreementAnchor} = record;
    await w.entry(bare, (_, document) => { document.entries[bare] = {payment, agreementAnchor}; });
    await store.savePurchase(bare, record);
  };
  for (const [index, field] of ORDER.entries()) {
    await saveBare({[field]: CHANGED[field]});
    await w.refuses(invalid(field), {id: bare});
    await saveBare(Object.fromEntries(ORDER.slice(index).map(name => [name, CHANGED[name]])));
    await w.refuses(invalid(field), {id: bare});
  }
  // The record matches and the journal's entry does not. An entry whose write may be out cannot be changed back, so the file is.
  put(JSON.stringify(entry));
  const journalFile = w.keystorePath + '.purchases.json', original = fs.readFileSync(journalFile);
  for (const [field, value] of [...Object.entries(CHANGED).filter(([name]) => name !== 'reservation'), ['termsHash', 'b'.repeat(64)],
    ['agreementAnchor', 'issued'], ['payment', 'issued'], ['payment', 'done']]) {
    await w.entry(ID, found => { found[field] = value; });
    await w.refuses(invalid(field));
    fs.writeFileSync(journalFile, original);
  }
  // The queued check reads what the holder of the lock left.
  const held = gate(), holder = w.wallet.journal.withLock(async owner => {
    await held.pause();
    await store.savePurchase(ID, {...entry, payment: 'failed'}, {owner});
  });
  await held.reached;
  const waiting = assert.rejects(w.check(), invalid('payment'));
  held.release();
  await Promise.all([holder, waiting]);
  await store.savePurchase(ID, entry);

  assert.deepEqual([w.seen.cap, w.seen.lane, w.wallet.ledger.keyedAll()], [0, [], []]);
  await w.check();
  await store.savePurchase(ID, {...entry, status: 'awaiting_approval'});
  await w.check();
  assert.ok(w.seen.cap > 0);
  assert.deepEqual([w.seen.lane.join(), w.seen.effects], ['reserve,anchor,payment,reserve,anchor,payment', []]);
  assert.equal(w.wallet.ledger.spentToday(), 39n * dem);
});

test('Pay refuses a saved purchase that has no entry in the journal, and goes on once the entry is there', async t => {
  const w = await payWorld(t);
  // The saved record alone is complete, so nothing but the missing entry can refuse.
  await w.wallet.store.savePurchase(ID, entryOf(ID));
  await w.refuses(invalid('record'));
  assert.deepEqual([w.seen.cap, w.seen.lane, w.wallet.ledger.keyedAll()], [0, [], []]);
  await w.entry(ID, (_, document) => { document.entries[ID] = entryOf(ID); document.active = ID; });
  await w.check();
  assert.deepEqual([w.seen.lane.join(), w.seen.effects], ['reserve,anchor,payment', []]);
});

test('a status saved between Start and Pay keeps the eight fields Pay compares', async t => {
  const w = await payWorld(t), {store} = w.wallet, entry = await start(w), status = {status: 'awaiting_approval'};
  const eight = async () => JSON.stringify(Object.fromEntries(Object.entries(await store.getPurchase(ID)).filter(([name]) => name !== 'status')));
  await store.savePurchase(ID, status);
  await w.check();
  w.close();
  await w.openStore();
  assert.deepEqual([await eight(), (await store.getPurchase(ID)).status], [JSON.stringify(entry), status.status]);
  await w.check();

  // Only a full record replaces the eight.
  const rows = () => w.store.db.prepare('SELECT * FROM stdio_saved_purchases').all(), changed = entryOf(ID, {payment: 'failed', termsHash: 'b'.repeat(64)});
  await store.savePurchase(ID, changed);
  assert.deepEqual(await store.getPurchase(ID), changed);
  const before = rows();
  for (const names of [['payment'], FIELDS.slice(1)]) await assert.rejects(store.savePurchase(ID, {...status, ...Object.fromEntries(names.map(name => [name, entry[name]]))}), refused);
  assert.deepEqual(rows(), before);
  await store.savePurchase(ID, entry);

  // The journal's entry is complete here, and the record never got the eight fields.
  await w.entry(OTHER, (_, document) => { document.entries[OTHER] = entryOf(OTHER); });
  await store.savePurchase(OTHER, status);
  await w.refuses(invalid('state'), {id: OTHER});
  await w.entry(ID, found => { found.payment = 'issued'; });
  await store.savePurchase(ID, {status: 'payment_handoff'});
  assert.equal(await eight(), JSON.stringify(entry));
  await w.refuses(invalid('payment'));
});

test("the first write's charge is saved before its permit and is read back after a restart", async t => {
  const w = await storeWorld(t), id = purchaseId('first'), value = '1234567890';
  let store = (await w.open()).savedPurchases;
  const reopen = async () => { store = (await w.open()).savedPurchases; }, charges = () => w.rows('stdio_purchase_charges');
  const before = w.journalBytes();
  await w.journal.withLock(async owner => {
    await store.saveCharge(id, value, {owner});
    assert.equal(await store.getCharge(id, {owner}), value);
  });
  await reopen();
  assert.equal(await store.getCharge(id), value);
  await store.saveCharge(id, '5');
  assert.deepEqual([await store.getCharge(id), await store.getCharge(purchaseId('none'))], ['5', null]);
  assert.deepEqual([w.rows('stdio_saved_purchases'), w.journalBytes()], [[], before]);

  let ended;
  await w.journal.withLock(owner => { ended = owner; });
  const kept = charges();
  for (const wrong of ['0', '01', '-1', '1.5', 7, 7n, null, '9'.repeat(40)]) await assert.rejects(store.saveCharge(id, wrong), refused);
  for (const wrong of ['bad-id', randomUUID(), null]) for (const attempt of [() => store.saveCharge(wrong, '5'), () => store.getCharge(wrong)]) await assert.rejects(attempt, refused);
  for (const owner of [ended, {}, undefined, null]) for (const attempt of [() => store.saveCharge(id, '6', {owner}), () => store.getCharge(id, {owner})])
    await assert.rejects(attempt, ownerRequired);
  const foreign = await foreignLock(t, w.keystorePath);
  await assert.rejects(store.saveCharge(id, '6'), locked);
  await foreign.release();
  assert.deepEqual(charges(), kept);
  for (const text of ['0', 'text']) {
    w.sql(db => db.prepare('UPDATE stdio_purchase_charges SET charged_os = ?').run(text));
    await assert.rejects(store.getCharge(id), refused);
  }
  w.sql(db => db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9999)
    INSERT INTO stdio_purchase_charges SELECT 'pur_' || printf('%016d', i), '1' FROM n`));
  await assert.rejects(store.saveCharge(purchaseId('last'), '5'), refusal('purchase_store_full'));
  await store.saveCharge(id, value);

  // A saved request that is not claimed yet keeps the charge open. From the claim on it never changes, also in the second approval file.
  await transitions(w.journal, bound(id));
  await store.saveCharge(id, value);
  await transitions(w.journal, sent(id));
  const closed = () => w.journal.withLock(owner => w.journal.updateApprovals(owner, section =>
    closeSlots(section, {purchaseId: id, approval: 1, closedRevision: w.journal.liveView().revision + 1})));
  const moved = async () => {
    await fillTo(w.journal, 540_000);
    assert.equal(await w.journal.withLock(owner => w.journal.archiveApprovals(owner, () => true)), 1);
    assert.equal(w.saved().useIntents[id], undefined);
  };
  for (const step of [() => {}, reopen, closed, moved, reopen]) {
    await step();
    for (const next of [value, '6']) await assert.rejects(store.saveCharge(id, next), conflict);
    assert.equal(await store.getCharge(id), value);
  }
});

const missing = refusal('purchase_store_missing_reconciliation_required');
/** Counts the database handles closed while `work` runs. */
async function closes(t, work) {
  const spy = t.mock.method(DatabaseSync.prototype, 'close');
  try { await work(); return spy.mock.callCount(); } finally { spy.mock.restore(); }
}
/** What an open that is refused must leave alone: the names in the directory and the bytes of the store file and the journal. */
const filesOf = w => [w.names(), w.exists() && createHash('sha256').update(fs.readFileSync(w.file)).digest('hex'), String(w.journalBytes())];
/** Opens with `over` and expects this refusal, `closed` closed handles and unchanged files. */
async function refusesOpen(t, w, expected, {closed, attempt = () => w.open()}) {
  const before = filesOf(w);
  assert.equal(await closes(t, () => assert.rejects(attempt, expected)), closed);
  assert.deepEqual(filesOf(w), before);
}

test('a store that is absent or belongs to another journal is refused and never becomes an empty history', async t => {
  const w = await storeWorld(t), id = purchaseId('kept'), {identity, savedPurchases, close} = await w.open();
  await savedPurchases.savePurchase(id, {status: 'started'});
  close();
  const aside = w.file + '.aside';
  fs.renameSync(w.file, aside);
  await refusesOpen(t, w, missing, {closed: 0});
  assert.equal(w.exists(), false);

  // The store of another keystore, complete and valid, in the place of the lost one.
  const other = await storeWorld(t);
  (await other.open()).close();
  fs.copyFileSync(other.file, w.file);
  await refusesOpen(t, w, missing, {closed: 1});
  // SQLite writes its own first page into an empty file. It stays without a table and is refused again.
  fs.writeFileSync(w.file, '');
  for (let i = 0; i < 2; i++) assert.equal(await closes(t, () => assert.rejects(w.open(), missing)), 1);
  assert.deepEqual(w.rows('sqlite_master'), []);
  fs.writeFileSync(w.file, 'text that is no database'.repeat(50));
  await refusesOpen(t, w, missing, {closed: 1});
  fs.renameSync(aside, w.file);
  const again = await w.open();
  assert.deepEqual([again.identity, await again.savedPurchases.getPurchase(id)], [identity, {status: 'started'}]);

  // A file nobody knows, beside a journal that names no store.
  const fresh = await storeWorld(t);
  for (const content of ['', 'unknown']) {
    fs.writeFileSync(fresh.file, content);
    await refusesOpen(t, fresh, missing, {closed: 0});
  }
});

test("a store opens only inside the wallet lock of the journal handle it is given, and a refused save of its identity closes it", async t => {
  const w = await storeWorld(t), second = w.another(), options = {keystoreRealPath: w.keystorePath, clock};
  await second.open();
  const refuses = attempt => refusesOpen(t, w, ownerRequired, {closed: 0, attempt});
  await refuses(() => w.journal.withLock(owner => openPurchaseStore({...options, owner, journal: second})));
  const escaped = Promise.withResolvers(), end = Promise.withResolvers();
  const held = w.journal.withLock(owner => { escaped.resolve(owner); return end.promise; });
  const owner = await escaped.promise;
  assert.equal(w.journal.isLive(owner), true);
  await refuses(() => openPurchaseStore({...options, owner, journal: w.journal}));
  end.resolve();
  await held;
  for (const wrong of [owner, {}]) await refuses(() => openPurchaseStore({...options, owner: wrong, journal: w.journal}));
  assert.equal(w.exists(), false);

  // The client opens and closes databases of its own when it first builds a store, so one is built before the closes are counted.
  (await (await storeWorld(t)).open()).close();
  // Another revision is on disk when the identity is saved. The new file stays and is refused from then on.
  const moved = JSON.stringify({...w.saved(), revision: 1});
  assert.equal(await closes(t, () => assert.rejects(w.journal.withLock(owner => {
    fs.writeFileSync(w.journalFile, moved);
    return openPurchaseStore({...options, owner, journal: w.journal});
  }), conflict)), 1);
  assert.equal(String(w.journalBytes()), moved);
  assert.equal(w.exists(), true);
  await refusesOpen(t, w, missing, {closed: 0});

  // The journal has the identity and the sync of its directory failed. The next open finds that the two files belong together.
  const cut = await storeWorld(t);
  let directory, fail = false;
  const journal = journalModule.createPurchaseJournal({keystorePath: cut.keystorePath, fsImpl: {...fs,
    openSync(path, ...rest) { const fd = fs.openSync(path, ...rest); directory = path === cut.dir ? fd : directory === fd ? undefined : directory; return fd; },
    fsyncSync(fd) { if (fail && fd === directory) throw Error('no sync'); fs.fsyncSync(fd); }}});
  await journal.open();
  fail = true;
  assert.equal(await closes(t, () => assert.rejects(cut.open(journal), refusal('purchase_journal_commit_uncertain'))), 1);
  fail = false;
  const [{identity}] = cut.rows('stdio_store_identity');
  assert.deepEqual([(await cut.open(journal)).identity, cut.saved().store], [identity, {identity}]);
});

test('a store that is not in WAL mode is refused by its own check, on creation and on a later open', async t => {
  // The client puts its own function on `exec` when it first builds a store, so one is built before the wrapper goes on.
  const ready = await storeWorld(t), {db, close} = await ready.open(), pragma = name => Object.values(db.prepare('PRAGMA ' + name).get())[0];
  assert.deepEqual([pragma('journal_mode'), pragma('synchronous'), pragma('foreign_keys'), fs.statSync(ready.file).mode & 0o777], ['wal', 2, 1, 0o600]);
  const unsupported = {code: 'purchase_store_unsupported_synchronous'}, found = DatabaseSync.prototype.exec;
  let dropped = 0;
  async function withoutWal(work) {
    DatabaseSync.prototype.exec = function (sql, ...rest) {
      if (/journal_mode/i.test(sql)) { dropped++; return undefined; }
      return found.call(this, sql, ...rest);
    };
    try { await work(); } finally { DatabaseSync.prototype.exec = found; }
  }
  const w = await storeWorld(t), before = w.journalBytes();
  await withoutWal(async () => assert.equal(await closes(t, () => assert.rejects(w.open(), unsupported)), 1));
  assert.deepEqual([dropped, w.journalBytes(), w.rows('sqlite_master')], [1, before, []]);

  const saved = ready.journalBytes(), tables = ready.rows('sqlite_master');
  close();
  ready.sql(own => own.exec('PRAGMA journal_mode = DELETE'));
  const again = await storeWorld(t);
  // An existing store closes its read-only identity check before the writable handle checks WAL.
  await withoutWal(() => refusesOpen(t, ready, unsupported, {closed: 2}));
  assert.deepEqual([dropped, ready.journalBytes(), ready.rows('sqlite_master')], [2, saved, tables]);
  assert.equal(DatabaseSync.prototype.exec, found);
  await ready.open();
  await again.open();
});

test('a file left by an interrupted creation stays refused until a person moves it aside', async t => {
  async function emptyFile(w) { fs.writeFileSync(w.file, '', {mode: 0o600}); }
  async function completeFile(w) {
    const journal = w.journalBytes();
    (await w.open()).close();
    fs.writeFileSync(w.journalFile, journal);
  }
  for (const leave of [emptyFile, completeFile]) {
    const w = await storeWorld(t), timers = () => process.getActiveResourcesInfo().filter(name => name === 'Timeout').length;
    await leave(w);
    // A new handle for each open, as after a restart.
    const attempt = late => async () => { const journal = w.another(); await journal.open(); return w.open(journal, {now: () => Date.now() + late}); };
    const running = timers();
    for (let i = 0; i < 3; i++) await refusesOpen(t, w, missing, {closed: 0, attempt: attempt(0)});
    const date = t.mock.method(Date, 'now', () => new Date().getTime() + 31 * DAY);
    await refusesOpen(t, w, missing, {closed: 0, attempt: attempt(31 * DAY)});
    date.mock.restore();
    assert.equal(timers(), running);

    const aside = w.file + '.aside', bytes = fs.readFileSync(w.file);
    fs.renameSync(w.file, aside);
    const journal = w.another();
    await journal.open();
    const {identity, savedPurchases} = await w.open(journal);
    assert.deepEqual(w.saved().store, {identity});
    assert.deepEqual([await savedPurchases.listPurchases(), fs.readFileSync(aside)], [[], bytes]);
  }
});

test('an unsupported runtime and a missing or malformed option are refused before any file is opened', async t => {
  const w = await storeWorld(t), before = filesOf(w), version = Object.getOwnPropertyDescriptor(process, 'version');
  t.after(() => Object.defineProperty(process, 'version', version));
  for (const value of ['v20.19.0', 'v22.22.1', 'v23.11.0', 'v24.14.1', 'v25.2.0', 'v22.22.2-nightly']) {
    Object.defineProperty(process, 'version', {...version, value});
    await assert.rejects(openPurchaseStore(), refusal('runtime_unsupported'), value);
  }
  for (const value of ['v22.22.2', 'v24.15.0', version.value]) {
    Object.defineProperty(process, 'version', {...version, value});
    await assert.rejects(openPurchaseStore(), {code: 'purchase_store_option_invalid'}, value);
  }

  const malformed = {owner: ['owner', null], journal: [{}, {...w.journal, approvalView: undefined}], keystoreRealPath: ['ks.json', 7, ''], clock: [{}, () => 0]};
  const names = Object.keys(malformed);
  await w.journal.withLock(async owner => {
    const options = {owner, journal: w.journal, keystoreRealPath: w.keystorePath, clock};
    for (const [index, option] of names.entries()) for (const value of [undefined, ...malformed[option]]) {
      const error = {name: 'TypeError', ...refusal('purchase_store_option_invalid'), option};
      // The first option that is wrong is named, whatever comes after it.
      for (const later of [{}, Object.fromEntries(names.slice(index + 1).map(name => [name, undefined]))])
        assert.equal(await closes(t, () => assert.rejects(openPurchaseStore({...options, ...later, [option]: value}), error)), 0);
    }
  });
  assert.deepEqual(filesOf(w), before);
  assert.equal((await w.open()).path, w.file);
});

test('saved purchases keep the store\'s rules in SQLite', async t => {
  const w = await storeWorld(t), second = w.another(), [first, last] = ['first', 'last'].map(purchaseId), before = [];
  await second.open();
  let {savedPurchases: store} = await w.open();
  const rows = () => w.rows('stdio_saved_purchases');
  before.push(w.journalBytes());
  assert.deepEqual(Object.keys(store).filter(name => name.endsWith('Purchase') || name.endsWith('Purchases')).sort(), ['getPurchase', 'listPurchases', 'savePurchase']);

  // Under one owner, the entry the journal accepted is saved unchanged.
  const input = {status: 'awaiting_second_approval'};
  assert.equal(await store.savePurchase(first, input), 1);
  assert.deepEqual([input, await store.getPurchase(first)], [{status: 'awaiting_second_approval'}, input]);
  assert.deepEqual(w.journalBytes(), before[0]);
  const entry = await w.journal.withLock(async owner => {
    const {entries} = await w.journal.updateUnderOwner(owner, document => { document.entries[last] = fullEntry(last); });
    assert.equal(await store.savePurchase(last, entries[last], {owner}), 2);
    assert.deepEqual(await store.getPurchase(last, {owner}), entries[last]);
    return entries[last];
  });
  assert.equal(Object.hasOwn(entry, 'status'), false);
  const journal = w.journalBytes();
  assert.equal(await store.getPurchase(purchaseId('unknown')), null);
  const listed = record => [{purchaseId: first, record: input}, {purchaseId: last, record}];
  for (const reopen of [false, true]) {
    if (reopen) ({savedPurchases: store} = await w.open());
    assert.deepEqual([await store.getPurchase(last), await store.listPurchases()], [entry, listed(entry)]);
  }
  assert.equal(await store.savePurchase(last, {...entry, status: 'started'}), 3);
  assert.deepEqual(await store.listPurchases(), listed({...entry, status: 'started'}));

  const kept = rows(), silent = e => { assert.deepEqual({...e, cause: undefined, message: e.message}, {...refused, cause: undefined}); assert.ok(!/fixture|§/.test(inspect(e, {depth: 10, showHidden: true}))); return true; };
  for (const id of ['../x', 'bad-id', 'A'.repeat(36), randomUUID(), first + 'Q', 42, null]) {
    await assert.rejects(store.getPurchase(id), refused);
    await assert.rejects(store.savePurchase(id, input), refused);
  }
  const partial = FIELDS.map(name => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== name)));
  const offline = {purchaseId: first, status: 'started', coords: {listingId: 'listing', version: 1}, request: 'test', feeCeiling: '0.3'};
  for (const record of [{}, null, 'text', [], ...partial, ...partial.map(rest => ({...rest, status: 'started'})), offline, {status: 7}, {status: 'x'.repeat(300_000)},
    {status: 'x', passphrase: 'fixture'}, {...entry, writes: {payment: {state: 'approved'}}}, {...entry, payment: 'unknown'}, {...entry, state: 'unknown'}, {...entry, amountOs: 1n},
    {status: 'x', extra: Symbol('§'.repeat(12))}, {status: 'x', extra: () => '§'}])
    await assert.rejects(store.savePurchase(first, record), silent);
  for (const name of ['signingKey', 'privateKey', 'secretKey', 'seed', 'mnemonic', 'token', 'apiKey', 'password', 'note'])
    for (const key of new Set([name, name.toLowerCase(), name.toUpperCase()]))
      for (const [record, path] of [[{status: 'x', [key]: 'fixture'}, key], [{status: {[key]: 'fixture'}}, 'status.' + key], [{...entry, [key]: 'fixture'}, key]])
        await assert.rejects(store.savePurchase(first, record), e => silent(e) && e.cause.code === 'purchase_journal_field_unknown' && e.cause.path === 'purchase.' + path);
  assert.deepEqual(rows(), kept);

  // Two writers read one revision. One wins, and the other writes nothing.
  const {savedPurchases: rival} = await w.open(second);
  const outcomes = await Promise.allSettled([store.savePurchase(first, {status: 'one'}), rival.savePurchase(first, {status: 'two'})]);
  assert.deepEqual(outcomes.map(({value, reason}) => value ?? reason.code), [4, 'purchase_journal_conflict']);
  assert.deepEqual(await rival.getPurchase(first), {status: 'one'});
  assert.equal(await rival.savePurchase(first, {status: 'two'}), 5);

  const saved = rows(), save = (options, by = store) => () => by.savePurchase(first, {status: 'late'}, options);
  const foreign = await foreignLock(t, w.keystorePath);
  await assert.rejects(save(), locked);
  await foreign.release();
  const escaped = Promise.withResolvers(), end = Promise.withResolvers();
  const held = w.journal.withLock(async owner => {
    await assert.rejects(save(), refusal('journal_update_not_locked'));
    await assert.rejects(save({owner}, rival), ownerRequired);
    escaped.resolve(owner);
    await end.promise;
  });
  const owner = await escaped.promise;
  assert.equal(w.journal.isLive(owner), true);
  await assert.rejects(save({owner}), ownerRequired);
  end.resolve();
  await held;
  for (const options of [{owner}, {owner: {}}, {}, null]) for (const attempt of [save(options), () => store.getPurchase(first, options)]) await assert.rejects(attempt, ownerRequired);
  assert.deepEqual([rows(), w.journalBytes()], [saved, journal]);

  for (const text of ['{', '"§"', JSON.stringify({status: 'x', note: '§'}), '{}']) {
    w.sql(db => db.prepare('UPDATE stdio_saved_purchases SET record = ? WHERE purchase_id = ?').run(text, first));
    for (const attempt of [() => store.getPurchase(first), () => store.listPurchases(), save()]) await assert.rejects(attempt, silent);
  }
  w.sql(db => db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 9998)
    INSERT INTO stdio_saved_purchases SELECT 'pur_' || printf('%016d', i), 0, '{"status":"x"}' FROM n`));
  await assert.rejects(store.savePurchase(purchaseId('over'), input), refusal('purchase_store_full'));
  assert.equal(await store.savePurchase(last, entry), 6);
  assert.equal(rows().length, 10_000);
});
