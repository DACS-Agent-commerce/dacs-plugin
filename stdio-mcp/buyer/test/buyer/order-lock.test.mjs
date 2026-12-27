import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
let template;
const open = async t => openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
const record = (world, id) => world.ops.record(id, 'commitment_recheck_refused', { stage: 'pre-approval', reason: 'agreement_unverified' });

async function held(world, id, cancels = 0) {
  const { signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([signatures, confirms, broadcasts, world.count('service.cancel')], [0, 0, 0, cancels]);
  assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
}

test('the client result alone keeps the payment open when the saved check is unavailable', async t => {
  const { world, anchored } = await open(t);
  world.on('service.issueApprovalChallenge', () => { throw new OperationError('agreement_unverified', 'unconfirmed'); });
  const result = await world.pay(anchored);
  assert.equal(result.value?.outcome.code, 'agreement_unverified');
  assert.equal(world.readers.operation(anchored.id).status, 'awaiting_approval');
  await held(world, anchored.id);
});

test('the second locked read sees a recheck saved during resume', async t => {
  const { world, anchored: { id } } = await open(t);
  world.on('readers.history', run => {
    const earlier = run();
    world.on('readers.history');
    record(world, id);
    return earlier;
  });
  const view = await world.buyer.resume({ purchaseId: id });
  assert.equal(view.outcome.code, 'agreement_unverified');
  await held(world, id);
});

test('a stop at the handoff leaves the second approval open', async t => {
  const { world, anchored } = await open(t);
  const agreement = doubles.agreements.get(anchored.operation.terms.protocol.jobId);
  world.on('service.approve', async run => {
    const { hash } = agreement;
    agreement.hash = 'e'.repeat(64);
    try { return await run(); } finally { agreement.hash = hash; world.stop('kill'); }
  });
  const result = await world.pay(anchored);
  assert.equal(result.value?.outcome.code, 'writes_stopped');
  assert.equal((await world.saved(anchored.id)).approval2.closed, false);
  assert.equal(world.count('guard.closeBinding'), 0);
  await held(world, anchored.id);
});

for (const reason of ['ended', 'elapsed']) test(`the final wallet request checks the saved purchase when it has ${reason}`, async t => {
  const { world, anchored } = await open(t);
  let checked = false;
  world.on('guard.finalCheck', (run, { phase, ahead }) => {
    const result = run();
    if (phase === 'sign' && ahead) {
      world.on('readers.operation', read => {
        world.on('readers.operation');
        checked = true;
        const operation = read();
        return reason === 'ended' ? { ...operation, status: 'cancelled' } : { ...operation, expiresAt: new Date(world.clock.now()).toISOString() };
      });
    }
    return result;
  });
  await world.pay(anchored);
  assert.equal(world.count('wallet.request'), 1);
  assert.equal(checked, true);
  await held(world, anchored.id);
});

test('the purchase ending and a payment in a second process share the same lock', { timeout: 90_000 }, async t => {
  const { world, anchored: { id, deadlineAt } } = await open(t);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(new URL('../helpers/held-payment-child.mjs', import.meta.url), [world.home, id, String(world.clock.now())],
    { env, signal: t.signal, timeout: 80_000 });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(async () => { child.kill(); await closed; });
  const answer = () => new Promise((resolve, reject) => {
    const ended = () => finish(new Error('payment process closed'));
    function finish(error, message) {
      child.off('message', receive).off('error', finish).off('exit', ended);
      if (error) reject(error);
      else resolve(message);
    }
    function receive(message) { if (message?.kind !== 'dacs-test-activation') finish(null, message); }
    child.on('message', receive).once('error', finish).once('exit', ended);
    if (!child.connected) ended();
  });
  assert.equal(await answer(), 'ready');
  const attempt = () => { const result = answer(); child.send('pay'); return result; };
  record(world, id);
  world.advance(deadlineAt - world.clock.now() + 1);
  let during;
  world.on('service.cancel', async run => { during = await attempt(); return run(); });
  const result = await world.buy();
  const silent = { signatures: 0, confirms: 0, broadcasts: 0, cancels: 0 };
  assert.deepEqual(during, { code: 'journal_locked', status: 'awaiting_approval', ...silent });
  assert.equal(result.value?.status, 'order_recorded_never_paid');
  const { code, ...after } = await attempt();
  assert.deepEqual(after, { status: 'expired', ...silent }, code);
  await held(world, id, 1);
});
