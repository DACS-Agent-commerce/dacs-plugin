// A client recheck keeps a recorded order open with both amounts. A seller's own refusal follows the seller path.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const { OperationError, SellerRefusedError } = await import('@kynesyslabs/dacs-client');

const HOSTILE = 'seller-provided-text https://seller.invalid/pay', CHECKS = ['commitment_unverified', 'agreement_unverified'], BOTH = ['anchor', 'payment'];
const ASKED_ONCE = { pages: ['pay-approval'], signatures: 0, broadcasts: 0 };

let template = null;
/** A purchase whose client answers the request for the payment's challenge with `error`, once the buyer has said yes. */
async function refusedAtChallenge(t, error) {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t))), start = world.effects();
  world.on('service.issueApprovalChallenge', () => {
    if (error instanceof OperationError) world.ops.record(anchored.id, 'commitment_recheck_refused', { stage: 'pre-approval', reason: error.code });
    throw error;
  });
  const first = await world.pay(anchored);
  world.on('service.issueApprovalChallenge');
  const seen = () => ({ pages: world.pages.map(({ kind }) => kind), signatures: world.effects().signatures - start.signatures, broadcasts: world.effects().broadcasts - start.broadcasts, cancels: world.count('service.cancel') });
  return { world, id: anchored.id, first, seen };
}

for (const code of CHECKS) {
  test(`a saved ${code} keeps the payment open with both amounts and no second question`, async t => {
    const { world, id, first, seen } = await refusedAtChallenge(t, new OperationError(code, code)), saved = await world.saved(id);
    assert.deepEqual([first.code, first.value.status, first.value.outcome.class, first.value.outcome.code], [null, 'awaiting_approval', 'unknown', code]);
    assert.deepEqual([world.readers.operation(id).status, saved.entry.payment, saved.approval2, saved.held], ['awaiting_approval', 'approved', null, BOTH]);
    assert.deepEqual(seen(), { ...ASKED_ONCE, cancels: 0 });

    const next = await settle(world.payDriver.resume({ purchaseId: id })), held = await world.saved(id);
    assert.deepEqual([next.code, next.value.outcome.code, next.value.outcome.cause, world.readers.operation(id).status], [null, code, undefined, 'awaiting_approval']);
    assert.deepEqual([held.entry.payment, held.held, seen()], ['approved', BOTH, { ...ASKED_ONCE, cancels: 0 }]);
  });
}

test('a saved recheck remains held when cancellation is unavailable', async t => {
  const { world, id, seen } = await refusedAtChallenge(t, new OperationError('commitment_unverified', 'commitment_unverified'));
  world.on('service.cancel', async () => { throw new OperationError('cancel_lost', 'cancel_lost'); });
  const next = await settle(world.payDriver.resume({ purchaseId: id })), saved = await world.saved(id);
  assert.deepEqual([next.value.outcome.class, next.value.outcome.code, world.readers.operation(id).status], ['unknown', 'commitment_unverified', 'awaiting_approval']);
  assert.deepEqual([saved.entry.payment, saved.held, seen()], ['approved', BOTH, { ...ASKED_ONCE, cancels: 0 }]);
});

test('a refusal of the seller with the word of an own check ends the payment as every refusal of a seller does', async t => {
  for (const code of CHECKS) {
    const { world, id, first, seen } = await refusedAtChallenge(t, new SellerRefusedError(code, HOSTILE, 409));
    assert.deepEqual([first.code, first.value.outcome.code, first.value.outcome.cause, world.readers.operation(id).status], [null, 'order_recorded_never_paid', 'buyer_operation_refused', 'cancelled'], code);
    assert.ok(!JSON.stringify(first.value).includes(code) && !JSON.stringify(first.value).includes('seller.invalid'), code);
    assert.deepEqual(seen(), { ...ASKED_ONCE, cancels: 1 }, code);
  }
});

test('only the last client recheck at the current stage supplies the hold code', async t => {
  const { world, anchored: { id: purchaseId } } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const before = world.effects();
  const record = (stage, reason) => world.ops.record(purchaseId, 'commitment_recheck_refused', { stage, reason });
  const read = async () => (await world.buyer.resume({ purchaseId })).outcome.code;
  record('pre-approval', 'commitment_unverified');
  assert.equal(await read(), 'commitment_unverified');
  record('handoff', 'agreement_unverified');
  assert.equal(await read(), 'purchase_release_unproven');
  record('pre-approval', 'agreement_unverified');
  assert.equal(await read(), 'agreement_unverified');
  record('pre-approval', 'rpc_unavailable');
  assert.equal(await read(), 'purchase_release_unproven');
  assert.deepEqual((await world.saved(purchaseId)).held, BOTH);
  assert.deepEqual(world.effects(), before);
});
