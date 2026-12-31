// A buyer pays once, the page's check saves the seller's delivery, and the same buyer buys again. The page, the enabled app and the installed client run
// over one database; the chain and the seller answer from fixtures.
import './helpers/seller-composition-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { paidDeliveryWorld } = await import('./helpers/node-change-delivery-world.mjs');
const { recheckClick } = await import('./helpers/node-change-world.mjs');
const { finished } = await import('./helpers/relinked-purchase-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');

test('the page saves the delivery of a paid purchase, and the next purchase of the same buyer pays once', async t => {
  const { h, world, buyer, purchase, protocol, wallets, txHash, report, shows } = await paidDeliveryWorld(t);
  const { operationId: id } = purchase, { ops } = h.app.services;
  const settled = order => ops.history(order).filter(({ type }) => type === 'settled_verified').map(({ data }) => (typeof data === 'string' ? JSON.parse(data) : data).txHash);
  shows();
  const click = await finished(() => recheckClick(h, id));
  assert.equal(click.status, 200);
  assert.deepEqual([protocol().stage, protocol().delivery?.report, settled(id)], ['delivered', report, [txHash]]);
  assert.deepEqual(wallets(), [0, 0, 0, 0]);
  const first = world.coordinates.get(id);

  // The seller answers the next order with its ordinary answers. Its Agreement takes the number after the first payment's.
  world.answer = null;
  const next = await world.order(buyer);
  await world.handedOff(next, { createNonce: first.expectedNonce + 1 });
  const paid = await world.pay(next, 'included');
  world.resolve = () => undefined;
  await world.facade.reportWalletResult({ ...next.args, txHash: paid });
  assert.equal(world.coordinates.get(next.id).expectedNonce, first.expectedNonce + 2);
  assert.deepEqual([world.row(next).status, settled(next.id), world.coordinates.get(next.id).handoffs], ['settled_verified', [paid], 1]);
  assert.deepEqual([world.coordinates.get(id), settled(id), protocol().stage], [first, [txHash], 'delivered']);
  assert.deepEqual([[...world.transfers.keys()], world.forbidden], [[txHash, paid], []]);
});

test('a wrong, changed or unreadable delivery is never shown as delivered and never paid again', async t => {
  const unreadable = async () => { throw new Error('TEST the node does not answer'); }, other = '01MAN4RTPT4DSJWQZYETN0AC4E';
  const report = change => (world, shown) => { world.readDeliverable = async () => change(shown.report); };
  const evidence = change => (world, shown) => { world.readDeliveryEvidence = async () => change(shown.evidence); };
  // What the chain shows, the stage that is saved, and the state of a delivery evidence that is not taken.
  const legs = {
    'the report cannot be read': [world => { world.readDeliverable = unreadable; }, 'payment-evidenced'],
    'the report is not on the chain yet': [report(() => ({ status: 'indeterminate', reason: 'TEST-not-shown-yet' })), 'payment-evidenced'],
    'the report is that of another purchase': [report(shown => ({ ...shown, artifact: { ...shown.artifact, jobId: other } })), 'delivery-rejected'],
    'the report was changed': [report(shown => ({ ...shown, artifact: { ...shown.artifact, TEST: 'changed' } })), 'delivery-rejected'],
    'the report has another writer': [report(shown => ({ ...shown, receipt: { ...shown.receipt, writer: `did:demos:agent:${'c'.repeat(64)}` } })), 'delivery-rejected'],
    'the delivery evidence cannot be read': [world => { world.readDeliveryEvidence = unreadable; }, 'delivery-ready', 'pending'],
    'the delivery evidence is that of another purchase': [evidence(shown => ({ ...shown, artifact: { ...shown.artifact, jobId: other } })), 'delivery-ready', 'rejected'],
  };
  for (const [name, [change, stage, hold]] of Object.entries(legs)) {
    const { h, world, purchase: { operationId: id }, protocol, wallets, txHash, shows } = await paidDeliveryWorld(t), { ops } = h.app.services;
    const payment = world.coordinates.get(id), token = ops.handoffTokenFor(id);
    shows();
    change(world, { report: await world.readDeliverable(), evidence: await world.readDeliveryEvidence() });
    // The second check finds the same and changes nothing.
    for (const round of ['first check', 'second check']) {
      const { status, body } = await finished(() => recheckClick(h, id)), at = `${name}, ${round}: ${JSON.stringify(body)}`, shown = body.evidence.protocol;
      assert.equal(status, 200, at);
      assert.deepEqual([protocol().stage, shown.stage], [stage, stage], at);
      assert.deepEqual([protocol().delivery?.status, protocol().delivery?.evidenceHold?.status], hold ? ['delivery-ready', hold] : [undefined, undefined], at);
      assert.equal(protocol().delivery?.evidenceRef, undefined, at);
      if (!hold) assert.doesNotMatch(JSON.stringify(body), /TEST report/, 'a report that did not verify is not shown');
    }
    // The page asks for the payment once more: there is none to sign.
    const again = await postJson(h, `/portal/api/purchase/${id}/handoff`, { token });
    assert.equal(again.body.payload ?? null, null, `${name}: ${JSON.stringify(again.body)}`);
    assert.deepEqual([payment.handoffs, payment.reportedTxHash, world.coordinates.get(id)], [1, txHash, payment], name);
    assert.deepEqual([ops.history(id).filter(({ type }) => type === 'settled_verified').length, [...world.transfers.keys()], wallets()], [1, [txHash], [0, 0, 0, 0]], name);
  }
});
