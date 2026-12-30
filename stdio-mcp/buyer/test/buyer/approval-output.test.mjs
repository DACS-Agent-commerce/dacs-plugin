import assert from 'node:assert/strict';
import test from 'node:test';
import { connectOutputClient } from '../helpers/output-client.mjs';
import { createPayWorld } from '../helpers/pay-world.mjs';
import { expectResult } from '../helpers/tool-client.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { endingTexts } = await import('../../src/outcomes.mjs');
const { createBuyerServer } = await import('../../src/server.mjs');

for (const decision of ['Start unavailable', 'Pay unavailable', 'Pay declined', 'Pay expired']) {
  test(`${decision} preserves the spending total and a repeat adds no signature or send`, async t => {
    const start = decision === 'Start unavailable';
    const world = await createPayWorld(t, {
      answer(page, w) {
        if (page.kind !== 'pay-approval') return 'approve';
        if (decision === 'Pay expired') { w.advance(301_000); return 'leave'; }
        return 'deny';
      },
    });
    const server = createBuyerServer({ buyer: world.buyer, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail });
    const call = await connectOutputClient(t, server);
    const buy = () => call('dacs_buy', world.requestOf());
    const counts = () => [world.rig.counts().signatures, world.node.broadcasts, world.ledger.spentToday()];
    let atPage;
    world.on('page.prepare', (run, { card }) => {
      if (!(start ? card.headline.startsWith('START') : card.rows.some(([name, value]) => name === 'Approval' && value === 'Pay'))) return run();
      atPage = counts();
      if (decision.endsWith('unavailable')) throw new OperationError('approval_terminal_unavailable', 'private page detail');
      return run();
    });
    const first = await buy(), { id } = world.newest();
    assert.ok(atPage);
    assert.deepEqual(atPage.slice(0, 2), start ? [0, 0] : [1, 1]);
    assert.deepEqual(counts(), atPage);
    if (start) {
      expectResult(first, { code: 'buyer_operation_refused' }, true);
      assert.equal(world.newest().status, 'agreement_pending');
      assert.equal(atPage[2], 0n);
    } else {
      const shown = first.structuredContent;
      expectResult(first, shown);
      assert.equal(shown.outcome.code, 'order_recorded_never_paid');
      assert.equal(shown.message, `${endingTexts(id)[1]} The order fee counts toward the daily limit for the day it was reserved. The amount reserved for payment still counts toward the limit for the day it was reserved.`);
      assert.ok(world.newest().state.protocol.agreement.anchorReceipt);
      assert.ok(atPage[2] > 0n);
      assert.doesNotMatch(first.content[0].text, /This call sent nothing|Nothing was signed or paid|You were not asked|private page detail/);
    }
    const before = world.ledger.keyedAll(), pages = world.pages.length;
    const again = await buy();
    expectResult(again, again.structuredContent);
    assert.equal(again.structuredContent.purchaseId, id);
    assert.equal(world.pages.length, pages);
    assert.deepEqual(counts(), atPage);
    assert.deepEqual(world.ledger.keyedAll(), before);
  });
}
