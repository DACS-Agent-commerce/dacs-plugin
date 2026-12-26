// A cancel that is asked again for a purchase that a cancel ended says so, writes nothing and keeps every pause. The answer is the
// same in the running server, after a new link of the wallet, after a restart and while the purchase is paused.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as installedClient from '@kynesyslabs/dacs-client';

const { createOperationStore } = await import('../src/operations.mjs');
const { alreadyCancelledText, createRepeatedCancel } = await import('../src/sdk/repeated-cancel.mjs');
const { PAYMENT_CANCEL_REASON } = await import('../src/sdk/restart-payment-cancel.mjs');
const { CANCEL_REASON } = await import('../src/sdk/restart-readback.mjs');
const { openDatabase } = await import('../src/store/database.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { cancel, newLink, outside } = await import('./helpers/relinked-purchase-world.mjs');
const { endSession, openForReading, transportHeld } = await import('./helpers/no-transport-world.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');

const { createCoordinateStore } = installedClient;

const ask = (w, { id }) => toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: id });
const pausesOf = (w) => w.h.app.db.prepare('SELECT operation_id FROM stop_suspensions ORDER BY operation_id').all().map((row) => row.operation_id);
const pause = (w, { id }) => w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'TEST')").run(id, new Date().toISOString());
const heldNow = async (w, { id }) => (await toolRaw(w.h, w.buyer.user, 'get_purchase_status', { operationId: id })).structuredContent.recoveryHeld ?? false;

/** Asserts that the repeated cancel of `order` says so and changes nothing outside this process. */
async function saysSo(w, order) {
  const before = await w.saved(), quiet = outside(w), { isError, content, structuredContent } = await ask(w, order);
  assert.ok(!isError, JSON.stringify(content));
  assert.deepEqual([structuredContent, content[0].text], [{ operationId: order.id, status: 'cancelled', cancelled: true }, `Already cancelled: ${order.id}.`]);
  assert.deepEqual([await w.saved(), outside(w)], [before, quiet]);
}

test('a purchase that the client cancelled says so when it is asked again', async (t) => {
  const w = await startToDeliveryWorld(t), order = await w.issued('first');
  assert.equal((await cancel(w, order)).cancelled, true);
  await t.test('in the running server', () => saysSo(w, order));
  pause(w, order);
  await t.test('while it is paused', () => saysSo(w, order));
  await w.restartApp();
  await t.test('while it is paused and held after a restart, whose hold stays', async () => {
    await saysSo(w, order);
    assert.deepEqual([await heldNow(w, order), pausesOf(w)], [true, [order.id]]);
  });
  await t.test('but not once a hash was reported for it', async () => {
    w.h.app.db.prepare('INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, recorded_at) VALUES (?, 1, ?, ?, ?)').run(order.id, 'd1'.repeat(32), 'e'.repeat(64), new Date().toISOString());
    assert.equal(JSON.parse((await ask(w, order)).content[0].text).error, 'recovery_held');
  });
});

test('a cancelled purchase says so when it is asked again in a session without a seller transport', async (t) => {
  let refusal = null;
  const purchaseClientNamespace = { ...installedClient, createSourceDemoSellerTransport(options) {
    if (refusal) throw refusal;
    return installedClient.createSourceDemoSellerTransport(options);
  } };
  const w = await startToDeliveryWorld(t, { appOptions: { purchaseClientNamespace } }), order = await w.issued('first'), { db } = w.h.app;
  // The end of the purchase is not saved in its recovery row at first, as when that one write fails.
  db.exec("CREATE TRIGGER test_row_stays BEFORE UPDATE ON purchase_session_recovery WHEN NEW.state = 'terminal' BEGIN SELECT RAISE(ABORT, 'TEST'); END");
  assert.equal((await cancel(w, order)).cancelled, true);
  db.exec('DROP TRIGGER test_row_stays');
  const { operation: { id } } = await w.prepare('second'), p = { w, accountId: w.buyer.accountId, wallet: w.buyer.wallet, operationId: id };
  const rowEnds = () => db.prepare("UPDATE purchase_session_recovery SET state = 'terminal', revision = revision + 1 WHERE operation_id = ?").run(order.id);
  const report = () => db.prepare('INSERT INTO purchase_wallet_reports (operation_id, seq, report_digest, tx_hash, recorded_at) VALUES (?, 1, ?, ?, ?)').run(order.id, 'd1'.repeat(32), 'e'.repeat(64), new Date().toISOString());
  const inBoth = async (name) => {
    for (const [transport, given] of [['with a transport', null], ['without one', transportHeld()]]) {
      await endSession(p);
      refusal = given;
      await openForReading(p);
      await t.test(`${name}, ${transport}`, () => saysSo(w, order));
    }
  };
  await inBoth('when its end is not saved in the recovery row');
  rowEnds();
  await inBoth('when its end is saved there');
  report();
  await inBoth('when a hash was reported for it since');
  await t.test('while the cancel of an open purchase is refused there and changes nothing', async () => {
    const before = await w.saved(), quiet = outside(w), { isError, content } = await ask(w, { id });
    assert.deepEqual([isError, JSON.parse(content[0].text).error], [true, 'profile_not_admitted']);
    assert.deepEqual([await w.saved(), outside(w)], [before, quiet]);
  });
});

test('a purchase that was cancelled under a new link of the wallet says so when it is asked again', async (t) => {
  const w = await startToDeliveryWorld(t), order = await w.issued('first');
  await newLink(w);
  assert.equal((await cancel(w, order)).cancelled, true);
  await t.test('in the running server', () => saysSo(w, order));
  await w.restartApp();
  await t.test('after a restart', async () => { await saysSo(w, order); assert.equal(await heldNow(w, order), true); });
  pause(w, order);
  await t.test('while it is paused', () => saysSo(w, order));
});

test('a purchase that was cancelled after a restart says so when it is asked again, also after a start under the stop file paused it', async (t) => {
  const w = await startToDeliveryWorld(t), { operation: { id } } = await w.prepare('first'), order = { id }, kill = join(w.h.config.dataDir, 'KILL');
  await w.restartApp();
  assert.match((await ask(w, order)).content[0].text, /Nothing was signed, claimed, issued or sent/);
  await t.test('at once', () => saysSo(w, order));
  writeFileSync(kill, '');
  await w.restartApp();
  assert.deepEqual(pausesOf(w), ['*', id]);
  assert.equal(JSON.parse((await ask(w, order)).content[0].text).error, 'writes_stopped');
  unlinkSync(kill);
  await w.restartApp();
  await t.test('paused and held, and the hold ends', async () => {
    assert.equal(await heldNow(w, order), true);
    await saysSo(w, order);
    // The start without the stop removed the general row; the purchase keeps its own.
    assert.deepEqual([await heldNow(w, order), pausesOf(w)], [false, [id]]);
  });
  await w.relinkBuyer();
  await w.restartApp();
  await t.test('after a new link of the wallet and a restart, whose hold stays', async () => { await saysSo(w, order); assert.equal(await heldNow(w, order), true); });
});

const CLIENT_OWNER_REASON = 'cancelled by account owner';
const CLIENT_BEFORE_ISSUE_REASON = 'native payment cancelled before issue; chain nonce and source journal show nothing sent, and the source refuses this transfer';
const STORE_ACCOUNT = 'acct-store', STORE_WALLET = `0x${'1'.repeat(64)}`, STORE_PAYEE = `0x${'2'.repeat(64)}`;
const STORE_HASH = 'a'.repeat(64), STORE_TIME = '2026-01-01T00:00:00.000Z';

function savedStore(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  db.prepare('INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, ?, ?, ?)').run(STORE_ACCOUNT, 'wallet', STORE_ACCOUNT, STORE_TIME);
  const ops = createOperationStore({ db, handoffSecret: 's'.repeat(32), now: () => Date.parse(STORE_TIME) });
  const coordinates = createCoordinateStore({ db, now: () => Date.parse(STORE_TIME) });
  const repeatedCancel = createRepeatedCancel({ db, ops });
  const addCancelled = ({ key, reason, withdrawn = false, recovery = null, after = null, withCoordinates = false }) => {
    const terms = { buyer: { wallet: STORE_WALLET }, seller: { payee: STORE_PAYEE }, price: { amountOs: '1000000000' }, network: 'testnet-tp1', protocol: { jobId: key } };
    const { operation: { id } } = ops.createIdempotent({ accountId: STORE_ACCOUNT, kind: 'purchase', idempotencyKey: key, request: { key },
      status: 'agreement_pending', terms, termsHash: STORE_HASH, expiresAt: STORE_TIME, state: {}, jobId: key });
    if (withCoordinates) {
      coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet-tp1', from: STORE_WALLET, nonceFence: 0, expectedNonce: 1,
        target: STORE_PAYEE, amountOs: '1000000000', payload: {} });
    }
    ops.transition(id, 'agreement_pending', 'cancelled', { data: { reason } });
    if (withdrawn) db.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ?').run(STORE_TIME, id);
    if (recovery) {
      db.prepare(`INSERT INTO purchase_session_recovery
        (operation_id, account_id, wallet, binding_generation, startup_binding_digest, delivery_id, start_id, state, revision, created_at, updated_at)
        VALUES (?, ?, ?, 'gen-1', ?, 'del-1', 'start-1', ?, 1, ?, ?)`).run(id, STORE_ACCOUNT, STORE_WALLET, STORE_HASH, recovery, STORE_TIME, STORE_TIME);
    }
    if (after) ops.record(id, after, {});
    return id;
  };
  const check = (id) => {
    const before = databaseRows(db), answer = repeatedCancel({ accountId: STORE_ACCOUNT, operationId: id });
    assert.equal(databaseRows(db), before);
    return answer;
  };
  const recognized = (id) => ({ operation: ops.get(STORE_ACCOUNT, id), cancelled: true, message: alreadyCancelledText(id) });
  return { db, addCancelled, check, recognized };
}

test('createRepeatedCancel recognizes client cancel reasons and requires no reported hash and a whole restart record', async (t) => {
  const s = savedStore(t);

  await t.test('refuses when a payment hash is saved only in write_coordinates.reported_tx_hash', () => {
    const id = s.addCancelled({ key: 'coord-hash', reason: CLIENT_OWNER_REASON, withCoordinates: true });
    assert.deepEqual(s.check(id), s.recognized(id));
    s.db.prepare('UPDATE write_coordinates SET reported_tx_hash = ?, reported_at = ? WHERE operation_id = ?').run('e'.repeat(64), STORE_TIME, id);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM purchase_wallet_reports WHERE operation_id = ?').get(id).n, 0);
    assert.equal(s.check(id), null);
  });

  await t.test('recognizes the client cancel before issue and refuses an unknown reason', () => {
    const beforeIssue = s.addCancelled({ key: 'client-before-issue', reason: CLIENT_BEFORE_ISSUE_REASON });
    assert.deepEqual(s.check(beforeIssue), s.recognized(beforeIssue));
    const unknown = s.addCancelled({ key: 'client-unknown', reason: 'other cancel reason' });
    assert.equal(s.check(unknown), null);
  });

  for (const [label, reason] of [['restart cancel', CANCEL_REASON], ['restart payment cancel', PAYMENT_CANCEL_REASON]]) {
    await t.test(`${label}: whole record matches, and missing withdrawal, non-terminal recovery or a later event each return null`, () => {
      const whole = s.addCancelled({ key: `${label}-whole`, reason, withdrawn: true, recovery: 'terminal' });
      assert.deepEqual(s.check(whole), s.recognized(whole));
      const noWithdraw = s.addCancelled({ key: `${label}-no-withdraw`, reason, withdrawn: false, recovery: 'terminal' });
      assert.equal(s.check(noWithdraw), null);
      const nonTerminal = s.addCancelled({ key: `${label}-non-terminal`, reason, withdrawn: true, recovery: 'recovered' });
      assert.equal(s.check(nonTerminal), null);
      const laterEvent = s.addCancelled({ key: `${label}-later-event`, reason, withdrawn: true, recovery: 'terminal', after: 'after_cancel' });
      assert.equal(s.check(laterEvent), null);
    });
  }
});
