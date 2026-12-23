// Two tabs of one page ask for the same operation. A tab that did not start signing does not say what the other one's
// record means: while the other one may still send, its answer is unknown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { transactionWallet } from '../helpers/tp1-transaction-wallet.mjs';
import { memoryAnchorJournal } from '../helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { FENCE_TIMEOUT_MS } from '../../public/portal/embedded-wallet/wallet-fence.mjs';

const KINDS = ['pay', 'create'];
const kindsOf = (w) => w.rows().map(({ kind }) => kind);
const extras = (w) => w.posts.map(({ extra }) => extra);
const createHold = () => ({ reached: Promise.withResolvers(), go: Promise.withResolvers() });
// Holds the relay's answer to each phase until it is let go.
function holdPhases(w, ...names) {
  const held = Object.fromEntries(names.map((name) => [name, createHold()]));
  w.phase = async (phase) => { held[phase]?.reached.resolve(); await held[phase]?.go.promise; };
  return held;
}
// Sends from another tab and returns once that tab waits for the wallet the first one holds.
async function sendBehind(w, other) {
  const requests = w.locks.requests, answer = w.send(w.effect, other);
  for (let i = 0; i < 1000 && w.locks.requests === requests; i += 1) await turn();
  assert.equal(w.locks.requests, requests + 1);
  return { answer };
}
// Another tab over the same saved records. Its database connections are its own, so that only one of the two can fail, and
// so is its journal: a CREATE holds the journal's lock throughout, and here only the wallet's lock stands between the tabs.
async function separateTab(w) {
  const { indexedDB, journal } = w, own = indexedDB.restart();
  Object.assign(w, { indexedDB: own, journal: memoryAnchorJournal() });
  const session = await w.tab();
  Object.assign(w, { indexedDB, journal });
  return { session, indexedDB: own };
}
function checkUnknown(answer, cause, hash) {
  assert.deepEqual([answer.success, answer.data.state, answer.error.code, answer.error.cause, answer.data.hash],
    [false, 'unknown', 'outcome_unknown', cause, hash], answer.error.message);
}
function checkSent(w, answer) {
  assert.equal(answer.success, true, JSON.stringify(answer));
  assert.deepEqual(extras(w), ['confirmTx', 'broadcastTx']);
}

test('pay: a second tab that gives up waiting while the first one signs answers unknown, and the first one sends', async (t) => {
  const w = await transactionWallet(t, 'pay'), other = await w.tab();
  const { bind, signature } = holdPhases(w, 'bind', 'signature');
  const first = w.send();
  await bind.reached.promise;
  const requests = w.locks.requests, second = w.send(w.effect, other);
  for (let i = 0; i < 1000 && w.locks.requests === requests; i += 1) await turn();
  assert.equal(w.locks.requests, requests + 1);
  // The second tab's wait runs out while the first one, itself within its limits, waits for its lease.
  w.clock.advance(FENCE_TIMEOUT_MS - 3000);
  bind.go.resolve();
  await signature.reached.promise;
  assert.deepEqual(kindsOf(w), ['signing-started']);
  w.clock.advance(3000);
  const answer = await second;
  signature.go.resolve();
  const sent = await first;
  assert.equal(sent.success, true, JSON.stringify(sent));
  assert.deepEqual(extras(w), ['confirmTx', 'broadcastTx']);
  assert.deepEqual([answer.success, answer.data.state, answer.error.code, answer.error.cause], [false, 'unknown', 'outcome_unknown', 'tp1_fence_timeout'], answer.error.message);
});

test('create: a second tab that asks while the first one signs is answered after it, and unknown', async (t) => {
  const w = await transactionWallet(t, 'create'), other = await w.tab();
  const { signature } = holdPhases(w, 'signature');
  const first = w.send();
  await signature.reached.promise;
  let answered = false;
  const second = w.send(w.effect, other).finally(() => { answered = true; });
  for (let i = 0; i < 100; i += 1) await turn();
  assert.equal(answered, false);
  signature.go.resolve();
  assert.equal((await first).success, true);
  const answer = await second;
  assert.deepEqual([extras(w), answer.success, answer.data.state, answer.error.code], [['confirmTx', 'broadcastTx'], false, 'unknown', 'outcome_unknown'], answer.error.message);
});

for (const kind of KINDS) {
  test(`${kind}: a second tab that is refused while the first one's signed transaction waits for its confirmation answers unknown`, async (t) => {
    const w = await transactionWallet(t, kind), beforeConfirm = createHold(), { fetch } = globalThis;
    // The second tab is connected already, so it reaches its approval page while the first one holds the wallet.
    const refuseConsent = () => { throw Object.assign(new Error('not approved'), { code: 'user_rejected' }); };
    w.onConsent = refuseConsent;
    assert.equal((await w.send()).error.code, 'user_rejected');
    w.onConsent = undefined;
    // Holds the first tab's own stop reads once its signed record is saved.
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (url === '/portal/api/stop-state' && kindsOf(w).at(-1) === 'signed') { beforeConfirm.reached.resolve(); await beforeConfirm.go.promise; }
      return fetch(url, init);
    });
    const { session } = await separateTab(w), first = w.send(w.effect, session);
    await beforeConfirm.reached.promise;
    assert.deepEqual([kindsOf(w), extras(w)], [['signing-started', 'signed'], []]);
    w.onConsent = refuseConsent;
    const answer = await w.send();
    beforeConfirm.go.resolve();
    checkSent(w, await first);
    checkUnknown(answer, 'user_rejected', w.signed.hash);
  });

  test(`${kind}: a second tab that gives up waiting before the first one's first record answers unknown`, async (t) => {
    const w = await transactionWallet(t, kind), { session: other } = await separateTab(w);
    const { bind } = holdPhases(w, 'bind'), fees = createHold(), { fee } = w;
    let feeReads = 0;
    // The second fee read runs inside the wallet fence, before bind and before the first record.
    Object.defineProperty(w, 'fee', { get() {
      if (++feeReads !== 2) return fee;
      fees.reached.resolve();
      return fees.go.promise.then(() => fee);
    } });
    const first = w.send();
    await fees.reached.promise;
    const second = await sendBehind(w, other);
    w.clock.advance(FENCE_TIMEOUT_MS - 3000);
    fees.go.resolve();
    await bind.reached.promise;
    w.clock.advance(3000);
    const answer = await second.answer;
    assert.deepEqual(w.rows(), []);
    bind.go.resolve();
    checkSent(w, await first);
    checkUnknown(answer, 'tp1_fence_timeout');
  });

  test(`${kind}: a tab whose first record could not be saved answers unknown while another tab signs`, async (t) => {
    const w = await transactionWallet(t, kind), { session: other } = await separateTab(w);
    const { bind, signature } = holdPhases(w, 'bind', 'signature'), reading = Promise.withResolvers();
    // The save fails and the browser closes the first tab's connections; opening them again waits.
    w.indexedDB.abortAt((rows) => {
      if (rows[0]?.kind !== 'signing-started') return false;
      const { open } = w.indexedDB;
      w.indexedDB.open = (name) => {
        const request = {};
        reading.promise.then(() => { const opened = open(name); opened.onsuccess = () => { request.result = opened.result; request.onsuccess(); }; });
        return request;
      };
      w.indexedDB.closeConnectionsAsBrowser();
      return true;
    }, new Error('the disk is full'));
    const first = w.send();
    await bind.reached.promise;
    const second = await sendBehind(w, other);
    bind.go.resolve();
    // Only the second tab gets this far: the first one asked for no signature step.
    await signature.reached.promise;
    assert.deepEqual([kindsOf(w), w.inputs], [['signing-started'], []]);
    reading.resolve();
    const answer = await first;
    signature.go.resolve();
    checkSent(w, await second.answer);
    checkUnknown(answer, 'eb_persist_failed');
  });

  test(`${kind}: a second tab that cannot read the records once the first one has sent answers unknown`, async (t) => {
    const w = await transactionWallet(t, kind), other = await separateTab(w);
    const { bind } = holdPhases(w, 'bind');
    const first = w.send();
    await bind.reached.promise;
    // The second tab has read an empty lane by now.
    const second = await sendBehind(w, other.session);
    other.indexedDB.failReads();
    bind.go.resolve();
    checkSent(w, await first);
    checkUnknown(await second.answer, 'eb_persist_failed');
    assert.equal(w.inputs.length, 1);
  });

  test(`${kind}: a second tab refused while the first one holds the wallet on an empty lane answers unknown without waiting`, async (t) => {
    const w = await transactionWallet(t, kind);
    const refuseConsent = () => { throw Object.assign(new Error('not approved'), { code: 'user_rejected' }); };
    w.onConsent = refuseConsent;
    assert.deepEqual([(await w.send()).error.code, w.rows()], ['user_rejected', []]);
    w.onConsent = undefined;
    const { bind } = holdPhases(w, 'bind');
    const { session } = await separateTab(w), first = w.send(w.effect, session);
    await bind.reached.promise;
    assert.deepEqual(w.rows(), []);
    const probes = [], { request } = w.locks;
    w.locks.request = (name, options, callback) => {
      if (options?.ifAvailable) probes.push({ name, options });
      return request(name, options, callback);
    };
    w.onConsent = refuseConsent;
    const answer = await w.send();
    assert.deepEqual([w.rows(), probes.length, probes[0]?.options], [[], 1, { mode: 'exclusive', ifAvailable: true }]);
    bind.go.resolve();
    checkSent(w, await first);
    checkUnknown(answer, 'user_rejected');
  });

  test(`${kind}: a tab whose first record fails and cannot read the lane afterwards answers unknown while another tab sends`, async (t) => {
    const w = await transactionWallet(t, kind), { session: other } = await separateTab(w);
    const { bind } = holdPhases(w, 'bind');
    w.indexedDB.abortAt((rows) => {
      if (rows[0]?.kind !== 'signing-started') return false;
      w.indexedDB.failReads();
      return true;
    }, new Error('the disk is full'));
    const first = w.send();
    await bind.reached.promise;
    const second = await sendBehind(w, other);
    bind.go.resolve();
    const answer = await first;
    checkSent(w, await second.answer);
    checkUnknown(answer, 'eb_persist_failed');
  });

  test(`${kind}: resumeEffect answers unknown while another tab's signed pass is still live before confirmation`, async (t) => {
    const w = await transactionWallet(t, kind), beforeConfirm = createHold(), { fetch } = globalThis;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (url === '/portal/api/stop-state' && kindsOf(w).at(-1) === 'signed') { beforeConfirm.reached.resolve(); await beforeConfirm.go.promise; }
      return fetch(url, init);
    });
    const { session } = await separateTab(w), first = w.send(w.effect, session);
    await beforeConfirm.reached.promise;
    assert.deepEqual([kindsOf(w), extras(w)], [['signing-started', 'signed'], []]);
    const resumed = await w.resume();
    beforeConfirm.go.resolve();
    checkSent(w, await first);
    assert.deepEqual([resumed.success, resumed.error.code, resumed.data],
      [false, 'signed_relay_recovery_unavailable', { lane: w.lane, hash: w.signed.hash, state: 'unknown' }]);
  });
}
