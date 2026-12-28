import assert from 'node:assert/strict';
import {test} from 'node:test';
import {client, SENT, world} from './reconcile-fixture.mjs';

const {createPurchaseGates} = await import('../../src/purchase-gates.mjs');
const {addBinding, addIntent, closeSlots, keptRequest, markIssued} = await import('../../src/approval-records.mjs');
const {approvalsOf, paidRequest} = await import('./approval-archive-child.mjs');

for (const [entry, closed] of [['approved', false], ['issued', false], ['issued', true]]) test(`an issued order with an ${entry} entry and ${closed ? 'closed' : 'open'} approval is read across restarts without a saved receipt`, async t => {
  const w = await world(t), id = await w.buy('order', {committed: false, intent: 'unclaimed', bindAnchor: false});
  const operation = w.readers.operation(id), {protocol} = operation.state, {walletAnchor} = protocol;
  const write = paidRequest(id, 'anchor-create'), create = write.originalRequest.params[0];
  const {jobId} = operation.terms.protocol;
  for (const part of [create, write.request.content.content]) Object.assign(part, {logicalAddress: walletAnchor.logicalAddress, jobId});
  write.material.createPreimage.data.jobId = jobId;
  const nonce = create.transaction.content.nonce;
  w.ops().transition(id, operation.status, operation.status, {state: {protocol: {...protocol, walletAnchorClaimed: true}},
    event: 'protocol_wallet_anchor_claimed', data: {nonce, logicalAddress: create.logicalAddress, agreementHash: walletAnchor.receiptContentHash,
      requestHash: client.agreementRequestHash(create), planId: id, nativeAddress: create.transaction.content.to}});
  await w.locked(async owner => {
    await w.lanes.bindReservedWrite(owner, {...w.binding(id, 'anchor'), reservedWriteId: client.readAnchorReservedWriteId(operation)});
    const selector = {purchaseId: id, slot: write.slot};
    await w.journal.updateApprovals(owner, section => addIntent(addBinding(section,
      {purchaseId: id, approval: 1, binding: {...approvalsOf(id).approval1, jobId}}), {...selector, kept: keptRequest(write)}));
    await w.journal.updateApprovals(owner, section => markIssued(section, selector));
    if (closed) await w.journal.updateApprovals(owner, section =>
      closeSlots(section, {purchaseId: id, approval: 1, closedRevision: w.journal.liveView().revision + 1}));
  });
  await w.records(id, 'anchor', SENT);
  await w.edit(doc => { doc.entries[id].agreementAnchor = entry; });
  const evidence = {txHash: 'a'.repeat(64), nonce, chainIdentity: operation.terms.domain.chainIdentity};
  const verified = {operationId: id, stage: 'anchor', status: 'verified', evidence};
  const effects = {...w.transport}, charge = w.charged(id, 'anchor');
  const beforeNew = () => createPurchaseGates({journal: w.journal, lane: w.lanes, service: w.service, assertPayeeAllowed() {}}).beforeNew();
  for (const answer of [null, {...verified, status: 'unavailable'}, {...verified, evidence: {...evidence, nonce: nonce + 1}},
    {...verified, evidence: {...evidence, chainIdentity: 'different'}}, {...verified, evidence: {...evidence, txHash: ''}}]) {
    await w.start();
    w.answer = () => answer;
    await w.run();
    assert.equal(w.gate(id), 'anchor-readback-unavailable');
    assert.equal(w.record(id, 'anchor').settlements.length, 0);
    await assert.rejects(beforeNew(), error => error.code === 'purchase_wallet_blocked' && /may or may not have been sent/.test(error.message));
  }
  w.answer = () => verified;
  if (entry === 'issued' && !closed) {
    await w.start('state', {lane: lane => ({async settleStage(owner, request) {
      await lane.settleStage(owner, request);
      throw Error('after settlement');
    }})});
    await assert.rejects(w.run(), /after settlement/);
    assert.equal(w.entry(id).agreementAnchor, 'issued');
    assert.equal(w.record(id, 'anchor').settlements.length, 1);
    await assert.rejects(beforeNew(), {code: 'purchase_wallet_blocked'});
  }
  for (let i = 0; i < 2; i++) {
    await w.start();
    await w.run();
    assert.equal(w.gate(id), 'open');
    assert.equal(w.record(id, 'anchor').settlements.length, 1);
    assert.equal(w.charged(id, 'anchor'), charge);
    assert.deepEqual(w.transport, effects);
    await beforeNew();
  }
  assert.ok(await w.buy('next'));
});

test('a saved order settlement must release its stage before the claimed slot is free', async () => {
  const id = 'pur_0000000000000001';
  const snapshot = {entries: {}, useIntents: {[id]: {'1:anchor-create': {writeState: 'issued'}}},
    settlementIntents: [{purchaseId: id, stage: 'anchor', state: 'done', release: false}]};
  const journal = {withLock: work => work(), read: () => snapshot};
  const gates = createPurchaseGates({journal, service: {prepare() {}}, assertPayeeAllowed() {}});
  await assert.rejects(gates.beforeNew(), {code: 'purchase_wallet_blocked'});
});

test('a saved order receipt with a decimal wallet number is matched before the agreement is complete', async t => {
  const w = await world(t), id = await w.buy('receipt', {anchor: SENT, committed: false, bindAnchor: false});
  const operation = w.readers.operation(id), txHash = 'b'.repeat(64), nonce = w.native.state.nonce;
  const walletAnchorReceipt = {transactionRef: {value: txHash}, nonce: String(nonce)};
  w.ops().transition(id, operation.status, operation.status, {state: {protocol: {...operation.state.protocol, walletAnchorReceipt}},
    event: 'protocol_wallet_anchor_read_back', data: {transactionHash: txHash}});
  await w.locked(owner => w.lanes.bindReservedWrite(owner, {...w.binding(id, 'anchor'), reservedWriteId: client.readAnchorReservedWriteId(operation)}));
  await w.edit(doc => { doc.entries[id].agreementAnchor = 'approved'; });
  const evidence = {txHash, nonce, chainIdentity: operation.terms.domain.chainIdentity};
  for (const change of [{txHash: 'c'.repeat(64)}, {nonce: nonce + 1}, {}]) {
    await w.start();
    w.answer = (operationId, stage) => ({operationId, stage, status: 'verified', evidence: {...evidence, ...change}});
    await w.run();
    assert.equal(w.gate(id), Object.keys(change).length ? 'anchor-readback-unavailable' : 'open');
  }
  assert.equal(w.record(id, 'anchor').settlements.length, 1);
});
