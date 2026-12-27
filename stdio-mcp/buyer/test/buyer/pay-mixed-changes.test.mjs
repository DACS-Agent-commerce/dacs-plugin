// Payment refusal text across three fee changes, three height refusals, and both mixtures.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { FEE_CHANGED_TEXT, HEIGHT_REFUSED_TEXT, UNSIGNED_PAYMENT_TEXT } = await import('../../src/outcomes.mjs');
const payPages = world => world.pages.filter(page => page.kind === 'payment');

let sharedTpl = null;
const getTpl = t => sharedTpl ??= createAnchoredTemplate(t);

const CASES = [
  { name: 'three fee changes', seq: ['fee', 'fee', 'fee'], cause: 'paid_approval_stale', message: FEE_CHANGED_TEXT },
  { name: 'three height refusals', seq: ['height', 'height', 'height'], cause: 'paid_approval_height', message: HEIGHT_REFUSED_TEXT },
  { name: 'one fee change then two height refusals', seq: ['fee', 'height', 'height'], cause: 'paid_approval_height', message: UNSIGNED_PAYMENT_TEXT },
  { name: 'two height refusals then one fee change', seq: ['height', 'height', 'fee'], cause: 'paid_approval_stale', message: UNSIGNED_PAYMENT_TEXT },
];

for (const { name, seq, cause, message } of CASES) {
  test(`payment refusal text matches the change sequence (${name})`, async t => {
    let sent = 0;
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('wallet.request', (run, request) => {
      if (payPages(world).length && request.method === 'sendTransaction' && sent < seq.length) {
        const kind = seq[sent++];
        if (kind === 'fee') {
          world.node.height++;
          world.node.networkFee++;
          return { success: false, data: null, error: { code: 'paid_approval_mismatch' } };
        }
        world.rawGuard.finalCheck({ phase: 'sign' });
        throw new OperationError('paid_approval_height', 'private wallet detail');
      }
      return run();
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(payPages(world).length, 3);
    assert.equal(sent, 3);
    assert.equal(res.value.status, 'cancelled');
    assert.equal(res.value.outcome.code, 'cancelled');
    assert.equal(res.value.outcome.cause, cause);
    assert.equal(res.value.message, message);
    assert.equal(world.count('guard.claimPreparedWrite'), 3);
    assert.equal(world.count('guard.withdrawPreparedWrite'), 3);
    assert.equal(world.count('service.nativePaymentLane'), 1);
    assert.equal(world.node.broadcasts, 0);
    const saved = await world.saved(anchored.id);
    assert.equal(saved.entry.payment, 'failed');
    assert.deepEqual(saved.held, ['anchor', 'payment']);
  });
}

test('two height refusals then one fee change keeps the neutral text when cancel stays open', async t => {
  const seq = ['height', 'height', 'fee'];
  let sent = 0;
  const { world, anchored } = await openFromTemplate(t, await getTpl(t));
  world.on('wallet.request', (run, request) => {
    if (payPages(world).length && request.method === 'sendTransaction' && sent < seq.length) {
      const kind = seq[sent++];
      if (kind === 'fee') {
        world.node.height++;
        world.node.networkFee++;
        return { success: false, data: null, error: { code: 'paid_approval_mismatch' } };
      }
      world.rawGuard.finalCheck({ phase: 'sign' });
      throw new OperationError('paid_approval_height', 'private wallet detail');
    }
    return run();
  });
  world.on('service.cancel', () => { throw new OperationError('cancel_lost', 'cancel_lost'); });
  const res = await world.pay(anchored);
  assert.equal(payPages(world).length, 3);
  assert.equal(sent, 3);
  assert.equal(res.value.outcome.code, 'cancel_lost');
  assert.equal(res.value.outcome.cause, 'paid_approval_stale');
  assert.equal(res.value.message, UNSIGNED_PAYMENT_TEXT);
  assert.deepEqual((await world.saved(anchored.id)).held, ['anchor', 'payment']);
});
