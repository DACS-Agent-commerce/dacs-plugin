import test from 'node:test';
import assert from 'node:assert/strict';
import { createIntentGate } from '../public/portal-intent/gate.mjs';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../public/portal/seller-session-delegation.mjs';
import { makeServedClaim, makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';

function tab(fixture, during, response, checkSignature) {
  const w = makeStagedWorld(fixture), calls = [], saved = [], claims = new Set();
  let changed = false;
  const wait = async phase => {
    await Promise.resolve();
    if (during === phase) changed = true;
  };
  w.onCheck = () => changed ? response(w) : undefined;
  const gate = createIntentGate({
    approve: async () => true, checkDelegation: checkSellerSessionDelegation, sameWireProfile,
    tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => w.time, checkSignature,
    async claimSignature({ record }, step) {
      const key = JSON.stringify([record, step]);
      if (claims.has(key)) throw new Error('Already requested');
      claims.add(key);
      await wait('claim');
    },
  });
  const address = fixture.intent.wallet;
  gate.attach({
    isLocked: () => false, getPublicAccount: () => ({ address }),
    async request({ method, params, effect }) {
      if (method === 'readEffectHistory') {
        await wait('lane');
        return { success: true, data: { lane: params[0].lane, records: [], hash: null, identity: null } };
      }
      calls.push(method);
      assert.equal(await gate.approve({ method, address, message: params[0] }), true);
      if (during === 'question') {
        await wait('question');
        if (effect?.approvalRefresh && await effect.approvalRefresh() !== true) return { success: false, error: { code: 'approval_consumed' } };
      }
      const signature = 'TEST-signature';
      saved.push(params[0]);
      const submitted = effect?.submit && await effect.submit(signature);
      return { success: true, data: { signature, submitted } };
    },
  });
  return { w, gate, claims, run: () => runStart({ ...w.runArgs(), gate }),
    counts: () => [calls.length, saved.length, w.posts.filter(post => post.stage === 'sign').length] };
}

const refuse = error => () => ({ status: 409, json: { error, message: 'Unavailable' } });
for (const phase of ['lane', 'claim']) {
  test(`the final Agreement read follows the ${phase} wait`, async t => {
    const fixture = await makeStagedFixture({ resumeKind: 'accepted' });
    for (const [state, answer, reason] of [
      ['pause', refuse('writes_suspended'), /paused/i], ['stop', refuse('writes_stopped'), /stopped/i],
      ['wallet link', refuse('recovery_held'), /linked wallet|wallet link/i], ['saved plan', refuse('invalid_state'), /changed/i],
      ['lost answer', () => new Error('No response'), /unknown/i],
      ['incomplete answer', () => ({ json: { ready: true } }), /unknown/i],
      ['different purchase', () => ({ json: { id: 'other', ready: true } }), /unknown/i],
      ['expiry', w => { w.time = fixture.intent.expiresAt; }, /expired/i],
    ]) await t.test(state, async () => {
      const page = tab(fixture, phase, answer);
      const error = await page.run().catch(cause => cause);
      assert.deepEqual(page.counts(), [0, 0, 0]);
      assert.equal(page.claims.size, 1);
      assert.equal(error.notAsked, true);
      assert.match(error.message, reason);
      assert.equal(page.w.checks.length, 2);
      assert.deepEqual(page.w.checks[1], page.w.checks[0]);
    });
  });
}

test('one matching read after the claim permits one Agreement signature and one submission', async () => {
  const page = tab(await makeStagedFixture({ resumeKind: 'accepted' }));
  await page.run();
  assert.deepEqual(page.counts(), [1, 1, 1]);
  assert.equal(page.w.checks.length, 2);
  assert.deepEqual(page.w.checks[1], page.w.checks[0]);
});

test('each new seller signature checks the reviewed step before the wallet call', async () => {
  const fixture = await makeStagedFixture(), page = tab(fixture);
  await page.run();
  const { sessionNonce, expiresAt, generatedAt } = page.w.checks[2].signature;
  assert.deepEqual({ sessionNonce, expiresAt, generatedAt }, { ...fixture.challenge, ...fixture.challengeScope });
  assert.deepEqual(page.w.checks.map(body => body.signature?.step ?? 'agreement'),
    ['begin', 'delegation', 'identity', 'agreement', 'agreement']);
  assert.deepEqual(page.counts(), [4, 4, 1]);
});

test('a purchase signature needs an affirmative callback on either profile', async () => {
  const fixture = await makeStagedFixture();
  for (const profile of [fixture.intent.profile, 'fixture']) {
    for (const check of [undefined, () => false, () => undefined, () => true]) {
      const page = tab(fixture, null, null, check);
      const intent = { ...fixture.intent, profile,
        agreement: { ...fixture.intent.agreement, generatedAt: fixture.draft.generatedAt, deadline: fixture.draft.terms.deadline },
        identity: { bundleHash: 'TEST', presentedAt: fixture.draft.generatedAt } };
      await page.gate.open(intent);
      const sign = () => page.gate.signDelegation(intent.delegation, { message: fixture.delegation.message, submit: async () => true });
      const expected = check?.() === true ? 1 : 0;
      if (expected) await sign();
      else await assert.rejects(sign, /check|unknown/i);
      assert.deepEqual(page.counts(), [expected, expected, 0]);
    }
  }
});

test('a late final answer keeps the claim and directs the buyer to the saved purchase', async () => {
  const page = tab(await makeStagedFixture({ resumeKind: 'accepted' }), 'claim', w => { w.time += 10_000; });
  const held = await page.run().catch(error => error);
  assert.deepEqual(page.counts(), [0, 0, 0]);
  assert.match(held.message, /unknown/i);
  assert.match(held.message, /claim stays held/i);
  assert.match(held.message, /new Start/i);
  assert.match(held.message, /check the saved purchase/i);
  page.w.onCheck = () => undefined;
  await assert.rejects(page.run(), { outcomeUnknown: true });
  assert.equal(page.claims.size, 1);
  assert.deepEqual(page.counts(), [0, 0, 0]);
});

test('the pinned wallet refreshes the same Agreement after asking', async () => {
  const fixture = await makeStagedFixture({ resumeKind: 'accepted' });
  for (const [response, reason] of [[refuse('writes_suspended'), /paused/i], [refuse('recovery_held'), /linked wallet/i], [() => new Error('No response'), /unknown/i]]) {
    const page = tab(fixture, 'question', response);
    const held = await page.run().catch(error => error);
    assert.deepEqual(page.counts(), [1, 0, 0]);
    assert.match(held.message, reason);
    assert.match(held.message, /held/i);
    assert.deepEqual(page.w.checks[2], page.w.checks[1]);
  }
});

test('the order request checks the claimed delivery just before calling its wallet', async () => {
  const fixture = await makeStagedFixture({ resumeKind: 'signed' }), served = makeServedClaim(fixture);
  const page = tab(fixture);
  let asked = 0;
  const stage5 = async ({ gate, origin }) => {
    await gate.signCreateClaim(served, { origin, start: fixture.intent.record, submit: async () => ({}) });
    gate.expectAgreementCreate();
    page.w.onCheck = refuse('writes_suspended');
    const order = gate.coverCreate({ request() { asked++; } });
    await assert.rejects(order.request({ method: 'sendTransaction', effect: { operationId: fixture.intent.purchase } },
      { feeCeilingOs: served.delivery.feeCeilingOs }), error => {
      assert.match(error.message, /paused/i);
      assert.doesNotMatch(error.message, /signature claim/i);
      return error.notAsked === true;
    });
    assert.equal(asked, 0);
    return { view: null };
  };
  await runStart({ ...page.w.runArgs(), gate: page.gate, stage5 });
  const [claim, order] = page.w.checks.map(check => check.signature);
  assert.equal(claim.challengeId, served.challengeId);
  assert.equal(order.step, 'agreementCreate');
  assert.equal(order.requestHash, served.delivery.requestHash);
  assert.equal(order.deliveryId, served.delivery.id);
});
