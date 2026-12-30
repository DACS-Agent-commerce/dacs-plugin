// A step that is refused after the buyer's yes and before the payment is claimed. The purchase ends when the saved approval can't pay any more,
// and otherwise the next call goes on with that approval and asks no question a second time.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const { canReadIssuance } = await import('../../src/purchase-store.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');
const { endingTexts, HELD_HANDOFF_TEXT, KEPT, KEPT_AMOUNT_TEXT, UNSIGNED_PAYMENT_TEXT } = await import('../../src/outcomes.mjs');
const { PAYMENT_FEES_ROSE_TEXT } = await import('../../src/page.mjs');
const coded = code => new OperationError(code, code), MINUTE = 60_000, CUT = 'rpc_unavailable';

let template = null;
const open = async (t, opts) => { const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), opts); return { world, anchored, id: anchored.id }; };
const resume = (world, id) => settle(world.payDriver.resume({ purchaseId: id }));
const kinds = world => world.pages.map(({ kind }) => kind), proofs = world => world.argsOf('wallet.request').filter(([request]) => request.method === 'sign').length;
/** Let the nth call of `label` fail, before it runs or after it. */
const cutAt = (label, { nth = 1, after = false, code = CUT, when = () => true } = {}) => world => {
  let calls = 0;
  world.on(label, async (run, ...args) => {
    if (!when(...args) || ++calls !== nth) return run();
    if (after) await run();
    throw coded(code);
  });
  return () => world.on(label);
};
/** The client takes the proof and hands out no payment, because the network fee is over the limit just then. It keeps the purchase approved. */
const holdHandoff = answer => world => {
  world.on('service.approve', async run => { const { networkFee } = world.node; world.node.networkFee = 1000; try { return await run(); } catch (error) { return answer(error); } finally { world.node.networkFee = networkFee; } });
  return () => world.on('service.approve');
};
/** Let the opening of the guard's step fail, which gives its answer at once. */
const cutStep = world => { world.on('guard.beginStep', () => { throw coded(CUT); }); return () => world.on('guard.beginStep'); };

const ENDS = {
  'the move of the amounts to the day of the yes': { cut: cutAt('lane.rolloverIfDue') },
  'the check of the budget': { cut: cutAt('lane.checkBudget', { nth: 2, code: 'purchase_budget_cap_exceeded' }), cause: 'purchase_budget_cap_exceeded' },
  'the challenge of the client': { cut: cutAt('service.issueApprovalChallenge') },
  'a challenge with another text': { cut(world) { world.on('service.issueApprovalChallenge', async run => ({ ...await run(), message: 'other' })); return () => world.on('service.issueApprovalChallenge'); }, cause: 'approval_prompt_mismatch' },
  'the record of the approval': { cut: cutAt('guard.recordApproval2') },
  'the answer to the signature of the proof': { cut: cutAt('wallet.request', { after: true }), proofs: 1 },
  'the proof at the client': { cut: cutAt('service.approve'), proofs: 1 },
  'a payment that the client never hands out': { cut: holdHandoff(() => ({ payload: null, refused: 'payment_terms_cancelled' })), cause: 'payment_terms_cancelled', proofs: 1 },
  'the time of the approval': { cut(world) { world.on('guard.recordApproval2', async run => { const saved = await run(); world.advance(6 * MINUTE); return saved; }); return () => world.on('guard.recordApproval2'); }, cause: 'approval_expired' },
  'the bond of the payment to its reservation': { cut: cutAt('lane.bindReservedWrite', { when: (_, { stage }) => stage === 'payment' }), cause: 'purchase_reservation_unbound', proofs: 1, isHandedOut: true, isUnboundHandoff: true },
  'the saved cost of the order record': { cut: cutAt('savedPurchases.getCharge'), proofs: 1, isHandedOut: true, isFreed: true },
  'a claim that saved nothing': { cut: cutAt('guard.claimPreparedWrite'), proofs: 1, isHandedOut: true, isFreed: true, pages: ['pay-approval', 'payment'] },
};
for (const [name, { cut, cause = CUT, proofs: signed = 0, isHandedOut = false, isFreed = false, isUnboundHandoff = false, pages = ['pay-approval'] }] of Object.entries(ENDS)) {
  test(`a refusal after the yes ends the purchase when no saved approval can still pay: ${name}`, async t => {
    const { world, anchored, id } = await open(t), undo = cut(world), start = world.effects(), { code, value } = await world.pay(anchored), saved = await world.saved(id);
    undo();
    const expectedCode = isUnboundHandoff ? 'cancelled' : 'order_recorded_never_paid';
    assert.deepEqual([code, value?.outcome.code, value?.outcome.cause, world.readers.operation(id).status], [null, expectedCode, cause, 'cancelled']);
    assert.deepEqual([saved.entry.payment, saved.approval1.closed, saved.approval2?.closed ?? true, saved.held], ['failed', true, true, isFreed ? ['anchor'] : ['anchor', 'payment']]);
    assert.deepEqual([kinds(world), proofs(world), world.effects().broadcasts - start.broadcasts, world.history(id).includes('payment_handoff')], [pages, signed, 0, isHandedOut]);
    if (!isHandedOut) {
      if (canReadIssuance) {
        assert.equal(value.message, endingTexts(id)[1]);
        const shown = await world.buyer.resume({ purchaseId: id });
        assert.equal(shown.outcome.code, expectedCode);
        assert.ok(shown.message.endsWith('The order fee counts toward the daily limit for the day it was reserved. The amount reserved for payment still counts toward the limit for the day it was reserved.'), shown.message);
      } else assert.ok(value.message.endsWith(KEPT_AMOUNT_TEXT), value.message);
    }
    if (isUnboundHandoff) {
      assert.equal(value.outcome.class, 'unknown');
      assert.match(value.message, /The saved records don't show whether it was paid\./);
      assert.match(value.message, /Check your wallet history before buying again\./);
      assert.doesNotMatch(value.message, /not signed or sent|No payment was signed or sent/);
      assert.ok(!value.message.includes(KEPT), value.message);
    }
    // The purchase holds the wallet no more, and nothing of it is asked, signed or sent again.
    const acts = world.effects(), again = await resume(world, id);
    assert.deepEqual([again.code, again.value.outcome.code, world.effects()], [null, expectedCode, acts]);
    await world.journal.withLock(() => world.payDriverPorts.gates.freeFor('pur_ABCDEFGHIJKLMNOP', { paying: false }));
  });
}

const GOES_ON = {
  'the record of the approval, after its save': { cut: cutAt('guard.recordApproval2', { after: true }) },
  'the reserved amount at the step': { cut: cutAt('lane.coverage', { when: ({ stage }) => stage === 'payment', code: 'purchase_reservation_invalid' }), code: 'purchase_reservation_invalid' },
  'the registration of the step': { cut: cutAt('lane.registerStep') },
  'the opening of the step': { cut: cutStep },
  'the opening of the wallet': { cut: cutAt('adapter.walletFor', { code: 'wallet_unavailable' }), code: 'wallet_unavailable' },
  'the check of the proof': { cut: cutAt('guard.expect') },
  'the proof before its signature': { cut: cutAt('wallet.request') },
  'the handoff after the client took the proof': { cut: holdHandoff(error => { throw error; }), code: 'buyer_operation_refused', proofs: 1, status: 'approved' },
};
for (const [name, { cut, code = CUT, proofs: signed = 0, status = 'awaiting_approval' }] of Object.entries(GOES_ON)) {
  test(`after a refusal that leaves an approval which still holds, the next call pays with it once and asks nothing twice: ${name}`, async t => {
    const { world, anchored, id } = await open(t), undo = cut(world), start = world.effects(), first = await world.pay(anchored), saved = await world.saved(id);
    undo();
    assert.deepEqual([first.code, first.value.outcome.code, world.readers.operation(id).status], [null, code, status]);
    assert.deepEqual([saved.entry.payment, saved.approval2.closed, saved.slots['2:payment'], saved.held, kinds(world), proofs(world) >= signed], ['approved', false, undefined, ['anchor', 'payment'], ['pay-approval'], true]);
    const { code: refused, value } = await resume(world, id);
    assert.deepEqual([refused, value.status, kinds(world), world.effects().broadcasts - start.broadcasts], [null, 'settled_verified', ['pay-approval', 'payment'], 1]);
    assert.equal(Object.keys((await world.saved(id)).slots).filter(slot => slot.startsWith('2:approval-proof')).length, 1);
    const paid = world.effects();
    assert.deepEqual([(await resume(world, id)).value, world.effects()], [value, paid]);
  });
}

for (const [name, label, isSaved] of [['before the approval is saved, and the next call after it ends the purchase', 'lane.rolloverIfDue', false],
  ['after the approval is saved, and the next call after it goes on', 'guard.recordApproval2', true]]) {
  test(`a stop after the yes changes nothing ${name}`, async t => {
    const { world, anchored, id } = await open(t), start = world.effects();
    world.on(label, async run => { const done = await run(); world.stop('kill'); return done; });
    const { value } = await world.pay(anchored);
    world.on(label);
    assert.deepEqual([value.outcome.code, world.readers.operation(id).status, world.count('service.cancel')], ['writes_stopped', 'awaiting_approval', 0]);
    assert.equal((await resume(world, id)).code, 'writes_stopped');
    world.stop(null);
    const next = await resume(world, id);
    assert.deepEqual([next.value.status, next.value.outcome.cause, kinds(world), world.effects().broadcasts - start.broadcasts],
      isSaved ? ['settled_verified', undefined, ['pay-approval', 'payment'], 1] : ['order_recorded_never_paid', 'approval_write_spent', ['pay-approval'], 0]);
  });
}

test('an approval that ran out before the next call pays nothing, and that call ends the purchase', async t => {
  const { world, anchored, id } = await open(t), start = world.effects(), undo = cutAt('lane.registerStep')(world);
  assert.equal((await world.pay(anchored)).value.outcome.code, CUT);
  undo();
  world.advance(5 * MINUTE);
  const { value } = await resume(world, id);
  assert.equal(value.outcome.code, 'order_recorded_never_paid');
  assert.deepEqual([value.outcome.cause, world.readers.operation(id).status, kinds(world), proofs(world), world.effects().broadcasts - start.broadcasts], [canReadIssuance ? undefined : 'approval_write_spent', 'cancelled', ['pay-approval'], 0, 0]);
});

test('without the proof of the client the purchase stays held after a refusal, and a later call ends it once the client can', async t => {
  const { world, anchored, id } = await open(t), undo = cutAt('service.issueApprovalChallenge')(world);
  world.on('service.cancel', async () => { throw coded('cancel_lost'); });
  const { value } = await world.pay(anchored);
  undo();
  assert.deepEqual([value.outcome.class, world.readers.operation(id).status, (await world.saved(id)).entry.payment], ['unknown', 'awaiting_approval', 'approved']);
  assert.equal((await resume(world, id)).value.outcome.code, 'approval_write_spent');
  world.on('service.cancel');
  assert.deepEqual([(await resume(world, id)).value.outcome.code, (await world.saved(id)).entry.payment, kinds(world)], ['order_recorded_never_paid', 'failed', ['pay-approval']]);
});

test('records that do not match keep the purchase as it is after a refusal', async t => {
  const { world, anchored, id } = await open(t), undo = cutAt('service.issueApprovalChallenge')(world);
  world.on('reconciliation.heldStep', () => 'unmatched-reservation');
  const { value } = await world.pay(anchored);
  undo();
  world.on('reconciliation.heldStep');
  assert.deepEqual([value.outcome.class !== 'result', world.count('service.cancel'), world.readers.operation(id).status, (await world.saved(id)).entry.payment], [true, 0, 'awaiting_approval', 'approved']);
  assert.notEqual(value.message, UNSIGNED_PAYMENT_TEXT);
});

for (const [label, heldStep, expectedMessage] of [
  ['held handoff keeps the held-handoff message over the fee-cap text', () => 'payment-readback-unavailable', HELD_HANDOFF_TEXT],
  ['bound non-held cancellation uses the fee-cap text', () => null, PAYMENT_FEES_ROSE_TEXT],
]) {
  test(`boundDecisionRefused picks the message when purchase_charge_cap ends a cancelled handoff: ${label}`, async t => {
    const { world, anchored, id } = await open(t);
    world.on('wallet.preparePaidWrite', () => { throw coded('purchase_charge_cap'); });
    world.on('reconciliation.heldStep', heldStep);
    const { code, value } = await world.pay(anchored);
    const held = canReadIssuance && heldStep() === 'payment-readback-unavailable';
    assert.deepEqual([code, world.readers.operation(id).status, value.outcome.cause, value.message],
      [null, held ? 'payment_handoff' : 'cancelled', 'purchase_charge_cap', held ? PAYMENT_FEES_ROSE_TEXT : expectedMessage]);
    if (held) {
      assert.equal(world.count('service.cancel'), 0);
      assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
    }
    assert.equal(world.effects().broadcasts, 0);
  });
}
