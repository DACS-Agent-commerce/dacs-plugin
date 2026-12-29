import assert from 'node:assert/strict';
import test from 'node:test';
import {canonicalize, fixedPriceAgreementLogicalAddress, sha256Hex} from '@kynesyslabs/dacs';
import {addIntent, closeSlots, keptRequest, markIssued} from '../../src/approval-records.mjs';
import {createPurchaseGates, retiredOrder} from '../../src/purchase-gates.mjs';
import {createReconciliation, createSettlementEvidence} from '../../src/reconcile.mjs';
import {approvalsOf, idOf, openWorld, paidRequest} from './approval-archive-child.mjs';
import {accountId, id, issued, open, slot} from './issued-order.mjs';

async function closedOrders(t) {
  const a = await issued(t);
  const first = await open(a, ask => {
    assert.equal(ask().delivery.requestHash, a.requestHash);
    a.protocol.walletAnchor = null;
    return {retired: true};
  });
  await first.start();
  assert.ok(retiredOrder(await first.check(true), id));

  const bid = idOf(3), {approval1} = approvalsOf(bid), paid = paidRequest(bid, 'anchor-create');
  const create = paid.originalRequest.params[0], content = create.transaction.content;
  const jobId = '01K7FZ8Q9W3V5T2R1N0M8K6J4J', address = fixedPriceAgreementLogicalAddress(jobId);
  approval1.jobId = create.jobId = paid.request.content.content.jobId = paid.material.createPreimage.data.jobId = jobId;
  create.logicalAddress = paid.request.content.content.logicalAddress = address;
  paid.material.createPreimage.metadata = {logicalAddress: address};
  const write = {kind: 'agreement-create', from: content.from, network: create.network, jobId, nonceFence: 6, expectedNonce: 7};
  const anchorWrite = {...write, reservedWriteId: sha256Hex(canonicalize(write))};
  const b = {id: bid, accountId, kind: 'purchase', status: 'awaiting_approval',
    terms: {network: create.network, protocol: {jobId}, buyer: {wallet: content.from}},
    state: {protocol: {anchorWrite, planned: {anchorAddress: address}, attempts: [], walletAnchorClaimed: true}}};
  assert.notEqual(address, a.protocol.planned.anchorAddress);
  assert.equal(content.nonce, a.protocol.anchorWrite.expectedNonce);
  const w = await openWorld(a.dir);
  await w.journal.withLock(async owner => {
    await w.guard.recordApproval1(owner, approval1);
    await w.lane.reserveForPurchase(owner, {purchaseId: bid, priceOs: 1_000_000_000n, storageReserveOs: 2_000_000_000n});
    await w.lane.bindReservedWrite(owner, {purchaseId: bid, operationId: bid, stage: 'anchor', reservedWriteId: anchorWrite.reservedWriteId});
    await w.journal.updateApprovals(owner, section => addIntent(section, {purchaseId: bid, slot, kept: keptRequest(paid)}));
    await w.journal.updateApprovals(owner, section => markIssued(section, {purchaseId: bid, slot, writeState: 'issued'}));
    await w.journal.updateUnderOwner(owner, doc => {
      doc.entries[bid] = {agreementAnchor: 'done', payment: 'approved'};
      Object.assign(doc, closeSlots({approvals: doc.approvals, useIntents: doc.useIntents}, {purchaseId: bid, approval: 1, closedRevision: doc.revision + 1}));
    });
  });
  const doc = await w.journal.read();
  assert.equal(doc.useIntents[bid][slot].closed, true);
  assert.equal(doc.useIntents[bid][slot].writeState, 'issued');
  return {a, b, content, debits: w.ledger.keyedAll()};
}

async function restart(t, change) {
  const {a, b, content, debits} = await closedOrders(t);
  // Keep the approved program intact. Both signed copies and every pass record carry the new digest.
  change(content);
  const bytes = Buffer.from(JSON.stringify({content})), artifactHash = sha256Hex(bytes);
  const pass = (passId, action) => ['signed', action + '-started', action + '-acknowledged'].map(state =>
    ({state, kind: 'create', passId, artifactHash, ...(state === 'signed' && {bytes: bytes.toString('base64')})}));
  const rows = [...pass('one', 'confirm'), ...pass('two', 'dispatch')];
  const {journal, ledger, lane} = await openWorld(a.dir);
  const readers = {
    operation: key => key === id ? a.operation : key === b.id ? b : null,
    history: key => key === id ? a.history : [{seq: 1, type: 'created'}],
    withEffectHistory: (key, stage, work) => work({laneOwner: {}, readChecked: async () => []}),
    passiveVerification: assert.fail,
  };
  const calls = [], service = {prepare: assert.fail, cancel: assert.fail, retireUnsentAgreementPlan: input => calls.push(input)};
  const settlementEvidence = createSettlementEvidence({readers, journal, ledger});
  const run = createReconciliation({journal, ledger, lane, readers, service, accountId, settlementEvidence, clock: Date,
    stopped: () => false, walletRecords: async () => rows});
  await journal.withLock(owner => run.run(owner));
  const gates = createPurchaseGates({journal, lane, service, assertPayeeAllowed: assert.fail});
  assert.deepEqual(ledger.keyedAll(), debits);
  assert.deepEqual(calls, []);
  return {run, pay: () => gates.freeFor(b.id, {paying: true})};
}

test('both signed passes of a closed order can account for a reused number at the approved destination', async t => {
  const {run, pay} = await restart(t, () => {});
  assert.equal(run.heldStep(id), null);
  await pay();
});

for (const [label, to] of [['wrong', 'stor-' + '4'.repeat(40)], ['missing', undefined]]) {
  test('a ' + label + ' native destination on both passes of a closed order keeps the earlier claim held', async t => {
    const {run, pay} = await restart(t, content => { content.to = to; });
    assert.equal(run.heldStep(id), 'anchor-readback-unavailable');
    await assert.rejects(pay(), {code: 'purchase_wallet_blocked'});
  });
}
