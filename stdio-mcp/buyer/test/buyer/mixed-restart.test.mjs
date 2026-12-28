import assert from 'node:assert/strict';
import test from 'node:test';
import { ceiling, client, createReconciliation, PRICE, SENT, STORAGE, world } from './reconcile-fixture.mjs';

const { addBinding, addIntent, keptRequest, markIssued } = await import('../../src/approval-records.mjs');
const { approvalsOf, paidRequest } = await import('./approval-archive-child.mjs');
const { recheckReason } = await import('../../src/outcomes.mjs');

test('two openings keep an unconfirmed order and an outstanding payment while finishing one recorded release', async t => {
  const w = await world(t);
  const ended = await w.buy('ended');
  await w.run();
  await w.bind(ended, 'payment', 99);
  let cancels = 0;
  const cancel = request => { cancels++; return w.service.cancel(request); };
  assert.equal((await cancel({ accountId: w.accountId, operationId: ended })).cancelled, true);

  const held = await w.buy('held', { anchor: SENT, bindAnchor: false });
  const operation = w.readers.operation(held), { signedProjection } = operation.state.protocol.agreement;
  await w.locked(owner => w.lanes.bindReservedWrite(owner, {
    ...w.binding(held, 'anchor'), reservedWriteId: client.readAnchorReservedWriteId(operation),
  }));
  w.ops().record(held, 'commitment_recheck_refused', { stage: 'pre-approval', reason: 'agreement_unverified' });
  assert.equal(recheckReason(operation, w.readers.history(held)), 'agreement_unverified');

  const pending = await w.buy('pending'), { approval1, approval2 } = approvalsOf(pending);
  const slot = { purchaseId: pending, slot: '2:payment' };
  await w.locked(async owner => {
    await w.journal.updateApprovals(owner, section => {
      const first = addBinding(section, { purchaseId: pending, approval: 1, binding: approval1 });
      const both = addBinding(first, { purchaseId: pending, approval: 2, binding: approval2 });
      return addIntent(both, { ...slot, kept: keptRequest(paidRequest(pending, 'payment')) });
    });
    await w.journal.updateApprovals(owner, section => markIssued(section, slot));
  });
  await w.pay(pending);
  const anchor = ceiling + STORAGE, payment = PRICE + ceiling;
  const amounts = () => [held, pending, ended].flatMap(id => ['anchor', 'payment'].map(stage => w.charged(id, stage)));
  assert.deepEqual(amounts(), [anchor, payment, anchor, payment, anchor, payment]);
  const { settle } = w.ledger;
  w.ledger.settle = (...args) => { settle.apply(w.ledger, args); throw new Error('stopped after the ledger commit'); };
  await w.run({ purchaseId: ended });
  w.ledger.settle = settle;
  assert.deepEqual(w.intents(ended).map(row => row.state), ['open']);
  const alreadyCharged = w.bytes()[0], rows = () => [held, pending, ended].map(w.clientRows), before = rows();
  const effects = () => [w.transport.signatures, w.transport.broadcasts, cancels];
  const initial = effects();
  assert.deepEqual(initial, [2, 2, 1]);
  const checks = [];
  let first;
  for (let i = 0; i < 2; i++) {
    await w.start();
    // Even a matching CREATE read says nothing about the order check at approval.
    w.answer = (operationId, stage) => operationId === held && stage === 'anchor'
      ? { operationId, stage, status: 'verified', evidence: { txHash: signedProjection.hash,
        nonce: signedProjection.content.nonce, chainIdentity: operation.terms.domain.chainIdentity } }
      : { operationId, stage, status: 'unavailable' };
    const recovery = createReconciliation({
      journal: w.journal, lane: w.lanes, ledger: w.ledger, readers: w.ports, settlementEvidence: w.evidence, clock: w.clock,
      accountId: w.accountId, tokenOf: w.readers.token, stopped: () => false,
      service: { cancel, protocolRecheck({ operationId }) { checks.push(operationId); throw new Error('node unavailable'); } },
    });
    await w.locked(async owner => { await recovery.recheckPayments(owner); await recovery.run(owner); });
    assert.deepEqual(checks, Array(i + 1).fill(pending));
    assert.deepEqual([recovery.heldStep(held), recovery.heldStep(pending), recovery.heldStep(ended)],
      ['anchor-readback-unavailable', 'payment-readback-unavailable', null]);
    assert.deepEqual([w.entry(held).payment, w.entry(pending).payment, w.readers.operation(ended).status], ['approved', 'issued', 'cancelled']);
    assert.deepEqual(effects(), initial);
    assert.deepEqual(effects().map((n, k) => n - initial[k]), [0, 0, 0]);
    assert.deepEqual(amounts(), [anchor, payment, anchor, payment, anchor, 0n]);
    assert.equal(w.spent(), 3n * anchor + 2n * payment);
    assert.deepEqual(w.intents(ended).map(row => row.state), ['done']);
    assert.equal(w.record(ended, 'payment').settlements.length, 1);
    assert.equal(w.bytes()[0], alreadyCharged);
    assert.deepEqual(rows(), before);
    first ??= w.bytes();
    assert.deepEqual(w.bytes(), first);
  }
});
