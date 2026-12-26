import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

let template;
const other = 'pur_ABCDEFGHIJKLMNOP';
for (const kind of ['matching', 'second', 'different', 'unverified', 'unreadable', 'other purchase', 'anchor pending']) {
  test(`Pay checks the saved order against the wallet readback, ${kind}`, async t => {
    const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
    const { id, operation } = anchored, { agreement } = operation.state.protocol;
    const hash = agreement.anchorReceipt.transactionRef.value;
    if (kind === 'anchor pending') world.on('journal.liveView', run => {
      const current = structuredClone(run());
      current.entries[id].agreementAnchor = 'approved';
      return current;
    });
    if (kind === 'unverified') world.on('readers.operation', run => {
      const current = structuredClone(run());
      current.state.protocol.agreement.anchorReceipt.observationDisposition = 'indeterminate';
      return current;
    });
    world.on('protocol.readIssued', (run, current) => {
      assert.equal(current.id, id);
      if (kind === 'unreadable') throw new Error('unavailable');
      const record = { hash, status: 'indeterminate' };
      if (kind === 'different') record.hash = 'f'.repeat(64);
      if (kind === 'other purchase') record.operationId = other;
      return { status: 'readback-only', noResend: true, records: kind === 'second' ? [record, record] : [record] };
    });
    const before = world.effects(), result = await world.pay(anchored);
    assert.equal(world.count('protocol.readIssued'), 1);
    if (kind === 'matching') {
      assert.equal(result.value?.status, 'settled_verified');
      assert.equal(world.effects().broadcasts - before.broadcasts, 1);
    } else {
      assert.equal(result.code, 'purchase_reconciliation_incomplete');
      assert.deepEqual(world.effects(), before);
      assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
    }
  });
}
