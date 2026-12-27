import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const client = await import('@kynesyslabs/dacs-client');
const { PURCHASE_SERVICE_ACTIVE, SESSION_BEGIN_ACTIONS } = await import('../src/sdk/activation-seams.mjs');
const { createRecoveryGate, createRecoveryRows } = await import('../src/sdk/purchase-recovery.mjs');
const { composeSdkPurchasesOn, invokeBuyerBegin, preflightSwitchOn } = await import('../src/sdk/switch-on.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { admittedSessionWorld, fixtureVerifier, sessionProtocolClient } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { endSession, linkAgain, transportHeld } = await import('./helpers/no-transport-world.mjs');
const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');
const { postJson, routedFetch } = await import('./helpers/switch-on-world.mjs');

// A fresh session registry over the same store and journal. Observe both the gate and its read of the saved ids.
async function fresh(t, p) {
  const { w, accountId, operationId } = p, { config, app: { db, services } } = w.h;
  const { accounts, ops, coordinates, challenges, directory, chain, clientJournal } = services;
  const held = new Map(), events = [], listings = [], refusal = transportHeld();
  const control = { available: false, stopped: false };
  const purchaseClientNamespace = sessionProtocolClient({ ...client, createSourceDemoSellerTransport(options) {
    events.push('transport');
    if (control.available) return client.createSourceDemoSellerTransport(options);
    throw refusal;
  } }, { recheck: async (operation) => operation });
  const sdk = await composeSdkPurchasesOn({ config, db, accounts, ops, coordinates, challenges, directory, chain, held,
    fetchImpl: routedFetch(w.node, w.origins), now: Date.now, logger: createLogger({ level: 'error', sink() {} }),
    stopped: () => control.stopped, preflight: await preflightSwitchOn({ config }), nodeWalletNamespace: w.nodeWalletNamespace,
    purchaseClientNamespace, listingVerifierFactory: () => fixtureVerifier(listings) });
  t.after(() => sdk.close());
  sdk.createSwitchOnEvidencePorts({ journal: clientJournal });
  const gate = createRecoveryGate({ held, provenUnfetched: sdk.delivery.provenUnfetched, descriptor: { ...sdk, reserveEffectIds(args) {
    const ids = sdk.reserveEffectIds(args);
    events.push('ids');
    return ids;
  } } });
  sdk.installRecoveryGate({ beforeAdmittedEffect(args, marks) {
    events.push(args.effect);
    return gate(args, marks);
  } });
  const args = { accountId, operationId };
  return { db, events, listings, refusal, args, purchases: sdk.purchases, control,
    warm: () => assert.rejects(sdk.purchases.nativePaymentLaneRead({ operationId, token: ops.handoffTokenFor(operationId), key: 'lane' }), { code: 'native_payment_lane_held' }),
    verify: () => sdk.purchases.verifyDeal({ ...args, attachOnly: true }) };
}

async function preparedPurchase(t) {
  const w = await admittedSessionWorld(t), buyer = await w.linkBuyer();
  const { prepared } = await w.openSession(buyer);
  return { w, accountId: buyer.accountId, operationId: prepared.id };
}

async function checkRecoveryRefusal(t, p, expected) {
  const { w } = p;
  for (const available of [false, true]) for (const effect of ['completionRequest', 'protocolRecheck']) {
    const entry = effect === 'protocolRecheck' ? 'page recheck' : 'purchase action';
    await t.test(`${entry} with the seller transport ${available ? 'available' : 'unavailable'}`, async (t) => {
      const { control, purchases, args, verify, db, events, listings } = await fresh(t, p);
      control.available = available;
      const rows = databaseRows(db), reads = w.node.reads.length, sources = w.captured.sources.length;
      const call = effect === 'protocolRecheck' ? verify : () => purchases.completionRequest(args);
      await assert.rejects(call, expected);
      assert.deepEqual(events, [effect]);
      assert.deepEqual(w.node.reads.slice(reads), []);
      assert.equal(w.captured.sources.length, sources);
      assert.deepEqual([w.node.writes, listings, w.counters.walletRequests, w.counters.sellerRequests], [[], [], 0, 0]);
      assert.equal(databaseRows(db), rows);
    });
  }
}

for (const state of ['terminal', 'recovering', 'recovered']) test(`a ${state} recovery row gives the gate's refusal before a session opens`, async (t) => {
  const p = await preparedPurchase(t), rows = createRecoveryRows({ db: p.w.h.app.db });
  rows.advance(p.operationId, state, rows.get(p.operationId).revision);
  await checkRecoveryRefusal(t, p, { code: 'recovery_held', message: 'recovery_held', details: { cause: state } });
});

for (const [field, code] of [
  ['account_id', 'recovery_account_changed'], ['wallet', 'recovery_wallet_changed'], ['startup_binding_digest', 'recovery_binding_changed'],
]) test(`an active recovery row with a different ${field} gets the gate's refusal on the same wallet link`, async (t) => {
  const p = await preparedPurchase(t), { db } = p.w.h.app;
  const row = { ...createRecoveryRows({ db }).get(p.operationId), [field]: 'other' };
  assert.equal(row.state, 'active');
  const names = Object.keys(row);
  db.prepare(`INSERT OR REPLACE INTO purchase_session_recovery (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(row));
  await checkRecoveryRefusal(t, p, { code, message: code });
});

test('a matching active row needs the seller transport before an action or page recheck saves anything', async (t) => {
  const p = await preparedPurchase(t);
  for (const entry of ['action', 'page']) {
    const { purchases, args, verify, db, events, refusal } = await fresh(t, p);
    const rows = databaseRows(db);
    await assert.rejects(entry === 'page' ? verify : () => purchases.completionRequest(args), error => error === refusal);
    assert.deepEqual(events, ['transport']);
    assert.equal(databaseRows(db), rows);
  }
});

test('an active recheck needs the seller before admission and keeps the outstanding payment held', async (t) => {
  const p = await paidPurchase(t), { db, events, listings, refusal, purchases, args } = await fresh(t, p);
  const rows = databaseRows(db), before = await p.state(), reads = p.node.asked.length;
  assert.equal(before.blocked, true);
  await assert.rejects(purchases.protocolRecheck(args), error => error === refusal);
  assert.deepEqual(await p.state(), before);
  assert.deepEqual({ unchanged: databaseRows(db) === rows, reads: p.node.asked.length - reads, sent: p.node.sent, listings, events },
    { unchanged: true, reads: 0, sent: [], listings: [], events: ['transport'] });
});

for (const session of ['fresh', 'open']) test(`the page settles one payment using the saved recovery ids when the session is ${session}`, async (t) => {
  const p = await paidPurchase(t), { events, verify, listings, warm, db } = await fresh(t, p);
  if (session === 'open') await warm();
  const row = () => db.prepare('SELECT * FROM purchase_session_recovery WHERE operation_id = ?').get(p.operationId);
  const saved = row();
  const reads = p.node.asked.length;
  assert.equal((await verify()).verification.outcome, 'verified');
  assert.ok(p.node.asked.length > reads);
  assert.deepEqual(row(), saved);
  assert.deepEqual(await p.state(), { status: 'settled_verified', hash: p.signed.hash, verified: true,
    chainMode: 'public-chain-read', lane: 'observed', blocked: false });
  assert.deepEqual([p.node.sent, listings], [[], []]);
  assert.deepEqual(events, ['transport', 'protocolRecheck', 'ids']);
  const settled = await fresh(t, p), rows = databaseRows(db);
  if (session === 'open') await settled.warm();
  await assert.rejects(settled.verify(), error => error === settled.refusal);
  assert.equal(databaseRows(db), rows);
  assert.deepEqual(settled.events, ['transport']);
  assert.equal(p.services().ops.history(p.operationId).filter(({ type }) => type === 'settled_verified').length, 1);
});

test('every purchase action and seller begin step checks the transport in fresh and open sessions', async (t) => {
  const p = await paidPurchase(t), { w, accountId, wallet, operationId } = p;
  const token = p.services().ops.handoffTokenFor(operationId), journal = await p.services().clientJournal.entries();
  const signatures = t.mock.method(p.buyer.user.wallet, 'signHex').mock;
  const args = { accountId, operationId, token, address: wallet };
  const rows = databaseRows(w.h.app.db), before = await p.state(), reads = p.node.asked.length;
  for (const action of [...PURCHASE_SERVICE_ACTIVE, ...SESSION_BEGIN_ACTIONS]) {
    await t.test(action, async (t) => {
      const { purchases, events, refusal, listings } = await fresh(t, p);
      const call = () => SESSION_BEGIN_ACTIONS.includes(action)
        ? invokeBuyerBegin(purchases, { accountId, wallet, action, args })
        : purchases[action](action === 'prepare' ? w.prepareArgs(p.buyer, 'another') : args);
      for (const session of ['fresh', 'open']) {
        await assert.rejects(call(), error => error === refusal, session);
        assert.deepEqual(events, ['transport'], session);
        assert.equal(databaseRows(w.h.app.db), rows, session);
        assert.deepEqual(listings, [], session);
      }
    });
  }
  assert.deepEqual(await p.state(), before);
  assert.deepEqual(await p.services().clientJournal.entries(), journal);
  assert.deepEqual([p.node.asked.length, p.node.sent, signatures.callCount(), w.counters.walletRequests, w.counters.sellerRequests],
    [reads, [], 0, 0, 0]);
});

test('the stop and a changed wallet link are checked before a new session and again while it opens', async (t) => {
  const p = await paidPurchase(t), { control, purchases, events, args, db } = await fresh(t, p);
  const call = () => purchases.protocolRecheck(args), rows = databaseRows(db);
  control.stopped = true;
  await assert.rejects(call(), { code: 'writes_stopped' });
  assert.deepEqual(events, []);
  control.stopped = false;
  const restore = linkAgain(p, 'linked-again');
  await assert.rejects(call(), { code: 'recovery_generation_changed' });
  assert.deepEqual(events.splice(0), ['protocolRecheck']);
  restore();
  p.w.hooks.beforeSource = () => { control.stopped = true; };
  await assert.rejects(call(), { code: 'writes_stopped' });
  assert.deepEqual(events, ['transport']);
  const other = await fresh(t, p);
  let undo;
  p.w.hooks.beforeSource = () => { undo = linkAgain(p, 'new-link'); };
  await assert.rejects(other.purchases.protocolRecheck(args), { code: 'not_found' });
  undo();
  assert.deepEqual(other.events, []);
  assert.equal(databaseRows(db), rows);
});

test('the page keeps a saved pause through an automatic recheck', async (t) => {
  const client = {}, p = await paidPurchase(t, { client, settings: { intentApproval: 'on', portalAutoAdvance: 'off' } });
  await endSession(p);
  client.transportRefusal = transportHeld();
  const { h, captured } = p.w, kill = join(h.config.dataDir, 'KILL'), before = await p.state(), sources = captured.sources.length;
  const token = p.services().ops.handoffTokenFor(p.operationId);
  const check = () => postJson(h, `/portal/api/purchase/${p.operationId}/protocol/recheck`, { token });
  writeFileSync(kill, '');
  try { assert.equal((await check()).body.error, 'writes_stopped'); } finally { unlinkSync(kill); }
  assert.equal((await check()).body.error, 'writes_suspended');
  assert.equal(p.services().stopGuard.isSuspended(p.operationId), true);
  assert.equal(captured.sources.length, sources);
  assert.deepEqual(await p.state(), before);
  assert.deepEqual(p.node.sent, []);
});

test('two renewal requests share the session built with the transport available at opening', async (t) => {
  const p = await paidPurchase(t);
  for (const available of [true, false]) {
    const { control, events, purchases, args, refusal, db } = await fresh(t, p);
    const before = databaseRows(db);
    control.available = !available;
    p.w.hooks.beforeSource = () => { control.available = available; };
    const call = () => purchases.sessionRenewal(args);
    const expected = available ? { code: 'session_gone_reapprove' } : error => error === refusal;
    await Promise.all([assert.rejects(call(), expected), assert.rejects(call(), expected)]);
    assert.deepEqual(events, available ? ['transport', 'sessionRenewal', 'ids', 'sessionRenewal', 'ids'] : ['transport']);
    assert.equal(databaseRows(db), before);
  }
  assert.deepEqual(p.node.sent, []);
});

test('an earlier cancellation answers in both fresh and open sessions', async (t) => {
  const p = await paidPurchase(t), { w } = p, buyer = await w.linkBuyer();
  const { prepared: { id: operationId } } = await w.openSession(buyer), { accountId, wallet } = buyer;
  const args = { accountId, operationId };
  assert.equal((await p.services().purchases.cancel(args)).cancelled, true);
  for (const state of ['active', 'terminal']) {
    const { db, events, purchases, warm } = await fresh(t, { w, accountId, wallet, operationId });
    if (state === 'terminal') db.prepare("UPDATE purchase_session_recovery SET state = 'terminal', revision = revision + 1 WHERE operation_id = ?").run(operationId);
    const rows = databaseRows(db);
    for (const open of [false, true]) {
      if (open) await warm();
      const result = await purchases.cancel(args);
      assert.deepEqual([result.cancelled, result.operation.status], [true, 'cancelled']);
      assert.equal(databaseRows(db), rows);
    }
    assert.deepEqual(events, state === 'terminal' ? ['cancel', 'transport', 'cancel'] : ['cancel', 'ids', 'transport', 'cancel', 'ids']);
  }
});

test('an unverified payment stays held in fresh and open sessions', async (t) => {
  const p = await paidPurchase(t), { events, verify, listings } = await fresh(t, p);
  p.node.tx.content.timestamp += 1;
  for (const session of ['fresh', 'open']) {
    assert.notEqual((await verify()).verification.outcome, 'verified', session);
    const kept = await p.state();
    assert.deepEqual([kept.status, kept.hash, kept.verified, kept.lane, kept.blocked],
      ['broadcast_reported', p.signed.hash, false, 'broadcast-accepted', true], session);
  }
  assert.deepEqual([p.node.sent, listings, events], [[], [], ['transport', 'protocolRecheck', 'ids', 'protocolRecheck', 'ids']]);
});

test('a concurrent action and payment read share a session and save one settlement', async (t) => {
  const p = await paidPurchase(t), { events, verify, args, purchases, refusal, listings } = await fresh(t, p);
  const [answer] = await Promise.all([verify(), assert.rejects(purchases.protocolRecheck(args), error => error === refusal)]);
  assert.equal(answer.verification.outcome, 'verified');
  assert.deepEqual(events, ['transport', 'protocolRecheck', 'ids']);
  const settled = p.services().ops.history(p.operationId).filter(({ type }) => type === 'settled_verified');
  assert.equal(settled.length, 1);
  assert.deepEqual(await p.state(), { status: 'settled_verified', hash: p.signed.hash, verified: true,
    chainMode: 'public-chain-read', lane: 'observed', blocked: false });
  assert.deepEqual([p.node.sent, listings], [[], []]);
});
