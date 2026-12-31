// The buyer's purchase flow. Tests that start a purchase run the real store, journal, client service, checks, page and spending limits in child
// processes; a second child is a restart or a second process of the same wallet. The step frame and the two tool calls run here over
// recording functions. Nothing in this file can sign, send or reach a seller.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { OperationError, PURCHASE_STATUS_HELP } from '@kynesyslabs/dacs-client';

// Purchases are switched off in this file.
await import('../helpers/held-switch.mjs');
const { createBuyerAdapter, createPurchaseTools, createStepFrame, unboundPurchasePorts } = await import('../../src/buyer-adapter.mjs');
const { plainRefusal } = await import('../../src/outcomes.mjs');
const { canReadIssuance } = await import('../../src/purchase-store.mjs');
const { createPurchaseGates, walletBlockedText } = await import('../../src/purchase-gates.mjs');
const { markRefusalProof } = await import('../../src/seller-output.mjs');
const { LISTING } = await import('../helpers/admitted-inputs.mjs');
const { MANY, settle } = await import('../helpers/buyer-world.mjs');
const { createScenarioFixture, resultOf } = await import('../helpers/scenario-fixture.mjs');

const scenario = new URL('../helpers/buyer-scenario.mjs', import.meta.url).href, HELD = 'buyer_operation_refused', id = 'pur_' + 'a'.repeat(16);
const source = name => readFileSync(new URL(`../../src/${name}`, import.meta.url), 'utf8');
/** A fixture that is gone at the end of its test, with `run(role, job)` for each of its children. */
async function open(t) {
  const fixture = await createScenarioFixture();
  t.after(() => fixture.dispose());
  return { fixture, run: (role, job = {}) => resultOf(fixture, scenario, { role, purchaseLimits: MANY, ...job }) };
}
const only = async (t, role, job) => (await open(t)).run(role, job);
/** What creating one purchase touches: one Listing read, its check here and in the client, one text and one page. The fee is read here, and by
 * the client when it saves the purchase and when it makes the text. */
const CREATED = { listing: 1, verifier: 2, fee: 3, operations: 1, prompts: 1, cards: 1, terminals: 1 }, IN_PROGRESS = { class: 'progress', code: 'purchase_in_progress', retry: 'none', transportInvoked: false, next: 'none', message: null };
/** What a repeat says about a purchase that ended without a yes. The saved purchase does not say whether the person declined or did not answer. */
const NOT_GIVEN = { code: 'approval_not_given', message: 'This purchase ended before anything was sent, and nothing was paid.' };

/** Recording ports for the step frame. Every call is one row, and `live` says whether the lock is held. */
function framePorts({ history = [{ type: 'created' }, { type: 'one' }] } = {}) {
  const calls = [], owner = Object.freeze({ name: 'owner' }), state = { live: false, history, covers: undefined }, note = (name, ...args) => { calls.push([name, ...args]); };
  const operation = { id, state: 'before' }, registration = { release() { note('release'); }, stillCovers(stage) { assert.equal(this, registration); note('covers', stage); return state.covers?.(stage); } };
  const ports = {
    journal: { async withLock(run) { note('lock'); state.live = true; try { return await run(owner); } finally { state.live = false; note('unlock'); } }, isLive: asked => asked === owner && state.live },
    reconciliation: { async requireReconciled(asked) { note('reconcile', asked); } },
    readers: { operation: asked => { assert.equal(asked, id); return operation; }, history() { note('history'); if (state.history instanceof Error) throw state.history; return state.history; }, token(asked) { note('token', asked); return 'a token'; } },
    gates: { agreement(given) { note('agreement', given); }, payee(given) { note('payee', given); }, async freeFor(...args) { note('freeFor', ...args); } },
    lane: { coverage(input) { note('coverage', input); }, registerStep(given, input) { assert.equal(given, owner); note('register', input); return registration; } },
    guard: { beginStep(given, input) { assert.equal(given, owner); note('guard', input); return { end() { note('end'); } }; } },
    async walletFor(given, input) { assert.equal(given, owner); note('wallet', input); return { async close() { note('close'); } }; },
    clock: { now: () => 1000 },
  };
  const step = more => ({ purchaseId: id, operationId: 'step-1', priceOs: 5n, stages: ['anchor'], deadlineAt: 9000, approval: 1, async record(input) { note('record', input); return { operation: { ...operation, state: 'recorded' } }; }, async work(input) { note('work', input); return 'worked'; }, ...more });
  return { ports, step, calls, state, owner, operation, registration, names: () => calls.map(([name]) => name), of: name => calls.filter(([found]) => found === name).map(([, ...args]) => args) };
}
const CHECKED = ['lock', 'reconcile', 'history', 'agreement', 'payee', 'freeFor'], EFFECT = ['record', 'coverage', 'register', 'guard', 'wallet', 'token', 'work', 'close', 'end', 'release', 'unlock'];

test('the step frame runs reconcile, mark, preflight, rollover, record, coverage, registration, guard and wallet in order and cleans up on a failure', async () => {
  const f = framePorts(), stages = ['anchor', 'payment'];
  const whole = f.step({ stages, preflight(input) { f.calls.push(['preflight', input]); return { deadlineAt: 7000 }; }, async rollover(input) { f.calls.push(['rollover', input]); } });
  assert.equal(await createStepFrame(f.ports)(whole), 'worked');
  assert.deepEqual(f.names(), [...CHECKED, 'preflight', 'rollover', 'record', 'coverage', 'coverage', 'register', 'guard', 'wallet', 'token', 'work', 'close', 'end', 'release', 'unlock']);
  assert.deepEqual([f.of('reconcile'), f.of('freeFor'), f.of('preflight'), f.of('rollover')], [[[id]], [[id, { paying: false }]], [[{ operation: f.operation, deadlineAt: 9000, now: 1000 }]], [[{ owner: f.owner }]]]);
  assert.deepEqual(f.of('record'), [[{ owner: f.owner, operation: f.operation, approval: 1, historyMark: 2 }]]);
  assert.deepEqual([f.of('coverage'), f.of('register')], [stages.map(stage => [{ purchaseId: id, stage }]), [[{ operationId: 'step-1', purchaseId: id, stages }]]]);
  const [[guarded]] = f.of('guard'), [[opened]] = f.of('wallet'), [[worked]] = f.of('work');
  assert.deepEqual(Object.keys(guarded).sort(), ['approval', 'deadlineAt', 'operationId', 'purchaseId', 'stillCovers']);
  assert.deepEqual({ ...opened, stillCovers: null }, { purchaseId: id, operationId: 'step-1', priceOs: 5n, stages, deadlineAt: 7000, approval: 1, stillCovers: null });
  assert.equal(guarded.stillCovers, opened.stillCovers);
  assert.equal(guarded.deadlineAt, 7000);
  // A preflight deadline later than the caller's never extends the step's deadline.
  const later = framePorts();
  await createStepFrame(later.ports)(later.step({ preflight: ({ deadlineAt }) => ({ deadlineAt: deadlineAt + 1000 }) }));
  assert.deepEqual([later.of('guard')[0][0].deadlineAt, later.of('wallet')[0][0].deadlineAt], [9000, 9000]);
  assert.deepEqual(Object.keys(worked).sort(), ['historyMark', 'markHistory', 'operation', 'owner', 'token', 'wallet']);
  assert.deepEqual([worked.owner, worked.operation.state, worked.token, worked.historyMark], [f.owner, 'recorded', 'a token', 2]);

  // The wallet asks the step's own registration, and gets its answer or refusal unchanged.
  const refusal = new OperationError('purchase_reservation_day_changed', 'x');
  for (const covers of [undefined, () => { throw refusal; }]) {
    const g = framePorts();
    g.state.covers = covers;
    g.ports.walletFor = async (given, { stages: asked, stillCovers }) => { for (const stage of asked) assert.equal(stillCovers(stage), undefined); g.calls.push(['opened']); return { close() { g.calls.push(['close']); } }; };
    const answer = await settle(createStepFrame(g.ports)(g.step()));
    assert.deepEqual(g.of('covers'), [['anchor']]);
    assert.deepEqual(covers ? [answer.code, g.names().slice(-4)] : [answer.value, g.names().slice(-7)], covers ? [refusal.code, ['covers', 'end', 'release', 'unlock']] : ['worked', ['opened', 'token', 'work', 'close', 'end', 'release', 'unlock']]);
  }

  // The mark is read again on request, and an unreadable history gives none.
  const m = framePorts(), marks = [];
  await createStepFrame(m.ports)(m.step({ work({ historyMark, markHistory }) { marks.push(historyMark, markHistory()); m.state.history = [...m.state.history, { type: 'two' }]; marks.push(markHistory()); m.state.history = Error('unreadable'); marks.push(markHistory()); } }));
  assert.deepEqual(marks, [2, 2, 3, null]);
  const unread = framePorts({ history: Error('unreadable') });
  await createStepFrame(unread.ports)(unread.step());
  assert.equal(unread.of('record')[0][0].historyMark, null);

  // Nothing goes on while the move to a new day is running, and its failure is passed on as it is.
  for (const renewal of [false, true]) for (const ending of ['fulfilled', 'rejected', 'thrown']) {
    const r = framePorts(), turn = Promise.withResolvers(), failure = Error('rollover'), last = renewal ? 'after' : 'record';
    const rollover = input => { assert.deepEqual(Object.keys(input), ['owner']); assert.equal(input.owner, r.owner); r.calls.push(['rollover']); if (ending === 'thrown') throw failure; return turn.promise; };
    const running = settle(createStepFrame(r.ports)(r.step({ rollover, ...renewal && { stages: [], approval: 'R', afterPreflight: () => { r.calls.push(['after']); return 'shown'; } } })).catch(error => { assert.equal(error, failure); return 'failed'; }));
    if (ending !== 'thrown') {
      while (!r.of('rollover').length) await new Promise(resolve => { setImmediate(resolve); });
      await new Promise(resolve => { setImmediate(resolve); });
      assert.deepEqual([r.state.live, r.names().at(-1)], [true, 'rollover']);
      if (ending === 'fulfilled') turn.resolve(); else turn.reject(failure);
    }
    const { value } = await running;
    assert.equal(r.of('rollover').length, 1);
    if (ending === 'fulfilled') assert.deepEqual([value, r.names().includes(last)], [renewal ? 'shown' : 'worked', true]);
    else assert.deepEqual([value, r.names().slice(-2), r.state.live], ['failed', ['rollover', 'unlock'], false]);
  }

  // Each part fails in turn. The error is passed on, what was opened is closed in reverse, and nothing after it runs.
  const failure = Error('stopped here'), fail = () => { throw failure; }, until = name => [...CHECKED, ...EFFECT.slice(0, EFFECT.indexOf(name))];
  for (const [name, change, expected] of [
    ['reconcile', { reconciliation: { requireReconciled: fail } }, ['lock', 'unlock']], ['agreement', { gates: { agreement: fail } }, ['lock', 'reconcile', 'history', 'unlock']], ['payee', { gates: { payee: fail } }, [...CHECKED.slice(0, 4), 'unlock']],
    ['free wallet', { gates: { freeFor: fail } }, [...CHECKED.slice(0, 5), 'unlock']], ['preflight', { step: { preflight: fail } }, [...CHECKED, 'unlock']], ['record', { step: { record: fail } }, [...CHECKED, 'unlock']],
    ['coverage', { lane: { coverage: fail } }, [...until('coverage'), 'unlock']], ['registration', { lane: { registerStep: fail } }, [...until('register'), 'unlock']], ['guard', { guard: { beginStep: fail } }, [...until('guard'), 'release', 'unlock']],
    ['wallet', { walletFor: fail }, [...until('wallet'), 'end', 'release', 'unlock']], ['work', { step: { work: fail } }, [...until('work'), 'close', 'end', 'release', 'unlock']],
    ['close', { walletFor: async () => ({ close: fail }) }, [...until('wallet'), 'token', 'work', 'end', 'release', 'unlock']],
  ]) {
    const c = framePorts();
    for (const port of ['reconciliation', 'gates', 'lane', 'guard']) if (change[port]) Object.assign(c.ports[port], change[port]);
    if (change.walletFor) c.ports.walletFor = change.walletFor;
    await assert.rejects(createStepFrame(c.ports)(c.step({ ...change.step, afterCleanup() { c.calls.push(['after cleanup']); } })), error => error === failure, name);
    assert.deepEqual(c.names(), expected, name);
  }
  for (const record of [async () => undefined, async () => ({}), async () => ({ operation: { id: 'pur_other' } })]) {
    const c = framePorts();
    assert.equal((await settle(createStepFrame(c.ports)(c.step({ record })))).code, HELD);
    assert.deepEqual(c.names(), [...CHECKED, 'unlock']);
  }
  for (const gates of [undefined, {}, ...['agreement', 'payee', 'freeFor'].map(name => ({ ...framePorts().ports.gates, [name]: undefined }))]) {
    const c = framePorts();
    assert.throws(() => createStepFrame({ ...c.ports, gates }), { code: HELD });
    assert.deepEqual(c.calls, []);
  }

  // The last call of a step, after everything is closed and still under the lock.
  const after = (more = {}) => { const c = framePorts(), turn = Promise.withResolvers(); return { c, turn, running: settle(createStepFrame(c.ports)(c.step({ afterCleanup(input) { c.calls.push(['after cleanup', input]); return turn.promise; }, ...more }))) }; };
  const held = after();
  while (!held.c.of('after cleanup').length) await new Promise(resolve => { setImmediate(resolve); });
  assert.deepEqual([held.c.names().slice(-4), held.c.state.live, held.c.of('after cleanup')], [['close', 'end', 'release', 'after cleanup'], true, [[{ owner: held.c.owner, result: 'worked' }]]]);
  held.turn.resolve();
  assert.deepEqual([(await held.running).value, held.c.names().at(-1)], ['worked', 'unlock']);
  const rejected = after();
  rejected.turn.reject(new OperationError('settlement_refused', 'x'));
  assert.deepEqual([(await rejected.running).code, rejected.c.names().filter(name => ['after cleanup', 'unlock'].includes(name))], ['settlement_refused', ['after cleanup', 'unlock']]);
  for (const [when, called] of [['work', 0], ['afterCleanup', 1]]) {
    const c = framePorts();
    const lose = async () => { c.calls.push([when]); c.state.live = false; return 'worked'; };
    const { code } = await settle(createStepFrame(c.ports)(c.step({ afterCleanup() { c.calls.push(['afterCleanup']); }, [when]: lose })));
    assert.deepEqual([code, c.of('afterCleanup').length], ['purchase_lane_owner_required', called]);
  }
  const wrong = after({ afterCleanup: true });
  assert.deepEqual([(await wrong.running).code, wrong.c.calls], [HELD, []]);
});

test('the renewal step returns its descriptor before records, registration or wallet and closes its handle on a throw', async () => {
  const closed = [], descriptor = Object.freeze({ url: 'a page' });
  for (const isFailing of [false, true]) {
    const f = framePorts(), failure = Error('no page'), given = [], handle = { cancel() { closed.push(isFailing); } };
    const answer = await createStepFrame(f.ports)(f.step({ stages: [], approval: 'R', afterCleanup() { f.calls.push(['after cleanup']); },
      async afterPreflight(input) { given.push(input); try { if (isFailing) throw failure; return descriptor; } catch (error) { handle.cancel(); throw error; } } })).catch(error => error);
    assert.equal(answer, isFailing ? failure : descriptor);
    assert.deepEqual(f.names(), [...CHECKED, 'unlock']);
    assert.deepEqual(given, [{ owner: f.owner, operation: f.operation, now: 1000, historyMark: 2 }]);
  }
  assert.deepEqual(closed, [true]);
  // A page alone pays nothing, so only a renewal asks for the payee and a free wallet before it.
  const p = framePorts();
  assert.equal(await createStepFrame(p.ports)(p.step({ stages: [], approval: 2, async afterPreflight() { return descriptor; } })), descriptor);
  assert.deepEqual(p.names(), ['lock', 'reconcile', 'history', 'agreement', 'unlock']);
});

test('a stage-free renewal opens only its guarded wallet and releases no registration', async () => {
  const expected = [...CHECKED, 'record', 'guard', 'wallet', 'token', 'work', 'close', 'end', 'unlock'], renewal = { stages: [], approval: 'R' };
  const f = framePorts();
  assert.equal(await createStepFrame(f.ports)(f.step(renewal)), 'worked');
  assert.deepEqual(f.names(), expected);
  assert.deepEqual(f.of('freeFor'), [[id, { paying: true }]]);
  assert.deepEqual([f.of('guard')[0][0], f.of('wallet')[0][0]].map(input => 'stillCovers' in input), [false, false]);

  const failure = Error('stopped'), fail = () => { throw failure; };
  for (const [change, names] of [[{ work: fail }, [...CHECKED, 'record', 'guard', 'wallet', 'token', 'close', 'end', 'unlock']], [{ record: fail }, [...CHECKED, 'unlock']]]) {
    const c = framePorts();
    await assert.rejects(createStepFrame(c.ports)(c.step({ ...renewal, ...change })), error => error === failure);
    assert.deepEqual(c.names(), names);
  }
  for (const approval of [1, 2, undefined]) {
    const c = framePorts();
    assert.equal((await settle(createStepFrame(c.ports)(c.step({ stages: [], approval })))).code, 'purchase_reservation_invalid');
    assert.deepEqual(c.calls, []);
  }
});

test('expiry during Approval 1 refuses before any wallet call', async t => {
  const { first, again, touched, last, cards, effects } = await only(t, 'unanswered', { how: 'expired' }), { purchaseId } = first;
  const ended = { purchaseId, status: 'expired', class: 'refused', code: 'approval_expired', retry: 'explicit-new', transportInvoked: false, next: 'none', message: plainRefusal('approval_expired') };
  assert.deepEqual([first, again, touched, last, cards, effects], [ended, { ...ended, ...NOT_GIVEN }, { byKey: 1 }, 'expired', 1, 0]);
});

test('a deadline that passes inside agreementBeginRequest still ends the purchase and its repeat says approval_not_given', async t => {
  const { first, again, touched, last, cards, effects } = await only(t, 'unanswered', { how: 'expiredDuringBegin' }), { purchaseId } = first;
  assert.ok(purchaseId);
  const ended = { purchaseId, status: 'expired', class: 'refused', code: 'approval_expired', retry: 'explicit-new', transportInvoked: false, next: 'none', message: plainRefusal('approval_expired') };
  assert.deepEqual([first, again, touched, last, cards, effects], [ended, { ...ended, ...NOT_GIVEN }, { byKey: 1 }, 'expired', 0, 0]);
});

test('a first page whose time runs out before its link works ends the purchase and answers with its number', async t => {
  for (const [how, status, shown] of [['latePage', 'expired', 0], ['lateLink', 'cancelled', 1]]) await t.test(how, async t => {
    const { first, again, touched, last, cards, effects } = await only(t, 'unanswered', { how }), { purchaseId } = first;
    assert.match(String(purchaseId), /^pur_/);
    const ended = { purchaseId, status, class: 'refused', code: 'approval_expired', retry: 'explicit-new', transportInvoked: false, next: 'none', message: plainRefusal('approval_expired') };
    assert.deepEqual([first, again, touched, last, cards, effects], [ended, { ...ended, ...NOT_GIVEN }, { byKey: 1 }, status, shown, 0]);
  });
});

test('a cancel refused because time ran out still ends the purchase', async t => {
  const [late, noAccess, moved, settled] = [await only(t, 'unanswered', { how: 'lateNo' }), ...await Promise.all(['noAccess', 'moved'].map(how => only(t, 'unanswered', { how }))), await only(t, 'unanswered', { how: 'settled' })];
  // The answer was no, so the first answer says that. The saved purchase knows only that its time ran out.
  assert.deepEqual([late.first.code, late.first.status, late.first.retry, late.last], ['approval_declined', 'expired', 'explicit-new', 'expired']);
  assert.deepEqual([late.again.code, late.again.message, late.again.retry, late.touched], [NOT_GIVEN.code, NOT_GIVEN.message, 'explicit-new', { byKey: 1 }]);
  // Without a finished purchase there is nothing new to start.
  assert.deepEqual([noAccess.first.code, noAccess.first.status, noAccess.first.retry, noAccess.last], ['approval_declined', 'agreement_pending', 'none', 'protocol_seller_session_begin_requested']);
  assert.deepEqual([noAccess.again.code, noAccess.again.class], ['purchase_in_progress', 'progress']);
  assert.deepEqual([moved.first.class, moved.first.code, moved.first.status, moved.first.retry, moved.again.retry], ['unknown', 'broadcast_reported', 'broadcast_reported', 'none', 'none']);
  assert.equal(String(moved.first.message).includes('Nothing was paid'), false);
  // A payment result cannot come from a purchase that was never approved, so it is shown as it is saved.
  assert.deepEqual([settled.first.class, settled.first.code, settled.first.retry], ['readback-only', 'payment_failed', 'none']);
});

test('a full approval record refuses in plain words before anything is prepared', async t => {
  assert.deepEqual(await only(t, 'fullRecord'), { full: { result: { code: 'approval_record_full', message: plainRefusal('approval_record_full') }, isError: true }, touched: {}, again: { code: 'purchase_in_progress', isSame: true, touched: { byKey: 1 } }, effects: 0 });
});

test('a second request in another spelling never becomes a second purchase', async t => {
  const { rows, ...rest } = await only(t, 'spellings');
  assert.deepEqual(rows, Array(6).fill({ codes: ['buy_input_invalid', 'buy_input_invalid'], touched: [{}, {}] }));
  assert.deepEqual(rest, { right: 'purchase_in_progress', effects: 0 });
});

test('one purchase with an unknown outcome blocks every new purchase on the wallet, also after a restart and from another process', async t => {
  const states = [['anchor', ['1:anchor-create']], ['payment', ['1:anchor-create', '2:payment']]];
  await Promise.all(states.map(async ([stage, issued]) => {
    const { run } = await open(t), [same, beside] = await Promise.all(['leavesWrite', 'asksBeside'].map(role => run(role, { stage, issued, barrier: 2 }))), { settled, ...after } = await run('asksAfter', { stage, issued });
    for (const { id: blocking, rows, repeat, sameView } of [same, beside, after]) {
      assert.equal(blocking, same.id);
      const refused = { code: 'purchase_wallet_blocked', message: walletBlockedText(blocking, stage, false), details: { blockingPurchaseId: blocking, stage, paying: false } };
      assert.deepEqual(rows, [{}, { byKey: 1 }, {}].map(touched => ({ ...refused, touched })), stage);
      assert.deepEqual([repeat, sameView], [{ byKey: 1 }, true]);
    }
    assert.deepEqual(settled, { code: 'start_reached', cards: 1 });
  }));
});

test('a write left by another process after the approval stops the next step', async t => {
  const { run } = await open(t), other = 'pur_' + '7'.repeat(16), [{ own, blocked }, { claimed }] = await Promise.all(['stepsBeside', 'claimsBeside'].map(role => run(role, { other, barrier: 2 })));
  assert.equal(claimed, other);
  const effect = ['preflight', 'rollover', 'record', 'coverage', 'register', 'guard', 'wallet', 'work', 'close', 'end', 'release'], bare = effect.filter(name => !['coverage', 'register', 'release'].includes(name));
  for (const [kind, names] of [['start', effect], ['pay', effect], ['renewal', bare]]) {
    assert.deepEqual(own[kind], { code: null, value: 'worked', calls: names }, `its own write stopped the ${kind}`);
    const paying = kind !== 'start';
    assert.deepEqual(blocked[kind], { code: 'purchase_wallet_blocked', message: walletBlockedText(other, 'anchor', paying), details: { blockingPurchaseId: other, stage: 'anchor', paying }, calls: [] }, kind);
  }
});

test('while one process runs a step of a purchase, another process gets no step of it and opens no wallet', async t => {
  const { run } = await open(t), [held, asked] = await Promise.all(['holdsStep', 'asksDuringStep'].map(role => run(role, { barrier: 2 })));
  for (const kind of ['start', 'pay', 'renewal']) assert.deepEqual(asked.rows[kind], { code: 'journal_locked', calls: [] }, kind);
  assert.deepEqual(held, { value: 'worked', calls: ['preflight', 'rollover', 'record', 'coverage', 'register', 'guard', 'wallet', 'close', 'end', 'release'] });
  assert.equal(asked.after, 'worked');
});

test('a step whose save fails opens no wallet and leaves the purchase as it was, also after a restart', async t => {
  const { run } = await open(t), { id: purchaseId, before, rows, after, effects } = await run('failedSave');
  assert.deepEqual(before, { purchaseId, status: 'agreement_pending', ...IN_PROGRESS });
  assert.deepEqual(rows, ['start', 'pay'].flatMap(kind => ['purchase_journal_write_refused', 'purchase_journal_commit_uncertain'].map(code => ({ kind, code, calls: ['preflight', 'rollover'], view: before }))));
  assert.deepEqual([after, effects, await run('statusAgain', { id: purchaseId })], ['worked', 0, before]);
});

test("a seller whose address is not on the user's list gets no page and no signature", async t => {
  const NOT = 'purchase_payee_not_allowed', BAD = 'purchase_allowlist_invalid', before = { byKey: 1, listing: 1, verifier: 2, fee: 2, operations: 1, terminals: 1 }, stopped = code => ({ code, calls: [] });
  const [refused, malformed, allowed] = [await only(t, 'payees', { allowed: ['0x' + '1'.repeat(64)] }), await only(t, 'payees', { allowed: 'malformed' }), await open(t)];
  for (const [answer, code] of [[refused, NOT], [malformed, BAD]]) {
    assert.deepEqual(answer.rows, { new: { code, touched: before }, repeat: { code, touched: { byKey: 1 } } });
    assert.deepEqual(answer.steps, { 'as given': stopped(code), removed: stopped(NOT), malformed: stopped(BAD) });
  }
  const own = await allowed.run('payees', { allowed: 'own' }), restarted = await allowed.run('payees', { allowed: ['0x' + '1'.repeat(64)] }), none = await only(t, 'payees', { allowed: null });
  for (const answer of [own, none]) {
    assert.deepEqual(answer.rows, { new: { code: 'start_reached', touched: { byKey: 1, ...CREATED } }, repeat: { code: 'purchase_in_progress', touched: { byKey: 1 } } });
    assert.equal(answer.steps['as given'].code, null);
    assert.deepEqual([answer.steps.removed, answer.steps.malformed], [stopped(NOT), stopped(BAD)]);
  }
  assert.deepEqual([restarted.rows.new, restarted.steps['as given']], [{ code: NOT, touched: { byKey: 1 } }, stopped(NOT)]);
  for (const answer of [refused, malformed, own, restarted, none]) assert.deepEqual([answer.status, answer.isUnchanged, answer.effects], [true, true, 0]);
});

test('a saved purchase without an Agreement cannot be started, paid or resumed', async t => {
  const refused = { code: 'agreement_mode_required', calls: [] };
  assert.deepEqual(await only(t, 'noAgreement'), { buy: { code: 'agreement_mode_required', touched: { byKey: 1 } }, steps: { start: refused, pay: refused, renewal: refused, page: refused }, control: 'worked', status: true, isUnchanged: true, effects: 0 });
});

test('the buyer never creates, stores or uses a session key', async t => {
  const { fixture } = await open(t), counting = new URL('../helpers/key-count-scenario.mjs', import.meta.url).href, codes = [];
  for (const kind of ['buyer', 'restart', 'server']) {
    const { used, files, found, effects, ...rest } = await resultOf(fixture, counting, { kind, purchaseLimits: MANY });
    assert.ok(Object.keys(used).length >= 7 && Object.values(used).every(count => count === 0), JSON.stringify(used));
    assert.ok(files >= 2);
    assert.deepEqual([found, effects], [[], 0]);
    codes.push(...rest.codes);
  }
  // The registered tool shows the closed code in place of the internal one. Continuing the purchase by its ID shows it and refuses nothing.
  assert.deepEqual(codes, ['start_reached', null, 'purchase_in_progress', 'purchase_in_progress', 'buyer_operation_refused', 'purchase_in_progress']);
  for (const name of readdirSync(new URL('../../src/', import.meta.url))) assert.doesNotMatch(source(name), /sessionSignerFor|sessionKeys|createSellerSessionKeys|generateKey|createPrivateKey|subtle/, name);
  // A wallet reaches the buyer only through its port.
  for (const name of ['buyer-adapter.mjs', 'outcomes.mjs']) assert.doesNotMatch(source(name), /wallet(-seam)?\.mjs/, name);
});

test('a held activation refuses buy with funded_purchase_unavailable before any key read, listing read, approval or wallet call', async t => {
  const never = name => () => assert.fail(`${name} was called`), port = (...names) => Object.fromEntries(names.map(name => [name, never(name)]));
  const buyer = createBuyerAdapter({ ...unboundPurchasePorts(), readers: port('operation', 'operationByKey', 'history', 'token'), journal: port('withLock', 'read', 'isLive'), getListing: never('getListing'), page: port('prepare'), terminal: port('acquire'),
    guards: port('effectsStopped', 'effectsStoppedReason'), mode: 'keystore', clock: port('now') });
  for (const newPurchase of [false, true]) assert.equal((await settle(buyer.buy({ ...LISTING, newPurchase }))).code, 'funded_purchase_unavailable');
  assert.equal((await settle(buyer.buy({ ...LISTING, version: '1' }))).code, 'buy_input_invalid');
  const { fixture } = await open(t), answer = await resultOf(fixture, scenario, { role: 'unbound', activation: 'held' });
  assert.deepEqual([answer.buy, answer.again].map(({ code, touched }) => ({ code, touched })), Array(2).fill({ code: 'funded_purchase_unavailable', touched: {} }));
});

test('a second buy for the same listing while the first approval is open answers purchase_in_progress with the first purchase id and creates no second operation, card or wallet call', async t => {
  const { once, first, ...rest } = await only(t, 'openPage', { purchaseLimits: undefined }), { purchaseId } = first;
  assert.deepEqual(once, { purchaseId, status: 'agreement_pending', ...IN_PROGRESS, touched: { byKey: 1 } });
  assert.deepEqual([first.code, rest], ['approval_declined', { isSame: true, touched: { byKey: 2 }, operations: 1, cards: 1, effects: 0 }]);
});

test('two processes racing the first prepare leave one operation row and one Approval 1 card, and the loser replays the winner', async t => {
  const { fixture, run } = await open(t), both = await Promise.all([1, 2].map(() => run('race', { barrier: 2, purchaseLimits: undefined }))), { operations } = await fixture.inspect();
  assert.deepEqual([operations, both[0].cards + both[1].cards, both[0].effects + both[1].effects], [1, 1, 0]);
  const [winner, loser] = both.toSorted((a, b) => b.cards - a.cards);
  // Each one may meet the lock that the other holds for one read. The loser else finds the purchase.
  assert.ok(['start_reached', 'journal_locked'].includes(winner.code), winner.code);
  assert.ok(['purchase_in_progress', 'journal_locked'].includes(loser.code), loser.code);
  // The loser may have opened its terminal before it met the saved purchase. It writes no link there and closes it.
  assert.ok(loser.terminals <= 1);
  assert.deepEqual([loser.closed, loser.links, loser.cards], [loser.terminals, 0, 0]);
  if (loser.id) assert.equal(loser.id, winner.saved);
});

test('a unique-key conflict is retried once, a second conflict refuses idempotency_conflict, and a different request under the same key refuses at once', async t => {
  const [{ code, touched, twice, once }, overtaken] = await Promise.all([only(t, 'conflicts'), only(t, 'overtaken')]);
  assert.deepEqual(twice, { code: 'idempotency_conflict', touched: { byKey: 1, listing: 1, verifier: 3, fee: 1, terminals: 1 }, effects: 0 });
  assert.deepEqual(once, { code: 'start_reached', touched: { byKey: 1, ...CREATED, verifier: 3 }, effects: 0 });
  assert.deepEqual([code, touched], ['idempotency_conflict', { byKey: 1 }]);
  const { isWinner, touched: read, purchaseId, ...view } = overtaken;
  assert.ok(isWinner && purchaseId);
  assert.deepEqual(view, { status: 'agreement_pending', ...IN_PROGRESS });
  assert.equal(read.cards, undefined);
});

test('a repeat after the first process stopped between creating the purchase and showing the card returns the first purchase as in progress', async t => {
  const { fixture, run } = await open(t), stopped = await fixture.runInAdmittedChild({ scenario, job: { role: 'stoppedBeforePage' } });
  assert.deepEqual([stopped.type, stopped.code], ['exited', 9], stopped.log);
  const { purchaseId, ...rest } = await run('repeat');
  assert.match(purchaseId, /^pur_/);
  assert.deepEqual(rest, { status: 'agreement_pending', ...IN_PROGRESS, isSaved: true, touched: { byKey: 1 }, effects: 0, last: 'protocol_seller_session_begin_requested', operations: 1 });
});

test('a repeat after Approval 1 was declined or expired returns the first purchase with retry explicit-new and starts no second purchase', async t => {
  // The page can run out of time before the purchase does. The client then saves the same status as for a no, so the repeat cannot tell them apart.
  await Promise.all([['declined', 'approval_declined', 'cancelled'], ['pageExpired', 'approval_expired', 'cancelled'], ['expired', 'approval_expired', 'expired']].map(async ([how, code, status]) => {
    const { run } = await open(t), { first, isOwn } = await run('unanswered', { how }), { isSaved, touched, operations, effects, last, ...again } = await run('repeat');
    assert.deepEqual(first, { purchaseId: first.purchaseId, status, class: 'refused', code, retry: 'explicit-new', transportInvoked: false, next: 'none', message: plainRefusal(code) });
    assert.deepEqual([again, isOwn, isSaved, touched, operations, effects, last], [{ ...first, ...NOT_GIVEN }, true, true, { byKey: 1 }, 1, 0, status], how);
    // A purchase that has ended says so also after its seller left the user's list.
    assert.equal((await run('repeat', { allowed: ['0x' + '1'.repeat(64)] })).code, NOT_GIVEN.code, how);
  }));
  const { rows, fresh } = await only(t, 'endedPurchases'), named = isRefused => Object.keys(rows).filter(name => (rows[name].class === 'refused') === isRefused);
  assert.deepEqual(named(true), ['without the text', 'expired without the text', 'with the text']);
  assert.deepEqual(named(true).map(name => [rows[name].code, rows[name].message, rows[name].retry]), Array(3).fill([NOT_GIVEN.code, NOT_GIVEN.message, 'explicit-new']));
  for (const name of named(false)) assert.deepEqual([rows[name].class, rows[name].retry], ['readback-only', 'none'], name);
  assert.deepEqual(fresh, { code: 'start_reached', created: 1, isNew: true });
});

test('a repeat of an expired or a cancelled purchase whose records do not match shows the hold, as its status does', async t => {
  const { rows, effects } = await only(t, 'endedAndHeld');
  assert.deepEqual([Object.keys(rows), effects], [['expired', 'cancelled'], 0]);
  for (const [status, { isSame, before, again, touched, asStatus }] of Object.entries(rows)) {
    const { purchaseId } = before, ended = { purchaseId, status, class: 'refused', ...NOT_GIVEN, retry: 'explicit-new', transportInvoked: false, next: 'none' };
    assert.deepEqual([isSame, before], [true, ended], status);
    assert.deepEqual(again, { purchaseId, status, class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: null, next: 'none', message: plainRefusal('purchase_held_unmatched') }, status);
    assert.deepEqual([touched, asStatus], [{ byKey: 1 }, true], status);
  }
});

test('the composed account id reaches prepare and cancel, and a different or missing account id fails', async t => {
  const [{ rows, isOwn }, declined] = await Promise.all([only(t, 'accounts'), only(t, 'unanswered', { how: 'declined' })]);
  assert.deepEqual(rows, Array(2).fill({ isRefused: true, operations: 0, cards: 0, effects: 0 }));
  // The client cancels only for the account that owns the purchase.
  assert.deepEqual([isOwn, declined.isOwn, declined.first.status], [true, true, 'cancelled']);
});

test('a repeat of an existing purchase returns it even after its Listing is withdrawn or refused', async t => {
  const { run } = await open(t), first = await run('listed'), { rows, foreign, foreignListings } = await run('withdrawn');
  assert.deepEqual([first.result, first.isError, first.touched], [{ code: 'start_reached' }, true, { byKey: 1, ...CREATED, ended: 0 }]);
  const codes = { withdrawn: 'listing_not_found', unread: 'directory_origin_required', held: 'profile_not_admitted', mismatch: 'listing_mismatch', unsold: 'listing_not_transactable' };
  assert.deepEqual(rows.map(({ name }) => name), Object.keys(codes));
  for (const { name, again } of rows) assert.deepEqual(again, { isError: false, isSame: true, code: 'purchase_in_progress', touched: { byKey: 1 } }, name);
  for (const { name, controls } of rows) for (const { code, isError, touched } of controls) {
    assert.equal(isError, true);
    // The check of the Listing answers only for the one that the fixture has, so another one fails there with an unknown error.
    assert.ok(code === codes[name] || (name === 'mismatch' && code === HELD), `${name}: ${code}`);
    assert.deepEqual([touched.listing, touched.operations, touched.prompts, touched.cards, touched.fee], [1, undefined, undefined, undefined, undefined], name);
  }
  assert.deepEqual([foreign, foreignListings], ['listing_not_transactable', 1]);
});

test('buy goes from Approval 1 to the first locked step of the start before any reservation, wallet or seller request, and continuing it by its ID stops at that step too', async t => {
  const { effects, resumed, view, stage, approvals } = await only(t, 'seam');
  assert.equal(effects, 0);
  assert.deepEqual([resumed.code, resumed.touched, resumed.view], [null, {}, { ...view, class: 'refused', code: 'start_reached' }]);
  assert.deepEqual([view, stage, approvals], [{ purchaseId: view.purchaseId, status: 'agreement_pending', ...IN_PROGRESS }, 'identity', { 1: 'open', 2: 'none' }]);
});

test("the Approval 1 card and the status output show the client's network label and status text", async t => {
  const { card, labels, expected } = await only(t, 'seam');
  assert.deepEqual(labels, expected);
  assert.equal(card, expected.network);
  for (const text of Object.values(PURCHASE_STATUS_HELP)) for (const name of ['buyer-adapter.mjs', 'outcomes.mjs', 'page.mjs']) assert.ok(!source(name).includes(text.slice(0, 40)), name);
  assert.doesNotMatch(source('page.mjs') + source('buyer-adapter.mjs'), /`genesis /);
});

test("status reports the client's readback state and never reports paid from local records", async t => {
  const { id: purchaseId, rows, unknown, malformed } = await only(t, 'statuses');
  assert.deepEqual(Object.keys(rows), Object.keys(PURCHASE_STATUS_HELP));
  for (const [status, row] of Object.entries(rows)) {
    // The history holds a reported payment here, and the journal a claimed one. Neither is a result.
    assert.deepEqual([row.purchaseId, row.status], [purchaseId, status]);
    assert.ok(['unknown', 'readback-only'].includes(row.class), `${status}: ${row.class}`);
    const warned = (canReadIssuance && ['awaiting_approval', 'approved'].includes(status))
      || ['agreement_rejected', 'cancelled', 'expired', 'payment_failed', 'payment_mismatch', 'terms_changed', 'superseded'].includes(status);
    const warning = 'The payment outcome is unknown. This wallet stays blocked. The reserved amount still counts toward the daily limit. Keep the saved records and check again with dacs_buy and this purchase ID. Do not pay again. You can buy other items with another wallet.';
    assert.deepEqual([row.retry, row.transportInvoked, row.message], ['none', null, warned ? warning : null], status);
    if (warned) assert.equal(row.class, 'unknown', status);
  }
  assert.deepEqual([unknown.code, malformed.code], ['purchase_not_found', 'purchase_id_invalid']);
});

test('status reads a saved purchase when the node endpoint is plain http and never reports it as paid', async t => {
  const { usual, view, isSame } = await only(t, 'plainHttp');
  assert.ok(isSame);
  assert.deepEqual([view, view.class], [usual, 'progress']);
});

test('diagnostics reports availability, activation, wallet mode and stop on every call', async t => {
  const { rows, preview, stopped, touchedAll } = await only(t, 'diagnostics'), on = { fundedPurchaseAvailable: true, activation: 'testnet-tp1', walletMode: 'keystore', stopped: null }, off = stop => ({ ...on, fundedPurchaseAvailable: false, stopped: stop });
  assert.deepEqual(rows, [on, off('kill'), off('plugin_held'), on]);
  assert.deepEqual(preview, { ...on, fundedPurchaseAvailable: false, walletMode: 'simulated' });
  assert.deepEqual([stopped.code, stopped.details, stopped.touched], ['writes_stopped', { reason: 'kill' }, {}]);
  assert.ok(Object.values(touchedAll).every(count => count === 0));
  const inputs = { ...unboundPurchasePorts(), async getListing() {}, page: {}, terminal: {}, guards: { effectsStopped: () => false, effectsStoppedReason: () => null }, mode: 'keystore', clock: { now: () => 0 } };
  assert.deepEqual(createBuyerAdapter(inputs).diagnostics(), { ...on, fundedPurchaseAvailable: false, activation: 'held' });
  // A missing input stops the start of the buyer, and not a purchase later on.
  for (const name of ['getListing', 'walletFor', 'assertPayeeAllowed', 'readers', 'ledger', 'journal', 'service', 'anchorPermit', 'savedPurchases', 'binding', 'purchasesOf', 'isSellerAdmitted']) assert.throws(() => createBuyerAdapter({ ...inputs, [name]: undefined }), { code: HELD }, name);
  assert.throws(() => createBuyerAdapter({ ...inputs, ledger: { reserve() {} } }), { code: HELD }, 'a ledger that cannot compare');
});

// One purchase flow answers all the rows below, and a second child reads the first of them again.
let shared;
const answers = () => shared ??= (async () => {
  const fixture = await createScenarioFixture();
  try { const given = await resultOf(fixture, scenario, { role: 'answers', purchaseLimits: MANY }); return { ...given.views, again: await resultOf(fixture, scenario, { role: 'statusAgain', id: given.id }) }; } finally { await fixture.dispose(); }
})();
const shows = ({ class: cls, code, retry, transportInvoked, message }) => ({ class: cls, code, retry, transportInvoked, message }), UNKNOWN = { class: 'unknown', code: 'buyer_operation_refused', retry: 'none', transportInvoked: true, message: null };

test("a first request's authenticated refusal is reported as refused when no earlier request was made", async () => {
  assert.deepEqual(shows((await answers()).first), { class: 'refused', code: 'buyer_operation_refused', retry: 'none', transportInvoked: true, message: null });
});
test('status on that purchase is not refused, releases nothing and shows unknown without a retry', async () => {
  assert.deepEqual(shows((await answers()).status), { class: 'unknown', code: 'purchase_in_progress', retry: 'none', transportInvoked: null, message: null });
});
test('one clean restart shows the same status as before the restart', async () => {
  const { status, again } = await answers();
  assert.deepEqual(again, status);
});
test('the same answer after one earlier possible dispatch is reported unknown with no release', async () => {
  assert.deepEqual(shows((await answers())['after an earlier request']), UNKNOWN);
});
test('a later request in the same step after an earlier request is never reported as refused', async () => {
  const views = await answers();
  for (const answerClass of ['definite', 'failed-bootstrap']) assert.deepEqual(shows(views[`second request, ${answerClass}`]), UNKNOWN, answerClass);
});
test('an unreadable history mark makes every answer unknown', async () => {
  const views = await answers();
  assert.deepEqual(shows(views['unreadable, refused']), UNKNOWN);
  assert.deepEqual(shows(views['unreadable, local']), { ...UNKNOWN, code: 'a_code', transportInvoked: null });
});

test('a purchase whose fees and storage could pass the limit is refused before anything is prepared', async t => {
  const { rows, said, found } = await only(t, 'cost'), read = { listing: 1, verifier: 1, fee: 1 };
  assert.deepEqual(rows, {
    'at the limit': { code: 'start_reached', touched: CREATED, effects: 0 }, over: { code: 'purchase_charge_cap', touched: read, effects: 0 },
    unread: { code: 'fee_read_failed', touched: read, effects: 0 }, malformed: { code: 'payment_network_fee_invalid', touched: read, effects: 0 },
  });
  assert.deepEqual(said, { result: { code: 'purchase_charge_cap', message: plainRefusal('purchase_charge_cap') }, isError: true });
  assert.deepEqual(found, { isSame: true, code: 'purchase_in_progress', touched: { byKey: 1 } });
});

test('a new purchase is prepared only after a clear yes about its seller, and each other answer has its own refusal', async t => {
  const { rows, said, given, listing, isEnded, found } = await only(t, 'admission'), read = { listing: 1, verifier: 1 };
  const refused = (code, details) => ({ code, ...details && { details }, touched: read, effects: 0 }), none = 'seller_not_admitted', unread = 'seller_check_unavailable', stopped = 'writes_stopped';
  assert.deepEqual(rows, {
    listed: { ...refused('start_reached'), touched: CREATED }, 'not listed': refused(none), 'no answer': refused(unread), 'another value': refused(unread), 'a list': refused(unread), 'a failed read': refused(unread),
    'a reader that throws at once': refused(unread), 'a closed factory': refused('purchase_composition_closed'), 'a stop during the read': refused(stopped, { reason: 'kill' }), 'a stop before the answer': refused(stopped, { reason: 'plugin_held' }),
  });
  assert.equal(isEnded, true, 'a stop ends the read');
  assert.deepEqual(given, Object.keys(rows).map(() => listing), 'each purchase asks once, about the Listing that was just checked');
  assert.deepEqual(said, Object.fromEntries([['not listed', none], ['unread', unread]].map(([name, code]) => [name, { result: { code, message: plainRefusal(code) }, isError: true }])));
  assert.deepEqual(found, { isSame: true, touched: { byKey: 1 } });
});

test('the two tool calls pass the agreed arguments and return only a view or a closed refusal', async () => {
  const given = [], view = Object.freeze({ purchaseId: id });
  let answer = async () => view;
  const buyer = {
    async buy(...args) { given.push(['buy', this === buyer, ...args]); return answer(); },
    async resume(...args) { given.push(['resume', this === buyer, ...args]); return answer(); },
    async status(...args) { given.push(['status', this === buyer, ...args]); return answer(); },
  };
  const tools = createPurchaseTools(buyer), { listingId, version, seller } = LISTING;
  for (const [flag, newPurchase] of [[{}, false], [{ new_purchase: false }, false], [{ new_purchase: true }, true]]) assert.deepEqual(await tools.buy({ ...LISTING, ...flag }), { result: view, isError: false }, String(newPurchase));
  assert.deepEqual(await tools.buy({ purchaseId: id }), { result: view, isError: false });
  assert.deepEqual(await tools.status({ purchaseId: id }), { result: view, isError: false });
  assert.deepEqual(given, [
    ['buy', true, { listingId, version, seller, newPurchase: false }],
    ['buy', true, { listingId, version, seller, newPurchase: false }],
    ['buy', true, { listingId, version, seller, newPurchase: true }],
    ['resume', true, { purchaseId: id }],
    ['status', true, id],
  ]);
  assert.ok(Object.isFrozen(given[3][2]));

  given.length = 0;
  for (const extra of [{ approve: true }, { request: 'x' }, { newPurchase: true }, { purchaseId: id }, { new_purchase: 'yes' }]) {
    const { result, isError } = await tools.buy({ ...LISTING, ...extra });
    assert.deepEqual([result.code, isError, Object.keys(result)], ['buy_input_invalid', true, ['code', 'message', 'fields']]);
  }
  for (const badId of ['', 1, null, {}, '550e8400-e29b-41d4-a716-446655440000', 'bad_' + 'a'.repeat(16)]) {
    const { result, isError } = await tools.buy({ purchaseId: badId });
    assert.deepEqual([result, isError], [{ code: 'purchase_id_invalid' }, true], String(badId));
  }
  for (const args of [undefined, null, 'text']) assert.equal((await tools.buy(args)).result.code, 'buy_input_invalid');
  assert.deepEqual(given, []);

  const PASSED = ['funded_purchase_unavailable', 'approval_expiry_invalid', 'directory_origin_required', 'testnet_admission_refused'], coded = (code, message = 'a private message') => Object.assign(Error(message), { code });
  for (const [thrown, result] of [
    [new OperationError('listing_mismatch', 'a private message'), { code: 'listing_mismatch' }], ...PASSED.map(code => [coded(code), { code }]), [coded('approval_terminal_unavailable'), { code: 'approval_terminal_unavailable', message: plainRefusal('approval_terminal_unavailable') }], [coded('ENOENT'), { code: HELD }], [coded('seller_said_no'), { code: HELD }],
    [Error('approval_expired'), { code: HELD }], ['approval_expired', { code: HELD }], [null, { code: HELD }], [new OperationError('approval_expired', 'a private message'), { code: 'approval_expired' }],
    [markRefusalProof(new OperationError('approval_expired', 'a private message'), 'before-signing'), { code: 'approval_expired', message: plainRefusal('approval_expired') }],
    [new OperationError('approval_record_full', 'a private message'), { code: 'approval_record_full' }],
    [markRefusalProof(new OperationError('approval_record_full', 'a private message'), 'before-approval'), { code: 'approval_record_full', message: plainRefusal('approval_record_full') }],
  ]) {
    answer = async () => { throw thrown; };
    for (const call of [tools.buy({ ...LISTING }), tools.buy({ purchaseId: id }), tools.status({ purchaseId: id })]) assert.deepEqual(await call, { result, isError: true });
  }
  for (const incomplete of [undefined, {}, { buy() {} }, { status() {} }, { resume() {} }, { buy() {}, status() {} }, { buy() {}, resume() {} }, { resume() {}, status() {} }]) {
    assert.throws(() => createPurchaseTools(incomplete), { code: HELD });
  }
});

test('without a purchase store buy stays held and status says the store is unavailable', async t => {
  const touched = [], buyer = createBuyerAdapter({ ...unboundPurchasePorts(), async getListing() { touched.push('listing'); }, page: { prepare() { touched.push('page'); } }, terminal: { acquire() { touched.push('terminal'); } },
    guards: { effectsStopped: () => false, effectsStoppedReason: () => null }, mode: 'keystore', clock: { now: () => 0 } });
  for (const [call, code] of [[buyer.buy({ ...LISTING }), 'funded_purchase_unavailable'], [buyer.status('no id'), 'purchase_id_invalid'], [buyer.status(undefined), 'purchase_id_invalid'], [buyer.status(id), 'purchase_store_unavailable']]) assert.equal((await settle(call)).code, code);
  const { buy, again } = await only(t, 'unbound');
  assert.deepEqual([buy, again].map(({ code, touched: opened }) => ({ code, opened })), Array(2).fill({ code: 'purchase_store_unavailable', opened: {} }));
  assert.deepEqual(touched, []);
  // The ports have exactly the functions that the adapter and its checks ask for.
  const { service, readers, journal, ...ports } = unboundPurchasePorts();
  assert.doesNotThrow(() => createPurchaseGates({ service, journal, assertPayeeAllowed: ports.assertPayeeAllowed }));
  assert.deepEqual([Object.keys(readers), ports.accountId], [['operation', 'operationByKey', 'history', 'token'], null]);
  // The real ledger refuses by throwing, and so does this one.
  assert.throws(() => ports.ledger.checkPurchase(0n, 'purchase'), { code: 'purchase_store_unavailable' });
});

test('the texts that say nothing was signed or paid come only from the first approval', async t => {
  const { texts, first } = await only(t, 'laterPages');
  const { declined, expired, ...raised } = texts, codes = ['approval_expired', 'approval_expiry_invalid', 'approval_card_invalid', 'approval_prompt_mismatch'];
  assert.deepEqual([declined, expired], ['declined', 'expired']);
  assert.deepEqual(raised, Object.fromEntries([['before', 'refused'], ['after', 'unknown']].flatMap(([when, cls]) => codes.map(code => [`${code}, ${when} a request`, { code, tool: null, message: null, class: cls }]))));
  assert.deepEqual(first, { approval_expired: plainRefusal('approval_expired') });
  for (const code of codes) if (code !== 'approval_expiry_invalid') assert.match(plainRefusal(code), /Nothing was signed or paid\./);
});

test('once a request may have left, buy answers a view and never a refusal', async t => {
  const rows = await only(t, 'afterDispatch');
  for (const [name, row] of Object.entries(rows)) {
    assert.ok(!['refused', 'not-started'].includes(row.class), `${name}: ${row.class}`);
    assert.notEqual(row.retry, 'explicit-new', name);
    assert.equal(row.message?.includes('Nothing was signed') ?? false, false, name);
  }
  assert.deepEqual([rows.stopped.class, rows.stopped.retry, rows.failed.class], ['unknown', 'none', 'unknown']);
});

test('the status of a held purchase says that it is held and changes nothing', async t => {
  const HELD_TEXT = 'This purchase is held, because the records about it on this computer do not match. '
    + 'Nothing more is signed or sent for it, and any amount still reserved for it stays reserved. Keep the records and see "Limits and cost" in the buyer guide. Do not buy it again.';
  const heldOutcome = { class: 'held', code: 'purchase_held_unmatched', retry: 'none', transportInvoked: null };
  const { run } = await open(t), { idA, idB, idC, idD, idE, requestA, requestC, requestD, requestE } = await run('setupHeld');
  const got = await run('heldStatus', { idA, idB, idC, idD, idE, requestA, requestC, requestD, requestE });

  // Before reconciliation runs in the new process: saved views without naming the hold, zero side effects.
  const withoutError = ({ isError, ...view }) => { assert.equal(isError, false); return view; };
  const preA = withoutError(got.preA), preB = withoutError(got.preB), preC = withoutError(got.preC), preD = withoutError(got.preD), preE = withoutError(got.preE);
  assert.equal(preA.outcome.code, 'purchase_in_progress');
  assert.equal(preB.outcome.code, 'purchase_in_progress');
  assert.equal(preC.outcome.code, 'cancelled_unpaid');
  assert.match(preC.message, /Nothing was paid/);
  assert.deepEqual([preD.outcome, preD.next, preD.status, preD.stage], [{ class: 'result', code: 'settled_verified', retry: 'none', transportInvoked: true }, 'none', 'settled_verified', 'completed']);
  assert.deepEqual([preE.outcome, preE.next, preE.status, preE.stage], [{ class: 'unknown', code: 'payment_uncertain', retry: 'none', transportInvoked: null }, 'none', 'payment_uncertain', 'seller-committed']);

  // After one full run: adapter status, tool status and registered MCP status all name the hold for A, C, D and E, leave B unchanged.
  const HELD_A_LABEL = "Open the approval link to review and sign the DACS Agreement with your wallet. The seller is not paid until the seller's finalized commitment is read back and you approve the payment; recording the order has its own DEM fee. If the link is gone, call dacs_buy with this purchase ID to look it up. Do not buy again.";
  const HELD_C_LABEL = 'This purchase was cancelled because no payment was sent or because its payment transaction can no longer execute.';
  const HELD_D_LABEL = 'One node reports that your payment is on the network. That is not finality and no proof of delivery. Do not pay again. If nothing was delivered yet, call dacs_buy with this purchase ID to check again. If it stays that way, ask the seller and give them this purchase ID.';
  const HELD_E_LABEL = 'The payment is unresolved. Keep the transaction details from your wallet history. Do not pay again.';
  const checkHeld = (view, expectedId, unheld, expectedStatusLabel) => {
    assert.equal(view.purchaseId, expectedId);
    assert.deepEqual(view.outcome, heldOutcome);
    assert.equal(view.next, 'none');
    assert.equal(view.message, HELD_TEXT);
    assert.doesNotMatch(view.message, /nothing was (signed or )?paid/i);
    assert.deepEqual(view.labels, { ...unheld.labels, status: expectedStatusLabel });
    assert.deepEqual({ status: view.status, stage: view.stage, approvals: view.approvals }, { status: unheld.status, stage: unheld.stage, approvals: unheld.approvals });
  };
  assert.equal(got.toolA.isError, false);
  checkHeld(got.directA, idA, preA, PURCHASE_STATUS_HELP.agreement_pending);
  checkHeld(got.toolA.result, idA, preA, PURCHASE_STATUS_HELP.agreement_pending);
  checkHeld(withoutError(got.regA), idA, preA, HELD_A_LABEL);
  assert.deepEqual(got.directB, { ...preB, labels: { ...preB.labels, status: PURCHASE_STATUS_HELP.agreement_pending } });
  assert.deepEqual(withoutError(got.regB), preB);
  checkHeld(got.directC, idC, preC, HELD_C_LABEL);
  checkHeld(withoutError(got.regC), idC, preC, HELD_C_LABEL);
  checkHeld(got.directD, idD, preD, PURCHASE_STATUS_HELP.settled_verified);
  checkHeld(withoutError(got.regD), idD, preD, HELD_D_LABEL);
  assert.equal(preE.labels.status, HELD_E_LABEL);
  const savedE = { ...preE, labels: { ...preE.labels, status: PURCHASE_STATUS_HELP.payment_uncertain } };
  checkHeld(got.directE, idE, savedE, PURCHASE_STATUS_HELP.payment_uncertain);
  checkHeld(withoutError(got.regE), idE, preE, HELD_E_LABEL);

  // Status did not start "serving", so a second full run directly after it is still accepted.
  assert.equal(got.secondRunCode, null);

  // Neither pre-run nor post-run status took locks, ran reconciliation, read the node or changed any file.
  // The issuance reader checks the saved journal for a cancellation. A held answer is already final.
  const preCalls = canReadIssuance ? [idA, idB, idC, idC, idD, idE] : [idA, idA, idB, idB, idC, idC, idD, idE, idE];
  const postCalls = canReadIssuance ? [idA, idA, idA, idB, idB, idC, idC, idD, idD, idE, idE]
    : [idA, idA, idA, idA, idA, idA, idB, idB, idB, idB, idC, idC, idD, idD, idE, idE, idE, idE];
  // C reads its cancellation evidence only before the run. The unmatched hold takes precedence afterwards.
  assert.deepEqual(got.preMeta, { heldCalls: preCalls, lockCalls: 0, runCalls: 0, requireCalls: 0, nodeReads: 0, filesSame: true, countsSame: true });
  assert.deepEqual(got.postMeta, { heldCalls: postCalls, lockCalls: 0, runCalls: 0, requireCalls: 0, nodeReads: 0, filesSame: true, countsSame: true });

  // Activated, unstopped default buy of A, C, D and E replays saved state with the held answer and zero new work.
  for (const [repeat, pid, unheld, expectedLabel] of [[got.repeatA, idA, preA, PURCHASE_STATUS_HELP.agreement_pending], [got.repeatC, idC, preC, HELD_C_LABEL], [got.repeatD, idD, preD, PURCHASE_STATUS_HELP.settled_verified], [got.repeatE, idE, savedE, PURCHASE_STATUS_HELP.payment_uncertain]]) {
    assert.equal(repeat.code, null);
    checkHeld(repeat.value, pid, unheld, expectedLabel);
    assert.deepEqual(repeat.touched, { byKey: 1 });
  }
  assert.deepEqual(got.repeatMeta, { operationsDelta: 0, effects: 0, cards: 0 });

  // Other held steps leave the durable views alone (compared directly against independent expected raw labels).
  const savedA = { ...preA, labels: { ...preA.labels, status: PURCHASE_STATUS_HELP.agreement_pending } };
  const savedD = { ...preD, labels: { ...preD.labels, status: PURCHASE_STATUS_HELP.settled_verified } };
  for (const [step, views] of Object.entries(got.otherSteps)) assert.deepEqual(views, { aView: savedA, cView: preC, dView: savedD, eView: savedE }, step);

  // Missing or non-function heldStep refuses construction; unbound port throws purchase_store_unavailable.
  assert.deepEqual(got.mapperRefusals, Array(5).fill(HELD));
  assert.deepEqual(got.adapterRefusals, Array(3).fill(HELD));
  assert.equal(got.unboundCode, 'purchase_store_unavailable');
});
