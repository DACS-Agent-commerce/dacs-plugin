// Browser tests of the served Agreement creation stage, descriptor store, gate and read-only dialog. Each test gives the wallet
// history, the purchase view and the retirement reply itself; the page module, a restart and the app's routes are in the Node tests.
// Runs with the purchase path hold standing.
// Every rule here also has a Node test over the real modules in ../agreement-create-recovery-stage.test.mjs,
// ../agreement-create-recovery-served.test.mjs, ../agreement-create-recovery-node.test.mjs and ../agreement-create-descriptor.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { purchasePathHeld } from '../../src/sdk/purchase-hold.mjs';
import { createCleanupStack, launchTestChrome, openRecordedPage } from '../helpers/embedded-wallet-fixtures.mjs';
import { switchOnHarness } from '../helpers/switch-on-world.mjs';
import { testClock } from '../helpers/relay-world.mjs';

const READBACK_ONLY_TEXT = "The state of this purchase's Agreement creation has not been verified. Nothing was signed or sent now.";
const EXPECTED_MESSAGES = {
  readback_only: READBACK_ONLY_TEXT,
  'signed-held': 'The signed request to create this Agreement has no recorded broadcast. Nothing was signed or sent now.',
  'broadcast-unknown': 'It is unclear whether the signed request to create this Agreement reached the network. Nothing was signed or sent now.',
  'pending-retirement': 'The request to create this Agreement is awaiting retirement. Nothing was signed or sent now.',
  retired: 'The request to create this Agreement has been retired. Nothing was signed or sent now.',
};
const DESCRIPTOR_UNREADABLE_ANSWER = { kind: 'recovery', answer: 'readback_only', code: 'descriptor_unreadable', scope: null, recheck: false };
const SAMPLE_SCOPE = { agreementHash: 'b2'.repeat(32), approvalRevision: `start:${'c3'.repeat(32)}` };
const SAMPLE_DESCRIPTOR = {
  operationId: 'pur_1',
  deliveryId: 'del_1',
  requestHash: 'd4'.repeat(32),
  request: JSON.stringify({ kind: 'create', agreementHash: 'e5'.repeat(32) }),
  kind: 'agreement-create',
  agreementHash: SAMPLE_SCOPE.agreementHash,
  approvalRevision: SAMPLE_SCOPE.approvalRevision,
  journalCapability: 'J'.repeat(43),
  relayCapabilities: [{ capability: 'R'.repeat(43), expiresAt: '2026-12-24T12:00:00.000Z' }],
  confirmation: null,
};
const SIGNED_HELD_ANSWER = { kind: 'recovery', answer: 'signed-held', code: null, scope: SAMPLE_SCOPE, recheck: false };
const SIGNED_HASH = 'a1'.repeat(32);

async function openRecoveryBrowser(t) {
  assert.equal(purchasePathHeld(), true, 'recovery tests run with the purchase hold standing');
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
    const otherSession = createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, approve: async () => true });
    gate.attach(session);
    const [a1, a2] = await Promise.all([session.create(), otherSession.create()]);
    const descriptors = createDescriptorStore({ indexedDB: window.indexedDB });
    window.__rec = {
      createStage5: stageMod.createStage5,
      createEffectLane: stageMod.createEffectLane,
      gate, controller, session, otherSession, descriptors, boundedJson,
      address: a1.address, otherAddress: a2.address,
    };
    return { address: a1.address, otherAddress: a2.address };
  }, { base, initialMs: clock.now() });
  return { h, clock, page, requests, consoleErrors, ...setup };
}

test("a recovery start with a claimed delivery opens one read-only dialog for the start's wallet and expiry and sends nothing", async (t) => {
  const { page, clock, requests, consoleErrors, address } = await openRecoveryBrowser(t);
  const endMs = clock.now() + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const beforeReqs = requests.length;

  await page.evaluate(async ({ address, wireIso, descriptor, hash }) => {
    const { createStage5, createEffectLane, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    window.__envelopes = [];
    window.__counts = { descRead: 0, descOther: 0, history: 0, api: 0, http: 0, journal: 0 };
    const spyGate = Object.freeze({ ...gate, openReadbackOnly: (n) => { window.__envelopes.push(n); return gate.openReadbackOnly(n); } });
    const watchedDescriptors = {
      commit: () => { window.__counts.descOther++; },
      read: (id) => { window.__counts.descRead++; return descriptors.read(id); },
      remove: () => { window.__counts.descOther++; },
    };
    const facade = Object.freeze({
      request: () => { throw new Error('unexpected direct request'); },
      setRelayAccess: () => { throw new Error('unexpected relay access'); },
      bindCreateJournal: () => { throw new Error('unexpected journal bind'); },
      readCreateHistory: async (id) => {
        window.__counts.history++;
        return { lane: createEffectLane(id), identity: { operationId: id, pinVersion: 'pin-v1', approvalRevision: descriptor.approvalRevision }, hash, records: [{ seq: 1, kind: 'signed', passId: 'pass-1' }] };
      },
    });
    const stage5 = createStage5({
      descriptors: watchedDescriptors,
      makeJournal: () => { window.__counts.journal++; },
      boundedJson: () => { window.__counts.http++; },
      session: facade,
      now: () => window.__clockMs,
    });
    window.__start = { intent: { id: 'rec_1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } };
    window.__done = false;
    window.__promise = stage5({ id: 'pur_1', token: 'tok', address, gate: spyGate, api: () => { window.__counts.api++; }, origin: location.origin, view: {}, start: window.__start, recovery: true })
      .then((ans) => { window.__done = true; window.__result = ans; return ans; });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, hash: SIGNED_HASH });

  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  assert.equal(await page.evaluate(() => window.__done), false);
  const shownText = await dialog.innerText();
  assert.ok(shownText.includes(EXPECTED_MESSAGES['signed-held']));
  assert.ok(shownText.includes(`Agreement: ${SAMPLE_SCOPE.agreementHash} (${SAMPLE_SCOPE.approvalRevision})`));
  await dialog.getByRole('button', { name: 'Close' }).click();
  const out = await page.evaluate(async () => {
    const res = await window.__promise;
    const saved = await window.__rec.descriptors.read('pur_1');
    return { res, saved, env: window.__envelopes[0], frozen: Object.isFrozen(window.__envelopes[0]), sameRef: res === window.__envelopes[0].answer, start: window.__start, counts: window.__counts };
  });
  assert.equal(out.frozen, true);
  assert.equal(out.sameRef, true);
  assert.deepEqual(out.env, { wallet: address, expiresAt: endMs, answer: SIGNED_HELD_ANSWER });
  assert.deepEqual(out.res, SIGNED_HELD_ANSWER);
  assert.deepEqual(out.saved, SAMPLE_DESCRIPTOR);
  assert.equal(out.start.intent.expiresAt, wireIso);
  assert.deepEqual(out.counts, { descRead: 1, descOther: 0, history: 1, api: 0, http: 0, journal: 0 });
  assert.equal(requests.length, beforeReqs);
  assert.deepEqual(consoleErrors, []);
});

test('a recovery start without a claimed delivery is refused before any dialog opens', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const endMs = clock.now() + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const results = await page.evaluate(async ({ address, wireIso, endMs }) => {
    const { createStage5, gate } = window.__rec;
    let gateCalls = 0;
    const spyGate = Object.freeze({ ...gate, openReadbackOnly: (n) => { gateCalls++; return gate.openReadbackOnly(n); } });
    const stage5 = createStage5({ descriptors: {}, makeJournal: () => {}, boundedJson: () => {}, session: {}, now: () => window.__clockMs });
    const starts = [
      null,
      { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'begin', delivery: { id: 'd1', state: 'claimed' } } },
      { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'issued' } } },
      { intent: { id: 'r1' }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'claimed' } } },
      { intent: { id: 'r1', expiresAt: endMs }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'claimed' } } },
      { intent: { id: 'r1', expiresAt: 'invalid' }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'claimed' } } },
      { intent: { id: 'r1', expiresAt: wireIso.replace('Z', '+00:00') }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'claimed' } } },
    ];
    const fields = [];
    for (const start of starts) {
      try {
        await stage5({ id: 'pur_1', token: 'tok', address, gate: spyGate, api: () => {}, origin: location.origin, view: {}, start, recovery: true });
        fields.push('NO_THROW');
      } catch (e) { fields.push(`${e.name}:${e.field}`); }
    }
    return { fields, gateCalls, dialogs: document.querySelectorAll('dialog').length };
  }, { address, wireIso, endMs });
  assert.equal(results.gateCalls, 0);
  assert.equal(results.dialogs, 0);
  assert.ok(results.fields.every((f) => f === 'IntentMismatch:recovery'), JSON.stringify(results.fields));
});

test('the read-only dialog is refused for another wallet, a locked wallet and an expired start', async (t) => {
  const { page, clock, address, otherAddress } = await openRecoveryBrowser(t);
  const endMs = clock.now() + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const out = await page.evaluate(async ({ address, otherAddress, endMs, wireIso, answer }) => {
    const { createStage5, gate, session } = window.__rec;
    const stage5 = createStage5({ descriptors: {}, makeJournal: () => {}, boundedJson: () => {}, session: {}, now: () => window.__clockMs });
    const start = { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'claimed' } } };
    const catchField = async (fn) => { try { await fn(); return null; } catch (e) { return `${e.name}:${e.field}`; } };
    const otherGate = await catchField(() => gate.openReadbackOnly({ wallet: otherAddress, expiresAt: endMs, answer }));
    const otherStage = await catchField(() => stage5({ id: 'pur_1', token: 'tok', address: otherAddress, gate, api: () => {}, origin: location.origin, start, recovery: true }));
    window.__clockMs = endMs;
    const expGate = await catchField(() => gate.openReadbackOnly({ wallet: address, expiresAt: endMs, answer }));
    const expStage = await catchField(() => stage5({ id: 'pur_1', token: 'tok', address, gate, api: () => {}, origin: location.origin, start, recovery: true }));
    window.__clockMs = endMs - 1;
    session.lock();
    const lockGate = await catchField(() => gate.openReadbackOnly({ wallet: address, expiresAt: endMs, answer }));
    const lockStage = await catchField(() => stage5({ id: 'pur_1', token: 'tok', address, gate, api: () => {}, origin: location.origin, start, recovery: true }));
    return { otherGate, otherStage, expGate, expStage, lockGate, lockStage, dialogs: document.querySelectorAll('dialog').length };
  }, { address, otherAddress, endMs, wireIso, answer: DESCRIPTOR_UNREADABLE_ANSWER });
  assert.deepEqual(out, {
    otherGate: 'IntentMismatch:wallet', otherStage: 'IntentMismatch:wallet',
    expGate: 'IntentMismatch:expiry', expStage: 'IntentMismatch:expiry',
    lockGate: 'IntentMismatch:wallet', lockStage: 'IntentMismatch:wallet',
    dialogs: 0,
  });
});

test('the read-only dialog has one Close button, and Escape closes it with no active start and no request', async (t) => {
  const { page, clock, requests, address } = await openRecoveryBrowser(t);
  const endMs = clock.now() + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const beforeReqs = requests.length;
  await page.evaluate(async ({ address, wireIso, descriptor, hash }) => {
    const { createStage5, createEffectLane, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    window.__reads = { descriptor: 0, history: 0 };
    const stage5 = createStage5({
      descriptors: { read: (id) => { window.__reads.descriptor++; return descriptors.read(id); }, remove: () => {} },
      makeJournal: () => {},
      boundedJson: () => {},
      session: {
        readCreateHistory: async (id) => {
          window.__reads.history++;
          return { lane: createEffectLane(id), identity: { operationId: id, pinVersion: 'pin-v1', approvalRevision: descriptor.approvalRevision }, hash, records: [{ seq: 1, kind: 'signed', passId: 'pass-1' }] };
        },
      },
      now: () => window.__clockMs,
    });
    const start = { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'claimed' } } };
    window.__p = stage5({ id: 'pur_1', token: 'tok', address, gate, api: () => {}, origin: location.origin, start, recovery: true });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, hash: SIGNED_HASH });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  assert.equal(await dialog.getByRole('button').count(), 1);
  assert.equal(await dialog.getByRole('button', { name: 'Close' }).count(), 1);
  const text = await dialog.innerText();
  assert.ok(text.includes(EXPECTED_MESSAGES['signed-held']));
  assert.ok(text.includes(`Agreement: ${SAMPLE_SCOPE.agreementHash} (${SAMPLE_SCOPE.approvalRevision})`));
  for (const forbidden of ['Approve', 'Reject', 'Wallet action', 'Exact content', 'Approving allows']) {
    assert.equal(text.includes(forbidden), false, forbidden);
  }
  assert.equal(await dialog.locator('[aria-label="Exact content to approve"]').count(), 0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.__p);
  assert.deepEqual(await page.evaluate(() => ({ active: window.__rec.gate.active, reads: window.__reads })), { active: false, reads: { descriptor: 1, history: 1 } });
  assert.equal(requests.length, beforeReqs);
});

test('a malformed hand-off envelope is refused before any dialog opens', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const endMs = clock.now() + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const out = await page.evaluate(async ({ address, endMs, wireIso, answer }) => {
    const { createStage5, gate } = window.__rec;
    const stage5 = createStage5({ descriptors: {}, makeJournal: () => {}, boundedJson: () => {}, session: {}, now: () => window.__clockMs });
    const start = { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'claimed' } } };
    const bad = [
      { wallet: address, expiresAt: wireIso, answer },
      { wallet: address, expiresAt: Number.NaN, answer },
      { wallet: address, expiresAt: endMs, answer: { ...answer, answer: 'other' } },
      { wallet: address, expiresAt: endMs, answer: { ...answer, code: 123 } },
      { wallet: address, expiresAt: endMs, answer, extra: 1 },
    ];
    const errs = [];
    for (const env of bad) {
      try { await gate.openReadbackOnly(env); errs.push('NONE'); } catch (e) { errs.push(`${e.name}:${e.message}`); }
    }
    let recTypeErr = 'NONE';
    try { await stage5({ id: 'pur_1', token: 'tok', address, gate, api: () => {}, origin: location.origin, start, recovery: 'true' }); }
    catch (e) { recTypeErr = `${e.name}:${e.message}`; }
    return { errs, recTypeErr, dialogs: document.querySelectorAll('dialog').length };
  }, { address, endMs, wireIso, answer: DESCRIPTOR_UNREADABLE_ANSWER });
  assert.equal(out.dialogs, 0);
  assert.ok(out.errs.every((e) => e === 'TypeError:openReadbackOnly needs { wallet, expiresAt, answer }'));
  assert.equal(out.recTypeErr, 'TypeError:stage5 recovery must be true or absent');

  // Positive control for all five recovery answers with null code and scope.
  for (const [name, expected] of Object.entries(EXPECTED_MESSAGES)) {
    await page.evaluate(({ address, endMs, name, scope }) => {
      window.__p5 = window.__rec.gate.openReadbackOnly({ wallet: address, expiresAt: endMs, answer: { kind: 'recovery', answer: name, code: null, scope, recheck: false } });
    }, { address, endMs, name, scope: SAMPLE_SCOPE });
    const dialog = page.getByRole('dialog', { name: 'Information' });
    await dialog.waitFor();
    const body = await dialog.innerText();
    assert.ok(body.includes(expected), name);
    assert.ok(body.includes(`Agreement: ${SAMPLE_SCOPE.agreementHash} (${SAMPLE_SCOPE.approvalRevision})`), name);
    assert.equal(body.includes('Code:'), false, name);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await page.evaluate(() => window.__p5);
  }
});

test('a recovery start reads the saved descriptor and asks for one wallet history, and makes no view, HTTP, journal, relay or removal call', async (t) => {
  const { page, clock, requests, address } = await openRecoveryBrowser(t);
  const endMs = clock.now() + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const beforeReqs = requests.length;
  await page.evaluate(async ({ address, wireIso, descriptor, hash }) => {
    const { createStage5, createEffectLane, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    window.__calls = [];
    const stubSession = {
      request: async (args) => {
        window.__calls.push(args);
        return { success: true, data: { lane: createEffectLane('pur_1'), identity: { operationId: 'pur_1', pinVersion: 'pin-v1', approvalRevision: descriptor.approvalRevision }, hash, records: [{ seq: 1, kind: 'signed', passId: 'pass-1' }] }, error: null };
      },
    };
    const facade = Object.freeze({
      request: (a) => stubSession.request(a),
      setRelayAccess: () => { window.__calls.push('relay'); },
      bindCreateJournal: () => { window.__calls.push('bind'); },
      async readCreateHistory(id) {
        const answer = await stubSession.request({ method: 'readEffectHistory', params: [{ lane: createEffectLane(id) }] });
        if (answer?.success !== true) throw Object.assign(new Error('history failed'), { code: answer?.error?.code });
        return answer.data;
      },
    });
    const stage5 = createStage5({
      descriptors: { read: (id) => { window.__calls.push(`desc:${id}`); return descriptors.read(id); }, remove: () => { window.__calls.push('remove'); } },
      makeJournal: () => { window.__calls.push('journal'); },
      boundedJson: () => { window.__calls.push('http'); },
      session: facade,
      now: () => window.__clockMs,
    });
    const start = { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'claimed' } } };
    window.__p6 = stage5({ id: 'pur_1', token: 'tok', address, gate, api: () => { window.__calls.push('api'); }, origin: location.origin, start, recovery: true });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, hash: SIGNED_HASH });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  const text = await dialog.innerText();
  assert.ok(text.includes(EXPECTED_MESSAGES['signed-held']));
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.evaluate(() => window.__p6);
  assert.deepEqual(await page.evaluate(() => window.__calls), ['desc:pur_1', { method: 'readEffectHistory', params: [{ lane: '["create","pur_1"]' }] }]);
  assert.equal(requests.length, beforeReqs);
});

test('a forward start without an approved Start is refused before any request or dialog', async (t) => {
  const { page, clock, requests, address } = await openRecoveryBrowser(t);
  const endMs = clock.now() + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const beforeReqs = requests.length;
  const res = await page.evaluate(async ({ address, wireIso }) => {
    const { createStage5, gate } = window.__rec;
    const stage5 = createStage5({ descriptors: {}, makeJournal: () => {}, boundedJson: () => {}, session: {}, now: () => window.__clockMs });
    const start = { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'claimed' } } };
    try {
      await stage5({ id: 'pur_1', token: 'tok', address, gate, api: () => {}, origin: location.origin, view: {}, start });
      return { ok: true };
    } catch (e) {
      return { ok: false, name: e.name, code: e.code, message: e.message, dialogs: document.querySelectorAll('dialog').length };
    }
  }, { address, wireIso });
  assert.equal(res.ok, false);
  assert.deepEqual([res.name, res.code], ['IntentMismatch', 'intent_mismatch']);
  assert.match(res.message, /^Nothing was signed: /);
  assert.equal(res.dialogs, 0);
  assert.equal(requests.length, beforeReqs);
});

test('a history with a signed record and no send is shown as held with the scope of the saved descriptor, which stays', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor, hash }) => {
    const { createStage5, createEffectLane, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    window.__resP = createStage5({
      descriptors,
      makeJournal: () => { throw new Error('no journal'); },
      boundedJson: () => { throw new Error('no retire'); },
      session: {
        readCreateHistory: async (id) => ({ lane: createEffectLane(id), identity: { operationId: id, pinVersion: 'pin-v1', approvalRevision: descriptor.approvalRevision }, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }] }),
      },
      now: () => window.__clockMs,
    })({ id: 'pur_1', token: 'tok', address, gate, api: () => { throw new Error('no view'); }, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } }, recovery: true });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, hash: SIGNED_HASH });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  const text = await dialog.innerText();
  assert.ok(text.includes(EXPECTED_MESSAGES['signed-held']));
  assert.ok(text.includes(`Agreement: ${SAMPLE_SCOPE.agreementHash} (${SAMPLE_SCOPE.approvalRevision})`));
  assert.equal(text.includes('e5'.repeat(32)), false);
  await dialog.getByRole('button', { name: 'Close' }).click();
  const out = await page.evaluate(async () => ({ ans: await window.__resP, saved: await window.__rec.descriptors.read('pur_1') }));
  assert.deepStrictEqual(out.ans, SIGNED_HELD_ANSWER);
  assert.deepEqual(out.saved, SAMPLE_DESCRIPTOR);
});

test('a history with a started send is shown as unknown with a recheck after one view request, and the saved descriptor stays', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor, hash }) => {
    const { createStage5, createEffectLane, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    window.__apiCalls = [];
    window.__resP = createStage5({
      descriptors,
      makeJournal: () => { throw new Error('no journal'); },
      boundedJson: () => { throw new Error('no retire'); },
      session: {
        readCreateHistory: async (id) => ({
          lane: createEffectLane(id),
          identity: { operationId: id, pinVersion: 'pin-v1', approvalRevision: descriptor.approvalRevision },
          hash,
          records: [{ seq: 1, kind: 'signed', passId: 'p1' }, { seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'p1' }],
        }),
      },
      now: () => window.__clockMs,
    })({
      id: 'pur_1', token: 'tok', address, gate,
      api: async (path, body) => { window.__apiCalls.push({ path, body }); return { id: 'pur_1', status: 'settled_verified', evidence: { protocol: { agreement: { hash: descriptor.agreementHash, anchorReceipt: { height: 1 } } } } }; },
      origin: location.origin,
      start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } },
      recovery: true,
    });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, hash: SIGNED_HASH });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  assert.ok((await dialog.innerText()).includes(EXPECTED_MESSAGES['broadcast-unknown']));
  await dialog.getByRole('button', { name: 'Close' }).click();
  const out = await page.evaluate(async () => ({ ans: await window.__resP, apiCalls: window.__apiCalls, saved: await window.__rec.descriptors.read('pur_1') }));
  assert.deepStrictEqual(out.ans, { kind: 'recovery', answer: 'broadcast-unknown', code: null, scope: SAMPLE_SCOPE, recheck: true });
  assert.deepEqual(out.apiCalls, [{ path: '/portal/api/purchase/pur_1/view', body: { token: 'tok' } }]);
  assert.deepEqual(out.saved, SAMPLE_DESCRIPTOR);
});

test('a recovery without a saved descriptor stops before the history read', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(({ address, wireIso }) => {
    const { createStage5, gate, descriptors } = window.__rec;
    window.__histCalls = 0;
    window.__resP = createStage5({
      descriptors,
      makeJournal: () => {},
      boundedJson: () => { throw new Error('no retire'); },
      session: { readCreateHistory: () => { window.__histCalls++; } },
      now: () => window.__clockMs,
    })({ id: 'pur_missing', token: 'tok', address, gate, api: () => {}, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } }, recovery: true });
  }, { address, wireIso });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  const out = await page.evaluate(async () => ({ ans: await window.__resP, histCalls: window.__histCalls }));
  assert.deepStrictEqual(out.ans, { kind: 'recovery', answer: 'readback_only', code: 'descriptor_missing', scope: null, recheck: false });
  assert.equal(out.histCalls, 0);
});

test('a history answer with an extra member is answered read-only as malformed', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor }) => {
    const { createStage5, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    window.__resP = createStage5({
      descriptors,
      makeJournal: () => {},
      boundedJson: () => { throw new Error('no retire'); },
      session: { readCreateHistory: async () => ({ lane: '["create","pur_1"]', identity: { operationId: 'pur_1' }, hash: 'a1'.repeat(32), records: [{ seq: 1, kind: 'signed', passId: 'p1' }], extra: 1 }) },
      now: () => window.__clockMs,
    })({ id: 'pur_1', token: 'tok', address, gate, api: () => {}, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } }, recovery: true });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  assert.deepStrictEqual(await page.evaluate(() => window.__resP), { kind: 'recovery', answer: 'readback_only', code: 'history_malformed', scope: SAMPLE_SCOPE, recheck: false });
});

test('the descriptor store removes a record for the exact retirement proof only, and accepts the proof again when the record is gone', async (t) => {
  const { page } = await openRecoveryBrowser(t);
  const out = await page.evaluate(async (descriptor) => {
    const { descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    const badProofs = [undefined, {}, { retirement: 'pending-retirement' }, { retirement: 'retired', extra: 1 }];
    const errors = [];
    for (const proof of badProofs) {
      try { await descriptors.remove(descriptor.operationId, proof); errors.push('NONE'); }
      catch (e) { errors.push(`${e.name}:${e.code}`); }
    }
    const kept = await descriptors.read(descriptor.operationId);
    await descriptors.remove(descriptor.operationId, { retirement: 'retired' });
    const after = await descriptors.read(descriptor.operationId);
    await descriptors.remove(descriptor.operationId, { retirement: 'retired' });
    return { errors, kept: Boolean(kept), after };
  }, SAMPLE_DESCRIPTOR);
  assert.ok(out.errors.every((e) => e === 'TypeError:descriptor_proof'), JSON.stringify(out.errors));
  assert.equal(out.kept, true);
  assert.equal(out.after, null);
});

test('two recoveries of one purchase each read the history fresh and the later answer follows the changed history', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor, hash }) => {
    const { createStage5, createEffectLane, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    let recs = [{ seq: 1, kind: 'signed', passId: 'p1' }];
    const stage5 = createStage5({
      descriptors, makeJournal: () => {}, boundedJson: () => {},
      session: { readCreateHistory: async (id) => ({ lane: createEffectLane(id), identity: { operationId: id, pinVersion: 'pin-v1', approvalRevision: descriptor.approvalRevision }, hash, records: structuredClone(recs) }) },
      now: () => window.__clockMs,
    });
    const start = { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } };
    window.__setBroadcast = () => { recs = [...recs, { seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'p1' }]; };
    window.__runRec = () => stage5({ id: 'pur_1', token: 'tok', address, gate, api: async () => ({ id: 'pur_1' }), origin: location.origin, start, recovery: true });
    window.__first = window.__runRec();
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, hash: SIGNED_HASH });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  assert.equal((await page.evaluate(() => window.__first)).answer, 'signed-held');

  await page.evaluate(() => { window.__setBroadcast(); window.__second = window.__runRec(); });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  assert.equal((await page.evaluate(() => window.__second)).answer, 'broadcast-unknown');
});

test('a signed history saved under another pin is answered as held after one history read', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor, hash }) => {
    const { createStage5, createEffectLane, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    window.__methods = [];
    const stage5 = createStage5({
      descriptors, makeJournal: () => {}, boundedJson: () => {},
      session: {
        readCreateHistory: async (id) => {
          window.__methods.push('readEffectHistory');
          return { lane: createEffectLane(id), identity: { operationId: id, pinVersion: 'pin-old', approvalRevision: descriptor.approvalRevision }, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }] };
        },
      },
      now: () => window.__clockMs,
    });
    window.__resP = stage5({ id: 'pur_1', token: 'tok', address, gate, api: () => {}, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } }, recovery: true });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, hash: SIGNED_HASH });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  const out = await page.evaluate(async () => ({ ans: await window.__resP, methods: window.__methods }));
  assert.equal(out.ans.answer, 'signed-held');
  assert.deepEqual(out.methods, ['readEffectHistory']);
});

test('the descriptor and then the history are read before the read-only dialog opens, and neither after it', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor, hash }) => {
    const { createStage5, createEffectLane, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    window.__order = [];
    const spyGate = Object.freeze({ ...gate, openReadbackOnly: (n) => { window.__order.push('openReadbackOnly'); return gate.openReadbackOnly(n); } });
    window.__resP = createStage5({
      descriptors: { read: (id) => { window.__order.push('descriptor.read'); return descriptors.read(id); }, remove: () => {} },
      makeJournal: () => {},
      boundedJson: () => {},
      session: { readCreateHistory: async (id) => { window.__order.push('readCreateHistory'); return { lane: createEffectLane(id), identity: { operationId: id, pinVersion: 'pin-v1', approvalRevision: descriptor.approvalRevision }, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }] }; } },
      now: () => window.__clockMs,
    })({ id: 'pur_1', token: 'tok', address, gate: spyGate, api: () => {}, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } }, recovery: true });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, hash: SIGNED_HASH });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.evaluate(() => window.__resP);
  assert.deepEqual(await page.evaluate(() => window.__order), ['descriptor.read', 'readCreateHistory', 'openReadbackOnly']);
});

test('a recovery asks its session once for the create history of the purchase and makes no other session call', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor, hash }) => {
    const { createStage5, createEffectLane, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    window.__reqs = [];
    const other = (name) => () => { window.__reqs.push(name); };
    const facade = Object.freeze({
      request: other('request'), setRelayAccess: other('setRelayAccess'), bindCreateJournal: other('bindCreateJournal'),
      async readCreateHistory(...args) {
        const [id] = args;
        window.__reqs.push({ readCreateHistory: args });
        return { lane: createEffectLane(id), identity: { operationId: id, pinVersion: 'pin-v1', approvalRevision: descriptor.approvalRevision }, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }] };
      },
    });
    window.__resP = createStage5({ descriptors, makeJournal: () => {}, boundedJson: () => {}, session: facade, now: () => window.__clockMs })({
      id: 'pur_1', token: 'tok', address, gate, api: () => {}, origin: location.origin,
      start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } },
      recovery: true,
    });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, hash: SIGNED_HASH });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.evaluate(() => window.__resP);
  assert.deepEqual(await page.evaluate(() => window.__reqs), [{ readCreateHistory: ['pur_1'] }]);
});

test('a recovery whose history arrives once the gate reports an active Start opens no dialog', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  const out = await page.evaluate(async ({ address, wireIso, descriptor, hash }) => {
    const { createStage5, createEffectLane, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    let resolveHistory, historyAsked;
    const asked = new Promise((r) => { historyAsked = r; });
    let fakeActive = false;
    let opened = 0;
    const watchedGate = {
      checkedClaimContext: () => gate.checkedClaimContext(),
      signCreateClaim: (...a) => gate.signCreateClaim(...a),
      expectAgreementCreate: () => gate.expectAgreementCreate(),
      coverCreate: (...a) => gate.coverCreate(...a),
      get active() { return fakeActive; },
      openReadbackOnly(n) { opened++; return gate.openReadbackOnly(n); },
    };
    const stage5 = createStage5({
      descriptors, makeJournal: () => {}, boundedJson: () => {},
      session: { readCreateHistory: () => { historyAsked(); return new Promise((r) => { resolveHistory = r; }); } },
      now: () => window.__clockMs,
    });
    const pending = stage5({ id: 'pur_1', token: 'tok', address, gate: watchedGate, api: () => {}, origin: location.origin, start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } }, recovery: true });
    await asked;
    fakeActive = true;
    resolveHistory({ lane: createEffectLane('pur_1'), identity: { operationId: 'pur_1', pinVersion: 'pin-v1', approvalRevision: descriptor.approvalRevision }, hash, records: [{ seq: 1, kind: 'signed', passId: 'p1' }] });
    const ans = await pending;
    return { ans, opened, active: fakeActive, dialogs: document.querySelectorAll('dialog').length };
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, hash: SIGNED_HASH });
  assert.deepStrictEqual(out.ans, { kind: 'recovery', answer: 'readback_only', code: 'start_superseded', scope: SAMPLE_SCOPE, recheck: false });
  assert.deepEqual([out.opened, out.active, out.dialogs], [0, true, 0]);
});

test('two recoveries in one page that both read the descriptor get the same retired answer, and a third finds no descriptor', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  const out = await page.evaluate(async ({ address, wireIso, descriptor }) => {
    const { createStage5, createEffectLane, gate, descriptors, boundedJson } = window.__rec;
    await descriptors.commit(descriptor);
    let entered = 0;
    let releaseBarrier;
    const barrier = new Promise((r) => { releaseBarrier = r; });
    let retirePosts = 0;
    const runTab = () => createStage5({
      descriptors,
      makeJournal: () => {},
      boundedJson: (url, opts) => boundedJson(url, {
        ...opts,
        fetchImpl: async () => { retirePosts++; return new Response(JSON.stringify({ retirement: { state: 'retired' } }), { status: 200, headers: { 'content-type': 'application/json' } }); },
      }),
      session: {
        readCreateHistory: async (id) => {
          entered++;
          if (entered === 2) releaseBarrier();
          await barrier;
          return { lane: createEffectLane(id), identity: null, hash: null, records: [] };
        },
      },
      now: () => window.__clockMs,
    })({
      id: 'pur_1', token: 'tok', address,
      gate: { checkedClaimContext: () => gate.checkedClaimContext(), signCreateClaim: () => {}, expectAgreementCreate: () => {}, coverCreate: () => {}, active: false, openReadbackOnly: async () => {} },
      api: () => {}, origin: location.origin,
      start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } },
      recovery: true,
    });
    const [a1, a2] = await Promise.all([runTab(), runTab()]);
    const after = await descriptors.read('pur_1');
    const a3 = await createStage5({
      descriptors, makeJournal: () => {},
      boundedJson: () => { throw new Error('third tab must not POST'); },
      session: { readCreateHistory: () => { throw new Error('third tab must not read history'); } },
      now: () => window.__clockMs,
    })({
      id: 'pur_1', token: 'tok', address,
      gate: { checkedClaimContext: () => gate.checkedClaimContext(), signCreateClaim: () => {}, expectAgreementCreate: () => {}, coverCreate: () => {}, active: false, openReadbackOnly: async () => {} },
      api: () => {}, origin: location.origin,
      start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } },
      recovery: true,
    });
    return { a1, a2, a3, after, retirePosts };
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR });
  const expected = { kind: 'recovery', answer: 'retired', code: null, scope: SAMPLE_SCOPE, recheck: false };
  assert.deepStrictEqual(out.a1, expected);
  assert.deepStrictEqual(out.a2, expected);
  assert.deepStrictEqual(out.a3, { kind: 'recovery', answer: 'readback_only', code: 'descriptor_missing', scope: null, recheck: false });
  assert.equal(out.after, null);
  assert.equal(out.retirePosts, 2);
});

test('a stalled purchase view read ends at its deadline and the dialog opens with the unknown-send answer and the timeout code', async (t) => {
  const { page, clock, address } = await openRecoveryBrowser(t);
  const wireIso = new Date(clock.now() + 300_000).toISOString();
  await page.evaluate(async ({ address, wireIso, descriptor, hash }) => {
    const { createStage5, createEffectLane, gate, descriptors } = window.__rec;
    await descriptors.commit(descriptor);
    let current = window.__clockMs;
    const timers = [];
    const fakeClock = {
      now: () => current,
      setTimer: (fn, ms) => { const item = { at: current + ms, fn, cancelled: false }; timers.push(item); return () => { item.cancelled = true; }; },
      advance(ms) { current += ms; for (const item of timers) if (!item.cancelled && item.at <= current) { item.cancelled = true; item.fn(); } },
    };
    window.__nowCalls = 0;
    let resolveLate, viewAsked;
    const latePromise = new Promise((r) => { resolveLate = r; });
    const asked = new Promise((r) => { viewAsked = r; });
    window.__resP = createStage5({
      descriptors, makeJournal: () => {}, boundedJson: () => {},
      session: {
        readCreateHistory: async (id) => ({
          lane: createEffectLane(id),
          identity: { operationId: id, pinVersion: 'pin-v1', approvalRevision: descriptor.approvalRevision },
          hash,
          records: [{ seq: 1, kind: 'signed', passId: 'p1' }, { seq: 2, kind: 'broadcast-started', stage: 'broadcast', passId: 'p1' }],
        }),
      },
      now: () => { window.__nowCalls++; return window.__clockMs; },
      clock: fakeClock,
    })({
      id: 'pur_1', token: 'tok', address, gate, api: () => { viewAsked(); return latePromise; }, origin: location.origin,
      start: { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } },
      recovery: true,
    });
    await asked;
    fakeClock.advance(10_000);
    window.__deliverLate = () => resolveLate({ id: 'pur_1', evidence: { protocol: { agreement: { hash: descriptor.agreementHash, anchorReceipt: { height: 7 } } } } });
  }, { address, wireIso, descriptor: SAMPLE_DESCRIPTOR, hash: SIGNED_HASH });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  const text = await dialog.innerText();
  assert.ok(text.includes(EXPECTED_MESSAGES['broadcast-unknown']));
  assert.ok(text.includes('Code: bounded_timeout'));
  await dialog.getByRole('button', { name: 'Close' }).click();
  const out = await page.evaluate(async () => {
    const ans = await window.__resP;
    window.__deliverLate();
    await new Promise((r) => setTimeout(r, 10));
    return { ans, nowCalls: window.__nowCalls, saved: await window.__rec.descriptors.read('pur_1') };
  });
  assert.deepStrictEqual(out.ans, { kind: 'recovery', answer: 'broadcast-unknown', code: 'bounded_timeout', scope: SAMPLE_SCOPE, recheck: true });
  assert.equal(out.nowCalls, 0);
  assert.deepEqual(out.saved, SAMPLE_DESCRIPTOR);
});
