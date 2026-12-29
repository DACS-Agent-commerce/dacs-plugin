import assert from 'node:assert/strict';
import test from 'node:test';
import {createSettlementEvidence, withSettlementHistory} from '../../src/reconcile.mjs';

const refused = 'protocol_wallet_anchor_release_refused';
const plan = {planId: 'a'.repeat(64), code: 'agreement_lane_held'};
const intent = {logicalAddress: 'dacs3:agreement:job', agreementHash: 'b'.repeat(64)};
const dropped = {type: 'protocol_wallet_anchor_not_issued', data: {...intent, reason: 'handoff-not-issued'}};
const protocol = {walletAnchor: null, planned: {anchorAddress: intent.logicalAddress, plan: {agreementHash: intent.agreementHash}}};
const unproven = {code: 'purchase_revocation_unproven'};

async function revoke({type = refused, data = plan, stage = 'anchor', saved = protocol, asked = intent, drop = dropped, after = [], records = []} = {}) {
  const purchaseId = 'purchase', binding = {purchaseId, operationId: purchaseId, stage, reservedWriteId: 'write'};
  const owner = {}, view = {revision: 1, entries: {}, reservations: [{purchaseId, stage, state: 'linked', binding}]};
  const history = [{type: 'protocol_wallet_anchor_intent', data: asked}, {type: 'cancelled'}, ...(drop ? [drop] : []),
    {type, data}, ...after].map((event, index) => ({...event, seq: index + 1}));
  const readers = {
    operation: () => ({id: purchaseId, status: 'cancelled', state: {protocol: saved}}), history: () => history,
    withEffectHistory: (id, kind, work) => work({readChecked: async () => records}), passiveVerification: assert.fail,
  };
  const journal = {
    isLive: current => current === owner, liveView: () => view, approvalView: () => ({approvals: {}, useIntents: {}}),
    archivedApproval: () => null, updateApprovals: assert.fail, archiveApprovals: assert.fail, releaseIssuedAnchor: assert.fail, updateUnderOwner: assert.fail, releaseIssuedPayment: assert.fail,
  };
  const ledger = {keyedAll: () => [binding], release: assert.fail};
  const evidence = createSettlementEvidence({readers, journal, ledger});
  return withSettlementHistory(evidence, owner, purchaseId, stage, async ({readChecked}) => {
    const outcome = evidence.acceptRevocation(binding, {records: await readChecked()});
    assert.equal(evidence.isVerifiedEvidence(outcome, binding), true);
    return outcome.kind;
  });
}

for (const code of [
  'invalid_state', 'agreement_anchor_unproven', 'agreement_plan_missing', 'agreement_handoff_issued',
  'agreement_handoff_unproven', 'agreement_signed_record_present', 'agreement_delivery_unproven',
  'agreement_plan_busy', 'agreement_', 'agreement_unknown', 'journal-busy', 'journal-reentrant',
  'writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout',
]) test(`a saved ${code} after cancellation keeps the anchor reserved`, async () => {
  await assert.rejects(revoke({data: {...plan, code}}), unproven);
});

test('the release refusal has its own event type and exactly a code and a lowercase hex plan ID', async () => {
  await assert.rejects(revoke({type: 'updated'}), unproven);
  for (const data of [{...plan, extra: true}, {planId: plan.planId}, {code: plan.code}, {...plan, planId: [plan.planId]},
    {...plan, planId: 'A'.repeat(64)}, {...plan, planId: 'a'.repeat(63)}, {...plan, code: [plan.code]}])
    await assert.rejects(revoke({data}), unproven);
});

test('a held lane and a matching record of non-issuance settle only the cancelled anchor', async () => {
  for (const reason of ['handoff-not-issued', 'paid-write-permit-required', 'paid-write-callback-required'])
    assert.equal(await revoke({drop: {...dropped, data: {...intent, reason}}}), 'revoked', reason);
  assert.equal(await revoke({drop: null, after: [dropped]}), 'revoked');
  await assert.rejects(revoke({stage: 'payment'}), unproven);
  await assert.rejects(revoke({records: [{kind: 'create', state: 'signed'}]}), unproven);
});

test('a held lane requires the cleared intent and the saved Agreement address and hash', async () => {
  const {planned} = protocol;
  await assert.rejects(revoke({drop: null}), unproven);
  await assert.rejects(revoke({saved: {planned}}), unproven);
  await assert.rejects(revoke({saved: {...protocol, walletAnchorClaimed: true}}), unproven);
  await assert.rejects(revoke({asked: {...intent, agreementHash: 'c'.repeat(64)}}), unproven);
  await assert.rejects(revoke({saved: {...protocol, planned: {...planned, anchorAddress: 'other'}}}), unproven);
  await assert.rejects(revoke({saved: {...protocol, planned: {...planned, plan: {agreementHash: 'c'.repeat(64)}}}}), unproven);
  for (const reason of ['request-not-fetched', 'handoff-never-signed', 'unknown', undefined])
    await assert.rejects(revoke({drop: {...dropped, data: {...intent, reason}}}), unproven);
});
