import assert from 'node:assert/strict';
import test from 'node:test';
import { connectOutputClient } from '../helpers/output-client.mjs';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');
const { canReadIssuance } = await import('../../src/purchase-store.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');
const fail = code => { throw new OperationError(code, code); };
const retry = 'The payment was not signed. Nothing was paid to the seller. Call dacs_buy again now with this purchaseId alone.';
let template;

async function open(t, options) {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), options);
  const { id, priceOs, deadlineAt } = anchored;
  const buyer = { ...world.buyer, buy: () => world.payDriver.pay({ purchaseId: id, operationId: id, priceOs, deadlineAt }) };
  const server = createBuyerServer({ buyer, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail });
  const call = await connectOutputClient(t, server);
  async function buy(args = world.requestOf()) {
    const reply = await call('dacs_buy', args);
    assert.equal(reply.structuredContent?.purchaseId, id, reply.content[0].text);
    return reply.structuredContent;
  }
  return { world, anchored, id, buy };
}

for (const field of ['from', 'network', 'chainIdentity']) {
  test('the tool names the payment lane when the preview changes ' + field, async t => {
    const { world, buy } = await open(t);
    world.on('wallet.preparePaidWrite', async run => {
      const prepared = await run(), content = structuredClone(prepared.content);
      if (field === 'chainIdentity') content.content.networkBinding.chainIdentity = 'f'.repeat(64);
      else content.content[field] = field === 'network' ? 'other' : '0x' + 'd'.repeat(64);
      return { ...prepared, content };
    });
    if (field === 'network') world.on('service.cancel', () => ({ cancelled: false }));
    const answer = await buy();
    assert.equal(answer.outcome.cause, 'wallet_lane_mismatch');
    const unconfirmed = canReadIssuance ? 'purchase_release_unproven' : 'wallet_lane_mismatch';
    assert.equal(answer.outcome.code, field === 'network' ? unconfirmed : 'order_recorded_never_paid');
    if (field === 'network') assert.equal(world.newest().status, 'payment_handoff');
    assert.deepEqual([world.count('guard.claimPreparedWrite'), world.effects().signatures, world.effects().broadcasts], [0, 0, 0]);
  });
}

test('the tool gives the clock hold before the page and the current clock refusal at signing', async t => {
  let time = NaN;
  const { world, buy } = await open(t, { uptime: () => time });
  const held = await buy();
  assert.equal(held.outcome.code, 'unavailable');
  assert.match(held.message, /^This purchase is held because the payment clock is unavailable\./);
  assert.match(held.message, /purchaseId alone on the same server/);
  assert.equal(world.pages.length, 0);
  time = 0;
  world.on('guard.finalCheck', (run, { phase, ahead }) => {
    if (phase === 'sign' && !ahead) time = NaN;
    return run();
  });
  const answer = await buy();
  assert.equal(answer.outcome.cause, 'unavailable');
  assert.deepEqual([world.count('guard.claimPreparedWrite'), world.effects().signatures, world.effects().broadcasts], [1, 0, 0]);
});

for (const at of ['wallet.request', 'service.nativePaymentLane']) {
  test('the claim uses its own refusal at ' + at, async t => {
    let time = NaN;
    const { world, anchored, id } = await open(t, { uptime: () => time });
    await world.journal.withLock(async owner => {
      assert.throws(() => world.guard.startPaymentClock(owner, id), { code: 'unavailable' });
    });
    const earlier = world.guard.lastRefusal(id);
    time = 0;
    world.on(at, (run, request) => {
      if (at === 'wallet.request' && request.method !== 'sendTransaction') return run();
      assert.equal(world.guard.lastRefusal(id), earlier);
      if (at === 'service.nativePaymentLane') {
        time = NaN;
        assert.throws(() => world.rawGuard.finalCheck({ phase: 'sign', ahead: true }), { code: 'unavailable' });
        assert.notEqual(world.guard.lastRefusal(id), earlier);
      }
      fail('unavailable');
    });
    const result = await world.pay(anchored);
    assert.equal(result.value.outcome.cause, 'buyer_operation_refused');
    assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
    assert.deepEqual([world.effects().signatures, world.effects().broadcasts], [0, 0]);
  });
}

for (const [at, status, code] of [
  ['guard.beginStep', 'awaiting_approval', 'rpc_unavailable'],
  ['service.prepareHandoff', 'approved', 'rpc_unavailable'],
  ['wallet.authorizePaidWrite', 'payment_handoff', 'wallet_unavailable'],
]) {
  test('the tool names the saved approval and the next call at ' + status, async t => {
    const { world, id, buy } = await open(t);
    if (status === 'approved') {
      world.on('service.approve', async run => {
        const original = Object.getOwnPropertyDescriptor(world.node, 'nonce');
        Object.defineProperty(world.node, 'nonce', { get() { return fail('rpc_unavailable'); } });
        try { return await run(); } finally { Object.defineProperty(world.node, 'nonce', original); }
      });
      const first = await buy();
      assert.equal(first.status, status);
      assert.equal(first.message, retry);
      assert.deepEqual([first.outcome.retry, first.next, first.approvals['1'], first.approvals['2']], ['resume', 'resume', 'approved', 'open']);
      world.on('service.approve');
    }
    world.on(at, () => fail(code));
    const answer = await buy(status === 'approved' ? { purchaseId: id } : undefined);
    assert.equal(answer.status, status);
    assert.equal(answer.outcome.code, code);
    assert.ok(answer.message.startsWith(retry), answer.message);
    assert.deepEqual([answer.outcome.retry, answer.next, answer.approvals['1'], answer.approvals['2']], ['resume', 'resume', 'approved', 'open']);
    assert.equal(answer.labels.status, 'The payment approval is still open.');
    assert.deepEqual([world.count('guard.claimPreparedWrite'), world.effects().signatures, world.effects().broadcasts], [0, 0, 0]);
    world.on(at);
    assert.equal((await buy({ purchaseId: id })).status, 'settled_verified');
    assert.deepEqual([world.count('guard.claimPreparedWrite'), world.effects().signatures, world.effects().broadcasts], [1, 1, 1]);
    assert.equal(world.pages.filter(page => page.kind === 'pay-approval').length, 1);
  });
}

test('a temporary refusal after a withdrawn claim ends the approval on saved proof', async t => {
  const { world, buy, id } = await open(t);
  world.on('wallet.request', (run, request) => {
    if (request.method !== 'sendTransaction') return run();
    world.on('wallet.preparePaidWrite', () => fail('rpc_unavailable'));
    return { success: false, error: { code: 'paid_approval_mismatch' } };
  });
  const answer = await buy();
  assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
  assert.equal(world.count('wallet.preparePaidWrite'), 2);
  assert.equal(world.count('service.cancel'), 1);
  assert.equal((await world.saved(id)).approval2.closed, true);
  assert.notEqual(answer.message, retry);
  await buy({ purchaseId: id });
  assert.deepEqual([world.count('guard.claimPreparedWrite'), world.effects().signatures, world.effects().broadcasts], [1, 0, 0]);
});

test('a clock refusal inside the claim keeps unavailable as the cause', async t => {
  let time = 0, issued = false, claimOwner;
  const { world, anchored, id } = await open(t, { uptime: () => time });
  world.on('guard.claimPreparedWrite', (run, owner) => { claimOwner = owner; return run(); });
  world.on('lane.egressAllowed', run => {
    if (!issued && claimOwner && world.journal.approvalView(claimOwner).useIntents[id]?.['2:payment']?.writeState === 'issued') {
      issued = true;
      time = NaN;
    }
    return run();
  });
  const result = await world.pay(anchored);
  assert.equal(issued, true);
  assert.equal(result.value.outcome.cause, 'unavailable');
  assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
  assert.deepEqual([world.effects().signatures, world.effects().broadcasts], [0, 0]);
});
