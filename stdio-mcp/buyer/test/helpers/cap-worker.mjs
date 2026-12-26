// One writer of a shared state folder in a thread of its own, with its own copy of every module. `capWriter` starts it
// and sends it one call at a time. `hold` stops the writer right before one real rename: it waits there until
// `release()`, or ends there with `end: true` as a killed process would, leaving its locks. `contended()` resolves
// once the writer has found the state folder's lock taken. Every wait is bounded, and nothing sleeps.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads';

const PAUSED = 0, GO = 1, SEEN = 2, BOUND_MS = 10_000;
const signal = (cells, cell) => { Atomics.store(cells, cell, 1); Atomics.notify(cells, cell); };

/**
 * Starts a writer over the files of `w`. `kind` is `older` for the other server's ledger, `buyer` for a purchase
 * ledger or `wallet` for the real purchase wallet under the test activation.
 */
export async function capWriter(t, w, kind, {hold, cap = 100n * 1_000_000_000n, key = w.key} = {}) {
  const cells = new Int32Array(new SharedArrayBuffer(12)), waiting = new Map();
  const worker = new Worker(new URL(import.meta.url), {workerData: {cells, kind, hold, cap, key, stateDir: w.stateDir, time: w.time}});
  let calls = 0;
  const gone = new Promise(resolve => worker.once('exit', resolve));
  const lose = error => { for (const {reject} of waiting.values()) reject(error); waiting.clear(); };
  worker.on('error', lose);
  worker.on('exit', () => lose(Object.assign(Error('writer ended'), {code: 'writer_ended'})));
  worker.on('message', ({id, value, error}) => {
    const {resolve, reject} = waiting.get(id);
    waiting.delete(id);
    if (error) reject(Object.assign(Error(error.message), error)); else resolve(value);
  });
  const release = () => signal(cells, GO);
  t.after(async () => { release(); await worker.terminate(); });
  const reach = async cell => assert.notEqual(await Atomics.waitAsync(cells, cell, 0, BOUND_MS).value, 'timed-out');
  /** Calls the writer. The answer is settled at once, so a refusal that is read later is never unhandled. */
  const call = (name, ...args) => {
    const id = calls++, answer = new Promise((resolve, reject) => waiting.set(id, {resolve, reject}));
    answer.catch(() => {});
    worker.postMessage({id, name, args});
    return answer;
  };
  await call('ready');
  return {call, release, gone, paused: () => reach(PAUSED), contended: () => reach(SEEN)};
}

/**
 * Builds the shipped buyer adapter over one test wallet's real journal, ledger, lane and purchase store for status reads.
 * `heldStep` answers from the lane's own inventory, read once here under the journal lock, by the rule of a full reconciliation run.
 * Any port that `status` does not need calls `unexpected(name)` when touched.
 */
export async function statusBuyer({wallet, store, keystorePath, now, unexpected}) {
  const {createLocalPurchaseAccount, createPurchaseOperations} = await import('@kynesyslabs/dacs-client');
  const {createBuyerAdapter} = await import('../../src/buyer-adapter.mjs');
  const {PURCHASE_ROW_TTL_MS, PURCHASE_SERVICE_MEMBERS} = await import('../../src/purchase-store.mjs');
  const port = (prefix, names) => Object.freeze(Object.fromEntries(names.map(name => [name, unexpected(`${prefix}.${name}`)])));
  const forbidCalls = (prefix, target) => new Proxy({}, {
    get(_, prop) {
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? (...args) => { unexpected(`${prefix}.${String(prop)}`)(); return value.apply(target, args); } : value;
    },
  });
  const clock = {now: () => now().getTime()};
  const {unmatched} = await wallet.journal.withLock(owner => wallet.lane.reconcileAtOpen(owner));
  const heldStep = id => unmatched.some(row => row.purchaseId === id) ? 'unmatched-reservation' : null;
  const {address} = JSON.parse(fs.readFileSync(keystorePath, 'utf8'));
  const {secret: handoffSecret} = store.db.prepare('SELECT handoff_secret AS secret FROM stdio_store_identity').get();
  const {accountId} = createLocalPurchaseAccount({db: store.db, store: store.store, wallet: address, now: clock.now});
  const ops = createPurchaseOperations({db: store.db, store: store.store, handoffSecret, handoffTtlMs: PURCHASE_ROW_TTL_MS, now: clock.now});
  return createBuyerAdapter({
    accountId,
    service: port('service', PURCHASE_SERVICE_MEMBERS),
    protocol: port('protocol', ['supportsMode']),
    readers: Object.freeze({
      operation: id => ops.get(accountId, id),
      history: id => ops.history(id),
      operationByKey: unexpected('readers.operationByKey'),
      token: unexpected('readers.token'),
    }),
    getListing: unexpected('getListing'),
    walletFor: unexpected('walletFor'),
    guard: port('guard', ['beginStep', 'reapproval', 'paymentClockReady']),
    lane: forbidCalls('lane', wallet.lane),
    reconciliation: Object.freeze({...port('reconciliation', ['requireReconciled', 'run']), heldStep}),
    journal: forbidCalls('journal', wallet.journal),
    page: port('page', ['prepare']),
    terminal: port('terminal', ['acquire']),
    guards: port('guards', ['effectsStopped', 'effectsStoppedReason']),
    verifier: port('verifier', ['verify']),
    mode: 'keystore',
    clock,
    assertPayeeAllowed: unexpected('assertPayeeAllowed'),
    ledger: forbidCalls('ledger', wallet.ledger),
    anchorPermit: port('anchorPermit', ['withStep']),
    savedPurchases: port('savedPurchases', ['savePurchase', 'getPurchase', 'saveCharge', 'getCharge']),
    binding: Object.freeze({}),
    purchasesOf: unexpected('purchasesOf'),
    isSellerAdmitted: unexpected('isSellerAdmitted'),
  });
}

async function writer({cells, kind, hold, cap, key, stateDir, time}) {
  const lock = join(stateDir, 'spend-ledger.json.lock'), {openSync, renameSync} = fs;
  fs.openSync = (path, ...rest) => {
    try { return openSync(path, ...rest); } catch (error) {
      if (error.code === 'EEXIST' && path === lock) signal(cells, SEEN);
      throw error;
    }
  };
  let left = hold?.nth ?? 0;
  fs.renameSync = (from, to) => {
    if (to === hold?.path) {
      if (left === 0) {
        left--;
        signal(cells, PAUSED);
        if (hold.end) process.exit();
        if (Atomics.wait(cells, GO, 0, BOUND_MS) === 'timed-out') throw Error('the writer was never released');
      } else if (left < 0 && hold.endNext) process.exit();
      else left--;
    }
    return renameSync(from, to);
  };
  syncBuiltinESMExports();
  const now = () => new Date(time), calls = {ready() {}, time(value) { time = value; }};
  if (kind !== 'wallet') {
    const {SpendLedger} = await import(kind === 'older' ? '../../../dist/spend.js' : '../../dist/spend.js');
    const ledger = kind === 'older' ? new SpendLedger(stateDir, cap, now) : new SpendLedger(key + '.purchase-budget', cap, now, stateDir);
    return (name, args) => calls[name] ? calls[name](...args) : ledger[name](...args);
  }
  Object.assign(process.env, {NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1'});
  await import('./activation-hook.mjs');
  const {createKeystoreWalletActions} = await import('../../src/wallet.mjs');
  const {openStoredWallet} = await import('../buyer/store-fixture.mjs');
  const effects = [], unexpected = name => () => { effects.push(name); throw Error(name); };
  // The store closes when this thread ends.
  const {wallet, store} = await openStoredWallet({after() {}}, s => createKeystoreWalletActions({stateDir, now, ...s,
    config: {network: 'testnet', writesEnabled: true, keystorePath: key, stateDir, dailyCapOs: cap},
    admitTestnet: unexpected('admission'), loadKeystore: unexpected('key load'), openWallet: unexpected('wallet open'),
    fences: {beforeSignature: unexpected('signature'), beforeBroadcast: unexpected('broadcast')},
    settlementEvidence: () => ({isVerifiedEvidence: () => true, currentHistorySeq: () => 5}),
    readUnsentStart: () => JSON.parse(fs.readFileSync(join(stateDir, 'start-proof.json'), 'utf8'))}), key);
  let buyer;
  Object.assign(calls, {
    effects: () => effects,
    check: (...args) => wallet.checkBudget(...args),
    /** Calls one lane method under a live owner. */
    lane: (method, request) => wallet.journal.withLock(owner => ['coverage', 'egressAllowed'].includes(method)
      ? wallet.lane[method](request) : wallet.lane[method](owner, request)),
    status: async id => (buyer ??= await statusBuyer({wallet, store, keystorePath: key, now, unexpected})).status(id),
  });
  return (name, args) => calls[name](...args);
}

if (!isMainThread) {
  const answer = writer(workerData);
  parentPort.on('message', async ({id, name, args}) => {
    try { parentPort.postMessage({id, value: await (await answer)(name, args)}); } catch (error) {
      parentPort.postMessage({id, error: {message: error.message, code: error.code, step: error.step}});
    }
  });
}
