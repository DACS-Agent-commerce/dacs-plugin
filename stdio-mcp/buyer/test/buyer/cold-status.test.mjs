// The saved view of a purchase over real purchase stores, journals and the client's own rows. Nothing here signs, sends or opens a wallet.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

// Purchases are switched off in this file.
await import('../helpers/held-switch.mjs');
// First, because its hooks must stand before anything loads the client.
const {approve, awaitingApproval, createWorld, DAY, party, pay, prepare, READ_BACK, releaseGuard, report, setStage} = await import('./purchase-world.mjs');

const {createLocalPurchaseAccount} = await import('@kynesyslabs/dacs-client');
const {foreignLock, purchaseId} = await import('./store-fixture.mjs');
const {STAGES, world: reconcileWorld} = await import('./reconcile-fixture.mjs');
const {createColdStatus, startedPurchase} = await import('../../src/cold-status.mjs');
const {createPurchaseViewMapper} = await import('../../src/buyer-adapter.mjs');
const {createGuards} = await import('../../src/guards.mjs');
const {outcomeOf} = await import('../../src/outcomes.mjs');
const {openSavedPurchases, PURCHASE_HANDOFF_TTL_MS} = await import('../../src/purchase-store.mjs');
const {sellerData} = await import('../../src/seller-output.mjs');
const {createBuyerServer} = await import('../../src/server.mjs');
const {heldBuyer} = await import('../helpers/held-buyer.mjs');
const {connectTools, expectResult} = await import('../helpers/tool-client.mjs');

const HTTPS = 'https://node.example.invalid/', HTTP = 'http://node.example.invalid/';
const LABELS = {[HTTPS]: 'Saved record only. Not verified.', [HTTP]: 'Saved record only. Not verified, because the node address is not HTTPS.'};
const MISSING = 'purchase_store_missing_reconciliation_required', UNAVAILABLE = 'purchase_store_unavailable', NOT_FOUND = 'purchase_not_found';
const [STORE, JOURNAL, MARKER] = ['.purchases.sqlite', '.purchases.json', '.purchase-initialized'];

const showAddress = (w, address = w.wallet.address) => fs.writeFileSync(w.keystorePath, JSON.stringify({version: 1, address}));
/** An open purchase store and the client's service on it, beside a keystore that shows its public address. */
async function savedWorld(t) {
  const w = await (await createWorld(t)).open();
  showAddress(w);
  return w;
}
const statusOf = (w, chainRpcUrl = HTTPS, heldStep = () => null) => createColdStatus({keystorePath: w.keystorePath, chainRpcUrl}, heldStep);
/** What the buyer's own mapper says about the client's own reading of the saved purchase, with the two additions of this view. */
function savedView(w, id, chainRpcUrl = HTTPS) {
  const view = createPurchaseViewMapper({readers: w.readers, guard: {}, guards: {effectsStoppedReason: () => null}, clock: {now: () => Date.now()},
    handoffTtlMs: PURCHASE_HANDOFF_TTL_MS, outcomeOf, heldStep: () => null})(w.readers.operation(id));
  return {...view, verified: false, labels: {...view.labels, verification: LABELS[chainRpcUrl]}};
}
/** Every file below `dir` with its bytes, without SQLite's own working files. */
const filesOf = dir => Object.fromEntries(fs.readdirSync(dir, {recursive: true}).filter(name => !/-(?:wal|shm)$/.test(name) && fs.statSync(join(dir, name)).isFile()).sort()
  .map(name => [name, fs.readFileSync(join(dir, name)).toString('base64')]));
const rowsOf = w => ['operations', 'operation_events', 'stdio_store_identity', 'stdio_saved_purchases', 'stdio_purchase_charges', 'stdio_handoff_ended']
  .map(table => w.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());

/** Notes every database that is used or closed from now on: its path, how long it waits, whether it takes a write, and its statements. */
function watchDatabases(t) {
  const seen = new Map(), {prepare: realPrepare, exec: realExec, close: realClose} = DatabaseSync.prototype;
  function noted(db) {
    if (seen.has(db)) return seen.get(db);
    const note = {path: db.location(), waitsMs: realPrepare.call(db, 'PRAGMA busy_timeout').get().timeout, takesWrites: true, closed: 0, statements: []};
    try { realExec.call(db, 'CREATE TABLE written (a)'); } catch (error) { note.takesWrites = !/readonly/.test(error.message); }
    seen.set(db, note);
    return note;
  }
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) { noted(this).statements.push(sql); return realPrepare.call(this, sql); });
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) { noted(this).statements.push(sql); return realExec.call(this, sql); });
  t.mock.method(DatabaseSync.prototype, 'close', function () { noted(this).closed++; return realClose.call(this); });
  return {all: () => [...seen.values()], clear: () => seen.clear()};
}
/** Counts the requests of this process. Each one fails. */
function watchRequests(t) {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (...args) => { seen.push(args); throw Error('no request belongs here'); });
  return seen;
}

test('each saved purchase is shown as saved and never as verified, on any node address, and the tool passes the whole view on', async t => {
  const w = await savedWorld(t), requests = watchRequests(t), ids = {};
  for (const key of ['settled', 'paid']) {
    ids[key] = (await awaitingApproval(w, key)).id;
    await pay(w, ids[key]);
  }
  // Only the client's last stage, with the buyer's copy read back, makes a paid purchase a result.
  setStage(w, ids.settled, 'completed', READ_BACK);
  ids.page = (await awaitingApproval(w, 'page')).id;
  for (const key of ['fresh', 'sent', 'renewal']) ids[key] = (await prepare(w, key)).id;
  w.ops().record(ids.sent, 'protocol_wallet_anchor_intent', {});
  w.ops().record(ids.renewal, 'protocol_seller_refused', {code: 'session_gone_reapprove'});
  ids.unknown = (await awaitingApproval(w, 'unknown')).id;
  await approve(w, ids.unknown);
  await releaseGuard(w, ids.unknown);
  await report(w, ids.unknown, 'f'.repeat(64));
  // The scripted chain would now show that payment as included, if anything asked it.
  w.native.state.transfers.set('f'.repeat(64), [...w.native.state.transfers.values()][0]);

  const nodeCalls = structuredClone(w.native.calls);
  const {buyer} = heldBuyer(), server = chainRpcUrl => createBuyerServer({buyer: {...buyer, status: statusOf(w, chainRpcUrl)}, directoryClient: {search: async () => ({listings: []})},
    getListing: async () => { throw Error('no Listing belongs here'); }, projectListing: async result => result});
  for (const address of [HTTPS, HTTP]) {
    const status = statusOf(w, address), call = await connectTools(t, server(address));
    for (const [name, id] of Object.entries(ids)) {
      const view = await status(id);
      assert.deepEqual(view, savedView(w, id, address), name);
      assert.deepEqual([view.verified, view.labels.verification], [false, LABELS[address]], name);
      assert.ok([view, view.labels, view.outcome].every(Object.isFrozen), name);
      const projected = JSON.parse(JSON.stringify(view));
      const linkTail = view.outcome.class === 'progress' && view.outcome.transportInvoked === false
        ? ' If the link is gone, call dacs_buy with this purchase ID to check it again. A purchase that cannot go on can end 30 minutes after its start. Then buy the Listing again with new_purchase set to true.'
        : view.outcome.class === 'held' || view.outcome.class === 'unknown'
          ? ' If the link is gone, call dacs_buy with this purchase ID to look it up. Do not buy again.'
          : '';
      const help = {
        agreement_pending: "Open the approval link to review and sign the DACS Agreement with your wallet. The seller is not paid until the seller's finalized commitment is read back and you approve the payment; recording the order has its own DEM fee." + linkTail,
        settled_verified: 'One node reports that your payment is on the network. That is not finality and no proof of delivery. Do not pay again. If nothing was delivered yet, call dacs_buy with this purchase ID to check again. If it stays that way, ask the seller and give them this purchase ID.',
        awaiting_approval: 'Open the approval link to review the exact terms before you approve the payment.' + linkTail,
        approved: 'You approved the payment. Check the saved purchase status before taking any further action.',
        broadcast_reported: 'Your wallet reported a transaction. The saved purchase does not yet show whether the node included it. Do not pay again.',
        payment_uncertain: 'The payment is unresolved. Keep the transaction details from your wallet history. Do not pay again.',
      };
      if (Object.hasOwn(help, view.status)) projected.labels.status = help[view.status];
      if (name === 'renewal') projected.outcome.code = sellerData(projected.outcome.code);
      expectResult(await call('dacs_purchase_status', {purchaseId: id}), projected);
    }
    const shown = Object.fromEntries(await Promise.all(Object.entries(ids).map(async ([name, id]) => { const {status: saved, outcome, next} = await status(id); return [name, [saved, outcome.class, outcome.transportInvoked, next]]; })));
    assert.deepEqual(shown, {settled: ['settled_verified', 'result', true, 'none'], paid: ['settled_verified', 'unknown', null, 'none'], page: ['awaiting_approval', 'unknown', null, 'none'], fresh: ['agreement_pending', 'progress', false, 'none'],
      sent: ['agreement_pending', 'unknown', null, 'none'], renewal: ['agreement_pending', 'readback-only', null, 'none'], unknown: ['broadcast_reported', 'unknown', null, 'none']});
  }
  // Without a readable address nothing says that the connection is safe.
  const labelFor = async chainRpcUrl => (await createColdStatus({keystorePath: w.keystorePath, chainRpcUrl}, () => null)(ids.unknown)).labels.verification;
  for (const address of [undefined, null, '', 'node.example.invalid', 'ftp://node.example.invalid/', 'HTTPS', 'wss://node.example.invalid/']) assert.equal(await labelFor(address), LABELS[HTTP], String(address));
  assert.equal(await labelFor('HTTPS://node.example.invalid'), LABELS[HTTPS]);
  assert.deepEqual([w.native.calls, requests, w.counts.signatures], [nodeCalls, [], 3]);
});

test('the saved purchases are read as the client itself reads them, through one handle that cannot write and never names the handoff secret', async t => {
  const w = await savedWorld(t), {id} = await awaitingApproval(w, 'one');
  const expected = [w.readers.operation(id), w.readers.history(id)];
  const read = async () => { const saved = await openSavedPurchases(w); try { return [saved.operation(w.accountId, id), saved.history(id)]; } finally { saved.close(); } };
  assert.deepEqual(await read(), expected);

  const before = [rowsOf(w), filesOf(w.dir)], databases = watchDatabases(t);
  await statusOf(w)(id);
  const [{statements, ...handle}, ...others] = databases.all();
  assert.deepEqual([handle, others], [{path: w.keystoreRealPath + STORE, waitsMs: 1_000, takesWrites: false, closed: 1}, []]);
  assert.equal(statements.length, 4);
  const linkEnd = "SELECT handoff_expires_at AS end FROM operations WHERE account_id = ? AND id = ? AND kind = 'purchase'";
  assert.equal(statements.filter(sql => sql === linkEnd).length, 1);
  for (const sql of statements) {
    assert.match(sql, /^SELECT /);
    assert.doesNotMatch(sql, /handoff_(?:token|secret)|\*/);
    if (sql !== linkEnd) assert.doesNotMatch(sql, /handoff/);
  }
  assert.deepEqual([rowsOf(w), filesOf(w.dir)], before);

  // The same with no other handle on the file, and closed again after a refusal.
  w.close();
  databases.clear();
  const closed = filesOf(w.dir);
  assert.equal((await statusOf(w)(id)).purchaseId, id);
  await assert.rejects(statusOf(w)(purchaseId('unknown')), {code: NOT_FOUND});
  assert.deepEqual([filesOf(w.dir), databases.all().map(({closed: count}) => count)], [closed, [1, 1]]);
});

test('a status read answers while the wallet lock is held, here and in another process, and leaves an expired start as it is', async t => {
  const w = await savedWorld(t), {id, terms} = await prepare(w, 'one'), {operation: late} = w.ops().createIdempotent({accountId: w.accountId, kind: 'purchase', idempotencyKey: 'late', request: {},
    status: 'agreement_pending', terms, termsHash: 'c'.repeat(64), expiresAt: new Date(Date.now() - DAY).toISOString(), state: {protocol: {stage: 'seller-session-begin'}}});
  const expected = [savedView(w, id), savedView(w, late.id)], status = statusOf(w), both = () => Promise.all([status(id), status(late.id)]);
  assert.deepEqual([expected[1].status, expected[1].outcome.class], ['agreement_pending', 'unknown']);
  const before = rowsOf(w);

  let release;
  const held = new Promise(resolve => { release = resolve; });
  const holder = w.journal.withLock(async () => { await held; });
  while (!fs.existsSync(w.keystorePath + '.purchase-lock')) await new Promise(setImmediate);
  const locked = filesOf(w.dir);
  assert.deepEqual(await both(), expected);
  assert.deepEqual(filesOf(w.dir), locked);
  release();
  await holder;

  const foreign = await foreignLock(t, w.keystorePath), elsewhere = filesOf(w.dir);
  assert.deepEqual(await both(), expected);
  assert.deepEqual(filesOf(w.dir), elsewhere);
  await foreign.release();
  assert.deepEqual(rowsOf(w), before);
});

test("a status read creates no file except SQLite's own -wal and -shm, and files that do not belong together refuse with their own code", async t => {
  const w = await savedWorld(t), other = await savedWorld(t), id = (await prepare(w, 'one')).id;
  w.close();
  other.close();
  const at = suffix => w.keystorePath + suffix, status = statusOf(w), saved = Object.fromEntries([STORE, JOURNAL, MARKER].map(suffix => [suffix, fs.readFileSync(at(suffix))]));
  const {store, ...withoutStore} = JSON.parse(saved[JOURNAL]);
  assert.match(store.identity, /^[0-9a-f]{32}$/);
  const strange = JSON.stringify({...withoutStore, store, surprise: 1}), foreign = fs.readFileSync(other.keystorePath + STORE);
  const NO_IDENTITY = JSON.stringify(withoutStore), unreadable = 'purchase_journal_unreadable';
  // What is in the folder beside the keystore, and what a status read then says.
  const cases = [[{}, NOT_FOUND], [{[STORE]: saved[STORE]}, MISSING], [{[MARKER]: '', [JOURNAL]: NO_IDENTITY}, NOT_FOUND], [{[MARKER]: '', [JOURNAL]: NO_IDENTITY, [STORE]: saved[STORE]}, MISSING],
    [{[MARKER]: ''}, 'purchase_journal_missing_reconciliation_required'], [{[MARKER]: '', [STORE]: saved[STORE]}, 'purchase_journal_missing_reconciliation_required'],
    [{[JOURNAL]: saved[JOURNAL]}, unreadable], [{[JOURNAL]: saved[JOURNAL], [STORE]: saved[STORE]}, unreadable], [{[MARKER]: '', [JOURNAL]: '{', [STORE]: saved[STORE]}, unreadable],
    [{[MARKER]: '', [JOURNAL]: strange, [STORE]: saved[STORE]}, 'purchase_journal_field_unknown'], [{[MARKER]: '', [JOURNAL]: saved[JOURNAL]}, MISSING],
    [{[MARKER]: '', [JOURNAL]: saved[JOURNAL], [STORE]: foreign}, MISSING], [{[MARKER]: '', [JOURNAL]: saved[JOURNAL], [STORE]: 'not a database'}, UNAVAILABLE],
    [{[MARKER]: '', [JOURNAL]: saved[JOURNAL], [STORE]: ''}, UNAVAILABLE]];
  const clear = () => { for (const name of fs.readdirSync(w.dir)) if (name.startsWith('ks.json.')) fs.rmSync(join(w.dir, name), {recursive: true}); };
  for (const [index, [files, code]] of cases.entries()) {
    clear();
    for (const [suffix, bytes] of Object.entries(files)) fs.writeFileSync(at(suffix), bytes);
    const before = filesOf(w.dir);
    await assert.rejects(status(id), {code, message: code}, `case ${index}`);
    assert.deepEqual(filesOf(w.dir), before, `case ${index}`);
  }
  clear();
  for (const [suffix, bytes] of Object.entries(saved)) fs.writeFileSync(at(suffix), bytes);
  assert.equal((await status(id)).purchaseId, id);
  for (const given of [undefined, {}, {journal: w.journal, keystoreRealPath: 'ks.json'}, {journal: {}, keystoreRealPath: w.keystoreRealPath}])
    await assert.rejects(openSavedPurchases(given), {code: 'purchase_store_option_invalid'});
});

test('without its keystore a status read opens nothing, also when the file goes away between its two reads', async t => {
  const w = await savedWorld(t), {id} = await prepare(w, 'one'), databases = watchDatabases(t), refused = {code: 'keystore_address_unavailable'};
  let calls = 0;
  t.mock.method(fs, 'realpathSync', () => { calls++; throw Object.assign(Error('gone'), {code: 'ENOENT'}); });
  syncBuiltinESMExports();
  try { await assert.rejects(statusOf(w)(id), {...refused, message: refused.code}); } finally { fs.realpathSync.mock.restore(); syncBuiltinESMExports(); }
  // The journal would ask for the path once more.
  assert.deepEqual([calls, databases.all()], [1, []]);
  assert.equal((await statusOf(w)(id)).purchaseId, id);
  assert.equal(databases.all().length, 1);

  databases.clear();
  for (const text of ['{}', JSON.stringify({version: 2, address: w.wallet.address}), 'x']) {
    fs.writeFileSync(w.keystorePath, text);
    await assert.rejects(statusOf(w)(id), refused, text);
  }
  fs.rmSync(w.keystorePath);
  await assert.rejects(statusOf(w)(id), refused);
  assert.deepEqual([databases.all(), fs.existsSync(w.keystorePath)], [[], false]);
});

test('a status read needs no permission to buy: a stop, the hold and missing settings change nothing, and a damaged purchase is never guessed', async t => {
  const w = await savedWorld(t), {id} = await prepare(w, 'one'), {db} = w.store, expected = savedView(w, id);
  fs.writeFileSync(join(w.dir, 'STOP'), '');
  const guards = createGuards({stateDir: w.dir, keystorePath: w.keystorePath}), asked = new Set();
  assert.equal(guards.effectsStoppedReason(), 'kill');
  await assert.rejects(heldBuyer({guards}).buyer.buy({listingId: 'report-one', version: 1, seller: party('seller').claim}), {code: 'funded_purchase_unavailable'});
  const config = new Proxy({keystorePath: w.keystorePath, chainRpcUrl: HTTPS, writesEnabled: false, recipientAllowlist: [], dailyCapOs: undefined}, {get(target, name) { asked.add(name); return target[name]; }});
  const status = createColdStatus(config, () => null);
  assert.deepEqual(await status(id), expected);
  // Only the endpoint and local wallet and claim-mark paths, never permission to buy.
  assert.deepEqual([...asked].sort(), ['chainRpcUrl', 'keystorePath', 'stateDir']);

  const set = (column, value) => db.prepare(`UPDATE operations SET ${column} = ? WHERE id = ?`).run(value, id);
  for (const column of ['terms', 'state']) {
    const kept = db.prepare(`SELECT ${column} AS value FROM operations WHERE id = ?`).get(id).value;
    for (const value of ['{', 'null', '[]', '1', '"text"']) {
      set(column, value);
      // The parser quotes what it read, so its error is not kept.
      await assert.rejects(status(id), error => { assert.deepEqual([error.code, error.message, 'cause' in error], [UNAVAILABLE, UNAVAILABLE, false], `${column} ${value}`); return true; });
    }
    set(column, kept);
  }
  assert.deepEqual(await status(id), expected);
  const events = db.prepare('SELECT * FROM operation_events WHERE operation_id = ?').all(id);
  db.prepare("UPDATE operation_events SET data = '{' WHERE operation_id = ?").run(id);
  await assert.rejects(status(id), {code: UNAVAILABLE}, 'an unreadable history');
  db.prepare('DELETE FROM operation_events WHERE operation_id = ?').run(id);
  await assert.rejects(status(id), {code: UNAVAILABLE}, 'no history');
  for (const {operation_id: own, seq, at, type, data} of events) db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?)').run(own, seq, at, type, data);
  assert.deepEqual(await status(id), expected);
});

test("a status read finds only this wallet's own purchases, and refuses another form of ID before any file", async t => {
  const w = await savedWorld(t), {id, terms, state} = await prepare(w, 'one'), {db, store} = w.store, status = statusOf(w), stranger = party('stranger');
  const {accountId} = createLocalPurchaseAccount({db, store, wallet: stranger.address});
  const {operation: foreign} = w.ops().createIdempotent({accountId, kind: 'purchase', idempotencyKey: 'two', request: {}, status: 'agreement_pending', terms, termsHash: 'c'.repeat(64),
    expiresAt: new Date(Date.now() + DAY).toISOString(), state});
  assert.equal((await status(id)).purchaseId, id);
  for (const unknown of [foreign.id, purchaseId('unknown')]) await assert.rejects(status(unknown), {code: NOT_FOUND});
  // The other wallet's keystore finds the other row and not this one. Its address may be written in capitals.
  showAddress(w, stranger.address.toUpperCase().replace('0X', '0x'));
  assert.equal((await status(foreign.id)).purchaseId, foreign.id);
  await assert.rejects(status(id), {code: NOT_FOUND});
  showAddress(w);
  db.prepare("UPDATE operations SET kind = 'other' WHERE id = ?").run(id);
  await assert.rejects(status(id), {code: NOT_FOUND});

  const elsewhere = createColdStatus({keystorePath: join(w.dir, 'none.json'), chainRpcUrl: HTTPS}, () => null);
  for (const given of [undefined, null, '', 'one', 1, {}, [id], `${id}\n`, `../${id}`, id.toUpperCase()]) await assert.rejects(elsewhere(given), {code: 'purchase_id_invalid'}, String(given));
  await assert.rejects(elsewhere(id), {code: 'keystore_address_unavailable'});
});

test('a request finds the purchase that it names or repeats in the same view, and no other one', async t => {
  const w = await savedWorld(t), {id, terms, state} = await prepare(w, 'other'), {db, store} = w.store, stranger = party('stranger'), config = {keystorePath: w.keystorePath, chainRpcUrl: HTTPS};
  const listing = {listingId: 'report-one', version: 1, seller: party('seller').claim}, request = {...listing, newPurchase: false};
  const key = 'stdio-first:' + createHash('sha256').update(JSON.stringify(Object.values(listing))).digest('hex'), find = asked => startedPurchase(config, () => null, asked);
  const save = accountId => w.ops().createIdempotent({accountId, kind: 'purchase', idempotencyKey: key, request: {}, status: 'agreement_pending', terms, termsHash: 'c'.repeat(64),
    expiresAt: new Date(Date.now() + DAY).toISOString(), state}).operation.id;
  const foreign = save(createLocalPurchaseAccount({db, store, wallet: stranger.address}).accountId);
  assert.deepEqual([await find(request), await find({purchaseId: foreign}), await find({purchaseId: purchaseId('unknown')})], [null, null, null]);

  const first = save(w.accountId), before = [rowsOf(w), filesOf(w.dir)];
  for (const asked of [request, {purchaseId: first}]) assert.deepEqual(await find(asked), savedView(w, first));
  assert.deepEqual(await find({purchaseId: id}), savedView(w, id));
  for (const asked of [{...request, newPurchase: true}, {...request, version: 2}, {...request, listingId: 'report-two'}, {...request, seller: stranger.claim}]) assert.equal(await find(asked), null, JSON.stringify(asked));
  assert.deepEqual([rowsOf(w), filesOf(w.dir)], before);

  // A purchase with a payment that may be out is read in the same way.
  const paid = (await awaitingApproval(w, 'paid')).id;
  await pay(w, paid);
  assert.deepEqual(await find({purchaseId: paid}), savedView(w, paid));

  db.prepare("UPDATE operations SET state = '{' WHERE id = ?").run(first);
  for (const asked of [request, {purchaseId: first}]) await assert.rejects(find(asked), {code: UNAVAILABLE});
  // Without saved purchases nothing is found, and the keystore is not looked at.
  const alone = join(w.dir, 'alone.json');
  fs.writeFileSync(alone, 'x');
  for (const asked of [request, {purchaseId: first}]) assert.equal(await startedPurchase({keystorePath: alone, chainRpcUrl: HTTPS}, () => null, asked), null);
});

test('any number of status reads leaves a held purchase held, with its debit and its files as they were', async t => {
  const w = await reconcileWorld(t), id = await w.buy('held');
  showAddress(w);
  w.clock.offset += DAY;
  // The day's move stops half-way, so the next start finds a purchase that it cannot match and holds it.
  w.ledger.rollover = () => { throw Error('stopped'); };
  await assert.rejects(w.locked(owner => w.lanes.rolloverIfDue(owner, {purchaseId: id, moveId: 'day-two'})), {message: 'stopped'});
  await w.start();
  const status = statusOf(w, HTTPS, purchase => w.reconciliation.heldStep(purchase));
  const facts = () => [w.bytes(), STAGES.map(stage => w.charged(id, stage)), w.clientRows(id), w.reconciliation.heldStep(id), w.gate(id), w.saved().moves.map(row => row.state), w.transport, w.counts.signatures];
  const read = async () => { for (let time = 0; time < 10; time++) assert.deepEqual((({verified, purchaseId: shown}) => [verified, shown])(await status(id)), [false, id]); };
  const before = structuredClone(facts());
  assert.equal(before[3], null);
  assert.notEqual((await status(id)).outcome.code, 'purchase_held_unmatched');
  await read();
  assert.deepEqual(facts(), before);

  await w.run();
  const held = structuredClone(facts());
  assert.equal(held[3], 'unmatched-reservation');
  assert.deepEqual([held[4], held[5]], [held[3], ['open', 'open']]);
  const heldView = await status(id);
  assert.deepEqual(heldView.outcome, {class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: null});
  assert.equal(heldView.next, 'none');
  assert.equal(heldView.verified, false);
  assert.equal(heldView.message, 'This purchase is held, because the records about it on this computer do not match. Nothing more is signed or sent for it, and any amount still reserved for it stays reserved. Keep the records and see "Limits and cost" in the buyer guide. Do not buy it again.');
  await read();
  assert.deepEqual(facts(), held);
});

test('the saved view forwards its heldStep lookup unchanged to the view mapper', async t => {
  const w = await savedWorld(t), {id} = await prepare(w, 'one');
  const dir = fs.mkdtempSync(join(tmpdir(), 'cold-status-held-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const src = new URL('../../src/', import.meta.url);
  fs.symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(dir, 'node_modules'), 'dir');
  fs.copyFileSync(fileURLToPath(new URL('cold-status.mjs', src)), join(dir, 'cold-status.mjs'));
  for (const name of ['claim-mark.mjs', 'journal.mjs', 'keystore-address.mjs', 'outcomes.mjs', 'purchase-id.mjs', 'purchase-store.mjs']) {
    fs.writeFileSync(join(dir, name), `export * from ${JSON.stringify(new URL(name, src).href)};\n`);
  }
  fs.writeFileSync(join(dir, 'buyer-adapter.mjs'),
    `import {createPurchaseViewMapper as real} from ${JSON.stringify(new URL('buyer-adapter.mjs', src).href)};\n`
    + 'export const forwarded = [];\n'
    + 'export function createPurchaseViewMapper(options) { forwarded.push(options); return real(options); }\n');
  const {forwarded} = await import(pathToFileURL(join(dir, 'buyer-adapter.mjs')).href);
  const {createColdStatus: observedColdStatus} = await import(pathToFileURL(join(dir, 'cold-status.mjs')).href);
  const heldStep = purchase => (purchase === id ? 'anchor' : null);
  const view = await observedColdStatus({keystorePath: w.keystorePath, chainRpcUrl: HTTPS}, heldStep)(id);
  assert.equal(view.purchaseId, id);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].heldStep, heldStep);
  assert.equal(forwarded[0].heldStep(id), 'anchor');
});

test('openSavedPurchases closes every opened handle once when a foreign or damaged store refuses', async t => {
  const w = await savedWorld(t), other = await savedWorld(t), {id} = await prepare(w, 'one');
  w.close();
  other.close();
  const at = suffix => w.keystorePath + suffix, status = statusOf(w);
  const saved = Object.fromEntries([STORE, JOURNAL, MARKER].map(suffix => [suffix, fs.readFileSync(at(suffix))]));
  const foreign = fs.readFileSync(other.keystorePath + STORE);
  const withoutEvents = join(w.dir, 'damaged-schema.sqlite');
  fs.writeFileSync(withoutEvents, saved[STORE]);
  const damaged = new DatabaseSync(withoutEvents);
  damaged.exec('DROP TABLE operation_events');
  damaged.close();
  const damagedBytes = fs.readFileSync(withoutEvents);
  fs.rmSync(withoutEvents);

  const databases = watchDatabases(t);
  const cases = [
    ['foreign store', foreign, MISSING],
    ['not a database', 'not a database', UNAVAILABLE],
    ['empty database', '', UNAVAILABLE],
    ['damaged schema', damagedBytes, UNAVAILABLE],
  ];
  for (const [name, bytes, code] of cases) {
    databases.clear();
    fs.writeFileSync(at(STORE), bytes);
    await assert.rejects(status(id), {code, message: code}, name);
    assert.deepEqual(databases.all().map(({closed}) => closed), [1], name);
  }
});

test('openSavedPurchases refuses a store identity table with no row or two rows', async t => {
  const w = await savedWorld(t), {id} = await prepare(w, 'one'), {db} = w.store;
  const [own] = db.prepare('SELECT identity, handoff_secret FROM stdio_store_identity').all();
  const status = statusOf(w);

  // Two rows: first matches the journal, second is foreign.
  db.prepare('INSERT INTO stdio_store_identity VALUES (?, ?)').run('0'.repeat(32), 'f'.repeat(64));
  await assert.rejects(status(id), {code: MISSING, message: MISSING}, 'two rows (foreign second)');

  // Two identical matching rows.
  db.prepare('DELETE FROM stdio_store_identity').run();
  for (let i = 0; i < 2; i++) db.prepare('INSERT INTO stdio_store_identity VALUES (?, ?)').run(own.identity, own.handoff_secret);
  await assert.rejects(status(id), {code: MISSING, message: MISSING}, 'two rows (duplicate)');

  // No row at all.
  db.prepare('DELETE FROM stdio_store_identity').run();
  await assert.rejects(status(id), {code: MISSING, message: MISSING}, 'no row');

  // Restoring the single matching row works again.
  db.prepare('INSERT INTO stdio_store_identity VALUES (?, ?)').run(own.identity, own.handoff_secret);
  assert.equal((await status(id)).purchaseId, id);
});

test('a saved not_found event stays unknown before the handoff limit and becomes readback-only after it', async t => {
  const w = await savedWorld(t), before = (await prepare(w, 'before')).id, after = (await prepare(w, 'after')).id;
  for (const id of [before, after]) w.ops().record(id, 'protocol_seller_refused', {code: 'not_found'});
  const now = Date.now(), setCreatedAt = (id, ms) => w.store.db.prepare('UPDATE operations SET created_at = ? WHERE id = ?').run(new Date(ms).toISOString(), id);
  setCreatedAt(before, now - PURCHASE_HANDOFF_TTL_MS + 1);
  setCreatedAt(after, now - PURCHASE_HANDOFF_TTL_MS - 1);
  t.mock.method(Date, 'now', () => now);
  const status = statusOf(w), [beforeView, afterView] = await Promise.all([status(before), status(after)]);
  assert.deepEqual([beforeView.outcome.class, beforeView.outcome.retry, beforeView.next], ['unknown', 'none', 'none']);
  assert.deepEqual([afterView.outcome.class, afterView.outcome.code, afterView.outcome.retry, afterView.next], ['readback-only', 'not_found', 'none', 'none']);
  assert.deepEqual([beforeView.verified, afterView.verified], [false, false]);
});

test('openSavedPurchases checks non-string keystoreRealPath and returns events ordered by seq', async t => {
  const w = await savedWorld(t), {id} = await prepare(w, 'one'), {db} = w.store;
  for (const keystoreRealPath of [undefined, null, 7, '', {}, [w.keystoreRealPath], 'ks.json']) {
    await assert.rejects(openSavedPurchases({journal: w.journal, keystoreRealPath}),
      error => { assert.ok(error instanceof TypeError); assert.deepEqual([error.code, error.option], ['purchase_store_option_invalid', 'keystoreRealPath']); return true; },
      String(keystoreRealPath));
  }
  for (const journal of [undefined, null, {}, {read: 'no'}]) {
    await assert.rejects(openSavedPurchases({journal, keystoreRealPath: w.keystoreRealPath}),
      error => { assert.ok(error instanceof TypeError); assert.deepEqual([error.code, error.option], ['purchase_store_option_invalid', 'journal']); return true; },
      String(journal));
  }

  // Store events out of seq order with a descending covering index so a query without ORDER BY seq returns them reversed.
  const at = new Date().toISOString();
  db.prepare('DELETE FROM operation_events WHERE operation_id = ?').run(id);
  const insert = db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?)');
  insert.run(id, 3, at, 'protocol_seller_refused', JSON.stringify({code: 'session_gone_reapprove'}));
  insert.run(id, 1, at, 'created', JSON.stringify({status: 'agreement_pending'}));
  insert.run(id, 2, at, 'protocol_seller_refused', JSON.stringify({code: 'other'}));
  db.exec('CREATE INDEX operation_events_desc_test ON operation_events (operation_id, seq DESC, at, type, data)');

  const saved = await openSavedPurchases(w);
  try {
    const history = saved.history(id);
    assert.deepEqual(history.map(entry => [entry.seq, entry.type, entry.data.code ?? null]), [
      [1, 'created', null],
      [2, 'protocol_seller_refused', 'other'],
      [3, 'protocol_seller_refused', 'session_gone_reapprove'],
    ]);
  } finally { saved.close(); }
  const view = await statusOf(w)(id);
  assert.deepEqual([view.outcome.class, view.outcome.code, view.next], ['readback-only', 'session_gone_reapprove', 'none']);
});

test('the view is not built without the lookup of the holding step', () => {
  for (const given of [undefined, null, {}, 'held']) assert.throws(() => createColdStatus({keystorePath: 'none', chainRpcUrl: HTTPS}, given), {code: 'buyer_operation_refused'});
});
