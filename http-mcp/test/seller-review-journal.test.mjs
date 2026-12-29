// The same approved journal can finish automatically after a buyer asks during the hour.
import './helpers/lift-purchase-hold.mjs';
import { MINUTE } from './helpers/seller-composition-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { paidDeliveryWorld } = await import('./helpers/node-change-delivery-world.mjs');
const { recheckClick } = await import('./helpers/node-change-world.mjs');
const { until } = await import('./helpers/paid-readback-world.mjs');
const { finished } = await import('./helpers/relinked-purchase-world.mjs');

test('a live buyer check moves the hour and the reopened journal gets the signed delivery automatically', async t => {
  const { h, w, world, purchase, txHash, report, shows, protocol, wallets } = await paidDeliveryWorld(t, { late: true });
  const { operationId: id } = purchase, paid = world.coordinates.get(id), start = world.clock, hour = 60 * MINUTE;
  const timer = () => h.app.services.switchOn.routeInputs.portal.restartCheck;
  const plan = () => JSON.parse(h.app.db.prepare('SELECT value FROM meta WHERE key = ?').get('delivery/' + id)?.value ?? 'null');
  const wire = [], signed = world.answer;
  world.forget();
  world.answer = (route, headers) => {
    const lookup = headers['x-dacs-replay-only'] === '1';
    wire.push([world.clock - start, timer().delivering(id) ? 'timer' : 'buyer', lookup ? 'lookup' : 'report']);
    if (lookup) return { status: 404, headers: {}, body: Buffer.from('{"error":"unknown"}') };
    if (world.clock >= start + hour) return signed();
    return { status: 202, headers: {}, body: Buffer.from('{"status":"payment_reported_after_release","message":"Review pending."}') };
  };
  const pass = async at => {
    world.clock = at;
    await timer().retryPaid(new AbortController().signal, 20);
    await timer().delivering(id);
  };
  const click = () => finished(() => recheckClick(h, id));
  const first = await click(), before = plan(), mark = protocol().attempts.at(-1);
  world.clock += 20 * MINUTE;
  const second = await click(), saved = plan();
  const readbacks = () => h.logs.filter(line => JSON.parse(line).event === 'purchase_restart_readback').length;
  const seen = readbacks();
  await w.restart();
  await until(() => readbacks() > seen);
  const reopened = plan();
  shows();
  await pass(start + hour);
  await pass(start + hour + 20 * MINUTE);
  await pass(start + 3 * hour);

  assert.deepEqual(wire, [[0, 'buyer', 'report'], [20 * MINUTE, 'buyer', 'lookup'], [20 * MINUTE, 'buyer', 'report'],
    [80 * MINUTE, 'timer', 'lookup'], [80 * MINUTE, 'timer', 'report']],
  JSON.stringify({ wire, before, mark, saved, reopened, stage: protocol().stage, last: protocol().attempts.at(-1) }));
  assert.deepEqual([first.status, second.status, mark.retryLateReport], [200, 200, 'seller-review']);
  assert.match(second.body.evidence.next, /^The seller has to check this payment\. Do not pay again\./);
  assert.deepEqual([before.nextAt, saved.nextAt], [start + hour, start + 80 * MINUTE]);
  assert.equal(saved.end, paid.observation.observation.includedAt + 7 * 24 * hour);
  assert.deepEqual(reopened, saved);
  assert.deepEqual([protocol().stage, protocol().delivery?.report], ['delivered', report]);
  const command = world.sends[0].parsed;
  assert.equal(command.body.payload.txHash, txHash);
  assert.deepEqual(world.sends.map(s => s.parsed), Array(wire.length).fill(command));
  assert.deepEqual([paid.handoffs, paid.reportedTxHash], [1, txHash]);
  assert.deepEqual(world.coordinates.get(id), paid);
  assert.deepEqual(wallets(), [0, 0, 0, 0]);
});
