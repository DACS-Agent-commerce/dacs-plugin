// The client checks the recorded order before the challenge, the handoff and the wallet lane read.
import assert from 'node:assert/strict';
import test from 'node:test';
import {client, createReconciliation, SENT, world} from './reconcile-fixture.mjs';
import { createAnchoredTemplate, createPayWorld, openFromTemplate } from '../helpers/pay-world.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';
import { connectTools, expectResult } from '../helpers/tool-client.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');
const { KEPT } = await import('../../src/outcomes.mjs');
const messageFor = ({ status, expiresAt }) => status === 'payment_handoff'
  ? `The recorded order is on hold at the wallet check. From ${expiresAt} (UTC), it can end only with proof that the seller was not paid. You can ask again with this purchaseId. You can buy with another wallet.`
  : `The recorded order is unconfirmed. From ${expiresAt} (UTC), it can end only with proof that payment is impossible.`;

const stages = [
  ['pre-approval', 'service.issueApprovalChallenge', 'awaiting_approval'],
  ['handoff', 'service.approve', 'approved'],
  ['wallet-native-lane-read', 'service.nativePaymentLane', 'payment_handoff'],
];
let template;

async function refusedOrder(t, event, code, beforePay) {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const saved = doubles.agreements.get(anchored.operation.terms.protocol.jobId);
  world.on(event, async run => {
    const { hash, commitment } = saved;
    if (code === 'agreement_unverified') saved.hash = 'e'.repeat(64);
    else saved.commitment = { ...commitment, contentHash: 'e'.repeat(64) };
    try { return await run(); } finally { Object.assign(saved, { hash, commitment }); }
  });
  beforePay?.(world);
  const first = await world.pay(anchored);
  world.on(event);
  assert.equal(first.code, null, first.error?.stack);
  return { world, purchaseId: anchored.id, view: first.value };
}

for (const [stage, event, status] of stages) for (const code of ['agreement_unverified', 'commitment_unverified']) {
  test(`the recorded order stays open after ${code} at ${stage}, including after a restart`, async t => {
    const { world, purchaseId, view } = await refusedOrder(t, event, code);
    const check = world.readers.history(purchaseId).findLast(row => row.type === 'commitment_recheck_refused');
    assert.deepEqual(check?.data, { stage, reason: code });
    const checkHeld = async (buyer, result) => {
      const saved = await buyer.saved(purchaseId);
      assert.deepEqual([result.purchaseId, result.status, result.outcome.class, result.outcome.code], [purchaseId, status, 'unknown', code]);
      assert.deepEqual([buyer.readers.operation(purchaseId).status, saved.entry.payment, saved.held], [status, 'approved', ['anchor', 'payment']]);
      assert.equal(saved.approval2?.closed ?? null, stage === 'pre-approval' ? null : true);
      if (status === 'payment_handoff') assert.equal(saved.slots['2:payment'].writeState, 'approved');
      const { signatures, confirms, broadcasts } = buyer.effects();
      assert.deepEqual([signatures, confirms, broadcasts, buyer.count('service.cancel')], [0, 0, 0, 0]);
    };
    await checkHeld(world, view);
    const pages = status === 'payment_handoff' ? ['pay-approval', 'payment'] : ['pay-approval'];
    assert.deepEqual(world.pages.map(page => page.kind), pages);
    assert.equal(world.count('wallet.request'), stage === 'pre-approval' ? 0 : 1);
    const before = world.effects();
    await checkHeld(world, await world.buyer.resume({ purchaseId }));
    world.advance(6 * 60_000);
    await checkHeld(world, await world.buyer.resume({ purchaseId }));
    assert.deepEqual(world.effects(), before);
    await world.close();
    const restarted = await createPayWorld(t, { home: world.home, startAt: world.clock.now() + 2000, allowAnchorHold: true });
    const initial = restarted.effects();
    await checkHeld(restarted, await restarted.buyer.resume({ purchaseId }));
    assert.deepEqual(restarted.effects(), initial);
  });
}

test('starting another purchase keeps an unconfirmed wallet lane and its amounts held', async t => {
  const { world, purchaseId } = await refusedOrder(t, 'service.nativePaymentLane', 'agreement_unverified');
  const next = await world.buy('second-report', { newPurchase: true });
  assert.deepEqual([next.code, next.details?.operationId, world.count('service.cancel')], ['unresolved_payment', purchaseId, 0]);
  assert.deepEqual((await world.saved(purchaseId)).held, ['anchor', 'payment']);
});

test('a wallet claim stays issued when the guard cannot prove its withdrawal', async t => {
  const { world, purchaseId, view } = await refusedOrder(t, 'service.nativePaymentLane', 'commitment_unverified', w => {
    w.on('guard.withdrawPreparedWrite', () => { throw new Error('withdrawal unavailable'); });
  });
  assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
  assert.equal(view.outcome.class, 'unknown');
  assert.doesNotMatch(String(view.message), /nothing was paid/i);
  const saved = await world.saved(purchaseId);
  assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.active], ['issued', 'issued', purchaseId]);
  assert.deepEqual(saved.held, ['anchor', 'payment']);
  assert.deepEqual([world.effects().signatures, world.node.broadcasts, world.count('service.cancel')], [0, 0, 0]);
});

test('declining the payment ends the order before the client asks for a challenge', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), { answer: () => 'deny' });
  const { value } = await world.pay(anchored);
  assert.deepEqual([value.outcome.code, value.outcome.cause], ['order_recorded_never_paid', 'approval_declined']);
  assert.deepEqual([world.count('service.issueApprovalChallenge'), world.count('service.cancel'), world.effects().signatures, world.node.broadcasts], [0, 1, 0, 0]);
});

test('a stop while reading a held order takes priority over the recorded check', async t => {
  const { world, purchaseId } = await refusedOrder(t, 'service.approve', 'agreement_unverified');
  const before = await world.saved(purchaseId);
  world.on('journal.withLock', run => { world.stop('kill'); return run(); });
  const result = await world.buyer.resume({ purchaseId });
  assert.deepEqual([result.outcome.class, result.outcome.code, result.outcome.reason], ['held', 'writes_stopped', 'kill']);
  world.on('journal.withLock');
  world.stop(null);
  assert.deepEqual(await world.saved(purchaseId), before);
  assert.equal((await world.buyer.resume({ purchaseId })).outcome.code, 'agreement_unverified');
});

test('the client recheck keeps an existing payment approval from being used', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const { id: purchaseId } = anchored;
  world.on('guard.beginStep', () => { throw Object.assign(new Error('unavailable'), { code: 'rpc_unavailable' }); });
  await world.pay(anchored);
  world.on('guard.beginStep');
  const before = await world.saved(purchaseId);
  assert.equal(before.approval2.closed, false);
  world.ops.record(purchaseId, 'commitment_recheck_refused', { stage: 'pre-approval', reason: 'commitment_unverified' });
  const effects = world.effects();
  const result = await world.buyer.resume({ purchaseId });
  assert.deepEqual([result.status, result.outcome.class, result.outcome.code], ['awaiting_approval', 'unknown', 'commitment_unverified']);
  assert.deepEqual(world.effects(), effects);
  assert.deepEqual(await world.saved(purchaseId), before);
});

for (const [stage, event, status] of stages) {
  test(`ordering the same Listing after expiry reads the saved purchase at ${stage}`, async t => {
    const { world, purchaseId } = await refusedOrder(t, event, 'agreement_unverified');
    const before = world.effects(), expiresAt = Date.parse(world.readers.operation(purchaseId).expiresAt);
    world.advance(expiresAt - world.clock.now() + 1);
    const { code, value } = await world.buy();
    const ended = stage === 'pre-approval';
    assert.deepEqual([code, value?.purchaseId, value?.status, world.readers.operation(purchaseId).status],
      [null, purchaseId, ended ? 'order_recorded_never_paid' : status, ended ? 'expired' : status]);
    assert.deepEqual((await world.saved(purchaseId)).held, ['anchor', 'payment']);
    assert.deepEqual(world.effects(), before);
  });

  test(`dacs_buy explains a held order and its reservation at ${stage}`, async t => {
    const code = stage === 'handoff' ? 'agreement_unverified' : 'commitment_unverified';
    const { world, purchaseId, view } = await refusedOrder(t, event, code);
    const unused = () => assert.fail('unexpected request');
    const call = await connectTools(t, createBuyerServer({ directoryClient: { search: unused }, getListing: unused, projectListing: unused, buyer: world.buyer }));
    const result = await call('dacs_buy', { purchaseId });
    expectResult(result, result.structuredContent);
    const answer = result.structuredContent;
    const message = messageFor(world.readers.operation(purchaseId));
    assert.equal(view.message, message);
    if (status === 'payment_handoff') {
      for (const result of [view, answer]) assert.deepEqual([result.outcome.retry, result.next], ['resume', 'resume']);
    }
    assert.deepEqual([answer.outcome.code, answer.message, answer.labels.status], [code, `${message} ${KEPT}`, 'The recorded order is on hold.']);
    assert.doesNotMatch(JSON.stringify(result), /approval link/i);
  });
}

test('the saved check holds a payment even when the approval close is unavailable', async t => {
  const { world, purchaseId, view } = await refusedOrder(t, 'service.approve', 'agreement_unverified', w => {
    w.on('guard.closeBinding', () => { throw new Error('approval close unavailable'); });
  });
  assert.equal((await world.saved(purchaseId)).approval2.closed, false);
  const operation = world.readers.operation(purchaseId), before = world.effects();
  const next = await world.pay({ id: purchaseId, priceOs: BigInt(operation.terms.price.amountOs), deadlineAt: Date.parse(operation.expiresAt) });
  assert.deepEqual([next.code, next.value?.outcome.code, world.count('service.prepareHandoff')], [null, 'agreement_unverified', 0]);
  assert.deepEqual(world.effects(), before);
  assert.deepEqual((await world.saved(purchaseId)).held, ['anchor', 'payment']);
  assert.equal(view.message, messageFor(operation));
});

for (const when of ['opening', 'repeat']) test(`an order receipt is reconciled on ${when} with the client's matching passive proof`, async t => {
  const w = await world(t), id = await w.buy('order', {anchor: SENT, bindAnchor: false});
  const operation = w.readers.operation(id), {signedProjection} = operation.state.protocol.agreement;
  const reservedWriteId = client.readAnchorReservedWriteId(operation);
  await w.locked(owner => w.lanes.bindReservedWrite(owner, {...w.binding(id, 'anchor'), reservedWriteId}));
  const evidence = {txHash: signedProjection.hash, nonce: signedProjection.content.nonce, chainIdentity: operation.terms.domain.chainIdentity};
  const verified = {operationId: id, stage: 'anchor', status: 'verified', evidence};
  const before = [w.charged(id, 'anchor'), w.charged(id, 'payment'), {...w.transport}, w.clientRows(id)];
  const open = async result => {
    await w.start();
    w.answer = (asked, stage) => {
      assert.deepEqual([asked, stage], [id, 'anchor']);
      return result;
    };
    await w.run();
  };
  if (when === 'repeat') {
    for (const result of [null, {...verified, stage: 'payment'}, {...verified, evidence: {...evidence, txHash: '0'.repeat(64)}},
      {...verified, evidence: {...evidence, nonce: evidence.nonce + 1}}, {...verified, evidence: {...evidence, chainIdentity: 'different'}}]) {
      await open(result);
      assert.equal(w.gate(id), 'anchor-readback-unavailable');
      assert.equal(w.record(id, 'anchor').released, false);
    }
    w.answer = () => verified;
    await w.run({purchaseId: id});
  } else await open(verified);
  for (const round of [1, 2]) {
    assert.equal(w.gate(id), 'open', round);
    assert.equal(w.record(id, 'anchor').settlements.length, 1);
    assert.equal(w.record(id, 'payment').released, false);
    assert.deepEqual([w.charged(id, 'anchor'), w.charged(id, 'payment'), w.transport, w.clientRows(id)], before);
    assert.deepEqual(w.seller.calls, {});
    if (round === 1) await open(null);
  }
});

test('a full journal keeps the recorded order pending and saves the next payment first', async t => {
  const w = await world(t), q = await w.buy('order', {anchor: SENT, bindAnchor: false});
  const operation = w.readers.operation(q), {signedProjection} = operation.state.protocol.agreement;
  await w.locked(owner => w.lanes.bindReservedWrite(owner, {...w.binding(q, 'anchor'), reservedWriteId: client.readAnchorReservedWriteId(operation)}));
  const evidence = {txHash: signedProjection.hash, nonce: signedProjection.content.nonce, chainIdentity: operation.terms.domain.chainIdentity};
  const p = await w.buy('payment'), hash = await w.pay(p), charge = w.charged(q, 'anchor');
  await w.fill(p);
  w.answer = (operationId, stage) => operationId === q ? {operationId, stage, status: 'verified', evidence}
    : client.verifyDealPassive({service: w.service, accountId: w.accountId, operationId, stage});
  await w.run();
  assert.deepEqual(w.seen.filter(([kind]) => kind === 'passive'), [['passive', p, 'payment'], ['passive', q, 'anchor']]);
  assert.deepEqual([w.gate(q), w.record(q, 'anchor').settlements, w.charged(q, 'anchor')], ['anchor-readback-unavailable', [], charge]);
  assert.deepEqual([w.entry(p).payment, w.record(p, 'payment').settlements.length], ['issued', 0]);
  await w.land(p, hash);
  w.seen.length = 0;
  await w.run();
  assert.deepEqual(w.seen.filter(([kind]) => kind === 'passive'), [['passive', p, 'payment'], ['passive', q, 'anchor']]);
  assert.deepEqual([w.entry(p).payment, w.record(p, 'payment').settlements.length], ['done', 1]);
  await w.run();
  assert.deepEqual([w.gate(q), w.record(q, 'anchor').settlements.length, w.charged(q, 'anchor')], ['open', 1, charge]);
  assert.equal(w.record(p, 'payment').settlements.length, 1);
});

test('opening, a direct scoped run and a payment recheck bound slow order reads under the wallet lock', async t => {
  const {createPaymentReads, endsWithPaymentRead, PAYMENT_READS_MS} = await import('../../src/runtime.mjs');
  const w = await world(t), id = await w.buy('slow', {anchor: SENT, bindAnchor: false});
  await w.locked(owner => w.lanes.bindReservedWrite(owner, {...w.binding(id, 'anchor'), reservedWriteId: client.readAnchorReservedWriteId(w.readers.operation(id))}));
  const stopped = [], reads = createPaymentReads(new AbortController().signal, 250);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  assert.equal(PAYMENT_READS_MS, 42_000);
  const slow = endsWithPaymentRead((_, {signal}) => new Promise(resolve => {
    const timer = setTimeout(() => { stopped.push('client timeout'); resolve(null); }, 1_000);
    signal.addEventListener('abort', () => { clearTimeout(timer); stopped.push(id); resolve(null); }, {once: true});
  }));
  w.answer = () => slow(null, {signal: new AbortController().signal});
  w.reconciliation = createReconciliation({journal: w.journal, lane: w.lanes, ledger: w.ledger, readers: w.ports, settlementEvidence: w.evidence, clock: Date, paymentReads: reads});
  for (const [round, mode] of ['opening', 'direct', 'recheck'].entries()) {
    const start = Date.now();
    await w.locked(async owner => {
      if (mode === 'recheck') {
        await w.reconciliation.recheckPayments(owner, id);
        now += 250;
      }
      await w.reconciliation.run(owner, ...(mode === 'opening' ? [] : [{purchaseId: id}]));
      await w.reconciliation.run(owner, {purchaseId: id});
    });
    await w.locked(owner => assert.ok(w.journal.isLive(owner)));
    assert.deepEqual(stopped, Array(Math.min(round + 1, 2)).fill(id), mode);
    assert.ok(Date.now() - start < PAYMENT_READS_MS, mode);
    assert.equal(w.record(id, 'anchor').released, false);
  }
});
