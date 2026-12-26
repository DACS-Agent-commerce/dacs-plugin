// A new purchase page and a new wallet session after a cut at the Agreement CREATE signature or at its result report:
// reload alone is passive, a repeated forward Start only reads the purchase without claiming, signing or sending again,
// and a recovery Start reads the saved history and checks the purchase once.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectDriver } from './helpers/create-journal-driver.mjs';
import { openServedPage, signedAnswers } from './helpers/served-start.mjs';

const { createDescriptorStore } = await import('../public/portal/agreement-create-descriptor.mjs');

const saved = (d, id) => createDescriptorStore({ indexedDB: d.indexedDB }).read(id);
const step = (path) => path.split('/').at(-1);
const freshStartModule = (tag) => import(`../public/portal-intent/start.mjs?reload=${tag}`);
const snapshot = (d) => ({
  claims: d.claimRequests.length,
  purchases: d.purchaseRequests.length,
  relays: d.relayRequests.length,
  journals: d.journalRequests.length,
  signs: d.signEvents.length,
  confirms: d.node.confirms.length,
  broadcasts: d.node.broadcasts.length,
});

async function assertReloadReadbackOnly(t, d, p, w1, baseFetch, record, tag) {
  globalThis.fetch = baseFetch;
  const before = snapshot(d);
  const calls = [];
  const w2 = await openServedPage(t, d, { module: await freshStartModule(tag),
    onSession: (session) => ({ ...session, request: (args, options) => { calls.push(args); return session.request(args, options); } }) });
  assert.notStrictEqual(w2.session, w1.session, 'reload opens a new wallet session');
  assert.deepEqual(snapshot(d), before, 'reloading the page alone makes no request');

  const again = await w2.click(p);
  assert.deepEqual([again.kind, again.outcome, again.code, Object.isFrozen(again), again.view?.id],
    ['create', 'readback_only', 'claim_already_made', true, p.id]);
  const added = d.purchaseRequests.slice(before.purchases).map(({ path }) => step(path));
  assert.deepEqual(added, ['view'], 'a repeated forward Start makes only one view read');
  assert.deepEqual(snapshot(d), { ...before, purchases: before.purchases + 1 });
  assert.deepEqual(await saved(d, p.id), record);

  const beforeRecovery = snapshot(d), dialogsBeforeRecovery = w2.dialogs.length;
  const answers = signedAnswers(p, { id: record.deliveryId, state: 'claimed' });
  answers.start.start = { ...answers.start.start, delegation: null, resume: { kind: 'create-recovery', delivery: { id: record.deliveryId, state: 'claimed' } } };
  calls.length = 0;
  const recovery = await w2.click(p, { answers });
  assert.deepEqual(calls, [{ method: 'readEffectHistory', params: [{ lane: JSON.stringify(['create', p.id]) }] }]);
  assert.deepEqual(recovery, { kind: 'recovery', answer: 'broadcast-unknown', code: null,
    scope: { agreementHash: record.agreementHash, approvalRevision: record.approvalRevision }, recheck: true });
  assert.ok(Object.isFrozen(recovery));
  assert.deepEqual(w2.dialogs.slice(dialogsBeforeRecovery).map(({ method, informationOnly }) => [method, informationOnly]), [['showRecoveryReadback', true]]);
  assert.deepEqual(snapshot(d), { ...beforeRecovery, purchases: beforeRecovery.purchases + 1 });
  assert.deepEqual(d.purchaseRequests.slice(beforeRecovery.purchases).map(({ path }) => step(path)), ['view']);
  assert.deepEqual(await saved(d, p.id), record);
}

const phaseOf = (body) => { const { phase, params } = JSON.parse(body || '{}'); return phase ?? params?.[0]?.extra ?? 'other'; };

test('a new page and session after a cut at the signature make no second claim, signature or send', async (t) => {
  let cut = false;
  const d = await createDirectDriver(t, {
    relayAnswer: ({ text }, forward) => {
      if (phaseOf(text) === 'confirmTx') {
        cut = true;
        return { status: 502, headers: { 'content-type': 'application/json' }, body: '{}' };
      }
      return forward();
    },
  });
  const baseFetch = globalThis.fetch;
  const w1 = await openServedPage(t, d, { module: await freshStartModule('cut-signature-1') });

  const p = await d.seedPurchase();
  const first = await w1.click(p);
  w1.lock();
  assert.equal(cut, true);
  assert.deepEqual([first.kind, first.outcome], ['create', 'unknown']);
  assert.deepEqual([d.claimRequests.length, d.signEvents.length, d.node.confirms.length, d.node.broadcasts.length], [1, 1, 0, 0]);
  assert.equal(d.journalRequests.filter(({ op }) => op === 'put').length, 0);
  const record = await saved(d, p.id);
  assert.ok(record !== null);

  await assertReloadReadbackOnly(t, d, p, w1, baseFetch, record, 'cut-signature-2');
});

test('a new page and session after a cut at the result report preserve the outcome and make no second send', async (t) => {
  const d = await createDirectDriver(t);
  const baseFetch = globalThis.fetch;
  const w1 = await openServedPage(t, d, { module: await freshStartModule('cut-result-1') });
  let cut = false;
  const w1Fetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (cut) throw new TypeError('page closed at result report');
    if (url.endsWith('/agreement-create/result')) {
      cut = true;
      w1.lock();
      throw new TypeError('page closed at result report');
    }
    return w1Fetch(input, init);
  };

  const p = await d.seedPurchase();
  const first = await w1.click(p);
  assert.equal(cut, true);
  assert.deepEqual([first.kind, first.outcome, first.code, first.view], ['create', 'submitted', null, null]);
  assert.deepEqual([d.claimRequests.length, d.signEvents.length, d.node.confirms.length, d.node.broadcasts.length], [1, 1, 1, 1]);
  assert.equal(d.purchaseRequests.filter(({ path }) => path.endsWith('/agreement-create/result')).length, 0);
  const record = await saved(d, p.id);
  assert.ok(record !== null);

  await assertReloadReadbackOnly(t, d, p, w1, baseFetch, record, 'cut-result-2');
});
