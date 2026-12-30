// After a restart the purchases whose payment may be out are read back once, against the signed copy in the wallet journal. The
// app, the client and the journal are the real ones; the node is scripted. The hold of the purchase path is lifted here, so that a
// delivery can start; restart-paid-readback-held.test.mjs restarts with it standing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import './helpers/lift-purchase-hold.mjs';

const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { RESTART_BOUNDS, createRestartCheck, startRestartReadback } = await import('../src/sdk/restart-readback.mjs');
const { openDatabase } = await import('../src/store/database.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');
const { includedAnswers, paidPurchase, paymentNode, until } = await import('./helpers/paid-readback-world.mjs');
const { outsideRecovery, recoveryRow } = await import('./helpers/switch-on-world.mjs');

const OTHER = createEphemeralWallet().address, HELD = 'recovery_readback_only';
const started = (p) => p.services().ops.history(p.operationId).filter(({ type }) => type === 'restart_delivery_started').length;
const held = async (p) => (await p.services().purchases.status(p.accountId, p.operationId)).recoveryHeld;
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const nothingAsked = (p) => assert.deepEqual([p.node.sent, p.w.captured.walletRequests], [[], []], 'no confirm, no broadcast and no wallet request');

/** Asserts that the check left the purchase as it was: held, unverified, its wallet blocked and no delivery started. */
async function untouched(p, rows, journal, cause = HELD) {
  assert.deepEqual(outsideRecovery(p.w.h), rows);
  assert.deepEqual(await p.services().clientJournal.entries(), journal);
  assert.equal(await held(p), true);
  await assert.rejects(p.services().purchases.cancel({ accountId: p.accountId, operationId: p.operationId }), { code: 'recovery_held', details: { cause } });
  assert.equal((await p.state()).blocked, true);
  assert.deepEqual([p.deliveries, started(p)], [[], 0]);
  nothingAsked(p);
}

for (const [name, reported] of [['whose hash was reported', true], ['whose broadcast answer was lost', false]]) {
  test(`a purchase paid just before the restart, ${name}, becomes paid and verified, its hold ends and its delivery starts once, also over two more restarts`, async (t) => {
    const p = await paidPurchase(t, { reported });
    assert.equal(await p.restart(), 'verified');
    const { status, hash, verified, blocked } = await p.state();
    assert.deepEqual({ status, hash, verified, blocked }, { status: 'settled_verified', hash: p.signed.hash, verified: true, blocked: false });
    await until(() => p.deliveries.length > 0);
    assert.deepEqual([await held(p), recoveryRow(p.w.h, p.operationId).state, started(p)], [false, 'active', 1]);
    const asked = p.node.asked.length;
    assert.deepEqual([...p.node.asked].sort(), ['getBlockByNumber', 'getTransactionStatus', 'getTxByHash', 'getTxByHash'], 'the saved decision reads nothing a second time');
    for (let again = 0; again < 2; again += 1) {
      assert.equal(await p.restart(), 'verified');
      assert.deepEqual([await held(p), started(p)], [false, 1]);
    }
    assert.deepEqual([p.deliveries, p.node.asked.length], [[p.operationId], asked], 'the saved result is not read again and no second delivery starts');
    nothingAsked(p);
  });
}

test("a delivery that stops with the server, or meets a seller who is offline, is not started again by a later start; the page and the chat say paid with the delivery open, and the page's check goes on with it", async (t) => {
  let seller = 'offline';
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' }, delivery: async () => {
    if (seller === 'offline') throw Object.assign(new Error('TEST seller offline'), { code: 'upstream_unavailable' });
  } });
  const { ops } = p.services(), { db } = p.w.h.app, { state } = ops.get(p.accountId, p.operationId);
  db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify({ ...state, protocol: { ...state.protocol, stage: 'seller-committed' } }), p.operationId);
  const token = ops.handoffTokenFor(p.operationId), post = (path) => postJson(p.w.h, `/portal/api/purchase/${p.operationId}/${path}`, { token });
  const open = (text, place) => {
    assert.match(text, /^Paid: one node shows your payment on the chain\. The delivery is still open\. Do not pay again\./);
    assert.ok(text.includes(p.operationId) && text.includes(`Check again ${place} to read the delivery status. A check may resume delivery only while this server can still report your payment to the seller. If that access has ended, the seller must finish the delivery.`), text);
    assert.doesNotMatch(text, /approve/i);
  };
  const told = async () => {
    const page = await post('view');
    assert.deepEqual([page.status, page.body.status], [200, 'settled_verified']);
    assert.equal(page.body.evidence.protocol.next, `Paid. We are still telling the seller. Do not pay again. Keep your order number: ${p.operationId}.`);
    assert.doesNotMatch(page.body.evidence.protocol.next, /approve/i);
    for (const name of ['get_purchase_status', 'verify_deal']) open((await toolRaw(p.w.h, p.buyer.user, name, { operationId: p.operationId })).structuredContent.next, 'on the purchase page');
  };

  assert.equal(await p.restart(), 'verified');
  await until(() => p.deliveries.length === 1);
  await told();
  assert.deepEqual([p.deliveries.length, started(p)], [1, 1], 'the chat only reads');
  assert.equal(await p.restart(), 'verified');
  await wait(300);
  assert.deepEqual([p.deliveries.length, started(p)], [1, 1], 'a later start begins no second delivery');
  await told();

  assert.notEqual((await post('protocol/recheck')).status, 200, 'protocol/recheck: the seller is still offline');
  assert.equal(p.deliveries.length, 2, 'protocol/recheck goes on with the delivery');
  await told();
  seller = 'online';
  const { status, body } = await post('protocol/recheck');
  assert.deepEqual([status, body.error, body.status, p.deliveries.length], [200, undefined, 'settled_verified', 3]);
  nothingAsked(p);
});

const failing = () => { throw new TypeError('fetch failed'); };
// Each row is a restart with another answer of the node; `after` rows change it once the server is up.
const UNCHANGED = [
  ['the node does not know the payment', (node) => { node.status = { state: 'not_found' }; node.tx = null; }],
  ['the payment is still pending', (node) => { node.status = { state: 'pending' }; node.tx.status = 'pending'; }, undefined, 'awaiting_inclusion'],
  ['the payment went to another payee', (node) => { Object.assign(node.tx.content, { to: OTHER, data: ['native', { nativeOperation: 'send', args: [OTHER, '2500000000'] }] }); }],
  ['the payment has another amount', (node) => { node.tx.content.amount = node.tx.content.data[1].args[1] = '2500000001'; }],
  ['the transaction failed while its status says included', (node) => { node.tx.status = 'failed'; }],
  ['the block does not list the payment', (node) => { node.block.content.ordered_transactions = []; }],
  ['the answer is unreadable', (node) => { node.status = 'included'; }],
  ['the node breaks off while it answers', (node) => { node.during = failing; }],
  ['the node is unreachable', (node) => { node.mode = 'unreachable'; }, true],
  ['the node is on another chain', (node) => { node.chainIdentity = 'f'.repeat(64); }, true],
];
test('any other answer after a restart leaves the purchase as it was, held, with nothing sent and nothing delivered', async (t) => {
  const p = await paidPurchase(t), { chainIdentity } = p.node, rows = outsideRecovery(p.w.h), journal = await p.services().clientJournal.entries();
  const reset = () => Object.assign(p.node, includedAnswers(p.signed), { chainIdentity, mode: 'answer', during: undefined });
  for (const [name, change, after, expected] of UNCHANGED) {
    await t.test(name, async () => {
      reset();
      if (!after) change(p.node);
      const outcome = await p.restart(after && (() => change(p.node)));
      if (expected) assert.equal(outcome, expected);
      else assert.notEqual(outcome, 'verified');
      await untouched(p, rows, journal);
    });
  }
  reset();
  assert.equal(await p.restart(), 'verified', 'the unchanged answer settles the same purchase');
});

test('a purchase stopped between the signature and the send stays held, and one without a saved signed copy is not read at all', async (t) => {
  const p = await paidPurchase(t, { reported: false }), { clientJournal } = p.services(), row = await clientJournal.get(p.lane);
  for (const key of [p.lane, p.intent]) await clientJournal.put(key, { ...row, stage: 'signed' });
  Object.assign(p.node, { status: { state: 'not_found' }, tx: null });
  let rows = outsideRecovery(p.w.h), journal = await clientJournal.entries();
  assert.notEqual(await p.restart(), 'verified');
  await untouched(p, rows, journal);

  const q = await paidPurchase(t, { retained: false });
  rows = outsideRecovery(q.w.h);
  journal = await q.services().clientJournal.entries();
  assert.equal(await q.restart(), 'no_signed_copy');
  assert.deepEqual(q.node.asked, []);
  await untouched(q, rows, journal);
});

test('a payment whose own journal entry is missing stays held, although the wallet lane still names it', async (t) => {
  const p = await paidPurchase(t, { retained: 'lane' }), rows = outsideRecovery(p.w.h), journal = await p.services().clientJournal.entries();
  assert.notEqual(await p.restart(), 'verified');
  await untouched(p, rows, journal);
});

test('while another payment of the same wallet is open, neither purchase is changed', async (t) => {
  const p = await paidPurchase(t), { db } = p.w.h.app, other = 'pur_another-open-one';
  const copy = (table, key, changes) => {
    const row = { ...db.prepare(`SELECT * FROM ${table} WHERE ${key} = ?`).get(p.operationId), [key]: other, ...changes }, names = Object.keys(row);
    db.prepare(`INSERT INTO ${table} (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(row));
  };
  copy('operations', 'id', { idempotency_key: 'another', job_id: 'another', handoff_token_hash: 'another', status: 'payment_handoff' });
  copy('write_coordinates', 'operation_id', { reported_tx_hash: null });
  const rows = outsideRecovery(p.w.h), journal = await p.services().clientJournal.entries();
  assert.equal(await p.restart(), 'another_payment_open');
  assert.deepEqual(p.node.asked, []);
  await untouched(p, rows, journal);
});

test('a purchase held for another reason is not read and stays held', async (t) => {
  const p = await paidPurchase(t), { db } = p.w.h.app;
  db.prepare('DELETE FROM wallets WHERE address = ?').run(p.wallet);
  p.services().accounts.linkWallet({ accountId: p.accountId, address: p.wallet, challengeId: 'linked-again' });
  const rows = outsideRecovery(p.w.h), journal = await p.services().clientJournal.entries();
  await p.w.restart();
  await wait(RESTART_BOUNDS.pauseMs + 500);
  assert.deepEqual([p.outcomes(), p.node.asked], [[], []]);
  await untouched(p, rows, journal, 'recovery_generation_changed');
});

test('with the client package held as a whole the purchase stays held after a restart', async (t) => {
  const client = {}, p = await paidPurchase(t, { client }), rows = outsideRecovery(p.w.h), journal = await p.services().clientJournal.entries();
  client.held = true;
  assert.notEqual(await p.restart(), 'verified');
  await untouched(p, rows, journal);
});

test('a restart under the stop file changes nothing; once the file is gone, a restart verifies the paused purchase but starts no delivery, and the click goes on with it once', async (t) => {
  const p = await paidPurchase(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } }), kill = join(p.w.h.config.dataDir, 'KILL');
  const token = p.services().ops.handoffTokenFor(p.operationId), post = (path, body = {}) => postJson(p.w.h, `/portal/api/purchase/${p.operationId}/${path}`, { token, ...body });
  const paused = () => p.w.h.app.db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id = ?').get(p.operationId) !== undefined;
  writeFileSync(kill, '');
  const told = async () => { const { status, verified } = await p.state(); return { status, verified, held: await held(p) }; };
  assert.equal(await p.restart(), 'readback_only');
  assert.deepEqual(await told(), { status: 'broadcast_reported', verified: false, held: true });
  assert.deepEqual([p.deliveries, started(p), paused()], [[], 0, true], 'stopped: nothing is saved or started');
  unlinkSync(kill);
  assert.equal(await p.restart(), 'verified');
  await wait(300);
  assert.deepEqual(await told(), { status: 'settled_verified', verified: true, held: false });
  assert.deepEqual([p.deliveries, started(p), paused()], [[], 0, true], 'the file is gone, the pause is not');
  assert.deepEqual([(await post('protocol/recheck')).body.error, p.deliveries.length], ['writes_suspended', 0], 'protocol/recheck');
  assert.equal((await post('protocol/recheck', { resume: true })).status, 200);
  assert.deepEqual([p.deliveries, paused()], [[p.operationId], false]);
  nothingAsked(p);
});

test('two servers on one data folder end the hold on both and start one delivery', async (t) => {
  const p = await paidPurchase(t), logs = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  p.node.during = () => gate;
  await p.w.restart();
  const second = await p.secondServer(logs);
  // The first check waits for the node's answer until the second one is under way too.
  await wait(RESTART_BOUNDS.pauseMs + 500);
  assert.deepEqual([p.node.asked.length, p.outcomes(), p.outcomes(logs)], [1, [], []]);
  release();
  await until(() => p.outcomes().length > 0 && p.outcomes(logs).length > 0 && p.deliveries.length > 0);
  assert.deepEqual([p.outcomes(), p.outcomes(logs)], [['verified'], ['verified']]);
  assert.deepEqual([p.deliveries, started(p)], [[p.operationId], 1]);
  for (const { services } of [p.w.h.app, second]) assert.equal((await services.purchases.status(p.accountId, p.operationId)).recoveryHeld, false);
  nothingAsked(p);
});

test('the server answers while the check runs; closing it ends the check, and an answer of the node that comes later changes nothing', async (t) => {
  const p = await paidPurchase(t);
  let answer;
  const late = new Promise((resolve) => { answer = resolve; });
  p.node.during = (message, signal) => Promise.race([late, new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason)); })]);
  await p.w.restart();
  await until(() => p.node.asked.length > 0);
  assert.equal((await fetch(`${p.w.h.origin}/health`)).status, 200);
  const { db } = p.w.h.app, rows = databaseRows(db), { dataDir } = p.w.h, path = db.prepare('PRAGMA database_list').get().file;
  assert.ok(path.startsWith(dataDir));
  await p.w.h.app.close();
  p.w.h.app.close = async () => {}; // The harness closes the app again at the end of the test.
  answer();
  await wait(200);
  const reopened = openDatabase(path);
  assert.equal(databaseRows(reopened), rows);
  reopened.close();
  assert.deepEqual([p.deliveries, p.node.sent], [[], []]);
});

test('a check that is ended after the client decided on its copy saves nothing', async (t) => {
  const p = await paidPurchase(t), { db, services } = p.w.h.app, control = new AbortController(), holds = new Map([[p.operationId, HELD]]), deliver = [];
  const { restartParts } = services.switchOn, rows = databaseRows(db);
  const verifyDealOver = (stores) => { const verifyDeal = restartParts.verifyDealOver(stores); return async (request) => { const result = await verifyDeal(request); control.abort(); return result; }; };
  const { check, due, close } = createRestartCheck({ parts: { ...restartParts, verifyDealOver }, db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal, held: holds, deliver: (args) => deliver.push(args), now: Date.now, paused: () => false, stopped: () => false });
  const [purchase] = due();
  assert.deepEqual({ ...purchase }, { operationId: p.operationId, accountId: p.accountId, wallet: p.wallet });
  assert.equal(await check(purchase, control.signal), 'stopped');
  await close();
  assert.equal(databaseRows(db), rows);
  assert.deepEqual([[...holds.keys()], deliver], [[p.operationId], []]);
});

test('a pause met when a verified payment ends its hold can be saved, and starts no delivery', async (t) => {
  const p = await paidPurchase(t), { db, services } = p.w.h.app, holds = new Map([[p.operationId, HELD]]), deliver = [], asked = [];
  const paused = (id) => { db.exec('BEGIN IMMEDIATE'); db.exec('COMMIT'); asked.push(id); return true; };
  const { check, due, close } = createRestartCheck({ parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates, journal: services.clientJournal, held: holds, deliver: (args) => deliver.push(args), now: Date.now, paused, stopped: () => false });
  assert.equal(await check(due()[0], new AbortController().signal), 'verified');
  await close();
  assert.deepEqual([asked, [...holds.keys()], deliver, started(p)], [[p.operationId], [], [], 0]);
});

/** Runs the check over `found` purchases with a clock that only its pauses and its reads move; a read takes `readMs`. */
async function bounded(found, readMs) {
  const logs = [], pauses = [], read = [];
  let clock = 0, running = 0, closed = 0;
  const note = (event, fields) => logs.push([event, fields.left ?? fields.outcome]);
  const stop = startRestartReadback({ due: () => Array.from({ length: found }, (_, index) => ({ operationId: `purchase-${index}` })),
    async check({ operationId }) { running += 1; assert.equal(running, 1, 'one at a time'); read.push([operationId, clock]); await null; clock += readMs; running -= 1; return 'pending'; },
    close: async () => { closed += 1; }, drain: async () => {}, logger: { info: note, warn: note }, now: () => clock, pause: async (ms) => { pauses.push(ms); clock += ms; } });
  await until(() => closed === 1);
  await stop();
  return { read, pauses, left: logs.filter(([event]) => event === 'purchase_restart_readback_left').map(([, count]) => count), clock };
}
test('one start reads at most 20 purchases, one at a time and a second apart, and begins none after 60 seconds', async () => {
  assert.deepEqual(RESTART_BOUNDS, { purchases: 20, pauseMs: 1_000, totalMs: 60_000 });
  const many = await bounded(25, 100);
  assert.equal(many.read.length, 20);
  assert.deepEqual(many.read.map(([id]) => id), Array.from({ length: 20 }, (_, index) => `purchase-${index}`));
  assert.deepEqual([many.pauses, many.left], [Array(20).fill(1_000), [5]]);
  const slow = await bounded(10, 18_000);
  assert.deepEqual([slow.read.map(([, at]) => at), slow.left], [[1_000, 20_000, 39_000, 58_000], [6]]);
  assert.deepEqual((await bounded(0, 1)).pauses, []);
});

test('a loopback node that marks only the payment reads simulated is saved as simulated after a restart, while a remote node stays public-chain-read', async (t) => {
  const LOOPBACK = 'https://127.0.0.1:9';
  for (const [label, rpcUrl, expected] of [['loopback', LOOPBACK, 'simulated-fixture'], ['remote', undefined, 'public-chain-read']]) {
    await t.test(label, async (t) => {
      const node = paymentNode();
      const local = rpcUrl && { settings: { chain: { rpcUrl, network: 'demos-testnet', timeoutMs: 10_000 } },
        fetchImpl: (input, init) => (new URL(input).origin === rpcUrl ? node.fetch(input, init) : fetch(input, init)) };
      const p = await paidPurchase(t, { node, ...local });
      node.headers = { 'x-dacs-simulation': 'fixture' };
      assert.equal(await p.restart(), 'verified');
      assert.equal((await p.state()).chainMode, expected);
    });
  }
});

test('a refused opening of the readback source is forgotten and the next purchase opens it again', async (t) => {
  const p = await paidPurchase(t), { db, services } = p.w.h.app, holds = new Map([[p.operationId, HELD]]);
  const { restartParts } = services.switchOn;
  let opens = 0, closed = 0;
  const openSource = async () => {
    opens += 1;
    if (opens === 1) throw Object.assign(new Error('TEST open failed'), { code: 'open_failed' });
    const opened = await restartParts.openSource();
    return { chainReader: () => opened.chainReader(), readRpc: (...args) => opened.readRpc(...args), async close() { closed += 1; await opened.close(); } };
  };
  const { check, due, close } = createRestartCheck({ parts: { ...restartParts, openSource }, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held: holds, deliver: async () => {}, now: Date.now, paused: () => false, stopped: () => false });
  const [purchase] = due();
  assert.equal(await check(purchase, new AbortController().signal), 'chain_unavailable');
  assert.equal(await check(purchase, new AbortController().signal), 'verified');
  await close();
  assert.deepEqual([opens, closed], [2, 1]);
});

test('the readback closes its source when a run ends with an error, and logs a close error too', async () => {
  for (const [label, dueFails, closeFails] of [['run error', true, false], ['run and close error', true, true], ['close error', false, true]]) {
    const logs = [];
    let closed = 0;
    const note = (event, fields) => logs.push([event, fields.cause]);
    const stop = startRestartReadback({
      due() { if (dueFails) throw Object.assign(new Error('TEST due failed'), { code: 'due_failed' }); return []; },
      check: async () => 'pending',
      async close() { closed += 1; if (closeFails) throw Object.assign(new Error('TEST close failed'), { code: 'close_failed' }); },
      drain: async () => {}, logger: { info: note, warn: note }, now: () => 0, pause: async () => {},
    });
    await stop();
    assert.equal(closed, 1, label);
    assert.deepEqual(logs, [...(dueFails ? [['purchase_restart_readback_failed', 'due_failed']] : []),
      ...(closeFails ? [['purchase_restart_readback_close_failed', 'close_failed']] : [])], label);
  }
});
