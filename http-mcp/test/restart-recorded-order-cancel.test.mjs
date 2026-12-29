// Ending a purchase after a restart when its Agreement order record is on the chain and read back, the seller has committed,
// and no payment was handed out: chat and page flows, exact DB and wallet journal proofs, races against handout, late actions,
// repeated and concurrent cancels, stop/pause/binding/link/account/wallet refusals, and page rendering.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';

const { sha256Hex } = await import('../src/util/ids.mjs');
const { openDatabase, transaction } = await import('../src/store/database.mjs');
const { createRestartCancel, RECORDED_ORDER_CANCEL_REASON } = await import('../src/sdk/restart-readback.mjs');
const { unissuedPurchase } = await import('../src/sdk/unissued-purchase.mjs');
const { PURPOSES } = await import('../src/wallet/challenges.mjs');
const { createHandoutMarks } = await import('../src/wallet/payment-handout-mark.mjs');
const { RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { Node, fakeDocument, flush } = await import('./helpers/portal-auto-dom.mjs');
const { committedOrder, outside } = await import('./helpers/relinked-purchase-world.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');

const MANY = { purchaseLimits: { maxUnpaidPerAccount: 999, maxUnpaidPerWallet: 999, maxStartsPerHour: 999 } };
const ONE = { purchaseLimits: { maxUnpaidPerAccount: 1, maxUnpaidPerWallet: 1, maxStartsPerHour: 999 } };
const HASH_B = 'b'.repeat(64);
const NOTHING_SIGNED = /nothing was signed|no transaction was signed/i;

// Matches the real client receipt: start-to-delivery-world leaves logicalAddress as the placeholder 'agreement'.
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

// Records a real consumed purchase-approval challenge and approvals row for an approved order.
function recordApproval(w, order) {
  const { db, services: { challenges, ops } } = w.h.app;
  const { accountId, user: { wallet } } = w.buyer;
  const op = ops.get(accountId, order.id);
  const binding = { operation: order.id, 'terms-hash': op.termsHash };
  const issued = challenges.issue({ purpose: PURPOSES.APPROVE_PURCHASE, address: wallet.address, accountId, binding });
  const signature = wallet.signHex(issued.message);
  challenges.verifyAndConsume({ challengeId: issued.challengeId, purpose: PURPOSES.APPROVE_PURCHASE, expectedBinding: binding, signature, consumedBy: order.id });
  db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?)').run(`approval-${order.id}`, order.id, issued.challengeId, wallet.address, op.termsHash, signature, new Date().toISOString());
}

async function recordedOrder(w, key, status) {
  const order = await committedOrder(w, key, status);
  const { req, receipt } = realReceiptFor(w, order);
  if (status === 'approved') recordApproval(w, order);
  const op = w.h.app.services.ops.get(w.buyer.accountId, order.id);
  const nativeLane = nativeWalletLaneKey({ network: op.terms.network, chainIdentity: op.terms.domain.chainIdentity }, w.buyer.wallet);
  return { ...order, req, receipt, op, nativeLane };
}

const cancelToolRaw = (w, order) => w.buyer.user.call('cancel_wallet_handoff', { operationId: order.id });
const statusToolRaw = (w, order) => w.buyer.user.call('get_purchase_status', { operationId: order.id });
const walletText = (flow) => flow.children.map((node) => node.textContent).join('\n');

// Opens the shipped portal.js against fake DOM nodes and returns the rendered flow and controls.
async function openPortal(t, viewBody, declineBody) {
  const document = fakeDocument(), window = new Node('window'), calls = [], answers = {};
  window.demos = { request: assert.fail };
  const globals = {
    Node, document, window, location: { pathname: `/portal/purchase/${viewBody.id}`, hash: '#t=tok' },
    history: { replaceState() {} }, sessionStorage: { setItem() {} }, localStorage: { getItem: () => null, removeItem: () => {} },
    async fetch(path, { body }) {
      if (path.endsWith('/profile')) return Response.json({ writes: 'off' });
      const action = path.split(`/${viewBody.id}/`)[1];
      calls.push([action, JSON.parse(body)]);
      return Response.json(action === 'decline' ? declineBody : answers[action] ?? viewBody);
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => { if (before) Object.defineProperty(globalThis, key, before); else Reflect.deleteProperty(globalThis, key); });
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  await import(`../public/portal/portal.js?held=${encodeURIComponent(t.name)}`);
  await flush();
  const flow = document.getElementById('flow');
  return { flow, calls, answers, button: (id) => flow.querySelector(`[id="${id}"]`) };
}

// Writes one handout mark without handing out a payment, simulating a crash before handoff completed.
const openMark = (w, order) => createHandoutMarks({ db: w.h.app.db, now: Date.now }).mark(order.id);

for (const [status, via] of [['awaiting_approval', 'chat'], ['approved', 'page']]) {
  test(`recorded order at ${status} is cancelled after a restart via ${via}, frees the limit once, keeps the order on chain, and lets a new purchase start`, async (t) => {
    const w = await startToDeliveryWorld(t, { settings: ONE });
    const order = await recordedOrder(w, `life-${status}`, status);
    openMark(w, order);
    const ledgerBefore = w.ledger();
    await w.restartApp();

    const quietBefore = outside(w);
    // Approving a held recorded order is refused.
    const approveRefused = await w.route(order, 'challenge', { address: w.buyer.wallet });
    assert.equal(approveRefused.status, 409, JSON.stringify(approveRefused.body));

    // Limits hold the buyer while this purchase stays open.
    await assert.rejects(w.prepare(`blocked-${status}`), /limit|unpaid|open/i);

    // Chat status explains plainly that the order was recorded, the price was not paid, and it can be ended.
    const beforeStatus = await statusToolRaw(w, order);
    assert.equal(beforeStatus.ok, true, JSON.stringify(beforeStatus));
    assert.match(beforeStatus.text, /order was recorded/i);
    assert.match(beforeStatus.text, /the price was not paid/i);
    assert.match(beforeStatus.text, /end/i);
    assert.doesNotMatch(beforeStatus.text, NOTHING_SIGNED);

    // Page view shows canDecline: true with plain recorded-order wording.
    const viewBefore = await w.route(order, 'view');
    assert.equal(viewBefore.status, 200, JSON.stringify(viewBefore.body));
    assert.equal(viewBefore.body.canDecline, true, JSON.stringify(viewBefore.body));
    assert.match(viewBefore.body.evidence.next, /order was recorded/i);
    assert.match(viewBefore.body.evidence.next, /the price was not paid/i);
    assert.doesNotMatch(viewBefore.body.evidence.next, NOTHING_SIGNED);

    // Cancel via chat or page.
    if (via === 'chat') {
      const cancelled = await cancelToolRaw(w, order);
      assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
      assert.equal(cancelled.value.cancelled, true);
      assert.equal(cancelled.value.status, 'cancelled');
      assert.match(cancelled.text, /order was recorded/i);
      assert.match(cancelled.text, /the price was not paid/i);
      assert.match(cancelled.text, /new purchase/i);
      assert.doesNotMatch(cancelled.text, NOTHING_SIGNED);
    } else {
      const declined = await w.route(order, 'decline', { page: 'agreement' });
      assert.equal(declined.status, 200, JSON.stringify(declined.body));
      assert.equal(declined.body.status, 'cancelled');
      assert.equal(declined.body.ended.state, 'ended');
      assert.match(declined.body.ended.text, /order was recorded/i);
      assert.match(declined.body.ended.text, /the price was not paid/i);
      assert.match(declined.body.ended.text, /new purchase/i);
      assert.doesNotMatch(declined.body.ended.text, NOTHING_SIGNED);
    }

    // Nothing signed, sent, or asked outside the server; the recorded order stays on the chain.
    assert.deepEqual(outside(w), quietBefore);
    assert.deepEqual(w.ledger(), ledgerBefore);

    // Exact saved rows after cancel: withdrawn mark, closed handout mark, no relay capability, terminal recovery.
    const opRow = w.h.app.db.prepare('SELECT status, withdrawn_at FROM operations WHERE id = ?').get(order.id);
    assert.equal(opRow.status, 'cancelled');
    assert.ok(opRow.withdrawn_at);
    assert.equal(w.recovery(order).state, 'terminal');
    assert.equal(w.h.app.db.prepare('SELECT count(*) AS n FROM relay_capabilities WHERE operation_id = ?').get(order.id).n, 0);
    assert.equal(w.h.app.db.prepare('SELECT count(*) AS n FROM write_coordinates WHERE operation_id = ?').get(order.id).n, 0);
    const history = w.history(order);
    assert.ok(history.includes('payment_handout_closed'), JSON.stringify(history));
    assert.equal(history.filter((type) => type === 'cancelled').length, 1);

    // Post-end text on both chat and page reload says the price was not paid and a new purchase can be prepared.
    const afterStatus = await statusToolRaw(w, order);
    assert.equal(afterStatus.ok, true);
    assert.match(afterStatus.text, /the price was not paid/i);
    assert.match(afterStatus.text, /new purchase/i);
    assert.doesNotMatch(afterStatus.text, NOTHING_SIGNED);

    const viewAfter = await w.route(order, 'view');
    assert.equal(viewAfter.status, 200);
    assert.equal(viewAfter.body.status, 'cancelled');
    assert.equal(viewAfter.body.canDecline, undefined);
    assert.match(viewAfter.body.evidence.next, /the price was not paid/i);
    assert.doesNotMatch(viewAfter.body.evidence.next, NOTHING_SIGNED);

    // Repeated cancel frees nothing more and adds no event.
    const rowsAfterFirst = databaseRows(w.h.app.db);
    const second = await cancelToolRaw(w, order);
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.value.cancelled, true);
    assert.equal(databaseRows(w.h.app.db), rowsAfterFirst);

    // After another restart, a third cancel still returns cancelled with no new event.
    await w.restartApp();
    const third = await cancelToolRaw(w, order);
    assert.equal(third.ok, true, JSON.stringify(third));
    assert.equal(third.value.cancelled, true);
    assert.equal(w.history(order).filter((type) => type === 'cancelled').length, 1);

    // A new purchase of the same listing gets a new operationId and jobId and starts cleanly.
    const next = await w.prepare(`after-${status}`);
    assert.notEqual(next.operation.id, order.id);
    assert.notEqual(next.operation.terms.protocol.jobId, order.op.terms.protocol.jobId);
    assert.equal(next.operation.status, 'agreement_pending');
  });
}

test('two concurrent cancels end the purchase once and return cancelled to both callers', async (t) => {
  const w = await startToDeliveryWorld(t, { settings: ONE });
  const order = await recordedOrder(w, 'concurrent-cancel', 'awaiting_approval');
  await w.restartApp();
  const [first, second] = await Promise.all([cancelToolRaw(w, order), cancelToolRaw(w, order)]);
  assert.deepEqual([first.ok, first.value?.cancelled, second.ok, second.value?.cancelled], [true, true, true, true]);
  assert.equal(w.history(order).filter((type) => type === 'cancelled').length, 1);
  assert.equal(w.recovery(order).state, 'terminal');
});

test('recorded cancellation requires an approval matching the purchase status, terms and wallet', async (t) => {
  const changeChallenge = (assignment, value) => (db, id) => {
    assert.equal(db.prepare(`UPDATE challenges SET ${assignment}
      WHERE id = (SELECT challenge_id FROM approvals WHERE operation_id = ?)`).run(value, id).changes, 1);
  };
  for (const [status, name, change] of [
    ['approved', 'missing approval', (db, id) => db.prepare('DELETE FROM approvals WHERE operation_id = ?').run(id)],
    ['approved', 'different terms', (db, id) => db.prepare('UPDATE approvals SET terms_hash = ? WHERE operation_id = ?').run(HASH_B, id)],
    ['approved', 'different wallet', (db, id) => db.prepare('UPDATE approvals SET signer_address = ? WHERE operation_id = ?').run('0x' + HASH_B, id)],
    ['approved', 'different signature', (db, id) => db.prepare('UPDATE approvals SET signature = ? WHERE operation_id = ?').run(HASH_B.repeat(2), id)],
    ['approved', 'invalid approval date', (db, id) => {
      assert.equal(db.prepare("UPDATE approvals SET approved_at = 'invalid' WHERE operation_id = ?").run(id).changes, 1);
    }],
    ['approved', 'approval date without a time', (db, id) => {
      assert.equal(db.prepare("UPDATE approvals SET approved_at = '2026-01-01' WHERE operation_id = ?").run(id).changes, 1);
    }],
    ['approved', 'different challenge purpose', changeChallenge('purpose = ?', PURPOSES.LOGIN)],
    ['approved', 'different challenge account', changeChallenge('account_id = ?', 'other')],
    ['approved', 'invalid challenge consumption date', changeChallenge('consumed_at = ?', 'invalid')],
    ['approved', 'challenge consumption date without a time', changeChallenge('consumed_at = ?', '2026-01-01')],
    ['approved', 'missing challenge consumption date', changeChallenge('consumed_at = ?', null)],
    ['approved', 'challenge consumed by a different purchase', changeChallenge('consumed_by = ?', 'other')],
    ['approved', 'challenge bound to a different wallet', changeChallenge("binding = json_set(binding, '$.address', ?)", '0x' + HASH_B)],
    ['approved', 'challenge bound to a different account', changeChallenge("binding = json_set(binding, '$.account', ?)", 'other')],
    ['approved', 'challenge bound to a different purchase', (db, id) => {
      assert.equal(db.prepare(`UPDATE challenges SET binding = json_set(binding, '$.operation', 'other')
        WHERE id = (SELECT challenge_id FROM approvals WHERE operation_id = ?)`).run(id).changes, 1);
    }],
    ['approved', 'challenge without a terms hash', (db, id) => {
      assert.equal(db.prepare(`UPDATE challenges SET binding = json_remove(binding, '$."terms-hash"')
        WHERE id = (SELECT challenge_id FROM approvals WHERE operation_id = ?)`).run(id).changes, 1);
    }],
    ['approved', 'challenge bound to different terms', (db, id) => {
      assert.equal(db.prepare(`UPDATE challenges SET binding = json_set(binding, '$."terms-hash"', ?)
        WHERE id = (SELECT challenge_id FROM approvals WHERE operation_id = ?)`).run(HASH_B, id).changes, 1);
    }],
    ['awaiting_approval', 'early approval', (_db, _id, w, order) => recordApproval(w, order)],
  ]) await t.test(name, async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: ONE });
    const order = await recordedOrder(w, 'approval-proof', status);
    await w.restartApp();
    assert.equal((await w.route(order, 'view')).body.canDecline, true);
    const { db } = w.h.app;
    change(db, order.id, w, order);
    assert.equal((await w.route(order, 'view')).body.canDecline, undefined);
    const before = databaseRows(db);
    assert.equal((await cancelToolRaw(w, order)).value.error, 'recovery_held');
    assert.equal(w.status(order), status);
    assert.equal(databaseRows(db), before);
  });
});

test('portal.js shows No, end this purchase for a cancelable recorded order and hides it otherwise', async (t) => {
  const w = await startToDeliveryWorld(t);
  const order = await recordedOrder(w, 'portal-ui', 'awaiting_approval');
  await w.restartApp();
  const viewBody = (await w.route(order, 'view')).body;
  assert.equal(viewBody.canDecline, true);
  const declineBody = { ...viewBody, status: 'cancelled', canDecline: false, ended: { state: 'ended', text: `Cancelled ${order.id}. The order was recorded, and the price was not paid. A new purchase can be prepared.` } };

  await t.test('cancelable view shows button and click calls decline with agreement page', async (sub) => {
    const page = await openPortal(sub, viewBody, declineBody);
    const button = page.button('dacs-decline');
    assert.ok(button, 'decline button is shown');
    assert.equal(button.textContent, 'No, end this purchase');
    assert.match(walletText(page.flow), /order was recorded/i);
    assert.match(walletText(page.flow), /the price was not paid/i);
    assert.doesNotMatch(walletText(page.flow), NOTHING_SIGNED);
    await button.events.get('click')[0]();
    await flush();
    assert.deepEqual(page.calls.at(-1), ['decline', { token: 'tok', page: 'agreement' }]);
    assert.match(walletText(page.flow), /the price was not paid/i);
    assert.doesNotMatch(walletText(page.flow), NOTHING_SIGNED);
    assert.equal(page.button('dacs-decline'), null);
  });

  for (const [label, patch] of [
    ['canDecline absent', { canDecline: undefined }],
    ['nodeChanged', { nodeChanged: true, canDecline: true }],
    ['linkChanged', { linkChanged: true, canDecline: true }],
  ]) await t.test(`hides button when ${label}`, async (sub) => {
    const page = await openPortal(sub, { ...viewBody, ...patch }, declineBody);
    assert.equal(page.button('dacs-decline'), null);
  });
});

test('after cancel, late approval, handout, payment grant, relay capability and wallet report are all refused in another connection and after restart', async (t) => {
  const w = await startToDeliveryWorld(t);
  const order = await recordedOrder(w, 'late-actions', 'awaiting_approval');
  const oldRelay = w.h.app.db.prepare('SELECT capability_hash FROM relay_capabilities WHERE operation_id = ?').get(order.id).capability_hash;
  openMark(w, order);
  await w.restartApp();

  const cancelled = await cancelToolRaw(w, order);
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled));

  // Separate SQLite connection verifies database-level enforcement (triggers + state).
  const checkOtherConnection = () => {
    const other = openDatabase(w.h.app.db.location());
    try {
      assert.throws(() => other.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('late-approval', order.id, 'late-chal', w.buyer.wallet, order.op.termsHash, '0x00', new Date().toISOString()), /dacs_approval_withdrawn/);
      assert.throws(() => other.prepare(`INSERT INTO write_coordinates
        (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at)
        VALUES (?, 'dem-transfer', ?, ?, 1, 2, ?, '1', '{}', ?, ?)`)
        .run(order.id, order.op.terms.network, w.buyer.wallet, order.op.terms.seller.payee, HASH_B, new Date().toISOString()), /dacs_approval_withdrawn/);
      assert.throws(() => other.prepare(`INSERT INTO signed_relay_grants
        (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at)
        VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', ?)`)
        .run('c'.repeat(64), order.id, w.buyer.accountId, w.buyer.wallet, HASH_B, Date.now() + 60_000), /payment_handout_closed/);
      assert.equal(other.prepare('SELECT 1 FROM relay_capabilities WHERE capability_hash = ?').get(oldRelay), undefined);
    } finally { other.close(); }
  };

  checkOtherConnection();
  assert.equal((await w.route(order, 'approve', { challengeId: 'c', signature: 's' })).status, 409);
  assert.equal((await w.route(order, 'handoff')).status, 409);
  assert.equal((await w.route(order, 'report', { txHash: HASH_B })).status, 409);

  await w.restartApp();
  checkOtherConnection();
  assert.equal((await w.route(order, 'approve', { challengeId: 'c', signature: 's' })).status, 409);
  assert.equal((await w.route(order, 'handoff')).status, 409);
  const lateReport = await w.route(order, 'report', { walletError: 'late error', walletErrorCode: 'payment_cancelled' });
  assert.ok([400, 409].includes(lateReport.status), JSON.stringify(lateReport));
  assert.equal(w.h.app.db.prepare('SELECT count(*) AS n FROM purchase_wallet_reports WHERE operation_id = ?').get(order.id).n, 0);
  assert.equal(w.status(order), 'cancelled');
});

test('cancel against handout: cancel first refuses handout, and handout first refuses cancel without freeing anything', async (t) => {
  await t.test('cancel wins the race and blocks the handout', async (sub) => {
    const w = await startToDeliveryWorld(sub);
    const order = await recordedOrder(w, 'race-cancel-wins', 'approved');
    openMark(w, order);
    await w.restartApp();

    const cancelled = await cancelToolRaw(w, order);
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    const { db, services: { coordinates } } = w.h.app;
    assert.throws(() => coordinates.save({ operationId: order.id, kind: 'dem-transfer', network: order.op.terms.network,
      from: w.buyer.wallet, nonceFence: 1, expectedNonce: 2, target: order.op.terms.seller.payee, amountOs: order.op.terms.price.amountOs, payload: {} }), /dacs_approval_withdrawn/);
    const opRow = db.prepare('SELECT status, withdrawn_at FROM operations WHERE id = ?').get(order.id);
    assert.equal(opRow.status, 'cancelled');
    assert.ok(opRow.withdrawn_at);
    assert.equal(coordinates.get(order.id), null);
    assert.equal(db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE operation_id = ? AND kind = 'pay'").get(order.id).n, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM relay_capabilities WHERE operation_id = ?').get(order.id).n, 0);
    assert.equal(w.recovery(order).state, 'terminal');
  });

  await t.test('handout wins the race and cancel refuses leaving rows intact', async (sub) => {
    const w = await startToDeliveryWorld(sub);
    const order = await recordedOrder(w, 'race-handout-wins', 'approved');
    await w.restartApp();
    const { db, services: { ops, coordinates, accounts, clientJournal, switchOn: { currentBindingDigest, delivery, signedLane } } } = w.h.app;

    // Commit handout rows directly under the transaction before cancel's transaction reads.
    const held = new Map([[order.id, 'recovery_readback_only']]);
    const cancel = createRestartCancel({ db, ops, accounts, held, starts: null, journalOf: () => ({
      entries: () => clientJournal.entries(),
      withWalletLock: (key, work) => {
        if (key === `plugin/agreement/${order.id}`) {
          transaction(db, () => {
            coordinates.save({ operationId: order.id, kind: 'dem-transfer', network: order.op.terms.network,
              from: w.buyer.wallet, nonceFence: 1, expectedNonce: 2, target: order.op.terms.seller.payee, amountOs: order.op.terms.price.amountOs, payload: {} });
            ops.record(order.id, 'payment_handoff', { payloadHash: HASH_B });
          });
        }
        return clientJournal.withWalletLock(key, work);
      },
    }), currentBindingDigest, stopped: () => false, now: Date.now, coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane });
    await assert.rejects(cancel({ accountId: w.buyer.accountId, operationId: order.id, wallet: w.buyer.wallet }), { code: 'recovery_held' });
    assert.equal(w.status(order), 'approved');
    assert.ok(coordinates.get(order.id));
    assert.equal(held.has(order.id), true);
    assert.equal(w.recovery(order).state, 'recovered');
  });
});

test('missing, damaged or unreadable records refuse cancel and hide No on the page; time alone never ends the purchase', async (t) => {
  const CASES = [
    ['saved write_coordinates', ({ w, db, order }) => db.prepare(`INSERT INTO write_coordinates
      (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at)
      VALUES (?, 'dem-transfer', ?, ?, 1, 2, ?, '1', '{}', ?, ?)`).run(order.id, order.op.terms.network, w.buyer.wallet, order.op.terms.seller.payee, HASH_B, new Date().toISOString())],
    ['payment_handoff event', ({ services, order }) => services.ops.record(order.id, 'payment_handoff', { payloadHash: HASH_B })],
    ['payment_handout_ungranted event', ({ services, order }) => services.ops.record(order.id, 'payment_handout_ungranted', {})],
    ['payment grant row', ({ w, db, order }) => db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', ?)`).run('d'.repeat(64), order.id, w.buyer.accountId, w.buyer.wallet, HASH_B, Date.now() + 60_000)],
    ['ungranted relay capability', ({ w, db, order }) => db.prepare(`INSERT INTO relay_capabilities
      (capability_hash, account_id, operation_id, wallet, phases, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run('e'.repeat(64), w.buyer.accountId, order.id, w.buyer.wallet, RELAY_PHASES.join(','), new Date(Date.now() + 60_000).toISOString(), new Date().toISOString())],
    ['wallet report row', ({ db, order }) => db.prepare(`INSERT INTO purchase_wallet_reports
      (operation_id, seq, report_digest, tx_hash, recorded_at) VALUES (?, 1, ?, ?, ?)`).run(order.id, HASH_B, HASH_B, new Date().toISOString())],
    ['nativePaymentLaneIssued flag', ({ w, db, order }) => {
      const { state } = w.h.app.services.ops.get(w.buyer.accountId, order.id);
      state.protocol.nativePaymentLaneIssued = true;
      db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), order.id);
    }],
    ['mismatched anchorReceipt logicalAddress', ({ w, db, order }) => {
      const { state } = w.h.app.services.ops.get(w.buyer.accountId, order.id);
      state.protocol.agreement.anchorReceipt.logicalAddress = 'agreement';
      db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), order.id);
    }],
    ...[['contentHash', HASH_B], ['nativeAddress', 'other-storage']].map(([field, value]) => [
      `different anchorReceipt ${field}`, ({ db, order }) => {
        const { state } = order.op;
        state.protocol.agreement.anchorReceipt[field] = value;
        db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), order.id);
      },
    ]),
    ['unfinalized anchorReceipt', ({ w, db, order }) => {
      const { state } = w.h.app.services.ops.get(w.buyer.accountId, order.id);
      state.protocol.agreement.anchorReceipt.state = 'pending';
      db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), order.id);
    }],
    ['delivery still issued', ({ db, order }) => db.prepare("UPDATE agreement_create_deliveries SET state = 'issued' WHERE operation_id = ?").run(order.id)],
    ['missing delivery row', ({ db, order }) => {
      db.exec('DROP TRIGGER IF EXISTS agreement_create_deliveries_no_delete');
      db.prepare('DELETE FROM agreement_create_deliveries WHERE operation_id = ?').run(order.id);
    }],
  ];

  // Expired order gets its own wallet and is not auto-ended by /view.
  await t.test('expired order stays awaiting_approval on view', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const expiredOrder = await recordedOrder(w, 'expired-order', 'awaiting_approval');
    w.h.app.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 60_000).toISOString(), expiredOrder.id);
    await w.restartApp();
    const expiredView = await w.route(expiredOrder, 'view');
    assert.equal(expiredView.status, 200);
    assert.equal(w.status(expiredOrder), 'awaiting_approval');
  });

  // Each DB refusal case gets its own fresh world and wallet, proves the unchanged order passes first, then mutates and checks the reason.
  for (const [index, [name, mutate]] of CASES.entries()) await t.test(name, async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const order = await recordedOrder(w, `refuse-${index}`, 'awaiting_approval');
    await w.restartApp();
    const cleanView = await w.route(order, 'view');
    assert.equal(cleanView.body.canDecline, true, `${name}: unchanged order must pass first`);

    mutate({ w, db: w.h.app.db, services: w.h.app.services, order });
    const view = await w.route(order, 'view');
    assert.equal(view.body.canDecline, undefined, `${name}: canDecline should not be true`);
    const refused = await cancelToolRaw(w, order);
    assert.equal(refused.ok, false, `${name}: cancel must refuse`);
    assert.equal(refused.value.error, 'recovery_held');
    assert.match(refused.value.message ?? refused.text, /saved records do not prove/i, `${name}: exact refusal reason`);
    assert.equal(w.status(order), 'awaiting_approval');
  });

  // Journal fault cases run on a dedicated single-order wallet so the unchanged order passes before each fault transform.
  await t.test('journal fault cases', async (sub) => {
    const w = await startToDeliveryWorld(sub, { settings: MANY });
    const journalOrder = await recordedOrder(w, 'journal-cases', 'awaiting_approval');
    await w.restartApp();
    const { db, services: { ops, accounts, clientJournal, switchOn: { currentBindingDigest, delivery, signedLane } } } = w.h.app;
    const cleanEntries = await clientJournal.entries();
    const cleanHeld = new Map([[journalOrder.id, 'recovery_readback_only']]);
    const cleanCancel = createRestartCancel({
      db, ops, accounts, held: cleanHeld, starts: null, currentBindingDigest, stopped: () => false, now: Date.now,
      journalOf: () => ({ entries: async () => cleanEntries, withWalletLock: (_k, fn) => fn() }),
      coordinates: w.h.app.services.coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane,
    });
    assert.equal(await cleanCancel.canCancelRecorded({ accountId: w.buyer.accountId, operationId: journalOrder.id, wallet: w.buyer.wallet }), true);

    const transferKey = `devnet/native-transfer/${journalOrder.receipt.transactionRef.value}`;
    const walletKey = journalOrder.nativeLane;
    const ebPrefix = `eb/${encodeURIComponent(walletKey)}/`;
    const createHash = journalOrder.receipt.transactionRef.value;
    const createNonce = Number(journalOrder.receipt.nonce);
    const sampleNativeTx = (nonce) => ({
      hash: HASH_B,
      content: { type: 'native', from: w.buyer.wallet, to: journalOrder.op.terms.seller.payee, amount: journalOrder.op.terms.price.amountOs, nonce },
    });
    const JOURNAL_CASES = [
      ['journal unreadable', () => { throw new Error('boom'); }, /wallet journal is unreadable/],
      ['missing devnet/native-transfer record', (e) => e.filter(([k]) => k !== transferKey), /finished wallet journal record.*missing/],
      ['missing devnet/native-wallet record', (e) => e.filter(([k]) => k !== walletKey), /finished wallet journal record.*missing/],
      ['missing eb dispatch-acknowledged', (e) => e.filter(([k]) => !k.endsWith('/dispatch-acknowledged')), /unfinished order record/],
      ['unexpected eb state', (e) => [...e, [`${ebPrefix}${createHash}/p2/dispatch-unknown`, { lane: walletKey, artifactHash: createHash, passId: 'p2', state: 'dispatch-unknown', kind: 'create', operationId: 'op' }]], /not its finished order/],
      ['corrupt eb signed bytes', (e) => e.map(([k, v]) => (k.endsWith('/p1/signed') && k.startsWith(ebPrefix) ? [k, { ...v, bytes: '!!!not-json!!!' }] : [k, v])), /wallet journal is unreadable/],
      ['eb native signed transfer at create nonce', (e) => {
        const bytes = Buffer.from(JSON.stringify(sampleNativeTx(createNonce + 1))).toString('base64');
        const artifactHash = sha256Hex(Buffer.from(bytes, 'base64'));
        return [...e, [`${ebPrefix}${artifactHash}/p1/signed`, { lane: walletKey, artifactHash, passId: 'p1', state: 'signed', kind: 'native', operationId: 'pay-op', bytes }]];
      }, /signed transfer that may belong to this purchase/],
      ['transfer claim at nonce >= createNonce', (e) => [...e, [`devnet/transfer-claims/${JSON.stringify(['demos-testnet', journalOrder.op.terms.domain.chainIdentity, w.buyer.wallet])}`,
        { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [{ nonce: createNonce + 1, to: journalOrder.op.terms.seller.payee, amountOs: journalOrder.op.terms.price.amountOs, leaseId: 'l1' }] }]], /claim that may belong to this purchase/],
      ['unreadable transfer-claims entry', (e) => [...e, [`devnet/transfer-claims/${JSON.stringify(['demos-testnet', journalOrder.op.terms.domain.chainIdentity, w.buyer.wallet])}`, { broken: true }]], /wallet journal is unreadable/],
      ['signed native transfer at nonce == createNonce', (e) => [...e, [`devnet/native-transfer/${HASH_B}`, { stage: 'observed', signedTransaction: sampleNativeTx(createNonce) }]], /signed transfer that may belong to this purchase/],
      ['signed native transfer at nonce > createNonce', (e) => [...e, [`devnet/native-transfer/${HASH_B}`, { stage: 'observed', signedTransaction: sampleNativeTx(createNonce + 1) }]], /signed transfer that may belong to this purchase/],
      ['unreadable devnet/native- record', (e) => [...e, [`devnet/native-transfer/${HASH_B}`, { stage: 'observed' }]], /wallet journal is unreadable/],
      ['unfinished sr2/adapter record for purchase', (e) => [...e, [`sr2/adapter/${HASH_B}`, { stage: 'prepared', logicalAddress: journalOrder.req.logicalAddress, writer: `did:demos:agent:${w.buyer.wallet.slice(2)}` }]], /not its finished order/],
      ['malformed sr2/wallet record at wallet lane', (e) => [...e, [`sr2/wallet/${JSON.stringify([journalOrder.op.terms.network, journalOrder.op.terms.domain.chainIdentity, w.buyer.wallet])}`, { stage: 'pending' }]], /not its finished order/],
      ['unknown journal entry naming operationId', (e) => [...e, ['other/mystery', { operationId: journalOrder.id }]], /not its finished order/],
      ['unknown journal entry naming jobId', (e) => [...e, ['other/mystery', { jobId: journalOrder.op.terms.protocol.jobId }]], /not its finished order/],
    ];

    for (const [name, transform, reason] of JOURNAL_CASES) await sub.test(name, async () => {
      const held = new Map([[journalOrder.id, 'recovery_readback_only']]);
      const cancel = createRestartCancel({
        db, ops, accounts, held, starts: null, currentBindingDigest, stopped: () => false, now: Date.now,
        journalOf: () => ({ entries: async () => transform(cleanEntries), withWalletLock: (_k, fn) => fn() }),
        coordinates: w.h.app.services.coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane,
      });
      await assert.rejects(
        cancel({ accountId: w.buyer.accountId, operationId: journalOrder.id, wallet: w.buyer.wallet }),
        { code: 'recovery_held', message: reason },
      );
      assert.equal(w.status(journalOrder), 'awaiting_approval');
      assert.equal(held.has(journalOrder.id), true);
    });

    for (const laneState of ['unknown', 'signed']) await sub.test(`signedLane ${laneState} refuses`, async () => {
      const held = new Map([[journalOrder.id, 'recovery_readback_only']]);
      const cancel = createRestartCancel({
        db, ops, accounts, held, starts: null, currentBindingDigest, stopped: () => false, now: Date.now,
        journalOf: () => ({ entries: async () => cleanEntries, withWalletLock: (_k, fn) => fn() }),
        coordinates: w.h.app.services.coordinates, deliveryOf: () => delivery, signedLaneOf: () => () => laneState,
      });
      await assert.rejects(
        cancel({ accountId: w.buyer.accountId, operationId: journalOrder.id, wallet: w.buyer.wallet }),
        { code: 'recovery_held', message: /saved records do not prove/i },
      );
      assert.equal(w.status(journalOrder), 'awaiting_approval');
    });
  });
});

test('stop file, saved pause, changed node, another account, another wallet, new link and changed recovery row all refuse as today', async (t) => {
  const w = await startToDeliveryWorld(t, { settings: MANY });
  const orders = {
    stop: await recordedOrder(w, 'r7-stop', 'awaiting_approval'),
    pause: await recordedOrder(w, 'r7-pause', 'awaiting_approval'),
    link: await recordedOrder(w, 'r7-link', 'awaiting_approval'),
    recovery: await recordedOrder(w, 'r7-recovery', 'awaiting_approval'),
    node: await recordedOrder(w, 'r7-node', 'awaiting_approval'),
  };
  await w.restartApp();

  await t.test('stop file refuses cancel and hides button', async () => {
    const stopFile = join(w.h.config.dataDir, 'KILL');
    writeFileSync(stopFile, 'stop');
    try {
      const view = await w.route(orders.stop, 'view');
      assert.equal(view.body.canDecline, undefined);
      const refused = await cancelToolRaw(w, orders.stop);
      assert.equal(refused.ok, false);
      assert.equal(refused.value.error, 'writes_stopped');
      assert.equal(w.status(orders.stop), 'awaiting_approval');
    } finally { unlinkSync(stopFile); }
  });

  await t.test('saved pause refuses cancel and hides button', async () => {
    w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')").run(orders.pause.id, new Date().toISOString());
    const view = await w.route(orders.pause, 'view');
    assert.equal(view.body.canDecline, undefined);
    const refused = await cancelToolRaw(w, orders.pause);
    assert.equal(refused.ok, false);
    assert.equal(refused.value.error, 'writes_suspended');
    assert.equal(w.status(orders.pause), 'awaiting_approval');
  });

  await t.test('another account and another wallet refuse', async () => {
    const { db, services: { ops, accounts, clientJournal, switchOn: { currentBindingDigest, delivery, signedLane } } } = w.h.app;
    const held = new Map([[orders.stop.id, 'recovery_readback_only']]);
    const cancel = createRestartCancel({ db, ops, accounts, held, starts: null, journalOf: () => clientJournal, currentBindingDigest, stopped: () => false, now: Date.now,
      coordinates: w.h.app.services.coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane });
    await assert.rejects(cancel({ accountId: 'other-account', operationId: orders.stop.id, wallet: w.buyer.wallet }), { code: 'not_found' });
    await assert.rejects(cancel({ accountId: w.buyer.accountId, operationId: orders.stop.id, wallet: '0x' + '9'.repeat(64) }), { code: 'not_found' });
    assert.equal(w.status(orders.stop), 'awaiting_approval');
  });

  await t.test('changed recovery binding digest refuses and hides button', async () => {
    const { db, services: { ops, accounts, clientJournal, switchOn: { delivery, signedLane } } } = w.h.app;
    const held = new Map([[orders.recovery.id, 'recovery_readback_only']]);
    const cancel = createRestartCancel({ db, ops, accounts, held, starts: null, journalOf: () => clientJournal, currentBindingDigest: () => 'changed-digest', stopped: () => false, now: Date.now,
      coordinates: w.h.app.services.coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane });
    await assert.rejects(cancel({ accountId: w.buyer.accountId, operationId: orders.recovery.id, wallet: w.buyer.wallet }), { code: 'recovery_held' });
    assert.equal(w.status(orders.recovery), 'awaiting_approval');
  });

  await t.test('changed node hold refuses and hides button', async () => {
    w.h.app.services.switchOn.owner; // ensure loaded
    const { db, services: { ops, accounts, clientJournal, switchOn: { currentBindingDigest, delivery, signedLane } } } = w.h.app;
    const held = new Map([[orders.node.id, 'recovery_binding_changed']]);
    const cancel = createRestartCancel({ db, ops, accounts, held, starts: null, journalOf: () => clientJournal, currentBindingDigest, stopped: () => false, now: Date.now,
      coordinates: w.h.app.services.coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane });
    await assert.rejects(cancel({ accountId: w.buyer.accountId, operationId: orders.node.id, wallet: w.buyer.wallet }), { code: 'recovery_held' });
  });

  await t.test('new wallet link hides button and restart cancel refuses changed link generation', async () => {
    await w.relinkBuyer();
    const view = await w.route(orders.link, 'view');
    assert.equal(view.body.canDecline, undefined);
    const { db, services: { ops, accounts, clientJournal, switchOn: { currentBindingDigest, delivery, signedLane } } } = w.h.app;
    const held = new Map([[orders.link.id, 'recovery_readback_only']]);
    const cancel = createRestartCancel({ db, ops, accounts, held, starts: null, journalOf: () => clientJournal, currentBindingDigest, stopped: () => false, now: Date.now,
      coordinates: w.h.app.services.coordinates, deliveryOf: () => delivery, signedLaneOf: () => signedLane });
    await assert.rejects(cancel({ accountId: w.buyer.accountId, operationId: orders.link.id, wallet: w.buyer.wallet }), { code: 'recovery_held', message: /recovery context changed/ });
    assert.equal(w.status(orders.link), 'awaiting_approval');
  });
});

const pauseOrder = (w, order) => w.h.app.db.prepare("INSERT INTO stop_suspensions (operation_id, observed_at, cause, route) VALUES (?, ?, 'stopped', 'test')")
  .run(order.id, new Date().toISOString());
const pauseSaved = (w, order) => w.h.app.db.prepare('SELECT count(*) AS n FROM stop_suspensions WHERE operation_id = ?').get(order.id).n;

for (const status of ['awaiting_approval', 'approved']) {
  test(`a resume click ends only the pause of a held recorded order at ${status}, and the order can then be cancelled`, async (t) => {
    const w = await startToDeliveryWorld(t, { settings: ONE });
    const order = await recordedOrder(w, `paused-${status}`, status);
    await w.restartApp();
    pauseOrder(w, order);
    assert.equal((await cancelToolRaw(w, order)).value.error, 'writes_suspended');

    // A check without a click leaves the pause.
    await w.route(order, 'protocol/recheck');
    assert.equal(pauseSaved(w, order), 1);

    const quietBefore = outside(w), saved = w.h.app.services.ops.get(w.buyer.accountId, order.id), recovery = w.recovery(order);
    const resumed = await w.route(order, 'protocol/recheck', { resume: true });
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.deepEqual([resumed.body.status, resumed.body.writesSuspended, resumed.body.recoveryHeld, resumed.body.canDecline], [status, false, true, true]);
    assert.match(resumed.body.evidence.next, /the price was not paid/i);
    assert.equal(pauseSaved(w, order), 0);
    // The hold and every record of the purchase stay, and nothing left the server.
    assert.deepEqual(w.h.app.services.ops.get(w.buyer.accountId, order.id), saved);
    assert.deepEqual(w.recovery(order), recovery);
    assert.deepEqual(outside(w), quietBefore);
    assert.equal((await w.route(order, 'challenge', { address: w.buyer.wallet })).status, 409);
    assert.equal((await w.route(order, 'handoff')).status, 409);
    assert.equal(w.status(order), status);

    const declined = await w.route(order, 'decline', { page: 'agreement' });
    assert.deepEqual([declined.status, declined.body.status], [200, 'cancelled'], JSON.stringify(declined.body));
  });
}

test('a resume click keeps the pause of a held order without the full proof, under a stop file and under a new link', async (t) => {
  const refusedResume = async (w, order) => {
    const answer = await w.route(order, 'protocol/recheck', { resume: true });
    assert.equal(answer.body.canDecline, undefined, JSON.stringify(answer.body));
    assert.equal(pauseSaved(w, order), 1);
    assert.equal(w.status(order), 'awaiting_approval');
  };
  const paused = async (sub, key) => {
    const w = await startToDeliveryWorld(sub, { settings: ONE }), order = await recordedOrder(w, key, 'awaiting_approval');
    await w.restartApp();
    pauseOrder(w, order);
    return { w, order };
  };
  await t.test('payment_handoff event', async (sub) => {
    const { w, order } = await paused(sub, 'paused-handoff');
    w.h.app.services.ops.record(order.id, 'payment_handoff', { payloadHash: HASH_B });
    await refusedResume(w, order);
  });
  await t.test('stop file', async (sub) => {
    const { w, order } = await paused(sub, 'paused-stop');
    writeFileSync(join(w.h.config.dataDir, 'KILL'), 'stop');
    await refusedResume(w, order);
  });
  await t.test('new link', async (sub) => {
    const { w, order } = await paused(sub, 'paused-link');
    await w.relinkBuyer();
    await refusedResume(w, order);
  });
});

test('the page of a paused held order offers the re-check, which shows No, end this purchase', async (t) => {
  const w = await startToDeliveryWorld(t);
  const order = await recordedOrder(w, 'paused-page', 'awaiting_approval');
  await w.restartApp();
  pauseOrder(w, order);
  const pausedView = (await w.route(order, 'view')).body, resumed = (await w.route(order, 'protocol/recheck', { resume: true })).body;
  const page = await openPortal(t, pausedView, undefined);
  assert.equal(page.button('dacs-decline'), null);
  page.answers['protocol/recheck'] = resumed;
  await page.button('dacs-recheck').events.get('click')[0]();
  await flush();
  assert.deepEqual(page.calls.find(([action]) => action === 'protocol/recheck'), ['protocol/recheck', { token: 'tok', resume: true }]);
  assert.equal(page.button('dacs-decline')?.textContent, 'No, end this purchase');
});

test('unissuedPurchase refuses a payment_handoff event and a payment-capable relay capability', async (t) => {
  const w = await startToDeliveryWorld(t);
  const order = await recordedOrder(w, 'unissued-extra', 'awaiting_approval');
  const { db, services: { coordinates, switchOn: { delivery } } } = w.h.app;
  const signedLane = createSignedLaneReader({ db });
  assert.equal(unissuedPurchase({ db, coordinates, delivery, signedLane, accountId: w.buyer.accountId, operationId: order.id }), true);

  db.prepare(`INSERT INTO relay_capabilities (capability_hash, account_id, operation_id, wallet, phases, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run('f'.repeat(64), w.buyer.accountId, order.id, w.buyer.wallet, RELAY_PHASES.join(','), new Date(Date.now() + 60_000).toISOString(), new Date().toISOString());
  assert.equal(unissuedPurchase({ db, coordinates, delivery, signedLane, accountId: w.buyer.accountId, operationId: order.id }), false);
  db.prepare('DELETE FROM relay_capabilities WHERE capability_hash = ?').run('f'.repeat(64));

  w.h.app.services.ops.record(order.id, 'payment_handoff', { payloadHash: HASH_B });
  assert.equal(unissuedPurchase({ db, coordinates, delivery, signedLane, accountId: w.buyer.accountId, operationId: order.id }), false);
  assert.equal(typeof RECORDED_ORDER_CANCEL_REASON, 'string');
});
