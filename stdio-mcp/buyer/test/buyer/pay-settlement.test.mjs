import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, DEM, openFromTemplate, PRICE_OS } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { readPaymentNetworkFeeOs } = await import('../../src/purchase-store.mjs');
let template;
const open = async (t, options) => openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), options);
const decline = { answer: page => page.kind === 'payment' ? 'deny' : 'approve' };
const failure = () => { throw new OperationError('purchase_journal_conflict', 'conflict'); };
const spent = world => [world.ledger.spentToday(), world.ledger.keyedAll()];
const counts = world => [world.count('guard.claimPreparedWrite'), world.effects().signatures, world.node.broadcasts];

test('Pay checks the retained receipt before its first page and keeps the original debits on refusal', async t => {
  const { world, anchored } = await open(t);
  const fee = await readPaymentNetworkFeeOs(world.service);
  const before = spent(world), saved = anchored.operation.state.protocol.sellerReceipt;
  const receipt = amount => ({ ...saved, reservedMaximumOs: String(amount) });
  const upper = BigInt(saved.reservedMaximumOs);
  assert.equal(before[1].length, 2);
  const probe = async value => {
    world.on('readers.operation', run => {
      const current = structuredClone(run());
      current.state.protocol.sellerReceipt = value;
      return current;
    });
    return world.pay(anchored);
  };
  for (const value of [null, {}, { ...saved, agreementHash: '0'.repeat(64) }, { ...saved, reservedMaximumOs: 'invalid' },
    receipt(PRICE_OS), receipt(PRICE_OS + fee - 1n), receipt(upper + 1n)]) {
    const result = await probe(value);
    assert.equal(result.code, 'seller_receipt_reservation_insufficient');
    assert.equal(world.pages.length, 0);
    assert.deepEqual(world.names('lane.coverage', 'lane.reserveForPurchase', 'lane.registerStep', 'lane.bindReservedWrite',
      'lane.settleStage', 'service.approve', 'service.nativePaymentLane', 'wallet.request'), []);
    assert.deepEqual(counts(world), [0, 0, 0]);
    assert.deepEqual(spent(world), before);
  }
  for (const amount of [PRICE_OS + fee, PRICE_OS + fee + 1n, upper]) {
    world.on('lane.checkBudget', failure);
    assert.equal((await probe(receipt(amount))).code, 'purchase_journal_conflict');
  }
  world.on('lane.checkBudget', null);
  const paid = await probe(saved);
  assert.equal(paid.value.status, 'settled_verified');
  assert.deepEqual(counts(world), [1, 1, 1]);
  assert.equal(world.count('lane.reserveForPurchase'), 0);
});

let limited;
for (const phase of ['handoff', 'native guard']) {
  test(`The signed receipt covers the current network charge at the ${phase}`, async t => {
    const reserved = PRICE_OS + 2n * DEM;
    limited ??= createAnchoredTemplate(t, { receiptMaximumOs: String(reserved) });
    const { world, anchored } = await openFromTemplate(t, await limited);
    assert.equal(PRICE_OS + await readPaymentNetworkFeeOs(world.service), reserved);
    assert.equal(anchored.operation.state.protocol.sellerReceipt.reservedMaximumOs, String(reserved));
    const before = world.effects(), total = world.ledger.spentToday();
    const event = phase === 'handoff' ? 'service.approve' : 'service.nativePaymentLane';
    world.on(event, run => { world.node.networkFee++; return run(); });
    const result = await world.pay(anchored);
    assert.equal(world.count(event), 1);
    const { code, cause } = result.value.outcome;
    assert.equal(phase === 'handoff' ? code : cause, 'seller_receipt_reservation_insufficient');
    assert.equal(world.count('lane.bindReservedWrite'), phase === 'handoff' ? 0 : 1);
    assert.notEqual(world.readers.operation(anchored.id).state.protocol.nativePaymentLaneIssued, true);
    assert.equal(world.effects().signatures, before.signatures);
    assert.equal(world.node.broadcasts, before.broadcasts);
    const saved = await world.saved(anchored.id);
    if (phase === 'handoff') {
      assert.equal(world.ledger.spentToday(), total);
      assert.deepEqual(saved.held, ['anchor', 'payment']);
    } else {
      assert.equal(code, 'order_recorded_never_paid');
      assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
      assert.equal(world.count('service.cancel'), 1);
      assert.deepEqual(saved.held, ['anchor']);
    }
  });
}

test('Pay waits for wallet cleanup and settlement under one owner after a decline', async t => {
  const { world, anchored } = await open(t, decline);
  const before = world.ledger.spentToday(), events = [];
  let owner, returned = false;
  world.on('lane.registerStep', (run, live) => { owner = live; return run(); });
  const pause = async label => {
    await new Promise(resolve => setImmediate(resolve));
    events.push([label, world.journal.isLive(owner), returned, world.count('lane.settleStage')]);
  };
  world.on('wallet.close', async run => { await pause('wallet'); return run(); });
  world.on('reconciliation.run', async (run, live, scope) => {
    assert.equal(live, owner);
    assert.deepEqual(scope, { purchaseId: anchored.id });
    await pause('start');
    const result = await run();
    await pause('end');
    return result;
  });
  const result = await world.pay(anchored);
  returned = true;
  assert.deepEqual(events, [['wallet', true, false, 0], ['start', true, false, 0], ['end', true, false, 1]]);
  assert.equal(world.journal.isLive(owner), false);
  assert.equal(result.value.outcome.cause, 'approval_declined');
  const [[live, settlement]] = world.argsOf('lane.settleStage');
  assert.equal(live, owner);
  assert.equal(settlement.stage, 'payment');
  const saved = await world.saved(anchored.id), payment = saved.debits.find(r => r.stage === 'payment');
  assert.deepEqual(payment.settlements.map(s => s.id), [settlement.settlementId]);
  assert.equal(before - world.ledger.spentToday(), Object.values(payment.parts).reduce((sum, os) => sum + BigInt(os), 0n));
  assert.deepEqual(saved.held, ['anchor']);
  assert.deepEqual(counts(world), [0, 0, 0]);
});

for (const cut of ['binding', 'cancel', 'wallet', 'owner', 'settlement', 'paid']) {
  test(`Pay keeps the debit across an interruption at ${cut}`, async t => {
    const paid = cut === 'paid';
    const { world, anchored } = await open(t, paid ? {} : decline);
    const before = spent(world);
    if (cut === 'binding') world.on('guard.closeBinding', failure);
    if (cut === 'cancel') world.on('service.cancel', failure);
    if (cut === 'wallet') world.on('wallet.close', async run => { await run(); failure(); });
    if (cut === 'owner') world.on('wallet.close', async run => {
      await run();
      world.on('journal.isLive', () => false);
    });
    if (cut === 'settlement' || paid) world.on('reconciliation.run', failure);
    const result = await world.pay(anchored);
    world.on('journal.isLive', null);
    // With issuance evidence the client saves cancellation before the host closes the binding.
    assert.equal(world.count('service.cancel'), paid ? 0 : 1);
    if (cut === 'binding') assert.equal(world.count('guard.closeBinding'), 1);
    if (cut === 'binding' || cut === 'wallet' || cut === 'settlement') {
      assert.equal(world.readers.operation(anchored.id).status, 'cancelled');
      assert.equal(world.history(anchored.id).filter(type => type === 'cancelled').length, 1);
    }
    assert.equal(world.count('reconciliation.run'), cut === 'settlement' || paid ? 1 : 0);
    assert.equal(world.count('lane.settleStage'), 0);
    const saved = await world.saved(anchored.id);
    assert.deepEqual(saved.held, ['anchor', 'payment']);
    assert.equal(world.ledger.spentToday(), before[0]);
    assert.deepEqual(counts(world), paid ? [1, 1, 1] : [0, 0, 0]);
    if (paid) {
      assert.equal(result.value.status, 'settled_verified');
      assert.equal(saved.entry.payment, 'issued');
      assert.equal(saved.active, anchored.id);
    }
  });
}

test('A source claim during cancellation leaves the payment unknown and the reserved amounts intact', async t => {
  const { world, anchored } = await open(t, decline);
  const { network, domain } = anchored.operation.terms;
  const key = 'devnet/transfer-claims/' + JSON.stringify([network, domain.chainIdentity, world.address]);
  let claim;
  world.on('wallet.preparePaidWrite', async run => {
    const preview = await run();
    const { nonce, to, amountOs } = preview.content.content;
    claim = { leaseId: 'fixture', nonce, to, amountOs, expiresAt: new Date(world.clock.now() + 60_000).toISOString() };
    return preview;
  });
  world.on('service.cancel', async run => {
    await world.durableJournal.put(key, { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [claim] });
    return run();
  });
  const before = spent(world);
  const result = await world.pay(anchored);
  assert.deepEqual((await world.durableJournal.get(key)).claims, [claim]);
  assert.equal(world.count('service.cancel'), 1);
  assert.equal(result.value.status, 'payment_uncertain');
  assert.equal(result.value.outcome.class, 'unknown');
  assert.equal(world.readers.operation(anchored.id).status, 'payment_uncertain');
  assert.deepEqual(world.names('reconciliation.run', 'lane.settleStage', 'service.nativePaymentLane'), []);
  assert.deepEqual(counts(world), [0, 0, 0]);
  assert.deepEqual(spent(world), before);
  const pages = world.pages.length;
  const refused = await world.buy('other-report', { newPurchase: true });
  assert.equal(refused.code, 'unresolved_payment');
  assert.equal(world.pages.length, pages);
  assert.deepEqual(counts(world), [0, 0, 0]);
  assert.deepEqual(spent(world), before);
});
