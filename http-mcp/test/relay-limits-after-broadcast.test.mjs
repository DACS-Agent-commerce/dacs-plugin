// What the relay answers once a payment's broadcast was admitted: that it was taken and is only read back, whatever time or room is left.
import test from 'node:test';
import assert from 'node:assert/strict';
await import('./helpers/lift-purchase-hold.mjs');
const { payable, sendCreate, sendPayment, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { furtherBuyer, saveRow } = await import('./helpers/more-buyers.mjs');
const { gatedRelay, turns, until } = await import('./helpers/gated-relay.mjs');
const { ROWS_PER_TX, checkJournalRoom } = await import('../src/wallet/relay-journal-room.mjs');
const { transaction } = await import('../src/store/database.mjs');

const MINUTE = 60_000, TAKEN = 'signed_relay_already_forwarded';
const marks = w => w.db.prepare("SELECT count(*) AS n FROM operation_events WHERE operation_id='purchase' AND type='payment_handout_marked'").get().n;

async function paid(t, options) {
  const s = await signedWorld(t, options), payment = await payable(s, await sendCreate(s));
  return { s, payment };
}

// An admission of another buyer sweeps the old ones. The client reads the wall clock, so it may refuse that request afterwards.
async function admitLater(s) {
  const later = furtherBuyer(s, 'later');
  await later.bind();
  assert.equal(later.admissions(), 1);
}

/** Repeats every step. Each names the sent payment. A bind that nothing refuses (`bound`) answers, and the next step names it. */
async function checkTaken({ s, payment }, name, { bound = false } = {}) {
  const sent = s.node.broadcasts.length, { steps } = payment;
  if (bound) assert.equal((await steps.bind()).status, 200, name);
  for (const [step, call] of Object.entries({ ...(!bound && { bind: () => steps.bind() }), signature: () => steps.signature({}, payment.transfer), confirm: () => steps.confirm(payment.tx),
    claim: () => steps.claim(payment.leaseId, payment.tx.hash), broadcast: () => steps.broadcast(payment.confirmation) })) {
    const answer = await call();
    assert.deepEqual([answer.status, answer.body.error], [403, TAKEN], `${name}: ${step}`);
    assert.doesNotMatch(answer.body.message, /nothing was/i);
  }
  assert.equal(s.node.broadcasts.length, sent);
}

test('every further request of a payment that was sent answers that it was taken, within its time, after it and after the sweep', async t => {
  const p = await paid(t), { s } = p;
  await sendPayment(s, p.payment);
  await checkTaken(p, 'within the time', { bound: true });
  s.clock.at += 13 * MINUTE;
  await admitLater(s);
  assert.deepEqual(s.w.db.prepare('SELECT phase FROM signed_relay_auth WHERE capability_hash=?').all(p.payment.relay.capabilityHash).map(({ phase }) => phase), ['broadcastTx']);
  await checkTaken(p, 'after the sweep');
  s.clock.at += 43 * MINUTE;
  await checkTaken(p, 'after the time');
});

test('a payment whose broadcast answer was lost is answered as taken after its time too', async t => {
  const p = await paid(t), { s, payment } = p;
  payment.leaseId = await payment.steps.lease(payment.transfer);
  payment.confirmation = (await payment.steps.confirm(payment.tx)).body;
  assert.equal((await payment.steps.claim(payment.leaseId, payment.tx.hash)).status, 200);
  s.node.mode = 'drop-broadcast';
  await payment.steps.broadcast(payment.confirmation);
  assert.equal(s.node.broadcasts.at(-1).hash, payment.tx.hash);
  s.clock.at += 56 * MINUTE;
  await checkTaken(p, 'after the time');
});

test('a time that ends between the admission of a broadcast and its send is no word that nothing was paid', async t => {
  const { s, payment } = await paid(t);
  payment.leaseId = await payment.steps.lease(payment.transfer);
  const confirmed = await payment.steps.confirm(payment.tx), before = s.node.broadcasts.length;
  assert.equal((await payment.steps.claim(payment.leaseId, payment.tx.hash)).status, 200);
  const admitted = s.w.db.prepare("SELECT count(*) AS n FROM signed_relay_auth WHERE capability_hash=? AND phase='broadcastTx'");
  s.node.during = () => { if (admitted.get(payment.relay.capabilityHash).n === 1) { s.node.during = undefined; s.clock.at += 56 * MINUTE; } };
  const answer = await payment.steps.broadcast(confirmed.body);
  assert.deepEqual([answer.status, answer.body.error, s.node.broadcasts.length], [403, TAKEN, before]);
});

test('a payment that was sent is answered as taken at once while another buyer uses the connection', async t => {
  const { s, payment } = await paid(t);
  await sendPayment(s, payment);
  const g = await gatedRelay(s), other = g.buyer('other');
  g.watch('sent', payment.relay);
  const fence = await g.fence(other.wallet.address), held = other.bind();
  await until('the other bind is under way', () => other.admissions() === 1);
  const answer = await payment.steps.bind();
  assert.deepEqual([answer.status, answer.body.error], [403, TAKEN]);
  await turns(); await fence.release();
  assert.equal((await held).status, 200);
});

test('a request that waited behind the broadcast of its own payment is answered as taken, not as busy', async t => {
  const { s, payment } = await paid(t), g = await gatedRelay(s), other = g.buyer('other');
  g.watch('sent', payment.relay);
  payment.leaseId = await payment.steps.lease(payment.transfer);
  const confirmed = await payment.steps.confirm(payment.tx);
  assert.equal((await payment.steps.claim(payment.leaseId, payment.tx.hash)).status, 200);
  g.hold('sent');
  const sending = payment.steps.broadcast(confirmed.body);
  // The account is proven before the body is read, before the queue and at the turn.
  for (const place of ['before its body', 'before the queue']) {
    await until(`the broadcast proves its account ${place}`, () => g.held('sent'));
    g.answer('sent'); g.hold('sent');
  }
  await until('the broadcast has its turn', () => g.held('sent'));
  const send = g.take('sent'), repeated = payment.steps.bind();
  await until('the repeated bind proves its account', () => g.held('sent'));
  g.answer('sent'); await turns();
  const fence = g.fence(other.wallet.address), waiting = other.bind();
  await until('the other buyer asks', () => g.asked('other') >= 1);
  await turns(); send();
  assert.equal((await sending).status, 200);
  const answer = await repeated;
  assert.deepEqual([answer.status, answer.body.error], [403, TAKEN]);
  await (await fence).release();
  assert.equal((await waiting).status, 200);
});

test('a sent payment is answered as taken when the journal has no room left', async t => {
  const p = await paid(t), { s, payment } = p;
  await sendPayment(s, payment);
  const { usage } = checkJournalRoom({ journal: s.w.journal, db: s.w.db, now: s.clock.now });
  transaction(s.w.db, () => { for (let index = 0; index <= usage.history.freeRows / ROWS_PER_TX; index += 1) saveRow(s.w, `begun-${index}`, { status: 'approved' }); });
  assert.equal(checkJournalRoom({ journal: s.w.journal, db: s.w.db, operationId: 'purchase', phase: 'pay', now: s.clock.now }).ok, false);
  await checkTaken(p, 'without room');
});

test('a sent payment needs no more room, also after the sweep', async t => {
  const { s, payment } = await paid(t), reserved = () => checkJournalRoom({ journal: s.w.journal, db: s.w.db, now: s.clock.now }).reserved.historyRows;
  assert.equal(reserved(), ROWS_PER_TX);
  await sendPayment(s, payment);
  assert.equal(reserved(), 0);
  s.clock.at += 13 * MINUTE;
  await admitLater(s);
  assert.equal(reserved(), ROWS_PER_TX, 'the room of the other buyer alone');
});

test('the hand-out asks for room before it saves its mark, and not for a payment that was handed out', async t => {
  const s = await signedWorld(t), create = await sendCreate(s), { w } = s;
  // Purchases that have begun leave no room for another payment.
  const { maxRecords, rows } = w.journal.usage(() => null), others = Math.ceil((maxRecords - rows.length) / ROWS_PER_TX);
  const fill = () => transaction(w.db, () => { for (let index = 0; index < others; index += 1) saveRow(w, `begun-${index}`, { status: 'approved', wallet: w.wallet.address }); });
  const prepare = () => w.admission.preparePaymentGrant({ operationId: 'purchase' });
  await payable(s, create);
  fill();
  assert.doesNotThrow(prepare, 'a payment that was handed out goes on to the client, which gives nothing out again');
  const before = marks(w);
  w.db.prepare("DELETE FROM signed_relay_grants WHERE operation_id='purchase' AND kind='pay'").run();
  w.db.prepare("DELETE FROM write_coordinates WHERE operation_id='purchase'").run();
  w.db.prepare("DELETE FROM operation_events WHERE operation_id='purchase' AND type='payment_handoff'").run();
  w.db.prepare("UPDATE operations SET status='approved' WHERE id='purchase'").run();
  assert.throws(prepare, error => error.causeCode === 'signed_relay_journal_full');
  assert.equal(marks(w), before, 'a refusal saves no mark');
});
