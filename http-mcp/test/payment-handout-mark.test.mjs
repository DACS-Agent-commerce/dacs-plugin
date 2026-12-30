// A payment handout is marked before the client is asked, and its grant names that mark. A handout with a mark and without a
// grant reads 'unsigned', because no page got its payment. Without a mark, or once a payment could go out without a grant, a
// handout without a grant reads 'unknown'. A cancel closes the mark first, and then no grant can follow.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { createHandoutMarks } = await import('../src/wallet/payment-handout-mark.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { transaction } = await import('../src/store/database.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');
const { tokenFrom, toolRaw } = await import('./helpers/flows.mjs');
const { handoffPortal } = await import('./helpers/handoff-portal.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');
const { FREED, handOutWithoutGrant, handoffInChild, relayRows, unresolved } = await import('./helpers/ungranted-handout.mjs');

const NONE = { grants: 0, capabilities: 0 }, ONE = { grants: 1, capabilities: 1 };
const laneOf = (w, { id }) => createSignedLaneReader({ db: w.h.app.db })({ operationId: id, kind: 'pay' });
const typesOf = (w, { id }) => w.h.app.services.ops.history(id).map(({ type }) => type).filter((type) => type.startsWith('payment_'));
const approved = (w, key) => handOutWithoutGrant(w, key, { status: 'approved' });
const handoff = (w, { id, token }) => postJson(w.h, `/portal/api/purchase/${id}/handoff`, { token });
const without = ({ status, body }) => [status, body.error, body.payload, body.relayAccess];
const REFUSED = [409, 'signed_relay_recovery_unavailable', undefined, undefined];

// The portal of this process, with the app's own stores, relay access and signed admission; `hooks` are those of handoffPortal.
async function ownPortal(t, w, order, hooks = {}) {
  const { db, services } = w.h.app, { relayAccess, signedAdmission, signedTransport } = services.switchOn.routeInputs.portal;
  const portal = await handoffPortal({ db, ops: services.ops, accounts: services.accounts, order, now: Date.now, relayAccess, signedAdmission, signedTransport, ...hooks });
  t.after(portal.close);
  return portal;
}

test('a handoff saves its mark before the client is asked, and its grant and capability with that mark in one step', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'marked'), seen = [];
  const look = (point) => () => { seen.push([point, typesOf(w, order), relayRows(w, order), laneOf(w, order)]); };
  const portal = await ownPortal(t, w, order, { asked: look('asked'), handedOut: look('handed out'), answering: look('answering') });
  const answer = await portal.post('handoff');
  assert.deepEqual([answer.status, answer.body.payload, typeof answer.body.relayAccess.capability], [200, order.payload, 'string']);
  assert.deepEqual(seen, [['asked', ['payment_handout_marked'], NONE, 'unsigned'],
    ['handed out', ['payment_handout_marked', 'payment_handoff'], NONE, 'unsigned'],
    ['answering', ['payment_handout_marked', 'payment_handoff'], ONE, 'unsigned']]);
  // Asked again, the client hands nothing out, and no mark joins the older handout.
  const again = await portal.post('handoff');
  assert.deepEqual([again.status, again.body.payload, again.body.relayAccess], [200, null, undefined]);
  assert.deepEqual([typesOf(w, order), relayRows(w, order)], [['payment_handout_marked', 'payment_handoff'], ONE]);
});

test('a purchase that is only prepared gets no mark, so a cancel after a restart still finds it as prepared', async (t) => {
  const w = await declinedPaymentWorld(t), { operation: { id }, approvalUrl } = await w.prepare('prepared'), order = { id, token: tokenFrom(approvalUrl) };
  const early = await handoff(w, order);
  assert.deepEqual([early.status >= 400, early.body.payload], [true, undefined], JSON.stringify(early.body));
  assert.deepEqual(w.h.app.services.ops.history(id).map(({ type }) => type), ['created']);
  await w.restart();
  assert.deepEqual(await w.cancel(order), FREED);
});

test('when the grant cannot be saved the page gets nothing, the server goes on, and a cancel frees the wallet', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'grant-fails'), { db } = w.h.app, portal = await ownPortal(t, w, order);
  db.exec("CREATE TEMP TRIGGER full BEFORE INSERT ON main.signed_relay_grants BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  const failed = await portal.post('handoff');
  assert.deepEqual([failed.status >= 400, failed.body.payload, failed.body.relayAccess], [true, undefined, undefined], JSON.stringify(failed));
  assert.deepEqual([w.status(order), laneOf(w, order), relayRows(w, order)], ['payment_handoff', 'unsigned', NONE]);
  db.exec('DROP TRIGGER full');
  // The store takes grants again, and this payment still gets none: its one handout is over.
  assert.deepEqual([without(await portal.post('handoff')), relayRows(w, order)], [REFUSED, NONE]);
  assert.deepEqual(await w.cancel(order), FREED);
  await w.prepare('next');
});

test('a cancel between the handout and the grant holds: the grant is refused and the page gets nothing', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'cancel-between'), cancels = [];
  const portal = await ownPortal(t, w, order, { handedOut: async () => { cancels.push(await w.cancel(order)); } });
  assert.deepEqual(without(await portal.post('handoff')), REFUSED);
  assert.deepEqual([cancels, w.status(order), relayRows(w, order)], [[FREED], 'cancelled', NONE]);
  await w.prepare('next');
});

test('a cancel that closed the mark and then failed still lets no grant follow, and the next cancel frees the wallet', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'cancel-fails'), { db } = w.h.app, failed = [];
  const portal = await ownPortal(t, w, order, { handedOut: async () => {
    db.exec("CREATE TEMP TRIGGER kept BEFORE UPDATE OF status ON main.operations WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
    failed.push(await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: order.id }));
    db.exec('DROP TRIGGER kept');
  } });
  assert.deepEqual(without(await portal.post('handoff')), REFUSED);
  const [{ isError, structuredContent, content: [{ text }] }] = failed, answer = JSON.parse(text);
  assert.deepEqual([failed.length, isError, structuredContent, answer.error], [1, true, undefined, 'purchase_store_failed']);
  assert.match(answer.message, /Saving the purchase state failed; the purchase and its wallet remain held\./);
  assert.deepEqual([w.status(order), relayRows(w, order), laneOf(w, order)], ['payment_handoff', NONE, 'unsigned']);
  assert.deepEqual(typesOf(w, order), ['payment_handout_marked', 'payment_handoff', 'payment_handout_closed']);
  assert.deepEqual(w.events(order, 'cancelled'), []);
  await assert.rejects(w.prepare('still-held'), unresolved(order));
  assert.deepEqual(await w.cancel(order), FREED);
  assert.equal(w.events(order, 'cancelled').length, 1);
  assert.deepEqual(await w.cancel(order), FREED);
  assert.equal(w.events(order, 'cancelled').length, 1);
  assert.equal(w.events(order, 'payment_handout_closed').length, 1);
  assert.deepEqual(relayRows(w, order), NONE);
  assert.equal((await w.prepare('next')).created, true);
  assert.deepEqual(w.seen(), { dialogs: 0, signatures: 0, relayed: 0, confirms: [], broadcasts: [] });
});

test('a cancel of a payment that has its grant closes no mark and frees the wallet', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'granted'), portal = await ownPortal(t, w, order);
  assert.deepEqual([(await portal.post('handoff')).status, relayRows(w, order)], [200, ONE]);
  assert.deepEqual(await w.cancel(order), FREED);
  assert.equal(typesOf(w, order).includes('payment_handout_closed'), false);
});

test('when a cancel cannot close the mark, the wallet stays held', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'close-fails'), { db } = w.h.app;
  await handoffInChild(t, w, order, { stop: 'handed-out' });
  db.exec("CREATE TEMP TRIGGER unclosed BEFORE INSERT ON main.operation_events WHEN NEW.type = 'payment_handout_closed' BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  const refused = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: order.id });
  assert.equal(refused.structuredContent?.cancelled ?? false, false, JSON.stringify(refused.content));
  db.exec('DROP TRIGGER unclosed');
  assert.equal(w.status(order) === 'cancelled', false);
  await assert.rejects(w.prepare('still-held'), unresolved(order));
  assert.deepEqual(await w.cancel(order), FREED);
});

test('a server without a signed admission gives a marked payment out only after it saved that no mark counts any more', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'ungranted'), { db } = w.h.app, seen = [], look = (point) => () => { seen.push([point, typesOf(w, order), laneOf(w, order)]); };
  const without = { signedAdmission: null, signedTransport: null }, HANDED = ['payment_handout_marked', 'payment_handoff'];
  await handoffInChild(t, w, order, { stop: 'asked' });
  const portal = await ownPortal(t, w, order, { ...without, asked: look('asked'), handedOut: look('handed out'), answering: look('answering') });
  assert.equal((await portal.post('handoff')).body.payload !== null, true);
  // Until the event is saved no page has the payment, so the mark still speaks for it.
  assert.deepEqual(seen, [['asked', ['payment_handout_marked'], 'unsigned'], ['handed out', HANDED, 'unsigned'], ['answering', [...HANDED, 'payment_handout_ungranted'], 'unknown']]);

  // When that cannot be saved the page gets no payment and no relay access, and a cancel frees the wallet.
  const other = await declinedPaymentWorld(t, { beside: w }), late = await approved(other, 'late');
  await handoffInChild(t, other, late, { stop: 'asked' });
  const second = await ownPortal(t, other, late, without);
  db.exec("CREATE TEMP TRIGGER unsaved BEFORE INSERT ON main.operation_events WHEN NEW.type = 'payment_handout_ungranted' BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END");
  const failed = await second.post('handoff');
  db.exec('DROP TRIGGER unsaved');
  assert.deepEqual([failed.status >= 400, failed.body.payload, failed.body.relayAccess, relayRows(other, late), laneOf(other, late)], [true, undefined, undefined, NONE, 'unsigned']);
  assert.deepEqual(await other.cancel(late), FREED);
});

test('a cancel between the handout and an answer without a grant holds: the page gets nothing', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'ungranted-cancel'), cancels = [];
  await handoffInChild(t, w, order, { stop: 'asked' });
  const portal = await ownPortal(t, w, order, { signedAdmission: null, signedTransport: null, handedOut: async () => { cancels.push(await w.cancel(order)); } });
  assert.deepEqual(without(await portal.post('handoff')), REFUSED);
  assert.deepEqual([cancels, w.status(order), relayRows(w, order)], [[FREED], 'cancelled', NONE]);
});

test('a server without a signed admission saves nothing about a payment without a mark, which reads unknown', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'unmarked'), portal = await ownPortal(t, w, order, { signedAdmission: null, signedTransport: null });
  assert.equal((await portal.post('handoff', { token: 'another-purchase-token' })).status >= 400, true);
  assert.deepEqual([typesOf(w, order), w.status(order)], [[], 'approved'], 'only the link of the purchase gets it');
  assert.deepEqual([(await portal.post('handoff')).status, typesOf(w, order), laneOf(w, order)], [200, ['payment_handoff'], 'unknown']);
});

test('with SDK purchases on, a server without a signed admission gives no payment out and saves nothing', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'no-admission'), asked = [];
  assert.equal(w.h.config.sdkPurchases, 'on');
  const portal = await ownPortal(t, w, order, { signedAdmission: null, signedTransport: null, purchasesOn: true, asked: () => { asked.push('handoff'); } });
  for (const action of ['handoff', 'approve']) {
    const { status, body } = await portal.post(action);
    assert.deepEqual([status, body.error, body.payload, body.relayAccess, asked, typesOf(w, order), relayRows(w, order), w.status(order), laneOf(w, order)],
      [503, 'not_configured', undefined, undefined, [], [], NONE, 'approved', 'unsigned'], action);
  }
  assert.equal((await portal.post('handoff', { token: 'another-purchase-token' })).body.error, 'not_found', 'only the link of the purchase learns this');
  // The same setting with a signed admission still gives this payment out.
  const own = await ownPortal(t, w, order, { purchasesOn: true });
  assert.deepEqual([(await own.post('handoff')).status, relayRows(w, order)], [200, ONE]);
});

test('with SDK purchases on, a server that can neither read the purchase nor grant leaves the first answer to the client call and still gives no payment out', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'unread'), asked = [];
  const refusal = Object.assign(new Error('refused'), { code: 'TEST-client-refusal' });
  const settings = { signedAdmission: null, signedTransport: null, purchasesOn: true, readable: false };
  const refusing = await ownPortal(t, w, order, { ...settings, asked: () => { asked.push('refused'); throw refusal; } });
  assert.notEqual((await refusing.post('handoff')).body.error, 'not_configured', 'the refusal of the client call is the answer');
  assert.deepEqual([asked, w.status(order)], [['refused'], 'approved']);
  const { status, body } = await (await ownPortal(t, w, order, settings)).post('handoff');
  assert.deepEqual([status, body.error, body.payload, body.relayAccess, relayRows(w, order), typesOf(w, order)], [503, 'not_configured', undefined, undefined, NONE, ['payment_handoff']]);
});

test('the reader takes only one handout after a mark, with its saved payment, for an unsigned one', async (t) => {
  const w = await declinedPaymentWorld(t), { db, services: { ops } } = w.h.app, marks = createHandoutMarks({ db, now: Date.now });
  const order = await handOutWithoutGrant(w, 'reader'), lane = () => laneOf(w, order), handed = ops.history(order.id).find(({ type }) => type === 'payment_handoff');
  const undo = (work) => assert.throws(() => transaction(db, () => { work(); throw new Error('undo'); }), /^Error: undo$/);
  const event = (type, data = {}) => ops.record(order.id, type, data);
  // Puts the handout behind everything saved so far, as if the events before it had been there first. The numbers stay without a gap.
  const handOutLast = () => {
    const place = db.prepare('UPDATE operation_events SET seq=? WHERE operation_id=? AND seq=?'), saved = ops.history(order.id).length;
    const { seq } = db.prepare("SELECT seq FROM operation_events WHERE operation_id=? AND type='payment_handoff'").get(order.id);
    place.run(saved + 1, order.id, seq);
    for (let next = seq + 1; next <= saved + 1; next += 1) place.run(next - 1, order.id, next);
  };
  assert.equal(lane(), 'unknown', 'no mark');
  assert.equal(marks.mark(order.id), null, 'no mark joins a handout');
  assert.deepEqual(typesOf(w, order), ['payment_handoff']);
  undo(() => { assert.equal(marks.ungranted(order.id), true); assert.deepEqual([lane(), typesOf(w, order)], ['unknown', ['payment_handoff']], 'without a mark nothing is saved'); });
  undo(() => { event('payment_handout_marked', { markId: 'first' }); handOutLast(); assert.equal(lane(), 'unsigned');
    assert.deepEqual([marks.ungranted(order.id), marks.ungranted(order.id)], [true, true]);
    assert.deepEqual([lane(), typesOf(w, order)], ['unknown', ['payment_handout_marked', 'payment_handoff', 'payment_handout_ungranted']], 'saved once'); });
  undo(() => { event('payment_handout_marked', { markId: 'first' }); handOutLast(); marks.close(order.id);
    assert.deepEqual([marks.ungranted(order.id), lane()], [false, 'unsigned'], 'closed for a cancel'); });
  undo(() => { event('payment_handout_marked', { markId: 'late' }); assert.equal(lane(), 'unknown', 'a mark after the handout'); });
  undo(() => { event('payment_handout_marked', { markId: 'first' }); handOutLast(); assert.equal(lane(), 'unsigned', 'a mark before the handout');
    assert.deepEqual(['first', 'other', undefined].map((id) => marks.grantable(order.id, id)), [true, false, false]);
    db.exec(`DELETE FROM write_coordinates WHERE operation_id='${order.id}'`); assert.equal(lane(), 'unknown', 'no saved payment'); });
  undo(() => { event('payment_handout_ungranted'); event('payment_handout_marked', { markId: 'first' }); handOutLast(); assert.equal(lane(), 'unknown', 'asked without a grant before the mark'); });
  undo(() => { event('payment_handout_marked', { markId: 'first' }); event('payment_handout_ungranted'); handOutLast(); assert.equal(lane(), 'unknown', 'asked without a grant after the mark'); });
  undo(() => { event('payment_handout_marked', { markId: 'first' }); handOutLast(); event('payment_handoff', handed.data); assert.equal(lane(), 'unknown', 'two handouts'); });
  undo(() => { event('payment_handout_marked', { markId: 'first' }); event('payment_handout_closed'); handOutLast();
    assert.deepEqual([lane(), marks.grantable(order.id, 'first')], ['unsigned', false], 'a closed mark'); });
  undo(() => { event('payment_handout_marked', { markId: 'first' }); event('payment_handout_closed'); event('payment_handout_marked', { markId: 'second' }); handOutLast();
    assert.deepEqual(['first', 'second'].map((id) => marks.grantable(order.id, id)), [false, true], 'a mark after the close'); });
  undo(() => { db.exec(`UPDATE operation_events SET data='unreadable' WHERE operation_id='${order.id}' AND type='payment_handoff'`); assert.equal(lane(), 'unknown', 'a handout whose data cannot be read'); });
});

test('the store ends a payment without a grant only behind a closed mark, and takes no grant for one', async (t) => {
  const w = await declinedPaymentWorld(t), order = await approved(w, 'store'), { db, services: { ops } } = w.h.app, marks = createHandoutMarks({ db, now: Date.now });
  await handoffInChild(t, w, order, { stop: 'handed-out' });
  const cancel = () => ops.transition(order.id, 'payment_handoff', 'cancelled', { data: { reason: 'TEST' } }), unproven = /native_payment_cancel_unproven/;
  const undo = (work) => assert.throws(() => transaction(db, () => { work(); throw new Error('undo'); }), /^Error: undo$/);
  const event = (type) => ops.record(order.id, type, {});
  const grant = () => {
    const { capabilityHash, expiresAt } = w.h.app.services.switchOn.routeInputs.portal.relayAccess.mint({ operationId: order.id, phases: ['bind'] });
    return db.prepare(`INSERT INTO signed_relay_grants (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at)
      SELECT ?, id, account_id, json_extract(terms, '$.buyer.wallet'), 'pay', (SELECT payload_hash FROM write_coordinates WHERE operation_id = id), 'handoff', ? FROM operations WHERE id = ?`)
      .run(capabilityHash, Date.parse(expiresAt), order.id).changes;
  };
  assert.throws(cancel, unproven, 'an open mark');
  undo(() => assert.equal(grant(), 1));
  marks.close(order.id);
  marks.close(order.id);
  assert.deepEqual(typesOf(w, order), ['payment_handout_marked', 'payment_handoff', 'payment_handout_closed'], 'closed once');
  assert.throws(grant, /payment_handout_closed/);
  for (const [name, change] of Object.entries({
    'asked without a grant': () => event('payment_handout_ungranted'),
    'another handout': () => event('payment_handoff'),
    'a later mark': () => event('payment_handout_marked'),
    'a first mark after the handout, then closed': () => {
      db.exec(`DELETE FROM operation_events WHERE operation_id='${order.id}' AND type='payment_handout_marked'`);
      for (const type of ['payment_handout_marked', 'payment_handout_closed']) event(type);
      assert.deepEqual(typesOf(w, order), ['payment_handoff', 'payment_handout_closed', 'payment_handout_marked', 'payment_handout_closed']);
    },
    'a reported payment': () => db.exec(`UPDATE write_coordinates SET reported_tx_hash='${'a'.repeat(64)}' WHERE operation_id='${order.id}'`),
    'another amount': () => db.exec(`UPDATE write_coordinates SET amount_os='1' WHERE operation_id='${order.id}'`),
    'no saved payment': () => db.exec(`DELETE FROM write_coordinates WHERE operation_id='${order.id}'`),
    'no mark': () => db.exec(`DELETE FROM operation_events WHERE operation_id='${order.id}' AND type='payment_handout_marked'`),
  })) undo(() => { change(); assert.throws(cancel, unproven, name); });
  assert.equal(cancel().status, 'cancelled');
});
