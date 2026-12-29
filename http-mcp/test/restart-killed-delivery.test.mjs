// A process killed with SIGKILL after `restart_delivery_started` is saved and before the seller's answer is saved:
// proves that after the restart, startup readback ends the hold without starting a second automatic delivery, and
// the purchase page's check runs the delivery step once. Both compared request objects below are constructed by
// this test's own delivery callbacks, so this test does not prove that the real SDK client emits identical wire
// seller requests across retries.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import './helpers/lift-purchase-hold.mjs';

const { openDatabase } = await import('../src/store/database.mjs');
const { DELIVERY_STARTED } = await import('../src/sdk/restart-readback.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');
const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');

const WORKER = fileURLToPath(new URL('./fixtures/restart-delivery-worker.mjs', import.meta.url));
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (error) { reject(error); } });
    req.on('error', reject);
  });
}

test('a process killed after restart_delivery_started and before the seller answers lets the page check go on with the same request once', async (t) => {
  const sellerRequests = [];
  let sellerMode = 'hang';
  let hit;
  const firstHit = new Promise(resolve => { hit = resolve; });
  const openSockets = new Set();

  // The in-process delivery callback for the restarted app after SIGKILL.
  const p = await paidPurchase(t, {
    settings: { intentApproval: 'on', portalAutoAdvance: 'off' },
    delivery: async (operation) => {
      const { services, db: currentDb } = p.w.h.app;
      const txHash = services.coordinates.get(operation.id)?.reportedTxHash ?? null;
      const body = { operationId: operation.id, jobId: operation.terms.protocol?.jobId ?? null, txHash, stage: operation.state?.protocol?.stage ?? null };
      sellerRequests.push(body);
      const { state } = services.ops.get(operation.accountId, operation.id);
      currentDb.prepare('UPDATE operations SET state = ? WHERE id = ?')
        .run(JSON.stringify({ ...state, protocol: { ...state.protocol, stage: 'delivered' } }), operation.id);
    },
  });

  // Put the purchase in seller-committed stage before payment settlement, and keep its handoff token.
  const { ops } = p.services(), { db } = p.w.h.app;
  const { state, terms } = ops.get(p.accountId, p.operationId);
  db.prepare('UPDATE operations SET state = ? WHERE id = ?')
    .run(JSON.stringify({ ...state, protocol: { ...state.protocol, stage: 'seller-committed' } }), p.operationId);
  const token = ops.handoffTokenFor(p.operationId);
  const config = p.w.h.config;
  const signatures = t.mock.method(p.buyer.user.wallet, 'signHex').mock;

  // Close the initial app cleanly so the child process owns the database and journal files alone.
  await p.w.h.app.close();
  p.w.h.app.close = async () => {};

  const bridge = http.createServer(async (req, res) => {
    try {
      const body = await readJson(req);
      if (req.url === '/node') {
        const reply = await p.node.fetch(body.url, { method: body.method, body: body.body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: reply.status, headers: Object.fromEntries(reply.headers.entries()), body: await reply.text() }));
        return;
      }
      if (req.url === '/seller/deliver') {
        sellerRequests.push(body);
        if (sellerMode === 'hang') {
          hit();
          return; // Intentionally unanswered: the child is killed with SIGKILL before any reply is sent.
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404).end();
    } catch {
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  bridge.on('connection', (socket) => { openSockets.add(socket); socket.on('close', () => openSockets.delete(socket)); });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    for (const socket of openSockets) socket.destroy();
    return new Promise((resolve) => bridge.close(() => resolve()));
  });
  const bridgeUrl = `http://127.0.0.1:${bridge.address().port}`;

  // Launch the real app in a child process and wait until it sends the delivery request after saving restart_delivery_started.
  const child = spawn(process.execPath, [WORKER, JSON.stringify({ config, bridgeUrl })], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });

  const exited = once(child, 'exit', { signal: t.signal }).then(([code, signal]) => ({ code, signal }));
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 15_000); timer.unref(); });
  const outcome = await Promise.race([
    firstHit.then(() => 'hit'),
    exited.then(({ code, signal }) => `exited:${code}:${signal}`),
    timeout,
  ]).finally(() => clearTimeout(timer));
  assert.equal(outcome, 'hit', `worker did not reach seller delivery (${outcome}): ${stderr}`);
  assert.deepEqual(sellerRequests, [{ operationId: p.operationId, jobId: terms.protocol.jobId, txHash: p.signed.hash, stage: 'seller-committed' }]);

  // Kill the child immediately before the seller answers.
  child.kill('SIGKILL');
  const killed = await exited;
  assert.equal(killed.signal, 'SIGKILL');
  assert.equal(sellerRequests.length, 1);

  // Confirm SQLite committed settled_verified and restart_delivery_started, and no seller answer was saved.
  const inspect = openDatabase(config.databasePath);
  try {
    const row = inspect.prepare('SELECT status, state FROM operations WHERE id = ?').get(p.operationId);
    const events = inspect.prepare('SELECT type FROM operation_events WHERE operation_id = ? AND type = ?').all(p.operationId, DELIVERY_STARTED);
    assert.deepEqual([row.status, JSON.parse(row.state).protocol.stage, events.length], ['settled_verified', 'seller-committed', 1]);
  } finally { inspect.close(); }

  // Restart the app on the same data directory. Startup readback must not start a second delivery.
  sellerMode = 'answer';
  assert.equal(await p.restart(), 'verified');
  await wait(300);
  assert.equal(sellerRequests.length, 1, 'startup after SIGKILL starts no second delivery');
  assert.equal((await p.services().purchases.status(p.accountId, p.operationId)).recoveryHeld, false);

  const viewBefore = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/view`, { token });
  assert.equal(viewBefore.status, 200);
  assert.equal(viewBefore.body.evidence.protocol.next, `Paid. We are still telling the seller. Do not pay again. Keep your order number: ${p.operationId}.`);
  assert.match((await toolRaw(p.w.h, p.buyer.user, 'get_purchase_status', { operationId: p.operationId })).structuredContent.next, /^Paid: one node shows your payment on the chain\. The delivery is still open\./);
  assert.equal(sellerRequests.length, 1, 'reading page view and chat status starts no delivery');

  const payment = p.services().coordinates.get(p.operationId);
  const early = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token });
  assert.deepEqual([early.status, early.body.status, early.body.evidence.protocol.stage], [200, 'settled_verified', 'seller-committed']);
  assert.equal(sellerRequests.length, 1);
  assert.deepEqual(p.deliveries, []);

  // After one report claim the page goes on with the same request, once, and saves the seller's answer.
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 30_000);
  const recheck = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token });
  assert.deepEqual([recheck.status, recheck.body.status, recheck.body.evidence.protocol.stage], [200, 'settled_verified', 'delivered']);
  assert.equal(sellerRequests.length, 2, 'the page check sends the delivery request once');
  assert.deepEqual(sellerRequests[1], sellerRequests[0], 'the test delivery callbacks record the same purchase identifiers');

  const viewAfter = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/view`, { token });
  assert.equal(viewAfter.status, 200);
  assert.equal(viewAfter.body.evidence.protocol.stage, 'delivered');
  assert.deepEqual(p.deliveries, [p.operationId]);
  assert.equal(signatures.callCount(), 0);
  assert.deepEqual(p.services().coordinates.get(p.operationId), payment);
  assert.doesNotMatch(viewAfter.body.evidence.protocol.next ?? '', /delivery is still open/i);

  const startedCount = p.services().ops.history(p.operationId).filter(({ type }) => type === DELIVERY_STARTED).length;
  assert.equal(startedCount, 1);
  assert.deepEqual(p.node.sent, [], 'zero confirms or broadcasts');
});
