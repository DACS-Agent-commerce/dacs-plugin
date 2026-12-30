// Two servers of one wallet around an order whose process ends between the client's save of the receipt and the server's own entry: one that was
// open before that and stays open, and two that start on the same files afterwards. The purchase that ends runs in a process of its own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFactoryWorld, settle } from '../helpers/factory-world.mjs';
import { answerOf, entryOf, journalOf, killedAt, movableClock, nothingMore, openKilled, purchasesOf, rowOf, sentOf, takeLockAway } from '../helpers/order-saved-world.mjs';

/** A server that is open while the purchase of another process on the same files is killed at `moment`. Its clock then goes on by `minutes`. */
async function openBeside(t, moment, minutes) {
  const pass = movableClock(t), w = await createFactoryWorld(t, { startAt: Date.now() }), { adapter } = await w.factory.get();
  const { node, blocks } = await killedAt(t, moment, w.saved());
  Object.assign(w.node, node);
  w.saved().blocks.push(...blocks);
  takeLockAway(w);
  pass(minutes);
  const [{ id }, ...others] = purchasesOf(w);
  assert.deepEqual([others, journalOf(w).entries, sentOf(w)], [[], {}, ['order']]);
  return { w, id, pass, buyNew: () => settle(adapter.buy({ ...w.request, newPurchase: true })) };
}

test('a server that was open all the time enters the order of an ended process before it starts another purchase, and not while a stop is there', async t => {
  const { w, id, pass, buyNew } = await openBeside(t, 'receipt', 3), none = nothingMore(w);
  w.raise('STOP in the state folder');
  assert.equal((await buyNew()).code, 'writes_stopped');
  assert.deepEqual([journalOf(w).entries, rowOf(w, id), w.effects()], [{}, null, none]);
  w.clear('STOP in the state folder');

  const entry = entryOf(purchasesOf(w)[0]);
  assert.equal((await buyNew()).code, 'unpaid_purchase_account_limit', 'the first order is still open');
  assert.deepEqual([journalOf(w).entries, rowOf(w, id), w.effects(), w.links], [{ [id]: entry }, entry, none, []]);
  pass(45);
  const { code, value } = await buyNew();
  // DECIDED (on the later list): a stop right after the receipt was saved stays held for now.
  assert.deepEqual([code, value?.status, value?.outcome?.class, value?.outcome?.code], [null, 'agreement_pending', 'unknown', 'buyer_operation_refused'], JSON.stringify(value));
  assert.deepEqual([purchasesOf(w)[0].status, journalOf(w).entries[id]], ['agreement_pending', entry]);
  assert.deepEqual([w.sigs.transactions, sentOf(w)], [0, ['order']]);
});

test('a server that was open all the time ends an order whose time is over, enters it, and starts another purchase in the same call', async t => {
  const { w, id, buyNew } = await openBeside(t, 'entry', 45), entry = entryOf(purchasesOf(w)[0]), { code, value } = await buyNew();
  assert.deepEqual([code, value?.status], [null, 'settled_verified'], JSON.stringify(value));
  assert.deepEqual([purchasesOf(w)[0].status, journalOf(w).entries[id], rowOf(w, id)], ['expired', { ...entry, payment: 'failed' }, entry]);
  assert.deepEqual([w.sigs.transactions, sentOf(w)], [2, ['order', 'order', 'native']]);
});

test('two servers that start on the files of an ended process enter its order once, and a later purchase pays once', async t => {
  const { w, id, pass } = await openKilled(t, 'entry'), calls = [await w.serverTools(), await w.serverTools()], entry = entryOf(purchasesOf(w)[0]);
  const both = async args => (await Promise.all(calls.map(call => call('dacs_buy', args)))).map(answerOf);
  const first = await both(w.request);
  assert.deepEqual([journalOf(w).entries, rowOf(w, id), w.effects(), w.links], [{ [id]: entry }, entry, nothingMore(w), []], JSON.stringify(first));
  pass(45);
  const next = answerOf(await calls[1]('dacs_buy', { ...w.request, new_purchase: true }));
  assert.equal(next.status, 'settled_verified', JSON.stringify(next));
  for (const { status } of await both({ purchaseId: id })) assert.equal(status, 'order_recorded_never_paid');
  for (const { status } of await both({ purchaseId: next.purchaseId })) assert.equal(status, 'settled_verified');
  assert.deepEqual([journalOf(w).entries[id], w.sigs.transactions, sentOf(w)], [{ ...entry, payment: 'failed' }, 2, ['order', 'order', 'native']]);
  for (const call of calls) await call.close();
});
