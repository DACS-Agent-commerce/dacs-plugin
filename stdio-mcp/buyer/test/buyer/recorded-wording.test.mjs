import assert from 'node:assert/strict';
import test from 'node:test';
import { issuance, snapshot } from '../helpers/issuance-client.mjs';
import { createAnchoredTemplate, createPayWorld, HOUR, LISTING_ID, openFromTemplate, START } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { APPROVAL_TIME_HELD_TEXT } = await import('../../src/engine-pay.mjs');
const { FEE_CHANGED_TEXT, KEPT, ownStartTexts, sayStart } = await import('../../src/outcomes.mjs');
const order = { operationId: 'pur_0000000000000001', listingId: LISTING_ID, version: 1, payment: 'paid' };
let template;

test('Pending ending wording distinguishes an order that already ended', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const { id, operation } = anchored;
  issuance.read = () => snapshot(operation);
  world.advance(31 * 60_000);
  world.on('service.cancel', async run => {
    try { return await run(); } finally {
      world.on('readers.operation', read => ({ ...read(), termsHash: 'b'.repeat(64) }));
    }
  });
  const result = await world.buyer.resume({ purchaseId: id });
  assert.equal(result.outcome.class, 'unknown');
  assert.equal(result.outcome.code, 'purchase_release_unproven');
  const shown = await sayStart(result, async () => ({ operation: world.readers.operation(id), history: world.readers.history(id), snapshot: await world.journal.read() }));
  assert.equal(shown.message, 'This call paid nothing. The purchase has already ended, but closing it is not finished yet. Try again with its purchase ID.');
  assert.deepEqual(ownStartTexts(shown), [shown.message]);

  const stopped = { ...result, outcome: { class: 'held', code: 'writes_stopped', retry: 'none', transportInvoked: null } };
  const shownStopped = await sayStart(stopped, async () => ({ operation: world.readers.operation(id), history: world.readers.history(id), snapshot: await world.journal.read() }));
  assert.equal(shownStopped.message, 'Purchases are stopped. This call paid nothing. The purchase has already ended, but closing it is not finished yet. Try again with its purchase ID.');
});

test('Recorded ending for changed network fees states the unsigned payment once', async t => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)));
  const { id, operation } = anchored;
  issuance.read = () => snapshot(operation);
  world.on('wallet.preparePaidWrite', () => { throw new OperationError('paid_approval_stale', 'paid_approval_stale'); });
  const { value } = await world.pay(anchored);
  assert.equal(value.outcome.cause, 'paid_approval_stale');
  const shown = await sayStart(value, async () => ({ operation: world.readers.operation(id), history: world.readers.history(id), snapshot: await world.journal.read() }));
  assert.ok(shown.message.startsWith(`The network fee changed three times before the payment was sent. The order for purchase ${id} was recorded but never paid.`));
  assert.equal(shown.message.includes('The payment was not signed or sent.'), false);
  assert.equal(shown.message.split('No payment was signed or sent.').length - 1, 1);
  assert.ok(FEE_CHANGED_TEXT.endsWith('The payment was not signed or sent.'));
});

test('Start submit attaches a refusal code when the prepared write is no longer unused during review', async t => {
  const world = await createPayWorld(t, { serviceMethods: { acknowledgePaidOrders() {} } });
  world.on('service.prepare', async run => ({ ...await run(), openPaidOrders: [] }));
  let used = false;
  world.on('guard.retained', async run => {
    if (used) return { writeState: 'issued', originalRequest: null };
    return run();
  });
  world.on('service.agreementSubmit', run => {
    if (!world.pages.some(p => p.kind === 'anchor')) return run();
    used = true;
    throw new OperationError('open_paid_order', 'open_paid_order', { openPaidOrders: [order] });
  });
  const res = await world.buy();
  assert.equal(res.value?.outcome.class, 'unknown');
  assert.equal(res.value?.outcome.code, 'approval_write_spent');
  assert.equal(world.pages.filter(p => p.html.includes('Open orders changed')).length, 0);
  assert.equal(world.count('service.cancel'), 0);
  assert.equal(world.node.broadcasts, 0);
});

test('Restarted approval hold message tells the person to retry after expiry', async t => {
  const expected = "This purchase is held because the program was restarted and can't prove that your approval is still inside its five minutes. This call paid nothing. This call could not end the purchase. Try again with its purchase ID after the saved approval or purchase expires.";
  assert.equal(APPROVAL_TIME_HELD_TEXT, expected);
  const first = await createPayWorld(t, { startAt: START });
  const anchored = await first.startAnchored(), { id, operation } = anchored;
  first.on('service.approve', () => { throw new OperationError('rpc_unavailable', 'rpc_unavailable'); });
  await first.pay(anchored);
  const approvedAt = Date.parse(JSON.parse((await first.saved(id)).approval2.binding).challenge.issuedAt);
  await first.close();

  const restarted = await createPayWorld(t, { home: first.home, startAt: approvedAt + 60_000, allowAnchorHold: true });
  issuance.read = () => snapshot(operation);
  const held = await restarted.buyer.resume({ purchaseId: id });
  assert.equal(held.outcome.class, 'unknown');
  assert.equal(held.outcome.code, 'unavailable');
  assert.equal(held.message, `${expected} ${KEPT}`);
  assert.equal(restarted.count('service.cancel'), 0);

  const { connectTools, expectResult } = await import('../helpers/tool-client.mjs');
  const { createBuyerServer } = await import('../../src/server.mjs');
  const call = await connectTools(t, createBuyerServer({
    buyer: restarted.buyer, directoryClient: { search: assert.fail }, getListing: assert.fail, projectListing: assert.fail,
  }));
  const toolAnswer = await call('dacs_buy', { purchaseId: id });
  expectResult(toolAnswer, {
    ...held,
    labels: { ...held.labels, status: 'Open the approval link to review the exact terms before you approve the payment. If the link is gone, call dacs_buy with this purchase ID to look it up. Do not buy again.' },
  });

  restarted.advance(HOUR);
  const ended = await restarted.buyer.resume({ purchaseId: id });
  assert.equal(ended.status, 'order_recorded_never_paid');
  assert.equal(restarted.count('service.cancel'), 1);
});
