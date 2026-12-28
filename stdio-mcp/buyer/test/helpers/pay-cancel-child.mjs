// End the payment process as soon as the client has saved its cancellation.
import assert from 'node:assert/strict';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock } from 'node:test';
import { createPayWorld } from './pay-world.mjs';

const world = await createPayWorld({ mock, after() {} }, { home: process.argv[2] });
const order = await world.startAnchored(), { id } = order;
assert.equal(order.startRes.code, null, order.startRes.message);
assert.ok(order.operation.state?.protocol?.sellerReceipt, JSON.stringify([order.operation.status, order.startRes.value?.outcome, world.history(id)]));
assert.equal(order.operation.state.protocol.sellerReceipt.agreementHash, order.operation.state.protocol.agreement.hash);
const payments = () => {
  const { signatures, confirms, broadcasts } = world.effects();
  return [signatures, confirms, broadcasts];
};
const before = payments();
let failedRead = false;
world.on('guard.claimPreparedWrite', run => {
  copyFileSync(world.journalFile, join(world.home, 'before-claim.json'));
  return run();
});
world.on('wallet.request', async (run, request) => {
  if (request.method !== 'sendTransaction') return run();
  assert.equal(world.journal.liveView().entries[id].payment, 'issued');
  world.node.onCall = () => { failedRead = true; throw new TypeError('fetch failed'); };
  try { return await run(); } finally { world.node.onCall = null; world.stop('kill'); }
});

world.on('service.cancel', async run => {
  await run();
  assert.equal(world.readers.operation(id).status, 'cancelled');
  assert.equal(failedRead, true);
  assert.equal(world.journal.liveView().entries[id].payment, 'approved');
  const held = world.ledger.keyedAll().filter(row => row.purchaseId === id && !row.released);
  assert.deepEqual(held.map(row => row.stage).sort(), ['anchor', 'payment']);
  assert.deepEqual(payments(), before);
  process.kill(process.pid, 'SIGKILL');
});

const stopped = await world.pay(order);
assert.equal(stopped.code, null, stopped.message);
assert.equal(world.readers.operation(id).status, 'payment_handoff');
world.stop(null);
world.on('wallet.request', null);
const result = await world.buy('second-report', { newPurchase: true });
assert.fail(result.message ?? result.value?.outcome?.code ?? 'Expected a saved cancellation');
