import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import express from 'express';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createRecoveryRows } from '../src/sdk/purchase-recovery.mjs';
import { signedWorld } from './helpers/signed-relay-world.mjs';
import { buildChainReader, completeTerms, makePurchaseService } from './helpers/confirmed-copy-world.mjs';
import { PUBLIC_ORIGIN } from './helpers/relay-world.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { Node, fakeDocument } from './helpers/portal-auto-dom.mjs';

const id = 'purchase';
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
  const bundleHash = sha256Hex(id);
  const bundle = { bundleHash, message: 'bundle ' + bundleHash, anchorMessage: 'anchor ' + bundleHash };
  db.prepare("UPDATE operations SET handoff_token_hash=?, status='settled_verified', state=? WHERE id=?")
    .run(sha256Hex('dacs-handoff-hash:' + token), JSON.stringify({ protocol: { stage: 'awaiting-countersignature', bundle } }), id);
  createRecoveryRows({ db, now }).create({ operationId: id, accountId: s.state.account, wallet: wallet.address,
    accounts, currentBindingDigest: () => '1'.repeat(64) });

  const purchases = {
    ...service,
    portalEvidence: operation => ({ ...service.portalEvidence(operation.id, token),
      receipt: { txHash: sha256Hex('fixture-payment'), verifiedAt: now(), chainMode: 'simulated-fixture' } }),
    async completionRequest({ operationId, token }) {
      const operation = service.portalOperation(operationId, token);
      const { bundle } = operation.state.protocol;
      return { operation, request: { bundleHash: bundle.bundleHash, bundleMessage: bundle.message, anchorMessage: bundle.anchorMessage } };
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
  const server = http.createServer(express().use(createPortalRouter({
    config: { publicOrigin: PUBLIC_ORIGIN, embeddedWallet: { writes: 'off' } },
    db, operations: ops, accounts, purchases, logger: s.logger, now,
  })));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { db, wallet, token, bundle, clock: s.clock, origin: 'http://127.0.0.1:' + server.address().port };
}

// Load the page as a module, including its boot, connect and click handlers.
async function page(t, w) {
  const document = fakeDocument(), messages = [], checks = [], submissions = [];
  const window = new EventTarget();
  window.demos = { async request({ method, params }) {
    if (method === 'connect') return { address: w.wallet.address };
    assert.equal(method, 'sign');
    messages.push(params[0]);
    return signature(params[0]);
  } };
  const request = globalThis.fetch;
  async function transport(path, options) {
    const checking = path.endsWith('/wallet-check');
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
      else delete globalThis[name];
    });
  }
  const flow = document.getElementById('flow');
  const rendered = Promise.withResolvers();
  flow.replaceChildren = (...children) => {
    Node.prototype.replaceChildren.call(flow, ...children);
    rendered.resolve();
  };
  await import('../public/portal/portal.js');
  await rendered.promise;
  await document.getElementById('connect').fire('click');
  const button = flow.querySelector('[id=dacs-countersign]');
  assert.ok(button, flow.text.slice(0, 100));
  await button.fire('click');
  return { messages, checks, submissions, log: document.getElementById('log').text };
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

async function post(w, route, fields = {}) {
  const response = await fetch(w.origin + '/portal/api/purchase/' + id + '/' + route, {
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
