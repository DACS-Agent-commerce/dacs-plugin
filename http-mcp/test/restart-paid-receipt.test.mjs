import test from 'node:test';
import assert from 'node:assert/strict';
import { CHAIN_UNPROVEN_TEXT } from '../src/sdk/purchase-refusals.mjs';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';

test('a paid receipt shows the network check result on recheck and clears it on a verified reply', async (t) => {
  const document = fakeDocument(), window = new Node('window'), requests = [];
  const storage = { getItem: () => null, setItem() {}, removeItem() {} };
  const receipt = { txHash: 'a'.repeat(64), blockNumber: 41, verifiedAt: new Date(0).toISOString() };
  const view = { id: 'TEST', status: 'settled_verified', termsHash: 'b'.repeat(64),
    terms: { buyer: { wallet: 'buyer' }, seller: { payee: 'seller' }, price: { amount: '1', amountOs: '1000000000' },
      listing: { listingId: 'listing', version: 1, contentHash: 'c'.repeat(64) } },
    evidence: { receipt, protocol: { stage: 'service-delivered', layers: {}, next: 'Check the delivery.' } } };
  let reply;
  const fetch = async (path) => {
    if (path.endsWith('/profile')) return Response.json({ writes: 'off' });
    requests.push(path);
    return Response.json(path.endsWith('/view') ? view : { ...view, ...reply });
  };
  window.demos = { request: t.mock.fn() };
  const globals = { document, window, Node, fetch, localStorage: storage, sessionStorage: storage,
    location: { pathname: '/portal/purchase/TEST', hash: '#t=TEST' }, history: { replaceState() {} } };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key); });
    Object.assign(globalThis, { [key]: value });
  }
  await import('../public/portal/portal.js');
  await flush();
  const flow = document.getElementById('flow');
  const checkReceipt = (reason) => {
    assert.ok(flow.text.includes(receipt.txHash), flow.text);
    assert.ok(flow.text.includes('Check the delivery.'));
    assert.deepEqual(flow.querySelectorAll('p[role="status"]').map(node => node.text), reason ? [reason] : []);
    assert.deepEqual(flow.querySelectorAll('button').map(button => button.text), ['Re-check DACS steps']);
  };
  checkReceipt();
  const recheck = () => flow.querySelector('button[id="dacs-recheck"]').fire('click');
  reply = { verification: { outcome: 'chain_unproven' }, paymentStatus: CHAIN_UNPROVEN_TEXT };
  await recheck();
  checkReceipt(CHAIN_UNPROVEN_TEXT);
  reply = { verification: { outcome: 'verified' }, paymentStatus: 'Payment verified' };
  await recheck();
  checkReceipt();
  reply = { verification: { outcome: 'chain_unproven' } };
  await recheck();
  checkReceipt();
  const path = '/portal/api/purchase/TEST';
  assert.deepEqual(requests, [path + '/view', ...Array(3).fill(path + '/protocol/recheck')]);
  assert.equal(window.demos.request.mock.callCount(), 0);
});
