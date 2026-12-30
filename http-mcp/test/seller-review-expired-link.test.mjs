// The first report is automatic, after the handoff has expired. A signed answer to a
// lookup must finish the delivery without repeating the report.
import './helpers/lift-purchase-hold.mjs';
import { MINUTE } from './helpers/seller-composition-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { paidDeliveryWorld } = await import('./helpers/node-change-delivery-world.mjs');
const { recheckClick } = await import('./helpers/node-change-world.mjs');
const { until } = await import('./helpers/paid-readback-world.mjs');
const { finished } = await import('./helpers/relinked-purchase-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');

test('an automatic late report survives restart and the expired page can collect a signed lookup without another report', async t => {
  const { h, w, world, purchase, txHash, report, shows, protocol, wallets } = await paidDeliveryWorld(t, { late: true });
  const { operationId: id } = purchase, payment = world.coordinates.get(id);
  const hour = 60 * MINUTE, day = 24 * hour, paid = payment.observation.observation.includedAt;
  const timer = () => h.app.services.switchOn.routeInputs.portal.restartCheck;
  const plan = () => JSON.parse(h.app.db.prepare('SELECT value FROM meta WHERE key = ?').get('delivery/' + id)?.value ?? 'null');
  const pass = async at => {
    world.clock = at;
    await timer().retryPaid(new AbortController().signal, 20);
    await timer().delivering(id);
  };
  const click = () => finished(() => recheckClick(h, id));
  const review = () => protocol().attempts.at(-1).retryLateReport;
  const sent = [], signed = world.answer;
  let ready = false;
  world.forget();
  world.answer = (route, headers) => {
    const lookup = headers['x-dacs-replay-only'] === '1';
    sent.push([world.clock - paid, timer().delivering(id) ? 'timer' : 'buyer', lookup ? 'lookup' : 'report']);
    if (ready) return signed();
    const body = lookup ? { error: 'unknown' } : { status: 'payment_reported_after_release', message: 'Please wait.' };
    return { status: lookup ? 404 : 202, headers: {}, body: Buffer.from(JSON.stringify(body)) };
  };

  const start = paid + 2 * day, end = paid + 7 * day;
  await pass(start);
  const first = plan(), mark = review();
  const token = h.app.services.ops.handoffTokenFor(id);
  const page = await postJson(h, `/portal/api/purchase/${id}/view`, { token });
  const readbacks = () => h.logs.map(line => JSON.parse(line)).filter(e => e.event === 'purchase_restart_readback');
  const seen = readbacks().length;
  world.clock += 15 * MINUTE;
  await w.restart();
  await until(() => readbacks().length > seen);
  const restarted = plan(), restored = review();
  await pass(start + hour - 1);
  await pass(start + hour);
  const second = plan();
  await pass(end + hour);
  const asked = await click();
  const last = plan();
  await pass(end + 2 * hour);
  ready = true;
  shows();
  const delivered = await click();
  await pass(end + 3 * hour);

  assert.deepEqual(sent, [
    [2 * day, 'timer', 'report'],
    [2 * day + hour, 'timer', 'lookup'], [2 * day + hour, 'timer', 'report'],
    [7 * day + hour, 'buyer', 'lookup'], [7 * day + hour, 'buyer', 'report'],
    [7 * day + 2 * hour, 'buyer', 'lookup'],
  ], JSON.stringify({ sent, mark, first, restarted, restored, second, last, stage: protocol().stage }));
  assert.deepEqual([page.status, page.body.linkReadbackOnly, mark, restored], [200, true, 'seller-review', 'seller-review']);
  assert.match(page.body.evidence.next, /^The seller has to check this payment\. Do not pay again\./);
  assert.deepEqual([first.nextAt, first.end], [start + hour, end]);
  assert.deepEqual(restarted, first);
  assert.deepEqual([second.nextAt, second.end, last.nextAt, last.end], [start + 2 * hour, end, end, end]);
  assert.deepEqual([asked.status, asked.body.status, delivered.status, delivered.body.linkClosed], [200, 'settled_verified', 200, true]);
  assert.deepEqual([protocol().stage, protocol().delivery?.report], ['delivered', report]);
  const command = world.sends[0].parsed;
  assert.equal(command.body.payload.txHash, txHash);
  assert.deepEqual(world.sends.map(s => s.parsed), Array(sent.length).fill(command));
  assert.deepEqual([payment.handoffs, payment.reportedTxHash], [1, txHash]);
  assert.deepEqual(world.coordinates.get(id), payment);
  assert.deepEqual(wallets(), [0, 0, 0, 0]);
});
