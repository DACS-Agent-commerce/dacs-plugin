// The wallet of a purchase that ended because its fetched request is spent: the installed client keeps it, and a client that takes the
// record state `retired` frees it for the next purchase. Over the enabled app, its routes, its tools and its database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { releaseWorld, strandedAgreement } = await import('./helpers/stranded-agreement.mjs');
const { TRIES, chainOver, fetchedPurchase, marks, post, signedTransfer, takesRetired, wait } = await import('./helpers/spent-request.mjs');
const { createLaneView, walletLane } = await import('../src/portal/agreement-create-lane.mjs');

const PROVEN = 'This purchase has ended and nothing was paid. A wallet fetched its request, but it can no longer be recorded: another transaction from that wallet used its account number.';
const keptText = id => `A wallet fetched the request of purchase ${id}. That request can no longer be recorded, but this version of the server cannot free the wallet from it yet, so this wallet stays locked.`;

async function world(t, options) {
  const w = await releaseWorld(t, { settings: { intentApproval: 'on' }, ...options }), chain = chainOver(w);
  return { w, chain, record: (buyer, { operationId }) => w.h.app.services.switchOn.delivery.releaseRecord({ accountId: buyer.accountId, operationId }),
    /** A purchase of a new buyer whose fetched request another transaction of the same wallet has spent. */
    async spent(options) {
      const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer, options);
      chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
      wait(w);
      return { buyer, purchase };
    } };
}

test('the installed client keeps the wallet of a purchase that ended on proof, and the page and the tools say so', async t => {
  const { w, record, spent } = await world(t), { buyer, purchase } = await spent(), { operationId } = purchase;
  const fetched = record(buyer, purchase);
  assert.equal(fetched.delivery.state, 'claimed');
  const kept = { state: 'fetched-not-freed', purchaseId: operationId };
  const ended = await TRIES['a No'](w, buyer, purchase);
  assert.deepEqual([ended.status, ended.ended, ended.walletRelease], ['cancelled', { state: 'ended', text: `${PROVEN} ${keptText(operationId)}` }, kept]);
  assert.deepEqual(record(buyer, purchase), { ...fetched, delivery: { ...fetched.delivery, state: 'retired' } });
  assert.equal((await purchase.plan()).stage, 'handoff-issued');

  // The next purchase is prepared and its answer names the lock; the wallet takes no new request.
  const { text, release } = await w.prepareTool(buyer);
  assert.deepEqual([release, text.includes(keptText(operationId))], [kept, true]);
  await strandedAgreement(w, buyer, { read: null, fenced: true });
});

test('a client that takes a retired request frees the wallet, and its next purchase gets its own request fetched', async t => {
  const { w, spent } = await world(t, { base: takesRetired });
  for (const [name, comesBack] of Object.entries(TRIES)) await t.test(name, async () => {
    const { buyer, purchase } = await spent(), answer = await comesBack(w, buyer, purchase);
    const free = { state: 'free', purchaseId: purchase.operationId };
    if (name === 'a No') assert.deepEqual([answer.status, answer.ended, answer.walletRelease], ['cancelled', { state: 'ended', text: PROVEN }, free]);
    if (name === 'a check') assert.equal(answer.status, 'cancelled');
    if (name === 'the next purchase') assert.deepEqual(answer.walletRelease, free);
    assert.deepEqual(w.asked.filter(id => id === purchase.operationId).length, 2, 'one call opened the session of the buyer, and one freed the wallet');
    assert.equal((await purchase.plan()).stage, 'denied-unsigned');
    assert.deepEqual(await w.nextPrepare(buyer), free, 'asked again, it is still free');
    const next = await fetchedPurchase(w, buyer);
    assert.deepEqual([w.delivered(next).state, w.delivered(purchase).state], ['claimed', 'claimed']);
    assert.notEqual(next.address, purchase.address);
  });
});

test('a server that starts again after the end frees the wallet the same way', async t => {
  const { w, spent } = await world(t, { base: takesRetired }), { buyer, purchase } = await spent();
  w.faults.retire = () => { throw Object.assign(new Error('TEST the server ends here'), { code: 'TEST' }); };
  assert.equal((await TRIES['a No'](w, buyer, purchase)).walletRelease.state, 'uncertain');
  w.faults.retire = null;
  const saved = marks(w, purchase);
  await w.restart();
  assert.deepEqual(await w.nextPrepare(buyer), { state: 'free', purchaseId: purchase.operationId });
  assert.deepEqual([marks(w, purchase), (await purchase.plan()).stage], [saved, 'denied-unsigned']);
});

test('a purchase that ran out before its proof reads as expired once the request is spent, and as unknown until then', async t => {
  const { w, chain } = await world(t, { base: takesRetired }), buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer);
  const view = () => post(w, purchase, 'view');
  w.clock.at = purchase.expiresAt + 1000;
  const before = await view();
  assert.deepEqual([before.status, before.evidence.outcomeUnknown, before.ended.state], ['agreement_pending', true, 'already-started']);
  chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
  const ended = await TRIES['a No'](w, buyer, purchase);
  assert.deepEqual([ended.status, ended.evidence.outcomeUnknown, ended.ended], ['expired', undefined, { state: 'ended', text: PROVEN }]);
  const after = await view();
  assert.deepEqual([after.status, after.evidence.outcomeUnknown], ['expired', undefined]);
});

test('a mark without its whole proof frees no wallet, and a signed copy that turns up after the end keeps it', async t => {
  const { w, chain, record, spent } = await world(t, { base: takesRetired });
  await t.test('a mark of an account number alone', async () => {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer), { delivery } = w.h.app.services.switchOn;
    delivery.appendEvent({ deliveryId: w.delivered(purchase).delivery_id, kind: 'retirement', body: { state: 'retired', hash: null, proofs: { lane: { browserStages: 0 }, absence: null, nonce: { planned: purchase.planned, observed: purchase.planned + 1 } } } });
    w.end(buyer, purchase, 'cancelled');
    chain.rows.length = 0;
    wait(w);
    assert.deepEqual([record(buyer, purchase).delivery.state, delivery.provenUnfetched(purchase.operationId)], ['claimed', false]);
    assert.deepEqual(await w.nextPrepare(buyer), { state: 'may-have-been-sent', purchaseId: purchase.operationId });
    assert.equal((await purchase.plan()).stage, 'handoff-issued');
  });
  await t.test('a signed copy after the end', async () => {
    const { buyer, purchase } = await spent(), { request } = purchase;
    w.faults.retire = () => { throw new Error('TEST not freed yet'); };
    await TRIES['a No'](w, buyer, purchase);
    w.faults.retire = null;
    await createLaneView({ journal: w.h.app.services.clientJournal }).put(walletLane({ network: request.network, chainIdentity: request.transaction.content.chainIdentity, address: buyer.wallet }),
      { stage: 'signed', nonce: purchase.planned, approved: request, signedTransaction: request.transaction, hash: 'e'.repeat(64) });
    const release = await w.nextPrepare(buyer);
    assert.notEqual(release.state, 'free', JSON.stringify(release));
    assert.equal((await purchase.plan()).stage, 'handoff-issued');
  });
});
