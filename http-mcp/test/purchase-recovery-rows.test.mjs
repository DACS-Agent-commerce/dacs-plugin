import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
import { canonicalize } from '@kynesyslabs/dacs';
import './helpers/lift-purchase-hold.mjs';

// These cases look behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { sha256Hex } = await import('../src/util/ids.mjs');
const { PURCHASE_SERVICE_ACTIVE, PURCHASE_SERVICE_PASSIVE, SESSION_BEGIN_ACTIONS } = await import('../src/sdk/activation-seams.mjs');
const { composeSdkPurchasesOn, preflightSwitchOn } = await import('../src/sdk/switch-on.mjs');
const { linkedUser } = await import('./helpers/flows.mjs');
const { AGREEMENT_PROFILE, capturedClient, passiveReads, prepareArgs, purchaseArgs, recoveryRow, recoveryWorld, routedFetch, signingPurchase, verifiedPrepare } = await import('./helpers/switch-on-world.mjs');
const { agreementParts } = await import('./helpers/installed-purchases.mjs');
const { SELLER, sellerVerifier } = await import('./helpers/admitted-session.mjs');
const { noncedNode } = await import('./helpers/purchase-hold-world.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');

const effects = PURCHASE_SERVICE_ACTIVE.filter(name => name !== 'prepare');
const logger = { info() {}, warn() {} };
async function rowStore(h) {
  const { createRecoveryRows } = await import('../src/sdk/purchase-recovery.mjs');
  return createRecoveryRows({ db: h.app.db, now: () => 1000 });
}
const expectCode = code => error => error.code === code;

async function direct(t, { h, node, origins }, listingVerifierFactory, purchaseClientNamespace) {
  const sdk = await composeSdkPurchasesOn({ config: h.config, db: h.app.db, ...h.app.services, listingVerifierFactory, purchaseClientNamespace,
    fetchImpl: routedFetch(node, origins), now: Date.now, logger, stopped: () => false,
    preflight: await preflightSwitchOn({ config: h.config }) });
  // Its buyer sessions build their sources over the app's journal.
  sdk.createSwitchOnEvidencePorts({ journal: h.app.services.clientJournal });
  t.after(() => sdk.close());
  return sdk;
}

test("the gate runs exactly once before each admitted action, never for prepare or a passive reader, and the client is not reached when it refuses", async t => {
  const world = await recoveryWorld(t);
  const sdk = await direct(t, world), args = world.seed(), calls = [];
  const refused = new Error('admission refused');
  sdk.installRecoveryGate({ beforeAdmittedEffect(input) { calls.push(input); throw refused; } });
  const reads = world.node.reads.length;
  for (const effect of effects) {
    await assert.rejects(sdk.purchases[effect](args), error => error === refused);
    assert.deepEqual(calls.splice(0), [{ effect, operationId: args.operationId, wallet: world.wallet, accountId: world.accountId }]);
  }
  assert.equal(world.node.reads.length, reads);
  const readers = passiveReads(sdk.purchases, world.h.app.services.ops.createIdempotent(purchaseArgs(world.h, world.user)));
  assert.deepEqual(Object.keys(readers).sort(), [...PURCHASE_SERVICE_PASSIVE].sort());
  for (const read of Object.values(readers)) await read();
  assert.deepEqual(calls, []);
  // The client counts the buyer's seeded purchases as open, so its own limit answers.
  await assert.rejects(sdk.purchases.prepare(prepareArgs(world.h, world.user)), error => error.code === 'unpaid_purchase_account_limit' && error.cause === undefined);
  assert.deepEqual(calls, []);
});

test("the first admitted effect finds one row with the account, wallet, link generation, startup binding digest and reserved ids and writes none", async t => {
  const { h, seed, reserve, entries, accountId, wallet } = await recoveryWorld(t);
  const args = seed(), ids = reserve(args), saved = recoveryRow(h, args.operationId);
  await assert.rejects(h.app.services.purchases.prepareHandoff(args), expectCode('agreement_payment_held'));
  const { row } = entries[0];
  assert.ok(row, 'the reservation must exist at client entry');
  assert.deepEqual(row, saved);
  assert.deepEqual({ startId: row.start_id, deliveryId: row.delivery_id }, ids);
  assert.deepEqual([row.operation_id, row.account_id, row.wallet, row.binding_generation, row.startup_binding_digest],
    [args.operationId, accountId, wallet, h.app.services.accounts.walletLinkGeneration(wallet), h.app.services.switchOn.currentBindingDigest()]);
  for (const id of [row.delivery_id, row.start_id]) assert.match(id, /^[\w-]{22}$/);
  assert.notEqual(row.delivery_id, row.start_id);
  assert.deepEqual([row.state, row.revision, row.created_at], ['active', 1, row.updated_at]);
  assert.deepEqual(h.app.db.prepare('SELECT * FROM purchase_session_recovery').all(), [row]);
});

test("two first effects of one purchase started together share one row and the same reserved ids", async t => {
  const { h, seed, reserve, entries } = await recoveryWorld(t);
  const args = seed();
  reserve(args);
  await Promise.all([1, 2].map(() => assert.rejects(h.app.services.purchases.prepareHandoff(args), expectCode('agreement_payment_held'))));
  assert.equal(entries.length, 2);
  assert.ok(entries.every(entry => entry.row), 'both calls must see the reservation at client entry');
  assert.equal(entries[0].row.revision, 1);
  assert.deepEqual(entries[1].row, entries[0].row);
  assert.deepEqual(h.app.db.prepare('SELECT * FROM purchase_session_recovery').all(), [entries[0].row]);
});

test("a repeated reservation returns the same ids and writes no second row and no new revision", async t => {
  const { h, seed, reserve } = await recoveryWorld(t);
  const args = seed(), ids = reserve(args), before = databaseRows(h.app.db);
  assert.deepEqual(reserve(args), ids);
  assert.equal(databaseRows(h.app.db), before);
});

test("the recovery table refuses an update that changes a fixed column, skips or repeats a revision, or reopens a terminal row", async t => {
  const { h, seed, reserve } = await recoveryWorld(t);
  const args = seed();
  reserve(args);
  const update = clause => h.app.db.exec('UPDATE purchase_session_recovery SET ' + clause);
  for (const key of ['operation_id', 'account_id', 'wallet', 'binding_generation', 'startup_binding_digest', 'delivery_id']) {
    assert.throws(() => update(key + " = 'other', revision = 2"), /row is fixed/);
  }
  for (const revision of [0, 1, 3]) assert.throws(() => update('revision = ' + revision), /row is fixed/);
  assert.throws(() => update("state = 'unknown', revision = 2"), /CHECK/);
  update("state = 'terminal', revision = 2");
  assert.throws(() => update("state = 'active', revision = 3"), /row is fixed/);
});

test("an effect after the account, wallet, link generation or startup binding changed since the row was written is refused with its own code and does not reach the client", async t => {
  const { h, seed, reserve, entries, wallet, accountId } = await recoveryWorld(t);
  const args = seed(), { db, services: { purchases } } = h.app;
  const other = await linkedUser(h);
  const owner = h.app.services.accounts.walletOwner(other.wallet.address);
  reserve(args);
  const saved = recoveryRow(h, args.operationId);
  const moveWallet = db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?');
  db.prepare('UPDATE operations SET account_id = ?').run(owner);
  moveWallet.run(owner, wallet);
  await assert.rejects(purchases.prepareHandoff(args), expectCode('recovery_account_changed'));
  db.prepare('UPDATE operations SET account_id = ?').run(accountId);
  moveWallet.run(accountId, wallet);
  moveWallet.run(accountId, other.wallet.address);
  const changeBuyer = db.prepare("UPDATE operations SET terms = json_set(terms, '$.buyer.wallet', ?)");
  changeBuyer.run(other.wallet.address);
  await assert.rejects(purchases.prepareHandoff(args), expectCode('recovery_wallet_changed'));
  changeBuyer.run(wallet);
  db.prepare("UPDATE wallets SET link_challenge_id = 'next' WHERE address = ?").run(wallet);
  await assert.rejects(purchases.prepareHandoff(args), expectCode('recovery_generation_changed'));
  db.prepare('UPDATE wallets SET link_challenge_id = ? WHERE address = ?').run(saved.binding_generation, wallet);
  db.exec('DELETE FROM purchase_session_recovery');
  db.prepare('INSERT INTO purchase_session_recovery VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values({ ...saved, startup_binding_digest: 'other' }));
  await assert.rejects(purchases.prepareHandoff(args), expectCode('recovery_binding_changed'));
  assert.deepEqual(entries, []);
});

test("a malformed reservation is refused before any row is written", async t => {
  const { h, seed, wallet, accountId } = await recoveryWorld(t);
  const { switchOn, purchases, accounts } = h.app.services;
  const fields = { operationId: seed().operationId, accountId, wallet, effect: 'approve' };
  const invalid = { operationId: [undefined, 1, '', 'x'.repeat(129)], wallet: [undefined, 1, ''], accountId: [undefined, 1, ''], effect: [undefined, 'prepare', 'other'] };
  for (const [key, values] of Object.entries(invalid)) for (const value of values) {
    assert.throws(() => switchOn.reserveEffectIds({ ...fields, [key]: value }), expectCode('invalid_request'));
  }
  for (const operationId of invalid.operationId) await assert.rejects(purchases.approve({ operationId }), expectCode('invalid_request'));
  for (const bad of [{ operationId: 'absent' }, { wallet: 'other' }, { accountId: 'other' }]) {
    assert.throws(() => switchOn.reserveEffectIds({ ...fields, ...bad }), expectCode('not_found'));
  }
  h.app.db.exec("UPDATE operations SET kind = 'other'");
  assert.throws(() => switchOn.reserveEffectIds(fields), expectCode('not_found'));
  h.app.db.exec("UPDATE operations SET kind = 'purchase'");
  const other = await linkedUser(h);
  h.app.db.prepare('UPDATE wallets SET account_id = ? WHERE address = ?').run(accounts.walletOwner(other.wallet.address), wallet);
  assert.throws(() => switchOn.reserveEffectIds(fields), expectCode('not_found'));
  h.app.db.exec('DELETE FROM wallets');
  assert.throws(() => switchOn.reserveEffectIds(fields), expectCode('not_found'));
  assert.equal(recoveryRow(h, fields.operationId), undefined);
});

test("exactly the purchase actions after prepare and the two begin steps can be reserved, and no other name can", async t => {
  const { h, seed, reserve, wallet, accountId } = await recoveryWorld(t), { switchOn } = h.app.services;
  const args = seed(), fields = { operationId: args.operationId, accountId, wallet };
  reserve(args);
  // Every name this server lists, the client's two members it does not hand on and names close to the two begin steps.
  const names = new Set([...PURCHASE_SERVICE_ACTIVE, ...PURCHASE_SERVICE_PASSIVE, ...SESSION_BEGIN_ACTIONS, 'actionsAdmitted', 'verifyDealPassive', 'agreementBegin', 'agreementbeginrequest',
    'agreementBeginAccept ', 'sessionBeginRequest', 'sessionBeginAccept', 'begin', '', null, 0]);
  const accepted = [...names].filter(effect => {
    try { return Boolean(switchOn.reserveEffectIds({ ...fields, effect })); } catch (error) {
      assert.equal(error.code, 'invalid_request', String(effect));
      return false;
    }
  });
  assert.deepEqual(accepted, [...effects, 'agreementBeginRequest', 'agreementBeginAccept']);
  assert.deepEqual(SESSION_BEGIN_ACTIONS, ['agreementBeginRequest', 'agreementBeginAccept']);
  assert.equal(Object.isFrozen(SESSION_BEGIN_ACTIONS), true);
  assert.deepEqual(SESSION_BEGIN_ACTIONS.filter(name => PURCHASE_SERVICE_ACTIVE.includes(name) || PURCHASE_SERVICE_PASSIVE.includes(name) || name in h.app.services.purchases), []);
});

test("a begin step reserves on an active row only, for the same link and binding, and never passes as a release", async t => {
  const { h, seed, reserve, wallet, accountId } = await recoveryWorld(t), { accounts, switchOn } = h.app.services;
  const { createRecoveryGate, createRecoveryRows } = await import('../src/sdk/purchase-recovery.mjs');
  const args = seed(), ids = reserve(args), saved = recoveryRow(h, args.operationId), { db } = h.app;
  // The release reads the purchase's payment record, so its terms have their own hash, as `prepare` saves them.
  const { contentHash } = await import('@kynesyslabs/dacs');
  db.prepare('UPDATE operations SET terms_hash = ? WHERE id = ?').run(contentHash(JSON.parse(db.prepare('SELECT terms FROM operations WHERE id = ?').get(args.operationId).terms)), args.operationId);
  // Every purchase counts as proven unfetched, which is what lets the release alone pass a held or closed row.
  const rows = createRecoveryRows({ db, provenUnfetched: () => true }), held = new Map();
  const gate = createRecoveryGate({ held, provenUnfetched: () => true,
    descriptor: { reserveEffectIds: given => rows.reserve({ ...given, accounts, currentBindingDigest: switchOn.currentBindingDigest }) } });
  const ask = effect => gate({ operationId: args.operationId, accountId, wallet, effect });
  const refusedWith = (code, cause) => error => error.code === code && error.details?.cause === cause;
  for (const effect of SESSION_BEGIN_ACTIONS) assert.deepEqual(ask(effect), ids);
  assert.deepEqual(recoveryRow(h, args.operationId), saved, 'the row keeps no trace of the step that asked');
  held.set(args.operationId, 'recovery_readback_only');
  for (const effect of SESSION_BEGIN_ACTIONS) assert.throws(() => ask(effect), refusedWith('recovery_held', 'recovery_readback_only'));
  held.clear();
  db.prepare("UPDATE wallets SET link_challenge_id = 'next' WHERE address = ?").run(wallet);
  for (const effect of SESSION_BEGIN_ACTIONS) assert.throws(() => ask(effect), expectCode('recovery_generation_changed'));
  db.prepare('UPDATE wallets SET link_challenge_id = ? WHERE address = ?').run(saved.binding_generation, wallet);
  for (const [revision, state] of ['recovering', 'recovered', 'terminal'].entries()) {
    rows.advance(args.operationId, state, revision + 1);
    for (const effect of SESSION_BEGIN_ACTIONS) assert.throws(() => ask(effect), refusedWith('recovery_held', state));
    assert.deepEqual(ask('retireUnsentAgreementPlan'), ids, 'the release still passes');
  }
});

test("an action before the gate is installed is refused recovery_gate_missing, and the gate installs once only", async t => {
  const world = await recoveryWorld(t), sdk = await direct(t, world);
  await assert.rejects(sdk.purchases.prepareHandoff(world.seed()), expectCode('recovery_gate_missing'));
  const gate = { beforeAdmittedEffect() {} };
  for (const bad of [undefined, null, {}, { beforeAdmittedEffect: 1 }, { ...gate, other: 1 }]) assert.throws(() => sdk.installRecoveryGate(bad), TypeError);
  sdk.installRecoveryGate(gate);
  assert.throws(() => sdk.installRecoveryGate(gate), { name: 'TypeError', message: 'recovery_gate_already_installed' });
});

test("the startup binding digest is equal across new node connections and differs for another profile, endpoint, transport authority or record digest, and a restart with any one of those four changed refuses recovery with no effect", async t => {
  const { h, seed, reserve, effects, node } = await recoveryWorld(t);
  const { switchOn: sdk, clientJournal: journal } = h.app.services;
  const { bindingDigestOf, recoverAtStartup } = await import('../src/sdk/purchase-recovery.mjs');
  const { profile, recordDigest, local } = sdk.startupResult.binding;
  const digest = bindingDigestOf(sdk.startupResult.binding);
  assert.equal(digest, sha256Hex(canonicalize({ profile, recordDigest, endpoint: local.endpoint, transportAuthority: local.transportAuthority })));
  assert.equal(bindingDigestOf({ profile, recordDigest, local: { ...local, connectionId: 'next' } }), digest);
  const args = seed();
  reserve(args);
  const reads = node.reads.length, saved = databaseRows(h.app.db), before = effects();
  for (const field of ['profile', 'recordDigest', 'endpoint', 'transportAuthority']) {
    const changed = { profile, recordDigest, local: { ...local } };
    (field in local ? changed.local : changed)[field] = 'different';
    const held = new Map(), descriptor = { ...sdk, currentBindingDigest: () => bindingDigestOf(changed) };
    const results = await recoverAtStartup({ descriptor, journal, db: h.app.db, held, logger });
    assert.deepEqual(results, { recovered: 0, refused: 1, missingRow: 0 });
    assert.equal(held.get(args.operationId), 'recovery_binding_changed');
    assert.equal(databaseRows(h.app.db), saved);
    assert.deepEqual(effects(), before);
    assert.equal(node.reads.length, reads);
  }
});

test("a purchase that reaches a status after which no action can follow ends its row as terminal, and a startup sweep ends a row whose purchase got there, or whose settled purchase was completed, while the process was down", async t => {
  const { h, seed, reserve } = await recoveryWorld(t);
  const ids = ['seen', 'missed', 'completed'].map(key => { const args = seed(key); reserve(args); return args.operationId; });
  h.app.services.ops.transition(ids[0], 'awaiting_approval', 'expired');
  await Promise.resolve();
  h.app.db.prepare("UPDATE operations SET status = 'payment_failed' WHERE id = ?").run(ids[1]);
  h.app.db.prepare("UPDATE operations SET status = 'settled_verified', state = ? WHERE id = ?")
    .run(JSON.stringify({ protocol: { stage: 'completed', bundle: { buyerCopyReadBack: true } } }), ids[2]);
  const states = () => ids.map(id => recoveryRow(h, id).state);
  assert.deepEqual(states(), ['terminal', 'active', 'active']);
  await h.restart();
  assert.deepEqual(states(), ids.map(() => 'terminal'));
  assert.deepEqual(ids.map(id => recoveryRow(h, id).revision), [2, 2, 2]);
});

test("the wallet link generation is the link's challenge id, is null for an unlinked wallet and changes when the wallet is linked again", async t => {
  const { h, accountId, wallet } = await recoveryWorld(t);
  const { accounts } = h.app.services;
  assert.equal(accounts.walletLinkGeneration(wallet), h.app.db.prepare('SELECT link_challenge_id AS id FROM wallets').get().id);
  h.app.db.exec('DELETE FROM wallets');
  assert.equal(accounts.walletLinkGeneration(wallet), null);
  accounts.linkWallet({ accountId, address: wallet, challengeId: 'next' });
  assert.equal(accounts.walletLinkGeneration(wallet), 'next');
});

// Interpose only on close. Startup still opens the real connection, journal and app database.
async function failedStartup(t, rejectClose) {
  const { h, node } = await recoveryWorld(t);
  const failure = new Error('enumeration failed'), closeFailure = new Error('close failed');
  const order = [];
  let currentLocal;
  const source = new URL('../src/sdk/switch-on.mjs', import.meta.url).href;
  const shim = `export * from '${source}';
    import { composeSdkPurchasesOn as compose } from '${source}';
    export async function composeSdkPurchasesOn(options) {
      const sdk = await compose(options);
      return { ...sdk, async close() { await sdk.close(); options.logger.closed(); } };
    }`;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return specifier === './sdk/switch-on.mjs' ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(shim) } : next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { createApp } = await import('../src/app.mjs?cleanup');
  const { prepare, close } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
    if (/FROM operations WHERE kind = 'purchase'.*ORDER BY created_at, id/s.test(sql)) throw failure;
    return prepare.call(this, sql, ...args);
  });
  t.mock.method(DatabaseSync.prototype, 'close', function () {
    if (this.location()) order.push(this.location());
    return close.call(this);
  });
  const app = createApp({ config: h.config, fetchImpl: routedFetch(node),
    listingVerifierFactory: ({ admission }) => { currentLocal = admission.currentLocal; return {}; },
    logger: { ...logger, closed() { order.push('connection'); if (rejectClose) throw closeFailure; } } });
  // createApp keeps the startup error; a failed clean-up step does not replace it or stop the later steps.
  await assert.rejects(app, error => error === failure);
  assert.throws(currentLocal, expectCode('transport_closed'));
  assert.deepEqual(order.slice(-3), ['connection', h.dataDir + '/wallet-journal.sqlite', h.config.databasePath]);
}

test("a failing startup enumeration closes the node connection and the database and rejects createApp", t => failedStartup(t, false));
test("startup closes the journal and database even when closing the purchase service fails", t => failedStartup(t, true));

test("reading the retained purchase and its history returns bounded summaries and never the request bytes", async t => {
  const world = await recoveryWorld(t);
  const { h, reserve } = world, { db, services: { switchOn: sdk, ops } } = h.app;
  for (const id of [null, 1, 'absent']) {
    assert.equal(sdk.readRetainedPurchase(id), null);
    assert.deepEqual(sdk.readPurchaseHistory(id), { operationEvents: [], deliveryEvents: [], truncated: false });
  }
  const { args, send } = await signingPurchase(world), { operationId } = args;
  const { deliveryId } = reserve(args);
  await send();
  const retained = sdk.readRetainedPurchase(operationId);
  assert.deepEqual(Object.keys(retained).sort(), ['accountId', 'delivery', 'linkGeneration', 'operationId', 'recoveryTerminal', 'stage', 'status', 'termsHash', 'wallet', 'walletOwner']);
  assert.deepEqual(Object.keys(retained.delivery).sort(), ['id', 'lane', 'requestHash', 'startRecordId', 'state']);
  assert.equal(retained.delivery.id, deliveryId);
  assert.ok(retained.delivery.lane);
  for (const bytes of ['bad', '{}', '{"network":1}']) {
    db.prepare('UPDATE agreement_create_deliveries SET request_bytes = ?').run(Buffer.from(bytes));
    assert.equal(sdk.readRetainedPurchase(operationId).delivery.lane, null);
  }
  const insert = db.prepare("INSERT INTO agreement_create_events VALUES (?, ?, 'browser-stage', ?, 'now')");
  for (let seq = 1; seq <= 257; seq++) {
    ops.record(operationId, 'sample', { body: 'private' });
    insert.run(deliveryId, seq, JSON.stringify({ stage: seq === 1 ? 'x'.repeat(65) : seq === 2 ? 3 : seq === 3 ? {} : 'recorded', body: 'private' }));
  }
  const { operationEvents, deliveryEvents, truncated } = sdk.readPurchaseHistory(operationId);
  assert.deepEqual([operationEvents.length, deliveryEvents.length, truncated], [256, 256, true]);
  assert.deepEqual(Object.keys(operationEvents[0]).sort(), ['at', 'seq', 'type']);
  assert.deepEqual(Object.keys(deliveryEvents[0]).sort(), ['kind', 'seq', 'stage']);
  assert.deepEqual(deliveryEvents.slice(0, 4).map(e => e.stage), [null, null, null, 'recorded']);
  assert.deepEqual([deliveryEvents.at(-1).seq, operationEvents.at(-1).seq], [256, 256]);
});

test("starting from a fresh buyer session (the facade may bind it through the node, a permitted read), with the recovery gate failed (row missing, changed binding or gate not installed), `prepare` creates its operation but signs nothing, sends nothing, creates no delivery and writes no journal effect (zero signer, send and delivery calls; binding reads allowed)", async t => {
  const world = await recoveryWorld(t, undefined, {}, undefined, { node: noncedNode() }), { clientOf } = await agreementParts(t);
  const { services, purchaseClientNamespace } = capturedClient();
  const sdk = await direct(t, world, sellerVerifier, clientOf(purchaseClientNamespace)), { h, effects } = world;
  const prepare = verifiedPrepare({ ...world, service: () => services.at(-1) }, SELLER.claim);
  const journal = h.app.services.clientJournal, entries = await journal.entries(), before = effects();
  const deliveryCalls = t.mock.method(sdk.delivery, 'walletFactoryFor').mock;
  await assert.rejects(sdk.purchases.prepare(prepareArgs(h, world.user, 'open-session')), expectCode('listing_not_transactable'));
  const { operation } = await prepare('new');
  assert.equal(deliveryCalls.callCount(), 0);
  assert.deepEqual([operation.status, operation.terms.protocol.profile], ['agreement_pending', AGREEMENT_PROFILE]);
  const row = recoveryRow(h, operation.id);
  assert.deepEqual([row.account_id, row.wallet, row.binding_generation, row.startup_binding_digest, row.state, row.revision],
    [world.accountId, world.wallet, h.app.services.accounts.walletLinkGeneration(world.wallet), sdk.currentBindingDigest(), 'active', 1]);
  // It is an Agreement purchase, so the missing gate is what refuses its next action.
  await assert.rejects(sdk.purchases.prepareHandoff({ operationId: operation.id, accountId: world.accountId }), expectCode('recovery_gate_missing'));
  assert.deepEqual(recoveryRow(h, operation.id), row);
  assert.equal(h.app.db.prepare('SELECT count(*) AS n FROM agreement_create_deliveries').get().n, 0);
  assert.deepEqual(await journal.entries(), entries);
  assert.deepEqual(effects(), before);
});

test("a row changed to `recovering` or `terminal` while its operation is not in `held` makes the next gated action refuse `recovery_held` with that state as cause, and the client is never reached", async t => {
  const { h, seed, reserve, entries } = await recoveryWorld(t);
  for (const state of ['recovering', 'recovered', 'terminal']) {
    const args = seed(state);
    reserve(args);
    (await rowStore(h)).advance(args.operationId, state, 1);
    await assert.rejects(h.app.services.purchases.prepareHandoff(args), { code: 'recovery_held', details: { cause: state } });
  }
  assert.deepEqual(entries, []);
});

test("a purchase that settles or is cancelled while the app runs still passes the recovery gate for its later payment actions, and its row stays active", async t => {
  const actions = ['completionRequest', 'completionCountersign', 'protocolRecheck', 'reportWalletResult'];
  for (const action of actions) {
    const { h, seed, reserve, entries, accountId, wallet } = await recoveryWorld(t, [...actions, 'prepareHandoff']);
    const { ops, purchases, accounts } = h.app.services, args = seed();
    reserve(args);
    await assert.rejects(purchases.prepareHandoff(args), expectCode('agreement_payment_held'));
    const saved = recoveryRow(h, args.operationId);
    assert.ok(saved, 'the purchase must have its row before later payment actions');
    assert.deepEqual([saved.state, saved.revision], ['active', 1]);
    const payment = action === 'reportWalletResult';
    // A settled purchase has its seller commitment saved, so its recheck is a recovery and not a new order step.
    ops.transition(args.operationId, 'awaiting_approval', payment ? 'cancelled' : 'settled_verified',
      { state: payment ? {} : { protocol: { stage: 'awaiting-countersignature', commitment: { contentHash: 'c'.repeat(64) } } } });
    await Promise.resolve();
    assert.deepEqual(recoveryRow(h, args.operationId), saved);
    const input = { ...args, signature: 'fixture', txHash: 'ab'.repeat(32) };
    const outcome = await purchases[action](input).then(value => ({ value }), error => ({ error }));
    assert.deepEqual(entries.map(e => e.action), ['prepareHandoff', action]);
    assert.deepEqual(entries[1], { action, args: input, row: saved, ...outcome });
    if (outcome.error) {
      assert.equal(outcome.error, entries[1].error);
      assert.doesNotMatch(outcome.error.code, /^recovery_/);
    } else assert.equal(outcome.value, entries[1].value);
    h.app.db.exec('DELETE FROM wallets');
    accounts.linkWallet({ accountId, address: wallet, challengeId: 'again' });
    await assert.rejects(purchases[action](input), expectCode('recovery_generation_changed'));
    assert.equal(entries.length, 2);
    assert.deepEqual(recoveryRow(h, args.operationId), saved);
  }
});

test("only a purchase with nothing left to do counts as recovery-terminal: a settled purchase without the finished-completion marker, a purchase with a rejected stage and a cancelled purchase do not", async () => {
  const { isRecoveryTerminal, RECOVERY_STATES } = await import('../src/sdk/purchase-recovery.mjs');
  assert.deepEqual(RECOVERY_STATES, ['active', 'recovering', 'recovered', 'terminal']);
  for (const status of ['payment_failed', 'payment_mismatch', 'expired', 'terms_changed', 'superseded', 'agreement_rejected']) {
    assert.equal(isRecoveryTerminal({ status }), true, status);
  }
  const completed = { protocol: { stage: 'completed', bundle: { buyerCopyReadBack: true } } };
  for (const terms of [undefined, {}, { protocol: null }]) {
    assert.equal(isRecoveryTerminal({ status: 'settled_verified', terms, state: completed }), false);
  }
  for (const status of ['cancelled', 'unknown', 'settled_verified']) {
    assert.equal(isRecoveryTerminal({ status }), false);
    for (const stage of [undefined, 1, 'awaiting-countersignature', 'completed', 'delivery-rejected']) {
      for (const buyerCopyReadBack of [false, undefined, 'true', 1, true]) {
        const state = { protocol: { stage, bundle: { buyerCopyReadBack } } };
        assert.equal(isRecoveryTerminal({ status, terms: { protocol: {} }, state }),
          status === 'settled_verified' && stage === 'completed' && buyerCopyReadBack === true);
      }
    }
  }
});

test("a stale recovery revision cannot overwrite a newer readback", async t => {
  const { h, seed, reserve } = await recoveryWorld(t);
  const args = seed(), rows = await rowStore(h);
  reserve(args);
  rows.advance(args.operationId, 'recovering', 1);
  assert.throws(() => rows.advance(args.operationId, 'recovered', 1), expectCode('recovery_conflict'));
  assert.equal(rows.get(args.operationId).state, 'recovering');
});

test("recovery refuses an invalid or absent operation and skips a terminal row", async t => {
  const { h, seed, reserve } = await recoveryWorld(t);
  const { recoverPurchaseSession } = await import('../src/sdk/purchase-recovery.mjs');
  const recover = operationId => recoverPurchaseSession({ operationId, db: h.app.db, descriptor: h.app.services.switchOn });
  await assert.rejects(recover(1), expectCode('invalid_request'));
  const args = seed(), { operationId } = args;
  await assert.rejects(recover(operationId), expectCode('recovery_row_missing'));
  reserve(args);
  (await rowStore(h)).markTerminal(operationId);
  assert.deepEqual(await recover(operationId), { operationId, state: 'terminal' });
});
