import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { paymentReports } from '../src/operations.mjs';
import { relinkWallet } from './helpers/start-to-delivery-world.mjs';
import { toolRaw } from './helpers/flows.mjs';
import { postJson } from './helpers/switch-on-world.mjs';
import { contentHash } from '@kynesyslabs/dacs';
import { keepRelayCopy, movableNode, recheckClick } from './helpers/node-change-world.mjs';
import { createRestartCheck, withPaymentReport } from '../src/sdk/restart-readback.mjs';
import { paidPurchase, paymentNode, until } from './helpers/paid-readback-world.mjs';

async function order(t, duringAnswer, { proveAtRestart, ...options } = {}) {
  const clock = Date.now;
  let elapsed = 0;
  t.mock.method(Date, 'now', () => clock() + elapsed);
  const calls = [];
  const p = await paidPurchase(t, {
    settings: { intentApproval: 'on', portalAutoAdvance: 'off' },
    ...options,
    async delivery(operation) {
      calls.push([operation.id, operation.accountId, operation.terms.buyer.wallet]);
      const stage = await duringAnswer?.(stop) ?? 'delivered';
      const { state, status } = read();
      const delivery = stage === 'delivery-ready' ? { status: stage, report: { title: 'Order report' } } : { status: stage };
      const protocol = { ...state.protocol, stage, delivery };
      services().ops.transition(id, status, status, { event: 'seller_answer', state: { ...state, protocol } });
    },
  });
  const { services, accountId, operationId: id, wallet } = p;
  const read = () => services().ops.get(accountId, id);
  const kill = join(p.w.h.config.dataDir, 'KILL');
  function stop(route = 'restart-readback') {
    writeFileSync(kill, 'stop');
    services().stopGuard.commitObservation({ operationId: id, route, cause: 'stopped' });
  }
  const lift = () => unlinkSync(kill);
  const expire = () => { elapsed += 8 * 86_400_000; };
  const pass = async () => {
    elapsed += 600_000;
    const loop = services().switchOn.routeInputs.portal.restartCheck;
    await loop.retryPaid(new AbortController().signal, 20);
    await loop.drain();
  };
  const check = (count, status = 'delivered') => {
    assert.deepEqual(calls, count ? [[id, accountId, wallet]] : []);
    assert.equal(services().ops.history(id).filter(e => e.type === 'seller_answer').length, count, 'saved seller answers');
    assert.equal(read().state.protocol.delivery?.status, count ? status : undefined);
    assert.equal(p.w.h.app.db.prepare('SELECT 1 FROM meta WHERE key = ?').get('report/' + id), undefined);
    assert.deepEqual([p.node.sent.length, p.w.captured.walletRequests.length, services().coordinates.get(id).handoffs], [0, 0, 1]);
  };
  const world = { p, stop, lift, pass, check, expire };
  if (proveAtRestart) return world;
  // Verify with the restart reader, inside the first retry gap. No seller call is due yet.
  const { switchOn, ops, coordinates, clientJournal } = services();
  const reader = createRestartCheck({ parts: switchOn.restartParts, db: p.w.h.app.db, ops, coordinates,
    journal: clientJournal, held: new Map(), deliver: assert.fail, now: Date.now, paused: () => false, stopped: () => false });
  const target = { accountId, operationId: id, wallet };
  try { assert.equal(await reader.check(target, new AbortController().signal, { retry: true }), 'verified'); }
  finally { await reader.shutdown(); }
  check(0);
  return world;
}

for (const timing of ['never paused', 'pause lifted', 'stop during the answer']) {
  test('one seller call and one saved delivery, ' + timing, async t => {
    const w = await order(t, timing === 'stop during the answer' ? stop => stop() : undefined);
    if (timing === 'pause lifted') {
      w.stop();
      await w.pass();
      w.check(0);
      w.lift();
    }
    await w.pass();
    w.check(1);
    if (timing === 'stop during the answer') w.lift();
    await w.pass();
    w.check(1);
  });
}

test('a stop after the claim blocks the seller call and releases the claim for the next lift', async t => {
  const w = await order(t);
  const { ops } = w.p.services(), get = ops.get;
  w.stop();
  w.lift();
  const gate = t.mock.method(ops, 'get', (...args) => {
    if (paymentReports.getStore()?.restart) {
      gate.mock.restore();
      w.stop();
    }
    return get(...args);
  });
  await w.pass();
  w.check(0);
  w.lift();
  await w.pass();
  await w.pass();
  w.check(1);
});

for (const restart of [false, true]) {
  test('the original buyer links the same wallet again under a pause' + (restart ? ' and restarts after expiry' : ''), async t => {
    const w = await order(t), { p } = w;
    w.stop();
    await relinkWallet(p.w.h, p.buyer.user, p.buyer.user);
    await w.pass();
    w.check(0);
    if (restart) {
      w.expire();
      await p.w.restart();
    }
    w.lift();
    await w.pass();
    await w.pass();
    w.check(1);
    assert.ok(p.services().stopGuard.isSuspended(p.operationId));
    if (!restart) {
      const click = await recheckClick(p.w.h, p.operationId);
      assert.deepEqual([click.status, click.body.error], [409, 'writes_suspended']);
      w.check(1);
    }
  });
}

test('linking the payer wallet to another account neither delivers nor shows the order', async t => {
  const w = await order(t), { p } = w, other = await p.w.linkBuyer();
  w.stop();
  await relinkWallet(p.w.h, p.buyer.user, other.user);
  w.lift();
  await w.pass();
  w.check(0);
  assert.equal(p.services().ops.get(other.accountId, p.operationId), null);
  const denied = await toolRaw(p.w.h, other.user, 'get_purchase_status', { operationId: p.operationId });
  assert.equal(denied.isError, true);
  assert.equal(JSON.stringify(denied).includes(p.signed.hash), false);
  const token = p.services().ops.handoffTokenFor(p.operationId);
  const page = await postJson(p.w.h, '/portal/api/purchase/' + p.operationId + '/view', { token });
  assert.equal(page.status, 404);
  assert.equal(JSON.stringify(page.body).includes(p.signed.hash), false);
});

async function views(p) {
  const { operationId, w, buyer } = p;
  const token = p.services().ops.handoffTokenFor(operationId);
  const page = await postJson(w.h, '/portal/api/purchase/' + operationId + '/view', { token });
  assert.equal(page.status, 200);
  const chat = await toolRaw(w.h, buyer.user, 'get_purchase_status', { operationId });
  assert.ok(!chat.isError);
  return { page: page.body, chat: chat.structuredContent.next };
}

test('a saved delivery-ready report after expiry is no longer paused on the page or in chat', async t => {
  const w = await order(t, () => 'delivery-ready');
  w.stop();
  w.expire();
  w.lift();
  await w.pass();
  w.check(1, 'delivery-ready');
  const { page, chat } = await views(w.p);
  assert.equal(w.p.services().ops.get(w.p.accountId, w.p.operationId).state.protocol.stage, 'delivery-ready');
  assert.equal(page.linkReadbackOnly, true);
  assert.equal(page.writesSuspended, false);
  for (const text of [page.next, chat]) assert.doesNotMatch(text ?? '', /paused|delivery is still open/i);
});

for (const review of [true, false]) {
  test('a saved pause remains visible after a node change with ' + (review ? 'hourly seller review' : 'different chain terms'), async t => {
    const node = paymentNode(), moved = movableNode(node, { intentApproval: 'on', portalAutoAdvance: 'off' });
    const w = await order(t, undefined, { node, configure: moved.configure, fetchImpl: moved.fetchImpl });
    const { p } = w, { ops } = p.services(), { db } = p.w.h.app, id = p.operationId;
    const op = ops.get(p.accountId, id);
    if (review) {
      const attempts = [{ step: 'native-evidence', retryLateReport: 'seller-review' }];
      await withPaymentReport(db, Date.now, op, () => ops.transition(id, op.status, op.status, {
        event: 'review', state: { protocol: { ...op.state.protocol, attempts } },
      }));
    } else {
      const terms = { ...op.terms, domain: { ...op.terms.domain, chainIdentity: 'f'.repeat(64) } };
      db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), contentHash(terms), id);
    }
    w.stop();
    moved.move();
    await p.w.restart();
    w.lift();
    await w.pass();
    w.check(0);
    const { page, chat } = await views(p);
    assert.ok(page.recoveryHeld);
    assert.equal(page.writesSuspended, true);
    assert.match(chat, /paused/i);
    if (review) {
      assert.equal((await recheckClick(p.w.h, id, { resume: true })).status, 200);
      w.check(1);
    }
  });
}

for (const changed of [false, true]) {
  test('the timer finishes a new proof ' + (changed ? 'under an inherited pause at a new node' : 'after a stop interrupted restart'), async t => {
    const node = paymentNode(), moved = movableNode(node, { intentApproval: 'on', portalAutoAdvance: 'off' });
    const w = await order(t, undefined, { proveAtRestart: true, node, retained: !changed, configure: moved.configure, fetchImpl: moved.fetchImpl });
    w.stop('protocol/recheck');
    if (changed) {
      keepRelayCopy(w.p);
      moved.move();
      w.lift();
      assert.equal(await w.p.restart(), 'verified');
    } else {
      assert.equal(await w.p.restart(), 'readback_only');
      w.lift();
      await until(() => w.p.outcomes().at(-1) === 'verified');
    }
    await w.p.services().switchOn.routeInputs.portal.restartCheck.drain();
    w.check(0);
    await w.pass();
    await w.pass();
    w.check(1);
    assert.ok(w.p.services().stopGuard.isSuspended(w.p.operationId));
  });
}
