import assert from 'node:assert/strict';
import {test} from 'node:test';
import {client, HOUR, SENT, world} from './reconcile-fixture.mjs';
import {releaseGuard, report} from './purchase-world.mjs';

const {approvalsOf, paidRequest} = await import('./approval-archive-child.mjs');
const {addBinding, addIntent, keptRequest, markIssued, MAX_APPROVAL_SECTION_BYTES} = await import('../../src/approval-records.mjs');
const {createPurchaseGates} = await import('../../src/purchase-gates.mjs');

test('paid purchases move their closed approvals after both chain reads and the next purchase starts', async t => {
  const w = await world(t, {cap: 5000n}), count = 56;
  const beforeNew = () => createPurchaseGates({journal: w.journal, lane: w.lanes, service: w.service, assertPayeeAllowed() {}}).beforeNew();
  await w.run();
  let bytes = 0;
  for (let i = 0; i < count; i++) {
    if (i === 40) w.clock.offset += 24 * HOUR;
    await beforeNew();
    const id = await w.buy('order-' + i, {anchor: SENT, bindAnchor: false}), op = w.readers.operation(id);
    const {signedProjection} = op.state.protocol.agreement;
    await w.locked(async owner => {
      await w.lanes.bindReservedWrite(owner, {...w.binding(id, 'anchor'), reservedWriteId: client.readAnchorReservedWriteId(op)});
      const slot = '2:payment', purchaseId = id;
      await w.journal.updateApprovals(owner, section => addIntent(addBinding(section,
        {purchaseId, approval: 2, binding: approvalsOf(id, {padding: 12_000}).approval2}),
      {purchaseId, slot, kept: keptRequest(paidRequest(id, 'payment'))}));
      await w.journal.updateApprovals(owner, section => markIssued(section, {purchaseId, slot}));
    });
    await w.pay(id, {guard: false});
    await releaseGuard(w, id);
    const hash = signedProjection.hash.split('').reverse().join('');
    await w.land(id, hash);
    assert.equal((await report(w, id, hash)).operation.status, 'settled_verified');
    w.native.state.nonce++;
    const effects = {...w.transport}, evidence = {txHash: signedProjection.hash, nonce: signedProjection.content.nonce, chainIdentity: op.terms.domain.chainIdentity};
    let found = i !== 0;
    w.answer = (operationId, stage) => stage === 'anchor' ? {operationId, stage, status: found ? 'verified' : 'unavailable', evidence}
      : client.verifyDealPassive({service: w.service, accountId: w.accountId, operationId, stage});
    if (!found) {
      await w.run({purchaseId: id});
      assert.ok(w.saved().approvals[id]);
      assert.equal(w.record(id, 'anchor').released, false);
      found = true;
    }
    await w.run({purchaseId: id});
    assert.deepEqual(w.transport, effects);
    for (const stage of ['anchor', 'payment']) {
      const row = w.record(id, stage);
      assert.equal(row.released, true);
      assert.equal(row.settlements.length, 1);
      assert.ok(w.charged(id, stage) > 0n);
    }
    assert.equal(Object.hasOwn(w.saved().approvals, id), false);
    const moved = await w.locked(owner => w.journal.archivedApproval(owner, id));
    assert.ok(moved.approvals[1].closed && moved.approvals[2].closed);
    bytes += Buffer.byteLength(JSON.stringify(moved));
  }
  assert.ok(bytes > MAX_APPROVAL_SECTION_BYTES);
  await w.start();
  await w.run();
  await beforeNew();
  assert.ok(await w.buy('next'));
});
