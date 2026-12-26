import assert from 'node:assert/strict';
import fs, { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { addIntent, closeSlots, keptRequest, markIssued } from '../../src/approval-records.mjs';
import { archivableStages, withheldOrder } from '../../src/journal.mjs';
import { approvalRecordHasRoom, createPurchaseGates } from '../../src/purchase-gates.mjs';
import { approvalsOf, DAY, filesOf, fillTo, idOf, leaveRoom, openWorld, paidRequest, START } from './approval-archive-child.mjs';

const id = idOf(1), slot = '1:anchor-create';

test('a withheld order makes room after its UTC day and the sealed order still identifies its proof', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'order-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = await openWorld(dir), { journal, guard, lane, ledger } = world;
  world.operations.set(id, { id, status: 'cancelled', state: { protocol: {} } });
  const approve = (owner, key) => guard.recordApproval1(owner, approvalsOf(key, { now: world.now }).approval1);
  await journal.withLock(async owner => {
    await approve(owner, id);
    await lane.reserveForPurchase(owner, { purchaseId: id, priceOs: 1_000_000_000n, storageReserveOs: 2_000_000_000n });
    await lane.bindReservedWrite(owner, { purchaseId: id, operationId: id, stage: 'anchor', reservedWriteId: 'create-' + id });
    await journal.updateApprovals(owner, section => addIntent(section, { purchaseId: id, slot, kept: keptRequest(paidRequest(id, 'anchor-create')) }));
    await journal.updateApprovals(owner, section => markIssued(section, { purchaseId: id, slot }));
    await journal.updateUnderOwner(owner, doc => {
      const closedRevision = doc.revision + 1, { originalRequestHash } = doc.useIntents[id][slot];
      doc.store = { identity: 'a'.repeat(32) };
      doc.walletJournalId = 'b'.repeat(32);
      doc.withheldOrders = [{ purchaseId: id, originalRequestHash, artifactHash: 'c'.repeat(64), closedRevision, contested: false }];
      Object.assign(doc, closeSlots(doc, { purchaseId: id, approval: 1, closedRevision }));
    });
  });
  const saved = await journal.read(), charged = ledger.keyedAll();
  assert.deepEqual(charged.map(row => row.released), [false, false]);
  for (const change of [
    doc => { delete doc.withheldOrders; },
    doc => { doc.withheldOrders[0].contested = true; },
    doc => { doc.withheldOrders[0].closedRevision++; },
    doc => { doc.withheldOrders[0].originalRequestHash = '0'.repeat(64); },
    doc => { doc.useIntents[id]['2:payment'] = { ...doc.useIntents[id][slot] }; },
  ]) {
    const doc = structuredClone(saved);
    change(doc);
    assert.equal(archivableStages(doc, id), null);
  }
  await fillTo(journal, 530_000);
  await journal.withLock(owner => approve(owner, idOf(2)));
  assert.deepEqual((await journal.read()).approvals[id], saved.approvals[id]);
  const count = (await journal.read()).reservations.length;
  await journal.withLock(owner => leaveRoom(journal, owner, idOf(3), { bound: 'file', short: 1 }));
  const full = await journal.read();
  const estimate = createPurchaseGates({ journal, lane, service: { prepare: assert.fail }, assertPayeeAllowed: assert.fail });
  assert.equal(approvalRecordHasRoom(full), false);
  await assert.rejects(estimate.beforeNew(), { code: 'approval_record_full' });
  assert.deepEqual(ledger.keyedAll(), charged);
  world.now = START + DAY;
  assert.equal(approvalRecordHasRoom(full, each => each === id), true);
  await estimate.beforeNew();
  await journal.update(doc => { doc.reservations.length = count; });
  await journal.withLock(owner => approve(owner, idOf(3)));
  const next = await openWorld(dir, { now: world.now });
  const gates = createPurchaseGates({ journal: next.journal, lane: next.lane, service: { prepare: assert.fail }, assertPayeeAllowed: assert.fail });
  await gates.beforeNew();
  const blocked = paying => error => {
    assert.equal(error.code, 'purchase_wallet_blocked');
    assert.deepEqual(error.details, { blockingPurchaseId: id, stage: 'anchor', paying });
    assert.ok(error.message.includes(id));
    assert.match(error.message, /dacs_purchase_status/);
    return true;
  };
  const { archive } = filesOf(dir);
  renameSync(archive, archive + '.saved');
  assert.deepEqual((await next.journal.read()).approvals[idOf(2)], (await journal.read()).approvals[idOf(2)]);
  await assert.rejects(gates.beforeNew(), blocked(false));
  renameSync(archive + '.saved', archive);
  await next.journal.withLock(async owner => {
    await next.guard.closeBinding(owner, { purchaseId: idOf(2), approval: 1 });
    assert.equal(await next.journal.archiveApprovals(owner, key => key === idOf(2)), 1);
  });
  await next.journal.withLock(async owner => {
    const view = { ...next.journal.liveView(), ...next.journal.approvalView(owner) };
    assert.deepEqual([id in view.approvals, id in view.useIntents], [false, false]);
    const moved = next.journal.archivedApproval(owner, id), order = moved.useIntents[slot];
    assert.deepEqual([moved.approvals, order], [saved.approvals[id], saved.useIntents[id][slot]]);
    assert.deepEqual(withheldOrder(view, id, order), saved.withheldOrders[0]);
    assert.equal(withheldOrder(view, id, { ...order }), null);
    assert.equal(withheldOrder(view, idOf(2), order), null);
    assert.deepEqual(next.ledger.keyedAll(), charged);
    assert.deepEqual(view.reservations.filter(row => row.purchaseId === id), saved.reservations);
    await next.journal.updateUnderOwner(owner, doc => { doc.withheldOrders[0].closedRevision++; });
    await assert.rejects(gates.freeFor(idOf(2), { paying: true }), blocked(true));
    await next.journal.updateUnderOwner(owner, doc => {
      doc.withheldOrders[0].closedRevision--;
    });
    const newer = { ...next.journal.liveView(), ...next.journal.approvalView(owner) };
    assert.equal(withheldOrder(newer, id, order), null);
    assert.deepEqual(withheldOrder(newer, id, next.journal.archivedApproval(owner, id).useIntents[slot]), saved.withheldOrders[0]);
    await next.journal.updateUnderOwner(owner, doc => {
      doc.withheldOrders[0].contested = true;
    });
  });
  assert.equal((await next.journal.read()).withheldOrders[0].contested, true);
  await assert.rejects(gates.beforeNew(), blocked(false));
  await assert.rejects(gates.freeFor(idOf(3)), blocked(false));
  assert.deepEqual(next.ledger.keyedAll(), charged);
});
