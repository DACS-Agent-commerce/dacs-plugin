import assert from 'node:assert/strict';
import test from 'node:test';
import './helpers/lift-purchase-hold.mjs';

const { canReleaseRetired } = await import('../src/sdk/purchase-refusals.mjs');
const { releaseWorld } = await import('./helpers/stranded-agreement.mjs');
const { chainOver, fetchedPurchase, marks, post, signedTransfer, wait } = await import('./helpers/spent-request.mjs');

test('the retirement flag matches the installed client on a proven spent request', async t => {
  const w = await releaseWorld(t, { settings: { intentApproval: 'on' } });
  const chain = chainOver(w), buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer);
  const { operationId } = purchase;
  const record = () => w.h.app.services.switchOn.delivery.releaseRecord({ accountId: buyer.accountId, operationId });
  assert.equal(record().delivery.state, 'claimed');
  assert.equal((await purchase.plan()).stage, 'handoff-issued');
  // The host checks history at the planned number. The client can also read the current number independently.
  chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
  chain.include(signedTransfer(buyer.user.wallet, purchase.planned + 1), 16);
  const read = w.node.fetch;
  w.node.fetch = async (input, init) => {
    if (!init?.body) {
      assert.equal(new URL(input instanceof Request ? input.url : input).pathname, '/storage-program/' + purchase.address);
      assert.equal(chain.records[purchase.address], undefined);
      return Response.json({ success: false }, { status: 404 });
    }
    const { message, data } = JSON.parse(init.body).params[0];
    if (message !== 'getAddressNonce') return read(input, init);
    const latest = chain.rows.find(row => row.content.from === data.address);
    return Response.json({ result: 200, response: latest?.content.nonce ?? 0, require_reply: false, extra: null });
  };
  wait(w);
  const answer = await post(w, purchase, 'decline', { page: 'agreement' });
  assert.deepEqual([answer.http, answer.status, answer.ended?.state], [200, 'cancelled', 'ended']);
  assert.equal(marks(w, purchase).at(-1).state, 'retired');
  assert.equal(record().delivery.state, 'retired');
  assert.equal(typeof canReleaseRetired, 'boolean');
  const { purchaseId, ...release } = answer.walletRelease;
  assert.equal(purchaseId, operationId);
  assert.deepEqual(release, { state: canReleaseRetired ? 'free' : 'fetched-not-freed' });
  assert.equal((await purchase.plan()).stage, canReleaseRetired ? 'denied-unsigned' : 'handoff-issued');
  const view = await post(w, purchase, 'view');
  assert.equal(view.http, 200);
  assert.deepEqual([view.delivery.state, view.delivery.retirement, view.delivery.canProveUnused, view.delivery.canReleaseRetired],
    ['claimed', 'retired', false, canReleaseRetired]);
});
