import assert from 'node:assert/strict';
import test from 'node:test';
import { issuance, snapshot } from '../helpers/issuance-client.mjs';
import { createAnchoredTemplate, openFromTemplate } from '../helpers/pay-world.mjs';

const { OperationError, PURCHASE_STATUS_HELP } = await import('@kynesyslabs/dacs-client');
const { sayStart, ownStartTexts } = await import('../../src/outcomes.mjs');
const id = 'pur_0000000000000001';
const pending = 'This call paid nothing. The purchase could not be ended yet. To try again, call dacs_buy with this purchase ID.';
const issuedEntry = 'The payment outcome is unknown. This wallet stays blocked. The reserved amount still counts toward the daily limit. Keep the saved records and check again with dacs_buy and this purchase ID. Do not pay again. You can buy other items with another wallet.';
const unknown = 'The payment status is unknown. All reserved amounts stay held.';
const view = { purchaseId: id, status: 'order_recorded_never_paid', labels: { status: 'Order recorded' },
  outcome: { class: 'unknown', code: 'purchase_release_unproven' } };

test('An unavailable journal retains the status and label of the incoming view', async () => {
  const result = await sayStart(view, () => { throw new Error('unreadable'); });
  assert.deepEqual([result.status, result.labels.status, result.message], [view.status, view.labels.status, unknown]);
});

for (const state of ['missing', 'approved', 'issued', 'entry']) test(`Recorded order with payment record state ${state} uses the saved status and label`, async () => {
  const operation = { id, status: state === 'approved' ? 'payment_handoff' : 'awaiting_approval', state: { protocol: { agreement: { anchorReceipt: {} } } } };
  const slot = ['missing', 'entry'].includes(state) ? {} : { '2:payment': { writeState: state } };
  const result = await sayStart(view, () => ({ operation, history: [], snapshot: {
    useIntents: { [id]: slot }, entries: { [id]: state === 'entry' ? { payment: 'issued' } : {} },
  } }));
  assert.equal(result.status, operation.status);
  assert.equal(result.labels.status, PURCHASE_STATUS_HELP[operation.status]);
  assert.equal(result.message, state === 'entry' ? issuedEntry : state === 'issued' ? unknown : pending);
  assert.deepEqual(ownStartTexts(result), [result.message]);
});

let template;
for (const [reason, sentence, ending = sentence] of [
  ['paid_approval_stale', /The network fee changed three times/],
  ['purchase_charge_cap', /Network fees have risen/],
  ['wallet_lane_mismatch', /^The payment was not signed or sent\.$/, /No payment was signed or sent\./],
]) test(`The recorded ending includes the reason for ${reason}`, async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  issuance.read = () => snapshot(anchored.operation);
  world.on('wallet.preparePaidWrite', () => { throw new OperationError(reason, reason); });
  const { value } = await world.pay(anchored), { id } = anchored;
  assert.equal(value.outcome.cause, reason);
  assert.match(value.message, sentence);
  const result = await sayStart(value, async () => ({ operation: world.readers.operation(id), history: world.readers.history(id), snapshot: await world.journal.read() }));
  assert.match(result.message, ending);
  assert.match(result.message, /recorded but never paid/);
  assert.match(result.message, /order fee counts toward the daily limit for the day it was reserved/);
  assert.deepEqual([world.count('service.cancel'), world.node.broadcasts], [1, 0]);
});
