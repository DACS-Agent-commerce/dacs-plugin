import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoordinateStore } from '@kynesyslabs/dacs-client';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { createOperationStore } from '../src/operations.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { createRecoveryRows } from '../src/sdk/purchase-recovery.mjs';
import { createRestartCheck, RESTART_BOUNDS } from '../src/sdk/restart-readback.mjs';

// No waiting on a wall clock. Recreate the checker on the same saved rows to lose all in-process state.
function world(t) {
  let time = Date.now(), check;
  const db = openDatabase(':memory:'), now = () => time, accountId = 'buyer', wallet = '0x' + '1'.repeat(64);
  const iso = () => new Date(time).toISOString();
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'test', 'buyer', ?)").run(accountId, iso());
  const ops = createOperationStore({ db, handoffSecret: '-'.repeat(32), now }), coordinates = createCoordinateStore({ db, now });
  const accounts = { walletOwner: () => accountId, walletLinkGeneration: () => 'first' };
  const rows = createRecoveryRows({ db, now }), payments = new Map(), reports = [], walletRequests = [];
  const w = { db, reports, now, advance(ms) { time += ms; },
    paid(verified = true, includedAt) {
      const n = payments.size + 1, hash = n.toString(16).padStart(64, '0');
      const terms = { buyer: { accountId, wallet }, protocol: { jobId: hash } };
      const { operation: { id } } = ops.createIdempotent({ accountId, kind: 'purchase', request: { n }, idempotencyKey: hash, terms, termsHash: hash,
        status: 'settled_verified', expiresAt: iso(), state: { protocol: { stage: 'payment-observed', transfer: { txHash: hash }, delivery: null } } });
      rows.create({ operationId: id, accountId, wallet, accounts, currentBindingDigest: () => hash });
      coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: wallet, nonceFence: n - 1, expectedNonce: n, target: 'seller', amountOs: '1', payload: { n } });
      assert.equal(coordinates.reportHash(id, hash), true);
      assert.equal(coordinates.recordObservation(id, { txHash: hash, observation: { includedAt } }, verified), true);
      payments.set(id, coordinates.get(id));
      return id;
    },
    schedule(id) { return JSON.parse(db.prepare('SELECT value FROM meta WHERE key = ?').get('delivery/' + id).value); },
    protocol(id, patch) {
      const { state } = ops.get(accountId, id);
      db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ protocol: { ...state.protocol, ...patch } }), id);
    },
    start() {
      check = createRestartCheck({ db, now, ops, coordinates, held: new Map(), linkCurrent: () => !w.relinked,
        paused: () => Boolean(w.paused), stopped: () => Boolean(w.stopped), busy: () => Boolean(w.busy),
        parts: { createPurchaseWalletBridge: (...args) => walletRequests.push(args), openSource: assert.fail, verifyDealOver: assert.fail },
        deliver: async request => { reports.push(request); await w.answer?.(request.operationId); } });
      return check;
    },
    async pass(limit = RESTART_BOUNDS.purchases) {
      await check.retryPaid(new AbortController().signal, limit);
      await check.drain();
    },
  };
  w.start();
  t.after(() => {
    try {
      assert.deepEqual(walletRequests, []);
      assert.equal(db.prepare('SELECT count(*) AS n FROM write_coordinates').get().n, payments.size);
      assert.equal(db.prepare('SELECT count(*) AS n FROM approvals').get().n, 0);
      for (const [id, payment] of payments) {
        assert.equal(payment.handoffs, 1);
        assert.deepEqual(coordinates.get(id), payment, 'one original payment per order');
      }
    } finally { db.close(); }
  });
  return w;
}

test('the first gap is 15 seconds, saved gaps double up to five minutes and continue there', async t => {
  const w = world(t), id = w.paid(), expected = [];
  for (const seconds of [15, 30, 60, 120, 240, 300, 300, 300]) {
    w.advance(seconds * 1000 - 1);
    w.start();
    await w.pass();
    assert.deepEqual(w.reports, expected, 'no early report after restart');
    w.advance(1);
    await w.pass();
    expected.push({ operationId: id, accountId: 'buyer' });
    assert.deepEqual(w.reports, expected);
  }
});

test('a saved hash without verified coordinates does not qualify even with a paid status', async t => {
  const w = world(t);
  w.paid(false);
  const verified = w.paid();
  w.advance(15_000);
  await w.pass();
  assert.deepEqual(w.reports.map(r => r.operationId), [verified]);
});

const payment = { revision: 1, route: DACS_SELLER_HTTP_PATHS.payments };
const stops = [
  ['stop', w => { w.stopped = true; }],
  ['pause', w => { w.paused = true; }],
  ['seller suspension', (w, id) => w.protocol(id, { sellerSuspension: { id: 'pause' } })],
  ['signed refusal', (w, id) => w.protocol(id, { delegatedCommandHandoffs: { request: { ...payment, refusal: { status: 403, error: 'refused' } } } })],
  ['signed rejection', (w, id) => w.protocol(id, { delegatedCommandHandoffs: { request: { ...payment, answer: { result: { answer: { status: 'rejected' } } } } } })],
  ['rejected evidence', (w, id) => w.protocol(id, { nativeEvidence: { sellerStatus: 'rejected' } })],
  ['delivered', (w, id) => w.protocol(id, { stage: 'delivered' })],
  ['saved delivery', (w, id) => w.protocol(id, { delivery: { status: 'delivered' } })],
  ['wallet relinked', w => { w.relinked = true; }],
  ['portal check still running', w => { w.busy = true; }],
  ['access ended', (w, id) => w.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(new Date(w.now()).toISOString(), id)],
];
for (const [name, stop] of stops) test(name === 'access ended' ? 'reports continue after access ends' : `${name} prevents further reports after an open answer`, async t => {
  const w = world(t), id = w.paid();
  w.advance(15_000);
  await w.pass();
  assert.equal(w.reports.length, 1);
  stop(w, id);
  w.advance(30_000);
  await w.pass();
  w.advance(600_000);
  await w.pass();
  assert.deepEqual(w.reports.map(r => r.operationId), name === 'access ended' ? [id, id, id] : [id]);
});

test('a saved operator pause permits only an eligible delivery, on its original schedule', async t => {
  const w = world(t), id = w.paid(), unverified = w.paid(false);
  w.advance(15_000);
  await w.pass();
  const pause = w.db.prepare("INSERT INTO stop_suspensions VALUES (?, ?, 'stopped', 'restart-readback')");
  for (const order of [id, unverified]) pause.run(order, new Date(w.now()).toISOString());
  w.advance(29_999);
  await w.pass();
  assert.deepEqual(w.reports.map(r => r.operationId), [id]);
  w.advance(1);
  w.stopped = true;
  await w.pass();
  w.stopped = false;
  w.relinked = true;
  await w.pass();
  assert.equal(w.reports.length, 1);
  w.relinked = false;
  await w.pass();
  assert.deepEqual(w.reports.map(r => r.operationId), [id, id]);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM stop_suspensions').get().n, 2);
});

test('one slow order does not block the other and an overlapping pass cannot repeat it', async t => {
  const w = world(t), slow = w.paid(), fast = w.paid(), first = w.start();
  let end;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const pending = new Promise(resolve => { end = resolve; });
  w.answer = id => id === slow ? pending : w.protocol(fast, { stage: 'delivered' });
  function advanceLive(ms) {
    for (let elapsed = 0; elapsed < ms; elapsed += 10_000) {
      w.advance(10_000);
      t.mock.timers.tick(10_000);
    }
  }
  w.advance(15_000);
  const signal = new AbortController().signal;
  await first.retryPaid(signal, 20);
  assert.deepEqual(w.reports.map(r => r.operationId).sort(), [slow, fast].sort());
  advanceLive(60_000);
  w.start();
  await w.pass();
  assert.equal(w.reports.length, 2, 'the second server sees the reservation');
  advanceLive(600_000);
  await first.retryPaid(signal, 20);
  assert.equal(w.reports.length, 2, 'the same server still has a running check');
  end();
  await first.drain();
  w.advance(29_999);
  await w.pass();
  assert.equal(w.reports.length, 2);
  w.advance(1);
  await w.pass();
  assert.equal(w.reports[2].operationId, slow);
});

test('a bounded pass moves past ineligible orders and wraps to earlier IDs', async t => {
  const w = world(t), ids = [w.paid(), w.paid(), w.paid(), w.paid()].sort();
  w.protocol(ids[0], { sellerSuspension: { id: 'paused' } });
  w.advance(15_000);
  await w.pass(2);
  assert.deepEqual(w.reports.map(r => r.operationId), [ids[1]]);
  await w.pass(2);
  assert.deepEqual(w.reports.map(r => r.operationId), ids.slice(1));
  w.protocol(ids[0], { sellerSuspension: null });
  await w.pass(2);
  await w.pass(2);
  assert.deepEqual(w.reports.map(r => r.operationId), [...ids.slice(1), ids[0]]);
});

const hour = 3_600_000, week = 7 * 24 * hour;
const review = { step: 'native-evidence', retryLateReport: 'seller-review' };

test('only the last native-evidence mark sets an hourly gap, including the first one and a restart in each gap', async t => {
  const w = world(t), id = w.paid(true, w.now());
  w.protocol(id, { attempts: [review] });
  for (let count = 0; count < 3; count++) {
    w.advance(15_000);
    await w.pass();
    assert.equal(w.reports.length, count);
    assert.equal(w.schedule(id).nextAt, w.now() + hour - 15_000);
    w.advance(hour - 15_001);
    w.start();
    await w.pass();
    assert.equal(w.reports.length, count);
    w.advance(1);
    await w.pass();
    assert.equal(w.reports.length, count + 1);
    assert.equal(w.schedule(id).nextAt, w.now() + hour);
  }
});

test('the first review answer replaces a short gap and a later unsigned 408 starts again at 15 seconds', async t => {
  const w = world(t), id = w.paid();
  w.answer = () => w.protocol(id, { attempts: w.reports.length === 1 ? [review] : [review, { ...review, retryLateReport: 'unsigned-408' }] });
  let count = 0;
  for (const seconds of [15, 3600, 15, 30, 60, 120, 240, 300, 300]) {
    w.advance(seconds * 1000 - 1);
    w.start();
    await w.pass();
    assert.equal(w.reports.length, count);
    w.advance(1);
    await w.pass();
    assert.equal(w.reports.length, ++count);
  }
});

test('a different step with the same value and an old review attempt do not delay an ordinary report', async t => {
  const w = world(t), id = w.paid();
  w.protocol(id, { attempts: [review, { ...review, step: 'delivery' }] });
  w.advance(15_000);
  await w.pass();
  assert.deepEqual(w.reports, [{ operationId: id, accountId: 'buyer' }]);
});

test('both the in-flight reservation and the saved gap end at seven days from inclusion, even across restart', async t => {
  const w = world(t), end = w.now() + hour + 60_000, id = w.paid(true, end - week);
  w.protocol(id, { attempts: [review] });
  let reserved;
  w.answer = () => { reserved = w.schedule(id).nextAt; };
  w.advance(hour);
  await w.pass();
  assert.equal(w.reports.length, 1);
  assert.equal(reserved, end);
  assert.equal(w.schedule(id).nextAt, end);
  w.advance(59_999);
  w.start();
  await w.pass();
  w.advance(1);
  await w.pass();
  w.advance(hour);
  w.start();
  await w.pass();
  assert.equal(w.reports.length, 1);
});

test('without inclusion time, seven days run from the first saved schedule even if review begins later', async t => {
  const w = world(t), id = w.paid();
  w.advance(15_000);
  const end = w.now() + week;
  await w.pass();
  w.answer = () => w.protocol(id, { attempts: [review] });
  w.advance(week - 5000);
  await w.pass();
  assert.equal(w.reports.length, 2);
  assert.equal(w.schedule(id).nextAt, end);
  w.advance(5001);
  w.start();
  await w.pass();
  assert.equal(w.reports.length, 2);
});

for (const [name, stop] of stops) {
  test(name === 'access ended' ? 'expiry does not prevent a due seller review' : `${name} prevents an otherwise due seller review`, async t => {
    const w = world(t), id = w.paid(true, w.now());
    w.protocol(id, { attempts: [review] });
    w.advance(hour);
    stop(w, id);
    await w.pass();
    assert.deepEqual(w.reports, name === 'access ended' ? [{ operationId: id, accountId: 'buyer' }] : []);
  });
}

test('an old ten-minute wait is capped once at five minutes and restart keeps the shorter wait', async t => {
  const w = world(t), id = w.paid();
  w.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('delivery/' + id, JSON.stringify({ delay: 600_000, nextAt: w.now() + 600_000 }));
  w.start();
  assert.equal(w.schedule(id).nextAt, w.now() + 300_000);
  w.advance(299_999);
  w.start();
  await w.pass();
  assert.deepEqual(w.reports, []);
  w.advance(1);
  await w.pass();
  assert.deepEqual(w.reports, [{ operationId: id, accountId: 'buyer' }]);
  assert.equal(w.schedule(id).nextAt, w.now() + 300_000);
});

test('the paid scan keeps every missing or null delivery among finished orders and follows later changes', async t => {
  const w = world(t), ids = Array.from({ length: 10 }, () => w.paid()).sort();
  const delivered = { stage: 'delivered', delivery: { status: 'delivered' } };
  for (const id of ids) w.protocol(id, delivered);
  w.protocol(ids[3], { stage: 'payment-observed', delivery: undefined });
  w.protocol(ids[8], { stage: 'payment-observed', delivery: null });
  w.advance(15_000);
  await w.pass(1);
  await w.pass(1);
  assert.deepEqual(w.reports.map(r => r.operationId), [ids[3], ids[8]]);
  w.protocol(ids[3], delivered);
  w.protocol(ids[8], delivered);
  w.protocol(ids[0], { stage: 'payment-observed', delivery: null });
  w.advance(30_000);
  await w.pass(1);
  await w.pass(1);
  assert.deepEqual(w.reports.map(r => r.operationId), [ids[3], ids[8], ids[0]]);
});
