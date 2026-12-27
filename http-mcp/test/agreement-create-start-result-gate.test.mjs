// Timing, ownership and object-identity guarantees between the purchase page's Start hook, runStart, the intent gate and the
// Agreement creation stage: while the stage's result is held back, the gate stays open and finishes once only afterwards; the
// exact frozen stage result comes back unchanged; and a late answer from a dropped or superseded Start does nothing.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const [
  { canonicalize, sha256Hex },
  { boundedJson },
  { createAgreementCreateJournal },
  { createDescriptorStore },
  { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD },
  { sellerTextLine },
  { createStage5 },
  { createIntentGate },
  { runStart },
  { transport: tp1Transport },
  { createFakeClock },
  { validateMnemonic },
  { createDirectDriver, createSdkWalletSession, EmbeddedWalletError },
  { openServedPage, signedAnswers, start },
  { deferred, mountHookedPurchasePage, observeGate, observeStage5 },
] = await Promise.all([
  import('@kynesyslabs/dacs'),
  import('../public/portal/embedded-wallet/bounded-http.mjs'),
  import('../public/portal/agreement-create-journal.mjs'),
  import('../public/portal/agreement-create-descriptor.mjs'),
  import('../public/portal/seller-session-delegation.mjs'),
  import('../public/portal/seller-text.mjs'),
  import('../public/portal-intent/create-stage.mjs'),
  import('../public/portal-intent/gate.mjs'),
  import('../public/portal-intent/start-flow.mjs'),
  import('./helpers/portal-tp1.mjs'),
  import('./helpers/wallet-fence-doubles.mjs'),
  import('../public/portal/embedded-wallet/demos-runtime.mjs'),
  import('./helpers/create-journal-driver.mjs'),
  import('./helpers/served-start.mjs'),
  import('./helpers/agreement-request-start.mjs'),
]);

const flush = () => new Promise((resolve) => setImmediate(resolve));
const waitForReach = (reached, clicking, page) => Promise.race([
  reached.promise,
  clicking.then(() => { throw new Error(`click settled before hold was reached; page log: ${page.log()}`); }),
]);
const FORWARD_KEYS = ['address', 'api', 'gate', 'id', 'origin', 'start', 'token', 'view'];
const RECOVERY_KEYS = ['address', 'api', 'gate', 'id', 'origin', 'recovery', 'start', 'token', 'view'];
const RECOVERY_ANSWER = { kind: 'recovery', answer: 'readback_only', code: 'descriptor_missing', scope: null, recheck: false };
const anotherJob = (p) => ({ jobId: p.input.view.terms.protocol.jobId.replace(/.$/, (last) => (last === '0' ? '1' : '0')) });

// Gives a seeded purchase the pinned chainIdentity that a real prepared purchase stores in terms.domain, and re-issues
// its server Start so the Start's termsHash matches the updated row.
function bindPurchaseDomain(d, p) {
  p.input.view.terms.domain = { ...p.input.view.terms.domain, chainIdentity: TP1_IDENTITY_RECORD.chainIdentity };
  p.input.view.termsHash = sha256Hex(canonicalize(p.input.view.terms));
  d.h.app.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?')
    .run(JSON.stringify(p.input.view.terms), p.input.view.termsHash, p.id);
  d.h.app.db.prepare('UPDATE agreement_create_deliveries SET terms_hash = ? WHERE operation_id = ?')
    .run(p.input.view.termsHash, p.id);
  const { starts } = d.ports, { get, current, restarted } = starts;
  const issued = starts.issue(d.h.app.services.ops.get(d.accountId, p.id), d.address);
  // The scripted Start arrived in this process and reached the signed resume for these terms.
  const liveStart = Object.freeze({ ...issued, stage: 'sign', resume: 'signed' });
  const signed = record => record === issued ? liveStart : record;
  starts.get = id => signed(get(id));
  starts.current = id => signed(current(id));
  starts.restarted = operation => restarted(operation) && !(current(operation.id) === issued
    && operation.termsHash === issued.termsHash && issued.expiresAt > d.clock.now());
  p.liveStart = liveStart;
  p.input.start.intent = { id: liveStart.id, expiresAt: new Date(liveStart.expiresAt).toISOString() };
  return p;
}

// Builds a real wallet session, real intent gate, real stage5 and real hooked page over driver `d`, with pass-through
// observers on the gate, stage5 and startIntent.run.
async function openObservedPage(t, d, p, { onResult = null, onDialog = null, onFetch = null, answers = undefined, injectStage5 = true } = {}) {
  bindPurchaseDomain(d, p);
  const events = [];
  const dialogs = [];
  const rawGate = createIntentGate({
    approve: async (req) => {
      dialogs.push(req);
      req.onShown?.();
      if (onDialog) return onDialog(req);
      return true;
    },
    checkDelegation: checkSellerSessionDelegation,
    sameWireProfile,
    tp1IdentityRecord: TP1_IDENTITY_RECORD,
    now: () => d.clock.now(),
  });
  const observedGate = observeGate(rawGate, events);
  const session = createSdkWalletSession({
    DemosCtor: rawGate.fenceSdk(d.DriverDemos, EmbeddedWalletError),
    validateMnemonic,
    approve: rawGate.approve,
    transactionTransport: tp1Transport(d.publicOrigin),
    indexedDB: d.indexedDB,
    locks: d.locks.tab(),
    clock: createFakeClock(),
  });
  t.after(() => session.lock());
  rawGate.attach(session);
  await session.importMnemonic(d.mnemonic);

  const facade = Object.freeze({
    request: (args, opts) => session.request(args, opts),
    setRelayAccess: (capability) => session.setRelayAccess(capability),
    bindCreateJournal(adapter, purchaseId) {
      const binding = session.bindCreateJournal(rawGate.fenceJournal(adapter, EmbeddedWalletError), purchaseId);
      try { adapter.useLane(binding.lane); } catch (error) { binding.unbind(); throw error; }
      return binding;
    },
  });
  const rawStage5 = createStage5({
    descriptors: createDescriptorStore({ indexedDB: d.indexedDB }),
    makeJournal: createAgreementCreateJournal,
    boundedJson,
    session: facade,
    now: () => d.clock.now(),
  });
  const observedStage = observeStage5(rawStage5, { events, onResult });

  const baseFetch = globalThis.fetch;
  const scripts = new Map();
  const useAnswers = answers === undefined ? signedAnswers(p, d.ports.delivery.forOperation(p.id)) : answers;
  if (useAnswers) {
    const base = `/portal/api/purchase/${p.id}/intent`;
    if (useAnswers.start) scripts.set(`${base}/start`, useAnswers.start);
    if (useAnswers.sign) scripts.set(`${base}/sign`, useAnswers.sign);
  }
  const routedFetch = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input), globalThis.location);
    if (onFetch) {
      const custom = await onFetch(url.pathname, input, init, () => (scripts.has(url.pathname) ? Response.json(scripts.get(url.pathname)) : baseFetch(input, init)));
      if (custom !== undefined) return custom;
    }
    return scripts.has(url.pathname) ? Response.json(scripts.get(url.pathname)) : baseFetch(input, init);
  };
  globalThis.fetch = routedFetch;
  t.after(() => { globalThis.fetch = baseFetch; });

  const runResults = [];
  const startIntent = {
    covers: () => true,
    async run(args) {
      events.push(['run:enter', args.id]);
      const value = await runStart({
        id: args.id, token: args.token, address: args.address, gate: observedGate.gate, api: args.api,
        origin: d.publicOrigin, sdk: true, boundedJson, sellerTextLine,
        stage5: injectStage5 ? observedStage.stage5 : null,
        recheck: injectStage5 ? args.recheck : null, log: args.log, now: () => d.clock.now(),
      });
      events.push(['run:resolved', value]);
      runResults.push(value);
      return value;
    },
  };
  const page = await mountHookedPurchasePage({ id: p.id, token: p.token, address: d.address, session, startIntent, fetchImpl: routedFetch });
  return { page, events, dialogs, observedGate, observedStage, runResults, session, scripts, startIntent };
}

test('while a forward stage result is held back, the gate stays open and finishes once only afterwards with the identical frozen result', async (t) => {
  const d = await createDirectDriver(t), p = await d.seedPurchase();
  const reached = deferred(), release = deferred();
  const w = await openObservedPage(t, d, p, {
    onResult: async () => { reached.resolve(); await release.promise; },
  });
  const beforeNodes = w.page.nodes();
  assert.equal(w.observedStage.calls.length, 0, 'loading the page does not call stage5');

  const clicking = w.page.clickStart();
  await waitForReach(reached, clicking, w.page);
  await flush();

  // While the stage's result is held back: gate is still active, finish has not run, and the page has not dispatched.
  assert.equal(w.observedStage.calls.length, 1);
  const [call] = w.observedStage.calls;
  assert.deepEqual(call.keys, FORWARD_KEYS);
  assert.equal(typeof call.args.start.intent.expiresAt, 'string');
  assert.equal(new Date(Date.parse(call.args.start.intent.expiresAt)).toISOString(), call.args.start.intent.expiresAt);
  assert.equal(w.observedGate.begins.length, 1);
  assert.equal(w.observedGate.finishes.length, 0);
  assert.equal(w.observedGate.gate.active, true);
  assert.equal(w.runResults.length, 0);
  assert.equal(w.page.log().includes('Agreement CREATE'), false);

  release.resolve();
  await clicking;

  assert.equal(w.observedGate.finishes.length, 1);
  assert.equal(w.observedGate.finishes[0], w.observedGate.begins[0]);
  assert.equal(w.observedGate.gate.active, false);
  const order = w.events.map(([name]) => name);
  assert.ok(order.indexOf('stage5:resolved') < order.indexOf('gate:finish'), JSON.stringify(order));
  assert.ok(order.indexOf('gate:finish') < order.indexOf('run:resolved'), JSON.stringify(order));

  assert.equal(w.runResults.length, 1);
  assert.equal(w.runResults[0], call.result, 'runStart returns the identical stage result object');
  assert.equal(Object.isFrozen(w.runResults[0]), true);
  assert.deepEqual([w.runResults[0].kind, w.runResults[0].outcome, w.runResults[0].code], ['create', 'submitted', null]);
  assert.equal(w.page.log().includes('Agreement CREATE submitted.'), true, w.page.log());
  assert.equal(w.page.log().includes('DACS step'), false, w.page.log());
  assert.ok(beforeNodes.every((node) => !w.page.nodes().includes(node)), 'fresh view replaced the page');
});

test('a null final view waits for the stage before finishing the gate once, a recovery Start waits for it and opens no gate, and both return the identical frozen result', async (t) => {
  await t.test('forward stage with null final view', async (t) => {
    const d = await createDirectDriver(t), p = await d.seedPurchase();
    const reached = deferred(), release = deferred();
    let views = 0;
    const w = await openObservedPage(t, d, p, {
      onFetch: async (pathname, _input, _init, forward) => {
        if (pathname === `/portal/api/purchase/${p.id}/view` && ++views > 1) return Response.json({ error: 'unavailable' }, { status: 503 });
        return forward();
      },
      onResult: async () => { reached.resolve(); await release.promise; },
    });
    const beforeNodes = w.page.nodes();
    const clicking = w.page.clickStart();
    await waitForReach(reached, clicking, w.page);
    await flush();

    assert.equal(w.observedGate.finishes.length, 0);
    assert.equal(w.observedGate.gate.active, true);
    release.resolve();
    await clicking;

    assert.equal(w.observedGate.finishes.length, 1);
    assert.equal(w.observedGate.finishes[0], w.observedGate.begins[0]);
    assert.equal(w.runResults[0], w.observedStage.calls[0].result);
    assert.equal(Object.isFrozen(w.runResults[0]), true);
    assert.deepEqual([w.runResults[0].kind, w.runResults[0].outcome, w.runResults[0].code, w.runResults[0].view], ['create', 'submitted', null, null]);
    assert.equal(w.page.log().includes('Agreement CREATE submitted.'), true, w.page.log());
    assert.equal(w.page.log().includes('Purchase status could not be refreshed.'), true, w.page.log());
    assert.deepEqual(w.page.nodes(), beforeNodes);
  });

  await t.test('explicit create-recovery held open until Close', async (t) => {
    const d = await createDirectDriver(t), p = await d.seedPurchase();
    const answers = signedAnswers(p, { id: 'del_rec', state: 'claimed' });
    answers.start.start = { ...answers.start.start, delegation: null, resume: { kind: 'create-recovery', delivery: { id: 'del_rec', state: 'claimed' } } };
    const opened = deferred(), closeDialog = deferred();
    const w = await openObservedPage(t, d, p, {
      answers,
      onDialog: async (req) => {
        assert.deepEqual([req.method, req.informationOnly], ['showRecoveryReadback', true]);
        opened.resolve();
        await closeDialog.promise;
        return true;
      },
    });
    const beforeNodes = w.page.nodes();
    const clicking = w.page.clickStart();
    await waitForReach(opened, clicking, w.page);
    await flush();

    assert.equal(w.observedStage.calls.length, 1);
    assert.deepEqual(w.observedStage.calls[0].keys, RECOVERY_KEYS);
    assert.equal(w.observedStage.calls[0].args.recovery, true);
    assert.equal(w.observedGate.finishes.length, 0);
    assert.equal(w.observedGate.gate.active, false, 'recovery dialog leaves zero permits');
    assert.equal(w.runResults.length, 0);

    closeDialog.resolve();
    await clicking;

    assert.equal(w.observedGate.begins.length, 0);
    assert.equal(w.observedGate.finishes.length, 0);
    assert.equal(w.runResults[0], w.observedStage.calls[0].result);
    assert.equal(Object.isFrozen(w.runResults[0]), true);
    assert.deepEqual(w.runResults[0], RECOVERY_ANSWER);
    assert.match(w.page.log(), /This can take up to about 40 seconds\./);
    assert.deepEqual(w.page.nodes(), beforeNodes);
    assert.equal(d.signEvents.length, 0);
  });
});

test('a late answer of a dropped or superseded Start does not clear the newer Start, sign, or dispatch', async (t) => {
  await t.test('superseded while stage 4 sign reply is held', async (t) => {
    const d = await createDirectDriver(t), a = await d.seedPurchase(), b = await d.seedPurchase(anotherJob(a));
    const heldSign = deferred(), releaseSign = deferred();
    const w = await openObservedPage(t, d, a, {
      onFetch: async (pathname, _input, _init, forward) => {
        if (pathname === `/portal/api/purchase/${a.id}/intent/sign`) { heldSign.resolve(); await releaseSign.promise; }
        return forward();
      },
    });
    bindPurchaseDomain(d, b);
    const answersB = signedAnswers(b, d.ports.delivery.forOperation(b.id));
    w.scripts.set(`/portal/api/purchase/${b.id}/intent/start`, answersB.start);
    w.scripts.set(`/portal/api/purchase/${b.id}/intent/sign`, answersB.sign);

    const api = async (path, body) => {
      const response = await globalThis.fetch(new URL(path, globalThis.location), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return response.json();
    };
    const firstOutcome = w.startIntent.run({ id: a.id, token: a.token, address: d.address, api, log: () => {} })
      .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    await heldSign.promise;
    const fence1 = w.observedGate.begins[0];

    // Start 2 supersedes Start 1 while Start 1's /sign answer is still in flight.
    const second = await w.startIntent.run({ id: b.id, token: b.token, address: d.address, api, log: () => {} });
    assert.deepEqual([second.kind, second.outcome, second.view.id], ['create', 'submitted', b.id]);
    assert.equal(w.observedStage.calls.length, 1);
    assert.equal(w.observedStage.calls[0].args.id, b.id);

    releaseSign.resolve();
    const first = await firstOutcome;
    assert.equal(first.ok, false);
    assert.deepEqual([first.error.name, first.error.field], ['IntentMismatch', 'superseded']);
    assert.equal(w.observedStage.calls.length, 1, 'dropped Start never entered stage5');
    assert.equal(w.observedGate.finishes.at(-1), fence1);
    assert.equal(d.node.broadcasts.length, 1);
  });

  await t.test('superseded while stage5 is held before claim signature', async (t) => {
    const d = await createDirectDriver(t), a = await d.seedPurchase(), b = await d.seedPurchase(anotherJob(a));
    const heldChallenge = deferred(), releaseChallenge = deferred();
    const heldSecondStage = deferred(), releaseSecondStage = deferred();
    const w = await openObservedPage(t, d, a, {
      onFetch: async (pathname, _input, _init, forward) => {
        if (pathname === `/portal/api/purchase/${a.id}/agreement-create/challenge`) { heldChallenge.resolve(); await releaseChallenge.promise; }
        return forward();
      },
      onResult: async (_res, entry) => {
        if (entry.args.id === b.id) { heldSecondStage.resolve(); await releaseSecondStage.promise; }
      },
    });
    bindPurchaseDomain(d, b);
    const answersB = signedAnswers(b, d.ports.delivery.forOperation(b.id));
    w.scripts.set(`/portal/api/purchase/${b.id}/intent/start`, answersB.start);
    w.scripts.set(`/portal/api/purchase/${b.id}/intent/sign`, answersB.sign);

    const api = async (path, body) => {
      const response = await globalThis.fetch(new URL(path, globalThis.location), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return response.json();
    };
    const firstOutcome = w.startIntent.run({ id: a.id, token: a.token, address: d.address, api, log: () => {} })
      .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    await heldChallenge.promise;
    const fence1 = w.observedGate.begins[0];

    // Start 2 begins and reaches its held stage5 while Start 1's /challenge answer is still in flight.
    const second = w.startIntent.run({ id: b.id, token: b.token, address: d.address, api, log: () => {} });
    await heldSecondStage.promise;
    const fence2 = w.observedGate.begins[1];
    assert.notEqual(fence1, fence2);
    assert.equal(w.observedGate.gate.active, true);

    // Release Start 1's late /challenge reply: it refuses before signing and its finish(fence1) must not clear Start 2.
    releaseChallenge.resolve();
    const first = await firstOutcome;
    assert.equal(first.ok, false);
    assert.equal(first.error.name, 'IntentMismatch');
    assert.equal(w.observedGate.gate.active, true, 'late finish of dropped Start does not clear the newer Start');
    assert.doesNotThrow(() => w.observedGate.gate.owned(fence2));
    assert.equal(d.claimRequests.filter(({ path }) => path.includes(`/${a.id}/`)).length, 0);

    releaseSecondStage.resolve();
    const res2 = await second;
    assert.deepEqual([res2.kind, res2.outcome, res2.view.id], ['create', 'submitted', b.id]);
    assert.equal(w.observedGate.gate.active, false);
  });

  await t.test('superseded while stage5 result is held back leaves the newer Start active', async (t) => {
    const d = await createDirectDriver(t), a = await d.seedPurchase(), b = await d.seedPurchase(anotherJob(a));
    // Pre-commit A's descriptor so A's stage5 resolves cleanly without spending the wallet's nonce lane, leaving B free to broadcast.
    await createDescriptorStore({ indexedDB: d.indexedDB }).commit({
      operationId: a.id, deliveryId: d.ports.delivery.forOperation(a.id).id, requestHash: 'a1'.repeat(32), request: '{"kind":"create"}',
      kind: 'agreement-create', agreementHash: a.plan.agreementHash, approvalRevision: `start:${'c3'.repeat(32)}`,
      journalCapability: 'J'.repeat(43), relayCapabilities: [{ capability: 'R'.repeat(43), expiresAt: '2026-12-24T12:00:00.000Z' }], confirmation: null,
    });
    const heldFirst = deferred(), releaseFirst = deferred();
    const heldSecond = deferred(), releaseSecond = deferred();
    const w = await openObservedPage(t, d, a, {
      onResult: async (_res, entry) => {
        if (entry.args.id === a.id) { heldFirst.resolve(); await releaseFirst.promise; }
        if (entry.args.id === b.id) { heldSecond.resolve(); await releaseSecond.promise; }
      },
    });
    bindPurchaseDomain(d, b);
    const answersB = signedAnswers(b, d.ports.delivery.forOperation(b.id));
    w.scripts.set(`/portal/api/purchase/${b.id}/intent/start`, answersB.start);
    w.scripts.set(`/portal/api/purchase/${b.id}/intent/sign`, answersB.sign);

    const api = async (path, body) => {
      const response = await globalThis.fetch(new URL(path, globalThis.location), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return response.json();
    };
    const first = w.startIntent.run({ id: a.id, token: a.token, address: d.address, api, log: () => {} });
    await heldFirst.promise;
    const fence1 = w.observedGate.begins[0];

    const second = w.startIntent.run({ id: b.id, token: b.token, address: d.address, api, log: () => {} });
    await heldSecond.promise;
    const fence2 = w.observedGate.begins[1];
    assert.equal(w.observedGate.gate.active, true);

    releaseFirst.resolve();
    const res1 = await first;
    assert.deepEqual([res1.kind, res1.outcome, res1.code], ['create', 'readback_only', 'claim_already_made']);
    assert.equal(w.observedGate.gate.active, true, 'late finish(fence1) does not end Start 2');
    assert.doesNotThrow(() => w.observedGate.gate.owned(fence2));
    assert.equal(w.observedGate.finishes.includes(fence1), true);
    assert.equal(w.observedGate.finishes.includes(fence2), false);

    releaseSecond.resolve();
    const res2 = await second;
    assert.deepEqual([res2.kind, res2.outcome, res2.view.id], ['create', 'submitted', b.id]);
    assert.equal(w.observedGate.gate.active, false);
  });
});

test('the served start module returns the frozen stage result unchanged through the hooked page and keeps pre-submit errors and failed resumes intact', async (t) => {
  await t.test('served start.mjs held at final view returns frozen result unchanged to hooked page', async (t) => {
    const d = await createDirectDriver(t), p = bindPurchaseDomain(d, await d.seedPurchase());
    const w = await openServedPage(t, d);
    const heldView = deferred(), releaseView = deferred();
    const baseFetch = globalThis.fetch;
    let views = 0;
    const wrappedFetch = async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input), globalThis.location);
      if (url.pathname === `/portal/api/purchase/${p.id}/view` && ++views > 1) {
        heldView.resolve();
        await releaseView.promise;
      }
      return baseFetch(input, init);
    };
    globalThis.fetch = wrappedFetch;
    t.after(() => { globalThis.fetch = baseFetch; });

    const returned = [];
    const startProxy = {
      covers: (args) => start.covers(args),
      async run(args) {
        const answers = signedAnswers(p, d.ports.delivery.forOperation(p.id));
        const base = `/portal/api/purchase/${p.id}/intent`;
        w.scripts.set(`${base}/start`, answers.start).set(`${base}/sign`, answers.sign);
        const value = await start.run(args);
        returned.push(value);
        return value;
      },
    };
    const page = await mountHookedPurchasePage({ id: p.id, token: p.token, address: d.address, session: w.session, startIntent: startProxy, fetchImpl: wrappedFetch });
    const clicking = page.clickStart();
    await waitForReach(heldView, clicking, page);
    await flush();
    assert.equal(returned.length, 0);
    assert.equal(page.log().includes('Agreement CREATE'), false);

    releaseView.resolve();
    await clicking;
    assert.equal(returned.length, 1);
    assert.equal(Object.isFrozen(returned[0]), true);
    assert.deepEqual([returned[0].kind, returned[0].outcome, returned[0].code, returned[0].view.id], ['create', 'submitted', null, p.id]);
    assert.equal(page.log().includes('Agreement CREATE submitted.'), true, page.log());
  });

  await t.test('a pre-submit stage rejection finishes the gate once, a failed resume opens none, and both reach the page catch without fallback', async (t) => {
    const d = await createDirectDriver(t), p = await d.seedPurchase();
    const w = await openObservedPage(t, d, p, {
      onFetch: async (pathname, _input, _init, forward) => (
        pathname === `/portal/api/purchase/${p.id}/agreement-create/challenge` ? Response.json({ error: 'unavailable' }, { status: 503 }) : forward()
      ),
    });
    const beforeNodes = w.page.nodes();
    await w.page.clickStart();
    assert.equal(w.observedGate.finishes.length, 1);
    assert.equal(w.observedGate.finishes[0], w.observedGate.begins[0]);
    assert.equal(w.observedGate.gate.active, false);
    assert.equal(w.runResults.length, 0);
    assert.equal(w.page.log().includes('Agreement CREATE'), false);
    assert.equal(w.page.log().includes('DACS step'), false);
    assert.deepEqual(w.page.nodes(), beforeNodes);

    const p2 = await d.seedPurchase(anotherJob(p));
    const failed = signedAnswers(p2, null);
    failed.start.start = { ...failed.start.start, delegation: null, resume: { kind: 'failed', code: 'context_challenge_expired', freshPurchase: true } };
    const w2 = await openObservedPage(t, d, p2, { answers: failed });
    const before2 = w2.page.nodes();
    await w2.page.clickStart();
    assert.equal(w2.observedStage.calls.length, 0);
    assert.equal(w2.observedGate.begins.length, 0);
    assert.equal(w2.observedGate.finishes.length, 0);
    assert.equal(w2.page.log().includes('Bootstrap code: context_challenge_expired'), true, w2.page.log());
    assert.deepEqual(w2.page.nodes(), before2);
  });

  await t.test('uninjected runStart keeps the stage 4 purchase view', async (t) => {
    const d = await createDirectDriver(t), p = await d.seedPurchase();
    const w = await openObservedPage(t, d, p, { injectStage5: false });
    await w.page.clickStart();
    assert.equal(w.observedStage.calls.length, 0);
    assert.equal(w.observedGate.finishes.length, 1);
    assert.equal(w.runResults.length, 1);
    assert.equal(w.runResults[0].id, p.id);
    assert.equal(w.page.log().includes('DACS step:'), true, w.page.log());
    assert.equal(w.page.log().includes('Agreement CREATE'), false);
  });
});
