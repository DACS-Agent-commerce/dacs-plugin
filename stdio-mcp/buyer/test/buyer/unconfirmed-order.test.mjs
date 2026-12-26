// A payment whose recorded order the client cannot confirm after the buyer's yes: it stays open with both amounts, and the next call ends it on the
// client's proof. A seller's refusal with the same word is handled as every refusal of a seller.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const { OperationError, SellerRefusedError } = await import('@kynesyslabs/dacs-client');
const { WireError } = await import('@kynesyslabs/dacs/wire');

const HOSTILE = 'seller-provided-text https://seller.invalid/pay', CHECKS = ['commitment_unverified', 'agreement_unverified'], BOTH = ['anchor', 'payment'];
const ASKED_ONCE = { pages: ['pay-approval'], signatures: 0, broadcasts: 0 };

let template = null;
/** A purchase whose client answers the request for the payment's challenge with `error`, once the buyer has said yes. */
async function refusedAtChallenge(t, error) {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t))), start = world.effects();
  world.on('service.issueApprovalChallenge', () => { throw error; });
  const first = await world.pay(anchored);
  world.on('service.issueApprovalChallenge');
  const seen = () => ({ pages: world.pages.map(({ kind }) => kind), signatures: world.effects().signatures - start.signatures, broadcasts: world.effects().broadcasts - start.broadcasts, cancels: world.count('service.cancel') });
  return { world, id: anchored.id, first, seen };
}

for (const code of CHECKS) for (const [name, make] of [['the client', () => new OperationError(code, code)], ['its wire check', () => new WireError(code, 503)]]) {
  test(`a payment stays open with both amounts when ${name} answers ${code}, and the next call ends it with no second question`, async t => {
    const { world, id, first, seen } = await refusedAtChallenge(t, make()), saved = await world.saved(id);
    assert.deepEqual([first.code, first.value.status, first.value.outcome.class, first.value.outcome.code], [null, 'awaiting_approval', 'unknown', code]);
    assert.deepEqual([world.readers.operation(id).status, saved.entry.payment, saved.approval2, saved.held], ['awaiting_approval', 'approved', null, BOTH]);
    assert.deepEqual(seen(), { ...ASKED_ONCE, cancels: 0 });

    const next = await settle(world.payDriver.resume({ purchaseId: id })), ended = await world.saved(id);
    assert.deepEqual([next.code, next.value.outcome.code, next.value.outcome.cause, world.readers.operation(id).status], [null, 'order_recorded_never_paid', 'approval_write_spent', 'cancelled']);
    assert.deepEqual([ended.entry.payment, ended.held, seen()], ['failed', BOTH, { ...ASKED_ONCE, cancels: 1 }]);
  });
}

test('without the proof of the client the next call leaves such a payment open with both amounts', async t => {
  const { world, id, seen } = await refusedAtChallenge(t, new OperationError('commitment_unverified', 'commitment_unverified'));
  world.on('service.cancel', async () => { throw new OperationError('cancel_lost', 'cancel_lost'); });
  const next = await settle(world.payDriver.resume({ purchaseId: id })), saved = await world.saved(id);
  assert.deepEqual([next.value.outcome.class, next.value.outcome.code, world.readers.operation(id).status], ['unknown', 'approval_write_spent', 'awaiting_approval']);
  assert.deepEqual([saved.entry.payment, saved.held, seen()], ['approved', BOTH, { ...ASKED_ONCE, cancels: 1 }]);
});

test('a refusal of the seller with the word of an own check ends the payment as every refusal of a seller does', async t => {
  for (const code of CHECKS) {
    const { world, id, first, seen } = await refusedAtChallenge(t, new SellerRefusedError(code, HOSTILE, 409));
    assert.deepEqual([first.code, first.value.outcome.code, first.value.outcome.cause, world.readers.operation(id).status], [null, 'order_recorded_never_paid', 'buyer_operation_refused', 'cancelled'], code);
    assert.ok(!JSON.stringify(first.value).includes(code) && !JSON.stringify(first.value).includes('seller.invalid'), code);
    assert.deepEqual(seen(), { ...ASKED_ONCE, cancels: 1 }, code);
  }
});
