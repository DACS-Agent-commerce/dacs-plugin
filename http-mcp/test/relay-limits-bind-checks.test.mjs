// What a bind of the signed relay asks before it marks anything: each saved end of the seller session, and room in the wallet journal.
import test from 'node:test';
import assert from 'node:assert/strict';
await import('./helpers/lift-purchase-hold.mjs');
const { createFlow, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { furtherBuyer, saveRow } = await import('./helpers/more-buyers.mjs');
const { JOURNAL_FULL_CODE, JOURNAL_FULL_RELAY_CAUSE, ROWS_PER_PURCHASE } = await import('../src/wallet/relay-journal-room.mjs');
const { PAYMENT_REPORT_MARGIN_MS, PAYMENT_WINDOW_ENDED } = await import('../src/wallet/signed-relay-admission.mjs');

const refused = (answer, code) => assert.deepEqual([answer.status, answer.body.error], [409, code], JSON.stringify(answer.body));

test('a bind asks each saved end of the seller session', async t => {
  const s = await signedWorld(t), { w } = s, edge = w.clock.now() + PAYMENT_REPORT_MARGIN_MS;
  for (const [name, saved] of Object.entries({ sessionCommandCapability: expiresAt => ({ expiresAt }), sessionDelegation: expiresAt => ({ payload: { expiresAt } }), sessionBegin: expiresAt => ({ scope: { expiresAt } }) })) {
    const buyer = furtherBuyer(s, name), endAt = at => w.db.prepare('UPDATE operations SET state=json_patch(state, ?) WHERE id=?').run(JSON.stringify({ protocol: { [name]: saved(at) } }), name);
    endAt(edge);
    refused(await buyer.bind(), PAYMENT_WINDOW_ENDED);
    assert.deepEqual([buyer.grant().lane_stage, buyer.admissions()], ['unsigned', 0], name);
    endAt(edge + 1);
    assert.equal((await buyer.bind()).status, 200, name);
  }
});

test('a purchase that waits for its Agreement binds only with room for the Agreement and the payment', async t => {
  for (const [maxRecords, status] of [[ROWS_PER_PURCHASE - 1, 409], [ROWS_PER_PURCHASE, 200]]) {
    const s = await signedWorld(t, { journalLimits: { maxRecords } }), create = await createFlow(s), answer = await create.steps.bind();
    assert.equal(answer.status, status, JSON.stringify(answer.body));
    if (status === 409) assert.equal(answer.body.error, JOURNAL_FULL_CODE);
  }
});

test('without a wallet journal a bind and a hand-out are refused and mark nothing', async t => {
  const s = await signedWorld(t, { journalOf: () => null }), { w } = s, create = await createFlow(s), one = (sql, value) => w.db.prepare(sql).get(value);
  refused(await create.steps.bind(), JOURNAL_FULL_CODE);
  assert.equal(one('SELECT lane_stage FROM signed_relay_grants WHERE capability_hash=?', create.relay.capabilityHash).lane_stage, 'unsigned');
  saveRow(w, 'approved', { status: 'approved', protocol: { stage: 'payment', sessionCommandCapability: { expiresAt: w.clock.now() + 3_600_000 } } });
  assert.throws(() => w.admission.preparePaymentGrant({ operationId: 'approved' }), error => error.causeCode === JOURNAL_FULL_RELAY_CAUSE);
  assert.equal(one("SELECT count(*) AS n FROM operation_events WHERE operation_id=? AND type='payment_handout_marked'", 'approved').n, 0);
});
