// Direct verification of the recovery stage over the real stage, gate, descriptor store, bounded HTTP reader and dialog text.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import * as createStageModule from '../public/portal-intent/create-stage.mjs';
import { createIntentGate } from '../public/portal-intent/gate.mjs';
import { buildIntent, describeRecovery } from '../public/portal-intent/intent.mjs';
import { createApprovalController } from '../public/portal/embedded-wallet/approval.mjs';
import { boundedJson } from '../public/portal/embedded-wallet/bounded-http.mjs';
import { createDescriptorStore } from '../public/portal/agreement-create-descriptor.mjs';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../public/portal/seller-session-delegation.mjs';
import { now as BASE_NOW, purchase } from './helpers/tp1-create-content.mjs';
import { createFakeClock } from './helpers/wallet-fence-doubles.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import c0 from './fixtures/c0-agreement.json' with { type: 'json' };


const { createStage5 } = createStageModule;
const PURCHASE = 'pur_stage_rec_1';
const TOKEN = 'tok_stage_rec_1';
const ORIGIN = 'https://127.0.0.1:8443';
const HASH = 'a1'.repeat(32);
const AGREEMENT_HASH = 'b2'.repeat(32);
const APPROVAL_REVISION = `start:${'c3'.repeat(32)}`;
const JOURNAL_CAP = 'J'.repeat(43);
const RELAY_CAP = 'R'.repeat(43);
const SCOPE = { agreementHash: AGREEMENT_HASH, approvalRevision: APPROVAL_REVISION };

const SENTENCES = {
  readback_only: "The state of this purchase's Agreement creation has not been verified. Nothing was signed or sent now.",
  'signed-held': 'The signed request to create this Agreement has no recorded broadcast. Nothing was signed or sent now.',
  'broadcast-unknown': 'It is unclear whether the signed request to create this Agreement reached the network. Nothing was signed or sent now.',
  'pending-retirement': 'The request to create this Agreement is awaiting retirement. Nothing was signed or sent now.',
  retired: 'The request to create this Agreement has been retired. Nothing was signed or sent now.',
};

const makeDescriptor = (over = {}) => ({
  operationId: PURCHASE,
  deliveryId: 'delivery_0000000001',
  requestHash: 'd4'.repeat(32),
  request: JSON.stringify({ kind: 'create', agreementHash: 'e5'.repeat(32) }),
  kind: 'agreement-create',
  agreementHash: AGREEMENT_HASH,
  approvalRevision: APPROVAL_REVISION,
  journalCapability: JOURNAL_CAP,
  relayCapabilities: [{ capability: RELAY_CAP, expiresAt: '2026-12-24T12:00:00.000Z' }],
  confirmation: null,
  ...over,
});

const makeStart = (endMs = BASE_NOW + 300_000) => ({
  intent: { id: 'rec_aaaaaaaaaaaaaaaa', expiresAt: new Date(endMs).toISOString() },
  resume: { kind: 'create-recovery', delivery: { id: 'delivery_0000000001', state: 'claimed' } },
});

const signedHistory = (id = PURCHASE, extra = [], over = {}) => ({
  lane: JSON.stringify(['create', id]),
  identity: { operationId: id, pinVersion: 'pin-v1', approvalRevision: APPROVAL_REVISION },
  hash: HASH,
  records: [{ seq: 1, kind: 'signed', passId: 'pass-1' }, ...extra],
  ...over,
});

const emptyHistory = (id = PURCHASE) => ({
  lane: JSON.stringify(['create', id]),
  identity: null,
  hash: null,
  records: [],
});

class DialogNode {
  constructor(tag) { this.tag = tag; this.attributes = {}; this.children = []; this.listeners = new Map(); this.open = false; this.isConnected = false; }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  append(...nodes) { for (const n of nodes) { n.parent = this; n.isConnected = true; this.children.push(n); } }
  remove() { this.isConnected = false; if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  dispatch(type, event = {}) { const ev = { type, isTrusted: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event }; for (const fn of this.listeners.get(type) ?? []) fn(ev); return ev; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  focus() {}
  get textContent() { return this._text ?? this.children.map((c) => c.textContent).join(''); }
  set textContent(v) { this._text = String(v); }
}

function installDialogDom(t) {
  const host = new DialogNode('div');
  host.isConnected = true;
  const saved = { Node: globalThis.Node, document: globalThis.document };
  globalThis.Node = DialogNode;
  globalThis.document = {
    activeElement: null,
    createElement: (tag) => new DialogNode(tag),
    createTextNode: (v) => Object.assign(new DialogNode('text'), { textContent: v }),
  };
  t.after(() => {
    if (saved.Node === undefined) delete globalThis.Node; else globalThis.Node = saved.Node;
    if (saved.document === undefined) delete globalThis.document; else globalThis.document = saved.document;
  });
  const walk = (n = host) => [n, ...n.children.flatMap(walk)];
  return { host, walk, dialogs: () => walk().filter((n) => n.tag === 'dialog'), buttons: (root = host) => walk(root).filter((n) => n.tag === 'button') };
}

// Builds the real stage, real gate, real descriptor store and an envelope-unwrapping facade over a request-recording stub session.
async function directWorld(t, {
  commit = true,
  descriptorOverride = null,
  historyResponse = async () => ({ success: true, data: signedHistory(), error: null }),
  omitFacadeMethod = false,
  fetchImpl = null,
  apiImpl = async () => ({ id: PURCHASE, status: 'agreement_pending' }),
  clock = undefined,
  removeFail = false,
  readImpl = null,
  removeImpl = null,
  useDom = false,
} = {}) {
  const address = purchase(sameWireProfile).wallet;
  const walletSession = { isLocked: () => false, getPublicAccount: () => ({ address }), request: () => assert.fail('unexpected wallet request') };
  const idb = createFakeIndexedDb();
  const realStore = createDescriptorStore({ indexedDB: idb });
  if (commit) await realStore.commit(makeDescriptor());
  const events = [];
  const sessionRequests = [];
  const removeCalls = [];
  const fetchCalls = [];
  const apiCalls = [];
  const openedEnvelopes = [];
  const dialogs = [];
  let nowCalls = 0;
  let clockMs = BASE_NOW;

  const dom = useDom ? installDialogDom(t) : null;
  const controller = dom ? createApprovalController(dom.host, { timeoutMs: 30_000 }) : null;
  const approve = controller
    ? (req) => { dialogs.push(req); return controller.approve(req); }
    : async (req) => { dialogs.push(req); events.push('dialog'); req.onShown?.(); return true; };

  const gate = createIntentGate({
    checkSignature: async () => true,
    approve, checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => clockMs,
  });
  gate.attach(walletSession);

  const wrappedGate = {
    checkedClaimContext: () => gate.checkedClaimContext(),
    signCreateClaim: (...a) => gate.signCreateClaim(...a),
    expectAgreementCreate: () => gate.expectAgreementCreate(),
    coverCreate: (...a) => gate.coverCreate(...a),
    get active() { return gate.active; },
    openReadbackOnly(next) {
      events.push('openReadbackOnly');
      openedEnvelopes.push(next);
      return gate.openReadbackOnly(next);
    },
  };

  const descriptors = descriptorOverride ?? {
    async read(id) { events.push('descriptor.read'); return (readImpl ?? realStore.read)(id); },
    commit: (rec) => realStore.commit(rec),
    async remove(id, proof) {
      events.push('descriptor.remove');
      removeCalls.push({ id, proof });
      if (removeFail) throw Object.assign(new Error('remove failed'), { code: 'descriptor_unavailable' });
      if (removeImpl) return removeImpl(id, proof);
      return realStore.remove(id, proof);
    },
  };

  const stubSession = {
    async request(args) {
      events.push(`session.${args.method}`);
      sessionRequests.push(args);
      return historyResponse(args);
    },
  };

  const facade = omitFacadeMethod
    ? Object.freeze({ request: (a) => stubSession.request(a), setRelayAccess() { assert.fail('unexpected relay'); }, bindCreateJournal() { assert.fail('unexpected journal'); } })
    : Object.freeze({
      request: (a) => stubSession.request(a),
      setRelayAccess() { assert.fail('unexpected relay'); },
      bindCreateJournal() { assert.fail('unexpected journal'); },
      async readCreateHistory(operationId) {
        const answer = await stubSession.request({ method: 'readEffectHistory', params: [{ lane: createStageModule.createEffectLane(operationId) }] });
        if (answer?.success !== true) throw Object.assign(new Error('The wallet did not return this history.'), { code: answer?.error?.code });
        return answer.data;
      },
    });

  const httpBounded = (url, opts) => {
    events.push('boundedJson');
    fetchCalls.push({ url, opts });
    if (!fetchImpl) throw new Error('unexpected retire POST');
    return boundedJson(url, { ...opts, fetchImpl });
  };

  const stage5 = createStage5({
    descriptors,
    makeJournal: () => { throw new Error('recovery must never build a journal'); },
    boundedJson: httpBounded,
    session: facade,
    now: () => { nowCalls += 1; return clockMs; },
    ...(clock !== undefined && { clock }),
  });

  const api = async (path, body) => {
    events.push('api.view');
    apiCalls.push({ path, body });
    return apiImpl(path, body);
  };

  const run = (overrides = {}) => stage5({
    id: PURCHASE, token: TOKEN, address, gate: wrappedGate, api, origin: ORIGIN, view: {}, start: makeStart(), recovery: true, ...overrides,
  });

  return {
    address, gate, wrappedGate, dom, realStore, events, sessionRequests, removeCalls, fetchCalls, apiCalls, openedEnvelopes, dialogs,
    get nowCalls() { return nowCalls; },
    setClockMs(ms) { clockMs = ms; },
    run,
  };
}

const READ_LIMIT_MS = 10_000;
const never = () => new Promise(() => {});
const reply = (status, body) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Lets pending work run until `done()` holds, for at most 100 turns of the event loop.
async function turnsUntil(done) {
  for (let turn = 0; turn < 100 && !done(); turn += 1) await new Promise((r) => setImmediate(r));
}

// Starts a recovery, waits until its step `waiting` runs and never answers, and checks that the dialog opens exactly at the
// limit and not before. `advance(ms)` moves the time of the step. Returns the recovery's answer.
async function answerAtLimit(w, waiting, advance) {
  const pending = w.run();
  await turnsUntil(() => w.events.includes(waiting));
  assert.ok(w.events.includes(waiting), `the recovery reaches ${waiting}`);
  advance(READ_LIMIT_MS - 1);
  await turnsUntil(() => w.openedEnvelopes.length > 0);
  assert.equal(w.openedEnvelopes.length, 0, 'no dialog before the limit');
  advance(1);
  await turnsUntil(() => w.openedEnvelopes.length > 0);
  assert.equal(w.openedEnvelopes.length, 1, 'the dialog opens at the limit');
  const answer = await pending;
  assert.deepStrictEqual(w.openedEnvelopes[0].answer, answer);
  assert.equal(w.dialogs.length, 1);
  assert.equal(w.dialogs[0].message, describeRecovery(answer));
  return answer;
}

test('a removal of the saved record that never answers ends at its time limit and the dialog opens with the retired answer', async (t) => {
  const clock = createFakeClock();
  const w = await directWorld(t, {
    clock, historyResponse: async () => ({ success: true, data: emptyHistory(), error: null }),
    fetchImpl: reply(200, { retirement: { state: 'retired' } }), removeImpl: never,
  });
  const answer = await answerAtLimit(w, 'descriptor.remove', (ms) => clock.advance(ms));
  assert.deepStrictEqual(answer, { kind: 'recovery', answer: 'retired', code: null, scope: SCOPE, recheck: false });
  assert.deepEqual(w.removeCalls, [{ id: PURCHASE, proof: { retirement: 'retired' } }]);
  assert.equal(w.fetchCalls.length, 1);
  assert.deepEqual(await w.realStore.read(PURCHASE), makeDescriptor(), 'the record stays for the next recovery');
  assert.equal(clock.pendingTimers(), 0);
});

test('a read of the saved record that never answers ends at its time limit and nothing else is asked', async (t) => {
  const clock = createFakeClock();
  const w = await directWorld(t, { clock, readImpl: never });
  const answer = await answerAtLimit(w, 'descriptor.read', (ms) => clock.advance(ms));
  assert.deepStrictEqual(answer, { kind: 'recovery', answer: 'readback_only', code: 'descriptor_unreadable', scope: null, recheck: false });
  assert.deepEqual([w.sessionRequests.length, w.fetchCalls.length, w.apiCalls.length, w.removeCalls.length], [0, 0, 0, 0]);
  assert.equal(clock.pendingTimers(), 0);
});

test("a history read of the wallet that never answers ends at its time limit with the timeout code and nothing is retired", async (t) => {
  const clock = createFakeClock();
  const w = await directWorld(t, { clock, historyResponse: never });
  const answer = await answerAtLimit(w, 'session.readEffectHistory', (ms) => clock.advance(ms));
  assert.deepStrictEqual(answer, { kind: 'recovery', answer: 'readback_only', code: 'bounded_timeout', scope: SCOPE, recheck: false });
  assert.deepEqual([w.sessionRequests.length, w.fetchCalls.length, w.apiCalls.length, w.removeCalls.length], [1, 0, 0, 0]);
  assert.deepEqual(await w.realStore.read(PURCHASE), makeDescriptor());
  assert.equal(clock.pendingTimers(), 0);
});

test('a retire request without an answer ends at its time limit with the timeout code and keeps the saved record', async (t) => {
  // No clock is given, as on the page: the limit runs on the timers of the browser.
  const w = await directWorld(t, { historyResponse: async () => ({ success: true, data: emptyHistory(), error: null }), fetchImpl: never });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answer = await answerAtLimit(w, 'boundedJson', (ms) => t.mock.timers.tick(ms));
  assert.deepStrictEqual(answer, { kind: 'recovery', answer: 'readback_only', code: 'bounded_timeout', scope: SCOPE, recheck: false });
  assert.deepEqual([w.fetchCalls.length, w.removeCalls.length], [1, 0]);
  assert.deepEqual(await w.realStore.read(PURCHASE), makeDescriptor());
});

test('the time limit of the retire request runs on the clock that the stage was given', async (t) => {
  const clock = createFakeClock();
  const w = await directWorld(t, { clock, historyResponse: async () => ({ success: true, data: emptyHistory(), error: null }), fetchImpl: never });
  const answer = await answerAtLimit(w, 'boundedJson', (ms) => clock.advance(ms));
  assert.equal(answer.code, 'bounded_timeout');
  assert.strictEqual(w.fetchCalls[0].opts.clock, clock);
  assert.equal(clock.pendingTimers(), 0);
});

test('a history record whose cause, stage or pass id has another shape makes the history malformed', async (t) => {
  const last = (over) => signedHistory(PURCHASE, [
    { seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'p1' },
    { seq: 3, kind: 'broadcast-withheld', stage: 'broadcast', passId: 'p1', cause: { code: 'writes_stopped' }, ...over },
  ]);
  const run = async (data) => {
    const w = await directWorld(t, { historyResponse: async () => ({ success: true, data, error: null }) });
    return { w, answer: await w.run() };
  };
  assert.equal((await run(last({}))).answer.answer, 'signed-held', 'the same history with every member in its shape is read');
  for (const [label, over] of [
    ['cause is a text', { cause: 'writes_stopped' }],
    ['cause is null', { cause: null }],
    ['cause is a list', { cause: ['writes_stopped'] }],
    ['cause without a code', { cause: {} }],
    ['cause whose code is a number', { cause: { code: 7 } }],
    ['cause with another member', { cause: { code: 'writes_stopped', message: 'text' } }],
    ['stage is a number', { stage: 7 }],
    ['pass id is a number', { passId: 7 }],
    ['pass id is missing', { passId: undefined }],
  ]) {
    const { w, answer } = await run(last(over));
    assert.deepStrictEqual(answer, { kind: 'recovery', answer: 'readback_only', code: 'history_malformed', scope: SCOPE, recheck: false }, label);
    assert.deepEqual([w.fetchCalls.length, w.removeCalls.length, w.apiCalls.length], [0, 0, 0], label);
  }
});

test('recovery requires stage text on stage records and accepts a signed record without it', async (t) => {
  for (const kind of ['signed', 'dispatch-started', 'confirm-acknowledged', 'broadcast-withheld']) {
    const data = signedHistory();
    if (kind !== 'signed') data.records.push({ seq: 2, kind, passId: 'pass-1' });
    const w = await directWorld(t, { historyResponse: async () => ({ success: true, data, error: null }) });
    const sign = t.mock.method(w.wrappedGate, 'signCreateClaim');
    const expected = kind === 'signed'
      ? { kind: 'recovery', answer: 'signed-held', code: null, scope: SCOPE, recheck: false }
      : { kind: 'recovery', answer: 'readback_only', code: 'history_malformed', scope: SCOPE, recheck: false };
    assert.deepStrictEqual(await w.run(), expected, kind);
    assert.deepStrictEqual(w.openedEnvelopes[0].answer, expected, kind);
    assert.equal(w.dialogs[0].message, describeRecovery(expected), kind);
    assert.deepEqual(w.events, ['descriptor.read', 'session.readEffectHistory', 'openReadbackOnly', 'dialog'], kind);
    assert.equal(sign.mock.callCount(), 0, kind);
    assert.deepEqual(await w.realStore.read(PURCHASE), makeDescriptor(), kind);
  }
});

test('createEffectLane builds the create effect lane tuple', () => {
  assert.equal(typeof createStageModule.createEffectLane, 'function');
  assert.equal(createStageModule.createEffectLane('pur_abc'), '["create","pur_abc"]');
});

test('unavailable, refused or malformed history is shown read-only with its reason', async (t) => {
  await t.test('facade without readCreateHistory gives history_unavailable and zero session requests', async (t) => {
    const w = await directWorld(t, { omitFacadeMethod: true });
    const res = await w.run();
    const expected = { kind: 'recovery', answer: 'readback_only', code: 'history_unavailable', scope: SCOPE, recheck: false };
    assert.deepStrictEqual(res, expected);
    assert.ok(Object.isFrozen(res));
    assert.deepStrictEqual(w.openedEnvelopes[0].answer, expected);
    assert.equal(w.sessionRequests.length, 0);
    assert.equal(w.fetchCalls.length, 0);
    assert.deepEqual(await w.realStore.read(PURCHASE), makeDescriptor());
  });

  await t.test('refused session read preserves safe code and falls back to history_unavailable without one', async (t) => {
    for (const [errCode, expectedCode] of [
      ['eb_indexeddb_unavailable', 'eb_indexeddb_unavailable'],
      ['wallet-locked', 'wallet-locked'],
      ['Unsafe Error Message', 'history_unavailable'],
      [undefined, 'history_unavailable'],
    ]) {
      const w = await directWorld(t, {
        historyResponse: async () => ({ success: false, data: null, error: errCode === undefined ? {} : { code: errCode, message: 'private detail' } }),
      });
      const res = await w.run();
      const expected = { kind: 'recovery', answer: 'readback_only', code: expectedCode, scope: SCOPE, recheck: false };
      assert.deepStrictEqual(res, expected, String(errCode));
      assert.deepStrictEqual(w.openedEnvelopes[0].answer, expected);
      assert.equal(w.dialogs[0].message.includes('private detail'), false);
      assert.equal(w.fetchCalls.length, 0);
      assert.deepEqual(await w.realStore.read(PURCHASE), makeDescriptor());
    }
  });

  await t.test('malformed history shapes give history_malformed and zero retire POSTs', async (t) => {
    const valid = signedHistory();
    const malformedCases = [
      ['extra top-level member', { ...valid, extra: true }],
      ['missing hash member', { lane: valid.lane, identity: valid.identity, records: valid.records }],
      ['wrong lane (other purchase)', { ...valid, lane: JSON.stringify(['create', 'pur_other']) }],
      ['wrong lane (anchor lane)', { ...valid, lane: JSON.stringify(['anchor', PURCHASE]) }],
      ['too many records', { ...valid, records: Array.from({ length: 65 }, (_, i) => ({ seq: i + 1, kind: 'signed', passId: 'p1' })) }],
      ['non-integer seq', { ...valid, records: [{ seq: 1.5, kind: 'signed', passId: 'p1' }] }],
      ['non-string kind', { ...valid, records: [{ seq: 1, kind: 7, passId: 'p1' }] }],
      ['extra record member', { ...valid, records: [{ seq: 1, kind: 'signed', passId: 'p1', extra: 1 }] }],
      ['null identity with records', { ...valid, identity: null }],
      ['null hash with signed record', { ...valid, hash: null }],
      ['array in place of a hash', { ...valid, hash: [HASH] }],
      ['sparse history', { ...valid, records: Array(1) }],
      ['short hash with signed record', { ...valid, hash: 'ab'.repeat(16) }],
      ['zero records with non-null identity', { lane: valid.lane, identity: valid.identity, hash: null, records: [] }],
      ['zero records with non-null hash', { lane: valid.lane, identity: null, hash: HASH, records: [] }],
    ];
    for (const [label, data] of malformedCases) {
      const w = await directWorld(t, { historyResponse: async () => ({ success: true, data, error: null }) });
      const res = await w.run();
      const expected = { kind: 'recovery', answer: 'readback_only', code: 'history_malformed', scope: SCOPE, recheck: false };
      assert.deepStrictEqual(res, expected, label);
      assert.deepStrictEqual(w.openedEnvelopes[0].answer, expected, label);
      assert.equal(w.dialogs[0].message, describeRecovery(expected), label);
      assert.equal(w.fetchCalls.length, 0, label);
      assert.equal(w.removeCalls.length, 0, label);
      assert.deepEqual(await w.realStore.read(PURCHASE), makeDescriptor(), label);
    }
  });

  await t.test('shape-valid unsigned lane gives lane_unsigned and never retires', async (t) => {
    for (const [label, data] of [
      ['first record observed', signedHistory(PURCHASE, [], { records: [{ seq: 1, kind: 'observed', passId: 'p1' }] })],
      ['signing-started only with null hash', { lane: JSON.stringify(['create', PURCHASE]), identity: { operationId: PURCHASE, pinVersion: 'pin-v1', approvalRevision: APPROVAL_REVISION }, hash: null, records: [{ seq: 1, kind: 'signing-started', passId: 'p1' }] }],
    ]) {
      const w = await directWorld(t, { historyResponse: async () => ({ success: true, data, error: null }) });
      const res = await w.run();
      const expected = { kind: 'recovery', answer: 'readback_only', code: 'lane_unsigned', scope: SCOPE, recheck: false };
      assert.deepStrictEqual(res, expected, label);
      assert.deepStrictEqual(w.openedEnvelopes[0].answer, expected, label);
      assert.equal(w.fetchCalls.length, 0, label);
      assert.deepEqual(await w.realStore.read(PURCHASE), makeDescriptor(), label);
    }
  });
});

test('missing or unreadable descriptor stops before history read and retire POST', async (t) => {
  const missing = await directWorld(t, { commit: false });
  const missingRes = await missing.run();
  assert.deepStrictEqual(missingRes, { kind: 'recovery', answer: 'readback_only', code: 'descriptor_missing', scope: null, recheck: false });
  assert.equal(missing.sessionRequests.length, 0);
  assert.equal(missing.fetchCalls.length, 0);
  assert.equal(missing.dialogs[0].message.includes('Agreement:'), false);

  const unreadable = await directWorld(t, {
    descriptorOverride: { read: async () => { throw Object.assign(new Error('open failed'), { code: 'descriptor_unavailable' }); }, remove: async () => {} },
  });
  const unreadableRes = await unreadable.run();
  assert.deepStrictEqual(unreadableRes, { kind: 'recovery', answer: 'readback_only', code: 'descriptor_unreadable', scope: null, recheck: false });
  assert.equal(unreadable.sessionRequests.length, 0);
  assert.equal(unreadable.fetchCalls.length, 0);
});

test('signed-held and broadcast-unknown classification, view read contract, no confirmed answer, and fresh reads', async (t) => {
  await t.test('signed-held classes show scope from descriptor and send nothing', async (t) => {
    const heldLanes = [
      ['signed only', signedHistory()],
      ['signing-started then signed', signedHistory(PURCHASE, [], { records: [{ seq: 1, kind: 'signing-started', passId: 'p1' }, { seq: 2, kind: 'signed', passId: 'p1' }] })],
      ['confirm-acknowledged with no broadcast', signedHistory(PURCHASE, [
        { seq: 2, kind: 'confirm-started', stage: 'confirm', passId: 'p1' },
        { seq: 3, kind: 'confirm-acknowledged', stage: 'confirm', passId: 'p1' },
      ])],
      ['broadcast-withheld with saved cause', signedHistory(PURCHASE, [
        { seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'p1' },
        { seq: 3, kind: 'broadcast-withheld', stage: 'broadcast', passId: 'p1', cause: { code: 'writes_stopped' } },
      ])],
    ];
    for (const [label, data] of heldLanes) {
      const w = await directWorld(t, { historyResponse: async () => ({ success: true, data, error: null }) });
      const res = await w.run();
      const expected = { kind: 'recovery', answer: 'signed-held', code: null, scope: SCOPE, recheck: false };
      assert.deepStrictEqual(res, expected, label);
      assert.deepStrictEqual(w.openedEnvelopes[0].answer, expected, label);
      assert.ok(w.dialogs[0].message.includes(SENTENCES['signed-held']), label);
      assert.ok(w.dialogs[0].message.includes(AGREEMENT_HASH), label);
      assert.equal(w.dialogs[0].message.includes('e5'.repeat(32)), false, 'scope must come from descriptor, not request bytes');
      assert.equal(w.apiCalls.length, 0, label);
      assert.equal(w.fetchCalls.length, 0, label);
      assert.equal(w.removeCalls.length, 0, label);
    }
  });

  await t.test('broadcast-unknown reads purchase view, ignores anchored view content, keeps descriptor, and maps view errors', async (t) => {
    const unknownLanes = [
      ['broadcast-started', signedHistory(PURCHASE, [{ seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'p1' }])],
      ['broadcast-acknowledged', signedHistory(PURCHASE, [
        { seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'p1' },
        { seq: 3, kind: 'broadcast-acknowledged', stage: 'broadcast', passId: 'p1' },
      ])],
      ['confirm-unknown', signedHistory(PURCHASE, [
        { seq: 2, kind: 'confirm-started', stage: 'confirm', passId: 'p1' },
        { seq: 3, kind: 'confirm-unknown', stage: 'confirm', passId: 'p1' },
      ])],
    ];
    for (const [label, data] of unknownLanes) {
      // View reports an anchored agreement matching descriptor hash; recovery must still answer broadcast-unknown and never remove descriptor.
      const w = await directWorld(t, {
        historyResponse: async () => ({ success: true, data, error: null }),
        apiImpl: async () => ({
          id: PURCHASE, status: 'settled_verified', delivery: { id: 'delivery_0000000001', state: 'claimed', retirement: 'retired' },
          evidence: { protocol: { agreement: { hash: AGREEMENT_HASH, anchorReceipt: { height: 42 } } } },
        }),
      });
      const res = await w.run();
      const expected = { kind: 'recovery', answer: 'broadcast-unknown', code: null, scope: SCOPE, recheck: true };
      assert.deepStrictEqual(res, expected, label);
      assert.deepStrictEqual(w.openedEnvelopes[0].answer, expected, label);
      assert.ok(w.dialogs[0].message.includes(SENTENCES['broadcast-unknown']), label);
      assert.deepEqual(w.apiCalls, [{ path: `/portal/api/purchase/${PURCHASE}/view`, body: { token: TOKEN } }], label);
      assert.equal(w.removeCalls.length, 0, label);
      assert.equal(w.fetchCalls.length, 0, label);
      assert.deepEqual(await w.realStore.read(PURCHASE), makeDescriptor(), label);
    }

    // View rejection with safe code preserves code; without code falls back to view_unavailable.
    for (const [err, expectedCode] of [
      [Object.assign(new Error('denied'), { code: 'purchase_not_found' }), 'purchase_not_found'],
      [new Error('network down'), 'view_unavailable'],
      [Object.assign(new Error('bad'), { code: 'Bad Code' }), 'view_unavailable'],
    ]) {
      const w = await directWorld(t, {
        historyResponse: async () => ({ success: true, data: signedHistory(PURCHASE, [{ seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'p1' }]), error: null }),
        apiImpl: async () => { throw err; },
      });
      const res = await w.run();
      assert.deepStrictEqual(res, { kind: 'recovery', answer: 'broadcast-unknown', code: expectedCode, scope: SCOPE, recheck: true });
      assert.equal(w.removeCalls.length, 0);
    }
  });

  await t.test('history is read and classified before openReadbackOnly and fresh on a second recovery', async (t) => {
    let records = [{ seq: 1, kind: 'signed', passId: 'p1' }];
    const w = await directWorld(t, {
      historyResponse: async () => ({ success: true, data: signedHistory(PURCHASE, [], { records: structuredClone(records) }), error: null }),
    });
    const first = await w.run();
    assert.equal(first.answer, 'signed-held');
    assert.deepEqual(w.events, ['descriptor.read', 'session.readEffectHistory', 'openReadbackOnly', 'dialog']);

    w.events.length = 0;
    records = [...records, { seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'p1' }];
    const second = await w.run();
    assert.equal(second.answer, 'broadcast-unknown');
    assert.deepEqual(w.events, ['descriptor.read', 'session.readEffectHistory', 'api.view', 'openReadbackOnly', 'dialog']);
    assert.equal(w.sessionRequests.filter((r) => r.method === 'resumeEffect').length, 0);
  });

  await t.test('a signed history saved under another pin version is held after one history request and no other session request', async (t) => {
    const changedPin = signedHistory(PURCHASE, [], { identity: { operationId: PURCHASE, pinVersion: 'pin-v0-old', approvalRevision: APPROVAL_REVISION } });
    const w = await directWorld(t, { historyResponse: async () => ({ success: true, data: changedPin, error: null }) });
    const res = await w.run();
    assert.equal(res.answer, 'signed-held');
    assert.deepEqual(w.sessionRequests, [{ method: 'readEffectHistory', params: [{ lane: JSON.stringify(['create', PURCHASE]) }] }]);
  });
});

test('a malformed or refused retirement reply keeps the descriptor and shows the reason', async (t) => {
  const jsonReply = (status, body) => async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const rawReply = (status, text) => async () => new Response(text, { status, headers: { 'content-type': 'text/html' } });

  const cases = [
    ['200 unknown state', jsonReply(200, { retirement: { state: 'unknown' } }), 'retire_malformed'],
    ['200 extra outer member with retired', jsonReply(200, { retirement: { state: 'retired' }, extra: 1 }), 'bounded_shape'],
    ['200 extra inner member with retired', jsonReply(200, { retirement: { state: 'retired', extra: 1 } }), 'bounded_shape'],
    ['200 missing retirement', jsonReply(200, {}), 'bounded_shape'],
    ['200 missing state', jsonReply(200, { retirement: {} }), 'bounded_shape'],
    ['200 non-string state', jsonReply(200, { retirement: { state: 1 } }), 'bounded_shape'],
    ['200 invalid JSON', rawReply(200, '<html>bad reply</html>'), 'bounded_malformed'],
    ['409 invalid JSON', rawReply(409, '<html>bad reply</html>'), 'bounded_malformed'],
    ['409 safe error code', jsonReply(409, { error: 'journal_locked' }), 'journal_locked'],
    ['409 empty object', jsonReply(409, {}), 'bounded_shape'],
    ['409 non-string error', jsonReply(409, { error: 1 }), 'bounded_shape'],
    ['409 unsafe error text', jsonReply(409, { error: 'unsafe error text' }), 'retire_refused'],
  ];

  for (const [label, fetchImpl, expectedCode] of cases) {
    const w = await directWorld(t, {
      historyResponse: async () => ({ success: true, data: emptyHistory(), error: null }),
      fetchImpl,
    });
    const res = await w.run();
    const expected = { kind: 'recovery', answer: 'readback_only', code: expectedCode, scope: SCOPE, recheck: false };
    assert.deepStrictEqual(res, expected, label);
    assert.deepStrictEqual(w.openedEnvelopes[0].answer, expected, label);
    assert.equal(w.dialogs[0].message, describeRecovery(expected), label);
    assert.equal(w.fetchCalls.length, 1, label);
    assert.equal(w.fetchCalls[0].url, `/portal/api/purchase/${PURCHASE}/agreement-create/retire`, label);
    assert.equal(w.fetchCalls[0].opts.headers['x-dacs-create-journal'], JOURNAL_CAP, label);
    assert.equal(w.fetchCalls[0].opts.body, canonicalize({ token: TOKEN, hash: null, history: [] }), label);
    assert.equal(w.fetchCalls[0].opts.maxBytes, 4_096, label);
    assert.equal(w.removeCalls.length, 0, label);
    assert.deepEqual(await w.realStore.read(PURCHASE), makeDescriptor(), label);
  }

  // Positive control: pending-retirement keeps descriptor; retired removes descriptor before opening dialog; failed remove keeps retired answer.
  const pendingW = await directWorld(t, {
    historyResponse: async () => ({ success: true, data: emptyHistory(), error: null }),
    fetchImpl: jsonReply(200, { retirement: { state: 'pending-retirement' } }),
  });
  assert.deepStrictEqual(await pendingW.run(), { kind: 'recovery', answer: 'pending-retirement', code: null, scope: SCOPE, recheck: false });
  assert.equal(pendingW.removeCalls.length, 0);
  assert.deepEqual(await pendingW.realStore.read(PURCHASE), makeDescriptor());

  const retiredW = await directWorld(t, {
    historyResponse: async () => ({ success: true, data: emptyHistory(), error: null }),
    fetchImpl: jsonReply(200, { retirement: { state: 'retired' } }),
  });
  assert.deepStrictEqual(await retiredW.run(), { kind: 'recovery', answer: 'retired', code: null, scope: SCOPE, recheck: false });
  assert.deepEqual(retiredW.removeCalls, [{ id: PURCHASE, proof: { retirement: 'retired' } }]);
  assert.deepEqual(retiredW.events, ['descriptor.read', 'session.readEffectHistory', 'boundedJson', 'descriptor.remove', 'openReadbackOnly', 'dialog']);
  assert.equal(await retiredW.realStore.read(PURCHASE), null);

  const failedRemoveW = await directWorld(t, {
    historyResponse: async () => ({ success: true, data: emptyHistory(), error: null }),
    fetchImpl: jsonReply(200, { retirement: { state: 'retired' } }),
    removeFail: true,
  });
  assert.deepStrictEqual(await failedRemoveW.run(), { kind: 'recovery', answer: 'retired', code: null, scope: SCOPE, recheck: false });
  assert.deepEqual(await failedRemoveW.realStore.read(PURCHASE), makeDescriptor());
});

// Approves a Start of another purchase through the real gate of the world.
async function approveStart(w) {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  input.wallet = w.address;
  input.now = BASE_NOW;
  input.view.terms.buyer.wallet = w.address;
  const claim = `did:demos:agent:${w.address.slice(2)}`;
  input.start.delegation.payload = { ...input.start.delegation.payload, buyer: claim, notBefore: BASE_NOW - 30_000, expiresAt: BASE_NOW + 3_600_000 };
  const { sha256Hex } = await import('@kynesyslabs/dacs');
  input.view.termsHash = sha256Hex(canonicalize(input.view.terms));
  input.view.expiresAt = new Date(BASE_NOW + 600_000).toISOString();
  input.start.intent.expiresAt = input.view.expiresAt;
  const intent = await buildIntent(input);
  const startHandle = w.gate.beginStart(w.address);
  await w.gate.open(intent, { start: startHandle });
  assert.equal(w.gate.active, true);
}

test('a recovery opens no dialog while a Start is active from the beginning, and leaves that Start approved', async (t) => {
  for (const [label, commit, scope] of [['a saved record', true, SCOPE], ['no saved record', false, null]]) {
    const w = await directWorld(t, { commit });
    await approveStart(w);
    const dialogsBefore = w.dialogs.length;
    const res = await w.run();
    assert.deepStrictEqual(res, { kind: 'recovery', answer: 'readback_only', code: 'start_superseded', scope, recheck: false }, label);
    assert.equal(w.openedEnvelopes.length, 0, label);
    assert.equal(w.dialogs.length, dialogsBefore, label);
    assert.equal(w.gate.active, true, 'the approved Start stays active');
  }
});

test('a recovery that finishes after another start was approved opens no dialog and leaves that start approved', async (t) => {
  const deferred = Promise.withResolvers();
  const w = await directWorld(t, { historyResponse: () => deferred.promise });
  const recoveryPromise = w.run();
  await new Promise((r) => setImmediate(r));
  assert.equal(w.gate.active, false);

  // The second Start is approved while the history of the recovery is pending.
  await approveStart(w);
  const dialogsBefore = w.dialogs.length;

  deferred.resolve({ success: true, data: signedHistory(), error: null });
  const res = await recoveryPromise;
  assert.deepStrictEqual(res, { kind: 'recovery', answer: 'readback_only', code: 'start_superseded', scope: SCOPE, recheck: false });
  assert.equal(w.openedEnvelopes.length, 0);
  assert.equal(w.dialogs.length, dialogsBefore);
  assert.equal(w.gate.active, true, 'newer approved Start must stay active');
});

test('a stalled purchase view read ends at its deadline and the dialog opens with the unknown-send answer and the timeout code', async (t) => {
  const fakeClock = createFakeClock(BASE_NOW);
  const lateView = Promise.withResolvers();
  const w = await directWorld(t, {
    clock: fakeClock,
    historyResponse: async () => ({ success: true, data: signedHistory(PURCHASE, [{ seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'p1' }]), error: null }),
    apiImpl: () => lateView.promise,
  });

  const pending = w.run();
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.equal(w.apiCalls.length, 1);
  assert.equal(w.openedEnvelopes.length, 0);

  fakeClock.advance(10_000);
  const res = await pending;
  const expected = { kind: 'recovery', answer: 'broadcast-unknown', code: 'bounded_timeout', scope: SCOPE, recheck: true };
  assert.deepStrictEqual(res, expected);
  assert.deepStrictEqual(w.openedEnvelopes[0].answer, expected);
  assert.equal(w.nowCalls, 0, 'recovery branch must not read stage now');

  // Deliver a late view containing a matching anchored Agreement; nothing changes and descriptor stays.
  lateView.resolve({
    id: PURCHASE, status: 'settled_verified',
    evidence: { protocol: { agreement: { hash: AGREEMENT_HASH, anchorReceipt: { height: 99 } } } },
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(w.removeCalls.length, 0);
  assert.deepEqual(await w.realStore.read(PURCHASE), makeDescriptor());
});
