// Three purchases on the factory's keyless wallet, with the original journal and client store across restarts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createFactoryWorld, forget, observed } from '../helpers/factory-world.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';

test.beforeEach(forget);

test('a proved earlier key close allows the next unpaid transfer to end and a third purchase to settle', async t => {
  let elapsed = 0, disconnected = false, refused = false;
  const w = await createFactoryWorld(t, { monotonic: () => performance.now() + elapsed });
  const slots = () => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8')).useIntents;
  const sent = () => [w.sigs.transactions, w.node.confirms, w.node.broadcasts];
  const durable = () => observed.calls.createRecoveryReaders.at(-1).args[0].durableJournal;
  const another = { ...w.request, newPurchase: true };
  // Disconnect after the client saved A's claim and before the request can enter the wallet.
  observed.change.createApprovalGuard = (real, options) => {
    const guard = real(options);
    return { ...guard, finalCheck(input) {
      const result = guard.finalCheck(input);
      if (!disconnected && input.phase === 'sign' && Object.values(slots()).some(row => row['1:anchor-create']?.writeState === 'claimed')) {
        disconnected = true;
        throw Object.assign(new Error('connection_gone'), { code: 'connection_gone' });
      }
      return result;
    } };
  };
  const first = await w.factory.get(), { purchaseId: a } = await first.adapter.buy(w.request);
  const slot = slots()[a]['1:anchor-create'], [name, closed] = (await durable().entries()).find(([, row]) => row.stage === 'key-closed');
  assert.deepEqual([disconnected, slot.closed, slot.unsigned.purchaseId, sent()], [true, true, a, [0, 0, 0]]);
  assert.equal(closed.requestHash, slot.clientRequestHash);
  const held = w.reserved().filter(row => row.purchaseId === a);
  assert.equal(held.length, 2);
  await w.factory.close();
  delete observed.change.createApprovalGuard;

  // B records its Agreement. Only the recheck at payment handoff sees an unverified Agreement.
  // Wrap at construction so the store registers the same service that later asks it for a fee.
  const { change } = doubles;
  doubles.change = (name, service) => name !== 'createPurchaseService' ? service : { ...service, async nativePaymentLane(input) {
    const agreement = doubles.agreements.get(second.readers.operation(input.operationId).terms.protocol.jobId);
    const { hash } = agreement;
    refused = true;
    agreement.hash = 'e'.repeat(64);
    try { return await service.nativePaymentLane(input); } finally { agreement.hash = hash; }
  } };
  const next = w.openFactory().factory, second = await next.get();
  doubles.change = change;
  const { purchaseId: b } = await second.adapter.buy(another);
  const payment = () => w.reserved().find(row => row.purchaseId === b && row.stage === 'payment');
  assert.notEqual(a, b);
  assert.deepEqual([refused, second.readers.operation(b).status, payment().released, sent()], [true, 'payment_handoff', false, [1, 1, 1]]);
  assert.deepEqual(second.readers.history(b).findLast(row => row.type === 'commitment_recheck_refused').data,
    { stage: 'wallet-native-lane-read', reason: 'agreement_unverified' });
  elapsed += Date.parse(second.readers.operation(b).expiresAt) - w.clock.now() + 1;
  // Neither elapsed time nor a closed row for another request suffices.
  await durable().put(name, { ...closed, requestHash: 'a'.repeat(64) });
  await second.adapter.resume({ purchaseId: b });
  assert.deepEqual([second.readers.operation(b).status, payment().released, sent()], ['payment_handoff', false, [1, 1, 1]]);
  await durable().put(name, closed);
  await second.adapter.resume({ purchaseId: b });
  assert.deepEqual([second.readers.operation(b).status, payment().released, sent()], ['cancelled', true, [1, 1, 1]]);
  assert.equal(second.readers.history(b).filter(row => row.type === 'payment_close_checked').length, 1);
  await next.close();

  const third = await w.openFactory().factory.get(), c = await third.adapter.buy(another);
  assert.ok(![a, b].includes(c.purchaseId));
  assert.deepEqual([c.status, sent()], ['settled_verified', [3, 3, 3]]);
  assert.deepEqual(w.reserved().filter(row => row.purchaseId === a), held);
});
