import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate } from '../helpers/pay-world.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
let template;
const open = async t => openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
const record = (world, id) => world.ops.record(id, 'commitment_recheck_refused', { stage: 'pre-approval', reason: 'agreement_unverified' });

async function held(world, id, cancels = 0) {
  const { signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([signatures, confirms, broadcasts, world.count('service.cancel')], [0, 0, 0, cancels]);
  assert.deepEqual((await world.saved(id)).held, ['anchor', 'payment']);
}

test('the client result alone keeps the payment open when the saved check is unavailable', async t => {
  const { world, anchored } = await open(t);
  world.on('service.issueApprovalChallenge', () => { throw new OperationError('agreement_unverified', 'unconfirmed'); });
  const result = await world.pay(anchored);
  assert.equal(result.value?.outcome.code, 'agreement_unverified');
  assert.equal(world.readers.operation(anchored.id).status, 'awaiting_approval');
  await held(world, anchored.id);
});

test('the second locked read sees a recheck saved during resume', async t => {
  const { world, anchored: { id } } = await open(t);
  world.on('readers.history', run => {
    const earlier = run();
    world.on('readers.history');
    record(world, id);
    return earlier;
  });
  const view = await world.buyer.resume({ purchaseId: id });
  assert.equal(view.outcome.code, 'agreement_unverified');
  await held(world, id);
});

async function paymentProcess(t, world, id) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(new URL('../helpers/held-payment-child.mjs', import.meta.url), [world.home, id, String(world.clock.now())],
    { env, signal: t.signal, timeout: 80_000 });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  t.after(async () => { child.kill(); await closed; });
  const answer = () => new Promise((resolve, reject) => {
    const ended = () => finish(new Error('payment process closed'));
    function finish(error, message) {
      t.signal.removeEventListener('abort', ended);
      child.off('message', receive).off('error', finish).off('exit', ended);
      if (error) reject(error);
      else resolve(message);
    }
    function receive(message) { if (message?.kind !== 'dacs-test-activation') finish(null, message); }
    child.on('message', receive).once('error', finish).once('exit', ended);
    t.signal.addEventListener('abort', ended, { once: true });
    if (!child.connected || t.signal.aborted) ended();
  });
  assert.equal(await answer(), 'ready');
  return {
    ask(action) { const result = answer(); child.send(action); return result; },
    async interrupt() { child.send('interrupt'); return closed; },
  };
}

const stillHeld = ['unavailable close', 'unconfirmed close', 'open proof on readback', 'stop during close'];
for (const interruption of ['stop', 'process exit', 'busy lock', 'one failed close', ...stillHeld]) {
  test(`an elapsed approved order checks the second approval after restart (${interruption})`, { timeout: 90_000 }, async t => {
    const { world, anchored } = await open(t), { id, deadlineAt } = anchored;
    const before = await world.saved(id);
    const unavailable = () => { throw new Error('approval close unavailable'); };
    if (interruption === 'process exit') {
      const other = await paymentProcess(t, world, id);
      assert.equal((await other.interrupt()).signal, 'SIGKILL');
    } else {
      const other = interruption === 'busy lock' && await paymentProcess(t, world, id);
      const agreement = doubles.agreements.get(anchored.operation.terms.protocol.jobId);
      let locked, lockError;
      world.on('service.approve', async run => {
        const { hash } = agreement;
        agreement.hash = 'e'.repeat(64);
        try { return await run(); } finally {
          agreement.hash = hash;
          if (interruption === 'stop') world.stop('kill');
          else if (other) world.on('journal.withLock', async take => {
            locked = await other.ask('lock');
            try { return await take(); } catch (error) { lockError = error.code; throw error; }
            finally { await other.ask('release'); }
          });
          else world.on('guard.closeBinding', unavailable);
        }
      });
      const result = await world.pay(anchored);
      if (interruption === 'stop') assert.equal(result.value?.outcome.code, 'writes_stopped');
      if (other) assert.deepEqual([locked, lockError], ['locked', 'journal_locked']);
      assert.equal(world.count('guard.closeBinding'), other || interruption === 'stop' ? 0 : 1);
    }
    await held(world, id);
    await world.close();
    const restarted = await createPayWorld(t, { home: world.home, startAt: deadlineAt + 1, allowAnchorHold: true });
    const saved = await restarted.saved(id);
    assert.deepEqual([saved.approval2.closed, saved.slots['2:approval-proof'].closed, saved.slots['2:payment']], [false, false, undefined]);
    assert.equal(restarted.readers.operation(id).status, 'approved');
    assert.ok(restarted.history(id).includes('commitment_recheck_refused'));
    if (stillHeld.includes(interruption)) {
      restarted.on('guard.closeBinding', async run => {
        if (interruption === 'unavailable close') return unavailable();
        if (interruption === 'unconfirmed close') return { revision: saved.revision };
        const result = await run();
        if (interruption === 'stop during close') restarted.stop('kill');
        else restarted.on('journal.approvalView', read => {
          const current = read();
          return { ...current, useIntents: { ...current.useIntents, [id]: saved.slots } };
        });
        return result;
      });
      const next = await restarted.buy('second-report', { newPurchase: true });
      if (interruption === 'stop during close') assert.equal(next.code, 'writes_stopped');
      else assert.equal(next.details?.operationId, id);
      assert.equal(restarted.count('guard.closeBinding'), 1);
      assert.equal(restarted.readers.operation(id).status, 'approved');
      assert.equal((await restarted.saved(id)).approval2.closed, ['open proof on readback', 'stop during close'].includes(interruption));
      await held(restarted, id);
    } else {
      const next = await restarted.startAnchored('second-report', { newPurchase: true });
      assert.equal(next.startRes.code, null, next.startRes.error?.stack);
      assert.notEqual(next.id, id);
      const after = await restarted.saved(id);
      assert.deepEqual([after.approval2.closed, after.slots['2:approval-proof'].closed, after.entry.payment], [true, true, 'approved']);
      assert.equal((await restarted.buyer.resume({ purchaseId: id })).status, 'order_recorded_never_paid');
      assert.equal(restarted.history(id).filter(type => type === 'cancelled').length, 1);
      assert.equal(restarted.count('service.cancel'), 1);
      const { signatures, confirms, broadcasts } = restarted.effects();
      assert.deepEqual([signatures, confirms, broadcasts], [1, 1, 1]);
    }
    assert.deepEqual((await restarted.saved(id)).debits, before.debits);
  });
}

for (const change of ['status', 'expiry']) test(`the approval proof checks the latest purchase ${change}`, async t => {
  const { world, anchored } = await open(t);
  let checked = false;
  world.on('guard.expect', async (run, owner, { kind }) => {
    const result = await run();
    if (kind === 'approval-proof') world.on('readers.operation', read => {
      world.on('readers.operation');
      checked = true;
      const operation = read();
      return change === 'status' ? { ...operation, status: 'cancelled' } : { ...operation, expiresAt: new Date(world.clock.now()).toISOString() };
    });
    return result;
  });
  await world.pay(anchored);
  assert.equal(checked, true);
  assert.equal(world.count('wallet.request'), 0);
  assert.equal(world.count('service.approve'), 0);
  const { signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([signatures, confirms, broadcasts], [0, 0, 0]);
});

for (const reason of ['ended', 'elapsed', 'been superseded']) test(`the final wallet request checks the saved purchase when it has ${reason}`, async t => {
  const { world, anchored } = await open(t), { id } = anchored;
  const superseded = reason === 'been superseded';
  let checked = false, withdrawal;
  world.on('guard.withdrawPreparedWrite', async (run, owner) => {
    const result = await run(), { entries, active } = await world.journal.read();
    const slot = world.journal.approvalView(owner).useIntents[id]['2:payment'];
    const debits = world.ledger.keyedAll().filter(row => row.purchaseId === id && !row.released);
    withdrawal = [entries[id].payment, slot.writeState, active, debits.length, world.count('service.cancel')];
    return result;
  });
  world.on('guard.finalCheck', (run, { phase, ahead }) => {
    const result = run();
    if (phase === 'sign' && ahead) {
      world.on('readers.operation', read => {
        world.on('readers.operation');
        checked = true;
        if (superseded) {
          world.ops.transition(id, 'payment_handoff', 'superseded', { data: { reason: 'test' } });
          return read();
        }
        const operation = read();
        return reason === 'ended' ? { ...operation, status: 'cancelled' } : { ...operation, expiresAt: new Date(world.clock.now()).toISOString() };
      });
    }
    return result;
  });
  await world.pay(anchored);
  assert.equal(world.count('wallet.request'), 1);
  assert.equal(checked, true);
  // The guard takes the claim back only while the purchase is still handed out. A superseded one keeps it.
  assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
  assert.deepEqual(withdrawal, superseded ? undefined : ['approved', 'approved', null, 2, 0]);
  const { signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([signatures, confirms, broadcasts], [0, 0, 0]);
  const saved = await world.saved(id);
  assert.equal(world.readers.operation(id).state.protocol.nativePaymentLaneIssued, true);
  assert.deepEqual([saved.slots['2:payment'].writeState, saved.active, saved.entry.payment], superseded ? ['issued', id, 'issued'] : ['approved', null, 'failed']);
  assert.equal(world.readers.operation(id).status, superseded ? 'superseded' : 'cancelled');
  assert.equal(world.count('service.cancel'), superseded ? 0 : 1);
  assert.deepEqual(saved.held, superseded ? ['anchor', 'payment'] : ['anchor']);
  const next = await world.startAnchored('second-report', { newPurchase: true });
  if (superseded) {
    assert.deepEqual([next.startRes.code, next.id], ['purchase_wallet_blocked', id]);
    const after = world.effects();
    assert.deepEqual([after.signatures, after.confirms, after.broadcasts], [0, 0, 0]);
    assert.deepEqual((await world.saved(id)).debits, saved.debits);
  } else {
    assert.deepEqual(world.history(id).slice(-2), ['payment_close_checked', 'cancelled']);
    assert.equal(next.startRes.code, null, next.startRes.error?.stack);
    assert.notEqual(next.id, id);
    // Only the unsigned payment is freed. The recorded order stays charged in full.
    const { held, debits } = await world.saved(id), order = debits.find(row => row.stage === 'anchor');
    assert.equal(held.includes('payment'), false);
    assert.deepEqual(order.remaining, order.parts);
    assert.equal(world.count('service.cancel'), 1);
  }
});

test('the purchase ending and a payment in a second process share the same lock', { timeout: 90_000 }, async t => {
  const { world, anchored: { id, deadlineAt } } = await open(t);
  const other = await paymentProcess(t, world, id);
  const attempt = () => other.ask('pay');
  record(world, id);
  world.advance(deadlineAt - world.clock.now() + 1);
  let during;
  world.on('service.cancel', async run => { during = await attempt(); return run(); });
  const result = await world.buy();
  const silent = { signatures: 0, confirms: 0, broadcasts: 0, cancels: 0 };
  assert.deepEqual(during, { code: 'journal_locked', status: 'awaiting_approval', ...silent });
  assert.equal(result.value?.status, 'order_recorded_never_paid');
  const { code, ...after } = await attempt();
  assert.deepEqual(after, { status: 'expired', ...silent }, code);
  await held(world, id, 1);
});
