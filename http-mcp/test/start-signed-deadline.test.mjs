// Signed steps in start-flow.mjs and create-stage.mjs wait longer than the server's 30 s askWaitMs.
// Answers after 12 s and 29 s succeed; a timeout reports an unknown outcome, reads back the purchase, and never resends.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { boundedJson } from '../public/portal/embedded-wallet/bounded-http.mjs';
import { createStage5 } from '../public/portal-intent/create-stage.mjs';
import { buildIntent } from '../public/portal-intent/intent.mjs';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { sameWireProfile } from '../public/portal/seller-session-delegation.mjs';
import { createDescriptorStore } from '../public/portal/agreement-create-descriptor.mjs';
import { PURPOSES, renderChallengeMessage } from '../src/wallet/challenges.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';
import { now as NOW, purchase } from './helpers/tp1-create-content.mjs';

function makeClock() {
  let at = 0;
  const timers = new Set();
  const clock = {
    now: () => at,
    setTimer(fn, ms) {
      const entry = { at: at + ms, fn };
      timers.add(entry);
      return () => timers.delete(entry);
    },
    async advance(ms) {
      const target = at + ms;
      while (true) {
        const next = [...timers].filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next);
        at = next.at;
        next.fn();
        await Promise.resolve();
      }
      at = target;
      await Promise.resolve();
    },
  };
  return clock;
}

const jsonResponse = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('start-flow signed step succeeds after 12 s and 29 s, and reads back once without resending after timeout', async () => {
  for (const delayMs of [12_000, 29_000]) {
    const fx = await makeStagedFixture({ resumeKind: 'accepted' });
    const clock = makeClock();
    const calls = [];
    let signSent; const waitSign = new Promise((r) => { signSent = r; });
    const fetchImpl = async (url, { signal }) => {
      const stage = url.split('/').at(-1);
      calls.push(stage);
      if (stage !== 'sign') return jsonResponse(fx.answers[stage].status, fx.answers[stage].json);
      signSent();
      return new Promise((resolve, reject) => {
        const cancel = clock.setTimer(() => resolve(jsonResponse(fx.answers.sign.status, fx.answers.sign.json)), delayMs);
        signal.addEventListener('abort', () => { cancel(); reject(signal.reason); }, { once: true });
      });
    };
    const w = makeStagedWorld(fx);
    const run = runStart({
      ...w.runArgs(),
      boundedJson: (url, opts) => boundedJson(url, { ...opts, fetchImpl, clock }),
    });
    await waitSign;
    await clock.advance(delayMs);
    const out = await run;
    assert.equal(out.status, 'awaiting_approval', `${delayMs} ms`);
    assert.equal(calls.filter((s) => s === 'sign').length, 1, `${delayMs} ms`);
  }

  // Timeout past the deadline: unknown outcome, reads /view back, never resends.
  const fx = await makeStagedFixture({ resumeKind: 'accepted' });
  const clock = makeClock();
  const calls = [], views = [];
  let signSent; const waitSign = new Promise((r) => { signSent = r; });
  const fetchImpl = async (url, { signal }) => {
    const stage = url.split('/').at(-1);
    calls.push(stage);
    if (stage !== 'sign') return jsonResponse(fx.answers[stage].status, fx.answers[stage].json);
    signSent();
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const w = makeStagedWorld(fx);
  const run = runStart({
    ...w.runArgs(),
    api: async (path, body) => { views.push({ path, body }); return { id: fx.input.view.id, status: 'agreement_pending' }; },
    boundedJson: (url, opts) => boundedJson(url, { ...opts, fetchImpl, clock }),
  });
  await waitSign;
  await clock.advance(36_000);
  const err = await run.then(() => null, (e) => e);
  assert.ok(err, 'timed out');
  assert.equal(err.code, 'bounded_timeout');
  assert.equal(err.outcomeUnknown, true);
  assert.match(err.message, /outcome unknown/i);
  assert.equal(calls.filter((s) => s === 'sign').length, 1, 'never resent');
  assert.equal(views.length, 1, 'read state back');
  assert.equal(views[0].path, `/portal/api/purchase/${fx.input.view.id}/view`);
});

test('create-stage claim succeeds after 12 s and 29 s, and reads back once without resending after timeout', async () => {
  const ORIGIN = 'https://portal.example', AGREEMENT = 'cd'.repeat(32), JOURNAL = 'J'.repeat(43);
  const RELAY = { capability: 'R'.repeat(43), expiresAt: '2026-10-27T12:00:00.000Z' };
  const input = purchase(sameWireProfile), intent = await buildIntent(input);
  const PURCHASE = input.view.id, NONCE = 1;
  const fullView = () => ({ id: PURCHASE, status: 'agreement_pending', termsHash: input.view.termsHash, evidence: {}, terms: structuredClone(input.view.terms) });

  async function runWithDelay(delayMs) {
    const clock = makeClock(), calls = [], views = [], idb = createFakeIndexedDb();
    let claimSent; const waitClaim = new Promise((r) => { claimSent = r; });
    const requestText = canonicalize({ kind: 'devnet-agreement-storage-create', transaction: { content: { nonce: NONCE } } });
    const requestHash = sha256Hex(requestText);
    const delivery = { id: 'd'.repeat(22), state: 'issued', requestHash, feeCeilingOs: intent.fees.perWriteOs, retirement: null };
    const expiresAt = new Date(NOW + 60_000).toISOString();
    const served = {
      challengeId: `chl_${'c'.repeat(16)}`, expiresAt, delivery,
      message: renderChallengeMessage({
        origin: ORIGIN, purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address: intent.wallet, nonce: 'n'.repeat(22),
        issuedAt: new Date(NOW).toISOString(), expiresAt,
        binding: { operation: intent.purchase, 'terms-hash': intent.termsHash, 'agreement-hash': AGREEMENT, start: intent.record,
          delivery: delivery.id, 'request-hash': requestHash, 'delivery-expires': String(intent.expiresAt), account: intent.account },
      }),
    };
    const claimed = {
      delivery: { id: delivery.id, state: 'claimed', requestHash, kind: 'agreement-create', feeCeilingOs: delivery.feeCeilingOs },
      request: Buffer.from(requestText).toString('base64'), journalCapability: JOURNAL, relayAccess: { ...RELAY },
    };
    const fetchImpl = async (url, { signal }) => {
      const action = url.split('/').at(-1);
      calls.push(action);
      if (action === 'challenge') return jsonResponse(200, served);
      if (action === 'result') return jsonResponse(200, { recorded: true, count: 1 });
      claimSent();
      if (delayMs === null) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return new Promise((resolve, reject) => {
        const cancel = clock.setTimer(() => resolve(jsonResponse(200, claimed)), delayMs);
        signal.addEventListener('abort', () => { cancel(); reject(signal.reason); }, { once: true });
      });
    };
    const session = {
      bindCreateJournal: () => ({ lane: 'lane', unbind() {} }),
      setRelayAccess() {},
      request: async () => ({ success: true, data: { hash: 'ab'.repeat(32), nonce: NONCE }, error: null }),
    };
    const gate = {
      checkedClaimContext: () => Object.freeze({ intent, agreementHash: AGREEMENT }),
      signCreateClaim: async (_given, { submit }) => ({ submitted: await submit('signature') }),
      expectAgreementCreate() {},
      coverCreate: (s) => ({ request: (args, opts) => s.request(args, opts) }),
      openReadbackOnly() { throw new Error('unexpected openReadbackOnly'); },
    };
    const run = createStage5({
      descriptors: createDescriptorStore({ indexedDB: idb }),
      makeJournal: () => ({}),
      boundedJson: (url, opts) => boundedJson(url, { ...opts, fetchImpl, clock }),
      session,
      now: () => NOW,
    })({
      id: PURCHASE, token: 'token', address: intent.wallet, gate,
      api: async (path) => { views.push(path); return fullView(); },
      origin: ORIGIN, start: { intent: { id: intent.record, expiresAt: input.start.intent.expiresAt } },
    });
    await waitClaim;
    await clock.advance(delayMs ?? 36_000);
    return { result: await run, calls, views };
  }

  for (const delayMs of [12_000, 29_000]) {
    const out = await runWithDelay(delayMs);
    assert.deepEqual([out.result.outcome, out.calls.filter((a) => a === 'claim').length, out.views.length], ['submitted', 1, 1], `${delayMs} ms`);
  }

  const timedOut = await runWithDelay(null);
  assert.deepEqual([timedOut.result.outcome, timedOut.result.code, timedOut.calls.filter((a) => a === 'claim').length, timedOut.views.length], ['readback_only', 'claim_answer_missing', 1, 1]);
  assert.equal(timedOut.views[0], `/portal/api/purchase/${PURCHASE}/view`);
});
