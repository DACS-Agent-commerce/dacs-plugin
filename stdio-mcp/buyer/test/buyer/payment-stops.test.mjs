import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

let template;
for (const point of ['pay-approval', 'wallet.preparePaidWrite', 'payment', 'guard.recordPreparedWrite', 'wallet.authorizePaidWrite', 'guard.claimPreparedWrite']) {
  test(`a stop at ${point} keeps the order, approval and both reservations`, async t => {
    let before;
    const stop = w => {
      before = standing(w);
      w.stop(point === 'payment' ? 'client_disconnected' : 'kill');
    };
    const standing = w => [w.journalFile, w.ledgerFile].map(file => readFileSync(file, 'utf8'));
    const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), {
      answer(page, w) {
        if (page.kind === point) stop(w);
        return 'approve';
      },
    });
    if (point.includes('.')) world.on(point, () => {
      if (point === 'wallet.authorizePaidWrite') {
        before = standing(world);
        throw Object.assign(new Error('writes_stopped'), { code: 'writes_stopped' });
      }
      stop(world);
      throw Object.assign(new Error('unavailable'), { code: 'unavailable' });
    });
    const start = world.effects(), { code, value } = await world.pay(anchored);
    assert.ok(before);
    assert.deepEqual([code, value?.outcome.code, world.count('service.cancel')], [null, 'writes_stopped', 0]);
    assert.deepEqual(standing(world), before);
    const saved = await world.saved(anchored.id);
    assert.deepEqual(saved.held, ['anchor', 'payment']);
    if (point === 'pay-approval') assert.equal(world.count('guard.recordApproval2'), 0);
    else assert.equal(saved.approval2.closed, false);
    assert.deepEqual([world.effects().signatures, world.effects().broadcasts], [start.signatures, start.broadcasts]);
  });
}

test('declining a payment preview ends the unpaid order once', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), { answer: page => page.kind === 'payment' ? 'deny' : 'approve' });
  const { value } = await world.pay(anchored);
  assert.deepEqual([value.status, value.outcome.cause, world.count('service.cancel')], ['order_recorded_never_paid', 'approval_declined', 1]);
  assert.equal((await world.saved(anchored.id)).approval2.closed, true);
});
