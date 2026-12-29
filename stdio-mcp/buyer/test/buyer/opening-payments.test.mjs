import assert from 'node:assert/strict';
import test from 'node:test';
import { createPaymentWorld, holdTime, PAYMENTS, secondsUntil } from '../helpers/start-payment-world.mjs';

test('five reported payments receive node checks while startup sellers are silent', async t => {
  // The setup clock advances with both buyer clocks while the scripted node is creating the five fixtures.
  const real = performance.now.bind(performance), origin = real();
  t.mock.method(performance, 'now', () => origin + (real() - origin) / 20);
  const world = await createPaymentWorld(t), ids = [];
  for (let i = 0; i < 5; i++) {
    ids.push(await world.pay(i));
    t.diagnostic('Saved payment ' + ids.length);
  }
  world.reopen(ids);
  const before = world.left(), charges = ids.map(world.charge);
  world.seller.asked.length = 0;
  world.seller.mode = 'silent';
  holdTime(t);
  const start = world.start();
  // Three silent reports take six seconds. Let the next node read span the rest of the seller window.
  let delayed = false;
  world.node.onRead = name => {
    world.node.lag = 0;
    if (!delayed && name === 'getTransactionStatus' && world.seller.asked.length === 3) {
      delayed = true;
      world.node.lag = 2000;
    }
  };
  let elapsed = 0;
  const at = performance.now();
  // Match the monotonic deadline to the simulated network and wall clocks on restart.
  t.mock.method(performance, 'now', () => at + elapsed);
  world.advance = ms => { elapsed += ms; };
  try {
    const { seconds, answer } = await secondsUntil(t, world, start.get(), 60, true, 100);
    assert.ok(answer, 'the opening completed within the read budget');
    assert.equal(answer.code, null);
    assert.deepEqual(ids.map(id => answer.value.readers.operation(id).status), Array(5).fill('settled_verified'));
    assert.equal(delayed, true);
    assert.deepEqual(world.seller.asked, Array(3).fill(PAYMENTS));
    assert.ok(seconds <= 10, String(seconds));
    assert.deepEqual([ids.map(world.charge), world.left()], [charges, before]);
  } finally { await secondsUntil(t, world, start.close()); }
});
