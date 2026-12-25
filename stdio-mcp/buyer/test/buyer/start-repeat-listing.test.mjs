// Tests for the earlier purchases of a Listing on each new call: which of them end once their saved time is over, and which stay as they are.
import assert from 'node:assert/strict';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { BOTH, coded, finished } from '../helpers/start-checks.mjs';
import { begun, lostAnswer, lostRecord, repeated, saveStatus } from '../helpers/start-repeat.mjs';
import { createStartWorld, settle } from '../helpers/start-world.mjs';
import { REAL } from '../helpers/unsent-anchor.mjs';

const { createBuyerAdapter } = await import('../../src/buyer-adapter.mjs');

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

test('a call goes on when the earlier purchases of its Listing cannot be looked up', async t => {
  const world = await createStartWorld(t, REAL);
  let looks = 0;
  const buyer = createBuyerAdapter({ ...world.options, purchasesOf() { looks++; throw coded('store_unavailable'); } });
  const { answer, view, saved } = await finished(world, await settle(buyer.buy(world.requestOf())));
  assert.deepEqual([looks, answer.code, view?.status, saved?.held], [1, null, 'awaiting_approval', BOTH], answer.message);
});

test('a new call of the same Listing ends no purchase that may still be paid, and none whose saved time is not over', async t => {
  for (const [name, status, given, isEarly] of [
    ['a saved time that is not over', 'agreement_pending', { before: lostAnswer }, true],
    ['a recorded order whose saved time is not over', 'awaiting_approval', {}, true],
    ['an order record that was issued', 'agreement_pending', { before: lostRecord }],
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
