// The signed lane reader returns 'unknown' for a payment handed out without a payment grant, and payment grants require
// an in-process single-use proof created before the handoff. Cancel, report, the purchase page and a second handoff all
// follow this one reader so an unknown lane never frees a wallet, never ends a purchase and never offers to pay again.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';

const { canonicalize } = await import('@kynesyslabs/dacs');
const client = await import('@kynesyslabs/dacs-client');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { RelayAccessError, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { createSignedLaneReader, createSignedRelayAdmission } = await import('../src/wallet/signed-relay-admission.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { deliveryWorld } = await import('./helpers/create-delivery-world.mjs');
const { emptyJournalOf } = await import('./helpers/empty-journal.mjs');
const { toolRaw } = await import('./helpers/flows.mjs');
const { PUBLIC_ORIGIN, recordingLogger, seedPurchase, testClock } = await import('./helpers/relay-world.mjs');
const { saveSessionEnd } = await import('./helpers/session-end.mjs');
const { approvePayment, routes, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');
const { FREED, HELD, assertPageHeldUnknown, handOutWithoutGrant, handoffInChild, readPage, unresolved } = await import('./helpers/ungranted-handout.mjs');

function denies(work, reason = 'refused') {
  assert.throws(work, (error) => {
    assert.ok(error instanceof RelayAccessError, error?.stack ?? String(error));
    assert.equal(error.causeCode, `signed_relay_${reason}`);
    return true;
  });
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

test('a real process killed after a handoff that gets no grant leaves the purchase held as unknown', async (t) => {
  const w = await declinedPaymentWorld(t);
  const order = await handOutWithoutGrant(w, 'killed-between-tx', { status: 'approved' });
  assert.equal(w.laneOf(order), 'unsigned', 'before the handoff transaction the lane is unsigned');

  // A real server process without a signed admission commits the handoff and ends itself with SIGKILL.
  await handoffInChild(t, w, order, { stop: 'handed-out', granted: false });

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
  w.db.exec("UPDATE operations SET status='approved' WHERE id='purchase'");
  saveSessionEnd(w.db, 'purchase');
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
    db, relayAccess, accounts, delivery, signedLane, registeredNativeTransport: {}, journalOf: emptyJournalOf,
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
  assert.equal(signedLane({ operationId: 'purchase', kind: 'pay' }), 'unsigned', 'the proofs marked this handout');
  denies(() => api.preparePaymentGrant({ operationId: 'purchase' }), 'recovery_unavailable');

  const relay = relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  // No proof, primitive, forged object, another purchase's proof, another admission instance's proof: all refused.
  for (const badProof of [undefined, null, 'proof', {}, { operationId: 'purchase' }, Object.create(null), otherPurchaseProof, foreignAdmissionProof]) {
    denies(() => api.grantPayment({ operationId: 'purchase', relay, proof: badProof }));
  }
  assert.equal(db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE kind='pay'").get().n, 0);

  // The proof whose mark came before the handout succeeds once.
  api.grantPayment({ operationId: 'purchase', relay, proof: ownProof });
  assert.equal(db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE kind='pay'").get().n, 1);
  assert.equal(signedLane({ operationId: 'purchase', kind: 'pay' }), 'unsigned');

  // Reusing the consumed proof is refused.
  const relay2 = relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  denies(() => api.grantPayment({ operationId: 'purchase', relay: relay2, proof: ownProof }));
  // A second proof whose mark also came before the handout gives no second grant.
  denies(() => api.grantPayment({ operationId: 'purchase', relay: relay2, proof: secondOwnProof }), 'recovery_unavailable');
  assert.equal(db.prepare("SELECT count(*) AS n FROM signed_relay_grants WHERE kind='pay'").get().n, 1);

  // Once the lane is signed, even an unused proof for this purchase is refused with recovery_unavailable.
  db.exec("UPDATE signed_relay_grants SET lane_stage='signed', first_signed_phase='bind', signed_at=1 WHERE operation_id='purchase' AND kind='pay'");
  db.exec("INSERT INTO signed_relay_auth SELECT lower(hex(randomblob(32))),capability_hash,approved_hash,'bind',signed_at FROM signed_relay_grants WHERE kind='pay'");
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
  // The page's link is also checked against the wall clock.
  const w = deliveryWorld({ clock: testClock(Date.now()) });
  t.after(w.close);
  w.db.prepare("UPDATE operations SET handoff_expires_at=? WHERE id='purchase'").run(new Date(w.clock.now() + 3_600_000).toISOString());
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
