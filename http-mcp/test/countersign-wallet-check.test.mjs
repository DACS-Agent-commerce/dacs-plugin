import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import express from 'express';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createStopGuard } from '../src/stop-guard.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createRecoveryRows } from '../src/sdk/purchase-recovery.mjs';
import { signedWorld } from './helpers/signed-relay-world.mjs';
import { buildChainReader, completeTerms, makePurchaseService } from './helpers/confirmed-copy-world.mjs';
import { PUBLIC_ORIGIN } from './helpers/relay-world.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { Node, fakeDocument } from './helpers/portal-auto-dom.mjs';

const id = 'purchase';
function bundleFor(job) {
  const bundleHash = sha256Hex(job);
  return { bundleHash, message: 'bundle ' + bundleHash, anchorMessage: 'anchor ' + bundleHash };
}
const signature = message => 'fixture-' + sha256Hex(message);

// The simulated protocol supplies the two completion methods. The installed client
// authenticates the link and reads the saved purchase for the portal.
async function world(t) {
  const wallet = { address: '0x' + 'ab'.repeat(32) };
  const s = await signedWorld(t, { wallet });
  const { db, ops, accounts } = s.w, { now } = s.clock;
  const token = ops.handoffTokenFor(id);
  const { reader, close } = await buildChainReader(s, { useRealSource: true });
  t.after(close);
  const { service } = makePurchaseService(s, reader);
  completeTerms(db, {
    seller: { claim: 'did:demos:agent:' + 'c2'.repeat(32) },
    domain: { mode: 'simulated-fixture', network: 'testnet' },
    price: { amount: '25', amountOs: '2500000000' },
  });
  const bundle = bundleFor(id);
  db.prepare("UPDATE operations SET handoff_token_hash=?, status='settled_verified', state=? WHERE id=?")
    .run(sha256Hex('dacs-handoff-hash:' + token), JSON.stringify({ protocol: { stage: 'awaiting-countersignature', bundle } }), id);
  createRecoveryRows({ db, now }).create({ operationId: id, accountId: s.state.account, wallet: wallet.address,
    accounts, currentBindingDigest: () => '1'.repeat(64) });

  const purchases = {
    ...service,
    portalEvidence: operation => ({ ...service.portalEvidence(operation.id, ops.handoffTokenFor(operation.id)),
      receipt: { txHash: sha256Hex('fixture-payment'), verifiedAt: now(), chainMode: 'simulated-fixture' } }),
    async completionRequest({ operationId, token }) {
      const operation = service.portalOperation(operationId, token);
      const { bundle } = operation.state.protocol;
      const request = { bundleHash: bundle.bundleHash, bundleMessage: bundle.message, anchorMessage: bundle.anchorMessage };
      gates.onRequest?.(request);
      return { operation, request };
    },
    async completionCountersign({ operationId, token, bundleSignature, anchorSignature }) {
      const operation = service.portalOperation(operationId, token);
      const { stage, bundle } = operation.state.protocol;
      assert.equal(stage, 'awaiting-countersignature');
      assert.equal(bundle.buyerSignature, undefined);
      assert.equal(bundleSignature, signature(bundle.message));
      assert.equal(anchorSignature, signature(bundle.anchorMessage));
      const protocol = { stage: 'completed', bundle: { ...bundle, buyerCopyReadBack: true, buyerSignature: bundleSignature, anchorSignature } };
      return { operation: ops.transition(operationId, 'settled_verified', 'settled_verified', { state: { protocol } }) };
    },
  };
  const gates = { shown: {}, held: false, stopped: false };
  const stopGuard = createStopGuard({ db, dataDir: s.dir, logger: s.logger, now, stopped: () => gates.stopped });
  const server = http.createServer(express().use(createPortalRouter({
    config: { publicOrigin: PUBLIC_ORIGIN, embeddedWallet: { writes: 'off' } },
    db, operations: ops, accounts, purchases, logger: s.logger, now, stopGuard,
    shownPurchase: ({ status }) => ({ status, ...gates.shown }), restartCheck: { isHeld: () => gates.held },
  })));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { db, wallet, token, bundle, gates, ops, fetch, clock: s.clock, origin: 'http://127.0.0.1:' + server.address().port };
}

// Load the page as a module, including its boot, connect and click handlers.
let pageNumber = 0;
async function page(t, w, { target, change } = {}) {
  const document = fakeDocument(), messages = [], checks = [], submissions = [];
  const window = new EventTarget();
  window.demos = { async request({ method, params }) {
    if (method === 'connect') return { address: w.wallet.address };
    assert.equal(method, 'sign');
    messages.push(params[0]);
    return signature(params[0]);
  } };
  const request = globalThis.fetch;
  let control, changeError;
  async function transport(path, options) {
    const checking = path.endsWith('/wallet-check');
    if (checking && JSON.parse(options.body).signature.step === target) {
      const original = databaseRows(w.db);
      const ready = await request(w.origin + path, options);
      control = { status: ready.status, answer: await ready.json(), unchanged: original === databaseRows(w.db) };
      const body = JSON.parse(options.body);
      try { await change(w, body); }
      catch (error) { changeError = error; throw error; }
      options = { ...options, body: JSON.stringify(body) };
    }
    const before = checking && databaseRows(w.db);
    const response = await request(w.origin + path, options);
    if (checking) checks.push({ step: JSON.parse(options.body).signature.step, status: response.status,
      answer: await response.clone().json(), unchanged: before === databaseRows(w.db) });
    if (path.endsWith('/completion/countersign')) submissions.push(await response.clone().json());
    return response;
  }
  const storage = () => ({ getItem: () => null, setItem() {}, removeItem() {} });
  const globals = { document, window, Node, fetch: transport, localStorage: storage(), sessionStorage: storage(),
    location: new URL('/portal/purchase/' + id + '#t=' + w.token, w.origin), history: { replaceState() {} } };
  for (const [name, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const flow = document.getElementById('flow');
  const rendered = Promise.withResolvers();
  flow.replaceChildren = (...children) => {
    Node.prototype.replaceChildren.call(flow, ...children);
    rendered.resolve();
  };
  const timer = setTimeout(() => rendered.reject(new Error('Purchase page did not render')), 5000);
  try {
    await import(`../public/portal/portal.js?purchase=${++pageNumber}`);
    await rendered.promise;
  } finally { clearTimeout(timer); }
  await document.getElementById('connect').fire('click');
  const button = flow.querySelector('[id=dacs-countersign]');
  assert.ok(button, flow.text.slice(0, 100));
  await button.fire('click');
  if (changeError) throw changeError;
  return { messages, checks, submissions, control, log: document.getElementById('log').text };
}

test('the buyer signs the checked bundle and anchor in order and the portal records completion once', async t => {
  const w = await world(t);
  const result = await page(t, w);
  assert.deepEqual(result.checks, ['bundle', 'bundleAnchor'].map(step => ({
    step, status: 200, answer: { id, ready: true }, unchanged: true,
  })), result.log);
  assert.deepEqual(result.messages, [w.bundle.message, w.bundle.anchorMessage]);
  assert.deepEqual(result.submissions.map(answer => answer.evidence.protocol.stage), ['completed']);
  const saved = JSON.parse(w.db.prepare('SELECT state FROM operations WHERE id=?').get(id).state).protocol;
  assert.equal(saved.stage, 'completed');
  assert.equal(saved.bundle.buyerSignature, signature(w.bundle.message));
  assert.equal(saved.bundle.anchorSignature, signature(w.bundle.anchorMessage));
});

async function post(w, route, fields = {}, operationId = id) {
  const response = await w.fetch(w.origin + '/portal/api/purchase/' + operationId + '/' + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: w.token, ...fields }),
  });
  return { status: response.status, answer: await response.json() };
}

for (const deadline of ['offer', 'link']) for (const delta of [-1, 1]) {
  test(`settled purchase one millisecond ${delta < 0 ? 'before' : 'after'} the ${deadline} deadline`, async t => {
    const w = await world(t);
    const offer = w.clock.now() + 60_000, link = offer + 60_000;
    w.db.prepare('UPDATE operations SET expires_at=?, handoff_expires_at=? WHERE id=?')
      .run(new Date(offer).toISOString(), new Date(link).toISOString(), id);
    const { terms_hash: termsHash } = w.db.prepare('SELECT terms_hash FROM operations WHERE id=?').get(id);
    const bound = { id, termsHash, contentHash: 'a'.repeat(64), wallet: w.wallet.address };
    const { bundleMessage, anchorMessage } = (await post(w, 'completion/request')).answer.signRequest;
    w.clock.at = (deadline === 'offer' ? offer : link) + delta;
    const before = databaseRows(w.db);
    const request = await post(w, 'completion/request');
    const checks = [];
    for (const [step, message] of [['bundle', bundleMessage], ['bundleAnchor', anchorMessage]]) {
      checks.push(await post(w, 'wallet-check', { signature: { ...bound, step, message } }));
      assert.equal(databaseRows(w.db), before);
    }
    const result = await post(w, 'completion/countersign', {
      bundleSignature: signature(bundleMessage), anchorSignature: signature(anchorMessage),
    });
    if (w.clock.now() >= link) {
      assert.deepEqual([request, ...checks, result].map(r => r.status), [404, 404, 404, 404]);
      assert.equal(databaseRows(w.db), before);
    } else {
      assert.equal(request.status, 200);
      assert.equal(result.status, 200);
      assert.equal(result.answer.evidence.protocol.stage, 'completed');
      assert.deepEqual(checks, [bundleMessage, anchorMessage].map(() => ({ status: 200, answer: { id, ready: true } })));
    }
  });
}

function saveProtocol(w, changes) {
  const { protocol } = w.ops.getByHandoff(id, w.token).state;
  w.ops.transition(id, 'settled_verified', 'settled_verified', { state: { protocol: { ...protocol, ...changes } } });
}

function saveBuyerSignature(w) {
  saveProtocol(w, { bundle: { ...w.bundle, buyerSignature: signature(w.bundle.message) } });
}

async function otherBundle(w, body) {
  const first = w.ops.getByHandoff(id, w.token), jobId = 'second-order';
  const terms = { ...first.terms, protocol: { jobId } };
  const { operation, handoffToken } = w.ops.createIdempotent({
    accountId: first.accountId, kind: 'purchase', idempotencyKey: jobId, request: { jobId }, jobId,
    terms, termsHash: sha256Hex(JSON.stringify(terms)), expiresAt: first.expiresAt, status: 'settled_verified',
    state: { protocol: { stage: 'awaiting-countersignature', bundle: bundleFor(jobId) } },
  });
  const result = await post(w, 'completion/request', { token: handoffToken }, operation.id);
  assert.equal(result.status, 200);
  body.signature.message = result.answer.signRequest.bundleMessage;
}

const refusals = [
  ['a trailing space', 'bundle', (_, body) => { body.signature.message += ' '; }],
  ['anchor text for the bundle', 'bundle', (w, body) => { body.signature.message = w.bundle.anchorMessage; }],
  ['bundle text for the anchor', 'bundleAnchor', (w, body) => { body.signature.message = w.bundle.message; }],
  ['another purchase by this buyer', 'bundle', otherBundle],
  ['delivery stage', 'bundle', w => saveProtocol(w, { stage: 'delivered' })],
  ['payment handoff status', 'bundle', w => w.db.prepare("UPDATE operations SET status='payment_handoff' WHERE id=?").run(id)],
  ['an unsaved view', 'bundle', w => saveProtocol(w, { notSaved: { savedStage: 'delivered' } })],
  ['a saved buyer signature', 'bundle', saveBuyerSignature],
  ['another tab saves the buyer signature before the anchor', 'bundleAnchor', saveBuyerSignature],
  ['another wallet', 'bundle', (_, body) => { body.signature.wallet = '0x' + 'cd'.repeat(32); }],
  // The damage comes from outside the server, so no index of the server reads the row while it is written.
  ['an unreadable purchase', 'bundle', w => w.db.exec(`DROP INDEX operations_pending_delivery; UPDATE operations SET state='{' WHERE id='${id}'`), 'server_error', 500],
  ['a start intent', 'bundle', (_, body) => { body.intent = 'fixture-start'; }, 'not_configured', 503],
  ['a missing message', 'bundle', (_, body) => { delete body.signature.message; }],
  ['a missing bundle', 'bundle', w => saveProtocol(w, { bundle: null })],
  ['an unknown step', 'bundle', (_, body) => { body.signature.step = 'other'; }],
  ['a readback link', 'bundle', w => { w.gates.shown.linkReadbackOnly = true; }],
  ['payment review', 'bundle', w => { w.gates.shown.paymentReview = 'Hold for review'; }, 'recovery_held'],
  ['a recovery hold', 'bundle', w => { w.gates.held = true; }, 'recovery_held'],
  ['a seller pause', 'bundle', w => saveProtocol(w, { sellerSuspension: { id: 'pause' } }), 'seller_suspended'],
  ['a stop', 'bundle', w => { w.gates.stopped = true; }, 'writes_stopped'],
  ['a stop during the completion read', 'bundle', w => {
    w.gates.onRequest = () => { w.gates.stopped = true; };
  }, 'writes_stopped'],
  ['a hold during the completion read', 'bundleAnchor', w => {
    w.gates.onRequest = () => { w.gates.held = true; };
  }, 'recovery_held'],
  ['an incomplete message pair', 'bundle', w => {
    w.gates.onRequest = request => { delete request.anchorMessage; };
  }],
  ['an unreadable completion request', 'bundle', w => {
    w.gates.onRequest = () => { throw new Error('No current request'); };
  }, 'server_error', 500],
];

for (const [label, target, change, error = 'invalid_state', status = 409] of refusals) {
  test(`the wallet stays idle for ${target} with ${label} and the check leaves all rows unchanged`, async t => {
    const w = await world(t);
    const result = await page(t, w, { target, change });
    const ready = { status: 200, answer: { id, ready: true }, unchanged: true };
    assert.deepEqual(result.control, ready, result.log);
    const previous = target === 'bundleAnchor';
    assert.deepEqual(result.checks.slice(0, -1), previous ? [{ step: 'bundle', ...ready }] : []);
    const refused = result.checks.at(-1);
    assert.equal(refused.status, status, result.log);
    assert.equal(refused.answer.error, error);
    assert.equal(refused.unchanged, true);
    assert.deepEqual(result.messages, previous ? [w.bundle.message] : []);
    assert.deepEqual(result.submissions, []);
  });
}
