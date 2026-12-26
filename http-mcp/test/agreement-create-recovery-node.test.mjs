// Node-runnable verification of the recovery-only create stage, gate hand-off,
// checked claim context, read-only approval dialog and recovery messages.
// Runs with the purchase path hold standing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';
import { createStage5 } from '../public/portal-intent/create-stage.mjs';
import { createIntentGate } from '../public/portal-intent/gate.mjs';
import { IntentMismatch, buildIntent, describeRecovery } from '../public/portal-intent/intent.mjs';
import { createApprovalController } from '../public/portal/embedded-wallet/approval.mjs';
import { utf8Length } from '../public/portal/embedded-wallet/canonical-value.mjs';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../public/portal/seller-session-delegation.mjs';
import { createSdkWalletSession } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement } from '@kynesyslabs/dacs';
import { now as BASE_NOW, purchase } from './helpers/tp1-create-content.mjs';
import { transport } from './helpers/portal-tp1.mjs';
import { createFakeClock, createFakeLocks } from './helpers/wallet-fence-doubles.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import c0 from './fixtures/c0-agreement.json' with { type: 'json' };

globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL(globalThis.document.baseURI);
const { Demos, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');

const READBACK_ONLY_TEXT = "The state of this purchase's Agreement creation has not been verified. Nothing was signed or sent now.";
const EXPECTED_MESSAGES = {
  readback_only: READBACK_ONLY_TEXT,
  'signed-held': 'The signed request to create this Agreement has no recorded broadcast. Nothing was signed or sent now.',
  'broadcast-unknown': 'It is unclear whether the signed request to create this Agreement reached the network. Nothing was signed or sent now.',
  'pending-retirement': 'The request to create this Agreement is awaiting retirement. Nothing was signed or sent now.',
  retired: 'The request to create this Agreement has been retired. Nothing was signed or sent now.',
};
const SIGNED_HELD_TEXT = 'The signed request to create this Agreement has no recorded broadcast. Nothing was signed or sent now.';
const DESCRIPTOR_UNREADABLE_ANSWER = { kind: 'recovery', answer: 'readback_only', code: 'descriptor_unreadable', scope: null, recheck: false };
const SAMPLE_SCOPE = { agreementHash: 'b2'.repeat(32), approvalRevision: `start:${'c3'.repeat(32)}` };
const SAMPLE_DESCRIPTOR = {
  operationId: 'pur_recovery1', deliveryId: 'del_1', requestHash: 'd4'.repeat(32), request: '{"kind":"create"}',
  kind: 'agreement-create', agreementHash: SAMPLE_SCOPE.agreementHash, approvalRevision: SAMPLE_SCOPE.approvalRevision,
  journalCapability: 'J'.repeat(43), relayCapabilities: [{ capability: 'R'.repeat(43), expiresAt: '2026-12-24T12:00:00.000Z' }], confirmation: null,
};
const SAMPLE_SIGNED_ANSWER = { kind: 'recovery', answer: 'signed-held', code: null, scope: SAMPLE_SCOPE, recheck: false };

// Minimal DOM supporting approval.mjs dialog creation, ARIA attributes, Escape, Close and trusted clicks.
class DialogNode {
  constructor(tag) {
    this.tag = tag;
    this.className = '';
    this.attributes = {};
    this.children = [];
    this.listeners = new Map();
    this.open = false;
    this.isConnected = false;
    this.focused = false;
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  append(...nodes) {
    for (const n of nodes) {
      n.parent = this;
      n.isConnected = true;
      this.children.push(n);
    }
  }
  remove() {
    this.isConnected = false;
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatch(type, event = {}) {
    const ev = { type, isTrusted: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...event };
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
    return ev;
  }
  showModal() { this.open = true; }
  close() { this.open = false; }
  focus() { this.focused = true; }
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
    createTextNode: (v) => Object.assign(new DialogNode('#text'), { textContent: v }),
  };
  t.after(() => {
    if (saved.Node === undefined) delete globalThis.Node; else globalThis.Node = saved.Node;
    if (saved.document === undefined) delete globalThis.document; else globalThis.document = saved.document;
  });
  const walk = (n = host) => [n, ...n.children.flatMap(walk)];
  return {
    host,
    walk,
    dialogs: () => walk().filter((n) => n.tag === 'dialog'),
    buttons: (root = host) => walk(root).filter((n) => n.tag === 'button'),
  };
}

async function openRealSession(t) {
  const savedLocation = globalThis.location;
  globalThis.location = new URL('https://127.0.0.1:8443/portal/purchase/pur_test');
  t.after(() => {
    if (savedLocation === undefined) delete globalThis.location; else globalThis.location = savedLocation;
  });
  const session = createSdkWalletSession({
    DemosCtor: Demos,
    validateMnemonic,
    approve: async () => true,
    transactionTransport: transport('https://127.0.0.1:8443'),
    indexedDB: createFakeIndexedDb(),
    locks: createFakeLocks(),
    clock: createFakeClock(),
  });
  t.after(() => session.lock());
  const account = await session.create();
  return { session, address: account.address };
}

async function openApprovedStart(gate, address, at, { checkAgreement = false } = {}) {
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  input.wallet = address;
  input.now = at;
  input.view.terms.buyer.wallet = address;
  const claim = `did:demos:agent:${address.slice(2)}`;
  input.start.delegation.payload = { ...input.start.delegation.payload, buyer: claim, notBefore: at - 30_000, expiresAt: at + 3_600_000 };
  const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
  input.view.termsHash = sha256Hex(canonicalize(input.view.terms));
  input.view.expiresAt = new Date(at + 600_000).toISOString();
  input.start.intent.expiresAt = input.view.expiresAt;
  const intent = await buildIntent(input);
  const start = gate.beginStart(address);
  await gate.open(intent, { start });
  if (checkAgreement) {
    const agreementInput = structuredClone(c0.input);
    agreementInput.buyer.identityBundle.presentedBy = claim;
    agreementInput.buyer.identityBundle.claims = [{ ref: claim }];
    const { compositeVerificationAddress } = await import('@kynesyslabs/dacs');
    agreementInput.buyer.vetRecordRef.anchor = { kind: 'storage-program', locator: compositeVerificationAddress(input.view.terms.protocol.jobId, claim) };
    const bundle = structuredClone(agreementInput.buyer.identityBundle);
    delete bundle.presentation;
    const generatedAt = agreementInput.generatedAt - 1;
    const draft = deriveFixedPriceAgreement({ ...agreementInput, generatedAt });
    gate.noteDelegation();
    gate.noteChallengeGeneratedAt(generatedAt);
    await gate.noteIdentity(bundle, { challengeNonce: bundle.sessionNonce });
    await gate.checkVetRefs({ buyer: agreementInput.buyer.vetRecordRef, seller: agreementInput.seller.vetRecordRef }, draft);
    await gate.noteAgreement(draft);
    const plan = createFixedPriceAgreementSigningPlan(draft);
    return { intent, agreementHash: plan.agreementHash };
  }
  return { intent };
}

test('purchase path hold stands during recovery tests and utf8Length counts UTF-8 bytes', () => {
  assert.equal(purchasePathHeld(), true);
  assert.equal(utf8Length('abc'), 3);
  assert.equal(utf8Length('café'), 5);
  assert.equal(utf8Length('€'), 3);
  assert.equal(utf8Length('😀'), 4);
});

test('recovery start with claimed delivery reads descriptor and signed history, opens one read-only dialog, returns frozen answer, and sends nothing', async (t) => {
  const dom = installDialogDom(t);
  const { session, address } = await openRealSession(t);
  const endMs = BASE_NOW + 300_000;
  const wireIso = new Date(endMs).toISOString();
  let clockMs = endMs - 10_000;
  const controller = createApprovalController(dom.host, { timeoutMs: 30_000 });
  const gate = createIntentGate({ approve: controller.approve, checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => clockMs });
  gate.attach(session);

  const observedEnvelopes = [];
  const rawOpenReadbackOnly = gate.openReadbackOnly.bind(gate);
  const spyingGate = Object.freeze({
    ...gate,
    openReadbackOnly(next) {
      observedEnvelopes.push(next);
      return rawOpenReadbackOnly(next);
    },
  });

  const descriptorCalls = [];
  const descriptors = {
    commit: () => { descriptorCalls.push('commit'); },
    read: async (id) => { descriptorCalls.push(`read:${id}`); return structuredClone(SAMPLE_DESCRIPTOR); },
    remove: () => { descriptorCalls.push('remove'); },
  };
  const apiCalls = [];
  const httpCalls = [];
  const journalCalls = [];
  const sessionCalls = [];
  const spySession = {
    request: () => { sessionCalls.push('request'); },
    setRelayAccess: () => { sessionCalls.push('setRelayAccess'); },
    bindCreateJournal: () => { sessionCalls.push('bindCreateJournal'); },
    readCreateHistory: async (id) => {
      sessionCalls.push(`readCreateHistory:${id}`);
      return {
        lane: JSON.stringify(['create', id]),
        identity: { operationId: id, pinVersion: 'pin-v1', approvalRevision: SAMPLE_SCOPE.approvalRevision },
        hash: 'a1'.repeat(32),
        records: [{ seq: 1, kind: 'signed', passId: 'pass-1' }],
      };
    },
  };
  const stage5 = createStage5({
    descriptors,
    makeJournal: () => { journalCalls.push('make'); },
    boundedJson: () => { httpCalls.push('boundedJson'); },
    session: spySession,
    now: () => clockMs,
  });

  const start = { intent: { id: 'rec_aaaaaaaaaaaaaaaa', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } };
  const startSnapshot = structuredClone(start);

  let settled = false;
  const pending = stage5({
    id: 'pur_recovery1', token: 'tok_1', address, gate: spyingGate,
    api: () => { apiCalls.push('api'); }, origin: 'https://127.0.0.1:8443', view: {}, start, recovery: true,
  }).then((res) => { settled = true; return res; });

  for (let i = 0; i < 5 && dom.dialogs().length === 0; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(settled, false, 'stage5 promise must stay pending until Close');
  assert.equal(dom.dialogs().length, 1);
  assert.equal(observedEnvelopes.length, 1);
  assert.ok(Object.isFrozen(observedEnvelopes[0]));
  assert.deepEqual(observedEnvelopes[0], { wallet: address, expiresAt: endMs, answer: SAMPLE_SIGNED_ANSWER });
  assert.equal(typeof observedEnvelopes[0].expiresAt, 'number');

  // Inspect read-only dialog structure and absence of approval labels/notes/buttons.
  const dialog = dom.dialogs()[0];
  const allNodes = dom.walk(dialog);
  const btns = dom.buttons(dialog);
  assert.equal(btns.length, 1);
  assert.equal(btns[0].textContent, 'Close');
  const fullText = dialog.textContent;
  assert.match(fullText, /^Information/);
  assert.ok(fullText.includes(SIGNED_HELD_TEXT));
  assert.ok(fullText.includes(`Agreement: ${SAMPLE_SCOPE.agreementHash} (${SAMPLE_SCOPE.approvalRevision})`));
  for (const forbidden of ['Approve', 'Reject', 'Wallet action', 'Exact content', 'Approving allows']) {
    assert.equal(fullText.includes(forbidden), false, `read-only dialog must not contain "${forbidden}"`);
  }
  for (const node of allNodes) {
    assert.notEqual(node.getAttribute('aria-label'), 'Exact content to approve');
    assert.notEqual(node.getAttribute('data-approval'), 'approve');
    assert.notEqual(node.getAttribute('data-approval'), 'reject');
  }

  btns[0].dispatch('click', { isTrusted: true });
  const result = await pending;
  assert.strictEqual(result, observedEnvelopes[0].answer);
  assert.deepEqual(result, SAMPLE_SIGNED_ANSWER);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(start, startSnapshot, 'start and delivery must remain unchanged');
  assert.equal(gate.active, false);
  assert.deepEqual([descriptorCalls, apiCalls, httpCalls, journalCalls, sessionCalls],
    [['read:pur_recovery1'], [], [], [], ['readCreateHistory:pur_recovery1']]);
});

test('recovery start without claimed delivery or with bad wire expiry is refused before any dialog and preserves prior start', async (t) => {
  const dom = installDialogDom(t);
  const { session, address } = await openRealSession(t);
  const endMs = BASE_NOW + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const gate = createIntentGate({ approve: async () => true, checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => BASE_NOW });
  gate.attach(session);
  await openApprovedStart(gate, address, BASE_NOW);
  assert.equal(gate.active, true);

  let openCalls = 0;
  const spyingGate = Object.freeze({ ...gate, openReadbackOnly: (n) => { openCalls += 1; return gate.openReadbackOnly(n); } });
  const stage5 = createStage5({ descriptors: {}, makeJournal: () => {}, boundedJson: () => {}, session: {}, now: () => BASE_NOW });

  const badStarts = [
    null,
    { intent: { id: 'rec_1', expiresAt: wireIso }, resume: { kind: 'begin', delivery: { id: 'del_1', state: 'claimed' } } },
    { intent: { id: 'rec_1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: null } },
    { intent: { id: 'rec_1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: '', state: 'claimed' } } },
    { intent: { id: 'rec_1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'issued' } } },
    { intent: { id: 'rec_1' }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } },
    { intent: { id: 'rec_1', expiresAt: endMs }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } },
    { intent: { id: 'rec_1', expiresAt: 'not-a-date' }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } },
    { intent: { id: 'rec_1', expiresAt: wireIso.replace('Z', '+00:00') }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } },
  ];
  for (const start of badStarts) {
    await assert.rejects(
      stage5({ id: 'pur_1', token: 'tok', address, gate: spyingGate, api: () => {}, origin: 'https://127.0.0.1:8443', view: {}, start, recovery: true }),
      (err) => err instanceof IntentMismatch && err.field === 'recovery',
    );
  }
  assert.equal(openCalls, 0);
  assert.equal(dom.dialogs().length, 0);
  assert.equal(gate.active, true, 'prior approved start must survive refusals');
});

test('read-only dialog is refused for another wallet, a locked wallet, and an expired start while preserving prior start', async (t) => {
  const dom = installDialogDom(t);
  const s1 = await openRealSession(t);
  const s2 = await openRealSession(t);
  assert.notEqual(s1.address, s2.address);

  const endMs = BASE_NOW + 300_000;
  const wireIso = new Date(endMs).toISOString();
  let clockMs = BASE_NOW;
  const dialogs = [];
  const newGate = () => {
    const made = createIntentGate({
      approve: async (req) => { dialogs.push(req); req.onShown?.(); return true; },
      checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD,
      now: () => clockMs,
    });
    made.attach(s1.session);
    return made;
  };
  // `gate` has an approved Start; `idle` has none, as the page's gate when a recovery begins.
  const gate = newGate(), idle = newGate();
  await openApprovedStart(gate, s1.address, clockMs);
  assert.deepEqual([gate.active, idle.active], [true, false]);
  dialogs.length = 0;

  const stage5 = createStage5({ descriptors: {}, makeJournal: () => {}, boundedJson: () => {}, session: {}, now: () => clockMs });
  const start = { intent: { id: 'rec_1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } };
  const recover = (over) => stage5({ id: 'pur_1', token: 'tok', address: s1.address, api: () => {}, origin: 'https://127.0.0.1:8443', start, recovery: true, ...over });
  const superseded = { ...DESCRIPTOR_UNREADABLE_ANSWER, code: 'start_superseded' };

  // Another wallet: the gate refuses and keeps its Start, and the stage passes the refusal on.
  await assert.rejects(gate.openReadbackOnly({ wallet: s2.address, expiresAt: endMs, answer: DESCRIPTOR_UNREADABLE_ANSWER }), (e) => e instanceof IntentMismatch && e.field === 'wallet');
  await assert.rejects(recover({ gate: idle, address: s2.address }), (e) => e instanceof IntentMismatch && e.field === 'wallet');
  assert.deepEqual(await recover({ gate, address: s2.address }), superseded);
  assert.equal(dialogs.length, 0);
  assert.equal(gate.active, true);

  // Expiry boundary: at exact endMs refuses with field 'expiry' and preserves earlier start (if still live).
  clockMs = endMs;
  await assert.rejects(gate.openReadbackOnly({ wallet: s1.address, expiresAt: endMs, answer: DESCRIPTOR_UNREADABLE_ANSWER }), (e) => e instanceof IntentMismatch && e.field === 'expiry');
  await assert.rejects(recover({ gate: idle }), (e) => e instanceof IntentMismatch && e.field === 'expiry');
  assert.deepEqual(await recover({ gate }), superseded);
  assert.equal(dialogs.length, 0);
  assert.equal(gate.active, true);

  // Positive control at endMs - 1: the stage opens the dialog without a Start and none with one; the gate's own dialog clears its prior Start.
  clockMs = endMs - 1;
  assert.deepEqual(await recover({ gate }), superseded);
  assert.equal(dialogs.length, 0);
  assert.equal(gate.active, true);
  assert.deepEqual(await recover({ gate: idle }), DESCRIPTOR_UNREADABLE_ANSWER);
  assert.equal(dialogs.length, 1);
  await gate.openReadbackOnly({ wallet: s1.address, expiresAt: endMs, answer: DESCRIPTOR_UNREADABLE_ANSWER });
  assert.equal(dialogs.length, 2);
  assert.equal(gate.active, false);

  // Locked wallet refuses with field 'wallet'.
  s1.session.lock();
  await assert.rejects(gate.openReadbackOnly({ wallet: s1.address, expiresAt: endMs, answer: DESCRIPTOR_UNREADABLE_ANSWER }), (e) => e instanceof IntentMismatch && e.field === 'wallet');
  await assert.rejects(recover({ gate }), (e) => e instanceof IntentMismatch && e.field === 'wallet');
  assert.equal(dialogs.length, 2);
  assert.equal(dom.dialogs().length, 0);
});

test('recovery refusals say that nothing was signed now, not that nothing was ever signed', async (t) => {
  const { session, address } = await openRealSession(t);
  const endMs = BASE_NOW + 300_000;
  const expiresAt = new Date(endMs).toISOString();
  let clockMs = BASE_NOW;
  const gate = createIntentGate({ approve: async () => true, now: () => clockMs });
  gate.attach(session);
  const stage5 = createStage5({ boundedJson: () => {}, now: () => clockMs });
  const claimed = { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } };
  const refusal = (resume) => stage5({ id: 'pur_1', token: 'tok', address, gate, api: () => {}, origin: 'https://127.0.0.1:8443',
    start: { intent: { id: 'rec_1', expiresAt }, resume }, recovery: true }).then(() => null, (error) => [error.field, error.message]);
  assert.deepEqual(await refusal({ kind: 'create-recovery', delivery: { id: 'del_1', state: 'issued' } }),
    ['recovery', 'Nothing was signed now: this purchase has no claimed Agreement delivery to show']);
  clockMs = endMs;
  assert.deepEqual(await refusal(claimed), ['expiry', 'Nothing was signed now: the purchase start expired']);
  session.lock();
  assert.deepEqual(await refusal(claimed), ['wallet', 'Nothing was signed now: connect and unlock the wallet bound to this purchase']);
});

test('recovery information that could not be shown is refused and keeps the earlier Start', async (t) => {
  const dom = installDialogDom(t);
  const { session, address } = await openRealSession(t);
  const expiresAt = new Date(BASE_NOW + 300_000).toISOString();
  const controller = createApprovalController(dom.host, { timeoutMs: 30_000 });
  t.after(() => controller.cancel());
  let approve = async () => true;
  const newGate = () => {
    const made = createIntentGate({ approve: (request) => approve(request), checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => BASE_NOW });
    made.attach(session);
    return made;
  };
  // `gate` has an approved Start; `idle` has none, as the page's gate when a recovery begins.
  const gate = newGate(), idle = newGate();
  await openApprovedStart(gate, address, BASE_NOW);
  const stage5 = createStage5({ boundedJson: () => {}, now: () => BASE_NOW });
  const recover = (over) => stage5({ id: 'pur_1', token: 'tok', address, api: () => {}, origin: 'https://127.0.0.1:8443',
    start: { intent: { id: 'rec_1', expiresAt }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } }, recovery: true, ...over });
  const show = () => gate.openReadbackOnly({ wallet: address, expiresAt: Date.parse(expiresAt), answer: DESCRIPTOR_UNREADABLE_ANSWER });
  const notShown = (error) => error instanceof IntentMismatch && error.field === 'dialog' && error.message.startsWith('Nothing was signed now: ');

  // Another wallet dialog is open, then the page no longer passes requests on to the dialog.
  approve = controller.approve;
  const other = controller.approve({ method: 'sign', params: ['hello'] });
  await assert.rejects(show(), notShown);
  await assert.rejects(recover({ gate: idle }), notShown);
  assert.equal(dom.dialogs().length, 1);
  assert.equal(gate.active, true);
  controller.cancel();
  assert.equal(await other, false);
  approve = async () => false;
  await assert.rejects(show(), notShown);
  await assert.rejects(recover({ gate: idle }), notShown);
  assert.equal(gate.active, true);

  // A recovery asks for no dialog while the earlier Start is active. Once the gate can show one, it does, and only then the earlier Start ends.
  approve = controller.approve;
  assert.deepEqual(await recover({ gate }), { ...DESCRIPTOR_UNREADABLE_ANSWER, code: 'start_superseded' });
  assert.equal(dom.dialogs().length, 0);
  assert.equal(gate.active, true);
  const shown = show();
  for (let i = 0; i < 5 && dom.dialogs().length === 0; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(dom.dialogs().length, 1);
  assert.ok(dom.dialogs()[0].textContent.includes(READBACK_ONLY_TEXT));
  assert.equal(gate.active, false);
  dom.buttons(dom.dialogs()[0])[0].dispatch('click', { isTrusted: true });
  await shown;
  const recovered = recover({ gate });
  for (let i = 0; i < 5 && dom.dialogs().length === 0; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(dom.dialogs().length, 1);
  dom.buttons(dom.dialogs()[0])[0].dispatch('click', { isTrusted: true });
  assert.deepEqual(await recovered, DESCRIPTOR_UNREADABLE_ANSWER);
});

test('malformed hand-off envelopes, bad stage5 arguments, forward refusal, and all five recovery messages', async (t) => {
  const dom = installDialogDom(t);
  const { session, address } = await openRealSession(t);
  const endMs = BASE_NOW + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const controller = createApprovalController(dom.host, { timeoutMs: 100 });
  const gate = createIntentGate({ approve: controller.approve, checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => BASE_NOW });
  gate.attach(session);

  // Construction requires now function.
  assert.throws(() => createStage5({ boundedJson: () => {} }), { name: 'TypeError', message: 'createStage5 needs a now function' });

  const stage5 = createStage5({ descriptors: {}, makeJournal: () => {}, boundedJson: () => {}, session: {}, now: () => BASE_NOW });
  const validStart = { intent: { id: 'rec_1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } };
  const baseArgs = { id: 'pur_1', token: 'tok', address, gate, api: () => {}, origin: 'https://127.0.0.1:8443', view: {}, start: validStart };

  // recovery: 'true' must fail as TypeError before either path begins.
  for (const badRecovery of ['true', false, 1, null]) {
    await assert.rejects(stage5({ ...baseArgs, recovery: badRecovery }), { name: 'TypeError', message: 'stage5 recovery must be true or absent' });
  }
  // Missing/invalid arguments throw TypeError naming argument.
  await assert.rejects(stage5({ ...baseArgs, id: '', recovery: true }), { name: 'TypeError', message: /id/ });
  await assert.rejects(stage5({ ...baseArgs, token: '', recovery: true }), { name: 'TypeError', message: /token/ });
  await assert.rejects(stage5({ ...baseArgs, address: '', recovery: true }), { name: 'TypeError', message: /address/ });
  await assert.rejects(stage5({ ...baseArgs, origin: '', recovery: true }), { name: 'TypeError', message: /origin/ });
  await assert.rejects(stage5({ ...baseArgs, api: null, recovery: true }), { name: 'TypeError', message: /api/ });
  await assert.rejects(stage5({ ...baseArgs, gate: {}, recovery: true }), { name: 'TypeError', message: /gate/ });
  const badHttpStage = createStage5({ boundedJson: null, now: () => BASE_NOW });
  await assert.rejects(badHttpStage({ ...baseArgs, recovery: true }), { name: 'TypeError', message: /boundedJson/ });

  // A forward start (without recovery: true) needs an approved Start: without one it makes zero requests and zero dialogs.
  let requests = 0;
  const counted = () => { requests += 1; };
  const forwardStage = createStage5({ descriptors: { read: counted }, makeJournal: counted, boundedJson: counted, session: {}, now: () => BASE_NOW });
  await assert.rejects(forwardStage({ ...baseArgs, api: counted }), (err) => err instanceof IntentMismatch && err.message.startsWith('Nothing was signed: '));
  assert.equal(requests, 0);
  assert.equal(dom.dialogs().length, 0);

  // Malformed openReadbackOnly envelopes throw exact TypeError.
  const badEnvelopes = [
    null,
    {},
    { wallet: address, expiresAt: wireIso, answer: DESCRIPTOR_UNREADABLE_ANSWER },
    { wallet: address, expiresAt: Number.NaN, answer: DESCRIPTOR_UNREADABLE_ANSWER },
    { wallet: address, expiresAt: Number.POSITIVE_INFINITY, answer: DESCRIPTOR_UNREADABLE_ANSWER },
    { wallet: '', expiresAt: endMs, answer: DESCRIPTOR_UNREADABLE_ANSWER },
    { wallet: address, expiresAt: endMs, answer: DESCRIPTOR_UNREADABLE_ANSWER, extra: true },
    { wallet: address, expiresAt: endMs, answer: { ...DESCRIPTOR_UNREADABLE_ANSWER, kind: 'other' } },
    { wallet: address, expiresAt: endMs, answer: { ...DESCRIPTOR_UNREADABLE_ANSWER, answer: 'unknown-state' } },
    { wallet: address, expiresAt: endMs, answer: { ...DESCRIPTOR_UNREADABLE_ANSWER, code: 42 } },
    { wallet: address, expiresAt: endMs, answer: { ...DESCRIPTOR_UNREADABLE_ANSWER, scope: [] } },
    { wallet: address, expiresAt: endMs, answer: { ...DESCRIPTOR_UNREADABLE_ANSWER, recheck: 'no' } },
    { wallet: address, expiresAt: endMs, answer: { ...DESCRIPTOR_UNREADABLE_ANSWER, extra: 1 } },
  ];
  for (const env of badEnvelopes) {
    await assert.rejects(gate.openReadbackOnly(env), { name: 'TypeError', message: 'openReadbackOnly needs { wallet, expiresAt, answer }' });
  }
  assert.equal(dom.dialogs().length, 0);

  // Positive control: all 5 recovery answers with code: null and scope: {} render exact sentence without code or scope line.
  for (const [name, expectedText] of Object.entries(EXPECTED_MESSAGES)) {
    const answer = { kind: 'recovery', answer: name, code: null, scope: { agreementHash: 'a'.repeat(64) }, recheck: false };
    assert.equal(describeRecovery(answer), expectedText);
    const p = gate.openReadbackOnly({ wallet: address, expiresAt: endMs, answer });
    await new Promise((r) => setImmediate(r));
    const d = dom.dialogs()[0];
    assert.ok(d, name);
    assert.ok(d.textContent.includes(expectedText), name);
    assert.equal(d.textContent.includes('Code:'), false, name);
    assert.equal(d.textContent.includes('a'.repeat(64)), false, name);
    dom.buttons(d)[0].dispatch('click', { isTrusted: true });
    await p;
  }
});

test('describeRecovery includes the Agreement scope line when scope is present and omits it when null', () => {
  const scope = { agreementHash: 'b'.repeat(64), approvalRevision: `start:${'c'.repeat(64)}` };
  const scopeLine = `Agreement: ${scope.agreementHash} (${scope.approvalRevision})`;
  for (const [name, expectedText] of Object.entries(EXPECTED_MESSAGES)) {
    assert.equal(describeRecovery({ kind: 'recovery', answer: name, code: null, scope, recheck: false }), `${expectedText}\n${scopeLine}`, name);
    assert.equal(describeRecovery({ kind: 'recovery', answer: name, code: 'history_malformed', scope, recheck: false }), `${expectedText}\nCode: history_malformed\n${scopeLine}`, name);
    assert.equal(describeRecovery({ kind: 'recovery', answer: name, code: null, scope: null, recheck: false }), expectedText, name);
  }
  const retiredText = describeRecovery({ kind: 'recovery', answer: 'retired', code: null, scope, recheck: false });
  assert.doesNotMatch(retiredText, /\bfree\b|unlock|sign again|new signature/i);
});

test('information-only dialog handles Close, Escape, timeout, concurrent prompt, and preserves normal approval', async (t) => {
  const dom = installDialogDom(t);
  const controller = createApprovalController(dom.host, { timeoutMs: 40 });
  const req = { method: 'showRecoveryReadback', informationOnly: true, purpose: 'Read-only info', message: READBACK_ONLY_TEXT };

  // Close resolves false; concurrent prompt resolves false immediately without replacing first.
  const p1 = controller.approve(req);
  const concurrent = await controller.approve(req);
  assert.equal(concurrent, false);
  assert.equal(dom.dialogs().length, 1);
  dom.buttons(dom.dialogs()[0])[0].dispatch('click', { isTrusted: true });
  assert.equal(await p1, false);

  // Escape resolves false.
  const p2 = controller.approve(req);
  dom.dialogs()[0].dispatch('cancel');
  assert.equal(await p2, false);

  // Timeout resolves false.
  const p3 = controller.approve(req);
  assert.equal(await p3, false);

  // Normal approval request still shows Approve and Reject and resolves true on trusted Approve.
  const p4 = controller.approve({ method: 'sign', params: ['hello'] });
  const btns = dom.buttons(dom.dialogs()[0]);
  assert.deepEqual(btns.map((b) => b.textContent), ['Reject', 'Approve']);
  btns[1].dispatch('click', { isTrusted: true });
  assert.equal(await p4, true);
});

test('checkedClaimContext requires a checked Agreement and returns frozen intent and hash with no side effects', async (t) => {
  const { session, address } = await openRealSession(t);
  const gate = createIntentGate({ approve: async () => true, checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => BASE_NOW });
  gate.attach(session);

  assert.throws(() => gate.checkedClaimContext(), (e) => e instanceof IntentMismatch && e.field === 'intent');
  await openApprovedStart(gate, address, BASE_NOW, { checkAgreement: false });
  assert.throws(() => gate.checkedClaimContext(), (e) => e instanceof IntentMismatch && e.field === 'agreement');

  const { intent, agreementHash } = await openApprovedStart(gate, address, BASE_NOW, { checkAgreement: true });
  const ctx = gate.checkedClaimContext();
  assert.ok(Object.isFrozen(ctx));
  assert.strictEqual(ctx.intent, intent);
  assert.equal(ctx.agreementHash, agreementHash);
  // Second read still works (takes no permit and uses up no step).
  assert.deepEqual(gate.checkedClaimContext(), ctx);
});
