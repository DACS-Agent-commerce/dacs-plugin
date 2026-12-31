import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { paidPurchase, until } from './helpers/paid-readback-world.mjs';
import { postJson } from './helpers/switch-on-world.mjs';
import { toolRaw } from './helpers/flows.mjs';

async function order(t, { unknown = false, answer, client } = {}) {
  const clock = Date.now;
  let elapsed = 0, delivered = 0;
  t.mock.method(Date, 'now', () => clock() + elapsed);
  const p = await paidPurchase(t, {
    settings: { intentApproval: 'on', portalAutoAdvance: 'off' },
    client,
    async delivery(operation) {
      assert.deepEqual([operation.accountId, operation.id], [p.accountId, p.operationId]);
      // The initial verification leaves delivery open. Count completed handovers separately.
      if (p.deliveries.length === 1) return update({ stage: 'payment-observed', delivery: null });
      if (answer && !await answer(p.deliveries.length - 1)) return;
      delivered++;
      update({ stage: 'delivered', delivery: { status: 'delivered' } });
    },
  });
  const { w, operationId: id, accountId } = p;
  const read = () => p.services().ops.get(accountId, id);
  function update(patch) {
    const { state, status } = read();
    p.services().ops.transition(id, status, status, {
      event: 'seller_answer', state: { protocol: { ...state.protocol, ...patch } },
    });
  }
  const check = () => p.services().switchOn.routeInputs.portal.restartCheck;
  const tick = () => check().retryPaid(new AbortController().signal, 20);
  const pass = async () => { await tick(); await check().drain(); };
  const path = name => join(w.h.config.dataDir, name);
  const stop = () => writeFileSync(path('KILL'), 'stop');
  const lift = () => unlinkSync(path('KILL'));
  const paused = (target = id) => p.services().stopGuard.isSuspended(target);
  const page = (route, body = {}, target = id) => postJson(w.h, '/portal/api/purchase/' + target + '/' + route,
    { token: p.services().ops.handoffTokenFor(target), ...body });
  const advance = ms => { elapsed += ms; };
  const expire = () => { advance(Date.parse(read().handoffExpiresAt) - Date.now() + 1_000); };
  if (unknown) {
    p.node.status = { state: 'pending' };
    p.node.tx.status = 'pending';
  } else {
    assert.equal((await p.verify()).verification.outcome, 'verified');
    assert.equal(read().state.protocol.stage, 'payment-observed');
    advance(16_000);
  }
  const counts = (attempts, goods) => {
    const payment = p.services().coordinates.get(id);
    assert.deepEqual([payment.handoffs, payment.reportedTxHash], [1, p.signed.hash]);
    assert.deepEqual([w.captured.walletRequests.length, p.node.sent.length, p.deliveries.length, delivered],
      [0, 0, (unknown ? 0 : 1) + attempts, goods], 'signature requests, sends, delivery calls including setup, goods');
    if (goods) assert.equal(read().state.protocol.stage, 'delivered');
  };
  return { p, id, read, update, check, pass, tick, stop, lift, path, paused, advance, expire, page, counts };
}

for (const restart of ['none', 'under KILL', 'after lifting']) {
  test('verified delivery after link expiry without a buyer, restart ' + restart, async t => {
    const w = await order(t);
    w.stop();
    await w.pass();
    assert.ok(w.paused());
    w.expire();
    if (restart === 'under KILL') assert.equal(await w.p.restart(), 'readback_only');
    await w.pass();
    w.counts(0, 0);
    w.lift();
    if (restart === 'after lifting') assert.equal(await w.p.restart(), 'verified');
    // Let the background loop itself run, with no tool or portal requests.
    await until(() => w.read().state.protocol.stage === 'delivered');
    w.advance(600_000);
    await w.pass();
    w.counts(1, 1);
    assert.ok(w.paused(), 'the saved row still protects other actions');
  });
}

test('restart drains a delivery in progress and does not repeat the handover', async t => {
  const gate = Promise.withResolvers();
  const w = await order(t, { answer: () => gate.promise });
  w.stop();
  await w.pass();
  w.expire();
  w.lift();
  await w.tick();
  await until(() => w.p.deliveries.length === 2);
  const restarting = w.p.w.restart();
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve(true);
  await restarting;
  w.advance(600_000);
  await w.pass();
  w.counts(1, 1);
});

test('marker, another stop during a report, and a stop during the gap prevent new deliveries', async t => {
  const gate = Promise.withResolvers();
  const w = await order(t, { answer: n => n === 1 ? gate.promise : true });
  w.stop();
  await w.pass();
  w.expire();
  const marker = w.path('KILL.unrecorded');
  writeFileSync(marker, '');
  w.lift();
  await w.pass();
  w.counts(0, 0);
  unlinkSync(marker);
  await w.tick();
  await until(() => w.p.deliveries.length === 2);
  w.stop();
  await w.tick();
  gate.resolve(false);
  await w.check().drain();
  w.counts(1, 0);
  w.lift();
  await w.pass();
  w.counts(1, 0);
  w.stop();
  w.advance(600_000);
  await w.pass();
  w.counts(1, 0);
  w.lift();
  await w.pass();
  w.counts(2, 1);
});

test('expired page and repeated verify_deal read the same pending delivery while the loop works', async t => {
  const gate = Promise.withResolvers();
  const w = await order(t, { answer: () => gate.promise });
  w.stop();
  await w.pass();
  w.lift();
  // Age just the link, keeping the tool session signed in.
  w.p.w.h.app.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 1).toISOString(), w.id);
  await w.tick();
  await until(() => w.p.deliveries.length === 2);
  try {
    const view = await w.page('view');
    assert.equal(view.status, 200);
    assert.equal(view.body.linkReadbackOnly, true);
    assert.equal(view.body.writesSuspended, false);
    assert.equal((await w.page('protocol/recheck', { resume: true })).status, 404);
    assert.equal((await w.page('protocol/recheck')).status, 200);
    for (let i = 0; i < 2; i++) {
      const result = await toolRaw(w.p.w.h, w.p.buyer.user, 'verify_deal', { operationId: w.id });
      assert.equal(result.structuredContent.verification.outcome, 'readback_only');
      assert.doesNotMatch(result.structuredContent.next, /Delivery is paused/);
    }
    await w.tick();
    w.counts(1, 0);
  } finally { gate.resolve(true); }
  await w.check().drain();
  await w.pass();
  w.counts(1, 1);
});

test('a different buyer and unpaid order keep their own pause and status', async t => {
  const w = await order(t), { p } = w;
  const other = await p.w.linkBuyer();
  const { prepared } = await p.w.openSession(other);
  const { ops } = p.services();
  const original = ops.get(other.accountId, prepared.id);
  w.stop();
  await w.pass();
  assert.equal((await w.page('protocol/recheck', {}, prepared.id)).body.error, 'writes_stopped');
  w.lift();
  await w.pass();
  assert.ok(w.paused(prepared.id));
  assert.equal((await w.page('protocol/recheck', {}, prepared.id)).body.error, 'writes_suspended');
  assert.deepEqual(ops.get(other.accountId, prepared.id), original);
  for (const [owner, own, hidden] of [[other, prepared.id, w.id], [p.buyer, w.id, prepared.id]]) {
    assert.equal(ops.get(owner.accountId, own).id, own);
    assert.equal(ops.get(owner.accountId, hidden), null);
    const denied = await toolRaw(p.w.h, owner.user, 'get_purchase_status', { operationId: hidden });
    assert.equal(denied.isError, true);
    assert.equal(JSON.stringify(denied).includes(p.signed.hash), false);
  }
  w.counts(1, 1);
});

test('an unknown reported payment stays paused after a clean restart', async t => {
  const w = await order(t, { unknown: true });
  w.stop();
  assert.equal(await w.p.restart(), 'readback_only');
  w.lift();
  assert.equal(await w.p.restart(), 'awaiting_inclusion');
  w.advance(600_000);
  await w.pass();
  assert.ok(w.paused());
  assert.equal(w.read().status, 'broadcast_reported');
  assert.equal((await w.page('protocol/recheck')).body.error, 'writes_suspended');
  w.counts(0, 0);
});

test('a seller suspension survives the operator stop and still requires its own id', async t => {
  const w = await order(t);
  const sellerSuspension = { id: 'seller-stop', cause: 'writes_stopped', path: '/dacs/v1/payments', at: new Date().toISOString() };
  w.stop();
  await w.pass();
  w.update({ sellerSuspension });
  w.lift();
  w.advance(60_000);
  await w.pass();
  for (const body of [{ resume: true }, { resume: true, resumeSuspensionId: 'other' }]) {
    assert.equal((await w.page('protocol/recheck', body)).body.error, 'invalid_request');
  }
  assert.deepEqual(w.read().state.protocol.sellerSuspension, sellerSuspension);
  assert.ok(w.paused());
  w.counts(0, 0);
});

test('a stop after the retry claim is saved and before the seller is asked leaves the order open and delivers once after the lift and one click', async t => {
  let stopBeforeSeller = false, sawClaim = false;
  let w;
  w = await order(t, {
    client: {
      verifyDeal: async (read, request) => {
        if (stopBeforeSeller) {
          stopBeforeSeller = false;
          const db = w.p.w.h.app.db;
          assert.ok(db.prepare('SELECT value FROM meta WHERE key = ?').get('delivery/' + w.id)?.value, 'delivery claim saved');
          assert.ok(db.prepare('SELECT value FROM meta WHERE key = ?').get('report/' + w.id)?.value, 'report claim saved');
          sawClaim = true;
          w.stop();
        }
        return read(request);
      },
    },
  });
  w.stop();
  await w.pass();
  assert.ok(w.paused());
  w.counts(0, 0);
  w.lift();
  stopBeforeSeller = true;
  await w.pass();
  assert.ok(sawClaim);
  // The client met the stop in its own check and saved a pause of its own. Only the buyer's click ends that one.
  const { sellerSuspension } = w.read().state.protocol;
  assert.equal(sellerSuspension?.cause, 'writes_stopped');
  assert.equal(w.read().status, 'settled_verified');
  assert.equal(w.read().state.protocol.stage, 'payment-observed');
  assert.equal(w.read().state.protocol.delivery, null);
  assert.equal(w.p.w.h.app.db.prepare('SELECT value FROM meta WHERE key = ?').get('report/' + w.id), undefined, 'report claim released');
  w.counts(0, 0);
  const claim = JSON.parse(w.p.w.h.app.db.prepare('SELECT value FROM meta WHERE key = ?').get('delivery/' + w.id).value);
  assert.ok(claim.nextAt <= Date.now() + 300_000, 'delivery claim stays bounded');
  w.lift();
  w.advance(300_000);
  await w.pass();
  w.counts(0, 0);
  assert.ok(w.paused(), 'the saved row still protects other actions');
  const view = await w.page('view');
  assert.equal(view.status, 200);
  assert.equal(view.body.writesSuspended, true);
  assert.equal(view.body.sellerSuspension?.id, sellerSuspension.id);
  assert.match(view.body.evidence.protocol.next, /stopped work on this purchase, so retries are suspended/);
  assert.equal((await w.page('protocol/recheck', { resume: true, resumeSuspensionId: sellerSuspension.id })).status, 200);
  await until(() => w.read().state.protocol.stage === 'delivered');
  w.counts(1, 1);
  assert.deepEqual(w.read().state.protocol.delivery, { status: 'delivered' });
  w.advance(600_000);
  await w.pass();
  w.counts(1, 1);
});
