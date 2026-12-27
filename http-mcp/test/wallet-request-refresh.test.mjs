import test from 'node:test';
import assert from 'node:assert/strict';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';
import { messages } from './helpers/tp1-messages.mjs';
import { purchaseWallet } from './helpers/purchase-wallet.mjs';
import { createEffect } from './helpers/wallet-check.mjs';

for (const profile of ['testnet-tp1', 'devnet-agreement']) {
  for (const kind of ['pay', 'create']) {
    test(`${profile} ${kind} reads the current purchase after consent`, async t => {
      const w = await transactionWallet(t, kind, { profile });
      try {
        const reads = [];
        w.onConsent = () => {
          w.walletCheck = id => {
            reads.push(id);
            return { id, ready: false };
          };
        };
        const answer = await w.send();
        assert.equal(answer.error?.code, 'approval_consumed');
        assert.deepEqual(reads, ['purchase']);
        assert.deepEqual([w.inputs, w.confirms, w.posts], [[], [], []]);
      } finally { w.restore(); }
    });
  }
}

test('message approval needs an exact answer for the requested purchase', async t => {
  const w = await messages(t);
  const reads = [];
  w.walletCheck = id => {
    reads.push(id);
    return { id: 'another', ready: true };
  };
  assert.equal((await w.sign()).error?.code, 'approval_consumed');
  assert.deepEqual(reads, ['purchase']);
  assert.deepEqual([w.signatures, w.sent], [[], []]);
});

test('the purchase helper checks the reviewed step and the exact payment on each request', async t => {
  const view = { id: 'order', termsHash: 'terms', terms: { listing: { contentHash: 'listing' }, buyer: { wallet: 'buyer' } } };
  const h = { origin: 'https://portal.invalid', app: { services: { purchases: { portalOperation: () => view } } } };
  const wallet = {
    getPublicAccount: () => ({ address: 'buyer' }),
    async request({ effect }) {
      assert.equal(await effect.approvalRefresh(), true);
      assert.equal(effect.approval(), true);
      return { success: true, data: { signature: 'fixture' } };
    },
  };
  const calls = [];
  let reply = { id: 'order', ready: true }, status = 200;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, h.origin + '/portal/api/purchase/order/wallet-check');
    calls.push(JSON.parse(init.body));
    return Response.json(reply, { status });
  });
  const { sign, payment } = purchaseWallet(h, wallet, 'order', 'link');
  const bound = { id: 'order', termsHash: 'terms', contentHash: 'listing', wallet: 'buyer' };
  const plan = { agreementMessage: 'message', agreementHash: 'draft', anchorMessage: 'anchor' };
  await sign('identity', 'identity');
  await sign(plan.agreementMessage, 'agreement', plan);
  await sign('approve', 'approval', { challengeId: 'challenge', expiresAt: 'expiry' });
  const payload = { content: { type: 'native', from: 'buyer' } }, effect = payment(payload);
  assert.equal(await effect.approvalRefresh(), true);
  assert.deepEqual(calls, [
    { token: 'link', signature: { ...bound, step: 'identity', message: 'identity' } },
    { token: 'link', agreement: { ...bound, ...plan } },
    { token: 'link', approval: { ...bound, message: 'approve', challengeId: 'challenge', expiresAt: 'expiry' } },
    { token: 'link', signature: { ...bound, step: 'payment', payload } },
  ]);
  for (const answer of [{ id: 'order', ready: false }, { id: 'other', ready: true }, { ...reply, extra: true }, null]) {
    reply = answer;
    assert.equal(await effect.approvalRefresh(), false);
  }
  status = 409;
  reply = { id: 'order', ready: true };
  assert.equal(await effect.approvalRefresh(), false);
  assert.equal(calls.length, 9);
});

test('a direct CREATE reads its saved claim again after the prompt', async t => {
  const w = await transactionWallet(t, 'create');
  try {
    const claim = { state: 'claimed', retirement: null }, checked = [];
    const effect = createEffect('purchase', {
      checkChallenge(id) { checked.push(id); },
      forOperation(id) { return id === 'purchase' ? claim : null; },
      effectAuthority(id) { return { ok: id === 'purchase' && claim.state === 'claimed' }; },
    });
    assert.equal(await effect.approvalRefresh(), true);
    w.onConsent = () => { claim.retirement = 'pending-retirement'; };
    assert.equal((await w.send(effect)).error?.code, 'approval_consumed');
    assert.deepEqual(checked, ['purchase', 'purchase']);
    assert.deepEqual([w.inputs, w.confirms, w.posts], [[], [], []]);
  } finally { w.restore(); }
});
