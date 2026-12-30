import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCoordinateStore } from '@kynesyslabs/dacs-client';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { createOperationStore } from '../src/operations.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { createRecoveryRows } from '../src/sdk/purchase-recovery.mjs';
import { createRestartCheck, withPaymentReport } from '../src/sdk/restart-readback.mjs';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';

function paid(t, path = ':memory:') {
  let time = Date.now();
  const now = () => time, db = openDatabase(path), accountId = 'buyer', wallet = '0x' + '1'.repeat(64), hash = 'a'.repeat(64);
  const iso = () => new Date(time).toISOString();
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'test', 'buyer', ?)").run(accountId, iso());
  const ops = createOperationStore({ db, handoffSecret: '-'.repeat(32), now }), coordinates = createCoordinateStore({ db, now });
  const terms = { buyer: { accountId, wallet }, protocol: { jobId: hash } };
  const { operation: { id } } = ops.createIdempotent({ accountId, kind: 'purchase', request: {}, idempotencyKey: hash, terms, termsHash: hash,
    status: 'settled_verified', expiresAt: iso(), state: { protocol: { stage: 'payment-observed', transfer: { txHash: hash }, delivery: null } } });
  createRecoveryRows({ db, now }).create({ operationId: id, accountId, wallet, currentBindingDigest: () => hash,
    accounts: { walletOwner: () => accountId, walletLinkGeneration: () => 'first' } });
  coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: wallet, nonceFence: 0, expectedNonce: 1, target: 'seller', amountOs: '1', payload: {} });
  assert.equal(coordinates.reportHash(id, hash), true);
  assert.equal(coordinates.recordObservation(id, { txHash: hash }, true), true);
  const payment = coordinates.get(id), reports = [], requests = [], signal = new AbortController().signal;
  const w = { db, now, id, reports, ops, advance(ms) { time += ms; },
    claim: () => JSON.parse(db.prepare('SELECT value FROM meta WHERE key = ?').get('report/' + id)?.value ?? 'null'),
    page: (clock = now) => withPaymentReport(db, clock, ops.get(accountId, id), async () => {
      reports.push({ operationId: id, accountId });
      await w.answer?.(id);
    }),
    change(patch) {
      const { state } = ops.get(accountId, id);
      db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ protocol: { ...state.protocol, ...patch } }), id);
    },
    server() {
      return createRestartCheck({ db, ops, coordinates, now, held: new Map(), paused: () => w.paused, stopped: () => w.stopped,
        parts: { pathHeld: () => w.hold?.() ?? false, createPurchaseWalletBridge: (...args) => requests.push(args), openSource: assert.fail, verifyDealOver: assert.fail },
        deliver: async request => { reports.push(request); await w.answer?.(); } });
    },
    async pass(ms) {
      w.advance(ms);
      const server = w.server();
      await server.retryPaid(signal, 20);
      await server.drain();
    },
  };
  t.after(() => {
    try {
      assert.deepEqual(requests, []);
      assert.equal(db.prepare('SELECT count(*) AS n FROM approvals').get().n, 0);
      assert.equal(db.prepare('SELECT count(*) AS n FROM write_coordinates').get().n, 1);
      assert.deepEqual([payment.handoffs, payment.reportedTxHash], [1, hash]);
      assert.deepEqual(coordinates.get(id), payment);
      for (const request of reports) assert.deepEqual(request, { operationId: id, accountId });
    } finally { db.close(); }
  });
  return w;
}

test('restarts respect growing pauses up to five minutes including the in-call crash reservation', async t => {
  const w = paid(t), waits = [];
  w.answer = () => {
    const { value } = w.db.prepare('SELECT value FROM meta WHERE key = ?').get('delivery/' + w.id);
    waits.push(JSON.parse(value).nextAt - w.now());
    throw new Error('connection lost');
  };
  let count = 0;
  for (const seconds of [15, 30, 60, 120, 240, 300, 300, 300]) {
    await w.pass(seconds * 1000 - 1);
    assert.equal(w.reports.length, count);
    await w.pass(1);
    assert.equal(w.reports.length, ++count);
    assert.equal(waits.at(-1), 300_000);
  }
});

const route = DACS_SELLER_HTTP_PATHS.payments;
for (const [status, error] of [[502, 'gateway'], [503, 'restarting'], [408, 'peer_expired'], [429, 'busy'], [409, 'context_job_closed']]) {
  test(`a signed ${status} without a result permits another report and delivery`, async t => {
    const w = paid(t);
    w.change({ delegatedCommandHandoffs: { payment: { route, revision: 1, refusal: { status, error } } } });
    w.answer = () => w.change({ stage: 'delivered', delivery: { status: 'delivered' } });
    await w.pass(15_000);
    await w.pass(300_000);
    assert.equal(w.reports.length, 1);
  });
}

for (const [name, block] of [
  ['purchase hold', w => { w.hold = purchasePathHeld; }],
  ['stop', w => { w.stopped = true; }],
  ['pause', w => { w.paused = true; }],
  ['seller suspension', w => w.change({ sellerSuspension: { id: 'suspended' } })],
  ['signed refusal', w => w.change({ delegatedCommandHandoffs: { payment: { route, revision: 2, answerClass: 'definite', refusal: { status: 403, error: 'refused' } } } })],
]) test(`${name} prevents even the first repeat after expiry`, async t => {
  const w = paid(t);
  block(w);
  await w.pass(8 * 86_400_000);
  await w.pass(300_000);
  assert.equal(w.reports.length, 0);
});

test('after expiry the same verified transfer still qualifies with no hint', async t => {
  const w = paid(t);
  await w.pass(8 * 86_400_000);
  assert.equal(w.reports.length, 1);
});

test('a live call still owns the order after five minutes on another server', async t => {
  const w = paid(t), first = w.server();
  let end;
  t.mock.timers.enable({ apis: ['setInterval'] });
  const waiting = new Promise(resolve => { end = resolve; });
  w.answer = () => waiting;
  w.advance(15_000);
  await first.retryPaid(new AbortController().signal, 20);
  try {
    assert.equal(w.reports.length, 1);
    const claim = w.claim();
    for (let i = 1; i <= 30; i++) {
      w.advance(10_000);
      t.mock.timers.tick(10_000);
      assert.deepEqual(w.claim(), { ...claim, until: w.now() + 30_000 });
    }
    await w.pass(1);
    await w.page();
    assert.equal(w.reports.length, 1);
  } finally { end(); await first.drain(); }
  await w.pass(29_999);
  assert.equal(w.reports.length, 1);
  await w.pass(1);
  assert.equal(w.reports.length, 2);
});

test('a crashed owner leaves exactly the saved five minute reservation', async t => {
  const w = paid(t), until = w.now() + 300_000;
  const save = w.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
  save.run('delivery/' + w.id, JSON.stringify({ delay: 30_000, nextAt: until }));
  save.run('report/' + w.id, JSON.stringify({ pid: process.pid, until }));
  await w.pass(299_999);
  assert.equal(w.reports.length, 0);
  await w.pass(1);
  assert.equal(w.reports.length, 1);
});

function onDisk(t) {
  const dir = mkdtempSync(join(tmpdir(), 'report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'orders.sqlite');
  return Object.assign(paid(t, path), { path });
}

async function worker(t, w) {
  const child = fork(new URL('./helpers/claim-child.mjs', import.meta.url), [w.path, w.id]);
  const exit = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && !child.signalCode) child.kill(); await exit; });
  const reply = async () => (await Promise.race([once(child, 'message'), exit]))[0];
  assert.equal(await reply(), 'ready');
  return {
    async start() { child.send(w.now()); return reply(); },
    async crash() { child.kill('SIGKILL'); assert.equal((await exit)[1], 'SIGKILL'); },
    async finish() { child.send('finish'); assert.equal(await reply(), 'done'); assert.equal((await exit)[0], 0); },
  };
}

for (const route of ['timer', 'page']) test('a crash during a report leaves only the saved wait for the ' + route, async t => {
  const w = onDisk(t), child = await worker(t, w);
  assert.equal(await child.start(), 'report');
  const claim = w.claim();
  assert.ok(claim.owner && !('pid' in claim));
  assert.equal(claim.until, w.now() + 30_000);
  await child.crash();
  await w.pass(29_999);
  await w.page();
  assert.equal(w.reports.length, 0);
  assert.deepEqual(w.claim(), claim);
  if (route === 'timer') await w.pass(1);
  else { w.advance(1); await w.page(); }
  assert.equal(w.reports.length, 1, 'one retry after the interrupted report');
  assert.equal(w.claim(), null);
});

test('a live unrelated PID in an old row cannot block either route, even with a future deadline', async t => {
  const w = paid(t);
  const old = () => w.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)')
    .run('report/' + w.id, JSON.stringify({ pid: process.ppid, until: w.now() + 300_000 }));
  old();
  await w.pass(15_000);
  assert.equal(w.reports.length, 1);
  old();
  await w.page();
  assert.equal(w.reports.length, 2);
});

test('of two processes taking over the same expired report, just one reaches the seller', async t => {
  const w = onDisk(t), workers = await Promise.all([worker(t, w), worker(t, w)]);
  w.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('report/' + w.id,
    JSON.stringify({ owner: 'gone', until: w.now() }));
  const answers = await Promise.all(workers.map(child => child.start()));
  assert.deepEqual([...answers].sort(), ['done', 'report']);
  assert.notEqual(w.claim().owner, 'gone');
  await workers[answers.indexOf('report')].finish();
  assert.equal(w.claim(), null);
  assert.equal(w.reports.length, 0);
});

test('a replaced timer cannot save its answer, change the gap or delete the page claim', async t => {
  const w = paid(t), first = w.server(), schedule = () => w.db.prepare('SELECT value FROM meta WHERE key = ?').get('delivery/' + w.id);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let resume, finish, rejected = 0;
  w.answer = async () => {
    await new Promise(resolve => { resume = resolve; });
    assert.throws(() => w.ops.transition(w.id, 'settled_verified', 'settled_verified', { state: { stale: true } }), { code: 'invalid_state' });
    assert.throws(() => w.ops.record(w.id, 'stale'), { code: 'invalid_state' });
    rejected++;
  };
  w.advance(15_000);
  await first.retryPaid(new AbortController().signal, 20);
  const old = w.claim(), gap = schedule();
  // The page sees the deadline while the stalled timer still has the old clock.
  const at = w.now() + 300_000;
  w.answer = () => new Promise(resolve => { finish = resolve; });
  const page = w.page(() => at), replacement = w.claim();
  try {
    assert.equal(w.reports.length, 2);
    assert.notDeepEqual(replacement, old);
    w.advance(100_000);
    t.mock.timers.tick(100_000);
    assert.deepEqual(w.claim(), replacement);
    resume();
    await first.drain();
    assert.equal(rejected, 1);
    assert.equal(w.ops.get('buyer', w.id).state.stale, undefined);
    assert.equal(w.ops.history(w.id).some(event => event.type === 'stale'), false);
    assert.deepEqual(w.claim(), replacement);
    assert.deepEqual(schedule(), gap);
  } finally { resume(); finish?.(); await page; }
  assert.equal(w.claim(), null);
});

function saveDelivery(w) {
  const { protocol } = w.ops.get('buyer', w.id).state;
  w.ops.transition(w.id, 'settled_verified', 'settled_verified', { event: 'answer',
    state: { protocol: { ...protocol, stage: 'delivered', delivery: { status: 'delivered' } } } });
}

function deliveredOnce(w, reports) {
  assert.equal(w.reports.length, reports);
  assert.equal(w.ops.get('buyer', w.id).state.protocol.delivery.status, 'delivered');
  assert.equal(w.ops.history(w.id).filter(event => event.type === 'answer').length, 1);
  assert.equal(w.claim(), null);
}

for (const sent of [false, true]) test('a stalled restart loses ownership ' + (sent ? 'after sending' : 'before sending'), async t => {
  const w = paid(t);
  let wake;
  const stopped = new Promise(resolve => { wake = resolve; });
  const first = withPaymentReport(w.db, w.now, w.ops.get('buyer', w.id), async () => {
    if (sent) await w.page();
    await stopped;
    await assert.rejects(w.page(), { code: 'invalid_state' });
    assert.throws(() => saveDelivery(w), { code: 'invalid_state' });
  }, () => assert.fail('stale finish'));
  w.advance(30_001);
  w.answer = () => saveDelivery(w);
  await w.page();
  wake();
  await first;
  deliveredOnce(w, sent ? 2 : 1);
});

test('a live page excludes other processes after 40 and 310 seconds', async t => {
  const w = onDisk(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let finish;
  w.answer = () => new Promise(resolve => { finish = resolve; }).then(() => saveDelivery(w));
  const first = w.page();
  try {
    for (let seconds = 10; seconds <= 310; seconds += 10) {
      w.advance(10_000);
      t.mock.timers.tick(10_000);
      if (seconds === 40 || seconds === 310) assert.equal(await (await worker(t, w)).start(), 'done');
    }
  } finally { finish(); await first; }
  deliveredOnce(w, 1);
});

for (const route of ['page', 'timer']) test('the ' + route + ' caps a five-minute owner once, without an immediate takeover', async t => {
  const w = paid(t);
  w.advance(15_000);
  const old = { owner: 'gone', attempt: 9, until: w.now() + 300_000 };
  w.db.prepare('INSERT INTO meta (key,value) VALUES (?,?)').run('report/' + w.id, JSON.stringify(old));
  w.answer = () => saveDelivery(w);
  if (route === 'timer') await w.pass(0);
  else await w.page();
  const capped = { ...old, until: w.now() + 30_000 };
  assert.deepEqual(w.claim(), capped);
  await w.pass(29_999);
  await w.page();
  assert.deepEqual(w.claim(), capped);
  assert.equal(w.reports.length, 0);
  if (route === 'timer') await w.pass(1);
  else { w.advance(1); await w.page(); }
  deliveredOnce(w, 1);
});

test('an hour back after a crash leaves one claim from the first check, even across processes', async t => {
  const w = onDisk(t), child = await worker(t, w);
  assert.equal(await child.start(), 'report');
  const before = w.claim();
  await child.crash();
  w.advance(-3_600_000);
  assert.equal(await (await worker(t, w)).start(), 'done');
  assert.deepEqual(w.claim(), { ...before, until: w.now() + 30_000 });
  w.answer = () => saveDelivery(w);
  w.advance(29_999);
  await w.page();
  assert.equal(w.reports.length, 0);
  w.advance(1);
  await w.page();
  deliveredOnce(w, 1);
});

test('an hour back shortens a live lease without fencing its owner', async t => {
  const w = paid(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let finish;
  w.answer = () => new Promise(resolve => { finish = resolve; }).then(() => saveDelivery(w));
  const first = w.page(), claim = w.claim();
  w.answer = () => assert.fail('overlapping report');
  try {
    w.advance(-3_600_000);
    for (let i = 0; i <= 4; i++) {
      if (i) { w.advance(10_000); t.mock.timers.tick(10_000); }
      await w.page();
      assert.deepEqual(w.claim(), { ...claim, until: w.now() + 30_000 });
    }
  } finally { finish(); await first; }
  deliveredOnce(w, 1);
});

for (const cause of ['an hour forward', 'two busy renewals']) test(cause + ' can expire an in-flight report but only one answer commits', async t => {
  const w = onDisk(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  let answer;
  w.answer = () => new Promise(resolve => { answer = resolve; }).then(() => saveDelivery(w));
  const first = w.page(), claim = w.claim();
  w.answer = () => saveDelivery(w);
  if (cause === 'two busy renewals') {
    const lock = openDatabase(w.path);
    w.db.exec('PRAGMA busy_timeout = 0');
    lock.exec('BEGIN IMMEDIATE');
    try {
      for (let i = 0; i < 2; i++) {
        w.advance(10_000);
        t.mock.timers.tick(10_000);
        assert.deepEqual(w.claim(), claim);
      }
    } finally { lock.exec('ROLLBACK'); lock.close(); }
    w.advance(9_999);
    await w.page();
    assert.equal(w.reports.length, 1);
    w.advance(1);
  } else w.advance(3_600_000);
  t.mock.timers.tick(10_000);
  assert.deepEqual(w.claim(), claim);
  await w.page();
  answer();
  await assert.rejects(first, { code: 'invalid_state' });
  deliveredOnce(w, 2);
});
