// The time of a payment is asked before its hand-out saves or uses up anything: over the enabled app with the installed client's own
// approval, and over the stores of the signed admission.
import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseRows } from './helpers/database-rows.mjs';
await import('./helpers/lift-purchase-hold.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { paymentApproval, paymentWorld } = await import('./helpers/payment-approval.mjs');
const { tokenFrom } = await import('./helpers/flows.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');
const { signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { OTHER_WALLET } = await import('./helpers/relay-world.mjs');
const { furtherBuyer, prepareMany, saveRow } = await import('./helpers/more-buyers.mjs');
const { PURPOSES } = await import('../src/wallet/challenges.mjs');
const { createSignedLaneReader, PAYMENT_REPORT_MARGIN_MS, PAYMENT_WINDOW_ENDED, PAYMENT_WINDOW_ENDED_MESSAGE } = await import('../src/wallet/signed-relay-admission.mjs');
const { approvalBinding } = await import(new URL('./purchases.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));

const MINUTE = 60_000, HOUR = 60 * MINUTE;

/** One purchase whose Agreement is recorded and whose terms wait for the buyer's approval, with that approval signed. */
async function approvable(t) {
  const world = await paymentWorld(t, declinedPaymentWorld), { id, approvalUrl } = await world.agreed('before-handout'), { db, services } = world.h.app;
  const { accountId, user: { wallet } } = world.buyer, token = tokenFrom(approvalUrl);
  const operation = services.ops.get(accountId, id), session = await paymentApproval(operation, wallet, world.captured.protocols.at(-1));
  services.ops.transition(id, 'agreement_pending', 'awaiting_approval', { data: {}, state: { protocol: { ...operation.state.protocol, ...session } } });
  const { challengeId, message } = services.challenges.issue({ purpose: PURPOSES.APPROVE_PURCHASE, address: wallet.address, accountId, binding: approvalBinding(services.ops.get(accountId, id)) });
  const approval = { challengeId, signature: wallet.signHex(message) }, all = (sql, value = id) => db.prepare(sql).all(value).map(row => ({ ...row }));
  return { world, id, challengeId, expiresAt: session.sessionDelegation.payload.expiresAt,
    post: action => postJson(world.h, `/portal/api/purchase/${id}/${action}`, { token, ...(action === 'approve' && approval) }),
    /** Vary only the command key's end within the signed session. */
    endAt: at => db.prepare("UPDATE operations SET state=json_set(state, '$.protocol.sessionCommandCapability.expiresAt', ?) WHERE id=?").run(at, id),
    /** Everything a hand-out saves or uses up. */
    kept: () => ({ status: world.status({ id }), challenge: all('SELECT consumed_at, consumed_by FROM challenges WHERE id=?', challengeId), approvals: all('SELECT id, challenge_id FROM approvals WHERE operation_id=?'),
      number: all('SELECT * FROM write_coordinates WHERE operation_id=?'), grants: all("SELECT kind FROM signed_relay_grants WHERE operation_id=? AND kind='pay'"),
      events: all('SELECT seq, type FROM operation_events WHERE operation_id=? ORDER BY seq') }) };
}

const ended = answer => {
  assert.deepEqual([answer.status, answer.body.error], [409, PAYMENT_WINDOW_ENDED], JSON.stringify(answer.body));
  assert.equal(answer.body.message, PAYMENT_WINDOW_ENDED_MESSAGE);
};

test('an approval and a hand-out after the payment time use nothing up, and the same approval counts within the time', async t => {
  const p = await approvable(t), before = p.kept();
  assert.deepEqual([before.status, before.challenge, before.approvals, before.number, before.grants], ['awaiting_approval', [{ consumed_at: null, consumed_by: null }], [], [], []]);
  p.endAt(Date.now() + PAYMENT_REPORT_MARGIN_MS - 1_000);
  ended(await p.post('approve'));
  assert.deepEqual(p.kept(), before);
  p.endAt(p.expiresAt);
  await p.post('approve');
  const approved = p.kept();
  assert.deepEqual([approved.status, approved.approvals.length, approved.number], ['approved', 1, []]);
  assert.equal(approved.approvals[0].challenge_id, p.challengeId);
  assert.equal(approved.challenge[0].consumed_by, p.id);
  assert.ok(Number.isSafeInteger(Date.parse(approved.challenge[0].consumed_at)));
  assert.deepEqual(approved.grants, []);
  p.endAt(Date.now() + PAYMENT_REPORT_MARGIN_MS - 1_000);
  ended(await p.post('handoff'));
  assert.deepEqual(p.kept(), approved);
});

test('a buyer whose approval came after the payment time can still cancel', async t => {
  const p = await approvable(t);
  p.endAt(Date.now() + PAYMENT_REPORT_MARGIN_MS - 1_000);
  ended(await p.post('approve'));
  assert.deepEqual(await p.world.cancel({ id: p.id }), { cancelled: true, status: 'cancelled' });
  assert.deepEqual(p.kept().number, []);
});

test('the hand-out asks the time of the grant before it saves its mark', async t => {
  const s = await signedWorld(t), { w } = s, at = w.clock.now(), margin = PAYMENT_REPORT_MARGIN_MS;
  const session = expiresAt => ({ stage: 'payment', sessionCommandCapability: { expiresAt } }), good = session(at + HOUR);
  const marks = id => w.db.prepare("SELECT count(*) AS n FROM operation_events WHERE operation_id=? AND type='payment_handout_marked'").get(id).n;
  const grants = w.db.prepare('SELECT lane_stage FROM signed_relay_grants WHERE operation_id=?');
  const lane = createSignedLaneReader({ db: w.db, now: w.clock.now });
  const refused = { 'the session ends at the margin': { protocol: session(at + margin) }, 'the delegation ends at the margin': { protocol: { ...good, sessionDelegation: { payload: { expiresAt: at + margin } } } },
    'the begun session ends at the margin': { protocol: { ...good, sessionBegin: { scope: { expiresAt: at + margin } } } }, 'the purchase ends at the margin': { protocol: good, expiresAt: at + margin },
    'no session time is saved': { protocol: { stage: 'payment' } }, 'a session time is unreadable': { protocol: session('later') },
    'the state is unreadable': { state: '{', expectedLane: 'unknown', causeCode: 'signed_relay_recovery_unavailable' } };
  for (const [name, { expectedLane = 'unsigned', causeCode = PAYMENT_WINDOW_ENDED, ...row }] of Object.entries(refused)) for (const status of ['awaiting_approval', 'approved']) {
    const id = `${name}: ${status}`;
    saveRow(w, id, { status, ...row });
    const before = databaseRows(w.db);
    assert.equal(lane({ operationId: id, kind: 'pay' }), expectedLane, id);
    assert.throws(() => w.admission.preparePaymentGrant({ operationId: id }), { causeCode }, id);
    assert.equal(marks(id), 0, id);
    assert.deepEqual(grants.all(id), [], id);
    assert.equal(databaseRows(w.db), before, id);
  }
  saveRow(w, 'in time', { status: 'approved', protocol: session(at + margin + 1), expiresAt: at + margin + 1 });
  assert.ok(w.admission.preparePaymentGrant({ operationId: 'in time' }));
  assert.equal(marks('in time'), 1);
});

test('a hand-out that is asked again is answered the same with a full journal as with room', async t => {
  const world = await declinedPaymentWorld(t), order = await world.handedOut('asked-again'), { db } = world.h.app, ask = () => postJson(world.h, `/portal/api/purchase/${order.id}/handoff`, { token: order.token });
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('acct-relay', 'wallet', 'acct-relay', ?)").run(new Date().toISOString());
  prepareMany({ db, clock: { now: () => Date.now() }, wallet: { address: OTHER_WALLET } }, 480, { protocol: { signatures: { agreement: 'x' } } });
  const full = await ask();
  db.prepare("UPDATE operations SET status='cancelled' WHERE account_id='acct-relay'").run();
  const room = await ask();
  assert.deepEqual([full.status, full.body.payload, full.body.refusal?.code], [200, null, 'native_payment_already_issued'], JSON.stringify(full.body));
  assert.deepEqual([full.status, full.body.payload, full.body.refusal], [room.status, room.body.payload, room.body.refusal]);
});

test('a payment that was handed out goes on to the client after its time, which gives nothing out again', async t => {
  const s = await signedWorld(t), buyer = furtherBuyer(s, 'handed-out');
  s.clock.at += 2 * HOUR;
  assert.ok(s.w.admission.preparePaymentGrant({ operationId: buyer.id }));
});
