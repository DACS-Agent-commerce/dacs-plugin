import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld } from '../helpers/pay-world.mjs';
import { connectTools } from '../helpers/tool-client.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { KEPT, ownStartTexts, toolRefusal } = await import('../../src/outcomes.mjs');
const { toToolResult } = await import('../../src/seller-output.mjs');
const { createBuyerServer } = await import('../../src/server.mjs');

const expectedMessage = (id, expiresAt) =>
  `Purchase ${id} is waiting for its payment approval until ${expiresAt} (UTC), so no other purchase can start yet. ` +
  `The order record fee was spent, and nothing was paid to the seller. Ordering the same Listing after ${expiresAt} (UTC) ends it. ${KEPT}`;

test('account limit refusal names one open awaiting_approval order with its id, end time, and how to end it', async t => {
  const world = await createPayWorld(t);
  const { id, operation } = await world.startAnchored();
  assert.equal(operation.status, 'awaiting_approval');
  let thrown = null;
  const fail = async () => { throw thrown ?? new Error('not used'); };
  const call = await connectTools(t, createBuyerServer({
    buyer: { buy: fail, resume: fail, status: fail },
    directoryClient: { search: fail }, getListing: fail, projectListing: fail,
  }));
  const told = async error => {
    thrown = error;
    const { isError, structuredContent } = await call('dacs_buy', world.requestOf());
    assert.equal(isError, true);
    return structuredContent;
  };
  world.on('service.prepare', async () => { throw new OperationError('unpaid_purchase_account_limit', 'words of the client'); });
  const error = await world.buyer.buy(world.requestOf(undefined, { newPurchase: true })).then(() => null, refused => refused);
  assert.equal(error?.code, 'unpaid_purchase_account_limit');
  const own = { code: 'purchase_in_progress', blockingPurchaseId: id, message: expectedMessage(id, operation.expiresAt) };
  assert.deepEqual(await told(error), own);
  // Copied or forged answers with the same words never keep the message.
  assert.deepEqual(await told(new OperationError(error.code, own.message)), { code: 'buyer_operation_refused' });
  assert.deepEqual(await told(Object.assign(new Error(own.message), own, { answerClass: 'definite' })), { code: 'buyer_operation_refused' });
  const refusal = toolRefusal(error);
  const project = value => toToolResult('dacs_buy', value, { isError: true, ownTexts: ({ source }) => ownStartTexts(source) }).structuredContent;
  assert.deepEqual(project(refusal), own);
  assert.deepEqual(project({ ...refusal, blockingPurchaseId: `pur_${'c'.repeat(16)}` }), { code: 'purchase_in_progress' });
});

test('account limit refusal stays unnamed once a payment lane was issued', async t => {
  const world = await createPayWorld(t);
  const { id, operation } = await world.startAnchored();
  world.on('readers.operation', run => {
    const current = run();
    if (current?.id !== id) return current;
    const copy = structuredClone(current);
    copy.state.protocol.nativePaymentLaneIssued = true;
    return copy;
  });
  world.on('service.prepare', async () => { throw new OperationError('unpaid_purchase_account_limit', 'words of the client'); });
  const error = await world.buyer.buy(world.requestOf(undefined, { newPurchase: true })).then(() => null, refused => refused);
  assert.equal(error?.code, 'unpaid_purchase_account_limit');
  assert.equal(operation.status, 'awaiting_approval');
  assert.deepEqual(toolRefusal(error), { code: 'unpaid_purchase_account_limit' });
});
