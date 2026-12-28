// A call for a purchase that waited for the call before it meets the stop, a pause, a hold, a withdrawal and the end of the time to
// approve as a new call does: before anything ends and before the purchase client is asked. The purchase client is the installed one
// behind the mounted routes.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { readsClaimedCreate } = await import('./helpers/switch-on-world.mjs');
const { installedStart } = await import('./helpers/installed-start-world.mjs');
const { challenged, facts, fetched, undecided } = await import('./helpers/sign-repeat-matrix.mjs');
const { createAgreementCreateDelivery } = await import('../src/portal/agreement-create-delivery.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');

const BUSY = ['purchase_busy', 'Another step of this purchase is still running. This request changed nothing. Check the purchase again in a moment.'];
const WAYS = { 'sign step': w => w.post('intent/sign', { intent: w.record().id }), 're-check': w => w.recheck(), 'clicked re-check': w => w.recheck({ resume: true }), 'step-by-step sign': w => w.post('agreement/sign') };
const asked = w => w.submits.length + w.rechecks.length, turn = () => new Promise(resolve => setImmediate(resolve));
const pauseRows = w => w.db.prepare('SELECT * FROM stop_suspensions').all();

/** Another call of the purchase that is with the client until `end()`. */
function running(w) {
  const held = Promise.withResolvers(), call = w.delivery.askClient({ operationId: w.purchase.id, journal: w.opened.journal, ask: () => held.promise, readBack: () => held.promise });
  return { end: () => { held.resolve(); return call; } };
}
/** Asks in one `way` while another call of the purchase runs, and does `during` once that request waits. Resolves to its answer. */
async function waited(w, way, during) {
  const { askClient } = w.delivery, other = running(w), arrived = Promise.withResolvers();
  w.delivery.askClient = args => { arrived.resolve(); return askClient(args); };
  try {
    const answer = way(w);
    assert.equal(await Promise.race([arrived.promise, answer]), undefined, 'the request reached the delivery queue');
    await during(w);
    await other.end();
    return await answer;
  } finally { w.delivery.askClient = askClient; await other.end(); }
}
async function pause(w) {
  w.stopFile.create();
  assert.equal((await w.post('agreement/sign')).error, 'writes_stopped');
  w.stopFile.remove();
  assert.equal(w.paused(), true);
}
const withdraw = async w => assert.equal((await w.post('withdraw-approval')).withdrawn, true);
/** Takes back the pause and the withdrawal of one case, so that the next one starts from the same purchase. */
function again(w) {
  w.db.prepare('DELETE FROM stop_suspensions').run();
  w.db.prepare("UPDATE operations SET withdrawn_at = NULL, status = 'agreement_pending' WHERE id = ?").run(w.purchase.id);
}

test('a pause saved while a call waits refuses it, also after a withdrawal', async t => {
  const w = await installedStart(t);
  await challenged(w);
  const before = await facts(w), calls = asked(w);
  for (const withdrawn of [false, true]) for (const [name, way] of Object.entries(WAYS)) {
    const answer = await waited(w, way, async w => { if (withdrawn) await withdraw(w); await pause(w); });
    assert.equal(answer.error, 'writes_suspended', `${name}, withdrawn: ${withdrawn}`);
    assert.deepEqual([await facts(w), asked(w), w.ended, w.paused()], [before, calls, [], true], `${name}, withdrawn: ${withdrawn}`);
    again(w);
  }
});

test('a stop file that is there after the wait refuses the call and saves the pause', async t => {
  const w = await installedStart(t);
  await challenged(w);
  const before = await facts(w), calls = asked(w);
  for (const [name, way] of Object.entries(WAYS)) {
    assert.equal((await waited(w, way, async w => { await withdraw(w); w.stopFile.create(); })).error, 'writes_stopped', name);
    assert.deepEqual([await facts(w), asked(w), w.ended, w.paused()], [before, calls, [], true], name);
    w.stopFile.remove();
    again(w);
  }
});

test('an older pause does not refuse a click that waits, and goes only once the client has taken the click', async t => {
  const w = await installedStart(t);
  await undecided(w);
  await pause(w);
  const other = running(w), calls = asked(w);
  const first = await w.post('protocol/recheck', { resume: true }), waiting = [w.paused(), asked(w)];
  // The click's own work ends before anything is compared.
  await other.end();
  const last = await w.recheck();
  assert.deepEqual([first.http, first.poll.pending, first.writesSuspended, ...waiting], [200, true, true, true, calls], 'the click still waits');
  const pending = readsClaimedCreate(w.opened.protocol);
  assert.deepEqual([last.status, w.paused(), asked(w)], [pending ? 'agreement_pending' : 'agreement_rejected', false, calls + 1]);
  if (pending) assert.deepEqual([w.attempt(), w.requests, w.sent()], ['agreement-anchor: authorization-required', 1, [0, 0]]);
});

test('a withdrawal during the wait ends the purchase before the client is asked', async t => {
  for (const name of ['re-check', 'step-by-step sign']) await t.test(name, async t => {
    const w = await installedStart(t);
    await challenged(w);
    const calls = asked(w), view = await waited(w, WAYS[name], withdraw);
    assert.deepEqual([view.http, view.status, w.ended, await w.planStage(), asked(w)], [200, 'cancelled', ['withdrawn'], 'denied-unsigned', calls]);
  });
});

test('the end of the time to approve during the wait refuses the call, and a later re-check lets the client save it', async t => {
  const w = await installedStart(t, { passiveLink: true });
  await challenged(w);
  const over = Date.parse(w.purchase.read().expiresAt), { at } = w.clock;
  // The purchase link stays open longer than the time to approve.
  w.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(new Date(over + 3600_000).toISOString(), w.purchase.id);
  const before = await facts(w), calls = asked(w);
  for (const [name, way] of Object.entries(WAYS)) {
    const { error, message } = await waited(w, way, async w => { await withdraw(w); w.clock.at = over; });
    assert.deepEqual([error, message], name === 'sign step' ? ['intent_refused', 'this purchase start expired. Start again to go on from the saved steps.']
      : ['invalid_state', 'The time to approve this purchase is over. Check it again to see where it stands.'], name);
    assert.equal(w.purchase.status(), before.status, name);
    assert.deepEqual([{ ...await facts(w), status: before.status }, asked(w), w.ended], [before, calls, []], name);
    w.clock.at = at;
    again(w);
  }
  w.clock.at = over;
  await w.recheck({ resume: true });
  assert.deepEqual([asked(w), w.purchase.status()], [calls + 1, 'expired']);
});

test('a hold that is there after the wait refuses the call', async t => {
  const w = await installedStart(t), { id: operationId } = w.purchase, holds = { path: false, recovery: false };
  await undecided(w);
  const delivery = createAgreementCreateDelivery({ db: w.db, starts: w.starts, signedLane: createSignedLaneReader({ db: w.db }), now: w.clock.now,
    gates: { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => holds.path, recoveryHeld: id => id === operationId && holds.recovery } });
  for (const [hold, code] of [['path', 'purchase_path_held'], ['recovery', 'recovery_held']]) {
    const first = Promise.withResolvers(), call = ask => delivery.askClient({ operationId, journal: w.opened.journal, ask, readBack: () => assert.fail('nothing is read back') });
    const other = call(() => first.promise), waiting = call(() => assert.fail('the client is not asked'));
    holds[hold] = true;
    first.resolve();
    await other;
    await assert.rejects(waiting, { code });
    holds[hold] = false;
  }
});

test('a pause saved while the wallet journal is read refuses the call before the client is asked', async t => {
  const w = await installedStart(t), { journal } = w.opened, { get } = journal;
  await fetched(w);
  const calls = asked(w);
  // A later CREATE of the wallet is in the lane, so the client may be asked about this one.
  journal.get = async () => { journal.get = get; await pause(w); return { nonce: Number.MAX_SAFE_INTEGER }; };
  try { assert.equal((await w.recheck({ resume: true })).error, 'writes_suspended'); } finally { journal.get = get; }
  assert.deepEqual([asked(w), w.paused()], [calls, true]);
});

test('a call gives up after the limit of its wait and changes nothing, and the call after it still waits its turn', async t => {
  const w = await installedStart(t, { askWaitMs: 150 });
  // The repeated sign can join the queue only when the saved claim is unambiguous.
  await challenged(w);
  const before = await facts(w), calls = asked(w), other = running(w);
  let answer;
  async function check(name, expected, rows) {
    const late = Promise.withResolvers(), timer = setTimeout(late.resolve, 10_000, { error: 'TEST no answer after the limit' });
    try {
      answer = WAYS[name](w);
      const { http, error, message } = await Promise.race([answer, late.promise]);
      assert.deepEqual([http, error, message], [409, ...expected], name);
      assert.deepEqual([await facts(w), pauseRows(w), asked(w), w.ended], [before, rows, calls, []], name);
    } finally { clearTimeout(timer); }
  }
  try {
    await check('step-by-step sign', BUSY, []);
    await pause(w);
    const rows = pauseRows(w), click = w.stopGuard.beginResume({ operationId: w.purchase.id, route: 'TEST' });
    await check('clicked re-check', BUSY, rows);
    await check('step-by-step sign', ['writes_suspended', 'this purchase was paused while writes were stopped; open it and continue'], rows);
    assert.doesNotThrow(() => click.still(), 'no pause was saved for it');
    assert.equal((await w.fetchRequest()).error, 'claim_conflict', 'the first call still runs');
  } finally {
    await other.end();
    // A call that did not give up ends now, so the file ends with it.
    await answer;
  }
});

test('a duplicate claim refuses a step-by-step signature even while another call is running', async t => {
  const w = await installedStart(t, { askWaitMs: 150 });
  await undecided(w);
  const before = await facts(w), calls = asked(w), other = running(w);
  try {
    const { http, error, message } = await WAYS['step-by-step sign'](w);
    assert.deepEqual([http, error, message], [409, 'invalid_state',
      'The Agreement signature status is unknown. This purchase stays on hold. Check the saved purchase. Do not sign again.']);
    assert.deepEqual([await facts(w), pauseRows(w), asked(w), w.ended], [before, [], calls, []]);
    assert.equal((await w.fetchRequest()).error, 'claim_conflict');
  } finally { await other.end(); }
});

test('the wait has a limit of 30 seconds, and a call that gave up lets no later one overtake the first', async t => {
  const w = await installedStart(t), { id: operationId } = w.purchase, first = Promise.withResolvers(), order = [];
  await undecided(w);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = (name, result) => w.delivery.askClient({ operationId, journal: w.opened.journal, ask: () => { order.push(name); return result; }, readBack: () => assert.fail('the client is asked') });
  const settled = [], running = call('first', first.promise), second = call('second').catch(error => { settled.push(error.code); });
  await turn();
  t.mock.timers.tick(20_000);
  const third = call('third', 'asked');
  await turn();
  t.mock.timers.tick(9_999);
  await turn();
  assert.deepEqual([order, settled], [['first'], []]);
  t.mock.timers.tick(1);
  await turn();
  assert.deepEqual([order, settled], [['first'], ['purchase_busy']], 'the third call still waits for the first');
  first.resolve('done');
  await second;
  assert.deepEqual([await running, await third, order], ['done', 'asked', ['first', 'third']]);
});
