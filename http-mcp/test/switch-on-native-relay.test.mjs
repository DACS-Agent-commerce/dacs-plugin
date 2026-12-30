// Exercise the enabled app's passive relay with the installed client and a single scripted node. These cases look behind the
// purchase hold; purchase-hold.test.mjs covers the hold itself.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import './helpers/purchase-admission-hook.mjs';
import { setAdmission } from './helpers/purchase-admission-double.mjs';
import { countClientCalls } from './helpers/count-client-calls.mjs';

const owners = countClientCalls().owners;
const trace = globalThis.relayObservations = { made: new WeakMap() };
beforeEach(() => Object.assign(trace, { views: [], closed: [], rpc: [], binding: [], profiles: [], sessions: [], writes: 0, journalCloses: 0, gate: null }));
// Observe the registered view in place. Wrapping it would change the identity the router checks.
const observations = registerHooks({
  load(url, context, next) {
    const loaded = next(url, context);
    const observe = 'globalThis.relayObservations';
    if (url.endsWith('/wallet/keyless-agreement-transport.mjs')) {
      const source = String(loaded.source)
        .replace('return view;', `${observe}.views.push({ view, options }); return view;`)
        .replace('closed = true;', `${observe}.closed.push(view); closed = true;`)
        .replace('return inner.rpc(body, headers);', `${observe}.rpc.push(body); const answer = await inner.rpc(body, headers); await ${observe}.gate?.('rpc'); return answer;`)
        .replace('return inner.binding(checked);', `${observe}.binding.push(checked); const answer = await inner.binding(checked); await ${observe}.gate?.('binding'); return answer;`)
        .replace('const pins = approvedPins(binding);', `${observe}.profiles.push(binding); const pins = approvedPins(binding);`);
      return { ...loaded, source };
    }
    if (url.endsWith('/wallet/durable-journal.mjs')) {
      const source = String(loaded.source)
        .replace(/async function (put|store|appendUnderLock)\([^)]*\) \{/g, `$& ${observe}.writes++;`)
        .replace('function close() {', `$& ${observe}.journalCloses++;`);
      return { ...loaded, source };
    }
    if (url.endsWith('/src/sdk/switch-on.mjs')) {
      const source = String(loaded.source)
        .replace('const { feeCeilingOs, createPurchaseWalletBridge } = preflight;', `$& ${observe}.stop = stopped;`)
        // A session keeps the guarded copy of its service: remember which service each copy was made from.
        .replace('function heldService(service, refusal) {', `function heldService(service, refusal) {
          const copy = guardedCopy(service, refusal); ${observe}.made.set(copy, service); return copy; }
        function guardedCopy(service, refusal) {`)
        .replace('return { open, openRecord, lookup, settled, retireAll };',
        `return { open, openRecord, lookup(...args) { const result = lookup(...args); ${observe}.sessions.push(${observe}.made.get(result?.service)); return result; }, settled, retireAll };`);
      // Without this, a changed source line would only show as a session that was never seen.
      assert.ok(source.includes(`${observe}.sessions.push(`), 'the session lookup is observed');
      assert.ok(source.includes(`${observe}.made.set(`), 'the guarded copy of a session service is observed');
      return { ...loaded, source };
    }
    return loaded;
  },
});
// The buyer sessions here are behind the purchase hold. Lift it after the hooks above, since lifting loads the client.
await import('./helpers/lift-purchase-hold.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs');
const client = await import('@kynesyslabs/dacs-client');
const { createKeylessAgreementTransport, keylessAgreementProfile, isDevnetAgreementTransport } = await import('@kynesyslabs/dacs-client/node-wallet');
const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
const { createApp } = await import('../src/app.mjs');
const { prepareSwitchOnOwner } = await import('../src/sdk/switch-on.mjs');
const { createEnabledApp } = await import('../src/sdk/enabled-bin-startup.mjs');
const { loadConfig } = await import('../src/config.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createWalletRpcRouter } = await import('../src/portal/wallet-rpc.mjs');
const { createAgreementCreateEvidenceRouter } = await import('../src/portal/agreement-create-evidence.mjs');
const { createAgreementCreateRouter } = await import('../src/portal/agreement-create-routes.mjs');
const { startHarness } = await import('./helpers/harness.mjs');
const { FIXTURE_CHAIN, NODE_ORIGIN, TRANSPORT_AUTHORITY, routedFetch, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { BINDING_PATH, RPC_PATH, BUYER, OTHER_WALLET, START, HOUR, mountedRelay, nodeRead, release, recordingLogger,
  retainCreate, signedCreate, startRelay } = await import('./helpers/relay-world.mjs');
const { tenant } = await import('./helpers/two-tenants.mjs');
const { createSdkWallet } = await import('./helpers/embedded-wallet-flow-fixtures.mjs');
observations.deregister();

const origin = 'https://127.0.0.1:9443';
const profilePath = '/portal/api/devnet-native-wallet-profile';
const request = (message, address) => ({ method: 'nodeCall', params: [{ message, data: address ? { address } : {} }] });
const reads = wallet => [nodeRead, request('getNetworkParameters'), request('getAddressNonce', wallet), request('getLastBlockNumber')];
const readback = ({ wallet, stage }) => ({ phase: 'readback', address: wallet, hash: stage.hash });
const denied = { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } };
const refuse = async result => assert.deepEqual(await result, denied);
const signed = wallet => [
  ...['confirmTx', 'broadcastTx', 'other'].map(extra => [RPC_PATH, { method: 'execute', params: [{ extra, data: {} }] }]),
  ...['bind', 'signature', 'broadcast'].map(phase => [BINDING_PATH, { phase, address: wallet, leaseId: 'lease', hash: 'a'.repeat(64) }]),
];
let bare;
const stored = () => bare ??= signedCreate();
function factories() {
  const protocols = [], services = [];
  return { protocols, services, purchaseClientNamespace: { ...client,
    createProtocolPurchases(options) { protocols.push(options); return client.createProtocolPurchases(options); },
    createPurchaseService(options) {
      const service = { prepare: async () => options.admission.binding };
      services.push({ options, service });
      return service;
    },
  } };
}

async function world(t, settings = {}) {
  const captured = factories();
  const w = await mountedRelay(t, { appOptions: { purchaseClientNamespace: captured.purchaseClientNamespace }, ...settings });
  assert.equal(w.sdk().startupResult.ok, true);
  return Object.assign(w, captured);
}

async function baseline(w, wallet) {
  const { owner, startupResult } = w.sdk();
  w.node.reads.length = 0;
  const view = await createKeylessAgreementTransport({ owner, journal: w.h.app.services.clientJournal, walletAddress: wallet,
    admission: { binding: startupResult.binding, currentLocal: owner.currentLocal } });
  assert.ok(isDevnetAgreementTransport(view) && Object.isFrozen(view));
  assert.deepEqual(Object.keys(view).sort(), ['binding', 'close', 'rpc', 'walletBinding']);
  await view.close();
  trace.views.length = trace.closed.length = 0;
  const prefix = w.node.reads.splice(0);
  assert.ok(prefix.length);
  return prefix;
}

async function seeded(t, fixture, options) {
  fixture ??= await stored();
  const w = await world(t);
  const capability = w.purchase('first', fixture.wallet);
  await w.bind('first');
  await retainCreate(w.h, 'first', fixture, options);
  const prefix = await baseline(w, fixture.wallet);
  return Object.assign(w, { capability, fixture, prefix,
    rpc: (body = nodeRead) => w.post(RPC_PATH, body, capability),
    retained: (record = fixture) => w.post(BINDING_PATH, readback(record), capability) });
}

function retainedResult(answer, fixture) {
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.hash, fixture.stage.hash);
  assert.equal(answer.body.noResend, true);
}
function closedViews(count) {
  assert.equal(trace.views.length, count);
  assert.deepEqual(trace.closed, trace.views.map(({ view }) => view));
  assert.equal(new Set(trace.closed).size, count);
}

test("an admitted buyer capability resolves the registered keyless transport for passive native reads and readback", async t => {
  const fixture = await stored(), w = await world(t);
  const { wallet } = fixture, sdk = w.sdk();
  const capability = w.purchase('first', wallet);
  const rpc = (body = nodeRead) => w.post(RPC_PATH, body, capability);
  const prefix = await baseline(w, wallet);
  const profile = keylessAgreementProfile({ binding: sdk.startupResult.binding, publicOrigin: origin });
  assert.deepEqual(await w.post(profilePath, {}), { status: 200, body: profile });
  await refuse(rpc());
  assert.equal(w.services.length, 0);
  assert.deepEqual(w.node.reads, []);
  w.node.reset();
  w.node.mode = 'gated';
  const binding = w.bind('first');
  await w.node.requested;
  const pending = w.node.reads.length;
  try { await refuse(rpc()); assert.equal(w.node.reads.length, pending); }
  finally { w.node.chainIdentity = FIXTURE_CHAIN; w.node.release(); }
  await assert.rejects(binding);
  w.node.reads.length = 0;
  await refuse(rpc());
  assert.deepEqual(w.node.reads, []);
  w.node.chainIdentity = sdk.startupResult.binding.profile.chainIdentity; w.node.mode = 'answer';
  await w.bind('first');
  const second = w.purchase('second', OTHER_WALLET, 'another');
  await w.bind('second', 'another');
  w.node.reads.length = 0;
  for (const body of reads(wallet)) {
    assert.equal((await rpc(body)).status, 200);
    assert.deepEqual(w.node.reads.splice(0), [...prefix, body.params[0].message]);
    assert.equal(trace.sessions.at(-1), w.services[0].service);
    assert.equal(trace.views.at(-1).options.walletAddress, wallet);
    assert.equal(trace.views.at(-1).options.owner, sdk.owner);
  }
  w.signedIn.account = 'another';
  assert.equal((await w.post(RPC_PATH, reads(OTHER_WALLET)[2], second)).status, 200);
  w.signedIn.account = 'buyer';
  assert.equal(trace.sessions.at(-1), w.services[1].service);
  assert.deepEqual(w.node.reads.splice(0), [...prefix, 'getAddressNonce']);
  await retainCreate(w.h, 'first', fixture);
  retainedResult(await w.post(BINDING_PATH, readback(fixture), capability), fixture);
  assert.deepEqual(w.node.reads, [...prefix, 'getNetworkInfo', 'getBlockByNumber', 'getTransactionStatus']);
  assert.equal(trace.sessions.at(-1), w.services[0].service);
  assert.equal(w.services.length, 2);
  await refuse(w.post(BINDING_PATH, release(wallet), capability));
  closedViews(6);
});

test("held purchase admission refuses passive node reads while retained readback stays available", async t => {
  // A session opens only while the client admits purchases; an open one keeps its relay view under the held client.
  setAdmission('held');
  const refused = await world(t);
  refused.purchase('first');
  await assert.rejects(refused.bind('first'), { code: 'profile_not_admitted' });
  setAdmission('testnet-tp1');
  const w = await seeded(t);
  setAdmission('held');
  for (const body of reads(w.fixture.wallet)) {
    const answer = await w.rpc(body);
    assert.deepEqual([answer.status, answer.body.error, answer.body.cause], [409, 'profile_not_admitted', undefined]);
    assert.deepEqual(w.node.reads.splice(0), w.prefix);
  }
  retainedResult(await w.retained(), w.fixture);
  assert.deepEqual(w.node.reads.splice(0), [...w.prefix, 'getBlockByNumber', 'getTransactionStatus']);
  const domain = await signedCreate({ active: true });
  const second = w.purchase('domain', domain.wallet);
  await retainCreate(w.h, 'domain', domain);
  await refuse(w.post(BINDING_PATH, readback(domain), second));
  assert.equal(trace.binding.length, 1);
  assert.deepEqual(w.node.reads, w.prefix);
  closedViews(6);
});

test("native relay refuses foreign account wallet and operation before selecting another buyer session", async t => {
  const w = await world(t);
  const capability = w.purchase('first');
  w.purchase('second', OTHER_WALLET, 'another');
  await w.bind('first');
  await w.bind('second', 'another');
  w.node.reads.length = 0;
  await refuse(w.post(RPC_PATH, { ...reads(OTHER_WALLET)[2], operationId: 'second' }, capability));
  await refuse(w.post(BINDING_PATH, { phase: 'readback', address: OTHER_WALLET, hash: 'b'.repeat(64) }, capability));
  w.h.app.db.prepare("UPDATE operations SET account_id = 'another' WHERE id = 'first'").run();
  await refuse(w.post(RPC_PATH, nodeRead, capability));
  assert.deepEqual(w.node.reads, []);
  closedViews(0);
});

test("native relay refuses malformed unknown and wrong-phase capabilities before parsing or transport selection", async t => {
  const w = await world(t), cap = w.purchase('first');
  await w.bind('first');
  w.node.reads.length = 0;
  const huge = JSON.stringify({ padding: 'x'.repeat(65536) });
  for (const header of [undefined, 'bad', 'x'.repeat(44)]) await refuse(w.post(RPC_PATH, huge, header));
  for (const header of ['x'.repeat(43), w.mint('first', ['readback'])]) await refuse(w.post(RPC_PATH, nodeRead, header));
  assert.equal((await w.post(RPC_PATH, huge, cap)).status, 413);
  assert.equal((await w.post(RPC_PATH, huge, cap, { origin: 'https://another.invalid' })).body.error, 'wrong_origin');
  assert.deepEqual(w.node.reads, []);
  closedViews(0);
});

async function duringRead(method, work, change, error) {
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  trace.gate = async kind => {
    if (kind !== method) return;
    started.resolve();
    await resume.promise;
    if (error) throw Object.assign(new Error('read refused'), { code: error });
  };
  const pending = work();
  try {
    await Promise.race([started.promise, pending.then(answer => assert.fail(JSON.stringify(answer)))]);
    await change();
  } finally { trace.gate = null; resume.resolve(); }
  await refuse(pending);
}

test("native relay rechecks capability wallet link operation session and binding after its queue and SDK waits", async t => {
  const revoke = w => w.sdk().relayAccess.revokeOperation('first');
  const unlink = w => w.h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(w.fixture.wallet);
  const close = w => w.sdk().owner.close();
  const foreign = w => w.h.app.db.prepare("UPDATE operations SET account_id = 'another' WHERE id = 'first'").run();
  const reassign = w => w.h.app.db.prepare("UPDATE wallets SET account_id = 'another' WHERE address = ?").run(w.fixture.wallet);
  const changeWallet = w => w.h.app.db.prepare("UPDATE operations SET terms = ? WHERE id = 'first'").run(JSON.stringify({ buyer: { wallet: OTHER_WALLET } }));
  const expire = w => { w.clock.at += HOUR; };
  for (const method of ['rpc', 'binding']) {
    const changes = [[revoke], [unlink], [foreign], [changeWallet], [reassign], [close], [revoke, 'profile_not_admitted'], [unlink, 'unavailable']];
    if (method === 'rpc') changes.push([expire]);
    for (const [change, error] of changes) {
      const w = await seeded(t);
      w.purchase('other', OTHER_WALLET, 'another');
      if (method === 'binding') expire(w);
      const before = trace[method].length;
      await duringRead(method, method === 'rpc' ? w.rpc : w.retained, () => change(w), error);
      assert.equal(trace[method].length, before + 1);
      const extra = method === 'rpc' ? ['getNetworkInfo'] : ['getNetworkInfo', 'getBlockByNumber', 'getTransactionStatus'];
      assert.deepEqual(w.node.reads, [...w.prefix, ...extra]);
      closedViews(1);
    }
  }
  // A new session for the same wallet cannot finish a read begun by its predecessor.
  for (const method of ['rpc', 'binding']) {
    const w = await seeded(t);
    w.purchase('other', OTHER_WALLET, 'another');
    if (method === 'binding') expire(w);
    const rebind = async () => {
      unlink(w);
      await w.bind('other', 'another');
      w.h.app.services.accounts.linkWallet({ accountId: 'buyer', address: w.fixture.wallet, challengeId: 'again' });
      await w.bind('first');
    };
    await duringRead(method, method === 'rpc' ? w.rpc : w.retained, rebind);
    assert.equal(w.services.length, 3);
    closedViews(1);
    if (method === 'binding') retainedResult(await w.retained(), w.fixture);
  }
  const w = await seeded(t);
  w.node.reset();
  w.node.mode = 'gated';
  const constructing = w.rpc();
  await Promise.race([w.node.requested, constructing.then(result => assert.fail(JSON.stringify(result)))]);
  close(w);
  w.node.release();
  await refuse(constructing);
  assert.deepEqual(w.node.reads, w.prefix.slice(0, 1));
  assert.equal(trace.views.length, trace.closed.length);
});

/** The mounted relay with the app's own account lookup: two buyers with real sign-ins, the first one with the wallet of the stored CREATE. */
async function signedInPair(t) {
  const fixture = await stored(), wallet = await createSdkWallet(await import('../public/portal/embedded-wallet/demos-runtime.mjs'), { mnemonic: Array(11).fill('abandon').concat('about').join(' ') });
  assert.equal(wallet.address, fixture.wallet);
  const w = await world(t, { account: null, env: { DACS_TRUST_PROXY: '1' } });
  const [a, b] = [await tenant(w.h, { wallet }), await tenant(w.h)];
  const capability = w.purchase('first', a.address, a.accountId), other = w.purchase('second', b.address, b.accountId);
  await w.bind('first', a.accountId);
  await w.bind('second', b.accountId);
  await retainCreate(w.h, 'first', fixture);
  const browser = buyer => ({ cookie: buyer.jar.header(origin + '/portal/api') }), db = w.h.app.db;
  trace.views.length = trace.closed.length = w.node.reads.length = 0;
  return Object.assign(w, { fixture, a, b, browser, other,
    rpc: (headers, body = nodeRead) => w.post(RPC_PATH, body, capability, headers), retained: headers => w.post(BINDING_PATH, readback(fixture), capability, headers),
    /** Ends every browser sign-in; the answer brings them back. */
    signOut() {
      const rows = db.prepare("SELECT * FROM oidc_models WHERE model = 'Session'").all();
      db.prepare("DELETE FROM oidc_models WHERE model = 'Session'").run();
      return () => { for (const row of rows) db.prepare(`INSERT INTO oidc_models (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row)); };
    } });
}

test("native relay takes live reads and retained readback only with the buyer's own sign-in, before and after a restart", async t => {
  const w = await signedInPair(t), { a, b, browser } = w;
  const foreign = [{}, b.bearer(), browser(b), { ...a.bearer(), ...browser(b) }, { ...b.bearer(), ...browser(a) }, { authorization: 'Bearer unknown' }];
  const refusedBefore = async () => {
    const sessions = trace.sessions.length;
    for (const headers of foreign) for (const work of [w.rpc, w.retained]) await refuse(work(headers));
    assert.equal(trace.sessions.length, sessions, 'no buyer session was looked up');
    assert.deepEqual(w.node.reads, []);
    closedViews(0);
  };
  await refusedBefore();
  await refuse(w.post(BINDING_PATH, readback(w.fixture), w.other, b.bearer()));
  for (const headers of [a.bearer(), browser(a)]) {
    assert.equal((await w.rpc(headers, reads(a.address)[2])).status, 200);
    retainedResult(await w.retained(headers), w.fixture);
  }
  closedViews(4);
  await w.h.restart();
  trace.views.length = trace.closed.length = w.node.reads.length = 0;
  await refusedBefore();
  await refuse(w.rpc(a.bearer()));
  for (const headers of [a.bearer(), browser(a)]) retainedResult(await w.retained(headers), w.fixture);
  closedViews(2);
});

test("native relay reads the sign-in again at the queue turn, after the transport is built and after its answer", async t => {
  const w = await signedInPair(t), { a, browser } = w;
  // During the transport's own call.
  for (const [method, work] of [['rpc', w.rpc], ['binding', w.retained]]) {
    let back;
    await duringRead(method, () => work(browser(a)), () => { back = w.signOut(); });
    back();
    assert.equal((await work(browser(a))).status, 200, method);
  }
  // Behind an earlier call of the same purchase, which goes on with its own bearer.
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  trace.gate = async kind => { if (kind === 'rpc') { started.resolve(); await resume.promise; } };
  const first = w.rpc(a.bearer());
  await Promise.race([started.promise, first.then(answer => assert.fail(JSON.stringify(answer)))]);
  const views = trace.views.length, second = w.retained(browser(a));
  await new Promise(resolve => setTimeout(resolve, 100));
  const back = w.signOut();
  trace.gate = null;
  resume.resolve();
  assert.equal((await first).status, 200);
  await refuse(second);
  assert.equal(trace.views.length, views, 'the waiting call built no transport');
  back();
  // While the transport is being built.
  w.node.reset();
  w.node.mode = 'gated';
  const building = w.rpc(browser(a)), calls = trace.rpc.length;
  await Promise.race([w.node.requested, building.then(answer => assert.fail(JSON.stringify(answer)))]);
  w.signOut();
  w.node.release();
  await refuse(building);
  assert.equal(trace.rpc.length, calls, 'the transport was not called');
  assert.deepEqual(trace.closed.length, trace.views.length);
});

test("native relay readback after expiry or restart uses only retained state and never resends", async t => {
  const w = await seeded(t);
  w.clock.at += HOUR;
  await refuse(w.rpc());
  await refuse(w.post(BINDING_PATH, release(w.fixture.wallet), w.capability));
  closedViews(0);
  retainedResult(await w.retained(), w.fixture);
  assert.equal(trace.writes, 1, 'only the seeded record was written');
  const original = w.sdk().owner;
  const previous = w.sdk().tp1Relay;
  closedViews(1);
  w.node.reads.length = 0;
  await w.h.restart();
  assert.throws(original.currentLocal, { code: 'transport_closed' });
  assert.equal(previous.currentBinding().current, false);
  await assert.rejects(previous.nativeTransport.binding(readback(w.fixture)), { code: 'transport_closed' });
  assert.equal(w.h.app.services.clientJournalOpens, 1);
  assert.deepEqual(w.node.reads, [...w.prefix, ...w.prefix]);
  for (let i = 0; i < 2; i++) retainedResult(await w.retained(), w.fixture);
  assert.equal(w.services.length, 1);
  closedViews(3);
  assert.equal(trace.writes, 1, 'restart and repeat readback wrote no entry');
  assert.equal(trace.journalCloses, 1);
  const absent = await seeded(t, w.fixture, { entry: false });
  const result = await absent.retained();
  assert.deepEqual([result.status, result.body.error], [500, 'not_issued']);
  closedViews(1);
});

test("native relay refuses an unregistered transport and supplies no buyer key", async t => {
  const w = await seeded(t);
  await w.rpc();
  const { options, view } = trace.views[0];
  assert.deepEqual(Object.keys(options).sort(), ['admission', 'journal', 'owner', 'walletAddress']);
  assert.deepEqual(Object.keys(options.admission).sort(), ['binding', 'currentLocal']);
  assert.equal(options.admission.binding, w.sdk().startupResult.binding);
  assert.equal(options.admission.currentLocal, w.sdk().owner.currentLocal);
  const portal = w.sdk().routeInputs.portal;
  assert.throws(() => createWalletRpcRouter({ ...portal, nativeTransport: view }), TypeError);
  const relay = await startRelay({ db: w.h.app.db, clock: w.clock, relayAccess: portal.relayAccess, requestAccount: async () => 'buyer',
    nativeTransportFor: async () => ({ ...view, rpc: () => assert.fail('unregistered view') }), nativeProfile: portal.nativeProfile });
  t.after(relay.close);
  await refuse(relay.post(RPC_PATH, nodeRead, w.capability));
});

test("native relay refuses every execute, bind and signature while signed admission is absent, with zero node sends", async t => {
  const w = await world(t);
  const capability = w.purchase('first');
  for (const restart of [false, true]) {
    if (restart) await w.h.restart();
    await w.bind('first');
    w.node.reads.length = 0;
    for (const [path, body] of signed(BUYER)) await refuse(w.post(path, body, capability));
    assert.deepEqual(w.node.reads, []);
    closedViews(0);
  }
});

test("native relay preserves bounded read failures and never returns a retryable unknown status", async t => {
  const w = await seeded(t);
  await refuse(w.rpc(request('getTweet')));
  await refuse(w.post(BINDING_PATH, release(w.fixture.wallet), w.capability));
  closedViews(0);
  const bytes = 4 * 1024 * 1024;
  const response = { result: 200, response: { chainId: 7 }, require_reply: false, extra: null };
  const reply = size => new Response(JSON.stringify(response).padEnd(size), { headers: { 'content-type': 'application/json' } });
  w.node.reply = () => reply(bytes);
  assert.deepEqual(await w.rpc(), { status: 200, body: response });
  assert.deepEqual(w.node.reads.splice(0), [...w.prefix, 'getNetworkInfo']);
  const secret = 'fixture-body-marker';
  const timeout = () => new Promise(() => {});
  for (const fail of [() => reply(bytes + 1), () => new Response('{', { headers: { 'content-type': 'application/json' } }),
    () => { throw new Error(secret); }, timeout]) {
    w.node.reply = fail;
    const start = performance.now();
    const result = await w.post(RPC_PATH, { ...nodeRead, marker: secret }, w.capability, { authorization: 'fixture-only', signature: 'abcd' });
    if (fail === timeout) assert.ok(performance.now() - start >= 9900);
    assert.deepEqual(result, { status: 500, body: { result: 500, response: 'native transport held or outcome unknown; read back, never resend', require_reply: false, extra: null } });
    assert.deepEqual(w.node.reads.splice(0), [...w.prefix, 'getNetworkInfo']);
  }
  for (const value of [w.capability, secret, 'fixture-only', 'abcd']) assert.ok(!w.logger.lines.join('').includes(value));
  closedViews(5);
  w.node.chainIdentity = FIXTURE_CHAIN;
  const refused = await w.rpc();
  assert.deepEqual([refused.status, refused.body.error], [409, 'profile_not_admitted']);
  assert.deepEqual(w.node.reads, w.prefix);
  closedViews(5);
});

test("native relay refuses another operation's retained hash for the same linked wallet", async t => {
  const w = await seeded(t), a = w.fixture, b = await signedCreate({ nonce: 2 });
  assert.equal(a.wallet, b.wallet);
  assert.notEqual(a.stage.hash, b.stage.hash);
  const cap = w.purchase('second', a.wallet);
  await retainCreate(w.h, 'second', b);
  const other = () => w.post(BINDING_PATH, readback(b), cap);
  retainedResult(await other(), b);
  retainedResult(await w.retained(), a);
  const write = (stage, kind = 'browser-stage') => {
    w.h.app.db.prepare("DELETE FROM agreement_create_events WHERE delivery_id = 'first'").run();
    if (stage) w.h.app.db.prepare("INSERT INTO agreement_create_events VALUES ('first', 1, ?, ?, ?)")
      .run(kind, canonicalize(stage), new Date(START).toISOString());
  };
  async function noRead(fixture) {
    const count = trace.binding.length;
    w.node.reads.length = 0;
    await refuse(w.retained(fixture));
    assert.equal(trace.binding.length, count);
    assert.deepEqual(w.node.reads, [...w.prefix, 'getNetworkInfo']);
  }
  await noRead(b);
  for (const kind of ['pass', 'result']) { write({ hash: b.stage.hash }, kind); await noRead(b); }
  write(null);
  await noRead(a);
  const started = structuredClone(a.stage);
  started.stage = started.record.stage = 'broadcast-started';
  write(started);
  retainedResult(await w.retained(), a);
  for (const field of ['contentHash', 'envelopeHash', 'logicalAddress', 'nonce']) {
    const stage = structuredClone(a.stage);
    stage.record.approved[field] = 'different';
    write(stage);
    await noRead(a);
  }
  for (const change of [r => { r.lane = 'different'; }, r => { r.signedTransaction.content.amount = '1'; }]) {
    const stage = structuredClone(a.stage);
    change(stage.record);
    write(stage);
    await noRead(a);
  }
  // An event can be durable even if its projection into the lane failed.
  const forged = structuredClone(a.stage);
  forged.hash = forged.record.hash = b.stage.hash;
  forged.record.signedTransaction = b.stage.record.signedTransaction;
  write(forged);
  await noRead(b);
  w.clock.at += HOUR;
  await w.h.restart();
  await noRead(b);
  retainedResult(await other(), b);
  write(a.stage);
  await duringRead('binding', w.retained, () => write(null));
  w.clock.at = START;
  const domain = await signedCreate({ active: true });
  const bound = await seeded(t, domain);
  retainedResult(await bound.retained(), domain);
  for (const answer of [() => Response.json({ result: 200, response: { chainId: '7' } }), () => { throw new Error('refused'); }]) {
    bound.node.reply = answer;
    const count = trace.binding.length;
    await refuse(bound.retained());
    assert.equal(trace.binding.length, count);
  }
});

test("native relay extension keeps the installed SDK fee ceiling at the existing on-composition consumer", async t => {
  const source = readFileSync(new URL('../src/sdk/switch-on.mjs', import.meta.url), 'utf8');
  assert.match(source, /import \* as installedClient from '@kynesyslabs\/dacs-client'/);
  assert.match(source, /purchaseClientNamespace = installedClient/);
  assert.match(source, /readActivationSeams\(purchaseClientNamespace\)/);
  assert.doesNotMatch(source, /18000000000/);
  const w = await world(t);
  w.purchase('first');
  await w.bind('first');
  assert.equal(client.PAID_WRITE_FEE_CEILING_OS, '18000000000');
  for (const [options, names] of [[w.protocols[0], ['feeCeilingOs', 'receiptFeeCeilings']], [w.services[0].options, ['feeCeilingOs']]]) {
    assert.equal(options.feeCeilingOs, client.PAID_WRITE_FEE_CEILING_OS);
    assert.deepEqual(Object.keys(options).filter(key => /ceiling|fee/i.test(key)).sort(), names);
  }
  assert.deepEqual(w.protocols[0].receiptFeeCeilings, { payFeeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, anchorFeeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS });
});

test("native relay mounts without a process binding and refuses without constructing a profile", async t => {
  for (const failed of [true, false]) {
    const captured = factories();
    const w = await mountedRelay(t, { node: tp1Node(failed ? { chainIdentity: FIXTURE_CHAIN } : {}),
      env: failed ? {} : { DACS_PUBLIC_ORIGIN: 'http://127.0.0.1:9443' }, appOptions: { purchaseClientNamespace: captured.purchaseClientNamespace } });
    const capability = w.purchase('first');
    assert.equal(w.sdk().startupResult.ok, !failed);
    const health = await (await fetch(w.h.origin + '/health')).json();
    if (failed) assert.equal(health.sdkPurchases.binding.code, w.sdk().startupResult.failureCode);
    w.node.reads.length = 0;
    await refuse(w.post(profilePath, {}));
    await refuse(w.post(RPC_PATH, nodeRead, capability));
    await refuse(w.post(BINDING_PATH, { phase: 'readback', address: BUYER, hash: 'a'.repeat(64) }, capability));
    assert.deepEqual([trace.profiles.length, captured.services.length, w.node.reads.length], [0, 0, 0]);
    closedViews(0);
  }
});

test("native relay reuses the process transport owner and never opens a second keyed connection", async t => {
  const before = owners.length;
  const w = await world(t);
  const sdk = w.sdk(), journal = w.h.app.services.clientJournal;
  for (const [id, wallet] of [['one', BUYER], ['two', OTHER_WALLET]]) {
    const cap = w.purchase(id, wallet, id);
    await w.bind(id, id);
    w.signedIn.account = id;
    assert.equal((await w.post(RPC_PATH, nodeRead, cap)).status, 200);
    assert.equal(trace.views.at(-1).options.journal, journal);
    assert.equal(trace.views.at(-1).options.owner, sdk.owner);
    assert.equal(w.services.at(-1).options.admission.currentLocal(), sdk.owner.currentLocal());
  }
  const ports = sdk.createSwitchOnEvidencePorts({ journal });
  assert.deepEqual(Object.keys(ports).sort(), ['chain', 'delivery', 'journal', 'purchases', 'readPurchase', 'recorder', 'starts']);
  assert.equal(ports.journal, journal);
  assert.equal(owners.length, before + 1);
  assert.equal(owners.at(-1).owner, sdk.owner);
  assert.equal(w.h.app.services.clientJournalOpens, 1);
  assert.deepEqual([...new Set(w.origins)], [NODE_ORIGIN]);
});

test("native relay is refused while SDK purchases are off", async t => {
  const before = owners.length;
  const sent = [];
  const h = await startHarness({ env: { DACS_EMBEDDED_WALLET_WRITES: 'simulated-loopback' },
    fetchImpl: async url => { sent.push(url); throw new Error('unexpected upstream read'); } });
  t.after(() => h.close());
  assert.equal(h.config.sdkPurchases, 'off');
  for (const path of [RPC_PATH, BINDING_PATH, profilePath]) {
    assert.equal((await fetch(h.origin + path, { method: 'POST' })).status, 404);
  }
  assert.equal(owners.length, before);
  assert.deepEqual(sent, []);
  const profile = await fetch(h.origin + '/portal/api/embedded-wallet/profile', { method: 'POST' });
  assert.equal((await profile.json()).writes, 'simulated-loopback');
  const w = await seeded(t);
  assert.equal((await fetch(w.h.origin + RPC_PATH)).status, 200);
  for (const body of reads(w.fixture.wallet)) assert.equal((await w.rpc(body)).status, 200);
  retainedResult(await w.retained(), w.fixture);
  await refuse(w.post(BINDING_PATH, release(w.fixture.wallet), w.capability));
  closedViews(5);
  for (const { view } of trace.views) {
    assert.ok(Object.isFrozen(view) && isDevnetAgreementTransport(view));
    assert.deepEqual(Object.keys(view).sort(), ['binding', 'close', 'rpc', 'walletBinding']);
  }
});

async function enabled(t, mode) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-app-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ DACS_PUBLIC_ORIGIN: origin, DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_DATA_DIR: dir,
    DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on', DACS_CHAIN_RPC_URL: NODE_ORIGIN,
    DACS_CHAIN_NETWORK: 'demos-testnet', DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY }, { recorderNamespace });
  const node = tp1Node(mode === 'failed' ? { chainIdentity: FIXTURE_CHAIN } : {});
  const captured = { inputs: [] };
  const purchaseClientNamespace = { ...client, async createKeylessSignedRelayTransport(options) {
    captured.inputs.push(options);
    if (mode === 'reject') throw new client.OperationError('keyless_relay_options_invalid', 'invalid options');
    const relay = await client.createKeylessSignedRelayTransport(options);
    captured.transport = relay.nativeTransport;
    return relay;
  } };
  const routerFactories = { portal(options) { captured.portal = options; return createPortalRouter(options); }, agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter };
  const app = await createEnabledApp({ config, recorderNamespace, prepareSwitchOnOwner, logger: recordingLogger(), fetchImpl: routedFetch(node),
    createApp(options) {
      assert.equal(options.tp1Relay, null);
      return createApp({ ...options, purchaseClientNamespace, routerFactories });
    } });
  t.after(app.close);
  const sdk = app.services.switchOn;
  assert.equal(sdk.routeInputs.portal, captured.portal);
  assert.equal(sdk.tp1Relay, captured.portal.tp1Relay);
  assert.equal(sdk.startupResult.ok, mode !== 'failed');
  const server = app.app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.once('listening', resolve));
  const local = 'http://127.0.0.1:' + server.address().port;
  const before = node.reads.length;
  assert.equal((await fetch(local + '/health')).status, 200);
  for (const [path, body] of signed(BUYER)) {
    const response = await fetch(local + path, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.deepEqual([response.status, (await response.json()).error], [403, 'relay_access_denied']);
  }
  assert.equal(node.reads.length, before);
  return { sdk, app, config, ...captured };
}

test("on composition passes one frozen tp1Relay from the keyless signed relay facade", async t => {
  const { sdk, app, inputs, transport, config } = await enabled(t);
  const { tp1Relay, owner, startupResult: { binding } } = sdk;
  assert.deepEqual(inputs.map(input => Object.keys(input).sort()), [['admission', 'feeCeilingOs', 'journal', 'owner', 'stopped']]);
  const [options] = inputs;
  assert.equal(options.admission.binding, binding);
  assert.equal(options.admission.currentLocal, owner.currentLocal);
  assert.equal(options.owner, owner);
  assert.equal(options.journal, app.services.clientJournal);
  assert.equal(options.stopped(), false);
  assert.equal(options.stopped, trace.stop);
  assert.equal(options.feeCeilingOs, client.PAID_WRITE_FEE_CEILING_OS);
  assert.ok(Object.isFrozen(tp1Relay));
  assert.deepEqual(Object.keys(tp1Relay).sort(), ['currentBinding', 'nativeTransport']);
  assert.equal(tp1Relay.nativeTransport, transport);
  assert.ok(isDevnetAgreementTransport(transport));
  assert.deepEqual(tp1Relay.currentBinding(), { current: true, binding });
  assert.equal(tp1Relay.currentBinding().binding, binding);
  await assert.rejects(createApp({ config, tp1Relay }), TypeError);
  owner.close();
  assert.deepEqual(tp1Relay.currentBinding(), { current: false, code: 'tp1_local_binding_changed' });
  const failed = await enabled(t, 'failed');
  assert.equal(failed.sdk.tp1Relay, null);
  assert.deepEqual(failed.inputs, []);
});

test("a rejected keyless relay factory mounts no relay and the passive server still starts", async t => {
  const { inputs, sdk } = await enabled(t, 'reject');
  assert.equal(inputs.length, 1);
  assert.equal(sdk.tp1Relay, null);
  assert.ok(sdk.routeInputs.portal.nativeProfile);
  for (const key of ['signedAdmission', 'signedTransport']) assert.ok(Object.hasOwn(sdk.routeInputs.portal, key) && sdk.routeInputs.portal[key] === null);
});

test("the portal passes both signed options unchanged to the wallet router", async t => {
  const { portal, sdk } = await enabled(t);
  assert.ok(Object.isFrozen(portal) && portal.nativeProfile && portal.tp1Relay);
  assert.equal(typeof portal.nativeTransportFor, 'function');
  assert.equal(portal.relayAccess, sdk.relayAccess);
  // Admission builds over the registered transport, so both signed keys are passed, the transport by identity.
  assert.ok(portal.signedAdmission && portal.signedTransport === portal.tp1Relay.nativeTransport);
  const probe = new URL('../src/portal/routes.mjs?capture', import.meta.url).href;
  const wallet = new URL('./wallet-rpc.mjs?capture', probe).href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === probe && specifier === './wallet-rpc.mjs') return { url: wallet, shortCircuit: true };
      return next(specifier, context);
    },
    load(url, context, next) {
      const loaded = next(url, context);
      if (url === probe) assert.equal(String(loaded.source).match(/\bcreateWalletRpcRouter\s*\(/g)?.length, 1);
      if (url !== wallet) return loaded;
      const source = String(loaded.source).replace(/export function createWalletRpcRouter\([\s\S]*?\)\s*\{/,
        '$& throw { marker: import.meta.url, raw: arguments[0], signedAdmission, signedTransport };');
      return { ...loaded, source };
    },
  });
  try {
    const { createPortalRouter: portalProbe } = await import(probe);
    const { createWalletRpcRouter: walletProbe } = await import(wallet);
    for (const pair of [{ signedAdmission: null, signedTransport: null }, { signedAdmission: Object.freeze({}), signedTransport: Object.freeze({}) }]) {
      const check = (call, direct = false) => assert.throws(call, captured => {
        assert.equal(captured.marker, wallet);
        for (const key of ['nativeTransportFor', 'relayAccess', 'nativeProfile', 'requestAccount', 'operations', 'accounts']) {
          assert.ok(portal[key]);
          assert.equal(captured.raw[key], portal[key]);
        }
        for (const key of ['signedAdmission', 'signedTransport']) {
          if (!direct) {
            assert.ok(Object.hasOwn(captured.raw, key));
            assert.equal(captured.raw[key], pair[key] ?? null);
          }
          assert.equal(captured[key], pair[key] ?? null);
        }
        if (!direct && !pair.signedAdmission) {
          const raw = { ...captured.raw };
          delete raw.signedAdmission;
          delete raw.signedTransport;
          check(() => walletProbe(raw), true);
        }
        return true;
      });
      check(() => portalProbe({ ...portal, ...pair }));
    }
  } finally { hook.deregister(); }
});
