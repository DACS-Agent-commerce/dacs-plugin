import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs, {existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {registerHooks, syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate} from 'node:timers/promises';
import {isDeepStrictEqual} from 'node:util';
import {TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import * as client from '@kynesyslabs/dacs-client';
import {openDurableWalletJournal} from '@kynesyslabs/dacs-client/wallet/durable-journal';
import {nativeWalletLaneKey} from '@kynesyslabs/dacs-client/wallet/effect-history';
import {createPurchaseJournal, readWalletJournalIdentity, recordWalletJournalIdentity} from '../../src/journal.mjs';
import {createRecoveryReaders, createWalletRecords, openWalletJournal} from '../../src/wallet-journal.mjs';

import {createKeystoreWalletActions} from '../../src/wallet.mjs';
import {writeBlocker} from '../../dist/config.js';
import {purchase} from './settlement-fixture.mjs';
import {openStoredWallet, openStore} from './store-fixture.mjs';

const journalChild = fileURLToPath(new URL('./fixtures/wallet-journal-child.mjs', import.meta.url));
const terms = {price: {amount: '1'}, payee: '0x' + 'a'.repeat(64)};
const record = {status: 'agreement_anchored'};
const entry = reservation => ({
  termsHash: 'a'.repeat(64), state: 'started', reservation, payee: terms.payee,
  amountOs: '1000000000', feeCeilingOs: '300000000', agreementAnchor: 'done', payment: 'approved',
});

function setup(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'buyer-wallet-'));
  t.after(() => rmSync(stateDir, {recursive: true, force: true}));
  const key = join(stateDir, 'keystore'), link = join(stateDir, 'link');
  writeFileSync(key, JSON.stringify({address: '0x' + 'b'.repeat(64)}));
  symlinkSync(key, link);
  const calls = [];
  const unexpected = name => () => { calls.push(name); throw Error(name); };
  t.after(() => assert.deepEqual(calls, []));
  const open = (keystorePath = key, more = {}) => createKeystoreWalletActions({
    stateDir, ...more,
    config: {network: 'testnet', writesEnabled: true, stateDir, keystorePath, dailyCapOs: 3_000_000_000n},
    admitTestnet: unexpected('admit'), bindTestnet: unexpected('bind'),
    loadKeystore: unexpected('load'), openWallet: unexpected('open'),
    fences: {beforeSignature: unexpected('sign'), beforeBroadcast: unexpected('send')},
  });
  /** Opens the wallet with its store of saved purchases. */
  const openStored = async (keystorePath = key) => (await openStoredWallet(t, options => open(keystorePath, options), key)).wallet;
  const file = key + '.purchases.json';
  return {stateDir, key, link, file, open, openStored, bytes: () => readFileSync(file), journal: () => createPurchaseJournal({keystorePath: key})};
}

/** Records the name of each `node:fs` call that opens or reads `file`, under any path to it, in every module until the test ends. */
function watchReads(t, file) {
  const reads = [], target = realpathSync(file), restore = [];
  const resolve = path => { try { return realpathSync(path); } catch { return null; } };
  for (const [owner, prefix] of [[fs, ''], [fs.promises, 'promises.']])
    for (const name of ['open', 'openSync', 'readFile', 'readFileSync', 'createReadStream', 'copyFile', 'copyFileSync', 'cp', 'cpSync']) {
      const original = owner[name];
      if (typeof original !== 'function') continue;
      owner[name] = function (from, ...rest) {
        if (typeof from !== 'number' && resolve(from) === target) reads.push(prefix + name);
        return Reflect.apply(original, this, [from, ...rest]);
      };
      restore.push(() => { owner[name] = original; });
    }
  syncBuiltinESMExports();
  t.after(() => { for (const undo of restore) undo(); syncBuiltinESMExports(); });
  return reads;
}

test('a wallet restart after fencing finishes initialization and keeps a missing journal closed', async t => {
  const {key, file, open, journal} = setup(t);
  await assert.rejects(open(key + '.absent'), {code: 'ENOENT'});
  assert.equal(existsSync(file), false);
  writeFileSync(key + '.purchase-only', '');
  await open();
  assert.equal((await journal().open()).revision, 0);
  rmSync(file);
  await assert.rejects(open(), {code: 'purchase_journal_missing_reconciliation_required'});
  assert.ok(existsSync(key + '.purchase-only'));
  assert.equal(existsSync(file), false);
});

test('a stored purchase entry survives a real reopen', async t => {
  for (const issued of [null, 'payment', 'agreementAnchor']) {
    const {openStored, journal} = setup(t);
    const id = purchase('stored'), stored = purchase('other'), saved = entry(id), writer = journal();
    if (issued) saved[issued] = 'issued';
    await writer.open();
    await writer.update(doc => { doc.entries[id] = saved; doc.active = issued ? id : null; });
    const first = await openStored();
    await first.store.savePurchase(stored, record);
    const second = await openStored();
    assert.deepEqual(await second.store.getPurchase(stored), record);
    assert.deepEqual((await journal().open()).entries[id], saved);
    const check = purchaseId => second.checkBudget(terms, '300000000', 1n, purchaseId);
    const invalid = {message: 'purchase_reservation_invalid'};
    // The unissued entry is complete, so its check goes on to the daily limit, which nobody has set.
    await assert.rejects(check(id), issued ? {...invalid, field: issued} : {code: 'purchase_budget_cap_exceeded'});
    await assert.rejects(check(purchase('absent')), invalid);
    await assert.rejects(check(randomUUID()), invalid);
    await assert.rejects(check('bad-id'), invalid);
  }
});

test("a wallet's purchase save waits for another holder of the same keystore lock", async t => {
  const {key, link, openStored, journal, bytes} = setup(t);
  const id = purchase('waiting'), holder = createPurchaseJournal({keystorePath: link});
  await holder.open();
  const wallet = await openStored(link), before = bytes(), {revision} = JSON.parse(before);
  assert.ok(existsSync(key + '.purchase-only'));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const holding = holder.withLock(async () => { entered.resolve(); await release.promise; });
  let save, settled = false;
  const observe = () => { settled = true; };
  try {
    await Promise.race([entered.promise, holding]);
    save = wallet.store.savePurchase(id, record);
    save.then(observe, observe);
    await new Promise(resolve => setTimeout(resolve, 50));
    await setImmediate();
    assert.equal(settled, false);
    assert.deepEqual(bytes(), before);
    assert.equal(JSON.parse(bytes()).revision, revision);
  } finally {
    release.resolve();
    await holding;
    await save;
  }
  // The save raises the store's own revision. The journal stays as it was.
  assert.equal(await save, 1);
  const fresh = journal();
  assert.equal((await fresh.open()).revision, revision);
  assert.deepEqual(bytes(), before);
  const store = await openStore(fresh, key);
  t.after(() => store.close());
  assert.deepEqual(await store.savedPurchases.getPurchase(id), record);
});

async function refuses(wallet, error) {
  const before = wallet.bytes();
  await assert.rejects(wallet.open(), error);
  assert.deepEqual(wallet.bytes(), before);
  assert.equal(existsSync(wallet.key + '.purchase-budget'), false);
}

test('a failed or rejected journal open stops the wallet before any payload is built', async t => {
  const wallet = setup(t), id = purchase('invalid');
  const original = await wallet.journal().open();
  const withEntry = patch => ({entries: {[id]: {...entry(id), ...patch}}});
  for (const [invalid, code] of [
    [withEntry({payment: 'issued'}), 'purchase_journal_active_holder_invalid'],
    [withEntry({payment: 'unknown'}), 'purchase_journal_unreadable'],
    [withEntry({writes: {payment: {state: 'approved'}}}), 'purchase_journal_field_unknown'],
    [{purchases: {[id]: {...record, payment: 'issued'}}}, 'purchase_journal_field_unknown'],
  ]) {
    writeFileSync(wallet.file, JSON.stringify({...original, ...invalid}));
    await refuses(wallet, {code, message: code});
  }
  writeFileSync(wallet.file, JSON.stringify(original));
  writeFileSync(wallet.key + '.purchase-lock', 'held');
  await refuses(wallet, {code: 'journal_locked'});
});

test('an earlier journal refuses the wallet with a message that says what to do', async t => {
  const wallet = setup(t), original = await wallet.journal().open();
  const code = 'purchase_journal_unreadable';
  const key = realpathSync(wallet.key);
  const message = `This keystore has a purchase journal of an earlier version, which this version cannot read. Nothing was changed. Stop both servers. Check on the chain whether the last payment went out. Do not buy the same thing again until you know. Move ${key}.purchases.json and ${key}.purchase-initialized aside together. Include ${key}.purchase-approvals.json, ${key}.purchases.sqlite, ${key}.purchases.sqlite-wal, ${key}.purchases.sqlite-shm, ${key}.wallet-journal.sqlite, ${key}.wallet-journal.sqlite-wal and ${key}.wallet-journal.sqlite-shm whenever present. Keep the files together. Leave ${key}.purchase-only and ${key}.purchase-budget in place. The purchase-only marker stops the other server from signing with this keystore. Then start this server again.`;
  const id = randomUUID(), purchases = {[id]: record};
  for (const earlier of [{version: 1, purchases}, {version: 2, purchases}, {version: 2, purchases, active: id, entries: {[id]: {...entry(id), payment: 'issued'}}}, {version: 2}]) {
    writeFileSync(wallet.file, JSON.stringify({...original, ...earlier}));
    await refuses(wallet, {code, message});
  }
  for (const content of ['{"version":3,', JSON.stringify({...original, version: 4})]) {
    writeFileSync(wallet.file, content);
    await refuses(wallet, {code, message: code});
  }
  writeFileSync(wallet.file, JSON.stringify(original));
  rmSync(wallet.key + '.purchase-initialized');
  await refuses(wallet, {code, message: code});
});

test('every paid action refuses, and neither opening nor calling one loads a key or asks for a signature', async t => {
  const {key, open, bytes} = setup(t), reads = watchReads(t, key);
  const wallet = await open(), before = bytes(), left = wallet.remainingOs();
  const held = {message: 'funded_purchase_unavailable'};
  for (const action of ['start', 'purchase'])
    for (const input of [undefined, {purchaseId: purchase('refused'), intent: {}, approval: {}}])
      await assert.rejects(wallet[action](input), held);
  await assert.rejects(wallet.execute({method: 'sendTransaction'}), {message: 'purchase_only_operation_refused'});
  assert.deepEqual(Object.keys(wallet).filter(name => typeof wallet[name] === 'function').sort(),
    ['buyerClaim', 'checkBudget', 'execute', 'purchase', 'remainingOs', 'start']);
  assert.deepEqual(wallet.calls, []);
  assert.deepEqual(reads, [], 'the keystore file is never opened');
  assert.deepEqual(bytes(), before);
  assert.equal(wallet.remainingOs(), left);
  wallet.buyerClaim();
  assert.ok(reads.includes('readFileSync'), 'the watch sees the one call that reads the public address');
});

test('a stop between the journal and the fence keeps both servers from signing', async t => {
  const {stateDir, key, file, open} = setup(t), lock = key + '.purchase-lock', marker = key + '.purchase-only';
  const other = () => writeBlocker({keystorePath: key, network: 'testnet', writesEnabled: true, rpcIsKnownTestnet: true, confirmChannels: ['tty']});
  assert.equal(other(), null);
  const child = spawnSync(process.execPath, [journalChild, 'fence', key, stateDir], {encoding: 'utf8', timeout: 30_000});
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(JSON.parse(readFileSync(file)).revision, 0);
  for (let attempt = 0; attempt < 2; attempt++) {
    // Both servers name the same file and the same steps.
    const inUse = `this wallet is in use, or a server stopped while using it (${lock}). Try again when that server has finished. `
      + 'If the file stays, stop both servers, check on the chain whether the last payment went out, then remove it.';
    await assert.rejects(open(), {code: 'journal_locked', message: inUse});
    assert.equal(other(), inUse);
    assert.equal(existsSync(marker), false);
  }
  rmSync(lock);
  await open();
  assert.ok(existsSync(marker));
  assert.match(other(), /^purchase-only wallet: legacy signing is disabled/);
});

// The wallet's own record of what it sent, and its name in the purchase journal.
const coded = (code, more) => ({code, message: code, ...more});
const RECONCILE = 'purchase_wallet_journal_missing_reconciliation_required', reconcile = cause => error => {
  assert.deepEqual([error.code, error.message, error.cause?.code], [RECONCILE, RECONCILE, cause]);
  return true;
};
const invalid = field => coded('purchase_composition_invalid', {details: {field}});

/** One keystore, its purchase journal and the path of its wallet journal. `open()` does what a start does, under one wallet lock. */
async function sendWorld(t, {opened = true} = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'send-journal-'))), key = join(dir, 'keystore'), path = join(dir, 'wallet.sqlite'), handles = new Set();
  t.after(() => { for (const handle of handles) handle.close(); rmSync(dir, {recursive: true, force: true}); });
  writeFileSync(key, '{}');
  const another = more => createPurchaseJournal({keystorePath: key, ...more}), journal = another(), file = key + '.purchases.json';
  if (opened) await journal.open();
  return {
    dir, key, path, file, journal, another, lock: key + '.purchase-lock', saved: () => JSON.parse(readFileSync(file)),
    async open(more = {}, over = journal) {
      const handle = await over.withLock(async owner => {
        const {id} = readWalletJournalIdentity(over, owner);
        return openWalletJournal({path, journalIdentity: id, recordIdentity: made => recordWalletJournalIdentity(over, owner, made), ...more});
      });
      handles.add(handle);
      return handle;
    },
    /** SQLite removes these two files when the last handle closes. */
    isClosed: () => !existsSync(path + '-wal') && !existsSync(path + '-shm'),
  };
}
/** A start in its own process that dies directly before or after the name is saved. The wallet lock it held stays behind. */
function dieAtCommit({key, path}, when) {
  const child = spawnSync(process.execPath, [journalChild, 'identity', key, path, when], {encoding: 'utf8', timeout: 30_000});
  assert.equal(child.signal, 'SIGKILL', child.stderr);
}

test('the durable wallet journal is created only when no identity is recorded and no file exists, and a missing or different file refuses reconciliation', async t => {
  const w = await sendWorld(t), made = await w.open();
  assert.deepEqual([made.path, w.saved().walletJournalId, w.saved().revision], [w.path, made.journalId, 1]);
  made.close();
  const again = await w.open({recordIdentity: () => assert.fail('a known journal is not recorded again')});
  assert.deepEqual([again.journalId, w.saved().revision], [made.journalId, 1]);
  again.close();

  // Its file is gone, or another journal is in its place.
  const bytes = readFileSync(w.file), kept = readFileSync(w.path);
  rmSync(w.path);
  await assert.rejects(w.open(), reconcile('journal-absent'));
  assert.equal(existsSync(w.path), false, 'nothing is created over a recorded name');
  openDurableWalletJournal({path: w.path, mode: 'create'}).close();
  const other = readFileSync(w.path);
  await assert.rejects(w.open(), reconcile('journal-integrity'));
  assert.deepEqual([readFileSync(w.path), readFileSync(w.file)], [other, bytes]);
  writeFileSync(w.path, kept);
  (await w.open()).close();

  const orphan = await sendWorld(t);
  openDurableWalletJournal({path: orphan.path, mode: 'create'}).close();
  const found = readFileSync(orphan.path);
  await assert.rejects(orphan.open(), reconcile(undefined));
  assert.deepEqual([readFileSync(orphan.path), 'walletJournalId' in orphan.saved(), orphan.saved().revision], [found, false, 0]);

  // Without an open purchase journal there is no owner to record a name for.
  const fresh = await sendWorld(t, {opened: false});
  await assert.rejects(fresh.open(), invalid('owner'));
  assert.deepEqual(readdirSync(fresh.dir), ['keystore']);
});

test('a start that stops around the identity commit leaves a file that is refused before it and opened after it', async t => {
  for (const when of ['before', 'after']) {
    const w = await sendWorld(t);
    dieAtCommit(w, when);
    await assert.rejects(w.another().open(), {code: 'journal_locked'}, 'the lock of the stopped start stays');
    rmSync(w.lock);
    const restarted = w.another(), before = readFileSync(w.file);
    await restarted.open();
    if (when === 'before') {
      for (let start = 0; start < 2; start++) await assert.rejects(w.open({}, restarted), reconcile(undefined));
      assert.equal('walletJournalId' in w.saved(), false);
    } else assert.equal((await w.open({}, restarted)).journalId, w.saved().walletJournalId);
    assert.ok(existsSync(w.path));
    assert.deepEqual(readFileSync(w.file), before);
  }
});

test('a wallet journal whose identity commit fails, conflicts or is uncertain is closed, kept and not handed out', async t => {
  const failed = Object.assign(Error('disk'), {code: 'EIO'}), other = 'c'.repeat(32);
  const cases = {
    'another answer': {recordIdentity: async () => other}, 'no answer': {recordIdentity: async () => {}},
    'a failed write': {recordIdentity: async () => { throw failed; }, cause: 'EIO'},
    'a write that throws at once': {recordIdentity: () => { throw failed; }, cause: 'EIO'},
  };
  for (const [name, {recordIdentity, cause}] of Object.entries(cases)) {
    const w = await sendWorld(t), before = readFileSync(w.file);
    await assert.rejects(w.open({recordIdentity}), reconcile(cause), name);
    assert.deepEqual([existsSync(w.path), w.isClosed(), readFileSync(w.file)], [true, true, before], name);
    await assert.rejects(w.open(), reconcile(undefined), name);
  }

  // The same through the purchase journal itself. An earlier save in the same lock makes the revision old, and another name is there already.
  const stale = await sendWorld(t), taken = await sendWorld(t);
  await assert.rejects(stale.journal.withLock(async owner => {
    const save = stale.journal.updateUnderOwner(owner, document => { document.reservations = []; });
    try {
      return await openWalletJournal({path: stale.path, recordIdentity: id => recordWalletJournalIdentity(stale.journal, owner, id)});
    } finally { await save; }
  }), reconcile('purchase_journal_conflict'));
  assert.deepEqual([stale.saved().revision, 'walletJournalId' in stale.saved(), stale.isClosed()], [1, false, true]);
  await taken.journal.withLock(owner => recordWalletJournalIdentity(taken.journal, owner, other));
  await assert.rejects(taken.open({journalIdentity: undefined}), reconcile(undefined));
  assert.deepEqual([taken.saved().walletJournalId, taken.saved().revision, taken.isClosed()], [other, 1, true]);

  // The new bytes are in place, but their directory was not synced. This start refuses, and the next one reads what is really there.
  const w = await sendWorld(t);
  let armed = false;
  const unsynced = {...fs, renameSync(...args) { fs.renameSync(...args); armed = true; }, fsyncSync(fd) { if (armed) { armed = false; throw failed; } fs.fsyncSync(fd); }};
  const journal = w.another({fsImpl: unsynced});
  await journal.open();
  await assert.rejects(w.open({}, journal), reconcile('purchase_journal_commit_uncertain'));
  assert.equal(w.isClosed(), true);
  const later = w.another();
  await later.open();
  assert.equal((await w.open({}, later)).journalId, w.saved().walletJournalId);
});

/** Runs `act` right after the `at`-th look at `path` by any module. The first look is ours, the second the client's own. */
function afterLook(t, path, at, act) {
  const original = {existsSync: fs.existsSync, lstatSync: fs.lstatSync}, undo = () => { Object.assign(fs, original); syncBuiltinESMExports(); };
  let looks = 0;
  for (const [name, look] of Object.entries(original)) fs[name] = (from, ...rest) => {
    const answer = look(from, ...rest);
    if (from === path && ++looks === at) { undo(); act(); }
    return answer;
  };
  syncBuiltinESMExports();
  t.after(undo);
}

test('a wallet journal is not created on a link to nothing or beside a second creator, and nothing of theirs changes', async t => {
  for (const folder of ['', 'absent/']) {
    const w = await sendWorld(t), target = join(w.dir, folder + 'elsewhere.sqlite');
    symlinkSync(target, w.path);
    await assert.rejects(w.open(), reconcile(undefined));
    assert.deepEqual([existsSync(target), 'walletJournalId' in w.saved(), w.saved().revision], [false, false, 0]);
  }
  const create = path => openDurableWalletJournal({path, mode: 'create'}).close();
  /** Another creator that has the new file open and has not committed yet. */
  const write = path => { const db = new DatabaseSync(path); t.after(() => { if (db.isOpen) db.close(); }); db.exec('BEGIN EXCLUSIVE'); return db; };
  for (const [name, at, act, cause] of [['before the client looks', 1, create, 'journal-exists'], ['after the client looked', 2, create, 'journal-exists'],
    ['while it is writing', 2, write, 'journal-busy'], ['with other bytes', 2, path => writeFileSync(path, 'x'.repeat(4096)), 'journal-integrity']]) {
    const w = await sendWorld(t);
    let bytes, db;
    afterLook(t, w.path, at, () => { db = act(w.path); bytes = readFileSync(w.path); });
    await assert.rejects(w.open({busyTimeoutMs: 0}), reconcile(cause), name);
    assert.deepEqual([readFileSync(w.path), 'walletJournalId' in w.saved(), w.saved().revision], [bytes, false, 0], name);
    db?.close();
  }
});

test('a wallet journal that fails to close still answers why it was not handed out', async t => {
  const w = await sendWorld(t), before = readFileSync(w.file), {close} = DatabaseSync.prototype, unclosed = [];
  t.after(() => { DatabaseSync.prototype.close = close; });
  await assert.rejects(w.open({async recordIdentity() {
    DatabaseSync.prototype.close = function () { unclosed.push(this); throw Error('close'); };
    throw Object.assign(Error('disk'), {code: 'EIO'});
  }}), reconcile('EIO'));
  DatabaseSync.prototype.close = close;
  assert.equal(unclosed.length, 1, 'the close was tried and failed');
  unclosed[0].close();
  assert.deepEqual([existsSync(w.path), readFileSync(w.file)], [true, before]);
});

test('the wallet journal gets its options unchanged, keeps the limits of the client without any and keeps its own refusals', async t => {
  const w = await sendWorld(t), limits = ({maxRecords, maxValueBytes, maxTotalBytes}) => [maxRecords, maxValueBytes, maxTotalBytes], usage = handle => limits(handle.usage(() => null));
  const plain = await w.open();
  assert.deepEqual(usage(plain), [4096, 256 * 1024, 32 * 1024 * 1024]);
  plain.close();
  const options = {maxRecords: 2, maxValueBytes: 64, maxTotalBytes: 128, maxKeyBytes: 16, lockTimeoutMs: 0};
  // The caller cannot choose how the file is opened.
  const small = await w.open({...options, mode: 'create', expectedJournalId: 'd'.repeat(32)});
  assert.deepEqual(usage(small), limits(options));
  await assert.rejects(small.put('k'.repeat(17), 1), {code: 'journal-invalid'});
  small.close();
  const first = await sendWorld(t), created = await first.open({mode: 'open', expectedJournalId: 'd'.repeat(32)});
  assert.equal(first.saved().walletJournalId, created.journalId, 'nor how it is created');
  created.close();
  await assert.rejects(w.open({maxRecords: 0}), {code: 'journal-invalid'});
  const fresh = await sendWorld(t);
  await assert.rejects(fresh.open({maxRecords: 0}), {code: 'journal-invalid'});
  assert.equal(existsSync(fresh.path), false);
  const id = 'a'.repeat(32), recordIdentity = () => assert.fail('recorded');
  for (const [input, field] of [[undefined, 'path'], [{path: 'wallet.sqlite', recordIdentity}, 'path'], [{path: fresh.path}, 'recordIdentity'],
    [{path: fresh.path, journalIdentity: null, recordIdentity}, 'journalIdentity'], [{path: fresh.path, journalIdentity: id.toUpperCase(), recordIdentity}, 'journalIdentity']])
    await assert.rejects(openWalletJournal(input), invalid(field));
  assert.equal(existsSync(fresh.path), false);
});

test('a wallet journal identity is read and recorded once, by the live owner inside its lock only', async t => {
  const {journal, saved, file} = await sendWorld(t), id = 'a'.repeat(32), before = readFileSync(file);
  const use = [owner => readWalletJournalIdentity(journal, owner), owner => recordWalletJournalIdentity(journal, owner, id)];
  let expired;
  await journal.withLock(async owner => {
    expired = owner;
    assert.deepEqual(readWalletJournalIdentity(journal, owner), {id: undefined, revision: 0});
    for (const call of use) for (const wrong of [undefined, null, {}]) await assert.rejects(async () => call(wrong), invalid('owner'));
    for (const wrong of [undefined, null, 7, '', 'a'.repeat(31), 'A'.repeat(32), id + '\n']) await assert.rejects(recordWalletJournalIdentity(journal, owner, wrong), invalid('id'));
  });
  for (const call of use) {
    await assert.rejects(async () => call(expired), invalid('owner'));
    await assert.rejects(async () => call(undefined), invalid('owner'));
  }
  // A live owner that left its callback is not enough.
  let leaked;
  const entered = Promise.withResolvers(), end = Promise.withResolvers(), held = journal.withLock(async owner => { leaked = owner; entered.resolve(); await end.promise; });
  await entered.promise;
  for (const call of use) await assert.rejects(async () => call(leaked), invalid('owner'));
  end.resolve();
  await held;
  assert.deepEqual(readFileSync(file), before);

  await journal.withLock(async owner => {
    assert.equal(await recordWalletJournalIdentity(journal, owner, id), id);
    assert.deepEqual(readWalletJournalIdentity(journal, owner), {id, revision: 1});
    assert.equal(journal.liveView().walletJournalId, id);
    const bytes = readFileSync(file);
    assert.equal(await recordWalletJournalIdentity(journal, owner, id), id);
    await assert.rejects(recordWalletJournalIdentity(journal, owner, 'b'.repeat(32)), reconcile(undefined));
    assert.deepEqual(readFileSync(file), bytes);
  });
  assert.deepEqual([saved().walletJournalId, saved().revision], [id, 1]);
});

test('a purchase journal without a wallet journal identity is read as before, and only a well-formed identity is added to it', async t => {
  const w = await sendWorld(t), id = purchase('before'), {version, revision} = w.saved();
  // As it was written before this member existed.
  const older = JSON.stringify({version, revision: revision + 6, active: null, entries: {[id]: entry(id)}, store: {identity: 'e'.repeat(32)}, reservations: []});
  writeFileSync(w.file, older);
  const reader = w.another();
  assert.deepEqual(await reader.open(), JSON.parse(older));
  await reader.withLock(owner => {
    assert.deepEqual(Object.keys(reader.liveView()), ['revision', 'store', 'entries', 'reservations', 'moves', 'settlementIntents', 'resolutionAudit']);
    assert.deepEqual(readWalletJournalIdentity(reader, owner), {id: undefined, revision: 6});
  });
  assert.equal(readFileSync(w.file, 'utf8'), older, 'reading changes nothing');
  assert.deepEqual(await reader.update(document => { document.moves = []; }), {...JSON.parse(older), revision: 7, moves: []});

  const current = w.saved();
  for (const wrong of ['f'.repeat(31), 'F'.repeat(32), '', null, 7]) {
    await assert.rejects(reader.update(document => { document.walletJournalId = wrong; }), {code: 'purchase_journal_write_refused'}, String(wrong));
    writeFileSync(w.file, JSON.stringify({...current, walletJournalId: wrong}));
    await assert.rejects(w.another().open(), {code: 'purchase_journal_unreadable'}, String(wrong));
    writeFileSync(w.file, JSON.stringify(current));
  }
  // The new member makes no other version readable.
  for (const other of [1, 2, 4]) {
    writeFileSync(w.file, JSON.stringify({...current, version: other, walletJournalId: 'f'.repeat(32)}));
    await assert.rejects(w.another().open(), {code: 'purchase_journal_unreadable'}, `version ${other}`);
  }
});

const ADDRESS = '0x' + 'b'.repeat(64), {network, chainIdentity} = TP1_APPROVED_IDENTITY_RECORD, LANE = nativeWalletLaneKey({network, chainIdentity}, ADDRESS);
/** Appends one row of a paid write to the checked history of a lane, in the client's own form, and answers it. */
async function appendRow(journal, operationId, {lane = LANE, state = 'signed', artifactHash = 'd'.repeat(64)} = {}) {
  const record = {lane, artifactHash, passId: 'p1', state, operationId, kind: 'native', paidWrite: true};
  const key = `eb/${encodeURIComponent(lane)}/${artifactHash}/p1/${state}`;
  await journal.withOwnedOrAcquiredLane(lane, () => journal.appendUnderLock(lane, key, record));
  return record;
}
/** Recovery readers over a journal of this file, for one saved purchase. No service call is made with them. */
const readersOver = (durableJournal, operationId) => createRecoveryReaders({readers: {operation: () => ({id: operationId}), history: () => []}, durableJournal,
  walletIdentity: {network, chainIdentity, address: ADDRESS}, service: {}, accountId: 'local:' + ADDRESS, closeSignal: new AbortController().signal});
const recordsOf = (durableJournal, id) => readersOver(durableJournal, id).withEffectHistory(id, 'payment', ({records}) => records);

test('a newly committed wallet journal reopens once with its checked paid history intact', async t => {
  const w = await sendWorld(t), id = purchase('paid'), first = await w.open(), rows = [await appendRow(first, id), await appendRow(first, id, {state: 'dispatch-started'})];
  first.close();
  const bytes = readFileSync(w.file), restarted = w.another();
  assert.equal((await restarted.open()).walletJournalId, first.journalId);
  const second = await w.open({}, restarted);
  assert.equal(second.journalId, first.journalId);
  assert.deepEqual(await recordsOf(second, id), rows);
  assert.deepEqual((await second.entries()).map(([, record]) => record), rows, 'opening adds no row');
  await restarted.withLock(owner => recordWalletJournalIdentity(restarted, owner, first.journalId));
  assert.deepEqual(readFileSync(w.file), bytes, 'the same name is not written again');
});

test('the largest journal records reopen whole and an extra byte leaves them unchanged', async t => {
  const record = (name, length) => ({purchaseId: 'pur_ABCDEFGHIJKLMNOP', data: name.padStart(length, 'x')}), sizeOf = value => Buffer.byteLength(JSON.stringify(value));
  assert.equal(sizeOf(record('', 0)), 47);
  // This test is about the limits and the bytes that are read back, so its thousands of writes do not wait for the disk.
  const {exec} = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'exec', function unhurried(sql) { if (sql === 'BEGIN IMMEDIATE') exec.call(this, 'PRAGMA synchronous = OFF'); return exec.call(this, sql); });
  await t.test('256 KiB in each of 128 records, for the wallet and for its history', async t => {
    const w = await sendWorld(t), first = await w.open(), rows = new Map(['native/', 'eb/'].flatMap(space => Array.from({length: 128}, (_, i) => [`${space}${i}/`.padEnd(512, 'k'), record(`the end of ${space}${i}`, 262_097)])));
    assert.ok([...rows].every(([key, value]) => Buffer.byteLength(key) === 512 && sizeOf(value) === 262_144));
    // In a journal with room for it, only its own length refuses a value.
    await assert.rejects(first.put('native/longer', record('longer', 262_098)), {code: 'journal-capacity'});
    assert.deepEqual(await first.entries(), []);
    for (const [key, value] of rows) await first.put(key, value);
    first.close();
    /** Every record as it was written, read one by one and together. A difference is too long to print. */
    async function isWhole(when) {
      const restarted = w.another();
      await restarted.open();
      const handle = await w.open({recordIdentity: () => assert.fail('a known journal is not recorded again')}, restarted);
      assert.equal(handle.journalId, first.journalId);
      for (const [key, value] of rows) assert.ok(isDeepStrictEqual(await handle.get(key), value), `${when}: ${key.slice(0, 12)}`);
      assert.ok(isDeepStrictEqual(await handle.entries(), [...rows]), `${when}: all records`);
      return handle;
    }
    const second = await isWhole('after a restart'), [key] = rows.keys();
    for (const [name, code, more, value] of [
      ['a key of 513 bytes', 'journal-invalid', key + 'k', {}],
      ['a value of 262,145 bytes', 'journal-capacity', key, record('longer', 262_098)],
      ['one more record of the wallet', 'journal-capacity', 'native/more', {}],
      ['one more record of the history', 'journal-capacity', 'eb/more', {}],
    ]) await assert.rejects(second.put(more, value), {code}, name);
    second.close();
    (await isWhole('after the refusals')).close();
  });
  await t.test('4,096 small records', async t => {
    const w = await sendWorld(t), journal = await w.open();
    for (let i = 0; i < 4096; i++) await journal.put(`native/${i}`, {i});
    await assert.rejects(journal.put('native/4096', {i: 4096}), {code: 'journal-capacity'});
    assert.deepEqual(await journal.entries(), Array.from({length: 4096}, (_, i) => [`native/${i}`, {i}]));
  });
});

/** A process that dies while it holds the lane. Its lock row stays, and `isProvable: false` also removes its lease file. */
function dieInLane({dir, path}, journalId, isProvable) {
  const holders = join(dir, 'holders'), before = new Set(readdirSync(holders));
  const child = spawnSync(process.execPath, [journalChild, 'lane', path, journalId, LANE], {encoding: 'utf8', timeout: 30_000});
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  if (!isProvable) for (const name of readdirSync(holders)) if (!before.has(name)) rmSync(join(holders, name));
}

test("an abandoned lock row is listed and released only through the journal's own release call", async t => {
  const id = purchase('held');
  for (const isProvable of [false, true]) {
    const w = await sendWorld(t), first = await w.open(), row = await appendRow(first, id);
    first.close();
    dieInLane(w, first.journalId, isProvable);
    const journal = await w.open({lockTimeoutMs: 100}), entries = await journal.entries(), [lock, ...more] = journal.inspectLocks();
    assert.deepEqual([lock.key, lock.holder, more], [LANE, isProvable ? 'exited' : 'lease-unproven', []]);
    if (!isProvable) {
      for (let read = 0; read < 2; read++)
        await assert.rejects(readersOver(journal, id).withEffectHistory(id, 'payment', () => assert.fail('the lane was busy')), {code: 'eb_history_unavailable'});
      assert.deepEqual([journal.inspectLocks(), await journal.entries()], [[lock], entries]);
      assert.deepEqual(journal.releaseAbandonedLock(lock), {released: true, recordsChanged: 0});
    }
    assert.deepEqual(await recordsOf(journal, id), [row], isProvable ? 'a proven exit frees the lane' : 'released by hand');
    assert.deepEqual([journal.inspectLocks(), await journal.entries()], [[], entries]);
  }
});

// Load a fresh client fixture for each set of exports.
async function readersWith(t, members) {
  const fixture = !members.withCheckedOperationHistory ? 'journal-passive-only'
    : !members.verifyDealPassive ? 'journal-history-only' : 'journal-client';
  const url = new URL(`./fixtures/${fixture}.mjs?${randomUUID()}`, import.meta.url).href;
  const hook = registerHooks({resolve(specifier, context, next) {
    const [, url] = context.parentURL?.split('?client=') ?? [];
    return url && specifier === '@kynesyslabs/dacs-client' ? {url: decodeURIComponent(url), shortCircuit: true} : next(specifier, context);
  }});
  t.after(() => hook.deregister());
  globalThis.recordedClient = members;
  try {
    return await import(`../../src/wallet-journal.mjs?client=${encodeURIComponent(url)}`);
  } finally {
    delete globalThis.recordedClient;
  }
}

test('the history port and the passive verification port call the installed SDK with the exact service, account and operation', async t => {
  const {createWorld, prepare} = await import('./purchase-world.mjs'), world = await (await createWorld(t)).open(), {service, accountId, walletJournal} = world;
  const {id} = await prepare(world, 'one'), other = await prepare(world, 'two'), address = world.wallet.address, lane = nativeWalletLaneKey({network, chainIdentity}, address);
  const rows = [await appendRow(walletJournal, id, {lane}), await appendRow(walletJournal, id, {lane, state: 'dispatch-started'})];
  await appendRow(walletJournal, other.id, {lane, artifactHash: 'e'.repeat(64)});

  // The installed functions, with a note of what they were given.
  const calls = [], closing = new AbortController(), port = name => (...args) => { calls.push([name, ...args]); return client[name](...args); };
  const recorded = await readersWith(t, {withCheckedOperationHistory: port('withCheckedOperationHistory'), verifyDealPassive: port('verifyDealPassive')});
  // The journal's own name of the purchase differs from the client's, so a mixed-up ID shows.
  const saved = {operation: name => name === 'mine' ? world.readers.operation(id) : null, history: name => name === 'mine' ? world.readers.history(id) : []};
  const inputs = {readers: saved, durableJournal: walletJournal, walletIdentity: {network, chainIdentity, address}, service, accountId, closeSignal: closing.signal};
  const readers = recorded.createRecoveryReaders(inputs);
  assert.deepEqual([readers.operation('mine'), readers.operation('yours')], [world.readers.operation(id), null]);
  assert.deepEqual(readers.history('mine'), world.readers.history(id));

  const work = history => { assert.deepEqual([Object.keys(history), history.records], [['records', 'laneOwner', 'readChecked', 'readTakenAgreement'], rows]); return history; };
  const history = await readers.withEffectHistory('mine', 'payment', work);
  assert.ok(Object.isFrozen(history), "the client's own object");
  assert.deepEqual(calls.splice(0), [['withCheckedOperationHistory', {journal: walletJournal, lane, operationId: id}, work]]);
  const failure = Error('work');
  await assert.rejects(readers.withEffectHistory('mine', 'payment', () => { throw failure; }), error => error === failure);
  calls.length = 0;

  const direct = request => client.verifyDealPassive({service, accountId, operationId: id, ...request});
  for (const stage of ['anchor', 'payment']) {
    assert.deepEqual(await readers.passiveVerification('mine', stage), await direct({stage}), stage);
    const [[name, request], ...more] = calls.splice(0);
    const keys = ['accountId', 'operationId', 'service', 'signal', 'stage'];
    if (stage === 'anchor') {
      keys.push('timeoutMs');
      assert.equal(request.timeoutMs, 60_000);
    }
    assert.deepEqual([name, Object.keys(request).sort(), more], ['verifyDealPassive', keys, []]);
    assert.ok(request.service === service && request.signal === closing.signal);
    assert.deepEqual([request.accountId, request.operationId, request.stage], [accountId, id, stage]);
  }
  const outcome = promise => promise.then(value => value, ({code, message}) => ({code, message}));
  closing.abort();
  assert.deepEqual(await outcome(readers.passiveVerification('mine', 'payment')), await outcome(direct({stage: 'payment', signal: closing.signal})));
  calls.length = 0;

  // A purchase that is not saved, or not in the client's form, reaches neither port.
  for (const answer of [null, undefined, {}, {id: ''}, {id: 7}, Promise.resolve({id})]) {
    const unknown = recorded.createRecoveryReaders({...inputs, readers: {...saved, operation: () => answer}});
    await assert.rejects(unknown.passiveVerification('mine', 'payment'), invalid('operation'));
    await assert.rejects(unknown.withEffectHistory('mine', 'payment', () => assert.fail('work')), invalid('operation'));
  }
  assert.deepEqual(calls, []);
  // Another object with the same members is not the client's service, and its own verifyDeal is not asked instead.
  const lookalike = {...service, verifyDeal: () => assert.fail('verifyDeal'), verifyDealPassive: () => ({status: 'verified', stage: 'payment', operationId: id})};
  await assert.rejects(createRecoveryReaders({...inputs, service: lookalike}).passiveVerification('mine', 'payment'), {message: 'passive_service_invalid'});
});

test('the reader of a wallet answers the records of all its passes and purchases, and none of another lane', async t => {
  const w = await sendWorld(t), journal = await w.open(), walletIdentity = {network, chainIdentity, address: ADDRESS}, records = createWalletRecords({durableJournal: journal, walletIdentity});
  assert.deepEqual(await records(), []);
  const rows = [await appendRow(journal, purchase('one')), await appendRow(journal, 'a-pass-of-its-own', {artifactHash: 'e'.repeat(64)})];
  await appendRow(journal, purchase('one'), {lane: nativeWalletLaneKey({network, chainIdentity}, '0x' + 'c'.repeat(64))});
  assert.deepEqual(await records(), rows);
  journal.close();
  await assert.rejects(records());
});

test('recovery readers need every input and both functions of the installed client', async t => {
  const w = await sendWorld(t), walletIdentity = {network, chainIdentity, address: ADDRESS}, readers = {operation: () => null, history: () => []};
  const inputs = {readers, durableJournal: await w.open(), walletIdentity, service: {}, accountId: 'local:' + ADDRESS, closeSignal: new AbortController().signal};
  assert.deepEqual(Object.keys(createRecoveryReaders(inputs)), ['operation', 'history', 'withEffectHistory', 'passiveVerification']);
  const wrong = {readers: [undefined, {}, {history: readers.history}, {operation: readers.operation}], durableJournal: [undefined, null, 'journal'],
    walletIdentity: [undefined, {...walletIdentity, network: ''}, {...walletIdentity, chainIdentity: undefined}, {...walletIdentity, address: 7}],
    service: [undefined, null, 'service'], accountId: [undefined, '', 7], closeSignal: [undefined, {}, {aborted: false}]};
  for (const [field, values] of Object.entries(wrong)) for (const value of values) assert.throws(() => createRecoveryReaders({...inputs, [field]: value}), invalid(field), field);
  assert.throws(() => createRecoveryReaders(), invalid('readers'));

  const good = {withCheckedOperationHistory: () => {}, verifyDealPassive: () => {}};
  for (const name of Object.keys(good)) for (const [kind, members] of Object.entries({missing: {...good, [name]: undefined}, malformed: {...good, [name]: 'yes'}})) {
    const made = await readersWith(t, members);
    assert.throws(() => made.createRecoveryReaders(inputs), invalid(name), `${kind} ${name}`);
  }
  assert.ok((await readersWith(t, good)).createRecoveryReaders(inputs));
});

test('many slow order reads share the round deadline and the client receives its maximum time', async t => {
  const {createPaymentReads, endsWithPaymentRead} = await import('../../src/runtime.mjs');
  const {setTimeout: wait} = await import('node:timers/promises');
  const close = new AbortController(), owner = {}, operationId = 'purchase';
  let calls = 0;
  const node = endsWithPaymentRead(async (_, {signal}) => { await wait(200, undefined, {signal}); calls++; });
  const recorded = await readersWith(t, {withCheckedOperationHistory: client.withCheckedOperationHistory,
    async verifyDealPassive({timeoutMs = 8_000}) {
      const signal = AbortSignal.timeout(timeoutMs);
      for (let i = 0; i < 43; i++) await node(null, {signal});
      return 'verified';
    }});
  const readers = recorded.createRecoveryReaders({readers: {operation: () => ({id: operationId}), history: () => []},
    durableJournal: {}, walletIdentity: {network, chainIdentity, address: ADDRESS}, service: {}, accountId: 'buyer', closeSignal: close.signal});
  const ask = limit => {
    const round = createPaymentReads(close.signal, limit);
    round.startRound(owner);
    return round.read(() => readers.passiveVerification(operationId, 'anchor'), owner);
  };
  await assert.rejects(ask(50), {name: 'AbortError'});
  assert.equal(calls, 0);
  assert.equal(await ask(), 'verified');
  assert.equal(calls, 43);
});
