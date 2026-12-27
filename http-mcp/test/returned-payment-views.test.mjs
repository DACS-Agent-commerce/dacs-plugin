import assert from 'node:assert/strict';
import test from 'node:test';
import { SCOPES } from '../src/auth/scopes.mjs';
import { sellerData } from '../src/mcp/seller-content.mjs';
import { createMcpServerFactory } from '../src/mcp/server.mjs';
import { OperationError } from '../src/operations.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';
import { purchaseOperation } from './helpers/portal-world.mjs';
import { PUBLIC_ORIGIN, recordingLogger } from './helpers/relay-world.mjs';

const id = 'pur_relay';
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

async function post(t, services, action, expectedStatus = 200) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const router = createPortalRouter({ config, db, ...services, logger: recordingLogger() });
  const req = { method: 'POST', url: `/portal/api/purchase/${id}/${action}`, headers: { origin: PUBLIC_ORIGIN }, get(name) { return this.headers[name]; }, body: { token: 'test' } };
  let status = 200;
  const body = await new Promise((resolve, reject) => {
    router.handle(req, { set() {}, json: resolve, status(code) { status = code; return this; } }, reject);
  });
  assert.equal(status, expectedStatus, JSON.stringify(body));
  return body;
}

async function page(t, services) {
  const view = await post(t, services, 'view');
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
    t.after(() => { if (saved) Object.defineProperty(globalThis, key, saved); else Reflect.deleteProperty(globalThis, key); });
  }
  await import(`../public/portal/portal.js?view=${encodeURIComponent(t.name)}`);
  await flush();
  return { view, flow: document.getElementById('flow') };
}

test('a repeated cancellation gives the named review in chat', async t => {
  const services = purchase('cancelled', true);
  services.purchases.cancel = async () => ({ operation: services.purchases.portalOperation(), cancelled: true, message: `Already cancelled: ${id}.` });
  const { text, out } = await chat(t, services, 'cancel_wallet_handoff');
  assert.equal(text, review);
  assert.deepEqual(out, { operationId: id, status: 'cancelled', cancelled: true });
});

test('the wallet check holds a payment under review even without a restart hold', async t => {
  const services = purchase('payment_handoff', true);
  services.purchases.status = () => ({ recoveryHeld: false });
  services.shownPurchase = () => ({ status: 'payment_handoff', paymentReview: review });
  const body = await post(t, services, 'wallet-check', 409);
  assert.equal(body.error, 'recovery_held');
  assert.equal(body.message, review);
  assert.equal(Object.hasOwn(body, 'ready'), false);
});

const refuseTie = async () => { throw new OperationError('buyer_journal_tie_refused', 'outside-sample'); };

test('a journal refusal identifies an unrecorded wallet report', async t => {
  const services = purchase('payment_handoff', false);
  services.purchases.reportWalletResult = refuseTie;
  const report = await post(t, services, 'report', 503);
  assert.deepEqual(report, { error: 'not_configured', message: 'the wallet report is not recorded on this server',
    details: { reason: 'buyer_journal_tie_refused' } });
});

test('the page gives fixed journal guidance on a lane read', async t => {
  const services = purchase('payment_handoff', false);
  services.purchases.nativePaymentLaneRead = refuseTie;
  const read = await post(t, services, 'native-payment/readback', 409);
  assert.deepEqual(read, { error: 'buyer_journal_tie_refused',
    message: 'Nothing was sent by this step. Do not pay again. Try again later.' });
});

test('a payment recheck names the same purchase in both notices', async t => {
  const services = purchase('payment_handoff', true);
  services.restartCheck = { isHeld: () => true, recheck: async () => ({ outcome: 'payment_to_check' }) };
  const body = await post(t, services, 'protocol/recheck');
  assert.equal(body.verification.outcome, 'payment_to_check');
  assert.equal(body.paymentReview, review);
  assert.equal(body.paymentStatus, review);
});

test('a recheck that closes a readback link returns the saved review without another poll', async t => {
  const services = purchase('payment_handoff', false);
  const initial = services.purchases.portalOperation();
  Object.assign(initial, { kind: 'purchase', createdAt: new Date(Date.now() - 60000).toISOString(),
    handoffExpiresAt: new Date(Date.now() - 1000).toISOString() });
  let saved = initial;
  services.accounts.walletOwner = () => initial.accountId;
  services.operations = { getByHandoff: () => saved, history: () => [] };
  services.shownPurchase = ({ status }) => status === 'cancelled' ? { status, paymentReview: review } : { status };
  services.restartCheck = { isHeld: () => true, recheck: async () => {
    saved = { ...initial, status: 'cancelled' };
    return { outcome: 'payment_to_check' };
  } };
  const body = await post(t, services, 'protocol/recheck');
  assert.equal(body.linkClosed, true);
  assert.equal(body.status, 'cancelled');
  assert.equal(body.paymentReview, review);
  assert.equal(body.poll, undefined);
  assert.equal(body.approvalUrl, undefined);
});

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
    const services = purchase(status, true);
    const shown = services.shownPurchase, readback = status === 'payment_handoff';
    services.shownPurchase = () => ({ ...shown(), linkReadbackOnly: readback });
    services.purchases.portalOperation().handoffExpiresAt = new Date(Date.now() + (readback ? -60000 : 60000)).toISOString();
    const { view, flow } = await page(t, services);
    assert.equal(Boolean(view.linkReadbackOnly), readback);
    assert.ok(view.linkExpiresAt);
    assert.equal(view.paymentReview, review);
    assert.equal(view.status, status);
    assert.equal(flow.querySelector('[role=alert]')?.text, review);
    assert.ok(flow.text.startsWith('Payment review' + review), flow.text);
    assert.match(flow.text, /Listing hash/);
    assert.doesNotMatch(flow.text, /Check the order|Nothing was paid/);
    assert.doesNotMatch(flow.text, /Re-check DACS steps|report/i);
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
