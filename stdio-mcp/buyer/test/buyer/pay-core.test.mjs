// Core tests of the Pay step (engine-pay.mjs + buyer-adapter.mjs wiring):
// base contradiction reproduction, tests 1, 4/5 (wired Pay), 7 (rollover), 9 (repeat during Approval 2),
// 11 (newPurchase), 12 (price change), 14 (receipt boundary), 32 (stop), 33p-1/4 (bind), 40n (handoff limit),
// I20 (fee constant scan), and P49b3a2r-37g (Pay budget gate on Start's record).
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { CEILING_OS, createAnchoredTemplate, createPayWorld, DEM, LISTING_ID, openFromTemplate, PRICE_OS, SELLER } from '../helpers/pay-world.mjs';

const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs');
const { endingTexts } = await import('../../src/outcomes.mjs');
const { OperationError, PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs } = await import('@kynesyslabs/dacs-client');

const payPages = world => world.pages.filter(p => p.kind === 'pay-approval' || p.kind === 'payment');
const rowOf = (card, label) => card.rows.find(([k]) => k === label)?.[1];
const coded = code => new OperationError(code, code);
function fixQuestionTime(world) {
  const now = world.clock.now, start = now();
  world.clock.now = () => start;
  world.on('page.prepare', run => { world.clock.now = now; return run(); });
  return start;
}

let sharedTpl = null, midnightTpl = null;
const getTpl = t => sharedTpl ??= createAnchoredTemplate(t);
const getMidnightTpl = t => midnightTpl ??= createAnchoredTemplate(t, { startAt: Date.UTC(2026, 10, 1, 23, 59, 0), limitOs: 500n * DEM });

test('Start closes Approval 1 on seller receipt and Pay records Approval 2 over that real close', async t => {
  const world = await createPayWorld(t);
  const anchored = await world.startAnchored();
  assert.equal(anchored.startRes.code, null);
  assert.equal((await world.saved(anchored.id)).approval1.closed, true);
  const res = await world.pay(anchored);
  assert.equal(res.code, null, res.message);
  assert.equal(res.value.status, 'settled_verified');
  assert.equal((await world.saved(anchored.id)).approval1.closed, true);
  assert.equal(world.node.broadcasts, 2, 'CREATE plus one payment broadcast');
});

test('1: both approvals, payQuestionCard, capped deadline, approval_card_invalid, proof signing and verified payment', async t => {
  await t.test('complete fresh Start -> Approval 2 -> exact payment page -> verified payment', async t => {
    const world = await createPayWorld(t);
    const anchored = await world.startAnchored();
    const limitOs = paymentFeeCeilingOs(anchored.operation, PAID_WRITE_FEE_CEILING_OS);
    const beforeBroadcasts = world.node.broadcasts, beforeSigs = world.rig.counts().signatures;
    const start = fixQuestionTime(world), res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.status, 'settled_verified');
    assert.equal(world.node.broadcasts, beforeBroadcasts + 1);
    assert.equal(world.rig.counts().signatures, beforeSigs + 1);
    const qPage = world.pages.find(p => p.kind === 'pay-approval');
    const pPage = world.pages.find(p => p.kind === 'payment');
    assert.ok(qPage && pPage, 'both Approval 2 and exact payment page were shown');
    assert.equal(qPage.card.digest, anchored.operation.termsHash);
    assert.equal(rowOf(qPage.card, 'Purchase'), anchored.id);
    assert.equal(rowOf(qPage.card, 'Seller'), SELLER.claim);
    assert.equal(rowOf(qPage.card, 'Payee'), SELLER.address);
    assert.equal(rowOf(qPage.card, 'Price'), '2.5 DEM');
    assert.equal(rowOf(qPage.card, 'Order record tx'), anchored.operation.state.protocol.agreement.anchorReceipt.transactionRef.value);
    assert.ok(rowOf(qPage.card, 'Limit for the whole purchase').includes('18 DEM'));
    assert.ok(rowOf(qPage.card, 'Fee limit for this write').includes(String(BigInt(limitOs) / DEM)));
    const delegationExp = anchored.operation.state.protocol.sessionDelegation.payload.expiresAt;
    const expectedCap = Math.min(anchored.deadlineAt, delegationExp);
    assert.equal(qPage.expiresAt, Math.min(expectedCap, start + 300_000) - 60_000);
    assert.equal(rowOf(qPage.card, 'Signing deadline'), `Sign before ${new Date(qPage.expiresAt).toISOString()}. Later approvals cannot be used.`);
    const saved = await world.saved(anchored.id);
    assert.equal(JSON.parse(saved.approval2.binding).expiresAt, expectedCap);
    const [[approveArg]] = world.argsOf('service.approve');
    assert.match(approveArg.signature, /^0x[0-9a-fA-F]{128}$/);
    assert.equal(saved.entry.payment, 'done');
    assert.deepEqual(saved.held, ['anchor']);
  });

  await t.test('requested deadline past delegation expiry is capped at delegation expiry', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    const delegationExp = anchored.operation.state.protocol.sessionDelegation.payload.expiresAt;
    const start = fixQuestionTime(world), res = await world.pay({ ...anchored, deadlineAt: delegationExp + 600_000 });
    assert.equal(res.code, null, res.message);
    const qPage = world.pages.find(p => p.kind === 'pay-approval');
    assert.equal(qPage.expiresAt, Math.min(delegationExp, start + 300_000) - 60_000);
    assert.equal(JSON.parse((await world.saved(anchored.id)).approval2.binding).expiresAt, delegationExp);
  });

  await t.test('unrenderable payQuestionCard fact refuses approval_card_invalid before any page', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    // The hash changes after the check of the order record, which needs the right one.
    let recordChecked = false;
    world.on('protocol.readIssued', async run => { const issued = await run(); recordChecked = true; return issued; });
    world.on('readers.operation', run => {
      const op = run();
      if (recordChecked && op?.id === anchored.id) {
        return { ...op, state: { ...op.state, protocol: { ...op.state.protocol, agreement: { ...op.state.protocol.agreement, anchorReceipt: { ...op.state.protocol.agreement.anchorReceipt, transactionRef: { value: '\u0007bad' } } } } } };
      }
      return op;
    });
    const res = await world.pay(anchored);
    assert.equal(recordChecked, true);
    assert.equal(res.code, 'approval_card_invalid');
    assert.equal(payPages(world).length, 0);
    assert.equal(world.node.broadcasts, 0);
  });

  await t.test('bad proof signature stops before service.approve', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('wallet.request', async (run, req) => {
      if (req?.method === 'sign') return { success: true, data: { signature: 'short' } };
      return run();
    });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.code, 'bad_signature');
    assert.equal(world.count('service.approve'), 0);
    assert.equal(world.node.broadcasts, 0);
  });
});

test('4/5 wired Pay: first Pay refusal preserves Start, earlier same-frame dispatch, and broadcast mark', async t => {
  await t.test('row 1: the challenge refusal is unknown until cancellation confirms the unpaid order', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    const startHistory = world.readers.history(anchored.id);
    assert.ok(startHistory.some(e => e.type === 'protocol_agreement' && e.data?.outcome === 'anchored'));
    assert.ok(startHistory.some(e => e.type === 'protocol_commitment' && e.data?.outcome === 'verified'));
    let payVerifyCalls = 0, pending;
    const seenFresh = [];
    world.verifierState.override = async req => {
      payVerifyCalls++;
      seenFresh.push(req.fresh);
      if (payVerifyCalls === 2) {
        const error = Object.assign(new OperationError('peer_operation_mismatch', 'peer_operation_mismatch'), { answerClass: 'definite' });
        pending = world.payDriverPorts.mapPurchaseView(world.readers.operation(anchored.id), { clientResult: error });
        throw error;
      }
      return undefined;
    };
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.deepEqual([pending.outcome.class, pending.outcome.code, pending.outcome.retry, pending.next], ['unknown', 'buyer_operation_refused', 'none', 'none']);
    assert.deepEqual([res.value.outcome.class, res.value.outcome.code, res.value.outcome.retry, res.value.next], ['readback-only', 'order_recorded_never_paid', 'none', 'none']);
    assert.equal(world.readers.operation(anchored.id).status, 'cancelled');
    assert.deepEqual(seenFresh, [true, undefined]);
    assert.equal(world.count('guard.recordApproval2'), 0);
    assert.equal(world.count('service.cancel'), 1);
    assert.equal(world.node.broadcasts, 0);
    assert.deepEqual((await world.saved(anchored.id)).held, ['anchor', 'payment']);
  });

  await t.test('row 2: earlier dispatch in same frame before handoff recheck maps unknown and offers no continuation', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    let payVerifyCalls = 0;
    const seenFresh = [];
    world.verifierState.override = async req => {
      payVerifyCalls++;
      seenFresh.push(req.fresh);
      if (payVerifyCalls === 2) world.ops.record(anchored.id, 'dispatch', { scripted: true });
      if (payVerifyCalls === 3) {
        throw Object.assign(new OperationError('peer_operation_mismatch', 'peer_operation_mismatch'), { answerClass: 'definite' });
      }
      return undefined;
    };
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.outcome.class, 'unknown');
    assert.deepEqual([res.value.outcome.retry, res.value.next], ['none', 'none']);
    assert.equal(res.value.outcome.code, 'buyer_operation_refused');
    assert.deepEqual(seenFresh, [true, undefined, true]);
    assert.equal(world.count('service.cancel'), 0);
    assert.equal(world.node.broadcasts, 0);
  });

  await t.test('row 3: broadcast_reported before next mark maps definite error as unknown and offers no continuation', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('service.reportWalletResult', async () => {
      world.ops.record(anchored.id, 'broadcast_reported', { scripted: true });
      throw Object.assign(new OperationError('peer_operation_mismatch', 'peer_operation_mismatch'), { answerClass: 'definite' });
    });
    world.on('service.protocolRecheck', async () => {
      throw Object.assign(new OperationError('peer_operation_mismatch', 'peer_operation_mismatch'), { answerClass: 'definite' });
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.outcome.class, 'unknown');
    assert.deepEqual([res.value.outcome.retry, res.value.next], ['none', 'none']);
    assert.equal(res.value.outcome.code, 'buyer_operation_refused');
    assert.equal(world.node.broadcasts, 1, 'one payment broadcast; no resend');
  });
});

test('7 & 17 (Pay-only): midnight rollover runs once after Approval 2 answer, handles full cap and post-record midnight', async t => {
  await t.test('arm 1: approved after midnight moves reservation to new day and pays once', async t => {
    const { world, anchored } = await openFromTemplate(t, await getMidnightTpl(t), {
      answer(page, w) {
        if (page.kind === 'pay-approval') w.advance(120_000);
        return 'approve';
      },
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.status, 'settled_verified');
    assert.equal(world.count('lane.rolloverIfDue'), 1);
    const [[, moveReq]] = world.argsOf('lane.rolloverIfDue');
    assert.match(moveReq.moveId, new RegExp(`^roll:${anchored.id}:[0-9]+$`));
    const order = world.names('page.prepare', 'lane.rolloverIfDue', 'guard.recordApproval2', 'lane.coverage');
    const rollIdx = order.indexOf('lane.rolloverIfDue');
    assert.ok(rollIdx > order.lastIndexOf('page.prepare', rollIdx));
    assert.ok(rollIdx < order.indexOf('guard.recordApproval2'));
    assert.ok(rollIdx < order.lastIndexOf('lane.coverage'));
  });

  await t.test('arm 2: same day runs closure once and moves nothing', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.status, 'settled_verified');
    assert.equal(world.count('lane.rolloverIfDue'), 1);
    const doc = JSON.parse(readFileSync(world.journalFile, 'utf8'));
    assert.equal((doc.moves ?? []).length, 0);
  });

  await t.test('arm 3: full cap on new day ends the purchase with purchase_budget_cap_exceeded and a second pay changes nothing', async t => {
    const { world, anchored } = await openFromTemplate(t, await getMidnightTpl(t), {
      limitOs: 500n * DEM,
      answer(page, w) {
        if (page.kind === 'pay-approval') {
          w.advance(120_000);
          w.ledger.setUserLimit(1n * DEM);
        }
        return 'approve';
      },
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.deepEqual([res.value.outcome.code, res.value.outcome.cause], ['order_recorded_never_paid', 'purchase_budget_cap_exceeded']);
    assert.deepEqual([res.value.outcome.retry, res.value.next], ['none', 'none']);
    assert.equal(world.count('guard.recordApproval2'), 0);
    assert.equal(world.count('service.issueApprovalChallenge'), 0);
    assert.equal(world.count('service.cancel'), 1);
    const ended = await world.saved(anchored.id);
    assert.deepEqual([ended.entry.payment, ended.held], ['failed', ['anchor', 'payment']]);
    world.ledger.setUserLimit(500n * DEM);
    const again = await world.pay(anchored);
    assert.equal(again.value.outcome.code, 'order_recorded_never_paid');
    assert.equal(world.count('service.cancel'), 1);
    assert.deepEqual([again.value.outcome.retry, again.value.next], ['none', 'none']);
    assert.equal(world.pages.filter(p => p.kind === 'pay-approval').length, 1);
  });

  await t.test('arm 4: midnight after recordApproval2 refuses purchase_reservation_day_changed before coverage', async t => {
    const { world, anchored } = await openFromTemplate(t, await getMidnightTpl(t));
    world.on('guard.recordApproval2', async run => {
      const out = await run();
      world.advance(120_000);
      return out;
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.outcome.code, 'purchase_reservation_day_changed');
    assert.deepEqual([res.value.outcome.retry, res.value.next], ['none', 'none']);
    assert.equal(world.count('lane.rolloverIfDue'), 1, 'no second rollover');
    assert.equal(world.count('service.cancel'), 0);
    assert.equal(world.node.broadcasts, 0);
  });

  await t.test('arm 5: a no after midnight says nothing about the daily limit, because the amount counts on the day before', async t => {
    const { world, anchored } = await openFromTemplate(t, await getMidnightTpl(t), {
      answer(page, w) {
        if (page.kind !== 'pay-approval') return 'approve';
        w.advance(120_000);
        return 'deny';
      },
    });
    const left = world.ledger.remainingToday();
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.outcome.cause, 'approval_declined');
    assert.ok(endingTexts(anchored.id).includes(res.value.message), res.value.message);
    assert.equal(world.ledger.remainingToday() > left, true, 'the amount does not count on the new day');
    assert.deepEqual((await world.saved(anchored.id)).held, ['anchor', 'payment']);
  });

  await t.test('17 Pay-only source scan: single rolloverIfDue in buyer/src inside buyer-adapter.mjs', () => {
    const srcDir = new URL('../../src/', import.meta.url);
    const hits = [];
    for (const name of readdirSync(srcDir).filter(f => f.endsWith('.mjs')).sort()) {
      const text = readFileSync(new URL(name, srcDir), 'utf8');
      const matches = [...text.matchAll(/rolloverIfDue\s*\(/g)];
      if (matches.length) hits.push([name, matches.length]);
    }
    assert.deepEqual(hits, [['buyer-adapter.mjs', 1]]);
  });
});

test('9: concurrent default-key repeat during Approval 2 answers purchase_in_progress immediately', async t => {
  const opened = Promise.withResolvers(), release = Promise.withResolvers();
  const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
    async answer(page) {
      if (page.kind === 'pay-approval') { opened.resolve(); await release.promise; }
      return 'approve';
    },
  });
  const paying = world.pay(anchored);
  await opened.promise;
  const listingsBefore = world.count('host.getListing'), pagesBefore = world.pages.length;
  const repeat = await world.buy();
  assert.equal(repeat.code, null, repeat.message);
  assert.equal(repeat.value.purchaseId, anchored.id);
  assert.equal(repeat.value.outcome.code, 'purchase_in_progress');
  assert.equal(repeat.value.outcome.class, 'progress');
  assert.deepEqual([repeat.value.outcome.retry, repeat.value.next], ['none', 'none'], 'no continuation is offered');
  assert.equal(world.count('host.getListing'), listingsBefore, 'no extra listing read');
  assert.equal(world.pages.length, pagesBefore, 'no extra page');
  release.resolve();
  const paid = await paying;
  assert.equal(paid.code, null, paid.message);
  assert.equal(paid.value.status, 'settled_verified');
  const after = await world.buy();
  assert.equal(after.value.purchaseId, anchored.id);
  assert.equal(after.value.status, 'settled_verified');
});

test('11: deliberate second purchase with newPurchase:true after settled first payment', async t => {
  const { world, anchored: first } = await openFromTemplate(t, await getTpl(t));
  const paid1 = await world.pay(first);
  assert.equal(paid1.value.status, 'settled_verified');
  const pagesBefore = world.pages.length, broadcastsBefore = world.node.broadcasts;
  const repAbsent = await world.buy();
  const repFalse = await world.buy(LISTING_ID, { newPurchase: false });
  assert.equal(repAbsent.value.purchaseId, first.id);
  assert.equal(repFalse.value.purchaseId, first.id);
  assert.equal(world.pages.length, pagesBefore);
  assert.equal(world.node.broadcasts, broadcastsBefore);
  for (const bad of ['true', 1, null]) {
    const r = await world.buy(LISTING_ID, { newPurchase: bad });
    assert.equal(r.code, 'buy_input_invalid');
  }
  const second = await world.startAnchored(LISTING_ID, { newPurchase: true });
  assert.notEqual(second.id, first.id);
  const paid2 = await world.pay(second);
  assert.equal(paid2.value.status, 'settled_verified');
  assert.equal(world.node.broadcasts, broadcastsBefore + 2);
  const tools = createPurchaseTools(world.buyer);
  const toolRep = await tools.buy({ listingId: LISTING_ID, version: 1, seller: SELLER.claim, new_purchase: false });
  assert.equal(toolRep.isError, false);
  assert.equal(toolRep.result.purchaseId, first.id);
});

test('12: price change by 1 OS after Start refuses terms_changed before Approval 2', async t => {
  const { world, anchored } = await openFromTemplate(t, await getTpl(t));
  world.verifierState.override = async () => ({
    transactable: true, payee: SELLER.address,
    price: { amount: '2.500000001', currency: 'DEM', amountOs: String(PRICE_OS + 1n) },
  });
  const res = await world.pay(anchored);
  assert.equal(res.code, 'terms_changed');
  assert.equal(payPages(world).length, 0);
  assert.equal(world.count('guard.recordApproval2'), 0);
  assert.equal(world.count('service.issueApprovalChallenge'), 0);
  assert.equal(world.count('service.approve'), 0);
  assert.equal(world.count('lane.bindReservedWrite'), 0);
  assert.equal(world.node.broadcasts, 0);
  assert.deepEqual((await world.saved(anchored.id)).held, ['anchor', 'payment']);
});

test('14: receipt boundary checks inclusive lower/upper/cap bounds and fails closed on host fee read error', async t => {
  const F = 2n * DEM;
  const U = PRICE_OS + 2n * BigInt(CEILING_OS);

  await t.test('direct protocol.assertSellerReceiptReservation bounds and invalid fee arguments', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), { mandateCapOs: String(U + 10n * DEM) });
    const withReserved = reservedMaximumOs => {
      const op = structuredClone(anchored.operation);
      op.state.protocol.sellerReceipt.reservedMaximumOs = String(reservedMaximumOs);
      return op;
    };
    for (const ok of [PRICE_OS + F, PRICE_OS + F + 5n * DEM, U, PRICE_OS + BigInt(CEILING_OS)]) {
      assert.equal(world.protocol.assertSellerReceiptReservation(withReserved(ok), F), undefined);
    }
    for (const bad of [PRICE_OS + F - 1n, U + 1n, PRICE_OS, 0n]) {
      assert.throws(() => world.protocol.assertSellerReceiptReservation(withReserved(bad), F), { code: 'seller_receipt_reservation_insufficient' });
    }
    for (const badFee of [undefined, -1n, '2000000000', 2]) {
      assert.throws(() => world.protocol.assertSellerReceiptReservation(anchored.operation, badFee), { code: 'seller_receipt_reservation_insufficient' });
    }
  });

  await t.test('Pay refuses pre-Approval 2 when receipt is below P + F and makes zero binds or signatures', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('readers.operation', run => {
      const op = run();
      if (!op || op.id !== anchored.id) return op;
      const copy = structuredClone(op);
      copy.state.protocol.sellerReceipt.reservedMaximumOs = String(PRICE_OS + F - 1n);
      return copy;
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, 'seller_receipt_reservation_insufficient');
    assert.equal(payPages(world).length, 0);
    assert.equal(world.count('lane.bindReservedWrite'), 0);
    assert.equal(world.count('service.nativePaymentLane'), 0);
    assert.equal(world.node.broadcasts, 0);
    assert.deepEqual((await world.saved(anchored.id)).held, ['anchor', 'payment']);
  });

  await t.test('Pay refuses pre-Approval 2 when receipt exceeds mandate cap', async t => {
    const cap = PRICE_OS + 5n * DEM;
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), { mandateCapOs: String(cap) });
    const res = await world.pay(anchored);
    assert.equal(res.code, 'seller_receipt_reservation_insufficient');
    assert.equal(payPages(world).length, 0);
    assert.equal(world.node.broadcasts, 0);
  });

  await t.test('failed host fee read stops before Approval 2 with zero fallback', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('protocol.assertSellerReceiptReservation', () => { throw coded('fee_read_failed'); });
    const res = await world.pay(anchored);
    assert.equal(res.code, 'fee_read_failed');
    assert.equal(payPages(world).length, 0);
    assert.equal(world.node.broadcasts, 0);
  });
});

test('32 (Pay): stops at Pay entry, during Approval 2, before approve, and before nativePaymentLane', async t => {
  await t.test('stop at Pay entry', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.stop('kill');
    const res = await world.pay(anchored);
    assert.equal(res.code, 'writes_stopped');
    assert.equal(payPages(world).length, 0);
    assert.equal(world.node.broadcasts, 0);
  });

  await t.test('stop while Approval 2 page is open', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
      answer(page, w) { if (page.kind === 'pay-approval') w.stop('kill'); return 'approve'; },
    });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.code, 'writes_stopped');
    assert.equal(world.count('guard.recordApproval2'), 0);
    assert.equal(world.node.broadcasts, 0);
  });

  await t.test('stop directly before service.approve', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('service.approve', run => { world.stop('kill'); return run(); });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.code, 'writes_stopped');
    assert.equal(world.count('service.nativePaymentLane'), 0);
    assert.equal(world.node.broadcasts, 0);
  });

  await t.test('stop directly before service.nativePaymentLane', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('service.nativePaymentLane', run => { world.stop('kill'); return run(); });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.code, 'writes_stopped');
    assert.equal(world.node.broadcasts, 0);
  });
});

test('33p-1 & 33p-4: immediate N-SRC payment bind before preview, fail-closed on bind refusal, no early release', async t => {
  await t.test('successful bind occurs immediately after approve with durable from and expectedNonce before preview', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    const res = await world.pay(anchored);
    assert.equal(res.value.status, 'settled_verified');
    const payBind = world.argsOf('lane.bindReservedWrite').find(([, req]) => req.stage === 'payment');
    assert.ok(payBind, 'payment stage was bound');
    const handoffEvt = world.readers.history(anchored.id).findLast(e => e.type === 'payment_handoff');
    assert.equal(payBind[1].reservedWriteId, `dem-transfer:${world.address}:${handoffEvt.data.expectedNonce}`);
    const order = world.names('service.approve', 'lane.bindReservedWrite', 'wallet.preparePaidWrite');
    assert.ok(order.indexOf('service.approve') < order.lastIndexOf('lane.bindReservedWrite'));
    assert.ok(order.lastIndexOf('lane.bindReservedWrite') < order.indexOf('wallet.preparePaidWrite'));
  });

  await t.test('bindReservedWrite failure ends the purchase with purchase_reservation_unbound, zero payment bytes and debit kept', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('lane.bindReservedWrite', (run, owner, req) => {
      if (req.stage === 'payment') throw coded('purchase_reservation_invalid');
      return run();
    });
    const res = await world.pay(anchored);
    assert.deepEqual([res.value.status, res.value.outcome.class, res.value.outcome.code, res.value.outcome.cause], ['cancelled', 'unknown', 'cancelled', 'purchase_reservation_unbound']);
    assert.match(res.value.message, /The saved records don't show whether it was paid\./);
    assert.match(res.value.message, /Check your wallet history before buying again\./);
    assert.doesNotMatch(res.value.message, /not signed or sent|No payment was signed or sent/);
    assert.equal(world.count('wallet.preparePaidWrite'), 0);
    assert.equal(world.count('service.nativePaymentLane'), 0);
    assert.equal(world.node.broadcasts, 0);
    assert.deepEqual((await world.saved(anchored.id)).held, ['anchor', 'payment']);
  });
});

test('40n: missing, malformed or differing handoff paymentFeeCeilingOs refuses before preparePaidWrite', async t => {
  const badValues = [undefined, '', '0', 13000000000, '12999999999', '13000000001', CEILING_OS];
  for (const bad of badValues) {
    await t.test(`paymentFeeCeilingOs=${String(bad)}`, async t => {
      const { world, anchored } = await openFromTemplate(t, await getTpl(t));
      world.on('service.approve', async run => ({ ...(await run()), paymentFeeCeilingOs: bad }));
      const res = await world.pay(anchored);
      assert.equal(res.code, null, res.message);
      assert.equal(res.value.outcome.cause, 'purchase_composition_invalid');
      assert.equal(world.count('wallet.preparePaidWrite'), 0);
      assert.equal(world.pages.filter(p => p.kind === 'payment').length, 0);
      assert.equal(world.count('guard.claimPreparedWrite'), 0);
      assert.equal(world.node.broadcasts, 0);
    });
  }
});

test('I20: PAID_WRITE_FEE_CEILING_OS imported once in engine-pay.mjs with exact 3 uses and zero OS/DEM literals', () => {
  const src = readFileSync(new URL('../../src/engine-pay.mjs', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/import\s*\{[^}]*\bPAID_WRITE_FEE_CEILING_OS\b[^}]*\}\s*from\s*['"]([^'"]+)['"]/g)];
  assert.equal(imports.length, 1);
  assert.equal(imports[0][1], '@kynesyslabs/dacs-client');
  const occurrences = [...src.matchAll(/\bPAID_WRITE_FEE_CEILING_OS\b/g)];
  assert.equal(occurrences.length, 4);
  assert.doesNotMatch(src, /from\s*['"]\.\/fees\.mjs['"]/);
  assert.doesNotMatch(src, /\b18_?000_?000_?000\b|\b18n\b|OS_PER_DEM/);
});

test('P49b3a2r-37g: real lane.checkBudget accepts Start saved record and refuses each mutated field', async t => {
  const { createReservationLane } = await import('../../src/reservation-lane.mjs');
  const { world, anchored } = await openFromTemplate(t, await getTpl(t));
  const { operation } = anchored;
  const storageOs = BigInt((await world.saved(anchored.id)).reservations.find(r => r.stage === 'anchor').parts.storageFeeOs);
  await world.journal.withLock(owner => world.lane.checkBudget(operation.terms, CEILING_OS, storageOs, anchored.id, { owner, termsHash: operation.termsHash }));
  const mutations = {
    state: 'starting',
    agreementAnchor: 'approved',
    payment: 'failed',
    termsHash: 'b'.repeat(64),
    amountOs: String(PRICE_OS + 1n),
    feeCeilingOs: String(BigInt(CEILING_OS) - 1n),
    payee: '0x' + 'd'.repeat(64),
  };
  const original = (await world.saved(anchored.id)).entry;
  for (const [field, badValue] of Object.entries(mutations)) {
    await world.journal.withLock(owner => world.journal.updateUnderOwner(owner, doc => {
      doc.entries[anchored.id] = { ...original, [field]: badValue };
    }));
    await assert.rejects(
      world.journal.withLock(owner => world.lane.checkBudget(operation.terms, CEILING_OS, storageOs, anchored.id, { owner, termsHash: operation.termsHash })),
      err => err.code === 'purchase_reservation_invalid' && err.field === field,
      `mutating ${field} must refuse with field=${field}`,
    );
  }
  await world.journal.withLock(owner => world.journal.updateUnderOwner(owner, doc => {
    doc.entries[anchored.id] = { ...original };
  }));
  // Journal schema itself rejects reservation !== id on write; verify both journal write refusal and lane.checkBudget's own check.
  await assert.rejects(
    world.journal.withLock(owner => world.journal.updateUnderOwner(owner, doc => {
      doc.entries[anchored.id] = { ...original, reservation: JSON.stringify([anchored.id, 'payment']) };
    })),
    err => err.code === 'purchase_journal_write_refused',
  );
  const badViewJournal = {
    ...world.journal,
    liveView: () => {
      const v = world.journal.liveView();
      return { ...v, entries: { ...v.entries, [anchored.id]: { ...v.entries[anchored.id], reservation: JSON.stringify([anchored.id, 'payment']) } } };
    },
  };
  const laneWithBadReservation = createReservationLane({
    ledger: world.ledger, journal: badViewJournal, clock: () => new Date(world.clock.now()),
    stopCheck: () => world.guards.effectsStopped(), isVerifiedEvidence: () => false, currentHistorySeq: () => 0,
  });
  await assert.rejects(
    world.journal.withLock(owner => laneWithBadReservation.checkBudget(operation.terms, CEILING_OS, storageOs, anchored.id, { owner, termsHash: operation.termsHash })),
    err => err.code === 'purchase_reservation_invalid' && err.field === 'reservation',
  );
});

test('Commit 4: buy() automatically continues from finished Start into Pay to settled_verified', async t => {
  const world = await createPayWorld(t);
  const res = await world.buy();
  assert.equal(res.code, null, res.message);
  assert.equal(res.value.status, 'settled_verified');
  assert.deepEqual(world.pages.map(p => p.kind), ['start', 'anchor', 'pay-approval', 'payment']);
  assert.equal(world.node.broadcasts, 2, 'CREATE plus one DEM payment broadcast');
  const saved = await world.saved(res.value.purchaseId);
  assert.equal(saved.approval1.closed, true);
  // The readback settles the payment and closes its approval. The slot stays as it was claimed.
  assert.equal(saved.approval2.closed, true);
  assert.deepEqual([saved.slots['2:payment'].writeState, saved.entry.payment], ['issued', 'done']);
});

test('33w-14: lane.checkBudget verifies savedPurchases store row and refuses missing, divergent, malformed or unavailable store', async t => {
  const tpl = await getTpl(t);
  const { world, anchored } = await openFromTemplate(t, tpl);
  const op = anchored.operation;
  const savedBefore = await world.saved(anchored.id);
  const anchorRes = savedBefore.reservations.find(r => r.stage === 'anchor');
  const storageOs = BigInt(anchorRes.parts.storageFeeOs);
  const original = savedBefore.record;

  // Missing row in store refuses purchase_reservation_invalid (field=record) with zero pages/sends.
  world.on('savedPurchases.getPurchase', async () => null);
  await assert.rejects(
    world.journal.withLock(owner => world.lane.checkBudget(op.terms, CEILING_OS, storageOs, anchored.id, { owner, termsHash: op.termsHash })),
    err => err.code === 'purchase_reservation_invalid' && err.field === 'record',
  );
  const resMissing = await world.pay(anchored);
  assert.equal(resMissing.code, 'purchase_reservation_invalid');
  assert.equal(payPages(world).length, 0);

  // Each of the 8 fields mutated independently in store row refuses with field=<name>.
  const mutations = [
    ['state', 'completed'], ['agreementAnchor', 'failed'], ['payment', 'failed'],
    ['termsHash', '0'.repeat(64)], ['amountOs', '999'], ['feeCeilingOs', '1000000000'],
    ['payee', '0x' + 'b'.repeat(64)], ['reservation', 'pur_ZZZZZZZZZZZZZZZZ'],
  ];
  for (const [field, bad] of mutations) {
    world.on('savedPurchases.getPurchase', async () => ({ ...original, [field]: bad }));
    await assert.rejects(
      world.journal.withLock(owner => world.lane.checkBudget(op.terms, CEILING_OS, storageOs, anchored.id, { owner, termsHash: op.termsHash })),
      err => err.code === 'purchase_reservation_invalid' && err.field === field,
      `store mutation on ${field}`,
    );
  }

  // Malformed store row refuses purchase_record_refused.
  world.on('savedPurchases.getPurchase', async () => { throw coded('purchase_record_refused'); });
  await assert.rejects(
    world.journal.withLock(owner => world.lane.checkBudget(op.terms, CEILING_OS, storageOs, anchored.id, { owner, termsHash: op.termsHash })),
    err => err.code === 'purchase_record_refused',
  );

  // Unavailable store refuses purchase_store_unavailable.
  world.on('savedPurchases.getPurchase', async () => { throw new Error('sqlite unavailable'); });
  await assert.rejects(
    world.journal.withLock(owner => world.lane.checkBudget(op.terms, CEILING_OS, storageOs, anchored.id, { owner, termsHash: op.termsHash })),
    err => err.code === 'purchase_store_unavailable',
  );
  world.on('savedPurchases.getPurchase', null);
});

test('Agreement terms.deadline: no wallet call after deadline in Start (pre-call and directly before wallet call)', async t => {
  await t.test('past Agreement deadline before Start wallet calls', async t => {
    const world = await createPayWorld(t, {
      deadlineSecAfterCommit: 5,
      answer(page) {
        if (page.kind === 'start') world.advance(6_000);
        return 'approve';
      },
    });
    const steps = [];
    world.on('guard.beginStep', (run, owner, step) => { steps.push([step.approval, step.deadlineAt < world.clock.now()]); return run(); });
    const res = await world.buy();
    assert.deepEqual(steps, [[1, true]], 'the step of the Start ends at the Agreement deadline');
    assert.ok(res.code !== null || res.value?.outcome?.class !== 'progress', 'Start must refuse after Agreement deadline');
    assert.equal(world.effects().messages, 0, 'zero wallet sign calls after Agreement deadline');
    assert.equal(world.node.broadcasts, 0, 'zero broadcasts after Agreement deadline');
  });

  await t.test('crosses Agreement deadline directly before Start anchor send wallet call', async t => {
    const world = await createPayWorld(t, {
      deadlineSecAfterCommit: 660,
      capDelegationToDeadline: true,
    });
    let advanced = false;
    world.on('guard.claimPreparedWrite', async (run, owner, input) => {
      const out = await run();
      if (input.kind === 'anchor-create' && !advanced) {
        advanced = true;
        world.advance(665_000);
      }
      return out;
    });
    const res = await world.buy();
    assert.ok(advanced, 'Start reached anchor claim directly before wallet send');
    assert.ok(res.code !== null || res.value?.status !== 'settled_verified');
    assert.equal(world.node.broadcasts, 0, 'zero CREATE broadcasts when Agreement deadline passes before send');
  });
});

test('Agreement terms.deadline: no wallet call after deadline in Pay (pre-Pay and directly before payment send)', async t => {
  const withShortDeadline = (world, id, ms) => {
    const op = world.readers.operation(id);
    const deadline = world.clock.now() + ms;
    const protocol = structuredClone(op.state.protocol);
    if (protocol.planned?.draft?.terms) protocol.planned.draft.terms.deadline = deadline;
    if (protocol.agreement?.artifact?.terms) protocol.agreement.artifact.terms.deadline = deadline;
    world.ops.transition(id, op.status, op.status, { state: { protocol } });
  };

  await t.test('past Agreement deadline before Pay begins', async t => {
    const tpl = await getTpl(t);
    const { world, anchored } = await openFromTemplate(t, tpl);
    withShortDeadline(world, anchored.id, 5_000);
    const beforeMsgs = world.effects().messages, beforeBcasts = world.node.broadcasts;
    // Advance past 5s Agreement deadline while 15m approval window and delegation are still open.
    world.advance(6_000);
    const res = await world.pay(anchored);
    assert.equal(res.code, 'approval_expired');
    assert.equal(world.effects().messages, beforeMsgs, 'zero Pay wallet sign calls after Agreement deadline');
    assert.equal(world.node.broadcasts, beforeBcasts, 'zero Pay broadcasts after Agreement deadline');
    assert.equal(payPages(world).length, 0);
  });

  await t.test('crosses Agreement deadline directly before Pay wallet send', async t => {
    const tpl = await getTpl(t);
    const { world, anchored } = await openFromTemplate(t, tpl);
    withShortDeadline(world, anchored.id, 65_000);
    const beforeBcasts = world.node.broadcasts;
    world.on('guard.claimPreparedWrite', async (run, owner, input) => {
      const out = await run();
      if (input.kind === 'payment') world.advance(66_000);
      return out;
    });
    const res = await world.pay(anchored);
    assert.notEqual(res.value?.status, 'settled_verified');
    assert.equal(world.count('guard.claimPreparedWrite'), 1);
    assert.equal(world.node.broadcasts, beforeBcasts, 'zero payment broadcasts when Agreement deadline passes directly before wallet.request');
  });
});
