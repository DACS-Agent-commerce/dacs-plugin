import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

let template;
const open = async (t, options) => openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), options);
const retry = (world, id) => world.journal.withLock(owner => world.payDriver.endUnclaimed(owner, id));
const counts = world => [world.effects().signatures, world.effects().confirms, world.effects().broadcasts, world.count('service.cancel')];

test('the client checks an uncertain payment again when the source claim ends', async t => {
  const { world, anchored } = await open(t, { answer: page => page.kind === 'payment' ? 'deny' : 'approve' });
  const { id, operation: { terms: { network, domain } } } = anchored;
  const key = 'devnet/transfer-claims/' + JSON.stringify([network, domain.chainIdentity, world.address]);
  const source = claims => world.durableJournal.put(key, { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims });
  world.on('wallet.preparePaidWrite', async run => {
    const preview = await run(), { nonce, to, amountOs } = preview.content.content;
    await source([{ leaseId: 'fixture', nonce, to, amountOs, expiresAt: new Date(world.clock.now() + 60_000).toISOString() }]);
    return preview;
  });
  const { value } = await world.pay(anchored);
  assert.deepEqual([value.status, value.outcome.code], ['payment_handoff', 'purchase_release_unproven']);
  assert.equal(world.count('guard.claimPreparedWrite'), 0);
  assert.deepEqual(counts(world), [0, 0, 0, 0]);
  assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
  await source([]);
  const answer = await retry(world, id);
  assert.deepEqual(counts(world), [0, 0, 0, 1]);
  assert.equal(answer.confirmedCancellation, true);
  assert.equal(world.readers.operation(id).status, 'cancelled');
  assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
});

for (const [issued, withdrawn] of [[false, true], [false, false], [true, false]]) {
  test(issued ? 'an issued payment remains with the wallet' : withdrawn ? 'a saved withdrawal cannot cancel a payment after guard issuance' : 'a refusal saved by the wallet keeps the issued claim held', async t => {
    const { world, anchored } = await open(t), { id } = anchored;
    world.on('wallet.request', async (run, request) => {
      if (request.method !== 'sendTransaction') return run();
      if (issued) world.on('guard.withdrawPreparedWrite', () => { throw new Error('withdrawal unavailable'); });
      world.stop('kill');
      if (withdrawn) return { success: false, data: null, error: { code: 'paid_approval_height' } };
      try { return await run(); } finally { world.stop('kill'); }
    });
    await world.pay(anchored);
    world.stop(null);
    const before = await world.saved(id);
    assert.deepEqual([before.entry.payment, before.slots['2:payment'].writeState], Array(2).fill(withdrawn ? 'approved' : 'issued'));
    assert.equal(world.readers.operation(id).state.protocol.nativePaymentLaneIssued, true);
    assert.deepEqual(before.held, ['anchor', 'payment']);
    assert.equal(world.readers.operation(id).status, 'payment_handoff');
    assert.deepEqual(counts(world), [0, 0, 0, 0]);
    const result = await retry(world, id);
    assert.deepEqual(counts(world), [0, 0, 0, 0]);
    assert.equal(result.confirmedCancellation, undefined);
    assert.deepEqual(await world.saved(id), before);
    assert.equal(world.readers.operation(id).status, 'payment_handoff');
  });
}
