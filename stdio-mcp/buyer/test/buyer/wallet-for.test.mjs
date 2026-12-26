// The one opening of a wallet for an approved step: what is checked before it, what the opener gets, and that its result is passed on as it is.
// The step frame, guard, lane, journal and installed wallet session are the real ones.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { sha256Hex } from '@kynesyslabs/dacs';
import { PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs } from '@kynesyslabs/dacs-client';
import { sellerSessionDelegationSigningBytes } from '@kynesyslabs/dacs/wire';
import { createStepFrame } from '../../src/buyer-adapter.mjs';
import { createWalletFor } from '../../src/wallet-for.mjs';
import { createWalletForWorld, DAY_MS, OTHER_PURCHASE, PURCHASE, START, STORAGE_RESERVE_OS } from '../helpers/wallet-for-world.mjs';

const MEMBERS = ['authorizePaidWrite', 'close', 'preparePaidWrite', 'request', 'runStep'];
const INVALID = 'purchase_reservation_invalid', DAY_CHANGED = 'purchase_reservation_day_changed', UNBOUND = 'purchase_reservation_unbound';
const MISSING = 'approval_binding_missing', CLOSED = 'approval_binding_closed', EXPIRED = 'approval_expired', BAD_SELECTION = 'approval_selection_invalid';
const STAGES_OF = { 1: ['anchor'], 2: ['payment'], R: [] };
const APPROVALS = [1, 2, 'R'];
const DEADLINE = START + 10_000;

/** An opener that only counts. `answer(step)` is what it resolves or throws. */
function countingOpener(answer = () => Object.fromEntries(MEMBERS.map(name => [name, () => {}]))) {
  const calls = [];
  return Object.assign(async (owner, step) => { calls.push({ owner, step }); return answer(step, calls.length); }, { calls });
}
async function setup(t, answer) {
  const world = await createWalletForWorld(t), open = countingOpener(answer), walletFor = createWalletFor({ lane: world.lane, guard: world.guard, openStepSession: open });
  const step = (more = {}) => ({ purchaseId: PURCHASE, operationId: PURCHASE, priceOs: world.priceOs, stages: ['anchor'], deadlineAt: DEADLINE, approval: 1, ...more });
  /** Require this refusal, with no wallet opened and nothing written. */
  const refuses = async (code, call) => {
    const before = await world.effects(), opened = open.calls.length;
    await assert.rejects(call, error => { assert.equal(error.code, code, error.stack); return true; });
    assert.equal(open.calls.length, opened);
    assert.deepEqual(await world.effects(), before);
  };
  /** Require one opening. */
  const opens = async call => {
    const opened = open.calls.length, wallet = await call();
    assert.equal(open.calls.length, opened + 1);
    return { wallet, ...open.calls.at(-1) };
  };
  /** Record this approval of a purchase, with everything that comes before it. */
  const approve = async (owner, approval, id = PURCHASE) => {
    if (approval === 1) return world.openApproval1(owner, world.binding1(id));
    if (approval === 2) return world.openApproval2(owner, world.binding2(id, paymentFeeCeilingOs(world.readOperation(id), PAID_WRITE_FEE_CEILING_OS)));
    return world.openReapproval(owner, (await world.renewal(id)).input);
  };
  const reserve = (owner, id = PURCHASE) => world.lane.reserveForPurchase(owner, { purchaseId: id, priceOs: world.priceOs, storageReserveOs: STORAGE_RESERVE_OS });
  const bind = (owner, stage) => world.lane.bindReservedWrite(owner, { purchaseId: PURCHASE, operationId: PURCHASE, stage, reservedWriteId: stage === 'payment' ? 'dem-transfer:fixture:1' : 'create-fixture' });
  return { world, open, walletFor, step, refuses, opens, approve, reserve, bind };
}

/** Run `work` and assert that no unhandled promise rejection occurred while it ran or on the next turn. */
async function withoutUnhandledRejections(work) {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await work();
    await new Promise(resolve => setImmediate(resolve));
  } finally { process.off('unhandledRejection', onUnhandled); }
  assert.deepEqual(unhandled, []);
}

test('walletFor refuses a step that is not registered for every stage it is given, before any session is opened', async t => {
  const { world, walletFor, step, refuses, opens, approve } = await setup(t);
  await world.runLocked(async owner => {
    await approve(owner, 1);
    await refuses(INVALID, () => walletFor(owner, step()));
    const first = world.openStep(owner, { stages: ['anchor'] }), given = { stillCovers: first.stillCovers };
    await opens(() => walletFor(owner, step(given)));
    for (const stages of [['payment'], ['anchor', 'payment']]) await refuses(INVALID, () => walletFor(owner, step({ ...given, stages })));
    first.registration.release();
    await refuses(INVALID, () => walletFor(owner, step(given)));
    const { stillCovers } = world.openStep(owner, { stages: ['anchor'] });
    await opens(() => walletFor(owner, step({ stillCovers })));
    world.advance(DAY_MS);
    await refuses(DAY_CHANGED, () => walletFor(owner, step({ stillCovers })));
  });
});

for (const approval of [1, 2]) test(`walletFor refuses an empty stage list for approval ${approval} before any session is opened`, async t => {
  const { world, walletFor, step, refuses, approve } = await setup(t);
  await world.runLocked(async owner => {
    await approve(owner, approval);
    await refuses(INVALID, () => walletFor(owner, step({ stages: [], approval })));
    await refuses(INVALID, () => walletFor(owner, step({ stages: [], approval, stillCovers: () => {} })));
  });
});

test('walletFor refuses a stage check that returns anything other than undefined, and suppresses a returned rejected promise', async t => {
  const { world, walletFor, step, refuses, approve } = await setup(t);
  await world.runLocked(async owner => {
    await approve(owner, 1);
    await withoutUnhandledRejections(async () => {
      for (const returned of [false, true, null, 0, () => Promise.resolve(), () => Promise.reject(new Error('late stage rejection'))]) {
        const stillCovers = () => typeof returned === 'function' ? returned() : returned;
        await refuses(INVALID, () => walletFor(owner, step({ stillCovers })));
      }
    });
  });
});

test('registrationCheck refuses a lane check that returns anything other than undefined, and suppresses a returned rejected promise', async t => {
  let answer;
  const { world, open, step, opens, approve } = await setup(t);
  const lane = { ...world.lane, egressAllowed: () => typeof answer === 'function' ? answer() : answer };
  const walletFor = createWalletFor({ lane, guard: world.guard, openStepSession: open });
  await world.runLocked(async owner => {
    await approve(owner, 1);
    const { stillCovers } = world.openStep(owner, { stages: ['anchor'] });
    const { step: { synchronousChecks: [, check] } } = await opens(() => walletFor(owner, step({ stillCovers })));
    await withoutUnhandledRejections(async () => {
      for (const returned of [false, true, null, 0, () => Promise.resolve(), () => Promise.reject(new Error('late lane rejection'))]) {
        answer = returned;
        for (const phase of ['confirmTx', 'broadcastTx']) assert.throws(() => check({ phase }), { code: INVALID });
      }
    });
  });
});

test('registrationCheck refuses an unknown phase on both staged and stage-free steps', async t => {
  const { world, open, step, opens, approve, bind } = await setup(t), asked = [];
  const lane = { ...world.lane, egressAllowed(request) { asked.push(request); return world.lane.egressAllowed(request); } };
  const walletFor = createWalletFor({ lane, guard: world.guard, openStepSession: open });
  await world.runLocked(async owner => {
    await approve(owner, 1);
    await bind(owner, 'anchor');
    const { stillCovers } = world.openStep(owner, { stages: ['anchor'] });
    const { step: { synchronousChecks: [, stagedCheck] } } = await opens(() => walletFor(owner, step({ stillCovers })));
    await approve(owner, 'R');
    const { step: { synchronousChecks: [, renewalCheck] } } = await opens(() => walletFor(owner, step({ stages: [], approval: 'R' })));
    for (const check of [stagedCheck, renewalCheck]) {
      for (const phase of ['send', 'other', '', undefined, null]) assert.throws(() => check({ phase }), { code: 'approval_write_unknown' });
      assert.throws(() => check({}), { code: 'approval_write_unknown' });
    }
    assert.deepEqual(asked, []);
  });
});

test('walletFor opens a payment step that is registered but not yet bound, because it checks coverage and not the first-byte binding', async t => {
  const { world, walletFor, step, opens, approve, bind } = await setup(t);
  await world.runLocked(async owner => {
    await approve(owner, 2);
    const { stillCovers } = world.openStep(owner, { stages: ['payment'] });
    const { step: { synchronousChecks: [, check] } } = await opens(() => walletFor(owner, step({ stages: ['payment'], approval: 2, stillCovers })));
    assert.throws(() => check({ phase: 'broadcastTx' }), { code: UNBOUND });
    await bind(owner, 'payment');
    assert.equal(check({ phase: 'broadcastTx' }), undefined);
  });
});

for (const approval of APPROVALS) test(`walletFor refuses an approval that was never recorded, is closed or has expired, and never falls back to another approval, before any session is opened (${approval})`, async t => {
  const { world, walletFor, step, refuses, opens, approve, reserve } = await setup(t), stages = STAGES_OF[approval];
  await world.runLocked(async owner => {
    const ask = (purchaseId, stillCovers) => () => walletFor(owner, step({ purchaseId, operationId: purchaseId, stages, approval, stillCovers }));
    // Every earlier approval of the purchase is open, so only a fallback could answer.
    if (approval === 1) await reserve(owner, OTHER_PURCHASE); else await approve(owner, 1, OTHER_PURCHASE);
    const other = world.openStep(owner, { stages, purchaseId: OTHER_PURCHASE });
    // The guard's own step hands it the live owner.
    assert.throws(() => world.guard.beginStep(owner, { purchaseId: OTHER_PURCHASE, operationId: OTHER_PURCHASE, deadlineAt: DEADLINE, approval }), { code: MISSING });
    await refuses(MISSING, ask(OTHER_PURCHASE, other.stillCovers));
    await approve(owner, approval, OTHER_PURCHASE);
    await opens(ask(OTHER_PURCHASE, other.stillCovers));
    await world.guard.closeBinding(owner, { purchaseId: OTHER_PURCHASE, approval });
    await refuses(CLOSED, ask(OTHER_PURCHASE, other.stillCovers));

    await approve(owner, approval);
    const { stillCovers } = world.openStep(owner, { stages });
    world.advance({ 1: 90_000, 2: 60_000, R: 30_000 }[approval] - 1);
    await opens(ask(PURCHASE, stillCovers));
    world.advance(1);
    await refuses(EXPIRED, ask(PURCHASE, stillCovers));
  });
});

test('walletFor checks each stage, then the approval, then calls the opener, in that order', async t => {
  const { world, step, approve } = await setup(t), events = [];
  const guard = { ...world.guard, requireOpenApproval(...given) { events.push(['approval', ...given]); return world.guard.requireOpenApproval(...given); } };
  const walletFor = createWalletFor({ lane: world.lane, guard, async openStepSession() { events.push(['open']); return {}; } });
  await world.runLocked(async owner => {
    await approve(owner, 1);
    const handle = world.openStep(owner, { stages: ['anchor', 'payment'] });
    const stillCovers = (...given) => { events.push(['stage', ...given]); return handle.stillCovers(...given); };
    await walletFor(owner, step({ stages: ['anchor', 'payment'], stillCovers }));
    assert.deepEqual(events, [['stage', 'anchor'], ['stage', 'payment'], ['approval', { purchaseId: PURCHASE, approval: 1 }], ['open']]);
    await world.guard.closeBinding(owner, { purchaseId: PURCHASE, approval: 1 });
    events.length = 0;
    await assert.rejects(walletFor(owner, step({ stillCovers })), { code: CLOSED });
    handle.registration.release();
    await assert.rejects(walletFor(owner, step({ stillCovers })), { code: INVALID });
    assert.deepEqual(events, [['stage', 'anchor'], ['approval', { purchaseId: PURCHASE, approval: 1 }], ['stage', 'anchor']]);
  });
});

test('walletFor opens a re-approval step that has no stages once its re-approval is open, and refuses it while it is closed', async t => {
  const { world, open, step, refuses, opens, approve } = await setup(t), touched = [];
  const watched = Object.fromEntries(['coverage', 'registerStep', 'egressAllowed'].map(name => [name, (...args) => { touched.push(name); return world.lane[name](...args); }]));
  const walletFor = createWalletFor({ lane: { ...world.lane, ...watched }, guard: world.guard, openStepSession: open });
  await world.runLocked(async owner => {
    const { input, bytes } = await world.renewal(PURCHASE), ask = (more = {}) => () => walletFor(owner, step({ stages: [], approval: 'R', ...more }));
    await approve(owner, 1);
    await refuses(MISSING, ask());
    // The guard itself takes no forged, changed or used selection, and saves nothing for one.
    const { input: other } = await world.renewal(PURCHASE, { sessionPublicKey: '5'.repeat(64) }), record = approvedSelection => () => world.guard.recordReapproval(owner, { ...input, approvedSelection });
    const mismatched = world.issueSelection(other);
    for (const selection of [Object.freeze({}), undefined, mismatched]) await refuses(BAD_SELECTION, record(selection));
    // A refused selection is voided before comparison and cannot be used for its original payload either.
    await refuses(BAD_SELECTION, () => world.guard.recordReapproval(owner, { ...other, approvedSelection: mismatched }));

    const used = world.issueSelection(input), saved = await record(used)();
    assert.deepEqual([saved.payloadHash, saved.round], [sha256Hex(bytes), 1]);
    assert.deepEqual({ ...world.guard.reapproval(PURCHASE) }, { round: 1, sessionPublicKey: '3'.repeat(64), expiresAt: START + 30_000, open: true });
    await refuses(BAD_SELECTION, record(used));

    const { step: opened } = await opens(ask());
    assert.deepEqual([opened.stages, opened.approval], [[], 'R']);
    await opens(ask({ stillCovers: () => assert.fail('a step without stages has nothing to ask') }));
    assert.deepEqual(touched, []);
    await world.guard.closeBinding(owner, { purchaseId: PURCHASE, approval: 'R' });
    await refuses(CLOSED, ask());
  });
});

test("walletFor hands the opener the guard's approve, the step's own fields and exactly two synchronous checks", async t => {
  const { world, open, step, opens, approve, bind } = await setup(t), asked = [];
  const lane = { ...world.lane, egressAllowed(request) { asked.push(request); return world.lane.egressAllowed(request); } };
  const walletFor = createWalletFor({ lane, guard: world.guard, openStepSession: open });
  await world.runLocked(async owner => {
    await approve(owner, 1);
    for (const stage of ['anchor', 'payment']) await bind(owner, stage);
    const stages = ['anchor', 'payment'], { registration, stillCovers } = world.openStep(owner, { stages });
    const { owner: given, step: { approve: asks, startSending, synchronousChecks, stages: registered, ...fields } } = await opens(() => walletFor(owner, step({ stages, stillCovers })));
    assert.equal(given, owner);
    assert.deepEqual(fields, { purchaseId: PURCHASE, operationId: PURCHASE, priceOs: 1_000_000_000n, deadlineAt: DEADLINE, approval: 1 });
    assert.deepEqual([asks, startSending], [world.guard.approve, world.guard.startSending]);
    assert.ok(Object.isFrozen(synchronousChecks) && Object.isFrozen(registered));
    assert.equal(synchronousChecks.length, 2);
    assert.equal(synchronousChecks[0], world.guard.finalCheck);

    const [, check] = synchronousChecks;
    stages.length = 0;
    assert.equal(check({ phase: 'sign' }), undefined);
    assert.deepEqual(asked, []);
    for (const phase of ['confirmTx', 'broadcastTx']) {
      asked.length = 0;
      assert.equal(check({ phase }), undefined);
      assert.deepEqual(asked, [{ operationId: PURCHASE, stage: 'anchor' }, { operationId: PURCHASE, stage: 'payment' }]);
    }
    world.advance(DAY_MS);
    assert.throws(() => check({ phase: 'broadcastTx' }), { code: DAY_CHANGED });
    world.advance(-DAY_MS, { counter: false });
    assert.equal(check({ phase: 'broadcastTx' }), undefined);
    registration.release();
    assert.throws(() => check({ phase: 'broadcastTx' }), { code: INVALID });
  });
});

test('walletFor resolves the very object the opener returned, with no member added, dropped or wrapped, and an opener refusal passes through unchanged', async t => {
  const members = Object.fromEntries(MEMBERS.map(name => [name, () => name])), given = { ...members, marker: 'kept' }, failure = new Error('the opener refused');
  const { world, walletFor, step, approve } = await setup(t, (_, count) => { if (count > 1) throw failure; return given; });
  await world.runLocked(async owner => {
    await approve(owner, 1);
    const { stillCovers } = world.openStep(owner, { stages: ['anchor'] }), wallet = await walletFor(owner, step({ stillCovers }));
    assert.equal(wallet, given);
    assert.equal(Object.isFrozen(wallet), false);
    assert.deepEqual(wallet, { ...members, marker: 'kept' });
    await assert.rejects(walletFor(owner, step({ stillCovers })), error => error === failure);
  });
});

test('walletFor opens the session in the same turn as its checks, so nothing can close between them', async t => {
  const { world, open, walletFor, step, approve } = await setup(t);
  await world.runLocked(async owner => {
    await approve(owner, 1);
    const { registration, stillCovers } = world.openStep(owner, { stages: ['anchor'] });
    const opening = walletFor(owner, step({ stillCovers })), opened = open.calls.length;
    registration.release();
    const closing = world.guard.closeBinding(owner, { purchaseId: PURCHASE, approval: 1 });
    assert.equal(opened, 1);
    const { step: { stages, approval, purchaseId } } = open.calls[0];
    assert.deepEqual([stages, approval, purchaseId], [['anchor'], 1, PURCHASE]);
    await Promise.all([opening, closing]);
  });
});

test('walletFor calls for two steps share no state', async t => {
  const both = Promise.withResolvers();
  const { world, open, walletFor, step, approve } = await setup(t, async ({ purchaseId }, count) => { if (count === 2) both.resolve(); await both.promise; return { purchaseId }; });
  await world.runLocked(async owner => {
    const ids = [PURCHASE, OTHER_PURCHASE], steps = [];
    for (const id of ids) {
      await approve(owner, 1, id);
      steps.push(step({ purchaseId: id, operationId: id, stillCovers: world.openStep(owner, { stages: ['anchor'], purchaseId: id }).stillCovers }));
    }
    const wallets = await Promise.all(steps.map(each => walletFor(owner, each)));
    assert.deepEqual(wallets, ids.map(purchaseId => ({ purchaseId })));
    assert.deepEqual(open.calls.map(({ step: { purchaseId, operationId } }) => [purchaseId, operationId]), ids.map(id => [id, id]));
    assert.notEqual(open.calls[0].step.synchronousChecks, open.calls[1].step.synchronousChecks);
  });
});

test("walletFor's source imports no client package, names no keystore path or passphrase and holds no amount", () => {
  const source = readFileSync(new URL('../../src/wallet-for.mjs', import.meta.url), 'utf8');
  for (const found of [/@kynesyslabs\//, /['"](?:node:)?fs(?:\/promises)?['"]/, /keystore/i, /passphrase/i, /\b\d[\d_]{3,}n?\b/]) assert.doesNotMatch(source, found);
});

test('walletFor refuses a missing or unknown stage, handle, approval or purchase before any session is opened', async t => {
  const { world, walletFor, step, refuses, opens, approve } = await setup(t);
  await world.runLocked(async owner => {
    await approve(owner, 1);
    const { stillCovers } = world.openStep(owner, { stages: ['anchor'] }), ask = more => () => walletFor(owner, step({ stillCovers, ...more }));
    await opens(ask());
    const before = await world.effects();
    for (const stages of [undefined, null, 7]) await assert.rejects(ask({ stages }), TypeError);
    assert.deepEqual(await world.effects(), before);
    for (const given of [undefined, null, 'anchor', {}]) await refuses(INVALID, ask({ stillCovers: given }));
    for (const stages of [['refund'], [7], ['payment']]) await refuses(INVALID, ask({ stages }));
    for (const approval of [3, '1', undefined]) await refuses('approval_write_unknown', ask({ approval }));
    for (const approval of [2, 'R']) await refuses(MISSING, ask({ approval }));
    for (const purchaseId of [OTHER_PURCHASE, 'pur_0000000000000000']) await refuses(MISSING, ask({ purchaseId }));
    await opens(ask());
    await world.guard.closeBinding(owner, { purchaseId: PURCHASE, approval: 1 });
    await refuses(CLOSED, ask());
  });
});

test('walletFor leaves a malformed owner, price or deadline to the opener and an unknown operation to the first-byte check', async t => {
  const failure = Object.assign(new Error('refused before opening'), { code: 'purchase_composition_invalid' });
  const { world, open, walletFor, step, approve, bind } = await setup(t, ({ priceOs, deadlineAt }) => {
    if (open.calls.at(-1).owner === undefined || typeof priceOs !== 'bigint' || typeof deadlineAt !== 'number') throw failure;
    return {};
  });
  await world.runLocked(async owner => {
    await approve(owner, 1);
    await bind(owner, 'anchor');
    const { stillCovers } = world.openStep(owner, { stages: ['anchor'] }), before = await world.effects();
    for (const [given, more] of [[undefined, {}], [owner, { priceOs: '1' }], [owner, { deadlineAt: 'soon' }]]) {
      open.calls.length = 0;
      await assert.rejects(walletFor(given, step({ stillCovers, ...more })), error => error === failure);
      assert.equal(open.calls.length, 1);
    }
    open.calls.length = 0;
    await walletFor(owner, step({ stillCovers, operationId: OTHER_PURCHASE }));
    assert.equal(open.calls.length, 1);
    const [{ step: { synchronousChecks: [, check] } }] = open.calls;
    assert.throws(() => check({ phase: 'confirmTx' }), { code: INVALID });
    assert.equal(check({ phase: 'sign' }), undefined);
    assert.deepEqual(await world.effects(), before);
  });
});

/** The real step frame over the world and its installed wallet. `seen` keeps what the wallet function and the guard were given. */
async function frameSetup(t) {
  const world = await createWalletForWorld(t), { rig, guard, lane, clock, journal } = world, seen = { gates: [], steps: [], begun: [], stages: [], lane: [], reads: 0, reconciled: 0, wallets: [] };
  const walletFor = createWalletFor({ lane, guard, async openStepSession(...given) { seen.wallets.push(await rig.openStepSession(...given)); return seen.wallets.at(-1); } });
  const readers = Object.fromEntries(Object.entries({ operation: world.readOperation, history: () => [], token: () => 'TEST-handoff-token' })
    .map(([name, read]) => [name, id => { seen.reads++; world.readOperation(id); return read(id); }]));
  const inputs = { readers, clock, journal, reconciliation: { requireReconciled() { seen.reconciled++; } },
    walletFor(owner, step) { seen.steps.push(step); return walletFor(owner, step); },
    guard: { ...guard, beginStep(owner, step) { seen.begun.push(step); return guard.beginStep(owner, step); } },
    lane: { ...lane, coverage(...args) { seen.lane.push('coverage'); return lane.coverage(...args); },
      registerStep(...args) {
        seen.lane.push('registerStep');
        const handle = lane.registerStep(...args);
        return { release() { seen.lane.push('release'); handle.release(); }, stillCovers(stage) { seen.stages.push(stage); return handle.stillCovers(stage); } };
      } },
    gates: { agreement({ id }) { seen.gates.push(['agreement', id]); }, payee({ id }) { seen.gates.push(['payee', id]); }, async freeFor(id, options) { seen.gates.push(['freeFor', id, options]); } } };
  const run = (work, more = {}) => createStepFrame(inputs)({ purchaseId: PURCHASE, operationId: PURCHASE, priceOs: world.priceOs, stages: ['anchor'], deadlineAt: clock.now() + 10_000, approval: 1,
    record: async () => ({ operation: readers.operation(PURCHASE) }), work, ...more });
  return { world, rig, seen, inputs, run, approve1: () => world.runLocked(owner => world.openApproval1(owner, world.binding1(PURCHASE))) };
}

test('the wallet the step frame hands to work is the very object walletFor returned, with both paid methods', async t => {
  const { rig, seen, inputs, run, approve1 } = await frameSetup(t);
  await approve1();
  assert.throws(() => createStepFrame({ ...inputs, gates: undefined }), { code: 'buyer_operation_refused' });
  assert.deepEqual(rig.counts(), { keystoreEntries: 0, signatures: 0, sends: 0 });
  const answer = await run(({ wallet, token }) => {
    assert.equal(wallet, seen.wallets[0]);
    assert.deepEqual(Object.keys(wallet).sort(), MEMBERS);
    for (const name of ['request', 'preparePaidWrite', 'authorizePaidWrite']) assert.equal(typeof wallet[name] === 'function' && wallet[name], rig.lastView()[name], name);
    assert.equal(rig.lastView().actionsAdmitted, true);
    assert.equal(rig.closes(), 0);
    return token;
  });
  assert.equal(answer, 'TEST-handoff-token');
  assert.deepEqual([rig.closes(), rig.counts(), seen.reconciled], [1, { keystoreEntries: 1, signatures: 0, sends: 0 }, 1]);
  assert.deepEqual(seen.gates, [['agreement', PURCHASE], ['payee', PURCHASE], ['freeFor', PURCHASE, { paying: false }]]);
});

test('a paid request without a permit is refused through the wallet the frame hands to work, with zero signatures and zero sends', async t => {
  const { rig, run, approve1 } = await frameSetup(t), transaction = { type: 'native', to: '0x' + '2'.repeat(64) }, request = { method: 'sendTransaction', params: [transaction] };
  await approve1();
  const codes = await run(async ({ wallet }) => {
    const ask = async () => {
      const answers = [await wallet.request(request), await wallet.request(request, { paidApproval: Object.freeze({}) })];
      return answers.map(({ success, error }) => [success, error.code]);
    };
    let accepted = false;
    const inside = await wallet.runStep(async () => { accepted = true; return ask(); });
    assert.ok(accepted, 'the pass was accepted');
    return [...inside, ...await ask()];
  });
  assert.deepEqual(codes, Array(4).fill([false, 'paid_approval_required']));
  assert.deepEqual(rig.counts(), { keystoreEntries: 1, signatures: 0, sends: 0 });
});

test('a permitted paid write that is not claimed in the guard is refused by synchronousChecks before any signature or send', async t => {
  const { world, rig, run, approve1 } = await frameSetup(t);
  await approve1();
  const payee = world.readOperation(PURCHASE).payee, amount = String(world.priceOs);
  const request = {
    method: 'sendTransaction',
    params: [{
      content: {
        type: 'native', from: world.address, to: payee, amount,
        data: ['native', { nativeOperation: 'send', args: [payee, amount] }],
        nonce: 8, timestamp: START,
        transaction_fee: { network_fee: 0, rpc_fee: 0, additional_fee: 0, rpc_address: null },
      },
      signature: null, hash: '', status: '', blockNumber: null,
    }],
  };
  const answer = await run(async ({ wallet }) => {
    const { prepared, content } = await wallet.preparePaidWrite(request, { feeCeilingOs: PAID_WRITE_FEE_CEILING_OS });
    const permit = await wallet.authorizePaidWrite(prepared, content);
    return wallet.runStep(() => wallet.request(request, { paidApproval: permit }));
  });
  assert.equal(answer.success, false);
  assert.equal(answer.error.code, 'approval_write_unclaimed');
  assert.deepEqual(rig.counts(), { keystoreEntries: 1, signatures: 0, sends: 0 });
});

test('one wallet pass can run at a lower fee limit and never at a higher or malformed one', async t => {
  const { rig, run, approve1 } = await frameSetup(t), LOWER = '14999999999';
  await approve1();
  await run(async ({ wallet }) => {
    const ran = [];
    assert.equal(await wallet.runStep(async () => { ran.push('own'); return 'the result of work'; }), 'the result of work');
    await wallet.runStep(async () => { ran.push('lower'); }, { feeCeilingOs: LOWER });
    await wallet.runStep(async () => { ran.push('own'); });
    assert.deepEqual([ran, rig.passes], [['own', 'lower', 'own'], [PAID_WRITE_FEE_CEILING_OS, LOWER, PAID_WRITE_FEE_CEILING_OS]]);
    const fences = rig.fences();
    for (const feeCeilingOs of ['0', '01', '1.5', 1, 1n, String(BigInt(PAID_WRITE_FEE_CEILING_OS) + 1n)])
      await assert.rejects(wallet.runStep(() => assert.fail('a refused pass runs nothing'), { feeCeilingOs }), { code: 'purchase_composition_invalid', details: { field: 'feeCeilingOs' } });
    assert.deepEqual([rig.fences(), rig.passes.length], [fences, 3]);
  });
});

test("a stage-free re-approval step reaches walletFor through the real frame with no registration and gets the opener's own view", async t => {
  const { world, rig, seen, run } = await frameSetup(t);
  await world.runLocked(async owner => {
    const { input, bytes } = await world.renewal(PURCHASE), saved = await world.openReapproval(owner, input);
    assert.deepEqual([saved.payloadHash, saved.round], [sha256Hex(bytes), world.guard.reapproval(PURCHASE).round]);
  });
  const renewal = { stages: [], approval: 'R' };
  await run(({ wallet }) => { assert.equal(wallet, seen.wallets[0]); }, renewal);
  assert.deepEqual([rig.counts().keystoreEntries, rig.closes(), seen.lane, seen.stages], [1, 1, [], []]);
  const [{ stages, approval }] = seen.steps;
  assert.deepEqual([stages, approval, 'stillCovers' in seen.steps[0], 'stillCovers' in seen.begun[0]], [[], 'R', false, false]);
  assert.deepEqual(seen.gates, [['agreement', PURCHASE], ['payee', PURCHASE], ['freeFor', PURCHASE, { paying: true }]]);

  // A step with a stage gives one and the same function to the guard and to the wallet.
  await run(() => {});
  assert.equal(typeof seen.steps[1].stillCovers, 'function');
  assert.equal(seen.begun[1].stillCovers, seen.steps[1].stillCovers);
  assert.deepEqual([seen.stages, seen.lane, rig.closes()], [['anchor'], ['coverage', 'registerStep', 'release'], 2]);

  await world.runLocked(owner => world.guard.closeBinding(owner, { purchaseId: PURCHASE, approval: 'R' }));
  await assert.rejects(run(() => assert.fail('a closed re-approval opens nothing'), renewal), { code: CLOSED });
  assert.deepEqual([seen.steps.length, rig.counts()], [2, { keystoreEntries: 2, signatures: 0, sends: 0 }]);
});

test("a step ends by the process's own counter as well as by the calendar, and one signature before that goes through", async t => {
  const { world, run, approve1 } = await frameSetup(t), { payload } = world.readOperation(PURCHASE).state.protocol.sessionDelegation, { recordDigest, localDigest, authorityDigest, profile } = world.binding;
  await approve1();
  await world.runLocked(owner => world.lane.bindReservedWrite(owner, { purchaseId: PURCHASE, operationId: PURCHASE, stage: 'anchor', reservedWriteId: 'create-fixture' }));
  const message = (await sellerSessionDelegationSigningBytes(payload, world.binding, world.currentLocal())).toString('utf8');
  await run(async ({ owner, wallet }) => {
    const input = { purchaseId: PURCHASE, approval: 1, kind: 'delegation', operationId: PURCHASE, walletRequest: { method: 'sign', address: world.address, message },
      material: { payload, bindingDigests: { recordDigest, localDigest, authorityDigest, profile } } };
    const sign = async () => { await world.guard.expect(owner, input); return wallet.request({ method: 'sign', params: [message] }); };
    const { success, data } = await sign();
    assert.ok(success && data.signature);
    world.tick(10_000);
    await assert.rejects(sign, { code: 'unavailable' });
    assert.equal((await wallet.request({ method: 'sign', params: [message] })).success, false);
    assert.equal(world.guard.lastRefusal(PURCHASE).code, 'unavailable');
  });
});
