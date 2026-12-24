// Tests that each Start stage continues at its own call without repeating earlier seller requests or signatures.
import assert from 'node:assert/strict';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { anchorPages, BOTH, coded, finished, NOTHING, ONE_CREATE, REFUSAL, sentOf } from '../helpers/start-checks.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { createStartWorld } from '../helpers/start-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { sellerSessionDelegationSigningBytes } = await import('@kynesyslabs/dacs/wire');
const { createPageApproval } = await import('../../src/page.mjs');
const { createStartResume } = await import('../../src/start-resume.mjs');

async function recordRenewal(world, id) {
  const op = world.readers.operation(id);
  const payload = { ...op.state.protocol.sessionDelegation.payload, sessionPublicKey: '3'.repeat(64) };
  const { currentLocal } = await world.rig.prepare();
  const message = (await sellerSessionDelegationSigningBytes(payload, world.binding, currentLocal())).toString('utf8');
  const expiresAt = Date.parse(op.expiresAt);
  const renewalPage = createPageApproval({ now: world.clock.now });
  try {
    const handle = await renewalPage.prepareReapproval({ purchaseId: id, operationId: id, payload, message, expiresAt, stopped: () => false });
    handle.activate();
    const res = await fetch(`${handle.url}/approve`, { method: 'POST', headers: { origin: new URL(handle.url).origin } });
    assert.equal(res.status, 200);
    assert.equal(await handle.decision, 'approved');
    const approvedSelection = handle.takeSelection();
    await world.journal.withLock(owner => world.guard.recordReapproval(owner, { purchaseId: id, operationId: id, payload, message, expiresAt, approvedSelection }));
  } finally {
    await renewalPage.close();
  }
}

test('each Start stage continues at its own call and repeats no earlier seller request or signature', async t => {
  const STAGES = [
    ['agreementBeginRequest', 'service.agreementBeginRequest', []],
    ['agreementBeginAccept', 'service.agreementBeginAccept', ['session-begin']],
    ['agreementIdentity', 'service.agreementIdentity', []],
    ['agreementDelegation', 'service.agreementDelegation', ['delegation']],
    ['agreementIdentityAccept', 'service.agreementIdentityAccept', ['identity-presentation']],
    ['agreementContextAccept', 'service.agreementContextAccept', ['identity-presentation']],
    ['agreementPlan', 'service.agreementPlan', ['identity-presentation']],
    ['agreementSubmit', 'service.agreementSubmit', ['agreement-signature', 'anchor-create']],
  ];
  for (const [stage, stopHook, expectedSlots] of STAGES) await t.test(stage, async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    let stopped = false, seenCalls = 0;
    world.on(stopHook, async run => {
      if (stopHook === 'service.agreementBeginRequest' && ++seenCalls === 1) return run();
      if (!stopped) { stopped = true; world.stop('pause'); throw coded('writes_stopped'); }
      return run();
    });
    const first = await finished(world, await world.buy());
    assert.equal(first.operation.status, 'agreement_pending');
    world.stop(null);
    world.on(stopHook, null);
    const id = first.id, checked = [];
    const parts = lastStartResumeParts();
    const observed = createStartResume({
      ...parts,
      startWork: input => parts.startWork({
        ...input,
        beforeUsedSlot: async slot => { checked.push(slot.kind); return input.beforeUsedSlot(slot); },
      }),
    });
    const res = await observed({ purchaseId: id, operationId: id, stage, approval: 1 });
    assert.deepEqual([res.status, sentOf(world.effects()), anchorPages(world).length], ['awaiting_approval', ONE_CREATE, 1]);
    for (const route of ['begin', 'bootstrap', 'identity']) {
      assert.equal(world.seller.requests.filter(r => r === route).length, 1, `${stage}: route ${route}`);
    }
    assert.deepEqual(checked, expectedSlots);
    // Four messages in all. Only the one that was signed for the stopped call itself, and never saved, is signed again, over the same bytes.
    const signed = world.argsOf('wallet.request').map(([{ params }]) => params[0]), isSignedAgain = ['agreementBeginAccept', 'agreementDelegation', 'agreementIdentityAccept', 'agreementSubmit'].includes(stage);
    assert.deepEqual([new Set(signed).size, signed.length], [4, isSignedAgain ? 5 : 4], `${stage}: signed messages`);
  });

  await t.test('unknown stage refuses invalid_state', async t => {
    await createStartWorld(t, { realReconciliation: true });
    const parts = lastStartResumeParts();
    assert.throws(() => parts.startWork({ purchaseId: 'pur_' + 'a'.repeat(16), operationId: 'pur_' + 'a'.repeat(16), approval: 1, stage: 'unknownStage' }), { code: 'invalid_state' });
  });
});

test('a renewed approval never ends the purchase on a fresh Agreement signature refusal and never enters agreementSubmit or anchorPermit', async t => {
  for (const [label, stage, stopHook] of [
    ['agreementContextAccept without Agreement signature', 'agreementContextAccept', 'service.agreementContextAccept'],
    ['agreementSubmit with saved unsigned plan', 'agreementSubmit', 'guard.expect'],
  ]) await t.test(label, async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    world.on(stopHook, (run, ...args) => {
      if (stopHook === 'guard.expect' && args[1]?.kind !== 'agreement-signature') return run();
      world.stop('pause');
      throw coded('writes_stopped');
    });
    const first = await finished(world, await world.buy());
    const id = first.id;
    assert.equal(first.operation.status, 'agreement_pending');
    if (stage === 'agreementSubmit') assert.ok(first.operation.state.protocol.planned && !first.operation.state.protocol.signatures?.agreement);
    world.stop(null);
    world.on(stopHook, null);
    await recordRenewal(world, id);

    const rs = createStartResume(lastStartResumeParts());
    const held = await rs({ purchaseId: id, operationId: id, stage, approval: 'R' });
    const saved = await world.saved(id);
    assert.deepEqual([held.status, saved.approval1.closed === true, saved.held, sentOf(world.effects())], ['agreement_pending', false, BOTH, NOTHING]);
    assert.deepEqual([world.count('service.cancel'), world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart'), world.count('service.agreementSubmit')], [0, 0, 0, 0]);
    if (stage === 'agreementSubmit') {
      const parts = lastStartResumeParts();
      const op = world.readers.operation(id);
      const direct = await parts.runStepFrame({ purchaseId: id, operationId: id, priceOs: BigInt(op.terms.price.amountOs), stages: ['anchor'], deadlineAt: Date.parse(op.expiresAt), approval: 'R',
        record: async () => ({ operation: world.readers.operation(id) }), work: parts.startWork({ purchaseId: id, operationId: id, approval: 'R', stage: 'agreementSubmit' }) });
      assert.equal(direct.isUnsent, false);
    }
  });

  await t.test('agreementSubmit under renewed approval with kept Agreement signature skips agreementSubmit and anchorPermit.withStep', async t => {
    const world = await createStartWorld(t, { realReconciliation: true, answer: page => page.kind === 'start' ? 'approve' : (page.handle.cancel(), 'leave') });
    const first = await finished(world, await world.buy());
    const id = first.id;
    assert.ok(first.operation.state.protocol.signatures?.agreement);
    await recordRenewal(world, id);

    const beforeSubmit = world.count('service.agreementSubmit'), beforeWithStep = world.count('anchorPermit.withStep'), beforePages = world.pages.length;
    const held = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementSubmit', approval: 'R' });
    const saved = await world.saved(id);
    assert.deepEqual([held.status, saved.approval1.closed === true, saved.held], ['agreement_pending', false, BOTH]);
    assert.deepEqual([world.count('service.agreementSubmit'), world.count('anchorPermit.withStep'), world.pages.length, sentOf(world.effects())], [beforeSubmit, beforeWithStep, beforePages, NOTHING]);
  });
});

test('a resumed step ends only after a declined or expired page or a signed seller refusal and holds in every other case', async t => {
  await t.test('holds when balance cannot be read (buyer_balance_unavailable) after an unanswered seller request', async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    world.on('service.agreementContextAccept', () => { throw coded('seller_timeout'); });
    const first = await finished(world, await world.buy());
    const id = first.id;
    assert.equal(first.operation.status, 'agreement_pending');
    world.on('service.agreementContextAccept', null);
    world.on('service.agreementPlan', async () => { throw new OperationError('buyer_balance_unavailable', 'balance read failed'); });

    const held = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementContextAccept', approval: 1 });
    const saved = await world.saved(id);
    assert.deepEqual([held.status, saved.approval1.closed === true, saved.held, sentOf(world.effects())], ['agreement_pending', false, BOTH, NOTHING]);
    assert.deepEqual([world.count('service.cancel'), world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart')], [0, 0, 0]);
  });

  await t.test('holds when the resumed stage does not fit (invalid_state before ask and inside ask)', async t => {
    for (const [label, stage, hook] of [
      ['before ask (missing identity-presentation slot for agreementPlan)', 'agreementPlan', null],
      ['inside ask (service throws invalid_state)', 'agreementBeginAccept', 'service.agreementBeginAccept'],
    ]) await t.test(label, async t => {
      const world = await createStartWorld(t, { realReconciliation: true });
      world.on('service.agreementBeginAccept', () => { throw coded('seller_timeout'); });
      const first = await finished(world, await world.buy());
      const id = first.id;
      assert.equal(first.operation.status, 'agreement_pending');
      world.on('service.agreementBeginAccept', hook ? async () => { throw new OperationError('invalid_state', 'invalid_state'); } : null);

      const held = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage, approval: 1 });
      const saved = await world.saved(id);
      assert.deepEqual([held.status, saved.approval1.closed === true, saved.held, sentOf(world.effects())], ['agreement_pending', false, BOTH, NOTHING]);
      assert.deepEqual([world.count('service.cancel'), world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart')], [0, 0, 0]);
    });
  });

  await t.test('ends on an expired anchor page or a signed seller refusal in a resumed step', async t => {
    await t.test('expired anchor page', async t => {
      const world = await createStartWorld(t, { realReconciliation: true, answer: (page, given) => page.kind === 'start' ? 'approve' : page.number === 1 ? (page.handle.cancel(), 'leave') : (given.advance(300_001), 'leave') });
      const first = await finished(world, await world.buy());
      const id = first.id;
      const ended = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementSubmit', approval: 1 });
      const saved = await world.saved(id);
      assert.deepEqual([ended.status, saved.approval1.closed, ended.diagnostics], ['cancelled', true, { ended: true, plan: 'retired', reservation: 'purchase_release_unproven' }]);
    });

    await t.test('signed seller refusal on resumed first request', async t => {
      const world = await createStartWorld(t, { realReconciliation: true });
      let seen = 0;
      world.on('service.agreementBeginRequest', run => {
        if (++seen === 1) return run();
        world.stop('pause');
        throw coded('writes_stopped');
      });
      const first = await finished(world, await world.buy());
      const id = first.id;
      world.stop(null);
      world.on('service.agreementBeginRequest', null);
      world.seller.refuse('begin', REFUSAL);
      const ended = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementBeginRequest', approval: 1 });
      const saved = await world.saved(id);
      assert.deepEqual([ended.status, saved.approval1.closed, saved.held, ended.diagnostics], ['cancelled', true, [], { ended: true, plan: 'none', reservation: 'released' }]);
    });

    for (const [route, stage] of [['bootstrap', 'agreementDelegation'], ['identity', 'agreementIdentityAccept']]) {
      await t.test(`signed seller refusal of ${stage} that the client has already saved`, async t => {
        const world = await createStartWorld(t, { realReconciliation: true });
        world.seller.refuse(route, REFUSAL);
        const first = await finished(world, await world.buy()), id = first.id;
        assert.deepEqual([first.operation.status, first.saved.held], ['agreement_pending', BOTH]);
        const asked = world.seller.requests.length;
        const ended = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage, approval: 1 });
        const saved = await world.saved(id);
        assert.deepEqual([ended.status, saved.approval1.closed, saved.held, ended.diagnostics], ['cancelled', true, [], { ended: true, plan: 'none', reservation: 'released' }]);
        assert.deepEqual([world.seller.requests.length, sentOf(world.effects())], [asked, NOTHING]);
      });

      await t.test(`new signed seller refusal of ${stage}`, async t => {
        const world = await createStartWorld(t, { realReconciliation: true });
        world.on(`service.${stage}`, () => { world.stop('pause'); throw coded('writes_stopped'); });
        const { id } = await finished(world, await world.buy());
        world.stop(null);
        world.on(`service.${stage}`, null);
        world.seller.refuse(route, REFUSAL);
        const ended = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage, approval: 1 });
        const saved = await world.saved(id);
        assert.deepEqual([ended.status, saved.approval1.closed, saved.held, ended.diagnostics], ['cancelled', true, [], { ended: true, plan: 'none', reservation: 'released' }]);
        assert.deepEqual(sentOf(world.effects()), NOTHING);
      });
    }

    await t.test('another error of a request whose earlier refusal is saved for a different request holds', async t => {
      const world = await createStartWorld(t, { realReconciliation: true });
      world.seller.refuse('bootstrap', REFUSAL);
      const { id } = await finished(world, await world.buy());
      world.on('service.agreementDelegation', async () => { throw new OperationError('seller_timeout', 'seller_timeout'); });
      const held = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementDelegation', approval: 1 });
      const saved = await world.saved(id);
      assert.deepEqual([held.status, saved.approval1.closed === true, saved.held, world.count('service.cancel')], ['agreement_pending', false, BOTH, 0]);
    });
  });
});

test('under a renewed approval an ending that the client saved is cleaned up, and any other error holds', async t => {
  for (const status of ['agreement_rejected', 'expired']) await t.test(status, async t => {
    const world = await createStartWorld(t, { realReconciliation: true });
    world.on('service.agreementContextAccept', () => { world.stop('pause'); throw coded('writes_stopped'); });
    const { id } = await finished(world, await world.buy());
    world.stop(null);
    world.on('service.agreementContextAccept', null);
    await recordRenewal(world, id);
    world.on('service.agreementPlan', async () => {
      world.ops.transition(id, 'agreement_pending', status, {});
      throw new OperationError('invalid_state', 'invalid_state');
    });
    const ended = await createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'agreementContextAccept', approval: 'R' });
    const saved = await world.saved(id);
    assert.deepEqual([ended.status, saved.approval1.closed, saved.held, ended.diagnostics], [status, true, [], { ended: true, plan: 'none', reservation: 'released' }]);
    assert.deepEqual([world.count('service.cancel'), world.count('lane.releaseUnsentStart'), sentOf(world.effects())], [0, 1, NOTHING]);
  });
});
