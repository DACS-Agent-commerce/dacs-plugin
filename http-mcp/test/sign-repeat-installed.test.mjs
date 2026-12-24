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
