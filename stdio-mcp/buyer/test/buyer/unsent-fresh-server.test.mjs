// What a server that has just started says about an ended purchase whose order record is saved as never sent, before and after it opened its
// purchase part. The factory, the client and the server are the real ones. Only the node, the Directory and the seller are doubles.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFactoryWorld } from '../helpers/factory-world.mjs';
import { unsentText } from '../helpers/start-answers.mjs';

const { KEPT } = await import('../../src/outcomes.mjs');
const { closeSlots } = await import('../../src/approval-records.mjs');
const { createPurchaseJournal } = await import('../../src/journal.mjs');

test('a server that has just started says that an order record is not known yet until its purchase part has checked the wallet history', async t => {
  // The second page asks about the order record. After it the client reads the height once more, right before the key signs the record.
  let isShown = false;
  const w = await createFactoryWorld(t, { answer: ({ number }) => { isShown ||= number === 2; return 'approve'; },
    chain: name => isShown && name === 'getLastBlockNumber' ? new Response('', { status: 503 }) : null });
  const asking = call => async (name, input) => JSON.parse((await call(name, input)).content[0].text), first = asking(await w.serverTools()), { purchaseId } = await first('dacs_buy', w.request);
  const notSent = `${unsentText(purchaseId)} ${KEPT}`, unchecked = `Purchase ${purchaseId} has ended. The seller was not paid. It is not known yet whether its order record was sent to the network. ${KEPT}`;
  const status = async ask => { const { status: state, message } = await ask('dacs_purchase_status', { purchaseId }); return [state, message]; };
  assert.deepEqual(await status(first), ['cancelled', notSent]);
  await w.closeServer();
  // The approval of the order record is closed as the reconciliation closes it, after its last look at the wallet history.
  const journal = createPurchaseJournal({ keystorePath: w.keystorePath });
  await journal.withLock(owner => journal.updateApprovals(owner, section => closeSlots(section, { purchaseId, approval: 1, closedRevision: journal.liveView().revision + 1 }), undefined, purchaseId));
  const slot = (await journal.read()).useIntents[purchaseId]['1:anchor-create'];
  assert.deepEqual([slot.writeState, slot.closed], ['unsent', true]);
  const next = asking(await w.serverTools()), sent = w.effects();
  assert.deepEqual(await status(next), ['cancelled', unchecked]);
  assert.deepEqual(w.effects(), sent);
  // A repeat opens the purchase part, which reads every purchase back first.
  assert.equal((await next('dacs_buy', { purchaseId })).message, notSent);
  assert.deepEqual(await status(next), ['cancelled', notSent]);
  assert.deepEqual([w.sigs.transactions, w.node.confirms, w.node.broadcasts], [0, 0, 0]);
});
