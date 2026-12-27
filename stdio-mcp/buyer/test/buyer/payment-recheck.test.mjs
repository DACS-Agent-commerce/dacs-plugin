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
  assert.equal((await world.pay(anchored)).value.status, 'payment_uncertain');
  assert.equal(world.count('guard.claimPreparedWrite'), 0);
  assert.deepEqual(counts(world), [0, 0, 0, 1]);
  assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
  await source([]);
  const answer = await retry(world, id);
  assert.deepEqual(counts(world), [0, 0, 0, 2]);
  assert.equal(answer.confirmedCancellation, true);
  assert.equal(world.readers.operation(id).status, 'cancelled');
  assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
});

for (const issued of [false, true]) {
  test(issued ? 'an issued payment remains with the wallet' : 'the client confirms cancellation after a saved withdrawal', async t => {
    const { world, anchored } = await open(t), { id } = anchored;
    world.on('wallet.request', async (run, request) => {
      if (request.method !== 'sendTransaction') return run();
      if (issued) world.on('guard.withdrawPreparedWrite', () => { throw new Error('withdrawal unavailable'); });
      world.stop('kill');
      try { return await run(); } finally { world.stop('kill'); }
    });
    await world.pay(anchored);
    world.stop(null);
    const before = await world.saved(id);
    assert.deepEqual([before.entry.payment, before.slots['2:payment'].writeState], Array(2).fill(issued ? 'issued' : 'approved'));
    assert.equal(world.readers.operation(id).state.protocol.nativePaymentLaneIssued, true);
    assert.deepEqual(before.held, ['anchor', 'payment']);
    assert.equal(world.readers.operation(id).status, 'payment_handoff');
    assert.deepEqual(counts(world), [0, 0, 0, issued ? 0 : 1]);
    const result = await retry(world, id);
    assert.deepEqual(counts(world), [0, 0, 0, issued ? 0 : 2]);
    assert.equal(result.confirmedCancellation, issued ? undefined : true);
    if (issued) assert.deepEqual(await world.saved(id), before);
    else assert.equal(world.readers.operation(id).status, 'cancelled');
  });
}
