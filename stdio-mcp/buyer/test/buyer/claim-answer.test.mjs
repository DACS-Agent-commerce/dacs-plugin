// What a buyer reads while the wallet checks a saved order claim.
import assert from 'node:assert/strict';
import test from 'node:test';
import { endingTexts, KEPT, sayStart } from '../../src/outcomes.mjs';

const id = 'pur_' + '1'.repeat(16);
const operation = { id, status: 'cancelled', state: { protocol: { walletAnchor: {}, walletAnchorClaimed: true } } };
const view = { purchaseId: id, status: operation.status, outcome: { code: 'ended_record_unknown' }, message: `${endingTexts(id)[2]} ${KEPT}` };
const answer = state => sayStart(view, async () => ({ operation, ...state }));

for (const closed of [false, true]) test(`an ended purchase reports the check of its ${closed ? 'closed' : 'open'} unsent mark`, async () => {
  const slots = { useIntents: { [id]: { '1:anchor-create': { writeState: 'unsent', closed } } } };
  for (const check of [{ heldStep: 'anchor-readback-unavailable' }, { isUnchecked: true }]) {
    const { message } = await answer({ snapshot: slots, ...check });
    assert.match(message, /not known whether its order record was sent to the network/);
    assert.match(message, /seller was not paid/);
    assert.match(message, /restart this server and call dacs_buy with its purchase ID/);
    assert.ok(message.endsWith(KEPT));
  }
  assert.equal((await answer({ snapshot: slots, heldStep: null })).message,
    `Purchase ${id} has ended. Its order record was not sent to the network. The seller was not paid. ${KEPT}`);
});

test('an ended purchase with an open claim names what the buyer can check next', async () => {
  const snapshot = { useIntents: { [id]: { '1:anchor-create': { writeState: 'claimed', closed: false } } } };
  const { message } = await answer({ snapshot, heldStep: 'anchor-readback-unavailable' });
  assert.match(message, /not known whether its order record was sent to the network/);
  assert.match(message, /seller was not paid/);
  assert.match(message, /restart this server and call dacs_buy with its purchase ID/);
  assert.ok(message.endsWith(KEPT));
});
