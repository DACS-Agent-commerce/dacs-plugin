import assert from 'node:assert/strict';
import test from 'node:test';
import { createReconciliation, createSettlementEvidence } from '../../src/reconcile.mjs';
import { paymentRecheckFrom } from '../../src/runtime.mjs';

test('only a recheck using the open handoff reads its token', async () => {
  const tokens = [], calls = [], issued = { '2:payment': { writeState: 'issued' } };
  const journal = {
    isLive: () => true, liveView: () => ({ entries: { other: { payment: 'issued' } } }),
    approvalView: () => ({ useIntents: { retained: issued, active: issued } }),
    archivedApproval: assert.fail, updateApprovals: assert.fail, updateUnderOwner: assert.fail, archiveApprovals: assert.fail,
    releaseIssuedAnchor: assert.fail, releaseIssuedPayment: assert.fail,
  };
  const lane = { settleStage: assert.fail, reconcileAtOpen: assert.fail, coverage: assert.fail, releasedStages: assert.fail };
  const ledger = { keyedAll: assert.fail, release: assert.fail };
  const readers = {
    operation: id => ({ id, status: id === 'other' ? 'superseded' : 'broadcast_reported',
      state: { protocol: { sellerSuspension: { cause: 'writes_stopped', id: 'pause' } } } }),
    history: () => [{ type: 'superseded' }], withEffectHistory: assert.fail, passiveVerification: assert.fail,
  };
  const paymentService = () => ({
    verifyDeal: request => calls.push(['verify', request]),
    settleRetainedPayment: request => calls.push(['retained', request]),
    protocolRecheck: request => calls.push(['active', request.token, request]),
  });
  const protocolRecheck = paymentRecheckFrom({ readers, accountId: 'account', paymentService, deliveryService: assert.fail,
    useRetainedPayment: operation => operation.id === 'retained' });
  const reconciliation = createReconciliation({ journal, ledger, lane, readers, service: { protocolRecheck }, clock: Date,
    settlementEvidence: createSettlementEvidence({ journal, ledger, readers }),
    tokenOf(id) { tokens.push(id); if (id !== 'active') throw new Error('no open handoff'); return 'test'; },
  });
  await reconciliation.recheckPayments({});
  assert.deepEqual(tokens, ['active']);
  assert.deepEqual(calls, [
    ['retained', { accountId: 'account', operationId: 'retained', signal: undefined }],
    ['active', 'test', { operationId: 'active', token: 'test', resumeSuspensionId: 'pause' }],
    ['verify', { accountId: 'account', operationId: 'other' }],
  ]);
  assert.deepEqual(tokens, ['active']);
});
