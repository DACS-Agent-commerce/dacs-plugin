import { unsignedAgreement } from '../helpers/saved-agreement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { messages } from '../helpers/tp1-messages.mjs';
import { createDurableRecordStore, EFFECT_RECORDS_DB_NAME } from '../../public/portal/embedded-wallet/effect-records.mjs';
import { chromeSkipReason } from '../helpers/embedded-wallet-fixtures.mjs';
import { openPortal, testBrowser, transport } from '../helpers/portal-tp1.mjs';
import { portalHarness, tabStorage } from '../helpers/portal-auto-harness.mjs';
import { saveApproval } from '../helpers/approved-record.mjs';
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
  const hash = 'b'.repeat(64), counts = [w.signatures.length, w.sent.length];
  for (const lane of ['["pay","purchase",1]', '["create","purchase"]']) {
    await createDurableRecordStore(w).append(lane, 0, { ...identity, lane, passId: 'pass', kind: 'signed',
      workflow: 'confirm-broadcast', bytes: new TextEncoder().encode(JSON.stringify({ hash })) });
    assert.deepEqual((await w.history(lane)).data, { lane, identity, hash, records: [{ seq: 1, kind: 'signed', passId: 'pass' }] });
    const resumed = (state) => ({ success: false, data: { lane, hash, state },
      error: { code: 'signed_relay_recovery_unavailable', message: 'Read the retained transaction history. The wallet cannot resend it.' } });
    // The pass that saved the signature may still send it; once that pass has saved that it held it back, nothing was sent.
    assert.deepEqual(await w.resume({}, lane), resumed('unknown'));
    await createDurableRecordStore(w).append(lane, 1, { ...identity, lane, passId: 'pass', kind: 'signed-held', stage: 'confirm' });
    assert.deepEqual(await w.resume({}, lane), resumed('withheld'));
    assert.deepEqual([w.signatures.length, w.sent.length], counts);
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
  let reviewed;
  const { page } = await openPortal(t, await testBrowser(t), { respond(step, value) {
    if (step === 'view') reviewed = value;
    return value;
  } });
  let held = true, linkChanged = false;
  const posts = [];
  await page.route('**/purchase/example/**', (route) => {
    const path = route.request().url().split('/').at(-1);
    posts.push(path);
    if (path === 'view') return route.fulfill({ json: { ...reviewed, ...unsignedAgreement(), linkChanged } });
    if (path === 'wallet-check') return route.fulfill({ json: { id: reviewed.id, ready: true } });
    if (path === 'request' && held) return route.fulfill({ status: 409, json: { error: 'native_completion_held' } });
    return route.fulfill({ json: { ...unsignedAgreement(),
      signRequest: { message: 'presentation', agreementMessage: 'terms', summary: {}, anchorMessage: 'anchor', bundleMessage: 'completion' } } });
  });
  const invoke = (name) => page.evaluate(async ({ name, network, chainIdentity, listing }) => {
    const t = { listing, domain: { mode: 'public-chain-read', network, chainIdentity }, buyer: { wallet: (await window.wallet.request({ method: 'connect' })).data } };
    try {
      if (name === 'broker') await window.walletSign('broker authentication');
      else if (name === 'planAgreement') await window.planAgreement(t);
      else if (name === 'signAgreement') await window.signAgreement(t);
      else await window.countersign(t);
    } catch (error) { return error.code ?? error.message; }
  }, { name, ...transport(), listing: reviewed.terms.listing });
  // This page read the testnet profile, whose purchases are signed over the one Start, and then a page that knows no profile:
  // each of the three stops before the wallet, and only signAgreement reads the view and saved plan first.
  const asked = () => page.evaluate(() => window.calls.splice(0).filter((method) => method !== 'connect'));
  await asked();
  for (const [pageSdk, code] of [[undefined, 'sdk_purchase_start_only'], [null, 'profile_unknown']]) {
    if (pageSdk !== undefined) await page.evaluate((value) => window.setPageSdk(value), pageSdk);
    for (const site of ['planAgreement', 'signAgreement', 'countersign']) assert.equal(await invoke(site), code);
    assert.deepEqual(posts.splice(0), ['view', 'plan'], code);
    assert.deepEqual([await asked(), await page.evaluate(() => window.primitives)], [[], 0], `${code}: no wallet request and no signature`);
    assert.equal(await invoke('broker'), 'tp1_effect_context_required');
    assert.deepEqual([posts.splice(0), await page.evaluate(() => window.primitives)], [[], 0], `${code}: broker`);
    await asked();
  }
  // Past that check the wallet itself still refuses every one of them.
  await page.evaluate(() => window.setPageSdk(false));
  assert.equal(await invoke('countersign'), 'native_completion_held');
  held = false;
  for (const site of ['planAgreement', 'signAgreement', 'broker', 'countersign']) {
    assert.equal(await invoke(site), 'tp1_effect_context_required', site);
    assert.deepEqual(await asked(), ['sign'], site);
  }
  assert.deepEqual(posts.splice(0), ['request', 'identity', 'wallet-check', 'view', 'plan', 'view', 'wallet-check', 'request', 'wallet-check']);
  assert.equal(await page.evaluate(() => window.primitives), 0);

  linkChanged = true;
  assert.equal(await invoke('signAgreement'), 'The saved purchase or wallet link changed. Signing is on hold. Check the purchase before trying again.');
  assert.deepEqual([posts, await asked(), await page.evaluate(() => window.primitives)], [['view', 'plan', 'view'], [], 0]);
});

test("the page's step-by-step signing sites ask a testnet wallet for nothing on a testnet page or an unknown one, and the wallet itself signs none of their messages without an approved operation", async (t) => {
  const w = await messages(t), pinModule = await import('../../public/portal/embedded-wallet/tp1-pin.mjs');
  const { network, chainIdentity } = w.profile, domain = { mode: 'public-chain-read', network, chainIdentity };
  const terms = { buyer: { wallet: w.address }, listing: { listingId: 'TEST', version: 1, contentHash: 'x' }, seller: { claim: 'TEST-seller', payee: '0x' + '7'.repeat(64) },
    price: { amount: '1', amountOs: '1000000000' }, domain, network, rail: 'demos-native:DEM', approvalExpiresAt: Date.now() + 100_000 };
  // One message of each form the sites hand to the wallet.
  const hash = 'a'.repeat(64), forms = { identity: `dacs-bundle-presentation:v1:${hash}`, delegation: 'dacs-seller-http:v1:delegation:{}', agreement: `dacs-payee-bound-agreement:v1:${hash}`,
    anchor: 'dacs-chatgpt-plugin/fixture-sr2-write/v1:dacs3:agreement:TEST', broker: 'broker authentication', bundle: `dacs-composite:v1:${hash}`, bundleAnchor: `dacs-evidence:v1:${hash}` };
  const signRequest = { message: forms.identity, agreementMessage: forms.agreement, bundleMessage: forms.bundle, summary: {}, agreementHash: 'TEST', bundleHash: 'TEST' };
  const SITES = { identity: ['agreement_pending', 'identity', 'dacs-sign-agreement'], agreement: ['agreement_pending', 'agreement-signing', 'dacs-sign-agreement'],
    completion: ['settled_verified', 'awaiting-countersignature', 'dacs-countersign'] };
  /** Opens the page at one site, lets it read `profile` as at its start, and answers what the click did. */
  async function clickAt(site, profile, known) {
    const [status, stage, button] = SITES[site], methods = [];
    const view = status === 'agreement_pending' ? unsignedAgreement(stage) : { status, evidence: { protocol: { stage } } };
    const h = portalHarness(view, async (path, _body, enrich) => (path.endsWith('/embedded-wallet/profile') ? { ok: true, data: profile }
      : { ok: true, data: /\/(identity|plan|request)$/.test(path) ? { ...enrich(view), signRequest: { ...signRequest, anchorMessage: site === 'completion' ? forms.bundleAnchor : forms.anchor } } : enrich(view) }),
    { auto: false, pageSdk: 'boot', domain, fixture: { address: w.address, terms } });
    h.context.location.origin = location.origin;
    h.context.load = async (path) => { assert.equal(path, '/portal/assets/embedded-wallet/tp1-pin.mjs'); return pinModule; };
    Object.assign(h.context.fakeProvider, { writeProfile: () => w.session.getWriteProfile(), setRelayAccess() {}, request: (req) => { methods.push(req.method); return w.session.request(req); } });
    await vm.runInContext('detectSimulatedProfile()', h.context);
    if (known !== undefined) vm.runInContext(`pageSdk=${known}`, h.context);
    const learned = vm.runInContext('pageSdk', h.context);
    await h.start();
    h.requests.length = 0;
    await h.document.getElementById('flow').querySelector(`button[id="${button}"]`).fire('click');
    return { learned, methods, posts: h.requests.map(({ path }) => path.split('/').slice(5).join('/')).filter((path) => path !== 'view'), log: h.document.getElementById('log').text, context: h.context };
  }
  // A pinned wallet reads the CREATE lane on connection and when the Agreement action finishes.
  const methodsAt = (site, ...actions) => site === 'completion' ? actions : ['readEffectHistory', ...actions, 'readEffectHistory'];
  const quiet = () => [w.signatures.length, w.consents.length, w.sent.length, w.rows().length];
  const testnet = { writes: 'testnet-tp1', ...w.profile }, saved = { identity: [], agreement: ['agreement/plan'], completion: [] };
  // While the Agreement is open, the page looks in the wallet's record for a permission that is still open.
  for (const [profile, learned, refusal] of [[testnet, true, /needs the one purchase start in the embedded wallet/], [{ ...testnet, extra: 1 }, null, /could not read its wallet profile, so nothing is signed/]]) {
    for (const site of Object.keys(SITES)) {
      const seen = await clickAt(site, profile);
      assert.deepEqual([seen.learned, seen.methods, seen.posts], [learned, methodsAt(site), saved[site]], `${site}: only a saved plan is read`);
      assert.match(seen.log, refusal, site);
      assert.deepEqual(quiet(), [0, 0, 0, 0], site);
    }
  }
  // A page that took the wallet for one without SDK purchases reaches it, and the wallet refuses before it asks its user.
  const asks = { identity: ['agreement/identity'], agreement: ['agreement/plan'], completion: ['completion/request'] };
  for (const site of Object.keys(SITES)) {
    const seen = await clickAt(site, testnet, false);
    assert.deepEqual([seen.methods, seen.posts], [methodsAt(site, 'sign'), asks[site]], `${site}: no signature is posted`);
    assert.match(seen.log, /This signature needs an approved operation/, site);
    assert.deepEqual(quiet(), [0, 0, 0, 0], site);
    for (const [form, message] of Object.entries(forms)) {
      seen.context.message = message;
      await assert.rejects(vm.runInContext('walletSign(message)', seen.context), { code: 'tp1_effect_context_required' }, form);
    }
    assert.deepEqual(quiet(), [0, 0, 0, 0], site);
  }
});

import vm from 'node:vm';
import { createSessionBoundary } from '../../public/portal/embedded-wallet/session-boundary.mjs';
import { createInnerSigner } from '../../public/portal/embedded-wallet/inner-signer.mjs';
import { createFakeIndexedDb } from '../helpers/indexeddb-double.mjs';
import { createFakeClock, createFakeLocks, settle, within } from '../helpers/wallet-fence-doubles.mjs';
import { ebTransmit } from '../../public/portal/embedded-wallet/effect-boundary.mjs';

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
  // A send closure as the effect transport runs it: one post of the live send step's retained bytes.
  w.transmit = (name, answer = () => {}) => () => {
    const step = w.boundary.sendStep();
    return ebTransmit(() => { w.effects.push(name); return answer(); }, step.handle)(step.bytes);
  };
  w.spec = { identity, lane, approvedHash: 'a'.repeat(64), approval: () => w.approved || 'approval_consumed',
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
    confirm: w.transmit('confirm'),
    beforeBroadcast() { assert.equal(w.boundary.inCallback(), true); },
    broadcast: w.transmit('broadcast'),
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
  w.spec.confirm = w.transmit('confirm', () => { w.digest = 'other'; });
  await assert.rejects(w.run(), { code: 'tp1_local_binding_changed' });
  assert.deepEqual(w.effects, ['sign', 'confirm']);
  assert.deepEqual(w.rows().map(r => r.kind), ['signing-started', 'signed', 'confirm-started', 'confirm-acknowledged', 'signed-held']);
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
  // Each purchase takes its own lane's lock, then asks for the wallet's; the second one waits for the wallet's.
  for (let turn = 0; w.locks.requests < 4 && turn < 20; turn++) await settle();
  assert.equal(w.locks.requests, 4);
  w.clock.advance(10_000);
  await assert.rejects(attempt, error => error.code === 'tp1_fence_timeout' && /10000 ms/.test(error.cause.message));
  hold.resolve();
  await finished;
  assert.deepEqual(w.effects, []);
});

test("a transaction's waits for its lane's lock and then the wallet's end within twenty seconds, and the lane's lock is free afterwards", async () => {
  const w = transactionPass(), walletName = 'dacs-wallet-effects:wallet', laneName = `${walletName}:${w.spec.lane}`;
  const holdLock = (name) => {
    const taken = Promise.withResolvers(), release = Promise.withResolvers();
    w.locks.request(name, {}, () => { taken.resolve(); return release.promise; });
    return { taken: taken.promise, release: release.resolve };
  };
  const isHeld = (name) => w.locks.request(name, { ifAvailable: true }, (lock) => lock === null);
  const lane = holdLock(laneName), walletHold = holdLock(walletName);
  await Promise.all([lane.taken, walletHold.taken]);
  const { request } = w.locks, asked = { [laneName]: Promise.withResolvers(), [walletName]: Promise.withResolvers() };
  w.locks.request = (name, options, callback) => {
    const answer = request(name, options, callback);
    if (!options?.ifAvailable) asked[name]?.resolve();
    return answer;
  };
  let ended = false;
  const attempt = w.run().finally(() => { ended = true; });
  attempt.catch(() => {});
  const ends = attempt.then(() => assert.fail('it ran'), (error) => assert.fail(error));
  ends.catch(() => {});
  // The longest wait: each lock's own limit is all but used up before the lock is free or the limit ends the wait.
  await Promise.race([asked[laneName].promise, ends]);
  w.clock.advance(FENCE_TIMEOUT_MS - 1);
  lane.release();
  await Promise.race([asked[walletName].promise, ends]);
  w.clock.advance(FENCE_TIMEOUT_MS - 1);
  await settle();
  assert.deepEqual([ended, await isHeld(laneName)], [false, true]);
  w.clock.advance(1);
  await assert.rejects(attempt, { code: 'tp1_fence_timeout' });
  assert.equal(w.clock.now(), 2 * FENCE_TIMEOUT_MS - 1);
  assert.deepEqual([w.effects, w.rows(), await isHeld(laneName), w.clock.pendingTimers()], [[], [], false, 0]);
  walletHold.release();
  await w.run();
  assert.deepEqual(w.effects, ['sign', 'confirm', 'broadcast'], 'the same lane can be used again');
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
    const saved = w.indexedDB.restart().committedRecords(w.spec.lane);
    assert.deepEqual(saved.map(r => r.kind), ['signing-started']);
    assert.deepEqual(w.effects, ['sign']);
  }
});

test('interrupted transaction stages never transmit again on restart', async () => {
  const steps = ['signed', 'confirm-started', 'confirm-acknowledged', 'broadcast-started', 'broadcast-acknowledged'];
  // Closed between the record that opens the lane and the key: nothing was signed or sent, and a restart signs nothing.
  const opening = transactionPass();
  await opening.cut(rows => rows[0]?.kind === 'signing-started', 'after');
  assert.deepEqual([opening.rows().map(r => r.kind), opening.effects], [['signing-started'], []]);
  await opening.reopen();
  await assert.rejects(opening.open().transaction(opening.spec), { code: 'eb_lane_not_empty' });
  assert.deepEqual(opening.effects, []);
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
    w.spec[stage] = w.transmit(stage, () => { throw cause; });
    const { outcomes } = await w.run();
    assert.equal(outcomes.at(-1).cause, cause);
    assert.equal(w.rows().at(-1).kind, stage + '-unknown');
    assert.deepEqual(w.effects, stage === 'confirm' ? ['sign', 'confirm'] : ['sign', 'confirm', 'broadcast']);
    await w.reopen();
  }
});

import { FENCE_TIMEOUT_MS } from '../../public/portal/embedded-wallet/wallet-fence.mjs';
import { readFile } from 'node:fs/promises';
import { transactionWallet as wallet } from '../helpers/tp1-transaction-wallet.mjs';
import { memoryAnchorJournal, digest } from '../helpers/dacs-storage-anchor-wallet-fixture.mjs';
import { READABLE_FEE_LIMITS, UNREADABLE_FEE_LIMITS } from '../helpers/fee-limits.mjs';
import { canonicalValue } from '../../public/portal/embedded-wallet/canonical-value.mjs';
import { MAX_SIGNED_BYTES } from '../../public/portal/embedded-wallet/effect-records.mjs';

const source = await readFile(new URL('../../public/portal/embedded-wallet/sdk-provider.mjs', import.meta.url), 'utf8');

test('a payment or Agreement enters the transaction pass and a signed lane only reads back', async (t) => {
  assert.doesNotMatch(source, /allowTp1Transactions|armNestedRuntime/);
  for (const kind of ['pay', 'create']) {
    const w = await wallet(t, kind);
    let afterConsent;
    w.phase = (phase) => { if (phase === 'bind') afterConsent = w.prompts.length === 1; };
    w.lost = true;
    const sent = await w.send();
    assert.equal(sent.error.code, 'outcome_unknown');
    assert.equal(afterConsent, true);
    assert.equal(w.bindingHeaders[0].identity, 'ed25519:' + w.demos.getAddress().toLowerCase());
    assert.match(w.prompts[0].purpose, /The external security review is on hold\./);
    assert.equal(w.events.find((event) => event !== 'network'), 'bind');
    const records = w.rows(), events = [...w.events], auths = w.auths.length;
    assert.deepEqual(records.map((row) => row.kind).slice(0, 3), ['signing-started', 'signed', 'confirm-started']);
    for (const reload of [false, true]) {
      if (reload) await w.reload();
      const resumed = await w.resume();
      assert.deepEqual([resumed.success, resumed.error.code, resumed.data?.hash, resumed.data?.state], [false, 'signed_relay_recovery_unavailable', w.signed.hash, 'unknown']);
      assert.deepEqual([w.rows(), w.events, w.prompts.length, w.inputs.length, w.auths.length], [records, events, 1, 1, auths]);
    }
    w.restore();
  }
});

const kindsIn = (w) => w.rows().map(({ kind }) => kind);
const signedRow = (rows) => rows.find(({ kind }) => kind === 'signed');

function checkStages(w, result) {
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.equal(result.data.hash, w.signed.hash);
  assert.deepEqual(w.events.filter(e => e !== 'network'), ['bind', 'signature', 'sign', 'confirm', 'broadcast', 'send', 'release']);
  assert.deepEqual(w.rows().map(r => r.kind), ['signing-started', 'signed', 'confirm-started', 'confirm-acknowledged', 'broadcast-started', 'broadcast-acknowledged']);
  const { rows, tx } = w.confirms[0];
  assert.deepEqual(rows.map(r => r.kind), ['signing-started', 'signed', 'confirm-started']);
  assert.match(rows[0].approvedHash, /^[a-f0-9]{64}$/);
  for (const row of rows) assert.match(row.approvalRevision, /^[a-f0-9]{64}$/);
  assert.equal(Buffer.from(rows[1].bytes).toString(), tx);
  assert.equal(tx, JSON.stringify(w.signed));
  assert.deepEqual(w.sent, w.signed);
}

test('TP-1 native provider wiring signs, retains and holds a native transaction', async (t) => {
  const w = await wallet(t, 'pay');
  assert.equal((await w.send({})).error.code, 'tp1_effect_context_required');
  checkStages(w, await w.send());
  assert.equal(w.prompts[0].content.to, w.request.content.to);
  assert.equal(w.prompts[0].content.debit.totalDem, '8.5');
  // bind, signature, confirmTx, the broadcast claim and broadcastTx each carry a fresh, strictly later timestamp.
  const [bind, signature, claim, release] = w.bindingHeaders, [confirmTx, broadcastTx] = w.posts.map((post) => post.headers);
  const stamps = [bind, signature, confirmTx, claim, broadcastTx].map((headers) => Number(headers.timestamp));
  assert.ok(stamps.every((stamp, i) => i === 0 || stamp > stamps[i - 1]), String(stamps));
  assert.equal(release.timestamp, undefined);
  assert.equal(w.auths.length, 5);
  const again = await w.send();
  assert.deepEqual([again.error.code, again.error.cause, again.data.hash, again.data.state], ['outcome_unknown', 'eb_lane_not_empty', w.signed.hash, 'unknown']);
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
  // The chain is read again before the confirmation, and once more between the broadcast claim and the send.
  const reads = w.events.flatMap((event, at) => (event === 'network' ? [at] : []));
  const [confirm, claim, send] = ['confirm', 'broadcast', 'send'].map((event) => w.events.indexOf(event));
  assert.ok(reads.some((at) => at > w.events.indexOf('sign') && at < confirm));
  assert.deepEqual(reads.filter((at) => at > confirm), [claim + 1]);
  assert.equal(send, claim + 2);
});

test('transaction consent shows the review hold and only checked payment and binding fields', async (t) => {
  for (const kind of ['create', 'pay']) {
    const w = await wallet(t, kind);
    const result = await w.send({ ...w.effect, operationId: 'purchase', purpose: 'untrusted text', approval: () => false });
    assert.equal(result.success, true, JSON.stringify(result.error));
    assert.match(w.prompts[0].purpose, /The external security review is on hold\./);
    assert.doesNotMatch(JSON.stringify(w.prompts), /untrusted text/);
    assert.equal(w.prompts[0].content.networkBinding.chainIdentity, w.binding.chainIdentity);
    w.restore();
  }
});

test('a retained TP-1 signed lane resumes as readback only', async (t) => {
  for (const kind of ['pay', 'create']) {
    const w = await wallet(t, kind);
    w.lost = true;
    const result = await w.send();
    assert.equal(result.error.code, 'outcome_unknown');
    assert.deepEqual(result.data, { lane: w.lane, hash: w.signed.hash, nonce: 1, state: 'unknown' });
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
    const invoked = field === 'signature', answer = await w.send();
    assert.deepEqual([answer.error?.code, answer.error?.cause, answer.data.state], invoked ? ['outcome_unknown', 'confirm_rejected', 'unknown'] : ['payload_mismatch', undefined, 'withheld']);
    assert.equal(w.rows().at(-1).kind, invoked ? 'confirm-unknown' : 'confirm-withheld');
    assert.equal(w.confirms.length, Number(invoked));
    assert.equal(w.sent, undefined);
    w.restore();
  }
});

test('an uncertain journal write withholds CREATE and prevents another signature', async (t) => {
  const w = await wallet(t, 'create'), put = w.journal.put;
  w.journal.put = (key, value) => put(key, { ...value, extra: true });
  const first = await w.send();
  assert.deepEqual([first.error?.code, first.error?.cause, first.data.state], ['outcome_unknown', 'journal_error', 'unknown']);
  assert.equal(w.rows().at(-1).kind, 'broadcast-withheld');
  assert.equal(w.sent, undefined);
  await w.reload();
  const refused = await w.send(w.effectFor('other'));
  assert.equal(refused.error.code, 'outcome_unknown');
  assert.deepEqual([refused.data.hash, refused.data.nonce], [w.signed.hash, 1]);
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
  assert.equal((await w.send(w.effectFor('other'))).error.code, 'outcome_unknown');
  assert.equal(w.events.filter(e => e === 'send').length, 1);
});

test('a lost lease release cannot replace the payment result or cause a retry', async (t) => {
  const w = await wallet(t, 'pay');
  w.phase = phase => { if (phase === 'release') throw Error('lost'); };
  checkStages(w, await w.send());
  await w.reload();
  assert.equal((await w.resume()).error.code, 'signed_relay_recovery_unavailable');
  assert.equal(w.confirms.length, 1);
});

const savesOutcome = rows => /^broadcast-(acknowledged|unknown)$/.test(rows[0]?.kind);
// The answer names the transaction that was signed and sent, and nothing is signed, sent or asked twice.
function checkSentOnce(w, result, cause) {
  assert.equal(result.success, false);
  assert.deepEqual(result.data, { lane: w.lane, hash: w.signed.hash, nonce: 1, state: 'unknown' });
  assert.deepEqual([result.error.code, result.error.cause], ['outcome_unknown', cause]);
  assert.match(result.error.message, new RegExp(`may have been sent as transaction ${w.signed.hash}`));
  assert.deepEqual([w.inputs.length, w.prompts.length, w.events.filter(e => e === 'send').length], [1, 1, 1]);
}

for (const kind of ['pay', 'create']) {
  for (const [answer, cause] of [['accepted', 'eb_persist_failed'], ['lost', undefined], ['refused', undefined]]) {
    test(`${kind}: a failed save after the broadcast was ${answer} answers outcome_unknown with the hash and nonce`, async (t) => {
      const w = await wallet(t, kind);
      w.lost = answer === 'lost';
      if (answer === 'refused') w.nodeAnswer = 400;
      w.indexedDB.abortAt(savesOutcome, Error('the disk is full'));
      checkSentOnce(w, await w.send(), cause);
      assert.equal(w.rows().at(-1).kind, 'broadcast-started');
      assert.equal(w.journal.get(w.nonceLane)?.stage, kind === 'pay' ? undefined : answer === 'accepted' ? 'broadcast-accepted' : 'broadcast-started');
    });
  }

  test(`${kind}: a failed save before the broadcast sends no broadcast, and is a refusal only until the confirm request went out`, async (t) => {
    const usedUp = `This ${kind === 'pay' ? 'payment was not sent and will not be sent again.' : 'Agreement was not sent and will not be sent again, and nothing was paid.'} This purchase can't go on. The wallet stays held.`;
    const refusals = {
      'signing-started': 'The wallet could not save this step. Nothing was signed or sent. End this purchase to use the wallet again.',
      signed: usedUp,
      'confirm-started': 'The wallet could not save its record of this payment, so it sent nothing.',
    };
    for (const [stage, state] of [['signing-started', 'held'], ['signed', 'withheld'], ['confirm-started', 'withheld'], ['confirm-acknowledged', 'unknown'], ['broadcast-started', 'unknown']]) {
      const w = await wallet(t, kind);
      w.indexedDB.abortAt(rows => rows[0]?.kind === stage, Error('the disk is full'));
      const answer = await w.send(), asked = state === 'unknown', signed = !['signing-started', 'signed'].includes(stage);
      assert.deepEqual(answer, { success: false, data: { lane: w.lane, ...(signed && { hash: w.signed.hash }), ...(asked && { nonce: 1 }), state },
        error: asked ? { code: 'outcome_unknown', message: answer.error.message, cause: 'eb_persist_failed' }
          : { code: 'eb_persist_failed', message: refusals[stage] } }, stage);
      assert.equal(w.inputs.length, Number(stage !== 'signing-started'), stage);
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
      checkSentOnce(w, await w.send(), undefined);
      assert.deepEqual([w.rows(), w.journal.snapshot()], [records, journal]);
    }
  });
}

test('a journal lock lost after the CREATE was sent answers an unknown outcome', async (t) => {
  const w = await wallet(t, 'create'), { withWalletLock } = w.journal;
  w.journal.withWalletLock = async (...args) => { await withWalletLock(...args); throw Error('lock lost'); };
  checkSentOnce(w, await w.send(), undefined);
});

test('a node refusal after the send is an unknown outcome, also after a reload', async (t) => {
  for (const kind of ['pay', 'create']) for (const status of [400, 408, 429, 499]) {
    const w = await wallet(t, kind);
    w.nodeAnswer = status;
    checkSentOnce(w, await w.send(), undefined);
    assert.equal(w.rows().at(-1).kind, 'broadcast-unknown');
    await w.reload();
    checkSentOnce(w, await w.send(), undefined);
    w.restore();
  }
});

test('the wallet refuses a changed binding, stale nonce or changed fee before asking the SDK to sign', async (t) => {
  // The bind runs after consent, in the pass; these change between it and the signature lease.
  const rebound = { binding: { endpoint: 'https://other.invalid/' }, connection: { connectionId: 'other' } };
  for (const kind of ['create', 'pay']) for (const change of ['binding', 'connection', 'nonce', 'fee']) {
    const w = await wallet(t, kind);
    w.onConsent = () => {
      if (change === 'nonce') w.nonce = 1;
      if (change === 'fee') w.fee.rpcFee++;
      if (rebound[change]) w.phase = (phase) => phase === 'bind' ? undefined : { binding: { ...w.observe(), ...rebound[change] }, leaseId: 'lease' };
    };
    assert.equal((await w.send()).success, false, `${kind} ${change}`);
    assert.equal(w.prompts.length, 1);
    assert.equal(w.events.includes('sign'), false, `${kind} ${change}`);
    assert.deepEqual(w.inputs, []);
    // The nonce and the fee are read before the lane opens; the lease, which holds the binding, comes after.
    assert.deepEqual(kindsIn(w), rebound[change] ? ['signing-started'] : [], `${kind} ${change}`);
    w.restore();
  }
});

test('a CREATE whose chain answer changes during approval saves no record and signs nothing', async (t) => {
  for (const change of ['chainId', 'signatureDomain']) {
    const w = await wallet(t, 'create');
    w.onConsent = () => {
      if (change === 'chainId') w.network.chainId += 1;
      if (change === 'signatureDomain') w.network.forks.signatureDomain.activated = !w.network.forks.signatureDomain.activated;
    };
    assert.equal((await w.send()).success, false, change);
    assert.equal(w.prompts.length, 1, change);
    assert.equal(w.events.includes('sign'), false, change);
    assert.deepEqual(w.inputs, [], change);
    assert.deepEqual(kindsIn(w), [], change);
    assert.deepEqual(w.rows(), [], change);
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
    const result = await w.send(), code = stop ? 'writes_stopped' : 'tp1_identity_unapproved';
    // After an accepted confirmation the node was given the signed bytes: the answer is unknown, with the refusal as cause.
    assert.deepEqual([result.error.code, result.error.cause], stage === 'broadcast' ? ['outcome_unknown', code] : [code, undefined]);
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
    // The approval is given for the chain with this fork active, so the wallet's own reads name it too.
    if (variant === 'active') w.network = structuredClone(answer);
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
    assert.deepEqual([w.inputs, kindsIn(w), w.confirms, w.sent], [[], ['signing-started'], [], undefined]);
    w.height = 41;
    const again = await w.send();
    assert.deepEqual([again.success, again.error.code, again.data.state], [false, 'eb_lane_not_empty', 'withheld'], 'the same operation is not signed later');
    assert.deepEqual([w.inputs, w.confirms, w.sent], [[], [], undefined]);
    assert.equal((await w.send(w.effectFor('other'))).success, true, 'another operation is signed once the node answers');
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
      assert.deepEqual([w.inputs, kindsIn(w), w.confirms, w.sent], [[], ['signing-started'], [], undefined]);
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
  assert.equal((await w.send(w.effectFor('other'))).error.code, 'eb_inner_bytes_mismatch');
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
    if (offset <= 0) assert.equal(signedRow(w.rows()).bytes.length, MAX_SIGNED_BYTES + offset);
    else assert.deepEqual(kindsIn(w), ['signing-started']);
    assert.deepEqual(w.confirms, []);
    w.restore();
  }
});

test('a CREATE without a journal or with a pending nonce does not reach signing', async (t) => {
  const w = await wallet(t, 'create');
  w.phase = () => ({ binding: w.observe(), pending: true });
  assert.equal((await w.send()).error?.code, 'outcome_unknown');
  w.journal = null;
  await w.reload();
  assert.equal((await w.send()).error.code, 'not_configured');
  assert.deepEqual(w.inputs, []);
  assert.deepEqual(w.rows(), []);
});

test('the consent revision binds signed network fields and excludes a refreshed source endpoint', async (t) => {
  const changed = await wallet(t, 'pay');
  changed.atInner = tx => { tx.content.chainIdentity = 'other'; };
  assert.equal((await changed.send()).error.code, 'eb_inner_content_mismatch');
  assert.deepEqual(changed.inputs, []);
  changed.atInner = null;
  assert.equal((await changed.send()).error.code, 'eb_lane_not_empty');
  assert.deepEqual(changed.inputs, []);
  changed.restore();
  const w = await wallet(t, 'pay');
  checkStages(w, await w.send());
  const revision = w.rows()[0].approvalRevision;
  w.binding.endpoint = 'https://other.invalid/';
  assert.equal((await w.send(w.effectFor('other'))).success, true);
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
  const approvedHashes = Object.fromEntries(['first', 'foreign', 'second'].map(hash => [hash, digest(JSON.stringify({ hash }))]));
  async function tab() {
    const page = await context.newPage();
    await page.goto('http://127.0.0.1/');
    await page.evaluate(async ({ network, chainIdentity, approvedHashes }) => {
      const { createSessionBoundary } = await import('/session-boundary.mjs');
      const { createWalletFence } = await import('/wallet-fence.mjs');
      const { ebSign, ebTransmit } = await import('/effect-boundary.mjs');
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
          locks: { request(...args) { const result = navigator.locks.request(...args); if (args[0] === 'dacs-wallet-effects:' + address) queued.resolve(); return result; } },
          readStopped: () => false, liveness: () => true, innerSigner: { disarm() {} },
          rpcUrl: () => 'relay', transportRpcUrl: 'relay', pin: { digest: () => 'binding', refresh() {} },
        });
        let journal, handle;
        function transmit(send) {
          const step = boundary.sendStep();
          return ebTransmit(send, step.handle)(step.bytes);
        }
        async function refused(candidate) {
          try { await journal(nonceLane, () => events.push('unexpected work'), candidate); }
          catch (error) { return error.code; }
          return 'accepted';
        }
        return boundary.transaction({
          lane: JSON.stringify(['create', operationId]), identity: { operationId, approvalRevision: 'terms', pinVersion: 'pin' },
          approvedHash: approvedHashes[operationId], approval: () => true,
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
          beforeConfirm() {}, async confirm() {
            if (first) events.push(await refused(handle));
            return transmit(() => {});
          },
          beforeBroadcast() {}, broadcast() { return transmit(() => events.push(operationId + ' complete')); },
        });
      };
    }, { ...transport(), approvedHashes });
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
  assert.deepEqual(kindsIn(w), ['signing-started']);
  await assert.rejects(async () => lock(nonceLane, () => assert.fail('closed step ran'), stale), { code: 'tp1_fence_not_owned' });
  const requests = w.locks.requests;
  assert.equal(await lock(nonceLane, (...args) => args.length), 0);
  assert.equal(w.locks.requests, requests + 1);
});

test("the send step's journal lock runs CREATE journal work only under its live send handle", async () => {
  const w = transactionPass('create'), tab = w.open(), other = transactionPass('create'), journal = memoryAnchorJournal();
  const nonceLane = JSON.stringify(['testnet', 'chain', 'wallet']), issued = { stage: 'broadcast-started', hash: 'digest' };
  const order = [], release = Promise.withResolvers(), foreign = Promise.withResolvers();
  let lock, second;
  // Refused before the work runs, whatever handle the caller adds.
  const refused = async (handle) => assert.rejects(async () => lock(nonceLane, () => assert.fail('the journal work ran'), handle), { code: 'tp1_fence_not_owned' });
  const elsewhere = other.boundary.transaction({ ...other.spec, async beforeBroadcast() { foreign.resolve(other.boundary.sendStep()); await release.promise; } });
  const { handle: foreignHandle } = await foreign.promise;
  await w.boundary.transaction({ ...w.spec, async beforeBroadcast() {
    ({ journalLock: lock } = w.boundary.sendStep());
    second = tab.transaction({ ...w.spec, identity: { ...w.spec.identity, operationId: 'next' }, lane: '["create","next"]',
      async sign() { order.push('second tab'); await refused(); throw new Error('nothing to sign'); } });
    second.catch(() => {});
    for (let turn = 0; turn < 5; turn++) await settle();
    const { requests } = w.locks;
    await within(lock(nonceLane, async () => {
      await journal.put(nonceLane, issued);
      await settle();
      assert.deepEqual(await journal.get(nonceLane), issued);
      order.push('journal');
    }), 'the journal work waits for the lock its own pass holds');
    assert.equal(w.locks.requests, requests, 'the work runs under the lock the pass already holds');
    assert.deepEqual([w.effects, w.rows().at(-1).kind], [['sign', 'confirm'], 'broadcast-started']);
  }, broadcast: () => { order.push('broadcast'); return w.spec.broadcast(); } });
  await assert.rejects(second, /nothing to sign/);
  assert.deepEqual(order, ['journal', 'broadcast', 'second tab']);
  await refused();
  await refused(foreignHandle);
  release.resolve();
  await elsewhere;
  assert.deepEqual(w.effects, ['sign', 'confirm', 'broadcast']);
});

test('no authentication can be prepared outside a running transaction', async () => {
  const w = transactionPass();
  await assert.rejects(w.boundary.authTail(), { code: 'eb_effect_outside_stage' });
  await w.run();
  const reads = w.reads;
  await assert.rejects(w.boundary.authTail(), { code: 'eb_effect_outside_stage' });
  assert.deepEqual([w.reads, w.effects], [reads, ['sign', 'confirm', 'broadcast']]);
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
    const result = await w.send({ ...w.effect, operationId: 'purchase', approvalRevision: postSign });
    assert.equal(observed, postSign);
    assert.equal(result.error.code, 'eb_inner_content_mismatch');
    assert.deepEqual(w.inputs, []);
    assert.deepEqual(kindsIn(w), ['signing-started']);
    assert.equal(w.rows()[0].approvalRevision, approved);
    assert.deepEqual(w.confirms, []);
    assert.equal(w.sent, undefined);
    // Unchanged, the same request is signed under the approved revision. The first operation is not signed again.
    w.atInner = null;
    assert.equal((await w.send()).error.code, 'eb_lane_not_empty');
    assert.deepEqual(w.inputs, []);
    assert.equal((await w.send(w.effectFor('other'))).success, true);
    const other = w.indexedDB.committedRecords(w.lane.replace('purchase', 'other'));
    assert.equal(signedRow(other).approvalRevision, approved);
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
      assert.deepEqual(rows.map(row => row.kind), ['signing-started', 'signed', 'confirm-started', 'confirm-withheld']);
      const saved = JSON.parse(Buffer.from(rows[1].bytes).toString());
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
    assert.deepEqual(kindsIn(w), ['signing-started']);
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
    // The confirmation was sent, so the wallet reports the outcome as unknown and names the cause.
    assert.deepEqual([result.error.code, result.error.cause], ['outcome_unknown', 'confirm_rejected']);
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

// The fee limit of a testnet Agreement CREATE. The world's node takes 2 DEM network and 3 DEM RPC fee; the SDK's gas is 1 DEM.
const CREATE_FEES_OS = 6_000_000_000n;
const LIMIT_EXCEEDED = "The network's fees for this step are above the limit you approved for it. Nothing was signed or sent. Cancel this purchase in ChatGPT.";
async function limitedWallet(t, feeCeilingOs) {
  const w = await wallet(t, 'create');
  w.limits = { feeCeilingOs: String(feeCeilingOs) };
  return w;
}
const notSigned = (w, prompts) => assert.deepEqual([w.prompts.length, w.inputs, w.events.includes('sign'), w.confirms, w.sent, w.rows()], [prompts, [], false, [], undefined, []]);

test('the wallet refuses a TP-1 CREATE without a readable limit before any node read, lease, approval or signature', async (t) => {
  const w = await wallet(t, 'create'), { nodeCall, connect } = w.demos, reads = [];
  w.demos.nodeCall = function read(...args) { reads.push(args[0]); return nodeCall.apply(this, args); };
  w.demos.connect = function open(...args) { reads.push('connect'); return connect.apply(this, args); };
  const locks = [], { request } = w.locks, before = [w.reads, w.stopReads];
  w.locks.request = (name, ...rest) => { locks.push(name); return request.call(w.locks, name, ...rest); };
  for (const limits of [undefined, null, {}, ...UNREADABLE_FEE_LIMITS.map((feeCeilingOs) => ({ feeCeilingOs }))]) {
    w.limits = limits;
    assert.deepEqual(await w.send(), { success: false, data: null, error: { code: 'fee_limit_missing', message: 'This step came without a readable fee limit. Nothing was signed or sent.' } }, JSON.stringify(limits));
    assert.deepEqual([reads, w.events, w.prompts, w.inputs, w.auths, w.posts, w.rows(), locks, [w.reads, w.stopReads]], [[], [], [], [], [], [], [], [], before]);
  }
  w.restore();
  for (const readable of READABLE_FEE_LIMITS) {
    const asked = await limitedWallet(t, readable), answer = await asked.send();
    assert.deepEqual([answer.success, answer.error?.code], BigInt(readable) >= CREATE_FEES_OS ? [true, undefined] : [false, 'fee_limit_exceeded'], readable);
    asked.restore();
  }
});

test('the wallet signs a CREATE whose gas and fees equal the limit and refuses one OS more before it asks for approval', async (t) => {
  const equal = await limitedWallet(t, CREATE_FEES_OS);
  checkStages(equal, await equal.send());
  assert.match(equal.prompts[0].purpose, / Gas and fees 6 DEM, limit 6 DEM\./);
  assert.equal(equal.prompts[0].content.debit.feeLimitOs, String(CREATE_FEES_OS));
  assert.deepEqual(Object.keys(equal.journal.get(equal.nonceLane).approved.debit).sort(),
    ['additionalFeeOs', 'gasOs', 'networkFeeOs', 'rpcFeeOs', 'storageFeeOs', 'totalOs'], 'the saved debit keeps its members');
  equal.restore();
  const above = await limitedWallet(t, CREATE_FEES_OS - 1n), answer = await above.send();
  assert.deepEqual([answer.success, answer.error.code], [false, 'fee_limit_exceeded']);
  notSigned(above, 0);
});

test('fees that rise above the limit after the approval are refused before the signature', async (t) => {
  for (const [limit, code] of [[CREATE_FEES_OS, 'fee_limit_exceeded'], [CREATE_FEES_OS + 1_000_000_000n, 'payload_mismatch']]) {
    const w = await limitedWallet(t, limit);
    w.onConsent = () => { w.fee.rpcFee++; };
    assert.equal((await w.send()).error.code, code);
    notSigned(w, 1);
    w.restore();
  }
});

test('a CREATE that changes between approval and signing is not signed, and the limit does not open that', async (t) => {
  for (const [label, change] of [['the fee in the content', (c) => { c.transaction_fee.rpc_fee = '4000000000'; }], ['the CREATE bytes', (c) => { c.data[1].programName += '-other'; }]]) {
    const w = await limitedWallet(t, CREATE_FEES_OS + 1_000_000_000n);
    let changed = false;
    w.atInner = ({ content }) => { changed = true; change(content); };
    assert.equal((await w.send()).success, false, label);
    assert.deepEqual([changed, w.prompts.length, w.inputs, w.confirms, w.sent, kindsIn(w)], [true, 1, [], [], undefined, ['signing-started']], label);
    w.restore();
  }
});

test('a fee limit refusal is answered with its own code and not as an unknown outcome', async (t) => {
  for (const point of ['before the approval', 'before the signature']) {
    const late = point === 'before the signature', w = await limitedWallet(t, late ? CREATE_FEES_OS : CREATE_FEES_OS - 1n);
    if (late) w.onConsent = () => { w.fee.networkFee++; };
    assert.deepEqual(await w.send(), { success: false, error: { code: 'fee_limit_exceeded', message: LIMIT_EXCEEDED }, data: { lane: w.lane, state: 'held',
      feesOs: String(late ? CREATE_FEES_OS + 1_000_000_000n : CREATE_FEES_OS), feeLimitOs: w.limits.feeCeilingOs } }, point);
    notSigned(w, Number(late));
    w.restore();
  }
});

test('the page distinguishes a refusal before signing from a lost confirmation and a refused broadcast', async (t) => {
  const TERMS_HASH = 'a'.repeat(64);
  const PAYMENT_UNKNOWN = 'Payment status: unknown. Do not pay again. You can ask to cancel; the cancel checks the wallet once more.';
  const NOT_SENT = 'The price was not sent to the seller. Recording the order may already have cost storage and network fees. You can ask to cancel this purchase. Keep your order number: purchase.';
  const STOPPED_UNCLEAR = 'Your wallet stopped with an error. This payment may have been sent. Do not pay again. Keep your order number: purchase.';
  const NATIVE = { protocol: { stage: 'agreement-anchored', nativePayment: {} } };
  const phaseCount = (events, name) => events.filter((event) => event === name).length;
  for (const [label, arrange, reportStatus] of [
    ['decline', (w) => { w.declined = true; }, 'payment_uncertain'],
    ['fee', (w) => { w.fee = null; }, 'payment_uncertain'],
    ['signature', (w) => { w.phase = (phase) => (phase === 'signature' ? Response.json({ error: 'payment_cancelled' }, { status: 409 }) : undefined); }, 'cancelled'],
    ['confirm', (w) => { w.confirm = () => { throw new Error('confirm failed'); }; }, 'payment_uncertain'],
    ['broadcast', (w) => { w.phase = (phase) => (phase === 'broadcast' ? Response.json({ error: 'payment_cancelled' }, { status: 409 }) : undefined); }, 'cancelled'],
  ]) {
    const w = await wallet(t, 'pay');
    try {
      arrange(w);
      const address = w.request.content.from, to = w.request.content.to, amountOs = w.request.content.amount;
      const domain = { mode: 'public-chain-read', network: w.binding.network, chainIdentity: w.binding.chainIdentity };
      const terms = { buyer: { wallet: address }, listing: { listingId: 'TEST', version: 1, contentHash: 'x' },
        seller: { claim: 'TEST-seller', payee: to }, price: { amount: '2.5', amountOs }, domain,
        network: w.binding.network, rail: 'demos-native:DEM', approvalExpiresAt: Date.now() + 100000 };
      const shared = tabStorage();
      saveApproval({ storage: shared, id: 'purchase', terms, termsHash: TERMS_HASH, address });
      const h = portalHarness({ status: 'approved', evidence: NATIVE }, async (path, _body, enrich) => {
        if (path.endsWith('/handoff')) return { ok: true, data: { ...enrich({ status: 'payment_handoff', evidence: NATIVE }), payload: w.request } };
        if (path.endsWith('/report')) return { ok: true, data: enrich({ status: reportStatus, evidence: NATIVE, verification: null,
          ...(reportStatus === 'payment_uncertain' ? { paymentStatus: PAYMENT_UNKNOWN } : {}) }) };
        return { ok: true, data: enrich({ status: reportStatus, evidence: NATIVE }) };
      }, { auto: false, shared, approval: false, domain, fixture: { id: 'purchase', address, terms, termsHash: TERMS_HASH } });
      assert.equal(shared.getItem('dacs:approval:TEST'), null, label);
      let reply = null;
      h.context.fakeProvider.writeProfile = () => w.session.getWriteProfile();
      h.context.fakeProvider.setRelayAccess = () => {};
      h.context.fakeProvider.request = async (req) => {
        h.wallet.push(req);
        const answer = await w.session.request(req);
        if (req.method === 'sendTransaction') reply = answer;
        return answer;
      };
      await h.start('purchase');
      const flow = h.document.getElementById('flow');
      const sendButton = flow.querySelectorAll('button').find((button) => button.text === 'Send payment from wallet');
      await sendButton.fire('click');
      const sends = h.wallet.filter((req) => req.method === 'sendTransaction');
      const reads = h.wallet.filter((req) => req.method === 'readEffectHistory');
      const handoffs = h.requests.filter(({ path }) => path.endsWith('/handoff'));
      const reports = h.requests.filter(({ path }) => path.endsWith('/report')).map(({ body }) => ({ ...body }));
      const text = flow.text, log = h.document.getElementById('log').text;
      const buttons = flow.querySelectorAll('button').map((button) => button.text);
      assert.equal(handoffs.length, 1, label);
      assert.equal(sends.length, 1, label);
      assert.deepEqual(sends[0].params[0], w.request, label);
      assert.equal(sends[0].effect?.operationId, 'purchase', label);
      assert.equal(reports.length, 1, label);
      assert.equal(w.prompts.length, label === 'fee' ? 0 : 1, label);
      if (label === 'fee') assert.equal(w.feeReads, 1, label);
      const beforeBind = label === 'decline' || label === 'fee';
      assert.equal(phaseCount(w.events, 'bind'), beforeBind ? 0 : 1, label);
      assert.equal(phaseCount(w.events, 'signature'), beforeBind ? 0 : 1, label);
      assert.equal(phaseCount(w.events, 'broadcast'), label === 'broadcast' ? 1 : 0, label);
      const afterSign = label === 'confirm' || label === 'broadcast';
      assert.deepEqual([w.inputs.length, w.confirms.length, Number(w.sent !== undefined)], afterSign ? [1, 1, 0] : [0, 0, 0], label);
      // A record that only says that signing started is read a second time, for a permission that is still open.
      assert.deepEqual(reads.map(({ params }) => params[0].lane), label === 'broadcast' ? [JSON.stringify(['create', 'purchase'])] : Array(afterSign ? 0 : label === 'signature' ? 2 : 1).fill(w.lane), label);
      if (!afterSign) assert.equal(reads[0].params[0].lane, w.lane, label);
      if (beforeBind) {
        assert.deepEqual(w.rows(), [], label);
        assert.equal(reply.error.code, label === 'decline' ? 'user_rejected' : 'upstream_unavailable', label);
        assert.deepEqual(reports, [{ token: 'TEST', walletError: reply.error.message, walletErrorCode: reply.error.code }], label);
        assert.equal(text.split(NOT_SENT).length - 1, 1, text);
        assert.ok(!text.includes(PAYMENT_UNKNOWN) && !log.includes(PAYMENT_UNKNOWN), `${text}\n${log}`);
        assert.doesNotMatch(text + log, /may have been sent|Do not pay again/, label);
        assert.ok(!(text + log).includes(reply.error.message), label);
        assert.deepEqual(buttons, [], label);
        assert.deepEqual(shared.notes(), [], label);
      } else if (label === 'signature') {
        assert.deepEqual(w.rows().map((row) => row.kind), ['signing-started'], label);
        assert.equal(reply.error.code, 'payment_cancelled', label);
        assert.deepEqual(reports, [{ token: 'TEST', walletError: reply.error.message, walletErrorCode: 'payment_cancelled' }], label);
        assert.match(text, /This payment may have been sent/, text);
        assert.ok(log.includes(STOPPED_UNCLEAR), log);
        assert.doesNotMatch(text + log, /The price was not sent|Nothing was sent|Nothing was paid/, label);
        assert.deepEqual(buttons, ['Check this payment in your wallet'], label);
        assert.deepEqual(shared.notes(), ['dacs:payment:purchase'], label);
      } else {
        assert.equal(w.rows().at(-1).kind, label === 'confirm' ? 'confirm-unknown' : 'broadcast-withheld', label);
        assert.equal(reply.error.code, 'outcome_unknown', label);
        assert.equal(reply.error.cause, label === 'confirm' ? 'confirm_unknown' : 'payment_cancelled', label);
        assert.equal(reply.data.hash, w.signed.hash, label);
        const unknown = `Payment outcome unknown: the wallet may have sent transaction ${w.signed.hash}. It was not retried. Do not start another payment. Keep your order number: purchase.`;
        const expected = label === 'confirm' ? `${unknown} Use “Re-check DACS steps” to check again.` : unknown;
        assert.deepEqual(reports, [{ token: 'TEST', walletError: unknown, txHash: w.signed.hash }], label);
        assert.ok(text.includes(expected), text);
        assert.equal(text.includes('“Re-check DACS steps”'), label === 'confirm', text);
        assert.doesNotMatch(text + log, /The price was not sent|Nothing was sent|Nothing was paid/, label);
        assert.ok(!log.includes(STOPPED_UNCLEAR), log);
        assert.deepEqual(buttons, label === 'confirm' ? ['Re-check DACS steps'] : [], label);
        assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:purchase')), { nonce: 1, txHash: w.signed.hash }, label);
      }
    } finally {
      w.restore();
    }
  }
});

test('a browser that clears wallet storage mid-send or lacks strict durability keeps the warning once signing could have run', async (t) => {
  const TERMS_HASH = 'a'.repeat(64);
  const PAYMENT_UNKNOWN = 'Payment status: unknown. Do not pay again. You can ask to cancel; the cancel checks the wallet once more.';
  const NATIVE = { protocol: { stage: 'agreement-anchored', nativePayment: {} } };
  const DIRECT = { status: 'payment_handoff', verification: { outcome: 'no_transaction_reported' }, paymentStatus: PAYMENT_UNKNOWN };
  const UNCERTAIN = { status: 'payment_uncertain', verification: null, paymentStatus: PAYMENT_UNKNOWN };
  async function runPage(w, report) {
    const address = w.request.content.from, to = w.request.content.to, amountOs = w.request.content.amount;
    const domain = { mode: 'public-chain-read', network: w.binding.network, chainIdentity: w.binding.chainIdentity };
    const terms = { buyer: { wallet: address }, listing: { listingId: 'TEST', version: 1, contentHash: 'x' },
      seller: { claim: 'TEST-seller', payee: to }, price: { amount: '2.5', amountOs }, domain,
      network: w.binding.network, rail: 'demos-native:DEM', approvalExpiresAt: Date.now() + 100000 };
    const shared = tabStorage();
    w.shared = shared;
    saveApproval({ storage: shared, id: 'purchase', terms, termsHash: TERMS_HASH, address });
    const h = portalHarness({ status: 'approved', evidence: NATIVE }, async (path, _body, enrich) => {
      if (path.endsWith('/handoff')) return { ok: true, data: { ...enrich({ status: 'payment_handoff', evidence: NATIVE }), payload: w.request } };
      return { ok: true, data: enrich({ evidence: NATIVE, ...report }) };
    }, { auto: false, shared, approval: false, domain, fixture: { id: 'purchase', address, terms, termsHash: TERMS_HASH } });
    let reply = null;
    h.context.fakeProvider.writeProfile = () => w.session.getWriteProfile();
    h.context.fakeProvider.setRelayAccess = () => {};
    h.context.fakeProvider.request = async (req) => {
      const answer = await w.session.request(req);
      if (req.method === 'sendTransaction') reply = answer;
      return answer;
    };
    await h.start('purchase');
    const flow = h.document.getElementById('flow');
    await flow.querySelectorAll('button').find((button) => button.text === 'Send payment from wallet').fire('click');
    return { reply, text: flow.text, log: h.document.getElementById('log').text, shared };
  }
  const points = [
    ['relay signature step, before the key is used', (w, clear) => { w.phase = (p) => { if (p === 'signature') clear(); }; }, 'eb_persist_failed', true],
    ['relay refuses the signature step', (w, clear) => { w.phase = (p) => { if (p === 'signature') { clear(); return Response.json({ error: 'payment_cancelled' }, { status: 409 }); } }; }, 'payment_cancelled', false],
    ['right after the signature', (w, clear) => { w.afterSign = clear; }, 'eb_persist_failed', true],
    ['right after the signature, before the wallet hears of the close', (w, clear) => { w.afterSign = () => { clear(); }; }, 'outcome_unknown', true],
    ['node asked to confirm, answer good', (w, clear) => { w.confirm = clear; }, 'outcome_unknown', true],
    ['node asked to confirm, answer lost', (w, clear) => { w.confirm = () => { clear(); throw new Error('TEST lost'); }; }, 'outcome_unknown', true],
    ['relay refuses the broadcast', (w, clear) => { w.phase = (p) => { if (p === 'broadcast') { clear(); return Response.json({ error: 'payment_cancelled' }, { status: 409 }); } }; }, 'outcome_unknown', true],
    ['sent, answer lost', (w, clear) => { w.reply = (extra) => { if (extra === 'broadcastTx') { clear(); throw new TypeError('TEST reset'); } }; }, 'outcome_unknown', true],
    ['sent and accepted', (w, clear) => { w.reply = (extra) => { if (extra === 'broadcastTx') clear(); }; }, 'outcome_unknown', true],
  ];
  for (const [label, arrange, expectedCode, signed] of points) {
    for (const [serverName, report] of [['direct', DIRECT], ['uncertain', UNCERTAIN]]) {
      const w = await wallet(t, 'pay');
      try {
        arrange(w, () => {
          w.shared.removeItem('dacs:payment:purchase');
          w.indexedDB.data.delete(EFFECT_RECORDS_DB_NAME);
          return w.indexedDB.closeConnectionsAsBrowser();
        });
        const { reply, text, log } = await runPage(w, report);
        assert.equal(reply.error.code, expectedCode, `${label} (${serverName})`);
        assert.equal(w.inputs.length, signed ? 1 : 0, `${label} (${serverName})`);
        if (signed) {
          assert.doesNotMatch(text + log, /The price was not sent|Nothing was sent|Nothing was paid/, `${label} (${serverName})`);
          assert.match(text + log, /may have been sent|may have sent|Do not pay again/, `${label} (${serverName})`);
        } else {
          assert.match(text, /The price was not sent to the seller\. Recording the order may already have cost storage and network fees\. You can ask to cancel this purchase\./, `${label} (${serverName})`);
          assert.doesNotMatch(text + log, /may have been sent|Do not pay again/, `${label} (${serverName})`);
        }
      } finally {
        w.restore();
      }
    }
  }
  // A browser whose IndexedDB transactions are not strictly durable refuses with eb_durability_unavailable and keeps the warning.
  const w = await wallet(t, 'pay');
  try {
    w.session.lock();
    w.indexedDB = createFakeIndexedDb({ strictDurability: false });
    w.locks = createFakeLocks();
    w.session = await w.tab();
    const { reply, text, log } = await runPage(w, DIRECT);
    assert.equal(reply.error.code, 'eb_durability_unavailable');
    assert.equal(w.inputs.length, 0);
    assert.doesNotMatch(text + log, /The price was not sent|Nothing was sent|Nothing was paid/);
    assert.match(text + log, /may have been sent|Do not pay again/);
  } finally {
    w.restore();
  }
});

test('the page keeps the warning for unreadable records, same-lane concurrency and fence timeouts, and says nothing was sent when another tab works on another purchase', async (t) => {
  const TERMS_HASH = 'a'.repeat(64);
  const PAYMENT_UNKNOWN = 'Payment status: unknown. Do not pay again. You can ask to cancel; the cancel checks the wallet once more.';
  const NOT_SENT = 'The price was not sent to the seller. Recording the order may already have cost storage and network fees. You can ask to cancel this purchase. Keep your order number: purchase.';
  const NATIVE = { protocol: { stage: 'agreement-anchored', nativePayment: {} } };
  const DIRECT = { status: 'payment_handoff', verification: { outcome: 'no_transaction_reported' }, paymentStatus: PAYMENT_UNKNOWN };
  const holdPhases = (w, ...names) => {
    const held = Object.fromEntries(names.map((name) => [name, { reached: Promise.withResolvers(), go: Promise.withResolvers() }]));
    w.phase = async (phase) => { held[phase]?.reached.resolve(); await held[phase]?.go.promise; };
    return held;
  };
  const walletLock = (w) => `dacs-wallet-effects:${w.request.content.from}`, laneLock = (w) => `${walletLock(w)}:${w.lane}`;
  const isHeld = (w, name) => w.locks.request(name, { ifAvailable: true }, (lock) => lock === null);
  // The locks this page's tab waits for, in order; `reached` resolves when it asks for `name`. Another tab has its own view.
  function waitsFor(w, name) {
    const { promise: reached, resolve } = Promise.withResolvers(), names = [], { request } = w.locks;
    w.locks.request = (lock, options, callback) => {
      const answer = request(lock, options, callback);
      if (!options?.ifAvailable && lock.startsWith(walletLock(w))) { names.push(lock); if (lock === name) resolve(); }
      return answer;
    };
    return { reached, names };
  }
  async function warmConnect(w) {
    w.declined = true;
    try { assert.equal((await w.send()).error.code, 'user_rejected'); } finally { w.declined = false; }
  }
  async function separateTab(w) {
    const { indexedDB, journal, locks } = w, own = indexedDB.restart(), ownLocks = locks.tab();
    Object.assign(w, { indexedDB: own, journal: memoryAnchorJournal(), locks: ownLocks });
    const session = await w.tab();
    Object.assign(w, { indexedDB, journal, locks });
    return session;
  }
  async function openPage(w) {
    const address = w.request.content.from, to = w.request.content.to, amountOs = w.request.content.amount;
    const domain = { mode: 'public-chain-read', network: w.binding.network, chainIdentity: w.binding.chainIdentity };
    const terms = { buyer: { wallet: address }, listing: { listingId: 'TEST', version: 1, contentHash: 'x' },
      seller: { claim: 'TEST-seller', payee: to }, price: { amount: '2.5', amountOs }, domain,
      network: w.binding.network, rail: 'demos-native:DEM', approvalExpiresAt: Date.now() + 100000 };
    const shared = tabStorage();
    saveApproval({ storage: shared, id: 'purchase', terms, termsHash: TERMS_HASH, address });
    const h = portalHarness({ status: 'approved', evidence: NATIVE }, async (path, _body, enrich) => {
      if (path.endsWith('/handoff')) return { ok: true, data: { ...enrich({ status: 'payment_handoff', evidence: NATIVE }), payload: w.request } };
      return { ok: true, data: enrich({ evidence: NATIVE, ...DIRECT }) };
    }, { auto: false, shared, approval: false, domain, fixture: { id: 'purchase', address, terms, termsHash: TERMS_HASH } });
    let reply = null;
    h.context.fakeProvider.writeProfile = () => w.session.getWriteProfile();
    h.context.fakeProvider.setRelayAccess = () => {};
    h.context.fakeProvider.request = async (req) => {
      h.wallet.push(req);
      const answer = await w.session.request(req);
      if (req.method === 'sendTransaction') reply = answer;
      return answer;
    };
    await h.start('purchase');
    const flow = h.document.getElementById('flow');
    const click = () => flow.querySelectorAll('button').find((button) => button.text === 'Send payment from wallet').fire('click');
    return { click, shared, reply: () => reply, text: () => flow.text, log: () => h.document.getElementById('log').text,
      buttons: () => flow.querySelectorAll('button').map((button) => button.text), wallet: h.wallet };
  }
  function checkUnknownPage(page, label) {
    const text = page.text(), log = page.log();
    assert.match(text, /This payment may have been sent/, label);
    assert.ok(text.includes(PAYMENT_UNKNOWN), `${label}: ${text}`);
    assert.doesNotMatch(text + log, /The price was not sent|Nothing was sent|Nothing was paid|Send payment from wallet/, label);
    assert.deepEqual(page.buttons(), ['Check this payment in your wallet', 'Re-check DACS steps'], label);
    assert.deepEqual(JSON.parse(page.shared.getItem('dacs:payment:purchase')), { nonce: 1, txHash: null }, label);
  }

  // 1. Unreadable wallet history before signing answers hashless outcome_unknown and keeps the warning.
  const unreadable = await wallet(t, 'pay');
  try {
    unreadable.indexedDB.failReads();
    const page = await openPage(unreadable);
    await page.click();
    assert.deepEqual([page.reply().error.code, page.reply().data.state, page.reply().data.hash], ['outcome_unknown', 'unknown', undefined]);
    assert.deepEqual([unreadable.inputs, unreadable.posts], [[], []]);
    checkUnknownPage(page, 'unreadable history');
  } finally {
    unreadable.restore();
  }

  // 2. Another tab holding this payment's lane lock causes a decline here to answer unknown and keep the warning.
  const sameLane = await wallet(t, 'pay');
  try {
    await warmConnect(sameLane);
    const otherSession = await separateTab(sameLane);
    const { bind } = holdPhases(sameLane, 'bind');
    const other = sameLane.send(sameLane.effect, otherSession);
    await bind.reached.promise;
    sameLane.declined = true;
    const page = await openPage(sameLane);
    await page.click();
    assert.deepEqual([page.reply().error.code, page.reply().error.cause, page.reply().data.state], ['outcome_unknown', 'user_rejected', 'unknown']);
    checkUnknownPage(page, 'same-lane concurrent tab');
    sameLane.declined = false;
    bind.go.resolve();
    assert.equal((await other).success, true);
  } finally {
    sameLane.restore();
  }

  // 3. A fence-wait timeout answers outcome_unknown with cause tp1_fence_timeout and keeps the warning.
  const timedOut = await wallet(t, 'pay');
  try {
    await warmConnect(timedOut);
    const otherSession = await separateTab(timedOut);
    const { bind, signature } = holdPhases(timedOut, 'bind', 'signature');
    const other = timedOut.send(timedOut.effectFor('other'), otherSession);
    await bind.reached.promise;
    const page = await openPage(timedOut);
    // This purchase's own lane lock is free, so the page takes it; the wait that runs out is the one for the wallet's lock.
    const asked = waitsFor(timedOut, walletLock(timedOut));
    const pending = page.click();
    await Promise.race([asked.reached, pending.then(() => assert.fail('the page ended before it asked for the wallet'))]);
    assert.deepEqual(asked.names, [laneLock(timedOut), walletLock(timedOut)]);
    assert.equal(await isHeld(timedOut, laneLock(timedOut)), true);
    timedOut.clock.advance(FENCE_TIMEOUT_MS - 3000);
    bind.go.resolve();
    await signature.reached.promise;
    timedOut.clock.advance(3000);
    await pending;
    assert.deepEqual([page.reply().error.code, page.reply().error.cause, page.reply().data.state], ['outcome_unknown', 'tp1_fence_timeout', 'unknown']);
    checkUnknownPage(page, 'fence wait timeout');
    assert.equal(await isHeld(timedOut, laneLock(timedOut)), false, 'the lane lock is free again after the timeout');
    signature.go.resolve();
    assert.equal((await other).success, true);
  } finally {
    timedOut.restore();
  }

  // 3b. The same wait at this payment's own lane lock, which another tab holds, runs out with the same answer and warning.
  const laneTimedOut = await wallet(t, 'pay');
  try {
    await warmConnect(laneTimedOut);
    const otherSession = await separateTab(laneTimedOut);
    const { bind, signature } = holdPhases(laneTimedOut, 'bind', 'signature');
    const other = laneTimedOut.send(laneTimedOut.effect, otherSession);
    await bind.reached.promise;
    const page = await openPage(laneTimedOut);
    const asked = waitsFor(laneTimedOut, laneLock(laneTimedOut));
    const pending = page.click();
    await Promise.race([asked.reached, pending.then(() => assert.fail('the page ended before it asked for its lane'))]);
    laneTimedOut.clock.advance(FENCE_TIMEOUT_MS - 3000);
    bind.go.resolve();
    await signature.reached.promise;
    laneTimedOut.clock.advance(3000);
    await pending;
    assert.deepEqual(asked.names, [laneLock(laneTimedOut)], 'it never asked for the wallet');
    assert.deepEqual([page.reply().error.code, page.reply().error.cause, page.reply().data.state], ['outcome_unknown', 'tp1_fence_timeout', 'unknown']);
    checkUnknownPage(page, 'lane wait timeout');
    signature.go.resolve();
    assert.equal((await other).success, true);
    assert.deepEqual([laneTimedOut.inputs.length, await isHeld(laneTimedOut, laneLock(laneTimedOut))], [1, false], 'the other tab signed once and the lane lock is free again');
  } finally {
    laneTimedOut.restore();
  }

  // 4. Another tab working on a different purchase does not hold this payment's own lane lock, so a decline here proves nothing was sent.
  const otherPurchase = await wallet(t, 'pay');
  try {
    await warmConnect(otherPurchase);
    const otherSession = await separateTab(otherPurchase);
    const { bind } = holdPhases(otherPurchase, 'bind');
    const other = otherPurchase.send(otherPurchase.effectFor('other'), otherSession);
    await bind.reached.promise;
    otherPurchase.declined = true;
    const page = await openPage(otherPurchase);
    await page.click();
    assert.deepEqual([page.reply().error.code, page.reply().data], ['user_rejected', { lane: otherPurchase.lane, state: 'held' }]);
    assert.equal(page.text().split(NOT_SENT).length - 1, 1, page.text());
    assert.ok(!page.text().includes(PAYMENT_UNKNOWN) && !page.log().includes(PAYMENT_UNKNOWN));
    assert.doesNotMatch(page.text() + page.log(), /may have been sent|Do not pay again|Send payment from wallet/);
    assert.deepEqual(page.buttons(), []);
    assert.deepEqual(page.shared.notes(), []);
    assert.equal(page.wallet.filter((req) => req.method === 'readEffectHistory').length, 1);
    otherPurchase.declined = false;
    bind.go.resolve();
    assert.equal((await other).success, true);
  } finally {
    otherPurchase.restore();
  }
});
