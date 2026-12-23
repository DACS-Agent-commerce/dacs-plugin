// The public wallet with its real journal, ledger, guards and lane. No keys or network.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PAID_WRITE_FEE_CEILING_OS as FEE} from '@kynesyslabs/dacs-client';
import {loadConfig} from '../../dist/config.js';
import {SpendCapError, SpendLedger} from '../../dist/spend.js';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {observe} from '../helpers/wallet-spies.mjs';
import {STAGES, binding, code, dem, gate, purchase} from './settlement-fixture.mjs';
import {FIELDS, openStoredWallet} from './store-fixture.mjs';

// Every test here runs under the test activation. The held value has a process of its own below.
process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('../helpers/activation-hook.mjs');
const wallet = await import('../../src/wallet.mjs');
const seam = await import('../../src/wallet-seam.mjs');

const DAY = 86_400_000, storage = 2n * dem, payee = '0x' + 'a'.repeat(64);
const A = purchase('first'), B = purchase('second');
/** One purchase: a 1 DEM price, a 2 DEM storage reserve and an 18 DEM fee for each of its two writes. */
const total = 39n * dem;
const held = code('funded_purchase_unavailable'), invalid = code('purchase_reservation_invalid');
const overCap = code('purchase_budget_cap_exceeded'), withheld = code('purchase_budget_reconciliation_required');
const badEvidence = code('wallet_settlement_evidence_invalid'), ownerRequired = code('purchase_lane_owner_required');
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
    buyerFile: join(key + '.purchase-budget', 'spend-ledger.json'), legacyFile: join(stateDir, 'spend-ledger.json')};
  const now = () => new Date(w.time);
  w.options = {stateDir, now, config: {network: 'testnet', writesEnabled: true, keystorePath: key, stateDir, dailyCapOs: cap},
    admitTestnet: unexpected('admission'), loadKeystore: unexpected('key load'), openWallet: unexpected('wallet open'),
    fences: {beforeSignature: unexpected('signature'), beforeBroadcast: unexpected('broadcast')}, ...options};
  // Each open binds the store of the same keystore. It gets the entries that were written before.
  w.open = async changes => {
    ({wallet: w.wallet} = await openStoredWallet(t, options => wallet.createKeystoreWalletActions({...w.options, ...changes, ...options}), key));
    return w.wallet;
  };
  w.ledger = (path = w.budget) => new SpendLedger(path, 1000n * dem, now);
  if (limit !== null) w.ledger(stateDir).setUserLimit(limit);
  w.bytes = () => [w.journalFile, w.buyerFile, w.legacyFile].map(contents);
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
async function saves(t, w, run, failing) {
  const events = [], paths = new Map(), locked = () => fs.existsSync(w.buyerFile + '.lock');
  const names = {[w.dir + '/keys']: 'parent', [w.budget]: 'folder', [w.buyerFile]: 'ledger'};
  const name = path => names[path] ?? (path?.startsWith(w.buyerFile) && path.endsWith('.tmp') ? 'temporary' : undefined);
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
      if (to === w.journalFile) events.push('journal ' + states(w));
    }, run))));
  return events;
}
const unsaved = Object.assign(Error('disk failed'), {code: 'EIO'});
const states = w => JSON.parse(fs.readFileSync(w.journalFile)).reservations.map(r => r.state).join();
const temporary = w => fs.readdirSync(w.dir, {recursive: true}).filter(file => /\.(tmp|lock)$|-lock$/.test(file));

test('a debit is on disk before the journal links it, and a failed save links nothing and is saved again on a repeat', async t => {
  const debit = ['write', 'sync temporary', 'rename', 'sync folder'], again = ['sync ledger', 'sync folder'], linked = 'journal linked,linked';
  const first = await world(t);
  assert.deepEqual(await saves(t, first, () => check(first)), ['journal open,open', 'sync parent', ...debit, ...debit, linked]);
  assert.equal(fs.statSync(first.buyerFile).mode & 0o777, 0o600);
  assert.deepEqual(await saves(t, first, () => check(first)), []);

  const anchor = 20n * dem;
  const failures = [
    {spent: 0n, repeat: ['sync parent', ...debit, ...debit, linked]}, // the folder that holds the new ledger folder
    {spent: 0n, repeat: ['sync parent', ...debit, ...debit, linked]}, // the first temporary file
    {spent: anchor, repeat: [...again, ...debit, linked]}, // the ledger folder, after the first debit was renamed into place
    {spent: anchor, repeat: [...again, ...debit, linked]},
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
      const typed = error => [overCap.code, withheld.code].includes(error.code);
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
