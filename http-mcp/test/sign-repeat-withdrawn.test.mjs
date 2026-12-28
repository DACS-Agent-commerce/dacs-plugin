// A withdrawn purchase whose Agreement CREATE request no wallet fetched ends when the server is asked about it again, and its wallet
// is free. The purchase client is the installed one behind the mounted routes, and reads the withdrawal from the saved purchase.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { tp1WireProfile } from '../public/portal/tp1-profile.mjs';

const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { ACTIONS, challenged, facts, fetched, nextPurchase } = await import('./helpers/sign-repeat-matrix.mjs');
const { createAgreementCreateDelivery } = await import('../src/portal/agreement-create-delivery.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { fetchRequest, openPurchase, releaseWorld, strandedAgreement } = await import('./helpers/stranded-agreement.mjs');

const OVER = ['intent_refused', 'This purchase has ended. Open the saved purchase to see where it stands.'];
const UNFETCHED = 'This purchase cannot go on. No wallet fetched its request. Say No on its page, or check the purchase again: that ends it, and its wallet can then be freed.';
const asked = w => w.submits.length + w.rechecks.length;
const WAYS = { 'sign step': ACTIONS['sign step'], 'clicked Start': ACTIONS['clicked Start'], 're-check': w => w.recheck(), 'clicked re-check': ACTIONS['clicked re-check'], 'step-by-step sign': w => w.post('agreement/sign') };
const UNFETCHED_STATES = { 'the request waits for the wallet': w => w.clickStart(), 'an older Start holds the request': challenged };

async function withdraw(w) {
  const { http, withdrawn, note } = await w.post('withdraw-approval');
  assert.deepEqual([http, withdrawn], [200, true]);
  return note;
}

for (const [state, reach] of Object.entries(UNFETCHED_STATES)) for (const [way, ask] of Object.entries(WAYS)) {
  test(`${state}, withdrawn, ${way}: the purchase is over and its wallet is free`, async t => {
    const w = await installedStart(t);
    await reach(w);
    assert.equal(await withdraw(w), UNFETCHED);
    const before = await facts(w), calls = asked(w), answer = await ask(w);
    assert.deepEqual([before.status, before.plan], ['agreement_pending', 'handoff-issued'], 'the withdrawal alone ends nothing');
    assert.deepEqual(answer.error ? [answer.error, answer.message] : [answer.http, answer.status], ['sign step', 'clicked Start'].includes(way) ? OVER : [200, 'cancelled']);
    assert.deepEqual(await facts(w), { ...before, status: 'cancelled', plan: 'denied-unsigned' }, 'nothing was signed, sent or paid');
    assert.deepEqual([asked(w), w.ended, w.saved()[0].state], [calls, ['withdrawn'], 'issued']);
    assert.equal((await w.post('view')).status, 'cancelled');
    assert.notEqual((await w.fetchRequest()).delivery?.state, 'claimed', 'no wallet gets the request');
    assert.equal(await nextPurchase(w), 'nothing', 'another purchase of the wallet goes on');
  });
}

test('a withdrawn purchase with a signed Agreement and no saved request ends too, and its withdrawal has no note', async t => {
  const w = await installedStart(t);
  w.node.fail = { message: 'getAddressNonce', after: 1 };
  await assert.rejects(w.clickStart(), { outcomeUnknown: true });
  w.node.fail = null;
  assert.deepEqual([w.purchase.status(), w.saved()], ['agreement_pending', []]);
  assert.equal(await withdraw(w), undefined);
  assert.equal((await w.recheck({ resume: true })).status, 'cancelled');
  assert.deepEqual([w.saved(), w.requests, w.sent(), await nextPurchase(w)], [[], 0, [0, 0], 'nothing']);
});

test('the stop file and a saved pause leave a withdrawn purchase as it is, and a click ends it', async t => {
  const w = await installedStart(t);
  await w.clickStart();
  await withdraw(w);
  const before = await facts(w), calls = asked(w);
  w.stopFile.create();
  for (const way of Object.values(WAYS)) assert.equal((await way(w)).error, 'writes_stopped');
  w.stopFile.remove();
  assert.equal(w.paused(), true);
  for (const ask of [() => w.recheck(), () => w.post('intent/sign', { intent: w.record()?.id }), () => w.post('intent/start', { address: w.buyer.address })]) assert.equal((await ask()).error, 'writes_suspended');
  assert.deepEqual([await facts(w), asked(w), w.ended], [before, calls, []]);
  assert.equal((await w.recheck({ resume: true })).status, 'cancelled');
  assert.deepEqual([w.ended, await w.planStage()], [['withdrawn'], 'denied-unsigned']);
});

for (const [name, click, over] of [
  ['clicked re-check', w => w.recheck({ resume: true }), view => assert.deepEqual([view.http, view.status, view.writesSuspended], [200, 'cancelled', false])],
  ['clicked re-check after a paused step-by-step sign', async w => {
    const before = await facts(w), calls = asked(w), sign = await w.post('agreement/sign');
    assert.deepEqual([sign.http, sign.error, w.paused(), w.ended, await facts(w), asked(w)], [409, 'writes_suspended', true, [], before, calls]);
    return w.recheck({ resume: true });
  }, view => assert.deepEqual([view.http, view.status, view.writesSuspended], [200, 'cancelled', false])],
  ['clicked Start', w => w.post('intent/start', { address: w.buyer.address, buyerClick: true }), ({ http, error, message }) => assert.deepEqual([http, error, message], [409, ...OVER])],
]) test(`a ${name} that ends a paused, withdrawn purchase lifts its pause`, async t => {
  const w = await installedStart(t);
  await w.clickStart();
  await withdraw(w);
  w.stopFile.create();
  assert.equal((await w.recheck()).error, 'writes_stopped');
  w.stopFile.remove();
  assert.equal(w.paused(), true);
  over(await click(w));
  assert.deepEqual([w.purchase.status(), w.ended, w.paused(), await w.planStage()], ['cancelled', ['withdrawn'], false, 'denied-unsigned']);
});

for (const withdrawn of [true, false]) test(`a step-by-step sign of a paused${withdrawn ? ', withdrawn' : ''} purchase signs, claims and saves nothing, and a click on Start then ${withdrawn ? 'ends' : 'opens'} it`, async t => {
  const w = await installedStart(t);
  await w.clickStart();
  if (withdrawn) await withdraw(w);
  w.stopFile.create();
  assert.equal((await w.recheck()).error, 'writes_stopped');
  w.stopFile.remove();
  assert.equal(w.paused(), true);
  const before = [await facts(w), databaseRows(w.db)], calls = asked(w), held = await w.post('agreement/sign');
  assert.deepEqual([held.http, held.error], [409, 'writes_suspended']);
  assert.deepEqual([[await facts(w), databaseRows(w.db)], asked(w), w.ended, w.paused()], [before, calls, [], true]);
  const started = await w.post('intent/start', { address: w.buyer.address, buyerClick: true });
  if (withdrawn) {
    assert.deepEqual([started.http, started.error, started.message], [409, ...OVER]);
    assert.deepEqual([w.purchase.status(), w.ended, w.paused(), await w.planStage()], ['cancelled', ['withdrawn'], false, 'denied-unsigned']);
    return;
  }
  assert.deepEqual([started.http, w.paused(), w.ended], [200, false, []], JSON.stringify(started));
  assert.equal((await w.fetchRequest()).delivery.state, 'claimed');
});

test('a clicked Start itself ends a withdrawn purchase that no wallet fetched, and opens no new Start', async t => {
  const w = await installedStart(t);
  await w.clickStart();
  await withdraw(w);
  const { id } = w.record(), calls = asked(w), answer = await w.post('intent/start', { address: w.buyer.address, buyerClick: true });
  assert.deepEqual([answer.http, answer.error, answer.message], [409, ...OVER]);
  assert.deepEqual([w.purchase.status(), await w.planStage(), w.record().id, asked(w)], ['cancelled', 'denied-unsigned', id, calls]);
});

/** Deliveries over the purchase's own store with every gate open except `gates`, and `asks`, what they asked to end. */
function endings(w) {
  const asks = [];
  return { asks, delivery: (gates = {}) => createAgreementCreateDelivery({ db: w.db, starts: w.starts, signedLane: createSignedLaneReader({ db: w.db }), now: w.clock.now,
    gates: { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => false, endPurchase: async args => { asks.push(args); return { ended: { state: 'ended' }, walletRelease: null }; }, ...gates } }) };
}

test('only a withdrawn, open and readable purchase that no wallet fetched is ended, and only while every gate is open', async t => {
  const w = await installedStart(t), { id } = w.purchase, { asks, delivery } = endings(w);
  await w.clickStart();
  assert.equal(await delivery().endWithdrawn(id), false, 'not withdrawn');
  await withdraw(w);
  const closedGates = { 'purchases are off': { purchasesOn: () => false }, 'writes are stopped': { stopped: () => true }, 'a binding cause': { bindingCause: () => 'TEST' },
    'the purchase path is held': { pathHeld: () => true }, 'the purchase is held for readback': { recoveryHeld: held => held === id }, 'no way to end a purchase': { endPurchase: undefined } };
  for (const [name, gates] of Object.entries(closedGates)) assert.equal(await delivery(gates).endWithdrawn(id), false, name);
  assert.deepEqual(asks, []);
  assert.equal(await delivery({ endPurchase: async () => ({ ended: { state: 'record-unreadable' }, walletRelease: null }) }).endWithdrawn(id), false, 'nothing ended');
  assert.equal(await delivery().endWithdrawn(id), true);
  assert.deepEqual(asks, [{ accountId: w.purchase.read().accountId, operationId: id, why: 'withdrawn' }]);
  w.ops.transition(id, 'agreement_pending', 'expired');
  assert.deepEqual([await delivery().endWithdrawn(id), asks.length], [false, 1], 'already over');
});

test('the enabled app ends a withdrawn purchase that no wallet fetched at a re-check and at a new Start, and never one that a wallet fetched', async t => {
  const w = await releaseWorld(t, { settings: { intentApproval: 'on' } }), buyer = await w.linkBuyer();
  async function post({ operationId, token }, route, body = {}) {
    const response = await fetch(`${w.h.origin}/portal/api/purchase/${operationId}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, ...body }) });
    return { http: response.status, ...await response.json() };
  }
  async function recheck(purchase) {
    for (;;) { const view = await post(purchase, 'protocol/recheck'); if (view.http !== 200 || !view.poll.pending) return view; }
  }
  const ends = purchase => w.events(purchase, 'cancelled').map(event => event.data.reason);
  const unfetched = await strandedAgreement(w, buyer, { read: null });
  assert.deepEqual(await post(unfetched, 'withdraw-approval'), { http: 200, withdrawn: true, note: UNFETCHED });
  assert.equal((await recheck(unfetched)).status, 'cancelled');
  assert.deepEqual([(await unfetched.plan()).stage, ends(unfetched)], ['denied-unsigned', ['the buyer withdrew the approval; no wallet fetched the Agreement request']]);

  // The terms of a purchase with one approval, which is the only one that takes a Start.
  const unsigned = await openPurchase(w, buyer, { planned: false }), { terms } = w.stored(buyer, unsigned);
  const full = { ...terms, protocol: { ...terms.protocol, wireProfile: tp1WireProfile(), sellerTransport: { delegation: true } } };
  w.h.app.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(full), contentHash(full), unsigned.operationId);
  assert.deepEqual(await post(unsigned, 'withdraw-approval'), { http: 200, withdrawn: true });
  const started = await post(unsigned, 'intent/start', { address: buyer.wallet, buyerClick: true });
  assert.deepEqual([started.error, started.message, w.stored(buyer, unsigned).status], [...OVER, 'cancelled']);

  const taken = await strandedAgreement(w, buyer, { read: null });
  assert.equal(taken.operationId !== unfetched.operationId && (await taken.plan()).stage, 'handoff-issued', 'the freed wallet takes the next purchase');
  fetchRequest(w, buyer, taken);
  assert.equal((await post(taken, 'withdraw-approval')).withdrawn, true);
  await recheck(taken);
  assert.deepEqual([w.stored(buyer, taken).status, (await taken.plan()).stage, ends(taken)], ['agreement_pending', 'handoff-issued', []]);
});

test('a withdrawn purchase whose request a wallet fetched, or whose record cannot be read, is not ended, and its wallet stays held', async t => {
  for (const [name, reach] of [['fetched', fetched], ['unreadable', async w => { await w.clickStart(); w.db.prepare('UPDATE agreement_create_deliveries SET request_hash = ?').run('0'.repeat(64)); }]]) await t.test(name, async t => {
    const w = await installedStart(t);
    await reach(w);
    await withdraw(w);
    for (const ask of [WAYS['clicked re-check'], WAYS['step-by-step sign'], WAYS['clicked Start']]) await ask(w);
    assert.deepEqual([w.purchase.status(), w.ended, await w.planStage(), await nextPurchase(w)], ['agreement_pending', [], 'handoff-issued', 'create']);
    if (name !== 'fetched') return;
    const { asks, delivery } = endings(w);
    assert.deepEqual([await delivery().endWithdrawn(w.purchase.id), asks], [false, []], 'the end of a fetched purchase is not even asked for');
  });
});
