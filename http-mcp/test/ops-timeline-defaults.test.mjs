import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createStartIntents } from '../src/portal/start-intent.mjs';
import { createLogger } from '../src/util/log.mjs';
import { createPurchaseStepLog, PURCHASE_STEP_FLUSH_MS } from '../src/util/purchase-step-log.mjs';

function fakeTimers() {
  const timers = new Set();
  return {
    timers,
    setTimer(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimer(timer) { timers.delete(timer); },
    fire() { for (const timer of [...timers]) { timers.delete(timer); timer.fn(); } },
  };
}

function sendPost(server, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.address().port,
      path,
      method: 'POST',
      agent: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('start route parser-error middleware matches status and passes a statusCode-only error through', async (t) => {
  const startIntents = createStartIntents({
    purchases: {},
    accounts: {},
    reservedStartId: () => 'start-id',
  });
  const router = express.Router();
  const app = express();
  const withError = (extra) => (req, _res, next) => {
    next(Object.assign(new Error('bad body'), { type: 'entity.parse.failed', ...extra }));
  };
  let nextError = { statusCode: 400 };
  startIntents.mount(router, {
    api: (handler) => handler,
    json: (req, res, next) => withError(nextError)(req, res, next),
    answerView: () => ({}),
    address: () => '0x0',
  });
  app.use(router);
  app.use((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    res.status(error.status ?? error.statusCode ?? 500).json({ error: 'fallback', hasStatus: Object.hasOwn(error, 'status'), statusCode: error.statusCode ?? null });
  });
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const statusOnly = await sendPost(server, '/portal/api/purchase/pur_one/intent/start');
  assert.equal(statusOnly.status, 400);
  assert.deepEqual(JSON.parse(statusOnly.text), { error: 'fallback', hasStatus: false, statusCode: 400 });

  nextError = { status: 400 };
  const withStatus = await sendPost(server, '/portal/api/purchase/pur_one/intent/start');
  assert.equal(withStatus.status, 409);
  assert.deepEqual(JSON.parse(withStatus.text), { error: 'intent_refused', message: 'malformed request: body' });
});

test('createPurchaseStepLog uses its default flush interval when omitted', () => {
  const lines = [], timers = fakeTimers();
  const steps = createPurchaseStepLog({ logger: createLogger({ level: 'info', sink: (line) => lines.push(line) }), ...timers });
  steps.record({ purchaseId: 'pur_default_flush', timestampMs: 1770000000000, step: 'page-action-received', phase: 'complete', action: 'view' });
  assert.equal(lines.length, 0);
  assert.equal(timers.timers.size, 1);
  assert.equal([...timers.timers][0].ms, PURCHASE_STEP_FLUSH_MS);
  timers.fire();
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).purchaseId, 'pur_default_flush');
});

test('createPurchaseStepLog uses its default step buffer cap when omitted', () => {
  const lines = [], timers = fakeTimers();
  const steps = createPurchaseStepLog({ logger: createLogger({ level: 'info', sink: (line) => lines.push(line) }), ...timers });
  for (let i = 0; i < 99; i += 1) {
    steps.record({ purchaseId: 'pur_default_steps', timestampMs: 1770000000000 + i, step: 'page-action-received', phase: 'complete', action: `a${i}` });
  }
  assert.equal(lines.length, 0);
  steps.record({ purchaseId: 'pur_default_steps', timestampMs: 1770000000099, step: 'page-action-received', phase: 'complete', action: 'a99' });
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).steps.length, 100);
});

test('createPurchaseStepLog uses its default active purchase limit when omitted', () => {
  const lines = [], timers = fakeTimers();
  const steps = createPurchaseStepLog({ logger: createLogger({ level: 'info', sink: (line) => lines.push(line) }), ...timers });
  for (let i = 0; i < 256; i += 1) {
    steps.record({ purchaseId: `pur_${i}`, timestampMs: 1770000000000 + i, step: 'page-action-received', phase: 'complete', action: 'view' });
  }
  assert.equal(lines.length, 0);
  steps.record({ purchaseId: 'pur_256', timestampMs: 1770000000256, step: 'page-action-received', phase: 'complete', action: 'view' });
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).purchaseId, 'pur_0');
  steps.close();
  assert.equal(lines.length, 257);
});
