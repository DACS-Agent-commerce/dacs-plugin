import './helpers/lift-purchase-hold.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const { toolRaw } = await import('./helpers/flows.mjs');
const { committedOrder, newLink } = await import('./helpers/relinked-purchase-world.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');

const LINK_CHANGED_TEXT = 'This purchase is on hold because the wallet link has changed. Do not pay again.';

for (const status of ['awaiting_approval', 'approved']) {
  test(`chat reports a changed wallet link for ${status} without a restart`, async (t) => {
    const w = await startToDeliveryWorld(t);
    const order = await committedOrder(w, `link-changed-${status}`, status);
    const before = w.h.app.services.purchases.status(w.buyer.accountId, order.id);
    assert.equal(before.recoveryHeld, false);
    assert.equal(before.linkChanged, false);

    await newLink(w);
    const after = w.h.app.services.purchases.status(w.buyer.accountId, order.id);
    assert.equal(after.recoveryHeld, false);
    assert.equal(after.linkChanged, true);

    const chat = (await toolRaw(w.h, w.buyer.user, 'get_purchase_status', { operationId: order.id })).structuredContent;
    assert.equal(chat.recoveryHeld, false);
    assert.equal(Object.hasOwn(chat, 'linkChanged'), false);
    assert.equal(Object.hasOwn(chat.terms, 'paymentPossibleUntil'), false);
    assert.equal(chat.next, LINK_CHANGED_TEXT);
    assert.equal(chat.protocol.next, LINK_CHANGED_TEXT);
  });
}
