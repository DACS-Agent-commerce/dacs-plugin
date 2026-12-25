// Continuing one saved purchase by its ID: what is checked first, and the purchases that need nothing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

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
      assert.deepEqual([refused, value, value?.status, value?.outcome.class], [null, shown, status, code], turn);
      assert.deepEqual(callsOf(world, from).filter(each => ACTIVE.test(each) || each === 'reconciliation.run'), [], turn);
      assert.deepEqual(await standing(world, id), before, turn);
    }
  });
}

test('buy with a purchase ID and the public resume stay closed', async t => {
  const { world, anchored: { id } } = await open(t), before = await standing(world, id), from = world.events.length;
  assert.equal((await settle(world.buyer.resume({ purchaseId: id }))).code, 'resume_unbuilt');
  assert.equal((await settle(world.buyer.buy({ purchaseId: id }))).code, 'buy_input_invalid');
  assert.deepEqual(callsOf(world, from), []);
  assert.deepEqual(await standing(world, id), before);
});
