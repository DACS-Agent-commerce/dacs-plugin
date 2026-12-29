// The wallet of a purchase that ended because its fetched request is spent: the installed client keeps it, and a client that takes the
// record state `retired` frees it for the next purchase. Over the enabled app, its routes, its tools and its database.
import { numberUsed } from './helpers/fetched-guidance.mjs';
import { test } from 'node:test';
import { separateConnections, recordCreateSigning } from './fixtures/purchase-record.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import './helpers/lift-purchase-hold.mjs';

separateConnections();

const { releaseWorld, strandedAgreement } = await import('./helpers/stranded-agreement.mjs');
const { fetchWithBridgeReads } = await import('./helpers/fetched-request-reads.mjs');
const { TRIES, chainOver, fetchedPurchase, marks, post, signedTransfer, takesRetired, wait } = await import('./helpers/spent-request.mjs');
const { createLaneView, walletLane } = await import('../src/portal/agreement-create-lane.mjs');
const { walletHolder } = await import('../src/sdk/unsent-agreement.mjs');

const PROVEN = 'This purchase has ended and nothing was paid. A wallet fetched its request, but it can no longer be recorded: another transaction from that wallet used its account number.';
const keptText = id => `A wallet fetched the request of purchase ${id}. That request can no longer be recorded, but the wallet could not be freed from it now, so this wallet stays locked. Do not send it again. Asking again later may free it if the saved records and chain confirm that.`;
const STAYS = 'The purchase already started: a wallet fetched the Agreement request and may have signed it. This wallet stays locked. Do not approve it again.';
const staysText = id => `Purchase ${id} may already have reached the wallet, so this wallet stays locked. Do not send it again.`;
const NUMBER_USED = numberUsed;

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

test('a missing session row prevents the unused mark but leaves the spent proof available', async t => {
  const { w, spent, record } = await world(t), { buyer, purchase } = await spent(), { operationId } = purchase;
  const { db, services: { ops, switchOn: { delivery } } } = w.h.app;
  const { protocol } = w.stored(buyer, purchase).state, { planId, nonce, nativeAddress, logicalAddress, hash } = await purchase.plan();
  const requestHash = w.delivered(purchase).request_hash;
  ops.transition(operationId, 'agreement_pending', 'agreement_pending', { event: 'protocol_wallet_anchor_claimed',
    data: { planId, requestHash, nonce, nativeAddress, logicalAddress, agreementHash: hash },
    state: { protocol: { ...protocol, walletAnchorClaimed: true, walletAnchorDelivery: true } } });
  assert.equal(delivery.unsignedRequest(operationId, true).mark.planId, planId);
  db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id=?').run(operationId);
  const proof = await delivery.readRequestProof(operationId, true);
  assert.equal(proof?.nonce?.planned, nonce);
  assert.equal(proof.mark, undefined);
  const { network, chainIdentity } = w.stored(buyer, purchase).terms.domain;
  const lane = walletLane({ network, chainIdentity, address: buyer.wallet });
  assert.equal(delivery.retire({ operationId, hash: null, history: [], lane, proof }).state, 'retired');
  assert.deepEqual(record(buyer, purchase).delivery, { state: 'retired', requestHash });
  const history = marks(w, purchase);
  assert.deepEqual(history.map(event => event.state), ['pending', 'retired']);
  assert.equal(history[0].proofs, undefined);
  assert.deepEqual(history[1].proofs.nonce, proof.nonce);
});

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

test('another transaction is named as the way out only where a check of the purchase can read the proof', async t => {
  const { w, chain } = await world(t, { base: takesRetired }), hash = 'e'.repeat(64), statusOf = ({ operationId }) => w.h.app.db.prepare('SELECT status FROM operations WHERE id = ?').get(operationId).status;
  // The relay gives its lease before a page can save a stage or a result.
  const event = (kind, body) => purchase => {
    recordCreateSigning(w.h.app.db, purchase.operationId);
    w.h.app.services.switchOn.delivery.appendEvent({ deliveryId: w.delivered(purchase).delivery_id, kind, body });
  };
  const cases = {
    'no record names a signature': () => {},
    'a lease was given': ({ operationId }) => recordCreateSigning(w.h.app.db, operationId),
    'a browser stage is saved': event('browser-stage', { stage: 'dispatch-started', passId: 'TEST', hash }),
    'a result is saved': event('result', { state: 'submitted', hash }),
    'the server started again': () => w.restart(),
  };
  for (const [name, set] of Object.entries(cases)) await t.test(name, async () => {
    const provable = name === 'no record names a signature', buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer), { operationId } = purchase;
    await set(purchase);
    wait(w);
    const onPage = { state: 'already-started', text: provable ? `${STAYS} ${NUMBER_USED} this page again.` : STAYS };
    assert.deepEqual((await TRIES['a No'](w, buyer, purchase)).ended, onPage);
    // Its time runs out, so that the same wallet can prepare its next purchase in the chat.
    w.clock.at = purchase.expiresAt + 1000;
    assert.deepEqual((await post(w, purchase, 'view')).ended, onPage);
    const { release, text } = await w.prepareTool(buyer);
    assert.deepEqual(release, { state: provable ? 'may-have-been-sent' : 'stays-locked', purchaseId: operationId });
    assert.deepEqual([text.includes(staysText(operationId)), text.includes(NUMBER_USED)], [true, provable], text);
    // What the text says is what a check then finds.
    chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
    wait(w);
    chain.reads.length = 0;
    await TRIES['a check'](w, buyer, purchase);
    assert.deepEqual([chain.reads.includes('getStorageProof'), marks(w, purchase).some(({ state }) => state === 'retired')], [provable, provable]);
    assert.equal(statusOf(purchase) === 'expired' && (await w.nextPrepare(buyer))?.state === 'free', provable);
    w.clock.at = null;
  });
  await t.test('a cancel in the chat names it too, and the check on the page then frees the wallet', async () => {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer), { operationId } = purchase, { release, text } = await w.cancelTool(buyer, purchase);
    assert.deepEqual([release, statusOf(purchase)], [{ state: 'may-have-been-sent', purchaseId: operationId }, 'cancelled']);
    assert.ok(text.includes(`${staysText(operationId)} ${NUMBER_USED} that purchase again on its page.`), text);
    chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
    wait(w);
    assert.equal((await TRIES['a check'](w, buyer, purchase)).http, 200);
    assert.deepEqual([marks(w, purchase).at(-1).state, (await purchase.plan()).stage], ['retired', 'denied-unsigned']);
  });
  await t.test('a purchase that the chat cancelled before the server started again is not tried, and the next one names no way out', async () => {
    const buyer = await w.linkBuyer(), purchase = await fetchedPurchase(w, buyer), { operationId } = purchase;
    await w.cancelTool(buyer, purchase);
    await w.restart();
    chain.include(signedTransfer(buyer.user.wallet, purchase.planned));
    wait(w);
    chain.reads.length = 0;
    const { release, text } = await w.prepareTool(buyer);
    assert.deepEqual([release, text.includes(staysText(operationId)), text.includes(NUMBER_USED)], [{ state: 'stays-locked', purchaseId: operationId }, true, false]);
    await TRIES['a check'](w, buyer, purchase);
    assert.deepEqual([chain.reads, marks(w, purchase), statusOf(purchase)], [[], [], 'cancelled']);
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
  const { w, chain } = await world(t, { base: takesRetired }), buyer = await w.linkBuyer(), purchase = await fetchWithBridgeReads(w, buyer, chain);
  const view = () => post(w, purchase, 'view');
  w.clock.at = purchase.expiresAt + 1000;
  const before = await view();
  assert.deepEqual([before.status, before.evidence.outcomeUnknown, before.ended.state], ['agreement_pending', true, 'already-started']);
  assert.deepEqual(chain.reads, [], 'a view of the page alone reads nothing about it');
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

test('the purchase that holds a wallet is found behind 100 newer purchases of another wallet of the account', async t => {
  const { w, chain } = await world(t, { base: takesRetired }), { db, services: { ops } } = w.h.app, other = '0x' + '5'.repeat(64);
  // Copies the saved row of a purchase 100 times as newer, ended purchases that name another wallet.
  function crowd({ operationId }) {
    const row = db.prepare('SELECT * FROM operations WHERE id = ?').get(operationId), names = Object.keys(row), terms = JSON.parse(row.terms);
    const insert = db.prepare(`INSERT INTO operations (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`);
    for (let at = 1; at <= 100; at += 1) {
      const copy = { ...row, id: `${row.id}-${at}`, idempotency_key: `copy-${row.id}-${at}`, job_id: `${row.job_id}-${at}`, handoff_token_hash: randomBytes(32).toString('hex'), status: 'cancelled',
        terms: JSON.stringify({ ...terms, buyer: { ...terms.buyer, wallet: other } }), created_at: new Date(Date.parse(row.created_at) + at * 1000).toISOString() };
      insert.run(...names.map(name => copy[name]));
    }
  }
  const holderOf = buyer => walletHolder({ ops, accountId: buyer.accountId, wallet: buyer.wallet });
  await t.test('an ended purchase whose request no wallet fetched', async () => {
    const buyer = await w.linkBuyer(), holder = await strandedAgreement(w, buyer);
    w.end(buyer, holder, 'cancelled');
    crowd(holder);
    assert.equal(ops.list(buyer.accountId, 1000).some(({ id }) => id === holder.operationId), false, 'the list of the account keeps its limit');
    assert.equal(holderOf(buyer), holder.operationId);
    assert.deepEqual(await w.nextPrepare(buyer), { state: 'free', purchaseId: holder.operationId });
  });
  await t.test('an open purchase whose fetched request is spent', async () => {
    const buyer = await w.linkBuyer(), holder = await fetchedPurchase(w, buyer);
    crowd(holder);
    chain.include(signedTransfer(buyer.user.wallet, holder.planned));
    wait(w);
    assert.deepEqual(await w.nextPrepare(buyer), { state: 'free', purchaseId: holder.operationId });
    assert.equal(ops.get(buyer.accountId, holder.operationId).status, 'cancelled');
  });
  await t.test('another account never sees it', async () => {
    const buyer = await w.linkBuyer(), stranger = await w.linkBuyer(), holder = await strandedAgreement(w, buyer);
    assert.deepEqual([walletHolder({ ops, accountId: stranger.accountId, wallet: buyer.wallet }), holderOf(buyer)], [null, holder.operationId]);
  });
});
