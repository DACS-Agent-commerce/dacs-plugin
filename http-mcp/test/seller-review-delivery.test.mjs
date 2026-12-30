// Feed the last attempt to the host, then let the installed client read a real fixture delivery.
import './helpers/lift-purchase-hold.mjs';
import './helpers/seller-composition-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { paidDeliveryWorld } = await import('./helpers/node-change-delivery-world.mjs');
const { recheckClick } = await import('./helpers/node-change-world.mjs');
const { finished } = await import('./helpers/relinked-purchase-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');

test('a buyer check during seller review can save the verified report without a second payment', async t => {
  const { h, world, purchase, protocol, wallets, txHash, report, shows } = await paidDeliveryWorld(t);
  const { operationId: id, accountId } = purchase, { ops, switchOn } = h.app.services;
  const payment = world.coordinates.get(id), token = ops.handoffTokenFor(id);
  const attempt = { at: new Date(world.clock).toISOString(), step: 'native-evidence', outcome: 'held', retryLateReport: 'seller-review' };
  world.save({ id, buyer: { accountId } }, { attempts: [...(protocol().attempts ?? []), attempt] }, { updated_at: attempt.at });
  world.forget();
  const view = await postJson(h, `/portal/api/purchase/${id}/view`, { token });
  assert.equal(view.status, 200);
  assert.match(view.body.evidence.protocol.next, /^The seller has to check this payment\. Do not pay again\./);
  const timer = switchOn.routeInputs.portal.restartCheck;
  world.clock += 15_000;
  await timer.retryPaid(new AbortController().signal, 20);
  await timer.drain();
  assert.deepEqual(world.sends, []);
  shows();
  const result = await finished(() => recheckClick(h, id));
  assert.equal(result.status, 200);
  assert.deepEqual([protocol().stage, protocol().delivery?.report], ['delivered', report]);
  assert.doesNotMatch(result.body.evidence.protocol.next ?? '', /seller has to check|still telling/i);
  const sent = world.sends.length;
  assert.ok(sent > 0);
  world.clock += 3_600_000;
  await timer.retryPaid(new AbortController().signal, 20);
  await timer.drain();
  assert.equal(world.sends.length, sent);
  assert.deepEqual([payment.handoffs, payment.reportedTxHash], [1, txHash]);
  assert.deepEqual(world.coordinates.get(id), payment);
  assert.equal(ops.history(id).filter(e => e.type === 'settled_verified').length, 1);
  assert.deepEqual(wallets(), [0, 0, 0, 0]);
});
