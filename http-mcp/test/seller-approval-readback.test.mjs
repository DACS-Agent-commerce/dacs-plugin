import test from 'node:test';
import assert from 'node:assert/strict';
import { MINUTE, START, digest, sellerComposition } from './helpers/seller-composition-world.mjs';

// Observe the client's own last check, before the connector records a request.
function beforeWrite(world, change) {
  const { send } = world, checks = [];
  world.send = request => send({ ...request, beforeTransmit() {
    change();
    try {
      request.beforeTransmit();
      checks.push('current');
    } catch (error) {
      checks.push(error.code);
      throw error;
    }
  } });
  return checks;
}

test('begin checks a terminal purchase before writing and an expired session before reserving', async t => {
  const world = await sellerComposition(t);
  async function ready() {
    const order = await world.order(await world.buyer()), { wallet } = order.buyer;
    const { message } = await world.begin('agreementBeginRequest', { ...order.args, address: wallet.address });
    const buyerProofSignature = Buffer.from(wallet.signBytes(message)).toString('base64url');
    return { order, accept: () => world.begin('agreementBeginAccept', { ...order.args, buyerProofSignature }) };
  }
  const live = await ready(), closing = await ready(), late = await ready();
  world.forget();
  let close = false;
  const checks = beforeWrite(world, () => {
    if (close) world.save(closing.order, {}, { status: 'cancelled' });
  });
  await live.accept();
  assert.deepEqual(checks, ['current']);
  assert.equal(world.sends.length, 1);
  world.forget();
  close = true;
  await assert.rejects(closing.accept(), { code: 'approval_terminal' });
  assert.deepEqual(checks, ['current', 'approval_terminal']);
  assert.equal(world.row(closing.order).status, 'cancelled');
  assert.deepEqual(world.sends, []);

  const original = world.row(late.order);
  world.clock = original.state.protocol.sessionBegin.scope.expiresAt;
  await assert.rejects(late.accept(), { code: 'session_key_expired' });
  assert.equal(world.row(late.order).state.protocol.sellerRequests, undefined);
  assert.deepEqual(checks, ['current', 'approval_terminal']);
  assert.deepEqual(world.sends, []);
});

test('a changed signed delegation stops the request before its first byte', async t => {
  const world = await sellerComposition(t), buyer = await world.buyer();
  const first = await world.order(buyer), next = await world.order(buyer);
  for (const order of [first, next]) {
    const job = await world.agreed(order);
    job.committable = false;
  }
  const delegation = order => world.row(order).state.protocol.sessionDelegation;
  const other = delegation(first);
  assert.notDeepEqual(other, delegation(next));
  assert.equal(other.payload.buyer, delegation(next).payload.buyer);
  let replace = false;
  const checks = beforeWrite(world, () => {
    if (replace) world.save(next, { sessionDelegation: other });
  });
  world.forget();
  await world.facade.agreementSubmit(first.args);
  assert.deepEqual(checks, ['current']);
  assert.equal(world.sends.length, 1);
  world.forget();
  replace = true;
  await world.facade.agreementSubmit(next.args);
  assert.deepEqual(checks, ['current', 'approval_revision_changed']);
  assert.deepEqual(world.sends, []);
  assert.equal(world.row(next).status, 'agreement_pending');
});

const DEADLINE = START + 30 * MINUTE, COMMANDS = '/dacs/v1/sessions/commands';
const commandsOf = (world, order) => Object.values(world.row(order).state.protocol.sellerRequests).filter(({ path }) => path === COMMANDS);

/** An order whose next step sends its commit command to the seller. The chain shows no commitment, so only the seller's answer counts. */
async function readyToCommit(world, buyer) {
  const order = await world.order(buyer), job = await world.agreed(order);
  job.committable = false;
  world.forget();
  return order;
}

/**
 * Watches the client's full approval reads of one seller command: `seen` counts those just before its first byte and those once its
 * answer is here, a function in `faults` changes the answer of such a read, and `refused` lists what stopped a first byte.
 */
function watchReads(world) {
  const { send } = world, seen = { write: 0, return: 0 }, faults = {}, refused = [];
  let point = null;
  world.send = async (request) => {
    const answer = await send({ ...request, beforeTransmit() {
      point = 'write';
      try { request.beforeTransmit(); } catch (error) { refused.push(error); throw error; } finally { point = null; }
    } });
    point = 'return';
    return answer;
  };
  world.resolve = (found) => found && { ...found, approval: { ...found.approval, read(id) {
    const answer = found.approval.read(id);
    if (!point) return answer;
    seen[point] += 1;
    return faults[point] ? faults[point](answer) : answer;
  } } };
  return { seen, refused, faults, reset() { Object.assign(seen, { write: 0, return: 0 }); refused.length = 0; for (const name of Object.keys(faults)) delete faults[name]; point = null; world.forget(); } };
}

/** Submits a new order with `fault` on the read before its first byte, and asserts that `code` stopped it there with nothing sent. */
async function assertStopped(world, reads, buyer, fault, code, why) {
  const order = await readyToCommit(world, buyer);
  reads.reset();
  reads.faults.write = fault;
  await world.facade.agreementSubmit(order.args);
  assert.deepEqual([reads.refused.map((error) => error.code), reads.seen, world.sends], [[code], { write: 1, return: 0 }, []], why);
  assert.deepEqual([world.row(order).status, commandsOf(world, order).map(({ lastClass, answer }) => [lastClass, answer])], ['agreement_pending', [['not-sent', undefined]]], why);
  return reads.refused[0];
}
const changed = (fields) => (answer) => ({ ...answer, ...fields }), closed = (code) => () => ({ current: false, code });

test('approval read error withholds a delegated seller request before its first byte', async t => {
  const world = await sellerComposition(t), buyer = await world.buyer(), reads = watchReads(world);
  const failure = new Error('TEST-read-failed'), extra = { TEST: 'another member' };
  const thrown = await assertStopped(world, reads, buyer, () => { throw failure; }, 'approval_unreadable', 'a read that throws');
  assert.equal(thrown.cause, failure);
  const malformed = await assertStopped(world, reads, buyer, changed(extra), 'approval_unreadable', 'an answer with another member');
  assert.equal(malformed.cause.TEST, extra.TEST);
  for (const code of ['approval_missing', 'approval_withdrawn', 'approval_terminal', 'approval_unreadable']) await assertStopped(world, reads, buyer, closed(code), code, code);

  // Several faults in one read: the first of this order is the refusal.
  const pair = world.row(await readyToCommit(world, buyer)).state.protocol.sessionDelegation, late = (fault) => (answer) => { world.clock = DEADLINE; return fault(answer); };
  const scope = { buyer: world.seller.claim }, deadline = { ...scope, originalDeadline: DEADLINE + 1 }, revision = { ...deadline, signedDelegation: pair, rev: digest(pair) };
  for (const [fault, code] of [[late(closed('approval_withdrawn')), 'approval_withdrawn'], [late(changed(revision)), 'session_key_expired'], [changed(revision), 'approval_revision_changed'],
    [changed(deadline), 'approval_deadline_changed'], [changed(scope), 'approval_scope_changed']]) {
    await assertStopped(world, reads, buyer, fault, code, `first of several: ${code}`);
    world.clock = START;
  }
});

test('every seller command rechecks the current approval', async t => {
  const world = await sellerComposition(t), buyer = await world.buyer(), reads = watchReads(world);
  const live = await readyToCommit(world, buyer);
  reads.reset();
  await world.facade.agreementSubmit(live.args);
  assert.deepEqual([reads.seen, reads.refused, world.sends.length, commandsOf(world, live).map(({ answer }) => answer !== undefined)], [{ write: 1, return: 1 }, [], 1, [true]], 'one read before the first byte and one before the answer is saved');

  for (const [fields, code] of [[{ originalDeadline: DEADLINE + 1 }, 'approval_deadline_changed'], [{ currentDeadline: DEADLINE - 1 }, 'approval_deadline_changed'],
    [{ buyer: world.seller.claim }, 'approval_scope_changed'], [{ binding: { ...world.sessionOf(buyer).binding } }, 'approval_scope_changed'],
    [{ approvedAt: START, approvedAmountOs: '1' }, 'approval_scope_changed']]) {
    await assertStopped(world, reads, buyer, changed(fields), code, Object.keys(fields)[0]);
  }

  // The approval changes while the seller answers: the command was sent once, and its answer is not used.
  const answered = await readyToCommit(world, buyer);
  reads.reset();
  reads.faults.return = closed('approval_withdrawn');
  await world.facade.agreementSubmit(answered.args);
  assert.deepEqual([reads.seen, reads.refused, world.sends.length], [{ write: 1, return: 1 }, [], 1]);
  assert.deepEqual([world.row(answered).status, commandsOf(world, answered).map(({ lastClass, answer }) => [lastClass, answer])], ['agreement_pending', [['unknown', undefined]]], 'sent once and left without a result');
});

test('a seller command leaves until the approval deadline and none from then on', async t => {
  const world = await sellerComposition(t), buyer = await world.buyer(), reads = watchReads(world);
  // The clock moves as the request is about to leave, so every earlier check of this step was in time.
  const at = (clock) => (answer) => { world.clock = clock; return answer; };
  const inTime = await readyToCommit(world, buyer), { scope } = world.row(inTime).state.protocol.sessionBegin;
  assert.equal(scope.expiresAt, DEADLINE);
  reads.reset();
  reads.faults.write = at(DEADLINE - 1);
  await world.facade.agreementSubmit(inTime.args);
  assert.deepEqual([reads.refused, world.sends.length], [[], 1]);
  assert.deepEqual(world.row(inTime).state.protocol.sessionBegin.scope, scope, 'the saved session is not extended');
  for (const clock of [DEADLINE, DEADLINE + 1]) {
    world.clock = START;
    await assertStopped(world, reads, buyer, at(clock), 'session_key_expired', `at ${clock - DEADLINE} ms after the deadline`);
  }
});

test('a payment report whose approval reads back without a payment is refused inside the window', async t => {
  const world = await sellerComposition(t), order = await world.order(await world.buyer());
  await world.handedOff(order);
  const txHash = await world.pay(order, 'included');
  world.resolve = () => undefined;
  await world.facade.reportWalletResult({ ...order.args, txHash });
  const reads = watchReads(world);
  reads.reset();
  reads.faults.write = changed({ approvedAt: null, approvedAmountOs: null });
  await world.facade.protocolRecheck(order.args);
  assert.deepEqual([reads.refused.map(({ code }) => code), reads.seen, world.sends], [['approval_scope_changed'], { write: 1, return: 0 }, []]);
  reads.reset();
  await world.facade.protocolRecheck(order.args);
  assert.deepEqual([reads.refused, world.sends.map(({ parsed }) => parsed.body.route)], [[], ['/dacs/v1/payments']], 'the same report leaves once its approval reads back whole');
});

test('seller command refuses when approval stop or connection changes before transmit', async t => {
  const world = await sellerComposition(t), { send } = world;
  const withdraw = async (order) => assert.equal((await world.post(order, 'withdraw-approval')).status, 200);
  for (const [change, code] of [[() => { world.stop = true; }, 'writes_stopped'], [withdraw, 'approval_withdrawn'],
    [() => { world.local = { ...world.owner.currentLocal(), connectionId: 'TEST-other-connection' }; }, 'tp1_local_binding_changed']]) {
    const order = await readyToCommit(world, await world.buyer()), codes = [];
    // The last await before the first byte.
    world.send = async (request) => {
      await change(order);
      return send({ ...request, beforeTransmit() { try { request.beforeTransmit(); } catch (error) { codes.push(error.code); throw error; } } });
    };
    await world.facade.agreementSubmit(order.args).catch(() => null);
    assert.deepEqual([codes, world.sends, world.forbidden, world.row(order).status], [[code], [], [], 'agreement_pending'], code);
    Object.assign(world, { send, stop: false, local: null });
    if (change !== withdraw) continue;
    await world.reopen(order.buyer);
    await world.facade.agreementSubmit(order.args).catch(() => null);
    assert.deepEqual([world.sends, world.row(order).status], [[], 'agreement_pending'], 'the withdrawal also stands in a new session');
  }
});

test('a running command finishes for its own buyer after a change of the wallet session, and no new one starts in the old session', async t => {
  const world = await sellerComposition(t), { send } = world;
  for (const [change, code] of [['unlink', 'not_found'], ['reopen', null]]) for (const answered of [false, true]) {
    const buyer = await world.buyer(), next = await readyToCommit(world, buyer), order = await readyToCommit(world, buyer);
    const old = world.sessionOf(buyer).transportOptions, at = `${change}, ${answered ? 'while the seller answers' : 'just before the first byte'}`;
    world.send = async (request) => {
      if (!answered) await world[change](buyer);
      const answer = await send(request);
      if (answered) await world[change](buyer);
      return answer;
    };
    await world.facade.agreementSubmit(order.args);
    world.send = send;
    assert.deepEqual(world.sends.map(({ path, parsed }) => [path, parsed.scope.buyer, parsed.scope.jobId]), [[COMMANDS, buyer.wallet.claim, world.row(order).terms.protocol.jobId]], at);
    assert.deepEqual(commandsOf(world, order).map(({ lastClass, answer }) => [lastClass, answer !== undefined]), [['result', true]], `${at}: its answer is saved`);
    world.forget();
    assert.equal(old.delegatedCommandsFor(world.row(next)), undefined, `${at}: the old session selects nothing new`);
    if (code) await assert.rejects(world.facade.agreementSubmit(next.args), { code }, at);
    assert.deepEqual([world.sends, world.forbidden], [[], []], at);
  }
});
