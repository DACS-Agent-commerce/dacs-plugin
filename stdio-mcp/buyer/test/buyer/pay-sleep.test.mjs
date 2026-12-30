import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

let template;
async function open(t) {
  let seconds = 500;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), { uptime: () => seconds * 1000 });
  // The fixture uses one offset for the calendar and the step counter. Both return to their earlier readings.
  function sleep(duration) {
    if (!(duration > 0)) { seconds += duration; return; }
    world.advance(duration * 1000);
    seconds += duration;
    world.advance(-duration * 1000);
  }
  const effects = () => {
    const { signatures, confirms, broadcasts } = world.effects();
    return [signatures, confirms, broadcasts];
  };
  return { world, anchored, sleep, effects, resume: () => settle(world.payDriver.resume({ purchaseId: anchored.id })) };
}

test('the time of the approval includes the interval before the challenge is saved', async t => {
  const { world, anchored, sleep, effects } = await open(t);
  world.on('service.issueApprovalChallenge', run => { sleep(301); return run(); });
  await world.pay(anchored);
  assert.equal(world.count('service.cancel'), 1);
  assert.equal((await world.saved(anchored.id)).approval2.closed, true);
  assert.equal(world.count('service.issueApprovalChallenge'), 1);
  assert.equal(world.count('service.approve'), 0);
  assert.deepEqual(effects(), [0, 0, 0]);
});

test('a saved payment keeps the same signing deadline across steps', async t => {
  const { world, anchored, sleep, effects, resume } = await open(t);
  world.on('wallet.authorizePaidWrite', async run => { const permit = await run(); world.stop('kill'); return permit; });
  assert.equal((await world.pay(anchored)).value.outcome.code, 'writes_stopped');
  world.on('wallet.authorizePaidWrite');
  world.stop(null);
  sleep(240);
  await resume();
  const saved = await world.saved(anchored.id);
  assert.deepEqual([saved.approval2.closed, saved.entry.payment, saved.held], [true, 'failed', ['anchor']]);
  await resume();
  assert.equal(world.count('service.cancel'), 1);
  assert.deepEqual((await world.saved(anchored.id)).debits, saved.debits);
  assert.equal(world.count('guard.claimPreparedWrite'), 0);
  assert.deepEqual(effects(), [0, 0, 0]);
  assert.equal(world.count('service.approve'), 1);
});

for (const [label, duration] of [['whole-second rounding', 239.5], ['the signing limit', 240], ['unavailable uptime', NaN], ['decreasing uptime', -1]]) {
  test('the wallet checks ' + label + ' at the payment signature', async t => {
    const { world, anchored, sleep, effects, resume } = await open(t);
    let atKey = false;
    world.on('guard.finalCheck', (run, { phase, ahead }) => {
      if (phase === 'sign' && !ahead) { atKey = true; sleep(duration); }
      return run();
    });
    const result = await world.pay(anchored);
    assert.equal(atKey, true);
    assert.deepEqual(effects(), [0, 0, 0]);
    assert.equal(world.guard.lastRefusal(anchored.id).code, duration > 0 ? 'approval_expired' : 'unavailable');
    assert.equal(result.value.outcome.cause, duration > 0 ? 'approval_expired' : 'unavailable');
    await resume();
    assert.deepEqual(effects(), [0, 0, 0]);
    assert.equal(world.count('guard.claimPreparedWrite'), 1);
  });
}

test('a payment stays issued and held while proof for taking back its claim is unavailable', async t => {
  const { world, anchored, sleep, effects, resume } = await open(t);
  world.on('guard.finalCheck', (run, { phase, ahead }) => {
    if (phase === 'sign' && !ahead) sleep(301);
    return run();
  });
  world.on('guard.withdrawPreparedWrite', (run, owner, input) => run(Object.freeze({}), input));
  const result = await world.pay(anchored);
  assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
  assert.equal(result.value.outcome.class, 'unknown');
  await resume();
  const { active, entry, held, slots } = await world.saved(anchored.id);
  assert.deepEqual([active, entry.payment, slots['2:payment'].writeState], [anchored.id, 'issued', 'issued']);
  assert.deepEqual(held, ['anchor', 'payment']);
  assert.deepEqual(effects(), [0, 0, 0]);
});

test('a shorter seller deadline applies inside the wallet', async t => {
  const { world, anchored, sleep, effects } = await open(t);
  const end = world.clock.now() + 180_000;
  world.on('readers.operation', run => {
    const copy = structuredClone(run());
    copy.state.protocol.sessionCommandCapability.expiresAt = end;
    return copy;
  });
  world.on('wallet.request', (run, request) => { if (request.method === 'sendTransaction') sleep(120); return run(); });
  await world.pay(anchored);
  assert.equal(world.count('guard.claimPreparedWrite'), 1);
  assert.deepEqual(effects(), [0, 0, 0]);
});

test('a payment with time remaining and a recent block signs once and completes after its signing deadline', async t => {
  const { world, anchored, sleep, effects, resume } = await open(t);
  const blockTime = world.node.included.at(-1).timestamp * 1000;
  world.advance(blockTime + 5000 - world.clock.now());
  // The client checks before saving the key call and again before signing. Simulate one sleep.
  let slept = false;
  world.on('guard.finalCheck', (run, { phase, ahead }) => {
    if (phase === 'sign' && !ahead && !slept) { slept = true; sleep(235); }
    if (phase === 'confirmTx') sleep(70);
    return run();
  });
  assert.equal((await world.pay(anchored)).value.status, 'settled_verified');
  assert.equal(slept, true);
  assert.equal((await resume()).value.status, 'settled_verified');
  assert.deepEqual(effects(), [1, 1, 1]);
});

test('a forward correction at challenge issuance sets the baseline for the next sleep', async t => {
  const { world, anchored, sleep, effects } = await open(t);
  world.on('service.issueApprovalChallenge', run => {
    world.advance(200_000);
    sleep(1);
    return run();
  });
  world.on('guard.expect', run => { sleep(240); return run(); });
  await world.pay(anchored);
  assert.equal(world.count('guard.expect'), 1);
  assert.equal(world.count('service.approve'), 0);
  assert.equal(world.guard.lastRefusal(anchored.id).code, 'approval_expired');
  assert.deepEqual(effects(), [0, 0, 0]);
});

test('a small forward correction leaves time for one payment', async t => {
  const { world, anchored, sleep, effects } = await open(t);
  world.on('service.issueApprovalChallenge', run => { world.advance(2000); sleep(1); return run(); });
  assert.equal((await world.pay(anchored)).value.status, 'settled_verified');
  assert.deepEqual(effects(), [1, 1, 1]);
});

test('an unreadable initial uptime holds the purchase before the payment question', async t => {
  const { world, anchored, sleep, effects } = await open(t);
  sleep(NaN);
  const before = await world.saved(anchored.id);
  const result = await world.pay(anchored);
  assert.equal(world.pages.length, 0);
  assert.equal(world.count('service.issueApprovalChallenge'), 0);
  assert.equal(world.count('service.cancel'), 0);
  assert.deepEqual(await world.saved(anchored.id), before);
  assert.equal(world.guard.lastRefusal(anchored.id).code, 'unavailable');
  assert.equal(result.value.outcome.code, 'unavailable');
  assert.match(result.value.message, /^This purchase is held because the payment clock is unavailable\./);
  assert.deepEqual(effects(), [0, 0, 0]);
});

test('the claim checks elapsed time after the permit and before marking the slot issued', async t => {
  const { world, anchored, sleep, effects } = await open(t);
  world.on('guard.claimPreparedWrite', run => { sleep(240); return run(); });
  await world.pay(anchored);
  assert.equal(world.count('wallet.authorizePaidWrite'), 1);
  assert.equal(world.count('guard.claimPreparedWrite'), 1);
  assert.equal(world.guard.lastRefusal(anchored.id).code, 'approval_expired');
  assert.equal(world.count('guard.withdrawPreparedWrite'), 0);
  assert.equal(world.count('service.nativePaymentLane'), 0);
  assert.equal((await world.saved(anchored.id)).slots['2:payment'].writeState, 'approved');
  assert.deepEqual(effects(), [0, 0, 0]);
});

test('the guard notes the purchase when the clock owner or payment step is absent', async t => {
  const { world, anchored } = await open(t);
  const owner = await world.journal.withLock(live => live);
  const { guard } = world, { id } = anchored;
  assert.throws(() => guard.startPaymentClock(owner, id), { code: 'purchase_lane_owner_required' });
  assert.equal(guard.lastRefusal(id).code, 'purchase_lane_owner_required');
  assert.throws(() => guard.limitPaymentTime(owner, id, anchored.deadlineAt), { code: 'approval_step_required' });
  assert.equal(guard.lastRefusal(id).code, 'approval_step_required');
});
