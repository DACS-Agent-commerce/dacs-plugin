// The public wallet with its real journal, ledger, guards and lane. No keys or network.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLocalPurchaseAccount, createPurchaseOperations, networkIdentityLabel, PAID_WRITE_FEE_CEILING_OS as FEE, PURCHASE_STATUS_HELP} from '@kynesyslabs/dacs-client';
import {TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {loadConfig} from '../../dist/config.js';
import {SpendCapError, SpendLedger} from '../../dist/spend.js';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {PURCHASE_ROW_TTL_MS} from '../../src/purchase-store.mjs';
import {capWriter, statusBuyer} from '../helpers/cap-worker.mjs';
import {observe} from '../helpers/wallet-spies.mjs';
import {STAGES, binding, code, dem, gate, purchase} from './settlement-fixture.mjs';
import {FIELDS, openStoredWallet} from './store-fixture.mjs';

// Every test here runs under the test activation. The held value has a process of its own below.
process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('../helpers/activation-hook.mjs');
const wallet = await import('../../src/wallet.mjs');
const seam = await import('../../src/wallet-seam.mjs');
const {createReservationLane} = await import('../../src/reservation-lane.mjs');

const DAY = 86_400_000, storage = 2n * dem, payee = '0x' + 'a'.repeat(64);
const A = purchase('first'), B = purchase('second');
/** One purchase: a 1 DEM price, a 2 DEM storage reserve and an 18 DEM fee for each of its two writes. */
const total = 39n * dem;
const held = code('funded_purchase_unavailable'), invalid = code('purchase_reservation_invalid');
const overCap = code('purchase_budget_cap_exceeded'), withheld = code('purchase_budget_reconciliation_required');
const badEvidence = code('wallet_settlement_evidence_invalid'), ownerRequired = code('purchase_lane_owner_required');
const later = code('purchase_budget_clock_behind_retry_later'), conflict = code('purchase_reservation_key_conflict');
/** The refusal for a spend file that is there and cannot be used. No other refusal carries the step. */
const damagedFile = {...withheld, step: 'spend-ledger'};
const unmarked = expected => error => error.code === expected.code && error.step === undefined;
const source = name => fs.readFileSync(new URL('../../src/' + name, import.meta.url), 'utf8');
const contents = file => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { return error.code; } };
const keyOf = (id, stage) => JSON.stringify([id, stage]);

const payEntry = (id, changes) => ({termsHash: 'a'.repeat(64), state: 'started', reservation: id, payee,
  amountOs: String(dem), feeCeilingOs: FEE, agreementAnchor: 'done', payment: 'approved', ...changes});

/** Writes a purchase to the journal with a handle of its own and, beside an open wallet, to that wallet's store too. */
async function save(w, id, entry) {
  const journal = createPurchaseJournal({keystorePath: w.key});
  await journal.open();
  await journal.update(doc => { doc.entries[id] = entry; });
  if (w.wallet && FIELDS.every(name => Object.hasOwn(entry, name))) await w.wallet.store.savePurchase(id, entry);
}

/** An address-only keystore with separate key and state directories, both limits set, and an open wallet. */
async function world(t, {cap = 100n * dem, limit = cap, paid = {[A]: {}}, start = true, options = {}} = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'wallet-budget-')));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const stateDir = join(dir, 'state'), key = join(dir, 'keys', 'wallet.json');
  for (const path of [stateDir, join(dir, 'keys')]) fs.mkdirSync(path);
  fs.writeFileSync(key, JSON.stringify({address: '0x' + 'b'.repeat(64)}), {mode: 0o600});
  const effects = [], unexpected = name => () => { effects.push(name); throw Error(name); };
  t.after(() => assert.deepEqual(effects, []));
  const w = {dir, key, stateDir, time: Date.UTC(2027, 0, 15, 12), limits: join(stateDir, 'limits.json'),
    journalFile: key + '.purchases.json', budget: key + '.purchase-budget',
    buyerFile: join(key + '.purchase-budget', 'spend-ledger.json'), legacyFile: join(stateDir, 'spend-ledger.json'),
    list: join(stateDir, 'purchase-budgets.json')};
  const now = () => new Date(w.time);
  w.options = {stateDir, now, config: {network: 'testnet', writesEnabled: true, keystorePath: key, stateDir, dailyCapOs: cap},
    admitTestnet: unexpected('admission'), loadKeystore: unexpected('key load'), openWallet: unexpected('wallet open'),
    fences: {beforeSignature: unexpected('signature'), beforeBroadcast: unexpected('broadcast')}, ...options};
  // Each open binds the store of the same keystore. It gets the entries that were written before.
  w.open = async changes => {
    ({wallet: w.wallet, store: w.store} = await openStoredWallet(t, options => wallet.createKeystoreWalletActions({...w.options, ...changes, ...options}), key));
    return w.wallet;
  };
  w.ledger = (path = w.budget) => new SpendLedger(path, 1000n * dem, now);
  if (limit !== null) w.ledger(stateDir).setUserLimit(limit);
  w.bytes = () => [w.journalFile, w.buyerFile, w.legacyFile, w.list].map(contents);
  for (const [id, changes] of Object.entries(paid)) await save(w, id, payEntry(id, changes));
  if (start) await w.open();
  return w;
}

const check = (w, id = A, {price = '1', fee = FEE, reserve = storage, to = payee} = {}) =>
  w.wallet.checkBudget({price: {amount: price}, payee: to}, fee, reserve, id);
const reserveDirect = (w, id = A) => w.wallet.journal.withLock(owner =>
  w.wallet.lane.reserveForPurchase(owner, {purchaseId: id, priceOs: dem, storageReserveOs: storage}));
const spend = (ledger, amount) => ledger.reserve({priceOs: amount, networkFeeOs: 0n, storageFeeOs: 0n}, 'other');

/** Refuses with `expected` and changes neither store. */
async function refuses(w, attempt, expected) {
  const before = w.bytes();
  await assert.rejects(attempt, expected);
  assert.deepEqual(w.bytes(), before);
}

/** Counts lanes, reserve and coverage calls, and keeps the last lock owner. Forwards every call unchanged. */
function watchLane(t) {
  const seen = {lanes: 0, calls: []};
  observe(t, 'createPurchaseJournal', (real, options) => {
    const journal = real(options);
    return {...journal, withLock: (fn, ...rest) => journal.withLock(owner => { seen.owner = owner; return fn(owner); }, ...rest)};
  });
  observe(t, 'createReservationLane', (real, options) => {
    seen.lanes++;
    const lane = real(options), live = () => options.journal.isLive(seen.owner);
    return {...lane,
      reserveForPurchase(...args) { seen.calls.push(['reserve', args[0] === seen.owner && live()]); return lane.reserveForPurchase(...args); },
      coverage(request) { seen.calls.push([request.stage, live()]); return lane.coverage(request); }};
  });
  return seen;
}

/** Replaces one `node:fs` function in every module while `run` runs. */
async function intercept(t, method, replacement, run) {
  const original = fs[method], mock = t.mock.method(fs, method, (...args) => replacement(original, ...args));
  syncBuiltinESMExports();
  try { return await run(); } finally { mock.mock.restore(); syncBuiltinESMExports(); }
}

const activationHook = new URL('../helpers/activation-hook.mjs', import.meta.url).href;
const feeHook = new URL('../helpers/fee-ceiling-hook.mjs', import.meta.url).href;

function child(program, {env = {}, preload = []} = {}) {
  const result = spawnSync(process.execPath, [...preload, '--input-type=module', '-e', program], {cwd: new URL('../..', import.meta.url), encoding: 'utf8', timeout: 30_000,
    env: {...process.env, ...env}});
  assert.equal(result.status, 0, result.stderr);
}

test('a budget check reserves 43 DEM for a 5 DEM price under one lock owner, and a repeat after a restart adds nothing', async t => {
  const seen = watchLane(t);
  const five = {price: '5'}, paid = {[A]: {amountOs: String(5n * dem)}};
  const w = await world(t, {paid});
  assert.equal(await check(w, A, five), undefined);
  const passed = [['reserve', true], ['anchor', true], ['payment', true]];
  assert.deepEqual(seen.calls, passed);
  assert.equal(w.wallet.journal.isLive(seen.owner), false);
  assert.deepEqual(w.wallet.ledger.keyedAll().map(r => r.parts), [
    {priceOs: 0n, networkFeeOs: 18n * dem, storageFeeOs: storage}, {priceOs: 5n * dem, networkFeeOs: 18n * dem, storageFeeOs: 0n}]);
  assert.equal(w.wallet.ledger.spentToday(), 43n * dem);

  const before = w.bytes();
  w.ledger(w.stateDir).setUserLimit(43n * dem);
  w.options.config.dailyCapOs = 43n * dem;
  await w.open();
  await check(w, A, five);
  assert.deepEqual(w.bytes(), before);

  const exact = await world(t, {cap: 43n * dem, paid}), short = await world(t, {cap: 43n * dem - 1n, paid});
  await check(exact, A, five);
  assert.equal(exact.wallet.remainingOs(), 0n);
  seen.calls.length = 0;
  await refuses(short, () => check(short, A, five), overCap);
  for (const reserve of [0n, undefined, -1n, 2, null])
    await refuses(short, () => short.wallet.checkBudget({price: {amount: '5'}, payee}, FEE, reserve, A), code('purchase_storage_reserve_required'));
  assert.deepEqual(seen.calls, []);
});

test('each budget refusal keeps its own code, releases its owner and leaves the reserved stages in place', async t => {
  const seen = watchLane(t);
  const w = await world(t);
  async function ends(attempt, expected) {
    await refuses(w, attempt, expected);
    assert.equal(w.wallet.journal.isLive(seen.owner), false);
    await refuses(w, () => w.wallet.lane.reserveForPurchase(seen.owner, {purchaseId: A, priceOs: dem, storageReserveOs: storage}), ownerRequired);
  }
  const defaultCap = loadConfig({DEMOS_STATE_DIR: w.stateDir}).dailyCapOs;
  assert.equal(defaultCap, 10n * dem);
  await w.open({config: {...w.options.config, dailyCapOs: defaultCap}});
  await ends(() => check(w), overCap);

  await w.open();
  await check(w);
  assert.equal(w.wallet.journal.isLive(seen.owner), false);
  await save(w, A, payEntry(A, {amountOs: String(2n * dem)}));
  await ends(() => check(w, A, {price: '2'}), code('purchase_reservation_key_conflict'));

  await save(w, A, payEntry(A));
  const ledger = fs.readFileSync(w.buyerFile, 'utf8'), changed = JSON.parse(ledger);
  for (const parts of ['parts', 'remaining']) changed.keyedReservations[1][parts].priceOs = '1';
  fs.writeFileSync(w.buyerFile, JSON.stringify(changed));
  await ends(() => check(w), withheld);
  fs.writeFileSync(w.buyerFile, ledger);

  const released = w.ledger();
  released.settle(keyOf(A, 'payment'), 'event', {...released.keyed(keyOf(A, 'payment')).parts}, {release: true});
  await ends(() => check(w), withheld);
});

test('a refusal after the first debit closes the missing stage, and an open intent without its debit still refuses', async t => {
  const w = await world(t, {cap: 40n * dem}), {ledger} = w.wallet, reserve = ledger.reserveKeyed.bind(ledger);
  let other;
  ledger.reserveKeyed = (key, ...args) => {
    if (key === keyOf(A, 'payment')) other = spend(ledger, 2n * dem);
    return reserve(key, ...args);
  };
  await assert.rejects(check(w), overCap);
  const states = () => JSON.parse(fs.readFileSync(w.journalFile)).reservations.map(r => [r.stage, r.state]);
  assert.deepEqual(states(), [['anchor', 'open'], ['payment', 'closed-refused']]);
  assert.equal(ledger.spentToday(), 22n * dem);
  await w.open();
  w.wallet.ledger.release(other);
  await check(w);
  assert.equal(w.wallet.ledger.spentToday(), total);
  assert.deepEqual(states(), [['anchor', 'linked'], ['payment', 'closed-refused'], ['payment', 'linked']]);

  const cut = await world(t);
  cut.wallet.ledger.reserveKeyed = () => { throw Error('stopped before the debit'); };
  await assert.rejects(check(cut), /stopped before the debit/);
  await cut.open();
  await refuses(cut, () => check(cut), withheld);
});

test('the public wallet checks the saved purchase before reserving either stage', async t => {
  const seen = watchLane(t), C = purchase('changed');
  /** A Pay caller: it asks for approval, signs and sends only after the budget check. */
  async function pay(w, id, args, steps) {
    await check(w, id, args);
    steps.push('approval', 'signature', 'send');
  }
  async function reserved(changes, id = C) {
    const w = await world(t, {paid: {}});
    await reserveDirect(w, id);
    if (changes) await save(w, id, changes);
    seen.calls.length = 0;
    return w;
  }
  async function refusesPay(w, id, field, args) {
    const steps = [];
    await refuses(w, () => pay(w, id, args, steps), error => {
      assert.equal(error.code, 'purchase_reservation_invalid');
      assert.equal(error.field, field);
      assert.deepEqual(Object.keys(error).sort(), ['code', 'field']);
      assert.equal(error.message, 'purchase_reservation_invalid');
      return true;
    });
    assert.deepEqual([steps, seen.calls], [[], []], field);
    assert.equal(w.wallet.ledger.spentToday(), total);
  }

  const passing = await reserved(payEntry(C)), steps = [], before = passing.bytes();
  await pay(passing, C, {}, steps);
  assert.deepEqual(steps, ['approval', 'signature', 'send']);
  assert.deepEqual(passing.bytes(), before);
  for (const id of [B, randomUUID(), 'bad-id', '', null, 7]) {
    seen.calls.length = 0;
    await refusesPay(passing, id, 'record');
  }

  const bare = await reserved({agreementAnchor: 'done', payment: 'approved'}), status = {status: 'agreement_anchored'};
  await refusesPay(bare, C, 'record');
  await bare.wallet.store.savePurchase(C, status);
  await refusesPay(bare, C, 'state');
  assert.deepEqual(await bare.wallet.store.getPurchase(C), status);
  for (const [field, value] of Object.entries({state: 'starting', agreementAnchor: 'approved', payment: 'failed',
    amountOs: String(dem + 1n), feeCeilingOs: String(BigInt(FEE) - 1n), payee: '0x' + 'c'.repeat(64)}))
    await refusesPay(await reserved(payEntry(C, {[field]: value})), C, field);

  // The saved record can name another purchase's reservation. The journal cannot, so only this check refuses it.
  const mixed = await reserved(payEntry(C));
  await mixed.wallet.store.savePurchase(C, payEntry(C, {reservation: B}));
  await refusesPay(mixed, C, 'reservation');
  // The record is right and the journal's entry is not, as after a stop between the two saves.
  const stale = await reserved(payEntry(C));
  await save(stale, C, payEntry(C, {payment: 'failed'}));
  await stale.wallet.store.savePurchase(C, payEntry(C));
  await refusesPay(stale, C, 'payment');

  // The entry and the caller agree on a price the reserved pair does not have.
  const other = await reserved(payEntry(C, {amountOs: String(2n * dem)})), none = [];
  await refuses(other, () => pay(other, C, {price: '2'}, none), code('purchase_reservation_key_conflict'));
  assert.deepEqual(none, []);

  // The journal itself refuses these when it is read. A reservation other than the entry's own ID is one of them.
  const damage = {writes: [{writes: {payment: {state: 'approved'}}}, 'purchase_journal_field_unknown'],
    termsHash: [{termsHash: undefined}, 'purchase_journal_field_unknown'], payment: [{payment: 'unknown'}, 'purchase_journal_unreadable'],
    amountOs: [{amountOs: '01'}, 'purchase_journal_unreadable'], reservation: [{reservation: B}, 'purchase_journal_unreadable']};
  for (const [name, [changes, refusal]] of Object.entries(damage)) {
    const w = await reserved(payEntry(C)), doc = JSON.parse(fs.readFileSync(w.journalFile));
    Object.assign(doc.entries[C], changes);
    fs.writeFileSync(w.journalFile, JSON.stringify(doc));
    const none = [];
    await refuses(w, () => pay(w, C, {}, none), code(refusal));
    await refuses(w, () => w.open(), code(refusal));
    assert.deepEqual([none, seen.calls], [[], []], name);
    assert.equal(w.ledger().spentToday(), total);
  }

  // A check that waits behind another holder reads the record, and the entry, as that holder left them.
  for (const change of [
    ({store}, owner) => store.savePurchase(C, payEntry(C, {payment: 'failed'}), {owner}),
    async ({journal}, owner) => {
      assert.ok(Object.isFrozen(journal.liveView().entries[C]));
      await journal.updateUnderOwner(owner, doc => { doc.entries[C].payment = 'failed'; });
      assert.equal(journal.liveView().entries[C].payment, 'failed');
    },
  ]) {
    const queued = await reserved(payEntry(C)), {journal} = queued.wallet;
    assert.throws(journal.liveView, ownerRequired);
    const held = gate();
    const holder = journal.withLock(async owner => { await held.pause(); await change(queued.wallet, owner); });
    await held.reached;
    const waiting = assert.rejects(check(queued, C), {...invalid, field: 'payment'});
    held.release();
    await Promise.all([holder, waiting]);
    assert.deepEqual(seen.calls, []);
  }
});

test('the wallet waits for both durable links before checking coverage', async t => {
  const pause = gate(), seen = watchLane(t);
  let writes = 0, fault;
  observe(t, 'createPurchaseJournal', (real, options) => {
    const journal = real(options);
    return {...journal, withLock: (fn, ...rest) => journal.withLock(owner => { seen.owner = owner; return fn(owner); }, ...rest),
      async updateUnderOwner(...args) {
        if (++writes === 2) { await pause.pause(); if (fault) throw fault; }
        return journal.updateUnderOwner(...args);
      }};
  });
  const w = await world(t);
  let settled = false;
  const checking = check(w).then(() => { settled = true; });
  await pause.reached;
  assert.equal(settled, false);
  assert.deepEqual(seen.calls, [['reserve', true]]);
  assert.equal(w.wallet.journal.isLive(seen.owner), true);
  assert.equal(w.wallet.ledger.keyedAll().length, 2);
  assert.deepEqual(w.wallet.journal.liveView().reservations.map(r => r.state), ['open', 'open']);
  pause.release();
  await checking;
  assert.deepEqual(seen.calls, [['reserve', true], ['anchor', true], ['payment', true]]);
  const saved = JSON.parse(fs.readFileSync(w.journalFile));
  assert.deepEqual(saved.reservations.map(r => [r.state, r.ledgerRevision]), [['linked', 0], ['linked', 0]]);
  const before = w.bytes();
  await w.open();
  await check(w);
  assert.deepEqual(w.bytes(), before);

  writes = 0;
  seen.calls.length = 0;
  fault = Error('link not saved');
  const failing = await world(t);
  await assert.rejects(check(failing), fault);
  assert.deepEqual(seen.calls, [['reserve', true]]);
  assert.equal(failing.wallet.journal.isLive(seen.owner), false);
  const open = JSON.parse(fs.readFileSync(failing.journalFile)).reservations;
  assert.deepEqual(open.map(r => r.state), ['open', 'open']);
  fault = undefined;
  await failing.open();
  await check(failing);
  assert.equal(failing.wallet.ledger.spentToday(), total);
});

/**
 * Runs `run` and returns, in order, each write, sync and rename made under the ledger lock and each journal commit
 * with its reservation states. With `failing`, the sync of that number fails, counted from zero.
 */
async function saves(t, w, run, failing, describe = states) {
  const events = [], paths = new Map(), locked = () => fs.existsSync(w.buyerFile + '.lock');
  const names = {[w.dir + '/keys']: 'parent', [w.budget]: 'folder', [w.buyerFile]: 'ledger',
    [w.dir]: 'state parent', [w.stateDir]: 'state folder', [w.list]: 'list'};
  const name = path => names[path] ?? (!path?.endsWith('.tmp') ? undefined
    : path.startsWith(w.buyerFile) ? 'temporary' : path.startsWith(w.list) ? 'list temporary' : undefined);
  let syncs = 0;
  await intercept(t, 'openSync', (open, path, ...rest) => { const fd = open(path, ...rest); paths.set(fd, path); return fd; }, () =>
    intercept(t, 'writeFileSync', (write, target, ...rest) => {
      if (name(paths.get(target) ?? target) === 'temporary') events.push('write');
      return write(target, ...rest);
    }, () => intercept(t, 'fsyncSync', (sync, fd) => {
      if (locked()) {
        events.push('sync ' + name(paths.get(fd)));
        if (syncs++ === failing) throw unsaved;
      }
      return sync(fd);
    }, () => intercept(t, 'renameSync', (rename, from, to) => {
      rename(from, to);
      if (to === w.buyerFile) events.push('rename');
      if (to === w.list) events.push('rename list');
      if (to === w.journalFile) events.push('journal ' + describe(w));
    }, run))));
  return events;
}
const unsaved = Object.assign(Error('disk failed'), {code: 'EIO'});
const states = w => JSON.parse(fs.readFileSync(w.journalFile)).reservations.map(r => r.state).join();
const temporary = w => fs.readdirSync(w.dir, {recursive: true}).filter(file => /\.(tmp|lock)$|-lock$/.test(file));

test('a debit is on disk before the journal links it, and a failed save links nothing and is saved again on a repeat', async t => {
  const write = ['write', 'sync temporary', 'rename', 'sync folder'], again = ['sync ledger', 'sync folder'], linked = 'journal linked,linked';
  // The first debit puts the ledger on the state folder's list. Every later one saves that entry again before it debits.
  const listed = ['sync state parent', 'sync list temporary', 'rename list', 'sync state folder'], relisted = ['sync list', 'sync state folder'];
  const debit = [...relisted, ...write], fresh = [...relisted, 'sync parent', ...write];
  const first = await world(t);
  assert.deepEqual(await saves(t, first, () => check(first)), ['journal open,open', ...listed, 'sync parent', ...write, ...debit, linked]);
  for (const file of [first.buyerFile, first.list]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(await saves(t, first, () => check(first)), []);

  const anchor = 20n * dem, unlisted = {spent: 0n, repeat: [...listed, 'sync parent', ...write, ...debit, linked]};
  const undebited = {spent: 0n, repeat: [...fresh, ...debit, linked]}, half = {spent: anchor, repeat: [...again, ...debit, linked]};
  const failures = [
    unlisted, // the folder that holds the state folder
    unlisted, // the list's temporary file
    undebited, // the state folder, after the list was renamed into place
    undebited, // the folder that holds the new ledger folder
    undebited, // the first temporary file
    half, // the ledger folder, after the first debit was renamed into place
    half, // the list, before the second debit
    half, // the state folder
    half, // the second temporary file
    {spent: total, repeat: [...again, ...again, linked]},
  ];
  for (const [failing, {spent, repeat}] of failures.entries()) {
    const w = await world(t);
    const unlinked = async (attempt, number) => {
      await assert.rejects(saves(t, w, attempt, number), unsaved);
      assert.equal(states(w), 'open,open');
      assert.equal(w.ledger().spentToday(), spent);
      assert.deepEqual(temporary(w), []);
    };
    await unlinked(() => check(w), failing);
    await w.open();
    // Half a pair gives the wallet no credit. Only a repeat that finds both debits may answer, once both are saved.
    if (spent !== total) await refuses(w, () => check(w), withheld);
    else for (const number of [0, 1, 2, 3]) await unlinked(() => check(w), number);
    assert.deepEqual(await saves(t, w, () => spent === total ? check(w) : reserveDirect(w)), repeat);
    assert.equal(w.ledger().spentToday(), total);
    assert.equal(w.ledger().keyedAll().length, 2);
  }
});

test('a wallet without a whole, nonnegative daily limit is refused before any file is read, and a zero limit permits no purchase', async t => {
  const w = await world(t, {start: false}), before = fs.readdirSync(w.dir, {recursive: true}), touched = [];
  const {dailyCapOs, ...missing} = w.options.config;
  assert.equal(dailyCapOs, 100n * dem);
  const watched = ['realpathSync', 'openSync', 'readFileSync', 'existsSync', 'lstatSync', 'statSync', 'mkdirSync'];
  const watch = run => watched.reduce((next, method) => () => intercept(t, method, (original, path, ...rest) => {
    if (String(path).startsWith(w.dir)) touched.push(method);
    return original(path, ...rest);
  }, next), run)();
  const configs = [missing, ...[undefined, null, 10, Number.NaN, '10', '', -1n].map(value => ({...missing, dailyCapOs: value}))];
  for (const create of [wallet.createKeystoreWalletActions, seam.createKeystoreWalletActions]) for (const config of configs)
    await watch(() => assert.rejects(create({...w.options, config}), {message: 'purchase_configuration_refused'}, String(config.dailyCapOs)));
  assert.deepEqual(touched, []);
  assert.deepEqual(fs.readdirSync(w.dir, {recursive: true}), before);

  await w.open({config: {...missing, dailyCapOs: 0n}});
  assert.equal(w.wallet.remainingOs(), 0n);
  await refuses(w, () => check(w), overCap);
  await assert.rejects(w.wallet.checkBudget({price: {amount: '1'}, payee}, FEE, storage), /exceeds today's remaining limit/);
});

/** Runs in a fresh process: opens a wallet and reports what the funded entries do, with the keystore file watched. */
const FUNDED = `
  import assert from 'node:assert/strict';
  import fs from 'node:fs';
  import {syncBuiltinESMExports} from 'node:module';
  import {tmpdir} from 'node:os';
  import {join} from 'node:path';
  const reads = [], key = () => join(dir, 'wallet.json');
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'wallet-gate-')));
  fs.writeFileSync(key(), '{}');
  for (const name of ['openSync', 'readFileSync']) {
    const original = fs[name];
    fs[name] = (path, ...rest) => { if (path === key()) reads.push(name); return original(path, ...rest); };
  }
  syncBuiltinESMExports();
  const wallet = await import('./src/wallet.mjs'), seam = await import('./src/wallet-seam.mjs');
  const refused = {code: 'funded_purchase_unavailable', message: 'funded_purchase_unavailable'};
  try {
    const actions = await wallet.createKeystoreWalletActions({stateDir: dir, admitTestnet: assert.fail,
      config: {network: 'testnet', writesEnabled: true, keystorePath: key(), stateDir: dir, dailyCapOs: 1n}});
    for (const gate of [wallet.requireFundedPurchase, seam.requireFundedPurchaseGate]) {
      if (process.env.DACS_TEST_ACTIVATION_FIXTURE === 'held') assert.throws(gate, refused);
      else assert.equal(gate(), undefined);
    }
    for (const stop of [false, true]) {
      if (stop) fs.writeFileSync(join(dir, 'STOP'), '');
      assert.equal(actions.guards.stopCheck(), stop);
      for (const action of ['start', 'purchase']) await assert.rejects(actions[action](), refused);
    }
    await assert.rejects(actions.checkBudget({price: {amount: '1'}}, '1', 1n), refused);
    assert.deepEqual(reads, []);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }`;

test('the held activation refuses funded purchases before a keystore read, and the test activation opens only the gate', () => {
  for (const selector of ['held', 'testnet-tp1'])
    child(FUNDED, {preload: ['--import', activationHook], env: {DACS_TEST_ACTIVATION_FIXTURE: selector}});
});

test('the public funded check is one call of the seam gate, and the wallet factory is the seam factory', t => {
  let calls = 0;
  observe(t, 'requireFundedPurchaseGate', real => { calls++; return real(); });
  assert.equal(wallet.requireFundedPurchase(), undefined);
  assert.equal(calls, 1);
  assert.equal(seam.requireFundedPurchaseGate(), undefined);
  const refusal = Error('gate closed');
  observe(t, 'requireFundedPurchaseGate', () => { throw refusal; });
  assert.throws(wallet.requireFundedPurchase, refusal);
  assert.equal(wallet.createKeystoreWalletActions, seam.createKeystoreWalletActions);
  assert.doesNotMatch(source('wallet.mjs'), /activation/i);
});

test('the wallet seam gets its fee bound only from the installed client', () => {
  function checkFeeSource(text) {
    assert.match(text, /import \{[^}]*\bPAID_WRITE_FEE_CEILING_OS\b[^}]*\} from '@kynesyslabs\/dacs-client';/);
    assert.match(text, /feeOs > BigInt\(PAID_WRITE_FEE_CEILING_OS\)/);
    assert.doesNotMatch(text, /FEE_CEILING_DEM|MAX_PRICE_OS|protocol(?:-contract)?\.mjs|write-fee|\b[1-9][0-9_]{7,}n?\b/);
  }
  const text = source('wallet-seam.mjs');
  checkFeeSource(text);
  assert.match(source('fees.mjs'), /from '@kynesyslabs\/dacs-client'[\s\S]*client\.PAID_WRITE_FEE_CEILING_OS/);
  assert.match(source('write-fee.mjs'), /FEE_CEILING_DEM = '0\.3'/);
  for (const planted of [text + "\nconst limit = '18000000000';", text + '\nconst limit = 18_000_000_000n;',
    text.replace("'@kynesyslabs/dacs-client'", "'./write-fee.mjs'"), text + "\nimport {FEE_CEILING_DEM} from './write-fee.mjs';",
    text.replace('feeOs > BigInt(PAID_WRITE_FEE_CEILING_OS)', 'false')])
    assert.throws(() => checkFeeSource(planted), assert.AssertionError);
});

/** Runs in a fresh process whose installed client reports another fee ceiling. */
const CHANGED_FEE = `
  import assert from 'node:assert/strict';
  import fs from 'node:fs';
  import {tmpdir} from 'node:os';
  import {join} from 'node:path';
  import {SpendLedger} from './dist/spend.js';
  import {createPurchaseJournal} from './src/journal.mjs';
  import {createKeystoreWalletActions} from './src/wallet.mjs';
  import {openStoredWallet} from './test/buyer/store-fixture.mjs';
  const dem = 1_000_000_000n, fee = process.env.DACS_TEST_FEE_CEILING_OS, id = 'pur_changedfee000000', payee = '0x' + 'a'.repeat(64);
  const dir = fs.mkdtempSync(join(tmpdir(), 'wallet-fee-')), keystorePath = join(dir, 'wallet.json');
  let opened;
  try {
    fs.writeFileSync(keystorePath, '{}');
    new SpendLedger(dir, dem).setUserLimit(100n * dem);
    const journal = createPurchaseJournal({keystorePath});
    await journal.open();
    await journal.update(doc => { doc.entries[id] = {termsHash: 'a'.repeat(64), state: 'started', reservation: id, payee,
      amountOs: String(dem), feeCeilingOs: fee, agreementAnchor: 'done', payment: 'approved'}; });
    opened = await openStoredWallet({after() {}}, options => createKeystoreWalletActions({stateDir: dir, admitTestnet: assert.fail, ...options,
      config: {network: 'testnet', writesEnabled: true, keystorePath, stateDir: dir, dailyCapOs: 100n * dem}}), keystorePath);
    const {wallet} = opened;
    const check = fee => wallet.checkBudget({price: {amount: '1'}, payee}, fee, 2n * dem, id);
    await assert.rejects(check(String(BigInt(fee) + 1n)), {code: 'purchase_authority_refused'});
    assert.deepEqual(wallet.ledger.keyedAll(), []);
    await check(fee);
    assert.deepEqual(wallet.ledger.keyedAll().map(r => r.parts), [
      {priceOs: 0n, networkFeeOs: BigInt(fee), storageFeeOs: 2n * dem}, {priceOs: dem, networkFeeOs: BigInt(fee), storageFeeOs: 0n}]);
  } finally { opened?.close(); fs.rmSync(dir, {recursive: true, force: true}); }`;

test('a fee at the installed ceiling passes, one unit more refuses, and a changed ceiling moves the bound and both reserved fees', async t => {
  const seen = watchLane(t), w = await world(t);
  await refuses(w, () => check(w, A, {fee: String(BigInt(FEE) + 1n)}), code('purchase_authority_refused'));
  assert.deepEqual(seen.calls, []);
  await check(w);
  assert.equal(w.wallet.ledger.spentToday(), total);
  child(CHANGED_FEE, {preload: ['--import', feeHook], env: {DACS_TEST_FEE_CEILING_OS: '5000000000'}});
});

test('a wallet without an absolute state directory is refused before any file is touched', async t => {
  const built = [];
  for (const name of ['createPurchaseJournal', 'createReservationLane', 'createGuards'])
    observe(t, name, (real, ...args) => { built.push(name); return real(...args); });
  observe(t, 'SpendLedger', () => built.push('SpendLedger'));
  const w = await world(t, {paid: {}, start: false}), before = fs.readdirSync(w.dir, {recursive: true});
  for (const create of [wallet.createKeystoreWalletActions, seam.createKeystoreWalletActions]) {
    for (const stateDir of [undefined, null, '', 7, 'state', './state'])
      await assert.rejects(create({...w.options, stateDir}), code('wallet_state_dir_required'));
    await assert.rejects(create(), code('wallet_state_dir_required'));
  }
  assert.deepEqual(built, []);
  assert.deepEqual(fs.readdirSync(w.dir, {recursive: true}), before);
  await w.open();
  assert.deepEqual(built, ['createPurchaseJournal', 'SpendLedger', 'createGuards', 'createReservationLane']);
});

test('the wallet ledger sits beside the real keystore and shares its cap, clock and state directory with the lane', async t => {
  const built = [];
  observe(t, 'SpendLedger', (...args) => built.push(args));
  const w = await world(t, {cap: 100n * dem}), link = join(w.dir, 'link');
  fs.symlinkSync(w.key, link);
  await w.open({config: {...w.options.config, keystorePath: link}});
  for (const args of built) assert.deepEqual(args, [w.budget, 100n * dem, w.options.now, w.stateDir]);
  assert.equal(built.length, 2);
  await check(w);
  assert.ok(fs.existsSync(w.buyerFile));
  assert.equal(fs.existsSync(link + '.purchase-budget'), false);

  const move = {purchaseId: A, moveId: 'next-day'}, days = () => w.wallet.ledger.keyedAll().map(r => r.day);
  assert.deepEqual(days(), ['2027-01-15', '2027-01-15']);
  w.time += DAY;
  await refuses(w, () => check(w), code('purchase_reservation_day_changed'));
  await w.wallet.journal.withLock(owner => w.wallet.lane.rolloverIfDue(owner, move));
  assert.deepEqual(days(), ['2027-01-16', '2027-01-16']);

  const {ledger} = w.wallet, remaining = () => w.wallet.remainingOs();
  assert.equal(remaining(), 61n * dem);
  ledger.setUserLimit(50n * dem);
  assert.equal(remaining(), 11n * dem);
  ledger.setUserLimit(500n * dem);
  assert.equal(remaining(), 61n * dem);
  const {dailyCapOs} = loadConfig({DEMOS_STATE_DIR: w.stateDir});
  await w.open({config: {...w.options.config, dailyCapOs}});
  assert.equal(w.wallet.ledger.capOs, 10n * dem);

  const before = w.bytes(), plain = w.ledger();
  for (const args of [[-1n, 'purchase'], [1, 'purchase'], ['1', 'purchase'], [1n, 'transfer'], [1n]])
    assert.throws(() => ledger.checkPurchase(...args), invalid);
  assert.throws(() => plain.checkPurchase(1n, 'purchase'), invalid);
  for (const directory of ['', 'state', 7, null])
    await intercept(t, 'lstatSync', () => assert.fail('read'), () =>
      assert.throws(() => new SpendLedger(w.budget, dem, w.options.now, directory), invalid));
  assert.deepEqual(w.bytes(), before);
});

test('a purchase is refused while either ledger has closed today to new debits', async t => {
  const w = await world(t, {cap: 100n * dem}), {ledger} = w.wallet, today = w.options.now().toISOString().slice(0, 10);
  const later = code('purchase_budget_clock_behind_retry_later');
  for (const dir of [w.stateDir, w.budget]) {
    const file = join(dir, 'spend-ledger.json'), saved = contents(file);
    ledger.checkPurchase(dem, 'purchase');
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    fs.writeFileSync(file, JSON.stringify({version: 2, days: {}, prunedThrough: today}));
    assert.throws(() => ledger.checkPurchase(dem, 'purchase'), later);
    assert.throws(() => ledger.reserve({priceOs: dem, networkFeeOs: 0n, storageFeeOs: 0n}, 'purchase'), later);
    if (saved === 'ENOENT') fs.rmSync(file); else fs.writeFileSync(file, saved);
  }
  ledger.checkPurchase(dem, 'purchase');
});

const limitFile = fields => JSON.stringify({version: 1, dailyCapOs: String(100n * dem), setAt: '2027-01-15T12:00:00.000Z', ...fields});

test('the strictest daily limit counts both ledgers and allows a first purchase', async t => {
  const seen = watchLane(t);
  for (const reserve of [check, reserveDirect]) {
    const fresh = async (limit, options = {}) => world(t, {cap: total + 10n * dem, limit, ...options});
    const refused = async (w, expected = overCap) => {
      seen.calls.length = 0;
      await refuses(w, () => reserve(w, A), expected);
      assert.ok(!seen.calls.some(([name]) => STAGES.includes(name)));
    };

    const first = await fresh(total);
    await reserve(first, A);
    assert.equal(first.wallet.ledger.spentToday(), total);
    assert.equal(first.wallet.ledger.keyedAll().length, 2);
    assert.equal(fs.existsSync(first.legacyFile), false);

    // Debits in either file, or both, fill the day to exactly the limit; one unit more in either file refuses.
    for (const [buyer, legacy] of [[dem, 0n], [0n, dem], [dem, dem]]) {
      for (const [moreBuyer, moreLegacy] of [[0n, 0n], [1n, 0n], [0n, 1n]]) {
        const w = await fresh(total + buyer + legacy);
        if (buyer + moreBuyer) spend(w.ledger(), buyer + moreBuyer);
        if (legacy + moreLegacy) spend(w.ledger(w.stateDir), legacy + moreLegacy);
        if (moreBuyer + moreLegacy) { await refused(w); continue; }
        await reserve(w, A);
        const before = w.bytes();
        await reserve(w, A);
        assert.deepEqual(w.bytes(), before);
      }
    }

    // Each limit binds alone, and raising the others changes nothing.
    await refused(await fresh(total - 1n));
    await refused(await world(t, {cap: total - 1n, limit: 500n * dem}));
    const own = await fresh(500n * dem);
    own.wallet.ledger.setUserLimit(total - 1n);
    await refused(own);
    own.wallet.ledger.setUserLimit(total);
    await reserve(own, A);

    const faults = {missing: [null, /does not exist/], malformed: ['{', /not valid JSON/], oversized: [limitFile().padEnd(4097), /larger than 4096 bytes/],
      list: ['[]', /not a version 1 limit/], version: [limitFile({version: 2}), /not a version 1 limit/], extra: [limitFile({more: 1}), /not a version 1 limit/],
      zeros: [limitFile({dailyCapOs: '0100'}), /not a version 1 limit/], number: [limitFile({dailyCapOs: 100}), /not a version 1 limit/],
      negative: [limitFile({dailyCapOs: '-1'}), /not a version 1 limit/], time: [limitFile({setAt: 'yesterday'}), /not a version 1 limit/]};
    for (const [name, [text, reason]] of Object.entries(faults)) {
      const w = await fresh(500n * dem);
      if (text === null) fs.unlinkSync(w.limits);
      else fs.writeFileSync(w.limits, text);
      await refused(w, error => {
        assert.equal(error.code, overCap.code, name);
        assert.match(error.message, reason, name);
        assert.ok(error.message.includes(w.limits), name);
        return true;
      });
      fs.writeFileSync(w.limits, limitFile());
      await reserve(w, A);
    }

    for (const target of ['limits', 'buyerFile', 'legacyFile']) {
      const w = await fresh(500n * dem);
      if (target !== 'limits') spend(target === 'buyerFile' ? w.ledger() : w.ledger(w.stateDir), dem);
      const typed = target === 'limits' ? unmarked(overCap) : damagedFile;
      const deny = path => { if (path === w[target]) throw Object.assign(Error('denied'), {code: 'EACCES'}); };
      for (const method of ['readFileSync', 'lstatSync'])
        await assert.rejects(intercept(t, method, (original, path, ...rest) => { deny(path); return original(path, ...rest); }, () => reserve(w, A)), typed);
      const saved = fs.readFileSync(w[target]);
      if (target !== 'limits') {
        fs.writeFileSync(w[target], '{"version":1,"days":{"2027-01-15":"x"}}');
        await refused(w, withheld);
      }
      fs.unlinkSync(w[target]);
      fs.mkdirSync(w[target]);
      await refused(w, typed);
      fs.rmdirSync(w[target]);
      fs.symlinkSync(join(w.dir, 'absent'), w[target]);
      await refused(w, typed);
      fs.unlinkSync(w[target]);
      fs.writeFileSync(w[target], saved);
      assert.equal(JSON.parse(fs.readFileSync(w.journalFile)).reservations, undefined, target);
      await reserve(w, A);
    }

    // Midnight passes while the second ledger is read, so the two readings belong to different days.
    const w = await fresh(500n * dem);
    spend(w.ledger(w.stateDir), dem);
    const before = w.bytes();
    await assert.rejects(intercept(t, 'readFileSync', (original, path, ...rest) => {
      if (path === w.legacyFile) w.time += DAY;
      return original(path, ...rest);
    }, () => reserve(w, A)), {...overCap, message: /day changed/});
    assert.deepEqual(w.bytes(), before);
  }
});

test('missing or corrupt ledger/journal never grants reservation credit; KILL still blocks budget', async t => {
  const seen = watchLane(t);
  /** A holds its whole pair, which fills the onboarding limit. B has a saved purchase and no reservation. */
  async function leg(name, expected, damage, {id = A, reads = 0} = {}) {
    const w = await world(t, {limit: total, paid: {[A]: {}, [B]: {}}});
    await reserveDirect(w);
    await w.open();
    await damage(w);
    seen.calls.length = 0;
    delete seen.owner;
    if (expected) await refuses(w, () => check(w, id), expected);
    else await check(w, id);
    assert.equal(seen.calls.filter(([call]) => call === 'reserve').length, reads, name);
    return w;
  }

  const a = await leg('credit', null, () => {}, {reads: 1}), saved = a.bytes();
  await check(a);
  assert.deepEqual(a.bytes(), saved);
  assert.equal(a.wallet.ledger.keyedAll().length, 2);
  assert.equal(a.wallet.ledger.spentToday(), total);
  a.ledger(a.stateDir).setUserLimit(total - 1n);
  await refuses(a, () => check(a), overCap);

  const b = await leg('missing ledger', withheld, w => fs.unlinkSync(w.buyerFile));
  assert.equal(fs.existsSync(b.buyerFile), false);

  await leg('corrupt ledger', error => error instanceof SpendCapError && error.code === withheld.code, w => fs.writeFileSync(w.buyerFile, '{'));

  const d = await leg('missing journal', code('purchase_journal_missing_reconciliation_required'), w => fs.unlinkSync(w.journalFile));
  await refuses(d, () => d.open(), code('purchase_journal_missing_reconciliation_required'));

  const e = await leg('corrupt journal', code('purchase_journal_field_unknown'), w => {
    const doc = JSON.parse(fs.readFileSync(w.journalFile));
    doc.entries[A].extra = 1;
    fs.writeFileSync(w.journalFile, JSON.stringify(doc));
  });
  await refuses(e, () => e.open(), code('purchase_journal_field_unknown'));

  await leg('no credit from another purchase', overCap, () => {}, {id: B});

  const g = await leg('stopped', held, w => fs.writeFileSync(join(w.stateDir, 'KILL'), ''));
  assert.equal(seen.owner, undefined);
  fs.unlinkSync(join(g.stateDir, 'KILL'));
  await check(g);
});

test('the wallet creates one lane before recovery readers are ready', async t => {
  const seen = watchLane(t), readers = [];
  let bound, callbacks = 0, ports;
  const reader = name => (...args) => { readers.push(name); if (!bound) throw Error('read too early'); return bound[name](...args); };
  const evidence = {isVerifiedEvidence: reader('isVerifiedEvidence'), currentHistorySeq: reader('currentHistorySeq')};
  const readUnsentStart = reader('readUnsentStart');
  let lockFile;
  const settlementEvidence = given => {
    callbacks++;
    ports = given;
    assert.ok(fs.existsSync(lockFile));
    assert.throws(given.journal.liveView, ownerRequired);
    return evidence;
  };
  const w = await world(t, {start: false});
  lockFile = w.key + '.purchase-lock';
  let laneOptions;
  const count = (real, options) => { seen.lanes++; laneOptions = options; return real(options); };
  observe(t, 'createReservationLane', count);
  await w.open({settlementEvidence, readUnsentStart});
  assert.deepEqual([callbacks, seen.lanes, readers], [1, 1, []]);
  assert.equal(w.wallet.settlementEvidence, evidence);
  assert.equal(ports.journal, w.wallet.journal);
  assert.equal(ports.ledger, w.wallet.ledger);
  assert.equal(laneOptions.journal, w.wallet.journal);
  assert.equal(laneOptions.ledger, w.wallet.ledger);
  for (const name of ['isVerifiedEvidence', 'currentHistorySeq']) assert.equal(laneOptions[name], evidence[name]);
  assert.equal(laneOptions.readUnsentStart, readUnsentStart);

  const outcome = {kind: 'executed', feeOs: dem}, expected = {purchaseId: A, stage: 'payment', ...binding(A, 'payment')};
  const settle = async () => w.wallet.journal.withLock(async owner => {
    const {lane, journal} = w.wallet;
    return lane.settleStage(owner, {purchaseId: A, stage: 'payment', settlementId: 'paid', outcome, historySeq: 5,
      expectedRevision: journal.liveView().revision});
  });
  await check(w);
  await w.wallet.journal.withLock(owner => w.wallet.lane.bindReservedWrite(owner, expected));
  await w.open();
  assert.equal(w.wallet.settlementEvidence, undefined);
  assert.ok(Object.hasOwn(w.wallet, 'settlementEvidence'));
  assert.equal((await settle()).released, false);
  assert.equal(w.wallet.ledger.spentToday(), total);

  await w.open({settlementEvidence, readUnsentStart});
  bound = {currentHistorySeq: () => 5, isVerifiedEvidence: (given, saved) => {
    assert.deepEqual(saved, expected);
    return given === outcome;
  }};
  assert.equal((await settle()).released, true);
  assert.deepEqual([...new Set(readers)].sort(), ['currentHistorySeq', 'isVerifiedEvidence']);
  assert.equal(w.wallet.ledger.spentToday(), total - 17n * dem);
  await refuses(w, () => check(w), invalid);
});

test('an invalid recovery reader option refuses the wallet without a lane, a fence or a spending record', async t => {
  let lanes = 0;
  observe(t, 'createReservationLane', (real, options) => { lanes++; return real(options); });
  const ready = {isVerifiedEvidence: () => true, currentHistorySeq: () => 1};
  for (const name of ['settlementEvidence', 'readUnsentStart']) for (const value of [null, false, 'reader', ready]) {
    const w = await world(t, {paid: {}, start: false});
    await assert.rejects(w.open({[name]: value}), badEvidence);
    assert.deepEqual(fs.readdirSync(join(w.dir, 'keys')), ['wallet.json']);
  }
  for (const existing of [false, true]) {
    for (const answer of [() => { throw Error('not ready'); }, () => null, () => ({}), () => ({...ready, isVerifiedEvidence: undefined}),
      () => ({...ready, currentHistorySeq: 5}), async () => ready]) {
      const w = await world(t, {paid: existing ? {[A]: {}} : {}, start: existing});
      const before = w.bytes(), marker = w.key + '.purchase-only', initialised = w.key + '.purchase-initialized';
      const lock = w.key + '.purchase-lock';
      lanes = 0;
      let callbacks = 0;
      await assert.rejects(w.open({settlementEvidence: () => { callbacks++; assert.ok(fs.existsSync(lock)); return answer(); }}), badEvidence);
      assert.deepEqual([callbacks, lanes, fs.existsSync(lock)], [1, 0, false]);
      assert.equal(fs.existsSync(marker), existing);
      assert.equal(fs.existsSync(w.budget), false);
      if (existing) assert.deepEqual(w.bytes(), before);
      else {
        for (const file of [w.journalFile, initialised]) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        assert.deepEqual(JSON.parse(fs.readFileSync(w.journalFile)), {version: 3, revision: 0, active: null, entries: {}});
      }
      await w.open({settlementEvidence: () => ready});
      assert.ok(fs.existsSync(marker));
    }
  }
});

// One daily limit for every writer of a state folder: the other server's ledger and each purchase ledger beside it.

const amounts = (priceOs, networkFeeOs = 0n, storageFeeOs = 0n) => ({priceOs, networkFeeOs, storageFeeOs});
/** The two writes of a 5 DEM purchase, 43 DEM together: the CREATE with its storage reserve, then the payment. */
const CREATE = amounts(0n, 18n * dem, 2n * dem), PAY = amounts(5n * dem, 18n * dem);
const five = {price: '5'}, fiveEntry = {[A]: {amountOs: String(5n * dem)}};
const evidence = {settlementEvidence: () => ({isVerifiedEvidence: () => true, currentHistorySeq: () => 5})};

/** Leaves out the disk syncs of this process for a test that is not about saving. */
function quick(t) {
  const sync = t.mock.method(fs, 'fsyncSync', () => {});
  syncBuiltinESMExports();
  t.after(() => { sync.mock.restore(); syncBuiltinESMExports(); });
}

/** A state folder without a wallet: the other server's ledger with its limit file, and purchase ledgers beside it. */
function ledgers(t, {limit = 50n * dem, cap = 100n * dem, time = Date.UTC(2027, 0, 15, 12), state = 'state'} = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'shared-limit-')));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const stateDir = join(dir, state), key = join(dir, 'wallet.json'), budget = key + '.purchase-budget';
  const w = {dir, stateDir, key, budget, time, limits: join(stateDir, 'limits.json'), list: join(stateDir, 'purchase-budgets.json'),
    buyerFile: join(budget, 'spend-ledger.json'), legacyFile: join(stateDir, 'spend-ledger.json')};
  const now = () => new Date(w.time);
  w.other = new SpendLedger(stateDir, cap, now);
  w.buyerAt = name => new SpendLedger(join(dir, name + '.purchase-budget'), cap, now, stateDir);
  w.buyer = w.buyerAt('wallet.json');
  w.bytes = () => [w.buyerFile, w.legacyFile, w.list, w.limits].map(contents);
  w.other.setUserLimit(limit);
  return w;
}
const stage = (name, id = A) => [keyOf(id, name), name === 'anchor' ? CREATE : PAY, 'purchase'];
const today = w => new Date(w.time).toISOString().slice(0, 10);
const charged = (w, day = today(w)) => [w.buyerFile, w.legacyFile].reduce((sum, file) =>
  sum + (fs.existsSync(file) ? BigInt(JSON.parse(fs.readFileSync(file)).days[day] ?? '0') : 0n), 0n);
const listed = w => fs.existsSync(w.list) ? JSON.parse(fs.readFileSync(w.list)).directories : [];
const journal = w => JSON.parse(fs.readFileSync(w.journalFile));
const rows = w => (journal(w).reservations ?? []).map(r => [r.stage, r.state, r.code]);
/** The room left today for one more debit: it passes with exactly `room` and refuses one unit more. */
function assertRoom(w, room) {
  w.buyer.checkPurchase(room, 'purchase');
  declines(w, () => w.buyer.checkPurchase(room + 1n, 'purchase'), overCap);
}
/** A synchronous refusal that leaves every ledger, the list and the limit file as they were. */
function declines(w, attempt, expected) {
  const before = w.bytes();
  assert.throws(attempt, expected);
  assert.deepEqual(w.bytes(), before);
}
/** Fails every `method` call on `file` as a folder without the needed right does. */
const denied = (t, method, file, run) => intercept(t, method, (original, path, ...rest) => {
  if (path === file) throw Object.assign(Error('denied'), {code: 'EACCES'});
  return original(path, ...rest);
}, run);
/** Books purchases of one unit each in the purchase ledger and transfers of one unit each in the other server's. */
function fill(w, purchases, transfers, tag = 'fill') {
  const buyer = w.buyer ?? w.wallet.ledger, other = w.other ?? w.ledger(w.stateDir);
  // Three digits each: the ID is filled up with zeros, so 1 and 10 would name the same purchase.
  for (let n = 0; n < purchases; n++) {
    buyer.reserveKeyed(keyOf(purchase(tag + String(n).padStart(3, '0')), 'anchor'), amounts(0n, 1n), 'purchase');
  }
  return Array.from({length: transfers}, () => other.reserve(amounts(1n), 'transfer'));
}
const removeLocks = w => { for (const file of temporary(w)) fs.unlinkSync(join(w.dir, file)); };

test('a legacy reservation and a buyer cannot spend the same remaining limit', async t => {
  quick(t);
  const transfer = [amounts(21n * dem), 'this transfer'];
  const routes = {
    'the budget check': writer => writer.call('check', {price: {amount: '1'}, payee}, FEE, storage, A),
    'the lane': writer => writer.call('lane', 'reserveForPurchase', {purchaseId: A, priceOs: dem, storageReserveOs: storage}),
  };
  for (const [route, reserve] of Object.entries(routes)) {
    await t.test('the buyer debits first through ' + route, async t => {
      const w = await world(t, {limit: total});
      const buyer = await capWriter(t, w, 'wallet', {hold: {path: w.buyerFile}}), older = await capWriter(t, w, 'older');
      const reserving = reserve(buyer);
      await buyer.paused();
      const sending = older.call('reserve', ...transfer);
      await older.contended();
      assert.equal(contents(w.legacyFile), 'ENOENT');
      buyer.release();
      await reserving;
      await assert.rejects(sending, overCap);
      const again = await capWriter(t, w, 'older');
      await assert.rejects(again.call('reserve', amounts(1n), 'this transfer'), overCap);
      assert.equal(contents(w.legacyFile), 'ENOENT');
      assert.equal(charged(w), total);
      assert.deepEqual(listed(w), [w.budget]);
      assert.deepEqual(rows(w), [['anchor', 'linked', undefined], ['payment', 'linked', undefined]]);
    });

    await t.test('the other server debits first, then the buyer through ' + route, async t => {
      const w = await world(t, {limit: total});
      const older = await capWriter(t, w, 'older', {hold: {path: w.legacyFile}}), buyer = await capWriter(t, w, 'wallet');
      const sending = older.call('reserve', ...transfer);
      await older.paused();
      const reserving = reserve(buyer);
      await buyer.contended();
      assert.equal(contents(w.buyerFile), 'ENOENT');
      older.release();
      await sending;
      await assert.rejects(reserving, overCap);
      assert.deepEqual([contents(w.buyerFile), listed(w)], ['ENOENT', []]);
      assert.equal(charged(w), 21n * dem);
      assert.equal(JSON.parse(fs.readFileSync(w.legacyFile)).reservations.length, 1);
      assert.deepEqual(rows(w), [['anchor', 'closed-refused', overCap.code], ['payment', 'closed-refused', overCap.code]]);
      await assert.rejects(buyer.call('lane', 'coverage', {purchaseId: A, stage: 'anchor'}), invalid);
    });
  }

  await t.test('one unit spent between the two debits stops the second, and a repeat debits only what is missing', async t => {
    const w = await world(t, {limit: total}), {ledger, lane} = w.wallet, reserve = ledger.reserveKeyed.bind(ledger);
    let other;
    ledger.reserveKeyed = (key, ...args) => {
      const record = reserve(key, ...args);
      other ??= spend(w.ledger(w.stateDir), 1n);
      return record;
    };
    await assert.rejects(reserveDirect(w), overCap);
    assert.deepEqual(rows(w), [['anchor', 'open', undefined], ['payment', 'closed-refused', overCap.code]]);
    await w.wallet.journal.withLock(() => assert.throws(() => lane.coverage({purchaseId: A, stage: 'anchor'}), invalid));
    assert.equal(charged(w), 20n * dem + 1n);
    w.ledger(w.stateDir).release(other);
    await reserveDirect(w);
    assert.equal(charged(w), total);
    assert.deepEqual(ledger.keyedAll().map(r => r.stage), ['anchor', 'payment']);
  });

  for (const short of [0n, 1n]) await t.test(`the payment is held at its save with ${short} units too little for both`, async t => {
    const w = await world(t, {limit: 60n * dem - short});
    const buyer = await capWriter(t, w, 'wallet', {hold: {path: w.buyerFile, nth: 1}}), older = await capWriter(t, w, 'older');
    const reserving = routes['the lane'](buyer);
    await buyer.paused();
    const sending = older.call('reserve', ...transfer);
    await older.contended();
    buyer.release();
    await reserving;
    if (short) await assert.rejects(sending, overCap); else await sending;
    assert.equal(charged(w), short ? total : 60n * dem);
  });

  await t.test('the list of purchase ledgers is used whole or not at all', async t => {
    const w = ledgers(t), second = join(w.dir, 'second.purchase-budget');
    w.buyer.reserveKeyed(...stage('anchor'));
    const saved = contents(w.list), list = (...directories) => JSON.stringify({version: 1, directories});
    const alias = join(w.dir, 'alias.purchase-budget'), file = join(w.dir, 'file.purchase-budget');
    fs.symlinkSync(w.budget, alias);
    fs.symlinkSync(w.dir, join(w.dir, 'link'));
    fs.writeFileSync(file, '');
    const absent = Array.from({length: 700}, (_, n) => join(w.dir, String(n).padEnd(60, 'x') + '.purchase-budget'));
    const attempts = [() => w.other.check(1n, 'transfer'), () => spend(w.other, 1n),
      () => w.buyer.checkPurchase(0n, 'purchase'), () => w.buyer.reserveKeyed(...stage('payment'))];
    const refused = () => { for (const attempt of attempts) declines(w, attempt, unmarked(withheld)); };
    for (const text of ['{', '[]', 'null', '{"version":1}', '{"version":2,"directories":[]}', '{"version":1,"directories":{}}',
      '{"version":1,"directories":[],"more":1}', list(7), list(w.budget, w.budget), list('wallet.json.purchase-budget'),
      list(join(w.dir, 'x') + '/../wallet.json.purchase-budget'), list(w.stateDir), list(join(w.dir, 'wallet.json')), list(alias),
      list(join(w.dir, 'link', 'wallet.json.purchase-budget')), list(file), list(w.budget).padEnd(65_537), list(w.budget, ...absent)]) {
      fs.writeFileSync(w.list, text);
      refused();
    }
    fs.unlinkSync(w.list);
    fs.mkdirSync(w.list);
    refused();
    fs.rmdirSync(w.list);
    fs.symlinkSync(join(w.dir, 'absent'), w.list);
    refused();
    fs.unlinkSync(w.list);
    fs.writeFileSync(w.list, saved);
    for (const method of ['lstatSync', 'readFileSync']) await denied(t, method, w.list, refused);

    // A list with no room for one more folder stops that purchase ledger's first debit.
    const full = [w.budget], more = () => list(...full, join(w.dir, full.length + '.purchase-budget'));
    while (more().length <= 65_536) full.push(join(w.dir, full.length + '.purchase-budget'));
    fs.writeFileSync(w.list, list(...full));
    const newcomer = w.buyerAt('second');
    newcomer.checkPurchase(1n, 'purchase');
    declines(w, () => newcomer.reserveKeyed(...stage('anchor', B)), unmarked(withheld));
    assert.equal(fs.existsSync(join(second, 'spend-ledger.json')), false);
    fs.writeFileSync(w.list, saved);

    // The state folder is never a purchase ledger, whatever its name.
    const own = ledgers(t, {state: 'state.purchase-budget'});
    fs.writeFileSync(own.list, list(own.stateDir));
    declines(own, () => own.other.check(1n, 'transfer'), unmarked(withheld));
  });

  await t.test('a second purchase ledger counts the first one once', async t => {
    const w = ledgers(t), second = w.buyerAt('second');
    w.buyer.reserveKeyed(...stage('anchor'));
    second.checkPurchase(30n * dem, 'purchase');
    declines(w, () => second.checkPurchase(30n * dem + 1n, 'purchase'), overCap);
    second.reserveKeyed(keyOf(B, 'anchor'), amounts(0n, 10n * dem), 'purchase');
    assertRoom(w, 20n * dem);
    assert.deepEqual(listed(w), [w.budget, join(w.dir, 'second.purchase-budget')]);
    spend(w.other, 20n * dem);
    declines(w, () => spend(w.other, 1n), overCap);
    // A listed folder that is gone counts as zero, as an absent ledger does.
    fs.rmSync(join(w.dir, 'second.purchase-budget'), {recursive: true});
    assertRoom(w, 10n * dem);
  });

  await t.test('a purchase ledger that cannot be listed is not debited', async t => {
    const w = await world(t);
    await assert.rejects(intercept(t, 'renameSync', (rename, from, to) => {
      if (to === w.list) throw unsaved;
      return rename(from, to);
    }, () => reserveDirect(w)), unsaved);
    assert.deepEqual([contents(w.buyerFile), contents(w.list), temporary(w)], ['ENOENT', 'ENOENT', []]);

    // Killed after the list is saved and before the debit is: the ledger is listed, holds nothing and is debited once later.
    const buyer = await capWriter(t, w, 'wallet', {hold: {path: w.buyerFile, end: true}});
    await assert.rejects(routes['the lane'](buyer), code('writer_ended'));
    await buyer.gone;
    assert.deepEqual([contents(w.buyerFile), listed(w)], ['ENOENT', [w.budget]]);
    removeLocks(w);
    const older = w.ledger(w.stateDir);
    older.release(spend(older, 100n * dem));
    await w.open();
    await reserveDirect(w);
    assert.equal(charged(w), total);
    assert.deepEqual(listed(w), [w.budget]);
  });

  await t.test('both locks share one deadline, and a lock of someone else stays', t => {
    const w = ledgers(t), common = w.legacyFile + '.lock', own = w.buyerFile + '.lock';
    fs.mkdirSync(w.budget);
    const refused = code('purchase_budget_locked_reconcile_before_retry');
    for (const [held, freed] of [[[common]], [[own]], [[common, own], common]]) {
      for (const lock of held) fs.writeFileSync(lock, 'foreign');
      let elapsed = 0;
      const clock = t.mock.method(Date, 'now', () => {
        if ((elapsed += 10) === 3_000 && freed) fs.unlinkSync(freed);
        return elapsed;
      });
      assert.throws(() => w.buyer.reserveKeyed(...stage('anchor')), error => refused.code === error.code && error.step === undefined);
      clock.mock.restore();
      assert.ok(elapsed >= 5_000 && elapsed < 5_200, String(elapsed));
      const left = held.filter(lock => lock !== freed);
      assert.deepEqual(left.map(contents), left.map(() => 'foreign'));
      assert.deepEqual([common, own].filter(lock => fs.existsSync(lock)), left);
      for (const lock of left) fs.unlinkSync(lock);
    }
    assert.deepEqual([contents(w.buyerFile), listed(w)], ['ENOENT', []]);
  });

  await t.test('a day change keeps the shared limit', t => {
    const causes = {
      'the other server spent': [w => { w.spent = spend(w.other, 50n * dem - 1n); }, w => w.other.release(w.spent)],
      'the limit was lowered': [w => w.other.setUserLimit(20n * dem - 1n), w => w.other.setUserLimit(50n * dem)],
      'the limit file is gone': [w => fs.unlinkSync(w.limits), w => w.other.setUserLimit(50n * dem)],
      'the limit file is damaged': [w => fs.writeFileSync(w.limits, '{'), w => fs.writeFileSync(w.limits, limitFile())],
    };
    for (const [name, [cause, undo]] of Object.entries(causes)) {
      const w = ledgers(t), key = keyOf(A, 'anchor');
      const {day} = w.buyer.reserveKeyed(...stage('anchor'));
      w.time += DAY;
      cause(w);
      for (const id of ['next', 'next', 'another']) declines(w, () => w.buyer.rollover(key, id), overCap);
      assert.deepEqual([w.buyer.keyed(key).day, charged(w, day)], [day, 20n * dem], name);
      assert.throws(() => w.buyer.egressSnapshot(key, 'anchor'), code('purchase_reservation_day_changed'));
      undo(w);
      for (let repeat = 0; repeat < 2; repeat++) assert.equal(w.buyer.rollover(key, 'next').moves.length, 1);
      assert.deepEqual([w.buyer.keyed(key).day, charged(w, day), charged(w)], [today(w), 0n, 20n * dem], name);
    }
  });

  await t.test('each debit compares again with the day as it is then', t => {
    // At midnight the new day is already full, so the debit does not fit there either.
    const changes = {spending: (w, os) => spend(w.other, os), 'a lower limit': w => w.other.setUserLimit(19n * dem),
      midnight: (w, os) => { w.time += DAY; spend(w.other, os); }};
    for (const [name, change] of Object.entries(changes)) for (const saved of [[], ['anchor']]) {
      const w = ledgers(t);
      w.buyer.checkPurchase(43n * dem, 'purchase');
      const day = today(w);
      for (const name of saved) w.buyer.reserveKeyed(...stage(name));
      // One DEM less where the CREATE already holds 20 of the 50 DEM.
      change(w, saved.length ? 30n * dem : 31n * dem);
      for (const name of saved.length ? ['payment'] : ['anchor', 'payment']) declines(w, () => w.buyer.reserveKeyed(...stage(name)), overCap);
      assert.deepEqual(w.buyer.keyedAll().map(r => [r.stage, r.day]), saved.map(name => [name, day]), name);
    }
    const w = ledgers(t);
    w.buyer.checkPurchase(43n * dem, 'purchase');
    w.time += DAY;
    assert.equal(w.buyer.reserveKeyed(...stage('anchor')).day, today(w));
  });

  await t.test('a file that cannot be looked up is not an absent one', async t => {
    const w = ledgers(t);
    w.buyer.reserveKeyed(...stage('anchor'));
    spend(w.other, dem);
    const expected = {buyerFile: damagedFile, legacyFile: damagedFile, limits: unmarked(overCap), list: unmarked(withheld)};
    for (const [target, refusal] of Object.entries(expected)) {
      const attempts = [() => w.buyer.checkPurchase(0n, 'purchase'), () => w.buyer.reserveKeyed(...stage('payment')),
        () => w.other.check(1n, 'transfer'), () => spend(w.other, 1n)];
      const refused = () => { for (const attempt of attempts) declines(w, attempt, refusal); };
      await denied(t, 'lstatSync', w[target], refused);
      const saved = contents(w[target]);
      fs.unlinkSync(w[target]);
      fs.symlinkSync(join(w.dir, 'absent'), w[target]);
      refused();
      if (target === 'limits') assert.equal(w.other.userLimitOs(), 0n);
      fs.unlinkSync(w[target]);
      if (target.endsWith('File')) w.buyer.checkPurchase(0n, 'purchase');
      if (target === 'limits') assert.equal(w.other.userLimitOs(), null);
      fs.writeFileSync(w[target], saved);
    }
    w.buyer.reserveKeyed(...stage('payment'));
    assert.equal(charged(w), 44n * dem);
  });

  await t.test('a spend file that cannot be used says so, and nothing else does', async t => {
    const w = ledgers(t, {limit: 90n * dem}), secondFile = join(w.dir, 'second.purchase-budget', 'spend-ledger.json');
    w.buyer.reserveKeyed(...stage('anchor'));
    const second = w.buyerAt('second');
    second.reserveKeyed(keyOf(B, 'anchor'), amounts(0n, dem), 'purchase');
    const open = spend(w.other, dem), day = today(w);
    const damage = {'broken text': () => '{', version: file => ({...file, version: 3}), 'a total below its rows': file => ({...file, days: {[day]: '0'}}),
      'a count of zero': file => ({...file, sends: {[day]: 0}}), 'a count as text': file => ({...file, sends: {[day]: '1'}}),
      'a count for no day': file => ({...file, sends: {today: 1}}), 'a count for a day that does not exist': file => ({...file, sends: {'2027-02-30': 1}}),
      'a count as a list': file => ({...file, sends: [1]})};
    for (const file of [w.buyerFile, w.legacyFile, secondFile]) {
      const attempts = [() => w.buyer.checkPurchase(0n, 'purchase'), () => w.buyer.reserveKeyed(...stage('payment')), () => spend(w.other, 1n),
        ...(file === w.legacyFile ? [() => w.other.release(open)] : []),
        ...(file === w.buyerFile ? [() => w.buyer.settle(keyOf(A, 'anchor'), 'paid', CREATE, {release: true}), () => w.buyer.rollover(keyOf(A, 'anchor'), 'next')] : [])];
      const refused = () => {
        const before = contents(file);
        for (const attempt of attempts) declines(w, attempt, damagedFile);
        assert.equal(contents(file), before);
      };
      const saved = contents(file);
      for (const change of Object.values(damage)) {
        const damaged = change(JSON.parse(saved));
        fs.writeFileSync(file, typeof damaged === 'string' ? damaged : JSON.stringify(damaged));
        refused();
      }
      fs.unlinkSync(file);
      fs.mkdirSync(file);
      refused();
      fs.rmdirSync(file);
      fs.symlinkSync(join(w.dir, 'absent'), file);
      refused();
      fs.unlinkSync(file);
      fs.writeFileSync(file, saved);
      for (const method of ['lstatSync', 'readFileSync']) await denied(t, method, file, refused);
    }
    w.time -= DAY;
    fs.writeFileSync(w.legacyFile, JSON.stringify({version: 2, days: {}, prunedThrough: today(w)}));
    declines(w, () => w.buyer.reserveKeyed(...stage('payment')), unmarked(later));
    w.time += DAY;
    await assert.rejects(intercept(t, 'fsyncSync', () => { throw unsaved; }, () => w.buyer.reserveKeyed(...stage('payment'))), error =>
      error === unsaved && error.step === undefined);
  });

  await t.test('nothing is freed from a damaged purchase ledger, and a damaged file of the other server does not stop a proven release', async t => {
    const settle = (w, id, stage, outcome) => w.wallet.journal.withLock(owner => w.wallet.lane.settleStage(owner, {purchaseId: id, stage,
      settlementId: 'paid', outcome, historySeq: 5, expectedRevision: w.wallet.journal.liveView().revision}));
    const w = await world(t, {options: {...evidence, readUnsentStart: () => unsentProof(w, A)}, paid: {}});
    for (const id of [A, B]) await reserveDirect(w, id);
    await w.wallet.journal.withLock(owner => w.wallet.lane.bindReservedWrite(owner, {purchaseId: B, stage: 'payment', ...binding(B, 'payment')}));
    const paid = {kind: 'executed', feeOs: dem}, release = () => releaseUnsent(w, A), older = w.ledger(w.stateDir);
    spend(older, dem);
    const damageEach = async (file, run) => {
      const saved = contents(file);
      fs.writeFileSync(file, '{');
      await run();
      assert.equal(contents(file), '{');
      fs.writeFileSync(file, saved);
      for (const method of ['lstatSync', 'readFileSync']) await denied(t, method, file, run);
    };
    await damageEach(w.buyerFile, async () => {
      await refuses(w, () => settle(w, B, 'payment', paid), damagedFile);
      await refuses(w, release, error => {
        assert.deepEqual([error.code, error.step], ['purchase_release_unproven', undefined]);
        assert.deepEqual([error.cause.code, error.cause.step], [withheld.code, 'spend-ledger']);
        return true;
      });
    });
    assert.deepEqual([journal(w).settlementIntents, charged(w)], [undefined, 2n * total + dem]);

    fs.writeFileSync(w.legacyFile, '{');
    await settle(w, B, 'payment', paid);
    await release();
    const after = w.bytes();
    await settle(w, B, 'payment', paid);
    await release();
    assert.deepEqual(w.bytes(), after);
    assert.equal(w.ledger().spentToday(), total - 17n * dem);
    await refuses(w, () => reserveDirect(w, purchase('third')), damagedFile);
  });

  await t.test('a day closed in one ledger takes no new debit in any other', t => {
    const w = ledgers(t), second = w.buyerAt('second'), day = today(w);
    w.buyer.reserveKeyed(...stage('anchor'));
    w.time += DAY;
    w.buyer.rollover(keyOf(A, 'anchor'), 'next');
    const debits = [() => spend(w.other, 1n), () => w.other.check(1n, 'transfer'),
      () => second.reserveKeyed(keyOf(B, 'anchor'), amounts(0n, 1n), 'purchase'), () => second.checkPurchase(1n, 'purchase')];
    w.time -= DAY;
    assert.equal(today(w), day);
    for (const debit of debits) declines(w, debit, later);
    // Nothing is added here, so the closed day says nothing against it.
    second.checkPurchase(0n, 'purchase');
    w.time += DAY;
    for (const debit of debits) debit();
    assert.equal(charged(w), 20n * dem + 1n);
  });
});

/** The durable proof of a Start that ended without a send, and the release it allows. */
const unsentProof = (w, id) => ({operation: {id: binding(id, 'anchor').operationId, status: 'cancelled', state: {protocol: {stage: 'identity', listing: {}, attempts: []}}},
  history: [{seq: 1, type: 'created'}, {seq: 2, type: 'cancelled'}], approval1: {purchaseId: id, operationId: binding(id, 'anchor').operationId, closed: true, revision: w.closedAt}});
const releaseUnsent = (w, id) => w.wallet.journal.withLock(owner => {
  w.closedAt ??= w.wallet.journal.liveView().revision;
  return w.wallet.lane.releaseUnsentStart(owner, {purchaseId: id, operationId: binding(id, 'anchor').operationId, bindingClosedRevision: w.closedAt});
});

test("with the other server's spend file damaged, a proven release is recorded once and a new purchase is still refused", async t => {
  quick(t);
  const w = await world(t, {limit: 60n * dem, options: {readUnsentStart: () => unsentProof(w, A)}, paid: {}});
  await reserveDirect(w);
  spend(w.ledger(w.stateDir), 20n * dem);
  const saved = contents(w.legacyFile);
  fs.writeFileSync(w.legacyFile, saved.slice(1));
  await releaseUnsent(w, A);
  assert.equal(w.ledger().spentToday(), 0n);
  const released = w.bytes();
  await releaseUnsent(w, A);
  assert.deepEqual(w.bytes(), released);
  assert.deepEqual(w.wallet.ledger.keyedAll().map(r => [r.released, r.settlements.length]), [[true, 1], [true, 1]]);
  // The new purchase fits into the freed amount. What stood in the damaged file is unknown, so it is refused.
  await refuses(w, () => reserveDirect(w, B), damagedFile);
  assert.deepEqual(w.bytes(), released);
  fs.writeFileSync(w.legacyFile, saved);
  await reserveDirect(w, B);
  assert.equal(charged(w), 59n * dem);
});

test('the older wallet and a buyer cannot both take the last purchase of the day', async t => {
  quick(t);
  for (const [winner, loser] of [['wallet.json', 'older'], ['older', 'wallet.json'], ['wallet.json', 'second']]) {
    const w = ledgers(t);
    fill(w, 20, 19);
    const start = (name, hold) => capWriter(t, w, name === 'older' ? name : 'buyer', {hold, key: join(w.dir, name)});
    const take = (writer, name) => name === 'older' ? writer.call('reserve', amounts(1n), 'this transfer')
      : writer.call('reserveKeyed', keyOf(purchase(name === 'second' ? 'other' : 'last'), 'anchor'), amounts(0n, 1n), 'purchase');
    const first = await start(winner, {path: winner === 'older' ? w.legacyFile : w.buyerFile}), other = await start(loser);
    const taking = take(first, winner);
    await first.paused();
    const waiting = take(other, loser);
    await other.contended();
    first.release();
    await taking;
    await assert.rejects(waiting, {...overCap, message: /2027-01-15 already counts 40 purchases.* 40 a day/}, winner);
    assert.equal(charged(w), 40n);
    // The older wallet refuses before it asks for an approval.
    declines(w, () => w.other.check(1n, 'this transfer'), overCap);
  }

  // Forty transfers released again keep their places. Alone, the older wallet has no such count.
  const w = ledgers(t);
  for (const id of fill(w, 0, 41)) w.other.release(id);
  assert.deepEqual([w.other.spentToday(), JSON.parse(contents(w.legacyFile)).sends], [0n, {[today(w)]: 41}]);
  declines(w, () => w.buyer.reserveKeyed(...stage('anchor')), {...overCap, message: /counts 41 purchases/});
  w.time += DAY;
  w.buyer.reserveKeyed(...stage('anchor'));
  assert.equal(charged(w), 20n * dem);

  // A debit without a count, as an older version wrote it: nobody knows how many purchases it was.
  for (const alone of [true, false]) {
    const w = ledgers(t), day = today(w);
    if (!alone) { w.time -= DAY; w.buyer.reserveKeyed(...stage('anchor')); w.time += DAY; }
    fs.writeFileSync(w.legacyFile, JSON.stringify({version: 1, days: {[day]: '5'}}));
    for (const attempt of [() => w.buyer.checkPurchase(1n, 'purchase'), () => w.buyer.reserveKeyed(...stage('anchor', B))])
      declines(w, attempt, {...overCap, message: /unknown/});
    w.buyer.checkPurchase(0n, 'purchase');
    if (alone) spend(w.other, 1n); else declines(w, () => spend(w.other, 1n), {...overCap, message: /unknown/});
    assert.equal(JSON.parse(contents(w.legacyFile)).sends, undefined);
    w.time += DAY;
    w.buyer.reserveKeyed(...stage('anchor', B));
    spend(w.other, 1n);
    assert.deepEqual(JSON.parse(contents(w.legacyFile)).sends, {[today(w)]: 1});
  }
});

test('a purchase with its first debit made adds the second on a day whose count is full, and a new purchase is refused', async t => {
  quick(t);
  const w = await world(t, {limit: 50n * dem, paid: {[A]: {}, [B]: {}}}), {ledger} = w.wallet, {reserveKeyed} = ledger;
  fs.writeFileSync(w.limits, limitFile({dailyCapOs: String(50n * dem), dailyPurchases: 2}));
  // The other server's transfer takes the room of the payment and the second place of the day.
  ledger.reserveKeyed = (key, ...args) => {
    if (key === keyOf(A, 'payment')) spend(w.ledger(w.stateDir), 20n * dem);
    return reserveKeyed.call(ledger, key, ...args);
  };
  await assert.rejects(check(w), overCap);
  delete ledger.reserveKeyed;
  w.ledger(w.stateDir).setUserLimit(100n * dem);
  const full = {...overCap, message: /already counts 2 purchases and the limit is 2 a day$/};
  await refuses(w, () => check(w, B), full);
  await check(w);
  assert.equal(charged(w), 20n * dem + total);
  await refuses(w, () => check(w, B), full);
});

test('a missing or damaged limit refuses every purchase and says why', async t => {
  quick(t);
  const w = await world(t, {cap: 1000n * dem}), older = w.ledger(w.stateDir), good = contents(w.limits), kept = contents(w.journalFile);
  await check(w);
  older.check(1n, 'transfer');
  assert.notEqual(contents(w.journalFile), kept);
  const faults = {
    missing: [() => fs.unlinkSync(w.limits), /does not exist/],
    unreadable: [() => {}, /cannot be read/, run => denied(t, 'readFileSync', w.limits, run)],
    folder: [() => { fs.unlinkSync(w.limits); fs.mkdirSync(w.limits); }, /not a regular file/],
    ...Object.fromEntries(Object.entries({version: {version: 2}, amount: {dailyCapOs: 5}, 'count as text': {dailyPurchases: '1'},
      'no count': {dailyPurchases: null}, 'negative count': {dailyPurchases: -1}, 'broken count': {dailyPurchases: 1.5}})
      .map(([name, fields]) => [name, [() => fs.writeFileSync(w.limits, limitFile(fields)), /not a version 1 limit/]])),
  };
  let n = 0;
  for (const [name, [damage, reason, during = run => run()]] of Object.entries(faults)) {
    const id = purchase('fault' + n++), transfer = () => spend(older, 1n);
    await save(w, id, payEntry(id));
    damage();
    const said = error => {
      assert.equal(error.code, overCap.code, name);
      assert.match(error.message, reason, name);
      assert.ok(error.message.includes(w.limits), name);
      return true;
    };
    await during(async () => {
      for (const attempt of [() => check(w, id), () => reserveDirect(w, id)]) await refuses(w, attempt, said);
      for (const attempt of [() => older.check(1n, 'transfer'), transfer]) declines(w, attempt, said);
      assert.deepEqual(w.wallet.ledger.keyed(keyOf(A, 'anchor')).parts, {...CREATE});
      // Setting the amount never replaces what a person has to look at first. A missing file is made again.
      if (name === 'missing') older.setUserLimit(dem);
      else {
        const before = contents(w.limits);
        assert.throws(() => older.setUserLimit(dem), said);
        assert.equal(contents(w.limits), before);
      }
    });
    if (name === 'folder') fs.rmdirSync(w.limits);
    fs.writeFileSync(w.limits, good);
    await check(w, id);
    transfer();
  }

  const counted = ledgers(t);
  fs.writeFileSync(counted.limits, limitFile({dailyPurchases: 1}));
  counted.buyer.reserveKeyed(...stage('anchor'));
  counted.buyer.reserveKeyed(...stage('payment'));
  const next = [keyOf(B, 'anchor'), amounts(0n, 1n), 'purchase'];
  declines(counted, () => counted.buyer.reserveKeyed(...next), {...overCap, message: /counts 1 purchases.* 1 a day/});
  counted.other.setUserLimit(90n * dem);
  assert.equal(JSON.parse(contents(counted.limits)).dailyPurchases, 1);
  declines(counted, () => counted.buyer.reserveKeyed(...next), overCap);
  const raised = ledgers(t);
  fs.writeFileSync(raised.limits, limitFile({dailyPurchases: 1000}));
  fill(raised, 40, 0);
  declines(raised, () => raised.buyer.reserveKeyed(...next), {...overCap, message: /counts 40 purchases.* 40 a day/});
});

test("a limit lowered after the reservation stops the buyer's send and keeps the reservation", async t => {
  quick(t);
  const lowered = {amount: limitFile({dailyCapOs: String(total - 1n)}), count: limitFile({dailyPurchases: 0}), missing: null, damaged: '{'};
  const set = (w, text) => text === null ? fs.unlinkSync(w.limits) : fs.writeFileSync(w.limits, text);
  const bound = {purchaseId: A, stage: 'payment', ...binding(A, 'payment')}, {operationId} = bound;
  const register = (w, owner) => w.wallet.lane.registerStep(owner, {purchaseId: A, operationId, stages: ['payment']});
  for (const [name, text] of Object.entries(lowered)) {
    const w = await world(t), {lane, ledger} = w.wallet;
    await check(w);
    await w.wallet.journal.withLock(async owner => {
      const early = register(w, owner);
      set(w, text);
      await refuses(w, () => lane.bindReservedWrite(owner, bound), overCap);
      assert.deepEqual(w.wallet.journal.liveView().reservations.map(r => r.binding), [undefined, undefined], name);
      early.release();
      fs.writeFileSync(w.limits, limitFile());

      await lane.bindReservedWrite(owner, bound);
      const step = register(w, owner);
      let bytes = 0;
      const send = () => { lane.egressAllowed({operationId, stage: 'payment'}); bytes++; };
      set(w, text);
      declines(w, send, overCap);
      declines(w, () => step.stillCovers('payment'), overCap);
      assert.equal(bytes, 0, name);
      assert.deepEqual([w.legacyFile, w.buyerFile].filter(file => fs.existsSync(file + '.lock')), []);
      lane.coverage({purchaseId: A, stage: 'payment'});
      assert.ok(ledger.keyedAll().every(r => !r.released && r.remaining.networkFeeOs === 18n * dem));
      assert.equal(charged(w), total);
      fs.writeFileSync(w.limits, limitFile());
      step.stillCovers('payment');
      send();
      assert.equal(bytes, 1, name);
      step.release();
    });
  }
});

/** Binds one stage of a reserved purchase. */
const bind = (w, stage, id = A) => w.wallet.journal.withLock(owner => w.wallet.lane.bindReservedWrite(owner, {purchaseId: id, stage, ...binding(id, stage)}));
/** Settles one stage as executed for `feeOs`. The wallet must have been opened with `evidence`. */
const settleStage = (w, stage, {id = A, feeOs = dem, settlementId = 'paid'} = {}) => w.wallet.journal.withLock(owner =>
  w.wallet.lane.settleStage(owner, {purchaseId: id, stage, settlementId, outcome: {kind: 'executed', feeOs}, historySeq: 5,
    expectedRevision: w.wallet.journal.liveView().revision}));
const move = (w, moveId = 'next', id = A) => w.wallet.journal.withLock(owner => w.wallet.lane.rolloverIfDue(owner, {purchaseId: id, moveId}));
const intents = w => (journal(w).settlementIntents ?? []).map(i => i.state);
const moves = w => (journal(w).moves ?? []).map(m => [m.stage, m.moveId, m.state]);

test('the budget check inside a held lock refuses what the public one refuses and reserves nothing', async t => {
  quick(t);
  const C = purchase('changed'), hash = 'a'.repeat(64), seen = {locks: 0, calls: []};
  observe(t, 'createPurchaseJournal', (real, options) => {
    const journal = real(options);
    return {...journal, withLock(...args) { seen.locks++; return journal.withLock(...args); },
      updateUnderOwner(...args) { seen.calls.push('write'); return journal.updateUnderOwner(...args); }};
  });
  async function reserved({entry = {}, pair = true} = {}) {
    const w = await world(t, {paid: {}, options: evidence});
    if (pair) await reserveDirect(w, C);
    if (entry) await save(w, C, payEntry(C, entry));
    return w;
  }
  const ask = (w, {id = C, price = dem, terms = {price: {amountOs: String(price)}, seller: {payee}}, fee = FEE, reserve = storage, termsHash = hash,
    given = owner => ({owner, termsHash})} = {}) => w.wallet.journal.withLock(owner => w.wallet.lane.checkBudget(terms, fee, reserve, id, given(owner)));
  /** A Pay step that asks for its approval only after the check. The check takes no lock of its own and touches nothing. */
  async function pays(w, args, expected) {
    const before = w.bytes(), approvals = [], {ledger} = w.wallet, forbidden = ['reserveKeyed', 'rollover', 'settle', 'saveAgain', 'egressSnapshot', 'stillCovers'];
    for (const name of forbidden) ledger[name] = () => { seen.calls.push(name); throw Error(name); };
    Object.assign(seen, {locks: 0, calls: []});
    const asking = ask(w, args).then(answer => { approvals.push(answer); });
    if (expected) await assert.rejects(asking, expected); else await asking;
    for (const name of forbidden) delete ledger[name];
    assert.deepEqual([approvals, seen.locks, seen.calls], [expected ? [] : [undefined], 1, []]);
    assert.deepEqual(w.bytes(), before);
  }
  const wrong = field => ({...invalid, field});
  /** Both forms refuse the same purchase with the same code and field. */
  async function bothRefuse(w, expected, {id = C, price = 1n, ...args} = {}) {
    await refuses(w, () => check(w, id, {price: String(price), ...args}), expected);
    await pays(w, {id, price: price * dem, ...args}, expected);
  }

  const w = await reserved();
  await check(w, C);
  await pays(w);
  for (const id of [B, randomUUID(), 'bad-id', '', null, 7]) await bothRefuse(w, wrong('record'), {id});
  for (const [field, value] of Object.entries({state: 'starting', agreementAnchor: 'approved', payment: 'failed',
    amountOs: String(dem + 1n), feeCeilingOs: String(BigInt(FEE) - 1n), payee: '0x' + 'c'.repeat(64)})) {
    await save(w, C, payEntry(C, {[field]: value}));
    await bothRefuse(w, wrong(field));
  }
  // The journal's entry and the saved record both lack the state.
  const bare = await reserved({entry: null});
  await save(bare, C, {agreementAnchor: 'done', payment: 'approved'});
  await bare.wallet.store.savePurchase(C, {status: 'agreement_anchored'});
  await bothRefuse(bare, wrong('state'));
  await save(w, C, payEntry(C));
  await pays(w, {termsHash: 'b' + hash.slice(1)}, wrong('termsHash'));
  // The journal's entry is right and only the store's record differs.
  for (const [field, value] of Object.entries({payment: 'failed', payee: '0x' + 'c'.repeat(64), termsHash: 'b' + hash.slice(1)})) {
    await w.wallet.store.savePurchase(C, payEntry(C, {[field]: value}));
    await pays(w, {}, wrong(field));
  }
  await w.wallet.store.savePurchase(C, payEntry(C));
  await pays(w);

  // Neither file takes a purchase under a plain UUID, and both forms refuse one.
  const uuid = randomUUID(), {store} = w.wallet, kept = await store.listPurchases();
  await refuses(w, () => save(w, uuid, payEntry(uuid)), code('purchase_journal_write_refused'));
  await refuses(w, () => store.savePurchase(uuid, payEntry(uuid)), code('purchase_record_refused'));
  assert.deepEqual(await store.listPurchases(), kept);
  await bothRefuse(w, wrong('record'), {id: uuid});

  // A saved purchase without a reservation, then one that names the reservation of another.
  const D = purchase('unreserved'), foreign = payEntry(D, {reservation: C});
  await save(w, D, payEntry(D));
  await pays(w, {id: D}, withheld);
  await refuses(w, () => save(w, D, foreign), code('purchase_journal_write_refused'));
  await store.savePurchase(D, foreign);
  await refuses(w, () => check(w, D), wrong('reservation'));
  await pays(w, {id: D}, withheld);
  // The journal never holds such an entry. The lane still compares it, and a file changed by hand is refused as a whole.
  const naming = {...w.wallet.journal, liveView() { const view = w.wallet.journal.liveView(); return {...view, entries: {...view.entries, [D]: foreign}}; }};
  const compares = createReservationLane({ledger: w.wallet.ledger, journal: naming, clock: w.options.now, stopCheck: () => false});
  await refuses(w, () => naming.withLock(owner => compares.checkBudget(...lanePay(D), {owner, termsHash: hash})), wrong('reservation'));
  const right = contents(w.journalFile), changed = JSON.parse(right);
  changed.entries[D] = foreign;
  fs.writeFileSync(w.journalFile, JSON.stringify(changed));
  for (const attempt of [() => check(w, D), () => ask(w, {id: D})]) await refuses(w, attempt, code('purchase_journal_unreadable'));
  fs.writeFileSync(w.journalFile, right);

  // A purchase with its own reservation whose saved record, then its entry in the lane's view, names that of another.
  await w.wallet.store.savePurchase(C, payEntry(C, {reservation: B}));
  await refuses(w, () => check(w, C), wrong('reservation'));
  await w.wallet.store.savePurchase(C, payEntry(C));
  const mixed = createReservationLane({ledger: w.wallet.ledger, clock: w.options.now, stopCheck: () => false,
    journal: {...w.wallet.journal, liveView: () => ({...w.wallet.journal.liveView(), entries: {[C]: payEntry(C, {reservation: B})}})}});
  await w.wallet.journal.withLock(owner => assert.rejects(mixed.checkBudget({price: {amountOs: String(dem)}, seller: {payee}}, FEE, storage, C,
    {owner, termsHash: hash}), wrong('reservation')));

  let ended;
  await w.wallet.journal.withLock(owner => { ended = owner; });
  const stranger = await reserved();
  for (const given of [() => undefined, () => ({}), () => ({owner: {}, termsHash: hash}), () => ({owner: ended, termsHash: hash})])
    await pays(w, {given}, ownerRequired);
  await stranger.wallet.journal.withLock(foreign => pays(w, {given: () => ({owner: foreign, termsHash: hash})}, ownerRequired));

  fs.writeFileSync(join(w.stateDir, 'KILL'), '');
  await bothRefuse(w, held);
  fs.unlinkSync(join(w.stateDir, 'KILL'));
  const parts = {ledger: w.wallet.ledger, journal: w.wallet.journal, clock: w.options.now};
  const unguarded = createReservationLane(parts);
  await w.wallet.journal.withLock(owner => assert.rejects(unguarded.checkBudget({price: {amountOs: String(dem)}, seller: {payee}}, FEE, storage, C,
    {owner, termsHash: hash}), held));
  for (const stopCheck of [undefined, null, false, 'stop']) assert.throws(() => createReservationLane({...parts, stopCheck}), invalid);

  for (const reserve of [0n, -1n, 2]) await bothRefuse(w, code('purchase_storage_reserve_required'), {reserve});
  for (const price of [undefined, {}, {amountOs: Number(dem)}, ...['1.5', '01', '0', '-1', ''].map(amountOs => ({amountOs}))])
    await pays(w, {terms: {price, seller: {payee}}}, invalid);
  await save(w, C, payEntry(C, {feeCeilingOs: String(BigInt(FEE) + 1n)}));
  await bothRefuse(w, code('purchase_authority_refused'), {fee: String(BigInt(FEE) + 1n)});
  await pays(w, {fee: String(BigInt(FEE) - 1n)}, code('purchase_authority_refused'));
  await save(w, C, payEntry(C));
  await pays(w);

  await bothRefuse(w, conflict, {reserve: storage + 1n});
  await save(w, C, payEntry(C, {amountOs: String(2n * dem)}));
  await bothRefuse(w, conflict, {price: 2n});
  await save(w, C, payEntry(C));
  const saved = contents(w.buyerFile);
  for (const lost of ['anchor', 'payment']) {
    const file = JSON.parse(saved);
    file.keyedReservations = file.keyedReservations.filter(r => r.stage !== lost);
    fs.writeFileSync(w.buyerFile, JSON.stringify(file));
    await bothRefuse(w, withheld);
  }
  fs.writeFileSync(w.buyerFile, saved);
  const unreserved = await reserved({pair: false});
  await pays(unreserved, {}, withheld);
  await check(unreserved, C);
  await pays(unreserved);

  for (const text of [limitFile({dailyCapOs: String(total - 1n)}), null, '{']) {
    if (text === null) fs.unlinkSync(w.limits); else fs.writeFileSync(w.limits, text);
    await bothRefuse(w, overCap);
  }
  fs.writeFileSync(w.limits, limitFile());
  fill(w, 38, 1);
  await pays(w);

  // A CREATE settled to its actual fee: on the same day, then after midnight with the payment alone moved.
  await bind(w, 'anchor', C);
  const before = contents(w.journalFile);
  await settleStage(w, 'anchor', {id: C});
  assert.deepEqual(intents(w), ['done']);
  await pays(w);
  await refuses(w, () => check(w, C), invalid);
  w.time += DAY;
  await move(w, 'next', C);
  assert.deepEqual(w.wallet.ledger.keyedAll().filter(r => r.purchaseId === C).map(r => r.day), ['2027-01-15', '2027-01-16']);
  await pays(w);
  await refuses(w, () => check(w, C), code('purchase_reservation_day_changed'));

  // The same settlement before it is finished, with and without its event in the ledger, and with a pending audit.
  const settledDoc = journal(w);
  fs.writeFileSync(w.journalFile, JSON.stringify({...settledDoc,
    resolutionAudit: [{purchaseId: C, kind: 'replay-settlement', key: keyOf(C, 'anchor'), stage: 'anchor',
      operatorId: 'operator-check', assertedAt: '2027-01-15T12:00:00.000Z', state: 'pending', target: {settlementId: 'paid'}}]}));
  await pays(w, {}, withheld);
  const unfinished = {...settledDoc, settlementIntents: settledDoc.settlementIntents.map(i => ({...i, state: 'open'}))};
  fs.writeFileSync(w.journalFile, JSON.stringify(unfinished));
  await pays(w, {}, withheld);
  fs.writeFileSync(w.journalFile, JSON.stringify({...JSON.parse(before), settlementIntents: unfinished.settlementIntents}));
  fs.writeFileSync(w.buyerFile, saved);
  w.time -= DAY;
  await pays(w, {}, withheld);
});

test('a payment carried over to a new day is refused when both servers together would pass the daily limit', async t => {
  quick(t);
  await t.test('two ledgers', t => {
    for (const [spent, fits] of [[40n, false], [27n, true]]) {
      const w = ledgers(t);
      w.buyer.check(43n * dem, 'purchase');
      for (const name of STAGES) w.buyer.reserveKeyed(...stage(name));
      w.time += DAY;
      spend(w.other, spent * dem);
      const carry = () => w.buyer.rollover(keyOf(A, 'payment'), 'next');
      if (fits) carry(); else declines(w, carry, overCap);
      assert.equal(charged(w), fits ? 50n * dem : 40n * dem);
    }
  });

  await t.test('two processes', async t => {
    for (const [spent, fits] of [[40n, false], [27n, true]]) {
      const w = ledgers(t);
      for (const name of STAGES) w.buyer.reserveKeyed(...stage(name));
      w.time += DAY;
      const older = await capWriter(t, w, 'older', {hold: {path: w.legacyFile}}), buyer = await capWriter(t, w, 'buyer');
      const saved = contents(w.buyerFile), sending = older.call('reserve', amounts(spent * dem), 'this transfer');
      await older.paused();
      const carrying = buyer.call('rollover', keyOf(A, 'payment'), 'next');
      await buyer.contended();
      older.release();
      await sending;
      if (fits) await carrying; else await assert.rejects(carrying, overCap);
      assert.equal(contents(w.buyerFile) === saved, !fits);
      assert.equal(charged(w), fits ? 50n * dem : 40n * dem);
    }
  });

  await t.test('the wallet lane', async t => {
    for (const [spent, fits] of [[40n, false], [27n, true]]) for (const late of [false, true]) {
      const w = await world(t, {limit: 50n * dem, paid: fiveEntry, options: evidence}), {ledger} = w.wallet;
      await check(w, A, five);
      await bind(w, 'anchor');
      await settleStage(w, 'anchor', {feeOs: 18n * dem});
      w.time += DAY;
      const other = () => spend(w.ledger(w.stateDir), spent * dem), before = contents(w.buyerFile);
      if (late) {
        const {rollover} = ledger;
        ledger.rollover = (...args) => { other(); delete ledger.rollover; return rollover.apply(ledger, args); };
      } else other();
      if (fits) await move(w); else await assert.rejects(move(w), overCap);
      assert.equal(contents(w.buyerFile) === before, !fits);
      assert.equal(charged(w), fits ? 50n * dem : 40n * dem);
      // A refusal under the lock comes after the lane saved the move, so its one row stays open.
      assert.deepEqual(moves(w), fits ? [['payment', 'next:payment', 'done']] : late ? [['payment', 'next:payment', 'open']] : []);
      if (!fits) await w.wallet.journal.withLock(() => assert.throws(() => w.wallet.lane.coverage({purchaseId: A, stage: 'payment'})));
    }
  });
});

test('a debit is refused when the other server spent after the check', async t => {
  quick(t);
  await t.test('two ledgers', t => {
    for (const between of [false, true]) for (const [spent, fits] of [[20n, false], [7n, true]]) {
      const w = ledgers(t);
      w.buyer.check(43n * dem, 'purchase');
      if (between) w.buyer.reserveKeyed(...stage('anchor'));
      spend(w.other, spent * dem);
      if (!between) w.buyer.reserveKeyed(...stage('anchor'));
      const pay = () => w.buyer.reserveKeyed(...stage('payment'));
      if (fits) pay(); else declines(w, pay, overCap);
      assert.equal(charged(w), fits ? 50n * dem : 40n * dem);
    }
  });

  await t.test('two processes', async t => {
    for (const [spent, fits] of [[20n, false], [7n, true]]) {
      const w = ledgers(t), older = await capWriter(t, w, 'older', {hold: {path: w.legacyFile}}), buyer = await capWriter(t, w, 'buyer');
      await buyer.call('check', 43n * dem, 'purchase');
      const sending = older.call('reserve', amounts(spent * dem), 'this transfer');
      await older.paused();
      const reserving = STAGES.map(name => buyer.call('reserveKeyed', ...stage(name)));
      await buyer.contended();
      older.release();
      await sending;
      await reserving[0];
      if (fits) await reserving[1]; else await assert.rejects(reserving[1], overCap);
      assert.equal(charged(w), fits ? 50n * dem : 40n * dem);
    }
  });

  await t.test('the wallet lane', async t => {
    for (const at of STAGES) for (const [spent, fits] of [[20n, false], [7n, true]]) {
      const w = await world(t, {limit: 50n * dem, paid: fiveEntry}), {ledger} = w.wallet, {reserveKeyed} = ledger;
      ledger.reserveKeyed = (key, ...args) => {
        if (key === keyOf(A, at)) spend(w.ledger(w.stateDir), spent * dem);
        return reserveKeyed.call(ledger, key, ...args);
      };
      if (fits) await check(w, A, five); else await assert.rejects(check(w, A, five), overCap);
      assert.equal(charged(w), fits ? 50n * dem : 40n * dem);
      assert.deepEqual(rows(w), fits ? STAGES.map(name => [name, 'linked', undefined])
        : [['anchor', 'open', undefined], ['payment', 'closed-refused', overCap.code]]);
    }
  });
});

/** Where the other server spends 31 DEM on day 2, so that the saved debit and the payment no longer fit into 50 DEM. */
const MOVE_REFUSED = {
  /** The check before the move is saved is the third one of the call. */
  'the check before the move'(w, ledger, spent) {
    const {check} = ledger;
    let checks = 0;
    ledger.check = (...args) => { if (++checks === 3) spent(); return check.apply(ledger, args); };
  },
  'the move'(w, ledger, spent) {
    const {rollover} = ledger;
    ledger.rollover = (...args) => { spent(); return rollover.apply(ledger, args); };
  },
  /** The move asked for day 2 is refused for the new day, and there the check finds no room. */
  'the check after midnight'(w, ledger, spent) {
    const {rollover} = ledger;
    ledger.rollover = (...args) => { w.time += DAY; spent(); return rollover.apply(ledger, args); };
  },
};
test('a move refused for lack of room leaves the purchase to the wallet, which charges each amount once when there is room', async t => {
  quick(t);
  for (const [at, hook] of Object.entries(MOVE_REFUSED)) for (const laterDay of [false, true]) await t.test(`${at}, ${laterDay ? 'the next day' : 'the same day'}`, async t => {
    const w = await world(t, {limit: 50n * dem}), other = w.ledger(w.stateDir), first = today(w);
    let {ledger} = w.wallet, sent;
    const {reserveKeyed} = ledger, open = ['anchor', 'open', undefined], refused = ['payment', 'closed-refused', overCap.code];
    ledger.reserveKeyed = (key, ...args) => {
      if (key === keyOf(A, 'payment')) spend(other, 20n * dem);
      return reserveKeyed.call(ledger, key, ...args);
    };
    await assert.rejects(check(w), overCap);
    await w.open();
    ({ledger} = w.wallet);
    w.time += DAY;
    hook(w, ledger, () => { sent = spend(other, 31n * dem); });
    await assert.rejects(check(w), overCap);
    // The first debit stays where it was, and nothing is left open that the ledger does not hold.
    assert.deepEqual(ledger.keyedAll().map(r => [r.stage, r.day, r.moves.length]), [['anchor', first, 0]]);
    assert.deepEqual([rows(w), moves(w)], [[open, refused, refused], []]);
    await w.open();
    await refuses(w, () => check(w), overCap);
    if (laterDay) w.time += DAY; else other.release(sent);
    await check(w);
    const day = today(w), taken = w.wallet.ledger.keyedAll();
    assert.deepEqual(taken.map(r => [r.stage, r.day, r.moves.map(m => [m.fromDay, m.toDay])]), [['anchor', day, [[first, day]]], ['payment', day, []]]);
    assert.deepEqual([charged(w, first), charged(w)], [20n * dem, total]);
    assert.deepEqual([rows(w).slice(-1), moves(w)], [[['payment', 'linked', undefined]], [['anchor', `restart:${day}:anchor`, 'done']]]);
    const before = w.bytes();
    await check(w);
    assert.deepEqual(w.bytes(), before);
    assert.deepEqual(w.wallet.calls, []);
  });
});

const locked = code('purchase_budget_locked_reconcile_before_retry'), dayChanged = code('purchase_reservation_day_changed');
/**
 * What can refuse a debit or a move after its check has passed, and goes away again. `arm` readies the wallet, `strike` runs right
 * before the ledger call and `clear` takes the cause away. With `lasting`, a repeat before that gets the same refusal.
 */
const PASSING = {
  'a lock that is taken': {expected: locked, at: ['anchor', 'payment', 'move'], lasting: true,
    arm(t, w) {
      // The wait for a lock is five seconds of this clock.
      const {now} = Date, clock = t.mock.method(Date, 'now', () => now() + 1000 * clock.mock.callCount());
      w.lock = w.legacyFile + '.lock';
      w.unlock = () => { fs.unlinkSync(w.lock); clock.mock.restore(); };
    },
    strike(w) { if (!fs.existsSync(w.lock)) fs.writeFileSync(w.lock, ''); },
    clear(w) { w.unlock(); }},
  'a clock that steps back': {expected: later, at: ['anchor', 'move'], lasting: true,
    // Another purchase moved off the day the clock goes back to.
    async arm(t, w) { w.time -= DAY; await reserveDirect(w, B); w.time += DAY; await move(w, 'next', B); },
    strike(w) { w.time -= DAY; },
    clear(w) { w.time += DAY; }},
  'a day that another wallet closes': {expected: later, at: ['payment'], lasting: true,
    async arm(t, w) {
      const ahead = new SpendLedger(join(w.dir, 'other.json.purchase-budget'), 1000n * dem, () => new Date(w.time + w.ahead), w.stateDir);
      w.ahead = 0;
      ahead.reserveKeyed(keyOf(B, 'anchor'), CREATE, 'purchase');
      w.close = () => { w.ahead = DAY; ahead.rollover(keyOf(B, 'anchor'), 'next'); };
    },
    strike(w) { w.close(); },
    clear(w) { w.time += DAY; }},
  'a day that changes twice': {expected: dayChanged, at: ['anchor', 'move'], again: true,
    arm() {}, strike(w) { w.time += DAY; }, clear() {}},
};
/** A wallet whose next check of A is refused by `cause` at one ledger call: a debit, or the move of the first debit to the next day. */
async function interrupted(t, name, at) {
  const cause = PASSING[name], w = await world(t, {limit: 200n * dem, cap: 200n * dem, paid: {[A]: {}, [B]: {}}});
  if (at === 'move') {
    const {ledger} = w.wallet, {reserveKeyed} = ledger;
    let sent;
    ledger.reserveKeyed = (key, ...args) => {
      if (key === keyOf(A, 'payment')) sent = spend(w.ledger(w.stateDir), 170n * dem);
      return reserveKeyed.call(ledger, key, ...args);
    };
    await assert.rejects(check(w), overCap);
    w.ledger(w.stateDir).release(sent);
    await w.open();
    w.time += DAY;
  }
  await cause.arm(t, w);
  const {ledger} = w.wallet, method = at === 'move' ? 'rollover' : 'reserveKeyed', call = ledger[method], target = keyOf(A, at === 'move' ? 'anchor' : at);
  let struck = 0;
  ledger[method] = (key, ...args) => {
    if (key === target && (!struck++ || cause.again)) cause.strike(w);
    return call.call(ledger, key, ...args);
  };
  return {w, cause, ledger, debits: () => ofPurchase(w, A).records, own: () => ofPurchase(w, A).rows};
}
/** A holds each of its debits once, both on today, and a repeat writes nothing. */
async function assertPaidOnce(w) {
  const {records, rows: [intents, days]} = ofPurchase(w, A), day = today(w);
  assert.deepEqual(records.map(r => [r.stage, r.day, r.remaining.networkFeeOs]), STAGES.map(name => [name, day, 18n * dem]));
  assert.deepEqual(intents.filter(r => r.state !== 'closed-refused').map(r => [r.stage, r.state]), STAGES.map(name => [name, 'linked']));
  assert.deepEqual(days.map(m => [m.moveId, m.state]), records.flatMap(r => r.moves.map(m => [m.id, 'done'])));
  const held = w.ledger().keyedAll().reduce((sum, r) => r.day === day ? sum + Object.values(r.remaining).reduce((a, b) => a + b) : sum, 0n);
  assert.equal(BigInt(JSON.parse(fs.readFileSync(w.buyerFile)).days[day]), held);
  const before = w.bytes();
  await check(w);
  assert.deepEqual(w.bytes(), before);
}
for (const [name, {expected, at: places, lasting}] of Object.entries(PASSING)) test(`${name} refuses a purchase only until it is over, and each amount is charged once`, async t => {
  quick(t);
  for (const at of places) await t.test(at === 'move' ? 'at the move of the first debit' : `at the debit of the ${at}`, async t => {
    const {w, cause, debits, own} = await interrupted(t, name, at), before = debits(), first = at === 'anchor' ? [] : ['anchor'];
    const refusedAlready = own()[0].filter(r => r.state === 'closed-refused').length;
    await assert.rejects(check(w), expected);
    const closed = () => {
      const [intents, days] = own();
      assert.deepEqual(intents.filter(r => r.state !== 'closed-refused').map(r => [r.stage, r.state]), first.map(stage => [stage, 'open']));
      assert.deepEqual(days, []);
      assert.deepEqual(debits().map(r => r.stage), first);
      if (at !== 'payment') assert.deepEqual(debits(), before);
      return intents.filter(r => r.state === 'closed-refused').slice(refusedAlready);
    };
    assert.deepEqual(closed().map(r => [r.stage, r.code]), STAGES.filter(stage => !first.includes(stage)).map(stage => [stage, expected.code]));
    if (lasting) {
      const spent = contents(w.buyerFile);
      await assert.rejects(check(w), expected);
      assert.ok(closed().every(r => r.code === expected.code));
      assert.equal(contents(w.buyerFile), spent);
    }
    cause.clear(w);
    await w.open();
    await check(w);
    await assertPaidOnce(w);
  });
});

test('a stop between such a refusal and the save that closes the purchase leaves it to the repeated reservation', async t => {
  quick(t);
  let stopping = false;
  observe(t, 'createPurchaseJournal', (real, options) => {
    const journal = real(options);
    return {...journal, updateUnderOwner(...args) { if (stopping) throw Error('stopped before the save'); return journal.updateUnderOwner(...args); }};
  });
  for (const [name, {at: places}] of Object.entries(PASSING)) for (const at of places) await t.test(`${name}, ${at}`, async t => {
    const {w, cause, ledger, debits, own} = await interrupted(t, name, at), before = debits(), method = at === 'move' ? 'rollover' : 'reserveKeyed', struck = ledger[method];
    // From the refusal on, nothing more is saved.
    ledger[method] = (...args) => { try { return struck(...args); } catch (error) { stopping = true; throw error; } };
    t.after(() => { stopping = false; });
    await assert.rejects(check(w), withheld);
    stopping = false;
    cause.clear(w);
    await w.open();
    assert.deepEqual(own()[0].filter(r => r.state !== 'closed-refused').map(r => [r.stage, r.state]), STAGES.map(stage => [stage, 'open']));
    if (at !== 'payment') assert.deepEqual(debits(), before);
    await refuses(w, () => check(w), withheld);
    await reserveDirect(w);
    await check(w);
    await assertPaidOnce(w);
  });

  await t.test('a killed process with the lock taken', async t => {
    const w = await world(t);
    // The lock arrives after the initial lock check, right before the first save holds both intents; the writer ends before the second save closes them.
    const child = await capWriter(t, w, 'wallet', {hold: {path: w.journalFile, endNext: true}});
    const checking = child.call('check', {price: {amount: '1'}, payee}, FEE, storage, A);
    await child.paused();
    fs.writeFileSync(w.legacyFile + '.lock', '');
    child.release();
    await assert.rejects(checking, code('writer_ended'));
    await child.gone;
    removeLocks(w);
    await w.open();
    assert.deepEqual([rows(w), w.ledger().keyedAll()], [STAGES.map(stage => [stage, 'open', undefined]), []]);
    await refuses(w, () => check(w), withheld);
    await reserveDirect(w);
    await assertPaidOnce(w);
  });
});

test('thirty retries under a taken ledger lock leave the journal byte for byte the same and reserve once after it clears', async t => {
  quick(t);
  for (const [label, lockPath] of [['state lock', w => w.legacyFile + '.lock'], ['budget lock', w => w.buyerFile + '.lock']]) {
    await t.test(label, async t => {
      const w = await world(t);
      const {now} = Date, clock = t.mock.method(Date, 'now', () => now() + 1000 * clock.mock.callCount());
      const lock = lockPath(w);
      fs.mkdirSync(join(lock, '..'), {recursive: true});
      fs.writeFileSync(lock, '');
      const before = w.bytes(), rev = journal(w).revision;
      for (let i = 0; i < 30; i++) {
        await assert.rejects(check(w), locked);
        assert.deepEqual(w.bytes(), before);
        assert.equal(journal(w).revision, rev);
      }
      fs.unlinkSync(lock);
      clock.mock.restore();
      await check(w);
      await assertPaidOnce(w);
    });
  }
});

test('a repeated reservation, day move, settlement or limit is saved again before it counts as done', async t => {
  const written = ['write', 'sync temporary', 'rename', 'sync folder'], again = ['sync ledger', 'sync folder'], relisted = ['sync list', 'sync state folder'];
  const settled = async () => {
    const w = await world(t, {options: evidence});
    await check(w);
    await bind(w, 'anchor');
    return w;
  };
  /** Runs one attempt whose sync of that number fails. The journal step it leaves must still be open. */
  async function fails(w, attempt, number, expected = unsaved) {
    await assert.rejects(saves(t, w, attempt, number), expected);
    assert.deepEqual(temporary(w), []);
  }
  const event = (w, name) => w.ledger().keyed(keyOf(A, name));

  // The day move of the payment alone. Its CREATE is settled and stays on the day it was sent.
  const due = async () => {
    const w = await settled();
    await settleStage(w, 'anchor', {feeOs: 18n * dem});
    w.time += DAY;
    return w;
  };
  const row = state => 'journal ' + state, state = w => moves(w).map(([, , state]) => state).join(), done = [...relisted, ...written, row('done')];
  const plain = await due();
  assert.deepEqual(await saves(t, plain, () => move(plain), undefined, state), [row('open'), ...done]);
  for (const first of [0, 1, 2]) {
    const w = await due(), before = contents(w.buyerFile);
    for (const number of first === 2 ? [2, 0, 1, 2] : [first]) {
      await fails(w, () => move(w), number);
      assert.deepEqual([contents(w.buyerFile), state(w)], [before, 'open']);
    }
    assert.deepEqual(await saves(t, w, () => move(w), undefined, state), done);
    assert.equal(event(w, 'payment').moves.length, 1);
  }
  const taken = await due();
  await fails(taken, () => move(taken), 3);
  const bytes = contents(taken.buyerFile);
  assert.equal(event(taken, 'payment').moves.length, 1);
  for (const number of [0, 1]) {
    await fails(taken, () => move(taken), number);
    assert.equal(state(taken), 'open');
  }
  assert.deepEqual(await saves(t, taken, () => move(taken), undefined, state), [...again, row('done')]);
  assert.equal(contents(taken.buyerFile), bytes);

  // The settlement. A save that failed before the rename left no event, so its intent closes and a new one settles once.
  const early = await settled(), unsettled = contents(early.buyerFile), settle = w => () => settleStage(w, 'anchor');
  await fails(early, settle(early), 0);
  assert.deepEqual([contents(early.buyerFile), intents(early), journal(early).settlementIntents[0].code], [unsettled, ['closed-refused'], 'EIO']);
  const last = w => intents(w).at(-1);
  await fails(early, settle(early), 0);
  assert.deepEqual(await saves(t, early, settle(early), undefined, last), [row('open'), ...written, row('done')]);
  assert.deepEqual(await saves(t, early, settle(early)), []);
  assert.equal(event(early, 'anchor').settlements.length, 1);
  // After the rename the event is there. The step stays open until file and folder are saved again, with no second event.
  const completions = {
    'the same settlement': settle,
    'the check at open': w => () => w.wallet.journal.withLock(owner => w.wallet.lane.reconcileAtOpen(owner)),
  };
  for (const complete of Object.values(completions)) {
    const w = await settled();
    await fails(w, settle(w), 1, withheld);
    const settledBytes = contents(w.buyerFile);
    assert.deepEqual([event(w, 'anchor').settlements.length, intents(w)], [1, ['open']]);
    w.wallet.ledger.settle = () => assert.fail('settled again');
    for (const number of [0, 1]) {
      await fails(w, complete(w), number);
      assert.deepEqual(intents(w), ['open']);
    }
    assert.deepEqual(await saves(t, w, complete(w), undefined, last), [...again, row('done')]);
    assert.equal(contents(w.buyerFile), settledBytes);
  }
  {
    const w = await settled(), op = {operatorId: 'operator-save', assertedAt: '2027-01-15T12:00:00.000Z'};
    const replay = () => w.wallet.journal.withLock(owner => w.wallet.lane.resolveMismatch(owner, {
      purchaseId: A, kind: 'replay-settlement',
      proof: {...op, key: keyOf(A, 'anchor'), stage: 'anchor', settlementId: 'paid',
        retained: amounts(0n, dem, storage), evidence: {kind: 'executed', feeOs: dem}},
    }));
    // Open settlement without event, then replay fails its directory sync right after ledger settle.
    w.wallet.ledger.settle = () => { throw Error('stopped before settle'); };
    await assert.rejects(settle(w), withheld);
    delete w.wallet.ledger.settle;
    await fails(w, replay, 1);
    const settledBytes = contents(w.buyerFile);
    const auditStates = x => (journal(x).resolutionAudit ?? []).map(a => a.state);
    assert.deepEqual([event(w, 'anchor').settlements.length, intents(w), auditStates(w)], [1, ['open'], ['pending']]);
    w.wallet.ledger.settle = () => assert.fail('settled again');
    for (const number of [0, 1]) {
      await fails(w, replay, number);
      assert.deepEqual([intents(w), auditStates(w)], [['open'], ['pending']]);
    }
    assert.deepEqual(await saves(t, w, replay, undefined, x => `${intents(x)},${auditStates(x)}`), [...again, row('done,done')]);
    assert.equal(contents(w.buyerFile), settledBytes);
  }
  {
    const w = await world(t, {options: evidence});
    const rec = w.wallet.ledger.reserveKeyed(keyOf(A, 'anchor'), CREATE, 'purchase');
    const link = () => w.wallet.journal.withLock(owner => w.wallet.lane.resolveMismatch(owner, {
      purchaseId: A, kind: 'link-ledger-only',
      proof: {operatorId: 'operator-save', assertedAt: '2027-01-15T12:00:00.000Z', key: keyOf(A, 'anchor'), stage: 'anchor',
        parts: CREATE, ledgerRevision: rec.revision},
    }));
    const beforeJournal = contents(w.journalFile);
    for (const number of [0, 1]) {
      await fails(w, link, number);
      assert.equal(contents(w.journalFile), beforeJournal);
    }
    assert.deepEqual(await saves(t, w, link, undefined, x => rows(x).map(([, s]) => s).join()), [...again, row('linked')]);
  }
  // An unsent Start has no entry in the journal yet: that is saved after its order record was read back.
  const unsent = await world(t, {options: {readUnsentStart: () => unsentProof(unsent, A)}, paid: {}});
  await reserveDirect(unsent);
  await fails(unsent, () => releaseUnsent(unsent, A), 3);
  assert.deepEqual([unsent.ledger().keyedAll().map(r => r.settlements.length), intents(unsent)], [[1, 1], ['open', 'open']]);
  unsent.wallet.ledger.settle = () => assert.fail('settled again');
  for (const number of [0, 1]) {
    await fails(unsent, () => releaseUnsent(unsent, A), number);
    assert.deepEqual(intents(unsent), ['open', 'open']);
  }
  assert.deepEqual(await saves(t, unsent, () => releaseUnsent(unsent, A), undefined, w => intents(w).join()), [...again, row('done,done')]);

  // The ledger's own repeats, called directly with the same arguments.
  for (const [w, repeat] of [[plain, ledger => ledger.rollover(keyOf(A, 'payment'), 'next:payment')],
    [early, ledger => ledger.settle(keyOf(A, 'anchor'), 'paid', amounts(0n, dem, storage), {release: true})],
    [early, ledger => ledger.saveAgain()], [early, ledger => ledger.reserveKeyed(keyOf(A, 'payment'), amounts(dem, 18n * dem), 'purchase')]]) {
    const {ledger} = w.wallet, before = contents(w.buyerFile);
    delete ledger.settle;
    for (const number of [0, 1]) await fails(w, async () => repeat(ledger), number);
    assert.deepEqual(await saves(t, w, async () => { repeat(ledger); }), again);
    assert.equal(contents(w.buyerFile), before);
  }

  const w = ledgers(t), synced = [];
  const limits = failing => intercept(t, 'openSync', (open, path, ...rest) => { const fd = open(path, ...rest); w.fd = {...w.fd, [fd]: path}; return fd; }, () =>
    intercept(t, 'fsyncSync', (sync, fd) => {
      synced.push(w.fd[fd] === w.stateDir ? 'folder' : w.fd[fd].startsWith(w.limits) ? 'file' : w.fd[fd]);
      if (synced.length - 1 === failing) throw unsaved;
      return sync(fd);
    }, () => w.other.setUserLimit(40n * dem)));
  for (const failing of [0, 1]) {
    synced.length = 0;
    await assert.rejects(limits(failing), unsaved);
    assert.equal(w.other.userLimitOs(), failing ? 40n * dem : 50n * dem);
    assert.deepEqual(temporary(w), []);
  }
  synced.length = 0;
  await limits();
  assert.deepEqual(synced, ['file', 'folder']);
});

/** The three ways a purchase can be held: its intents without a debit, its debits without an intent, and an unfinished settlement. */
const HELD = {
  async 'intents without a debit'(w, id) {
    const {ledger} = w.wallet;
    ledger.reserveKeyed = () => { throw Error('stopped before the debit'); };
    await assert.rejects(reserveDirect(w, id), /stopped before the debit/);
    delete ledger.reserveKeyed;
  },
  async 'debits without an intent'(w, id) {
    for (const [name, parts] of [['anchor', CREATE], ['payment', amounts(dem, 18n * dem)]]) w.wallet.ledger.reserveKeyed(keyOf(id, name), parts, 'purchase');
  },
  async 'an unfinished settlement'(w, id) {
    const {ledger} = w.wallet;
    await reserveDirect(w, id);
    await bind(w, 'anchor', id);
    ledger.settle = () => { throw Error('stopped before the settlement'); };
    await assert.rejects(settleStage(w, 'anchor', {id}), withheld);
    delete ledger.settle;
  },
};
/** A wallet where each purchase of `ids` is held as `how` says, and B is reserved as it should be. */
async function heldWorld(t, how, ids = [A]) {
  const w = await world(t, {paid: Object.fromEntries([...ids, B].map(id => [id, {}])), cap: 500n * dem, options: evidence});
  await reserveDirect(w, B);
  for (const id of ids) await HELD[how](w, id);
  return w;
}
const inventory = async writer => {
  const {matched, unmatched} = await writer.call('lane', 'reconcileAtOpen');
  return {matched: [...new Set(matched.map(r => r.purchaseId))].sort(), unmatched: unmatched.map(r => r.purchaseId).sort()};
};
const lanePay = id => [{price: {amountOs: String(dem)}, seller: {payee}}, FEE, storage, id];
const STATUS_DOMAIN = Object.freeze({network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read',
  chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity});
/** Saves a full purchase operation in the wallet's SQLite store at `awaiting_approval` after Agreement commitment. */
function saveOperation(w) {
  const now = () => w.time, {address} = JSON.parse(fs.readFileSync(w.key, 'utf8'));
  const {secret: handoffSecret} = w.store.db.prepare('SELECT handoff_secret AS secret FROM stdio_store_identity').get();
  const {accountId} = createLocalPurchaseAccount({db: w.store.db, store: w.store.store, wallet: address, now});
  const ops = createPurchaseOperations({db: w.store.db, store: w.store.store, handoffSecret, handoffTtlMs: PURCHASE_ROW_TTL_MS, now});
  const expiresAt = new Date(w.time + DAY).toISOString();
  const terms = {domain: STATUS_DOMAIN, approvalExpiresAt: expiresAt, buyer: {accountId, wallet: address},
    seller: {claim: 'did:demos:agent:' + 'a'.repeat(64), payee}, listing: {listingId: 'held-listing', version: 1, contentHash: 'd'.repeat(64)},
    price: {amount: '1', currency: 'DEM', amountOs: String(dem)}, rail: 'demos-native:DEM'};
  const {operation: {id}} = ops.createIdempotent({accountId, kind: 'purchase', idempotencyKey: 'held-purchase', request: {listingId: 'held-listing'},
    status: 'agreement_pending', terms, termsHash: 'a'.repeat(64), expiresAt, state: {protocol: {stage: 'identity'}}});
  ops.transition(id, 'agreement_pending', 'awaiting_approval', {state: {protocol: {stage: 'seller-committed', planned: true}},
    event: 'protocol_commitment', data: {stage: 'seller-committed'}});
  return id;
}
/** A held purchase whose full operation is saved in the SQLite purchase store beside B. */
async function heldOperation(t, how) {
  const w = await world(t, {paid: {[B]: {}}, cap: 500n * dem, options: evidence});
  const id = saveOperation(w);
  await save(w, id, payEntry(id));
  await reserveDirect(w, B);
  await HELD[how](w, id);
  return {w, id};
}
const storeRows = w => JSON.stringify(['accounts', 'operations', 'operation_events', 'stdio_saved_purchases', 'stdio_purchase_charges', 'stdio_handoff_ended']
  .map(name => w.store.db.prepare(`SELECT * FROM ${name}`).all()));
const heldStatusView = id => ({
  purchaseId: id,
  outcome: {class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: null},
  status: 'awaiting_approval',
  stage: 'seller-committed',
  approvals: {1: 'approved', 2: 'open'},
  labels: {network: networkIdentityLabel(STATUS_DOMAIN), status: PURCHASE_STATUS_HELP.awaiting_approval},
  next: 'none',
  message: 'This purchase is held, because the records about it on this computer do not match. Nothing more is signed or sent for '
    + 'it, and any amount still reserved for it stays reserved. Keep the records and see "Limits and cost" in the buyer guide. Do not buy it again.',
});

test('an unmatched purchase stays held after a restart, a day change and a status call', async t => {
  quick(t);
  for (const how of Object.keys(HELD)) await t.test(how, async t => {
    {
      const {w, id} = await heldOperation(t, how);
      const before = w.bytes(), beforeStore = storeRows(w), expected = {matched: [B], unmatched: [id]};
      const list = () => w.wallet.journal.withLock(owner => w.wallet.lane.reconcileAtOpen(owner));
      await w.open();
      assert.deepEqual((await list()).unmatched.map(r => r.purchaseId), [id]);
      /** Everything is read again from the files, by modules that have seen nothing before. */
      const restart = async () => {
        const writer = await capWriter(t, w, 'wallet', {cap: 500n * dem});
        assert.deepEqual(await inventory(writer), expected);
        return writer;
      };
      const check = async writer => {
        assert.deepEqual(w.bytes(), before);
        assert.equal(storeRows(w), beforeStore);
        assert.deepEqual(await writer.call('effects'), []);
      };
      await check(await restart());
      w.time += DAY;
      const writer = await restart();
      await check(writer);
      await assert.rejects(writer.call('status', randomUUID()), code('purchase_id_invalid'));
      await assert.rejects(writer.call('status', purchase('unknown')), code('purchase_not_found'));
      assert.deepEqual(await writer.call('status', id), heldStatusView(id));
      await check(writer);
      assert.deepEqual(await inventory(writer), expected);
      await check(writer);
    }

    const w = await heldWorld(t, how), {journal, lane} = w.wallet, bound = {purchaseId: A, stage: 'payment', ...binding(A, 'payment')};
    const pay = () => journal.withLock(owner => lane.checkBudget(...lanePay(A), {owner, termsHash: 'a'.repeat(64)}));
    const attempts = [
      () => journal.withLock(() => lane.coverage({purchaseId: A, stage: 'anchor'})),
      () => journal.withLock(owner => lane.registerStep(owner, {purchaseId: A, operationId: bound.operationId, stages: STAGES})),
      () => journal.withLock(owner => lane.bindReservedWrite(owner, bound)), () => move(w), () => check(w), pay,
      ...({'debits without an intent': [() => reserveDirect(w)], 'an unfinished settlement': [() => settleStage(w, 'anchor')]}[how] ?? [])];
    for (const attempt of attempts) await refuses(w, attempt, withheld);
    // The purchase beside it goes on: covered before midnight, moved once after it.
    const covered = () => journal.withLock(() => lane.coverage({purchaseId: B, stage: 'payment'}));
    await covered();
    w.time += DAY;
    for (const attempt of attempts) await refuses(w, attempt, withheld);
    for (let repeat = 0; repeat < 2; repeat++) await move(w, 'next', B);
    await covered();
    assert.deepEqual(w.wallet.ledger.keyedAll().filter(r => r.purchaseId === B).map(r => r.moves.length), [1, 1]);
  });

  await t.test('the public check of an unfinished settlement ends at the reservation, and passes without the open row', async t => {
    const seen = watchLane(t), w = await heldWorld(t, 'an unfinished settlement');
    seen.calls.length = 0;
    await refuses(w, () => check(w), withheld);
    assert.deepEqual(seen.calls, [['reserve', true]]);
    fs.writeFileSync(w.journalFile, JSON.stringify({...journal(w), settlementIntents: []}));
    await w.open();
    seen.calls.length = 0;
    await check(w);
    assert.deepEqual(seen.calls, [['reserve', true], ['anchor', true], ['payment', true]]);
    assert.deepEqual(w.wallet.calls, []);
  });
});

test('a ledger older than the journal refuses every new debit of the wallet until the current file is back', async t => {
  quick(t);
  const C = purchase('third');
  for (const copied of [true, false]) await t.test(copied ? 'an older copy' : 'no ledger file', async t => {
    // One purchase holds 39 DEM, so two of them do not fit into a day of 45. The older copy knows C and not A.
    const w = await world(t, {limit: 45n * dem, paid: {[A]: {}, [B]: {}, [C]: {}}});
    await check(w, C);
    const older = contents(w.buyerFile);
    w.time += DAY;
    await check(w);
    const newer = contents(w.buyerFile);
    if (copied) fs.writeFileSync(w.buyerFile, older); else fs.unlinkSync(w.buyerFile);
    await w.open();
    const putBack = error => error.code === withheld.code && error.step === 'older-ledger' && !error.message.includes(w.dir) &&
      /^the spend ledger is missing or older than the purchase journal and lacks a reserved purchase or a finished move; .* until the current ledger file is put back$/.test(error.message);
    const cover = id => w.wallet.journal.withLock(() => w.wallet.lane.coverage({purchaseId: id, stage: 'anchor'}));
    for (const attempt of [() => check(w, B), () => reserveDirect(w, B)]) await refuses(w, attempt, putBack);
    // Purchases that are already there keep their answers. Moving one would add its debit to today, so that waits as well.
    for (const attempt of [() => check(w), () => cover(A)]) await refuses(w, attempt, withheld);
    if (copied) {
      const before = w.bytes();
      assert.deepEqual(Object.keys(await reserveDirect(w, C)), STAGES);
      assert.deepEqual(w.bytes(), before);
      await refuses(w, () => cover(C), code('purchase_reservation_day_changed'));
      await refuses(w, () => move(w, 'next', C), putBack);
    }
    fs.writeFileSync(w.buyerFile, newer);
    await w.open();
    await cover(A);
    await refuses(w, () => check(w, B), overCap);
    w.time += DAY;
    await check(w, B);
    assert.equal(charged(w), total);
  });
});

test('a ledger that lacks only the day move of another purchase refuses every new debit, and that purchase can repair its own move', async t => {
  quick(t);
  const C = purchase('third'), older = error => error.code === withheld.code && error.step === 'older-ledger' && !error.message.includes(w.dir);
  let w;
  /** `ids` are reserved on day 1 and the ledger is copied. A moves to day 2, and the copy is put back. */
  async function putBack(t, limit, ids) {
    w = await world(t, {limit, paid: Object.fromEntries([A, B, C].map(id => [id, {}]))});
    for (const id of ids) await check(w, id);
    const copy = contents(w.buyerFile);
    w.time += DAY;
    await move(w);
    const newer = contents(w.buyerFile);
    fs.writeFileSync(w.buyerFile, copy);
    await w.open();
    // The day A moved to shows nothing, although A holds 39 DEM on it.
    assert.equal(charged(w), 0n);
    return newer;
  }

  await t.test('a new purchase', async t => {
    const newer = await putBack(t, 45n * dem, [A]);
    for (const attempt of [() => check(w, B), () => reserveDirect(w, B)]) await refuses(w, attempt, older);
    await refuses(w, () => check(w), withheld);
    fs.writeFileSync(w.buyerFile, newer);
    await refuses(w, () => check(w, B), overCap);
    w.time += DAY;
    await check(w, B);
    assert.equal(charged(w), total);
  });

  await t.test('the move of another purchase', async t => {
    const newer = await putBack(t, 100n * dem, [A, B]);
    await refuses(w, () => move(w, 'next', B), older);
    await refuses(w, () => reserveDirect(w, C), older);
    fs.writeFileSync(w.buyerFile, newer);
    await move(w, 'next', B);
    await refuses(w, () => check(w, C), overCap);
    assert.equal(charged(w), 2n * total);
  });

  await t.test('its own repair', async t => {
    const newer = await putBack(t, 45n * dem, [A]);
    await refuses(w, () => move(w), withheld);
    fs.writeFileSync(w.buyerFile, newer);
    await move(w);
    assert.equal(charged(w), total);
    await w.wallet.journal.withLock(() => w.wallet.lane.coverage({purchaseId: A, stage: 'payment'}));
    await refuses(w, () => check(w, B), overCap);
  });
});

test('a purchase stopped before its first debit does not keep the wallet from another purchase', async t => {
  quick(t);
  const w = await world(t, {limit: 45n * dem, paid: {[A]: {}, [B]: {}}});
  await HELD['intents without a debit'](w, A);
  await w.open();
  assert.deepEqual(rows(w), STAGES.map(name => [name, 'open', undefined]));
  await refuses(w, () => check(w), withheld);
  await check(w, B);
  assert.equal(charged(w), total);
});

test('an older or missing ledger after a refused second debit refuses new debits and retries of the first purchase', async t => {
  quick(t);
  for (const deleted of [false, true]) await t.test(deleted ? 'missing ledger file' : 'older ledger copy', async t => {
    const w = await world(t, {limit: 45n * dem, paid: {[A]: {}, [B]: {}}});
    const {ledger} = w.wallet, {reserveKeyed} = ledger;
    let blocker;
    ledger.reserveKeyed = (key, ...args) => {
      if (key === keyOf(A, 'payment')) blocker = spend(w.ledger(w.stateDir), 7n * dem);
      return reserveKeyed.call(ledger, key, ...args);
    };
    await assert.rejects(check(w), overCap);
    w.ledger(w.stateDir).release(blocker);
    assert.deepEqual(rows(w), [['anchor', 'open', undefined], ['payment', 'closed-refused', overCap.code]]);
    const current = contents(w.buyerFile);
    if (deleted) fs.unlinkSync(w.buyerFile); else fs.writeFileSync(w.buyerFile, JSON.stringify({version: 1, days: {}}));
    await w.open();
    const putBack = error => error.code === withheld.code && error.step === 'older-ledger' && !error.message.includes(w.dir) &&
      /^the spend ledger is missing or older than the purchase journal and lacks a reserved purchase or a finished move; .* until the current ledger file is put back$/.test(error.message);
    for (const attempt of [() => check(w, B), () => reserveDirect(w, B), () => reserveDirect(w, A)]) await refuses(w, attempt, putBack);
    fs.writeFileSync(w.buyerFile, current);
    await w.open();
    await refuses(w, () => check(w, B), overCap);
    await check(w, A);
    await assertPaidOnce(w);
  });
});

/** A and C were each stopped inside a day move: the rows are saved and the ledger has not moved. B was not. */
async function stoppedMoves(t, {boundPayment = false} = {}) {
  const C = purchase('third'), w = await world(t, {paid: {[A]: {}, [B]: {}, [C]: {}}, cap: 500n * dem, options: evidence});
  for (const id of [A, B, C]) await reserveDirect(w, id);
  if (boundPayment) await bind(w, 'payment');
  w.time += DAY;
  for (const id of [A, C]) {
    const child = await capWriter(t, w, 'wallet', {cap: 500n * dem, hold: {path: w.buyerFile, end: true}});
    await assert.rejects(child.call('lane', 'rolloverIfDue', {purchaseId: id, moveId: 'next'}), code('writer_ended'));
    await child.gone;
    removeLocks(w);
  }
  await w.open();
  return {w, C};
}
/** The rows and records of one purchase. */
const ofPurchase = (w, id) => ({rows: ['reservations', 'moves', 'settlementIntents'].map(name => (journal(w)[name] ?? []).filter(r => (r.purchaseId ?? JSON.parse(r.key)[0]) === id)),
  records: w.ledger().keyedAll().filter(r => r.purchaseId === id)});

test('an explicit resume finishes the saved repair of a held purchase and signs nothing', async t => {
  quick(t);
  /** Makes one repair in a fresh writer. A is matched afterwards, C is untouched and still held, and a repeat writes nothing. */
  async function repairs(t, w, C, call) {
    const other = ofPurchase(w, C), writer = await capWriter(t, w, 'wallet', {cap: 500n * dem});
    assert.deepEqual(await inventory(writer), {matched: [B], unmatched: [A, C].sort()});
    await writer.call(...call);
    assert.deepEqual(await inventory(writer), {matched: [A, B].sort(), unmatched: [C]});
    assert.deepEqual(ofPurchase(w, C), other);
    const done = w.bytes();
    await writer.call(...call);
    assert.deepEqual(w.bytes(), done);
    assert.deepEqual(await writer.call('effects'), []);
  }
  const C = purchase('third'), anchors = w => w.ledger().keyedAll().filter(r => r.purchaseId === A);

  await t.test('the same reservation', async t => {
    const w = await heldWorld(t, 'intents without a debit', [A, C]);
    await repairs(t, w, C, ['lane', 'reserveForPurchase', {purchaseId: A, priceOs: dem, storageReserveOs: storage}]);
    assert.deepEqual(anchors(w).map(r => r.parts), [CREATE, amounts(dem, 18n * dem)]);
    assert.deepEqual(ofPurchase(w, A).rows[0].map(r => r.state), ['linked', 'linked']);
    assert.equal(w.ledger().spentToday(), 2n * total);
  });

  await t.test('the same day move', async t => {
    const {w} = await stoppedMoves(t);
    await repairs(t, w, C, ['lane', 'rolloverIfDue', {purchaseId: A, moveId: 'next'}]);
    assert.deepEqual(anchors(w).map(r => [r.moves.length, r.moves[0].amountOs]), [[1, 20n * dem], [1, 19n * dem]]);
    assert.deepEqual(ofPurchase(w, A).rows[1].map(r => r.state), ['done', 'done']);
    assert.equal(w.ledger().spentToday(), total);
  });

  await t.test('the release of a Start that was never sent', async t => {
    const proofs = {}, w = await world(t, {paid: {}, cap: 500n * dem, options: {readUnsentStart: (owner, id) => proofs[id]}});
    for (const id of [A, B, C]) await reserveDirect(w, id);
    for (const id of [C, A]) {
      w.closedAt = journal(w).revision;
      proofs[id] = unsentProof(w, id);
      fs.writeFileSync(join(w.stateDir, 'start-proof.json'), JSON.stringify(proofs[id]));
      const child = await capWriter(t, w, 'wallet', {cap: 500n * dem, hold: {path: w.buyerFile, nth: 1, end: true}});
      const request = {purchaseId: id, operationId: binding(id, 'anchor').operationId, bindingClosedRevision: w.closedAt};
      await assert.rejects(child.call('lane', 'releaseUnsentStart', request), code('writer_ended'));
      await child.gone;
      removeLocks(w);
      if (id !== A) continue;
      assert.deepEqual(anchors(w).map(r => r.released), [true, false]);
      await repairs(t, w, C, ['lane', 'releaseUnsentStart', request]);
    }
    assert.deepEqual(anchors(w).map(r => [r.released, r.settlements.length]), [[true, 1], [true, 1]]);
  });
});

test('a repair of a held purchase refuses another purchase, a new payment and a higher amount or fee', async t => {
  quick(t);
  const C = purchase('third'), request = {purchaseId: A, priceOs: dem, storageReserveOs: storage};
  const reserve = (w, changes) => w.wallet.journal.withLock(owner => w.wallet.lane.reserveForPurchase(owner, {...request, ...changes}));

  await t.test('another purchase', async t => {
    const w = await heldWorld(t, 'intents without a debit', [A, C]), other = ofPurchase(w, C);
    await reserveDirect(w);
    assert.deepEqual(ofPurchase(w, C), other);
    assert.deepEqual(other.rows[0].map(r => r.state), ['open', 'open']);
    assert.deepEqual(other.records, []);
    const unsent = await world(t, {options: {readUnsentStart: () => unsentProof(unsent, A)}});
    await check(unsent);
    unsent.closedAt = journal(unsent).revision;
    await refuses(unsent, () => unsent.wallet.journal.withLock(owner => unsent.wallet.lane.releaseUnsentStart(owner,
      {purchaseId: A, operationId: binding(C, 'anchor').operationId, bindingClosedRevision: unsent.closedAt})), code('purchase_release_unproven'));
  });

  await t.test('another move', async t => {
    const {w} = await stoppedMoves(t);
    await refuses(w, () => move(w, 'another'), withheld);
  });

  await t.test('a higher amount or fee', async t => {
    for (const debited of [false, true]) {
      const w = await heldWorld(t, 'intents without a debit');
      if (debited) w.wallet.ledger.reserveKeyed(keyOf(A, 'anchor'), CREATE, 'purchase');
      for (const changes of [{priceOs: dem + 1n}, {storageReserveOs: storage + 1n}]) await refuses(w, () => reserve(w, changes), conflict);
      const before = w.bytes();
      child(HIGHER_FEE, {preload: ['--import', feeHook], env: {DACS_TEST_FEE_CEILING_OS: String(BigInt(FEE) + 1n),
        WALLET_KEY: w.key, WALLET_STATE: w.stateDir, WALLET_PURCHASE: A, WALLET_TIME: String(w.time)}});
      assert.deepEqual(w.bytes(), before);
    }
  });

  await t.test('a new payment', async t => {
    const w = await heldWorld(t, 'intents without a debit');
    await refuses(w, () => bind(w, 'payment'), withheld);
    const {w: bound} = await stoppedMoves(t, {boundPayment: true});
    await move(bound);
    await refuses(bound, () => bound.wallet.journal.withLock(owner => bound.wallet.lane.bindReservedWrite(owner,
      {purchaseId: A, stage: 'payment', ...binding(A, 'payment'), reservedWriteId: `dem-transfer:${A}:8`})), invalid);
    assert.equal(ofPurchase(bound, A).rows[0].find(r => r.stage === 'payment').binding.reservedWriteId, binding(A, 'payment').reservedWriteId);
  });

  await t.test('not by itself', async t => {
    for (const how of Object.keys(HELD)) {
      const {w, id} = await heldOperation(t, how), before = w.bytes(), beforeStore = storeRows(w);
      for (let day = 0; day < 2; day++) {
        await w.open();
        const {ledger, lane, journal} = w.wallet;
        for (const name of ['reserveKeyed', 'rollover', 'settle']) ledger[name] = () => assert.fail(name);
        const buyer = await statusBuyer({
          wallet: w.wallet, store: w.store, keystorePath: w.key, now: () => new Date(w.time),
          unexpected: name => () => assert.fail(name),
        });
        assert.deepEqual(await buyer.status(id), heldStatusView(id));
        const calls = [() => journal.withLock(owner => lane.reconcileAtOpen(owner)),
          () => journal.withLock(() => lane.coverage({purchaseId: id, stage: 'anchor'})), () => check(w, id),
          () => journal.withLock(owner => lane.checkBudget(...lanePay(id), {owner, termsHash: 'a'.repeat(64)}))];
        for (const call of calls) await call().catch(error => assert.ok(!(error instanceof assert.AssertionError), error.message));
        assert.deepEqual(w.bytes(), before, how);
        assert.equal(storeRows(w), beforeStore, how);
        w.time += DAY;
      }
    }
  });
});

/** Runs in a fresh process whose installed client reports a higher fee ceiling than the one the purchase was reserved with. */
const HIGHER_FEE = `
  import assert from 'node:assert/strict';
  import {createKeystoreWalletActions} from './src/wallet.mjs';
  const {WALLET_KEY: keystorePath, WALLET_STATE: stateDir, WALLET_PURCHASE: purchaseId, WALLET_TIME: time} = process.env;
  const {journal, lane} = await createKeystoreWalletActions({stateDir, admitTestnet: assert.fail, now: () => new Date(Number(time)),
    config: {network: 'testnet', writesEnabled: true, keystorePath, stateDir, dailyCapOs: 500_000_000_000n}});
  await assert.rejects(journal.withLock(owner => lane.reserveForPurchase(owner, {purchaseId, priceOs: 1_000_000_000n, storageReserveOs: 2_000_000_000n})),
    {code: 'purchase_reservation_key_conflict'});`;
