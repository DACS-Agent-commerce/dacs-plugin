import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
let template;

test('a height refusal after the sign and confirmation checks keeps the payment claimed and both amounts held', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const { id } = anchored, before = await world.saved(id), passed = [], refusals = [];
  world.on('wallet.request', (run, request) => {
    if (request.method !== 'sendTransaction') return run();
    for (const phase of ['sign', 'confirmTx']) {
      world.guard.finalCheck({ phase });
      passed.push(phase);
    }
    throw new OperationError('paid_approval_height', 'paid_approval_height');
  });
  world.on('guard.withdrawPreparedWrite', async (run, owner, input) => {
    try { return await run(); } catch (error) {
      refusals.push([input.refusal, error.code]);
      throw error;
    }
  });
  const result = await world.pay(anchored);
  assert.equal(result.code, null, result.message);
  assert.deepEqual(passed, ['sign', 'confirmTx']);
  assert.deepEqual(refusals, [['paid_approval_height', 'approval_write_unproven']]);
  assert.equal(result.value.outcome.class, 'unknown');
  const { entry, slots, active, held, debits } = await world.saved(id);
  assert.deepEqual([entry.payment, slots['2:payment'].writeState, active], ['issued', 'issued', id]);
  assert.deepEqual(held, ['anchor', 'payment']);
  assert.deepEqual(debits, before.debits);
  assert.deepEqual([world.count('guard.claimPreparedWrite'), world.count('service.cancel')], [1, 0]);
  const { signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([signatures, confirms, broadcasts], [0, 0, 0]);
});

test('a height refusal on the fifth permit attempt returns to review before one payment', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  let attempts = 0;
  world.on('wallet.authorizePaidWrite', run => {
    if (++attempts < 5) throw new OperationError('paid_approval_stale', 'paid_approval_stale');
    return run();
  });
  const refusals = [];
  world.on('wallet.request', async (run, request) => {
    if (request.method !== 'sendTransaction' || attempts !== 5) return run();
    // Advance the node between the two height reads on each signing attempt.
    let reads = 0;
    world.node.onCall = ({ message }) => {
      if (message === 'getLastBlockNumber' && ++reads % 2 === 0) world.node.height++;
    };
    try {
      const answer = await run();
      refusals.push(answer.error?.code);
      return answer;
    } finally { world.node.onCall = null; }
  });
  const result = await world.pay(anchored);
  assert.equal(result.code, null, result.message);
  assert.deepEqual(refusals, ['paid_approval_height']);
  const pages = world.pages.filter(page => page.kind === 'payment');
  assert.equal(pages.length, 2);
  assert.match(pages[1].card.rows[0][1], /^The block height was too old/);
  assert.deepEqual([attempts, world.count('guard.claimPreparedWrite'), world.count('guard.withdrawPreparedWrite')], [6, 2, 1]);
  assert.equal(result.value.status, 'settled_verified');
  const { signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([signatures, confirms, broadcasts, world.count('service.cancel')], [1, 1, 1, 0]);
});
