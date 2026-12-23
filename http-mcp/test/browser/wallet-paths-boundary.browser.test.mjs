import test from 'node:test';
import assert from 'node:assert/strict';
import { messages } from '../helpers/tp1-messages.mjs';
import { createDurableRecordStore } from '../../public/portal/embedded-wallet/effect-records.mjs';
import { chromeSkipReason } from '../helpers/embedded-wallet-fixtures.mjs';
import { openPortal, testBrowser, transport } from '../helpers/portal-tp1.mjs';
import { SIGNED_CHANGES, CONFIRMED_BESIDE } from '../helpers/native-debit-cases.mjs';

test('a final stop withholds dispatch and a duplicate completion keeps its original history', async (t) => {
  const w = await messages(t, 'completion');
  w.stop = (n) => Response.json({ stopped: n === 5 });
  assert.equal((await w.sign()).error.code, 'writes_stopped');
  assert.equal(w.rows().at(-1).kind, 'dispatch-withheld');
  await w.reload();
  assert.equal(w.sent.length, 0);
  assert.equal((await w.resume()).success, true);
  const original = w.rows();
  const duplicate = await w.sign();
  assert.deepEqual(duplicate, { success: false, data: null, error: { code: 'eb_lane_not_empty', message: 'The wallet refused this request.' } });
  assert.deepEqual(w.rows(), original);
  assert.deepEqual([w.signatures.length, w.sent.length], [1, 1]);
  let approved = true;
  w.stops = 0;
  w.stop = (n) => { if (n === 5) approved = false; };
  const revoked = await w.sign({ operationId: 'other', approval: () => approved || 'approval_consumed' });
  assert.equal(revoked.error.code, 'approval_consumed');
  assert.equal(w.sent.length, 1);
  const identity = { operationId: 'purchase', approvalRevision: 'terms', pinVersion: w.profile.pinVersion };
  const hash = 'b'.repeat(64);
  for (const lane of ['["pay","purchase",1]', '["create","purchase"]']) {
    await createDurableRecordStore(w).append(lane, 0, { ...identity, lane, passId: 'pass', kind: 'signed',
      workflow: 'confirm-broadcast', bytes: new TextEncoder().encode(JSON.stringify({ hash })) });
    assert.deepEqual((await w.history(lane)).data, { lane, identity, hash, records: [{ seq: 1, kind: 'signed', passId: 'pass' }] });
    assert.equal((await w.resume({}, lane)).error.code, 'held_for_review');
  }
});

test("readEffectHistory on a never-signed lane answers the named empty shape and writes nothing", async (t) => {
  const w = await messages(t);
  for (const lane of [w.lane, '["create","purchase"]']) {
    const before = w.indexedDB.committedRecords(lane);
    assert.deepEqual((await w.history(lane)).data, { lane, identity: null, hash: null, records: [] });
    assert.deepEqual(w.indexedDB.committedRecords(lane), before);
  }
  for (const lane of ['bad', '{}', '["msg"]', '["create",""]', '["pay","op",null]']) assert.equal((await w.history(lane)).error.code, 'invalid_params');
  assert.equal(w.signatures.length + w.requests.length, 0);
  await w.sign();
  const { data } = await w.history();
  assert.equal(data.hash, JSON.parse(w.lane)[3]);
  assert.equal(data.identity.operationId, 'purchase');
  assert.equal(data.records.length, 3);
  assert.ok(!JSON.stringify(data).includes('bytes'));
});

test("portal call sites under testnet-tp1: the identity-with-delegation, Agreement-with-anchor, broker-authentication and completion pairs sign nothing and post nothing", { skip: chromeSkipReason() || false }, async (t) => {
  const { page } = await openPortal(t, await testBrowser(t));
  let held = true;
  const posts = [];
  await page.route('**/purchase/example/**', (route) => {
    const path = route.request().url().split('/').at(-1);
    posts.push(path);
    if (path === 'request' && held) return route.fulfill({ status: 409, json: { error: 'native_completion_held' } });
    return route.fulfill({ json: { status: 'agreement_pending', evidence: { protocol: { stage: 'agreement-signing' } },
      signRequest: { message: 'presentation', agreementMessage: 'terms', summary: {}, anchorMessage: 'anchor', bundleMessage: 'completion' } } });
  });
  const invoke = (name) => page.evaluate(async ({ name, network, chainIdentity }) => {
    const t = { domain: { mode: 'public-chain-read', network, chainIdentity }, buyer: { wallet: (await window.wallet.request({ method: 'connect' })).data } };
    try {
      if (name === 'broker') await window.walletSign('broker authentication');
      else if (name === 'planAgreement') await window.planAgreement(t);
      else if (name === 'signAgreement') await window.signAgreement(t);
      else await window.countersign(t);
    } catch (error) { return error.code ?? error.message; }
  }, { name, ...transport() });
  assert.equal(await invoke('countersign'), 'native_completion_held');
  held = false;
  for (const site of ['planAgreement', 'signAgreement', 'broker', 'countersign']) assert.equal(await invoke(site), 'tp1_effect_context_required');
  assert.deepEqual(posts, ['request', 'identity', 'view', 'plan', 'request']);
  assert.equal(await page.evaluate(() => window.primitives), 0);
});

import { createSessionBoundary } from '../../public/portal/embedded-wallet/session-boundary.mjs';
import { createInnerSigner } from '../../public/portal/embedded-wallet/inner-signer.mjs';
import { createFakeIndexedDb } from '../helpers/indexeddb-double.mjs';
import { createFakeClock, createFakeLocks, settle } from '../helpers/wallet-fence-doubles.mjs';

function transactionPass(kind = 'pay') {
  const identity = { operationId: 'purchase', approvalRevision: 'terms', pinVersion: 'original' };
  const lane = JSON.stringify(kind === 'pay' ? [kind, 'purchase', 1] : [kind, 'purchase']);
  const w = { clock: createFakeClock(), locks: createFakeLocks(), indexedDB: createFakeIndexedDb(),
    digest: 'binding', effects: [], reads: 0, stopped: false, approved: true };
  const innerSigner = createInnerSigner({ profile: 'testnet-tp1' });
  const result = { signature: new Uint8Array(64) };
  const demos = { crypto: { sign() { w.effects.push('sign'); return result; } } };
  innerSigner.install(demos);
  w.open = () => createSessionBoundary({ ...w, address: 'wallet', innerSigner, readStopped: () => w.stopped,
    pin: { digest: () => w.digest, refresh: () => w.read?.(++w.reads) }, rpcUrl: () => 'relay', transportRpcUrl: 'relay', liveness: () => true });
  w.boundary = w.open();
  w.rows = () => w.indexedDB.committedRecords(lane);
  w.spec = { identity, lane, approval: () => w.approved || 'approval_consumed',
    async sign(handle) {
      assert.equal(w.boundary.inCallback(), true);
      const tx = { hash: 'digest', content: {} };
      innerSigner.armStep({ handle, kind: 'transaction', tx, signatureText: () => tx.hash, check: () => true });
      const received = await demos.crypto.sign('ed25519', new TextEncoder().encode(tx.hash));
      assert.equal(received, result);
      tx.signature = { type: 'ed25519', data: '0x' + Buffer.from(received.signature).toString('hex') };
      return tx;
    },
    beforeConfirm() { assert.equal(w.boundary.inCallback(), true); },
    confirm() { w.effects.push('confirm'); },
    beforeBroadcast() { assert.equal(w.boundary.inCallback(), true); },
    broadcast() { w.effects.push('broadcast'); },
  };
  w.run = () => w.boundary.transaction(w.spec);
  w.cut = async (match, when) => {
    const cutting = Promise.withResolvers();
    w.indexedDB.cutAt(rows => {
      if (!match(rows)) return false;
      cutting.resolve();
      return true;
    }, when);
    await Promise.race([cutting.promise, w.run()]);
    assert.equal(w.indexedDB.dead, true);
  };
  w.reopen = async () => {
    const saved = w.rows(), effects = [...w.effects];
    w.indexedDB = w.indexedDB.restart();
    w.locks = createFakeLocks();
    const next = w.open();
    assert.equal((await next.history(lane)).records.length, saved.length);
    await assert.rejects(next.resume(w.spec), { code: 'signed_relay_recovery_unavailable' });
    assert.deepEqual(w.rows(), saved);
    assert.deepEqual(w.effects, effects);
  };
  return w;
}

test('a binding change holds the signed CREATE before broadcast', async () => {
  const w = transactionPass('create');
  w.spec.confirm = () => { w.effects.push('confirm'); w.digest = 'other'; };
  await assert.rejects(w.run(), { code: 'tp1_local_binding_changed' });
  assert.deepEqual(w.effects, ['sign', 'confirm']);
  assert.deepEqual(w.rows().map(r => r.kind), ['signed', 'confirm-started', 'confirm-acknowledged', 'signed-held']);
  await w.reopen();
});

test('an older pin leaves a retained transaction readable but never reusable', async () => {
  const w = transactionPass();
  await w.run();
  w.spec.identity.pinVersion = 'replacement';
  assert.equal((await w.open().history(w.spec.lane)).identity.pinVersion, 'original');
  await w.reopen();
});

test('a second purchase waiting ten seconds for the wallet fence times out without signing', async () => {
  const w = transactionPass(), hold = Promise.withResolvers();
  const first = w.open().transaction({ ...w.spec, lane: JSON.stringify(['pay', 'other', 1]),
    identity: { ...w.spec.identity, operationId: 'other' }, async sign() { await hold.promise; throw Error('released'); } });
  const finished = assert.rejects(first, /released/);
  const attempt = w.run();
  for (let turn = 0; w.locks.requests < 2 && turn < 20; turn++) await settle();
  assert.equal(w.locks.requests, 2);
  w.clock.advance(10_000);
  await assert.rejects(attempt, error => error.code === 'tp1_fence_timeout' && /10000 ms/.test(error.cause.message));
  hold.resolve();
  await finished;
  assert.deepEqual(w.effects, []);
});

test('reconnecting while a transaction awaits authority invalidates its generation', async () => {
  const w = transactionPass();
  w.read = n => n === 1 && w.boundary.replaceConnection(() => {});
  await assert.rejects(w.run(), { code: 'tp1_local_binding_changed' });
  assert.deepEqual(w.effects, []);
});

test('stop and approval changes at the final authority read prevent signing or sending', async () => {
  for (const at of [3, 5, 7]) for (const stop of [true, false]) {
    const w = transactionPass();
    w.read = n => { if (n === at) { w.stopped = stop; w.approved = stop; } };
    await assert.rejects(w.run(), { code: stop ? 'writes_stopped' : 'approval_consumed' });
    assert.deepEqual(w.effects, ['sign', 'confirm'].slice(0, (at - 3) / 2));
    assert.equal(w.boundary.inCallback(), false);
  }
});

test('a stopped payment remains held after reload and clearing the stop cannot send it', async () => {
  const w = transactionPass();
  const sign = w.spec.sign;
  w.spec.sign = async handle => { const tx = await sign(handle); w.stopped = true; return tx; };
  await assert.rejects(w.run(), { code: 'writes_stopped' });
  assert.equal(w.rows().at(-1).kind, 'signed-held');
  await w.reopen();
  w.stopped = false;
  await w.reopen();
  await assert.rejects(w.run(), { code: 'eb_lane_not_empty' });
  assert.deepEqual(w.effects, ['sign']);
});

test('a cut or failed commit before signature persistence sends nothing', async () => {
  for (const cut of [true, false]) {
    const w = transactionPass();
    const signed = rows => rows[0]?.kind === 'signed';
    if (cut) {
      await w.cut(signed, 'before');
    } else {
      w.indexedDB.abortAt(signed, Error('write failed'));
      await assert.rejects(w.run(), { code: 'eb_persist_failed' });
    }
    assert.deepEqual(w.indexedDB.restart().committedRecords(w.spec.lane), []);
    assert.deepEqual(w.effects, ['sign']);
  }
});

test('interrupted transaction stages never transmit again on restart', async () => {
  const steps = ['signed', 'confirm-started', 'confirm-acknowledged', 'broadcast-started', 'broadcast-acknowledged'];
  for (const [index, stage] of steps.entries()) for (const when of stage.endsWith('acknowledged') ? ['before', 'after'] : ['after']) {
    const w = transactionPass();
    await w.cut(rows => rows[0]?.kind === stage, when);
    assert.equal(w.rows().at(-1).kind, steps[index - Number(when === 'before')]);
    assert.deepEqual(w.effects, ['sign', 'confirm', 'broadcast'].slice(0, 1 + Math.floor(index / 2)));
    await w.reopen();
  }
});

test('lost confirmation and broadcast answers close their stages without retry', async () => {
  for (const stage of ['confirm', 'broadcast']) {
    const w = transactionPass(), cause = Error('lost');
    w.spec[stage] = () => { w.effects.push(stage); throw cause; };
    const { outcomes } = await w.run();
    assert.equal(outcomes.at(-1).cause, cause);
    assert.equal(w.rows().at(-1).kind, stage + '-unknown');
    assert.deepEqual(w.effects, stage === 'confirm' ? ['sign', 'confirm'] : ['sign', 'confirm', 'broadcast']);
    await w.reopen();
  }
});

import { readFile } from 'node:fs/promises';
import { authority, payment } from '../helpers/portal-tp1.mjs';
import { anchorRequest, memoryAnchorJournal, FIXTURE_IDENTITY, digest } from '../helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { canonicalValue } from '../../public/portal/embedded-wallet/canonical-value.mjs';
import { MAX_SIGNED_BYTES } from '../../public/portal/embedded-wallet/effect-records.mjs';

const assets = new URL('../../public/portal/embedded-wallet/', import.meta.url);
const { Demos, validateMnemonic } = await import(new URL('demos-runtime.mjs', assets));
const source = await readFile(new URL('sdk-provider.mjs', assets), 'utf8');
const held = "throw new EmbeddedWalletError('held_for_review', HELD_MESSAGE);";
const sendGuard = "if (pin && (tx?.content?.type === 'native' || tx?.kind === DEVNET_AGREEMENT_STORAGE_KIND)) " + held;
const resumeGuard = "if (kind !== 'msg') " + held;

async function provider(open, resume) {
  if (!open) return import(new URL('sdk-provider.mjs', assets));
  let body = source;
  for (const guard of resume ? [sendGuard, resumeGuard] : [sendGuard]) {
    assert.equal(body.split(guard).length, 2);
    body = body.replace(guard, '');
  }
  body = body.replaceAll("from './", "from '" + assets.href).replaceAll("from '../", "from '" + new URL('../', assets).href);
  return import('data:text/javascript;base64,' + Buffer.from(body).toString('base64'));
}

async function agreement(buyer, binding) {
  const seller = new Demos();
  await seller.connectWallet(seller.newMnemonic(), { algorithm: 'ed25519' });
  const parties = [buyer, seller].map((wallet, i) => ({
    role: i ? 'seller' : 'buyer', primaryClaim: 'did:demos:agent:' + wallet.getAddress().slice(2),
  }));
  const artifact = { payeeBoundAgreementVersion: '1', derivedFromPattern: 'fixed-price', jobId: '0'.repeat(26), parties,
    terms: { price: { currency: 'DEM', amount: '2.5' }, rail: { railId: 'demos-native:DEM', railVersion: 1 },
      payoutBindings: [{ payeeAddress: seller.getAddress(), phaseIndex: 2, railId: 'demos-native:DEM' }] } };
  const message = 'dacs-payee-bound-agreement:v1:' + digest(canonicalValue(artifact));
  artifact.signatures = await Promise.all([buyer, seller].map(async (wallet, i) => ({
    party: parties[i].primaryClaim, algorithm: 'ed25519',
    value: Buffer.from((await wallet.signMessage(message, { algorithm: 'ed25519', raw: true })).data.replace(/^0x/, ''), 'hex').toString('base64url'),
  })));
  const request = anchorRequest(buyer.getAddress(), binding.network, { artifact, artifactKind: 'Agreement', logicalAddress: 'dacs3:agreement:' + artifact.jobId });
  request.kind = 'devnet-agreement-storage-create';
  request.profile = 'devnet-agreement';
  request.transaction.content.chainIdentity = binding.chainIdentity;
  request.transaction.content.data[1].metadata.networkBinding = binding;
  return request;
}

async function wallet(t, kind, { open = true, resume = false, profile = 'testnet-tp1' } = {}) {
  const tp = profile === 'testnet-tp1', simulated = profile === 'simulated-loopback';
  const module = await provider(tp && open, resume);
  const pin = transport(location.origin), network = tp ? pin.network : 'devnet-test';
  const binding = { source: 'devnet-agreement-transport/v1', bindingVersion: 'dacs-demos-network-binding/v1',
    network, chainIdentity: tp ? pin.chainIdentity : FIXTURE_IDENTITY, pinVersion: pin.pinVersion,
    endpoint: 'https://node.invalid/', bindingId: 'b'.repeat(64), transportAuthority: 'TEST-authority' };
  const transactionTransport = tp ? pin : simulated ? { profile, network, rpcUrl: location.origin + '/portal/api/wallet-rpc' }
    : module.createDevnetAgreementWalletTransport({ profile, network, rpcUrl: pin.rpcUrl, bindingUrl: pin.bindingUrl, transportBinding: binding });
  const buyer = new Demos(), mnemonic = buyer.newMnemonic();
  await buyer.connectWallet(mnemonic, { algorithm: 'ed25519' });
  const address = buyer.getAddress(), create = kind === 'create';
  const request = simulated ? anchorRequest(address, network) : create ? await agreement(buyer, binding) : payment(address);
  const lane = JSON.stringify(create ? [kind, 'purchase'] : [kind, 'purchase', 1]);
  const journal = memoryAnchorJournal(), nonceLane = JSON.stringify([network, binding.chainIdentity, address]);
  const w = { binding, request, journal, lane, nonceLane, events: [], prompts: [], inputs: [], confirms: [], reads: 0, heights: 0, height: 41,
    indexedDB: createFakeIndexedDb(), fee: { networkFee: 2, rpcFee: 3 },
    network: { chainId: 7, simulated, chainIdentity: binding.chainIdentity, forks: { osDenomination: { activated: true, activationHeight: 0 }, signatureDomain: { activated: false } } } };
  w.rows = () => w.indexedDB.committedRecords(lane);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === '/portal/api/stop-state') return Response.json({ stopped: Boolean(w.stopped) });
    if (String(url) === pin.authorityUrl) {
      w.reads++;
      w.onRead?.(w.reads);
      return Response.json(authority(w.changed ? { network: 'changed' } : w.genesis ? { chainIdentity: w.genesis } : {}));
    }
    assert.equal(String(url), pin.bindingUrl);
    const { phase } = JSON.parse(init.body);
    w.events.push(phase);
    return Response.json(w.phase?.(phase) ?? { binding, leaseId: 'lease' });
  });
  w.restore = () => fetch.mock.restore();
  class Recorded extends Demos {
    async connectWallet(...args) {
      await super.connectWallet(...args);
      w.demos = this;
      const primitive = this.crypto.sign.bind(this.crypto);
      this.crypto.sign = (...args) => { w.inputs.push(Buffer.from(args[1]).toString()); return primitive(...args); };
    }
    async signMessage(message, options) {
      assert.equal(options.raw, true);
      return { type: 'ed25519', data: '00'.repeat(64) };
    }
    async connect(url) { this.rpc_url = url; }
    async nodeCall(name) {
      if (name === 'getAddressNonce') return w.nonce ?? 0;
      if (name === 'getNetworkParameters') return w.fee;
      if (name === 'getLastBlockNumber') {
        // The SDK reads the height while it signs, never between a confirmation and its broadcast.
        assert.ok(w.events.lastIndexOf('sign') > w.events.lastIndexOf('confirm'));
        w.heights++;
        return w.height;
      }
      assert.equal(name, 'getNetworkInfo');
      w.events.push('network');
      return structuredClone(w.network);
    }
    async getNetworkInfo() { return w.answer ? w.answer() : this.nodeCall('getNetworkInfo'); }
    async sign(tx, options) {
      w.events.push('sign');
      w.tx = tx;
      const signed = await super.sign(tx, options);
      w.signed = structuredClone(signed);
      w.afterSign?.(signed);
      return signed;
    }
    async confirm(tx) {
      w.events.push('confirm');
      w.confirms.push({ tx: JSON.stringify(tx), rows: w.rows() });
      const data = { valid: true, transaction: structuredClone(tx) };
      w.confirm?.(data.transaction, data);
      return { result: 200, response: { data } };
    }
    async broadcast(validity) {
      w.events.push('send');
      w.sent = validity.response.data.transaction;
      return w.lost ? null : { result: w.nodeAnswer ?? 200 };
    }
  }
  w.reload = async () => {
    w.session?.lock();
    w.indexedDB = w.indexedDB.restart();
    w.locks = open ? createFakeLocks() : undefined;
    w.session = module.createSdkWalletSession({ DemosCtor: Recorded, validateMnemonic, transactionTransport,
      approve(prompt) { w.prompts.push(prompt); w.onConsent?.(); return true; }, anchorJournal: w.journal,
      indexedDB: w.indexedDB, locks: w.locks, clock: createFakeClock() });
    await w.session.importMnemonic(mnemonic);
    const sign = w.demos.crypto.sign.bind(w.demos.crypto);
    w.demos.crypto.sign = (...args) => { w.atInner?.(w.tx); return sign(...args); };
  };
  await w.reload();
  const effect = { operationId: 'purchase', approval: () => false };
  w.send = (options = effect) => w.session.request({ method: 'sendTransaction', params: [request], effect: options });
  w.resume = () => w.session.request({ method: 'resumeEffect', params: [{ lane }], effect: { ...effect, approval: () => true } });
  return w;
}

test('the shipped wallet holds transactions and their resumes before consent', async (t) => {
  assert.doesNotMatch(source, /allowTp1Transactions|armNestedRuntime/);
  for (const kind of ['pay', 'create']) {
    const w = await wallet(t, kind, { open: false });
    for (const result of [await w.send(), await w.resume()]) {
      assert.equal(result.error.code, 'held_for_review');
      assert.match(result.error.message, /The external security review is on hold\./);
    }
    assert.deepEqual([w.events, w.inputs, w.prompts, w.rows()], [[], [], [], []]);
    w.restore();
  }
});

function checkStages(w, result) {
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.equal(result.data.hash, w.signed.hash);
  assert.deepEqual(w.events.filter(e => e !== 'network'), ['bind', 'signature', 'sign', 'confirm', 'broadcast', 'send', 'release']);
  assert.deepEqual(w.rows().map(r => r.kind), ['signed', 'confirm-started', 'confirm-acknowledged', 'broadcast-started', 'broadcast-acknowledged']);
  const { rows, tx } = w.confirms[0];
  assert.deepEqual(rows.map(r => r.kind), ['signed', 'confirm-started']);
  assert.match(rows[0].approvalRevision, /^[a-f0-9]{64}$/);
  assert.equal(Buffer.from(rows[0].bytes).toString(), tx);
  assert.equal(tx, JSON.stringify(w.signed));
  assert.deepEqual(w.sent, w.signed);
}

test('TP-1 native provider wiring signs, retains and holds a native transaction', async (t) => {
  const w = await wallet(t, 'pay');
  assert.equal((await w.send({})).error.code, 'tp1_effect_context_required');
  checkStages(w, await w.send());
  assert.equal(w.prompts[0].content.to, w.request.content.to);
  assert.equal(w.prompts[0].content.debit.totalDem, '8.5');
  assert.equal((await w.send()).error.code, 'eb_lane_not_empty');
  assert.equal(w.inputs.length, 1);
});

test('TP-1 Agreement CREATE provider wiring commits the signed record before confirm', async (t) => {
  const w = await wallet(t, 'create');
  const { get, put, withWalletLock } = w.journal;
  const { request } = w.locks;
  const order = [];
  let fenced = false, journalLocked = false;
  w.onConsent = () => order.push('consent');
  w.locks.request = (name, options, work) => request(name, options, async lock => {
    if (name !== 'dacs-wallet-effects:' + w.demos.getAddress()) return work(lock);
    fenced = true;
    order.push('fence');
    try { return await work(lock); } finally { fenced = false; }
  });
  w.journal.withWalletLock = (key, work) => withWalletLock(key, async () => {
    assert.equal(key, w.nonceLane);
    journalLocked = true;
    try { return await work(); } finally { journalLocked = false; }
  });
  function access(key, action) {
    assert.equal(key, w.nonceLane);
    assert.ok(fenced && journalLocked, action);
    order.push(action);
  }
  w.journal.get = key => {
    const row = get(key);
    access(key, 'read ' + (row?.stage ?? 'empty'));
    w.events.push(row?.stage ?? 'empty');
    return row;
  };
  w.journal.put = (key, row) => {
    access(key, 'write ' + row.stage);
    return put(key, row);
  };
  const result = await w.send();
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(order, ['fence', 'consent', 'fence', 'read empty', 'write broadcast-started', 'read broadcast-started', 'write broadcast-accepted']);
  assert.ok(w.events.includes('empty') && w.events.indexOf('empty') < w.events.indexOf('sign'));
  assert.deepEqual(w.events.slice(-3), ['broadcast-started', 'send', 'release']);
  w.events = w.events.filter(e => !['broadcast-started', 'empty'].includes(e));
  checkStages(w, result);
  assert.equal(get(w.nonceLane).stage, 'broadcast-accepted');
  assert.equal(w.prompts[0].content.chainIdentity, w.binding.chainIdentity);
  assert.equal(w.prompts[0].content.debit.totalDem, '7');
  assert.equal(w.prompts[0].content.exactCreate, JSON.stringify(w.signed.content.data[1]));
  assert.ok(w.events.lastIndexOf('network') < w.events.indexOf('confirm'));
});

test('transaction consent shows the review hold and only checked payment and binding fields', async (t) => {
  for (const kind of ['create', 'pay']) {
    const w = await wallet(t, kind);
    const result = await w.send({ operationId: 'purchase', purpose: 'untrusted text', approval: () => false });
    assert.equal(result.success, true, JSON.stringify(result.error));
    assert.match(w.prompts[0].purpose, /The external security review is on hold\./);
    assert.doesNotMatch(JSON.stringify(w.prompts), /untrusted text/);
    assert.equal(w.prompts[0].content.networkBinding.chainIdentity, w.binding.chainIdentity);
    w.restore();
  }
});

test('a retained TP-1 signed lane resumes as readback only', async (t) => {
  for (const kind of ['pay', 'create']) {
    const w = await wallet(t, kind, { resume: true });
    w.lost = true;
    const result = await w.send();
    assert.equal(result.error.code, 'outcome_unknown');
    assert.deepEqual(result.data, { hash: w.signed.hash, nonce: 1 });
    const records = w.rows(), effects = [...w.events];
    for (const reload of [false, true]) {
      if (reload) await w.reload();
      assert.equal((await w.resume()).error.code, 'signed_relay_recovery_unavailable');
      assert.deepEqual(w.rows(), records);
      assert.deepEqual(w.events, effects);
      assert.equal(w.inputs.length, 1);
      assert.equal(w.prompts.length, 1);
    }
    w.restore();
  }
});

test('the existing non-TP-1 CREATE paths make their final `getNetworkInfo` read before `confirmTx`, and perform no node read between confirmation and broadcast', async (t) => {
  for (const profile of ['simulated-loopback', 'devnet-agreement']) {
    const w = await wallet(t, 'create', { profile });
    const previous = { hash: 'retained', nonce: 1, stage: 'broadcast-started' };
    w.journal.put(w.nonceLane, previous);
    const refused = await w.send();
    assert.equal(refused.error.code, 'outcome_unknown');
    assert.deepEqual(refused.data, { hash: previous.hash, nonce: 1 });
    assert.ok(!w.events.includes('sign'));
    w.journal.put(w.nonceLane, { ...previous, stage: 'broadcast-accepted' });
    const result = await w.send();
    assert.equal(result.success, true, JSON.stringify(result.error));
    assert.ok(w.events.lastIndexOf('network') > w.events.indexOf('sign'));
    assert.ok(w.events.lastIndexOf('network') < w.events.indexOf('confirm'));
    assert.ok(w.events.indexOf('confirm') < w.events.indexOf('send'));
    w.restore();
  }
});

test('a different CREATE network or fork withholds confirmation and changed confirmation evidence prevents broadcast', async (t) => {
  for (const field of ['simulated', 'chainId', 'chainIdentity', 'osDenomination', 'signatureDomain', 'signature']) {
    const w = await wallet(t, 'create');
    if (field === 'signature') w.confirm = tx => { tx.signature.data = ''; };
    else w.afterSign = () => {
      if (field in w.network.forks) w.network.forks[field].activated = !w.network.forks[field].activated;
      else w.network[field] = 'changed';
    };
    const invoked = field === 'signature';
    assert.equal((await w.send()).error.code, invoked ? 'confirm_rejected' : 'payload_mismatch');
    assert.equal(w.rows().at(-1).kind, invoked ? 'confirm-unknown' : 'confirm-withheld');
    assert.equal(w.confirms.length, Number(invoked));
    assert.equal(w.sent, undefined);
    w.restore();
  }
});

test('an uncertain journal write withholds CREATE and prevents another signature', async (t) => {
  const w = await wallet(t, 'create'), put = w.journal.put;
  w.journal.put = (key, value) => put(key, { ...value, extra: true });
  assert.equal((await w.send()).error.code, 'journal_error');
  assert.equal(w.rows().at(-1).kind, 'broadcast-withheld');
  assert.equal(w.sent, undefined);
  await w.reload();
  const refused = await w.send({ operationId: 'other' });
  assert.equal(refused.error.code, 'outcome_unknown');
  assert.deepEqual(refused.data, { hash: w.signed.hash, nonce: 1 });
  assert.equal(w.events.filter(e => e === 'sign').length, 1);
});

test('a failed acceptance write keeps the issued nonce after reload', async (t) => {
  const w = await wallet(t, 'create'), put = w.journal.put;
  w.journal.put = (key, value) => {
    if (value.stage === 'broadcast-accepted') throw Error('unavailable');
    put(key, value);
  };
  assert.equal((await w.send()).error.code, 'outcome_unknown');
  assert.equal(w.journal.get(w.nonceLane).stage, 'broadcast-started');
  await w.reload();
  assert.equal((await w.send({ operationId: 'other' })).error.code, 'outcome_unknown');
  assert.equal(w.events.filter(e => e === 'send').length, 1);
});

test('a lost lease release cannot replace the payment result or cause a retry', async (t) => {
  const w = await wallet(t, 'pay', { resume: true });
  w.phase = phase => { if (phase === 'release') throw Error('lost'); };
  checkStages(w, await w.send());
  await w.reload();
  assert.equal((await w.resume()).error.code, 'signed_relay_recovery_unavailable');
  assert.equal(w.confirms.length, 1);
});

const savesOutcome = rows => /^broadcast-(acknowledged|unknown)$/.test(rows[0]?.kind);
// The answer names the transaction that was signed and sent, and nothing is signed, sent or asked twice.
function checkSentOnce(w, result, code, message) {
  assert.equal(result.success, false);
  assert.deepEqual(result.data, { hash: w.signed.hash, nonce: 1 });
  assert.equal(result.error.code, code);
  assert.match(result.error.message, message);
  assert.deepEqual([w.inputs.length, w.prompts.length, w.events.filter(e => e === 'send').length], [1, 1, 1]);
}

for (const kind of ['pay', 'create']) {
  for (const [answer, code, message] of [['accepted', 'outcome_unknown', /may or may not have reached the node/],
    ['lost', 'outcome_unknown', /may or may not have reached the node/], ['refused', 'outcome_unknown', /may or may not have reached the node/]]) {
    test(`${kind}: a failed save after the broadcast was ${answer} answers ${code} with the hash and nonce`, async (t) => {
      const w = await wallet(t, kind);
      w.lost = answer === 'lost';
      if (answer === 'refused') w.nodeAnswer = 400;
      w.indexedDB.abortAt(savesOutcome, Error('the disk is full'));
      checkSentOnce(w, await w.send(), code, message);
      assert.equal(w.rows().at(-1).kind, 'broadcast-started');
      assert.equal(w.journal.get(w.nonceLane)?.stage, kind === 'pay' ? undefined : answer === 'accepted' ? 'broadcast-accepted' : 'broadcast-started');
    });
  }

  test(`${kind}: a failed save before the broadcast keeps the refusal and sends nothing`, async (t) => {
    for (const stage of ['signed', 'confirm-started', 'confirm-acknowledged', 'broadcast-started']) {
      const w = await wallet(t, kind);
      w.indexedDB.abortAt(rows => rows[0]?.kind === stage, Error('the disk is full'));
      assert.deepEqual(await w.send(), { success: false, data: null, error: { code: 'eb_persist_failed', message: 'The wallet refused this request.' } }, stage);
      assert.equal(w.sent, undefined);
      w.restore();
    }
  });

  test(`${kind}: a wallet closed between send and save reports the saved transaction and never asks, signs or sends again`, async (t) => {
    const w = await wallet(t, kind), closed = Promise.withResolvers();
    w.indexedDB.cutAt(rows => savesOutcome(rows) && (closed.resolve(), true), 'before');
    await Promise.race([closed.promise, w.send()]);
    // A new process holds none of the old one's journal locks.
    w.journal = memoryAnchorJournal(w.journal.snapshot());
    const records = w.rows(), journal = w.journal.snapshot();
    assert.equal(records.at(-1).kind, 'broadcast-started');
    // Once the sent transaction is included, the node reports the next nonce.
    for (const nonce of [0, 1]) {
      await w.reload();
      w.nonce = nonce;
      checkSentOnce(w, await w.send(), 'outcome_unknown', /may or may not have reached the node/);
      assert.deepEqual([w.rows(), w.journal.snapshot()], [records, journal]);
    }
  });
}

test('a journal lock lost after the CREATE was sent answers an unknown outcome', async (t) => {
  const w = await wallet(t, 'create'), { withWalletLock } = w.journal;
  w.journal.withWalletLock = async (...args) => { await withWalletLock(...args); throw Error('lock lost'); };
  checkSentOnce(w, await w.send(), 'outcome_unknown', /may or may not have reached the node/);
});

test('a node refusal after the send is an unknown outcome, also after a reload', async (t) => {
  for (const kind of ['pay', 'create']) for (const status of [400, 408, 429, 499]) {
    const w = await wallet(t, kind);
    w.nodeAnswer = status;
    checkSentOnce(w, await w.send(), 'outcome_unknown', /may or may not have reached the node/);
    assert.equal(w.rows().at(-1).kind, 'broadcast-unknown');
    await w.reload();
    checkSentOnce(w, await w.send(), 'outcome_unknown', /may or may not have reached the node/);
    w.restore();
  }
});

test('the wallet refuses a changed binding, stale nonce or changed fee before asking the SDK to sign', async (t) => {
  for (const kind of ['create', 'pay']) for (const change of ['binding', 'nonce', 'fee']) {
    const w = await wallet(t, kind);
    w.onConsent = () => {
      if (change === 'nonce') w.nonce = 1;
      if (change === 'fee') w.fee.rpcFee++;
      if (change === 'binding') w.phase = () => ({ binding: { ...w.binding, endpoint: 'https://other.invalid/' } });
    };
    assert.equal((await w.send()).success, false);
    assert.equal(w.prompts.length, 1);
    assert.equal(w.events.includes('sign'), false);
    assert.deepEqual(w.rows(), []);
    w.restore();
  }
});

test('the CREATE plan accepts only the pinned Agreement and caps the complete write debit', async (t) => {
  for (const change of ['kind', 'extra', 'identity', 'binding', 'over', 'limit']) {
    const w = await wallet(t, 'create');
    const c = w.request.transaction.content;
    if (change === 'kind') w.request.artifactKind = 'Deliverable';
    if (change === 'extra') w.request.extra = true;
    if (change === 'identity') c.chainIdentity = 'other';
    if (change === 'binding') c.data[1].metadata.networkBinding = { ...w.binding, bindingId: 'a'.repeat(64) };
    w.fee.networkFee = change === 'over' ? 46 : 45;
    const result = await w.send();
    assert.equal(result.success, change === 'limit', change);
    assert.equal(w.inputs.length, Number(change === 'limit'));
    w.restore();
  }
});

test('the runtime repeats wallet checks after each transaction preparation await', async (t) => {
  for (const kind of ['pay', 'create']) for (const point of ['identity', 'edits', 'parameters', 'fork']) {
    const w = await wallet(t, kind);
    const demos = w.demos;
    let reached = false;
    const target = point === 'identity' ? demos.crypto : demos;
    const method = { identity: 'getIdentity', edits: '_getNetworkParametersCached', parameters: '_isPostForkCached', fork: '_isSignatureDomainActiveCached' }[point];
    const original = target[method].bind(target);
    target[method] = async (...args) => {
      const result = await original(...args);
      if (w.tx) {
        reached = true;
        if (point === 'edits') assert.ok(w.tx.content.gcr_edits);
        if (point === 'parameters') demos.rpc_url = 'foreign';
        else if (point === 'identity') w.session.lock();
        else w.stopped = true;
      }
      return result;
    };
    const result = await w.send();
    assert.equal(reached, true, point);
    assert.equal(result.success, false);
    assert.deepEqual(w.inputs, []);
    w.restore();
  }
});

test('final stop or authority changes block each transaction signer and transmitter', async (t) => {
  for (const kind of ['pay', 'create']) for (const stage of ['sign', 'confirm', 'broadcast']) for (const stop of [true, false]) {
    const w = await wallet(t, kind);
    w.onRead = () => {
      if (stage === 'sign' ? w.tx : w.rows().at(-1)?.kind === stage + '-started') {
        w.stopped = stop;
        w.changed = !stop;
      }
    };
    const result = await w.send();
    assert.equal(result.error.code, stop ? 'writes_stopped' : 'tp1_identity_unapproved');
    assert.equal(w.inputs.length, Number(stage !== 'sign'));
    assert.equal(w.confirms.length, Number(stage === 'broadcast'));
    assert.equal(w.sent, undefined);
    w.restore();
  }
});

test('changed consent fields, edits and fees stop both transactions before the primitive', async (t) => {
  for (const kind of ['pay', 'create']) for (const change of ['amount', 'recipient', 'fee', 'edits', 'nonce', 'owner', 'operation']) {
    const w = await wallet(t, kind);
    w.atInner = ({ content: c }) => {
      if (change === 'amount') c.amount = '1';
      if (change === 'recipient') c.to = w.demos.getAddress();
      if (change === 'fee') c.transaction_fee.rpc_fee = '99999999999';
      if (change === 'edits') c.gcr_edits = [];
      if (change === 'nonce') c.nonce++;
      if (change === 'owner') c.from = 'other';
      if (change === 'operation') c.data[1].extra = true;
    };
    assert.equal((await w.send()).success, false, change);
    assert.equal(w.prompts.length, 1);
    assert.ok(w.events.includes('sign'));
    assert.deepEqual(w.inputs, [], change);
    w.restore();
  }
});

test('only an explicit node fork answer can authorize the runtime transaction bytes', async (t) => {
  for (const variant of ['active', 'inactive', 'unsafe', 'missing', 'absent', 'malformed', 'failed', 'unread', 'scalar']) {
    const w = await wallet(t, 'pay');
    const answer = structuredClone(w.network);
    if (variant === 'active' || variant === 'unsafe') answer.forks.signatureDomain.activated = true;
    if (variant === 'unsafe') answer.chainId = Number.MAX_SAFE_INTEGER + 1;
    if (variant === 'missing') delete answer.forks;
    if (variant === 'absent') delete answer.forks.signatureDomain;
    if (variant === 'malformed') answer.forks.signatureDomain.activated = 1;
    if (variant === 'unread') {
      w.demos._isPostForkCached = async () => true;
      w.demos._chainIdCached = async () => 7;
      w.demos._isSignatureDomainActiveCached = async () => false;
    }
    let reads = 0;
    w.answer = async () => {
      reads++;
      await settle();
      if (variant === 'failed') throw Error('unreadable');
      return variant === 'scalar' ? 1 : answer;
    };
    const result = await w.send();
    const allowed = ['active', 'inactive'].includes(variant);
    assert.equal(result.success, allowed, variant);
    assert.equal(reads, Number(variant !== 'unread'));
    if (allowed) {
      checkStages(w, result);
      assert.deepEqual(w.inputs, [(variant === 'active' ? 'demos-tx:v1:7:' : '') + w.signed.hash]);
    } else assert.deepEqual(w.inputs, []);
    w.restore();
  }
});

test('a node that does not answer the block height gets no signature', async (t) => {
  for (const kind of ['pay', 'create']) for (const height of [undefined, null, -1, 1.5, '41', Number.MAX_SAFE_INTEGER + 1, { result: 500 }]) {
    const w = await wallet(t, kind);
    w.height = height;
    const result = await w.send();
    assert.equal(result.error?.code, 'sdk_error', kind + ' ' + JSON.stringify(height));
    assert.ok(w.events.includes('sign'));
    assert.equal(w.heights, 1);
    assert.deepEqual([w.inputs, w.rows(), w.confirms, w.sent], [[], [], [], undefined]);
    w.height = 41;
    assert.equal((await w.send()).success, true, 'the same request is signed once the node answers');
    assert.equal(w.signed.content.reference_block, 41);
    w.restore();
  }
});

test('the unit of the signed amounts is bound to the signed block height', async (t) => {
  const missing = Symbol('missing');
  for (const kind of ['pay', 'create']) {
    for (const activation of [missing, undefined, null, -1, 1.5, '0', Number.MAX_SAFE_INTEGER + 1, {}, 42]) {
      const w = await wallet(t, kind), fork = w.network.forks.osDenomination;
      if (activation === missing) delete fork.activationHeight; else fork.activationHeight = activation;
      const result = await w.send();
      assert.equal(result.error?.code, 'eb_inner_content_mismatch', kind + ' ' + String(activation));
      assert.equal(w.tx.content.reference_block, 41);
      assert.deepEqual([w.inputs, w.rows(), w.confirms, w.sent], [[], [], [], undefined]);
      w.restore();
    }
    for (const [height, activation] of [[0, 0], [41, 0], [41, 40], [41, 41]]) {
      const w = await wallet(t, kind);
      w.height = height;
      w.network.forks.osDenomination.activationHeight = activation;
      checkStages(w, await w.send());
      assert.equal(w.signed.content.reference_block, height);
      w.restore();
    }
  }
});

test('another genesis with the same chain number and a valid activation height gets no signature', async (t) => {
  for (const kind of ['pay', 'create']) {
    const w = await wallet(t, kind);
    w.genesis = 'e'.repeat(64);
    assert.equal((await w.send()).error?.code, 'tp1_identity_unapproved');
    assert.deepEqual([w.network.chainId, w.inputs, w.rows(), w.confirms, w.sent], [7, [], [], [], undefined]);
    w.restore();
  }
});

test('a chain already seen active cannot return to bare hash signing', async (t) => {
  const w = await wallet(t, 'pay');
  w.network.forks.signatureDomain.activated = true;
  checkStages(w, await w.send());
  w.inputs.length = w.events.length = 0;
  w.network.forks.signatureDomain.activated = false;
  assert.equal((await w.send({ operationId: 'other' })).error.code, 'eb_inner_bytes_mismatch');
  assert.ok(w.events.includes('sign'));
  assert.deepEqual(w.inputs, []);
});

test('the signed artifact byte limit is checked before invoking the primitive', async (t) => {
  for (const kind of ['pay', 'create']) for (const offset of [-1, 0, 1]) {
    const w = await wallet(t, kind);
    w.atInner = tx => {
      const expected = { ...tx, signature: { type: 'ed25519', data: '0x' + '0'.repeat(128) }, padding: '' };
      tx.padding = 'a'.repeat(MAX_SIGNED_BYTES + offset - Buffer.byteLength(JSON.stringify(expected)));
    };
    await w.send();
    assert.equal(w.inputs.length, Number(offset <= 0));
    if (offset <= 0) assert.equal(w.rows()[0].bytes.length, MAX_SIGNED_BYTES + offset);
    else assert.deepEqual(w.rows(), []);
    assert.deepEqual(w.confirms, []);
    w.restore();
  }
});

test('a CREATE without a journal or with a pending nonce does not reach signing', async (t) => {
  const w = await wallet(t, 'create');
  w.phase = () => ({ binding: w.binding, pending: true });
  assert.equal((await w.send()).error.code, 'outcome_unknown');
  w.journal = null;
  await w.reload();
  assert.equal((await w.send()).error.code, 'not_configured');
  assert.deepEqual(w.inputs, []);
  assert.deepEqual(w.rows(), []);
});

test('the consent revision binds signed network fields and excludes a refreshed source endpoint', async (t) => {
  const w = await wallet(t, 'pay');
  w.atInner = tx => { tx.content.chainIdentity = 'other'; };
  assert.equal((await w.send()).error.code, 'eb_inner_content_mismatch');
  assert.deepEqual(w.inputs, []);
  w.atInner = null;
  w.events.length = 0;
  checkStages(w, await w.send());
  const revision = w.rows()[0].approvalRevision;
  w.binding.endpoint = 'https://other.invalid/';
  assert.equal((await w.send({ operationId: 'other' })).success, true);
  const next = w.indexedDB.committedRecords(JSON.stringify(['pay', 'other', 1]));
  assert.equal(next[0].approvalRevision, revision);
});

test('two tabs serialize CREATE journal work and refuse stale or foreign sign handles', { skip: chromeSkipReason(), timeout: 30000 }, async t => {
  const context = await (await testBrowser(t)).newContext();
  const { EMBEDDED_WALLET_DIR } = await import('../helpers/embedded-wallet-fixtures.mjs');
  await context.route('http://127.0.0.1/**', route => {
    const path = new URL(route.request().url()).pathname;
    return path === '/' ? route.fulfill({ contentType: 'text/html', body: '<title>Journal</title>' })
      : route.fulfill({ path: EMBEDDED_WALLET_DIR + path, contentType: 'text/javascript' });
  });
  async function tab() {
    const page = await context.newPage();
    await page.goto('http://127.0.0.1/');
    await page.evaluate(async ({ network, chainIdentity }) => {
      const { createSessionBoundary } = await import('/session-boundary.mjs');
      const { createWalletFence } = await import('/wallet-fence.mjs');
      const { ebSign } = await import('/effect-boundary.mjs');
      const address = '0x' + 'a'.repeat(64);
      const nonceLane = JSON.stringify([network, chainIdentity, address]);
      const events = window.events = [];
      const queued = window.queued = Promise.withResolvers();
      const release = window.release = Promise.withResolvers();
      const entered = window.entered = Promise.withResolvers();
      window.start = operationId => {
        const first = operationId === 'first';
        const boundary = createSessionBoundary({
          address: operationId === 'foreign' ? '0x' + 'b'.repeat(64) : address,
          locks: { request(...args) { const result = navigator.locks.request(...args); queued.resolve(); return result; } },
          readStopped: () => false, liveness: () => true, innerSigner: { disarm() {} },
          rpcUrl: () => 'relay', transportRpcUrl: 'relay', pin: { digest: () => 'binding', refresh() {} },
        });
        let journal, handle;
        async function refused(candidate) {
          try { await journal(nonceLane, () => events.push('unexpected work'), candidate); }
          catch (error) { return error.code; }
          return 'accepted';
        }
        return boundary.transaction({
          lane: JSON.stringify(['create', operationId]), identity: { operationId, approvalRevision: 'terms', pinVersion: 'pin' },
          approval: () => true,
          async sign(step, lock) {
            events.push(operationId + ' sign');
            handle = step;
            journal = lock;
            const tx = { hash: operationId };
            if (operationId === 'foreign') {
              window.foreign.resolve(handle);
              await release.promise;
            } else {
              await journal(nonceLane, async (...args) => {
                events.push([operationId, 'journal', args.length]);
                if (first) {
                  events.push(await refused(await window.foreign.promise));
                  const other = createWalletFence({ walletId: 'other', locks: navigator.locks });
                  events.push(await other.run(operationId, refused));
                  entered.resolve();
                  await release.promise;
                }
              }, handle);
            }
            await ebSign(() => new TextEncoder().encode(JSON.stringify(tx)), handle)();
            return tx;
          },
          beforeConfirm() {}, async confirm() { if (first) events.push(await refused(handle)); },
          beforeBroadcast() {}, broadcast() { events.push(operationId + ' complete'); },
        });
      };
    }, transport());
    return page;
  }
  const first = await tab(), second = await tab();
  await first.evaluate(async () => {
    window.foreign = Promise.withResolvers();
    window.finished = Promise.all([window.start('first'), window.start('foreign')]);
    await Promise.race([window.entered.promise, window.finished]);
  });
  assert.deepEqual(await second.evaluate(async () => {
    window.finished = window.start('second');
    await window.queued.promise;
    return [window.events, (await navigator.locks.query()).pending.length];
  }), [[], 1]);
  const finish = page => page.evaluate(async () => {
    window.release.resolve();
    await window.finished;
    return window.events;
  });
  const denied = 'tp1_fence_not_owned';
  assert.deepEqual((await finish(first)).filter(event => !String(event).startsWith('foreign')),
    ['first sign', ['first', 'journal', 0], denied, denied, denied, 'first complete']);
  assert.deepEqual(await finish(second), ['second sign', ['second', 'journal', 0], 'second complete']);
});

test('a failed journal callback releases the wallet without signing and a fresh hold can run', async () => {
  const w = transactionPass('create');
  const nonceLane = JSON.stringify(['testnet', 'chain', 'wallet']);
  let lock, stale;
  await assert.rejects(w.boundary.transaction({ ...w.spec, sign(handle, journalLock) {
    stale = handle;
    lock = journalLock;
    return journalLock(nonceLane, () => { throw Error('journal closed'); }, handle);
  } }), /journal closed/);
  assert.deepEqual(w.effects, []);
  assert.deepEqual(w.rows(), []);
  await assert.rejects(async () => lock(nonceLane, () => assert.fail('closed step ran'), stale), { code: 'tp1_fence_not_owned' });
  const requests = w.locks.requests;
  assert.equal(await lock(nonceLane, (...args) => args.length), 0);
  assert.equal(w.locks.requests, requests + 1);
});

for (const kind of ['pay', 'create']) {
  test(kind + ' refuses an approvalRevision computed from the post-sign projection before the inner signer runs', async (t) => {
    const w = await wallet(t, kind);
    const { network, chainIdentity, pinVersion } = w.binding;
    const { contentHash, envelopeHash } = w.request;
    function revision(content) {
      const amountOs = kind === 'pay' ? content.amount : '1000000000';
      const operation = structuredClone(content.data[1]);
      if (kind === 'create') delete operation.metadata.networkBinding;
      const terms = kind === 'create' ? { kind: w.request.kind, operation, contentHash, envelopeHash }
        : { kind: 'native', amountOs, to: content.to };
      return digest(canonicalValue({ ...terms, owner: content.from, nonce: content.nonce, network, pinVersion,
        chainIdentity: content.chainIdentity ?? chainIdentity,
        debit: { amountOs, gasOs: '1000000000', networkFeeOs: '2000000000', rpcFeeOs: '3000000000',
          additionalFeeOs: '0', totalOs: String(BigInt(amountOs) + 6000000000n) } }));
    }
    const plan = (w.request.transaction ?? w.request).content;
    const approved = revision(plan);
    const postSign = revision({ ...plan, chainIdentity: 'different' });
    assert.notEqual(approved, postSign);
    let observed;
    w.atInner = tx => {
      tx.content.chainIdentity = 'different';
      observed = revision(tx.content);
    };
    const result = await w.send({ operationId: 'purchase', approvalRevision: postSign });
    assert.equal(observed, postSign);
    assert.equal(result.error.code, 'eb_inner_content_mismatch');
    assert.deepEqual(w.inputs, []);
    assert.deepEqual(w.rows(), []);
    assert.deepEqual(w.confirms, []);
    assert.equal(w.sent, undefined);
    w.atInner = null;
    w.events.length = 0;
    checkStages(w, await w.send());
    assert.equal(w.rows()[0].approvalRevision, approved);
  });

  test(kind + ' refuses retained valid bare-hash signatures when the node fork fields are missing or malformed', async (t) => {
    const variants = {
      missingForks: answer => { delete answer.forks; },
      malformedForks: answer => { answer.forks = []; },
      missingDomain: answer => { delete answer.forks.signatureDomain; },
      malformedDomain: answer => { answer.forks.signatureDomain = null; },
      missingActivation: answer => { delete answer.forks.signatureDomain.activated; },
      malformedActivation: answer => { answer.forks.signatureDomain.activated = 0; },
    };
    for (const [change, invalidate] of Object.entries(variants)) {
      const w = await wallet(t, kind);
      const answer = structuredClone(w.network);
      w.answer = () => answer;
      let reads;
      w.afterSign = () => {
        reads = w.events.filter(event => event === 'network').length;
        invalidate(answer);
      };
      const result = await w.send();
      assert.equal(result.error?.code, 'payload_mismatch', change);
      assert.deepEqual(w.inputs, [w.signed.hash]);
      const rows = w.rows();
      assert.deepEqual(rows.map(row => row.kind), ['signed', 'confirm-started', 'confirm-withheld']);
      const saved = JSON.parse(Buffer.from(rows[0].bytes).toString());
      assert.deepEqual(saved, w.signed);
      assert.equal(digest(JSON.stringify(saved.content)), saved.hash);
      const key = await crypto.subtle.importKey('raw', Buffer.from(w.demos.getAddress().slice(2), 'hex'), 'Ed25519', false, ['verify']);
      assert.ok(await crypto.subtle.verify('Ed25519', key, Buffer.from(saved.signature.data.slice(2), 'hex'), Buffer.from(saved.hash)));
      // A later CREATE network check must not mask a missing check of the signed record.
      assert.equal(w.events.filter(event => event === 'network').length, reads);
      assert.ok(!w.events.includes('broadcast'));
      assert.deepEqual(w.confirms, []);
      assert.equal(w.sent, undefined);
      w.restore();
    }
  });
}

test("a testnet payment's approval shows the whole debit, and one payment is sent", async (t) => {
  const w = await wallet(t, 'pay');
  const result = await w.send();

  assert.equal(w.prompts.length, 1);
  assert.equal(w.inputs.length, 1);
  assert.equal(w.confirms.length, 1);
  assert.equal(w.events.filter((event) => event === 'send').length, 1);
  assert.equal(result.success, true, JSON.stringify(result.error));

  const debit = { ...w.prompts[0].content.debit };
  delete debit.note;
  assert.deepEqual(debit, {
    sellerAmountDem: '2.5',
    sdkGasDem: '1',
    networkFeeDem: '2',
    rpcFeeDem: '3',
    additionalFeeDem: '0',
    totalDem: '8.5',
    totalOs: '8500000000',
  });
  assert.match(w.prompts[0].purpose, /Total debit 8\.5 DEM/);
  assert.equal(w.prompts[0].content.to, w.request.content.to);
});

for (const [label, change] of SIGNED_CHANGES) {
  test(`a testnet payment changed to carry ${label} stops before the key is used`, async (t) => {
    const w = await wallet(t, 'pay');
    w.atInner = (tx) => change(tx.content);
    const result = await w.send();

    assert.equal(w.prompts.length, 1);
    assert.equal(w.inputs.length, 0);
    assert.deepEqual(w.rows(), []);
    assert.equal(w.confirms.length, 0);
    assert.equal(w.events.filter((event) => event === 'send').length, 0);
    assert.equal(result.success, false);
    assert.equal(result.error.code, 'eb_inner_content_mismatch');
  });
}

for (const [label, change] of [
  ...CONFIRMED_BESIDE,
  ['a filled RPC address', (data) => {
    data.transaction.content.transaction_fee.rpc_address = `0x${'99'.repeat(32)}`;
  }],
]) {
  test(`a testnet payment the node confirms with ${label} is never sent`, async (t) => {
    const w = await wallet(t, 'pay');
    w.confirm = (...args) => change(args[1]);
    const result = await w.send();

    assert.equal(w.prompts.length, 1);
    assert.equal(w.inputs.length, 1);
    assert.equal(w.confirms.length, 1);
    assert.equal(w.events.filter((event) => event === 'send').length, 0);
    assert.equal(result.success, false);
    assert.equal(result.error.code, 'confirm_rejected');
  });
}

for (const [label, fee] of [
  ['a network fee', { networkFee: 0.5 }],
  ['an RPC fee', { rpcFee: 0.5 }],
]) {
  test(`a testnet payment with ${label} the wallet cannot show exactly is refused before approval`, async (t) => {
    const w = await wallet(t, 'pay');
    w.fee = { ...w.fee, ...fee };
    const result = await w.send();

    assert.equal(w.prompts.length, 0);
    assert.equal(w.inputs.length, 0);
    assert.deepEqual(w.rows(), []);
    assert.equal(w.confirms.length, 0);
    assert.equal(w.events.filter((event) => event === 'send').length, 0);
    assert.equal(result.success, false);
    assert.equal(result.error.code, 'unsupported');
  });
}
