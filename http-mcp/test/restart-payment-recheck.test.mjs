// After a restart: reporting a hash keeps it as reported and unproven only (keeping a second different hash beside the
// first), the purchase page's recheck runs the same read-only payment check with a per-purchase limit and a growing
// pause, and the stop file, paused purchases, missing signed copies and concurrent clicks keep their rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import './helpers/lift-purchase-hold.mjs';

const { DELIVERY_STARTED, RECHECK_BOUNDS, createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { includedAnswers, paidPurchase, until } = await import('./helpers/paid-readback-world.mjs');
const { outsideRecovery, postJson } = await import('./helpers/switch-on-world.mjs');

const HASH_OTHER = 'd'.repeat(64);
const HELD = 'recovery_readback_only';
const started = (p) => p.services().ops.history(p.operationId).filter(({ type }) => type === DELIVERY_STARTED).length;
const held = async (p) => (await p.services().purchases.status(p.accountId, p.operationId)).recoveryHeld;
const reports = (p) => p.w.h.app.db.prepare('SELECT seq, tx_hash, wallet_error FROM purchase_wallet_reports WHERE operation_id = ? ORDER BY seq').all(p.operationId);

test('a hash reported after a restart is saved as reported and unproven only, keeps a second hash beside the first, and never moves the purchase by itself', async (t) => {
  const p = await paidPurchase(t, { reported: false });
  p.node.status = { state: 'not_found' };
  p.node.tx = null;
  assert.notEqual(await p.restart(), 'verified');
  const token = p.services().ops.handoffTokenFor(p.operationId);
  const rows = outsideRecovery(p.w.h), journal = await p.services().clientJournal.entries();
  const askedBefore = p.node.asked.length, sessionsBefore = p.w.captured.protocols.length;

  // First reported hash (different from the signed copy): saved as unproven only.
  const first = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/report`, { token, txHash: HASH_OTHER });
  assert.deepEqual([first.status, first.body.status, first.body.verification], [200, 'payment_handoff', null]);
  assert.deepEqual(first.body.walletReports.map(({ seq, txHash }) => [seq, txHash]), [[1, HASH_OTHER]]);

  // Repeating the identical hash is idempotent.
  const repeat = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/report`, { token, txHash: HASH_OTHER });
  assert.equal(repeat.status, 200);
  assert.deepEqual(reports(p).map((r) => [r.seq, r.tx_hash]), [[1, HASH_OTHER]]);

  // Reporting a second, different hash keeps it beside the first, never replacing it.
  const second = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/report`, { token, txHash: p.signed.hash });
  assert.deepEqual([second.status, second.body.status, second.body.verification], [200, 'payment_handoff', null]);
  assert.deepEqual(reports(p).map((r) => [r.seq, r.tx_hash]), [[1, HASH_OTHER], [2, p.signed.hash]]);

  // Neither report changed the purchase, coordinates, journal, hold, or asked the node/wallet.
  assert.equal(await held(p), true);
  assert.deepEqual(await p.services().clientJournal.entries(), journal);
  assert.equal(p.services().coordinates.get(p.operationId).reportedTxHash, null);
  assert.equal(p.services().ops.get(p.accountId, p.operationId).status, 'payment_handoff');
  assert.deepEqual([p.node.asked.length, p.node.sent, p.w.captured.walletRequests, p.w.captured.protocols.length, p.deliveries],
    [askedBefore, [], [], sessionsBefore, []]);
  assert.deepEqual(outsideRecovery(p.w.h).operations, rows.operations);

  // Now the node includes the payment: the page's recheck verifies against the signed copy and settles once.
  Object.assign(p.node, includedAnswers(p.signed));
  const check = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token });
  assert.deepEqual([check.status, check.body.status], [200, 'settled_verified']);
  assert.equal(await held(p), false);
  assert.deepEqual(reports(p).map((r) => [r.seq, r.tx_hash]), [[1, HASH_OTHER], [2, p.signed.hash]], 'kept reports stay intact');
  await until(() => p.deliveries.length === 1);
  assert.deepEqual([p.deliveries, started(p), p.node.sent], [[p.operationId], 1, []]);
});

test('reporting after a restart on a purchase held for another reason is refused and saves nothing', async (t) => {
  const p = await paidPurchase(t, { reported: false }), { db } = p.w.h.app;
  db.prepare('DELETE FROM wallets WHERE address = ?').run(p.wallet);
  p.services().accounts.linkWallet({ accountId: p.accountId, address: p.wallet, challengeId: 'relinked' });
  await p.w.restart();
  const token = p.services().ops.handoffTokenFor(p.operationId);
  const res = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/report`, { token, txHash: p.signed.hash });
  assert.deepEqual([res.status, res.body.error], [409, 'recovery_held']);
  assert.deepEqual(reports(p), []);
});

test('the page recheck enforces a per-purchase limit and a growing pause without asking the node during a pause or past the limit', async (t) => {
  assert.ok(RECHECK_BOUNDS.limit >= 1 && RECHECK_BOUNDS.basePauseMs > 0 && RECHECK_BOUNDS.maxPauseMs >= RECHECK_BOUNDS.basePauseMs);
  const p = await paidPurchase(t);
  p.node.status = { state: 'pending' };
  p.node.tx.status = 'pending';
  const { db, services } = p.w.h.app, holds = new Map([[p.operationId, HELD]]);
  let clock = 1_000_000;
  const rc = createRestartCheck({
    parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates,
    journal: services.clientJournal, held: holds, deliver: async () => {}, now: () => clock,
  });
  t.after(() => rc.close());
  const operation = services.ops.get(p.accountId, p.operationId);

  const expectedPauses = [];
  for (let attempt = 1; attempt <= RECHECK_BOUNDS.limit; attempt += 1) {
    const askedBefore = p.node.asked.length;
    const res = await rc.recheck(operation);
    assert.equal(res.outcome, 'awaiting_inclusion', `attempt ${attempt} reads the node`);
    assert.ok(p.node.asked.length > askedBefore, `attempt ${attempt} asked the node`);
    const pauseMs = Math.min(RECHECK_BOUNDS.maxPauseMs, RECHECK_BOUNDS.basePauseMs * (2 ** (attempt - 1)));
    expectedPauses.push(pauseMs);

    if (attempt < RECHECK_BOUNDS.limit) {
      assert.equal(res.retryAfterMs, pauseMs);
      // Calling before the pause expires asks the node nothing.
      clock += pauseMs - 1;
      const askedPaused = p.node.asked.length;
      const paused = await rc.recheck(operation);
      assert.equal(paused.outcome, 'recheck_paused', `paused after attempt ${attempt}`);
      assert.equal(paused.retryAfterMs, 1);
      assert.equal(p.node.asked.length, askedPaused, 'no node read while paused');
      clock += 1;
    } else {
      assert.equal(res.retryAfterMs, null);
    }
  }
  assert.ok(expectedPauses[1] > expectedPauses[0] && expectedPauses[2] > expectedPauses[1], 'pause grows between attempts');

  // Past the per-purchase limit, even long afterwards, no node read runs.
  clock += RECHECK_BOUNDS.maxPauseMs * 10;
  const askedAtLimit = p.node.asked.length;
  const limited = await rc.recheck(operation);
  assert.deepEqual(limited, { outcome: 'recheck_limit', retryAfterMs: null });
  assert.equal(p.node.asked.length, askedAtLimit);
  assert.equal(holds.get(p.operationId), HELD);
  assert.deepEqual(p.node.sent, []);
});

test('two simultaneous page recheck clicks run one check and start one delivery, and auto/recheck uses the same check', async (t) => {
  for (const route of ['protocol/recheck', 'auto/recheck']) {
    await t.test(route, async (t) => {
      const p = await paidPurchase(t, { settings: route === 'auto/recheck' ? { portalAutoAdvance: 'on', intentApproval: 'off' } : undefined });
      p.node.status = { state: 'pending' };
      p.node.tx.status = 'pending';
      assert.notEqual(await p.restart(), 'verified');
      const token = p.services().ops.handoffTokenFor(p.operationId);

      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      Object.assign(p.node, includedAnswers(p.signed));
      const askedBefore = p.node.asked.length;
      p.node.during = () => gate;

      const clicks = Promise.all([
        postJson(p.w.h, `/portal/api/purchase/${p.operationId}/${route}`, { token }),
        postJson(p.w.h, `/portal/api/purchase/${p.operationId}/${route}`, { token }),
      ]);
      await until(() => p.node.asked.length > askedBefore);
      await new Promise((resolve) => { setTimeout(resolve, 40); });
      release();
      const [a, b] = await clicks;
      assert.deepEqual([a.status, b.status], [200, 200]);
      // Wait if poll returned pending while the single check settled.
      await until(() => p.deliveries.length === 1);
      assert.equal(await held(p), false);
      assert.equal((await p.state()).status, 'settled_verified');
      assert.equal(p.node.asked.length - askedBefore, 4, 'exactly one chain verification pass for two simultaneous clicks');
      assert.deepEqual([p.deliveries, started(p), p.node.sent], [[p.operationId], 1, []]);
    });
  }
});

test('stop file, paused purchase, and a missing wallet lane row keep their rules on the page recheck', async (t) => {
  const p = await paidPurchase(t, { settings: { portalAutoAdvance: 'on', intentApproval: 'off' } });
  const kill = join(p.w.h.config.dataDir, 'KILL');
  const token = p.services().ops.handoffTokenFor(p.operationId);
  const paused = () => p.w.h.app.db.prepare('SELECT 1 FROM stop_suspensions WHERE operation_id = ?').get(p.operationId) !== undefined;
  p.node.status = { state: 'pending' };
  p.node.tx.status = 'pending';
  writeFileSync(kill, '');
  assert.equal(await p.restart(), 'readback_only');

  // Under KILL file: protocol/recheck refuses writes_stopped, auto/recheck changes nothing.
  Object.assign(p.node, includedAnswers(p.signed));
  assert.equal((await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token })).body.error, 'writes_stopped');
  const autoStopped = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/auto/recheck`, { token });
  assert.equal(autoStopped.status, 200);
  assert.deepEqual([(await p.state()).status, await held(p), paused()], ['broadcast_reported', true, true]);

  // Remove KILL file: purchase is still paused; automatic recheck refuses writes_suspended.
  unlinkSync(kill);
  assert.equal((await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token })).body.error, 'writes_suspended');
  assert.equal((await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/auto/recheck`, { token })).body.error, 'writes_suspended');

  // Explicit resume while not found keeps the pause and leaves the purchase held.
  p.node.status = { state: 'not_found' };
  p.node.tx = null;
  const notFound = await postJson(p.w.h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token, resume: true });
  assert.deepEqual([notFound.status, notFound.body.status, await held(p), paused()], [200, 'broadcast_reported', true, true]);

  // A payment with only a dispatch history record and no wallet lane row (stopped between confirmTx and broadcastTx) stays held.
  const q = await paidPurchase(t, { reported: false, retained: false });
  await q.services().clientJournal.put(`devnet/native-dispatch-history/${q.lane}`, [{ kind: 'signed', hash: q.signed.hash }]);
  assert.equal(await q.restart(), 'no_signed_copy');
  const qToken = q.services().ops.handoffTokenFor(q.operationId);
  const qRes = await postJson(q.w.h, `/portal/api/purchase/${q.operationId}/protocol/recheck`, { token: qToken });
  assert.deepEqual([qRes.status, qRes.body.status, await held(q), (await q.state()).blocked], [200, 'payment_handoff', true, true]);
  assert.deepEqual([q.deliveries, q.node.sent], [[], []]);
});

test('portal payment texts say the payment may be out, not to pay again, and that checking goes on without promising it will appear', () => {
  const portal = readFileSync(new URL('../public/portal/portal.js', import.meta.url), 'utf8');
  assert.doesNotMatch(portal, /shows the payment once the server finds it/);
  assert.equal((portal.match(/The check goes on\./g) ?? []).length, 2);
});
