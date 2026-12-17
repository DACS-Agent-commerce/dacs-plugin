import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { request } from 'node:http';
import { startHarness } from './helpers/harness.mjs';
import { switchOnHarness } from './helpers/switch-on-world.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';

const path = '/portal/api/stop-state';
test('the portal checks its stop file on every request and limits each origin client', async (t) => {
  const appOptions = { now: () => 60000 };
  const h = await startHarness({ configure: (config) => ({ ...config, rateLimitPerMinute: 100000 }), appOptions });
  t.after(() => h.close());
  const { h: enabled } = await switchOnHarness(t);
  for (const app of [h, enabled]) {
    const file = join(app.dataDir, 'KILL');
    for (const stopped of [false, true]) {
      if (stopped) writeFileSync(file, '');
      for (const [query, options] of [['', {}], ['?stopped=no', {}], ['', { body: 'ignored' }], ['', { headers: { extra: 'ignored' } }]]) {
        const response = await fetch(app.origin + path + query, { method: 'POST', ...options });
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await response.json(), { stopped });
      }
    }
    unlinkSync(file);
    chmodSync(app.dataDir, 0o755);
    assert.deepEqual(await (await fetch(app.origin + path, { method: 'POST' })).json(), { stopped: true });
    chmodSync(app.dataDir, 0o700);
  }
  const wrong = await fetch(h.origin + path, { method: 'POST', headers: { origin: 'https://other.invalid' } });
  assert.equal(wrong.status, 403);
  assert.deepEqual(await wrong.json(), { error: 'wrong_origin' });
  const post = (localAddress) => new Promise((resolve, reject) => {
    request(h.origin + path, { method: 'POST', localAddress }, (r) => {
      let body = '';
      r.on('data', (chunk) => { body += chunk; }).on('end', () => resolve([r.statusCode, JSON.parse(body).error]));
    }).on('error', reject).end();
  });
  for (let i = 0; i < 600; i++) assert.equal((await post('127.0.0.2'))[0], 200);
  assert.deepEqual(await post('127.0.0.2'), [429, 'rate_limited']);
  assert.equal((await post('127.0.0.3'))[0], 200);
  for (const stopped of [null, () => { throw Error(); }, async () => { throw Error(); }, async () => 'false']) {
    const app = await startHarness({ appOptions: { routerFactories: { portal: (args) => createPortalRouter({ ...args, stopped }) } } });
    t.after(() => app.close());
    assert.deepEqual(await (await fetch(app.origin + path, { method: 'POST' })).json(), { stopped: true });
  }
  const { createStopStateReader } = await import('../public/portal/embedded-wallet/stop-state.mjs');
  for (const status of [403, 429]) assert.equal(await createStopStateReader({ fetchImpl: () => Response.json({ stopped: false }, { status }) })(), true);
});

test('held payments and unsupported proof requests show only fixed review wording', async (t) => {
  const { messages } = await import('./helpers/tp1-messages.mjs');
  const w = await messages(t);
  for (const [method, tx] of [['getWeb2IdentityProofPayload'], ['addGithubIdentity'], ['sendTransaction', { content: { type: 'native' } }],
    ['sendTransaction', { kind: 'devnet-agreement-storage-create' }], ['sendTransaction', { content: { type: 'storageProgram' } }]]) {
    const { error } = await w.call(method, { ...tx, text: 'untrusted' });
    assert.equal(error.code, method === 'sendTransaction' ? 'held_for_review' : 'unsupported');
    assert.ok(error.message.includes('The external security review is on hold.'));
    assert.ok(!error.message.includes('untrusted'));
  }
});
