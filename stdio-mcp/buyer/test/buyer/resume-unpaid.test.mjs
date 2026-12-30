// Continuing a recorded order whose payment was not begun: the process that created it may ask for the payment once, and after a restart it is held.
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, settle, START } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { endingTexts } = await import('../../src/outcomes.mjs');
const { APPROVAL_ASKED_HELD_TEXT, APPROVAL_TIME_HELD_TEXT, createPayDriver } = await import('../../src/engine-pay.mjs');
const coded = code => new OperationError(code, code), MINUTE = 60_000;

let template = null;
const open = async (t, opts) => { const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), opts); return { world, id: anchored.id, anchored }; };
const resume = (world, id, driver = world.payDriver) => settle(driver.resume({ purchaseId: id }));
/** The driver as the process has it that created the purchase, or with other ports. */
const driverAs = (world, { isCreator = true, ...more } = {}) => createPayDriver({ ...world.payDriverPorts, ...more, resuming: { ...world.payDriverPorts.resuming, isCreator: () => isCreator } });
const standing = async (world, id) => { const saved = { ...await world.saved(id) }; delete saved.active; return { saved, file: readFileSync(world.journalFile, 'utf8'), ledger: readFileSync(world.ledgerFile, 'utf8'), history: world.readers.history(id), status: world.readers.operation(id).status, effects: world.effects() }; };
function checkExpiry(world, before, after, started) {
  const { history, saved, effects, ledger } = before;
  const at = Date.parse(after.history.at(-1).at);
  assert.ok(started <= at && at <= world.clock.now());
  const event = { type: 'expired', at: new Date(at).toISOString(), seq: history.length + 1, data: { reason: 'approval window elapsed' } };
  assert.deepEqual(after.history, [...history, event]);
  assert.deepEqual(after.saved, { ...saved, revision: saved.revision + 1, entry: { ...saved.entry, payment: 'failed' } });
  assert.deepEqual([after.effects, after.ledger, after.status], [effects, ledger, 'expired']);
  assert.notEqual(after.file, before.file);
}
const kinds = world => world.pages.map(({ kind }) => kind);
/** Stop the first process right after Approval 2 was recorded, and start again at `startAt`. With `isHandedOut` it stops later, when the payment is handed out and not claimed. */
async function restartAfterYes(t, startAt, { isHandedOut = false, ...opts } = {}) {
  const { world, id, anchored } = await open(t);
  if (isHandedOut) {
    // A process that ends right before the claim ends and closes nothing any more.
    world.on('guard.claimPreparedWrite', () => { world.stop('kill'); throw new Error('cut'); });
    world.on('guard.closeBinding', () => { throw new Error('cut'); });
  } else world.on('guard.recordApproval2', async run => { await run(); throw new Error('cut'); });
  await world.pay(anchored);
  const { approval2, slots } = await world.saved(id), { challenge } = JSON.parse(approval2.binding);
  if (isHandedOut) assert.deepEqual([approval2.closed, slots['2:payment'].writeState, world.readers.operation(id).status, world.history(id).includes('payment_handoff')], [false, 'approved', 'payment_handoff', true]);
  else assert.deepEqual([approval2.closed, slots['2:payment'], world.readers.operation(id).status], [false, undefined, 'awaiting_approval']);
  await world.close();
  const times = { issued: Date.parse(challenge.issuedAt), ends: Date.parse(challenge.expiresAt) };
  return { world: await createPayWorld(t, { home: world.home, startAt: startAt(times), allowAnchorHold: true, ...opts }), id, ...times };
}

test('in the process that created the purchase a recorded order is asked for and paid once', async t => {
  const world = await createPayWorld(t), { id } = await world.startAnchored(), start = world.effects();
  const { code, value } = await resume(world, id), saved = await world.saved(id);
  assert.deepEqual([code, value.status, saved.entry.payment, saved.approval2.closed], [null, 'settled_verified', 'done', true]);
  assert.deepEqual([kinds(world).slice(-2), kinds(world).filter(kind => kind.startsWith('pay')).length], [['pay-approval', 'payment'], 2]);
  assert.equal(world.effects().broadcasts - start.broadcasts, 1);
  const paid = await standing(world, id);
  assert.deepEqual((await resume(world, id)).value, value);
  assert.equal((await world.buy()).value.purchaseId, id);
  assert.deepEqual(await standing(world, id), paid);
});

test('two calls at the same time ask and pay once', async t => {
  const { world, id } = await open(t), driver = driverAs(world), start = world.effects();
  const both = await Promise.all([resume(world, id, driver), resume(world, id, driver)]);
  assert.deepEqual([both.map(({ code }) => code), kinds(world), world.effects().broadcasts - start.broadcasts], [[null, null], ['pay-approval', 'payment'], 1]);
  assert.equal((await resume(world, id, driver)).value.status, 'settled_verified');
});

test('a no to the continued payment ends the purchase like a no to the first call', async t => {
  const first = await open(t, { answer: () => 'deny' }), given = await first.world.pay(first.anchored), { world, id } = await open(t, { answer: () => 'deny' });
  const { value } = await resume(world, id, driverAs(world));
  assert.deepEqual([value, value.outcome.cause, kinds(world), (await world.saved(id)).entry.payment], [given.value, 'approval_declined', ['pay-approval'], 'failed']);
});

test('the question that was already asked is never asked again, and only this hold has its text, until the client can end the purchase', async t => {
  assert.equal(APPROVAL_ASKED_HELD_TEXT, 'This purchase is held. You were already asked to approve its payment, and that question is never asked again. This call paid nothing. This call could not confirm that the purchase ended. Try again later.');
  const { world, id } = await open(t), driver = driverAs(world);
  world.on('service.issueApprovalChallenge', async () => { throw coded('rpc_unavailable'); });
  world.on('service.cancel', async () => { throw coded('rpc_unavailable'); });
  const asked = await resume(world, id, driver);
  assert.deepEqual([asked.value.message, kinds(world)], [null, ['pay-approval']]);
  world.on('service.issueApprovalChallenge');
  const before = await standing(world, id);
  for (const turn of [1, 2]) {
    const { code, value } = await resume(world, id, driver);
    assert.deepEqual([code, value.outcome.class, value.outcome.code, value.message], [null, 'unknown', 'approval_write_spent', APPROVAL_ASKED_HELD_TEXT], turn);
    assert.deepEqual(await standing(world, id), before, turn);
  }
  world.on('service.cancel');
  assert.deepEqual([(await resume(world, id, driver)).value.outcome.code, world.readers.operation(id).status, kinds(world)], ['order_recorded_never_paid', 'cancelled', ['pay-approval']]);
});

test('a stop that appears while a continued order waits for the lock reads and asks nothing, and the call after the stop pays once', async t => {
  const { world, id } = await open(t), driver = driverAs(world), before = await standing(world, id), runs = world.count('reconciliation.run');
  let locks = 0;
  world.on('journal.withLock', run => { if (++locks === 2) world.stop('kill'); return run(); });
  const { code, value } = await resume(world, id, driver);
  world.on('journal.withLock');
  world.stop(null);
  assert.deepEqual([code, value.status, value.outcome, value.next, locks], [null, 'awaiting_approval', { class: 'held', code: 'writes_stopped', reason: 'kill', retry: 'none', transportInvoked: null }, 'none', 2]);
  assert.deepEqual([world.count('reconciliation.run') - runs, kinds(world), await standing(world, id)], [0, [], before]);
  assert.deepEqual([(await resume(world, id, driver)).value.status, kinds(world)], ['settled_verified', ['pay-approval', 'payment']]);
});

test('the continued payment keeps the limits, times and proofs of the first call', async t => {
  const limits = world => join(world.home, 'state', 'limits.json'), changed = change => world => world.on('readers.operation', run => change(structuredClone(run())));
  const protocolWithout = name => changed(operation => { delete operation.state.protocol[name]; return operation; });
  const journalWith = change => world => { const { journal } = world.payDriverPorts; return { journal: { ...journal, liveView: () => { const view = structuredClone(journal.liveView()); change(view.entries); return view; } } }; };
  const rows = {
    'no daily limit': world => { rmSync(limits(world)); },
    'the daily limit is used up': world => { world.ledger.setUserLimit(1n); },
    'the time of the purchase is over': world => { world.advance(31 * MINUTE); },
    'the seller has not confirmed the reservation': protocolWithout('sellerReceipt'),
    'the seller has not recorded the order': protocolWithout('commitment'),
    'the order record is not confirmed': world => {
      world.on('savedPurchases.getPurchase', async run => ({ ...await run(), agreementAnchor: 'issued' }));
      return journalWith(entries => { for (const entry of Object.values(entries)) entry.agreementAnchor = 'issued'; })(world);
    },
    'the payment has ended': journalWith(entries => { for (const entry of Object.values(entries)) entry.payment = 'failed'; }),
    'there is no entry': journalWith(entries => { for (const id of Object.keys(entries)) delete entries[id]; }),
    'the saved record differs': world => { world.on('savedPurchases.getPurchase', async run => ({ ...await run(), amountOs: '1' })); },
    'there is no saved record': world => { world.on('savedPurchases.getPurchase', async () => null); },
    'the read of the payment has no answer yet': world => { world.on('reconciliation.run', async () => 'pending'); },
    'the read of the payment fails': world => { world.on('reconciliation.run', async () => { throw coded('purchase_budget_reconciliation_required'); }); },
    'the gate holds': world => { world.on('reconciliation.requireReconciled', () => { throw coded('purchase_reconciliation_incomplete'); }); },
  };
  /** The rows that do not get as far as the payment step. */
  const UNREADY = ['the seller has not confirmed the reservation', 'the seller has not recorded the order', 'the order record is not confirmed', 'the payment has ended', 'there is no entry',
    'the saved record differs', 'there is no saved record', 'the read of the payment has no answer yet'];
  for (const [name, change] of Object.entries(rows)) {
    const { world, id } = await open(t), before = await standing(world, id), ports = change(world), started = world.clock.now(), { code, value } = await resume(world, id, driverAs(world, ports));
    for (const label of ['readers.operation', 'savedPurchases.getPurchase', 'reconciliation.run', 'reconciliation.requireReconciled']) world.on(label);
    const after = await standing(world, id), { effects, history, saved, status } = after;
    assert.deepEqual([code, value?.outcome.class], [null, name === 'the time of the purchase is over' ? 'readback-only' : 'unknown'], name);
    if (UNREADY.includes(name)) assert.deepEqual([value.outcome.code, world.count('guard.beginStep'), world.count('lane.checkBudget')], ['purchase_release_unproven', 0, 0], name);
    if (name === 'the time of the purchase is over') checkExpiry(world, before, after, started);
    else assert.deepEqual([effects, history, saved, status], [before.effects, before.history, before.saved, before.status], name);
  }
});

test('a payment to an address that is not on the list any more is refused, and nothing changes', async t => {
  for (const isCreator of [true, false]) {
    const { world, id } = await open(t), before = await standing(world, id);
    world.allowed.payee = '0x' + 'f'.repeat(64);
    assert.deepEqual([(await resume(world, id, driverAs(world, { isCreator }))).code, world.count('reconciliation.run')], ['purchase_payee_not_allowed', 0]);
    assert.deepEqual(await standing(world, id), before);
  }
});

test('after a restart a recorded order is never paid', async t => {
  for (const [name, startAt, allowAnchorHold, code] of [
    ['with the real gate', START + 2 * MINUTE, false, 'purchase_reconciliation_incomplete'],
    ['with a passing gate', START + 2 * MINUTE, true, 'purchase_release_unproven'],
    ['when its time is over', START + 31 * MINUTE, true, 'order_recorded_never_paid'],
  ]) {
    const { world, id } = await open(t, { startAt, allowAnchorHold }), before = await standing(world, id);
    const expired = code === 'order_recorded_never_paid';
    let ended;
    for (const turn of [1, 2]) {
      const started = world.clock.now(), res = await resume(world, id);
      assert.deepEqual([res.code, res.value.outcome.class, res.value.outcome.code, world.count('reconciliation.run')],
        [null, expired ? 'readback-only' : 'unknown', code, expired ? 2 : turn], name);
      const after = await standing(world, id);
      if (expired && turn === 1) {
        checkExpiry(world, before, after, started);
        ended = after;
      } else assert.deepEqual(after, ended ?? before, name);
    }
  }
});

test('after a restart a given approval is held and not used, whatever the clock says', async t => {
  assert.equal(APPROVAL_TIME_HELD_TEXT, "This purchase is held because the program was restarted and can't prove that your approval is still inside its five minutes. This call paid nothing. This call could not end the purchase. Try again with its purchase ID after the saved approval or purchase expires.");
  const malformed = change => world => world.on('journal.approvalView', run => { const view = structuredClone(run()); for (const records of Object.values(view.approvals)) { const binding = JSON.parse(records[2].binding); change(binding); records[2].binding = JSON.stringify(binding); } return view; });
  const rows = [
    ['two minutes later', ({ issued }) => issued + 2 * MINUTE, null, true],
    ['before the approval was asked for', ({ issued }) => issued - 5 * MINUTE, null, true],
    ['before the approval was asked for, with an end that is over', ({ issued }) => issued - 5 * MINUTE, malformed(binding => { binding.expiresAt = 1; }), true],
    ['a time that is no time', ({ issued }) => issued + MINUTE, malformed(binding => { binding.challenge.issuedAt = 'yesterday'; }), true],
    ['a time in another form', ({ ends }) => ends + MINUTE, malformed(binding => { binding.challenge.expiresAt = binding.challenge.expiresAt.replace('Z', '+00:00'); }), true],
    ['no end', ({ ends }) => ends + MINUTE, malformed(binding => { delete binding.expiresAt; }), true],
    ['after its end', ({ ends }) => ends + 1, null, false],
    ['a closed approval', ({ issued }) => issued + MINUTE, world => world.on('journal.approvalView', run => { const view = structuredClone(run()); for (const records of Object.values(view.approvals)) records[2].closed = true; return view; }), false],
    ['a payment that was handed out and not claimed', ({ issued }) => issued + 2 * MINUTE, null, false, { isHandedOut: true }],
  ];
  for (const [name, startAt, change, hasText, opts] of rows) {
    const { world, id } = await restartAfterYes(t, startAt, opts), before = await standing(world, id);
    change?.(world);
    const { code, value } = await resume(world, id);
    world.on('journal.approvalView');
    if (name === 'after its end') {
      const after = await standing(world, id);
      assert.deepEqual([code, value.outcome.class, value.outcome.code, value.message],
        [null, 'readback-only', 'order_recorded_never_paid', endingTexts(id)[1]]);
      assert.deepEqual([after.status, after.saved.entry.payment, after.saved.approval2.closed, world.count('service.cancel')],
        ['cancelled', 'failed', true, 1]);
      assert.deepEqual([after.ledger, after.effects, after.saved.held], [before.ledger, before.effects, before.saved.held]);
      assert.deepEqual(after.history.slice(0, -1), before.history);
      assert.equal(after.history.at(-1).type, 'cancelled');
      continue;
    }
    assert.deepEqual([code, value.outcome.class, value.outcome.code, value.message], [null, 'unknown', ...(hasText ? ['unavailable', APPROVAL_TIME_HELD_TEXT] : ['purchase_release_unproven', null])], name);
    assert.deepEqual(await standing(world, id), before, name);
  }
  const { world, id } = await restartAfterYes(t, ({ issued }) => issued + MINUTE, { allowAnchorHold: false }), before = await standing(world, id), { value } = await resume(world, id);
  assert.deepEqual([value.outcome.code, value.message], ['purchase_reconciliation_incomplete', null]);
  assert.deepEqual(await standing(world, id), before);
});
