import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import {isBuiltin, syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import ts from 'typescript';
import {PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import {writeBlocker} from '../../dist/config.js';
import {SpendLedger} from '../../dist/spend.js';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {observe} from '../helpers/wallet-spies.mjs';
import {binding, dem, purchase} from './settlement-fixture.mjs';
import {openStoredWallet} from './store-fixture.mjs';

const runtime = new URL('../../src/runtime.mjs', import.meta.url);
const seam = new URL('./wallet-seam.mjs', runtime);
const source = url => fs.readFileSync(url, 'utf8');
const terms = {price: {amount: '1'}, payee: '0x' + 'a'.repeat(64)};
const fee = '300000000', storage = 2n * dem;
const record = {status: 'awaiting_first_approval'};
const invalid = {code: 'purchase_reservation_invalid', message: 'purchase_reservation_invalid'};
const now = () => new Date(0);

async function fixture(t) {
  const {createKeystoreWalletActions} = await import(seam);
  const dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'purchase-only-')));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const key = join(dir, 'key'), link = join(dir, 'alias'), stateDir = join(dir, 'state');
  fs.mkdirSync(stateDir);
  fs.writeFileSync(key, JSON.stringify({address: '0x' + 'b'.repeat(64)}));
  fs.symlinkSync(key, link);
  const effects = [];
  const unexpected = name => () => { effects.push(name); throw Error(name); };
  t.after(() => assert.deepEqual(effects, []));
  const config = {network: 'testnet', writesEnabled: true, stateDir, keystorePath: key, dailyCapOs: 3_000_000_000n};
  const options = {
    config, stateDir, now, admitTestnet: unexpected('admission'), bindTestnet: unexpected('binding'),
    loadKeystore: unexpected('key load'), openWallet: unexpected('wallet open'),
    fences: {beforeSignature: unexpected('signature'), beforeBroadcast: unexpected('broadcast')},
  };
  const make = (changes = {}) => createKeystoreWalletActions({...options, ...changes});
  const open = (keystorePath = key) => make({config: {...config, keystorePath}});
  /** Opens the wallet with its store of saved purchases, which gets each full entry the journal has by then. */
  const openStored = async (keystorePath = key, changes = {}) => (await openStoredWallet(t, options => make({config: {...config, keystorePath}, ...changes, ...options}), key)).wallet;
  const file = key + '.purchases.json', budget = key + '.purchase-budget';
  return {
    key, link, dir, file, budget, config, make, open, openStored, bytes: () => fs.readFileSync(file),
    journal: createPurchaseJournal({keystorePath: key}), ledger: new SpendLedger(budget, config.dailyCapOs, now),
  };
}

let seeds = 0;
async function seed(journal, changes = {}) {
  const id = purchase(`seed${++seeds}x`);
  await journal.open();
  const saved = await journal.update(doc => {
    doc.entries[id] = {
      termsHash: 'a'.repeat(64), state: 'started', reservation: id, payee: terms.payee,
      amountOs: '1000000000', feeCeilingOs: fee, agreementAnchor: 'done', payment: 'approved', ...changes,
    };
    doc.active = id;
  });
  return {id, saved};
}

async function intercept(t, method, interceptCall, run) {
  const original = fs[method];
  const replacement = t.mock.method(fs, method, (...args) => interceptCall(original, ...args));
  syncBuiltinESMExports();
  try { await run(); } finally {
    replacement.mock.restore();
    syncBuiltinESMExports();
  }
}

test('the built buyer package imports the production wallet seam without the protocol module', async () => {
  await import(seam);
  const dependencies = url => ts.preProcessFile(source(url)).importedFiles.map(file => file.fileName);
  const seen = new Set();
  // The installed packages, and the modules that may read them. They are not followed.
  const packages = {'@kynesyslabs/dacs': ['approval-records'], '@kynesyslabs/dacs/wire': ['guards'],
    '@kynesyslabs/dacs-client': ['approval-records', 'fees', 'purchase-id', 'wallet-seam']};
  function inspect(url) {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    assert.doesNotMatch(source(url), /\bFEE_CEILING_DEM\b/);
    for (const specifier of dependencies(url)) {
      if (isBuiltin(specifier)) continue;
      if (Object.hasOwn(packages, specifier)) {
        assert.ok(packages[specifier].some(name => url.href === new URL(`./${name}.mjs`, runtime).href), url.href);
        continue;
      }
      assert.ok(['./journal.mjs', './approval-records.mjs', './payee.mjs', './purchase-record.mjs', './purchase-id.mjs', './directory.mjs',
        './activation.mjs', './fees.mjs', './guards.mjs', './reservation-lane.mjs', './runtime-floor.mjs', '../dist/spend.js', '../dist/amount.js', '../dist/config.js', './amount.js'].includes(specifier), specifier);
      inspect(new URL(specifier, url));
    }
  }
  inspect(seam);
  assert.doesNotMatch(source(seam), /MAX_PRICE_OS/);
  const contract = new URL('./protocol-contract.mjs', runtime);
  assert.deepEqual(dependencies(contract), []);
  const {protocolSupport, ...values} = await import(contract);
  assert.equal(typeof protocolSupport, 'function');
  assert.deepEqual(values, {MAX_PRICE_OS: 3_000_000_000n});
});

test('the wallet seam exports the runtime floor and keystore action factory with their public shapes', async t => {
  const {requirePurchaseRuntime, createKeystoreWalletActions} = await import(seam);
  for (const fn of [requirePurchaseRuntime, createKeystoreWalletActions]) {
    assert.equal(typeof fn, 'function');
    assert.equal(fn.length, 0);
  }
  const floor = version => error => error.code === 'runtime_unsupported' && error.message.includes(version);
  for (const version of ['21.20.0', '22.12.9', '23.0.0', '23.3.9']) assert.throws(() => requirePurchaseRuntime(version), floor(version), version);
  for (const version of ['22.13.0', '23.4.0']) assert.equal(requirePurchaseRuntime(version), undefined);
  const {open, key} = await fixture(t);
  const version = Object.getOwnPropertyDescriptor(process.versions, 'node');
  try {
    for (const reported of ['22.12.9', '23.3.0']) {
      Object.defineProperty(process.versions, 'node', {value: reported});
      await assert.rejects(open(), floor(reported), reported);
      assert.equal(fs.existsSync(key + '.purchase-only'), false);
    }
  } finally { Object.defineProperty(process.versions, 'node', version); }
  const wallet = await open();
  assert.ok(Object.isFrozen(wallet));
  assert.equal(wallet.mode, 'keystore-purchase-only');
  assert.deepEqual(wallet.calls, []);
  const arities = {buyerClaim: 0, remainingOs: 0, checkBudget: 2, start: 0, purchase: 0, execute: 0};
  assert.deepEqual(Reflect.ownKeys(wallet).sort(), ['mode', 'calls', 'store', 'lane', 'guards', 'journal', 'ledger',
    'settlementEvidence', ...Object.keys(arities)].sort());
  for (const [member, length] of Object.entries(arities)) {
    assert.equal(typeof wallet[member], 'function');
    assert.equal(wallet[member].length, length);
  }
  assert.deepEqual(Object.keys(wallet.store).sort(), ['getPurchase', 'listPurchases', 'savePurchase']);
});

test('invalid wallet settings fail before creating purchase state', async t => {
  const {make, config, key, file, open} = await fixture(t);
  for (const changes of [{network: 'other'}, {keystorePath: ''}, {mnemonicFile: 'unused'}, {writesEnabled: false}]) {
    await assert.rejects(make({config: {...config, ...changes}}), {message: 'purchase_configuration_refused'});
  }
  const badFences = [null, [], 1, {beforeSignature: 1}, {beforeBroadcast: 1}];
  for (const changes of [{admitTestnet: null}, {bindTestnet: false}, ...badFences.map(fences => ({fences}))]) {
    await assert.rejects(make(changes), {message: 'purchase_configuration_refused'});
  }
  await assert.rejects(open(key + '.missing'), {code: 'ENOENT'});
  await assert.rejects(open(key + '\0'), {code: 'ERR_INVALID_ARG_VALUE'});
  assert.equal(fs.existsSync(key + '.purchase-only'), false);
  assert.equal(fs.existsSync(file), false);
  await open();
});

test('funded actions through the wallet seam refuse before loading keys or spending', async t => {
  const {open, bytes, budget} = await fixture(t);
  const wallet = await open(), before = bytes();
  const reserve = t.mock.method(SpendLedger.prototype, 'reserve');
  const plan = {included: true, finalized: true, buildPayload: t.mock.fn(), sign: t.mock.fn(), broadcast: t.mock.fn()};
  for (const method of ['start', 'purchase']) {
    await assert.rejects(wallet[method](plan), {message: 'funded_purchase_unavailable'});
  }
  await assert.rejects(wallet.execute(plan), {message: 'purchase_only_operation_refused'});
  for (const fn of [plan.buildPayload, plan.sign, plan.broadcast, reserve]) assert.equal(fn.mock.callCount(), 0);
  assert.deepEqual(wallet.calls, []);
  assert.deepEqual(bytes(), before);
  assert.equal(fs.existsSync(budget), false);
});

test('public wallet re-exports the seam functions without a second implementation', async () => {
  const bindings = ['FUNDED_HOLD', 'requirePurchaseRuntime', 'createKeystoreWalletActions'];
  const wallet = source(new URL('./wallet.mjs', runtime));
  const reexports = wallet.match(/export\s*\{([^}]+)\}\s*from\s*['"]\.\/wallet-seam\.mjs['"]/);
  assert.deepEqual(reexports?.[1].split(',').map(name => name.trim()).sort(), bindings.sort());
  assert.deepEqual(Object.keys(await import(seam)).sort(), [...bindings, 'requireFundedPurchase', 'requireFundedPurchaseGate'].sort());
  for (const name of [...bindings, 'requireFundedPurchaseGate']) assert.doesNotMatch(wallet, new RegExp('(?:function|const|let|class)\\s+' + name + '\\b'));
  assert.match(wallet, /export function requireFundedPurchase\(\) \{ requireFundedPurchaseGate\(\); \}/);
});

test('the wallet seam fences the real keystore purchase-only marker', async t => {
  for (const alias of [false, true]) {
    const {open, key, link, file} = await fixture(t);
    const marker = key + '.purchase-only', path = alias ? link : key;
    const events = [];
    await intercept(t, 'openSync', (original, name, ...args) => {
      if (name === marker) events.push(['fence', ...args, fs.existsSync(key + '.purchase-lock')]);
      if (name === key + '.purchase-lock') events.push(['lock', fs.existsSync(marker)]);
      return original(name, ...args);
    }, () => open(path));
    assert.deepEqual(events, [['lock', false], ['fence', 'wx', 0o600, true]]);
    assert.equal(fs.statSync(marker).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(link + '.purchase-only'), false);
    assert.equal(fs.existsSync(file), true);
    fs.writeFileSync(marker, 'keep');
    const before = fs.statSync(marker);
    await open(path);
    assert.equal(fs.statSync(marker).ino, before.ino);
    assert.equal(source(marker), 'keep');
  }
});

test('a failed marker create leaves an empty journal and no marker until retry', async t => {
  const {key, file, open} = await fixture(t);
  const marker = key + '.purchase-only';
  await intercept(t, 'openSync', (original, path, ...args) => {
    if (path === marker) throw Object.assign(Error(), {code: 'EACCES'});
    return original(path, ...args);
  }, () => assert.rejects(open(), {code: 'EACCES'}));
  assert.equal(fs.existsSync(marker), false);
  assert.equal(JSON.parse(source(file)).revision, 0);
  await intercept(t, 'openSync', (original, path, ...args) => {
    if (path === marker) fs.closeSync(original(path, ...args));
    return original(path, ...args);
  }, open);
  assert.ok(fs.existsSync(marker));
  assert.ok(fs.existsSync(file));
});

test('a failed fence sync removes only the marker this start created', async t => {
  for (const directory of [false, true]) {
    const {key, file, open} = await fixture(t);
    const marker = key + '.purchase-only';
    await intercept(t, 'fsyncSync', (sync, fd) => {
      if (fs.existsSync(marker) && fs.fstatSync(fd).isDirectory() === directory) throw Error('sync failed');
      return sync(fd);
    }, () => assert.rejects(open(), /sync failed/));
    assert.equal(fs.existsSync(marker), false);
    assert.ok(fs.existsSync(key + '.purchase-initialized'));
    assert.equal(JSON.parse(source(file)).revision, 0);
    await open();
    assert.ok(fs.existsSync(marker));
    assert.equal(JSON.parse(source(file)).revision, 0);
  }
});

test('the wallet seam refuses a changed public buyer claim', async t => {
  const {key, open} = await fixture(t);
  const wallet = await open();
  assert.equal(wallet.buyerClaim(), 'did:demos:agent:' + 'b'.repeat(64));
  const valid = JSON.stringify({address: terms.payee});
  fs.writeFileSync(key, valid.padEnd(65_536));
  assert.equal(wallet.buyerClaim(), 'did:demos:agent:' + 'a'.repeat(64));
  for (const content of [valid.padEnd(65_537), '{', '{}', JSON.stringify({address: [terms.payee]}),
    JSON.stringify({address: '0x' + 'A'.repeat(64)}), JSON.stringify({address: terms.payee.slice(1)})]) {
    fs.writeFileSync(key, content);
    assert.throws(wallet.buyerClaim, {message: 'buyer_claim_unavailable'});
  }
});

test('the wallet seam reads remaining budget and refuses an absent purchase record', async t => {
  const {open, openStored, link, ledger, budget, bytes} = await fixture(t);
  const wallet = await openStored(link), before = bytes();
  ledger.reserve({priceOs: 100n, networkFeeOs: 1n, storageFeeOs: 0n}, 'fixture');
  assert.equal(wallet.remainingOs(), ledger.remainingToday());
  for (const id of [purchase('absent'), randomUUID(), 'bad-id']) await assert.rejects(wallet.checkBudget(terms, fee, storage, id), {...invalid, field: 'record'});
  await assert.rejects(wallet.checkBudget(terms, fee, 0n, purchase('absent')), {code: 'purchase_storage_reserve_required'});
  assert.deepEqual(bytes(), before);
  fs.writeFileSync(join(budget, 'spend-ledger.json'), '{');
  assert.throws((await open()).remainingOs, /unreadable/);
});

/** Both limits hold exactly one purchase: a 1 DEM price, a 2 DEM storage reserve and two 18 DEM fees. */
async function reserved(t) {
  const h = await fixture(t), ceiling = PAID_WRITE_FEE_CEILING_OS;
  const config = {...h.config, dailyCapOs: 39n * dem};
  new SpendLedger(h.config.stateDir, dem, now).setUserLimit(39n * dem);
  const {id} = await seed(h.journal, {feeCeilingOs: ceiling});
  const proof = {}, settlementEvidence = () => ({isVerifiedEvidence: outcome => outcome === proof.outcome, currentHistorySeq: () => 1});
  const open = () => h.openStored(h.key, {config, settlementEvidence});
  const ledgerFile = join(h.budget, 'spend-ledger.json'), stores = () => [h.bytes(), fs.readFileSync(ledgerFile)];
  return {...h, id, open, proof, ledgerFile, stores, check: wallet => wallet.checkBudget(terms, ceiling, storage, id)};
}

test('the wallet seam reads the retained reservation before checking the cap', async t => {
  const {open, check, stores, ledgerFile, ledger} = await reserved(t);
  const first = await open();
  await check(first);
  assert.equal(first.remainingOs(), 0n);
  const before = stores(), again = await open();
  for (let i = 0; i < 2; i++) assert.equal(await check(again), undefined);
  assert.deepEqual(stores(), before);
  assert.equal(ledger.spentToday(), 39n * dem);
  const refuses = async code => {
    const changed = stores();
    await assert.rejects(check(await open()), {code});
    assert.deepEqual(stores(), changed);
  };
  const saved = JSON.parse(before[1]);
  saved.keyedReservations[1].parts.priceOs = saved.keyedReservations[1].remaining.priceOs = '1';
  fs.writeFileSync(ledgerFile, JSON.stringify(saved));
  await refuses('purchase_budget_reconciliation_required');
  fs.writeFileSync(ledgerFile, before[1]);
  const {key, parts} = ledger.keyedAll()[1];
  ledger.settle(key, 'released', parts, {release: true});
  await refuses('purchase_budget_reconciliation_required');
});

test('the wallet seam reopens the same locked purchase journal', async t => {
  const {key, link, file, open, bytes, journal, ledger} = await fixture(t);
  const {id, saved} = await seed(journal);
  ledger.setUserLimit(123n);
  const wallet = await open(link);
  assert.equal(wallet.remainingOs(), 123n);
  assert.deepEqual(await journal.read(), saved);
  assert.equal(fs.existsSync(link + '.purchases.json'), false);
  assert.ok(fs.existsSync(key + '.purchase-only'));
  const unreadable = 'purchase_journal_unreadable', unknown = 'purchase_journal_field_unknown';
  for (const [damage, code] of [
    [entry => { entry.payment = 'unknown'; }, unreadable],
    [entry => { entry.payment = 1; }, unreadable],
    [entry => { entry.writes = {}; }, unknown],
    [entry => { delete entry.payee; }, unknown],
    [(entry, doc) => { entry.payment = 'issued'; doc.active = null; }, 'purchase_journal_active_holder_invalid'],
    [() => fs.unlinkSync(key + '.purchase-initialized'), unreadable],
  ]) {
    const doc = structuredClone(saved);
    damage(doc.entries[id], doc);
    fs.writeFileSync(file, JSON.stringify(doc));
    const before = bytes();
    await assert.rejects(open(link), {code});
    await assert.rejects(wallet.checkBudget(terms, fee, storage, id), {code});
    assert.deepEqual(bytes(), before);
  }
});

test('the wallet seam refuses a malformed or over-ceiling fee', async t => {
  const {open, ledger} = await fixture(t);
  const wallet = await open();
  for (const value of [undefined, null, '', '0', '-1', '+1', '01', '0.3', '1e9', 'abc', ' ' + fee,
    fee + ' ', '1'.repeat(37), 300000000, String(BigInt(PAID_WRITE_FEE_CEILING_OS) + 1n)]) {
    await assert.rejects(wallet.checkBudget(terms, value), {message: 'purchase_authority_refused'});
  }
  ledger.setUserLimit(1_300_000_001n);
  await wallet.checkBudget(terms, fee, 1n);
  await assert.rejects(wallet.checkBudget(terms, fee), {code: 'purchase_storage_reserve_required'});
  const over = {message: "This purchase plus fees (1.300000002 DEM) exceeds today's remaining limit (1.300000001 DEM)"};
  await assert.rejects(wallet.checkBudget(terms, fee, 2n), over);
  // A negative storage reserve would hide the same amount of the payment from the daily limit.
  for (const cost of [fee, '300000002']) await assert.rejects(wallet.checkBudget(terms, cost, -1n), {code: 'purchase_storage_reserve_required'});
  await assert.rejects(wallet.checkBudget(terms, '300000001', 1n), over);
});

test('a valid fee counts once against the retained payment reservation', async t => {
  const {open, check, stores, id, ledger, proof} = await reserved(t);
  const wallet = await open(), {lane, journal} = wallet;
  await check(wallet);
  await check(wallet);
  const payment = () => ledger.keyedAll()[1];
  assert.deepEqual(payment().parts, {priceOs: dem, networkFeeOs: 18n * dem, storageFeeOs: 0n});
  await journal.withLock(owner => lane.bindReservedWrite(owner, {purchaseId: id, stage: 'payment', ...binding(id, 'payment')}));
  proof.outcome = {kind: 'executed', feeOs: 4n * dem};
  const pay = () => journal.withLock(owner => lane.settleStage(owner, {purchaseId: id, stage: 'payment', settlementId: 'paid',
    outcome: proof.outcome, historySeq: 1, expectedRevision: journal.liveView().revision}));
  await pay();
  // The day keeps the anchor's 20 DEM, the 1 DEM price and the 4 DEM fee that was paid.
  assert.deepEqual(payment().remaining, {priceOs: dem, networkFeeOs: 4n * dem, storageFeeOs: 0n});
  assert.equal(ledger.spentToday(), 25n * dem);
  const after = stores();
  await pay();
  await assert.rejects(check(wallet), {code: 'purchase_reservation_invalid'});
  assert.deepEqual(stores(), after);
});

test('the wallet seam checks stop and funded hold before purchase effects', async t => {
  const {open, dir, config, bytes, budget} = await fixture(t);
  const wallet = await open(), before = bytes();
  for (const location of [dir, config.stateDir]) for (const markers of [['KILL'], ['STOP'], ['KILL', 'STOP']]) {
    const stops = markers.map(marker => join(location, marker));
    for (const stop of stops) fs.writeFileSync(stop, '');
    for (const value of [fee, undefined]) await assert.rejects(wallet.checkBudget(terms, value, storage), {message: 'funded_purchase_unavailable'});
    for (const action of [wallet.start, wallet.purchase]) await assert.rejects(action(), {message: 'funded_purchase_unavailable'});
    await assert.rejects(wallet.execute(), {message: 'purchase_only_operation_refused'});
    for (const stop of stops) fs.unlinkSync(stop);
  }
  await (await open()).checkBudget(terms, fee, 1n);
  assert.deepEqual(bytes(), before);
  assert.equal(fs.existsSync(budget), false);
});

test('a wallet that was opened over a link follows that link for its stop files and keeps the folder it was opened in', async t => {
  const {open, dir, key, link} = await fixture(t), wallet = await open(link), other = join(dir, 'other');
  const leadTo = path => { fs.unlinkSync(link); fs.symlinkSync(path, link); }, stopped = () => wallet.guards.stopCheck();
  fs.mkdirSync(other);
  fs.writeFileSync(join(other, 'key'), '');
  fs.writeFileSync(join(other, 'STOP'), '');
  assert.equal(stopped(), false);
  leadTo(join(other, 'key'));
  assert.equal(stopped(), true);
  fs.unlinkSync(join(other, 'STOP'));
  assert.equal(stopped(), false);
  fs.writeFileSync(join(dir, 'KILL'), '');
  assert.equal(stopped(), true);
  fs.unlinkSync(join(dir, 'KILL'));
  leadTo(join(dir, 'missing'));
  assert.equal(stopped(), true);
  leadTo(key);
  assert.equal(stopped(), false);
});

test('the wallet seam keeps a stored purchase record across a real reopen', async t => {
  for (const write of ['payment', 'agreementAnchor']) {
    const {openStored, journal, bytes} = await fixture(t);
    const {id, saved} = await seed(journal, {[write]: 'issued'}), stored = purchase('stored');
    const first = await openStored();
    await first.store.savePurchase(stored, record);
    const second = await openStored(), before = bytes();
    assert.deepEqual(await second.store.getPurchase(stored), record);
    assert.deepEqual((await journal.read()).entries[id], saved.entries[id]);
    await assert.rejects(second.checkBudget(terms, fee, storage, id), {...invalid, field: write});
    assert.deepEqual(bytes(), before);
  }
});

test('the wallet checks every retained field before asking the ledger for credit', async t => {
  const {openStored, journal, bytes} = await fixture(t);
  const wallet = await openStored();
  const seedSaved = async changes => { const {id, saved} = await seed(journal, changes); await wallet.store.savePurchase(id, saved.entries[id]); return id; };
  const id = await seedSaved();
  for (const changes of [{state: 'paying'}, {agreementAnchor: 'approved'}, {payment: 'done'},
    {amountOs: '1'}, {feeCeilingOs: '2'}, {payee: '0x' + 'c'.repeat(64)}]) {
    const other = await seedSaved(changes);
    await assert.rejects(wallet.checkBudget(terms, fee, storage, other), {...invalid, field: Object.keys(changes)[0]});
  }
  const before = bytes();
  await assert.rejects(wallet.checkBudget(terms, fee, 0n, id), {code: 'purchase_storage_reserve_required'});
  // A complete record reaches the daily limit, which refuses because no person has set one.
  await assert.rejects(wallet.checkBudget(terms, fee, storage, id), {code: 'purchase_budget_cap_exceeded'});
  assert.deepEqual(bytes(), before);
});

test('two seam wallets on one keystore share one journal lock', {timeout: 60_000}, async t => {
  const {openStored, key, link, bytes} = await fixture(t);
  const a = await openStored(), b = await openStored(link), before = bytes(), id = purchase('one');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./journal-lock-child.mjs', import.meta.url)), key],
    {stdio: ['ignore', 'ignore', 'inherit', 'ipc']});
  const exit = once(child, 'exit', {signal: t.signal});
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const [message] = await Promise.race([once(child, 'message', {signal: t.signal}), exit]);
  assert.equal(message, 'locked');
  assert.ok(fs.existsSync(key + '.purchase-lock'));
  await assert.rejects(b.store.savePurchase(id, record), {code: 'journal_locked'});
  assert.deepEqual(bytes(), before);
  child.send('release');
  assert.deepEqual(await exit, [0, null]);
  assert.equal(await b.store.savePurchase(id, record), 1);
  assert.deepEqual(await a.store.getPurchase(id), record);
  const second = purchase('two'), third = purchase('three');
  const results = await Promise.allSettled([a.store.savePurchase(second, record), b.store.savePurchase(second, record)]);
  const loser = results.findIndex(result => result.status === 'rejected');
  assert.notEqual(loser, -1);
  assert.equal(results[loser].reason.code, 'purchase_journal_conflict');
  assert.deepEqual(results[1 - loser], {status: 'fulfilled', value: 2});
  assert.deepEqual(await a.store.listPurchases(), [id, second].map(purchaseId => ({purchaseId, record})));
  assert.equal(await [a, b][loser].store.savePurchase(second, record), 3);
  assert.deepEqual(await Promise.all([a.store.savePurchase(id, {status: 'started'}), b.store.savePurchase(third, record)]), [4, 5]);
  assert.deepEqual(await a.store.listPurchases(), [{purchaseId: id, record: {status: 'started'}},
    {purchaseId: second, record}, {purchaseId: third, record}]);
  assert.deepEqual(bytes(), before);
});

test('a failed or rejected journal open rejects the seam factory before any payload is built', async t => {
  const earlier = key => `This keystore has a purchase journal of an earlier version, which this version cannot read. Nothing was changed. Stop both servers. Check on the chain whether the last payment went out. Do not buy the same thing again until you know. Move ${key}.purchases.json and ${key}.purchase-initialized aside together. Include ${key}.purchase-approvals.json, ${key}.purchases.sqlite, ${key}.purchases.sqlite-wal, ${key}.purchases.sqlite-shm, ${key}.wallet-journal.sqlite, ${key}.wallet-journal.sqlite-wal and ${key}.wallet-journal.sqlite-shm whenever present. Keep the files together. Leave ${key}.purchase-only and ${key}.purchase-budget in place. The purchase-only marker stops the other server from signing with this keystore. Then start this server again.`;
  const code = 'purchase_journal_unreadable';
  for (const [content, {earlier: text, ...error}] of [['{', {code}], ['{"version":1}', {code, earlier}], ['{"version":2}', {code, earlier}], [null, {code: 'journal_locked'}]]) {
    const {open, key, bytes, file, journal, budget} = await fixture(t);
    await journal.open();
    if (content) fs.writeFileSync(file, content);
    else fs.writeFileSync(key + '.purchase-lock', '');
    const before = bytes();
    if (text) error.message = text(fs.realpathSync(key));
    await intercept(t, 'renameSync', () => assert.fail('unexpected journal write'), () => assert.rejects(open(), error));
    assert.equal(fs.existsSync(key + '.purchase-only'), false);
    assert.deepEqual(bytes(), before);
    assert.equal(fs.existsSync(budget), false);
  }
});

test('an initialized wallet never replaces a lost journal on restart', async t => {
  const {open, file, key} = await fixture(t);
  await open();
  fs.unlinkSync(file);
  await assert.rejects(open(), {code: 'purchase_journal_missing_reconciliation_required'});
  assert.ok(fs.existsSync(key + '.purchase-initialized'));
  assert.equal(fs.existsSync(file), false);
});

/** Runs `run` with a marker-file fault, in every module that calls `node:fs`. */
function failMarker(t, marker, fault, run) {
  let fd;
  return intercept(t, 'openSync', (open, path, ...args) => {
    if (path === marker && fault === 'create') throw Error('create failed');
    const opened = open(path, ...args);
    if (path === marker) fd = opened;
    return opened;
  }, () => intercept(t, 'fsyncSync', (sync, opened) => {
    if (fault === 'file sync' && opened === fd) throw Error('file sync failed');
    if (fault === 'directory sync' && fd !== undefined && fs.fstatSync(opened).isDirectory()) throw Error('directory sync failed');
    return sync(opened);
  }, run));
}

test('a start that fails leaves the keystore unfenced and an existing fence in place', async t => {
  const code = 'purchase_journal_unreadable';
  const faults = {
    'unreadable journal': {prepare: h => fs.writeFileSync(h.file, '{'), error: {code}},
    'earlier journal': {prepare: h => fs.writeFileSync(h.file, '{"version":1}'), error: {code}},
    'held lock': {prepare: h => fs.writeFileSync(h.key + '.purchase-lock', ''), error: {code: 'journal_locked'}},
    ledger: {spy: () => { throw Error('ledger failed'); }, error: /ledger failed/},
    evidence: {changes: {settlementEvidence: () => { throw Error('not ready'); }}, error: {code: 'wallet_settlement_evidence_invalid'}},
    create: {error: /create failed/}, 'file sync': {error: /file sync failed/}, 'directory sync': {error: /directory sync failed/},
  };
  for (const [name, {prepare, spy, changes, error}] of Object.entries(faults)) for (const fenced of [false, true]) {
    const h = await fixture(t), marker = h.key + '.purchase-only';
    await h.journal.open();
    prepare?.(h);
    if (fenced) fs.writeFileSync(marker, 'kept');
    const before = fenced && fs.statSync(marker);
    if (spy) observe(t, 'SpendLedger', spy);
    const start = () => failMarker(t, marker, name, () => h.make(changes));
    // An existing marker is never created or synced again, so those three faults cannot reach it.
    if (fenced && ['create', 'file sync', 'directory sync'].includes(name)) await (name === 'create' ? assert.rejects(start(), error) : start());
    else await assert.rejects(start(), error);
    if (spy) observe(t, 'SpendLedger', undefined);
    assert.equal(fs.existsSync(marker), fenced, name);
    if (fenced) assert.deepEqual([fs.statSync(marker).ino, source(marker)], [before.ino, 'kept'], name);
    assert.equal(fs.existsSync(h.budget), false);
  }
  const {open, key} = await fixture(t);
  await open();
  assert.equal(fs.statSync(key + '.purchase-only').mode & 0o777, 0o600);
});

test('a marker that cannot be removed after a failed sync stays and still fails the start', async t => {
  const {key, open} = await fixture(t), marker = key + '.purchase-only';
  await intercept(t, 'unlinkSync', (unlink, path) => {
    if (path === marker) throw Error('removal failed');
    return unlink(path);
  }, () => failMarker(t, marker, 'file sync', () => assert.rejects(open(), /file sync failed/)));
  assert.ok(fs.existsSync(marker));
  assert.equal(fs.existsSync(key + '.purchase-lock'), false);
  await open();
});

test('a wallet is returned only after its fence is saved under the keystore lock', async t => {
  const {key, file, make} = await fixture(t), marker = key + '.purchase-only', lock = key + '.purchase-lock';
  const events = [], names = new Map();
  let returned = false;
  observe(t, 'createReservationLane', (real, options) => { events.push('lane'); return real(options); });
  const record = (name, ...paths) => (original, path, ...args) => {
    const index = paths.indexOf(path);
    if (index !== -1) events.push(name + ' ' + ['lock', 'marker', 'journal'][index]);
    const result = original(path, ...args);
    if (name === 'create') names.set(result, path);
    return result;
  };
  await intercept(t, 'openSync', record('create', lock, marker), () =>
    intercept(t, 'renameSync', (rename, from, to) => { if (to === file) events.push('journal'); return rename(from, to); }, () =>
      intercept(t, 'unlinkSync', record('remove', lock, marker), () =>
        intercept(t, 'fsyncSync', (sync, fd) => {
          if (events.includes('create marker')) {
            assert.equal(returned, false);
            assert.ok(fs.existsSync(lock));
            events.push(names.get(fd) === marker ? 'sync marker' : names.get(fd) === dirname(key) ? 'sync directory' : 'sync other');
          }
          return sync(fd);
        }, () => make().then(() => { returned = true; events.push('returned'); })))));
  assert.deepEqual(events, ['create lock', 'journal', 'lane', 'create marker', 'sync marker', 'sync directory', 'remove lock', 'returned']);
});

test('a purchase start blocks the other server until the fence is written', async t => {
  const {key, link, make, open} = await fixture(t), marker = key + '.purchase-only', lock = key + '.purchase-lock';
  const other = keystorePath => writeBlocker({keystorePath, network: 'testnet', writesEnabled: true, rpcIsKnownTestnet: true, confirmChannels: ['tty']});
  const both = () => [key, link].map(other);
  assert.deepEqual(both(), [null, null]);
  let during;
  const readers = {isVerifiedEvidence: () => false, currentHistorySeq: () => 0};
  const starting = 'this wallet is in use, or a server stopped while using it (' + lock + '). Try again when that server has finished. '
    + 'If the file stays, stop both servers, check on the chain whether the last payment went out, then remove it.';
  await assert.rejects(make({settlementEvidence: () => { during = both(); }}), {code: 'wallet_settlement_evidence_invalid'});
  assert.deepEqual(during, [starting, starting]);
  assert.deepEqual(both(), [null, null]);
  during = undefined;
  await make({settlementEvidence: () => { during = both(); return readers; }});
  assert.deepEqual(during, [starting, starting]);
  for (const text of both()) assert.match(text, /^purchase-only wallet: legacy signing is disabled\. /);

  fs.unlinkSync(marker);
  let created = 0;
  await intercept(t, 'openSync', (original, path, ...args) => {
    const fd = original(path, ...args);
    if (path === marker) created++;
    return fd;
  }, () => Promise.all([open(), open(link)]));
  assert.equal(created, 1);
  assert.ok(fs.existsSync(marker));
});
