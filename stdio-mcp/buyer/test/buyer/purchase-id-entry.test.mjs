// dacs_buy with a purchase ID alone, through the real server and the real purchase factory over a scripted node, Directory and seller.
// The saved purchase has a recorded order that is not paid. A server that starts after it holds the purchase, so a call with its ID shows it and asks,
// signs and sends nothing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { createFactoryWorld, observed } from '../helpers/factory-world.mjs';

const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { filesOf, GATES, watchPurchaseFiles, withFaults } = await import('../helpers/entry-gates.mjs');
const { KEPT } = await import('../../src/outcomes.mjs');
const { expectResult } = await import('../helpers/tool-client.mjs');

const UNSAVED = { purchaseId: 'pur_' + 'a'.repeat(16) }, ACTIVATED = Object.keys(GATES).filter(name => name !== 'activation');

/** A world with one purchase that was started and waits for its payment page, and no open factory. `hold` keeps the node's next answers back. */
async function startedWorld(t) {
  const state = { isCut: true, hold: null };
  const w = await createFactoryWorld(t, { chain(name) {
    if (!state.isCut && name === 'storage-program') throw new TypeError('order read unavailable');
  }, async onRead(name, world) {
    if (state.isCut && name === 'getNetworkParameters' && world.sellers.some(({ requests }) => requests.includes(DACS_SELLER_HTTP_PATHS.commitments))) throw new TypeError('fetch failed');
    if (state.hold) { state.hold.reached.resolve(); await state.hold.released.promise; }
  } });
  const { purchaseId, status } = await (await w.factory.get()).adapter.buy(w.request);
  await Promise.allSettled(w.visits);
  await w.factory.close();
  assert.equal(status, 'awaiting_approval');
  state.isCut = false;
  return { w, state, purchaseId, effects: () => ({ ...w.effects(), links: w.links.length }) };
}

/** How often each part of a purchase factory was built. */
const built = () => Object.fromEntries(Object.entries(observed.calls).map(([name, calls]) => [name, calls.length]));

/** The value of `promise`, or a failure after ten seconds. */
async function soon(promise, what) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(what + ' did not answer')), 10_000); })]); } finally { clearTimeout(timer); }
}

test('a purchase ID alone meets the checks of a Listing order in the same order, with the same refusals and before any wallet part is built', async t => {
  const { w, purchaseId, effects } = await startedWorld(t), seen = watchPurchaseFiles(t, w.keystorePath);
  const forms = { 'a new order': { ...w.request, new_purchase: true }, 'a repeated order': w.request, 'a saved ID': { purchaseId }, 'an unsaved ID': UNSAVED }, asked = [];
  const world = { env: w.env, stateDir: w.stateDir, options: { clock: w.clock.now, terminal: { acquire: () => assert.fail('no page is asked for') },
    runtimeDeps: { ...w.runtimeDeps, async fetchImpl(url) { asked.push(String(url)); throw new TypeError('fetch failed'); } } } };
  const before = { files: filesOf(w.dir), effects: effects(), built: built() };

  for (const [index, name] of ACTIVATED.entries()) for (const [which, faults] of [['alone', [name]], ['with every later one', ACTIVATED.slice(index)]]) await t.test(`${name} ${which}`, async () => {
    const { code } = GATES[name];
    await withFaults(faults, world, async call => {
      const answers = {};
      seen.take();
      for (const [form, args] of Object.entries(forms)) {
        answers[form] = await call('dacs_buy', args);
        // While the daily limit refuses, every order but a new one is looked up in the saved records, and a started purchase is shown as saved.
        if (name !== 'limit' || form === 'a new order') assert.deepEqual(seen.take(), { opened: [], databases: [] }, form);
      }
      const { 'a new order': fresh, 'a repeated order': repeated, 'a saved ID': saved, 'an unsaved ID': unsaved } = answers;
      assert.deepEqual([fresh.isError, fresh.structuredContent.code, unsaved.isError, unsaved.structuredContent.code], [true, code, true, code]);
      assert.deepEqual(saved, repeated);
      if (name === 'limit') assert.deepEqual([saved.structuredContent.purchaseId, saved.structuredContent.verified], [purchaseId, undefined]);
      else assert.deepEqual([repeated, unsaved], [fresh, fresh]);
    });
    assert.deepEqual({ files: filesOf(w.dir), effects: effects(), built: built() }, before);
    assert.deepEqual(asked, []);
  });

  await t.test('and without a fault the same request asks the node, so the notes above do see one', async () => {
    seen.take();
    await withFaults([], world, async call => expectResult(await call('dacs_buy', { purchaseId }), { code: 'testnet_admission_refused' }, true));
    assert.ok(asked.length > 0);
    assert.ok(seen.take().opened.includes(w.keystorePath));
  });
});

test('orders of both forms at the same time share one purchase factory, and a status answers while that factory is being built', async t => {
  const { w, state, purchaseId, effects } = await startedWorld(t), done = effects(), asked = [];
  const listing = ['dacs_buy', w.request], saved = ['dacs_buy', { purchaseId }];
  observed.change.createBuyerAdapter = (real, ...parts) => {
    const adapter = real(...parts), note = name => (...given) => { asked.push([name, ...given]); return adapter[name](...given); };
    return Object.freeze({ ...adapter, buy: note('buy'), resume: note('resume') });
  };
  for (const [name, order] of [['the Listing first', [listing, saved]], ['the purchase ID first', [saved, listing]]]) await t.test(name, async () => {
    const before = built(), added = part => built()[part] - before[part], ended = [];
    asked.length = 0;
    const hold = state.hold = { reached: Promise.withResolvers(), released: Promise.withResolvers() }, call = await w.serverTools();
    let answers;
    try {
      const running = order.map(([tool, args]) => call(tool, args).finally(() => ended.push(args)));
      answers = Promise.all(running);
      answers.catch(() => {});
      await soon(hold.reached.promise, 'the node');
      const shown = await soon(call('dacs_purchase_status', { purchaseId }), 'the status of a saved purchase');
      assert.deepEqual([shown.structuredContent.purchaseId, shown.structuredContent.status, shown.structuredContent.verified], [purchaseId, 'awaiting_approval', false], inspect(shown));
      expectResult(await soon(call('dacs_purchase_status', UNSAVED), 'the status of an unknown purchase'), { code: 'purchase_not_found' }, true);
      // Both orders still wait for the factory, which has no wallet part yet.
      assert.deepEqual([ended, asked, added('createKeystoreWalletActions'), added('createBuyerAdapter')], [[], [], 0, 0]);
    } finally { state.hold = null; hold.released.resolve(); }
    const byForm = new Map(order.map((each, index) => [each, index])), given = await answers;

    const repeated = given[byForm.get(listing)].structuredContent;
    assert.deepEqual([repeated.purchaseId, repeated.status, repeated.verified], [purchaseId, 'awaiting_approval', undefined], inspect(repeated));
    // The purchase ID reaches the purchase itself, which is held with its amount.
    const continued = given[byForm.get(saved)], view = continued.structuredContent;
    expectResult(continued, view);
    const RECORDED_HELD = 'The order was recorded. The seller was not paid. After the deadline, a request for the same Listing can end this purchase.';
    assert.deepEqual([view.purchaseId, view.status, view.verified, view.outcome, view.next, view.message],
      [purchaseId, 'awaiting_approval', undefined, { class: 'unknown', code: 'purchase_reconciliation_incomplete', retry: 'none', transportInvoked: null }, 'none', `${RECORDED_HELD} ${KEPT}`], inspect(view));
    // A later order of each form uses the same factory again and gets the same answer.
    for (const each of order) assert.deepEqual(await call(...each), given[byForm.get(each)]);
    assert.deepEqual([added('createKeystoreWalletActions'), added('createBuyerAdapter')], [1, 1]);
    // Only the first order of each form hears that its own call opened the factory.
    const buy = isJustOpened => ['buy', { ...w.request, newPurchase: false }, { isJustOpened }], resume = isJustOpened => ['resume', { purchaseId }, { isJustOpened }];
    assert.deepEqual(asked.toSorted(([a], [b]) => a.localeCompare(b)), [buy(true), buy(false), resume(true), resume(false)]);
    assert.deepEqual(effects(), done);
    await w.closeServer();
  });
});
