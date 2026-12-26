import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contentHash } from '@kynesyslabs/dacs';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { createLaneView } = await import('../src/portal/agreement-create-lane.mjs');
const { PURCHASE_SERVICE_ACTIVE, PURCHASE_SERVICE_PASSIVE } = await import('../src/sdk/activation-seams.mjs');
const { linkedUser } = await import('./helpers/flows.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { accountOf, passiveReads, purchaseArgs, recoveryWorld, recoveryRow, signingPurchase, outsideRecovery, verifiedPrepare } = await import('./helpers/switch-on-world.mjs');
const { agreementParts } = await import('./helpers/installed-purchases.mjs');
const { SELLER, admittedSessionWorld, sellerVerifier } = await import('./helpers/admitted-session.mjs');
const { noncedNode } = await import('./helpers/purchase-hold-world.mjs');

const readbacks = h => h.logs.map(line => JSON.parse(line)).filter(e => e.event === 'purchase_recovery_readback');
const held = (cause = 'recovery_readback_only') => ({ code: 'recovery_held', details: { cause } });
const handoff = (h, args) => h.app.services.purchases.prepareHandoff(args);
const admit = (h, args) => assert.rejects(handoff(h, args), { code: 'agreement_payment_held' });
const fixed = row => Object.fromEntries(Object.entries(row).filter(([key]) => !['state', 'revision', 'updated_at'].includes(key)));

async function unchanged({ h, node, effects }) {
  const snapshot = outsideRecovery(h), journal = await h.app.services.clientJournal.entries(), before = effects();
  const reads = node.reads.length;
  return async () => {
    assert.deepEqual(outsideRecovery(h), snapshot);
    assert.deepEqual(await h.app.services.clientJournal.entries(), journal);
    assert.deepEqual(effects(), before);
    assert.deepEqual(node.reads.slice(reads), ['getBlockByNumber', 'getBlockByNumber']);
  };
}

test("the recovery row saved with the purchase is there before the first admitted effect, unchanged by it, and still there after a restart", async t => {
  const { h, seed, reserve, entries, accountId, wallet } = await recoveryWorld(t);
  const { ops, switchOn } = h.app.services, args = seed();
  reserve(args);
  const row = () => recoveryRow(h, args.operationId), saved = row();
  const get = ops.getByHandoff, lookups = [];
  t.mock.method(ops, 'getByHandoff', (...input) => { lookups.push(row()); return get(...input); });
  await admit(h, args);
  assert.deepEqual(lookups[0], saved);
  assert.ok(lookups.length);
  assert.equal(entries.length, 1);
  assert.ok(saved, 'the reservation must exist at client entry before restart');
  assert.deepEqual(entries[0].row, saved);
  const generation = h.app.db.prepare('SELECT link_challenge_id AS id FROM wallets').get().id;
  assert.deepEqual([saved.account_id, saved.wallet, saved.binding_generation, saved.startup_binding_digest, saved.state, saved.revision],
    [accountId, wallet, generation, switchOn.currentBindingDigest(), 'active', 1]);
  assert.ok(saved.delivery_id && saved.start_id);
  await h.restart();
  assert.deepEqual(fixed(row()), fixed(saved));
  assert.deepEqual([row().state, row().revision], ['recovered', 3]);
});

async function changedContext(t, cause, change) {
  const settings = {}, world = await recoveryWorld(t, ['prepareHandoff'], settings);
  const { h, seed, reserve, entries } = world, other = await linkedUser(h);
  const args = seed();
  reserve(args);
  await admit(h, args);
  const saved = recoveryRow(h, args.operationId);
  change({ ...world, settings, other, db: h.app.db, accounts: h.app.services.accounts });
  const check = await unchanged(world);
  await h.restart();
  await assert.rejects(handoff(h, args), held(cause));
  assert.deepEqual(recoveryRow(h, args.operationId), saved);
  assert.equal(entries.length, 1);
  assert.deepEqual(readbacks(h), []);
  await check();
}

test("a restart after the purchase's account changed refuses recovery with recovery_account_changed and no effect", t => changedContext(t, 'recovery_account_changed', ({ db, h, other }) => {
  db.prepare('UPDATE operations SET account_id = ?').run(accountOf(h, other));
  db.prepare('UPDATE wallets SET account_id = ?').run(accountOf(h, other));
}));

test("a restart after the purchase's wallet changed refuses recovery with recovery_wallet_changed and no effect", t => changedContext(t, 'recovery_wallet_changed', ({ db, other, accountId }) => {
  db.prepare("UPDATE operations SET terms = json_set(terms, '$.buyer.wallet', ?)").run(other.wallet.address);
  db.prepare('UPDATE wallets SET account_id = ?').run(accountId);
}));

test("a restart after the wallet was unlinked and linked again refuses recovery with recovery_generation_changed and no effect", t => changedContext(t, 'recovery_generation_changed', ({ db, accounts, accountId, wallet }) => {
  db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet);
  accounts.linkWallet({ accountId, address: wallet, challengeId: 'again' });
}));

test("a restart on another transport authority refuses recovery with recovery_binding_changed and no effect", t => changedContext(t, 'recovery_binding_changed', ({ settings }) => {
  settings.tp1TransportAuthority = 'another-node';
}));

async function issued(t) {
  const world = await recoveryWorld(t);
  const { args, send } = await signingPurchase(world);
  world.reserve(args);
  assert.equal((await send()).error.code, 'outcome_unknown');
  const lane = world.h.app.services.switchOn.readRetainedPurchase(args.operationId).delivery.lane;
  const view = createLaneView({ journal: world.h.app.services.clientJournal });
  await view.put(lane, { stage: 'broadcast-started' });
  return { ...world, args, send, lane, view };
}

async function wrongId(t, column) {
  const world = await issued(t);
  const { h, args } = world, saved = recoveryRow(h, args.operationId);
  h.app.db.exec("UPDATE agreement_create_deliveries SET " + column + " = 'different'");
  const check = await unchanged(world);
  await h.restart();
  await assert.rejects(handoff(h, args), held('recovery_ids_changed'));
  assert.deepEqual(recoveryRow(h, args.operationId), saved);
  await check();
}
test("a restart where the retained delivery id differs from the row refuses recovery with recovery_ids_changed and no effect", t => wrongId(t, 'delivery_id'));
test("a different bound Start refuses readback before the recovery row changes", t => wrongId(t, 'start_record_id'));

test("a purchase with no recovery row at startup is read-back-only: every action is refused with recovery_row_missing and nothing is written", async t => {
  const world = await recoveryWorld(t), { h, seed, effects } = world;
  const args = seed(), saved = h.app.services.ops.createIdempotent(purchaseArgs(h, world.user));
  const before = databaseRows(h.app.db), check = await unchanged(world);
  await h.restart();
  const { purchases } = h.app.services;
  for (const action of PURCHASE_SERVICE_ACTIVE.filter(name => name !== 'prepare')) {
    await assert.rejects(purchases[action](args), held('recovery_row_missing'));
  }
  await check();
  const readers = passiveReads(purchases, saved), sent = effects();
  assert.deepEqual(Object.keys(readers).sort(), [...PURCHASE_SERVICE_PASSIVE].sort());
  for (const read of Object.values(readers)) await read();
  assert.deepEqual(effects(), sent);
  assert.equal(databaseRows(h.app.db), before);
});

test('a purchase that a restart held stays held when the server without the purchase hold opens the same files', async t => {
  const world = await admittedSessionWorld(t), { h, captured, counters } = world, buyer = await world.linkBuyer(), { accountId } = buyer, { prepared } = await world.openSession(buyer);
  // The files of a server that answered its hold first: a purchase with the terms of a real prepare and no recovery row.
  const jobId = 'job-without-a-row', terms = { ...prepared.terms, protocol: { ...prepared.terms.protocol, jobId } };
  const { operation: { id: operationId }, handoffToken: token } = h.app.services.ops.createIdempotent({ ...purchaseArgs(h, buyer.user, { key: 'held', jobId }), terms, termsHash: contentHash(terms), state: prepared.state });
  assert.deepEqual([recoveryRow(h, operationId), recoveryRow(h, prepared.id).state], [undefined, 'active']);
  await h.restart();
  const { purchases } = h.app.services, opened = () => [captured.serviceOptions.filter(({ passiveOnly }) => !passiveOnly).length, captured.sources.length];
  const seen = () => [databaseRows(h.app.db), opened(), counters.walletRequests, counters.writes, counters.sellerRequests], before = seen();
  const isHeld = id => { const { operation, recoveryHeld } = purchases.status(accountId, id); return [operation.status, recoveryHeld]; };
  assert.deepEqual([isHeld(operationId), isHeld(prepared.id)], [['agreement_pending', true], ['agreement_pending', true]]);
  for (const action of PURCHASE_SERVICE_ACTIVE.filter(name => name !== 'prepare')) {
    await assert.rejects(purchases[action]({ accountId, operationId, token }), held('recovery_row_missing'), action);
  }
  assert.deepEqual([isHeld(operationId), seen()], [['agreement_pending', true], before], 'no session is opened, and nothing is signed, asked, sent or saved');
});

async function restartReservation(t, interrupted) {
  const world = await recoveryWorld(t), { h, seed, reserve } = world;
  const args = seed();
  reserve(args);
  if (interrupted) {
    const { createRecoveryRows } = await import('../src/sdk/purchase-recovery.mjs');
    createRecoveryRows({ db: h.app.db }).advance(args.operationId, 'recovering', 1);
  }
  const check = await unchanged(world);
  await h.restart();
  const row = recoveryRow(h, args.operationId);
  assert.deepEqual([row.state, row.revision], ['recovered', interrupted ? 4 : 3]);
  const { delivery, laneStage, finished } = readbacks(h)[0].outcome;
  assert.deepEqual([delivery, laneStage, finished], [null, null, false]);
  await assert.rejects(handoff(h, args), held());
  await check();
}

test("a restart after the row was written and before any effect recovers by readback and sends nothing", t => restartReservation(t, false));
test("a restart after the recovering write finishes readback without repeating an effect", t => restartReservation(t, true));

test("a restart after the Agreement CREATE was recorded with an unknown outcome reads the delivery and journal back and sends nothing again", async t => {
  const world = await issued(t), { h, args, send } = world;
  const check = await unchanged(world);
  await h.restart();
  assert.equal(recoveryRow(h, args.operationId).state, 'recovered');
  const { delivery, laneStage, finished, deliveryEvents } = readbacks(h)[0].outcome;
  assert.deepEqual([delivery, laneStage, finished, deliveryEvents], ['issued', 'broadcast-started', false, 0]);
  assert.equal((await send()).error.code, 'outcome_unknown');
  await assert.rejects(handoff(h, args), held());
  await check();
});

test("the expected-failure list holds no row for the restart recovery test, which passes in its own file", () => {
  const file = 'test/switch-on-sessions.test.mjs', title = "a restart in the middle of a purchase recovers by readback only: the saved row is joined, the purchase stays read-back-only and nothing is signed or sent";
  const registry = JSON.parse(readFileSync(new URL('./expected-until-card.json', import.meta.url)));
  assert.equal(registry.some(row => row.file === file && row.test === title), false);
  assert.ok(readFileSync(new URL('../' + file, import.meta.url), 'utf8').includes('test(' + JSON.stringify(title) + ','));
});

test("a lane read that fails logs the lane as unreadable, advances the row to recovered, and keeps the purchase readback-only", async t => {
  const { h, args } = await issued(t);
  const { recoverAtStartup, recoverPurchaseSession } = await import('../src/sdk/purchase-recovery.mjs');
  const { db, services: { switchOn } } = h.app;
  const descriptor = { ...switchOn, readPurchaseHistory(id) {
    assert.equal(recoveryRow(h, id).state, 'recovering');
    return switchOn.readPurchaseHistory(id);
  } };
  const failure = new Error('read failed'), heldIds = new Map(), { operationId } = args, info = [];
  const journal = { get() { assert.equal(recoveryRow(h, operationId).state, 'recovering'); throw failure; } };
  const direct = await recoverPurchaseSession({ operationId, descriptor, journal, db });
  assert.deepEqual([direct.state, direct.outcome.laneStage, direct.outcome.finished], ['recovered', 'unreadable', null]);
  assert.equal(recoveryRow(h, operationId).state, 'recovered');
  // Rewind the row to test recoverAtStartup with the same failing lane read.
  const row = recoveryRow(h, operationId), names = Object.keys(row);
  db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(operationId);
  db.prepare(`INSERT INTO purchase_session_recovery (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
    .run(...Object.values({ ...row, state: 'active', revision: 1 }));
  const counts = await recoverAtStartup({ descriptor, journal, db, held: heldIds, logger: { info: (e, r) => info.push({ e, r }), warn() {} } });
  assert.deepEqual(counts, { recovered: 1, refused: 0, missingRow: 0 });
  assert.equal(heldIds.get(operationId), 'recovery_readback_only');
  assert.equal(recoveryRow(h, operationId).state, 'recovered');
  assert.deepEqual([info[0].r.outcome.laneStage, info[0].r.outcome.finished], ['unreadable', null]);
  await h.restart();
  assert.equal(recoveryRow(h, operationId).state, 'recovered');
  await assert.rejects(handoff(h, args), held());
});

test("only a receipt with an observation marks the lane finished", async t => {
  const { h, args, lane, view } = await issued(t);
  const { recoverPurchaseSession } = await import('../src/sdk/purchase-recovery.mjs');
  for (const observation of [null, { observed: true }]) {
    await view.put(lane, { stage: 'readback', anchorReceipt: {}, observation });
    const { outcome } = await recoverPurchaseSession({ operationId: args.operationId, db: h.app.db,
      descriptor: h.app.services.switchOn, journal: h.app.services.clientJournal });
    assert.equal(outcome.finished, Boolean(observation));
  }
});

test("one purchase whose recovery is refused does not stop the recovery of the others", async t => {
  const { h, seed, reserve } = await recoveryWorld(t);
  const bad = seed('bad'), good = seed('good');
  reserve(bad);
  reserve(good);
  h.app.db.prepare("UPDATE operations SET terms = '{}', created_at = '0' WHERE id = ?").run(bad.operationId);
  await h.restart();
  assert.equal(recoveryRow(h, bad.operationId).revision, 1);
  assert.equal(recoveryRow(h, good.operationId).state, 'recovered');
  await assert.rejects(handoff(h, good), held());
});

test("a purchase created after startup is not held, and one that existed at startup stays held for the whole run", async t => {
  const { h, seed, reserve, entries } = await recoveryWorld(t);
  const old = seed();
  await h.restart();
  await assert.rejects(handoff(h, old), held('recovery_row_missing'));
  const fresh = seed('fresh');
  reserve(fresh);
  await admit(h, fresh);
  assert.equal(recoveryRow(h, fresh.operationId).state, 'active');
  await assert.rejects(handoff(h, old), held('recovery_row_missing'));
  assert.equal(entries.length, 1);
});

test("a second restart reads a recovered purchase back again and leaves it read-back-only", async t => {
  const { h, seed, reserve } = await recoveryWorld(t);
  const args = seed();
  reserve(args);
  for (const revision of [3, 5]) {
    await h.restart();
    assert.equal(recoveryRow(h, args.operationId).revision, revision);
    await assert.rejects(handoff(h, args), held());
  }
  assert.equal(readbacks(h).length, 2);
});

test("after a restart a settled purchase that is not completed and a cancelled purchase are read back and held, and a completed purchase is not held and ends terminal", async t => {
  const world = await recoveryWorld(t, ['completionRequest', 'reportWalletResult']);
  const { h, seed, reserve, entries } = world;
  const cases = ['awaiting-countersignature', 'cancelled', 'completed'].map(stage => ({ ...seed(stage), stage }));
  for (const args of cases) {
    reserve(args);
    await admit(h, args);
    h.app.services.ops.transition(args.operationId, 'awaiting_approval', args.stage === 'cancelled' ? 'cancelled' : 'settled_verified',
      { state: { protocol: { stage: args.stage, bundle: { buyerCopyReadBack: args.stage === 'completed' } } } });
  }
  const check = await unchanged(world);
  await h.restart();
  assert.equal(readbacks(h).length, 2);
  for (const args of cases) {
    const complete = args.stage === 'completed';
    assert.equal(recoveryRow(h, args.operationId).state, complete ? 'terminal' : 'recovered');
    const action = args.stage === 'cancelled' ? 'reportWalletResult' : 'completionRequest';
    await assert.rejects(h.app.services.purchases[action](args), held(complete ? 'terminal' : 'recovery_readback_only'));
  }
  assert.deepEqual(entries, []);
  await check();
});

test("after a restart an unresolved payment stays held and prevents a new purchase from its wallet even after expiry", async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 2_000_000_000_000 });
  for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain']) {
    // The purchase that opens a session is refused for its Listing, and later for the unresolved payment.
    const { clientOf } = await agreementParts(t), refused = ({ code }) => ['listing_not_transactable', 'unresolved_payment'].includes(code);
    const world = await recoveryWorld(t, ['prepare', 'reportWalletResult'], {}, sellerVerifier, { node: noncedNode(), clientOf, refused });
    const { h, seed, reserve, wallet, entries, effects, node } = world;
    const prepare = verifiedPrepare(world, SELLER.claim);
    await world.openService();
    assert.equal((await prepare('before')).operation.status, 'agreement_pending');
    const args = seed('payment', new Date(Date.now() + 14_400_000).toISOString()), { operationId } = args, txHash = 'ab'.repeat(32);
    reserve(args);
    await admit(h, args);
    const { coordinates, ops } = h.app.services;
    coordinates.save({ operationId, kind: 'dem-transfer', network: 'demos-testnet', from: wallet, nonceFence: 0, expectedNonce: 1,
      target: '0x' + 'cd'.repeat(32), amountOs: '1', payload: { amount: '1' } });
    if (status !== 'payment_handoff') coordinates.reportHash(operationId, txHash);
    ops.transition(operationId, 'awaiting_approval', status);
    const saved = recoveryRow(h, operationId), before = effects(), records = outsideRecovery(h);
    const journal = await h.app.services.clientJournal.entries();
    for (const key of ['new', 'expired', 'reopened']) {
      if (key === 'expired') t.mock.timers.tick(7_200_000);
      else {
        await h.restart();
        await world.openService();
      }
      const row = recoveryRow(h, operationId), reads = node.reads.length, snapshot = databaseRows(h.app.db);
      assert.equal(row.state, 'recovered');
      assert.deepEqual(fixed(row), fixed(saved));
      assert.equal(readbacks(h).findLast(e => e.operationId === operationId).outcome.status, status);
      const n = entries.length;
      await assert.rejects(h.app.services.purchases.reportWalletResult({ ...args, txHash }), held());
      assert.equal(entries.length, n);
      assert.equal(node.reads.length, reads);
      await assert.rejects(prepare(key), error => error === entries[n]?.error && error.code === 'unresolved_payment'
        && error.details.operationId === operationId && error.details.status === status);
      assert.equal(entries.length, n + 1);
      assert.equal(entries[n].action, 'prepare');
      assert.equal(databaseRows(h.app.db), snapshot);
      assert.deepEqual(outsideRecovery(h), records);
      assert.deepEqual(await h.app.services.clientJournal.entries(), journal);
      assert.deepEqual(effects(), before);
    }
  }
});
