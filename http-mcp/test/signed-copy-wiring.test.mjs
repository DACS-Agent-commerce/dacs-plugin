// Wiring of the confirmed payment copy reader into the session's chain reader and the
// readback after a restart. Every node here is scripted; nothing signs, sends or asks a wallet.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { transaction } = await import('../src/store/database.mjs');
const { saveConfirmedPaymentCopy, CONFIRMED_PAYMENT_COPY_EVENT } = await import('../src/wallet/confirmed-payment-copy.mjs');
const { RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { createRestartCheck } = await import('../src/sdk/restart-readback.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { paidPurchase, paymentNode, includedAnswers, signedPayment, until } = await import('./helpers/paid-readback-world.mjs');
const { SELLER, admittedSessionWorld } = await import('./helpers/admitted-session.mjs');

const digest = (value) => sha256Hex(canonicalize(value));
const asConfirmed = (signed) => ({ content: signed.content, signature: signed.signature, hash: signed.hash, status: '', blockNumber: null });

function seedConfirmedCopy(p, { tx = asConfirmed(p.signed), wallet = p.wallet, accountId = p.accountId, operationId = p.operationId, saveCopy = true } = {}) {
  const { db, services: { switchOn: { relayAccess } } } = p.w.h.app;
  const now = () => Date.now();
  const confirmedHash = tx.hash, canonicalHash = digest(tx);
  return transaction(db, () => {
    const relay = relayAccess.mint({ operationId, phases: RELAY_PHASES });
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`)
      .run(relay.capabilityHash, operationId, accountId, wallet, confirmedHash, now(), now() + 60_000, confirmedHash, canonicalHash);
    if (saveCopy) {
      saveConfirmedPaymentCopy({ db, operationId, capabilityHash: relay.capabilityHash, wallet, hash: confirmedHash, canonicalHash, transaction: tx, now });
    }
    return { relay, tx, confirmedHash, canonicalHash };
  });
}

function assertNoCopy(text, signed, label) {
  const body = typeof text === 'string' ? text : JSON.stringify(text);
  assert.ok(!body.includes(signed.signature.data), `${label}: signature absent`);
  assert.ok(!body.includes(JSON.stringify(signed.content)), `${label}: signed content absent`);
}

test('a payment confirmed without broadcast settles once after a restart from the saved copy, without leaking the copy', async (t) => {
  for (const reported of [true, false]) {
    await t.test(reported ? 'reported hash' : 'unreported hash', async (t) => {
      const p = await paidPurchase(t, { reported, retained: false });
      const { tx } = seedConfirmedCopy(p);
      assert.equal(await p.restart(), 'verified');
      const state = await p.state();
      assert.deepEqual({ status: state.status, hash: state.hash, verified: state.verified, blocked: state.blocked },
        { status: 'settled_verified', hash: tx.hash, verified: true, blocked: false });
      await until(() => p.deliveries.length > 0);
      assert.equal(p.deliveries.length, 1);
      assert.deepEqual(p.node.sent, []);
      assert.deepEqual(p.w.captured.walletRequests, []);
      const asked = p.node.asked.length;
      assert.equal(await p.restart(), 'verified');
      assert.deepEqual([p.deliveries.length, p.node.asked.length], [1, asked], 'second restart reads nothing again');
      assertNoCopy(p.w.h.logs.join('\n'), p.signed, 'logs');
      assertNoCopy(await p.services().purchases.status(p.accountId, p.operationId), p.signed, 'status');
      assertNoCopy(p.services().ops.history(p.operationId), p.signed, 'history');
    });
  }
});

test('a restart without a copy, with a damaged copy, with a second copy, or with another wallet copy stays held without asking the node', async (t) => {
  await t.test('no copy', async (t) => {
    const p = await paidPurchase(t, { reported: false, retained: false });
    assert.equal(await p.restart(), 'no_signed_copy');
    assert.deepEqual(p.node.asked, []);
    assert.equal((await p.state()).blocked, true);
  });

  await t.test('damaged copy', async (t) => {
    const p = await paidPurchase(t, { reported: false, retained: false });
    seedConfirmedCopy(p);
    const db = p.w.h.app.db;
    const row = db.prepare('SELECT seq, data FROM operation_events WHERE operation_id = ? AND type = ?').get(p.operationId, CONFIRMED_PAYMENT_COPY_EVENT);
    const damaged = JSON.parse(row.data);
    damaged.transaction.signature.data = '00'.repeat(64);
    db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND seq = ?').run(JSON.stringify(damaged), p.operationId, row.seq);
    assert.equal(await p.restart(), 'no_signed_copy');
    assert.deepEqual(p.node.asked, []);
    assert.equal((await p.state()).blocked, true);
  });

  await t.test('second copy', async (t) => {
    const p = await paidPurchase(t, { reported: false, retained: false });
    seedConfirmedCopy(p);
    const db = p.w.h.app.db;
    const row = db.prepare('SELECT seq, at, data FROM operation_events WHERE operation_id = ? AND type = ?').get(p.operationId, CONFIRMED_PAYMENT_COPY_EVENT);
    db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?)')
      .run(p.operationId, row.seq + 1, row.at, CONFIRMED_PAYMENT_COPY_EVENT, row.data);
    assert.equal(await p.restart(), 'no_signed_copy');
    assert.deepEqual(p.node.asked, []);
    assert.equal((await p.state()).blocked, true);
  });

  await t.test('another wallet copy', async (t) => {
    const p = await paidPurchase(t, { reported: true, retained: false });
    const other = createEphemeralWallet();
    const otherSigned = signedPayment({ wallet: other, payee: SELLER.address, amountOs: p.signed.content.amount, nonce: p.signed.content.nonce });
    seedConfirmedCopy(p, { tx: asConfirmed(otherSigned), wallet: other.address });
    assert.equal(await p.restart(), 'no_signed_copy');
    assert.deepEqual(p.node.asked, []);
    assert.equal((await p.state()).blocked, true);
  });
});

test('a restart with a saved copy stays held when the node answers wrong, late, or not at all', async (t) => {
  const other = createEphemeralWallet().address;
  const cases = [
    ['wrong amount', (node) => { node.tx.content.amount = '1'; }, false],
    ['wrong payee', (node) => { node.tx.content.to = other; }, false],
    ['wrong block', (node) => { node.tx.blockNumber = 99; }, false],
    ['failed status', (node) => { node.tx.status = 'failed'; }, false],
    ['unreachable', (node) => { node.mode = 'unreachable'; }, true],
    ['throws on body', (node) => { node.during = (message) => { if (message === 'getTxByHash') throw new TypeError('node closed'); }; }, false],
  ];
  for (const [label, mutate, after] of cases) {
    await t.test(label, async (t) => {
      const p = await paidPurchase(t, { reported: false, retained: false });
      seedConfirmedCopy(p);
      if (!after) mutate(p.node);
      assert.notEqual(await p.restart(after ? () => mutate(p.node) : undefined), 'verified', label);
      const state = await p.state();
      assert.equal(state.status, 'payment_handoff', label);
      assert.equal(state.verified, false, label);
      assert.equal(state.blocked, true, label);
      assert.deepEqual(p.deliveries, [], label);
      assertNoCopy(p.w.h.logs.join('\n'), p.signed, label);
    });
  }

  await t.test('late answer aborted', async (t) => {
    const p = await paidPurchase(t, { reported: false, retained: false });
    seedConfirmedCopy(p);
    const { db, services } = p.w.h.app;
    const holds = new Map([[p.operationId, 'recovery_readback_only']]);
    const control = new AbortController();
    p.node.during = (message) => {
      if (message === 'getTxByHash') { control.abort(new Error('stopped late')); throw new Error('late'); }
    };
    const { check, due, close } = createRestartCheck({
      parts: services.switchOn.restartParts, db, ops: services.ops, coordinates: services.coordinates,
      journal: services.clientJournal, held: holds, deliver: async () => {}, now: Date.now,
    });
    const outcome = await check(due()[0], control.signal).catch((error) => error?.message ?? 'aborted');
    await close();
    assert.notEqual(outcome, 'verified');
    assert.equal((await p.state()).verified, false);
    assert.equal((await p.state()).blocked, true);
  });
});

test('the restart read keeps the journal copy first when it matches, without needing a saved copy', async (t) => {
  const p = await paidPurchase(t, { reported: false, retained: true });
  assert.equal(await p.restart(), 'verified');
  assert.equal((await p.state()).status, 'settled_verified');
  assert.deepEqual(p.node.sent, []);
});

test('a restart with another account copy stays held without asking the node', async (t) => {
  const p = await paidPurchase(t, { reported: false, retained: false });
  const { db } = p.w.h.app;
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('other-account', 'wallet', 'other-account', ?)").run(new Date(0).toISOString());
  seedConfirmedCopy(p, { accountId: 'other-account' });
  assert.equal(await p.restart(), 'no_signed_copy');
  assert.deepEqual(p.node.asked, []);
  assert.equal((await p.state()).blocked, true);
});

test('the session chain reader uses the saved copy bound to its wallet and rejects when the session ends during the read', async (t) => {
  const node = paymentNode();
  const w = await admittedSessionWorld(t, { node });
  const buyer = await w.linkBuyer();
  const { prepared } = await w.openSession(buyer);
  const { db, services: { coordinates, switchOn: { relayAccess } } } = w.h.app;
  const sessionChain = w.captured.protocols.at(-1).chain;
  const signed = signedPayment({ wallet: buyer.user.wallet, payee: SELLER.address, amountOs: prepared.terms.price.amountOs });
  const tx = asConfirmed(signed);
  coordinates.save({ operationId: prepared.id, kind: 'dem-transfer', network: prepared.terms.network, from: buyer.wallet,
    nonceFence: signed.content.nonce - 1, expectedNonce: signed.content.nonce, target: SELLER.address, amountOs: signed.content.amount,
    payload: { content: signed.content } });
  Object.assign(node, includedAnswers(signed));

  // Without sourceDisposition and without a saved copy, answers unavailable.
  assert.deepEqual(await sessionChain.observePurchaseTransfer(tx.hash), { status: 'unavailable', reason: 'no signed copy to compare with' });

  // With a saved copy for this wallet, verifies through the real source reader and sets sourceDisposition: 'included'.
  transaction(db, () => {
    const relay = relayAccess.mint({ operationId: prepared.id, phases: RELAY_PHASES });
    const now = () => Date.now();
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`)
      .run(relay.capabilityHash, prepared.id, buyer.accountId, buyer.wallet, tx.hash, now(), now() + 60_000, tx.hash, digest(tx));
    saveConfirmedPaymentCopy({ db, operationId: prepared.id, capabilityHash: relay.capabilityHash, wallet: buyer.wallet, hash: tx.hash, canonicalHash: digest(tx), transaction: tx, now });
  });
  assert.equal((await sessionChain.observePurchaseTransfer(tx.hash)).sourceDisposition, 'included');

  // Another wallet's confirmed payment copy is never returned for this session.
  const other = createEphemeralWallet();
  const otherSigned = signedPayment({ wallet: other, payee: SELLER.address, amountOs: prepared.terms.price.amountOs, nonce: signed.content.nonce + 1 });
  const otherTx = asConfirmed(otherSigned);
  const otherOpId = 'other-op';
  const baseOp = db.prepare('SELECT * FROM operations WHERE id = ?').get(prepared.id);
  const baseCoords = db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(prepared.id);
  transaction(db, () => {
    const now = () => Date.now();
    const otherTerms = { ...JSON.parse(baseOp.terms), buyer: { ...JSON.parse(baseOp.terms).buyer, wallet: other.address } };
    const insertRow = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
    insertRow('operations', { ...baseOp, id: otherOpId, idempotency_key: otherOpId, job_id: null, handoff_token_hash: sha256Hex(otherOpId), terms: JSON.stringify(otherTerms) });
    insertRow('write_coordinates', { ...baseCoords, operation_id: otherOpId, from_address: other.address, nonce_fence: otherSigned.content.nonce - 1, expected_nonce: otherSigned.content.nonce });
    const relay = relayAccess.mint({ operationId: otherOpId, phases: RELAY_PHASES });
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`)
      .run(relay.capabilityHash, otherOpId, buyer.accountId, other.address, otherTx.hash, now(), now() + 60_000, otherTx.hash, digest(otherTx));
    saveConfirmedPaymentCopy({ db, operationId: otherOpId, capabilityHash: relay.capabilityHash, wallet: other.address, hash: otherTx.hash, canonicalHash: digest(otherTx), transaction: otherTx, now });
  });
  Object.assign(node, includedAnswers(otherSigned));
  assert.deepEqual(await sessionChain.observePurchaseTransfer(otherTx.hash), { status: 'unavailable', reason: 'no signed copy to compare with' });

  // A session that ends during the second read throws not_found.
  Object.assign(node, includedAnswers(signed));
  let unlinked = false, bodyCalls = 0;
  node.during = (message) => {
    if (message === 'getTxByHash') {
      bodyCalls += 1;
      // The first getTxByHash is inside observeTransfer; the second is the chain reader's copy verification read.
      if (bodyCalls >= 2) { unlinked = true; db.prepare('DELETE FROM wallets WHERE address = ?').run(buyer.wallet); }
    }
  };
  await assert.rejects(() => sessionChain.observePurchaseTransfer(tx.hash), { code: 'not_found' });
  assert.equal(unlinked, true);
});
