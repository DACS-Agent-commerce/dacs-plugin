// The installed client receives the seller's unsigned reply after the session ends.
import './helpers/lift-purchase-hold.mjs';
import { MINUTE } from './helpers/seller-composition-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { paidDeliveryWorld } = await import('./helpers/node-change-delivery-world.mjs');
const { recheckClick } = await import('./helpers/node-change-world.mjs');
const { until } = await import('./helpers/paid-readback-world.mjs');
const { finished } = await import('./helpers/relinked-purchase-world.mjs');
const { NODE_ORIGIN, postJson } = await import('./helpers/switch-on-world.mjs');
const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');

const hour = 60 * MINUTE, week = 7 * 24 * hour;
const unsigned = (status, body) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(body)) });

async function reviewing(t) {
  const { h, w, world, moved, purchase, txHash, report, shows, protocol, wallets } = await paidDeliveryWorld(t, { late: true });
  const { operationId: id, accountId } = purchase, payment = world.coordinates.get(id);
  const signed = world.answer, wire = [];
  let ready = false;
  world.forget();
  assert.ok(world.clock > protocol().sessionDelegation.payload.expiresAt);
  world.answer = (route, headers) => {
    const lookup = headers['x-dacs-replay-only'];
    wire.push([route, lookup]);
    if (lookup) return unsigned(404, { error: 'unknown' });
    return ready ? signed() : unsigned(202, { status: 'payment_reported_after_release', message: 'Checking the transfer.' });
  };

  const click = async () => {
    const { status, body } = await finished(() => recheckClick(h, id));
    assert.deepEqual([status, body.status], [200, 'settled_verified']);
    return body;
  };
  const pass = async at => {
    world.clock = at;
    const timer = h.app.services.switchOn.routeInputs.portal.restartCheck;
    await timer.retryPaid(new AbortController().signal, 20);
    await timer.delivering(id);
    await timer.drain();
  };
  const plan = () => JSON.parse(h.app.db.prepare('SELECT value FROM meta WHERE key = ?').get('delivery/' + id).value);
  const restart = async () => {
    const saved = plan(), reads = () => h.logs.map(line => JSON.parse(line)).filter(e => e.event === 'purchase_restart_readback');
    const seen = reads().length;
    await w.restart();
    await until(() => reads().length > seen);
    assert.equal(reads().at(-1).outcome, 'verified');
    assert.deepEqual(plan(), saved);
  };
  const sent = count => {
    const route = DACS_SELLER_HTTP_PATHS.payments;
    const expected = [[route, undefined]];
    for (let i = 1; i < count; i++) expected.push([route, '1'], [route, undefined]);
    assert.deepEqual(wire, expected);
    const command = world.sends[0].parsed;
    assert.equal(command.body.payload.txHash, txHash);
    assert.deepEqual(world.sends.map(s => s.parsed), Array(wire.length).fill(command));
    assert.deepEqual([payment.handoffs, payment.reportedTxHash], [1, txHash]);
    assert.deepEqual(world.coordinates.get(id), payment);
    assert.deepEqual([...world.transfers.keys()], [txHash]);
    assert.deepEqual(wallets(), [0, 0, 0, 0]);
    assert.equal(h.app.services.ops.history(id).filter(e => e.type === 'settled_verified').length, 1);
  };

  await click();
  sent(1);
  const { step, outcome, retryLateReport } = protocol().attempts.at(-1);
  assert.deepEqual([step, outcome, retryLateReport], ['native-evidence', 'held', 'seller-review']);
  const token = h.app.services.ops.handoffTokenFor(id);
  const view = await postJson(h, `/portal/api/purchase/${id}/view`, { token });
  assert.equal(view.status, 200);
  const text = `The seller has to check this payment. Do not pay again. Keep your order number: ${id}.`;
  assert.equal(view.body.evidence.next, text);
  assert.equal(view.body.evidence.protocol.next, text);
  const { nextAt, end } = plan();
  assert.equal(nextAt, world.clock + hour);
  assert.equal(end, payment.observation.observation.includedAt + week);
  return { world, moved, restart, pass, sent, click, plan, nextAt, end, protocol, report,
    held: () => h.app.services.purchases.status(accountId, id).recoveryHeld,
    ready() { ready = true; }, deliver() { ready = true; shows(); } };
}

test('a late 202 schedules the same report until day seven, then the buyer can still ask and receive the signed delivery', async t => {
  const p = await reviewing(t);
  await p.pass(p.world.clock + 15_000);
  p.sent(1);
  await p.pass(p.nextAt - 1);
  p.sent(1);
  await p.pass(p.nextAt);
  p.sent(2);
  assert.equal(p.protocol().attempts.at(-1).retryLateReport, 'seller-review');
  assert.deepEqual([p.plan().nextAt, p.plan().end], [p.nextAt + hour, p.end]);
  p.world.clock += 10 * MINUTE;
  await p.restart();
  p.sent(2);
  await p.pass(p.end);
  await p.pass(p.end + hour);
  p.sent(2);
  await p.click();
  p.sent(3);
  assert.deepEqual([p.plan().nextAt, p.plan().end], [p.end, p.end]);
  await p.pass(p.end + 2 * hour);
  p.sent(3);
  p.deliver();
  const { evidence, linkClosed } = await p.click();
  assert.equal(linkClosed, true);
  p.sent(4);
  assert.deepEqual([p.protocol().stage, p.protocol().delivery?.report], ['delivered', p.report]);
  assert.doesNotMatch(evidence.protocol.next ?? '', /seller has to check|still telling/i);
  await p.pass(p.world.clock + hour);
  assert.deepEqual(p.protocol().delivery.report, p.report);
  p.sent(4);
});

test('a verified payment still held after a node change gets no automatic seller review', async t => {
  const p = await reviewing(t);
  p.moved.move();
  await p.restart();
  assert.equal(p.held(), true);
  await p.pass(p.nextAt);
  p.sent(1);
  assert.equal(p.held(), true);
  // A late answer keeps the original command pending until delivery is verified.
  // Read the proof at the approved endpoint, then reopen the saved delivery at the other node.
  p.moved.move(NODE_ORIGIN);
  await p.restart();
  p.ready();
  const read = p.world.readEvidence;
  let release, reading = false;
  const wait = new Promise(resolve => { release = resolve; });
  p.world.readEvidence = async args => { reading = true; await wait; return read(args); };
  const pending = p.click();
  try {
    await until(() => reading);
    p.sent(2);
    assert.equal(p.protocol().delivery ?? null, null);
    p.deliver();
  } finally { release(); }
  await pending;
  assert.deepEqual([p.protocol().stage, p.protocol().delivery?.report], ['delivered', p.report]);
  p.moved.move();
  await p.restart();
  assert.equal(p.held(), true);
  p.deliver();
  await p.click();
  p.sent(2);
  assert.deepEqual([p.protocol().stage, p.protocol().delivery?.report], ['delivered', p.report]);
  assert.equal(p.held(), true);
  await p.click();
  p.sent(2);
});
