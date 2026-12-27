// A lease that the wallet gives back without using it: the two saved times, their order, and what a grant allows after each.
import { ended, leaseHash, payment } from './helpers/lease-return.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '@kynesyslabs/dacs';
import { openDatabase, transaction } from '../src/store/database.mjs';
import { createLeaseReturn, leaseNeverUsed } from '../src/wallet/lease-return.mjs';
import { AUTH_RETENTION_MS } from '../src/wallet/relay-record.mjs';
import { ID, KEY, UNPROVEN, WALLET, cancel, saveAdmissions, saveEvents, saveGrant, savePurchase, undone } from './helpers/cancel-record-cases.mjs';

const CHILD = fileURLToPath(new URL('./helpers/lease-return-child.mjs', import.meta.url));
const LEASE_ID = '0123456789abcdef0123456789abcdef', LEASE_HASH = sha256Hex(LEASE_ID), HASH = 'c'.repeat(64);
const ASK = { accountId: 'acct-relay', operationId: ID, kind: 'pay' }, LANE = { operationId: ID, kind: 'pay' };
const UNSIGNED = {}, BOUND = { lane_stage: 'signed', first_signed_phase: 'bind', signed_at: 1 }, LEASED = { ...BOUND, lease_hash: LEASE_HASH };
const CONFIRMED = { ...LEASED, confirmed_hash: HASH, confirmed_canonical_hash: HASH };
const refusal = message => ({ code: 'ERR_SQLITE_ERROR', message });
const grantOf = db => db.prepare('SELECT * FROM signed_relay_grants WHERE capability_hash=?').get(KEY);
const timesOf = db => { const { given_back_at: givenBack, lease_ended_at: ended } = grantOf(db); return [givenBack, ended]; };
const statusOf = db => db.prepare('SELECT status FROM operations WHERE id=?').get(ID).status;

/** A handed-out payment whose one grant is `grant` with the admissions `phases`, saved in a file. */
function saved(t, grant = LEASED, phases = grant.lane_stage ? ['bind', 'signature'] : []) {
  const dir = mkdtempSync(join(tmpdir(), 'lease-return-')), path = join(dir, 'purchases.sqlite'), db = openDatabase(path), opened = [db];
  t.after(() => { for (const one of opened) if (one.isOpen) one.close(); rmSync(dir, { recursive: true, force: true }); });
  savePurchase(db);
  saveEvents(db, ['created', 'payment_handoff']);
  saveGrant(db, { expires_at: Date.now() + 600_000, ...grant });
  saveAdmissions(db, phases);
  const reopen = () => { const again = openDatabase(path); opened.push(again); return again; };
  const plain = () => { const again = new DatabaseSync(path); opened.push(again); return again; };
  return { db, path, reopen, plain };
}

/** The client's `giveBackLease` as its contract says: it ends the lease it was asked about, also when it is asked again. */
function standIn(answer = { ended: true }) {
  const asked = [];
  return { asked, giveBackLease: async input => { asked.push(input); return typeof answer === 'function' ? answer(input) : answer; } };
}
const returnsOver = (db, client = standIn(), now = Date.now) => createLeaseReturn({ db, giveBackLease: client.giveBackLease, now });
const closeGrant = db => { db.exec('UPDATE signed_relay_grants SET expires_at=0'); saveEvents(db, [[3, 'payment_close_checked']]); };

test('the two steps save their times in order, and only then the lease counts as never used', async t => {
  const { db, reopen } = saved(t), client = standIn();
  let at = Date.now() - 5_000;
  const returns = returnsOver(db, client, () => at);
  assert.equal(leaseNeverUsed(db, LANE), false);
  assert.deepEqual(returns.giveBack(ASK), { givenBack: true });
  assert.deepEqual([...timesOf(db), grantOf(db).expires_at], [at, null, at]);
  assert.equal(leaseNeverUsed(db, LANE), false);
  assert.deepEqual(client.asked, []);
  const first = at;
  at += 1_000;
  assert.deepEqual(returns.giveBack(ASK), { givenBack: true });
  assert.deepEqual(timesOf(db), [first, null]);
  assert.deepEqual(await returns.endLease(ASK), { ended: true });
  assert.deepEqual(client.asked, [{ address: WALLET, leaseHash: LEASE_HASH }]);
  assert.deepEqual(timesOf(db), [first, at]);
  assert.equal(leaseNeverUsed(db, LANE), true);
  at += 1_000;
  assert.deepEqual(await returns.endLease(ASK), { ended: true });
  assert.deepEqual(returns.giveBack(ASK), { givenBack: true });
  assert.equal(client.asked.length, 1);
  db.close();
  const again = reopen();
  assert.deepEqual(timesOf(again), [first, first + 1_000]);
  assert.equal(leaseNeverUsed(again, LANE), true);
});

test('the saved lease hash is the one the client is asked about: the hash of the lease id as text', t => {
  assert.equal(LEASE_HASH, sha256Hex(Buffer.from(LEASE_ID, 'utf8')));
  assert.notEqual(LEASE_HASH, sha256Hex(Buffer.from(LEASE_ID, 'hex')));
  t.diagnostic(LEASE_HASH);
});

test('a clock that was set back keeps the order of the two times', async t => {
  const { db } = saved(t, { ...LEASED, signed_at: 1_000 }, [['bind', { admitted_at: 1_000 }], ['signature', { admitted_at: 1_000 }]]);
  let at = 500;
  const returns = returnsOver(db, standIn(), () => at);
  assert.deepEqual(returns.giveBack(ASK), { givenBack: true });
  assert.deepEqual(timesOf(db), [1_000, null]);
  at = 200;
  assert.deepEqual(await returns.endLease(ASK), { ended: true });
  assert.deepEqual(timesOf(db), [1_000, 1_000]);
});

test('a lease with a saved confirmation or send is not given back', async t => {
  for (const [name, grant, phases] of [['a confirmation', CONFIRMED, ['bind', 'signature', 'confirmTx']], ['a confirmation whose admissions are gone', CONFIRMED, []],
    ['a send', CONFIRMED, ['bind', 'signature', 'confirmTx', 'broadcast', 'broadcastTx']], ['an admitted confirmation alone', LEASED, ['bind', 'signature', 'confirmTx']]]) {
    await t.test(name, async t => {
      const { db, plain } = saved(t, grant, phases), client = standIn(), returns = returnsOver(db, client), before = grantOf(db);
      assert.deepEqual(returns.giveBack(ASK), { givenBack: false, reason: 'confirmed' });
      assert.deepEqual(await returns.endLease(ASK), { ended: false, reason: 'not-given-back' });
      assert.throws(() => plain().exec('UPDATE signed_relay_grants SET given_back_at=5,expires_at=5'), refusal('lease_return_refused'));
      assert.deepEqual(grantOf(db), before);
      assert.deepEqual(client.asked, []);
      assert.equal(leaseNeverUsed(db, LANE), false);
    });
  }
});

test('a grant without a lease is given back too, and there is no lease to end', async t => {
  for (const [name, grant, phases] of [['unsigned', UNSIGNED, []], ['bound', BOUND, ['bind']]]) {
    await t.test(name, async t => {
      const { db, plain } = saved(t, grant, phases), client = standIn(), returns = returnsOver(db, client);
      assert.equal(leaseNeverUsed(db, LANE), true);
      assert.deepEqual(returns.giveBack(ASK), { givenBack: true });
      assert.deepEqual(await returns.endLease(ASK), { ended: false, reason: 'never-leased' });
      assert.throws(() => plain().exec('UPDATE signed_relay_grants SET lease_ended_at=9999999999999'), refusal('lease_return_refused'));
      assert.throws(() => plain().prepare('UPDATE signed_relay_grants SET lease_hash=?').run(LEASE_HASH), refusal('lease_return_refused'));
      assert.deepEqual(client.asked, []);
      assert.equal(leaseNeverUsed(db, LANE), true);
    });
  }
});

test('a grant with an admitted signature request is given back once its lease hash is saved', async t => {
  for (const kind of ['pay', 'create']) await t.test(kind, async t => {
    const { db, plain } = saved(t, { ...BOUND, kind, issuer: kind === 'pay' ? 'handoff' : 'claim' }, ['bind', 'signature']), client = standIn(), returns = returnsOver(db, client);
    const ask = { ...ASK, kind }, before = grantOf(db);
    assert.equal(leaseNeverUsed(db, { ...LANE, kind }), true);
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.deepEqual(returns.giveBack(ask), { givenBack: false, reason: 'lease-pending' });
      assert.deepEqual(await returns.endLease(ask), { ended: false, reason: 'not-given-back' });
      assert.deepEqual(grantOf(db), before);
    }
    assert.deepEqual(client.asked, []);
    plain().prepare('UPDATE signed_relay_grants SET lease_hash=?').run(LEASE_HASH);
    assert.equal(leaseNeverUsed(db, { ...LANE, kind }), false);
    assert.deepEqual(returns.giveBack(ask), { givenBack: true });
    assert.deepEqual(await returns.endLease(ask), { ended: true });
    assert.deepEqual(client.asked, [{ address: WALLET, leaseHash: LEASE_HASH }]);
    assert.equal(leaseNeverUsed(db, { ...LANE, kind }), true);
  });
});

test('nothing is saved for another account, another lane, a closed grant or inside another transaction', async t => {
  const { db } = saved(t, BOUND, ['bind']), client = standIn(), returns = returnsOver(db, client), before = grantOf(db);
  for (const change of [{ accountId: 'other' }, { operationId: 'other' }, { kind: 'create' }]) {
    assert.deepEqual(returns.giveBack({ ...ASK, ...change }), { givenBack: false, reason: 'grant-unreadable' });
    assert.deepEqual(await returns.endLease({ ...ASK, ...change }), { ended: false, reason: 'grant-unreadable' });
  }
  for (const input of [undefined, {}, { ...ASK, kind: 'other' }, { ...ASK, operationId: '' }, { ...ASK, accountId: 5 }]) {
    assert.throws(() => returns.giveBack(input), TypeError);
    await assert.rejects(returns.endLease(input), TypeError);
  }
  transaction(db, () => assert.throws(() => returns.giveBack(ASK), /lease_return_misplaced/));
  assert.deepEqual(grantOf(db), before);
  db.exec('UPDATE signed_relay_grants SET expires_at=0');
  assert.deepEqual(returns.giveBack(ASK), { givenBack: false, reason: 'closed' });
  assert.deepEqual(timesOf(db), [null, null]);
  assert.deepEqual(client.asked, []);
  for (const parts of [undefined, {}, { db }, { db, giveBackLease: null }, { db, giveBackLease() {}, now: 5 }]) assert.throws(() => createLeaseReturn(parts), TypeError);
});

test('any other answer of the client leaves the lease held', async t => {
  const { db } = saved(t);
  assert.deepEqual(returnsOver(db).giveBack(ASK), { givenBack: true });
  const before = grantOf(db);
  const answers = [...['in-use', 'signed', 'lane-busy', 'unreadable'].map(reason => [{ ended: false, reason }, reason]),
    [() => undefined, 'unknown'], ...[null, true, {}, [], 'ended', { ended: 'true' }, { ended: 1 }, { ended: true, reason: 'in-use' }, { ended: false }, { ended: false, reason: 'other' }].map(answer => [answer, 'unknown']),
    [() => { throw new Error('no answer'); }, 'unknown']];
  for (const [answer, reason] of answers) {
    assert.deepEqual(await returnsOver(db, standIn(answer)).endLease(ASK), { ended: false, reason });
    assert.deepEqual(grantOf(db), before);
    assert.equal(leaseNeverUsed(db, LANE), false);
  }
  assert.deepEqual(await returnsOver(db).endLease(ASK), { ended: true });
});

test('the client is asked only after the first time is saved, and a row that changed meanwhile is not ended', async t => {
  const { db, reopen } = saved(t), early = standIn();
  assert.deepEqual(await returnsOver(db, early).endLease(ASK), { ended: false, reason: 'not-given-back' });
  assert.deepEqual(early.asked, []);
  returnsOver(db).giveBack(ASK);
  const other = reopen();
  const seen = standIn(() => { assert.equal(other.prepare('SELECT given_back_at IS NOT NULL AS saved FROM signed_relay_grants').get().saved, 1); return { ended: true }; });
  assert.deepEqual(await returnsOver(db, seen).endLease(ASK), { ended: true });
  assert.equal(seen.asked.length, 1);

  const second = saved(t);
  returnsOver(second.db).giveBack(ASK);
  const replaced = standIn(() => {
    for (const { name } of second.db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='signed_relay_grants'").all()) second.db.exec(`DROP TRIGGER ${name}`);
    second.db.prepare('UPDATE signed_relay_grants SET lease_hash=?').run('d'.repeat(64));
    return { ended: true };
  });
  assert.deepEqual(await returnsOver(second.db, replaced).endLease(ASK), { ended: false, reason: 'grant-unreadable' });
  assert.deepEqual(timesOf(second.db)[1], null);
});

test('after giving back, a plain connection saves no later request, lease, confirmation or other use', async t => {
  const steps = {
    bind: db => saveOne(db, 'bind'), signature: db => saveOne(db, 'signature'), confirmTx: db => saveOne(db, 'confirmTx'),
    broadcast: db => saveOne(db, 'broadcast'), broadcastTx: db => saveOne(db, 'broadcastTx'),
    lease: db => db.prepare('UPDATE signed_relay_grants SET lease_hash=?').run(LEASE_HASH),
    signing: db => db.exec("UPDATE signed_relay_grants SET lane_stage='signed',first_signed_phase='bind',signed_at=1"),
    confirmation: db => db.prepare('UPDATE signed_relay_grants SET confirmed_hash=?,confirmed_canonical_hash=?').run(HASH, HASH),
    'a longer expiry': db => db.exec('UPDATE signed_relay_grants SET expires_at=expires_at+1'),
  };
  const saveOne = (db, phase) => db.prepare('INSERT INTO signed_relay_auth VALUES (?,?,?,?,?)').run(sha256Hex('late-' + phase), KEY, HASH, phase, 2);
  const lanes = [['unsigned', UNSIGNED, [], Object.keys(steps)], ['bound', BOUND, ['bind'], Object.keys(steps).filter(name => name !== 'signing')],
    ['leased', LEASED, ['bind', 'signature'], ['bind', 'confirmTx', 'broadcast', 'broadcastTx', 'confirmation', 'a longer expiry']]];
  for (const kind of ['pay', 'create']) for (const [lane, grant, phases, names] of lanes) await t.test(`${kind}, ${lane}`, t => {
    const { db, plain } = saved(t, { ...grant, kind, issuer: kind === 'pay' ? 'handoff' : 'claim' }, phases), raw = plain();
    // Each step is one that the grant takes before it is given back.
    for (const name of names) undone(raw, () => steps[name](raw));
    assert.deepEqual(returnsOver(db).giveBack({ ...ASK, kind }), { givenBack: true });
    const before = grantOf(raw), admitted = raw.prepare('SELECT count(*) AS n FROM signed_relay_auth').get().n;
    for (const name of names) assert.throws(() => steps[name](raw), error => ['lease_given_back', 'lease_return_refused'].includes(error.message), name);
    assert.deepEqual(grantOf(raw), before);
    assert.equal(raw.prepare('SELECT count(*) AS n FROM signed_relay_auth').get().n, admitted);
  });
});

test('a plain connection cannot set the times in another order, twice, back, or with another change', async t => {
  const past = Date.now() - 10_000;
  await t.test('before giving back', t => {
    const { db, plain } = saved(t), raw = plain(), before = grantOf(db);
    for (const set of ['lease_ended_at=5', 'given_back_at=5,lease_ended_at=6,expires_at=5', 'given_back_at=5', 'given_back_at=5,expires_at=6', 'given_back_at=5,expires_at=0',
      "given_back_at='x',expires_at=5", 'given_back_at=0,expires_at=0', `given_back_at=5,expires_at=5,lease_hash='${HASH}'`, `given_back_at=5,expires_at=5,confirmed_hash='${HASH}'`,
      "given_back_at=5,expires_at=5,account_id='other'"]) assert.throws(() => raw.exec('UPDATE signed_relay_grants SET ' + set), { code: 'ERR_SQLITE_ERROR' }, set);
    assert.deepEqual(grantOf(db), before);
    raw.exec('UPDATE signed_relay_grants SET given_back_at=5,expires_at=5');
  });
  await t.test('a time before the signing', t => {
    const { db, plain } = saved(t, { ...LEASED, signed_at: 6 }), raw = plain();
    assert.throws(() => raw.exec('UPDATE signed_relay_grants SET given_back_at=5,expires_at=5'), refusal('lease_return_refused'));
    raw.exec('UPDATE signed_relay_grants SET given_back_at=6,expires_at=5');
    assert.deepEqual(timesOf(db), [6, null]);
  });
  await t.test('after giving back', t => {
    const { db, plain } = saved(t), raw = plain();
    returnsOver(db, standIn(), () => past).giveBack(ASK);
    const before = grantOf(db);
    for (const set of ['given_back_at=NULL', `given_back_at=${past + 1}`, `given_back_at=${past - 1}`, `lease_ended_at=${past - 1}`, "lease_ended_at='x'", `lease_ended_at=${past},expires_at=1`,
      `lease_ended_at=${past},given_back_at=${past - 1}`, 'expires_at=0', `lease_ended_at=${past},expires_at=0`]) assert.throws(() => raw.exec('UPDATE signed_relay_grants SET ' + set), { code: 'ERR_SQLITE_ERROR' }, set);
    assert.deepEqual(grantOf(db), before);
    raw.exec(`UPDATE signed_relay_grants SET lease_ended_at=${past}`);
    const ended = grantOf(db);
    for (const set of ['lease_ended_at=NULL', `lease_ended_at=${past + 1}`, 'given_back_at=NULL,lease_ended_at=NULL', `lease_hash='${HASH}'`]) {
      assert.throws(() => raw.exec('UPDATE signed_relay_grants SET ' + set), { code: 'ERR_SQLITE_ERROR' }, set);
    }
    assert.deepEqual(grantOf(db), ended);
    raw.exec('UPDATE signed_relay_grants SET expires_at=0');
  });
});

test('a grant that was given back is neither removed nor replaced, and its purchase gets no other one', async t => {
  for (const [name, grant] of [['unsigned pay', UNSIGNED], ['leased pay', LEASED], ['leased create', { ...LEASED, kind: 'create', issuer: 'claim' }]]) await t.test(name, t => {
    const { db, plain } = saved(t, grant), raw = plain(), kind = grant.kind ?? 'pay', other = 'e'.repeat(64);
    const fields = { kind, issuer: grant.issuer ?? 'handoff' };
    saveGrant(raw, { ...fields, capability_hash: other, operation_id: 'elsewhere' });
    returnsOver(db).giveBack({ ...ASK, kind });
    const before = grantOf(db);
    raw.exec('PRAGMA foreign_keys = OFF');
    assert.throws(() => raw.prepare('DELETE FROM signed_relay_grants WHERE capability_hash=?').run(KEY), { code: 'ERR_SQLITE_ERROR' });
    assert.throws(() => saveGrant(raw, { ...fields, capability_hash: 'f'.repeat(64) }), refusal('lease_given_back'));
    assert.throws(() => raw.prepare(`INSERT OR REPLACE INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at)
      SELECT capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,99 FROM signed_relay_grants WHERE capability_hash=?`).run(KEY), { code: 'ERR_SQLITE_ERROR' });
    assert.throws(() => raw.prepare('UPDATE OR REPLACE signed_relay_grants SET capability_hash=? WHERE capability_hash=?').run(KEY, other), { code: 'ERR_SQLITE_ERROR' });
    assert.throws(() => raw.prepare('UPDATE OR REPLACE signed_relay_grants SET operation_id=? WHERE capability_hash=?').run(ID, other), refusal('lease_given_back'));
    assert.throws(() => saveGrant(raw, { ...fields, capability_hash: 'f'.repeat(64), operation_id: 'third', given_back_at: 5 }), refusal('lease_given_back'));
    assert.deepEqual(grantOf(db), before);
  });
});

test('a payment closes and ends as cancelled with both times and with neither of them alone', async t => {
  const { db, plain } = saved(t), returns = returnsOver(db), raw = plain();
  const closing = () => undone(raw, () => { closeGrant(raw); cancel(raw); return statusOf(raw); });
  assert.throws(closing, refusal('signed payment holder cannot close'));
  returns.giveBack(ASK);
  assert.throws(closing, refusal('signed payment holder cannot close'));
  assert.throws(() => cancel(raw), UNPROVEN);
  await returns.endLease(ASK);
  assert.throws(() => cancel(raw), UNPROVEN);
  assert.equal(closing(), 'cancelled');
  assert.equal(statusOf(raw), 'payment_handoff');
});

test('a payment ends as cancelled whatever the clock said when its lease was returned and ended', async t => {
  const day = 86_400_000;
  for (const [name, back, end] of [['ahead at both', day, day], ['ahead at the return and right again at the end', day, 0], ['right at the return and ahead at the end', 0, day], ['years ahead', 9_000 * day, 0]]) {
    await t.test(name, async t => {
      const { db, plain } = saved(t), raw = plain();
      let ahead = back;
      const returns = returnsOver(db, standIn(), () => Date.now() + ahead);
      assert.deepEqual(returns.giveBack(ASK), { givenBack: true });
      ahead = end;
      assert.deepEqual(await returns.endLease(ASK), { ended: true });
      const [givenBack, ended] = timesOf(db);
      assert.ok(ended > Date.now() + day / 2 && ended >= givenBack);
      assert.throws(() => cancel(raw), UNPROVEN);
      closeGrant(raw);
      cancel(raw);
      assert.equal(statusOf(raw), 'cancelled');
    });
  }
});

test('the cancellation of a payment with a returned lease compares its whole record', async t => {
  const { db, plain } = saved(t), returns = returnsOver(db);
  returns.giveBack(ASK);
  await returns.endLease(ASK);
  const raw = plain();
  const at = "'2026-11-21T12:00:00.000Z'";
  for (const [name, change] of [['a reported transaction', `INSERT INTO purchase_wallet_reports VALUES ('${ID}',1,'${KEY}','${HASH}',NULL,NULL,${at})`],
    ['a saved signed copy', "UPDATE operation_events SET type='payment_signed_copy_saved' WHERE seq=1"], ['a named transaction', `UPDATE write_coordinates SET reported_tx_hash='${HASH}'`],
    ['a missing event number', 'UPDATE operation_events SET seq=9 WHERE seq=3'], ['no signature admission', "DELETE FROM signed_relay_auth WHERE phase='signature'"],
    ['no admission soon after the signing', 'DELETE FROM signed_relay_auth', Date.now()], ['times that say it was given back before the signing', 'UPDATE signed_relay_grants SET given_back_at=0'],
    ['times that say it ended before it was given back', 'UPDATE signed_relay_grants SET lease_ended_at=given_back_at-1'],
    ['times that are text', "UPDATE signed_relay_grants SET given_back_at='x',lease_ended_at='y'"], ['times with a fraction', 'UPDATE signed_relay_grants SET given_back_at=given_back_at+0.5,lease_ended_at=lease_ended_at+0.5'],
    ['times of which the end is text', "UPDATE signed_relay_grants SET lease_ended_at='y'"], ['a remaining capability',`INSERT INTO relay_capabilities VALUES ('${KEY}','acct-relay','${ID}','${WALLET}','bind',${at},${at})`]]) {
    await t.test(name, () => undone(raw, () => {
      closeGrant(raw);
      if (name === 'a remaining capability') raw.exec('DROP TRIGGER closed_payment_capability_insert');
      if (name.startsWith('no admission')) { raw.exec('DROP TRIGGER signed_payment_fixed; DROP TRIGGER given_back_grant_order'); raw.exec(`UPDATE signed_relay_grants SET signed_at=given_back_at`); }
      if (name.startsWith('times')) raw.exec('DROP TRIGGER signed_payment_fixed; DROP TRIGGER given_back_grant_order; DROP TRIGGER lease_return_evidence; DROP TRIGGER lease_end_once');
      raw.exec(change);
      assert.throws(() => cancel(raw), UNPROVEN);
      assert.equal(statusOf(raw), 'payment_handoff');
    }));
  }
  undone(raw, () => {
    closeGrant(raw);
    assert.ok(grantOf(raw).signed_at < Date.now() - AUTH_RETENTION_MS);
    undone(raw, () => {
      raw.exec('DELETE FROM signed_relay_auth');
      assert.throws(() => cancel(raw), UNPROVEN);
      assert.equal(statusOf(raw), 'payment_handoff');
    });
    cancel(raw);
    assert.equal(statusOf(raw), 'cancelled');
  });
});

/** Starts one process of the helper. `ready` resolves once it waits, and every promise settles when the process ends. */
function start(t, path, step, stop = 'none') {
  const child = spawn(process.execPath, [CHILD, path, step, stop], { stdio: ['pipe', 'pipe', 'pipe'] }), lines = [];
  let errors = '', waiting = null;
  child.stderr.on('data', chunk => { errors += chunk; });
  child.stdin.on('error', () => {});
  createInterface({ input: child.stdout }).on('line', line => { lines.push(line); if (line === 'ready') waiting?.(); });
  const ended = once(child, 'close').then(([code, signal]) => ({ code, signal, lines, errors }));
  const ready = Promise.race([new Promise(resolve => { waiting = resolve; }), ended.then(end => { throw new Error('ended before it was ready: ' + JSON.stringify(end)); })]);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  return { ready, ended, go: () => child.stdin.end('go\n') };
}

test('two processes that run the same step at once save one time and give the same answer', async t => {
  const { path, plain } = saved(t), raw = plain();
  for (const [step, answer, column] of [['giveBack', { givenBack: true }, 'given_back_at'], ['endLease', { ended: true }, 'lease_ended_at']]) {
    const both = [start(t, path, step), start(t, path, step)];
    await Promise.all(both.map(one => one.ready));
    for (const one of both) one.go();
    const ends = await Promise.all(both.map(one => one.ended));
    for (const { code, lines, errors } of ends) {
      assert.equal(code, 0, errors);
      assert.deepEqual(JSON.parse(lines.at(-1)), answer);
    }
    assert.equal(Number.isSafeInteger(grantOf(raw)[column]), true);
  }
  const [givenBack, ended] = timesOf(raw);
  assert.ok(givenBack <= ended);
  assert.equal(leaseNeverUsed(raw, LANE), true);
});

test('a process that ends around either save leaves the wallet held until both times are saved', async t => {
  const { db, path, plain } = saved(t), raw = plain();
  const stopped = async (step, stop) => {
    const one = start(t, path, step, stop);
    await one.ready;
    one.go();
    const { signal, lines, errors } = await one.ended;
    assert.equal(signal, 'SIGKILL', errors);
    return lines.filter(line => line.startsWith('asked')).length;
  };
  const held = () => { assert.equal(leaseNeverUsed(raw, LANE), false); assert.throws(() => undone(raw, () => closeGrant(raw)), refusal('signed payment holder cannot close')); };
  const isNull = () => timesOf(raw).map(time => time === null);
  assert.equal(await stopped('giveBack', 'before-save'), 0);
  assert.deepEqual(isNull(), [true, true]);
  held();
  assert.equal(await stopped('giveBack', 'after-save'), 0);
  assert.deepEqual(isNull(), [false, true]);
  held();
  assert.equal(await stopped('endLease', 'before-save'), 1);
  assert.deepEqual(isNull(), [false, true]);
  held();
  assert.equal(await stopped('endLease', 'after-save'), 1);
  assert.deepEqual(isNull(), [false, false]);
  assert.equal(leaseNeverUsed(raw, LANE), true);
  assert.deepEqual(await returnsOver(db, standIn({ ended: false, reason: 'in-use' })).endLease(ASK), { ended: true });
});

test('the reader answers no for a damaged or missing record', t => {
  const { db, plain } = saved(t), raw = plain();
  for (const { name } of raw.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='signed_relay_grants'").all()) raw.exec(`DROP TRIGGER ${name}`);
  for (const set of ['given_back_at=5', 'lease_ended_at=6', 'given_back_at=6,lease_ended_at=5', "given_back_at='x',lease_ended_at='y'", "given_back_at=5,lease_ended_at=6,lease_hash='x'",
    `given_back_at=5,lease_ended_at=6,confirmed_hash='${HASH}'`, `given_back_at=5,lease_ended_at=6,confirmed_canonical_hash='${HASH}'`, 'lease_hash=NULL,lease_ended_at=6',
    'given_back_at=0,lease_ended_at=6', 'given_back_at=-5,lease_ended_at=6', 'signed_at=6,given_back_at=5,lease_ended_at=6', 'signed_at=0,given_back_at=0,lease_ended_at=6',
    'signed_at=NULL,given_back_at=5,lease_ended_at=6', "signed_at='x',given_back_at=5,lease_ended_at=6"]) {
    undone(raw, () => { raw.exec('UPDATE signed_relay_grants SET ' + set); assert.equal(leaseNeverUsed(raw, LANE), false, set); });
  }
  undone(raw, () => { raw.exec('UPDATE signed_relay_grants SET given_back_at=5,lease_ended_at=6'); saveGrant(raw, { capability_hash: 'e'.repeat(64) }); assert.equal(leaseNeverUsed(raw, LANE), false); });
  undone(raw, () => { raw.exec('UPDATE signed_relay_grants SET given_back_at=5,lease_ended_at=6'); assert.equal(leaseNeverUsed(raw, LANE), true); });
  undone(raw, () => { raw.exec("UPDATE signed_relay_grants SET given_back_at=5,lease_ended_at=6; UPDATE signed_relay_auth SET phase='confirmTx' WHERE phase='signature'"); assert.equal(leaseNeverUsed(raw, LANE), false); });
  assert.equal(leaseNeverUsed(raw, { operationId: 'other', kind: 'pay' }), false);
  db.close();
  assert.equal(leaseNeverUsed(db, LANE), false);
});

test('a confirm request lost before admission leaves the grant eligible for one return', async t => {
  const { w, grant, giveBack, held } = await payment(t), calls = [];
  const answer = await giveBack(request => {
    calls.push(request);
    assert.equal(w.opened.db.isTransaction, false);
    assert.equal(grant().given_back_at, w.clock.now());
    assert.equal(grant().lease_ended_at, null);
    return { ended: false, reason: 'lane-busy' };
  });
  assert.deepEqual(answer, { givenBack: true, ended: false, reason: 'lane-busy' });
  assert.deepEqual(calls, [{ address: w.buyer.address, leaseHash }]);
  await held();
  for (const late of [w.bind, w.signature, () => w.lease('cd'.repeat(16))]) {
    assert.throws(late, { code: 'relay_access_denied', causeCode: 'lease_given_back' });
  }
  const first = grant().given_back_at;
  w.clock.at += 20;
  assert.deepEqual(await giveBack(() => ({ ended: true })), ended);
  assert.deepEqual([grant().given_back_at, grant().lease_ended_at], [first, w.clock.now()]);
  assert.deepEqual(await giveBack(request => calls.push(request)), ended);
  assert.equal(calls.length, 1);
});

test('restart resumes a pending lease end and keeps the original return time', async t => {
  const { w, grant, giveBack, admission, held } = await payment(t);
  assert.deepEqual(await giveBack(() => { throw new Error('answer lost'); }),
    { givenBack: true, ended: false, reason: 'unreadable' });
  const before = grant();
  w.reopen();
  await held();
  const requests = [];
  const relay = admission(async request => { requests.push(request); return { ended: true }; });
  await relay.resumeLeaseReturns();
  await relay.resumeLeaseReturns();
  assert.deepEqual(requests, [{ address: w.buyer.address, leaseHash }]);
  assert.deepEqual({ ...grant() }, { ...before, lease_ended_at: w.clock.now() });
});

test('only an affirmative end answer completes a return', async t => {
  const { giveBack, grant, held } = await payment(t);
  for (const reason of ['signed', 'in-use', 'lane-busy', 'unreadable']) {
    assert.deepEqual(await giveBack(() => ({ ended: false, reason })), { givenBack: true, ended: false, reason });
  }
  for (const value of [undefined, true, { ended: 1 }, { ended: true, reason: 'signed' }, { ended: false, reason: 'other' }, { ended: false, reason: 'signed', extra: true }]) {
    assert.deepEqual(await giveBack(() => value), { givenBack: true, ended: false, reason: 'unreadable' });
    assert.equal(grant().lease_ended_at, null);
  }
  await held();
});

test('a saved confirmation holds the payment and takes precedence over a return', async t => {
  const { w, giveBack, grant, held } = await payment(t), { db } = w.opened;
  const key = grant().capability_hash;
  db.prepare('UPDATE signed_relay_grants SET confirmed_hash=?, confirmed_canonical_hash=? WHERE capability_hash=?')
    .run('aa'.repeat(32), 'bb'.repeat(32), key);
  db.prepare("INSERT INTO signed_relay_auth VALUES (?,?,?,'confirmTx',?)").run('ee'.repeat(32), key, leaseHash, w.clock.now());
  const before = grant(), calls = [];
  await assert.rejects(giveBack(request => calls.push(request)), { code: 'relay_access_denied' });
  assert.deepEqual(calls, []);
  assert.deepEqual(grant(), before);
  await held();
});

test('concurrent client answers use the saved end of the same lease', async t => {
  const { w, giveBack, grant } = await payment(t);
  let reply;
  const waiting = new Promise(resolve => { reply = resolve; });
  const slow = giveBack(() => waiting);
  const pending = grant();
  assert.deepEqual([pending.given_back_at, pending.lease_ended_at], [w.clock.now(), null]);
  w.clock.at += 20;
  const fast = await giveBack(() => ({ ended: true }));
  const saved = grant();
  assert.deepEqual({ ...saved }, { ...pending, lease_ended_at: w.clock.now() });
  w.clock.at += 20;
  reply({ ended: false, reason: 'lane-busy' });
  assert.deepEqual(fast, ended);
  assert.deepEqual(await slow, ended);
  assert.deepEqual(grant(), saved);
});
