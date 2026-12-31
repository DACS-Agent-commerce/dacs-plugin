// Continuing one saved purchase by its ID: what is checked first, and the purchases that need nothing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const { endingTexts, KEPT } = await import('../../src/outcomes.mjs');
const RECORDED_HELD = 'The order was recorded. The seller was not paid. After the deadline, a request for the same Listing can end this purchase.';
const PENDING = 'This call paid nothing. The purchase could not be ended yet. To try again, call dacs_buy with this purchase ID.';
const ending = (id, free) => `${endingTexts(id)[1]} The order fee counts toward the daily limit for the day it was reserved. ` + (free
  ? 'The amount reserved for payment is free again. It no longer counts toward the limit for the day it was reserved.'
  : 'The amount reserved for payment still counts toward the limit for the day it was reserved.');
let template = null;
const open = async (t, opts) => openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), opts);
const resume = (world, input) => settle(world.payDriver.resume(input));
/** Everything that is saved or counted about a purchase, to compare before and after a call. */
const standing = async (world, id) => ({ saved: await world.saved(id), file: readFileSync(world.journalFile, 'utf8'), ledger: readFileSync(world.ledgerFile, 'utf8'), history: world.readers.history(id), operation: world.readers.operation(id), effects: world.effects() });
const callsOf = (world, from) => world.events.slice(from).map(({ name }) => name);
const ACTIVE = /^(service\.(?!status)|seller|wallet|adapter|anchorPermit|bridgeWallet|page|lane\.|guard\.(closeBinding|record|refresh|claim|withdraw|expect|beginStep))/;

test('resume takes exactly one purchase ID and reads nothing for any other input', async t => {
  const { world, anchored: { id } } = await open(t);
  const wrong = [undefined, null, id, [id], {}, { purchaseId: undefined }, { purchaseId: '' }, { purchaseId: 'pur_short' }, { purchaseId: `${id} ` }, { purchaseId: [id] },
    { id }, { purchaseId: id, operationId: id }, { purchaseId: id, newPurchase: true }, { purchaseId: id, [Symbol('more')]: 1 }];
  for (const input of wrong) {
    const from = world.events.length, { code, value } = await resume(world, input);
    assert.deepEqual([code, value, callsOf(world, from)], ['purchase_id_invalid', undefined, []], String(input === null || typeof input !== 'object' ? input : Object.keys(input)));
  }
});

test('resume refuses while the program is stopped, before it reads the purchase', async t => {
  const { world, anchored: { id } } = await open(t), before = await standing(world, id);
  world.stop('closing');
  const from = world.events.length, { code, error } = await resume(world, { purchaseId: id });
  assert.deepEqual([code, error.details, callsOf(world, from)], ['writes_stopped', { reason: 'closing' }, []]);
  world.stop(null);
  assert.deepEqual(await standing(world, id), before);
});

test('resume refuses an ID that is not saved, and a purchase without the Agreement mode', async t => {
  const { world, anchored: { id } } = await open(t), other = `${id.slice(0, -4)}0000`;
  let from = world.events.length;
  assert.equal((await resume(world, { purchaseId: other })).code, 'purchase_not_found');
  assert.deepEqual(callsOf(world, from), ['readers.operation']);
  world.on('readers.operation', run => { const operation = run(), terms = { ...operation.terms }; delete terms.protocol; return { ...operation, terms }; });
  from = world.events.length;
  assert.equal((await resume(world, { purchaseId: id })).code, 'agreement_mode_required');
  assert.deepEqual(callsOf(world, from), ['readers.operation']);
});

for (const [name, answer, status, code] of [
  ['a purchase with a verified payment', () => 'approve', 'settled_verified', 'unknown'],
  ['a purchase that ended with an unpaid order', page => page.kind === 'payment' ? 'deny' : 'approve', 'order_recorded_never_paid', 'readback-only'],
]) {
  test(`resume shows ${name} as it is saved and does nothing else`, async t => {
    const { world, anchored } = await open(t, { answer }), { id } = anchored;
    await world.pay(anchored);
    const before = await standing(world, id), shown = await world.buyer.status(id);
    for (const turn of ['first', 'second']) {
      const from = world.events.length, { code: refused, value } = await resume(world, { purchaseId: id });
      const paid = status === 'settled_verified';
      assert.equal(shown.message, paid ? null : ending(id, true));
      assert.deepEqual([refused, value, value?.status, value?.outcome.class],
        [null, paid ? shown : { ...shown, message: endingTexts(id)[1] }, status, code], turn);
      assert.deepEqual(await world.buyer.resume({ purchaseId: id }), shown, turn);
      // The call does nothing for it, so its view does not offer one.
      assert.deepEqual([value.next, value.outcome.retry], ['none', 'none'], turn);
      assert.deepEqual(callsOf(world, from).filter(each => ACTIVE.test(each) || each === 'reconciliation.run'), [], turn);
      assert.deepEqual(await standing(world, id), before, turn);
    }
  });
}

/** Continue through the buyer that the tools use. */
const goOn = (world, id) => settle(world.buyer.resume({ purchaseId: id }));

test('the buyer continues with the payment driver, and buy still takes no purchase ID', async t => {
  const { world, anchored: { id } } = await open(t), before = await standing(world, id), from = world.events.length;
  for (const input of [undefined, id, { purchaseId: 'x' }, { purchaseId: id, newPurchase: true }]) assert.equal((await settle(world.buyer.resume(input))).code, 'purchase_id_invalid');
  assert.equal((await settle(world.buyer.buy({ purchaseId: id }))).code, 'buy_input_invalid');
  assert.deepEqual(callsOf(world, from), []);
  const held = await resume(world, { purchaseId: id }), { code, value } = await goOn(world, id);
  assert.deepEqual([held.value.message, held.value.outcome.code], [RECORDED_HELD, 'purchase_release_unproven']);
  assert.deepEqual([code, value], [null, { ...held.value, message: PENDING }]);
  assert.deepEqual(await standing(world, id), before);
});

test('a continued purchase names an amount that stays reserved with the words of a repeated buy, and a paid one names none', async t => {
  for (const [kind, status, held] of [['pay-approval', 'order_recorded_never_paid', ['anchor', 'payment']], ['payment', 'order_recorded_never_paid', ['anchor']], ['none', 'settled_verified', ['anchor']]]) {
    const { world, anchored } = await open(t, { answer: page => page.kind === kind ? 'deny' : 'approve' }), { id } = anchored;
    await world.pay(anchored);
    const { code, value } = await goOn(world, id), repeat = await world.buy();
    assert.deepEqual([code, value.status, (await world.saved(id)).held], [null, status, held], kind);
    assert.deepEqual(value, repeat.value, kind);
    assert.equal(value.message, status === 'settled_verified' ? null : ending(id, kind === 'payment'), kind);
  }
});

test('an amount counts as reserved when the ledger cannot be read, unless nothing can have been reserved', async t => {
  const { world, anchored: { id } } = await open(t), { ledger, journal } = world.options, keyedAll = ledger.keyedAll.bind(ledger);
  t.mock.method(ledger, 'keyedAll', () => { throw Error('unreadable'); });
  assert.equal((await goOn(world, id)).value.message, KEPT);
  // The first approval is saved before anything is reserved. Without one in the purchase and in the journal nothing can be.
  world.on('readers.operation', run => { const operation = structuredClone(run()); delete operation.state.protocol.sessionBegin.body; return operation; });
  const { read } = journal;
  assert.ok(typeof read === 'function');
  world.on('journal.read', async run => { const saved = structuredClone(await run()); saved.approvals = {}; saved.reservations = []; return saved; });
  assert.equal((await goOn(world, id)).value.message, null);
  ledger.keyedAll.mock.mockImplementation(keyedAll);
  assert.equal((await goOn(world, id)).value.message, PENDING);
});

test('a purchase that ends in its continued payment gets the text that the first call gives', async t => {
  // In the last case the history has a sign of a payment when the page is answered, so the end of the purchase has no proof and no text of its own.
  const unproven = world => world.on('readers.history', run => [...run(), { type: 'broadcast_reported' }]);
  for (const [kind, status, change] of [['pay-approval', 'order_recorded_never_paid'], ['payment', 'order_recorded_never_paid'], ['pay-approval', 'awaiting_approval', unproven]]) {
    const answer = (page, world) => { if (page.kind !== kind) return 'approve'; change?.(world); return 'deny'; };
    const whole = await createPayWorld(t, { answer }), first = await whole.buy(), cut = await createPayWorld(t, { answer }), { id } = await cut.startAnchored();
    const { code, value } = await goOn(cut, id), own = first.value.purchaseId;
    assert.deepEqual([code, value.status, value.outcome], [null, status, first.value.outcome], kind);
    if (change) assert.deepEqual([first.value.status, cut.count('service.cancel'), (await cut.saved(id)).held], [status, 0, ['anchor', 'payment']]);
    assert.equal(value.message, first.value.message?.replaceAll(own, id) ?? null, kind);
    assert.deepEqual([(await cut.saved(id)).held, cut.effects().broadcasts], [(await whole.saved(own)).held, whole.effects().broadcasts], kind);
  }
});
