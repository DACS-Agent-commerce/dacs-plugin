import assert from 'node:assert/strict';
import test from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import { autoAdvancePortalSource } from '../src/portal/auto-advance-assets.mjs';
import { readFileSync } from 'node:fs';
import { fakeDocument, Node } from './helpers/portal-auto-dom.mjs';
import { purchasePageRoute } from './helpers/purchase-page-route.mjs';
import { testClock } from './helpers/relay-world.mjs';

test('the automatic entry supplies one local CREATE predicate and checks disposal on signature approval', () => {
  const plain = readFileSync(new URL('../public/portal/portal.js', import.meta.url), 'utf8');
  const automatic = autoAdvancePortalSource(plain);
  assert.equal(plain.split('const canApproveCreate = undefined;').length, 2);
  assert.equal(automatic.split('const canApproveCreate=(v)=>').length, 2);
  assert.equal(automatic.split('return active && !purchaseAuto.disposed &&').length, 2);
});

const id = 'purchase', wallet = '0x' + 'ab'.repeat(32);
const terms = { buyer: { wallet }, listing: { contentHash: 'a'.repeat(64) }, price: { amount: '1' }, seller: {},
  network: 'testnet', domain: { mode: 'simulated-fixture', network: 'testnet' } };
const bundle = { message: 'fixture bundle', anchorMessage: 'fixture anchor', bundleHash: sha256Hex(id) };

for (const [boundary, offset, expected] of [['offer', -1, 2], ['offer', 1, 2], ['link', -1, 2], ['link', 1, 0]]) {
  test(`completion signatures one millisecond ${offset < 0 ? 'before' : 'after'} the ${boundary} deadline`, async t => {
    const clock = testClock(), offer = clock.now() + 60_000;
    t.mock.method(Date, 'now', clock.now);
    const route = await purchasePageRoute(t, { id, terms, termsHash: sha256Hex(JSON.stringify(terms)), clock, offer,
      status: 'settled_verified', protocol: { stage: 'awaiting-countersignature', bundle } });
    const submissions = [], messages = [], checks = [];
    route.purchases.portalEvidence = operation => ({ receipt: { txHash: sha256Hex('payment'), verifiedAt: clock.now() },
      protocol: { stage: operation.state.protocol.stage, layers: {} } });
    route.purchases.completionRequest = async ({ operationId, token }) => {
      const operation = route.operations.getByHandoff(operationId, token);
      const { message, anchorMessage, bundleHash } = operation.state.protocol.bundle;
      return { operation, request: { bundleMessage: message, anchorMessage, bundleHash } };
    };
    route.purchases.completionCountersign = async ({ operationId, bundleSignature, anchorSignature }) => {
      submissions.push([bundleSignature, anchorSignature]);
      return { operation: route.operations.transition(operationId, 'settled_verified', 'settled_verified',
        { state: { protocol: { stage: 'completed', bundle: { ...bundle, buyerSignature: bundleSignature, anchorSignature } } } }) };
    };
    // For the last case the live link expires locally while the first check returns.
    clock.at = boundary === 'offer' ? offer + offset : offer + 60_000 - 1;
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    const document = fakeDocument(), window = new EventTarget();
    window.demos = { async request({ method, params }) {
      if (method === 'connect') return { address: wallet };
      assert.equal(method, 'sign');
      messages.push(params[0]);
      return sha256Hex(params[0]);
    } };
    const storage = { getItem: () => null, setItem() {}, removeItem() {} };
    const globals = { document, window, Node, localStorage: storage, sessionStorage: storage, history: { replaceState() {} },
      location: new URL('/portal/purchase/' + id + '#t=' + route.token, route.origin) };
    for (const [key, value] of Object.entries(globals)) {
      const saved = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { value, configurable: true });
      t.after(() => { if (saved) Object.defineProperty(globalThis, key, saved); else Reflect.deleteProperty(globalThis, key); });
    }
    t.mock.method(globalThis, 'fetch', async (path, options) => {
      const response = await route.fetch(path, options);
      if (path.endsWith('/wallet-check')) {
        checks.push([JSON.parse(options.body).signature.step, response.status, await response.clone().json()]);
        if (boundary === 'link' && offset > 0) elapsed = 2;
      }
      return response;
    });
    const flow = document.getElementById('flow'), rendered = Promise.withResolvers();
    flow.replaceChildren = (...children) => { Node.prototype.replaceChildren.call(flow, ...children); rendered.resolve(); };
    const timer = setTimeout(() => rendered.reject(new Error('Purchase page did not render')), 5000);
    try {
      await import(`../public/portal/portal.js?completion=${boundary}${offset}`);
      await rendered.promise;
    } finally { clearTimeout(timer); }
    await document.getElementById('connect').fire('click');
    const button = flow.querySelector('[id=dacs-countersign]');
    assert.ok(button, flow.text);
    await button.fire('click');
    const log = document.getElementById('log').text;
    assert.deepEqual(checks, ['bundle', 'bundleAnchor'].slice(0, expected || 1).map(step => [step, 200, { id, ready: true }]), log);
    assert.deepEqual(messages, [bundle.message, bundle.anchorMessage].slice(0, expected), log);
    assert.deepEqual(submissions, expected ? [[sha256Hex(bundle.message), sha256Hex(bundle.anchorMessage)]] : [], log);
    if (!expected) assert.match(log, /saved step expired/);
  });
}
