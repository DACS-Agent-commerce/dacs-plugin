// Browser tests of the served recovery stage for an empty wallet history. Each test gives the history and the retirement reply itself.
import { purchasePathHeld } from '../../src/sdk/purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const [
  { createCleanupStack, launchTestChrome, openRecordedPage },
  { switchOnHarness },
  { testClock },
] = await Promise.all([
  import('../helpers/embedded-wallet-fixtures.mjs'),
  import('../helpers/switch-on-world.mjs'),
  import('../helpers/relay-world.mjs'),
]);

const EXPECTED_MESSAGES = {
  readback_only: "The state of this purchase's Agreement creation has not been verified. Nothing was signed or sent now.",
  'pending-retirement': 'The request to create this Agreement is awaiting retirement. Nothing was signed or sent now.',
  retired: 'The request to create this Agreement has been retired. Nothing was signed or sent now.',
};
const SAMPLE_SCOPE = { agreementHash: 'b2'.repeat(32), approvalRevision: `start:${'c3'.repeat(32)}` };
const SAMPLE_DESCRIPTOR = {
  operationId: 'pur_ret_1',
  deliveryId: 'del_ret_1',
  requestHash: 'd4'.repeat(32),
  request: JSON.stringify({ kind: 'create', transaction: { content: { nonce: 1 } } }),
  kind: 'agreement-create',
  agreementHash: SAMPLE_SCOPE.agreementHash,
  approvalRevision: SAMPLE_SCOPE.approvalRevision,
  journalCapability: 'J'.repeat(43),
  relayCapabilities: [{ capability: 'R'.repeat(43), expiresAt: '2026-12-24T12:00:00.000Z' }],
  confirmation: null,
};

async function openRetireBrowser(t) {
  assert.equal(purchasePathHeld(), true);
  const cleanups = createCleanupStack();
  t.after(() => cleanups.run());
  const clock = testClock();
  const { h } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on' }, appOptions: { now: clock.now } });
  const launched = await launchTestChrome(cleanups);
  const { page, requests, consoleErrors } = await openRecordedPage(launched.browser, cleanups);
  await page.route('**/*', (route) => (new URL(route.request().url()).origin === h.origin ? route.continue() : route.abort()));
  const res = await page.goto(`${h.origin}/portal/assets/embedded-wallet/index.html`);
  assert.equal(res.status(), 200);
  const base = `${h.origin}/portal/assets`;
  const setup = await page.evaluate(async ({ base, initialMs }) => {
    const [stageMod, { createIntentGate }, { createApprovalController }, { createSdkWalletSession }, { Demos, validateMnemonic }, { createDescriptorStore }, { boundedJson }] = await Promise.all([
      import(`${base}/intent/create-stage.mjs`),
      import(`${base}/intent/gate.mjs`),
      import(`${base}/embedded-wallet/approval.mjs`),
      import(`${base}/embedded-wallet/sdk-provider.mjs`),
      import(`${base}/embedded-wallet/demos-runtime.mjs`),
      import(`${base}/agreement-create-descriptor.mjs`),
      import(`${base}/embedded-wallet/bounded-http.mjs`),
    ]);
    window.__clockMs = initialMs;
    const controller = createApprovalController(document.body, { timeoutMs: 30_000 });
    const gate = createIntentGate({ approve: controller.approve, now: () => window.__clockMs });
    const session = createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, approve: gate.approve });
    gate.attach(session);
    const account = await session.create();
    const descriptors = createDescriptorStore({ indexedDB: window.indexedDB });
    window.__ret = {
      createStage5: stageMod.createStage5,
      createEffectLane: stageMod.createEffectLane,
      gate, controller, session, descriptors, boundedJson,
      address: account.address,
    };
    return { address: account.address };
  }, { base, initialMs: clock.now() });
  return { h, clock, page, requests, consoleErrors, ...setup };
}

test('an empty history sends one retire request with the capability of the saved descriptor, and a pending reply keeps the descriptor', async (t) => {
  const { page, clock, address } = await openRetireBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor }) => {
    const { createStage5, createEffectLane, gate, descriptors, boundedJson } = window.__ret;
    await descriptors.commit(descriptor);
    window.__retirePosts = [];
    const stage5 = createStage5({
      descriptors,
      makeJournal: () => { throw new Error('no journal'); },
      boundedJson: (url, opts) => boundedJson(url, {
        ...opts,
        fetchImpl: async (u, init) => {
          window.__retirePosts.push({ url: u, headers: init.headers, body: init.body });
          return new Response(JSON.stringify({ retirement: { state: 'pending-retirement' } }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      }),
      session: { readCreateHistory: async (id) => ({ lane: createEffectLane(id), identity: null, hash: null, records: [] }) },
      now: () => window.__clockMs,
    });
    window.__resP = stage5({ id: descriptor.operationId, token: 'tok', address, gate, api: () => {}, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: descriptor.deliveryId, state: 'claimed' } } }, recovery: true });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  assert.ok((await dialog.innerText()).includes(EXPECTED_MESSAGES['pending-retirement']));
  await dialog.getByRole('button', { name: 'Close' }).click();
  const out = await page.evaluate(async () => ({ ans: await window.__resP, posts: window.__retirePosts, saved: await window.__ret.descriptors.read('pur_ret_1') }));
  assert.deepStrictEqual(out.ans, { kind: 'recovery', answer: 'pending-retirement', code: null, scope: SAMPLE_SCOPE, recheck: false });
  assert.equal(out.posts.length, 1);
  assert.equal(out.posts[0].headers['x-dacs-create-journal'], SAMPLE_DESCRIPTOR.journalCapability);
  assert.equal(out.posts[0].body, '{"hash":null,"history":[],"token":"tok"}');
  assert.deepEqual(out.saved, SAMPLE_DESCRIPTOR);
});

test('a zero-record history answer with an identity or a hash is shown read-only and is never retired', async (t) => {
  const { page, clock, address } = await openRetireBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  for (const badHistory of [
    { identity: { operationId: 'pur_ret_1', pinVersion: 'pin-v1', approvalRevision: SAMPLE_SCOPE.approvalRevision }, hash: null },
    { identity: null, hash: 'a1'.repeat(32) },
  ]) {
    await page.evaluate(async ({ address, wireIso, descriptor, badHistory }) => {
      const { createStage5, createEffectLane, gate, descriptors } = window.__ret;
      await descriptors.commit(descriptor);
      window.__retirePosts = 0;
      window.__resP = createStage5({
        descriptors,
        makeJournal: () => {},
        boundedJson: () => { window.__retirePosts++; throw new Error('must not POST retire'); },
        session: { readCreateHistory: async (id) => ({ lane: createEffectLane(id), ...badHistory, records: [] }) },
        now: () => window.__clockMs,
      })({ id: descriptor.operationId, token: 'tok', address, gate, api: () => {}, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: descriptor.deliveryId, state: 'claimed' } } }, recovery: true });
    }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, badHistory });
    const dialog = page.getByRole('dialog', { name: 'Information' });
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Close' }).click();
    const out = await page.evaluate(async () => ({ ans: await window.__resP, posts: window.__retirePosts, saved: await window.__ret.descriptors.read('pur_ret_1') }));
    assert.deepStrictEqual(out.ans, { kind: 'recovery', answer: 'readback_only', code: 'history_malformed', scope: SAMPLE_SCOPE, recheck: false });
    assert.equal(out.posts, 0);
    assert.deepEqual(out.saved, SAMPLE_DESCRIPTOR);
  }
});

test('a retired reply after one history read removes the descriptor and shows its sentence, the scope and one Close button', async (t) => {
  const { page, clock, address } = await openRetireBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor }) => {
    const { createStage5, createEffectLane, gate, descriptors, boundedJson } = window.__ret;
    await descriptors.commit(descriptor);
    window.__sessionLog = [];
    const stage5 = createStage5({
      descriptors,
      makeJournal: () => { throw new Error('no journal'); },
      boundedJson: (url, opts) => boundedJson(url, {
        ...opts,
        fetchImpl: async () => new Response(JSON.stringify({ retirement: { state: 'retired' } }), { status: 200, headers: { 'content-type': 'application/json' } }),
      }),
      session: {
        readCreateHistory: async (id) => {
          window.__sessionLog.push({ method: 'readEffectHistory', params: [{ lane: createEffectLane(id) }] });
          return { lane: createEffectLane(id), identity: null, hash: null, records: [] };
        },
      },
      now: () => window.__clockMs,
    });
    window.__resP = stage5({ id: descriptor.operationId, token: 'tok', address, gate, api: () => {}, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: descriptor.deliveryId, state: 'claimed' } } }, recovery: true });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  const text = await dialog.innerText();
  assert.ok(text.includes(EXPECTED_MESSAGES.retired));
  assert.ok(text.includes(`Agreement: ${SAMPLE_SCOPE.agreementHash} (${SAMPLE_SCOPE.approvalRevision})`));
  assert.doesNotMatch(text, /\bfree\b|unlock|sign again|new signature/i);
  assert.equal(await dialog.getByRole('button').count(), 1);
  assert.equal(await dialog.getByRole('button', { name: 'Close' }).count(), 1);
  await dialog.getByRole('button', { name: 'Close' }).click();
  const out = await page.evaluate(async () => ({ ans: await window.__resP, log: window.__sessionLog, saved: await window.__ret.descriptors.read('pur_ret_1') }));
  assert.deepStrictEqual(out.ans, { kind: 'recovery', answer: 'retired', code: null, scope: SAMPLE_SCOPE, recheck: false });
  assert.deepEqual(out.log, [{ method: 'readEffectHistory', params: [{ lane: '["create","pur_ret_1"]' }] }]);
  assert.equal(out.saved, null);
});

test('a pending reply keeps the descriptor, and a retired reply removes it before the dialog opens, also after a removal that failed', async (t) => {
  const { page, clock, address } = await openRetireBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor }) => {
    const { createStage5, createEffectLane, gate, descriptors, boundedJson } = window.__ret;
    await descriptors.commit(descriptor);
    window.__order = [];
    let state = 'pending-retirement';
    let failRemove = false;
    const watchedGate = Object.freeze({ ...gate, openReadbackOnly: (n) => { window.__order.push('openReadbackOnly'); return gate.openReadbackOnly(n); } });
    const watchedDescriptors = {
      read: (id) => descriptors.read(id),
      remove: async (id, proof) => {
        window.__order.push('remove');
        if (failRemove) throw Object.assign(new Error('remove failed'), { code: 'descriptor_unavailable' });
        return descriptors.remove(id, proof);
      },
    };
    const stage5 = createStage5({
      descriptors: watchedDescriptors,
      makeJournal: () => {},
      boundedJson: (url, opts) => boundedJson(url, {
        ...opts,
        fetchImpl: async () => { window.__order.push(`retire:${state}`); return new Response(JSON.stringify({ retirement: { state } }), { status: 200, headers: { 'content-type': 'application/json' } }); },
      }),
      session: { readCreateHistory: async (id) => ({ lane: createEffectLane(id), identity: null, hash: null, records: [] }) },
      now: () => window.__clockMs,
    });
    const run = () => stage5({ id: descriptor.operationId, token: 'tok', address, gate: watchedGate, api: () => {}, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: descriptor.deliveryId, state: 'claimed' } } }, recovery: true });
    window.__set = (nextState, nextFail) => { state = nextState; failRemove = nextFail; window.__order = []; };
    window.__run = run;
    window.__p1 = run();
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  const r1 = await page.evaluate(async () => ({ ans: await window.__p1, order: window.__order, saved: await window.__ret.descriptors.read('pur_ret_1') }));
  assert.equal(r1.ans.answer, 'pending-retirement');
  assert.deepEqual(r1.order, ['retire:pending-retirement', 'openReadbackOnly']);
  assert.deepEqual(r1.saved, SAMPLE_DESCRIPTOR);

  // Retired with failed remove keeps answer and keeps descriptor for retry.
  await page.evaluate(() => { window.__set('retired', true); window.__p2 = window.__run(); });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  const r2 = await page.evaluate(async () => ({ ans: await window.__p2, order: window.__order, saved: await window.__ret.descriptors.read('pur_ret_1') }));
  assert.equal(r2.ans.answer, 'retired');
  assert.deepEqual(r2.order, ['retire:retired', 'remove', 'openReadbackOnly']);
  assert.deepEqual(r2.saved, SAMPLE_DESCRIPTOR);

  // Next recovery removes descriptor before dialog opens.
  await page.evaluate(() => { window.__set('retired', false); window.__p3 = window.__run(); });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  const r3 = await page.evaluate(async () => ({ ans: await window.__p3, order: window.__order, saved: await window.__ret.descriptors.read('pur_ret_1') }));
  assert.equal(r3.ans.answer, 'retired');
  assert.deepEqual(r3.order, ['retire:retired', 'remove', 'openReadbackOnly']);
  assert.equal(r3.saved, null);
});

test('a malformed or refused retirement reply keeps the descriptor and gives its code', async (t) => {
  const { page, clock, address } = await openRetireBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  const cases = [
    [200, JSON.stringify({ retirement: { state: 'unknown' } }), 'retire_malformed'],
    [200, JSON.stringify({ retirement: { state: 'retired' }, extra: 1 }), 'bounded_shape'],
    [200, JSON.stringify({ retirement: { state: 'retired', extra: 1 } }), 'bounded_shape'],
    [200, '<html>bad reply</html>', 'bounded_malformed'],
    [409, '<html>bad reply</html>', 'bounded_malformed'],
    [409, JSON.stringify({ error: 'journal_locked' }), 'journal_locked'],
    [409, JSON.stringify({}), 'bounded_shape'],
    [409, JSON.stringify({ error: 1 }), 'bounded_shape'],
    [409, JSON.stringify({ error: 'unsafe error text' }), 'retire_refused'],
  ];
  for (const [status, body, expectedCode] of cases) {
    await page.evaluate(async ({ address, wireIso, descriptor, status, body }) => {
      const { createStage5, createEffectLane, gate, descriptors, boundedJson } = window.__ret;
      await descriptors.commit(descriptor);
      window.__removes = 0;
      window.__resP = createStage5({
        descriptors: { read: (id) => descriptors.read(id), remove: () => { window.__removes++; } },
        makeJournal: () => {},
        boundedJson: (url, opts) => boundedJson(url, {
          ...opts,
          fetchImpl: async () => new Response(body, { status, headers: { 'content-type': 'application/json' } }),
        }),
        session: { readCreateHistory: async (id) => ({ lane: createEffectLane(id), identity: null, hash: null, records: [] }) },
        now: () => window.__clockMs,
      })({ id: descriptor.operationId, token: 'tok', address, gate, api: () => {}, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: descriptor.deliveryId, state: 'claimed' } } }, recovery: true });
    }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, status, body });
    const dialog = page.getByRole('dialog', { name: 'Information' });
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Close' }).click();
    const out = await page.evaluate(async () => ({ ans: await window.__resP, removes: window.__removes, saved: await window.__ret.descriptors.read('pur_ret_1') }));
    assert.deepStrictEqual(out.ans, { kind: 'recovery', answer: 'readback_only', code: expectedCode, scope: SAMPLE_SCOPE, recheck: false });
    assert.equal(out.removes, 0);
    assert.deepEqual(out.saved, SAMPLE_DESCRIPTOR);
  }
});

test('after a pending and a retired reply a third recovery finds no descriptor and sends no retire request', async (t) => {
  const { page, clock, address } = await openRetireBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor }) => {
    const { createStage5, createEffectLane, gate, descriptors, boundedJson } = window.__ret;
    await descriptors.commit(descriptor);
    let state = 'pending-retirement';
    window.__posts = 0;
    const stage5 = createStage5({
      descriptors,
      makeJournal: () => {},
      boundedJson: (url, opts) => boundedJson(url, {
        ...opts,
        fetchImpl: async () => {
          window.__posts++;
          return new Response(JSON.stringify({ retirement: { state } }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      }),
      session: { readCreateHistory: async (id) => ({ lane: createEffectLane(id), identity: null, hash: null, records: [] }) },
      now: () => window.__clockMs,
    });
    window.__answerRetired = () => { state = 'retired'; };
    window.__run = () => stage5({ id: descriptor.operationId, token: 'tok', address, gate, api: () => {}, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: descriptor.deliveryId, state: 'claimed' } } }, recovery: true });
    window.__p1 = window.__run();
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  assert.equal((await page.evaluate(() => window.__p1)).answer, 'pending-retirement');

  await page.evaluate(() => { window.__answerRetired(); window.__p2 = window.__run(); });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  assert.equal((await page.evaluate(() => window.__p2)).answer, 'retired');

  // Third browser recovery stops at descriptor_missing with zero additional POSTs.
  await page.evaluate(() => { window.__p3 = window.__run(); });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  const third = await page.evaluate(async () => ({ ans: await window.__p3, posts: window.__posts, saved: await window.__ret.descriptors.read('pur_ret_1') }));
  assert.deepStrictEqual(third.ans, { kind: 'recovery', answer: 'readback_only', code: 'descriptor_missing', scope: null, recheck: false });
  assert.equal(third.posts, 2);
  assert.equal(third.saved, null);
});
