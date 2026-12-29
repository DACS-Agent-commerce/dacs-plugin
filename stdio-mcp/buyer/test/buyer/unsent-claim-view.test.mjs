// An approved order record that the client refuses right before its signature: what every answer about that purchase says, over the real
// purchase factory, the real client and the real server. Only the node, the Directory and the seller are doubles.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFactoryWorld } from '../helpers/factory-world.mjs';
import { unsentText } from '../helpers/start-answers.mjs';

const { KEPT } = await import('../../src/outcomes.mjs');
const { createPurchaseJournal } = await import('../../src/journal.mjs');

test('an approved purchase whose order record was refused before its signature says that the record was not sent, and both amounts stay', async t => {
  // The second page asks about the order record. After it the client reads the height once more, right before the key signs the record.
  let isShown = false, heights = 0;
  const w = await createFactoryWorld(t, { answer: ({ number }) => { isShown ||= number === 2; return 'approve'; },
    chain: name => isShown && name === 'getLastBlockNumber' && ++heights ? new Response('', { status: 503 }) : null });
  const call = await w.serverTools(), ask = async (name, input) => JSON.parse((await call(name, input)).content[0].text), first = await ask('dacs_buy', w.request), { purchaseId } = first;
  assert.ok(heights > 0, 'the height was asked for after the page was shown');
  assert.deepEqual([w.sigs.transactions, w.node.confirms, w.node.broadcasts], [0, 0, 0]);
  const slot = (await createPurchaseJournal({ keystorePath: w.keystorePath }).read()).useIntents[purchaseId]['1:anchor-create'];
  assert.equal(slot.writeState, 'unsent');
  // A repeat finds the order plan still open, because the height cannot be read, so it also says that the wallet stays blocked.
  const said = unsentText(purchaseId), blocked = 'This wallet stays blocked until the client closes the order plan. Check again with dacs_buy and this purchase ID. You can buy with another wallet.';
  for (const [when, view, message] of [['the purchase', first, `${said} ${KEPT}`], ['its status', await ask('dacs_purchase_status', { purchaseId }), `${said} ${KEPT}`],
    ['a repeat', await ask('dacs_buy', { purchaseId }), `${said} ${blocked} ${KEPT}`]]) {
    assert.deepEqual([view.purchaseId, view.status, view.message], [purchaseId, 'cancelled', message], when);
  }
  assert.deepEqual(w.reserved().map(({ stage, released }) => [stage, released]).sort(), [['anchor', false], ['payment', false]]);
  assert.deepEqual([w.sigs.transactions, w.node.confirms, w.node.broadcasts], [0, 0, 0]);
});
