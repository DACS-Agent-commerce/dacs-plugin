// A close against another process on the same files: only one of a relay step and the close wins, and a crash frees nothing.
import './helpers/lift-purchase-hold.mjs';
import { transport, holdNext } from './helpers/signed-transport-calls.mjs';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from '@kynesyslabs/dacs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { transaction } = await import('../src/store/database.mjs');
const { clientLaneReader } = await import('../src/sdk/switch-on.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { endCancelled, ownEntry, recordOf, relayPayment, stoppedPayment } = await import('./helpers/payment-close-world.mjs');

const CHILD = fileURLToPath(new URL('./helpers/payment-close-child.mjs', import.meta.url)), LEASE = 'ab'.repeat(16), HASH = 'e5'.repeat(32), LIMIT = { timeout: 180_000 };
const refusedClose = { error: 'payment_close_refused', message: 'This payment is still unresolved. The wallet remains held.' }, refusedRelay = { error: 'relay_access_denied', message: 'relay access denied' };
const held = { code: 'payment_close_refused' }, unproven = /native_payment_cancel_unproven/;
beforeEach(() => { transport.calls.length = 0; transport.gate = null; });

// Another process on the store at `path`. `ask` sends a command and gives its answer, or its pause; `next()` is the answer after `go()`.
async function worker(t, path, at) {
  const child = spawn(process.execPath, [CHILD, path, String(at)], { stdio: ['pipe', 'pipe', 'inherit'] }), gone = once(child, 'exit');
  t.after(async () => { child.kill('SIGKILL'); await gone; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function next() {
    const { value, done } = await lines.next();
    assert.ok(!done, 'the other process ended without an answer');
    return JSON.parse(value);
  }
  const write = text => child.stdin.write(text + '\n'), go = () => write('go');
  const ask = (command, input = {}, pause) => { write(JSON.stringify({ command, pause, ...input })); return next(); };
  assert.deepEqual(await next(), { answer: 'ready' });
  return { ask, go, next, gone, async resume() { go(); return next(); } };
}
// What is committed, read on a connection made for this one look.
function committed(path, id) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const grant = db.prepare("SELECT capability_hash AS key, lane_stage AS stage, expires_at AS expires, lease_hash AS lease FROM signed_relay_grants WHERE operation_id=? AND kind='pay'").get(id);
    const count = (sql, value) => db.prepare(sql).get(value).n;
    return { closed: grant.expires === 0, lease: grant.lease, stage: grant.stage, capability: count('SELECT count(*) AS n FROM relay_capabilities WHERE capability_hash=?', grant.key),
      admissions: count('SELECT count(*) AS n FROM signed_relay_auth WHERE capability_hash=?', grant.key), marks: count("SELECT count(*) AS n FROM operation_events WHERE operation_id=? AND type='payment_close_checked'", id),
      status: db.prepare('SELECT status FROM operations WHERE id=?').get(id).status };
  } finally { db.close(); }
}

// A payment behind the relay with a second process that holds the page's live access. `signed(body)` is that wallet's next request.
async function raced(t) {
  const r = await relayPayment(t), { s, p, id } = r, path = s.w.db.location(), address = s.wallet.address, seen = () => committed(path, id);
  const other = () => worker(t, path, s.clock.now()), older = await other();
  const signed = body => ({ request: { body, rawBody: JSON.stringify(body), headers: s.header() } });
  assert.deepEqual(await older.ask('admit', { capability: p.relay.capability, wallet: address }), { answer: true });
  return { ...r, older, other, seen, path, bind: () => signed({ phase: 'bind', address }), signature: () => signed({ phase: 'signature', address, binding: {}, transfer: p.transfer }) };
}
const OPEN = { closed: false, lease: null, stage: 'signed', capability: 1, marks: 0, status: 'payment_handoff' }, CLOSED = { ...OPEN, closed: true, capability: 0 };

test('W10 a queued old bind loses to closure', LIMIT, async t => {
  for (const kind of ['bind', 'signature']) {
    const r = await raced(t), { p, older, seen, parts, id } = r;
    assert.equal((await p.steps.bind()).status, 200);
    assert.deepEqual(await older.ask('request', r.bind()), { answer: 'bind' }, 'control: the other process admits a request on this access');
    assert.deepEqual(seen(), { ...OPEN, admissions: 2 });
    const input = await r.input(), calls = transport.calls.length;
    assert.deepEqual(await older.ask('request', r[kind](), { on: 'time read', nth: 2 }), { paused: 'time read' }, 'past its live check and before its transaction');
    assert.equal(parts().closePayment(input), 'closed', 'a further bind alone still lets the payment close');
    assert.deepEqual(seen(), { ...CLOSED, admissions: 2 });
    assert.deepEqual(await older.resume(), refusedRelay, `the queued ${kind}`);
    for (const command of ['mint', 'mintAlone']) {
      const { error, message } = await older.ask(command, { operationId: id });
      assert.deepEqual([error, message], ['ERR_SQLITE_ERROR', 'signed_payment_closed'], command);
    }
    const reopened = await older.ask('sql', { text: "UPDATE signed_relay_grants SET expires_at=9999999999999 WHERE kind='pay'" });
    assert.deepEqual([reopened.error, reopened.message], ['ERR_SQLITE_ERROR', 'signed payment holder is fixed']);
    assert.deepEqual(seen(), { ...CLOSED, admissions: 2 });
    assert.equal(transport.calls.length, calls, 'nothing was forwarded');
  }

  // A close that has written and not committed is no close.
  const r = await raced(t), { p, older, seen, parts, s } = r;
  await p.steps.bind();
  const input = await r.input();
  assert.deepEqual(await older.ask('close', { input }, { on: 'capability deleted', kill: true }), { paused: 'capability deleted' });
  await older.gone;
  assert.deepEqual(seen(), { ...OPEN, admissions: 1 }, 'both writes are gone together');
  assert.throws(() => transaction(s.w.db, () => parts().closePayment({ ...input, step: 'finish' })), held);
  assert.equal((await p.steps.bind()).status, 200, 'the page still has its access');
});

test('W11 a lease and closure cannot both win', LIMIT, async t => {
  // The lease is written and not committed when the close begins: the close waits for it and then refuses.
  const first = await raced(t), closer = await first.other(), input = await first.input();
  await first.older.ask('request', first.bind());
  await first.older.ask('request', first.signature());
  assert.deepEqual(await first.older.ask('lease', { leaseId: LEASE }, { on: 'grant written' }), { paused: 'grant written' });
  assert.deepEqual(first.seen(), { ...OPEN, admissions: 2 });
  const waiting = closer.ask('close', { input });
  assert.deepEqual(await first.older.resume(), { answer: 'leased' });
  assert.deepEqual(await waiting, refusedClose);
  const leased = { ...OPEN, lease: sha256Hex(LEASE), admissions: 2 };
  assert.deepEqual(first.seen(), leased);
  assert.deepEqual(await closer.ask('close', { input }), refusedClose, 'the lease bars the close for good, whoever got its answer');
  assert.deepEqual(first.seen(), leased);

  // The close is written and not committed when the lease comes: the lease waits for it and is then refused.
  const second = await raced(t), closing = await second.other(), asked = await second.input();
  await second.older.ask('request', second.bind());
  await second.older.ask('request', second.signature());
  assert.deepEqual(await closing.ask('close', { input: asked }, { on: 'grant written' }), { paused: 'grant written' });
  const late = second.older.ask('lease', { leaseId: LEASE });
  assert.deepEqual(await closing.resume(), { answer: 'closed' });
  assert.deepEqual(await late, refusedRelay);
  assert.deepEqual(second.seen(), { ...CLOSED, admissions: 2 });
  assert.deepEqual(await second.older.ask('lease', { leaseId: LEASE }), refusedRelay);
  const direct = await second.older.ask('sql', { text: `UPDATE signed_relay_grants SET lease_hash='${HASH}' WHERE kind='pay'` });
  assert.match(direct.message, /signed payment holder/, 'the store refuses the write without the live check too');
  assert.deepEqual(second.seen(), { ...CLOSED, admissions: 2 });

  // A real lease through the relay: the close loses while its answer is on the way, and while the confirmation is.
  const { s, p, parts, input: ask, id } = await relayPayment(t), question = await ask();
  const bound = await p.steps.bind();
  let gate = holdNext(), answer = p.steps.signature(bound.body.binding, p.transfer);
  await gate.reached;
  gate.open();
  p.leaseId = (await answer).body.leaseId;
  assert.throws(() => parts().closePayment(question), held);
  gate = holdNext();
  answer = p.steps.confirm(p.tx);
  await gate.reached;
  const during = recordOf(s.w.db);
  assert.throws(() => parts().closePayment(question), held, 'with its confirmation on the way to the node');
  assert.equal(recordOf(s.w.db), during);
  gate.open();
  assert.equal((await answer).status, 200);
  assert.deepEqual([parts().grant(id).confirmed_hash, parts().status(id)], [p.tx.hash, 'payment_handoff']);

  // The close wins while the source works on the signature request: the relay gives no lease out.
  const last = await relayPayment(t), lastInput = await last.input(), opened = await last.p.steps.bind();
  gate = holdNext();
  answer = last.p.steps.signature(opened.body.binding, last.p.transfer);
  await gate.reached;
  assert.equal(last.parts().closePayment(lastInput), 'closed');
  gate.open();
  assert.deepEqual(await answer, { status: 500, body: { error: 'network_binding_unavailable', message: 'native transport binding failed or its outcome is unknown; nothing is retried' } });
  assert.equal(last.parts().grant(last.id).lease_hash, null);
  assert.equal((await last.p.steps.confirm(last.p.tx)).status, 403);
});

test('W12 a crash never makes closure a release', LIMIT, async t => {
  const w = await stoppedPayment(t), { purchase, second, id, clock, opened, held: { transport: source }, payload, buyer } = w;
  w.bind();
  const path = opened.db.location(), seen = () => committed(path, id), input = await w.input();
  const stays = async (note, expected) => {
    assert.deepEqual(seen(), { ...expected, admissions: 1 }, note);
    w.reopen();
    await assert.rejects(second.submit(), error => error instanceof OperationError && error.code === 'unresolved_payment', note);
  };
  async function dies(command, asked, pause) {
    const other = await worker(t, path, clock.now());
    assert.deepEqual(await other.ask(command, { input: asked }, { ...pause, kill: true }), { paused: pause.on });
    await other.gone;
  }
  await dies('close', input, { on: 'grant written' });
  await stays('killed before the close was committed', OPEN);
  await dies('close', input, { on: 'closed' });
  await stays('killed after the close was committed', CLOSED);

  // The source keeps its own entry only on the close's answer. Here the client's own source writes it.
  const cancelled = await source.cancelNativeTransfer({ address: buyer.address, operationId: id, payload, unissued: async () => w.parts().closePayment(input) === 'closed' });
  assert.deepEqual(cancelled, { cancelled: true, claimed: null });
  await stays('stopped after the source kept its entry', CLOSED);
  const asked = { ...input, ownEntry: ownEntry(w.opened.db, input, clock.now()) };
  assert.equal(w.parts().closePayment(asked), 'closed', 'the same close again, now with the source\'s own entry');
  for (const on of ['marked', 'ended']) {
    await dies('finish', asked, { on });
    await stays(`killed inside the status transaction (${on})`, CLOSED);
  }

  const { run, one } = w.parts(), { link_challenge_id: link } = one('SELECT link_challenge_id FROM wallets WHERE address=?', buyer.address);
  run('UPDATE wallets SET link_challenge_id=? WHERE address=?', 'linked again', buyer.address);
  for (const step of ['close', 'finish']) {
    const ask = () => w.parts().closePayment({ ...asked, step });
    assert.throws(() => (step === 'finish' ? transaction(w.opened.db, ask) : ask()), held, 'a new link of the same wallet finishes nothing');
  }
  run('UPDATE wallets SET link_challenge_id=? WHERE address=?', link, buyer.address);
  assert.equal(endCancelled(w.parts(), asked).status, 'cancelled');
  assert.throws(() => endCancelled(w.parts(), asked), held, 'one cancellation, once');
  w.reopen();
  assert.deepEqual(seen(), { ...CLOSED, admissions: 1, marks: 1, status: 'cancelled' });
  assert.equal(purchase.status(), 'cancelled');
  await second.submit();
  assert.equal(second.status(), 'awaiting_approval', 'the same wallet buys again');
});

test('W13 a late report or old cancel cannot finish it', LIMIT, async t => {
  const blocked = (w, note) => assert.rejects(w.second.submit(), error => error instanceof OperationError && error.code === 'unresolved_payment', note);
  // A hash that arrives between the close and the cancellation, also one that is taken away again.
  const w = await stoppedPayment(t), { purchase, id, opened } = w;
  w.bind();
  const input = await w.input();
  assert.equal(w.parts().closePayment(input), 'closed');
  await assert.rejects(purchase.report({ txHash: 'not a hash' }));
  const events = opened.ops.history(id).filter(({ type }) => type === 'wallet_hash_unreadable');
  assert.equal(events.length, 1, 'the client keeps that a hash was named');
  assert.throws(() => endCancelled(w.parts(), input), held);
  assert.equal(purchase.status(), 'payment_handoff');
  await blocked(w, 'after a report between the close and the cancellation');
  await purchase.report({ txHash: HASH }).catch(() => {});
  assert.throws(() => endCancelled(w.parts(), input), held);
  await blocked(w, 'after a hash was attached');

  // Direct cancellation without payment_close_checked is still refused by the database trigger (src/store/database.mjs).
  // With signedLane wired as in src/sdk/switch-on.mjs and closePayment omitted, the client cannot finish the closed signed grant.
  // Without signedLane on a source with .rpc, dacs-client src/devnet-demo/issued-readback.mjs:581-585 answers 'unsigned' and
  // dacs-client src/purchases.mjs:2347 records payment_close_checked for open-paid-orders.mjs:33-39 (added since sdk-alpha3).
  const old = await stoppedPayment(t, { web: async ({ world, now }) => ({ protocol: { signedLane: clientLaneReader(createSignedLaneReader({ db: world.db, now })) } }) });
  old.bind();
  const asked = await old.input();
  assert.equal(old.parts().closePayment(asked), 'closed');
  assert.throws(() => old.opened.ops.transition(old.id, old.purchase.status(), 'cancelled', { data: { nonceFence: asked.nonceFence } }), unproven);
  assert.equal((await old.purchase.cancel()).cancelled, false);
  assert.equal(old.purchase.status(), 'payment_uncertain');
  assert.equal(old.opened.ops.history(old.id).filter(({ type }) => type === 'payment_close_checked').length, 0);
  await blocked(old, 'after a cancel without the close\'s mark');
  // The control: after a restart the same buyer's explicit cancellation, with every check, ends it.
  await old.reopen();
  await blocked(old, 'after a restart');
  assert.equal(old.parts().closePayment(asked), 'closed');
  assert.equal(endCancelled(old.parts(), asked).status, 'cancelled');
  await old.second.submit();
  assert.equal(old.second.status(), 'awaiting_approval');
});
