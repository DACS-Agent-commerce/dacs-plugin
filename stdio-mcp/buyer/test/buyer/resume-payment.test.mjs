// Continuing a purchase whose payment may be out: it is only read back, after a restart and in the process that sent it.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createOpenTemplate, openOf } from '../helpers/open-approvals.mjs';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, settle, START } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { createPayDriver } = await import('../../src/engine-pay.mjs');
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
  const { world, anchored } = await openFromTemplate(t, opts.template ?? await getAnchored(t)), set = [];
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

for (const name of Object.keys(CUTS)) for (const allowAnchorHold of [false, true]) {
  test(`after a restart a payment that was ${name} is only read back${allowAnchorHold ? ', also when no order record holds the wallet' : ''}`, async t => {
    const { world: first, id } = await payUntil(t, name), world = await restart(t, first, { allowAnchorHold }), before = await money(world, id);
    assert.equal(world.reconciliation.heldStep(id), 'payment-readback-unavailable');
    for (const turn of [1, 2]) {
      const { code, value } = await resume(world, id);
      assert.deepEqual([code, value.outcome.class, value.next], [null, 'unknown', 'none'], turn);
      assert.deepEqual([world.count('reconciliation.run'), world.count('service.protocolRecheck'), zero(world)], [turn, 0, []]);
      assert.deepEqual(await money(world, id), before);
    }
    assert.equal((await world.buy(undefined, { newPurchase: true })).code, 'purchase_wallet_blocked');
    assert.deepEqual(await money(world, id), before);
  });
}

test('neither a changed address list nor a missing, damaged or used-up daily limit stops the read of a payment that may be out', async t => {
  const { world: first, id } = await payUntil(t, 'sent, the answer was lost'), world = await restart(t, first), before = await money(world, id);
  const limitFile = join(world.home, 'state', 'limits.json'), kept = readFileSync(limitFile, 'utf8');
  world.allowed.payee = '0x' + 'f'.repeat(64);
  const states = { 'another address': () => {}, 'used up': () => world.ledger.setUserLimit(1n), damaged: () => writeFileSync(limitFile, '{'), missing: () => rmSync(limitFile) };
  let runs = 0;
  for (const [name, change] of Object.entries(states)) {
    change();
    const { code, value } = await resume(world, id);
    assert.deepEqual([code, value.outcome.class, world.count('reconciliation.run'), zero(world)], [null, 'unknown', ++runs, []], name);
  }
  writeFileSync(limitFile, kept);
  assert.deepEqual(await money(world, id), before);
});

test('an answer of the read that proves nothing changes nothing', async t => {
  const { world: first, id } = await payUntil(t, 'sent, the answer was lost'), world = await restart(t, first), before = await money(world, id);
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
    const before = await money(world, id), { code, value } = await resume(world, id);
    assert.deepEqual([code, value.outcome.class, value.status, world.count('reconciliation.run'), world.count('service.protocolRecheck'), zero(world)], [null, shown, status, 1, 0, []], status);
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
    assert.deepEqual([code, value?.outcome.class, world.count('reconciliation.run'), zero(world)], [null, 'unknown', 1, []], name);
    for (const label of ['journal.approvalView', 'readers.history', 'readers.operation']) world.on(label);
    assert.deepEqual(await money(world, id), before, name);
  }
});

test('the process that sent the payment asks once more for its result and then settles and closes everything', async t => {
  const { world, id } = await payUntil(t, 'sent, the answer was lost', { template: await getOpen() }), from = countsOf(world), sent = world.effects(), runs = world.count('reconciliation.run');
  const driver = driverAs(world);
  assert.deepEqual(openOf(await recordsOf(world, id)), ['1', '2', 'R']);
  const first = world.count('service.protocolRecheck'), { code, value } = await resume(world, id, driver), after = await world.saved(id);
  assert.deepEqual([code, value.status, after.entry.payment, after.held, openOf(await recordsOf(world, id))], [null, 'settled_verified', 'done', ['anchor'], []]);
  assert.deepEqual([world.count('service.protocolRecheck') - first, world.count('reconciliation.run') - runs, zero(world, from)], [1, 2, ['guard.closeBinding']]);
  assert.deepEqual({ ...world.effects(), sellerRequests: 0 }, { ...sent, sellerRequests: 0 });
  const settled = await money(world, id);
  assert.deepEqual([(await resume(world, id, driver)).value, world.count('service.protocolRecheck') - first, world.count('reconciliation.run') - runs], [value, 1, 2]);
  assert.deepEqual(await money(world, id), settled);
});

test('the result is asked for once more only in that process, with every live check passed', async t => {
  const { world, id } = await payUntil(t, 'sent, the answer was lost'), before = await money(world, id), from = countsOf(world), asked = world.count('service.protocolRecheck');
  const gates = world.payDriverPorts.gates, changed = more => world.on('readers.operation', run => more(structuredClone(run())));
  const rows = {
    'another process created it': { ports: { isCreator: false } },
    'the gate holds': { prepare: () => world.on('reconciliation.requireReconciled', () => { throw coded('purchase_reconciliation_incomplete'); }) },
    'the address is not on the list any more': { ports: { gates: { ...gates, payee() { throw coded('purchase_payee_not_allowed'); } } } },
    'the seller has suspended the purchase': { prepare: () => changed(operation => { operation.state.protocol.sellerSuspension = { cause: 'seller' }; return operation; }) },
    'the permission of the seller session is over': { prepare: () => changed(operation => { operation.state.protocol.sessionDelegation.payload.expiresAt = START; return operation; }) },
    'the time of the purchase is over': { prepare: () => changed(operation => { operation.expiresAt = new Date(START).toISOString(); return operation; }) },
    'the program was stopped during the read': { prepare: () => world.on('reconciliation.run', async run => { const answer = await run(); world.stop('closing'); return answer; }) },
  };
  for (const [name, { ports, prepare }] of Object.entries(rows)) {
    prepare?.();
    const { code, value } = await resume(world, id, driverAs(world, ports));
    assert.deepEqual([code, value.outcome.class, world.count('service.protocolRecheck') - asked, zero(world, from)], [null, name.includes('suspended') ? 'suspended' : 'unknown', 0, []], name);
    for (const label of ['reconciliation.requireReconciled', 'reconciliation.run', 'readers.operation']) world.on(label);
    world.stop(null);
    assert.deepEqual(await money(world, id), before, name);
  }
  world.on('service.protocolRecheck', () => { throw coded('rpc_unavailable'); });
  const { code, value } = await resume(world, id, driverAs(world));
  assert.deepEqual([code, value.outcome.class, world.count('service.protocolRecheck') - asked, zero(world, from)], [null, 'unknown', 1, []]);
  assert.deepEqual(await money(world, id), before);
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
  for (const [name, status, payment, open] of [['verified and settled', 'settled_verified', 'done', []], ['not settled', 'settled_verified', 'issued', ['1', '2', 'R']], ['not verified', 'payment_uncertain', 'done', ['1', '2', 'R']]]) {
    const { world, id } = await payUntil(t, 'sent, the answer was lost', { template: await getOpen() });
    world.on('reconciliation.run', async () => undefined);
    world.db.prepare('UPDATE operations SET status = ? WHERE id = ?').run(status, id);
    const saved = world.payDriverPorts.journal;
    const journal = { ...saved, liveView: () => { const view = structuredClone(saved.liveView()); view.entries[id].payment = payment; return view; } };
    assert.equal((await resume(world, id, driverAs(world, { isCreator: false, journal }))).code, null, name);
    assert.deepEqual(openOf(await recordsOf(world, id)), open, name);
  }
});

async function recordsOf(world, id) { return world.journal.withLock(async owner => structuredClone(world.journal.approvalView(owner).approvals[id])); }
