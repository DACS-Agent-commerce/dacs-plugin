// After a restart: `cancel_wallet_handoff` cancels a held purchase only when its saved state is exactly what `prepare` leaves. Each
// single sign of a later step, set alone, and each input that is missing or unreadable refuses, says why and writes nothing. Of a
// cancel and a step, a plan or another cancel at the same moment, one wins. Start and Pay refuse after the cancel, also after
// another restart. The purchases are prepared by the enabled app itself.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { once } from 'node:events';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { canonicalize } from '@kynesyslabs/dacs';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import './helpers/lift-purchase-hold.mjs';

const { createStartIntents } = await import('../src/portal/start-intent.mjs');
const { createRestartCancel } = await import('../src/sdk/restart-readback.mjs');
const { openDatabase } = await import('../src/store/database.mjs');
const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { tool, toolRaw } = await import('./helpers/flows.mjs');
const { postJson, recoveryRow, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { TEST_FEE_LIMIT } = await import('./helpers/fee-limits.mjs');

const HASH = 'a'.repeat(64);
const NOTHING_SIGNED = /nothing was signed/i;
const CANCEL = (h, buyer, id) => tool(h, buyer.user, 'cancel_wallet_handoff', { operationId: id });
/** The whole answer of the cancel tool: its members and its text. */
async function cancelText(h, buyer, id) {
  const { structuredContent, content } = await toolRaw(h, buyer.user, 'cancel_wallet_handoff', { operationId: id });
  return { ...structuredContent, text: content.map(({ text }) => text).join('\n') };
}

async function preparedAndRestarted(t, { settings, mutate } = {}) {
  const node = tp1Node();
  const w = await admittedSessionWorld(t, { node, settings });
  const buyer = await w.linkBuyer();
  const { prepared, journal } = await w.openSession(buyer);
  const { accountId, wallet } = buyer, id = prepared.id;
  const services = () => w.h.app.services, db = () => w.h.app.db;
  await mutate?.({ db: db(), services: services(), journal, id, accountId, wallet, prepared });
  await w.restart();
  const token = services().ops.handoffTokenFor(id);
  return { w, node, buyer, accountId, wallet, id, token, services, db, prepared };
}

// Many purchases in one app, so many cases need only one restart. An account may keep only a few prepared purchases open, so each
// buyer prepares at most PER_BUYER of them beside the one that opened its session.
const PER_BUYER = 7;
const MANY = { purchaseLimits: { maxUnpaidPerAccount: 999, maxUnpaidPerWallet: 999, maxStartsPerHour: 999 } };
/**
 * Prepares one purchase for each function in `mutations` (null leaves the purchase as it is) and restarts the app. `purchases`
 * holds their parts in the same order. `cancel` is the cancel after a restart itself, with `inputs` in place of its own ones.
 */
async function manyRestarted(t, mutations) {
  const w = await admittedSessionWorld(t, { settings: MANY }), purchases = [];
  const services = () => w.h.app.services, db = () => w.h.app.db;
  let buyer, journal;
  for (const mutate of mutations) {
    if (purchases.length % PER_BUYER === 0) { buyer = await w.linkBuyer(); ({ journal } = await w.openSession(buyer)); }
    const { operation: prepared } = await services().purchases.prepare(w.prepareArgs(buyer, `many-order-${purchases.length}`));
    const purchase = { id: prepared.id, prepared, ...buyer };
    await mutate?.({ ...purchase, db: db(), services: services(), journal });
    purchases.push(purchase);
  }
  await w.restart();
  const saved = async () => JSON.stringify([databaseRows(db()), await services().clientJournal.entries()]);
  function restartCancel(inputs = {}) {
    const { ops, accounts, clientJournal, switchOn: { currentBindingDigest } } = services();
    return createRestartCancel({ db: db(), ops, accounts, held: new Map(purchases.map(({ id }) => [id, 'recovery_readback_only'])), starts: null,
      journalOf: () => clientJournal, currentBindingDigest, stopped: () => false, now: Date.now, ...inputs });
  }
  const cancel = ({ id, accountId, wallet }, inputs) => restartCancel(inputs)({ accountId, operationId: id, wallet });
  const statusOf = ({ id }) => db().prepare('SELECT status FROM operations WHERE id = ?').get(id).status;
  return { w, buyer: purchases[0], purchases, services, db, saved, restartCancel, cancel, statusOf };
}

const cancelledEvents = (services, id) => services().ops.history(id).filter(({ type }) => type === 'cancelled').length;

test('a prepared purchase can be cancelled from the chat after a restart, stays cancelled across another restart, and Start and Pay refuse afterwards', async (t) => {
  const c = await preparedAndRestarted(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const sessionsBefore = c.w.captured.protocols.length;

  const cancelled = await cancelText(c.w.h, c.buyer, c.id);
  assert.deepEqual(cancelled, { operationId: c.id, status: 'cancelled', cancelled: true, text: `Cancelled ${c.id}. Nothing was signed, claimed, issued or sent.` });
  assert.equal(c.w.captured.protocols.length, sessionsBefore, 'cancel opens no buyer session');

  const row = c.db().prepare('SELECT status, withdrawn_at FROM operations WHERE id = ?').get(c.id);
  assert.equal(row.status, 'cancelled');
  assert.ok(row.withdrawn_at, 'approval is marked withdrawn on cancel');
  assert.equal(recoveryRow(c.w.h, c.id).state, 'terminal');
  assert.throws(() => c.services().coordinates.save({ operationId: c.id, kind: 'dem-transfer', network: c.prepared.terms.network,
    from: c.wallet, nonceFence: 0, expectedNonce: 1, target: c.prepared.terms.seller.payee, amountOs: c.prepared.terms.price.amountOs, payload: {} }), /dacs_approval_withdrawn/);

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

const at = (ms = 0) => new Date(Date.now() + ms).toISOString();
// The delivery takes its id from the recovery row, as the real one does.
const issueDelivery = (state, deliveryId) => ({ db, id, accountId, wallet, prepared }) => db.prepare(`INSERT INTO agreement_create_deliveries
  (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at, claimed_at)
  VALUES (?, ?, ?, ?, ?, 'demos-storage-program-create', ?, ?, ?, ?, ?, ?)`)
  .run(deliveryId ?? db.prepare('SELECT delivery_id FROM purchase_session_recovery WHERE operation_id = ?').get(id).delivery_id, id, accountId, wallet, prepared.termsHash, Buffer.from('{}'), HASH, TEST_FEE_LIMIT.feeCeilingOs, state, at(), state === 'claimed' ? at() : null);
// Changes one member of the saved state, and nothing else.
function changeState(change) {
  return ({ db, id }) => {
    const state = JSON.parse(db.prepare('SELECT state FROM operations WHERE id = ?').get(id).state);
    db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(change(state) ?? state), id);
  };
}
const saveMember = (member, value) => changeState((state) => { state.protocol[member] = value; });
const holds = (member) => new RegExp(`the purchase already holds ${member}, so`);
const recordEvent = (type, data = {}) => ({ services, id }) => services.ops.record(id, type, data);
const challengeOf = ({ services, wallet, accountId }, binding, purpose = 'approve-purchase') => services.challenges.issue({ purpose, address: wallet, accountId, binding });
const ASKED = /a signature may already have been asked for/, DELIVERY = /an Agreement CREATE delivery exists/, RECORDED = /a wallet journal record exists/, HISTORY = /the saved history is not that of a prepared purchase/;

// Each sign is the only difference from a purchase that cancels: [the sign, how it is saved, why the cancel refuses].
const REFUSED_CASES = [
  ['issued Agreement CREATE delivery', issueDelivery('issued'), DELIVERY],
  ['claimed Agreement CREATE delivery', issueDelivery('claimed'), DELIVERY],
  ['Agreement CREATE delivery of another reservation', issueDelivery('issued', 'TEST-other'), /purchase hold \(recovery_ids_changed\) cannot be cancelled/],
  ['payment coordinates', ({ services, id, wallet, prepared }) => {
    services.coordinates.save({ operationId: id, kind: 'dem-transfer', network: prepared.terms.network, from: wallet, nonceFence: 0, expectedNonce: 1,
      target: prepared.terms.seller.payee, amountOs: prepared.terms.price.amountOs, payload: {} });
  }, /payment coordinates exist/],
  ['wallet report', ({ db, id }) => {
    db.prepare('INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, recorded_at) VALUES (?, 1, ?, ?, ?)').run(id, HASH, HASH, at());
  }, /a wallet report exists/],
  ['relay capability', ({ db, id, accountId, wallet }) => {
    db.prepare('INSERT INTO relay_capabilities (capability_hash, account_id, operation_id, wallet, phases, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(HASH, accountId, id, wallet, '["bind"]', at(60_000), at());
  }, /a wallet relay capability was issued/],
  ['signed relay grant', ({ db, id, accountId, wallet }) => {
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', ?, 'unsigned')`)
      .run(HASH, id, accountId, wallet, HASH, Date.now() + 60_000);
  }, /a signed relay grant exists/],
  ['wallet anchor hold event', recordEvent('protocol_wallet_anchor_intent', { logicalAddress: 'dacs3:agreement:test' }), HISTORY],
  ['recorded Agreement signatures', saveMember('signatures', [{ party: 'buyer', value: 'sig' }]), holds('signatures')],
  ['recorded Agreement', saveMember('agreement', { hash: HASH }), holds('agreement')],
  ['recorded delivery', saveMember('delivery', { status: 'ready' }), holds('delivery')],
  ['wallet journal plan for this purchase', ({ journal, prepared }) => journal.put('sr2/adapter/plan-1', { logicalAddress: `dacs3:agreement:${prepared.terms.protocol.jobId}`, stage: 'prepared' }), RECORDED],
  ['wallet journal record that names this purchase', ({ journal, id }) => journal.put('sr2/adapter/plan-2', { operationId: id }), RECORDED],
  ['wallet journal key that names this purchase', ({ journal, id }) => journal.put(`TEST/${id}`, { stage: 'prepared' }), RECORDED],
  // The buyer's identity and session steps before the Agreement.
  ['identity signature asked for', saveMember('identity', { message: 'TEST' }), holds('identity')],
  ['seller challenge', saveMember('challenge', { sessionNonce: 'TEST' }), holds('challenge')],
  ['identity signed', saveMember('buyerBundle', { presentation: { signatures: [{ signature: 'TEST' }] } }), holds('buyerBundle')],
  ['session delegation asked for', saveMember('sessionDelegation', { payload: { version: '1' } }), holds('sessionDelegation')],
  ['session delegation message', saveMember('delegationMessage', 'TEST'), holds('delegationMessage')],
  ['session signed', saveMember('sessionDelegation', { payload: { version: '1' }, signature: 'TEST' }), holds('sessionDelegation')],
  ['session begun', saveMember('sessionBegin', { claim: 'TEST' }), holds('sessionBegin')],
  ['session command capability', saveMember('sessionCommandCapability', { token: 'TEST' }), holds('sessionCommandCapability')],
  ['Agreement plan', saveMember('planned', { anchorMessage: null }), holds('planned')],
  ['wallet anchor hold', saveMember('walletAnchor', { logicalAddress: 'TEST' }), holds('walletAnchor')],
  ['a member outside the protocol state', changeState((state) => { state.txHash = HASH; }), holds('txHash')],
  ['a write attempt', changeState(({ protocol }) => { protocol.attempts = [{ step: 'agreement' }]; }), /the list of write attempts is missing or not empty/],
  ['a later stage', saveMember('stage', 'agreement-signing'), /the purchase is at agreement_pending\/agreement-signing, later than prepared/],
  ['a later status', ({ db, id }) => { db.prepare("UPDATE operations SET status = 'awaiting_approval' WHERE id = ?").run(id); }, /the purchase is at awaiting_approval\/identity, later than prepared/],
  ['an event of a later step', recordEvent('protocol_identity_requested'), HISTORY],
  // Signatures and claims that only the challenge and approval tables show.
  ['approval signature asked for', (parts) => { challengeOf(parts, { operation: parts.id }); }, ASKED],
  ['Agreement CREATE claim asked for', (parts) => { challengeOf(parts, { operation: parts.id }, 'agreement-create-claim'); }, ASKED],
  ['approval challenge claimed', (parts) => {
    const { challengeId } = challengeOf(parts, {});
    parts.db.prepare('UPDATE challenges SET consumed_at = ?, consumed_by = ? WHERE id = ?').run(at(), parts.id, challengeId);
  }, /an approval challenge was already claimed/],
  ['approval signature stored', (parts) => {
    const { challengeId } = challengeOf(parts, {});
    parts.db.prepare('INSERT INTO approvals (id, operation_id, challenge_id, signer_address, terms_hash, signature, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('apr-1', parts.id, challengeId, parts.wallet, parts.prepared.termsHash, 'sig', at());
  }, /an approval is already recorded/],
];

test('cancel from the chat after a restart refuses and says why whenever any sign, claim, issue, hold, payment, delivery, or unreadable state exists', async (t) => {
  const c = await manyRestarted(t, [...REFUSED_CASES.map(([, mutate]) => mutate), null]), { h } = c.w, untouched = c.purchases.at(-1);
  for (const [index, [label, , reason]] of REFUSED_CASES.entries()) {
    await t.test(label, async () => {
      const before = await c.saved(), res = await CANCEL(h, c.purchases[index], c.purchases[index].id);
      assert.equal(res.error, 'recovery_held', `${label}: ${JSON.stringify(res)}`);
      assert.match(res.message, reason, `${label}: explains why`);
      assert.match(res.message, /so this purchase was not cancelled/);
      assert.doesNotMatch(res.message, NOTHING_SIGNED);
      assert.equal(await c.saved(), before, `${label}: nothing written`);
    });
  }

  await t.test('the same purchase without any sign', async () => {
    assert.deepEqual(await cancelText(h, untouched, untouched.id), { operationId: untouched.id, status: 'cancelled', cancelled: true, text: `Cancelled ${untouched.id}. Nothing was signed, claimed, issued or sent.` });
  });

  // Unreadable state JSON in operations refuses and says why.
  await t.test('unreadable state JSON', async (t) => {
    const c = await preparedAndRestarted(t);
    c.db().prepare("UPDATE operations SET state = '{not-json' WHERE id = ?").run(c.id);
    const rows = databaseRows(c.db());
    const res = await CANCEL(c.w.h, c.buyer, c.id);
    assert.equal(res.error, 'recovery_held');
    assert.match(res.message, /unreadable/i);
    assert.equal(databaseRows(c.db()), rows);
  });

  // Stop file and paused purchase keep their effect.
  await t.test('stop file and paused purchase', async (t) => {
    const c = await preparedAndRestarted(t);
    const kill = join(c.w.h.config.dataDir, 'KILL');
    const rows = databaseRows(c.db());
    writeFileSync(kill, '');
    assert.equal((await CANCEL(c.w.h, c.buyer, c.id)).error, 'writes_stopped');
    assert.equal(databaseRows(c.db()), rows);
    unlinkSync(kill);
    c.db().prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(c.id, new Date().toISOString());
    const pausedRows = databaseRows(c.db());
    const paused = await CANCEL(c.w.h, c.buyer, c.id);
    assert.equal(paused.error, 'writes_suspended');
    assert.match(paused.message, /purchase page/);
    assert.match(paused.message, /No there ends it only while that button is shown and no wallet has fetched the Agreement request/);
    assert.equal(databaseRows(c.db()), pausedRows);
    assert.equal(c.services().ops.get(c.accountId, c.id).status, 'agreement_pending');
  });
});

test('a general pause saved at a start under the stop file does not block cancelling a later prepared purchase after the file is removed', async (t) => {
  const w = await admittedSessionWorld(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const buyer = await w.linkBuyer();
  const kill = join(w.h.config.dataDir, 'KILL');
  writeFileSync(kill, '');
  await w.restart();
  assert.ok(w.h.app.db.prepare("SELECT 1 FROM stop_suspensions WHERE operation_id = '*'").get(), 'start under stop file saves the general pause');

  unlinkSync(kill);
  await w.restart();
  assert.equal(w.h.app.db.prepare("SELECT 1 FROM stop_suspensions WHERE operation_id = '*'").get(), undefined, 'general pause row is removed at a clean start');

  const { prepared } = await w.openSession(buyer);
  await w.restart();

  const cancelled = await cancelText(w.h, buyer, prepared.id);
  assert.deepEqual(cancelled, { operationId: prepared.id, status: 'cancelled', cancelled: true, text: `Cancelled ${prepared.id}. Nothing was signed, claimed, issued or sent.` });
  assert.equal(w.h.app.db.prepare('SELECT status FROM operations WHERE id = ?').get(prepared.id).status, 'cancelled');

  // Even if a general pause row is still present and the wallet is linked again, chat cancel asks only for the purchase's own pause.
  const { operation: relinkedOp } = await w.h.app.services.purchases.prepare({ ...w.prepareArgs(buyer), idempotencyKey: 'relink-after-general' });
  await w.restart();
  w.h.app.db.prepare("INSERT OR REPLACE INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES ('*', ?, 'stopped_at_start', 'startup')").run(new Date().toISOString());
  w.h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(buyer.wallet);
  w.h.app.services.accounts.linkWallet({ accountId: buyer.accountId, address: buyer.wallet, challengeId: 'relink-after-general' });
  const relinkedCancel = await cancelText(w.h, buyer, relinkedOp.id);
  w.h.app.db.prepare("DELETE FROM stop_suspensions WHERE operation_id = '*'").run();
  assert.deepEqual([relinkedCancel.operationId, relinkedCancel.status, relinkedCancel.cancelled], [relinkedOp.id, 'cancelled', true]);
  assert.equal(w.h.app.db.prepare('SELECT status FROM operations WHERE id = ?').get(relinkedOp.id).status, 'cancelled');

  // A purchase with its own pause is still refused, its message names the purchase page, and nothing changes.
  const { operation: ownPaused } = await w.h.app.services.purchases.prepare({ ...w.prepareArgs(buyer), idempotencyKey: 'own-pause-after-general' });
  await w.restart();
  w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(ownPaused.id, new Date().toISOString());
  const before = databaseRows(w.h.app.db);
  const refused = await CANCEL(w.h, buyer, ownPaused.id);
  assert.equal(refused.error, 'writes_suspended');
  assert.match(refused.message, /purchase page/);
  assert.match(refused.message, /No there ends it only while that button is shown and no wallet has fetched the Agreement request/);
  assert.equal(databaseRows(w.h.app.db), before);

  // While a stop file is present every cancel is still refused and nothing changes.
  writeFileSync(kill, '');
  const stopped = await CANCEL(w.h, buyer, ownPaused.id);
  assert.equal(stopped.error, 'writes_stopped');
  assert.equal(databaseRows(w.h.app.db), before);
  unlinkSync(kill);
});

// Writes the recovery row again with `changes`; the row itself allows no such update.
const changeRow = (changes) => ({ db, id }) => {
  const row = { ...db.prepare('SELECT * FROM purchase_session_recovery WHERE operation_id = ?').get(id), ...changes }, names = Object.keys(row);
  db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(id);
  db.prepare(`INSERT INTO purchase_session_recovery (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
};
const setColumn = (column, value) => ({ db, id }) => { db.prepare(`UPDATE operations SET ${column} = ? WHERE id = ?`).run(value, id); };
const changeTerms = (change) => ({ db, id }) => {
  const terms = JSON.parse(db.prepare('SELECT terms FROM operations WHERE id = ?').get(id).terms);
  change(terms);
  db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(JSON.stringify(terms), id);
};
const CONTEXT = /the saved recovery context changed/, UNREADABLE = /the saved purchase state is unreadable/, INCOMPLETE = /the saved purchase state is incomplete or unreadable/, IN_USE = /the wallet journal is unreadable or in use/;

// What the cancel reads, each missing, changed or unreadable alone: [the input, how the saved state changes, why, other inputs].
const INPUT_CASES = [
  ['no recovery row', ({ db, id }) => { db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(id); }, /started with an earlier version/],
  ['a recovery row of another account', changeRow({ account_id: 'TEST-other' }), CONTEXT],
  ['a recovery row of another wallet', changeRow({ wallet: 'TEST-other' }), CONTEXT],
  ['a recovery row of an earlier wallet link', changeRow({ binding_generation: 'TEST-other' }), CONTEXT],
  ['a recovery row of another node binding', changeRow({ startup_binding_digest: 'TEST-other' }), CONTEXT],
  ['a recovery row that is still active', changeRow({ state: 'active' }), /the recovery row is active/],
  ['a recovery row in the middle of a recovery', changeRow({ state: 'recovering' }), /the recovery row is recovering/],
  ['a recovery row that ended', changeRow({ state: 'terminal' }), /the recovery row is terminal/],
  ['unreadable terms', setColumn('terms', '{not-json'), UNREADABLE],
  ['unreadable state', setColumn('state', '{not-json'), UNREADABLE],
  ['empty terms', setColumn('terms', 'null'), INCOMPLETE],
  ['empty state', setColumn('state', 'null'), INCOMPLETE],
  ['terms of another wallet', changeTerms((terms) => { terms.buyer.wallet = 'TEST-other'; }), INCOMPLETE],
  ['terms without a protocol', changeTerms((terms) => { delete terms.protocol; }), INCOMPLETE],
  ['terms without a job id', changeTerms((terms) => { delete terms.protocol.jobId; }), /the job id of this purchase is unknown/],
  ['state without a protocol', changeState((state) => { delete state.protocol; }), INCOMPLETE],
  ['state without a stage', changeState(({ protocol }) => { delete protocol.stage; }), /the purchase is at agreement_pending\/undefined/],
  ['state without its list of attempts', changeState(({ protocol }) => { delete protocol.attempts; }), /the list of write attempts is missing or not empty/],
  ['no history', ({ db, id }) => { db.prepare('DELETE FROM operation_events WHERE operation_id = ?').run(id); }, HISTORY],
  ['no wallet journal', null, /the wallet journal is missing/, { journalOf: () => null }],
  ['no way to a wallet journal', null, /the wallet journal is missing/, { journalOf: undefined }],
  ['a wallet journal whose entries cannot be read', null, /the wallet journal is unreadable/, { journalOf: () => ({ withWalletLock: (key, work) => work(), entries: async () => { throw new Error('TEST'); } }) }],
  ['a hold for an unknown cause', null, /purchase hold \(TEST-other\) cannot be cancelled/, { held: { get: () => 'TEST-other' } }],
  ['no hold', null, /purchase hold \(unknown\) cannot be cancelled/, { held: new Map() }],
  ['an unreadable clock', null, /the server clock is unreadable/, { now: () => NaN }],
];

test('the cancel after a restart refuses when anything it reads is missing, changed or unreadable, and writes nothing', async (t) => {
  const c = await manyRestarted(t, [...INPUT_CASES.map(() => null), null, null, null]), [again, challenged, closedJournal] = c.purchases.slice(INPUT_CASES.length);
  const refused = async (purchase, reason, inputs) => {
    const before = await c.saved();
    await assert.rejects(c.cancel(purchase, inputs), ({ code, message }) => { assert.equal(code, 'recovery_held'); assert.match(message, reason); assert.doesNotMatch(message, NOTHING_SIGNED); return true; });
    assert.equal(await c.saved(), before, 'nothing written');
  };
  for (const [index, [label, mutate, reason, inputs]] of INPUT_CASES.entries()) {
    await t.test(label, async () => {
      const purchase = c.purchases[index];
      mutate?.({ db: c.db(), id: purchase.id });
      await refused(purchase, reason, inputs);
    });
  }
  await t.test('a closed wallet journal', async () => {
    const closed = openDurableWalletJournal({ path: c.w.journalPath, mode: 'open' });
    closed.close();
    await refused(closedJournal, IN_USE, { journalOf: () => closed });
  });
  // Which purchase such a challenge belongs to is unknown, so it refuses every one.
  await t.test('a challenge with an unreadable binding', async () => {
    c.db().prepare("INSERT INTO challenges (id, nonce, purpose, binding, message, issued_at, expires_at) VALUES ('TEST-c', 'TEST-n', 'approve-purchase', '{not-json', 'TEST', ?, ?)").run(at(), at(60_000));
    await refused(challenged, ASKED);
    c.db().prepare("DELETE FROM challenges WHERE id = 'TEST-c'").run();
  });
  // The purchases whose own saved state was left alone cancel with the inputs of the app.
  for (const purchase of [again, challenged, closedJournal, c.purchases[INPUT_CASES.length - 1]]) assert.equal((await c.cancel(purchase)).operation.status, 'cancelled');
});

test('a repeated cancel lifts the hold only when the saved record shows this cancel', async (t) => {
  const c = await manyRestarted(t, Array.from({ length: 7 }, () => null)), { h } = c.w, [own, declinedOnPage, ...changed] = c.purchases;
  const token = c.services().ops.handoffTokenFor(declinedOnPage.id);
  for (const purchase of [own, ...changed]) assert.match((await cancelText(h, c.buyer, purchase.id)).text, NOTHING_SIGNED);
  // At once: the hold is gone, so the ordinary cancel answers that nothing is left to cancel, to its own buyer only, and nothing is written.
  const stranger = await c.w.linkBuyer(), before = await c.saved(), sessions = c.w.captured.protocols.length;
  assert.deepEqual(await cancelText(h, c.buyer, own.id), { operationId: own.id, status: 'cancelled', cancelled: true, text: `Already cancelled: ${own.id}.` });
  assert.equal((await CANCEL(h, stranger, own.id)).error, 'not_found');
  assert.equal(await c.saved(), before);
  assert.equal(c.w.captured.protocols.length, sessions, 'no buyer session is opened');
  // A purchase whose recovery row is still open keeps the ordinary refusal when it is cancelled again.
  const { operation: open } = await c.services().purchases.prepare(c.w.prepareArgs(c.buyer, 'after-the-restart'));
  const no = await postJson(h, `/portal/api/purchase/${open.id}/decline`, { token: c.services().ops.handoffTokenFor(open.id), page: 'start' });
  assert.deepEqual([no.status, no.body.status, recoveryRow(h, open.id).state], [200, 'cancelled', 'active']);
  assert.equal((await CANCEL(h, c.buyer, open.id)).error, 'invalid_state');

  assert.equal((await postJson(h, `/portal/api/purchase/${declinedOnPage.id}/decline`, { token, page: 'start' })).status, 200);
  assert.equal(c.statusOf(declinedOnPage), 'cancelled');
  const [noWithdrawal, otherReason, laterEvent, openRow, noRow] = changed, on = (mutate, { id }) => mutate({ db: c.db(), services: c.services(), id });
  on(setColumn('withdrawn_at', null), noWithdrawal);
  c.db().prepare("UPDATE operation_events SET data = ? WHERE operation_id = ? AND type = 'cancelled'").run(JSON.stringify({ reason: 'TEST' }), otherReason.id);
  on(recordEvent('TEST_later'), laterEvent);
  on(changeRow({ state: 'recovered' }), openRow);
  on(({ db, id }) => db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(id), noRow);

  await c.w.restart();
  const heldOf = async ({ id }) => (await tool(c.w.h, c.buyer.user, 'get_purchase_status', { operationId: id })).recoveryHeld, saved = await c.saved();
  for (const purchase of c.purchases) assert.equal(await heldOf(purchase), true, 'the restart holds it');
  const lifted = await cancelText(c.w.h, c.buyer, own.id);
  assert.deepEqual([lifted.status, lifted.cancelled, NOTHING_SIGNED.test(lifted.text)], ['cancelled', true, false]);
  assert.equal(await heldOf(own), false);
  for (const purchase of [declinedOnPage, noWithdrawal, otherReason, laterEvent, openRow, noRow]) {
    const { error, message } = await CANCEL(c.w.h, c.buyer, purchase.id);
    assert.equal(error, 'recovery_held');
    assert.match(message, purchase === noRow ? /started with an earlier version/ : /this purchase is already cancelled, but not by this cancel, so its hold stays/);
    assert.doesNotMatch(message, /was not cancelled/);
    assert.equal(await heldOf(purchase), true);
  }
  assert.equal(await c.saved(), saved);
});

test('a plan written to the wallet journal while the cancel waits for its lock is seen, and a lock that stays taken refuses', async (t) => {
  const c = await manyRestarted(t, [null, null, null]), [planned, unplanned, busy] = c.purchases, other = await c.w.openJournal();
  // Runs `during(end)` while the lock is taken that the client holds for a whole Agreement submission, as another process would.
  // `end()` does `work` under the lock and frees it; a check that fails frees it too, so the app can close.
  async function submitting({ id }, work, during) {
    const held = Promise.withResolvers(), end = Promise.withResolvers();
    const done = other.withWalletLock(`plugin/agreement/${id}`, async () => { held.resolve(); if (await end.promise) await work?.(); });
    await Promise.race([held.promise, done]);
    try { await during(() => { end.resolve(true); return done; }); } finally { end.resolve(false); await done; }
  }
  const own = c.services().clientJournal;
  const plan = ({ prepared }) => other.put(`sr2/adapter/TEST-${prepared.id}`, { logicalAddress: `dacs3:agreement:${prepared.terms.protocol.jobId}`, stage: 'prepared' });
  for (const [purchase, work] of [[planned, () => plan(planned)], [unplanned, null]]) {
    await submitting(purchase, work, async (end) => {
      const asked = Promise.withResolvers();
      const journal = { entries: () => own.entries(), withWalletLock: (...args) => { asked.resolve(); return own.withWalletLock(...args); } };
      const cancel = c.cancel(purchase, { journalOf: () => journal }).then(({ operation }) => operation.status, ({ code, message }) => [code, message]);
      assert.equal(await Promise.race([asked.promise.then(() => 'waits'), cancel]), 'waits');
      assert.equal(c.statusOf(purchase), 'agreement_pending', 'nothing is cancelled while the lock is taken');
      await end();
      const answer = await cancel;
      if (work) assert.match(String(answer), /recovery_held,a wallet journal record exists for this purchase/);
      else assert.equal(answer, 'cancelled');
      assert.equal(c.statusOf(purchase), work ? 'agreement_pending' : 'cancelled');
    });
  }
  await submitting(busy, null, async () => {
    const before = await c.saved(), refused = await CANCEL(c.w.h, c.buyer, busy.id);
    assert.equal(refused.error, 'recovery_held');
    assert.match(refused.message, IN_USE);
    assert.equal(await c.saved(), before);
  });
  assert.equal((await CANCEL(c.w.h, c.buyer, busy.id)).cancelled, true);
});

test('a stop that could not be saved as a pause refuses the cancel also after the stop file is gone', async (t) => {
  const c = await manyRestarted(t, [null]), [purchase] = c.purchases, { h } = c.w, kill = join(h.config.dataDir, 'KILL');
  const token = c.services().ops.handoffTokenFor(purchase.id), recheck = () => postJson(h, `/portal/api/purchase/${purchase.id}/protocol/recheck`, { token });
  writeFileSync(kill, '');
  c.db().exec('PRAGMA query_only = ON');
  try { assert.equal((await recheck()).body.error, 'writes_stopped'); } finally { c.db().exec('PRAGMA query_only = OFF'); }
  unlinkSync(kill);
  assert.equal(c.db().prepare('SELECT count(*) AS n FROM stop_suspensions').get().n, 0, 'the pause was not saved');
  assert.equal((await CANCEL(h, c.buyer, purchase.id)).error, 'writes_stopped');
  assert.equal(c.statusOf(purchase), 'agreement_pending');
  // The next request saves the pause, which refuses the cancel as well.
  assert.equal((await recheck()).body.error, 'writes_stopped');
  assert.equal((await CANCEL(h, c.buyer, purchase.id)).error, 'writes_suspended');
  assert.equal(c.statusOf(purchase), 'agreement_pending');
});

test('a journal lock that is released badly after the cancel is saved changes neither the answer nor the end of the hold', async (t) => {
  const c = await manyRestarted(t, [null, null]), own = c.services().clientJournal;
  for (const [index, error] of [Object.assign(new Error('TEST fenced'), { code: 'journal-fenced' }), new Error('TEST lock lost')].entries()) {
    const purchase = c.purchases[index], held = new Map([[purchase.id, 'recovery_readback_only']]), revoked = [];
    const journal = { entries: () => own.entries(), async withWalletLock(key, work) { await own.withWalletLock(key, work); throw error; } };
    const { operation, cancelled, message } = await c.cancel(purchase, { held, journalOf: () => journal, starts: { revoke: (id) => revoked.push(id) } });
    assert.deepEqual([operation.status, cancelled], ['cancelled', true], error.message);
    assert.match(message, NOTHING_SIGNED);
    assert.deepEqual([held.has(purchase.id), revoked], [false, [purchase.id]]);
  }
});

const CLAIMING = new URL('./fixtures/claiming-connection-worker.mjs', import.meta.url);
test('a claim that another connection is writing at the moment of the cancel is read, and the cancel refuses', async (t) => {
  const CLAIMS = [['the approval challenge', "UPDATE challenges SET consumed_at = 'now', consumed_by = ?1 WHERE id = 'TEST-claimed'", /an approval challenge was already claimed/],
    ['a session signature', `UPDATE operations SET state = json_set(state, '$.protocol.sessionDelegation', json('{"signature":"TEST"}')) WHERE id = ?1`, holds('sessionDelegation')]];
  const c = await manyRestarted(t, CLAIMS.map(() => null)), own = c.services().clientJournal;
  c.db().prepare("INSERT INTO challenges (id, nonce, purpose, binding, message, issued_at, expires_at) VALUES ('TEST-claimed', 'TEST-n', 'approve-purchase', '{}', 'TEST', ?, ?)").run(at(), at(60_000));
  for (const [index, [label, sql, reason]] of CLAIMS.entries()) {
    const purchase = c.purchases[index], flag = new Int32Array(new SharedArrayBuffer(8));
    const worker = new Worker(CLAIMING, { workerData: { path: c.w.h.config.databasePath, sql, id: purchase.id, flag } }), ended = once(worker, 'exit');
    await Promise.race([once(worker, 'message'), ended]);
    const read = () => { Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); };
    const journal = { withWalletLock: (...args) => own.withWalletLock(...args), async entries() { const entries = await own.entries(); read(); return entries; } };
    try {
      await assert.rejects(c.cancel(purchase, { journalOf: () => journal }), (error) => { assert.equal(error.code, 'recovery_held', label); assert.match(error.message, reason); return true; });
    } finally { read(); assert.deepEqual(await ended, [0]); }
    assert.equal(c.statusOf(purchase), 'agreement_pending', label);
    assert.equal(cancelledEvents(c.services, purchase.id), 0);
  }
});

test('two cancels at the same moment: exactly one cancels', async (t) => {
  const c = await manyRestarted(t, [null, null]), [chat, connections] = c.purchases;
  const texts = (await Promise.all([cancelText(c.w.h, c.buyer, chat.id), cancelText(c.w.h, c.buyer, chat.id)])).map(({ text }) => text);
  assert.equal(texts.filter((text) => NOTHING_SIGNED.test(text)).length, 1, texts.join('\n'));
  assert.equal(cancelledEvents(c.services, chat.id), 1);

  // The same over two connections and two journal handles, as two processes have them.
  const db = openDatabase(c.w.h.config.databasePath), journal = await c.w.openJournal();
  t.after(() => db.close());
  const answers = await Promise.all([c.cancel(connections), c.cancel(connections, { db, journalOf: () => journal })]);
  assert.deepEqual(answers.map(({ message }) => Boolean(message)).sort(), [false, true]);
  assert.deepEqual(answers.map(({ cancelled }) => cancelled), [true, true]);
  assert.equal(cancelledEvents(c.services, connections.id), 1);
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

  // Leg 2: intent/start waits for the buyer's session while cancel commits -> it reads the purchase again and refuses before any step.
  const c2 = await preparedAndRestarted(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  const { ops, accounts } = c2.services();
  let sessionAsked, releaseSession, steps = 0;
  const sessionHit = new Promise((resolve) => { sessionAsked = resolve; });
  const sessionGate = new Promise((resolve) => { releaseSession = resolve; });
  const step = async () => { steps += 1; throw new Error('TEST no step may run'); };
  const startPurchases = Object.fromEntries(['agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept', 'agreementPlan', 'agreementSubmit'].map((name) => [name, step]));
  const starts = createStartIntents({ purchases: startPurchases, accounts, readPurchase: (id, tok) => ops.getByHandoff(id, tok), paidWriteFeeCeilingOs: TEST_FEE_LIMIT.feeCeilingOs,
    admittedBindingFor: async () => { sessionAsked(); await sessionGate; return {}; }, chain: { getAddressNonce: step } });
  const mini = express();
  const api = (fn, { beforeRead } = {}) => async (req, res) => { try { beforeRead?.(req); res.json(await fn(req, res)); } catch (err) { res.status(409).json({ error: err.code ?? 'error', message: err.message }); } };
  starts.mount(mini, { api, json: express.json(), answerView: (op, extra) => ({ id: op.id, status: op.status, ...extra }), address: (v) => v });
  const srv = http.createServer(mini);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { srv.close(() => resolve()); srv.closeAllConnections?.(); }));
  const miniH = { origin: `http://127.0.0.1:${srv.address().port}` };

  const startPromise = postJson(miniH, `/portal/api/purchase/${c2.id}/intent/start`, { token: c2.token, address: c2.wallet });
  const raced = await Promise.race([sessionHit.then(() => 'session'), startPromise.then((res) => `early:${res.status}:${JSON.stringify(res.body)}`)]);
  assert.equal(raced, 'session');
  const cancelRes = await CANCEL(c2.w.h, c2.buyer, c2.id);
  releaseSession();
  const startRes = await startPromise;
  assert.equal(cancelRes.cancelled, true);
  assert.deepEqual([startRes.status, startRes.body.error], [409, 'intent_refused']);
  assert.equal(startRes.body.message, 'This purchase has ended. Open the saved purchase to see where it stands.');
  assert.equal(steps, 0);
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

test('in the running server, a cancel after a restart cancel with a hash reported in between answers already cancelled and writes nothing', async (t) => {
  const c = await preparedAndRestarted(t, { settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  assert.match((await cancelText(c.w.h, c.buyer, c.id)).text, NOTHING_SIGNED);
  assert.equal(recoveryRow(c.w.h, c.id).state, 'terminal');
  c.db().prepare('INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, recorded_at) VALUES (?, 1, ?, ?, ?)')
    .run(c.id, 'd1'.repeat(32), 'e'.repeat(64), at());
  const beforeRows = databaseRows(c.db());
  const beforeJournal = JSON.stringify(await c.services().clientJournal.entries());
  const sessionsBefore = c.w.captured.protocols.length;

  const again = await cancelText(c.w.h, c.buyer, c.id);
  assert.deepEqual(again, { operationId: c.id, status: 'cancelled', cancelled: true, text: `Already cancelled: ${c.id}.` });
  assert.equal(databaseRows(c.db()), beforeRows);
  assert.equal(JSON.stringify(await c.services().clientJournal.entries()), beforeJournal);
  assert.equal(c.w.captured.protocols.length, sessionsBefore);
});
