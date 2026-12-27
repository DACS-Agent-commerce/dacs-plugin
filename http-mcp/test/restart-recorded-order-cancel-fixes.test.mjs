// Checks for recorded-order restart cancel: chat and page read the same proofs, strict non-negative integer nonces in
// wallet journal entries, exactly one complete CREATE eb record set, repeated cancels on page and chat (including under
// other hold causes), handout mark refusal after cancel or withdrawal, authenticated lookup in paymentProof, and lane
// lock agreement in cancelHeld.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createServer } from 'node:http';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';

const { newId, sha256Hex } = await import('../src/util/ids.mjs');
const { PURPOSES } = await import('../src/wallet/challenges.mjs');
const { transaction } = await import('../src/store/database.mjs');
const { createRestartCancel } = await import('../src/sdk/restart-readback.mjs');
const { createHandoutMarks } = await import('../src/wallet/payment-handout-mark.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { OperationError } = await import('../src/operations.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { committedOrder } = await import('./helpers/relinked-purchase-world.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');

const MANY = { purchaseLimits: { maxUnpaidPerAccount: 999, maxUnpaidPerWallet: 999, maxStartsPerHour: 999 } };
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const CLAIMS_VERSION = 'dacs-chatgpt-plugin/native-transfer-claims/v1';
const CANCELLED_VERSION = 'dacs-chatgpt-plugin/cancelled-native-payments/v2';

function realReceiptFor(w, order) {
  const { db, services: { ops } } = w.h.app;
  const req = JSON.parse(Buffer.from(db.prepare('SELECT request_bytes FROM agreement_create_deliveries WHERE operation_id = ?').get(order.id).request_bytes).toString('utf8'));
  const { state } = ops.get(w.buyer.accountId, order.id);
  const receipt = state.protocol.agreement.anchorReceipt;
  receipt.logicalAddress = req.logicalAddress;
  receipt.contentHash = req.contentHash;
  receipt.nativeAddress = req.transaction.content.to;
  db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), order.id);
  return { req, receipt };
}

async function recordedOrder(w, key, status = 'awaiting_approval') {
  const order = await committedOrder(w, key, status);
  const { req, receipt } = realReceiptFor(w, order);
  const op = w.h.app.services.ops.get(w.buyer.accountId, order.id);
  const nativeLane = nativeWalletLaneKey({ network: op.terms.network, chainIdentity: op.terms.domain.chainIdentity }, w.buyer.wallet);
  return { ...order, req, receipt, op, nativeLane };
}

const cancelToolRaw = (w, order) => w.buyer.user.call('cancel_wallet_handoff', { operationId: order.id });
const statusToolRaw = (w, order) => w.buyer.user.call('get_purchase_status', { operationId: order.id });

function assertHeldWarning(viewBody, statusOut, label) {
  assert.equal(viewBody.canDecline, undefined, `${label}: page must not offer decline`);
  assert.doesNotMatch(viewBody.evidence.next, /the price was not paid|nothing was paid|You can end this purchase/i, `${label}: page must not claim unpaid cancelable`);
  assert.equal(statusOut.ok, true, `${label}: status call succeeds`);
  assert.match(statusOut.text, /A payment may still be open\. Do not pay again\./, `${label}: chat keeps open-payment warning`);
  assert.doesNotMatch(statusOut.text, /the price was not paid|nothing was paid|You can end this purchase/i, `${label}: chat must not claim unpaid cancelable`);
}

function assertCancelableAgreement(viewBody, statusOut, label) {
  assert.equal(viewBody.canDecline, true, `${label}: page offers decline`);
  assert.match(viewBody.evidence.next, /order was recorded/i, `${label}: page mentions recorded order`);
  assert.match(viewBody.evidence.next, /the price was not paid/i, `${label}: page mentions price not paid`);
  assert.equal(statusOut.ok, true, `${label}: status call succeeds`);
  assert.match(statusOut.text, /order was recorded/i, `${label}: chat mentions recorded order`);
  assert.match(statusOut.text, /the price was not paid/i, `${label}: chat mentions price not paid`);
  assert.match(statusOut.text, /end this purchase/i, `${label}: chat says purchase can be ended`);
}

function onlyEntriesFor(entries, order) {
  const ebPrefix = `eb/${encodeURIComponent(order.nativeLane)}/`;
  const createHash = order.receipt.transactionRef.value;
  return entries.filter(([k, v]) => {
    const serialized = JSON.stringify([k, v]);
    return serialized.includes(createHash) || serialized.includes(order.req.logicalAddress)
      || (k.startsWith(ebPrefix) && v.artifactHash && entries.some(([k2, v2]) => k2 === `${ebPrefix}${v.artifactHash}/p1/signed` && Buffer.from(v2.bytes, 'base64').toString('utf8').includes(createHash)));
  });
}

function sampleNativeTx(w, order, nonce, to = order.op.terms.seller.payee) {
  return {
    hash: HASH_B,
    content: { type: 'native', from: w.buyer.wallet, to, amount: order.op.terms.price.amountOs, nonce },
  };
}

test('page view and chat status agree on every saved record kind and only read', async (t) => {
  const dbCases = [
    ['nativePaymentLaneIssued', ({ w, db, ops, order }) => {
      const { state } = ops.get(w.buyer.accountId, order.id);
      state.protocol.nativePaymentLaneIssued = true;
      db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), order.id);
    }, /saved records do not prove/i],
    ['broadcast_reported event', ({ ops, order }) => ops.record(order.id, 'broadcast_reported', { txHash: HASH_B }), /saved records do not prove/i],
    ['protocol_native_wallet_guard_issued event', ({ ops, order }) => ops.record(order.id, 'protocol_native_wallet_guard_issued', {}), /saved records do not prove/i],
    ['unfinalized anchorReceipt', ({ w, db, ops, order }) => {
      const { state } = ops.get(w.buyer.accountId, order.id);
      state.protocol.agreement.anchorReceipt.state = 'pending';
      db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), order.id);
    }, /saved records do not prove/i],
    ['missing delivery row', ({ db, order }) => {
      db.exec('DROP TRIGGER IF EXISTS agreement_create_deliveries_no_delete');
      db.prepare('DELETE FROM agreement_create_deliveries WHERE operation_id = ?').run(order.id);
    }, /saved records do not prove/i],
    ['mismatched delivery terms_hash', ({ db, order }) => {
      db.prepare('UPDATE agreement_create_deliveries SET terms_hash = ? WHERE operation_id = ?').run(HASH_C, order.id);
    }, /saved records do not prove/i],
    ['recovery state not recovered', ({ db, order }) => {
      db.prepare("UPDATE purchase_session_recovery SET state = 'active', revision = revision + 1 WHERE operation_id = ?").run(order.id);
    }, /recovery row is active/i],
  ];

  await t.test('clean recorded order matches on page and chat', async (sub) => {
    const cw = await startToDeliveryWorld(sub, { settings: MANY });
    const cleanOrder = await recordedOrder(cw, 'p21-clean');
    await cw.restartApp();
    const rowsBefore = databaseRows(cw.h.app.db);
    const journalBefore = await cw.h.app.services.clientJournal.entries();
    const view = await cw.route(cleanOrder, 'view');
    const chat = await statusToolRaw(cw, cleanOrder);
    assert.equal(view.status, 200);
    assertCancelableAgreement(view.body, chat, 'clean');
    assert.equal(databaseRows(cw.h.app.db), rowsBefore);
    assert.deepEqual(await cw.h.app.services.clientJournal.entries(), journalBefore);
  });

  // Each DB refusal case runs on its own wallet, proves the unchanged order passes first, then checks the refusal reason.
  for (const [index, [name, mutate, reason]] of dbCases.entries()) await t.test(name, async (sub) => {
    const dw = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(dw, `p21-db-${index}`);
    await dw.restartApp();
    const cleanView = await dw.route(order, 'view');
    const cleanChat = await statusToolRaw(dw, order);
    assertCancelableAgreement(cleanView.body, cleanChat, `${name} clean`);

    mutate({ w: dw, db: dw.h.app.db, ops: dw.h.app.services.ops, order });
    const rowsBefore = databaseRows(dw.h.app.db);
    const journalBefore = await dw.h.app.services.clientJournal.entries();
    const view = await dw.route(order, 'view');
    const chat = await statusToolRaw(dw, order);
    assert.equal(view.status, 200);
    assertHeldWarning(view.body, chat, name);
    assert.equal(databaseRows(dw.h.app.db), rowsBefore);
    assert.deepEqual(await dw.h.app.services.clientJournal.entries(), journalBefore);
    const refused = await cancelToolRaw(dw, order);
    assert.equal(refused.ok, false, `${name}: cancel must refuse`);
    assert.equal(refused.value.error, 'recovery_held');
    assert.match(refused.value.message ?? refused.text, reason, `${name}: exact refusal reason`);
  });

  const journalCases = [
    ['signed transfer in wallet journal', (jw, order) => {
      const nonce = Number(order.receipt.nonce) + 1;
      const bytes = Buffer.from(JSON.stringify(sampleNativeTx(jw, order, nonce))).toString('base64');
      const artifactHash = sha256Hex(Buffer.from(bytes, 'base64'));
      const key = `eb/${encodeURIComponent(order.nativeLane)}/${artifactHash}/p1/signed`;
      return [key, { lane: order.nativeLane, artifactHash, passId: 'p1', state: 'signed', kind: 'native', operationId: 'other-pay', bytes }];
    }],
    ['claim in wallet journal', (jw, order) => {
      const key = `devnet/transfer-claims/${JSON.stringify([order.op.terms.network, order.op.terms.domain.chainIdentity, jw.buyer.wallet])}`;
      return [key, { transferClaims: CLAIMS_VERSION, claims: [{ nonce: Number(order.receipt.nonce) + 1, to: order.op.terms.seller.payee, amountOs: order.op.terms.price.amountOs, leaseId: 'l1' }] }];
    }],
    ['corrupt record in wallet journal', () => [`devnet/native-transfer/${HASH_B}`, { stage: 'observed' }]],
  ];

  for (const [name, build] of journalCases) await t.test(name, async (sub) => {
    const jw = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(jw, `p21-j-${name.split(' ')[0]}`);
    const [key, value] = build(jw, order);
    await jw.h.app.services.clientJournal.put(key, value);
    await jw.restartApp();
    const rowsBefore = databaseRows(jw.h.app.db);
    const view = await jw.route(order, 'view');
    const chat = await statusToolRaw(jw, order);
    assert.equal(view.status, 200);
    assertHeldWarning(view.body, chat, name);
    assert.equal(databaseRows(jw.h.app.db), rowsBefore);
  });

  await t.test('unbound journal refuses on both canCancelRecorded checks', async (sub) => {
    const uw = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(uw, 'p21-unbound');
    await uw.restartApp();
    const { db, services: { ops, accounts, coordinates, switchOn: { currentBindingDigest, delivery, signedLane } } } = uw.h.app;
    const held = new Map([[order.id, 'recovery_readback_only']]);
    const cancel = createRestartCancel({
      db, ops, accounts, held, starts: null, journalOf: () => null, currentBindingDigest, stopped: () => false, now: Date.now,
      coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane,
    });
    assert.equal(await cancel.canCancelRecorded({ accountId: uw.buyer.accountId, operationId: order.id, wallet: uw.buyer.wallet }), false);
  });
});

test('wallet journal nonces must be real whole numbers zero or more', async (t) => {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const order = await recordedOrder(w, 'p22-nonces');
  await w.restartApp();
  const { db, services: { ops, accounts, clientJournal, coordinates, switchOn: { currentBindingDigest, delivery, signedLane } } } = w.h.app;
  const cleanEntries = onlyEntriesFor(await clientJournal.entries(), order);
  const ebPrefix = `eb/${encodeURIComponent(order.nativeLane)}/`;
  const otherPayee = '0x' + '8'.repeat(64);
  const runWith = async (entries) => {
    const held = new Map([[order.id, 'recovery_readback_only']]);
    const cancel = createRestartCancel({
      db, ops, accounts, held, starts: null, currentBindingDigest, stopped: () => false, now: Date.now,
      journalOf: () => ({ entries: async () => entries, withWalletLock: (_k, fn) => fn() }),
      coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane,
    });
    return cancel({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet });
  };

  for (const [label, value] of [['null', null], ['empty text', ''], ['false', false], ['empty list', []], ['string 0', '0'], ['negative integer', -1]]) {
    await t.test(`eb native signed nonce ${label} is unreadable`, async () => {
      const tx = sampleNativeTx(w, order, value, otherPayee);
      const bytes = Buffer.from(JSON.stringify(tx)).toString('base64');
      const artifactHash = sha256Hex(Buffer.from(bytes, 'base64'));
      const entries = [...cleanEntries, [`${ebPrefix}${artifactHash}/p1/signed`, { lane: order.nativeLane, artifactHash, passId: 'p1', state: 'signed', kind: 'native', operationId: 'old-op', bytes }]];
      await assert.rejects(runWith(entries), { code: 'recovery_held', message: /unreadable/ });
      assert.equal(w.status(order), 'awaiting_approval');
    });

    await t.test(`devnet native transfer nonce ${label} is unreadable`, async () => {
      const tx = sampleNativeTx(w, order, value, otherPayee);
      const entries = [...cleanEntries, [`devnet/native-transfer/${HASH_B}`, { stage: 'observed', signedTransaction: tx }]];
      await assert.rejects(runWith(entries), { code: 'recovery_held', message: /unreadable/ });
      assert.equal(w.status(order), 'awaiting_approval');
    });
  }

  for (const [label, value] of [['string 0', '0'], ['negative integer', -1]]) {
    await t.test(`transfer-claims nonce ${label} is unreadable`, async () => {
      const key = `devnet/transfer-claims/${JSON.stringify([order.op.terms.network, order.op.terms.domain.chainIdentity, w.buyer.wallet])}`;
      const entries = [...cleanEntries, [key, { transferClaims: CLAIMS_VERSION, claims: [{ nonce: value, to: otherPayee, amountOs: '1' }] }]];
      await assert.rejects(runWith(entries), { code: 'recovery_held', message: /unreadable/ });
    });

    await t.test(`cancelled-payments nonce ${label} is unreadable`, async () => {
      const key = `devnet/cancelled-payments/${JSON.stringify([order.op.terms.network, order.op.terms.domain.chainIdentity, w.buyer.wallet])}`;
      const entries = [...cleanEntries, [key, { cancelledPayments: CANCELLED_VERSION, transfers: [{ nonce: value }] }]];
      await assert.rejects(runWith(entries), { code: 'recovery_held', message: /unreadable/ });
    });
  }

  await t.test('numeric nonce 0 for an older unrelated transfer stays accepted', async () => {
    const tx = sampleNativeTx(w, order, 0, otherPayee);
    const bytes = Buffer.from(JSON.stringify(tx)).toString('base64');
    const artifactHash = sha256Hex(Buffer.from(bytes, 'base64'));
    const entries = [
      ...cleanEntries,
      [`${ebPrefix}${artifactHash}/p1/signed`, { lane: order.nativeLane, artifactHash, passId: 'p1', state: 'signed', kind: 'native', operationId: 'old-op', bytes }],
      [`devnet/native-transfer/${HASH_B}`, { stage: 'observed', signedTransaction: tx }],
    ];
    const done = await runWith(entries);
    assert.equal(done.cancelled, true);
    assert.equal(w.status(order), 'cancelled');
  });
});

test('journal requires exactly one complete eb CREATE record set', async (t) => {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const order = await recordedOrder(w, 'p23-eb-sets');
  await w.restartApp();
  const { db, services: { ops, accounts, clientJournal, coordinates, switchOn: { currentBindingDigest, delivery, signedLane } } } = w.h.app;
  const cleanEntries = onlyEntriesFor(await clientJournal.entries(), order);
  const ebPrefix = `eb/${encodeURIComponent(order.nativeLane)}/`;
  const runWith = async (entries) => {
    const held = new Map([[order.id, 'recovery_readback_only']]);
    const cancel = createRestartCancel({
      db, ops, accounts, held, starts: null, currentBindingDigest, stopped: () => false, now: Date.now,
      journalOf: () => ({ entries: async () => entries, withWalletLock: (_k, fn) => fn() }),
      coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane,
    });
    return cancel({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet });
  };

  await t.test('zero eb CREATE rows refuse', async () => {
    const withoutEb = cleanEntries.filter(([k]) => !k.startsWith(ebPrefix));
    assert.ok(withoutEb.length > 0, 'devnet records remain');
    await assert.rejects(runWith(withoutEb), { code: 'recovery_held' });
    assert.equal(w.status(order), 'awaiting_approval');
  });

  await t.test('second complete eb CREATE artifactHash set refuses', async () => {
    const ownEb = cleanEntries.filter(([k]) => k.startsWith(ebPrefix));
    const signedEntry = ownEb.find(([, v]) => v.kind === 'create' && v.state === 'signed');
    assert.ok(signedEntry, 'signed eb entry exists');
    const [signedKey, signedVal] = signedEntry;
    const altBytes = Buffer.from(`${Buffer.from(signedVal.bytes, 'base64').toString('utf8')} `, 'utf8');
    const altHash = sha256Hex(altBytes);
    assert.notEqual(altHash, signedVal.artifactHash);
    const oldHash = signedVal.artifactHash;
    const extraSet = ownEb
      .filter(([, v]) => v.artifactHash === oldHash)
      .map(([k, v]) => [
        k.replace(`${ebPrefix}${oldHash}/`, `${ebPrefix}${altHash}/`),
        { ...v, artifactHash: altHash, ...(k === signedKey ? { bytes: altBytes.toString('base64') } : {}) },
      ]);
    await assert.rejects(runWith([...cleanEntries, ...extraSet]), { code: 'recovery_held' });
    assert.equal(w.status(order), 'awaiting_approval');
  });

  await t.test('single complete eb CREATE set succeeds', async () => {
    const done = await runWith(cleanEntries);
    assert.equal(done.cancelled, true);
    assert.equal(w.status(order), 'cancelled');
  });
});

function updateRecoveryColumn(db, operationId, column, value) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'purchase_session_recovery_fixed'").get();
  db.exec('DROP TRIGGER IF EXISTS purchase_session_recovery_fixed');
  try {
    db.prepare(`UPDATE purchase_session_recovery SET ${column} = ? WHERE operation_id = ?`).run(value, operationId);
  } finally {
    db.exec(sql);
  }
}

test('repeated cancel matches the first on page and chat, also under another hold cause, and writes no row', async (t) => {
  await t.test('page decline repeated and under recovery_binding_changed', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const pageOrder = await recordedOrder(w, 'p24-page');
    await w.restartApp();

    const declined1 = await w.route(pageOrder, 'decline', { page: 'agreement' });
    assert.equal(declined1.status, 200, JSON.stringify(declined1.body));
    assert.equal(declined1.body.status, 'cancelled');
    assert.equal(declined1.body.ended?.state, 'ended');
    const rowsAfterPage = databaseRows(w.h.app.db);

    const declined2 = await w.route(pageOrder, 'decline', { page: 'agreement' });
    assert.equal(declined2.status, 200, JSON.stringify(declined2.body));
    assert.equal(declined2.body.status, 'cancelled');
    assert.deepEqual(declined2.body.ended, declined1.body.ended);
    assert.equal(databaseRows(w.h.app.db), rowsAfterPage);

    updateRecoveryColumn(w.h.app.db, pageOrder.id, 'startup_binding_digest', 'other-digest');
    await w.restartApp();
    const rowsAfterRestart = databaseRows(w.h.app.db);
    const held = () => w.h.app.services.shownPurchase({ accountId: w.buyer.accountId, operationId: pageOrder.id, status: 'cancelled' }).held;
    assert.equal(held(), true);

    const declinedHeld = await w.route(pageOrder, 'decline', { page: 'agreement' });
    assert.equal(declinedHeld.status, 200, JSON.stringify(declinedHeld.body));
    assert.equal(declinedHeld.body.status, 'cancelled');
    assert.deepEqual(declinedHeld.body.ended, declined1.body.ended);
    assert.equal(held(), false);
    assert.equal(databaseRows(w.h.app.db), rowsAfterRestart);
  });

  for (const reason of ['binding_generation', 'wallet', 'account_id', 'stop']) await t.test('a repeated page decline keeps the hold on ' + reason, async sub => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, 'repeated-page');
    await w.restartApp();
    const first = await w.route(order, 'decline', { page: 'agreement' });
    assert.equal(first.body.status, 'cancelled');
    updateRecoveryColumn(w.h.app.db, order.id, 'startup_binding_digest', 'other-digest');
    await w.restartApp();
    const { db, services } = w.h.app;
    const input = { accountId: w.buyer.accountId, operationId: order.id };
    const held = () => services.shownPurchase({ ...input, status: 'cancelled' }).held;
    assert.equal(held(), true);
    if (reason === 'stop') {
      const { writeFileSync } = await import('node:fs');
      const { join } = await import('node:path');
      writeFileSync(join(w.h.config.dataDir, 'KILL'), 'stop');
    } else updateRecoveryColumn(db, order.id, reason, 'other');
    const before = databaseRows(db);
    await assert.rejects(services.switchOn.endPurchase({ ...input, why: 'agreement' }), { code: reason === 'stop' ? 'writes_stopped' : 'recovery_held' });
    assert.equal(held(), true);
    assert.equal(databaseRows(db), before);
  });

  await t.test('chat cancel repeated under recovery_binding_changed and recovery_generation_changed', async (sub) => {
    for (const [label, col, val] of [
      ['recovery_binding_changed', 'startup_binding_digest', 'other-digest'],
      ['recovery_generation_changed', 'binding_generation', 'other-generation'],
    ]) {
      const w = await startToDeliveryWorld(sub, { settings: MANY });
      const order = await recordedOrder(w, `p25-${label}`);
      await w.restartApp();
      assert.equal((await cancelToolRaw(w, order)).ok, true);
      updateRecoveryColumn(w.h.app.db, order.id, col, val);
      await w.restartApp();
      const rowsAfterRestart = databaseRows(w.h.app.db);
      const again = await cancelToolRaw(w, order);
      assert.equal(again.ok, true, `${label}: ${JSON.stringify(again)}`);
      assert.equal(again.value.cancelled, true);
      assert.equal(again.value.status, 'cancelled');
      assert.equal(again.text, `Already cancelled: ${order.id}.`);
      assert.equal(databaseRows(w.h.app.db), rowsAfterRestart);
    }
  });
});

test('handout mark refuses cancelled and withdrawn purchases under the same lock', async (t) => {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const withdrawnOrder = await recordedOrder(w, 'p36-withdrawn');
  const cancelledOrder = await recordedOrder(w, 'p36-cancelled');
  await w.restartApp();

  assert.equal((await cancelToolRaw(w, cancelledOrder)).ok, true);
  const marks = createHandoutMarks({ db: w.h.app.db, now: Date.now });
  const rowsAfterCancel = databaseRows(w.h.app.db);
  assert.equal(marks.mark(cancelledOrder.id), null);
  assert.equal(databaseRows(w.h.app.db), rowsAfterCancel);

  w.h.app.db.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ?').run(new Date().toISOString(), withdrawnOrder.id);
  const rowsAfterWithdraw = databaseRows(w.h.app.db);
  assert.equal(marks.mark(withdrawnOrder.id), null);
  assert.equal(databaseRows(w.h.app.db), rowsAfterWithdraw);
});

test('paymentProof does not query operations or prepare a grant when actionPurchase returns null', async (t) => {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const { db, services: { accounts, ops, clientJournal, switchOn } } = w.h.app;
  const relay = await switchOn.createTp1Relay({ journal: clientJournal });
  const queries = [];
  const wrappedDb = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      if (sql.includes('withdrawn_at')) {
        return {
          get: (...args) => { queries.push([sql, args]); return stmt.get(...args); },
          run: (...args) => stmt.run(...args),
          all: (...args) => stmt.all(...args),
        };
      }
      return stmt;
    },
    exec: (sql) => db.exec(sql),
  };
  let prepared = 0;
  const purchases = {
    portalOperation() { throw new OperationError('not_configured', 'off'); },
    approve: async () => { throw new OperationError('not_configured', 'off'); },
    prepareHandoff: async () => { throw new OperationError('not_configured', 'off'); },
  };
  const router = createPortalRouter({
    config: { publicOrigin: 'https://example.test', sdkPurchases: 'on' },
    db: wrappedDb,
    accounts,
    operations: ops,
    purchases,
    relayAccess: switchOn.relayAccess,
    requestAccount: async () => w.buyer.accountId,
    nativeTransportFor: async () => relay.nativeTransport,
    signedAdmission: { preparePaymentGrant() { prepared += 1; return {}; } },
    signedTransport: relay.nativeTransport,
    now: Date.now,
  });
  const app = express();
  app.use(router);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const action of ['approve', 'handoff']) {
    const res = await fetch(`${origin}/portal/api/purchase/unauth-op/${action}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'bad' }),
    });
    assert.equal(res.status, 503, `${action}: defers to route refusal`);
  }
  assert.deepEqual(queries, []);
  assert.equal(prepared, 0);
});

test('cancelHeld refuses when a purchase changes into a recorded order after lane selection', async (t) => {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const order = await recordedOrder(w, 'p39-lock-race');
  await w.restartApp();
  const { db, services: { ops, accounts, clientJournal, coordinates, switchOn: { currentBindingDigest, delivery, signedLane } } } = w.h.app;
  const savedRow = db.prepare('SELECT status, state FROM operations WHERE id = ?').get(order.id);
  const cleanEntries = onlyEntriesFor(await clientJournal.entries(), order);

  // Move row back to agreement_pending before lock selection; flip it to awaiting_approval + seller-committed during entries read.
  db.prepare("UPDATE operations SET status = 'agreement_pending', state = ? WHERE id = ?")
    .run(JSON.stringify({ protocol: { stage: 'identity', attempts: [] } }), order.id);

  const locks = [];
  const held = new Map([[order.id, 'recovery_readback_only']]);
  const cancel = createRestartCancel({
    db, ops, accounts, held, starts: null, currentBindingDigest, stopped: () => false, now: Date.now,
    journalOf: () => ({
      entries: async () => {
        transaction(db, () => {
          db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?').run(savedRow.status, savedRow.state, order.id);
        });
        return cleanEntries;
      },
      withWalletLock: (key, fn) => { locks.push(key); return fn(); },
    }),
    coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane,
  });

  await assert.rejects(
    cancel({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet }),
    { code: 'recovery_held', message: /changed while cancelling/ },
  );
  assert.deepEqual(locks, [`plugin/agreement/${order.id}`]);
  assert.equal(w.status(order), 'awaiting_approval');
  assert.equal(held.has(order.id), true);
});

test('the page uses the latest relay capability after the recorded order check', async t => {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const order = await recordedOrder(w, 'view-handout');
  await w.restartApp();
  const { db, services: { switchOn: { endPurchase, relayAccess } } } = w.h.app;
  const check = endPurchase.canCancelRecorded;
  let mark, capability, allowedWithMark;
  t.mock.method(endPurchase, 'canCancelRecorded', async purchase => {
    const allowed = await check(purchase);
    if (allowed) {
      mark = createHandoutMarks({ db, now: Date.now }).mark(order.id);
      allowedWithMark = await check(purchase);
      capability = relayAccess.mint({ operationId: order.id, phases: ['bind'] });
    }
    return allowed;
  });
  const view = await w.route(order, 'view');
  assert.equal(view.status, 200, JSON.stringify(view.body));
  assert.equal(endPurchase.canCancelRecorded.mock.callCount(), 1);
  assert.ok(mark);
  assert.equal(allowedWithMark, true);
  assert.ok(capability?.capabilityHash);
  assert.equal(view.body.canDecline, undefined);
  assert.equal(view.body.canCancelRecorded, undefined);
  assert.doesNotMatch(view.body.evidence.next ?? '', /the price was not paid/i);
});

test('the recorded order view follows the saved purchase and wallet link across the journal read', async t => {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const order = await recordedOrder(w, 'view-changes');
  const { accountId, user: { wallet } } = w.buyer, { id, op: { termsHash } } = order;
  const binding = { operation: id, 'terms-hash': termsHash }, purpose = PURPOSES.APPROVE_PURCHASE;
  const { challengeId, message } = w.h.app.services.challenges.issue({ purpose, address: wallet.address, accountId, binding });
  const signature = wallet.signHex(message);
  await w.restartApp();
  const { db, services: { challenges, ops, switchOn: { endPurchase } } } = w.h.app;
  const check = endPurchase.canCancelRecorded;
  let change;
  t.mock.method(endPurchase, 'canCancelRecorded', async purchase => {
    const allowed = await check(purchase);
    if (allowed) await change();
    return allowed;
  });
  const view = async during => {
    change = during;
    const before = endPurchase.canCancelRecorded.mock.callCount();
    const response = await w.route(order, 'view');
    assert.equal(response.status, 200);
    assert.equal(endPurchase.canCancelRecorded.mock.callCount(), before + 1);
    return response.body;
  };
  assert.equal((await view(() => {})).canDecline, true);
  const moved = await view(() => transaction(db, () => {
    const { address } = challenges.verifyAndConsume({ challengeId, purpose, expectedBinding: { ...binding, address: wallet.address, account: accountId }, signature, consumedBy: id });
    db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?)').run(newId('apv'), id, challengeId, address, termsHash, signature, new Date().toISOString());
    ops.transition(id, 'awaiting_approval', 'approved', { data: { signer: address, challengeId } });
  }));
  const linked = await view(() => w.relinkBuyer());
  assert.deepEqual([moved.status, moved.canDecline], ['approved', undefined]);
  assert.deepEqual([linked.status, linked.linkChanged, linked.canDecline], ['approved', true, undefined]);
  for (const body of [moved, linked]) assert.doesNotMatch(body.evidence.next ?? '', /the price was not paid/i);
});
