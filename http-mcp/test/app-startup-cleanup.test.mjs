import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.mjs';
import { loadConfig } from '../src/config.mjs';
import { createAgreementCreateEvidenceRouter } from '../src/portal/agreement-create-evidence.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { PURCHASE_POLL_DRAIN_MS } from '../src/portal/purchase-poll.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { createLogger } from '../src/util/log.mjs';

function trackTimers(t, schedule, cancel, unref = () => {}) {
  const active = new Set();
  t.mock.method(globalThis, schedule, () => {
    const timer = { unref };
    active.add(timer);
    return timer;
  });
  t.mock.method(globalThis, cancel, (timer) => { active.delete(timer); });
  return active;
}

function startup(t, { unref, drainPurchasePolls, routerError } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'app-startup-'));
  const config = loadConfig({
    DACS_DATA_DIR: dataDir,
    DACS_PUBLIC_ORIGIN: 'https://app.invalid',
    DACS_AUTH_MODE: 'external',
    DACS_OAUTH_ISSUER: 'https://issuer.invalid',
  });
  const steps = [];
  const logger = createLogger({ level: 'info', sink(line) {
    const entry = JSON.parse(line);
    if (entry.event === 'purchase_timeline') steps.push(...entry.steps);
  } });
  const timeouts = trackTimers(t, 'setTimeout', 'clearTimeout');
  const intervals = trackTimers(t, 'setInterval', 'clearInterval', unref);
  let database;
  t.after(() => {
    if (database?.isOpen) database.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function portal({ db, timeline }) {
    database = db;
    assert.equal(db.isOpen, true);
    timeline.record({ purchaseId: 'example', step: 'started' });
    assert.equal(timeouts.size, 1);
    if (routerError) throw routerError;
    return Object.assign(() => {}, { drainPurchasePolls });
  }

  const options = { config, logger, routerFactories: { portal, agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter }, fetchImpl: () => assert.fail('unexpected fetch') };
  function state() {
    return { open: database.isOpen, timeouts: timeouts.size, intervals: intervals.size, steps: [...steps] };
  }
  return { options, state };
}

const closed = { open: false, timeouts: 0, intervals: 0, steps: [{ step: 'started' }] };

test('portal construction failure closes the database and flushes the pending purchase step', async (t) => {
  const routerError = new Error('portal construction failed');
  const { options, state } = startup(t, { routerError });
  await assert.rejects(createApp(options), (error) => error === routerError);
  assert.deepEqual(state(), closed);

  assert.ok(existsSync(options.config.databasePath));
  const reopened = openDatabase(options.config.databasePath);
  try {
    reopened.exec('BEGIN IMMEDIATE; ROLLBACK');
  } finally {
    reopened.close();
  }
});

test('startup preserves the original error and completes cleanup when draining fails', async (t) => {
  const startupError = new Error('purge timer failed');
  const drainPurchasePolls = t.mock.fn(async () => { throw new Error('drain failed'); });
  const { options, state } = startup(t, { unref() { throw startupError; }, drainPurchasePolls });
  await assert.rejects(createApp(options), (error) => error === startupError);
  assert.equal(drainPurchasePolls.mock.callCount(), 1);
  assert.deepEqual(state(), closed);
});

test('successful startup keeps the database, timeline and purge interval live until close', async (t) => {
  const drainPurchasePolls = t.mock.fn(async ({ timeoutMs }) => {
    assert.equal(timeoutMs, PURCHASE_POLL_DRAIN_MS);
    assert.deepEqual(state(), { open: true, timeouts: 1, intervals: 0, steps: [] });
    return true;
  });
  const { options, state } = startup(t, { drainPurchasePolls });
  const app = await createApp(options);
  assert.deepEqual(state(), { open: true, timeouts: 1, intervals: 1, steps: [] });
  const closing = app.close();
  const started = drainPurchasePolls.mock.callCount();
  await closing;
  assert.equal(started, 1, 'close starts draining immediately');
  assert.equal(drainPurchasePolls.mock.callCount(), 1);
  assert.deepEqual(state(), closed);
});

test('startup rejects conflicting switches before opening a database or timer', async (t) => {
  const { options } = startup(t);
  const config = { ...options.config, intentApproval: 'on', portalAutoAdvance: 'on' };
  await assert.rejects(createApp({ ...options, config }), /DACS_INTENT_APPROVAL=on and DACS_PORTAL_AUTO_ADVANCE=on/);
  assert.equal(existsSync(config.databasePath), false);
  assert.equal(setTimeout.mock.callCount(), 0);
  assert.equal(setInterval.mock.callCount(), 0);
});
