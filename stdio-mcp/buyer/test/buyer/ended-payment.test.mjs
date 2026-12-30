import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, DAY, openFromTemplate, PRICE_OS, SELLER, START } from '../helpers/pay-world.mjs';

const both = ['anchor', 'payment'];
let template;
const open = async t => openFromTemplate(t, template ??= await createAnchoredTemplate(t));
const writes = w => [w.effects().signatures, w.node.confirms, w.node.broadcasts];

test('the client saves changed terms before a payment can be claimed', async t => {
  const { world, anchored } = await open(t);
  const { id } = anchored;
  world.on('service.approve', run => {
    world.verifierState.override = async () => ({ transactable: true, payee: SELLER.address,
      price: { amount: '2.500000001', currency: 'DEM', amountOs: String(PRICE_OS + 1n) } });
    return run();
  });
  await world.pay(anchored);
  const saved = await world.saved(id);
  assert.equal(world.readers.operation(id).status, 'terms_changed');
  assert.equal(saved.approval1.closed, true);
  assert.equal(saved.approval2.closed, true);
  assert.equal(saved.slots['1:anchor-create'].writeState, 'issued');
  assert.equal(saved.entry.agreementAnchor, 'done');
  assert.equal(saved.slots['2:payment'], undefined);
  assert.deepEqual(saved.held, both);
  assert.deepEqual(writes(world), [0, 0, 0]);
  await world.close();
  const next = await createPayWorld(t, { home: world.home, startAt: START + DAY });
  assert.deepEqual((await next.saved(id)).debits, saved.debits);
  assert.deepEqual(writes(next), [0, 0, 0]);
});

for (const status of ['superseded', 'payment_failed', 'payment_mismatch', 'cancelled']) {
  test(`a saved ${status} status with an outstanding transfer needs the settlement answer`, async t => {
    const { world, anchored } = await open(t);
    const { id } = anchored;
    world.on('guard.claimPreparedWrite', async run => {
      const result = await run();
      world.node.mode = 'lost';
      return result;
    });
    world.on('service.protocolRecheck', () => { throw new Error('read unavailable'); });
    const answer = await world.pay(anchored);
    assert.equal(answer.value.outcome.class, 'unknown');
    const before = await world.saved(id);
    assert.equal(before.entry.payment, 'issued');
    const rows = (await world.durableJournal.entries()).map(([, row]) => row);
    assert.ok(rows.some(row => row?.stage === 'verified'));
    assert.ok(rows.some(row => row?.stage === 'broadcast-started'));
    const native = rows.filter(row => row?.kind === 'native');
    assert.deepEqual(native.map(row => row.state).sort(),
      ['confirm-acknowledged', 'confirm-started', 'dispatch-started', 'dispatch-unknown', 'signed', 'signed']);
    const dispatch = native.find(row => row.state === 'dispatch-unknown');
    assert.ok(dispatch.artifactHash);
    assert.ok(native.some(row => row.state === 'signed' && row.artifactHash === dispatch.artifactHash));
    assert.deepEqual(writes(world), [1, 1, 1]);
    assert.equal(before.slots['2:payment'].writeState, 'issued');
    assert.deepEqual(before.held, both);
    // Exercise saved terminal rows independently of the client's transition rules.
    world.ops.transition(id, world.readers.operation(id).status, status, { data: {} });
    await world.close();
    for (const n of [1, 2]) {
      const next = await createPayWorld(t, { home: world.home, startAt: START + n * DAY });
      const now = await next.saved(id);
      assert.equal(now.entry.payment, 'issued');
      assert.deepEqual(now.debits, before.debits);
      const blocked = await next.buy('other-report', { newPurchase: true });
      assert.equal(blocked.code, 'purchase_wallet_blocked');
      assert.equal(blocked.details.blockingPurchaseId, id);
      assert.deepEqual(writes(next), [0, 0, 0]);
      const view = await next.buyer.status(id);
      assert.equal(now.approval2.closed, false);
      assert.equal(next.reconciliation.heldStep(id), 'payment-readback-unavailable');
      const resumed = await next.buyer.resume({ purchaseId: id });
      for (const shown of [view, resumed]) {
        assert.equal(shown.outcome.class, 'unknown');
        assert.match(shown.message, /payment.*unknown/i);
        assert.match(shown.message, /another wallet/);
        assert.match(shown.message, /purchase ID/);
      }
      assert.deepEqual((await next.saved(id)).debits, before.debits);
      assert.deepEqual(writes(next), [0, 0, 0]);
      await next.close();
    }
  });
}

test('the client refuses a second payment guard when an earlier purchase owns the payment', async t => {
  const { createWorld, prepare, awaitingApproval, approve, releaseGuard, commitAgreement, transfer, report } = await import('./purchase-world.mjs');
  const w = await createWorld(t, { config: { nonceSlotProof: 'account' } });
  await w.open();
  const other = await prepare(w, 'other');
  const winner = await awaitingApproval(w, 'first');
  await approve(w, winner.id);
  await releaseGuard(w, winner.id);
  const hash = transfer(w, winner.id, { content: { from: '0x' + 'd'.repeat(64) } });
  assert.equal((await report(w, winner.id, hash)).operation.status, 'settled_verified');
  await commitAgreement(w, other);
  await approve(w, other.id);
  // Both approvals name the same wallet, nonce, recipient and amount.
  const keys = async () => (await w.walletJournal.entries()).filter(([key]) => key.startsWith('devnet/payment-key/'));
  const before = await keys();
  assert.deepEqual(before.map(([, row]) => row.operationId), [winner.id]);
  await assert.rejects(releaseGuard(w, other.id), { code: 'paid_approval_used' });
  assert.deepEqual(await keys(), before);
  const second = w.readers.operation(other.id);
  assert.equal(second.status, 'payment_handoff');
  assert.notEqual(second.state.protocol.nativePaymentLaneIssued, true);
  assert.equal(w.store.coordinates.get(other.id).reportedTxHash, null);
  assert.equal(w.readers.operation(winner.id).status, 'settled_verified');
});

test('the client keeps a failed transfer uncertain pending a final answer', async t => {
  const { createWorld, awaitingApproval, approve, releaseGuard, transfer, report } = await import('./purchase-world.mjs');
  const w = await createWorld(t);
  await w.open();
  const { id } = await awaitingApproval(w, 'failed');
  const { payload: { content } } = await approve(w, id);
  await releaseGuard(w, id);
  const hash = transfer(w, id, { content, body: { status: 'failed' } });
  await report(w, id, hash);
  assert.equal(w.readers.operation(id).status, 'payment_uncertain');
  await assert.rejects(w.service.cancel({ accountId: w.accountId, operationId: id }), /no answer for a connection fence/);
  assert.equal(w.readers.operation(id).status, 'payment_uncertain');
});

test('a different Listing checks the saved competing settlement before the next limit check', async t => {
  const { world } = await import('./reconcile-fixture.mjs');
  const { LISTING } = await import('../helpers/admitted-inputs.mjs');
  const { createBuyerAdapter, unboundPurchasePorts } = await import('../../src/buyer-adapter.mjs');
  const w = await world(t);
  const winner = await w.buy('winner'), id = await w.buy('order');
  await w.pay(id);
  const before = w.record(id, 'payment'), effects = { ...w.transport };
  const txHash = 'b'.repeat(64), txNonce = w.nonceOf(id), proof = { supersededBy: winner, txHash };
  const consumed = { txHash, txNonce, txStatus: 'confirmed', slotConsumed: true, slotBlockNumber: 23 };
  const coords = w.store.coordinates;
  coords.save({ ...coords.get(id), operationId: winner });
  assert.ok(coords.reportHash(winner, txHash));
  assert.ok(coords.recordObservation(winner, consumed, true, txHash));
  w.ops().transition(winner, w.readers.operation(winner).status, 'settled_verified', { data: { txHash } });
  w.ops().transition(id, w.readers.operation(id).status, 'superseded', { data: proof });
  w.ports.paymentCoordinates = key => w.store.coordinates.get(key);
  w.answer = () => w.unavailable(id);
  await w.run();
  const ports = unboundPurchasePorts();
  let checks = 0;
  const buyer = createBuyerAdapter({
    ...ports, getListing: assert.fail, accountId: w.accountId, journal: w.journal, lane: w.lanes, reconciliation: w.reconciliation,
    clock: w.clock, guards: { effectsStopped: () => false, effectsStoppedReason: () => null },
    guard: { ...ports.guard, paymentClockReady: () => true }, purchasesOf: () => [],
    ledger: { ...w.ledger, checkPurchase() { checks++; throw Object.assign(new Error('limit check'), { code: 'purchase_budget_cap_exceeded' }); } },
    readers: { ...ports.readers, ...w.ports, operationByKey: () => null },
  });
  const start = () => buyer.buy({ ...LISTING, newPurchase: true });
  const held = async () => {
    await assert.rejects(start(), { code: 'purchase_wallet_blocked' });
    assert.equal(checks, 0);
    assert.deepEqual(w.record(id, 'payment'), before);
    assert.deepEqual(w.transport, effects);
  };
  await held();
  const save = nonce => w.store.db.prepare('UPDATE write_coordinates SET observation = ? WHERE operation_id = ?')
    .run(JSON.stringify({ ...consumed, ...proof, txNonce: nonce, nativeLaneResolved: true }), id);
  save(txNonce);
  await held();
  w.ops().record(id, 'native_supersession_resolved', proof);
  save(txNonce + 1);
  await held();
  save(txNonce);
  for (const n of [1, 2]) {
    await assert.rejects(start(), { code: 'purchase_budget_cap_exceeded' });
    assert.equal(checks, n);
    assert.equal(w.entry(id).payment, 'failed');
    const row = w.record(id, 'payment');
    assert.equal(row.released, true);
    assert.equal(row.settlements.length, 1);
    assert.deepEqual(row.remaining, { networkFeeOs: before.parts.networkFeeOs, storageFeeOs: 0n, priceOs: 0n });
    assert.deepEqual(w.transport, effects);
  }
});

test('the client distinguishes a mismatched transfer from a verified payment', async t => {
  const { createWorld, awaitingApproval, approve, releaseGuard, transfer, report } = await import('./purchase-world.mjs');
  const w = await createWorld(t, { config: { nonceSlotProof: 'account' } });
  await w.open();
  const { id } = await awaitingApproval(w, 'different');
  await approve(w, id);
  await releaseGuard(w, id);
  const hash = transfer(w, id, { observation: { payee: '0x' + 'c'.repeat(64) } });
  const { verification } = await report(w, id, hash);
  assert.equal(verification.outcome, 'mismatch_unproven');
  assert.deepEqual(verification.mismatches, ['payee is not the listing seller']);
  assert.equal(verification.slotConsumed, true);
  assert.equal(w.store.coordinates.get(id).reportedTxHash, null);
  assert.equal(w.readers.operation(id).status, 'payment_uncertain');
});

test('a verified payment settles once across two openings after the client saves its answer', async t => {
  const { world, anchored } = await open(t);
  const { id } = anchored;
  world.on('reconciliation.run', () => { throw new Error('read deferred'); });
  const result = await world.pay(anchored);
  assert.equal(result.value.status, 'settled_verified');
  const saved = await world.saved(id);
  assert.equal(saved.entry.payment, 'issued');
  assert.deepEqual(saved.held, both);
  assert.deepEqual(writes(world), [1, 1, 1]);
  await world.close();
  let first;
  for (const n of [1, 2]) {
    const next = await createPayWorld(t, { home: world.home, startAt: START + n * DAY });
    const after = await next.saved(id);
    assert.equal(after.entry.payment, 'done');
    assert.equal(after.approval2.closed, true);
    assert.deepEqual(after.held, ['anchor']);
    const debit = after.debits.find(row => row.stage === 'payment');
    assert.equal(debit.settlements.length, 1);
    assert.equal(debit.released, true);
    assert.equal(debit.remaining.priceOs, PRICE_OS);
    if (first) assert.deepEqual(after.debits, first);
    first = after.debits;
    assert.deepEqual(writes(next), [0, 0, 0]);
    await next.close();
  }
});
