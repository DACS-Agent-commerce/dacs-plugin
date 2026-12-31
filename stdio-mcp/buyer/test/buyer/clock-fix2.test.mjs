import assert from 'node:assert/strict';
import test from 'node:test';
import { connectOutputClient } from '../helpers/output-client.mjs';
import { createAnchoredTemplate, createPayWorld, openFromTemplate } from '../helpers/pay-world.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { OperationError, PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs, purchaseApprovalChallengeText, SellerRefusedError, SellerUnavailableError } = await import('@kynesyslabs/dacs-client');
const { createApprovalGuard } = await import('../../src/approval-guard.mjs');
const { approvalBinding } = await import('../../src/approval-records.mjs');
const { createPurchaseTools } = await import('../../src/buyer-adapter.mjs');
const { sayOpenDecision, toolRefusal } = await import('../../src/outcomes.mjs');
const { toToolError } = await import('../../src/seller-output.mjs');
const { createBuyerServer } = await import('../../src/server.mjs');

const NEW_CLOCK_TEXT = 'The payment clock is unavailable, so no purchase can start. Nothing was prepared, reserved, asked or signed.';
const fail = code => { throw new OperationError(code, code); };
let template;

async function challengeFor(world, op) {
  const raw = await world.service.issueApprovalChallenge({ operationId: op.id, token: world.readers.token(op.id), address: op.terms.buyer.wallet });
  const origin = /^origin:\s*(.+)$/m.exec(raw.message)?.[1];
  const challenge = {
    challengeId: raw.challengeId, origin, purpose: 'approve-purchase', address: raw.address,
    binding: raw.binding, nonce: raw.nonce, issuedAt: raw.issuedAt, expiresAt: raw.expiresAt,
  };
  assert.equal(purchaseApprovalChallengeText(challenge), raw.message);
  return challenge;
}

async function approval2Binding(world, op, expiresAt) {
  const firstRaw = await world.journal.withLock(owner => world.journal.approvalView(owner).approvals[op.id]?.[1]?.binding);
  const { buyer, seller, listingPin, jobId, address } = JSON.parse(firstRaw);
  const feeCeilingOs = paymentFeeCeilingOs(op, PAID_WRITE_FEE_CEILING_OS);
  const challenge = await challengeFor(world, op);
  return approvalBinding({
    approval: 2,
    binding: {
      purchaseId: op.id, operationId: op.id, buyer, seller, listingPin, jobId, address, expiresAt,
      priceOs: op.terms.price.amountOs, payee: op.terms.seller.payee, feeCeilingOs, challenge,
    },
  });
}

test('a new purchase refuses before prepare when uptime cannot be read, while an existing one keeps its rule', async t => {
  let time = NaN;
  const world = await createPayWorld(t, { uptime: () => time });
  const tools = createPurchaseTools(world.buyer);
  const server = createBuyerServer({ buyer: world.buyer, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail });
  const call = await connectOutputClient(t, server);
  const refused = await world.buy();
  assert.equal(refused.code, 'payment_clock_unavailable');
  assert.equal(refused.message, NEW_CLOCK_TEXT);
  const toolRefused = await tools.buy(world.requestOf());
  assert.deepEqual(toolRefused, { isError: true, result: { code: 'payment_clock_unavailable', message: NEW_CLOCK_TEXT } });
  const secondRefused = await tools.buy(world.requestOf(undefined, { new_purchase: true }));
  assert.deepEqual(secondRefused, { isError: true, result: { code: 'payment_clock_unavailable', message: NEW_CLOCK_TEXT } });
  const mcpRefused = await call('dacs_buy', world.requestOf());
  assert.equal(mcpRefused.isError, true);
  assert.deepEqual(mcpRefused.structuredContent, { code: 'payment_clock_unavailable', message: NEW_CLOCK_TEXT });
  assert.deepEqual(mcpRefused.content, [{ type: 'text', text: JSON.stringify(mcpRefused.structuredContent) }]);
  const mcpNewRefused = await call('dacs_buy', world.requestOf(undefined, { new_purchase: true }));
  assert.equal(mcpNewRefused.isError, true);
  assert.deepEqual(mcpNewRefused.structuredContent, { code: 'payment_clock_unavailable', message: NEW_CLOCK_TEXT });
  assert.deepEqual([world.count('service.prepare'), world.pages.length, world.effects().signatures, world.effects().broadcasts], [0, 0, 0, 0]);

  time = 500_000;
  const anchored = await world.startAnchored();
  assert.equal(world.readers.operation(anchored.id).status, 'awaiting_approval');
  time = NaN;
  const existing = await world.buy();
  assert.equal(existing.code, null);
  assert.equal(existing.value.purchaseId, anchored.id);
  assert.equal(existing.value.status, 'awaiting_approval');
});

test('a seller answer using unavailable or payment_clock_unavailable never gets the payment clock sentence', async t => {
  let thrown;
  const failBuy = () => { throw thrown; };
  const server = createBuyerServer({ buyer: { buy: failBuy, resume: failBuy, status: failBuy }, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail });
  const call = await connectOutputClient(t, server);
  for (const code of ['unavailable', 'payment_clock_unavailable']) {
    for (const err of [
      new SellerRefusedError(code, 'seller text', 409),
      Object.assign(new SellerUnavailableError('seller text', 'status-4xx', { answerClass: 'definite' }), { code }),
      new OperationError(code, 'seller text', { status: 409 }),
    ]) {
      thrown = err;
      const reply = await call('dacs_buy', { listingId: 'report', version: 1, seller: 'did:demos:agent:' + 'a'.repeat(64) });
      assert.equal(reply.isError, true);
      assert.deepEqual(reply.structuredContent, { code: 'buyer_operation_refused' });
      assert.deepEqual(toolRefusal(err), { code: 'buyer_operation_refused' });
      assert.deepEqual(toToolError('dacs_buy', err).structuredContent, { code: 'buyer_operation_refused' });
      assert.ok(!reply.content[0].text.includes(NEW_CLOCK_TEXT));
    }
  }
});

test('an overdue unpaid purchase still ends before a new purchase is refused for an unreadable clock', async t => {
  let time = 500_000, passwordChecks = 0;
  const world = await createPayWorld(t, {
    uptime: () => time,
    ports: () => ({ requirePassword: () => { passwordChecks++; } }),
  });
  const anchored = await world.startAnchored();
  const op = world.readers.operation(anchored.id);
  assert.equal(op.status, 'awaiting_approval');
  assert.equal(world.count('service.prepare'), 1);
  assert.equal(passwordChecks, 1);

  world.advance(Date.parse(op.expiresAt) - world.clock.now() + 1000);
  time = NaN;
  const before = world.effects();
  const server = createBuyerServer({ buyer: world.buyer, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail });
  const call = await connectOutputClient(t, server);
  const reply = await call('dacs_buy', world.requestOf(undefined, { new_purchase: true }));
  assert.equal(reply.isError, true);
  assert.deepEqual(reply.structuredContent, { code: 'payment_clock_unavailable', message: NEW_CLOCK_TEXT });
  assert.ok(['cancelled', 'expired'].includes(world.readers.operation(anchored.id).status));
  assert.equal(passwordChecks, 1);
  assert.equal(world.count('service.prepare'), 1);
  assert.deepEqual([world.effects().signatures, world.effects().broadcasts], [before.signatures, before.broadcasts]);
});

test('a limit refusal keeps its open-decision view when a stop holds ending the purchase', async t => {
  const world = await createPayWorld(t, {
    ports: ({ ledger }) => ({
      ledger: {
        ...ledger,
        checkPurchase(needOs, kind) {
          if (needOs > 0n && world.newest() !== null) {
            world.stop('kill');
            fail('purchase_budget_cap_exceeded');
          }
          return ledger.checkPurchase(needOs, kind);
        },
      },
    }),
  });
  const server = createBuyerServer({ buyer: world.buyer, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail });
  const call = await connectOutputClient(t, server);
  const reply = await call('dacs_buy', world.requestOf());
  const { id, expiresAt } = world.newest();
  assert.equal(reply.isError, false);
  assert.equal(reply.structuredContent.purchaseId, id);
  assert.equal(reply.structuredContent.status, 'agreement_pending');
  assert.equal(reply.structuredContent.outcome.code, 'writes_stopped');
  assert.equal(
    reply.structuredContent.message,
    `Purchase ${id} did not start. It stays open until ${expiresAt} (UTC). You will not be asked again for this purchase.`,
  );
  assert.deepEqual([world.pages.length, world.effects().signatures, world.effects().broadcasts], [0, 0, 0]);
});

test('createBuyerAdapter requires guard.paymentClockReady to be a function and accepts only true', async t => {
  const { createBuyerAdapter } = await import('../../src/buyer-adapter.mjs');
  const world = await createPayWorld(t);
  for (const guard of [undefined, null, {}, { ...world.guard, paymentClockReady: undefined }, { ...world.guard, paymentClockReady: 'yes' }]) {
    assert.throws(() => createBuyerAdapter({ ...world.options, guard }), { code: 'buyer_operation_refused' });
  }
  const nonBoolean = createBuyerAdapter({ ...world.options, guard: { ...world.guard, paymentClockReady: () => 1 } });
  const server = createBuyerServer({ buyer: nonBoolean, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail });
  const call = await connectOutputClient(t, server);
  const reply = await call('dacs_buy', world.requestOf());
  assert.equal(reply.isError, true);
  assert.deepEqual(reply.structuredContent, { code: 'payment_clock_unavailable', message: NEW_CLOCK_TEXT });
  assert.deepEqual([world.count('service.prepare'), world.pages.length, world.effects().signatures, world.effects().broadcasts], [0, 0, 0, 0]);
});

test('a limit refusal keeps its full sentence when cancel fails for a third reason', async t => {
  const world = await createPayWorld(t, {
    ports: ({ ledger }) => ({
      ledger: {
        ...ledger,
        checkPurchase(needOs, kind) {
          if (needOs > 0n && world.newest() !== null) fail('purchase_budget_cap_exceeded');
          return ledger.checkPurchase(needOs, kind);
        },
      },
    }),
  });
  world.on('service.cancel', () => fail('rpc_unavailable'));
  const server = createBuyerServer({ buyer: world.buyer, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail });
  const call = await connectOutputClient(t, server);
  const reply = await call('dacs_buy', world.requestOf());
  assert.equal(reply.isError, true);
  assert.equal(reply.structuredContent.code, 'purchase_budget_cap_exceeded');
  assert.equal(
    reply.structuredContent.message,
    'Your daily limit does not allow this purchase now. A purchase first holds its price and up to about 39 DEM more. Try again on the next UTC day, or raise the limit that is too low: DEMOS_DAILY_CAP_DEM, which needs a restart, or the saved amount. In the plugin, demos_onboard_set_limit opens a page for the saved amount. With the separate buyer server, change it in limits.json. Raising a limit approves no payment. You were not asked to approve anything. Nothing was signed or paid.',
  );
  assert.equal(world.count('service.cancel'), 1);
  assert.deepEqual([world.pages.length, world.effects().signatures, world.effects().broadcasts], [0, 0, 0]);
});

for (const past of [false, true]) {
  test('an unstarted purchase kept open by a lock names the right time ' + (past ? 'after' : 'before') + ' its end', async t => {
    const world = await createPayWorld(t, {
      ports: ({ ledger }) => ({
        ledger: {
          ...ledger,
          checkPurchase(needOs, kind) {
            if (needOs > 0n && world.newest() !== null) {
              if (past) {
                const op = world.newest();
                world.advance(Date.parse(op.expiresAt) - world.clock.now() + 1000);
              }
              world.on('journal.withLock', () => fail('journal_locked'));
              fail('purchase_budget_cap_exceeded');
            }
            return ledger.checkPurchase(needOs, kind);
          },
        },
      }),
    });
    const server = createBuyerServer({ buyer: world.buyer, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail });
    const call = await connectOutputClient(t, server);
    const reply = await call('dacs_buy', world.requestOf());
    const { id, expiresAt } = world.newest();
    assert.equal(reply.isError, false);
    assert.equal(reply.structuredContent.purchaseId, id);
    assert.equal(reply.structuredContent.outcome.code, 'journal_locked');
    const expected = past
      ? `Purchase ${id} did not start. Its saved end of ${expiresAt} (UTC) has passed. You will not be asked again for this purchase.`
      : `Purchase ${id} did not start. It stays open until ${expiresAt} (UTC). You will not be asked again for this purchase.`;
    assert.equal(reply.structuredContent.message, expected);
  });
}

test('sayOpenDecision handles a declined past end and refuses to guess with an unreadable clock', () => {
  const id = 'pur_ABCDEFGHIJKLMNOP', expiresAt = '2026-12-26T15:00:00.000Z', end = Date.parse(expiresAt);
  const view = Object.freeze({ purchaseId: id, message: 'fallback' });
  const declinedPast = sayOpenDecision(view, { id, expiresAt }, true, end);
  assert.equal(declinedPast.message, `You declined purchase ${id}. Its saved end of ${expiresAt} (UTC) has passed. You will not be asked again for this purchase.`);
  assert.equal(sayOpenDecision(view, { id, expiresAt }, false, NaN), view);
});

test('a second close of approval 1 keeps the payment clock', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), { uptime: () => 500_000 });
  const op = world.readers.operation(anchored.id);
  const binding = await approval2Binding(world, op, Date.parse(op.expiresAt));
  await world.journal.withLock(async owner => {
    world.guard.startPaymentClock(owner, op.id);
    assert.equal(world.guard.paymentTimeOpen(op.id, Infinity), true);
    await world.guard.closeBinding(owner, { purchaseId: op.id, approval: 1 });
    assert.equal(world.guard.paymentTimeOpen(op.id, Infinity), true);
    await world.guard.recordApproval2(owner, binding);
    assert.equal(world.guard.paymentTimeOpen(op.id, Infinity), true);
  });
});

test('recordApproval2 samples the payment clock at save', async t => {
  let uptimeMs = 500_000;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), { uptime: () => uptimeMs });
  const op = world.readers.operation(anchored.id);
  const expiresAt = Date.parse(op.expiresAt);
  const binding = await approval2Binding(world, op, expiresAt);

  await world.journal.withLock(async owner => {
    world.guard.startPaymentClock(owner, op.id);
    // Advance calendar 200 s with only 1 s of uptime right before saving Approval 2, then restore calendar afterward.
    world.advance(200_000);
    uptimeMs += 1_000;
    await world.guard.recordApproval2(owner, binding);
    world.advance(-200_000);
  });

  // 240 s of uptime after the forward correction passes the 300 s approval span (200 + 240 + 1 > 300).
  const spanEnd = world.clock.now() + 300_000;
  uptimeMs += 240_000;
  assert.equal(world.guard.paymentTimeOpen(op.id, spanEnd), false);
});

test('recordApproval2 records an unreadable uptime occurring between startPaymentClock and save', async t => {
  let uptimeMs = 500_000;
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), { uptime: () => uptimeMs });
  const op = world.readers.operation(anchored.id);
  const binding = await approval2Binding(world, op, Date.parse(op.expiresAt));

  await world.journal.withLock(async owner => {
    world.guard.startPaymentClock(owner, op.id);
    uptimeMs = NaN;
    await assert.rejects(() => world.guard.recordApproval2(owner, binding), { code: 'unavailable' });
  });

  uptimeMs = 501_000;
  assert.equal(world.guard.paymentTimeOpen(op.id, Infinity), false);
});

test('payment clock entries clear on real close of approval 1, close of approval 2, archived close of approval 2, and guard close', async t => {
  // 1) Closing approval 2 clears the entry, and guard.close() clears remaining entries.
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), { uptime: () => 500_000 });
  const op = world.readers.operation(anchored.id);
  const binding = await approval2Binding(world, op, Date.parse(op.expiresAt));
  let openApproval1;
  await world.journal.withLock(async owner => {
    openApproval1 = structuredClone(world.journal.approvalView(owner).approvals[op.id][1]);
    world.guard.startPaymentClock(owner, op.id);
    await world.guard.recordApproval2(owner, binding);
    assert.equal(world.guard.paymentTimeOpen(op.id, Infinity), true);
    await world.guard.closeBinding(owner, { purchaseId: op.id, approval: 2 });
    assert.equal(world.guard.paymentTimeOpen(op.id, Infinity), false);
  });

  // 2) Real close of an open approval 1 with no approval 2 clears the entry; archived close clears only for approval 2; guard.close() clears entries.
  const owner = Symbol('owner'), id = op.id;
  delete openApproval1.closedRevision;
  openApproval1.closed = false;
  let revision = 1, active = { [id]: { 1: openApproval1 } }, archived = null;
  const noop = () => {};
  const stubJournal = {
    withLock: fn => fn(owner),
    isLive: given => given === owner,
    liveView: () => ({ revision, approvals: active, useIntents: {} }),
    approvalView: () => ({ approvals: active, useIntents: {} }),
    updateApprovals: async (_owner, transition) => {
      const section = { approvals: structuredClone(active), useIntents: {} };
      const next = transition(section);
      const unchanged = next === section;
      if (!unchanged) { active = next.approvals; revision++; }
      return { revision, unchanged };
    },
    updateUnderOwner: async () => ({ revision }),
    read: async () => ({ revision, approvals: active, useIntents: {} }),
    archiveApprovals: async () => 0,
    archivedApproval: () => archived,
  };
  const guard = createApprovalGuard({
    journal: stubJournal,
    lane: { coverage: noop, egressAllowed: noop, releasedStages: () => null },
    guards: { effectsStoppedReason: () => null },
    admission: { bind: async () => ({}), fences: { beforeSignature: async () => ({}) } },
    clock: { now: () => 1_793_102_400_000 },
    monotonic: () => 0,
    uptime: () => 500_000,
    binding: { ...world.binding, localDigest: sha256Hex(canonicalize(world.binding.local)) },
    currentLocal: () => world.binding.local,
    isSimulated: () => false,
    readOperation: () => null,
    consumeApprovedSelection: noop,
    assertPayeeAllowed: noop,
  });
  guard.startPaymentClock(owner, id);
  assert.equal(guard.paymentTimeOpen(id, Infinity), true);
  await guard.closeBinding(owner, { purchaseId: id, approval: 1 });
  assert.equal(guard.paymentTimeOpen(id, Infinity), false);

  active = {};
  archived = { approvals: { 1: { closed: true, closedRevision: 1 }, 2: { closed: true, closedRevision: 2 } } };
  guard.startPaymentClock(owner, id);
  assert.equal(guard.paymentTimeOpen(id, Infinity), true);
  await guard.closeBinding(owner, { purchaseId: id, approval: 1 });
  assert.equal(guard.paymentTimeOpen(id, Infinity), true);
  await guard.closeBinding(owner, { purchaseId: id, approval: 2 });
  assert.equal(guard.paymentTimeOpen(id, Infinity), false);

  guard.startPaymentClock(owner, id);
  assert.equal(guard.paymentTimeOpen(id, Infinity), true);
  guard.close();
  assert.equal(guard.paymentTimeOpen(id, Infinity), false);
});
