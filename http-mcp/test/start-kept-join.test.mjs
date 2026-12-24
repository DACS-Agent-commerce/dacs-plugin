// The Agreement signature that the wallet kept, at the sign step of a later Start: it meets the pause, the stop, the withdrawal and the
// wait for the other calls of the purchase as a new signature does. The purchase client is the installed one behind the mounted routes.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { installedStart } = await import('./helpers/installed-start-world.mjs');

const start = w => w.post('intent/start', { address: w.buyer.address, buyerClick: true });
const saved = w => w.purchase.read().state.protocol.signatures?.agreement;
const given = w => w.submits.map(({ agreementSignature }) => agreementSignature);

/** The world after a Start whose signed Agreement step never reached the server, with a new Start open at that step. `send` sends the kept signature. */
async function keptAgreement(t) {
  const w = await installedStart(t);
  let signature;
  w.beforeSign = value => { signature = value; throw Object.assign(new Error('TEST the request is lost'), { code: 'bounded_network' }); };
  await assert.rejects(w.clickStart(), { outcomeUnknown: true });
  assert.deepEqual([w.agreements.length, w.submits, saved(w)], [1, [], undefined]);
  const { http, start: opened } = await start(w);
  assert.deepEqual([http, opened.resume.kind], [200, 'accepted'], 'the server still asks for the Agreement signature');
  return { w, signature, send: () => w.post('intent/sign', { intent: w.record().id, agreementSignature: signature }) };
}
/** Sends the kept signature while another call of the purchase runs `ask`, and does `during` once the sign step waits for it. */
async function afterWait({ w, send }, during, ask = () => null) {
  const { askClient } = w.delivery, held = Promise.withResolvers(), arrived = Promise.withResolvers();
  const other = askClient({ operationId: w.purchase.id, journal: w.opened.journal, ask: () => held.promise.then(ask), readBack: () => held.promise });
  w.delivery.askClient = args => { arrived.resolve(); return askClient(args); };
  try {
    const answer = send();
    await Promise.race([arrived.promise, answer]);
    await during();
    held.resolve();
    await other;
    return await answer;
  } finally { w.delivery.askClient = askClient; held.resolve(); }
}
async function pause(w) {
  w.stopFile.create();
  assert.equal((await w.post('agreement/sign')).error, 'writes_stopped');
  w.stopFile.remove();
  assert.equal(w.paused(), true);
}

test('a kept Agreement signature that waited meets a pause, and goes out under the next clicked Start', async t => {
  const k = await keptAgreement(t), { w, signature, send } = k;
  assert.equal((await afterWait(k, () => pause(w))).error, 'writes_suspended');
  assert.deepEqual([w.submits, saved(w), w.ended, w.saved()], [[], undefined, [], []], 'the client was not asked');
  assert.equal((await send()).error, 'writes_suspended');
  assert.equal((await start(w)).http, 200);
  assert.equal(w.paused(), false, 'the click lifted the pause');
  assert.equal((await send()).http, 200);
  assert.deepEqual([given(w), w.saved().length, w.agreements.length], [[signature], 1, 1]);
});

test('a kept Agreement signature that waited meets a stop file and saves the pause', async t => {
  const k = await keptAgreement(t), { w } = k;
  assert.equal((await afterWait(k, () => w.stopFile.create())).error, 'writes_stopped');
  assert.deepEqual([w.submits, saved(w), w.saved(), w.paused()], [[], undefined, [], true]);
});

test('a Start while a kept Agreement signature waits is refused, ends nothing and frees nothing, and the signature is saved after the wait', async t => {
  const k = await keptAgreement(t), { w, signature } = k, record = w.record(), before = JSON.stringify(w.purchase.read());
  const answer = await afterWait(k, async () => {
    const { http, error, message } = await start(w);
    assert.deepEqual([http, error, message], [409, 'intent_refused', 'An earlier step of this purchase is still being finished. This request signed and sent nothing. Try again shortly.']);
    assert.deepEqual([w.record(), JSON.stringify(w.purchase.read()), w.ended, w.saved(), w.paused()], [record, before, [], [], false]);
  });
  assert.deepEqual([answer.http, given(w), typeof saved(w), w.saved().length, w.agreements.length], [200, [signature], 'string', 1, 1]);
});

test('a withdrawal ends the purchase before a kept Agreement signature reaches the client', async t => {
  const withdraw = async w => assert.equal((await w.post('withdraw-approval')).withdrawn, true), ENDED = 'This purchase has ended. Open the saved purchase to see where it stands.';
  const byStart = async k => { await withdraw(k.w); const answer = await start(k.w); assert.equal(answer.message, ENDED); return answer; };
  for (const [name, act] of [['before the Start', byStart], ['during the wait', k => afterWait(k, () => withdraw(k.w))], ['at a Start during the wait', k => afterWait(k, () => byStart(k))]]) await t.test(name, async t => {
    const k = await keptAgreement(t), { error, message } = await act(k);
    assert.deepEqual([error, message], ['intent_refused', ENDED]);
    assert.deepEqual([k.w.submits, saved(k.w), k.w.saved(), k.w.purchase.status(), k.w.ended], [[], undefined, [], 'cancelled', ['withdrawn']]);
    assert.equal((await k.send()).error, 'intent_refused');
    assert.deepEqual(k.w.submits, []);
  });
});

test('an Agreement signature that the call before it saved is the same step after the wait: a copy is not given to the client again, another one is refused', async t => {
  for (const copy of [true, false]) await t.test(copy ? 'a copy' : 'another signature', async t => {
    const k = await keptAgreement(t), { w, signature } = k, { service } = w.opened;
    // The call before it saves the signature, and the seller's answer to it is lost.
    const answer = await afterWait({ w, send: () => w.post('intent/sign', { intent: w.record().id, agreementSignature: copy ? signature : 'ab'.repeat(64) }) }, () => {}, async () => {
      w.beforeSellerAnswer = () => { throw new Error('TEST the seller is lost'); };
      await service.agreementSubmit({ operationId: w.purchase.id, token: w.purchase.token, agreementSignature: signature });
      assert.deepEqual([typeof saved(w), w.saved()], ['string', []], 'the signature is saved and no request is');
    });
    if (copy) assert.deepEqual([answer.http, given(w), w.saved().length], [200, [undefined], 1]);
    else assert.deepEqual([answer.error, answer.message, w.submits], ['intent_refused', 'the purchase already holds this signature. Start again to go on from the saved steps.', []]);
  });
});
