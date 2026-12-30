// A process that ends between the client's save of an order's receipt and this server's own entry of that order. The purchase runs through the
// real server, page, keystore signer and client in a process of its own, which is killed there. Then a new server opens the same files.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { test } from 'node:test';
import { answerOf, entryOf, journalOf, nothingMore, openKilled, purchasesOf, rowOf, sentOf } from '../helpers/order-saved-world.mjs';

// The helper sets up the test doubles of these packages first.
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs'), { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const STOP = 'STOP in the state folder', stateOf = (w, id) => journalOf(w).useIntents[id]['1:anchor-create'].writeState;

for (const moment of ['receipt', 'entry', 'row']) test(`after an end at the save of the ${moment} a start has the entry of the order, and ${moment === 'receipt' ? 'the wallet stays held' : 'a later purchase pays once'}`, async t => {
  const { w, id, pass } = await openKilled(t, moment);
  assert.deepEqual([Object.keys(journalOf(w).entries), stateOf(w, id)], [moment === 'row' ? [id] : [], 'issued']);

  let call = await w.serverTools();
  const first = answerOf(await call('dacs_buy', w.request)), entry = entryOf(purchasesOf(w)[0]);
  assert.deepEqual([first.purchaseId, first.outcome.transportInvoked], [id, null]);
  assert.deepEqual(journalOf(w).entries, { [id]: entry });
  assert.deepEqual(rowOf(w, id), entry);
  const open = answerOf(await call('dacs_buy', { ...w.request, new_purchase: true }));
  assert.deepEqual([open.code, open.blockingPurchaseId], ['purchase_in_progress', id], JSON.stringify(open));
  assert.match(open.message, moment === 'receipt' ? /is recorded and waiting for the seller until/ : /is waiting for its payment approval until/);
  assert.match(open.message, /nothing was paid to the seller\. Ordering the same Listing after \S+ \(UTC\) ends it\./);
  assert.deepEqual([w.effects(), w.links], [nothingMore(w), []], 'nobody is asked, and nothing is signed or sent');
  await w.closeServer();

  pass(45);
  call = await w.serverTools();
  const next = answerOf(await call('dacs_buy', { ...w.request, new_purchase: true }));
  if (moment === 'receipt') {
    // DECIDED (on the later list): a stop right after the receipt was saved stays held for now.
    assert.deepEqual([next.status, next.outcome?.class, next.outcome?.code], ['agreement_pending', 'unknown', 'buyer_operation_refused'], JSON.stringify(next));
    assert.notEqual(next.purchaseId, id);
    const ended = answerOf(await call('dacs_buy', { purchaseId: id }));
    assert.deepEqual([ended.status, ended.outcome.code], ['agreement_pending', 'purchase_release_unproven']);
    await w.closeServer();
    assert.deepEqual(journalOf(w).entries[id], entry);
    assert.deepEqual([w.sigs.transactions, sentOf(w)], [0, ['order']], 'no later order or payment was signed or sent while held');
    return;
  }
  assert.equal(next.status, 'settled_verified', JSON.stringify(next));
  assert.notEqual(next.purchaseId, id);
  const ended = answerOf(await call('dacs_buy', { purchaseId: id }));
  assert.deepEqual([ended.status, ended.outcome.code], ['order_recorded_never_paid', 'order_recorded_never_paid']);
  await w.closeServer();
  assert.deepEqual(journalOf(w).entries[id], { ...entry, payment: 'failed' });
  assert.deepEqual([w.sigs.transactions, sentOf(w)], [2, ['order', 'order', 'native']], 'the later purchase signed one order and one payment');
});

/** Changes of the saved files after which they no longer prove the order. Each gets the client's open purchase store, the parsed purchase journal and the wallet's records of the order. */
const inState = change => db => {
  const { id, state } = db.prepare('SELECT id, state FROM operations').get(), saved = JSON.parse(state);
  change(saved.protocol, saved);
  db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(saved), id);
};
const inReceipt = change => inState(({ agreement }) => { Object.assign(agreement.anchorReceipt, change(agreement.anchorReceipt)); });
const OTHER = 'ab'.repeat(32), CLAIMED = "type = 'protocol_wallet_anchor_claimed'";
const inClaim = change => db => {
  const { seq, data } = db.prepare(`SELECT seq, data FROM operation_events WHERE ${CLAIMED}`).get();
  db.prepare('UPDATE operation_events SET data = ? WHERE seq = ?').run(JSON.stringify({ ...JSON.parse(data), ...change }), seq);
};
/** The wallet's signed order with a change in its content, filed next to it. The receipt, the claim, the plan and the slot follow, so that all of them name that one. */
const inOrder = change => (db, { useIntents }, records) => {
  const { bytes: signed, artifactHash } = records.find(([, { state }]) => state === 'signed')[1], order = JSON.parse(Buffer.from(signed, 'base64').toString('utf8')), { content } = order;
  change(content);
  const hash = order.hash = sha256Hex(JSON.stringify(content)), saved = Buffer.from(JSON.stringify(order)), changed = sha256Hex(saved);
  for (const record of records) {
    record[0] = record[0].replace(artifactHash, changed);
    Object.assign(record[1], { artifactHash: changed }, record[1].bytes && { bytes: saved.toString('base64') });
  }
  const { nonce, data: [, program] } = content, { contentHash } = program.metadata;
  inReceipt(({ transactionRef }) => ({ transactionRef: { ...transactionRef, value: hash }, contentHash, nonce: String(nonce) }))(db);
  inState(({ planned }) => { planned.plan.agreementHash = contentHash; })(db);
  inClaim({ nonce, agreementHash: contentHash })(db);
  const slot = Object.values(useIntents)[0]['1:anchor-create'], request = JSON.parse(slot.originalRequest);
  request.params[0].transaction.content.data[1] = program;
  slot.originalRequest = canonicalize(request);
  slot.originalRequestHash = sha256Hex(slot.originalRequest);
  slot.material.createPreimage = canonicalize(program);
  slot.materialHashes.createPreimage = sha256Hex(slot.material.createPreimage);
};
const UNPROVEN = {
  'a state that is no JSON': db => db.prepare("UPDATE operations SET state = '{\"protocol\":'").run(),
  'no receipt': inState(({ agreement }) => { delete agreement.anchorReceipt; }),
  'a receipt that is not final': inReceipt(() => ({ state: 'included' })),
  'a receipt of another transaction': inReceipt(({ transactionRef }) => ({ transactionRef: { ...transactionRef, value: OTHER } })),
  'a receipt without a transaction': inReceipt(() => ({ transactionRef: null })),
  'a receipt with another content': inReceipt(() => ({ contentHash: OTHER })),
  'a receipt with another program': inReceipt(() => ({ nativeAddress: `stor-${OTHER.slice(0, 40)}` })),
  'a receipt with another address': inReceipt(() => ({ logicalAddress: 'dacs3:agreement:another' })),
  'a receipt with another nonce': inReceipt(({ nonce }) => ({ nonce: String(Number(nonce) + 1) })),
  'a claim of another nonce': inClaim({ nonce: 99 }),
  'a claim of another content': inClaim({ agreementHash: OTHER }),
  'no claim': db => db.prepare(`UPDATE operation_events SET type = 'another' WHERE ${CLAIMED}`).run(),
  'a slot of another program': (_db, { useIntents }) => { Object.values(useIntents)[0]['1:anchor-create'].materialHashes.createPreimage = OTHER; },
  'a trace of a payment': inState(protocol => { protocol.nativePaymentLaneIssued = true; }),
  'a receipt that was not established': inReceipt(() => ({ observationDisposition: 'indeterminate' })),
  'a second receipt of another transaction': inState(protocol => {
    const { anchorReceipt } = protocol.agreement;
    protocol.walletAnchorReceipt = { ...anchorReceipt, transactionRef: { ...anchorReceipt.transactionRef, value: OTHER } };
  }),
  'an order from another wallet': inOrder(content => { content.from = `0x${OTHER}`; }),
  'an order whose content hash is no hash': inOrder(({ data: [, { metadata }] }) => { metadata.contentHash = OTHER.slice(1); }),
  'an order whose nonce is no whole number': inOrder(content => { content.nonce += 0.5; }),
}, UNREADABLE = ['a state that is no JSON', 'a slot of another program'];
/** The same for files that have the entry of the order and no row of it, and for a row that differs from the entry. */
const inEntry = change => (_db, { entries }) => { Object.assign(Object.values(entries)[0], change); };
const HALF_SAVED = {
  'an entry of other terms': inEntry({ termsHash: OTHER }),
  'an entry of another amount': inEntry({ amountOs: '1' }),
  'an entry of another payee': inEntry({ payee: `0x${OTHER}` }),
  'a row of another payee': (db, { entries }) => {
    for (const [id, entry] of Object.entries(entries)) db.prepare('INSERT INTO stdio_saved_purchases VALUES (?, 1, ?)').run(id, JSON.stringify({ ...entry, payee: `0x${OTHER}` }));
  },
  ...Object.fromEntries(['a receipt of another transaction', 'a receipt with another address', 'a receipt with another nonce', 'a claim of another nonce', 'a trace of a payment'].map(name => [name, UNPROVEN[name]])),
};
for (const [moment, changes] of [['entry', UNPROVEN], ['row', HALF_SAVED]]) test(`an order whose saved receipt cannot be read or names another order stays held, and nothing is signed or sent, after an end at the ${moment}`, async t => {
  const { w, id } = await openKilled(t, moment), store = `${w.keystorePath}.purchases.sqlite`, hasEntry = moment === 'row';
  const inStore = work => { const db = new DatabaseSync(store); try { return work(db); } finally { db.close(); } };
  const kept = inStore(db => ({ operation: db.prepare('SELECT id, state FROM operations').get(), events: db.prepare('SELECT seq, type, data FROM operation_events').all() }));
  const keptJournal = readFileSync(`${w.keystorePath}.purchases.json`);
  const wallet = `${w.keystorePath}.wallet-journal.sqlite`, inWallet = async work => { const opened = openDurableWalletJournal({ path: wallet, mode: 'open' }); try { return await work(opened); } finally { opened.close(); } };
  const records = await inWallet(async opened => (await opened.entries()).filter(([, { kind, artifactHash }]) => kind === 'create' && artifactHash)), keptWallet = readFileSync(wallet);
  for (const [name, change] of Object.entries(changes)) {
    const journal = journalOf(w), changed = structuredClone(records);
    inStore(db => change(db, journal, changed));
    if (changed[0][0] !== records[0][0]) await inWallet(async opened => { for (const record of changed) await opened.put(...record); });
    writeFileSync(`${w.keystorePath}.purchases.json`, JSON.stringify(journal));
    const row = rowOf(w, id);
    const call = await w.serverTools(), { code, blockingPurchaseId } = answerOf(await call('dacs_buy', { ...w.request, new_purchase: true }));
    await call('dacs_buy', w.request);
    await w.closeServer();
    // With the entry there it is the client that refuses. The answer then names the open purchase, but not one with a trace of a payment.
    const isUnnamed = UNREADABLE.includes(name) || (hasEntry && name === 'a trace of a payment');
    // Changing the program changes the saved request hash, but the separate claim mark still names the original.
    const expected = name === 'an order whose content hash is no hash' ? ['purchase_files_older', undefined]
      : isUnnamed ? ['buyer_operation_refused', undefined] : [hasEntry ? 'purchase_in_progress' : 'purchase_wallet_blocked', id];
    assert.deepEqual([code, blockingPurchaseId], expected, name);
    assert.deepEqual([journalOf(w).entries, stateOf(w, id), rowOf(w, id)], [hasEntry ? journal.entries : {}, 'issued', hasEntry ? row : null], name);
    assert.deepEqual([w.effects(), w.links], [nothingMore(w), []], name);
    writeFileSync(`${w.keystorePath}.purchases.json`, keptJournal);
    for (const end of ['-wal', '-shm']) rmSync(wallet + end, { force: true });
    writeFileSync(wallet, keptWallet);
    inStore(db => {
      db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(kept.operation.state, kept.operation.id);
      for (const { seq, type, data } of kept.events) db.prepare('UPDATE operation_events SET type = ?, data = ? WHERE seq = ?').run(type, data, seq);
      db.prepare('DELETE FROM stdio_saved_purchases').run();
    });
    assert.deepEqual(purchasesOf(w).map(purchase => purchase.id), [id], name);
  }
  // Two receipts of one order can differ in when each was read.
  if (hasEntry) inStore(inState(protocol => { protocol.walletAnchorReceipt = { ...protocol.agreement.anchorReceipt, observedAt: 1 }; }));
  const call = await w.serverTools(), entry = entryOf(purchasesOf(w)[0]);
  await call('dacs_buy', w.request);
  assert.deepEqual([journalOf(w).entries, rowOf(w, id)], [{ [id]: entry }, entry], 'the same files as they were prove the order');
  await w.closeServer();
});

test('a start that finds the entry without its row writes only the row, and reads the wallet history for that proof only while the row is missing', async t => {
  const { w, id } = await openKilled(t, 'row'), before = journalOf(w), { run } = StatementSync.prototype;
  let reads = 0;
  t.mock.method(StatementSync.prototype, 'run', function (...args) {
    if (this.sourceSQL.startsWith('INSERT INTO locks')) reads++;
    return Reflect.apply(run, this, args);
  });
  const readsOfStart = async () => {
    reads = 0;
    const call = await w.serverTools();
    await call('dacs_buy', w.request);
    await w.closeServer();
    assert.deepEqual([journalOf(w), rowOf(w, id)], [before, before.entries[id]]);
    assert.deepEqual([w.effects(), w.links], [nothingMore(w), []]);
    return reads;
  };
  const without = await readsOfStart(), withRow = await readsOfStart();
  assert.deepEqual([without, withRow], [3, 2], 'both stages are read back in each start');
});

test('a stop file before or during a start leaves the order as it is, and the next call without it has the entry', async t => {
  const { w, id } = await openKilled(t, 'entry'), isHeld = name => {
    assert.deepEqual([journalOf(w).entries, stateOf(w, id), rowOf(w, id)], [{}, 'issued', null], name);
    assert.deepEqual([w.effects(), w.links], [nothingMore(w), []], name);
  };
  w.raise(STOP);
  let call = await w.serverTools();
  assert.equal(answerOf(await call('dacs_buy', { ...w.request, new_purchase: true })).code, 'writes_stopped');
  isHeld('the stop is there first');
  await w.closeServer();
  w.clear(STOP);

  // The start looks for a row of the purchase right before it saves the entry.
  const { get } = StatementSync.prototype;
  let raised = 0;
  t.mock.method(StatementSync.prototype, 'get', function (...args) {
    if (!raised && args[0] === id && this.sourceSQL.includes('stdio_saved_purchases')) { raised++; w.raise(STOP); }
    return Reflect.apply(get, this, args);
  });
  call = await w.serverTools();
  await call('dacs_buy', { ...w.request, new_purchase: true });
  assert.equal(raised, 1);
  isHeld('the stop comes during the start');
  w.clear(STOP);
  const open = answerOf(await call('dacs_buy', { ...w.request, new_purchase: true }));
  assert.deepEqual([open.code, open.blockingPurchaseId], ['purchase_in_progress', id], JSON.stringify(open));
  assert.deepEqual(journalOf(w).entries, { [id]: entryOf(purchasesOf(w)[0]) });
  assert.deepEqual([w.effects(), w.links], [nothingMore(w), []]);
  await w.closeServer();
});
