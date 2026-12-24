// The signed lane reader returns 'unknown' for a payment handed out without a payment grant, and payment grants require
// an in-process single-use proof created before the handoff. Cancel, report, the purchase page and a second handoff all
// follow this one reader so an unknown lane never frees a wallet, never ends a purchase and never offers to pay again.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import http from 'node:http';

const { canonicalize } = await import('@kynesyslabs/dacs');
const client = await import('@kynesyslabs/dacs-client');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { transaction } = await import('../src/store/database.mjs');
const { PURPOSES } = await import('../src/wallet/challenges.mjs');
const { RelayAccessError, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { createSignedLaneReader, createSignedRelayAdmission } = await import('../src/wallet/signed-relay-admission.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { deliveryWorld } = await import('./helpers/create-delivery-world.mjs');
const { tokenFrom, toolRaw } = await import('./helpers/flows.mjs');
const { portalHarness } = await import('./helpers/portal-auto-harness.mjs');
const { PUBLIC_ORIGIN, recordingLogger, seedPurchase } = await import('./helpers/relay-world.mjs');
const { approvePayment, routes, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');

const clientFile = (path) => import(new URL(path, import.meta.resolve('@kynesyslabs/dacs-client')));
const { buildNativeTransferPayload } = await clientFile('./dacs/wallet-transactions.mjs');
const KILL_CHILD = fileURLToPath(new URL('./helpers/handoff-kill-child.mjs', import.meta.url));
const HELD = { cancelled: false, status: 'payment_uncertain' };
const FREED = { cancelled: true, status: 'cancelled' };
const unresolved = ({ id }) => (error) => error.code === 'unresolved_payment' && error.details.operationId === id;
const UNKNOWN_TEXT = (id, place = 'This page') =>
  `It is not known whether your wallet signed or sent this payment. Do not start or pay it a second time. Keep your order number: ${id}. ${place} shows the result once the server finds it on the chain.`;

function denies(work, reason = 'refused') {
  assert.throws(work, (error) => {
    assert.ok(error instanceof RelayAccessError, error?.stack ?? String(error));
    assert.equal(error.causeCode, `signed_relay_${reason}`);
    return true;
  });
}

// Hands out a purchase's payment without inserting a payment grant in signed_relay_grants.
async function handOutWithoutGrant(w, key, { status = 'payment_handoff' } = {}) {
  const { operation: { id }, approvalUrl } = await w.prepare(key);
  const { ops, coordinates, challenges } = w.h.app.services, { db } = w.h.app;
  const { accountId, user: { wallet } } = w.buyer, { address } = wallet;
  const { terms, termsHash } = ops.get(accountId, id);
  const nonceFence = 0, expectedNonce = 1;
  const payload = buildNativeTransferPayload({
    from: address, to: terms.seller.payee, amountOs: terms.price.amountOs,
    nonce: expectedNonce, timestamp: Date.now(), encoding: w.h.config.demAmountEncoding,
  });
  const { challengeId, message } = challenges.issue({ purpose: PURPOSES.APPROVE_PURCHASE, address, accountId, binding: { operation: id } });
  const signature = wallet.signHex(message);
  transaction(db, () => {
    challenges.verifyAndConsume({ challengeId, purpose: PURPOSES.APPROVE_PURCHASE, expectedBinding: { operation: id }, signature, consumedBy: id });
    db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?)').run(`approval-${id}`, id, challengeId, address, termsHash, signature, new Date().toISOString());
    if (status === 'payment_handoff') {
      const { payloadHash } = coordinates.save({
        operationId: id, kind: 'dem-transfer', network: terms.network, from: address,
        nonceFence, expectedNonce, target: terms.seller.payee, amountOs: terms.price.amountOs, payload,
      });
      ops.transition(id, 'agreement_pending', 'payment_handoff', { data: { nonceFence, expectedNonce, payloadHash } });
    } else {
      ops.transition(id, 'agreement_pending', status, { data: {} });
    }
  });
  return { id, token: tokenFrom(approvalUrl), payload, nonceFence, expectedNonce };
}

async function readPage(w, order) {
  const view = await postJson(w.h, `/portal/api/purchase/${order.id}/view`, { token: order.token });
  assert.equal(view.status, 200, JSON.stringify(view.body));
  const page = portalHarness(null, null, { auto: false, token: order.token, transport: (path, options) => fetch(w.h.origin + path, options) });
  await page.start(order.id);
  const flow = page.document.getElementById('flow');
  const chat = await toolRaw(w.h, w.buyer.user, 'get_purchase_status', { operationId: order.id });
  assert.ok(!chat.isError, JSON.stringify(chat.content));
  return {
    view: view.body,
    text: flow.text,
    buttons: flow.querySelectorAll('button').map((b) => b.text),
    chat: { ...chat.structuredContent, text: chat.content.map((p) => p.text).join('\n') },
  };
}

function assertPageHeldUnknown(read, id, expectedStatus) {
  assert.equal(read.view.status, expectedStatus);
  assert.equal(read.view.evidence.outcomeUnknown, true);
  assert.equal(read.view.evidence.next, UNKNOWN_TEXT(id, 'This page'));
  assert.equal(read.view.canDecline, undefined);
  assert.ok(read.text.includes(UNKNOWN_TEXT(id, 'This page')), read.text);
  assert.deepEqual(read.buttons, ['Re-check DACS steps'], 'page offers no payment, approval or decline action');
  assert.doesNotMatch(read.text, /nothing was paid|nothing was sent|did not make this payment|send payment|approve exact terms/i);
  assert.equal(read.chat.status, expectedStatus);
  assert.ok(read.chat.next.includes(UNKNOWN_TEXT(id, 'The purchase page')), read.chat.next);
  assert.doesNotMatch(read.chat.text, /nothing was paid|nothing was sent|did not make this payment/i);
}

test('handed out with a grant, declined in the wallet: the wallet is free as today', async (t) => {
  const w = await declinedPaymentWorld(t), a = await w.handedOut('first');
  assert.equal(w.laneOf(a), 'unsigned');
  assert.deepEqual((await w.pay(a, { fails: { step: 'dialog', code: 'user_rejected' } })).refused, ['dialog', null, 'user_rejected']);
  assert.equal((await w.report(a, 'user_rejected')).status, 'payment_handoff');
  assert.deepEqual(w.events(a, 'handoff_not_issued'), [{ code: 'user_rejected' }]);
  assert.deepEqual(await w.cancel(a), FREED);
  const b = await w.handedOut('next');
  assert.notEqual(b.id, a.id);
  const { hash, refused } = await w.pay(b);
  assert.equal(refused, null);
  assert.deepEqual(w.seen().broadcasts, [hash]);
});

test('a handed-out purchase without a grant stays held through cancel, report, page status and restart, and a second /handoff gives no grant', async (t) => {
  const w = await declinedPaymentWorld(t);
  const order = await handOutWithoutGrant(w, 'handed-out-no-grant');
  const payGrants = () => w.h.app.db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE operation_id=? AND kind='pay'").get(order.id).n;
  const payCaps = () => w.h.app.db.prepare('SELECT count(*) AS n FROM relay_capabilities WHERE operation_id=?').get(order.id).n;

  assert.equal(w.laneOf(order), 'unknown');
  assert.equal(payGrants(), 0);
  assert.equal(payCaps(), 0);

  // Page status before report/cancel.
  assertPageHeldUnknown(await readPage(w, order), order.id, 'payment_handoff');

  // Second /handoff and /approve refuse with signed_relay_recovery_unavailable before calling the client: no payload, capability or grant.
  const handoff1 = await postJson(w.h, `/portal/api/purchase/${order.id}/handoff`, { token: order.token });
  assert.deepEqual([handoff1.status, handoff1.body.error, handoff1.body.payload, handoff1.body.relayAccess], [409, 'signed_relay_recovery_unavailable', undefined, undefined]);
  const approve1 = await postJson(w.h, `/portal/api/purchase/${order.id}/approve`, { token: order.token, challengeId: 'c', signature: 's' });
  assert.deepEqual([approve1.status, approve1.body.error, approve1.body.payload, approve1.body.relayAccess], [409, 'signed_relay_recovery_unavailable', undefined, undefined]);
  assert.deepEqual([payGrants(), payCaps()], [0, 0]);

  // Report refuses to mark handoff_not_issued and moves to payment_uncertain.
  const reported = await w.report(order, 'user_rejected');
  assert.equal(reported.status, 'payment_uncertain');
  assert.equal(reported.evidence.outcomeUnknown, true);
  assert.deepEqual(w.events(order, 'handoff_not_issued'), []);
  await assert.rejects(w.prepare('after-report'), unresolved(order));

  // Cancel refuses to free the wallet.
  assert.deepEqual(await w.cancel(order), HELD);
  await assert.rejects(w.prepare('after-cancel'), unresolved(order));
  assertPageHeldUnknown(await readPage(w, order), order.id, 'payment_uncertain');

  // Across a restart, every path stays held and a second /handoff still gives no grant.
  await w.restart();
  assert.equal(createSignedLaneReader({ db: w.h.app.db })({ operationId: order.id, kind: 'pay' }), 'unknown');
  assertPageHeldUnknown(await readPage(w, order), order.id, 'payment_uncertain');
  const handoff2 = await postJson(w.h, `/portal/api/purchase/${order.id}/handoff`, { token: order.token });
  assert.deepEqual([handoff2.status, handoff2.body.error, handoff2.body.payload, handoff2.body.relayAccess], [409, 'signed_relay_recovery_unavailable', undefined, undefined]);
  assert.deepEqual([payGrants(), payCaps()], [0, 0]);
  const reportAfterRestart = await postJson(w.h, `/portal/api/purchase/${order.id}/report`, { token: order.token, walletError: 'TEST user_rejected', walletErrorCode: 'user_rejected' });
  // A late report is only kept beside the purchase: no status, no event and no wallet follows from it.
  assert.deepEqual([reportAfterRestart.status, reportAfterRestart.body.status, reportAfterRestart.body.verification], [200, 'payment_uncertain', null]);
  assert.equal(reportAfterRestart.body.evidence.outcomeUnknown, true);
  assert.equal(createSignedLaneReader({ db: w.h.app.db })({ operationId: order.id, kind: 'pay' }), 'unknown');
  assert.deepEqual(w.events(order, 'handoff_not_issued'), []);
  const cancelAfterRestart = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: order.id });
  assert.equal(cancelAfterRestart.isError, true);
  assert.equal(JSON.parse(cancelAfterRestart.content[0].text).error, 'recovery_held');
  await assert.rejects(w.prepare('after-restart'), unresolved(order));
});

test('a real process killed between the handoff transaction and the grant transaction leaves the purchase held as unknown', async (t) => {
  const w = await declinedPaymentWorld(t);
  const order = await handOutWithoutGrant(w, 'killed-between-tx', { status: 'approved' });
  const dbPath = w.h.app.db.location();
  assert.equal(w.laneOf(order), 'unsigned', 'before the handoff transaction the lane is unsigned');

  // Spawn a real child process that runs the route, commits Transaction 1, and kills itself with SIGKILL before Transaction 2.
  const child = spawn(process.execPath, [
    KILL_CHILD, dbPath, order.id, order.token, JSON.stringify(order.payload),
    String(order.nonceFence), String(order.expectedNonce), String(Date.now()),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });

  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const exited = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  assert.equal(exited.signal, 'SIGKILL', `expected SIGKILL, got ${JSON.stringify(exited)} stdout=${stdout} stderr=${stderr}`);
  assert.ok(stdout.includes('committed-tx1'), `expected committed-tx1 marker, got ${stdout}`);

  // Immediately after the child's SIGKILL (before recovery hold): signedLane is 'unknown', holding page, handoff, report and cancel.
  assert.equal(w.h.app.db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE operation_id=? AND kind='pay'").get(order.id).n, 0);
  assert.equal(w.h.app.db.prepare('SELECT count(*) AS n FROM relay_capabilities WHERE operation_id=?').get(order.id).n, 0);
  assert.deepEqual([w.status(order), w.laneOf(order)], ['payment_handoff', 'unknown']);
  assertPageHeldUnknown(await readPage(w, order), order.id, 'payment_handoff');
  const handoff = await postJson(w.h, `/portal/api/purchase/${order.id}/handoff`, { token: order.token });
  assert.deepEqual([handoff.status, handoff.body.error, handoff.body.payload, handoff.body.relayAccess], [409, 'signed_relay_recovery_unavailable', undefined, undefined]);
  assert.equal((await w.report(order, 'user_rejected')).status, 'payment_uncertain');
  assert.deepEqual(w.events(order, 'handoff_not_issued'), []);
  assert.deepEqual(await w.cancel(order), HELD);
  await assert.rejects(w.prepare('after-kill'), unresolved(order));

  // And after restarting the server over the same database file, it stays held.
  await w.restart();
  assert.equal(createSignedLaneReader({ db: w.h.app.db })({ operationId: order.id, kind: 'pay' }), 'unknown');
  assertPageHeldUnknown(await readPage(w, order), order.id, 'payment_uncertain');
  const handoff2 = await postJson(w.h, `/portal/api/purchase/${order.id}/handoff`, { token: order.token });
  assert.deepEqual([handoff2.status, handoff2.body.error, handoff2.body.payload, handoff2.body.relayAccess], [409, 'signed_relay_recovery_unavailable', undefined, undefined]);
  await assert.rejects(w.prepare('after-kill-restart'), unresolved(order));
});

test('two parallel /handoff requests before the first handoff both get proofs and are answered as today', async (t) => {
  const s = await signedWorld(t);
  const w = s.w;
  const post = await routes(t, s);
  let entered = 0, releaseFirst, firstDone = false;
  const bothEntered = new Promise((resolve) => { releaseFirst = resolve; });

  w.purchases.prepareHandoff = async () => {
    entered += 1;
    if (entered === 2) releaseFirst();
    await bothEntered;
    if (!firstDone) {
      firstDone = true;
      approvePayment(w);
      return { operation: w.load(), payload: { transaction: 'payment' } };
    }
    return { operation: w.load(), payload: null };
  };

  const [first, second] = await Promise.all([
    post('handoff', { token: 'purchase' }),
    post('handoff', { token: 'purchase' }),
  ]);
  const answers = [first, second];
  assert.deepEqual(answers.map((a) => a.status), [200, 200], JSON.stringify(answers));
  const withPayload = answers.filter((a) => a.body.payload !== null);
  const withoutPayload = answers.filter((a) => a.body.payload === null);
  assert.equal(withPayload.length, 1);
  assert.equal(withoutPayload.length, 1);
  assert.equal(typeof withPayload[0].body.relayAccess?.capability, 'string');
  assert.equal(withoutPayload[0].body.relayAccess, undefined);
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE operation_id='purchase' AND kind='pay'").get().n, 1);
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM relay_capabilities WHERE operation_id='purchase'").get().n, 1);
  assert.equal(createSignedLaneReader({ db: w.db })({ operationId: 'purchase', kind: 'pay' }), 'unsigned');
});

test('grantPayment rejects missing proof, foreign proof, proof of another purchase, used proof and any signed lane', (t) => {
  const w = deliveryWorld();
  t.after(w.close);
  const { db, accounts, delivery, relayAccess, clock, wallet } = w;
  const signedLane = createSignedLaneReader({ db });
  const ports = {
    db, relayAccess, accounts, delivery, signedLane, registeredNativeTransport: {},
    currentBinding: () => ({ current: true, binding: {} }), stopped: () => false,
    clientNamespace: client, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, now: clock.now,
  };
  const api = createSignedRelayAdmission(ports);
  const otherApi = createSignedRelayAdmission(ports);

  // Seed a second purchase whose lane is unsigned, so we can obtain a real proof for another purchase.
  seedPurchase(db, { operationId: 'other', wallet: wallet.address });
  db.prepare("UPDATE operations SET status='agreement_pending' WHERE id='other'").run();

  assert.equal(signedLane({ operationId: 'purchase', kind: 'pay' }), 'unsigned');
  const ownProof = api.preparePaymentGrant({ operationId: 'purchase' });
  const otherPurchaseProof = api.preparePaymentGrant({ operationId: 'other' });
  const foreignAdmissionProof = otherApi.preparePaymentGrant({ operationId: 'purchase' });
  const secondOwnProof = api.preparePaymentGrant({ operationId: 'purchase' });

  // Commit Transaction 1 (handoff without grant).
  approvePayment(w);
  assert.equal(signedLane({ operationId: 'purchase', kind: 'pay' }), 'unknown');
  denies(() => api.preparePaymentGrant({ operationId: 'purchase' }), 'recovery_unavailable');

  const relay = relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  // No proof, primitive, forged object, another purchase's proof, another admission instance's proof: all refused.
  for (const badProof of [undefined, null, 'proof', {}, { operationId: 'purchase' }, Object.create(null), otherPurchaseProof, foreignAdmissionProof]) {
    denies(() => api.grantPayment({ operationId: 'purchase', relay, proof: badProof }));
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE kind='pay'").get().n, 0);

  // Valid proof succeeds once, even while signedLane is 'unknown'.
  api.grantPayment({ operationId: 'purchase', relay, proof: ownProof });
  assert.equal(db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE kind='pay'").get().n, 1);
  assert.equal(signedLane({ operationId: 'purchase', kind: 'pay' }), 'unsigned');

  // Reusing the consumed proof is refused.
  const relay2 = relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  denies(() => api.grantPayment({ operationId: 'purchase', relay: relay2, proof: ownProof }));
  assert.equal(db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE kind='pay'").get().n, 1);

  // Once the lane is signed, even an unused proof for this purchase is refused with recovery_unavailable.
  db.exec("UPDATE signed_relay_grants SET lane_stage='signed', first_signed_phase='bind', signed_at=1 WHERE operation_id='purchase' AND kind='pay'");
  assert.equal(signedLane({ operationId: 'purchase', kind: 'pay' }), 'signed');
  denies(() => api.preparePaymentGrant({ operationId: 'purchase' }), 'recovery_unavailable');
  denies(() => api.grantPayment({ operationId: 'purchase', relay: relay2, proof: secondOwnProof }), 'recovery_unavailable');
  assert.equal(db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE kind='pay'").get().n, 1);

  // Unreadable store data throws from signedLane and refuses preparePaymentGrant.
  db.exec('ALTER TABLE write_coordinates RENAME TO write_coordinates_gone');
  assert.throws(() => signedLane({ operationId: 'other', kind: 'pay' }), /no such table/);
  denies(() => api.preparePaymentGrant({ operationId: 'other' }));
  db.exec('ALTER TABLE write_coordinates_gone RENAME TO write_coordinates');
});

test('a portal without signedAdmission still issues a relay capability as today', async (t) => {
  const w = deliveryWorld();
  t.after(w.close);
  approvePayment(w);
  w.purchases.prepareHandoff = async () => ({ operation: w.load(), payload: { transaction: 'payment' } });
  const app = express();
  app.use(createPortalRouter({
    config: { publicOrigin: PUBLIC_ORIGIN }, db: w.db, purchases: w.purchases, logger: recordingLogger(),
    relayAccess: w.relayAccess, requestAccount: async () => null, operations: w.ops, accounts: w.accounts,
    timeline: { record() {} },
  }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/purchase/handoff`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: canonicalize({ token: 'purchase' }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.deepEqual(body.payload, { transaction: 'payment' });
  assert.equal(typeof body.relayAccess?.capability, 'string');
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM relay_capabilities').get().n, 1);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM signed_relay_grants').get().n, 0);
});
