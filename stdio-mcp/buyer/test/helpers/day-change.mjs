// A day that changes after a wallet has signed a write and before the signed bytes leave, through the real purchase factory, at three moments. Two test
// files share it, one for the order record and one for the payment. It is loaded after the test has set its environment.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SpendLedger } from '../../dist/spend.js';
import { createFactoryWorld, settle } from './factory-world.mjs';
import { atOrderRecord } from './journal-cuts.mjs';
import { amountsOf, BOTH_HELD, countedOf, movableClock } from './purchase-rows.mjs';

const DAY = 86_400_000, MIDNIGHT = Math.ceil(1_793_102_400_000 / DAY) * DAY, FIRST_DAY = new Date(MIDNIGHT - 1).toISOString().slice(0, 10);
export const SIGNED = 'after the signature', READ = 'while the node is read before the send', SAVED = 'while the intent to send is saved';
const UNCONFIRMED = ['signed', 'confirm-started', 'confirm-unknown'], UNSENT = ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started', 'dispatch-unknown'];

/** A world whose clock goes on by `ms` at `moment` of the write, once. `at` is the time that it gets with the answer to the page before. */
async function cutWorld(t, { page, number, kind }, moment, { at, ms, onNode }) {
  const clock = movableClock(t), cuts = [];
  let w = null;
  const cut = () => { if (!cuts.length) { cuts.push(moment); clock.move(ms); clock.go(); } };
  w = await createFactoryWorld(t, { startAt: MIDNIGHT - 120_000, onNode,
    onAnswer(_answer, shown) { if (shown === page) { clock.move(at - w.clock.now()); clock.stop(); } },
    onSigned(signed, count) { if (moment === SIGNED && signed === 'transaction' && count === number) cut(); },
    onRead(_name, world) { if (moment === READ && world?.node.confirms === number && world.node.broadcasts === number - 1) cut(); } });
  if (moment === SAVED) atOrderRecord(t.mock, 'dispatch-started', cut, { kind });
  return { w, cuts, count: () => [w.links.length, w.sigs.messages, w.sigs.transactions, w.node.confirms, w.node.broadcasts] };
}

/**
 * The tests of one write. `write` has the page after which it is signed, its number among the wallet's writes, the kind of its records in the wallet's
 * journal, the reservation stage, and in `ends` for each moment the status of the purchase and what was counted: pages, message signatures, transaction signatures, confirms and
 * broadcasts.
 */
export function dayChangeTests(what, write) {
  for (const [moment, [status, counts]] of Object.entries(write.ends)) test(`${what}: a change of day ${moment} sends nothing`, async t => {
    const coverage = t.mock.method(SpendLedger.prototype, 'egressSnapshot');
    let before;
    const onNode = (event, world) => {
      if (write.stage === 'payment' && event === 'confirmTx' && world.node.confirms === 1) before = world.reserved();
    };
    const { w, cuts, count } = await cutWorld(t, write, moment, { at: MIDNIGHT - 1_000, ms: 1_001, onNode }), { adapter } = await w.factory.get(), { value: view, error } = await settle(adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    // The random ID gets a label in the diagnostic only.
    assert.deepEqual([cuts, view?.status, view?.outcome.class === 'settled'], [[moment], status, false], error?.stack ?? JSON.stringify(view).replaceAll(view.purchaseId, '<saved purchase>'));
    const refusals = coverage.mock.calls.filter(call => call.error).map(call => [call.arguments[1], call.error.code]);
    // Reconciliation checks both reservations after the write's own check.
    const stages = [write.stage];
    if (write.stage === 'payment' || moment === SIGNED) stages.push('payment', 'anchor');
    assert.deepEqual(refusals, stages.map(stage => [stage, 'purchase_reservation_day_changed']));
    assert.deepEqual(count(), counts, 'the write was signed and not sent');
    const expected = write.stage === 'payment' ? [['anchor', true, true], ['payment', false, true]] : BOTH_HELD;
    const id = view.purchaseId, kept = [expected, [FIRST_DAY, FIRST_DAY]];
    const held = () => {
      if (write.stage === 'payment') write.checkOrder(w, id, before, FIRST_DAY);
      return [countedOf(w, id), amountsOf(w, id).map(({ day }) => day)];
    };
    assert.deepEqual(held(), kept, 'both amounts still count toward their own day');

    const again = await settle(adapter.resume({ purchaseId: id }));
    await Promise.allSettled(w.visits);
    assert.deepEqual([again.value?.status, count(), held()], [status, counts, kept], 'the purchase by its ID signs and sends nothing');
    await w.factory.close();
    assert.deepEqual((await w.records()).filter(({ kind }) => kind === write.kind).map(({ state }) => state), moment === SIGNED ? UNCONFIRMED : UNSENT, 'the signed record stays');

    const next = await w.openFactory().factory.get(), after = await settle(next.adapter.resume({ purchaseId: id }));
    await Promise.allSettled(w.visits);
    assert.deepEqual([after.value?.status, count(), held()], [status, counts, kept], 'nor does it after a restart');
  });

  test(`${what}: the same steps of the clock within one day send it once`, async t => {
    const { w, cuts, count } = await cutWorld(t, write, SAVED, { at: MIDNIGHT - 60_000, ms: 1_001 }), { value: view, error } = await settle((await w.factory.get()).adapter.buy(w.request));
    await Promise.allSettled(w.visits);
    assert.deepEqual([cuts, view?.status], [[SAVED], 'settled_verified'], error?.stack ?? JSON.stringify(view));
    assert.deepEqual(count(), [4, 13, 2, 2, 2]);
  });
}
