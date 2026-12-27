// The client checks the time left for a payment until it hands the payment out.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const SHORT = 'payment_time_too_short', MINUTE = 60_000;
let template;
const open = async t => openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
const resume = (world, purchaseId) => settle(world.payDriver.resume({ purchaseId }));
const left = (world, anchored, minutes) => world.advance(anchored.operation.state.protocol.sessionDelegation.payload.expiresAt - minutes * MINUTE - world.clock.now());
const counts = world => [world.count('guard.claimPreparedWrite'), world.rig.counts().signatures, world.node.broadcasts];
const held = ['anchor', 'payment'];

async function unpaid(world, id, result, proofs = 0) {
  const { code, value } = result, saved = await world.saved(id);
  assert.deepEqual([code, value?.outcome.code, value?.outcome.cause, value?.next], [null, 'order_recorded_never_paid', 'approval_expired', 'none']);
  assert.deepEqual([world.readers.operation(id).status, saved.entry.payment, saved.approval2?.closed ?? true, saved.held], ['cancelled', 'failed', true, held]);
  assert.deepEqual([world.history(id).includes('payment_handoff'), world.count('wallet.request'), counts(world)], [false, proofs, [0, 0, 0]]);
  const effects = world.effects();
  assert.equal((await resume(world, id)).value.outcome.code, 'order_recorded_never_paid');
  assert.deepEqual([world.count('service.cancel'), world.effects(), (await world.saved(id)).debits], [1, effects, saved.debits]);
}

for (const minutes of [7, 6]) {
  test(`resume opens no payment page with exactly ${minutes} minutes left`, async t => {
    const world = await createPayWorld(t), anchored = await world.startAnchored();
    world.events.length = 0;
    const before = world.effects();
    const end = anchored.operation.state.protocol.sessionDelegation.payload.expiresAt;
    world.clock.now = () => end - minutes * MINUTE;
    const result = await resume(world, anchored.id);
    assert.deepEqual([result.code, result.value?.outcome.code, result.value?.outcome.cause], [null, 'order_recorded_never_paid', 'approval_expired']);
    assert.deepEqual([world.effects(), world.count('guard.startPaymentClock'), world.count('page.prepare'), world.count('service.cancel'), (await world.saved(anchored.id)).held], [before, 0, 0, 1, held]);
  });
}

for (const stage of ['reservation', 'challenge', 'approve', 'prepareHandoff', 'saved approval']) {
  test(`the client confirms too little time before handoff at ${stage}`, async t => {
    const { world, anchored } = await open(t), { id } = anchored;
    left(world, anchored, 8);
    const shorten = () => left(world, anchored, 6.9);
    if (stage === 'reservation') shorten();
    if (stage === 'challenge' || stage === 'approve') {
      world.on(stage === 'challenge' ? 'service.issueApprovalChallenge' : 'service.approve', run => { shorten(); return run(); });
    }
    const retry = stage === 'prepareHandoff' || stage === 'saved approval';
    if (retry) {
      // The client takes the proof and defers the handoff while the fee exceeds the ceiling.
      world.on('service.approve', async run => {
        const fee = world.node.networkFee;
        world.node.networkFee = 1000;
        try { return await run(); } finally { world.node.networkFee = fee; }
      });
      await world.pay(anchored);
      assert.equal(world.readers.operation(id).status, 'approved');
      if (stage === 'saved approval') shorten();
      else world.on('service.prepareHandoff', run => { shorten(); return run(); });
    }
    const result = retry ? await resume(world, id) : await world.pay(anchored);
    const handoff = stage === 'approve' || stage === 'prepareHandoff';
    if (handoff || stage === 'challenge') {
      const row = world.readers.history(id).findLast(event => event.type === (handoff ? 'handoff_refused' : 'commitment_recheck_refused'));
      assert.equal(row?.data.reason, SHORT);
    }
    await unpaid(world, id, result, retry || handoff ? 1 : 0);
  });
}

test('a stop at the receipt check keeps the purchase and both debits', async t => {
  const { world, anchored } = await open(t);
  left(world, anchored, 6);
  world.on('protocol.assertSellerReceiptReservation', run => { try { return run(); } finally { world.stop('kill'); } });
  const result = await world.pay(anchored);
  assert.equal(result.value?.outcome.code ?? result.code, 'writes_stopped');
  assert.deepEqual([world.count('service.cancel'), (await world.saved(anchored.id)).held, counts(world)], [0, held, [0, 0, 0]]);
});

test('the client cancellation must be saved before the payment is marked failed', async t => {
  const { world, anchored } = await open(t);
  left(world, anchored, 6);
  world.on('service.cancel', () => { throw new OperationError('rpc_unavailable', 'unavailable'); });
  const { value } = await world.pay(anchored), saved = await world.saved(anchored.id);
  assert.deepEqual([value?.outcome.class, world.readers.operation(anchored.id).status, saved.entry.payment, saved.held], ['unknown', 'awaiting_approval', 'approved', held]);
  assert.deepEqual([counts(world), world.count('service.cancel')], [[0, 0, 0], 1]);
});

test('a saved cancellation counts once even when its reply is lost', async t => {
  const { world, anchored } = await open(t);
  left(world, anchored, 6);
  world.on('service.cancel', async run => { await run(); throw new OperationError('rpc_unavailable', 'unavailable'); });
  await unpaid(world, anchored.id, await world.pay(anchored));
});

test('a handoff refusal needs its own saved record', async t => {
  const { world, anchored } = await open(t);
  left(world, anchored, 8);
  world.on('service.approve', run => { left(world, anchored, 6.9); return run(); });
  world.on('readers.history', run => run().filter(row => row.type !== 'handoff_refused'));
  const { value } = await world.pay(anchored), saved = await world.saved(anchored.id);
  assert.equal(world.history(anchored.id).includes('handoff_refused'), true);
  assert.deepEqual([value.outcome.class, world.count('service.cancel'), saved.held, saved.entry.payment, counts(world)], ['unknown', 0, held, 'approved', [0, 0, 0]]);
});

async function checkHeld(world, id, before, proofs) {
  const saved = await world.saved(id);
  assert.deepEqual([saved.entry.payment, saved.approval2?.closed ?? null, saved.slots['2:payment']], ['approved', proofs ? false : null, undefined]);
  assert.deepEqual([saved.active, saved.held, saved.debits, saved.reservations], [before.active, held, before.debits, before.reservations]);
  assert.deepEqual([world.history(id).includes('payment_handoff'), world.count('wallet.request'), counts(world)], [false, proofs, [0, 0, 0]]);
}

for (const source of ['an earlier check', 'the handoff stage']) {
  test(`a challenge refusal recorded for ${source} keeps the payment open`, async t => {
    const { world, anchored } = await open(t), { id } = anchored, before = await world.saved(id);
    left(world, anchored, 8);
    const type = 'commitment_recheck_refused';
    if (source === 'an earlier check') world.ops.record(id, type, { stage: 'pre-approval', reason: SHORT });
    const mark = world.readers.history(id).length;
    world.on('service.issueApprovalChallenge', run => { left(world, anchored, 6.9); return run(); });
    world.on('readers.history', run => {
      const rows = run();
      if (source === 'an earlier check') return rows.slice(0, mark);
      return rows.map(row => row.type === type ? { ...row, data: { ...row.data, stage: 'handoff' } } : row);
    });
    const { value } = await world.pay(anchored);
    assert.equal(world.readers.history(id).slice(mark).find(row => row.type === type)?.data.reason, SHORT);
    assert.deepEqual([value.outcome.class, world.readers.operation(id).status, world.count('service.cancel')], ['unknown', 'awaiting_approval', 0]);
    await checkHeld(world, id, before, 0);
  });
}

for (const mismatch of ['a payload', 'another purchase ID', 'a saved status of awaiting approval']) {
  test(`a handoff refusal with ${mismatch} keeps the payment open`, async t => {
    const { world, anchored } = await open(t), { id } = anchored, before = await world.saved(id);
    left(world, anchored, 8);
    world.on('service.approve', async run => {
      left(world, anchored, 6.9);
      const refusal = await run();
      if (mismatch === 'a payload') return { ...refusal, payload: {} };
      if (mismatch === 'another purchase ID') return { ...refusal, operation: { ...refusal.operation, id: 'pur_ABCDEFGHIJKLMNOP' } };
      world.on('readers.operation', () => anchored.operation);
      return refusal;
    });
    const { value } = await world.pay(anchored);
    assert.equal(world.readers.history(id).findLast(row => row.type === 'handoff_refused')?.data.reason, SHORT);
    assert.deepEqual([value.outcome.class, world.readers.operation(id).status, world.count('service.cancel')], ['unknown', 'approved', 0]);
    await checkHeld(world, id, before, 1);
  });
}

for (const stopped of [false, true]) {
  test(`the second approval stays open when cancellation ${stopped ? 'finishes during a stop' : 'is not saved'}`, async t => {
    const { world, anchored } = await open(t), { id } = anchored, before = await world.saved(id);
    left(world, anchored, 8);
    world.on('service.approve', run => { left(world, anchored, 6.9); return run(); });
    world.on('service.cancel', async run => {
      if (!stopped) throw new OperationError('rpc_unavailable', 'unavailable');
      const answer = await run();
      world.stop('kill');
      return answer;
    });
    const { value } = await world.pay(anchored);
    assert.deepEqual([world.count('service.cancel'), world.readers.operation(id).status], [1, stopped ? 'cancelled' : 'approved']);
    if (stopped) assert.equal(value.outcome.code, 'writes_stopped');
    else assert.equal(value.outcome.class, 'unknown');
    assert.equal(world.count('guard.closeBinding'), 0);
    await checkHeld(world, id, before, 1);
  });
}

test('the client applies the payment start window only until handoff', async t => {
  const { world, anchored } = await open(t);
  left(world, anchored, 7.1);
  world.on('guard.claimPreparedWrite', run => { left(world, anchored, 6.99); return run(); });
  const { value } = await world.pay(anchored);
  assert.deepEqual([value?.status, counts(world), world.count('service.cancel')], ['settled_verified', [1, 1, 1], 0], JSON.stringify(value?.outcome));
});

for (const [name, fields] of Object.entries({ answer: { answerClass: 'result' }, status: { status: 409 }, details: { details: { status: 409 } } })) {
  for (const stage of ['reservation', 'challenge', 'handoff']) {
    test(`a seller ${name} at ${stage} leaves the payment open and carries no local time decision`, async t => {
      const { world, anchored } = await open(t);
      const error = Object.assign(new OperationError(SHORT, SHORT), fields);
      if (stage === 'handoff') {
        left(world, anchored, 8);
        world.on('service.approve', async run => { left(world, anchored, 6.9); return { ...await run(), ...fields }; });
      } else world.on(stage === 'reservation' ? 'protocol.assertSellerReceiptReservation' : 'service.issueApprovalChallenge', () => { throw error; });
      const { code, value } = await world.pay(anchored), saved = await world.saved(anchored.id);
      assert.deepEqual([code, value?.outcome.class, value?.outcome.code, value?.outcome.cause], [null, 'unknown', 'buyer_operation_refused', undefined]);
      assert.equal(JSON.stringify(value).includes(SHORT), false);
      assert.deepEqual([world.count('service.cancel'), saved.held, saved.entry.payment, counts(world)], [0, held, 'approved', [0, 0, 0]]);
    });
  }
}

for (const stage of ['claim', 'signature']) {
  test(`a time code after the payment ${stage} keeps the issued claim for readback`, async t => {
    const { world, anchored } = await open(t), { id } = anchored;
    const fail = () => { throw new OperationError(SHORT, SHORT); };
    if (stage === 'claim') world.on('service.nativePaymentLane', fail);
    else world.on('wallet.request', async (run, request) => {
      const answer = await run();
      if (request.method === 'sendTransaction') fail();
      return answer;
    });
    const { value } = await world.pay(anchored), saved = await world.saved(id);
    assert.deepEqual([value?.outcome.class, saved.entry.payment, saved.slots['2:payment'].writeState, saved.held, saved.active], ['unknown', 'issued', 'issued', held, id]);
    assert.deepEqual([world.count('service.cancel'), world.count('guard.withdrawPreparedWrite')], [0, 0]);
    const sends = stage === 'claim' ? 0 : 1;
    assert.deepEqual(counts(world), [1, sends, sends]);
    await resume(world, id);
    assert.deepEqual(counts(world), [1, sends, sends]);
  });
}
