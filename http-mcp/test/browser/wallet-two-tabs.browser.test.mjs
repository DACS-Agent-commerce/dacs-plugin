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
// Lets the other work go on until `condition` holds. A busy machine needs more turns, so real time is the limit; the caller checks the result.
async function turnsUntil(condition) {
  const end = performance.now() + 10_000;
  while (!(await condition()) && performance.now() < end) await turn();
}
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
  await turnsUntil(() => w.locks.requests !== requests);
  assert.equal(w.locks.requests, requests + 1);
  return { answer };
}
// Another tab over the same saved records. Its database connections are its own, so that only one of the two can fail, and
// so is its journal: a CREATE holds the journal's lock throughout, and here only the wallet's locks stand between the tabs.
// `close()` frees its locks; what it was waiting for never comes, so it does nothing afterwards.
async function separateTab(w) {
  const { indexedDB, journal, locks } = w, own = indexedDB.restart(), ownLocks = locks.tab();
  Object.assign(w, { indexedDB: own, journal: memoryAnchorJournal(), locks: ownLocks });
  const session = await w.tab();
  Object.assign(w, { indexedDB, journal, locks });
  return { session, indexedDB: own, close: ownLocks.close };
}
const refuseConsent = () => { throw Object.assign(new Error('not approved'), { code: 'user_rejected' }); };
// The buyer declines in the first tab.
async function decline(w) {
  w.onConsent = refuseConsent;
  try { return await w.send(); } finally { w.onConsent = undefined; }
}
const walletLock = (w) => `dacs-wallet-effects:${w.demos.getAddress()}`, laneLock = (w) => `${walletLock(w)}:${w.lane}`;
const isHeld = (w, name) => w.locks.request(name, { ifAvailable: true }, (lock) => lock === null);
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
  await turnsUntil(() => w.locks.requests !== requests);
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
    assert.deepEqual([w.rows(), probes], [[], [{ name: laneLock(w), options: { mode: 'exclusive', ifAvailable: true } }]]);
    bind.go.resolve();
    checkSent(w, await first);
    checkUnknown(answer, 'user_rejected');
  });

  test(`${kind}: a buyer's no stays a no while another tab sends for another purchase`, async (t) => {
    const w = await transactionWallet(t, kind);
    assert.equal((await decline(w)).error.code, 'user_rejected');
    const { bind } = holdPhases(w, 'bind'), { session } = await separateTab(w);
    const other = w.send({ ...w.effect, operationId: 'other' }, session);
    await bind.reached.promise;
    assert.deepEqual([await isHeld(w, walletLock(w)), await isHeld(w, laneLock(w))], [true, false]);
    const answer = await decline(w);
    assert.deepEqual([answer.success, answer.data, answer.error.code], [false, { lane: w.lane, state: 'held' }, 'user_rejected'], answer.error.message);
    bind.go.resolve();
    checkSent(w, await other);
    assert.deepEqual(w.rows(), []);
  });

  test(`${kind}: a buyer's no stays a no while another tab posts a signature for another purchase`, async (t) => {
    const w = await transactionWallet(t, kind), posting = createHold();
    assert.equal((await decline(w)).error.code, 'user_rejected');
    const { session } = await separateTab(w);
    const other = session.request({ method: 'sign', params: ['approve the displayed terms'], effect: { ...w.effect, approval: () => true, operationId: 'other', purpose: 'completion',
      approvalRevision: 'revision', submit() { posting.reached.resolve(); return posting.go.promise; } } });
    await Promise.race([posting.reached.promise, other.then((answer) => assert.fail(JSON.stringify(answer)))]);
    assert.equal(await isHeld(w, walletLock(w)), true);
    const answer = await decline(w);
    assert.deepEqual([answer.success, answer.data, answer.error.code], [false, { lane: w.lane, state: 'held' }, 'user_rejected'], answer.error.message);
    posting.go.resolve('accepted');
    assert.equal((await other).success, true);
    assert.deepEqual([w.rows(), extras(w)], [[], []]);
  });

  test(`${kind}: a tab that is closed before its first record leaves nothing open, and the first tab can still pay`, async (t) => {
    const w = await transactionWallet(t, kind);
    assert.equal((await decline(w)).error.code, 'user_rejected');
    const { bind } = holdPhases(w, 'bind'), other = await separateTab(w);
    w.send(w.effect, other.session);
    await bind.reached.promise;
    checkUnknown(await decline(w), 'user_rejected');
    other.close();
    const answer = await decline(w);
    assert.deepEqual([answer.success, answer.data, answer.error.code], [false, { lane: w.lane, state: 'held' }, 'user_rejected'], answer.error.message);
    assert.deepEqual([w.rows(), extras(w)], [[], []]);
    w.phase = undefined;
    checkSent(w, await w.send());
  });

  test(`${kind}: a tab that is closed once it has started signing leaves a refusal unknown, until a request holds the wallet itself`, async (t) => {
    const w = await transactionWallet(t, kind);
    assert.equal((await decline(w)).error.code, 'user_rejected');
    const { signature } = holdPhases(w, 'signature'), other = await separateTab(w);
    w.send(w.effect, other.session);
    await signature.reached.promise;
    other.close();
    assert.deepEqual([kindsOf(w), await isHeld(w, walletLock(w)), await isHeld(w, laneLock(w))], [['signing-started'], false, false]);
    checkUnknown(await decline(w), 'user_rejected');
    // This request finds the record while it holds the wallet: the closed tab saved no signature and cannot go on.
    const found = await w.send();
    assert.deepEqual([found.success, found.data, found.error.code], [false, { lane: w.lane, state: 'withheld' }, 'eb_lane_not_empty'], found.error.message);
    assert.deepEqual([w.inputs, extras(w)], [[], []]);
  });

  test(`${kind}: a transaction takes its lane's lock, then the wallet's, and frees them in reverse`, async (t) => {
    const w = await transactionWallet(t, kind), order = [], { request } = w.locks, names = { [walletLock(w)]: 'wallet', [laneLock(w)]: 'lane' };
    w.onConsent = () => order.push('consent');
    w.phase = (phase) => { order.push(phase); };
    w.locks.request = (name, options, work) => request(name, options, async (lock) => {
      if (!names[name]) return work(lock);
      order.push(`${names[name]} taken`);
      try { return await work(lock); } finally { order.push(`${names[name]} freed`); }
    });
    checkSent(w, await w.send());
    const steps = order.slice(order.indexOf('consent')).filter((step) => /consent|taken|freed|bind|broadcast/.test(step));
    assert.deepEqual(steps, ['consent', 'lane taken', 'wallet taken', 'bind', 'broadcast', 'wallet freed', 'lane freed']);
  });

  test(`${kind}: a wait for the wallet that runs out answers unknown, also when no tab works on this lane`, async (t) => {
    const w = await transactionWallet(t, kind), { session } = await separateTab(w);
    const { bind, signature } = holdPhases(w, 'bind', 'signature');
    const other = w.send({ ...w.effect, operationId: 'other' }, session);
    await bind.reached.promise;
    const waiting = await sendBehind(w, w.session);
    // The other tab stays within its own limits while this one's wait runs out.
    w.clock.advance(FENCE_TIMEOUT_MS - 3000);
    bind.go.resolve();
    await signature.reached.promise;
    w.clock.advance(3000);
    const answer = await waiting.answer;
    assert.deepEqual([w.rows(), await isHeld(w, laneLock(w))], [[], false]);
    signature.go.resolve();
    checkSent(w, await other);
    checkUnknown(answer, 'tp1_fence_timeout');
  });

  test(`${kind}: a browser without Web Locks gets an answer, and nothing is signed`, async (t) => {
    const w = await transactionWallet(t, kind);
    w.locks = null;
    const session = await w.tab();
    checkUnknown(await w.send(w.effect, session), 'upstream_unavailable');
    assert.deepEqual([w.rows(), w.inputs, extras(w), w.events.includes('bind')], [[], [], [], false]);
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

  test(`${kind}: a second tab answers unknown while the first tab waits for the wallet held by another step, and the first tab signs once`, async (t) => {
    const w = await transactionWallet(t, kind), posting = createHold(), waiting = Promise.withResolvers();
    assert.equal((await decline(w)).error.code, 'user_rejected');
    const secondTab = await separateTab(w);
    w.onConsent = refuseConsent;
    assert.equal((await w.send(w.effect, secondTab.session)).error.code, 'user_rejected');
    w.onConsent = undefined;
    const { session: holder } = await separateTab(w);
    const held = holder.request({ method: 'sign', params: ['approve the displayed terms'], effect: { ...w.effect, approval: () => true,
      operationId: 'other', purpose: 'completion', approvalRevision: 'revision', submit() { posting.reached.resolve(); return posting.go.promise; } } });
    let first;
    try {
      await Promise.race([posting.reached.promise, held.then((answer) => assert.fail(JSON.stringify(answer)))]);
      assert.deepEqual([await isHeld(w, walletLock(w)), await isHeld(w, laneLock(w))], [true, false]);
      const { request } = w.locks;
      w.locks.request = (name, options, callback) => {
        if (name === walletLock(w) && !options?.ifAvailable) waiting.resolve();
        return request(name, options, callback);
      };
      first = w.send();
      await waiting.promise;
      await turn();
      assert.deepEqual(w.rows(), []);
      w.onConsent = refuseConsent;
      const answer = await w.send(w.effect, secondTab.session);
      w.onConsent = undefined;
      posting.go.resolve('accepted');
      assert.equal((await held).success, true);
      checkSent(w, await first);
      assert.equal(w.inputs.length, 2);
      assert.equal(kindsOf(w).filter((name) => name === 'signing-started').length, 1);
      checkUnknown(answer, 'user_rejected');
    } finally {
      posting.go.resolve('accepted');
      await Promise.allSettled([held, first]);
    }
  });

  test(`${kind}: a tab answers unknown while the first tab waits on pre-checks before the wallet lock, and the first tab signs once`, async (t) => {
    const w = await transactionWallet(t, kind), stopHold = createHold(), { fetch } = globalThis;
    assert.equal((await decline(w)).error.code, 'user_rejected');
    let heldStop = false;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (url === '/portal/api/stop-state' && !heldStop) { heldStop = true; stopHold.reached.resolve(); await stopHold.go.promise; }
      return fetch(url, init);
    });
    const firstTab = await separateTab(w);
    w.onConsent = refuseConsent;
    assert.equal((await w.send(w.effect, firstTab.session)).error.code, 'user_rejected');
    w.onConsent = undefined;
    let first;
    try {
      first = w.send(w.effect, firstTab.session);
      await stopHold.reached.promise;
      assert.deepEqual([w.rows(), await isHeld(w, walletLock(w))], [[], false]);
      const answer = await decline(w);
      stopHold.go.resolve();
      checkSent(w, await first);
      assert.equal(w.inputs.length, 1);
      checkUnknown(answer, 'user_rejected');
    } finally {
      stopHold.go.resolve();
      await first?.catch(() => {});
    }
  });

  test(`${kind}: a tab answers unknown when records appear and the lane becomes free between its lock check and history read`, async (t) => {
    const w = await transactionWallet(t, kind);
    assert.equal((await decline(w)).error.code, 'user_rejected');
    const { bind } = holdPhases(w, 'bind'), { session } = await separateTab(w);
    const first = w.send(w.effect, session);
    try {
      await bind.reached.promise;
      assert.deepEqual(w.rows(), []);
      const { request } = w.locks;
      let firstSent;
      w.locks.request = async (name, options, callback) => {
        if (options?.ifAvailable && name === laneLock(w) && !firstSent) {
          bind.go.resolve();
          firstSent = await first;
        }
        return request(name, options, callback);
      };
      const answer = await decline(w);
      checkSent(w, firstSent);
      assert.equal(await isHeld(w, laneLock(w)), false);
      checkUnknown(answer, 'user_rejected', w.signed.hash);
    } finally {
      bind.go.resolve();
      await first.catch(() => {});
    }
  });

  test(`${kind}: two tabs with two different purchases finish without blocking each other, each signs once, and a refusal on the second lane stays held`, async (t) => {
    const w = await transactionWallet(t, kind);
    assert.equal((await decline(w)).error.code, 'user_rejected');
    const secondTab = await separateTab(w), otherEffect = { ...w.effect, operationId: 'other' };
    w.onConsent = refuseConsent;
    assert.equal((await w.send(otherEffect, secondTab.session)).error.code, 'user_rejected');
    w.onConsent = undefined;
    const { bind } = holdPhases(w, 'bind');
    const first = w.send();
    let second;
    try {
      await bind.reached.promise;
      w.onConsent = refuseConsent;
      const refused = await w.send(otherEffect, secondTab.session);
      w.onConsent = undefined;
      const otherLane = JSON.stringify(kind === 'create' ? [kind, 'other'] : [kind, 'other', 1]);
      assert.deepEqual([refused.success, refused.data, refused.error.code], [false, { lane: otherLane, state: 'held' }, 'user_rejected'], refused.error.message);
      second = w.send(otherEffect, secondTab.session);
      await turnsUntil(() => isHeld(w, `${walletLock(w)}:${otherLane}`));
      assert.equal(await isHeld(w, `${walletLock(w)}:${otherLane}`), true);
      w.phase = undefined;
      bind.go.resolve();
      const [a, b] = await Promise.all([first, second]);
      assert.deepEqual([a.success, b.success], [true, true]);
      assert.equal(w.inputs.length, 2);
      assert.deepEqual(extras(w), ['confirmTx', 'broadcastTx', 'confirmTx', 'broadcastTx']);
      assert.deepEqual([await isHeld(w, walletLock(w)), await isHeld(w, laneLock(w)), await isHeld(w, `${walletLock(w)}:${otherLane}`)], [false, false, false]);
    } finally {
      w.phase = undefined;
      bind.go.resolve();
      await Promise.allSettled([first, second]);
    }
  });

  test(`${kind}: a wait ended by timeout, wallet lock or tab closure releases the lane lock`, async (t) => {
    for (const reason of ['timeout', 'lock', 'close']) {
      const w = await transactionWallet(t, kind), { bind, signature } = holdPhases(w, 'bind', 'signature');
      const own = await separateTab(w);
      w.onConsent = refuseConsent;
      assert.equal((await w.send(w.effect, own.session)).error.code, 'user_rejected');
      w.onConsent = undefined;
      const { session: holder } = await separateTab(w);
      const held = w.send({ ...w.effect, operationId: 'other' }, holder);
      let pending;
      try {
        await bind.reached.promise;
        const requests = w.locks.requests;
        pending = w.send(w.effect, own.session);
        await turnsUntil(() => w.locks.requests >= requests + 2);
        assert.equal(await isHeld(w, laneLock(w)), true, reason);
        if (reason === 'timeout') {
          w.clock.advance(FENCE_TIMEOUT_MS - 3000);
          bind.go.resolve();
          await signature.reached.promise;
          w.clock.advance(3000);
          const answer = await pending;
          assert.equal(await isHeld(w, laneLock(w)), false);
          checkUnknown(answer, 'tp1_fence_timeout');
          signature.go.resolve();
          checkSent(w, await held);
        } else if (reason === 'lock') {
          own.session.lock();
          bind.go.resolve();
          signature.go.resolve();
          checkSent(w, await held);
          const answer = await pending;
          assert.equal(await isHeld(w, laneLock(w)), false);
          assert.deepEqual([answer.success, answer.data, answer.error.code], [false, { lane: w.lane, state: 'held' }, 'locked'], answer.error.message);
        } else {
          own.close();
          assert.equal(await isHeld(w, laneLock(w)), false);
          bind.go.resolve();
          signature.go.resolve();
          checkSent(w, await held);
          w.phase = undefined;
          assert.equal((await w.send()).success, true);
        }
      } finally {
        w.phase = undefined;
        bind.go.resolve();
        signature.go.resolve();
        await held.catch(() => {});
        if (reason !== 'close') await pending?.catch(() => {});
        w.restore();
      }
    }
  });
}
