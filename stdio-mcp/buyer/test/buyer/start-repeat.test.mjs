// Tests for a repeated purchase call after the saved time of the first purchase is over: what it ends, what it frees and what stays held.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { assertSaysKept, atDispatch, BOTH, coded, finished, ONE_CREATE, NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { startResumeCalls } from '../helpers/start-resume-parts.mjs';
import { createStartWorld, HOUR } from '../helpers/start-world.mjs';
import { assertBuysNext, REAL, released, standing, stillHeld } from '../helpers/unsent-anchor.mjs';

const cleanups = () => startResumeCalls.at(-1).calls;
/** Buy once in a new world, then let `change` alter what is saved. */
async function begun(t, { before = () => {}, change = () => {}, ...options } = {}) {
  const world = await createStartWorld(t, { realReconciliation: true, realHistoryPort: true, ...options });
  await before(world);
  const first = await finished(world, await world.buy());
  await change(world, first);
  return { world, id: first.id, first, before: world.effects() };
}
/** Buy again after the saved time. Nothing is signed, sent, asked or shown by a repeat. */
async function repeated({ world, id, before }) {
  if (Date.parse(world.newest().expiresAt) > world.clock.now()) world.advance(Date.parse(world.newest().expiresAt) - world.clock.now() + 1000);
  const answer = await world.buy();
  assert.deepEqual([answer.code, answer.value?.purchaseId, world.newest().id], [null, id, id], answer.message);
  assert.deepEqual(world.effects(), before);
  return { view: answer.value, saved: await world.saved(id) };
}
const lostAnswer = world => world.on('service.agreementBeginAccept', () => { throw coded('seller_timeout'); });
const saveStatus = (world, id, to, change = () => {}) => {
  const { status, state: { protocol } } = world.readers.operation(id);
  change(protocol);
  world.ops.transition(id, status, to, { state: { protocol } });
};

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
    ['recorded, without the answer of the seller', (world, { id }) => saveStatus(world, id, 'agreement_pending', protocol => { delete protocol.commitment; })],
  ]) await t.test(name, async t => {
    const run = await begun(t, { change }), { world, id, first } = run;
    assert.deepEqual([first.view.status, first.saved.held], ['awaiting_approval', BOTH]);
    const { view, saved } = await repeated(run);
    assert.deepEqual([view.status, view.outcome.code, view.next, world.readers.operation(id).status], ['order_recorded_never_paid', 'order_recorded_never_paid', 'none', 'expired']);
    assert.deepEqual([saved.held, world.count('service.cancel'), world.count('lane.releaseUnsentStart'), sentOf(world.effects())], [BOTH, 1, 0, ONE_CREATE]);
  });
});

test('a repeat after the saved time neither ends nor frees a purchase whose order record or payment may be out', async t => {
  const issued = world => { world.node.onCall = ({ extra }) => { if (extra === 'broadcastTx') throw new TypeError('fetch failed'); }; };
  const approvePay = (world, { id }) => world.on('journal.approvalView', run => {
    const view = run();
    return { ...view, approvals: { ...view.approvals, [id]: { ...view.approvals[id], 2: { closed: false } } } };
  });
  for (const [name, status, given] of [
    ['an order record that was issued', 'agreement_pending', { before: issued }],
    ['an order record whose wallet records cannot be read', 'agreement_pending', { before(world) { lostAnswer(world); world.on('protocol.readIssued', () => { throw coded('unreadable'); }); } }],
    ['a payment that was handed to the wallet', 'awaiting_approval', { change: (world, { id }) => saveStatus(world, id, 'awaiting_approval', protocol => { protocol.nativePaymentLaneIssued = true; }) }],
    ['a payment that was approved', 'awaiting_approval', { change: approvePay }],
    ['an uncertain payment', 'payment_uncertain', { change: (world, { id }) => saveStatus(world, id, 'payment_uncertain', protocol => { protocol.nativePaymentLaneIssued = true; }) }],
  ]) await t.test(name, async t => {
    const run = await begun(t, given), { world, id } = run;
    assert.equal(world.readers.operation(id).status, status);
    const { view, saved } = await repeated(run);
    assert.deepEqual([view.status, view.next, ['unknown', 'readback-only', 'refused'].indexOf(view.outcome.class), world.readers.operation(id).status], [status, 'none', 0, status]);
    assert.doesNotMatch(view.message ?? '', /ended|not paid|Nothing was paid/);
    assert.deepEqual([saved.held, world.count('service.cancel'), world.count('lane.releaseUnsentStart')], [BOTH, 0, 0]);
  });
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

const NEW = { newPurchase: true }, tooLate = (world, id) => world.advance(Date.parse(world.readers.operation(id).expiresAt) - world.clock.now() + 1000);
test('each call first ends the purchases of its Listing whose saved time is over, also those that were started as a new one', async t => {
  for (const [name, more] of [['a call that starts a new purchase on purpose', NEW], ['a first call', {}]]) await t.test(name, async t => {
    const world = await createStartWorld(t, REAL);
    lostAnswer(world);
    const early = await finished(world, await world.buy(undefined, NEW)), other = await finished(world, await world.buy('other-report', NEW));
    assert.deepEqual([early.view.status, early.saved.held, other.view.status, other.saved.held], ['agreement_pending', BOTH, 'agreement_pending', BOTH]);
    tooLate(world, other.id);
    world.on('service.agreementBeginAccept', null);
    const order = [];
    world.on('service.prepare', run => { order.push(['prepare', world.readers.operation(early.id).status]); return run(); });
    const next = await finished(world, await world.buy(undefined, more)), saved = await world.saved(early.id);
    assert.deepEqual([next.id === early.id, next.view.status, order], [false, 'awaiting_approval', [['prepare', 'expired']]], next.answer.message);
    assert.deepEqual([saved.held, saved.approval1.closed, world.count('lane.releaseUnsentStart')], [[], true, 1]);
    // The purchase of another Listing is not looked at.
    assert.deepEqual([world.readers.operation(other.id).status, (await world.saved(other.id)).held], ['agreement_pending', BOTH]);
    // The next call ends nothing twice.
    const bytes = await world.saved(early.id);
    await world.buy(undefined, more);
    assert.deepEqual([{ ...await world.saved(early.id), revision: 0 }, world.count('lane.releaseUnsentStart')], [{ ...bytes, revision: 0 }, 1]);
  });
});

test('a new call of the same Listing ends no purchase that may still be paid, and none whose saved time is not over', async t => {
  for (const [name, status, given, isEarly] of [
    ['a saved time that is not over', 'agreement_pending', { before: lostAnswer }, true],
    ['an order record that was issued', 'agreement_pending', { before(world) { world.node.onCall = ({ extra }) => { if (extra === 'broadcastTx') throw new TypeError('fetch failed'); }; } }],
    ['a payment that was handed to the wallet', 'awaiting_approval', { change: (world, id) => saveStatus(world, id, 'awaiting_approval', protocol => { protocol.nativePaymentLaneIssued = true; }) }],
    ['an uncertain payment', 'payment_uncertain', { change: (world, id) => saveStatus(world, id, 'payment_uncertain', protocol => { protocol.nativePaymentLaneIssued = true; }) }],
  ]) await t.test(name, async t => {
    const world = await createStartWorld(t, REAL);
    given.before?.(world);
    const { id } = await finished(world, await world.buy(undefined, NEW));
    given.change?.(world, id);
    if (!isEarly) tooLate(world, id);
    const before = world.history(id);
    // The person leaves the page of the new purchase unanswered, so nothing after this is about the first one.
    world.on('host.getListing', () => { throw coded('directory_unavailable'); });
    await world.buy(undefined, NEW);
    assert.deepEqual([world.readers.operation(id).status, world.history(id), (await world.saved(id)).held, world.count('service.cancel')], [status, before, BOTH, 0]);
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

test('a repeat after the saved time leaves a recorded order as it is while its reservations do not match', async t => {
  for (const [name, more] of [['a repeat', undefined], ['a call that starts a new purchase', NEW]]) await t.test(name, async t => {
    const run = await begun(t), { world, id } = run;
    assert.deepEqual([run.first.view.status, run.first.saved.held], ['awaiting_approval', BOTH]);
    world.on('reconciliation.heldStep', (check, purchaseId) => purchaseId === id ? 'unmatched-reservation' : check());
    const before = world.history(id);
    if (more) {
      tooLate(world, id);
      world.on('host.getListing', () => { throw coded('directory_unavailable'); });
      await world.buy(undefined, more);
    } else {
      const { view } = await repeated(run);
      assert.deepEqual([view.status, view.outcome.class, view.outcome.code, view.next], ['awaiting_approval', 'held', 'purchase_held_unmatched', 'none']);
    }
    assert.deepEqual([world.readers.operation(id).status, world.history(id), world.count('service.cancel'), (await world.saved(id)).held], ['awaiting_approval', before, 0, BOTH]);
  });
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
