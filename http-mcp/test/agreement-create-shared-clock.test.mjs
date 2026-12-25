// Through public/portal-intent/start.mjs, the intent gate, the Agreement stage and runStart receive the exact
// same clock function, and moving Date.now once moves both the stage and the gate at the real challenge expiry.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createDirectDriver } from './helpers/create-journal-driver.mjs';
import { openServedPage } from './helpers/served-start.mjs';
import { recordedClocks, resetRecordedClocks } from './helpers/agreement-request-page.mjs';

const { createDescriptorStore } = await import('../public/portal/agreement-create-descriptor.mjs');

const helperUrl = new URL('./helpers/agreement-request-page.mjs', import.meta.url).href;
const INTERCEPTED = new Set(['./gate.mjs', './create-stage.mjs', './start-flow.mjs']);
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes('shared-clock=identity') && INTERCEPTED.has(specifier)) {
      return { url: helperUrl, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

const saved = (d, id) => createDescriptorStore({ indexedDB: d.indexedDB }).read(id);
const jobFor = (base, digit) => ({ jobId: base.input.view.terms.protocol.jobId.replace(/.$/, digit) });

test('start.mjs gives the gate, the Agreement stage and runStart the exact same clock function', async (t) => {
  resetRecordedClocks();
  const realDateNow = Date.now;
  let pageNow = realDateNow();
  Date.now = () => pageNow;
  t.after(() => { Date.now = realDateNow; });

  const d = await createDirectDriver(t, { clock: { now: () => pageNow } });
  const watchedStart = await import('../public/portal-intent/start.mjs?shared-clock=identity');
  const w = await openServedPage(t, d, { module: watchedStart });
  const p = await d.seedPurchase();
  const result = await w.click(p);
  assert.equal(result.outcome, 'submitted');

  assert.equal(typeof recordedClocks.gate, 'function', 'start.mjs passes a clock function to createIntentGate');
  assert.equal(typeof recordedClocks.stage, 'function', 'start.mjs passes a clock function to createStage5');
  assert.equal(typeof recordedClocks.runStart, 'function', 'start.mjs passes a clock function to runStart');
  assert.strictEqual(recordedClocks.gate, recordedClocks.stage, 'the gate and the stage share one clock function');
  assert.strictEqual(recordedClocks.stage, recordedClocks.runStart, 'the stage and runStart share one clock function');

  pageNow += 12_345;
  assert.deepEqual([recordedClocks.gate(), recordedClocks.stage(), recordedClocks.runStart()], [pageNow, pageNow, pageNow]);
});

test('moving the page clock once moves both the stage and the gate at the real challenge expiry', async (t) => {
  const realDateNow = Date.now;
  const serverNow = realDateNow();
  let pageNow = serverNow;
  let nextReads = [];
  Date.now = () => (nextReads.length > 0 ? nextReads.shift() : pageNow);
  t.after(() => { Date.now = realDateNow; });

  const d = await createDirectDriver(t, { clock: { now: () => pageNow } });
  const w = await openServedPage(t, d);
  let onChallenge = null;
  const pageFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = await pageFetch(input, init);
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/agreement-create/challenge') && onChallenge) {
      const cloned = response.clone();
      const body = await cloned.json();
      assert.equal(typeof body.expiresAt, 'string');
      assert.equal(new Date(Date.parse(body.expiresAt)).toISOString(), body.expiresAt);
      onChallenge(Date.parse(body.expiresAt));
    }
    return response;
  };

  // At expiry minus 1 ms, both the stage and the gate accept the real challenge and send once.
  const first = await d.seedPurchase();
  onChallenge = (expiresMs) => { pageNow = expiresMs - 1; };
  const ok = await w.click(first);
  assert.equal(ok.outcome, 'submitted');
  assert.deepEqual([d.claimRequests.length, d.signEvents.length, d.node.broadcasts.length], [1, 1, 1]);

  // At the exact challenge expiry, the stage refuses before any claim POST, signature or descriptor commit.
  pageNow = serverNow;
  const second = await d.seedPurchase(jobFor(first, first.input.view.terms.protocol.jobId.endsWith('1') ? '2' : '1'));
  onChallenge = (expiresMs) => { pageNow = expiresMs; };
  await assert.rejects(w.click(second), (error) => error.field === 'expiry');
  assert.deepEqual([d.claimRequests.length, d.signEvents.length, d.node.broadcasts.length], [1, 1, 1]);
  assert.equal(await saved(d, second.id), null);

  // Moving the clock from expiry minus 1 ms (stage check) to exact expiry (gate check) refuses in the gate too.
  pageNow = serverNow;
  const third = await d.seedPurchase(jobFor(first, first.input.view.terms.protocol.jobId.endsWith('3') ? '4' : '3'));
  onChallenge = (expiresMs) => {
    nextReads = [expiresMs - 1];
    pageNow = expiresMs;
  };
  await assert.rejects(w.click(third), (error) => error.field === 'expiry');
  assert.deepEqual([d.claimRequests.length, d.signEvents.length, d.node.broadcasts.length], [1, 1, 1]);
  assert.equal(await saved(d, third.id), null);
});
