// Mixed fee and block-height refusals across a stop and a later payment step in the same process.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { UNSIGNED_PAYMENT_TEXT } = await import('../../src/outcomes.mjs');

const payPages = world => world.pages.filter(page => page.kind === 'payment');

let sharedTpl = null;
const getTpl = t => sharedTpl ??= createAnchoredTemplate(t);

test('mixed refusals across a stop keep the neutral text (one fee change before claim, stop, then two height refusals)', async t => {
  let authorized = 0, sent = 0, stopped = false;
  const { world, anchored } = await openFromTemplate(t, await getTpl(t));
  world.on('wallet.authorizePaidWrite', async (run, prepared, content) => {
    if (authorized++ === 0) {
      world.node.height++;
      world.node.networkFee++;
      throw new OperationError('paid_approval_stale', 'paid_approval_stale');
    }
    return run(prepared, content);
  });
  world.on('wallet.request', (run, request) => {
    if (payPages(world).length && request.method === 'sendTransaction' && sent < 2) {
      sent++;
      world.rawGuard.finalCheck({ phase: 'sign' });
      throw new OperationError('paid_approval_height', 'private wallet detail');
    }
    return run();
  });
  // Stop after page 2 is saved so the first step ends cleanly with renewed state intact.
  world.on('guard.refreshPreparedWrite', async (run, owner, input) => {
    const result = await run(owner, input);
    if (authorized === 1 && !stopped) {
      stopped = true;
      world.stop('kill');
    }
    return result;
  });

  const first = await world.pay(anchored);
  assert.equal(first.code, null, first.message);
  assert.equal(stopped, true);
  assert.equal(authorized, 1);
  assert.equal(sent, 0);
  assert.equal(payPages(world).length, 2);
  assert.equal(first.value.outcome.code, 'writes_stopped');
  assert.equal(first.value.outcome.class, 'held');
  assert.equal(world.node.broadcasts, 0);

  world.on('guard.refreshPreparedWrite');
  world.stop(null);

  const second = await world.pay(anchored);
  assert.equal(second.code, null, second.message);
  assert.equal(payPages(world).length, 3);
  assert.equal(sent, 2);
  assert.equal(world.count('guard.claimPreparedWrite'), 2);
  assert.equal(world.count('guard.withdrawPreparedWrite'), 2);
  assert.equal(world.count('service.nativePaymentLane'), 1);
  assert.equal(world.node.broadcasts, 0);
  assert.equal(second.value.status, 'cancelled');
  assert.equal(second.value.outcome.code, 'cancelled');
  assert.equal(second.value.outcome.cause, 'paid_approval_height');
  assert.equal(second.value.message, UNSIGNED_PAYMENT_TEXT);
  const saved = await world.saved(anchored.id);
  assert.equal(saved.entry.payment, 'failed');
  assert.deepEqual(saved.held, ['anchor']);
});

test('a height refusal followed by a stop refuses the next step with approval_write_spent and neutral text', async t => {
  let sent = 0, stopped = false;
  const { world, anchored } = await openFromTemplate(t, await getTpl(t));
  world.on('wallet.request', (run, request) => {
    if (payPages(world).length && request.method === 'sendTransaction' && sent < 3) {
      const idx = sent++;
      if (idx === 0) {
        world.rawGuard.finalCheck({ phase: 'sign' });
        throw new OperationError('paid_approval_height', 'private wallet detail');
      }
      world.node.height++;
      world.node.networkFee++;
      return { success: false, data: null, error: { code: 'paid_approval_mismatch' } };
    }
    return run();
  });
  world.on('guard.refreshPreparedWrite', async (run, owner, input) => {
    const result = await run(owner, input);
    if (sent === 1 && !stopped) {
      stopped = true;
      world.stop('kill');
    }
    return result;
  });

  const first = await world.pay(anchored);
  assert.equal(first.code, null, first.message);
  assert.equal(stopped, true);
  assert.equal(sent, 1);
  assert.equal(payPages(world).length, 2);
  assert.equal(first.value.outcome.code, 'writes_stopped');
  assert.equal(first.value.outcome.class, 'held');
  assert.equal(world.node.broadcasts, 0);

  world.on('guard.refreshPreparedWrite');
  world.stop(null);

  const second = await world.pay(anchored);
  assert.equal(second.code, null, second.message);
  assert.equal(payPages(world).length, 2);
  assert.equal(sent, 1);
  assert.equal(world.count('guard.claimPreparedWrite'), 1);
  assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
  assert.equal(world.count('service.nativePaymentLane'), 1);
  assert.equal(world.node.broadcasts, 0);
  assert.equal(second.value.status, 'cancelled');
  assert.equal(second.value.outcome.code, 'cancelled');
  assert.equal(second.value.outcome.cause, 'approval_write_spent');
  assert.equal(second.value.message, UNSIGNED_PAYMENT_TEXT);
  const saved = await world.saved(anchored.id);
  assert.equal(saved.entry.payment, 'failed');
  assert.deepEqual(saved.held, ['anchor']);
});
