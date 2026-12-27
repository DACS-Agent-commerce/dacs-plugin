// The wallet's lane read is for an approved purchase whose native payment is handed out and still open. A cancelled
// purchase is refused before its saved chain is compared, so before the fee, the CREATE and the lane record are read.
//
// The saved terms name no chain on purpose: an open purchase then passes the check under test and stops at the next one,
// the comparison with the configured chain. That refusal is the control. Both reads are the same request on the real route.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

// This case looks behind the purchase hold; purchase-hold.test.mjs covers the hold itself.
const { canonicalize } = await import('@kynesyslabs/dacs');
const { sha256Hex } = await import('../src/util/ids.mjs');
const { PURPOSES } = await import('../src/wallet/challenges.mjs');
const { SELLER, admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { matchingPayment } = await import('./helpers/approved-record.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { admissionOver, payGrant } = await import('./helpers/payment-close-world.mjs');
const { saveSessionEnd } = await import('./helpers/session-end.mjs');
const { postJson, saveRow } = await import('./helpers/switch-on-world.mjs');

// The two members that make a saved Agreement purchase one with a native payment.
const NATIVE_PAYMENT = { nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment', sellerAgreementProjection: 'public-signed-create' };

/** Saves an approved purchase of `buyer` whose native payment is handed out, with its transfer, its approval and its pay grant. */
async function handedOutPurchase(world, { user, accountId, wallet }) {
  const { db, services: { ops, coordinates, challenges, accounts } } = world.h.app, now = Date.now;
  const { operationId, handoffToken } = await world.seedPurchase({ accountId, wallet, status: 'approved' });
  saveRow(world.h, { operationId, accountId, wallet });
  saveSessionEnd(db, operationId);
  const admission = admissionOver(db, { accounts, now }), proof = admission.preparePaymentGrant({ operationId });
  const { terms } = ops.get(accountId, operationId);
  assert.equal(terms.domain, undefined, 'the saved terms name no chain');
  Object.assign(terms, { seller: { payee: SELLER.address }, price: { amountOs: '1' } });
  Object.assign(terms.protocol, NATIVE_PAYMENT);
  const termsHash = sha256Hex(canonicalize(terms));
  db.prepare("UPDATE operations SET status = 'payment_handoff', terms = ?, terms_hash = ? WHERE id = ?").run(canonicalize(terms), termsHash, operationId);
  const { payloadHash } = coordinates.save({ operationId, kind: 'dem-transfer', network: terms.network, from: wallet, nonceFence: 0, expectedNonce: 1,
    target: SELLER.address, amountOs: '1', payload: matchingPayment(terms, wallet) });
  ops.record(operationId, 'payment_handoff', { nonceFence: 0, expectedNonce: 1, payloadHash });
  const { challengeId, message } = challenges.issue({ purpose: PURPOSES.APPROVE_PURCHASE, address: wallet, accountId, binding: { operation: operationId } });
  db.prepare('INSERT INTO approvals (id, operation_id, challenge_id, signer_address, terms_hash, signature, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(`approval-${operationId}`, operationId, challengeId, wallet, termsHash, user.wallet.signHex(message), new Date().toISOString());
  payGrant({ db, admission, now }, { id: operationId, wallet: { address: wallet }, proof });
  return { operationId, handoffToken };
}

test('the wallet lane read of a cancelled purchase is refused, while the same read passed that check before the cancel', { timeout: 60_000 }, async t => {
  const world = await admittedSessionWorld(t);
  const { h, node, counters } = world;
  const buyer = await world.linkBuyer();
  await world.openSession(buyer);
  const { operationId, handoffToken } = await handedOutPurchase(world, buyer);
  const journal = await world.openJournal(), entries = await journal.entries();
  const walletRequests = counters.walletRequests;
  const laneRead = async () => {
    const n = node.reads.length, rows = databaseRows(h.app.db);
    const { status, body } = await postJson(h, `/portal/api/purchase/${operationId}/native-payment/lane`, { token: handoffToken, key: 'guard-control' },
      { origin: h.config.publicOrigin });
    return { answer: [status, body.error], message: body.message, reads: node.reads.slice(n), wrote: databaseRows(h.app.db) !== rows };
  };

  const open = await laneRead();
  assert.deepEqual(open.answer, [409, 'network_identity_mismatch'], open.message);
  assert.match(open.message, /is not the network this purchase is bound to/, 'the open purchase reached the comparison with its saved chain');

  h.app.services.ops.transition(operationId, 'payment_handoff', 'cancelled');
  const cancelled = await laneRead();
  assert.deepEqual(cancelled.answer, [409, 'native_payment_lane_held'], cancelled.message);
  assert.deepEqual(cancelled.reads, ['getBlockByNumber'], 'only the check of the node connection, no read for the purchase');
  assert.equal(cancelled.wrote, false, 'the refused read saves nothing');

  assert.deepEqual(node.writes, [], 'nothing was sent to the node');
  assert.equal(counters.walletRequests, walletRequests, 'the wallet was asked for nothing');
  assert.deepEqual(await journal.entries(), entries, 'the wallet journal is unchanged');
});
