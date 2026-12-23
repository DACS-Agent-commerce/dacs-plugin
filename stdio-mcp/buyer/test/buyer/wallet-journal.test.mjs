import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import fs, {existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {createPurchaseJournal} from '../../src/journal.mjs';

import {createKeystoreWalletActions} from '../../src/wallet.mjs';
import {writeBlocker} from '../../dist/config.js';
import {purchase} from './settlement-fixture.mjs';
import {openStoredWallet, openStore} from './store-fixture.mjs';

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
  const message = `This keystore has a purchase journal of an earlier version, which this version cannot read. Nothing was changed. Stop both servers, then move ${key}.purchases.json and ${key}.purchase-initialized aside together, with ${key}.purchase-approvals.json if it exists. Keep them, and start this server again. Leave ${key}.purchase-only in place: it stops the other server from signing with this keystore.`;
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
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import {createKeystoreWalletActions} from '${new URL('../../src/wallet.mjs', import.meta.url)}';
    const [, keystorePath, stateDir] = process.argv;
    await createKeystoreWalletActions({stateDir, admitTestnet: () => true,
      config: {network: 'testnet', writesEnabled: true, stateDir, keystorePath, dailyCapOs: 1n},
      settlementEvidence: () => process.kill(process.pid, 'SIGKILL')});
  `, key, stateDir], {encoding: 'utf8', timeout: 30_000});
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
