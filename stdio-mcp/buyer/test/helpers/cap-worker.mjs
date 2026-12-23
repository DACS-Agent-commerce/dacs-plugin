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
  const {createKeystoreWalletActions} = await import('../../src/wallet.mjs'), {createBuyer} = await import('../../src/engine.mjs');
  const {openStoredWallet} = await import('../buyer/store-fixture.mjs');
  const effects = [], unexpected = name => () => { effects.push(name); throw Error(name); };
  // The store closes when this thread ends.
  const {wallet} = await openStoredWallet({after() {}}, store => createKeystoreWalletActions({stateDir, now, ...store,
    config: {network: 'testnet', writesEnabled: true, keystorePath: key, stateDir, dailyCapOs: cap},
    admitTestnet: unexpected('admission'), loadKeystore: unexpected('key load'), openWallet: unexpected('wallet open'),
    fences: {beforeSignature: unexpected('signature'), beforeBroadcast: unexpected('broadcast')},
    settlementEvidence: () => ({isVerifiedEvidence: () => true, currentHistorySeq: () => 5}),
    readUnsentStart: () => JSON.parse(fs.readFileSync(join(stateDir, 'start-proof.json'), 'utf8'))}), key);
  Object.assign(calls, {
    effects: () => effects,
    check: (...args) => wallet.checkBudget(...args),
    /** Calls one lane method under a live owner. */
    lane: (method, request) => wallet.journal.withLock(owner => ['coverage', 'egressAllowed'].includes(method)
      ? wallet.lane[method](request) : wallet.lane[method](owner, request)),
    status: id => createBuyer({wallet}).status(id),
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
