// The stop file before and during the read of a payment that was sent, over the whole server.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFactoryWorld, forget, observed } from '../helpers/factory-world.mjs';

const PAYMENT_READS = ['getTransactionStatus', 'getTxByHash'], OUT = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'], STOP = 'STOP in the state folder';
test.beforeEach(forget);

const journalOf = w => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'));
const paymentRow = (w, id) => w.reserved().find(row => row.purchaseId === id && row.stage === 'payment');
/** The content of every file of the world, except a stop file. */
const filesOf = w => Object.fromEntries(readdirSync(w.dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
  .filter(path => !Object.values(w.markers).includes(path)).sort().map(path => [path, readFileSync(path).toString('base64')]));

/** A payment that was sent once by the server and has no result yet. `show(work)` makes the node show it and runs `work` at each read of it. */
async function payWithoutResult(t) {
  let onRead = null;
  const w = await createFactoryWorld(t, { onRead(name, world) {
    if (world?.node.broadcasts !== 2 || !PAYMENT_READS.includes(name)) return;
    if (!onRead) throw new TypeError('fetch failed');
    onRead();
  } });
  const call = await w.serverTools(), { structuredContent: view } = await call('dacs_buy', w.request);
  await Promise.allSettled(w.visits);
  assert.ok(OUT.includes(view.status), JSON.stringify(view));
  return { w, call, id: view.purchaseId, sent: w.effects(), show(work = () => {}) { onRead = work; } };
}
/** The journal has the payment as done, and the ledger counts its whole amount, once. */
function assertSettledOnce(w, id) {
  const row = paymentRow(w, id);
  assert.deepEqual([journalOf(w).entries[id].payment, row.settlements.length, row.settlements[0]?.retained], ['done', 1, row.parts]);
}
const assertStopped = ({ isError, structuredContent }) => assert.deepEqual([isError, structuredContent.code], [true, 'writes_stopped']);

test('with a stop file from before the start nothing is opened, read, asked, signed or written, and the opening after its removal saves the payment as paid', async t => {
  const { w, id, sent, show } = await payWithoutResult(t);
  await w.closeServer();
  show();
  const built = observed.calls.buildPurchaseService.length;
  for (const name of Object.keys(w.markers)) {
    w.raise(name);
    const call = await w.serverTools(), before = filesOf(w), reads = w.node.reads;
    assertStopped(await call('dacs_buy', w.request));
    assert.deepEqual([w.node.reads, observed.calls.buildPurchaseService.length, w.effects()], [reads, built, sent], name);
    assert.deepEqual(filesOf(w), before, name);
    assert.equal(existsSync(`${w.keystorePath}.purchase-lock`), false);
    await w.closeServer();
    w.clear(name);
  }
  const call = await w.serverTools(), { structuredContent: view } = await call('dacs_buy', w.request);
  assert.deepEqual([view.purchaseId, view.status], [id, 'settled_verified']);
  assertSettledOnce(w, id);
  assert.deepEqual(w.effects(), sent);
});

for (const [name, reopen] of Object.entries({
  'an opening': async w => { await w.closeServer(); return w.serverTools(); },
  'a repeat': async (_w, call) => call,
})) test(`a stop that comes while ${name} reads a payment leaves the proven payment saved, and the seller is asked nothing`, async t => {
  const { w, call: first, id, sent, show } = await payWithoutResult(t), call = await reopen(w, first);
  const status = async ask => { const { structuredContent: { status: saved, outcome } } = await ask('dacs_purchase_status', { purchaseId: id }); return [saved, outcome.class, outcome.code, outcome.retry]; };
  // The mark that the stop leaves on the purchase stays after the stop. It is about the seller's part, and the payment is saved beside it.
  const paid = ['settled_verified', 'suspended', 'writes_stopped', 'none'];
  show(() => w.raise(STOP));
  assertStopped(await call('dacs_buy', w.request));
  assert.deepEqual(await status(call), paid);
  assert.deepEqual([paymentRow(w, id).released, w.effects()], [false, sent], 'the amount stays held, and nothing was sent, signed or asked');
  await w.closeServer();

  show();
  w.clear(STOP);
  const later = await w.serverTools(), { structuredContent: view } = await later('dacs_buy', w.request);
  assert.deepEqual([view.purchaseId, view.status], [id, 'settled_verified']);
  assert.deepEqual(await status(later), paid);
  assertSettledOnce(w, id);
  assert.deepEqual(w.effects(), sent);

  // The mark does not hold the wallet: another purchase gets its page, and its Start begins.
  const pages = w.links.length, { isError, structuredContent: other } = await later('dacs_buy', { ...w.request, new_purchase: true });
  assert.notEqual(other.purchaseId, id);
  assert.deepEqual([isError ?? false, w.links.length > pages, other.approvals?.[1]], [false, true, 'approved'], JSON.stringify(other));
});
