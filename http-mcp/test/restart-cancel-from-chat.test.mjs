// After a restart: `cancel_wallet_handoff` cancels a held purchase only when its saved state, read under the purchase's
// own write lock, proves that nothing was signed, claimed, issued or sent (no Agreement, no hold, no payment, no
// delivery). "Approved but not claimed" may be cancelled and its approval is dead afterwards; an unreadable or unclear
// state refuses and says why; Start and Pay refuse after the cancel, including after another restart.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import './helpers/lift-purchase-hold.mjs';

const { createStartIntents } = await import('../src/portal/start-intent.mjs');
const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { tool } = await import('./helpers/flows.mjs');
const { postJson, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { TEST_FEE_LIMIT } = await import('./helpers/fee-limits.mjs');

const HASH = 'a'.repeat(64);
const CANCEL = (h, buyer, id) => tool(h, buyer.user, 'cancel_wallet_handoff', { operationId: id });

async function preparedAndRestarted(t, { settings, mutate, withRecoveryRow = false } = {}) {
  const node = tp1Node();
  const w = await admittedSessionWorld(t, { node, settings });
  const buyer = await w.linkBuyer();
  const { prepared, journal } = await w.openSession(buyer);
  const { accountId, wallet } = buyer, id = prepared.id;
  const services = () => w.h.app.services, db = () => w.h.app.db;
  if (withRecoveryRow) services().switchOn.reserveEffectIds({ operationId: id, accountId, wallet, effect: 'agreementIdentity' });
  await mutate?.({ db: db(), services: services(), journal, id, accountId, wallet, prepared });
  await w.restart();
  const token = services().ops.handoffTokenFor(id);
  return { w, node, buyer, accountId, wallet, id, token, services, db, prepared };
}

test('a prepared purchase can be cancelled from the chat after a restart, stays cancelled across another restart, and Start and Pay refuse afterwards', async (t) => {
  const c = await preparedAndRestarted(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const sessionsBefore = c.w.captured.protocols.length;

  const cancelled = await CANCEL(c.w.h, c.buyer, c.id);
  assert.deepEqual({ operationId: cancelled.operationId, status: cancelled.status, cancelled: cancelled.cancelled },
    { operationId: c.id, status: 'cancelled', cancelled: true });
  assert.equal(c.w.captured.protocols.length, sessionsBefore, 'cancel opens no buyer session');

  const row = c.db().prepare('SELECT status, withdrawn_at FROM operations WHERE id = ?').get(c.id);
  assert.equal(row.status, 'cancelled');
  assert.ok(row.withdrawn_at, 'approval is marked withdrawn on cancel');

  // Start and Pay refuse after the cancel.
  const start = await postJson(c.w.h, `/portal/api/purchase/${c.id}/intent/start`, { token: c.token, address: c.wallet });
  assert.equal(start.status, 409);
  const approve = await postJson(c.w.h, `/portal/api/purchase/${c.id}/approve`, { token: c.token, challengeId: 'c', signature: 's' });
  assert.equal(approve.status, 409);
  const handoff = await postJson(c.w.h, `/portal/api/purchase/${c.id}/handoff`, { token: c.token });
  assert.equal(handoff.status, 409);
  assert.equal(c.services().switchOn.starts.current(c.id), null);

  // Another restart keeps the cancel final, and the same wallet can now prepare a new purchase.
  await c.w.restart();
  const afterRestart = c.db().prepare('SELECT status, withdrawn_at FROM operations WHERE id = ?').get(c.id);
  assert.deepEqual(afterRestart, row);
  assert.equal((await postJson(c.w.h, `/portal/api/purchase/${c.id}/intent/start`, { token: c.token, address: c.wallet })).status, 409);
  assert.equal((await postJson(c.w.h, `/portal/api/purchase/${c.id}/handoff`, { token: c.token })).status, 409);
  const { operation: next } = await c.services().purchases.prepare({ ...c.w.prepareArgs(c.buyer), idempotencyKey: 'after-restart-cancel' });
  assert.notEqual(next.id, c.id);
  assert.equal(next.status, 'agreement_pending');
});

test('an approved but unclaimed purchase can be cancelled from the chat after a restart and its approval is dead afterwards', async (t) => {
  const c = await preparedAndRestarted(t, {
    withRecoveryRow: true,
    mutate({ db, services, id, accountId, wallet, prepared }) {
      const chg = services.challenges.issue({ purpose: 'approve-purchase', address: wallet, accountId, binding: { operation: id } });
      db.prepare("UPDATE operations SET status = 'approved' WHERE id = ?").run(id);
      db.prepare('INSERT INTO approvals (id, operation_id, challenge_id, signer_address, terms_hash, signature, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('apr-1', id, chg.challengeId, wallet, prepared.termsHash, 'sig', new Date().toISOString());
    },
  });

  const cancelled = await CANCEL(c.w.h, c.buyer, c.id);
  assert.deepEqual({ operationId: cancelled.operationId, status: cancelled.status, cancelled: cancelled.cancelled },
    { operationId: c.id, status: 'cancelled', cancelled: true });

  // Open page Pay (handoff) and Approve refuse, approval is withdrawn in SQLite (triggers block new approvals/coordinates), and recovery row is terminal.
  const handoff = await postJson(c.w.h, `/portal/api/purchase/${c.id}/handoff`, { token: c.token });
  assert.equal(handoff.status, 409);
  const approve = await postJson(c.w.h, `/portal/api/purchase/${c.id}/approve`, { token: c.token, challengeId: 'c', signature: 's' });
  assert.equal(approve.status, 409);
  assert.ok(c.db().prepare('SELECT withdrawn_at FROM operations WHERE id = ?').get(c.id).withdrawn_at);
  assert.throws(() => c.services().coordinates.save({ operationId: c.id, kind: 'dem-transfer', network: c.prepared.terms.network,
    from: c.wallet, nonceFence: 0, expectedNonce: 1, target: c.prepared.terms.seller.payee, amountOs: c.prepared.terms.price.amountOs, payload: {} }), /dacs_approval_withdrawn/);
  assert.equal(c.db().prepare('SELECT state FROM purchase_session_recovery WHERE operation_id = ?').get(c.id).state, 'terminal');

  // After another restart, still cancelled and dead.
  await c.w.restart();
  assert.equal(c.services().ops.get(c.accountId, c.id).status, 'cancelled');
  assert.equal((await postJson(c.w.h, `/portal/api/purchase/${c.id}/handoff`, { token: c.token })).status, 409);
});

const REFUSED_CASES = [
  ['issued Agreement CREATE delivery', ({ db, id, accountId, wallet, prepared }) => {
    db.prepare(`INSERT INTO agreement_create_deliveries
      (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at)
      VALUES (?, ?, ?, ?, ?, 'demos-storage-program-create', ?, ?, ?, 'issued', ?)`)
      .run('del-1', id, accountId, wallet, prepared.termsHash, Buffer.from('{}'), HASH, TEST_FEE_LIMIT.feeCeilingOs, new Date().toISOString());
  }],
  ['claimed Agreement CREATE delivery', ({ db, id, accountId, wallet, prepared }) => {
    db.prepare(`INSERT INTO agreement_create_deliveries
      (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at, claimed_at)
      VALUES (?, ?, ?, ?, ?, 'demos-storage-program-create', ?, ?, ?, 'claimed', ?, ?)`)
      .run('del-2', id, accountId, wallet, prepared.termsHash, Buffer.from('{}'), HASH, TEST_FEE_LIMIT.feeCeilingOs, new Date().toISOString(), new Date().toISOString());
  }],
  ['payment coordinates', ({ services, id, wallet, prepared }) => {
    services.coordinates.save({ operationId: id, kind: 'dem-transfer', network: prepared.terms.network, from: wallet, nonceFence: 0, expectedNonce: 1,
      target: prepared.terms.seller.payee, amountOs: prepared.terms.price.amountOs, payload: {} });
  }],
  ['wallet report', ({ db, id }) => {
    db.prepare('INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, recorded_at) VALUES (?, 1, ?, ?, ?)')
      .run(id, HASH, HASH, new Date().toISOString());
  }],
  ['relay capability', ({ db, id, accountId, wallet }) => {
    db.prepare('INSERT INTO relay_capabilities (capability_hash, account_id, operation_id, wallet, phases, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(HASH, accountId, id, wallet, '["bind"]', new Date(Date.now() + 60_000).toISOString(), new Date().toISOString());
  }],
  ['signed relay grant', ({ db, id, accountId, wallet }) => {
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', ?, 'unsigned')`)
      .run(HASH, id, accountId, wallet, HASH, Date.now() + 60_000);
  }],
  ['wallet anchor hold event', ({ services, id }) => {
    services.ops.record(id, 'protocol_wallet_anchor_intent', { logicalAddress: 'dacs3:agreement:test' });
  }],
  ['recorded Agreement signatures', ({ db, id, services, accountId }) => {
    const state = { ...services.ops.get(accountId, id).state };
    state.protocol = { ...state.protocol, signatures: [{ party: 'buyer', value: 'sig' }] };
    db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
  }],
  ['recorded Agreement', ({ db, id, services, accountId }) => {
    const state = { ...services.ops.get(accountId, id).state };
    state.protocol = { ...state.protocol, agreement: { hash: HASH } };
    db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
  }],
  ['recorded delivery', ({ db, id, services, accountId }) => {
    const state = { ...services.ops.get(accountId, id).state };
    state.protocol = { ...state.protocol, delivery: { status: 'ready' } };
    db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), id);
  }],
  ['wallet journal plan for this purchase', async ({ journal, prepared }) => {
    await journal.put('sr2/adapter/plan-1', { logicalAddress: `dacs3:agreement:${prepared.terms.protocol.jobId}`, stage: 'prepared' });
  }],
];

test('cancel from the chat after a restart refuses and says why whenever any sign, claim, issue, hold, payment, delivery, or unreadable state exists', async (t) => {
  for (const [label, mutate] of REFUSED_CASES) {
    await t.test(label, async (t) => {
      const c = await preparedAndRestarted(t, { withRecoveryRow: true, mutate });
      const rows = databaseRows(c.db());
      const res = await CANCEL(c.w.h, c.buyer, c.id);
      assert.equal(res.error, 'recovery_held', `${label}: ${JSON.stringify(res)}`);
      assert.ok(typeof res.message === 'string' && res.message.length > 10, `${label}: explains why`);
      assert.equal(databaseRows(c.db()), rows, `${label}: nothing written`);
    });
  }

  // Unreadable state JSON in operations refuses and says why.
  await t.test('unreadable state JSON', async (t) => {
    const c = await preparedAndRestarted(t, { withRecoveryRow: true });
    c.db().prepare("UPDATE operations SET state = '{not-json' WHERE id = ?").run(c.id);
    const rows = databaseRows(c.db());
    const res = await CANCEL(c.w.h, c.buyer, c.id);
    assert.equal(res.error, 'recovery_held');
    assert.match(res.message, /unreadable/i);
    assert.equal(databaseRows(c.db()), rows);
  });

  // Stop file and paused purchase keep their effect.
  await t.test('stop file and paused purchase', async (t) => {
    const c = await preparedAndRestarted(t, { withRecoveryRow: true });
    const kill = join(c.w.h.config.dataDir, 'KILL');
    const rows = databaseRows(c.db());
    writeFileSync(kill, '');
    assert.equal((await CANCEL(c.w.h, c.buyer, c.id)).error, 'writes_stopped');
    assert.equal(databaseRows(c.db()), rows);
    unlinkSync(kill);
    c.db().prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(c.id, new Date().toISOString());
    assert.equal((await CANCEL(c.w.h, c.buyer, c.id)).error, 'writes_suspended');
    assert.equal(c.services().ops.get(c.accountId, c.id).status, 'agreement_pending');
  });
});

test('cancel against a Start click at the same moment: exactly one wins', async (t) => {
  // Leg 1: after a restart, concurrent cancel and Start click -> cancel wins, Start refuses.
  const c = await preparedAndRestarted(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const [cancelled, start] = await Promise.all([
    CANCEL(c.w.h, c.buyer, c.id),
    postJson(c.w.h, `/portal/api/purchase/${c.id}/intent/start`, { token: c.token, address: c.wallet }),
  ]);
  assert.equal(cancelled.cancelled, true);
  assert.equal(start.status, 409);
  assert.equal(c.services().switchOn.starts.current(c.id), null);
  assert.equal(c.services().ops.get(c.accountId, c.id).status, 'cancelled');

  // Leg 2: intent/start pauses on getAddressNonce while cancel commits -> intent/start re-reads DB and refuses before issuing.
  const c2 = await preparedAndRestarted(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const { ops, accounts } = c2.services();
  const terms = structuredClone(c2.prepared.terms);
  delete terms.protocol.agreementContext;
  c2.db().prepare('UPDATE operations SET terms = ? WHERE id = ?').run(JSON.stringify(terms), c2.id);
  let nonceArrived, releaseNonce;
  const nonceHit = new Promise((resolve) => { nonceArrived = resolve; });
  const nonceGate = new Promise((resolve) => { releaseNonce = resolve; });
  const startPurchases = {
    portalOperation: (id, tok) => ops.getByHandoff(id, tok),
    agreementIdentity: async ({ operationId, token }) => {
      const op = ops.getByHandoff(operationId, token);
      return { operation: { ...op, state: { ...op.state, protocol: { ...op.state.protocol, listing: {}, identity: { bundle: {} } } } } };
    },
  };
  const starts = createStartIntents({ purchases: startPurchases, accounts, chain: { getAddressNonce: async () => { nonceArrived(); await nonceGate; return 0; } } });
  const mini = express();
  const api = (fn) => async (req, res) => { try { res.json(await fn(req, res)); } catch (err) { res.status(409).json({ error: err.code ?? 'error', message: err.message }); } };
  starts.mount(mini, { api, json: express.json(), purchaseView: (op, extra) => ({ id: op.id, status: op.status, ...extra }), address: (v) => v });
  const srv = http.createServer(mini);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { srv.close(() => resolve()); srv.closeAllConnections?.(); }));
  const miniH = { origin: `http://127.0.0.1:${srv.address().port}` };

  const startPromise = postJson(miniH, `/portal/api/purchase/${c2.id}/intent/start`, { token: c2.token, address: c2.wallet });
  const raced = await Promise.race([nonceHit.then(() => 'nonce'), startPromise.then((res) => `early:${res.status}:${JSON.stringify(res.body)}`)]);
  assert.equal(raced, 'nonce');
  const cancelRes = await CANCEL(c2.w.h, c2.buyer, c2.id);
  releaseNonce();
  const startRes = await startPromise;
  assert.equal(cancelRes.cancelled, true);
  assert.deepEqual([startRes.status, startRes.body.error], [409, 'intent_refused']);
  assert.equal(starts.current(c2.id), null);
  assert.equal(ops.get(c2.accountId, c2.id).status, 'cancelled');
});

test('cancel from the chat succeeds after a claim attempt that was refused', async (t) => {
  const c = await preparedAndRestarted(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  // Attempt a claim with no issued delivery (refused with 409).
  const claimBody = canonicalize({ challengeId: 'chg-none', feeCeilingOs: TEST_FEE_LIMIT.feeCeilingOs, signature: 'sig', token: c.token });
  const refusedClaim = await fetch(`${c.w.h.origin}/portal/api/purchase/${c.id}/agreement-create/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: claimBody,
  });
  assert.equal(refusedClaim.status, 409);

  const cancelled = await CANCEL(c.w.h, c.buyer, c.id);
  assert.deepEqual({ operationId: cancelled.operationId, status: cancelled.status, cancelled: cancelled.cancelled },
    { operationId: c.id, status: 'cancelled', cancelled: true });

  // A later claim still refuses.
  const lateClaim = await fetch(`${c.w.h.origin}/portal/api/purchase/${c.id}/agreement-create/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: claimBody,
  });
  assert.equal(lateClaim.status, 409);
});
