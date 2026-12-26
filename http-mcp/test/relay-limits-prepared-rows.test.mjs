// Which purchases the room of the relay's wallet journal is kept for: a prepared one until its time ends, a begun one until it is closed.
import test from 'node:test';
import assert from 'node:assert/strict';
await import('./helpers/lift-purchase-hold.mjs');
const { payable, routes, sendCreate, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { furtherBuyer, prepareMany, saveRow } = await import('./helpers/more-buyers.mjs');
const { saveSessionEnd } = await import('./helpers/session-end.mjs');
const { JOURNAL_LIMITS, PURCHASE_EB_BYTES, ROWS_PER_PURCHASE, ROWS_PER_TX, checkJournalRoom } = await import('../src/wallet/relay-journal-room.mjs');

const MINUTE = 60_000;
const start = ({ w }) => checkJournalRoom({ journal: w.journal, db: w.db, phase: 'start', now: w.clock.now });
// More purchases than the byte budget of one namespace holds at their full size.
const MANY = Math.max(480, Math.ceil(JOURNAL_LIMITS.maxTotalBytes / PURCHASE_EB_BYTES) + 4);

test('purchases that nobody signed for keep room for a new purchase only until their time ends', async t => {
  const s = await signedWorld(t, { journalLimits: JOURNAL_LIMITS }), { w } = s;
  w.db.prepare("UPDATE operations SET status='cancelled' WHERE id='purchase'").run();
  prepareMany(w, MANY, { expiresAt: w.clock.now() + 30 * MINUTE });
  assert.deepEqual([start(s).ok, start(s).reason], [false, 'capacity']);
  s.clock.at += 30 * MINUTE;
  const after = start(s);
  assert.deepEqual([after.ok, after.reserved.historyRows, after.reserved.nativeRows], [true, 0, 0]);
});

test('a begun purchase keeps its room after its time ended, until it is closed', async t => {
  const s = await signedWorld(t), { w } = s, past = w.clock.now() - MINUTE;
  w.db.prepare("UPDATE operations SET status='cancelled' WHERE id='purchase'").run();
  const reserved = () => start(s).reserved.historyRows;
  const begun = {
    'a signed Agreement': { protocol: { signatures: { agreement: 'ab' } } },
    'a request given to the server': { protocol: { walletAnchorClaimed: true } },
    'an anchored Agreement': { protocol: { agreement: { hash: 'ab' } } },
    'a seller commitment': { protocol: { commitment: { ref: 'ab' } } },
    'a payment approval that is asked for': { status: 'awaiting_approval' },
    'an approved payment': { status: 'approved' },
    'a payment that may be out': { status: 'payment_uncertain' },
    'a state that cannot be read': { state: '{"protocol":' },
  };
  for (const [name, options] of Object.entries(begun)) {
    const { id } = saveRow(w, name.replaceAll(' ', '-'), { ...options, expiresAt: past });
    assert.ok(reserved() >= ROWS_PER_TX, name);
    w.db.prepare("UPDATE operations SET status='cancelled' WHERE id=?").run(id);
    assert.equal(reserved(), 0, `${name}, closed`);
  }
  const issued = saveRow(w, 'issued', { expiresAt: past }), at = new Date(w.clock.now()).toISOString();
  w.db.prepare(`INSERT INTO agreement_create_deliveries (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at)
    VALUES ('d-issued', ?, 'acct-relay', ?, 'terms', 'kind', x'00', 'hash', '1', 'issued', ?)`).run(issued.id, issued.wallet, at);
  assert.equal(reserved(), 0, 'a stored request that no wallet fetched');
  w.db.prepare("UPDATE agreement_create_deliveries SET state='claimed' WHERE operation_id=?").run(issued.id);
  assert.equal(reserved(), ROWS_PER_PURCHASE, 'a request that a wallet fetched');
});

test('saved write coordinates alone reserve room for an expired pending Agreement', async t => {
  const s = await signedWorld(t), { w } = s;
  w.db.prepare("UPDATE operations SET status='cancelled' WHERE id='purchase'").run();
  const { id, wallet } = saveRow(w, 'coordinates', { status: 'agreement_pending', expiresAt: w.clock.now() - MINUTE });
  const reserved = () => {
    const { historyRows, nativeRows } = start(s).reserved;
    return [historyRows, nativeRows];
  };
  assert.deepEqual(reserved(), [0, 0]);
  w.db.prepare(`INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at)
    VALUES (?, 'dem-transfer', 'demos-testnet', ?, 0, 1, ?, '1', '{}', ?, ?)`).run(id, wallet, w.wallet.address, 'ab'.repeat(32), new Date(w.clock.now()).toISOString());
  assert.deepEqual(reserved(), [ROWS_PER_PURCHASE, 4]);
});

test('a prepared purchase whose time cannot be read keeps its room for a new purchase', async t => {
  const s = await signedWorld(t), { w } = s;
  w.db.prepare("UPDATE operations SET status='cancelled' WHERE id='purchase'").run();
  for (const [index, text] of ['', 'soon', '2020-01-01', '2020-01-01T00:00:00Z'].entries()) {
    saveRow(w, `unread-${index}`, { expiresAt: text });
    assert.equal(start(s).reserved.historyRows, (index + 1) * ROWS_PER_PURCHASE, JSON.stringify(text));
  }
});

test('when the grants cannot be read, every open purchase keeps its whole room', async t => {
  const s = await signedWorld(t), { w } = s, room = () => checkJournalRoom({ journal: w.journal, db: w.db, now: w.clock.now });
  w.db.exec("UPDATE operations SET status='cancelled' WHERE id='purchase'");
  saveRow(w, 'ended', { expiresAt: w.clock.now() });
  saveRow(w, 'paying', { status: 'approved' });
  assert.equal(room().reserved.historyRows, ROWS_PER_TX);
  w.db.exec('ALTER TABLE signed_relay_grants RENAME TO unreadable_grants');
  assert.deepEqual([room().ok, room().reserved.historyRows], [true, ROWS_PER_PURCHASE + ROWS_PER_TX]);
  w.db.exec('ALTER TABLE unreadable_grants RENAME TO signed_relay_grants');
  assert.equal(room().reserved.historyRows, ROWS_PER_TX);
});

test('a buyer whose Agreement is paid gets the payment and binds beside more prepared purchases than the journal holds', async t => {
  const s = await signedWorld(t, { journalLimits: JOURNAL_LIMITS }), create = await sendCreate(s);
  prepareMany(s.w, MANY);
  assert.equal(start(s).ok, false);
  s.w.db.prepare("UPDATE operations SET status='approved' WHERE id='purchase'").run();
  saveSessionEnd(s.w.db, 'purchase');
  // The client double gives no payload out here; the hand-out route asks for the room before it calls the client.
  const post = await routes(t, s, { payload: null }), handed = await post('handoff', { token: 'purchase' });
  assert.equal(handed.status, 200, JSON.stringify(handed.body));
  const payment = await payable(s, create), bound = await payment.steps.bind();
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
});

test('a bind keeps the room of the purchases that have begun, and of no other', async t => {
  // Room for three payments. Behind their hand-outs another write leaves one row less.
  const s = await signedWorld(t, { journalLimits: { maxRecords: 3 * ROWS_PER_TX } }), { w } = s;
  w.db.prepare("UPDATE operations SET status='cancelled' WHERE id='purchase'").run();
  prepareMany(w, 5);
  const first = furtherBuyer(s, 'first'), second = furtherBuyer(s, 'second'), bound = await first.bind();
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  furtherBuyer(s, 'third');
  await w.journal.put('eb/another/p1/signed', { v: 'x' });
  const refused = await second.bind();
  assert.deepEqual([refused.status, refused.body.error, second.grant().lane_stage, second.admissions()], [409, 'journal_capacity', 'unsigned', 0]);
  assert.equal(refused.body.message, "This server can't take new purchases or payments right now because its wallet journal is full or unreadable. No payment was signed or sent. Cancel this purchase, or try again later.");
  w.db.prepare("UPDATE operations SET status='cancelled' WHERE id='third'").run();
  assert.equal((await second.bind()).status, 200);
});

test('the journal query selects only open purchases with and without grant data', async t => {
  const { w } = await signedWorld(t);
  w.db.prepare("UPDATE operations SET status='cancelled' WHERE id='purchase'").run();
  saveRow(w, 'ended', { status: 'settled_verified' });
  saveRow(w, 'open');
  for (const grants of [true, false]) {
    if (!grants) w.db.exec('ALTER TABLE signed_relay_grants RENAME TO unreadable_grants');
    const selected = [];
    const db = { prepare(sql) {
      const statement = w.db.prepare(sql);
      if (!sql.includes('FROM operations')) return statement;
      return { all(...args) {
        const rows = statement.all(...args);
        selected.push(...rows.map(row => row.id));
        return rows;
      } };
    } };
    assert.equal(checkJournalRoom({ db, journal: w.journal, now: w.clock.now }).ok, true);
    assert.deepEqual(selected, ['open']);
  }
});
