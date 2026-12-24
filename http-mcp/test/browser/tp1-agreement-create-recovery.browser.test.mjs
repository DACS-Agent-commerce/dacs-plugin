// Real-browser recovery hand-off tests for the Agreement creation stage.
// Runs with the purchase path hold standing; skips when DACS_TEST_CHROME is unset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { purchasePathHeld } from '../../src/sdk/purchase-hold.mjs';
import { chromeSkipReason, createCleanupStack, launchTestChrome, openRecordedPage } from '../helpers/embedded-wallet-fixtures.mjs';
import { switchOnHarness } from '../helpers/switch-on-world.mjs';
import { testClock } from '../helpers/relay-world.mjs';

const skip = chromeSkipReason() || false;
const READBACK_ONLY_TEXT = "The state of this purchase's Agreement creation has not been verified. Nothing was signed or sent now.";
const EXPECTED_MESSAGES = {
  readback_only: READBACK_ONLY_TEXT,
  'signed-held': 'The signed request to create this Agreement has no recorded broadcast. Nothing was signed or sent now.',
  'broadcast-unknown': 'It is unclear whether the signed request to create this Agreement reached the network. Nothing was signed or sent now.',
  'pending-retirement': 'The request to create this Agreement is awaiting retirement. Nothing was signed or sent now.',
  retired: 'The request to create this Agreement has been retired. Nothing was signed or sent now.',
};
const LITERAL_ANSWER = { kind: 'recovery', answer: 'readback_only', code: 'not_read', scope: null, recheck: false };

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
    const [{ createStage5 }, { createIntentGate }, { createApprovalController }, { createSdkWalletSession }, { Demos, validateMnemonic }] = await Promise.all([
      import(`${base}/intent/create-stage.mjs`),
      import(`${base}/intent/gate.mjs`),
      import(`${base}/embedded-wallet/approval.mjs`),
      import(`${base}/embedded-wallet/sdk-provider.mjs`),
      import(`${base}/embedded-wallet/demos-runtime.mjs`),
    ]);
    window.__clockMs = initialMs;
    const controller = createApprovalController(document.body, { timeoutMs: 30_000 });
    const gate = createIntentGate({ approve: controller.approve, now: () => window.__clockMs });
    const session = createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, approve: gate.approve });
    const otherSession = createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, approve: async () => true });
    gate.attach(session);
    const [a1, a2] = await Promise.all([session.create(), otherSession.create()]);
    window.__rec = { createStage5, gate, controller, session, otherSession, address: a1.address, otherAddress: a2.address };
    return { address: a1.address, otherAddress: a2.address };
  }, { base, initialMs: clock.now() });
  return { h, clock, page, requests, consoleErrors, ...setup };
}

test("a recovery start with a claimed delivery opens one read-only dialog for the start's wallet and expiry and sends nothing", { skip }, async (t) => {
  const { page, clock, requests, consoleErrors, address } = await openRecoveryBrowser(t);
  const endMs = clock.now() + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const beforeReqs = requests.length;

  await page.evaluate(({ address, wireIso }) => {
    const { createStage5, gate } = window.__rec;
    window.__envelopes = [];
    window.__counts = { desc: 0, api: 0, http: 0, journal: 0 };
    const spyGate = Object.freeze({ ...gate, openReadbackOnly: (n) => { window.__envelopes.push(n); return gate.openReadbackOnly(n); } });
    const stage5 = createStage5({
      descriptors: { commit: () => { window.__counts.desc++; }, read: () => { window.__counts.desc++; }, remove: () => { window.__counts.desc++; } },
      makeJournal: () => { window.__counts.journal++; },
      boundedJson: () => { window.__counts.http++; },
      session: {},
      now: () => window.__clockMs,
    });
    window.__start = { intent: { id: 'rec_1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'del_1', state: 'claimed' } } };
    window.__done = false;
    window.__promise = stage5({ id: 'pur_1', token: 'tok', address, gate: spyGate, api: () => { window.__counts.api++; }, origin: location.origin, view: {}, start: window.__start, recovery: true })
      .then((ans) => { window.__done = true; window.__result = ans; return ans; });
  }, { address, wireIso });

  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  assert.equal(await page.evaluate(() => window.__done), false);
  await dialog.getByRole('button', { name: 'Close' }).click();
  const out = await page.evaluate(async () => {
    const res = await window.__promise;
    return { res, env: window.__envelopes[0], frozen: Object.isFrozen(window.__envelopes[0]), sameRef: res === window.__envelopes[0].answer, start: window.__start, counts: window.__counts };
  });
  assert.equal(out.frozen, true);
  assert.equal(out.sameRef, true);
  assert.deepEqual(out.env, { wallet: address, expiresAt: endMs, answer: LITERAL_ANSWER });
  assert.deepEqual(out.res, LITERAL_ANSWER);
  assert.equal(out.start.intent.expiresAt, wireIso);
  assert.deepEqual(out.counts, { desc: 0, api: 0, http: 0, journal: 0 });
  assert.equal(requests.length, beforeReqs);
  assert.deepEqual(consoleErrors, []);
});

test('a recovery start without a claimed delivery is refused before any dialog opens', { skip }, async (t) => {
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

test('the read-only dialog is refused for another wallet, a locked wallet and an expired start', { skip }, async (t) => {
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
  }, { address, otherAddress, endMs, wireIso, answer: LITERAL_ANSWER });
  assert.deepEqual(out, {
    otherGate: 'IntentMismatch:wallet', otherStage: 'IntentMismatch:wallet',
    expGate: 'IntentMismatch:expiry', expStage: 'IntentMismatch:expiry',
    lockGate: 'IntentMismatch:wallet', lockStage: 'IntentMismatch:wallet',
    dialogs: 0,
  });
});

test('the read-only dialog has no approve button and leaves no approved start, claim, pass or create permit', { skip }, async (t) => {
  const { page, clock, requests, address } = await openRecoveryBrowser(t);
  const endMs = clock.now() + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const beforeReqs = requests.length;
  await page.evaluate(({ address, wireIso }) => {
    const { createStage5, gate } = window.__rec;
    const stage5 = createStage5({ descriptors: {}, makeJournal: () => {}, boundedJson: () => {}, session: {}, now: () => window.__clockMs });
    const start = { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'claimed' } } };
    window.__p = stage5({ id: 'pur_1', token: 'tok', address, gate, api: () => {}, origin: location.origin, start, recovery: true });
  }, { address, wireIso });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  assert.equal(await dialog.getByRole('button').count(), 1);
  assert.equal(await dialog.getByRole('button', { name: 'Close' }).count(), 1);
  const text = await dialog.innerText();
  assert.ok(text.includes(READBACK_ONLY_TEXT));
  assert.ok(text.includes('Code: not_read'));
  for (const forbidden of ['Approve', 'Reject', 'Wallet action', 'Exact content', 'Approving allows']) {
    assert.equal(text.includes(forbidden), false, forbidden);
  }
  assert.equal(await dialog.locator('[aria-label="Exact content to approve"]').count(), 0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.__p);
  assert.equal(await page.evaluate(() => window.__rec.gate.active), false);
  assert.equal(requests.length, beforeReqs);
});

test('a malformed hand-off envelope is refused before any dialog opens', { skip }, async (t) => {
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
  }, { address, endMs, wireIso, answer: LITERAL_ANSWER });
  assert.equal(out.dialogs, 0);
  assert.ok(out.errs.every((e) => e === 'TypeError:openReadbackOnly needs { wallet, expiresAt, answer }'));
  assert.equal(out.recTypeErr, 'TypeError:stage5 recovery must be true or absent');

  // Positive control for all five recovery answers with null code and object scope.
  for (const [name, expected] of Object.entries(EXPECTED_MESSAGES)) {
    await page.evaluate(({ address, endMs, name }) => {
      window.__p5 = window.__rec.gate.openReadbackOnly({ wallet: address, expiresAt: endMs, answer: { kind: 'recovery', answer: name, code: null, scope: { h: '1' }, recheck: false } });
    }, { address, endMs, name });
    const dialog = page.getByRole('dialog', { name: 'Information' });
    await dialog.waitFor();
    const body = await dialog.innerText();
    assert.ok(body.includes(expected), name);
    assert.equal(body.includes('Code:'), false, name);
    await dialog.getByRole('button', { name: 'Close' }).click();
    await page.evaluate(() => window.__p5);
  }
});

test('a recovery start reads no purchase history, signs nothing, and makes no claim, pass, journal, relay or send call', { skip }, async (t) => {
  const { page, clock, requests, address } = await openRecoveryBrowser(t);
  const endMs = clock.now() + 300_000;
  const wireIso = new Date(endMs).toISOString();
  const beforeReqs = requests.length;
  await page.evaluate(({ address, wireIso }) => {
    const { createStage5, gate, session } = window.__rec;
    window.__sessionCalls = [];
    const origReq = session.request.bind(session);
    session.request = (...a) => { window.__sessionCalls.push(a[0]?.method); return origReq(...a); };
    const stage5 = createStage5({ descriptors: { read: () => { window.__sessionCalls.push('desc'); } }, makeJournal: () => { window.__sessionCalls.push('journal'); }, boundedJson: () => { window.__sessionCalls.push('http'); }, session, now: () => window.__clockMs });
    const start = { intent: { id: 'r1', expiresAt: wireIso }, resume: { kind: 'create-recovery', delivery: { id: 'd1', state: 'claimed' } } };
    window.__p6 = stage5({ id: 'pur_1', token: 'tok', address, gate, api: () => { window.__sessionCalls.push('api'); }, origin: location.origin, start, recovery: true });
  }, { address, wireIso });
  const dialog = page.getByRole('dialog', { name: 'Information' });
  await dialog.waitFor();
  const text = await dialog.innerText();
  assert.ok(text.includes(READBACK_ONLY_TEXT));
  assert.ok(text.includes('Code: not_read'));
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.evaluate(() => window.__p6);
  assert.deepEqual(await page.evaluate(() => window.__sessionCalls), []);
  assert.equal(requests.length, beforeReqs);
});

test('a forward start is refused before any request or dialog', { skip }, async (t) => {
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
      return { ok: false, name: e.name, isPlainError: e.constructor === Error, message: e.message, dialogs: document.querySelectorAll('dialog').length };
    }
  }, { address, wireIso });
  assert.equal(res.ok, false);
  assert.equal(res.isPlainError, true);
  assert.equal(res.message, 'The Agreement creation stage is not available; nothing was requested.');
  assert.equal(res.dialogs, 0);
  assert.equal(requests.length, beforeReqs);
});
