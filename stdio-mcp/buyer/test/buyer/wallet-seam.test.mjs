import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs';
import {isBuiltin, syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import ts from 'typescript';
import {SpendLedger} from '../../dist/spend.js';
import {createPurchaseJournal} from '../../src/journal.mjs';

const runtime = new URL('../../src/runtime.mjs', import.meta.url);
const seam = new URL('./wallet-seam.mjs', runtime);
const source = url => fs.readFileSync(url, 'utf8');
const terms = {price: {amount: '1'}, payee: '0x' + 'a'.repeat(64)};
const fee = '300000000';
const record = {status: 'awaiting_first_approval'};
const invalid = {message: 'purchase_reservation_invalid'};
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
    config, now, admitTestnet: unexpected('admission'), bindTestnet: unexpected('binding'),
    loadKeystore: unexpected('key load'), openWallet: unexpected('wallet open'),
    fences: {beforeSignature: unexpected('signature'), beforeBroadcast: unexpected('broadcast')},
  };
  const make = (changes = {}) => createKeystoreWalletActions({...options, ...changes});
  const open = (keystorePath = key) => make({config: {...config, keystorePath}});
  const file = key + '.purchases.json', budget = key + '.purchase-budget';
  return {
    key, link, dir, file, budget, config, make, open, bytes: () => fs.readFileSync(file),
    journal: createPurchaseJournal({keystorePath: key}), ledger: new SpendLedger(budget, config.dailyCapOs, now),
  };
}

async function seed(journal, changes = {}) {
  const id = randomUUID();
  await journal.open();
  const saved = await journal.update(doc => {
    doc.entries[id] = {
      termsHash: 'a'.repeat(64), state: 'started', reservation: randomUUID(), payee: terms.payee,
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
  // The packages the approval records module reads its hashes and operation IDs from. They are not followed.
  const packages = ['@kynesyslabs/dacs', '@kynesyslabs/dacs-client'];
  function inspect(url) {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    assert.doesNotMatch(source(url), /\bFEE_CEILING_DEM\b/);
    for (const specifier of dependencies(url)) {
      if (isBuiltin(specifier)) continue;
      if (packages.includes(specifier)) {
        assert.equal(url.href, new URL('./approval-records.mjs', runtime).href);
        continue;
      }
      assert.ok(['./journal.mjs', './approval-records.mjs', './payee.mjs', './purchase-record.mjs', './directory.mjs',
        '../dist/spend.js', '../dist/amount.js', './amount.js'].includes(specifier), specifier);
      inspect(new URL(specifier, url));
    }
  }
  inspect(seam);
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
  const floor = {message: 'purchase_runtime_requires_node_22_13'};
  for (const version of ['21.20.0', '22.12.9']) assert.throws(() => requirePurchaseRuntime(version), floor);
  for (const version of ['22.13.0', '23.0.0']) assert.equal(requirePurchaseRuntime(version), undefined);
  const {open, key} = await fixture(t);
  const version = Object.getOwnPropertyDescriptor(process.versions, 'node');
  try {
    Object.defineProperty(process.versions, 'node', {value: '22.12.9'});
    await assert.rejects(open(), floor);
    assert.equal(fs.existsSync(key + '.purchase-only'), false);
  } finally { Object.defineProperty(process.versions, 'node', version); }
  const wallet = await open();
  assert.ok(Object.isFrozen(wallet));
  assert.equal(wallet.mode, 'keystore-purchase-only');
  assert.deepEqual(wallet.calls, []);
  const arities = {buyerClaim: 0, remainingOs: 0, checkBudget: 2, start: 0, purchase: 0, execute: 0};
  assert.deepEqual(Reflect.ownKeys(wallet).sort(), ['mode', 'calls', 'store', ...Object.keys(arities)].sort());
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
  const bindings = ['FUNDED_HOLD', 'requireFundedPurchase', 'requirePurchaseRuntime', 'createKeystoreWalletActions'];
  const wallet = source(new URL('./wallet.mjs', runtime));
  const reexports = wallet.match(/export\s*\{([^}]+)\}\s*from\s*['"]\.\/wallet-seam\.mjs['"]/);
  assert.deepEqual(reexports?.[1].split(',').map(name => name.trim()).sort(), bindings.sort());
  assert.deepEqual(Object.keys(await import(seam)).sort(), bindings);
  for (const name of bindings) assert.doesNotMatch(wallet, new RegExp('(?:function|const|let|class)\\s+' + name + '\\b'));
});

test('the wallet seam fences the real keystore purchase-only marker', async t => {
  for (const alias of [false, true]) {
    const {open, key, link, file} = await fixture(t);
    const marker = key + '.purchase-only', path = alias ? link : key;
    const events = [];
    await intercept(t, 'openSync', (original, name, ...args) => {
      if (name === marker) events.push(['fence', ...args]);
      if (name === key + '.purchase-lock') events.push(['lock', fs.existsSync(marker)]);
      return original(name, ...args);
    }, () => open(path));
    assert.deepEqual(events, [['fence', 'wx', 0o600], ['lock', true]]);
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

test('a failed marker create leaves the journal unopened until retry', async t => {
  const {key, file, open} = await fixture(t);
  const marker = key + '.purchase-only';
  await intercept(t, 'openSync', (original, path, ...args) => {
    if (path === marker) throw Object.assign(Error(), {code: 'EACCES'});
    return original(path, ...args);
  }, () => assert.rejects(open(), {code: 'EACCES'}));
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.existsSync(file), false);
  await intercept(t, 'openSync', (original, path, ...args) => {
    if (path === marker) fs.closeSync(original(path, ...args));
    return original(path, ...args);
  }, open);
  assert.ok(fs.existsSync(marker));
  assert.ok(fs.existsSync(file));
});

test('a failed fence sync preserves the marker for a fresh wallet', async t => {
  for (const directory of [false, true]) {
    const {key, file, open} = await fixture(t);
    await intercept(t, 'fsyncSync', (sync, fd) => {
      if (fs.fstatSync(fd).isDirectory() === directory) throw Error('sync failed');
      return sync(fd);
    }, () => assert.rejects(open(), /sync failed/));
    assert.ok(fs.existsSync(key + '.purchase-only'));
    assert.equal(fs.existsSync(key + '.purchase-initialized'), false);
    assert.equal(fs.existsSync(file), false);
    await open();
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
  const {open, link, ledger, budget, bytes} = await fixture(t);
  const wallet = await open(link), before = bytes();
  ledger.reserve({priceOs: 100n, networkFeeOs: 1n, storageFeeOs: 0n}, 'fixture');
  assert.equal(wallet.remainingOs(), ledger.remainingToday());
  for (const id of [randomUUID(), 'bad-id']) await assert.rejects(wallet.checkBudget(terms, fee, 0n, id), invalid);
  assert.deepEqual(bytes(), before);
  fs.writeFileSync(join(budget, 'spend-ledger.json'), '{');
  assert.throws((await open()).remainingOs, /unreadable/);
});

const awaitingLedger = {skip: 'UNRUN until the spend ledger supports persisted reservation checks'};
test('the wallet seam reads the retained reservation before checking the cap', awaitingLedger);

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
    await assert.rejects(wallet.checkBudget(terms, fee, 0n, id), {code});
    assert.deepEqual(bytes(), before);
  }
});

test('the wallet seam refuses a malformed or over-ceiling fee', async t => {
  const {open, ledger} = await fixture(t);
  const wallet = await open();
  for (const value of [undefined, null, '', '0', '-1', '+1', '01', '0.3', '1e9', 'abc', ' ' + fee,
    fee + ' ', '1'.repeat(37), 300000000]) {
    await assert.rejects(wallet.checkBudget(terms, value), {message: 'purchase_authority_refused'});
  }
  ledger.setUserLimit(1_300_000_001n);
  await wallet.checkBudget(terms, fee, 1n);
  await wallet.checkBudget(terms, '300000001');
  const over = {message: "This purchase plus fees (1.300000002 DEM) exceeds today's remaining limit (1.300000001 DEM)"};
  await assert.rejects(wallet.checkBudget(terms, fee, 2n), over);
  // A negative anchor cost would hide the same amount of the payment from the daily limit.
  for (const cost of [fee, '300000002']) await assert.rejects(wallet.checkBudget(terms, cost, -1n), {message: 'purchase_authority_refused'});
  await assert.rejects(wallet.checkBudget(terms, '300000002'), over);
});

test('a valid fee counts once against the retained payment reservation', awaitingLedger);

test('the wallet seam checks stop and funded hold before purchase effects', async t => {
  const {open, dir, config, bytes, budget} = await fixture(t);
  const wallet = await open(), before = bytes();
  for (const location of [dir, config.stateDir]) for (const markers of [['KILL'], ['STOP'], ['KILL', 'STOP']]) {
    const stops = markers.map(marker => join(location, marker));
    for (const stop of stops) fs.writeFileSync(stop, '');
    for (const value of [fee, undefined]) await assert.rejects(wallet.checkBudget(terms, value), {message: 'Writes are stopped'});
    for (const action of [wallet.start, wallet.purchase]) await assert.rejects(action(), {message: 'funded_purchase_unavailable'});
    await assert.rejects(wallet.execute(), {message: 'purchase_only_operation_refused'});
    for (const stop of stops) fs.unlinkSync(stop);
  }
  await (await open()).checkBudget(terms, fee);
  assert.deepEqual(bytes(), before);
  assert.equal(fs.existsSync(budget), false);
});

test('the wallet seam keeps a stored purchase record across a real reopen', async t => {
  for (const write of ['payment', 'agreementAnchor']) {
    const {open, journal, bytes} = await fixture(t);
    const {id, saved} = await seed(journal, {[write]: 'issued'});
    const first = await open();
    await first.store.savePurchase(id, record);
    const second = await open(), before = bytes();
    assert.deepEqual(await second.store.getPurchase(id), record);
    assert.deepEqual((await journal.read()).entries[id], saved.entries[id]);
    await assert.rejects(second.checkBudget(terms, fee, 0n, id), invalid);
    assert.deepEqual(bytes(), before);
  }
});

test('the wallet checks every retained field before asking the ledger for credit', async t => {
  const {open, journal, bytes} = await fixture(t);
  const wallet = await open();
  const {id} = await seed(journal);
  for (const changes of [{state: 'paying'}, {agreementAnchor: 'approved'}, {payment: 'done'},
    {amountOs: '1'}, {feeCeilingOs: '2'}, {payee: '0x' + 'c'.repeat(64)}]) {
    const {id: other} = await seed(journal, changes);
    await assert.rejects(wallet.checkBudget(terms, fee, 0n, other), invalid);
  }
  const before = bytes();
  await assert.rejects(wallet.checkBudget(terms, fee, 1n, id), invalid);
  await assert.rejects(wallet.checkBudget(terms, fee, 0n, id), {name: 'TypeError', message: 'ledger.checkReservation is not a function'});
  assert.deepEqual(bytes(), before);
});

test('two seam wallets on one keystore share one journal lock', async t => {
  const {open, key, link, bytes, journal} = await fixture(t);
  const a = await open(), b = await open(link), before = bytes(), id = randomUUID();
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import {createPurchaseJournal} from '${new URL('./journal.mjs', runtime)}';
    const journal = createPurchaseJournal({keystorePath: process.argv[1]});
    await journal.open();
    await journal.withLock(() => new Promise(resolve => {
      process.once('message', resolve);
      process.send('locked');
    }));
  `, key], {stdio: ['ignore', 'ignore', 'inherit', 'ipc']});
  const exit = once(child, 'exit');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const [message] = await Promise.race([once(child, 'message'), exit]);
  assert.equal(message, 'locked');
  assert.ok(fs.existsSync(key + '.purchase-lock'));
  await assert.rejects(b.store.savePurchase(id, record), {code: 'journal_locked'});
  assert.deepEqual(bytes(), before);
  child.send('release');
  assert.deepEqual(await exit, [0, null]);
  assert.equal(await b.store.savePurchase(id, record), 1);
  assert.deepEqual(await a.store.getPurchase(id), record);
  const ids = [randomUUID(), randomUUID()];
  const results = await Promise.allSettled([a.store.savePurchase(ids[0], record), b.store.savePurchase(ids[1], record)]);
  const loser = results.findIndex(result => result.status === 'rejected');
  assert.notEqual(loser, -1);
  assert.equal(results[loser].reason.code, 'purchase_journal_conflict');
  assert.deepEqual(results[1 - loser], {status: 'fulfilled', value: 2});
  const doc = await journal.read();
  assert.equal(doc.revision, 2);
  assert.deepEqual(doc.purchases, {[id]: record, [ids[1 - loser]]: record});
  assert.equal(await [a, b][loser].store.savePurchase(ids[loser], record), 3);
  assert.equal((await a.store.listPurchases()).length, 3);
});

test('a failed or rejected journal open rejects the seam factory before any payload is built', async t => {
  const earlier = 'This keystore already has a purchase journal this version cannot read. It was not changed. Move the journal and its marker aside and keep them, or use a new keystore.';
  const code = 'purchase_journal_unreadable';
  for (const [content, error] of [['{', {code}], ['{"version":1}', {code, message: earlier}], [null, {code: 'journal_locked'}]]) {
    const {open, key, bytes, file, journal, budget} = await fixture(t);
    await journal.open();
    if (content) fs.writeFileSync(file, content);
    else fs.writeFileSync(key + '.purchase-lock', '');
    const before = bytes();
    await intercept(t, 'renameSync', () => assert.fail('unexpected journal write'), () => assert.rejects(open(), error));
    assert.equal(fs.statSync(key + '.purchase-only').mode & 0o777, 0o600);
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
