// The status of a purchase over a plain HTTP node address, through the real server and the real purchase factory: it shows what is saved, and it proves,
// frees and changes nothing. Over HTTPS the same purchases go on, which shows that there was something to prove and to free. Both purchase switches are
// open in this file.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.NODE_ENV = 'test';
const { entry } = await import('../helpers/keystore-entry-hook.mjs');
const { construction } = await import('../helpers/construction-observer-hook.mjs');
const { createFactoryWorld, RPC_URL, settle } = await import('../helpers/factory-world.mjs');
const { countRequests, effectsOf } = await import('../helpers/world-effects.mjs');
const { amountsOf, BOTH_HELD, countedOf, hiddenPayment, journalOf, movableClock, savedFiles, WITHOUT_RESULT } = await import('../helpers/purchase-rows.mjs');

/** The address of the same chain over plain HTTP. */
const PLAIN = { chainRpcUrl: RPC_URL.replace('https:', 'http:') };

/** A world whose node hides a sent payment until `show()`. `effects()` counts what happened in it so far. */
async function countedWorld(t) {
  const clock = movableClock(t), asked = countRequests(), hidden = hiddenPayment(), w = await createFactoryWorld(t, { directory: asked.directory, chain: asked.chain, onRead: hidden.onRead });
  return { ...w, move: clock.move, show: hidden.show, effects: () => effectsOf(w, { entry, asked }) };
}
/** A server on a plain HTTP address shows the purchase twice, with its saved status and as unknown. From its start to its end it asks, opens and writes nothing. */
async function assertOnlyShown(w, { purchaseId, status }) {
  const files = savedFiles(w), effects = w.effects(), debits = w.reserved(), journal = journalOf(w);
  assert.deepEqual(countedOf(w, purchaseId), BOTH_HELD);
  construction.clear();
  const call = await w.serverTools(PLAIN);
  for (const turn of [1, 2]) {
    const { isError, structuredContent: view } = await call('dacs_purchase_status', { purchaseId });
    assert.deepEqual([isError ?? false, view.purchaseId, view.status, view.outcome?.class, view.verified], [false, purchaseId, status, 'unknown', false], `${turn} ${JSON.stringify(view)}`);
  }
  await call.close();
  assert.deepEqual([w.effects(), construction.gets, construction.calls], [effects, [], []]);
  assert.deepEqual([savedFiles(w), w.reserved(), journalOf(w)], [files, debits, journal]);
}
/** What `dacs_buy` with the purchase ID alone answers over HTTPS. The person is asked nothing, and nothing is signed or sent. */
async function continueOverHttps(w, purchaseId) {
  const did = () => { const { openings, pages, messageSignatures, transactionSignatures, broadcasts } = w.effects(); return { openings, pages, messageSignatures, transactionSignatures, broadcasts }; };
  const before = did(), call = await w.serverTools(), { structuredContent: view } = await call('dacs_buy', { purchaseId });
  await call.close();
  assert.deepEqual([view.purchaseId, did()], [purchaseId, before], JSON.stringify(view));
  return view;
}

test('a status read over plain HTTP never releases a hold', async t => {
  await t.test('of a purchase whose time ran out before its order was signed', async t => {
    const w = await countedWorld(t), { adapter, readers } = await w.factory.get();
    w.sellers.at(-1).describe({ ready: false });
    const { value: open, error } = await settle(adapter.buy(w.request));
    assert.deepEqual([open?.status, open?.outcome.code], ['agreement_pending', 'seller_not_ready'], error?.stack ?? JSON.stringify(open));
    w.move(Date.parse(readers.operation(open.purchaseId).expiresAt) - w.clock.now() + 1);
    await w.factory.close();
    await assertOnlyShown(w, open);

    // Over HTTPS the purchase ends, and both amounts are freed once.
    const { status } = await continueOverHttps(w, open.purchaseId), freed = amountsOf(w, open.purchaseId);
    assert.deepEqual([status, freed.map(({ stage, released, settlements }) => [stage, released, settlements.length])], ['expired', [['anchor', true, 1], ['payment', true, 1]]]);
    await continueOverHttps(w, open.purchaseId);
    assert.deepEqual(amountsOf(w, open.purchaseId), freed);
  });
  await t.test('of a payment without a result', async t => {
    const { w, sent } = await sentPayment(t);
    await assertOnlyShown(w, sent);
    const { outcome } = await continueOverHttps(w, sent.purchaseId);
    assert.deepEqual([outcome.class, countedOf(w, sent.purchaseId)], ['unknown', BOTH_HELD], 'over HTTPS it is read, and it stays held');
  });
});

test('a status read over plain HTTP never counts as proof of payment', async t => {
  const { w, sent } = await sentPayment(t);
  // From here on the node says that the payment is final.
  w.show();
  await assertOnlyShown(w, sent);
  const { status } = await continueOverHttps(w, sent.purchaseId), [, payment] = amountsOf(w, sent.purchaseId);
  assert.deepEqual([status, payment.settlements.length, payment.settlements[0]?.retained], ['settled_verified', 1, payment.parts], 'over HTTPS the same payment is settled once');
});

/** A world with one payment that was sent and has no result yet. */
async function sentPayment(t) {
  const w = await countedWorld(t), { value: sent, error } = await settle((await w.factory.get()).adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  assert.deepEqual([sent?.outcome.class, WITHOUT_RESULT.includes(sent?.status), w.node.broadcasts], ['unknown', true, 2], error?.stack ?? JSON.stringify(sent));
  await w.factory.close();
  return { w, sent };
}
