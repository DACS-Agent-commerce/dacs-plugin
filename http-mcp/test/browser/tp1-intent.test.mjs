// Step-by-step signing and the one Start on the purchase page, by what the page knows of its wallet profile. The page runs
// on the minimal portal DOM, as served with the Start approval off (`plain`) and on (`hooked`); no browser is needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { tp1WireProfile } from '../../public/portal/tp1-profile.mjs';
import { databaseRows } from '../helpers/database-rows.mjs';
import { startHarness } from '../helpers/harness.mjs';
import { flush } from '../helpers/portal-auto-dom.mjs';
import { portalHarness } from '../helpers/portal-auto-harness.mjs';

const PAGES = ['plain', 'hooked'];
const wireProfile = tp1WireProfile();
const pending = { status: 'agreement_pending', evidence: { protocol: { stage: 'identity' } } };
const awaiting = { status: 'settled_verified', evidence: { protocol: { stage: 'awaiting-countersignature' } } };
const signRequest = { message: 'TEST presentation', agreementMessage: 'TEST Agreement', anchorMessage: 'TEST anchor', agreementHash: 'TEST', summary: {}, bundleMessage: 'TEST bundle', bundleHash: 'TEST' };
/** The server's answers to the step-by-step routes. */
const answer = async (path, _body, enrich) => ({ ok: true, data: /\/(identity|plan|request)$/.test(path) ? { signRequest } : enrich({ status: 'awaiting_approval', evidence: { protocol: { stage: 'agreed' } } }) });
const click = async (h, id) => { await h.document.getElementById('flow').querySelector(`button[id="${id}"]`).fire('click'); await flush(); };
const posts = (h) => h.requests.map(({ path }) => path.replace('/portal/api/purchase/TEST/', '')).filter((path) => path !== 'view');
const logged = (h) => h.document.getElementById('log').text;
const refused = /This purchase cannot be signed step by step|This page could not read its wallet profile/;

/** Pages that must not sign step by step: an unknown profile, SDK purchases on, or terms of an SDK purchase. */
const closed = [{ pageSdk: null }, { pageSdk: true }, { pageSdk: false, protocol: { wireProfile } }];

for (const page of PAGES) {
  test(`step-by-step Agreement signing refuses before any wallet prompt on an unknown page and for SDK purchase terms (${page})`, async () => {
    for (const options of closed) {
      const h = portalHarness(pending, answer, { page, ...options });
      await h.start();
      await click(h, 'dacs-sign-agreement');
      assert.match(logged(h), refused, JSON.stringify(options));
      assert.deepEqual([h.wallet, posts(h)], [[], []], JSON.stringify(options));
      // A plan that was saved already is not signed either.
      const saved = portalHarness({ ...pending, evidence: { protocol: { stage: 'agreement-signing' } } }, answer, { page, ...options });
      await saved.start();
      await click(saved, 'dacs-sign-agreement');
      assert.deepEqual(saved.wallet, []);
      assert.deepEqual(posts(saved), ['agreement/plan'], 'it read the saved plan and stopped');
    }
  });

  test(`the completion countersign on an SDK purchase refuses before the wallet and before the completion request, and fixture signatures are unchanged (${page})`, async () => {
    for (const options of closed) {
      const h = portalHarness(awaiting, answer, { page, ...options });
      await h.start();
      await click(h, 'dacs-countersign');
      assert.match(logged(h), refused, JSON.stringify(options));
      assert.deepEqual([h.wallet, posts(h)], [[], []], JSON.stringify(options));
    }
    const known = portalHarness(awaiting, answer, { page });
    await known.start();
    await click(known, 'dacs-countersign');
    assert.deepEqual(known.wallet.map(({ params }) => params[0]), [signRequest.bundleMessage, signRequest.anchorMessage]);
    assert.deepEqual(posts(known), ['completion/request', 'completion/countersign']);
    const purchase = structuredClone(pending);
    const agreement = portalHarness(purchase, async (path, body, enrich) => {
      const reply = await answer(path, body, enrich);
      if (path.endsWith('/agreement/plan')) purchase.evidence.protocol.stage = 'agreement-signing';
      return reply;
    }, { page });
    await agreement.start();
    await click(agreement, 'dacs-sign-agreement');
    assert.deepEqual(agreement.wallet.map(({ params }) => params[0]), [signRequest.message, signRequest.agreementMessage, signRequest.anchorMessage]);
    assert.deepEqual(posts(agreement), ['agreement/identity', 'agreement/plan', 'agreement/sign']);
  });

  test(`a page whose wallet profile could not be read refuses the start before the dialog (${page})`, async () => {
    const boot = async (profile) => {
      const h = portalHarness(pending, async (path, body, enrich) => (path.endsWith('/embedded-wallet/profile') ? profile : answer(path, body, enrich)), { page, pageSdk: 'boot' });
      await vm.runInContext('detectSimulatedProfile()', h.context);
      return h;
    };
    for (const profile of [{ ok: false, data: { writes: 'off' } }, { ok: true, brokenJson: true }, { ok: true, data: null }, { ok: true, data: {} }, { ok: true, data: { writes: 'testnet-tp1' } }, { ok: true, data: { writes: 'on' } }]) {
      const h = await boot(profile);
      assert.equal(vm.runInContext('pageSdk', h.context), null, JSON.stringify(profile));
      await h.start();
      await click(h, 'dacs-sign-agreement');
      assert.deepEqual([h.wallet, posts(h).filter((path) => path.startsWith('agreement'))], [[], []]);
    }
    for (const writes of ['off', 'simulated-loopback']) {
      assert.equal(vm.runInContext('pageSdk', (await boot({ ok: true, data: { writes } })).context), false);
    }
  });

  test(`the page hands what it knows of its profile to the wallet it opens (${page})`, async () => {
    for (const pageSdk of [null, false]) {
      const h = portalHarness(pending, async () => ({ ok: true, data: { writes: 'off' } }), { page, pageSdk }), opened = [];
      h.context.load = async () => ({ openEmbeddedWallet: async (_root, options) => { opened.push(options); return { ready: Promise.resolve(), destroy() {} }; } });
      await vm.runInContext('useEmbeddedWallet()', h.context);
      assert.deepEqual(opened.map(({ sdk }) => sdk), [pageSdk]);
    }
  });

  test(`useEmbeddedWallet waits for the boot profile read and leaves the wallet closed after a failed read (${page})`, async () => {
    // Boot race: opening while detectSimulatedProfile is still pending waits for it before taking pageSdk.
    let release, calls = 0;
    const held = new Promise((resolve) => { release = resolve; });
    const racing = portalHarness(pending, async () => { if (++calls === 1) await held; return { ok: true, data: { writes: 'off' } }; }, { page, pageSdk: 'boot' }), opened = [];
    racing.context.load = async () => ({ openEmbeddedWallet: async (_root, options) => { opened.push(options); return { ready: Promise.resolve(), destroy() {} }; } });
    const boot = vm.runInContext('detectSimulatedProfile()', racing.context);
    const opening = vm.runInContext('useEmbeddedWallet()', racing.context);
    await flush();
    assert.deepEqual(opened, []);
    release();
    await Promise.all([boot, opening]);
    assert.deepEqual(opened.map(({ sdk }) => sdk), [false]);
    // Failed boot read: even if a later profile fetch succeeds, the wallet stays closed with the present message.
    for (const first of [{ ok: false, data: { writes: 'off' } }, { ok: true, brokenJson: true }, { ok: true, data: {} }, { ok: true, data: { testnet: { profile: 'held', network: 'demos-testnet' } } }]) {
      let n = 0;
      const h = portalHarness(pending, async () => (++n === 1 ? first : { ok: true, data: { writes: 'off' } }), { page, pageSdk: 'boot' }), got = [];
      h.context.load = async () => ({ openEmbeddedWallet: async (_root, options) => { got.push(options); return { ready: Promise.resolve(), destroy() {} }; } });
      await vm.runInContext('detectSimulatedProfile()', h.context);
      await assert.rejects(vm.runInContext('useEmbeddedWallet()', h.context));
      assert.deepEqual(got, []);
      assert.equal(h.document.getElementById('embedded-choice').hidden, false);
      assert.equal(h.document.getElementById('wallet-status').textContent, 'The experimental embedded wallet could not be loaded on this page.');
    }
  });
}

test('the hooked start branch is reached before the step-by-step refusal', async () => {
  for (const options of closed) {
    const h = portalHarness(pending, answer, { page: 'hooked', ...options }), calls = [];
    h.context.spy = { covers: ({ terms }) => { calls.push(['covers', terms.protocol?.wireProfile]); return true; }, run: async ({ id }) => { calls.push(['run', id]); return { status: 'agreement_pending', evidence: {} }; } };
    vm.runInContext('startIntent=spy', h.context);
    await h.start();
    await click(h, 'dacs-sign-agreement');
    assert.deepEqual(calls, [['covers', options.protocol?.wireProfile], ['run', 'TEST']]);
    assert.doesNotMatch(logged(h), refused);
    assert.deepEqual(h.wallet, []);
  }
});

test('with SDK purchases off, no signing step of the page reaches the wallet and the server changes no row, with intent approval off and on', async (t) => {
  for (const env of [{}, { DACS_INTENT_APPROVAL: 'on' }]) {
    const server = await startHarness({ env });
    t.after(() => server.close());
    const before = databaseRows(server.app.db), page = env.DACS_INTENT_APPROVAL ? 'hooked' : 'plain';
    const steps = [['identity', pending, 'dacs-sign-agreement', ['agreement/identity']], ['saved plan', { ...pending, evidence: { protocol: { stage: 'agreement-signing' } } }, 'dacs-sign-agreement', ['agreement/plan']],
      ['completion', awaiting, 'dacs-countersign', ['completion/request']]];
    for (const [step, view, button, asked] of steps) {
      const answers = [];
      // The page's view is scripted, because this server has no purchase; every other request goes to the server.
      const h = portalHarness(view, async (path, body, enrich) => {
        const response = await fetch(server.origin + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.origin }, body: JSON.stringify(body) });
        const data = await response.json();
        if (path.endsWith('/embedded-wallet/profile')) assert.equal(data.writes, 'off');
        else answers.push([path.replace('/portal/api/purchase/TEST/', ''), response.status, data.error]);
        return { ok: response.ok, status: response.status, data: response.ok ? data : { ...enrich({}), ...data } };
      }, { page, pageSdk: 'boot' });
      await vm.runInContext('detectSimulatedProfile()', h.context);
      assert.notEqual(vm.runInContext('pageSdk', h.context), true, step);
      await h.start();
      await h.document.getElementById('flow').querySelector(`button[id="${button}"]`).fire('click');
      assert.deepEqual([h.wallet, answers], [[], asked.map((path) => [path, 409, 'sdk_purchases_off'])], `${step} (${page})`);
    }
    assert.equal(databaseRows(server.app.db), before);
  }
});

test('the served page loads the profile module and its record with intent approval off and on', async (t) => {
  for (const env of [{}, { DACS_INTENT_APPROVAL: 'on' }]) {
    const h = await startHarness({ env });
    t.after(() => h.close());
    const seen = new Map(), queue = ['/portal/assets/portal.js', ...(env.DACS_INTENT_APPROVAL ? ['/portal/assets/intent/start.mjs'] : [])];
    while (queue.length) {
      const path = queue.pop();
      if (seen.has(path)) continue;
      const response = await fetch(h.origin + path), body = await response.text();
      seen.set(path, response.status);
      if (path.includes('demos-runtime')) continue; // the bundled wallet SDK imports nothing of the page
      // A served module takes the first arm of `inBrowser ? import(...) : import(...)`; the second is for a run from files.
      const loaded = body.replace(/inBrowser \? (import\('[^']+'\)) : import\('[^']+'\)/g, '$1');
      for (const [, name] of loaded.matchAll(/(?:from |import\()'((?:\.{1,2}|\/portal\/assets)\/[^']+)'/g)) queue.push(new URL(name, h.origin + path).pathname);
    }
    for (const name of ['tp1-profile.mjs', 'tp1-identity-record.mjs', 'seller-session-delegation.mjs']) assert.equal(seen.get(`/portal/assets/${name}`), 200, name);
    assert.deepEqual([...seen].filter(([, status]) => status !== 200), []);
  }
});
