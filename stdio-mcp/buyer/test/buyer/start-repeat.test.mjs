// Tests for a repeated purchase call after the saved time of the first purchase is over: what it ends, what it frees and what stays held.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { assertSaysKept, atDispatch, BOTH, coded, ONE_CREATE, NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { begun, lostAnswer, lostRecord, repeated, saveStatus } from '../helpers/start-repeat.mjs';
import { startResumeCalls } from '../helpers/start-resume-parts.mjs';
import { OPEN_CLAIM_TEXT, unclaimedText } from '../helpers/start-answers.mjs';
import { HOUR } from '../helpers/start-world.mjs';
import { assertBuysNext, FAULTS, REAL, released, standing, stillHeld } from '../helpers/unsent-anchor.mjs';

const cleanups = () => startResumeCalls.at(-1).calls;

test('a repeat after the saved time ends an unsent Start, closes its approval and frees both stages once', async t => {
  const run = await begun(t, { before: lostAnswer }), { world, id, first } = run;
  assert.deepEqual([first.view.status, first.view.next, first.saved.held, first.saved.approval1.closed === true], ['agreement_pending', 'none', BOTH, false]);
  const early = await world.buy();
  assert.deepEqual([early.value?.status, early.value?.next, cleanups(), (await world.saved(id)).held], ['agreement_pending', 'none', 0, BOTH]);

  const { view, saved } = await repeated(run);
  // The first approval was given, so the answer is how the purchase ended and not that no approval came.
  assert.deepEqual([view.status, view.next, view.outcome.class, view.outcome.retry], ['expired', 'none', 'readback-only', 'none']);
  assert.deepEqual([saved.held, saved.approval1.closed, world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart'), sentOf(world.effects())], [[], true, 1, 1, NOTHING]);

  const bytes = readFileSync(world.journalFile, 'utf8'), again = await repeated(run);
  assert.deepEqual([again.view, readFileSync(world.journalFile, 'utf8') === bytes, world.count('lane.releaseUnsentStart')], [view, true, 1]);
});

test('a repeat after the saved time frees what an earlier stop left reserved for an ended Start', async t => {
  const run = await begun(t, { before: lostAnswer, change: (world, { id }) => saveStatus(world, id, 'expired') });
  assert.deepEqual(run.first.saved.held, BOTH);
  const { view, saved } = await repeated(run);
  assert.deepEqual([view.status, view.next, saved.held, saved.approval1.closed, run.world.count('lane.releaseUnsentStart')], ['expired', 'none', [], true, 1]);
});

test('a repeat after the saved time ends a purchase that was never approved', async t => {
  const run = await begun(t, { before: world => world.on('service.agreementBeginRequest', () => { throw coded('store_busy'); }) }), { world } = run;
  assert.deepEqual([world.newest().status, run.first.saved.approval1, run.first.saved.held], ['agreement_pending', null, []]);
  const { view } = await repeated(run);
  assert.deepEqual([view.status, view.outcome, view.next], ['expired', { class: 'refused', code: 'approval_not_given', retry: 'explicit-new', transportInvoked: false }, 'none']);
  assert.deepEqual([world.count('service.cancel'), world.count('lane.releaseUnsentStart')], [1, 0]);
});

test('a repeat after the saved time ends a recorded unpaid order and frees no amount', async t => {
  for (const [name, change] of [
    ['awaiting_approval', () => {}],
    ['recorded, without the answer of the seller', (world, { id }) => {
      // Roll back to a consistent unconfirmed order (agreement-anchored, no sellerReceipt/commitment, no protocol_commitment event).
      saveStatus(world, id, 'agreement_pending', protocol => {
        protocol.stage = 'agreement-anchored';
        delete protocol.sellerReceipt;
        delete protocol.commitment;
      });
      const events = world.db.prepare('SELECT seq, at, type, data FROM operation_events WHERE operation_id = ? ORDER BY seq').all(id);
      const cut = events.findIndex(row => row.type === 'protocol_commitment');
      if (cut >= 0) world.db.prepare('DELETE FROM operation_events WHERE operation_id = ? AND seq >= ?').run(id, events[cut].seq);
    }],
  ]) await t.test(name, async t => {
    const run = await begun(t, { change }), { world, id, first } = run;
    assert.deepEqual([first.view.status, first.saved.held], ['awaiting_approval', BOTH]);
    const { view, saved } = await repeated(run);
    assert.deepEqual([view.status, view.outcome.code, view.next, world.readers.operation(id).status], ['order_recorded_never_paid', 'order_recorded_never_paid', 'none', 'expired']);
    assert.deepEqual([saved.held, world.count('service.cancel'), world.count('lane.releaseUnsentStart'), sentOf(world.effects())], [BOTH, 1, 0, ONE_CREATE]);
  });
});

test('a repeat after the saved time neither ends nor frees a purchase whose order record or payment may be out', async t => {
  const approvePay = (world, { id }) => world.on('journal.approvalView', run => {
    const view = run();
    return { ...view, approvals: { ...view.approvals, [id]: { ...view.approvals[id], 2: { closed: false } } } };
  });
  const recordPay = (world, { id }) => {
    // Nothing else that is saved speaks of a payment.
    const { approvals, useIntents } = JSON.parse(readFileSync(world.journalFile, 'utf8'));
    assert.deepEqual([Object.keys(approvals[id]), Object.keys(useIntents[id]).filter(slot => !slot.startsWith('1:'))], [['1'], []]);
    world.on('journal.approvalView', run => {
      const view = run();
      return { ...view, useIntents: { ...view.useIntents, [id]: { ...view.useIntents[id], '2:payment': { writeState: 'approved' } } } };
    });
  };
  // No payment can exist before the Agreement is recorded, so the first two say what is proven of a Start, and in exactly these words.
  for (const [name, status, given, startText] of [
    ['an order record that was issued', 'agreement_pending', { before: lostRecord }, () => OPEN_CLAIM_TEXT],
    ['an order record whose wallet records cannot be read', 'agreement_pending', { before(world) { lostAnswer(world); world.on('protocol.readIssued', () => { throw coded('unreadable'); }); } }, unclaimedText],
    ['a payment that was handed to the wallet', 'awaiting_approval', { change: (world, { id }) => saveStatus(world, id, 'awaiting_approval', protocol => { protocol.nativePaymentLaneIssued = true; }) }],
    ['a payment that was approved', 'awaiting_approval', { change: approvePay }],
    ['a payment of which only the record is saved', 'awaiting_approval', { change: recordPay }],
    ['an uncertain payment', 'payment_uncertain', { change: (world, { id }) => saveStatus(world, id, 'payment_uncertain', protocol => { protocol.nativePaymentLaneIssued = true; }) }],
  ]) await t.test(name, async t => {
    const run = await begun(t, given), { world, id } = run;
    assert.equal(world.readers.operation(id).status, status);
    const { view, saved } = await repeated(run);
    assert.deepEqual([view.status, view.next, ['unknown', 'readback-only', 'refused'].indexOf(view.outcome.class), world.readers.operation(id).status], [status, 'none', 0, status]);
    if (startText) assert.equal(view.message, startText(world.readers.operation(id).expiresAt));
    else assert.doesNotMatch(view.message ?? '', /ended|not paid|Nothing was paid/);
    assertSaysKept(view);
    assert.deepEqual([saved.held, world.count('service.cancel'), world.count('lane.releaseUnsentStart')], [BOTH, 0, 0]);
  });
});

test('a repeat after the saved time ends nothing when the payment is handed over just before the lock is taken', async t => {
  const run = await begun(t), { world, id } = run;
  let isFirst = true;
  // No approval and no record of a payment are saved, so the status under the lock is the only trace of it.
  world.on('journal.withLock', lock => {
    if (isFirst) { isFirst = false; saveStatus(world, id, 'payment_handoff'); }
    return lock();
  });
  const { view, saved } = await repeated(run);
  assert.deepEqual([isFirst, view.status, view.next, world.readers.operation(id).status], [false, 'payment_handoff', 'none', 'payment_handoff']);
  assert.deepEqual([saved.held, world.count('service.cancel')], [BOTH, 0]);
});

test('a repeat after the saved time finishes the ending of an order record that was claimed and never sent, once, and frees no amount', async t => {
  let isLost = true;
  const run = await begun(t, { ...REAL, before(world) {
    atDispatch(world, () => { throw coded('approval_declined'); });
    // The first save of the release is lost, so the step leaves the order record as it was claimed.
    world.on('saves.updateApprovals', save => { if (isLost) throw coded('purchase_journal_commit_uncertain'); return save(); });
  } }), { world, id } = run;
  assert.deepEqual(await standing(world, id), stillHeld({ writeState: 'claimed' }));
  isLost = false;
  const { view } = await repeated(run), ended = released('expired');
  assert.deepEqual([view.status, view.next, await standing(world, id), world.count('lane.releaseUnsentStart')], ['expired', 'none', ended, 0]);
  assertSaysKept(view);

  const bytes = readFileSync(world.journalFile, 'utf8'), again = await repeated(run);
  assert.deepEqual([again.view, await standing(world, id), readFileSync(world.journalFile, 'utf8') === bytes], [view, ended, true]);
  await assertBuysNext(world, id);
});

test('a repeat after the saved time that ends a purchase says that its amounts are kept while they are', async t => {
  await t.test('an order record that was never given out, and the amounts can only be freed later', async t => {
    // The page of the order record closes without an answer.
    const run = await begun(t, { answer: ({ kind }) => { if (kind === 'anchor') throw coded('page_closed'); return 'approve'; } }), { world, id, first } = run;
    assert.deepEqual([first.view.status, first.saved.held, world.pages.length], ['agreement_pending', BOTH, 2]);
    world.on('lane.releaseUnsentStart', () => { throw coded('ledger_locked'); });
    const { view, saved } = await repeated(run);
    assert.deepEqual([view.status, view.next, saved.held, saved.approval1.closed], ['expired', 'none', BOTH, true]);
    assertSaysKept(view);
    world.on('lane.releaseUnsentStart', null);
    const later = await repeated(run);
    assert.deepEqual([later.view.status, later.saved.held, world.readers.operation(id).status], ['expired', [], 'expired']);
    assert.doesNotMatch(later.view.message, /still counts/);
  });
  await t.test('the deadline before signing leaves both amounts reserved through a single cancellation', async t => {
    const run = await begun(t, { ...REAL, before: FAULTS.deadline }), { world, id, first } = run;
    assert.deepEqual([first.view.status, await standing(world, id), sentOf(world.effects())], ['cancelled', released('cancelled'), NOTHING]);
    assertSaysKept(first.view);
    const before = await world.saved(id);
    const { view, saved } = await repeated(run);
    assert.deepEqual([saved.held, saved.slots, saved.approval1], [BOTH, before.slots, before.approval1]);
    assert.deepEqual([view.status, view.next, await standing(world, id), sentOf(world.effects())], ['cancelled', 'none', released('cancelled'), NOTHING]);
    assertSaysKept(view);
  });
});

test('a repeat after the saved time shows an unmatched purchase as held and changes nothing', async t => {
  const run = await begun(t, { before: lostAnswer }), { world, id } = run;
  const unmatched = Object.assign(coded('purchase_reconciliation_incomplete'), { step: 'unmatched-reservation' });
  world.on('reconciliation.requireReconciled', () => { throw unmatched; });
  world.on('reconciliation.heldStep', () => 'unmatched-reservation');
  const { view, saved } = await repeated(run);
  assert.deepEqual([view.status, view.outcome.class, view.outcome.code, view.next], ['agreement_pending', 'held', 'purchase_held_unmatched', 'none']);
  assert.deepEqual([saved.held, saved.approval1.closed === true, world.count('service.cancel'), world.readers.operation(id).status], [BOTH, false, 0, 'agreement_pending']);
});

test('a repeat before the saved time or with a stop file ends nothing', async t => {
  const run = await begun(t, { before: lostAnswer }), { world, id } = run;
  world.advance(Date.parse(run.first.operation.expiresAt) - world.clock.now() - HOUR / 60);
  const early = await world.buy();
  assert.deepEqual([early.value?.status, early.value?.next, cleanups()], ['agreement_pending', 'none', 0]);
  world.advance(HOUR);
  world.stop('kill');
  assert.equal((await world.buy()).code, 'writes_stopped');
  assert.deepEqual([cleanups(), world.readers.operation(id).status], [0, 'agreement_pending']);
  world.stop(null);
  assert.deepEqual((await world.saved(id)).held, BOTH);
});
