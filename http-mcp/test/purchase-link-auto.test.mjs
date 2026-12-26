import test from 'node:test';
import assert from 'node:assert/strict';
import { createPurchaseAutoAdvance, purchasePhase } from '../src/portal/purchase-auto-advance.mjs';

for (const stage of ['delivered', 'awaiting-countersignature']) {
  test('automatic checking ends on a closed link at ' + stage, async () => {
    const final = { linkClosed: true, status: 'settled_verified', autoAdvance: { requiresSignature: false },
      evidence: { protocol: { stage, delivery: { report: { title: 'Saved report' } } } } };
    const drawn = [], errors = [], timers = new Set();
    let reads = 0;
    const auto = createPurchaseAutoAdvance({
      read: async () => {
        if (++reads > 1) throw Object.assign(new Error('operation not found'), { code: 'not_found' });
        return final;
      },
      render: view => drawn.push(view), notice: message => errors.push(message),
      lock: () => errors.push('button'), refusal: () => errors.push('refusal'),
      setTimer(fn) { timers.add(fn); return fn; }, clearTimer(fn) { timers.delete(fn); },
    });
    auto.observe({ status: 'payment_uncertain' });
    assert.equal(timers.size, 1);
    await auto.check();
    auto.resume();
    assert.equal(purchasePhase(final), 'ended');
    assert.equal(timers.size, 0);
    assert.equal(await auto.check(), final);
    assert.deepEqual(drawn, [final]);
    assert.deepEqual(errors, []);
    assert.equal(reads, 1);
    auto.destroy();
  });
}

test('a closing read stays visible when a click pauses automatic checks', async () => {
  const final = { linkClosed: true, status: 'settled_verified', evidence: { protocol: { stage: 'delivered' } } };
  const draws = [], errors = [], gate = Promise.withResolvers();
  let reads = 0;
  const auto = createPurchaseAutoAdvance({
    read: async () => {
      if (++reads > 1) throw Object.assign(new Error('operation not found'), { code: 'not_found' });
      return gate.promise;
    },
    render: view => draws.push(view), refusal: error => errors.push(error), lock: () => errors.push('button'),
  });
  const pending = auto.check();
  const click = auto.pause();
  gate.resolve(final);
  await Promise.all([pending, click]);
  assert.deepEqual(draws, [final]);
  assert.equal(await auto.check(), final);
  auto.resume();
  assert.equal(reads, 1);
  assert.deepEqual(errors, []);
  auto.destroy();
});
