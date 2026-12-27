import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayWorld } from '../helpers/pay-world.mjs';
import { connectOutputClient } from '../helpers/output-client.mjs';
import { connectTools, expectResult } from '../helpers/tool-client.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { KEPT } = await import('../../src/outcomes.mjs');
const { walletBlockedText } = await import('../../src/purchase-gates.mjs');
const { OUTWARD_REFUSALS } = await import('../../src/seller-output.mjs');
const { createBuyerServer } = await import('../../src/server.mjs');

const other = 'pur_' + 'z'.repeat(16);
const blocked = 'purchase_wallet_blocked', payee = 'purchase_payee_not_allowed';
const serverFor = buyer => createBuyerServer({ buyer, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail });
const details = { blockingPurchaseId: other, stage: 'payment', paying: true };

for (const gate of ['address', 'wallet', 'incomplete details']) {
  test(`one purchase call names the ${gate} check before Pay and keeps the recorded order`, async t => {
    const world = await createPayWorld(t);
    const call = await connectOutputClient(t, serverFor(world.buyer));
    let before;
    world.on('reconciliation.requireReconciled', async (run, id) => {
      await run();
      if (world.readers.operation(id)?.status !== 'awaiting_approval') return;
      before = world.ledger.keyedAll();
      if (gate === 'address') world.allowed.payee = null;
    });
    world.on('lane.checkBudget', async (run, terms, fee, storage, id, { owner }) => {
      const result = await run();
      if (before && gate === 'wallet') await world.journal.updateUnderOwner(owner, doc => {
        doc.entries[other] = { ...doc.entries[id], payment: 'issued', reservation: other };
        doc.active = other;
      });
      if (before && gate === 'incomplete details') throw new OperationError(blocked, 'private', { ...details, blockingPurchaseId: 'unknown' });
      return result;
    });
    const answer = await call('dacs_buy', world.requestOf()), view = answer.structuredContent;
    assert.ok(before);
    assert.deepEqual(world.ledger.keyedAll(), before);
    assert.equal(world.rig.counts().signatures, 1);
    assert.equal(world.node.broadcasts, 1);
    assert.ok(world.newest().state.protocol.agreement.anchorReceipt);
    assert.deepEqual((await world.saved(view.purchaseId)).held, ['anchor', 'payment']);
    assert.equal(world.pages.filter(p => p.kind === 'pay-approval' || p.kind === 'payment').length, 0);
    const code = gate === 'address' ? payee : blocked;
    const message = gate === 'wallet' ? walletBlockedText(other, 'payment', true) : OUTWARD_REFUSALS[code];
    assert.equal(view.outcome.code, code);
    assert.equal(view.outcome.class, 'unknown');
    assert.equal(view.outcome.transportInvoked, null);
    assert.equal(view.message, `${message} ${KEPT}`);
    assert.equal(view.blockingPurchaseId, gate === 'wallet' ? other : undefined);
    assert.doesNotMatch(answer.content[0].text, /private|This call sent nothing|You were not asked|Nothing was signed or paid\./);
    expectResult(answer, view);
    assert.equal(answer.content[0].text, JSON.stringify(view));
  });
}

test('the two purchase tools read only data members of a blocked wallet refusal', async t => {
  let thrown, reads = 0;
  const fail = async () => { throw thrown; };
  const call = await connectTools(t, serverFor({ buy: fail, resume: fail, status: fail }));
  for (const bad of [Object.create(details), { ...details, stage: ['payment'] },
    ...Object.keys(details).map(key => Object.defineProperty({ ...details }, key, { get() { reads++; return details[key]; } }))]) {
    thrown = new OperationError(blocked, 'private', bad);
    for (const name of ['dacs_buy', 'dacs_purchase_status']) {
      expectResult(await call(name, { purchaseId: other }), { code: blocked, message: OUTWARD_REFUSALS[blocked] }, true);
    }
  }
  assert.equal(reads, 0);
});
