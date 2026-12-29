// Follow a payment from its first yes to the wallet pass that claims it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { HELD_HANDOFF_TEXT } = await import('../../src/outcomes.mjs');
const resume = (world, purchaseId) => settle(world.payDriver.resume({ purchaseId }));
const both = ['anchor', 'payment'], recorded = ['anchor'];
let template;

function interrupt(world, label, { nth = 1, after = false, code = 'rpc_unavailable' } = {}) {
  let calls = 0;
  world.on(label, (run, ...args) => {
    if (++calls !== nth) return run(...args);
    const stop = () => { throw new OperationError(code, code); };
    return after ? Promise.resolve(run()).then(stop) : stop();
  });
  return () => {
    world.on(label);
    assert.ok(calls >= nth, label);
  };
}

const steps = [
  ['lane.rolloverIfDue'],
  ['lane.checkBudget', { nth: 2 }],
  ['service.issueApprovalChallenge'],
  ['guard.recordApproval2'],
  ['guard.recordApproval2', { after: true, kept: true }],
  ['lane.coverage', { kept: true }],
  ['lane.registerStep', { kept: true }],
  ['guard.beginStep', { kept: true }],
  ['adapter.walletFor', { kept: true }],
  ['wallet.runStep', { kept: true }],
  ['guard.expect', { kept: true }],
  ['wallet.request', { kept: true }],
  ['wallet.request', { after: true }],
  ['service.approve'],
  ['service.approve', { after: true, unbound: true }],
  ['service.prepareHandoff', { handoff: true, kept: true }],
  ['lane.bindReservedWrite', { unbound: true }],
  ['savedPurchases.getCharge', { held: recorded }],
  ['wallet.preparePaidWrite', { held: recorded }],
  ['page.prepare', { nth: 2, held: recorded }],
  ['guard.recordPreparedWrite', { held: recorded }],
  ['guard.recordPreparedWrite', { after: true, kept: true }],
  ['wallet.authorizePaidWrite', { kept: true, code: 'wallet_unavailable' }],
  ['wallet.authorizePaidWrite', { after: true, kept: true }],
  ['wallet.runStep', { nth: 2, kept: true }],
  ['guard.claimPreparedWrite', { held: recorded }],
  ['wallet.preparePaidWrite', { takeover: true, kept: true }],
  ['guard.retained', { takeover: true, kept: true }],
  ['guard.refreshPreparedWrite', { takeover: true, kept: true }],
];

for (const restart of [false, true]) for (const [label, opts = {}] of steps) {
  const { kept = false, held = both, handoff, takeover, unbound, after, nth = 1 } = opts;
  const name = `${takeover ? 'saved preview, ' : ''}${restart ? 'restart' : 'same process'} ${after ? 'after' : 'at'} ${label} call ${nth}`;
  test(name, async t => {
    const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
    const { id } = anchored, start = world.effects();
    if (handoff) {
      // The client has taken the proof and needs a fresh nonce before handing out the payment.
      world.on('service.approve', async run => {
        const original = Object.getOwnPropertyDescriptor(world.node, 'nonce');
        Object.defineProperty(world.node, 'nonce', { get() { throw new OperationError('rpc_unavailable', 'rpc_unavailable'); } });
        try { return await run(); } finally { Object.defineProperty(world.node, 'nonce', original); }
      });
      await world.pay(anchored);
      world.on('service.approve');
      assert.equal(world.readers.operation(id).status, 'approved');
    }
    if (takeover) {
      const restore = interrupt(world, 'wallet.runStep', { nth: 2 });
      await world.pay(anchored);
      restore();
    }
    const restore = interrupt(world, label, opts);
    const first = handoff || takeover ? await resume(world, id) : await world.pay(anchored);
    restore();
    const saved = await world.saved(id);
    assert.equal(first.code, null, first.message);
    assert.deepEqual([saved.entry.payment, saved.approval2?.closed ?? true, saved.held],
      [kept ? 'approved' : 'failed', !kept, held]);
    const claims = Number(label === 'guard.claimPreparedWrite');
    assert.deepEqual([world.count('guard.claimPreparedWrite'), world.effects().signatures - start.signatures,
      world.effects().broadcasts - start.broadcasts], [claims, 0, 0]);
    if (held === recorded) assert.equal(world.readers.operation(id).status, 'cancelled');

    let next = world;
    if (restart) {
      const startAt = world.clock.now();
      await world.close();
      next = await createPayWorld(t, { home: world.home, startAt, allowAnchorHold: true });
    }
    const before = next.effects(), result = await resume(next, id);
    assert.equal(result.code, null, result.message);
    const paid = kept && !restart;
    if (paid) assert.equal(result.value.status, 'settled_verified');
    else if (kept) assert.equal(result.value.outcome.class, 'unknown');
    // The handoff is saved, but no reservation is linked to it, so the saved records do not show whether it was paid.
    else if (unbound) assert.deepEqual([result.value.outcome.class, result.value.outcome.code, result.value.message], ['unknown', 'cancelled', HELD_HANDOFF_TEXT]);
    else assert.equal(result.value.outcome.code, 'order_recorded_never_paid');
    const end = await next.saved(id);
    assert.deepEqual(end.held, paid ? recorded : held);
    assert.equal(end.entry.payment, paid ? 'done' : saved.entry.payment);
    assert.equal(end.approval2?.binding, saved.approval2?.binding);
    const attempts = restart ? 0 : claims + Number(paid);
    assert.deepEqual([next.count('guard.claimPreparedWrite'), next.effects().signatures - before.signatures,
      next.effects().broadcasts - before.broadcasts], [attempts, Number(paid), Number(paid)]);
    assert.equal(world.pages.filter(page => page.kind === 'pay-approval').length, 1);
    assert.ok(world.pages.filter(page => page.kind === 'payment').length <= 1);
    assert.ok(world.count('service.approve') <= 1);
    assert.ok(next.history(id).filter(type => type === 'payment_handoff').length <= 1);
    if (restart) assert.deepEqual(next.effects(), before);
    const done = next.effects();
    await resume(next, id);
    assert.deepEqual(next.effects(), done);
    assert.deepEqual((await next.saved(id)).debits, end.debits);
    assert.equal(next.count('guard.claimPreparedWrite'), attempts);
  });
}
