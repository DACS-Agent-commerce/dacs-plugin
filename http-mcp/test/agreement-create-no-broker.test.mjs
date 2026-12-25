// The purchase page and its Start module use the purchase-scoped Agreement CREATE journal route and load no
// broker module: neither the resolved module graph during a served Start nor the served portal assets import any
// broker module, and the old broker asset path is not served.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createDirectDriver } from './helpers/create-journal-driver.mjs';
import { openServedPage } from './helpers/served-start.mjs';

const loadedSpecifiers = [];
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes('/public/portal/') || context.parentURL?.includes('/public/portal-intent/')) {
      loadedSpecifiers.push(specifier);
    }
    return next(specifier, context);
  },
});

const BROKER_IMPORT = /\b(?:import|from)\s*(?:\(\s*)?['"][^'"]*broker[^'"]*['"]/i;

test('the served purchase page and Start module load no broker module during an Agreement CREATE', async (t) => {
  loadedSpecifiers.length = 0;
  const d = await createDirectDriver(t);
  const startModule = await import('../public/portal-intent/start.mjs?no-broker=1');
  const w = await openServedPage(t, d, { module: startModule });
  const p = await d.seedPurchase();
  const result = await w.click(p);
  assert.equal(result.outcome, 'submitted');

  // The CREATE journal went through the purchase-scoped route.
  const ops = d.journalRequests.map(({ op }) => op);
  assert.ok(ops.includes('get') && ops.includes('put'), JSON.stringify(ops));
  assert.ok(d.journalRequests.every(({ path }) => path === `/portal/api/purchase/${p.id}/agreement-create/journal`));

  // No module loaded by the page or Start module is a broker module.
  assert.ok(loadedSpecifiers.length > 0, 'module resolution was observed');
  const brokerLoads = loadedSpecifiers.filter((spec) => /broker/i.test(spec));
  assert.deepEqual(brokerLoads, [], `unexpected broker module import: ${JSON.stringify(brokerLoads)}`);
  assert.deepEqual(w.posts.filter((path) => /broker/i.test(path)), []);

  // The served portal and intent modules carry no broker import, and the removed broker asset is 404.
  const servedAssets = [
    '/portal/assets/portal.js',
    '/portal/assets/embedded-wallet-bridge.mjs',
    '/portal/assets/intent/start.mjs',
    '/portal/assets/intent/create-stage.mjs',
    '/portal/assets/intent/start-flow.mjs',
    '/portal/assets/intent/gate.mjs',
  ];
  for (const asset of servedAssets) {
    const response = await fetch(`${d.publicOrigin}${asset}`);
    assert.equal(response.status, 200, asset);
    const body = await response.text();
    assert.equal(BROKER_IMPORT.test(body), false, `${asset} must not import a broker module`);
  }
  const missingBroker = await fetch(`${d.publicOrigin}/portal/assets/offline-agreement-broker.mjs`);
  assert.equal(missingBroker.status, 404);
});
