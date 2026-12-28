import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { HOUR } = await import('./helpers/relay-world.mjs');
const { payableFlow } = await import('./helpers/service-flows.mjs');

function resultChecks(app, w) {
  const events = w.events();
  assert.deepEqual(events.map(event => event.kind), ['browser-stage', 'browser-stage']);
  return async (...states) => {
    const expected = states.map((state, index) => ({ deliveryId: w.jobId, ...w.report, state, seq: index + 1, verified: false }));
    const history = await app.ports.recorder.resultHistory(w.jobId);
    assert.deepEqual(history, expected);
    assert.deepEqual(w.events(), events);
  };
}

test('a repeated wallet result after the browser loses its answer changes no count and the admitted client recovers payment eligibility', async t => {
  const { app, clock, counts, broadcasts, purchase, seller, held, reopen } = await payableFlow(t), bought = await purchase(), { w, reports } = bought;
  const once = [[w.jobId, w.hash, 'submitted', 1, false]], unchanged = async () => assert.deepEqual([await reports(), counts(), broadcasts()], [once, [1, 1, 1], 1]);
  await bought.broadcast();
  const check = resultChecks(app, w);
  const effects = () => [counts(), broadcasts(), seller.commands.length, held.nodeRequests.length];
  const before = effects(), reply = { status: 200, recorded: true, count: 1 };
  await w.discardReply('result', w.report);
  await unchanged();
  await check('submitted');
  assert.deepEqual(await w.result(), reply);
  await check('submitted');
  assert.deepEqual(await Promise.all([w.result(), w.result()]), [reply, reply]);
  await check('submitted');
  assert.deepEqual(effects(), before);
  clock.at += HOUR;
  assert.deepEqual(app.ports.delivery.effectAuthority(w.id), { ok: false, reason: 'expired' });
  assert.equal((await w.result()).count, 1);
  await unchanged();
  assert.equal(bought.read().status, 'agreement_pending');
  const reads = held.nodeRequests.length;
  await bought.becomesPayable();
  assert.ok(held.nodeRequests.slice(reads).some(({ body }) => body?.includes('getTransactionStatus')));
  assert.equal((await w.result()).count, 1);
  await unchanged();
  await check('submitted');
  assert.deepEqual(await w.result({ state: 'unknown' }), { ...reply, count: 2 });
  await check('submitted', 'unknown');
  const current = await w.current();
  await reopen();
  const resumed = effects();
  assert.deepEqual(await w.result(), { ...reply, count: 2 });
  await check('submitted', 'unknown');
  assert.deepEqual(effects(), resumed);
  await app.restart(false);
  assert.deepEqual((await w.get()).record, current);
  assert.equal(bought.read().status, 'awaiting_approval');
});

test('a submitted wallet result after the accepted CREATE makes the purchase eligible through the admitted client', async t => {
  const { app, counts, broadcasts, purchase } = await payableFlow(t), bought = await purchase(), { w, reports } = bought, once = [[w.jobId, w.hash, 'submitted', 1, false]];
  await bought.store(w.first);
  await bought.store(w.accepted, w.pending);
  const check = resultChecks(app, w);
  assert.deepEqual(await w.result(), { status: 200, recorded: true, count: 1 });
  await check('submitted');
  // The browser's report alone moves nothing: the node does not hold the CREATE yet.
  await bought.recheck();
  assert.deepEqual([bought.read().status, bought.read().state.protocol.stage], ['agreement_pending', 'agreement-signing']);
  assert.deepEqual([await reports(), broadcasts()], [once, 0]);
  await bought.issue();
  await bought.becomesPayable();
  assert.deepEqual([await reports(), counts(), broadcasts()], [once, [1, 1, 1], 1]);
  await check('submitted');
});

for (const state of ['rejected', 'unknown']) test(`a wallet report marked ${state} leaves the CREATE awaiting its chain receipt`, async t => {
  const { app, counts, broadcasts, purchase } = await payableFlow(t), bought = await purchase(), { w } = bought;
  await bought.store(w.first);
  await bought.store(w.accepted, w.pending);
  const check = resultChecks(app, w);
  assert.deepEqual(await w.result({ state }), { status: 200, recorded: true, count: 1 });
  await check(state);
  await bought.recheck();
  assert.deepEqual([bought.read().status, bought.read().state.protocol.stage], ['agreement_pending', 'agreement-signing']);
  assert.deepEqual([await w.current(), counts(), broadcasts()], [w.pending, [1, 1, 1], 0]);
  await check(state);
  await bought.issue();
  await bought.becomesPayable();
  assert.deepEqual([counts(), broadcasts()], [[1, 1, 1], 1]);
  await check(state);
});
