// The Agreement sign step asked again, and the re-check, after the CREATE request was saved and before the wallet fetched it. The
// purchase client is the installed one, with its own service, journal and store.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { installedStart } = await import('./helpers/installed-start-world.mjs');

/** The purchase waits for its wallet: the one saved request is untouched, and nothing was sent to the node. */
function assertWaiting(w, what) {
  assert.deepEqual([w.purchase.status(), w.saved().map(({ state }) => state), w.requests], ['agreement_pending', ['issued'], 1], `${what}: ${w.attempt()}`);
  assert.deepEqual(w.sent(), [0, 0], what);
}

/** The wallet fetches the saved request and makes its one CREATE, and the purchase goes on to its payment approval. */
async function assertGoesOn(w) {
  const [{ delivery_id: id, request_bytes: bytes }] = w.saved(), fetched = await w.fetchRequest();
  assert.deepEqual([fetched.http, fetched.delivery?.id, fetched.delivery?.state], [200, id, 'claimed'], JSON.stringify(fetched));
  assert.deepEqual(Buffer.from(fetched.request, 'base64'), Buffer.from(bytes));
  await w.sendCreate(fetched.request);
  const view = await w.recheck();
  assert.deepEqual([view.http, view.status], [200, 'awaiting_approval'], w.attempt());
  assert.deepEqual([w.agreements.length, w.requests, w.saved().length, w.sent()], [1, 1, 1, [1, 1]], 'one Agreement signature, delivery, confirmation and broadcast');
}

/** A click on Start whose signed step meets the stop file right after the delivery was saved. */
async function stoppedAfterSave(t) {
  const w = await installedStart(t);
  w.afterSave = () => w.stopFile.create();
  await assert.rejects(w.clickStart(), { code: 'writes_stopped' });
  assertWaiting(w, 'after the refusal');
  assert.equal(w.paused(), true);
  w.stopFile.remove();
  return w;
}

/** A click on Start whose signed step is answered, but the page never gets that answer. */
async function lostAnswer(t) {
  const w = await installedStart(t);
  w.loseSignAnswer = true;
  await assert.rejects(w.clickStart(), { outcomeUnknown: true });
  assertWaiting(w, 'after the lost answer');
  return w;
}

/** A click on Start whose sign step is held inside the client before a request is saved, and then `asks` of the same purchase. Resolves to all answers. */
async function askedDuringSign(w, asks) {
  const inside = Promise.withResolvers(), arrived = Promise.withResolvers(), held = Promise.withResolvers(), { askClient } = w.delivery;
  let calls = 0;
  w.delivery.askClient = args => { calls += 1; if (calls === 1 + asks.length) arrived.resolve(); return askClient(args); };
  w.beforeSellerAnswer = () => { inside.resolve(); return held.promise; };
  const first = w.clickStart();
  try {
    await Promise.race([inside.promise, first]);
    assert.deepEqual([w.submits.length, w.saved()], [1, []], 'the client works on the sign step');
    const others = asks.map(ask => ask());
    await Promise.race([arrived.promise, Promise.all(others)]);
    held.resolve();
    return await Promise.all([first, ...others]);
  } finally { held.resolve(); }
}

test('a re-check and a step-by-step sign asked while the first sign step runs are answered from the request it saves', async t => {
  const w = await installedStart(t), answers = await askedDuringSign(w, [() => w.recheck({ resume: true }), () => w.post('agreement/sign', { resume: true })]);
  assert.deepEqual(answers.map(({ status, delivery }) => [status, delivery?.state]), Array(3).fill(['agreement_pending', 'issued']), w.attempt());
  assertWaiting(w, 'after all three');
  assert.deepEqual([w.submits.length, w.rechecks.length], [1, 0], 'the client was asked once');
  await assertGoesOn(w);
});

test('a sign step asked while a step-by-step sign with the same signature runs is answered from the request it saves', async t => {
  const w = await installedStart(t), inside = Promise.withResolvers(), held = Promise.withResolvers(), { askClient } = w.delivery;
  let stepByStep;
  // The step-by-step route gets the page's signature first, and the client is held at its fee read, before it saves the signature.
  w.beforeSign = async agreementSignature => {
    w.fees.once.push({ then(resolve) { inside.resolve(); held.promise.then(() => resolve(w.fees.networkFeeOs)); } });
    stepByStep = w.post('agreement/sign', { agreementSignature });
    await Promise.race([inside.promise, stepByStep]);
    w.delivery.askClient = args => { setImmediate(held.resolve); return askClient(args); };
  };
  const answers = [];
  try { answers.push(await w.clickStart(), await stepByStep); } finally { held.resolve(); }
  assert.deepEqual(answers.map(({ status, delivery }) => [status, delivery?.state]), Array(2).fill(['agreement_pending', 'issued']), w.attempt());
  assert.deepEqual([w.submits.length, w.rechecks.length], [1, 0], 'the client was asked once');
  await assertGoesOn(w);
});

test('after a stop right behind the saved delivery, a click on Start goes on with the same purchase and its one delivery', async t => {
  const w = await stoppedAfterSave(t), view = await w.clickStart();
  assert.deepEqual([view.id, view.status, view.delivery.state], [w.purchase.id, 'agreement_pending', 'issued'], w.attempt());
  assertWaiting(w, 'after the second Start');
  assert.equal(w.paused(), false);
  await assertGoesOn(w);
});

test('a sign step asked again without a signature is answered from the saved delivery', async t => {
  const w = await lostAnswer(t), view = await w.post('intent/sign', { intent: w.record().id });
  assert.deepEqual([view.http, view.status, view.delivery?.state], [200, 'agreement_pending', 'issued'], w.attempt());
  assertWaiting(w, 'after the repeated step');
  await assertGoesOn(w);
});

test('a re-check after a stop right behind the saved delivery leaves the delivery for the wallet', async t => {
  const w = await stoppedAfterSave(t), view = await w.recheck({ resume: true });
  assert.deepEqual([view.http, view.status, view.delivery?.state], [200, 'agreement_pending', 'issued'], w.attempt());
  assertWaiting(w, 'after the re-check');
  await assertGoesOn(w);
});

test('a re-check after a lost answer leaves the delivery for the wallet', async t => {
  const w = await lostAnswer(t), view = await w.recheck();
  assert.deepEqual([view.http, view.status, view.delivery?.state], [200, 'agreement_pending', 'issued'], w.attempt());
  assertWaiting(w, 'after the re-check');
  await assertGoesOn(w);
});
