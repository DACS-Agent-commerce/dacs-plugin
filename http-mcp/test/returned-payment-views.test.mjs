import assert from 'node:assert/strict';
import test from 'node:test';
import { SCOPES } from '../src/auth/scopes.mjs';
import { sellerData } from '../src/mcp/seller-content.mjs';
import { createMcpServerFactory } from '../src/mcp/server.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';
import { purchaseOperation } from './helpers/portal-world.mjs';
import { PUBLIC_ORIGIN, recordingLogger } from './helpers/relay-world.mjs';

const id = 'op-relay';
const review = `A payment was found for purchase ${id} and needs to be checked. Do not pay again.`;
const config = { publicOrigin: PUBLIC_ORIGIN };

function purchase(status, found, outcome = 'pending') {
  const operation = purchaseOperation(id, status);
  Object.assign(operation.terms, {
    network: 'testnet', rail: 'demos-native:DEM', protocol: {},
    listing: { listingId: 'listing', version: 1, contentHash: 'a'.repeat(64) },
    price: { amount: '1', amountOs: '1000000000' },
  });
  const held = status === 'payment_handoff';
  const shownPurchase = () => ({
    status, ...(held ? { held, outcomeUnknown: true, paymentUnknown: true } : { recordedOrderEnded: true }),
    ...(found ? { paymentReview: review } : {}),
  });
  const purchases = {
    portalOperation: () => operation,
    portalEvidence: () => ({ protocol: { stage: 'agreement-anchored', layers: {}, nativePayment: {}, next: 'Check the order.' } }),
    status: () => ({ operation, history: [], recoveryHeld: held, approvalUrl: `${PUBLIC_ORIGIN}/portal/purchase/${id}` }),
    verifyDeal: async () => ({ operation, verification: { outcome } }),
  };
  return { purchases, shownPurchase, accounts: { resolveFromToken: () => ({ id: operation.accountId }) } };
}

async function chat(t, services, tool) {
  const server = createMcpServerFactory({ config, services, logger: recordingLogger() })();
  t.after(() => server.close());
  const authInfo = { scopes: [SCOPES.ACCOUNT_READ, SCOPES.PURCHASES_WRITE], extra: { issuer: 'test', subject: 'test' } };
  const reply = await server._registeredTools[tool].handler({ operationId: id }, { http: { authInfo } });
  assert.equal(reply.isError, undefined, reply.content[0].text);
  return { out: reply.structuredContent, text: reply.content[0].text };
}

async function page(t, services) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const router = createPortalRouter({ config, db, ...services, logger: recordingLogger() });
  const req = { method: 'POST', url: `/portal/api/purchase/${id}/view`, headers: {}, body: { token: 'test' } };
  const view = await new Promise((resolve, reject) => {
    router.handle(req, { set() {}, json: resolve, status: code => { throw new Error(`View status ${code}`); } }, reject);
  });
  const document = fakeDocument();
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const globals = {
    document, Node, sessionStorage: storage, localStorage: storage,
    location: new URL(`https://portal.example/portal/purchase/${id}#t=example`),
    history: { replaceState() {} }, window: { demos: { request: assert.fail }, addEventListener() {} },
    fetch: async path => Response.json(path.endsWith('/profile') ? { writes: 'off' } : view),
  };
  for (const [key, value] of Object.entries(globals)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => { if (saved) Object.defineProperty(globalThis, key, saved); else delete globalThis[key]; });
  }
  await import(`../public/portal/portal.js?view=${encodeURIComponent(t.name)}`);
  await flush();
  return { view, flow: document.getElementById('flow') };
}

for (const status of ['payment_handoff', 'cancelled']) {
  for (const tool of ['get_purchase_status', 'verify_deal']) {
    test(`${tool} leads with the saved payment review for ${status}`, async t => {
      const { out, text } = await chat(t, purchase(status, true), tool);
      assert.equal(out.status, status);
      assert.equal(out.next, review);
      assert.equal(out.protocol.next, review);
      assert.equal(out.approvalUrl, null);
      assert.ok(text.startsWith(`Purchase ${id}: ${status}. ${review}`), text);
      assert.doesNotMatch(text, /Payment status: unknown|Check the order/);
      if (tool === 'verify_deal') assert.deepEqual(out.verification.outcome, sellerData('pending'));
    });
  }
  test(`verification keeps the payment_to_check outcome and shows one named review for ${status}`, async t => {
    const { out, text } = await chat(t, purchase(status, true, 'payment_to_check'), 'verify_deal');
    assert.equal(out.verification.outcome, 'payment_to_check');
    assert.equal(out.next, review);
    assert.ok(text.includes(review), text);
    assert.equal(text.split('A payment was found').length, 2);
  });
  test(`the ${status} page shows the payment review and terms without action buttons`, async t => {
    const { view, flow } = await page(t, purchase(status, true));
    assert.equal(view.paymentReview, review);
    assert.equal(view.status, status);
    assert.equal(flow.querySelector('[role=alert]')?.text, review);
    assert.ok(flow.text.startsWith('Payment review' + review), flow.text);
    assert.match(flow.text, /Listing hash/);
    assert.doesNotMatch(flow.text, /Check the order|Nothing was paid/);
    assert.equal(flow.querySelectorAll('button').length, 0);
  });
}

test('a held purchase without a review keeps its unknown status and page recheck', async t => {
  const services = purchase('payment_handoff', false);
  const status = await chat(t, services, 'get_purchase_status');
  const verification = await chat(t, services, 'verify_deal');
  assert.match(status.out.next, /The purchase stays held/);
  assert.equal(status.out.approvalUrl, `${PUBLIC_ORIGIN}/portal/purchase/${id}`);
  assert.match(verification.text, /Payment status: unknown. Do not pay again/);
  const { view, flow } = await page(t, services);
  assert.equal(Object.hasOwn(view, 'paymentReview'), false);
  assert.match(flow.text, /The purchase stays held/);
  assert.match(flow.querySelector('button').text, /Re-check/);
});
