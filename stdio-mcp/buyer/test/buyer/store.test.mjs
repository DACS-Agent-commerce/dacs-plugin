// The purchase store over the real journal, ledger, lane and wallet seam, on real files. No key is loaded, and nothing signs or sends.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setImmediate as turn} from 'node:timers/promises';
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
  'journal.mjs': {JOURNAL_RECORD_SCHEMA: READ, PURCHASE_JOURNAL_MAX_BYTES: READ, checkPurchaseRecord: READ, createPurchaseJournal: JOURNAL_LOCK,
    durableWrite: 'its caller holds the lock of that file', laneView: READ, purchaseRoom: READ, requireRoom: READ, validateJournal: READ},
  journal: {open: JOURNAL_LOCK, read: READ, update: JOURNAL_LOCK, withLock: JOURNAL_LOCK, updateUnderOwner: JOURNAL_LOCK, isLive: READ, isInOwnerCallback: READ,
    liveView: READ, approvalView: READ, updateApprovals: JOURNAL_LOCK, archiveApprovals: JOURNAL_LOCK, archivedApproval: READ},
  'purchase-store.mjs': {APPROVAL_CHALLENGE_PURPOSE: READ, APPROVAL_CHALLENGE_TTL_MS: READ, PURCHASE_FINISHED_STATUSES: READ, PURCHASE_HANDOFF_TTL_MS: READ,
    PURCHASE_ROW_TTL_MS: READ, PURCHASE_SERVICE_MEMBERS: READ, buildPurchaseService: "the client's own transactions", openPurchaseStore: JOURNAL_LOCK,
    paymentIssued: READ, readPaymentNetworkFeeOs: READ},
  savedPurchases: {savePurchase: JOURNAL_LOCK, getPurchase: READ, listPurchases: READ, saveCharge: JOURNAL_LOCK, getCharge: READ},
  'spend.js': {STAGE_PARTS: READ, SpendCapError: READ, SpendLedger: LEDGER_LOCK, reservationKey: READ},
  ledger: {constructor: READ, capOs: READ, configuredCapOs: READ, userLimitOs: READ, setUserLimit: LEDGER_LOCK, requiredLimitOs: READ, day: READ, read: READ,
    write: IN_LOCK, withLock: LEDGER_LOCK, spentOn: READ, spentToday: READ, remainingToday: READ, check: READ, checkCap: READ, checkDay: READ, checkPurchase: READ,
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
  // Each comparison alone. This purchase has no journal entry, so only the saved record can refuse.
  const bare = purchaseId('bare');
  for (const [index, field] of ORDER.entries()) {
    await store.savePurchase(bare, entryOf(bare, {[field]: CHANGED[field]}));
    await w.refuses(invalid(field), {id: bare});
    await store.savePurchase(bare, entryOf(bare, Object.fromEntries(ORDER.slice(index).map(name => [name, CHANGED[name]]))));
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
