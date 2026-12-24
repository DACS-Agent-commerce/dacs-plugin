// The purchase store over a real journal in a temporary directory, and the forwarding store a wallet gets before its store is open.
// No key, network or client service.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {openPurchaseStore} from '../../src/purchase-store.mjs';

export const FIELDS = ['state', 'termsHash', 'reservation', 'payee', 'amountOs', 'feeCeilingOs', 'agreementAnchor', 'payment'];
export const refusal = (code, more = {}) => ({code, message: code, ...more});
/** A purchase ID in the client's form. */
export const purchaseId = tag => `pur_${String(tag).padEnd(16, '0')}`;
/** A full wallet entry, as the end of Start writes it. */
export const fullEntry = (id, changes = {}) => ({termsHash: 'a'.repeat(64), state: 'started', reservation: id, payee: '0x' + 'a'.repeat(64),
  amountOs: '1000000000', feeCeilingOs: '300000000', agreementAnchor: 'done', payment: 'approved', ...changes});

const systemClock = {now: () => Date.now()};
/** Opens the store inside the wallet lock of this one journal handle. */
export const openStore = (journal, keystorePath, clock = systemClock) => journal.withLock(owner =>
  openPurchaseStore({owner, journal, keystoreRealPath: realpathSync(keystorePath), clock}));

/** One keystore with an open journal. `open()` opens the store; `sql()` works on the file through the test's own handle. */
export async function storeWorld(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'purchase-store-'))), keystorePath = join(dir, 'ks.json'), opened = new Set();
  writeFileSync(keystorePath, '{}');
  t.after(() => { for (const store of opened) store.close(); rmSync(dir, {recursive: true, force: true}); });
  const another = () => createPurchaseJournal({keystorePath}), journal = another();
  await journal.open();
  const file = `${keystorePath}.purchases.sqlite`, journalFile = `${keystorePath}.purchases.json`;
  return {
    dir, keystorePath, file, journalFile, lockFile: `${keystorePath}.purchase-lock`, journal, another,
    async open(over = journal, clock) { const store = await openStore(over, keystorePath, clock); opened.add(store); return store; },
    sql(work) { const db = new DatabaseSync(file); try { return work(db); } finally { db.close(); } },
    rows: table => { const db = new DatabaseSync(file, {readOnly: true}); try { return db.prepare(`SELECT * FROM ${table}`).all().map(row => ({...row})); } finally { db.close(); } },
    journalBytes: () => readFileSync(journalFile), saved: () => JSON.parse(readFileSync(journalFile)),
    names: () => readdirSync(dir).filter(name => !/-(wal|shm)$/.test(name)).sort(), exists: () => existsSync(file),
  };
}

/** Another process that holds the wallet lock until `release()`. */
export async function foreignLock(t, keystorePath) {
  const source = `import {createPurchaseJournal} from ${JSON.stringify(new URL('../../src/journal.mjs', import.meta.url).href)};
    await createPurchaseJournal({keystorePath: process.argv[1]}).withLock(async () => {
      process.stdout.write('locked');
      await new Promise(resolve => process.stdin.once('data', resolve));
    });
    process.exit(0);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, keystorePath], {stdio: ['pipe', 'pipe', 'inherit']});
  t.after(() => child.kill('SIGKILL'));
  const early = once(child, 'exit').then(() => { throw Error('the process that holds the lock ended early'); });
  early.catch(() => {});
  await Promise.race([once(child.stdout, 'data'), early]);
  return {async release() { const ended = once(child, 'exit'); child.stdin.write('end'); await ended; }};
}

/** The object a wallet gets before its store is open: each call goes to the bound store, or refuses. */
export function forwardingStore() {
  let bound = null;
  const call = name => async (...args) => {
    if (!bound) throw Object.assign(new Error('purchase_store_unavailable'), {code: 'purchase_store_unavailable'});
    return bound[name](...args);
  };
  return {store: {savePurchase: call('savePurchase'), getPurchase: call('getPurchase'), listPurchases: call('listPurchases')},
    bind(store) { bound = store; }, dispose() { bound = null; }};
}

/**
 * Opens a wallet with `create({purchaseStore})`, opens its store over the wallet's own journal handle and binds it. Every full entry
 * of the journal that has no saved record yet is saved, as the end of Start does. The store closes with the test, or by `close()`.
 */
export async function openStoredWallet(t, create, keystorePath) {
  const forwarding = forwardingStore(), wallet = await create({purchaseStore: forwarding.store});
  const store = await openStore(wallet.journal, keystorePath), close = () => { forwarding.dispose(); store.close(); };
  t.after(close);
  forwarding.bind(store.savedPurchases);
  for (const [id, entry] of Object.entries((await wallet.journal.read()).entries))
    if (Object.keys(entry).length === FIELDS.length && !(await wallet.store.getPurchase(id))) await wallet.store.savePurchase(id, entry);
  return {wallet, store, forwarding, close};
}
