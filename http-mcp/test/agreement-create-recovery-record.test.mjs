// Recovery dialog with a full Agreement claim record saved in the real descriptor store: opening and closing the
// read-only dialog follows one descriptor and one history read and leaves the whole record intact.
// Runs with the purchase path hold standing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';
import { createStage5 } from '../public/portal-intent/create-stage.mjs';
import { approvalRevision } from '../public/portal-intent/effect-context.mjs';
import { createIntentGate } from '../public/portal-intent/gate.mjs';
import { buildIntent } from '../public/portal-intent/intent.mjs';
import { createDescriptorStore } from '../public/portal/agreement-create-descriptor.mjs';
import { createApprovalController } from '../public/portal/embedded-wallet/approval.mjs';
import { createSdkWalletSession } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../public/portal/seller-session-delegation.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { transport } from './helpers/portal-tp1.mjs';
import { now as BASE_NOW, purchase } from './helpers/tp1-create-content.mjs';
import { createFakeClock, createFakeLocks } from './helpers/wallet-fence-doubles.mjs';
import c0 from './fixtures/c0-agreement.json' with { type: 'json' };

globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL(globalThis.document.baseURI);
const { Demos, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');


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
    createTextNode: (v) => Object.assign(new DialogNode('text'), { textContent: v }),
  };
  t.after(() => {
    if (saved.Node === undefined) delete globalThis.Node; else globalThis.Node = saved.Node;
    if (saved.document === undefined) delete globalThis.document; else globalThis.document = saved.document;
  });
  const walk = (n = host) => [n, ...n.children.flatMap(walk)];
  return {
    host,
    dialogs: () => walk().filter((n) => n.tag === 'dialog'),
    buttons: (root = host) => walk(root).filter((n) => n.tag === 'button'),
  };
}

test('opening and closing the recovery dialog keeps a full saved claim record unchanged in the real store', async (t) => {
  assert.equal(purchasePathHeld(), true);
  const dom = installDialogDom(t);
  const savedLocation = globalThis.location;
  globalThis.location = new URL('https://127.0.0.1:8443/portal/purchase/pur_recovery_saved');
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
  const { address } = await session.create();

  // Build a complete, valid 10-field claim record and commit it in the real descriptor store before recovery runs.
  const endMs = BASE_NOW + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const clockMs = endMs - 10_000;
  const input = purchase(sameWireProfile, { verifiedListing: structuredClone(c0.input.verifiedListing) });
  input.wallet = address;
  input.now = BASE_NOW;
  input.view.id = 'pur_recovery_saved';
  input.view.terms.buyer.wallet = address;
  input.view.termsHash = sha256Hex(canonicalize(input.view.terms));
  input.view.expiresAt = wireIso;
  input.start.intent.expiresAt = wireIso;
  const claim = `did:demos:agent:${address.slice(2)}`;
  input.start.delegation.payload = { ...input.start.delegation.payload, buyer: claim, notBefore: BASE_NOW - 30_000, expiresAt: BASE_NOW + 3_600_000 };
  const intent = await buildIntent(input);

  const requestText = canonicalize({ kind: 'devnet-agreement-storage-create', transaction: { content: { nonce: 1 } } });
  const savedRecord = {
    operationId: input.view.id,
    deliveryId: 'del_recovery_saved_1',
    requestHash: sha256Hex(requestText),
    request: requestText,
    kind: 'agreement-create',
    agreementHash: 'cd'.repeat(32),
    approvalRevision: await approvalRevision(intent),
    journalCapability: 'J'.repeat(43),
    relayCapabilities: [{ capability: 'R'.repeat(43), expiresAt: wireIso }],
    confirmation: null,
  };
  const scope = { agreementHash: savedRecord.agreementHash, approvalRevision: savedRecord.approvalRevision };
  const expectedAnswer = { kind: 'recovery', answer: 'signed-held', code: null, scope, recheck: false };
  const expectedSnapshot = structuredClone(savedRecord);

  const descriptorIdb = createFakeIndexedDb();
  const realStore = createDescriptorStore({ indexedDB: descriptorIdb });
  await realStore.commit(savedRecord);
  assert.deepEqual(await realStore.read(savedRecord.operationId), expectedSnapshot);
  const transactionsBefore = descriptorIdb.transactions.length;

  const controller = createApprovalController(dom.host, { timeoutMs: 30_000 });
  const gate = createIntentGate({
    approve: controller.approve,
    checkDelegation: checkSellerSessionDelegation,
    sameWireProfile,
    tp1IdentityRecord: TP1_IDENTITY_RECORD,
    now: () => clockMs,
  });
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
    read: (...args) => { descriptorCalls.push('read'); return realStore.read(...args); },
    commit: (...args) => { descriptorCalls.push('commit'); return realStore.commit(...args); },
    remove: (...args) => { descriptorCalls.push('remove'); return realStore.remove(...args); },
  };
  const apiCalls = [], httpCalls = [], journalCalls = [], sessionCalls = [];
  const stage5 = createStage5({
    descriptors,
    makeJournal: () => { journalCalls.push('make'); },
    boundedJson: () => { httpCalls.push('boundedJson'); },
    session: {
      readCreateHistory(id) {
        sessionCalls.push(['readCreateHistory', id]);
        return { lane: JSON.stringify(['create', id]), identity: { operationId: id }, hash: 'ab'.repeat(32),
          records: [{ seq: 1, kind: 'signed', passId: 'first' }] };
      },
      request: () => { sessionCalls.push('request'); },
      setRelayAccess: () => { sessionCalls.push('setRelayAccess'); },
      bindCreateJournal: () => { sessionCalls.push('bindCreateJournal'); },
    },
    now: () => clockMs,
  });

  const start = {
    intent: { id: 'rec_saved_record_1', expiresAt: wireIso },
    resume: { kind: 'create-recovery', delivery: { id: savedRecord.deliveryId, state: 'claimed' } },
  };
  assert.equal(typeof start.intent.expiresAt, 'string');
  assert.equal(new Date(Date.parse(start.intent.expiresAt)).toISOString(), start.intent.expiresAt);
  const startSnapshot = structuredClone(start);

  let settled = false;
  const pending = stage5({
    id: savedRecord.operationId,
    token: 'tok_saved_1',
    address,
    gate: spyingGate,
    api: () => { apiCalls.push('api'); },
    origin: 'https://127.0.0.1:8443',
    view: {},
    start,
    recovery: true,
  }).then((res) => { settled = true; return res; });

  for (let turn = 0; turn < 10 && !settled && !dom.dialogs().length; turn += 1) await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  assert.equal(dom.dialogs().length, 1);
  assert.equal(observedEnvelopes.length, 1);
  assert.ok(Object.isFrozen(observedEnvelopes[0]));
  assert.deepEqual(observedEnvelopes[0], { wallet: address, expiresAt: endMs, answer: expectedAnswer });

  const dialog = dom.dialogs()[0];
  const buttons = dom.buttons(dialog);
  assert.deepEqual(buttons.map((b) => b.textContent), ['Close']);
  assert.ok(dialog.textContent.includes('The signed request to create this Agreement has no recorded broadcast. Nothing was signed or sent now.'));
  assert.ok(dialog.textContent.includes(`Agreement: ${scope.agreementHash} (${scope.approvalRevision})`));

  buttons[0].dispatch('click', { isTrusted: true });
  const result = await pending;
  assert.strictEqual(result, observedEnvelopes[0].answer);
  assert.deepEqual(result, expectedAnswer);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(start, startSnapshot);
  assert.equal(gate.active, false);
  assert.deepEqual([descriptorCalls, apiCalls, httpCalls, journalCalls, sessionCalls], [['read'], [], [], [], [['readCreateHistory', savedRecord.operationId]]]);
  assert.equal(descriptorIdb.transactions.length, transactionsBefore + 1, 'one descriptor read');

  assert.equal(descriptorIdb.transactions.at(-1).mode, 'readonly');
  // Outside the measured stage, compare the entire saved record in the real store.
  const after = await realStore.read(savedRecord.operationId);
  assert.deepEqual(after, expectedSnapshot);
  assert.deepEqual(Object.keys(after).sort(), Object.keys(expectedSnapshot).sort());
});
