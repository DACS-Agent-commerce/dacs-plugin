// An ended purchase with one approved CREATE. The journal and ledger use local files.
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {canonicalize, fixedPriceAgreementLogicalAddress, sha256Hex} from '@kynesyslabs/dacs';
import {agreementRequestHash} from '@kynesyslabs/dacs-client';
import {addIntent, keptRequest, markIssued} from '../../src/approval-records.mjs';
import {createPurchaseGates} from '../../src/purchase-gates.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';
import {createReconciliation, createSettlementEvidence} from '../../src/reconcile.mjs';
import {approvalsOf, DAY, idOf, openWorld, paidRequest, START} from './approval-archive-child.mjs';

export const id = idOf(2), slot = '1:anchor-create', accountId = 'local-buyer', question = {accountId, operationId: id};
export const refuse = code => { throw Object.assign(new Error('client refusal'), {code}); };

export function purchase() {
  const {approval1} = approvalsOf(id), {jobId, address: from} = approval1;
  const paid = paidRequest(id, 'anchor-create'), create = paid.originalRequest.params[0];
  const logicalAddress = fixedPriceAgreementLogicalAddress(jobId), {network, contentHash: agreementHash} = create;
  paid.request.content.content.logicalAddress = create.logicalAddress = logicalAddress;
  const write = {kind: 'agreement-create', from, network, jobId, nonceFence: 6, expectedNonce: 7};
  const anchorWrite = {...write, reservedWriteId: sha256Hex(canonicalize(write))};
  const protocol = {anchorWrite, planned: {anchorAddress: logicalAddress, plan: {agreementHash}}, attempts: [],
    walletAnchor: {jobId, logicalAddress, receiptContentHash: agreementHash}, walletAnchorClaimed: true};
  const terms = {network, protocol: {jobId}, buyer: {wallet: from}, domain: {chainIdentity: 'ab'.repeat(32)}};
  const operation = {id, accountId, kind: 'purchase', status: 'cancelled', terms, state: {protocol}};
  const requestHash = agreementRequestHash(create), intent = {logicalAddress, agreementHash};
  const history = [{seq: 1, type: 'created'}, {seq: 2, type: 'protocol_wallet_anchor_intent', data: intent},
    {seq: 3, type: 'protocol_wallet_anchor_claimed', data: {...intent, requestHash, nonce: 7}}, {seq: 4, type: 'cancelled'}];
  return {operation, history, paid, approval1, protocol, requestHash, records: [], attempts: 0};
}

export async function issued(t) {
  const dir = mkdtempSync(join(tmpdir(), 'issued-order-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const state = purchase(), {journal, guard, lane, ledger} = await openWorld(dir);
  await journal.withLock(async owner => {
    await journal.updateUnderOwner(owner, doc => {
      doc.store = {identity: 'a'.repeat(32)};
      doc.walletJournalId = 'b'.repeat(32);
    });
    await guard.recordApproval1(owner, state.approval1);
    await lane.reserveForPurchase(owner, {purchaseId: id, priceOs: 1_000_000_000n, storageReserveOs: 2_000_000_000n});
    await lane.bindReservedWrite(owner, {purchaseId: id, operationId: id, stage: 'anchor', reservedWriteId: state.protocol.anchorWrite.reservedWriteId});
    await journal.updateApprovals(owner, section => addIntent(section, {purchaseId: id, slot, kept: keptRequest(state.paid)}));
    await journal.updateApprovals(owner, section => markIssued(section, {purchaseId: id, slot, writeState: 'issued'}));
  });
  return {...state, dir, before: ledger.keyedAll()};
}

export async function open(state, retire, now = START + DAY) {
  const {journal, ledger} = await openWorld(state.dir, {now});
  const readers = {
    operation: key => key === id ? state.operation : null,
    history: () => state.history,
    withEffectHistory: (key, stage, work) => work({laneOwner: {}, readChecked: async () => state.records}),
    passiveVerification: (...args) => state.verify(...args),
  };
  const service = {prepare: assert.fail, cancel: assert.fail, async retireUnsentAgreementPlan(input) {
    state.attempts++;
    assert.deepEqual(input, question);
    return retire(() => run.readAgreementDelivery(question), run, journal);
  }};
  const settlementEvidence = createSettlementEvidence({readers, journal, ledger});
  const lane = createReservationLane({journal, ledger, clock: () => new Date(now),
    isVerifiedEvidence: settlementEvidence.isVerifiedEvidence, currentHistorySeq: settlementEvidence.currentHistorySeq});
  const run = createReconciliation({journal, ledger, lane, readers, service, accountId, settlementEvidence, clock: {now: () => now},
    stopped: () => !!state.stop, walletRecords: async () => state.records});
  const gates = createPurchaseGates({journal, lane, service, assertPayeeAllowed: assert.fail});
  return {journal, run, start: () => journal.withLock(owner => run.run(owner)),
    repeat: () => journal.withLock(owner => run.run(owner, {purchaseId: id})),
    release: () => journal.withLock(owner => run.release(owner, id)),
    async check(free) {
      const doc = await journal.read();
      assert.equal(doc.approvals[id][1].closed, free);
      assert.equal(doc.useIntents[id][slot].closed, free);
      assert.equal(doc.useIntents[id][slot].writeState, 'issued');
      assert.deepEqual(ledger.keyedAll(), state.before);
      assert.deepEqual(state.before.map(row => [row.day, row.remaining, row.released]), state.before.map(row =>
        [new Date(START).toISOString().slice(0, 10), row.parts, false]));
      assert.equal(state.before.length, 2);
      assert.equal(run.heldStep(id), free ? null : 'anchor-readback-unavailable');
      if (free) {
        run.requireReconciled();
        await gates.beforeNew();
      } else {
        assert.throws(() => run.requireReconciled(), {code: 'purchase_reconciliation_incomplete'});
        await assert.rejects(gates.beforeNew(), {code: 'purchase_wallet_blocked'});
      }
      return doc;
    }};
}
