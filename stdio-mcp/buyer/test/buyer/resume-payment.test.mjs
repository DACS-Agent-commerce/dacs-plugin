// Continuing a purchase whose payment may be out: it is only read back, with the read that an opening and a repeat use, after a restart and in
// the process that sent it.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createOpenTemplate, openOf } from '../helpers/open-approvals.mjs';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, settle, START } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client'), { DACS_SELLER_HTTP_PATHS: { payments: PAYMENTS } } = await import('@kynesyslabs/dacs/wire');
const { createPayDriver } = await import('../../src/engine-pay.mjs');
const { createPaymentReads, endsWithPaymentRead } = await import('../../src/runtime.mjs');
const coded = code => new OperationError(code, code), cut = () => { throw new Error('cut'); };

let anchoredTemplate = null, openTemplate = null;
const getAnchored = t => anchoredTemplate ??= createAnchoredTemplate(t), getOpen = () => openTemplate ??= createOpenTemplate();
/** Where the payment step stopped, each with a claimed payment and without a saved result. */
const CUTS = {
  'claimed and not sent': world => { world.on('service.nativePaymentLane', cut); world.on('guard.withdrawPreparedWrite', cut); },
  'handed to the wallet': world => { world.on('service.nativePaymentLane', async run => { await run(); cut(); }); world.on('guard.withdrawPreparedWrite', cut); },
  'sent, the answer was lost': world => { world.on('service.reportWalletResult', cut); world.on('service.protocolRecheck', cut); },
};
/** Pay until the cut. The handlers of the cut are taken away again. */
async function payUntil(t, name, opts = {}) {
  const { world, anchored } = await openFromTemplate(t, opts.template ?? await getAnchored(t), { confirmOrderRead: opts.confirmOrderRead }), set = [];
  CUTS[name]({ on: (label, handler) => { set.push(label); world.on(label, handler); } });
  const { value } = await world.pay(anchored), { entry, slots } = await world.saved(anchored.id);
  assert.deepEqual([value.outcome.class, entry.payment, slots['2:payment'].writeState], ['unknown', 'issued', 'issued'], name);
  for (const label of set) world.on(label);
  return { world, id: anchored.id };
}
async function restart(t, world, opts) {
  await world.close();
  return createPayWorld(t, { home: world.home, startAt: START + 120_000, ...opts });
}
const resume = (world, id, driver = world.payDriver) => settle(driver.resume({ purchaseId: id }));
/** The driver as the process has it that created the purchase, or with other ports. */
const driverAs = (world, { isCreator = true, ...more } = {}) => createPayDriver({ ...world.payDriverPorts, ...more, resuming: { ...world.payDriverPorts.resuming, isCreator: () => isCreator } });
const money = async (world, id) => { const { reservations, debits, held, approval1, approval2, slots, entry, active } = await world.saved(id); return { reservations, debits, held, approval1, approval2, slots, entry, active, ledger: readFileSync(world.ledgerFile, 'utf8'), effects: world.effects() }; };
const NEVER = ['service.cancel', 'service.approve', 'service.prepareHandoff', 'service.issueApprovalChallenge', 'service.reportWalletResult', 'service.nativePaymentLane', 'guard.closeBinding', 'guard.beginStep',
  'guard.recordApproval2', 'guard.claimPreparedWrite', 'guard.withdrawPreparedWrite', 'lane.releaseUnsentStart', 'lane.bindReservedWrite', 'lane.registerStep', 'lane.rolloverIfDue', 'adapter.walletFor', 'page.prepare', 'wallet.request'];
const zero = (world, from = {}) => NEVER.filter(name => world.count(name) !== (from[name] ?? 0)), countsOf = world => Object.fromEntries(NEVER.map(name => [name, world.count(name)]));

/** The client's read of the payment has no answer. */
const unread = world => world.on('service.protocolRecheck', () => { throw coded('rpc_unavailable'); });
const readsOf = world => [world.count('reconciliation.recheckPayments'), world.count('service.protocolRecheck'), world.count('reconciliation.run')];

for (const name of Object.keys(CUTS)) for (const allowAnchorHold of [false, true]) {
  test(`after a restart a payment that was ${name} is only read, and stays as it is without an answer${allowAnchorHold ? ', also when no order record holds the wallet' : ''}`, async t => {
    const { world: first, id } = await payUntil(t, name), world = await restart(t, first, { allowAnchorHold }), before = await money(world, id);
    unread(world);
    assert.equal(world.reconciliation.heldStep(id), 'payment-readback-unavailable');
    for (const turn of [1, 2]) {
      const { code, value } = await resume(world, id);
      assert.deepEqual([code, value.outcome.class, value.next], [null, 'unknown', 'none'], turn);
      assert.deepEqual([readsOf(world), zero(world)], [[turn, turn, turn], []]);
      assert.deepEqual(await money(world, id), before);
    }
    assert.equal((await world.buy(undefined, { newPurchase: true })).code, 'purchase_wallet_blocked');
    assert.deepEqual(await money(world, id), before);
  });
}

test('neither a changed address list nor a missing, damaged or used-up daily limit stops the read of a payment that may be out', async t => {
  const { world: first, id } = await payUntil(t, 'sent, the answer was lost'), world = await restart(t, first), before = await money(world, id);
  const limitFile = join(world.home, 'state', 'limits.json'), kept = readFileSync(limitFile, 'utf8');
  unread(world);
  world.allowed.payee = '0x' + 'f'.repeat(64);
  const states = { 'another address': () => {}, 'used up': () => world.ledger.setUserLimit(1n), damaged: () => writeFileSync(limitFile, '{'), missing: () => rmSync(limitFile) };
  let runs = 0;
  for (const [name, change] of Object.entries(states)) {
    change();
    const { code, value } = await resume(world, id);
    assert.deepEqual([code, value.outcome.class, readsOf(world), zero(world)], [null, 'unknown', [++runs, runs, runs], []], name);
  }
  writeFileSync(limitFile, kept);
  assert.deepEqual(await money(world, id), before);
});

test('an answer of the read that proves nothing changes nothing', async t => {
  const { world: first, id } = await payUntil(t, 'sent, the answer was lost'), world = await restart(t, first), before = await money(world, id);
  unread(world);
  for (const answer of [async () => 'pending', async () => undefined, async () => null, async () => { throw coded('purchase_budget_reconciliation_required'); }]) {
    world.on('reconciliation.run', answer);
    const { code, value } = await resume(world, id);
    assert.deepEqual([code, value.outcome.class, zero(world)], [null, 'unknown', []]);
    assert.deepEqual(await money(world, id), before);
  }
});

test('a payment that can still land closes and frees nothing', async t => {
  const { world: first, id } = await payUntil(t, 'sent, the answer was lost');
  first.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run('superseded', id);
  let world = first;
  for (const [status, shown] of [['superseded', 'readback-only'], ['payment_failed', 'readback-only'], ['payment_uncertain', 'unknown'], ['broadcast_reported', 'unknown']]) {
    world.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, id);
    world = await restart(t, world, { allowAnchorHold: true });
    unread(world);
    if (status === 'superseded') {
      assert.equal((await world.saved(id)).entry.payment, 'issued');
      assert.ok(!world.history(id).includes('native_supersession_resolved'));
    }
    const before = await money(world, id), { code, value } = await resume(world, id);
    assert.deepEqual([code, value.outcome.class, value.status, readsOf(world), zero(world)], [null, shown, status, [1, ['superseded', 'payment_uncertain', 'broadcast_reported'].includes(status) ? 1 : 0, 1], []], status);
    assert.deepEqual(await money(world, id), before, status);
  }
});

test('a saved purchase, journal or history that cannot be read counts as a payment that may be out', async t => {
  for (const [name, change] of Object.entries({
    'the approvals': world => world.on('journal.approvalView', () => { throw coded('purchase_journal_invalid'); }),
    'the history': world => world.on('readers.history', () => { throw coded('history_unreadable'); }),
    'no history': world => world.on('readers.history', () => null),
    'the payment slot': world => world.on('journal.approvalView', run => { const view = structuredClone(run()); for (const slots of Object.values(view.useIntents)) slots['2:payment'] = {}; return view; }),
    'a handoff without its event': world => world.on('readers.operation', run => ({ ...run(), status: 'payment_handoff' })),
  })) {
    const { world, anchored: { id } } = await openFromTemplate(t, await getAnchored(t)), before = await money(world, id);
    // The read comes before the address list, so only a purchase that counts as unpaid is refused for its address.
    world.allowed.payee = '0x' + 'f'.repeat(64);
    change(world);
    const { code, value } = await resume(world, id, driverAs(world));
    assert.deepEqual([code, value?.outcome.class, world.count('reconciliation.recheckPayments'), zero(world)], [null, 'unknown', 1, []], name);
    for (const label of ['journal.approvalView', 'readers.history', 'readers.operation']) world.on(label);
    assert.deepEqual(await money(world, id), before, name);
  }
});

for (const [name, isRestarted, isCreator] of [['the process that sent the payment', false, true], ['another driver of that process', false, false], ['a later process', true, false]]) {
  test(`${name} reads a sent payment once, asks the seller at most once, settles it and closes everything, also for an address that left the list`, async t => {
    const { world: sender, id } = await payUntil(t, 'sent, the answer was lost', { template: await getOpen(), confirmOrderRead: true }), world = isRestarted ? await restart(t, sender, { allowAnchorHold: true, confirmOrderRead: true }) : sender;
    const from = countsOf(world), sent = world.effects(), reads = readsOf(world), asked = [], { gates } = world.payDriverPorts;
    world.seller.before(PAYMENTS, () => { asked.push(PAYMENTS); });
    world.allowed.payee = '0x' + 'f'.repeat(64);
    const gateCalls = [], driver = driverAs(world, { isCreator, gates: { ...gates, payee: operation => { gateCalls.push('payee'); return gates.payee(operation); }, freeFor: (...args) => { gateCalls.push('freeFor'); return gates.freeFor(...args); } } });
    assert.deepEqual(openOf(await recordsOf(world, id)), ['1', '2', 'R']);
    const { code, value } = await resume(world, id, driver), after = await world.saved(id);
    // The seller's connection drops, so its part stays unknown and is no refusal.
    assert.deepEqual([code, value.status, value.outcome.class, after.entry.payment, after.held, openOf(await recordsOf(world, id))], [null, 'settled_verified', 'unknown', 'done', [], []]);
    for (const row of after.debits) {
      assert.equal(row.settlements.length, 1);
      assert.deepEqual(row.remaining, row.parts);
    }
    assert.deepEqual([readsOf(world).map((count, at) => count - reads[at]), asked.length <= 1, gateCalls, zero(world, from)], [[1, 1, 1], true, [], []]);
    assert.deepEqual({ ...world.effects(), sellerRequests: 0 }, { ...sent, sellerRequests: 0 });
    const settled = await money(world, id), requests = asked.length;
    assert.deepEqual([(await resume(world, id, driver)).value, readsOf(world).map((count, at) => count - reads[at]), asked.length], [value, [1, 1, 1], requests]);
    assert.deepEqual(await money(world, id), settled);
  });
}

test('continuing a paid purchase resumes a local stop immediately and waits between delivery requests', async t => {
  const { world, id } = await payUntil(t, 'sent, the answer was lost'), from = countsOf(world), rechecks = () => world.events.filter(({ name }) => name === 'service.protocolRecheck').map(({ args: [request] }) => request.resumeSuspensionId);
  await resume(world, id);
  const settled = await money(world, id), reads = readsOf(world), asked = rechecks().length;
  assert.deepEqual([(await resume(world, id)).value.outcome.class, readsOf(world)], ['unknown', reads]);
  // What the client saves when a stop ends its work after it proved the payment.
  world.ops.record(id, 'seller_suspended', { cause: 'writes_stopped', path: null });
  world.db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.sellerSuspension', json(?)) WHERE id = ?").run(JSON.stringify({ id: 'TEST-stop', cause: 'writes_stopped', path: null, at: new Date(START).toISOString() }), id);
  // The seller drops both connections, so the second call asks again. The client has its own mark only before the first.
  for (const turn of [1, 2]) {
    if (turn === 2) {
      const afterFirst = readsOf(world);
      await resume(world, id);
      assert.deepEqual(readsOf(world), afterFirst);
      world.advance(15_000);
    }
    const { code, value } = await resume(world, id);
    assert.deepEqual([code, value.status, value.outcome.class, value.outcome.code], [null, 'settled_verified', 'suspended', 'writes_stopped'], turn);
    assert.deepEqual([readsOf(world).map((count, at) => count - reads[at]), zero(world, from)], [[turn, turn, turn], []], turn);
  }
  assert.deepEqual(rechecks().slice(asked), ['TEST-stop', undefined]);
  assert.deepEqual({ ...await money(world, id), effects: { ...world.effects(), sellerRequests: 0 } }, { ...settled, effects: { ...settled.effects, sellerRequests: 0 } });
});

test('a call that has just opened the purchase part leaves out the read for a delivery that a stop held back, and reads a payment without a result', async t => {
  const { world, id } = await payUntil(t, 'sent, the answer was lost'), opened = () => settle(world.payDriver.resume({ purchaseId: id }, { isJustOpened: true }));
  unread(world);
  const reads = readsOf(world), { value: open } = await opened();
  assert.deepEqual([open.status, readsOf(world).map((count, at) => count - reads[at])], ['payment_handoff', [1, 1, 1]]);
  world.on('service.protocolRecheck');
  await resume(world, id);
  world.ops.record(id, 'seller_suspended', { cause: 'writes_stopped', path: null });
  world.db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.sellerSuspension', json(?)) WHERE id = ?").run(JSON.stringify({ id: 'TEST-stop', cause: 'writes_stopped', path: null, at: new Date(START).toISOString() }), id);
  const settled = await money(world, id), from = readsOf(world), { code, value } = await opened();
  assert.deepEqual([code, value.status, value.outcome.class, value.outcome.code, readsOf(world)], [null, 'settled_verified', 'suspended', 'writes_stopped', from]);
  assert.deepEqual(await money(world, id), settled);
  await resume(world, id);
  assert.deepEqual(readsOf(world).map((count, at) => count - from[at]), [1, 1, 1]);
});

test('the read is the same whatever else would refuse a step of the purchase, and after a stop nothing more is read, asked or closed', async t => {
  const { world, id } = await payUntil(t, 'sent, the answer was lost'), before = await money(world, id), from = countsOf(world);
  const changed = more => world.on('readers.operation', run => more(structuredClone(run())));
  const rows = {
    'the gate holds': [() => world.on('reconciliation.requireReconciled', () => { throw coded('purchase_reconciliation_incomplete'); }), [1, 1, 1]],
    'the seller has suspended the purchase': [() => changed(operation => { operation.state.protocol.sellerSuspension = { id: 'TEST', cause: 'seller_stopped' }; return operation; }), [1, 1, 1]],
    'the permission of the seller session is over': [() => changed(operation => { operation.state.protocol.sessionDelegation.payload.expiresAt = START; return operation; }), [1, 1, 1]],
    'the time of the purchase is over': [() => changed(operation => { operation.expiresAt = new Date(START).toISOString(); return operation; }), [1, 1, 1]],
    'the program is stopped before the read': [() => world.on('reconciliation.recheckPayments', run => { world.stop('closing'); return run(); }), [1, 0, 0]],
    'the program is stopped during the read': [() => world.on('service.protocolRecheck', () => { world.stop('closing'); throw coded('writes_stopped'); }), [1, 1, 0]],
  };
  for (const [name, [prepare, reads]] of Object.entries(rows)) {
    unread(world);
    prepare();
    const start = readsOf(world), { code, value } = await resume(world, id);
    assert.deepEqual([code, value.outcome.class, readsOf(world).map((count, at) => count - start[at]), zero(world, from)], [null, name.includes('suspended') ? 'suspended' : 'unknown', reads, []], name);
    for (const label of ['reconciliation.requireReconciled', 'reconciliation.recheckPayments', 'readers.operation']) world.on(label);
    world.stop(null);
    assert.deepEqual(await money(world, id), before, name);
  }
});

test('a repeat of the order reads a sent payment back once, and after a stop that appears meanwhile nothing more is read, asked or closed', async t => {
  const { world, id } = await payUntil(t, 'sent, the answer was lost'), before = await money(world, id), from = countsOf(world);
  const rows = {
    'no stop': [() => {}, [1, 1, 1]],
    'a stop before the read': [() => world.on('reconciliation.recheckPayments', run => { world.stop('closing'); return run(); }), [1, 0, 0]],
    'a stop during the read': [() => world.on('service.protocolRecheck', () => { world.stop('closing'); throw coded('writes_stopped'); }), [1, 1, 0]],
  };
  for (const [name, [prepare, reads]] of Object.entries(rows)) {
    unread(world);
    prepare();
    const start = readsOf(world), { code, value } = await world.buy();
    // The client starts nothing during a stop, so then the answer is that stop.
    assert.deepEqual([code, value?.purchaseId, readsOf(world).map((count, at) => count - start[at]), zero(world, from)], [...(name === 'no stop' ? [null, id] : ['writes_stopped', undefined]), reads, []], name);
    world.on('reconciliation.recheckPayments');
    world.stop(null);
    assert.deepEqual(await money(world, id), before, name);
  }
});

test('one time limit holds for the whole read, a close ends it at its connection, and neither frees anything', async t => {
  const { world: first, id } = await payUntil(t, 'sent, the answer was lost'), closing = new AbortController(), limits = [];
  const real = createPaymentReads(closing.signal, 300), paymentReads = { startRound(owner) { limits.push('round'); real.startRound(owner); }, read: (work, owner) => real.read(work, owner) };
  const world = await restart(t, first, { allowAnchorHold: true, paymentReads }), before = await money(world, id);
  assert.deepEqual(limits.splice(0), ['round'], 'opening has its own lock');
  // A connection that never answers. Only the signal of the read ends it.
  let ended = 0;
  const silent = endsWithPaymentRead((_input, { signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => { ended++; reject(signal.reason); }, { once: true }); }));
  world.on('service.protocolRecheck', () => silent('https://node.example.invalid', {}));
  const began = performance.now(), late = await resume(world, id);
  assert.ok(performance.now() - began < 10_000);
  assert.deepEqual([late.code, late.value.outcome.class, ended, limits, zero(world)], [null, 'unknown', 1, ['round'], []]);
  assert.deepEqual(await money(world, id), before);
  world.on('service.protocolRecheck', () => { const waiting = silent('https://node.example.invalid', {}); closing.abort(new Error('closed')); return waiting; });
  const closed = await resume(world, id);
  assert.deepEqual([closed.code, closed.value.outcome.class, ended, limits, zero(world)], [null, 'unknown', 2, ['round', 'round'], []]);
  assert.deepEqual(await money(world, id), before);
});

test('while this process still pays, the saved purchase is shown at once and nothing is read', async t => {
  const { world, id } = await payUntil(t, 'sent, the answer was lost'), { resuming } = world.payDriverPorts, reads = readsOf(world);
  await resuming.whilePaying(id, async () => {
    const { code, value } = await resume(world, id);
    assert.deepEqual([code, value.outcome.class, readsOf(world)], [null, 'unknown', reads]);
  });
});

test('only the process that created a purchase counts as its creator, also when another one repeats its order', async t => {
  const world = await createPayWorld(t, { answer: () => 'leave', startAt: START });
  const asking = world.buy(), deadline = Date.now() + 10_000;
  while (!world.newest() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  const { id } = world.newest(), creatorOf = each => each.payDriverPorts.resuming.isCreator;
  world.advance(3_600_000);
  await asking;
  assert.deepEqual([creatorOf(world)(id), creatorOf(world)(`${id.slice(0, -4)}0000`)], [true, false]);
  await resume(world, id);
  const next = await restart(t, world);
  assert.equal((await next.buy()).value.purchaseId, id);
  await resume(next, id);
  assert.equal(creatorOf(next)(id), false);
});

test('approvals close only once the payment is verified and settled', async t => {
  const ALL = ['1', '2', 'R'], fail = () => { throw coded('purchase_journal_conflict'); };
  for (const [name, { stops, answer, status, payment }] of Object.entries({
    'the client has no answer': { stops: 'service.protocolRecheck', answer: fail, status: 'payment_handoff', payment: 'issued' },
    'the wallet has no answer': { stops: 'reconciliation.run', answer: async () => 'pending', status: 'settled_verified', payment: 'issued' },
    'a close is not saved': { stops: 'readJournal.updateApprovals', answer: fail, status: 'settled_verified', payment: 'done' },
  })) {
    const { world, id } = await payUntil(t, 'sent, the answer was lost', { template: await getOpen() });
    const stateOf = async () => [world.readers.operation(id).status, (await world.saved(id)).entry.payment, openOf(await recordsOf(world, id))];
    world.on(stops, answer);
    assert.equal((await resume(world, id)).code, null, name);
    assert.deepEqual(await stateOf(), [status, payment, ALL], name);
    world.on(stops);
    assert.equal((await resume(world, id)).code, null, name);
    assert.deepEqual(await stateOf(), ['settled_verified', 'done', []], `${name}: the next one finishes it`);
    // This node still refuses the order read. The payment and the closed approvals cannot settle the order by themselves.
    const { held, debits } = await world.saved(id), order = debits.find(row => row.stage === 'anchor');
    assert.deepEqual([held, order.released, order.settlements, order.remaining], [['anchor'], false, [], order.parts], name);
  }
});

async function recordsOf(world, id) {
  return world.journal.withLock(owner => {
    const records = world.journal.approvalView(owner).approvals[id] ?? world.journal.archivedApproval(owner, id)?.approvals;
    assert.deepEqual(Object.keys(records).sort(), ['1', '2', 'R']);
    return structuredClone(records);
  });
}
