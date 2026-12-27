// Integration rows for staged testnet Start: live signed resume vs restart readback-only,
// create-recovery, start fence ordering, stage-3 polling and timeout, boundedJson per-route
// validators, sellerTextLine display points, page boot profile classification, purchases-off
// behaviour, fee ceiling forwarding, wire vectors and approval driver unit checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { canonicalize, compositeVerificationAddress, sha256Hex } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { BoundedHttpError } from '../public/portal/embedded-wallet/bounded-http.mjs';
import { checkSellerSessionDelegation, sameWireProfile } from '../public/portal/seller-session-delegation.mjs';
import { TP1_IDENTITY_RECORD } from '../public/portal/tp1-identity-record.mjs';
import { DACS_STORAGE_ANCHOR_CHAIN_IDENTITY } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import * as portal from '../public/portal-intent/intent.mjs';
import { sellerTextLine } from '../public/portal/seller-text.mjs';
import { purchaseRefusalText } from '../src/sdk/purchase-refusals.mjs';
import { createPurchasesOff, PURCHASE_SERVICE_ACTIVE } from '../src/sdk/activation-seams.mjs';
import { preflightSwitchOn } from '../src/sdk/switch-on.mjs';
import { startHarness } from './helpers/harness.mjs';
import { portalHarness } from './helpers/portal-auto-harness.mjs';
import { flush } from './helpers/portal-auto-dom.mjs';
import { driveStartApproval } from './helpers/start-staged-approval.mjs';
import { makeServedClaim, makeStagedFixture, makeStagedWorld, ORIGIN } from './helpers/start-staged-tp1-world.mjs';
import { now, purchase } from './helpers/tp1-create-content.mjs';

test('live signed resume restores checked Agreement without a second signature and hands view to stage5; restart stays passive readback only', async () => {
  // Before Agreement restoration, signCreateClaim refuses; after signed resume restoration, stage5 gets exact forward shape and one signCreateClaim succeeds.
  const fx = await makeStagedFixture({ resumeKind: 'signed' });
  const served = makeServedClaim(fx);
  {
    const pre = makeStagedWorld(fx);
    await pre.gate.open(fx.intent, { start: pre.gate.beginStart(pre.wallet) });
    await assert.rejects(pre.gate.signCreateClaim(served, { origin: ORIGIN, start: fx.intent.record, submit: async () => ({}) }), { name: 'IntentMismatch', field: 'agreement' });
    assert.equal(pre.signed.length, 0);
  }
  let claimSubmits = 0;
  const w = makeStagedWorld(fx, {
    stage5: async (args) => {
      w.stage5Calls.push(args);
      assert.deepEqual(Object.keys(args).sort(), ['address', 'api', 'gate', 'id', 'origin', 'start', 'token', 'view']);
      assert.equal(args.recovery, undefined);
      assert.equal(typeof args.api, 'function');
      assert.equal(args.origin, ORIGIN);
      assert.equal(args.start.intent.id, fx.intent.record);
      const claimed = await args.gate.signCreateClaim(served, { origin: args.origin, start: args.start.intent.id, submit: async (sig) => { claimSubmits += 1; return { claimed: true, sig }; } });
      assert.equal(claimed.submitted.claimed, true);
      return args.view;
    },
  });
  const view = await runStart(w.runArgs());
  assert.equal(view.delivery.state, 'issued');
  assert.deepEqual(w.signed.map((s) => s.purpose), ['create-claim'], 'zero Agreement signatures, one create-claim after restoration');
  assert.equal(claimSubmits, 1);
  assert.deepEqual(w.posts.map((p) => p.stage), ['start', 'sign']);
  assert.deepEqual(Object.keys(w.posts[1].body).sort(), ['intent', 'token'], 'unsigned stage 4 POST');
  assert.equal(w.stage5Calls.length, 1);
  assert.equal(w.stage5Calls[0].view.delivery.state, 'issued');

  // With stage5 unset, signed resume returns stage 4 view directly.
  const noHook = makeStagedWorld(fx);
  const direct = await runStart({ ...noHook.runArgs(), stage5: null });
  assert.equal(direct.delivery.state, 'issued');
  assert.equal(noHook.signed.length, 0);

  // Clean restart at the same cut: page only reads /view, shows saved status, never invokes runStart or signs.
  const h = portalHarness(
    { status: 'agreement_pending', delivery: fx.delivery, evidence: { protocol: { stage: 'agreement-signing' } } },
    async (path) => {
      if (path.includes('/intent/')) throw new Error('restart must never post to intent routes');
      return { ok: true, data: {} };
    },
    { page: 'hooked', pageSdk: true },
  );
  let runStartCalled = 0;
  h.context.spy = { covers: () => true, run: async () => { runStartCalled += 1; return {}; } };
  vm.runInContext('startIntent=spy', h.context);
  await h.start();
  assert.deepEqual(h.requests.map((r) => r.path), ['/portal/api/purchase/TEST/view']);
  assert.equal(runStartCalled, 0);
  assert.equal(h.wallet.length, 0);

  // Unreadable view after restart fails closed without starting anything.
  const bad = portalHarness(
    { status: 'agreement_pending' },
    async () => ({ ok: false, status: 503, data: {} }),
    {
      page: 'hooked',
      pageSdk: true,
      transport: async () => ({ ok: false, status: 503, json: async () => ({ error: 'unavailable', message: 'unknown purchase status' }) }),
    },
  );
  bad.context.spy = { covers: () => true, run: async () => { runStartCalled += 1; return {}; } };
  vm.runInContext('startIntent=spy', bad.context);
  await assert.rejects(bad.start(), /unknown|failed/i);
  assert.equal(runStartCalled, 0);
  assert.equal(bad.wallet.length, 0);
});

test('create-recovery branches before buildIntent and gate.open, makes zero stage 2-4 calls, and calls stage5 once with recovery: true', async () => {
  const fx = await makeStagedFixture({ resumeKind: 'create-recovery' });
  const recoveryResult = { kind: 'recovery', answer: 'readback_only', code: 'not_read', scope: null, recheck: false };
  const w = makeStagedWorld(fx, {
    stage5: async (args) => { w.stage5Calls.push(args); return recoveryResult; },
  });
  let openCalls = 0;
  const origOpen = w.gate.open;
  const gate = { ...w.gate, open: async (...args) => { openCalls += 1; return origOpen(...args); } };
  const result = await runStart({ ...w.runArgs(), gate });
  assert.deepEqual(result, recoveryResult);
  assert.equal(openCalls, 0);
  assert.equal(w.dialogs.length, 0);
  assert.equal(w.signed.length, 0);
  assert.deepEqual(w.posts.map((p) => p.stage), ['start']);
  assert.equal(w.stage5Calls.length, 1);
  const call = w.stage5Calls[0];
  assert.deepEqual(Object.keys(call).sort(), ['address', 'api', 'gate', 'id', 'origin', 'recovery', 'start', 'token', 'view']);
  assert.equal(call.recovery, true);
  assert.equal(call.start.resume.kind, 'create-recovery');
  assert.equal(call.start.resume.delivery.state, 'claimed');
  assert.equal(new Date(Date.parse(call.start.intent.expiresAt)).toISOString(), call.start.intent.expiresAt);

  // Without stage5, create-recovery falls back to recheck() rather than returning the stale Start view.
  let rechecks = 0;
  const refreshed = { ...fx.baseView, status: 'awaiting_approval', delivery: fx.delivery };
  const w2 = makeStagedWorld(fx, { recheck: async () => { rechecks += 1; return refreshed; } });
  const rechecked = await runStart({ ...w2.runArgs(), stage5: null });
  assert.equal(rechecks, 1);
  assert.deepEqual(rechecked, refreshed);
  assert.deepEqual(w2.posts.map((p) => p.stage), ['start']);
  assert.equal(w2.dialogs.length, 0);
  assert.equal(w2.signed.length, 0);
});

test('a newly signed and a resumed Start wait for stage5 while the Start is open and return its answer itself', async () => {
  for (const resumeKind of ['begin', 'signed']) {
    const answer = Object.freeze({ kind: 'stage-answer' });
    let openDuringStage = null;
    const w = makeStagedWorld(await makeStagedFixture({ resumeKind }), {
      stage5: async (args) => {
        w.stage5Calls.push(args);
        await flush();
        openDuringStage = args.gate.active;
        return answer;
      },
    });
    assert.strictEqual(await runStart(w.runArgs()), answer, resumeKind);
    assert.equal(openDuringStage, true, resumeKind);
    assert.equal(w.gate.active, false, resumeKind);
    assert.deepEqual(w.stage5Calls.map((args) => args.recovery), [undefined], resumeKind);
  }
});

test('Start calls gate.beginStart before any digest or stage 2 request and opens the gate with that exact fence', async () => {
  const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
  const w = makeStagedWorld(fx);
  const events = [];
  let issuedFence = null;
  let openedWithFence = null;
  const origBegin = w.gate.beginStart;
  const origOpen = w.gate.open;
  const gate = {
    ...w.gate,
    beginStart(wallet, check) {
      issuedFence = origBegin(wallet, check);
      events.push('beginStart');
      return issuedFence;
    },
    async open(intent, options) {
      openedWithFence = options?.start;
      events.push('open');
      return origOpen(intent, options);
    },
  };
  await runStart({ ...w.runArgs(), gate });
  assert.deepEqual(events, ['beginStart', 'open']);
  assert.equal(openedWithFence, issuedFence);
});

test('stage 3 polls presentation 202 and context plan_in_progress unsigned at >=2s spacing with 65s deadline, stops on held context and logs unknown on timeout', async () => {
  // Presentation 202 -> unsigned poll -> 200; context 202 plan_in_progress -> unsigned poll -> 200.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    let presCount = 0;
    let ctxCount = 0;
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => {
        if (stage === 'presentation') {
          presCount += 1;
          if (presCount === 1) return { status: 202, json: { error: 'context_attempt_pending', message: 'still checking identity' } };
          return fx.answers.presentation;
        }
        if (stage === 'context') {
          ctxCount += 1;
          if (ctxCount === 1) return { status: 202, json: { error: 'plan_in_progress', message: 'planning Agreement' } };
          return fx.answers.context;
        }
        return fx.answers[stage];
      },
    });
    const view = await runStart(w.runArgs());
    assert.equal(view.status, 'awaiting_approval');
    assert.equal(presCount, 2);
    assert.equal(ctxCount, 2);
    assert.equal(w.signed.filter((s) => s.purpose === 'identity-presentation').length, 1, 'no second presentation signature');
    assert.deepEqual(Object.keys(w.posts.filter((p) => p.stage === 'presentation')[1].body).sort(), ['intent', 'token']);
    assert.ok(w.waits.length >= 2 && w.waits.every((ms) => ms >= 2000));
    const deadlines = w.boundedCalls.map((c) => [c.url.split('/').at(-1), c.deadlineMs]);
    assert.deepEqual(deadlines, [
      ['start', 35000], ['delegation', 35000], ['presentation', 35000], ['presentation', 65000],
      ['context', 65000], ['context', 65000], ['sign', 35000],
    ]);
  }

  // Context 202 context_attempt_pending stops active polling immediately (passive readback only).
  {
    const fx = await makeStagedFixture({ resumeKind: 'pending-context' });
    let ctxCalls = 0;
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => {
        if (stage === 'context') {
          ctxCalls += 1;
          return { status: 202, json: { error: 'context_attempt_pending', message: 'context attempt held' } };
        }
        return fx.answers[stage];
      },
    });
    await assert.rejects(runStart(w.runArgs()), { code: 'context_attempt_pending', readbackOnly: true });
    assert.equal(ctxCalls, 1, 'stopped polling immediately');
    assert.equal(w.waits.length, 0);
    assert.equal(w.signed.length, 0);
  }

  // Stage-3 bounded_timeout logs unknown outcome (not "checking", not bare code) and grants no signature.
  {
    const fx = await makeStagedFixture({ resumeKind: 'pending-context' });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => {
        if (stage === 'context') throw new BoundedHttpError('bounded_timeout', { invoked: true });
        return fx.answers[stage];
      },
    });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err);
    assert.equal(err.code, 'bounded_timeout');
    assert.equal(err.outcomeUnknown, true);
    assert.notEqual(err.message, 'bounded_timeout');
    assert.ok(err.message.includes(fx.input.view.id));
    assert.doesNotMatch(err.message, /checking/i);
    assert.equal(w.signed.length, 0);
    assert.ok(w.logs.some((l) => /Stage 3 timed out: outcome unknown; nothing is signed again/i.test(l.text)));
    assert.ok(w.logs.every((l) => !/unknown, checking/i.test(l.text)));
  }

  // Unsigned start timeout also reports readable unknown outcome instead of bare bounded_timeout.
  {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => {
        if (stage === 'start') throw new BoundedHttpError('bounded_timeout', { invoked: true });
        return fx.answers[stage];
      },
    });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err && err.code === 'bounded_timeout' && err.outcomeUnknown === true);
    assert.notEqual(err.message, 'bounded_timeout');
    assert.ok(err.message.includes(fx.input.view.id));
    assert.equal(w.signed.length, 0);
  }

  // Lost connection or any unreadable answer (proxy 502 HTML, uppercase 500 error code, 202, unknown status, wrong form, >64 KiB)
  // after every signed send reports lost-connection unknown outcome with order number and signs nothing again.
  for (const [stageName, resumeKind, expectedSigned] of [
    ['begin', 'begin', 1],
    ['delegation', 'begin', 2],
    ['presentation', 'reuse-delegation', 1],
    ['sign', 'accepted', 1],
  ]) {
    const unreadableCases = [
      ['bounded_network', () => { throw new BoundedHttpError('bounded_network', { invoked: true }); }, 'bounded_network'],
      ['bounded_timeout', () => { throw new BoundedHttpError('bounded_timeout', { invoked: true }); }, 'bounded_timeout'],
      ['proxy 502 HTML', () => ({ status: 502, raw: '<html><body>502 Bad Gateway</body></html>' }), 'bounded_malformed'],
      ['500 uppercase code', () => ({ status: 500, json: { error: 'INTERNAL_ERROR', message: 'boom' } }), 'bounded_shape'],
      ['unknown status 201', () => ({ status: 201, json: { ok: true } }), 'bounded_shape'],
      ['wrong shape 200', () => ({ status: 200, json: { unexpected: true } }), 'bounded_shape'],
      ['oversize >64KiB', () => ({ status: 200, raw: 'x'.repeat(65_537) }), 'bounded_too_large'],
      ...(stageName !== 'presentation' ? [['202 on non-poll stage', () => ({ status: 202, json: { error: 'plan_in_progress', message: 'wait' } }), 'bounded_shape']] : []),
      ...(stageName === 'sign' ? [['200 missing delivery', (f) => ({ status: 200, json: { ...structuredClone(f.answers.sign.json), delivery: null } }), 'bounded_shape']] : []),
    ];
    for (const [label, respond, expectedCode] of unreadableCases) {
      const fx = await makeStagedFixture({ resumeKind, needsProof: true });
      const w = makeStagedWorld(fx, {
        onStage: async (stage) => (stage === stageName ? respond(fx) : fx.answers[stage]),
      });
      const err = await runStart(w.runArgs()).then(() => null, (e) => e);
      assert.ok(err, `${stageName}/${label}`);
      assert.equal(err.code, expectedCode, `${stageName}/${label}`);
      assert.equal(err.outcomeUnknown, true, `${stageName}/${label}`);
      assert.notEqual(err.message, expectedCode, `${stageName}/${label}: not bare code`);
      assert.match(err.message, /Connection lost after signing .*outcome unknown, nothing is signed again/i, `${stageName}/${label}`);
      assert.ok(err.message.includes(fx.input.view.id), `${stageName}/${label}: includes order number`);
      assert.match(err.message, /check purchase .* status before starting again/i, `${stageName}/${label}: advises status check`);
      assert.doesNotMatch(err.message, /nothing was (signed|sent|paid)/i, `${stageName}/${label}`);
      assert.equal(w.signed.length, expectedSigned, `${stageName}/${label}: nothing signed again`);
      assert.equal(w.posts.filter((p) => p.stage === stageName).length, 1, `${stageName}/${label}: no second send`);
      assert.ok(w.logs.some((l) => /outcome unknown.*nothing is signed again/i.test(l.text)), `${stageName}/${label}: logged`);
    }
  }
});

test('a Start that is dropped or runs out between two stage 3 requests sends no further request and signs nothing more', async () => {
  for (const [stage, error, resumeKind, signatures] of [['presentation', 'context_attempt_pending', 'reuse-delegation', 1], ['context', 'plan_in_progress', 'pending-context', 0]]) {
    // `late` is the time the page reads once the server has answered 202; the gate keeps its own clock.
    for (const [label, change, field, text] of [
      ['dropped', { wait: (w) => w.gate.finish() }, 'superseded', /replaced this one/],
      ['run out', { wait: (w, fx) => { w.time = fx.intent.expiresAt; } }, 'expiry', /the approved purchase start expired/],
      ['run out on the page clock', { late: (fx) => fx.intent.expiresAt }, 'expiry', /expired while waiting for (?:identity acceptance|context)/],
    ]) {
      const fx = await makeStagedFixture({ resumeKind }), name = `${stage}, ${label}`;
      let answered = false;
      const w = makeStagedWorld(fx, {
        onStage: async (asked) => {
          if (asked !== stage) return fx.answers[asked];
          if (answered) throw new Error(`${name}: asked again`); // ends the Start, whose waits take no time here
          answered = true;
          return { status: 202, json: { error, message: 'still waiting' } };
        },
      });
      const err = await runStart({
        ...w.runArgs(),
        now: () => (answered && change.late ? change.late(fx) : w.time),
        wait: async () => { change.wait?.(w, fx); },
      }).then(() => null, (e) => e);
      assert.deepEqual([err?.name, err?.field, err?.outcomeUnknown], ['IntentMismatch', field, true], name);
      assert.match(err.message, text, name);
      assert.deepEqual([w.posts.at(-1).stage, w.posts.filter((p) => p.stage === stage).length], [stage, 1], `${name}: no further request`);
      assert.deepEqual([w.signed.length, w.stage5Calls.length, w.gate.active], [signatures, 0, false], `${name}: nothing more is signed`);
    }
  }
});

test('boundedJson validators check every route shape, decode 409 write-fee-cap and session_gone_reapprove, reject extra/forbidden fields and stay under 64 KiB', async () => {
  // 409 write-fee-cap at start, begin, delegation, presentation, context, sign.
  for (const failStage of ['start', 'begin', 'delegation', 'presentation', 'context', 'sign']) {
    const fx = await makeStagedFixture({ resumeKind: failStage === 'begin' ? 'begin' : 'begin', needsProof: false });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => {
        if (stage === failStage) return { status: 409, json: { error: 'write-fee-cap', message: 'fee exceeds 18 DEM' } };
        return fx.answers[stage];
      },
    });
    await assert.rejects(runStart(w.runArgs()), { code: 'write-fee-cap' }, failStage);
    assert.ok(w.boundedCalls.every((c) => c.acceptType === 'function' && c.maxBytes === 65536 && c.credentials === 'same-origin'));
    if (failStage === 'start' || failStage === 'begin') {
      assert.equal(w.dialogs.length, 0, `${failStage}: zero dialogs`);
      assert.equal(w.signed.length, 0, `${failStage}: zero signatures`);
    }
  }

  // 409 session_gone_reapprove ends attempt with no further POST.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'delegation'
        ? { status: 409, json: { error: 'session_gone_reapprove', message: 'seller session ended' } }
        : fx.answers[stage]),
    });
    await assert.rejects(runStart(w.runArgs()), { code: 'session_gone_reapprove' });
    assert.deepEqual(w.posts.map((p) => p.stage), ['start', 'delegation']);
    assert.equal(w.signed.length, 0);
  }

  // Rejects forbidden view members, unreachable resign-delegation, swapped shapes, malformed error codes.
  const badStartCases = [
    ['forbidden evidence', (s) => ({ ...s, evidence: {} })],
    ['forbidden planRunning', (s) => ({ ...s, planRunning: true })],
    ['forbidden autoAdvance', (s) => ({ ...s, autoAdvance: {} })],
    ['forbidden showcaseProgress', (s) => ({ ...s, showcaseProgress: {} })],
    ['unreachable resign-delegation', (s) => ({ ...s, start: { ...s.start, resume: { kind: 'resign-delegation', next: null } } })],
    ['non-null delegation on failed', (s) => ({ ...s, start: { ...s.start, resume: { kind: 'failed', code: 'x', freshPurchase: true } } })],
    ['null plannedNonce on live Start', (s) => ({ ...s, start: { ...s.start, wallet: { plannedNonce: null } } })],
    ['bad fee string', (s) => ({ ...s, paidWriteFeeCeilingOs: '0' })],
  ];
  for (const [label, mutate] of badStartCases) {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async () => ({ status: 200, json: mutate(structuredClone(fx.answers.start.json)) }),
    });
    await assert.rejects(runStart(w.runArgs()), { code: 'bounded_shape' }, label);
    assert.equal(w.dialogs.length, 0, label);
  }

  // Real server sends wallet: { plannedNonce: null } for failed and create-recovery Starts.
  for (const resumeKind of ['failed-fresh', 'failed-vet', 'create-recovery']) {
    const fx = await makeStagedFixture({ resumeKind });
    const w = makeStagedWorld(fx, {
      onStage: async () => ({ status: 200, json: { ...structuredClone(fx.answers.start.json), start: { ...structuredClone(fx.answers.start.json.start), wallet: { plannedNonce: null } } } }),
    });
    if (resumeKind.startsWith('failed-')) {
      await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'bootstrap' });
    } else {
      await runStart(w.runArgs());
      assert.equal(w.stage5Calls.length, 1);
      assert.equal(w.stage5Calls[0].recovery, true);
    }
    assert.deepEqual([w.dialogs.length, w.signed.length], [0, 0]);
  }

  // Real server hyphenated SellerUnavailableError causes decode cleanly; arbitrary hyphenated causes remain refused.
  for (const cause of ['response-auth', 'status-4xx', 'status-5xx', 'client-sign']) {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async () => ({ status: 503, json: { error: 'seller_unavailable', message: 'the seller did not answer', cause } }),
    });
    await assert.rejects(runStart(w.runArgs()), { code: 'seller_unavailable', cause });
  }
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async () => ({ status: 503, json: { error: 'seller_unavailable', message: 'the seller did not answer', cause: 'bad-cause' } }),
    });
    await assert.rejects(runStart(w.runArgs()), { code: 'bounded_shape' });
  }

  // Non-agreement_pending live Start answer refuses before step 2 dialog or "Nothing was paid" refusal.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async () => ({ status: 200, json: { ...structuredClone(fx.answers.start.json), status: 'payment_handoff' } }),
    });
    await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'purchase' });
    assert.deepEqual([w.dialogs.length, w.signed.length], [0, 0]);
  }

  // Malformed 409 error code rejected before next stage.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async () => ({ status: 409, json: { error: 'INVALID CODE!', message: 'bad' } }),
    });
    await assert.rejects(runStart(w.runArgs()), { code: 'bounded_shape' });
  }

  // Answer purchase id differing from the link's id is refused for start and sign (both fresh and resumed).
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async () => ({ status: 200, json: { ...structuredClone(fx.answers.start.json), id: 'pur_wrong_start_id' } }),
    });
    await assert.rejects(runStart(w.runArgs()), { code: 'bounded_shape' }, 'start id mismatch');
    assert.equal(w.dialogs.length, 0);
    assert.equal(w.signed.length, 0);
  }
  for (const resumeKind of ['accepted', 'signed']) {
    const fx = await makeStagedFixture({ resumeKind });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'sign'
        ? { status: 200, json: { ...structuredClone(fx.answers.sign.json), id: 'pur_wrong_sign_id' } }
        : fx.answers[stage]),
    });
    await assert.rejects(runStart(w.runArgs()), { code: 'bounded_shape' }, `sign id mismatch (${resumeKind})`);
    assert.equal(w.stage5Calls.length, 0);
  }

  // Swapped stage shapes, extra keys, missing identity.message and invalid pending.next are rejected before any next permit.
  const badStageReplies = [
    ['begin extra key', 'begin', 'begin', (fx) => ({ status: 200, json: { ...fx.answers.begin.json, extra: 1 } })],
    ['delegation missing identity.message', 'reuse-delegation', 'delegation', (fx) => ({ status: 200, json: { ...fx.answers.delegation.json, identity: { bundle: fx.bundle } } })],
    ['presentation swapped with context draft', 'reuse-delegation', 'presentation', (fx) => ({ status: 200, json: fx.answers.context.json })],
    ['context extra key', 'pending-context', 'context', (fx) => ({ status: 200, json: { ...fx.answers.context.json, extra: true } })],
    ['sign missing delivery', 'signed', 'sign', (fx) => ({ status: 200, json: { ...fx.answers.sign.json, delivery: null } })],
    ['start invalid pending.next', 'pending-context', 'start', (fx) => {
      const s = structuredClone(fx.answers.start.json);
      s.start.resume.next = 'sign';
      return { status: 200, json: s };
    }],
  ];
  for (const [label, resumeKind, failStage, makeReply] of badStageReplies) {
    const fx = await makeStagedFixture({ resumeKind, needsProof: false });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === failStage ? makeReply(fx) : fx.answers[stage]),
    });
    await assert.rejects(runStart(w.runArgs()), { code: 'bounded_shape' }, label);
    assert.equal(w.stage5Calls.length, 0, label);
  }

  // Mounted page 409 write-fee-cap at Start and begin: zero dialogs, zero signatures, zero further stage POSTs.
  for (const failStage of ['start', 'begin']) {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: false });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === failStage ? { status: 409, json: { error: 'write-fee-cap', message: 'fee exceeds 18 DEM' } } : fx.answers[stage]),
    });
    const h = portalHarness(
      { status: 'agreement_pending', evidence: { protocol: { stage: 'identity' } } },
      async () => ({ ok: true, data: {} }),
      { page: 'plain', pageSdk: false },
    );
    await h.start();
    const btn = h.context.action('Cap test', () => runStart(w.runArgs()), { id: `cap-${failStage}` });
    h.document.getElementById('flow').append(btn);
    await btn.fire('click');
    await flush();
    assert.match(h.document.getElementById('log').text, /fee exceeds 18 DEM/, failStage);
    assert.deepEqual([w.dialogs.length, w.signed.length], [0, 0], failStage);
    assert.deepEqual(w.posts.map((p) => p.stage), failStage === 'start' ? ['start'] : ['start', 'begin'], failStage);
    h.destroy?.();
  }

  // Largest legal Start and context answers serialize well below 65,536 bytes.
  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
  assert.ok(Buffer.byteLength(JSON.stringify(fx.answers.start.json), 'utf8') < 65536);
  assert.ok(Buffer.byteLength(JSON.stringify(fx.answers.context.json), 'utf8') < 65536);
});

test('seller-text sanitization neutralizes control, format and bidi characters at unit and mounted page display points', async () => {
  const hostile = 'hello\r\n\u202Eworld\u0007\u2028\u2029\u200B<b>tag</b>';
  const cleaned = sellerTextLine(hostile);
  assert.equal(cleaned, 'hello world <b>tag</b>');
  assert.equal(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(cleaned), false);
  assert.equal(sellerTextLine({ a: 'x\n\u202Ey' }), '{"a":"x\\n y"}'.replace(' ', ' '));
  assert.equal(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(sellerTextLine({ a: 'x\n\u202Ey' })), false);

  // Mounted page display points: log(), delivery evidence hold reason, bootstrapCode. The last step's saved reason is not shown.
  const h = portalHarness(
    {
      status: 'agreement_pending',
      evidence: {
        protocol: {
          stage: 'identity',
          jobId: 'job-1',
          sellerAgent: 'seller',
          substrate: 'sub',
          delivery: { evidencePublication: 'held-evidence-rejected', evidenceHold: { reason: `ev${hostile}` } },
          lastAttempt: { step: 'plan', outcome: 'failed', reason: `la${hostile}` },
          next: `nx${hostile}`,
        },
      },
    },
    async () => ({ ok: true, data: {} }),
    { page: 'plain', pageSdk: false },
  );
  await h.start();
  vm.runInContext(`log(${JSON.stringify(`lg${hostile}`)}, 'bad')`, h.context);
  const err = Object.assign(new Error('failed'), { bootstrapCode: `bc${hostile}` });
  const btn = h.context.action('Run', async () => { throw err; }, { id: 'san-btn' });
  h.document.getElementById('flow').append(btn);
  await btn.fire('click');
  await flush();

  const renderedFlow = h.document.getElementById('flow').text;
  const renderedLog = h.document.getElementById('log').text;
  for (const [where, text] of [['flow', renderedFlow], ['log', renderedLog]]) {
    assert.equal(/[\r\n\u202E\u0007\u2028\u2029\u200B]/.test(text), false, `${where} stripped hostile characters`);
  }
  assert.ok(renderedFlow.includes('evhello world <b>tag</b>'));
  assert.equal(/lahello|la.{0,3}hello/s.test(renderedFlow), false, 'the last step\'s saved reason is not repeated');
  assert.ok(renderedFlow.includes('Last DACS step: plan failed. Its saved reason is not shown'));
  assert.ok(renderedFlow.includes('nxhello world <b>tag</b>'));
  assert.ok(renderedLog.includes('lghello world <b>tag</b>'));
  assert.ok(renderedLog.includes('bchello world <b>tag</b>'));

  // start-flow.mjs display points: refusal message/cause, held-context 202 message, and failed resume.code all pass through sellerTextLine.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async () => ({ status: 409, json: { error: 'intent_refused', message: `ref${hostile}` } }),
    });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.equal(err.message, 'refhello world <b>tag</b>');
    assert.equal(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(err.message), false);
  }
  {
    const fx = await makeStagedFixture({ resumeKind: 'pending-context' });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'context' ? { status: 202, json: { error: 'context_attempt_pending', message: `ctx${hostile}` } } : fx.answers[stage]),
    });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.equal(err.message, 'ctxhello world <b>tag</b>');
    assert.ok(w.logs.some((l) => l.text === 'ctxhello world <b>tag</b>'));
  }
  {
    const fx = await makeStagedFixture({ resumeKind: 'failed-fresh' });
    fx.answers.start.json.start.resume.code = `cd${hostile}`;
    const w = makeStagedWorld(fx);
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.equal(err.bootstrapCode, 'cdhello world <b>tag</b>');
  }
  // The waiting answers of stage 3: the first poll of the presentation, and the context request while the plan runs.
  for (const [stage, error, resumeKind, waiting] of [['presentation', 'context_attempt_pending', 'reuse-delegation', 2], ['context', 'plan_in_progress', 'pending-context', 1]]) {
    const fx = await makeStagedFixture({ resumeKind });
    let asked = 0;
    const w = makeStagedWorld(fx, {
      onStage: async (name) => (name === stage && (asked += 1) <= waiting ? { status: 202, json: { error, message: `wt${hostile}` } } : fx.answers[name]),
    });
    await runStart(w.runArgs());
    assert.deepEqual(w.logs.filter((l) => l.text.startsWith('wt')).map((l) => l.text), ['wthello world <b>tag</b>'], stage);
  }
  // A refusal of the step after the wallet signed it.
  {
    const fx = await makeStagedFixture({ resumeKind: 'accepted' });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'sign' ? { status: 409, json: { error: 'intent_refused', message: `rs${hostile}` } } : fx.answers[stage]),
    });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.equal(w.signed.length, 1);
    assert.ok(err.message.startsWith('The server refused this step (intent_refused): rshello world <b>tag</b>. '), err.message);
    assert.equal(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(err.message), false);
  }
});

test('stage 2-3 challenge time, identity message and Vet ref checks enforce exact matches and reject foreign job Vet refs', async () => {
  // Earlier-generation (generatedAt < presentedAt) reaches stage 4 cleanly.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    assert.ok(fx.generatedAt < fx.bundle.presentedAt);
    const w = makeStagedWorld(fx);
    const view = await runStart(w.runArgs());
    assert.equal(view.status, 'awaiting_approval');
  }

  // Altered challengeScope.generatedAt at presentation refuses before /context.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'presentation'
        ? { status: 200, json: { next: 'context', challengeScope: { generatedAt: fx.generatedAt + 1 } } }
        : fx.answers[stage]),
    });
    await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'agreement' });
    assert.equal(w.posts.some((p) => p.stage === 'context'), false);
    assert.equal(w.signed.filter((s) => s.purpose === 'agreement').length, 0);
  }

  // Foreign buyer in delegation bundle refuses before identity signing.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const badBundle = { ...fx.bundle, presentedBy: 'did:demos:agent:' + '9'.repeat(64) };
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'delegation'
        ? { status: 200, json: { ...fx.answers.delegation.json, identity: { bundle: badBundle, message: `dacs-bundle-presentation:v1:${sha256Hex(canonicalize(badBundle))}` } } }
        : fx.answers[stage]),
    });
    await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'parties' });
    assert.equal(w.signed.length, 0);
  }

  // Altered challengeScope.generatedAt at context refuses before Agreement signing.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => {
        if (stage === 'context') {
          return { status: 200, json: { ...fx.answers.context.json, challengeScope: { generatedAt: fx.generatedAt + 1 } } };
        }
        return fx.answers[stage];
      },
    });
    await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'agreement' });
    assert.equal(w.signed.filter((s) => s.purpose === 'agreement').length, 0);
  }

  // Foreign job's Vet ref at context refuses before Agreement signing.
  {
    const fx = await makeStagedFixture({ resumeKind: 'pending-context' });
    const foreignLocator = compositeVerificationAddress('01M4F1QVZYWQKAXBWNQPHZXXZT', fx.intent.buyer);
    const badVetRefs = {
      buyer: { ...fx.vetRefs.buyer, anchor: { kind: 'storage-program', locator: foreignLocator } },
      seller: fx.vetRefs.seller,
    };
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'context'
        ? { status: 200, json: { ...fx.answers.context.json, context: { vetRefs: badVetRefs } } }
        : fx.answers[stage]),
    });
    await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'agreement' });
    assert.equal(w.signed.length, 0);
    assert.equal(w.posts.some((p) => p.stage === 'sign'), false);
  }

  // Changed Vet ref contentHash at context refuses before Agreement signing and stage 4.
  {
    const fx = await makeStagedFixture({ resumeKind: 'pending-context' });
    const badVetRefs = { buyer: fx.vetRefs.buyer, seller: { ...fx.vetRefs.seller, contentHash: '0'.repeat(64) } };
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'context'
        ? { status: 200, json: { ...fx.answers.context.json, context: { vetRefs: badVetRefs } } }
        : fx.answers[stage]),
    });
    await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'agreement' });
    assert.equal(w.signed.length, 0);
    assert.equal(w.posts.some((p) => p.stage === 'sign'), false);
  }

  // Altered identity message at delegation refuses before identity signing.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'delegation'
        ? { status: 200, json: { ...fx.answers.delegation.json, identity: { ...fx.answers.delegation.json.identity, message: `${fx.identityMessage}0` } } }
        : fx.answers[stage]),
    });
    await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'identity' });
    assert.equal(w.signed.length, 0);
  }

  // Context answer carrying an identity bundle different from the retained presentation refuses before Agreement signing.
  {
    const fx = await makeStagedFixture({ resumeKind: 'pending-context' });
    const alteredBundle = { ...fx.bundle, presentedAt: fx.bundle.presentedAt - 1 };
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'context'
        ? { status: 200, json: { ...fx.answers.context.json, identity: { bundle: alteredBundle } } }
        : fx.answers[stage]),
    });
    await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'identity' });
    assert.equal(w.signed.length, 0);
  }
});

test('mounted page sets sdk: true only for exact approved 8-member TP-1 boot answer and checks open/throw matrix for missing, malformed, held and off', async () => {
  const validTp1 = {
    writes: 'testnet-tp1',
    profile: 'testnet-tp1',
    network: TP1_IDENTITY_RECORD.network,
    chainIdentity: TP1_IDENTITY_RECORD.chainIdentity,
    pinVersion: TP1_IDENTITY_RECORD.pinVersion,
    rpcUrl: `${ORIGIN}/portal/api/devnet-native-wallet-rpc`,
    bindingUrl: `${ORIGIN}/portal/api/devnet-native-wallet-binding`,
    authorityUrl: `${ORIGIN}/portal/api/tp1/authority`,
  };
  const tp1PinMod = await import('../public/portal/embedded-wallet/tp1-pin.mjs');

  async function bootPage(profileResponse) {
    const h = portalHarness(
      { status: 'agreement_pending', evidence: { protocol: { stage: 'identity' } } },
      async (path) => (path.endsWith('/embedded-wallet/profile') ? profileResponse : { ok: true, data: {} }),
      { page: 'hooked', pageSdk: 'boot' },
    );
    h.context.location.origin = ORIGIN;
    const opened = [];
    h.context.load = async (specifier) => {
      if (specifier === '/portal/assets/embedded-wallet/tp1-pin.mjs') return tp1PinMod;
      return { openEmbeddedWallet: async (_root, options) => { opened.push(options); return { ready: Promise.resolve(), destroy() {} }; } };
    };
    await vm.runInContext('detectSimulatedProfile()', h.context);
    return { h, opened };
  }

  // Exact 8-member approved TP-1 answer -> pageSdk === true and openEmbeddedWallet receives sdk: true.
  {
    const { h, opened } = await bootPage({ ok: true, data: validTp1 });
    assert.equal(vm.runInContext('pageSdk', h.context), true);
    await vm.runInContext('useEmbeddedWallet()', h.context);
    assert.deepEqual(opened.map((o) => o.sdk), [true]);
  }

  // Invalid / malformed / held / absent / wrong-origin / extra-key / fixture-chain answers -> pageSdk === null, zero approvals/signatures.
  const badProfiles = [
    ['real server held testnet', { ok: true, data: { writes: 'off', testnet: { profile: 'held', executable: false, network: 'demos-testnet' } } }, true],
    ['unrecognized held', { ok: true, data: { writes: 'off-held', testnet: { profile: 'held', network: '' } } }, false],
    ['missing/failed', { ok: false, status: 500, data: {} }, false],
    ['empty object', { ok: true, data: {} }, false],
    ['extra key on tp1', { ok: true, data: { ...validTp1, extra: 1 } }, true],
    ['missing key on tp1', { ok: true, data: Object.fromEntries(Object.entries(validTp1).filter(([k]) => k !== 'authorityUrl')) }, true],
    ['wrong record', { ok: true, data: { ...validTp1, chainIdentity: '1'.repeat(64) } }, true],
    ['fixture chain identity', { ok: true, data: { ...validTp1, chainIdentity: DACS_STORAGE_ANCHOR_CHAIN_IDENTITY } }, true],
    ['wrong origin url', { ok: true, data: { ...validTp1, rpcUrl: 'https://evil.example/portal/api/devnet-native-wallet-rpc' } }, true],
  ];
  for (const [label, response, opensWallet] of badProfiles) {
    const { h, opened } = await bootPage(response);
    assert.equal(vm.runInContext('pageSdk', h.context), null, `${label}: pageSdk stays null`);
    if (opensWallet) {
      await vm.runInContext('useEmbeddedWallet()', h.context);
      assert.deepEqual(opened.map((o) => o.sdk), [null], `${label}: wallet opens with sdk: null`);
    } else {
      await assert.rejects(vm.runInContext('useEmbeddedWallet()', h.context), /failed|not recognized/i, `${label}: refuses to open wallet`);
      assert.equal(opened.length, 0, `${label}: wallet did not open`);
    }
    assert.equal(h.wallet.length, 0, `${label}: zero signatures`);
  }

  // Explicit writes: 'off' opens without transport and sets pageSdk: false.
  {
    const { h, opened } = await bootPage({ ok: true, data: { writes: 'off' } });
    assert.equal(vm.runInContext('pageSdk', h.context), false);
    await vm.runInContext('useEmbeddedWallet()', h.context);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].transactionTransport, undefined);
    assert.equal(opened[0].sdk, false);
  }

  // Failed load of tp1-pin.mjs catches cleanly (pageSdk stays null), leaves login and link pages working,
  // and makes the purchase page refuse to start a purchase with zero signatures.
  {
    const makeFailingBoot = (answerFn, { pathname = '/portal/purchase/TEST', hash = '#t=TEST', useTransport = false } = {}) => {
      const transport = useTransport
        ? async (path, options) => {
          const body = options?.body ? JSON.parse(options.body) : {};
          const r = path.endsWith('/embedded-wallet/profile') ? { ok: true, data: validTp1 } : await answerFn(path, body);
          return { ok: r.ok, status: r.status ?? 200, json: async () => r.data };
        }
        : null;
      const h = portalHarness(
        { status: 'agreement_pending', evidence: { protocol: { stage: 'identity' } } },
        async (path, body, enrich) => (path.endsWith('/embedded-wallet/profile') ? { ok: true, data: validTp1 } : answerFn(path, body, enrich)),
        { page: 'hooked', pageSdk: 'boot', transport },
      );
      h.context.location.origin = ORIGIN;
      h.context.location.pathname = pathname;
      h.context.location.hash = hash;
      h.context.location.assign = (url) => { h.redirected = url; };
      h.context.load = async (specifier) => {
        if (specifier === '/portal/assets/embedded-wallet/tp1-pin.mjs') throw new TypeError('Failed to fetch tp1-pin.mjs');
        return { openEmbeddedWallet: async () => ({ ready: Promise.resolve(), destroy() {} }) };
      };
      return h;
    };

    // Purchase page: boot does not throw, pageSdk is null, clicking Start refuses and signs nothing.
    const hp = makeFailingBoot(async () => ({ ok: true, data: {} }));
    await vm.runInContext('detectSimulatedProfile()', hp.context);
    assert.equal(vm.runInContext('pageSdk', hp.context), null);
    await hp.start();
    await hp.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]').fire('click');
    await flush();
    assert.match(hp.document.getElementById('log').text, /could not read its wallet profile|nothing is signed/i);
    assert.equal(hp.wallet.length, 0);

    // Login page (authorizeFlow) still renders and completes sign-in.
    const ha = makeFailingBoot(async (path) => {
      if (path.endsWith('/api/view')) return { ok: true, data: { clientName: 'Test App', redirectOrigin: ORIGIN, resource: `${ORIGIN}/mcp`, scopes: [{ scope: 'openid', description: 'Sign in' }] } };
      if (path.endsWith('/api/challenge')) return { ok: true, data: { challengeId: 'chl_login', message: 'login challenge' } };
      if (path.endsWith('/api/complete')) return { ok: true, data: { redirectTo: `${ORIGIN}/cb` } };
      return { ok: true, data: {} };
    }, { pathname: '/portal/authorize/uid1', hash: '', useTransport: true });
    await vm.runInContext('detectSimulatedProfile()', ha.context);
    await vm.runInContext('authorizeFlow("uid1")', ha.context);
    assert.match(ha.document.getElementById('flow').text, /Link your DACS account/);
    await ha.document.getElementById('flow').querySelector('button[data-action="true"]').fire('click');
    await flush();
    assert.equal(ha.wallet.length, 1);
    assert.equal(ha.redirected, `${ORIGIN}/cb`);

    // Link page (linkFlow) still renders and completes wallet linking.
    const hl = makeFailingBoot(async (path) => {
      if (path.endsWith('/api/link/view')) return { ok: true, data: { state: 'valid', accountId: 'acct_test', accountWallets: 'none linked yet', expiresAt: Date.now() + 60_000 } };
      if (path.endsWith('/api/link/challenge')) return { ok: true, data: { challengeId: 'chl_link', message: 'link challenge' } };
      if (path.endsWith('/api/link/complete')) return { ok: true, data: { address: '0x' + '1'.repeat(64) } };
      return { ok: true, data: {} };
    }, { pathname: '/portal/link', hash: '', useTransport: true });
    hl.storage.setItem('dacs:link', JSON.stringify({ accountId: 'acct_test', expires: Date.now() + 60_000, nonce: 'n'.repeat(22), token: 'tok' }));
    await vm.runInContext('detectSimulatedProfile()', hl.context);
    await vm.runInContext('linkFlow()', hl.context);
    assert.match(hl.document.getElementById('flow').text, /Link a wallet to your account/);
    await hl.document.getElementById('flow').querySelector('button[data-action="true"]').fire('click');
    await flush();
    assert.equal(hl.wallet.length, 1);
    assert.match(hl.document.getElementById('flow').text, /Wallet linked/);
  }
});

test('SDK purchases off with intent approval on boots, refuses Start 503 not_configured before dialog, and off static import graph loads seller-text without intent or bounded-http', async (t) => {
  // Intent approval off: static import graph loads seller-text.mjs, never /portal/assets/intent/ or bounded-http.mjs.
  const hOff = await startHarness({ env: { DACS_SDK_PURCHASES: 'off', DACS_INTENT_APPROVAL: 'off' } });
  t.after(() => hOff.close());
  const seen = new Map();
  const queue = ['/portal/assets/portal.js'];
  while (queue.length) {
    const p = queue.pop();
    if (seen.has(p)) continue;
    const r = await fetch(hOff.origin + p);
    const body = await r.text();
    seen.set(p, r.status);
    for (const [, name] of body.matchAll(/^import\s+[^;]*from\s+'([^']+)'/gm)) {
      queue.push(new URL(name, hOff.origin + p).pathname);
    }
  }
  assert.equal(seen.get('/portal/assets/seller-text.mjs'), 200);
  assert.equal([...seen.keys()].some((k) => k.includes('/portal/assets/intent/')), false);
  assert.equal([...seen.keys()].some((k) => k.includes('bounded-http.mjs')), false);

  // SDK purchases off + intent approval on: boots and all six Start routes answer 503 not_configured; runStart refuses before any dialog.
  const hOn = await startHarness({ env: { DACS_SDK_PURCHASES: 'off', DACS_INTENT_APPROVAL: 'on' } });
  t.after(() => hOn.close());
  for (const [stage, body] of [
    ['start', { token: 'tok', address: '0x' + '1'.repeat(64) }],
    ['begin', { token: 'tok', intent: 'rec_1234567890123456' }],
    ['delegation', { token: 'tok', intent: 'rec_1234567890123456' }],
    ['presentation', { token: 'tok', intent: 'rec_1234567890123456' }],
    ['context', { token: 'tok', intent: 'rec_1234567890123456' }],
    ['sign', { token: 'tok', intent: 'rec_1234567890123456' }],
  ]) {
    const res = await fetch(`${hOn.origin}/portal/api/purchase/pur_test/intent/${stage}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(res.status, 503, stage);
    const json = await res.json();
    assert.equal(json.error, 'not_configured', stage);
  }
  for (const name of ['agreementDelegation', 'sessionRenewal', 'sessionRenewalAccept', 'agreementIdentityAccept', 'agreementContextAccept']) {
    assert.equal(PURCHASE_SERVICE_ACTIVE.includes(name), true, name);
  }
  assert.equal(PURCHASE_SERVICE_ACTIVE.includes('agreementBeginRequest'), false);
  assert.equal(PURCHASE_SERVICE_ACTIVE.includes('agreementBeginAccept'), false);
  const offFacade = createPurchasesOff();
  for (const name of ['agreementDelegation', 'sessionRenewal', 'sessionRenewalAccept', 'agreementIdentityAccept', 'agreementContextAccept']) {
    await assert.rejects(offFacade[name]({}), { code: 'sdk_purchases_off' }, name);
  }
  const fxOff = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
  const wOff = makeStagedWorld(fxOff, {
    onStage: async (stage, body) => {
      const r = await fetch(`${hOn.origin}/portal/api/purchase/${fxOff.input.view.id}/intent/${stage}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    },
  });
  await assert.rejects(runStart(wOff.runArgs()), { code: 'not_configured', status: 503 });
  assert.deepEqual([wOff.dialogs.length, wOff.signed.length], [0, 0]);
});

test('fee ceiling matches installed SDK constant through preflight, stage 1 and approved intent.fees', async () => {
  assert.equal(PAID_WRITE_FEE_CEILING_OS, '18000000000');
  for (const bad of [undefined, '', '0', '-1', '18.0']) {
    await assert.rejects(preflightSwitchOn({
      config: { sdkPurchases: 'on', chain: { network: TP1_IDENTITY_RECORD.network } },
      purchaseClientNamespace: { PAID_WRITE_FEE_CEILING_OS: bad },
      walletBridgeNamespace: { createPurchaseWalletBridge: () => ({}) },
    }), { code: 'fee_ceiling_required' }, String(bad));
  }
  const preflight = await preflightSwitchOn({
    config: { sdkPurchases: 'on', chain: { network: TP1_IDENTITY_RECORD.network } },
    purchaseClientNamespace: { PAID_WRITE_FEE_CEILING_OS },
    walletBridgeNamespace: { createPurchaseWalletBridge: () => ({}) },
  });
  assert.equal(preflight.feeCeilingOs, PAID_WRITE_FEE_CEILING_OS);

  const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation', feeCeilingOs: preflight.feeCeilingOs });
  let capturedIntent = null;
  const w = makeStagedWorld(fx);
  const origOpen = w.gate.open;
  const gate = { ...w.gate, open: async (intent, opts) => { capturedIntent = intent; return origOpen(intent, opts); } };
  await runStart({ ...w.runArgs(), gate });
  assert.equal(capturedIntent.fees.perWriteOs, PAID_WRITE_FEE_CEILING_OS);
  assert.equal(capturedIntent.fees.totalOs, PAID_WRITE_FEE_CEILING_OS);
});

test('driveStartApproval verifies proof and delegation dialogs and refuses mismatch or multiple dialogs without clicking approve', async () => {
  function mockPage(dialogs) {
    const clicked = [];
    const makeDialogLocator = (d) => ({
      locator(sel) {
        if (sel === '.ew-approval-content') return { textContent: async () => d.content };
        const m = /^\[data-approval="(approve|reject)"\]$/.exec(sel);
        if (m) return {
          count: async () => (d.buttons.includes(m[1]) ? 1 : 0),
          click: async () => { clicked.push(m[1]); d.detached = true; },
        };
        return { count: async () => 0 };
      },
      waitFor: async ({ state }) => { assert.equal(state, 'detached'); assert.equal(d.detached, true); },
    });
    return {
      clicked,
      locator(sel) {
        assert.equal(sel, 'dialog.ew-approval[open]');
        return {
          count: async () => dialogs.length,
          first: () => makeDialogLocator(dialogs[0]),
        };
      },
    };
  }

  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
  const t = fx.input.view.terms;
  const common = {
    purchase: fx.input.view.id, wallet: fx.input.wallet, seller: t.seller.claim,
    listingPin: fx.scope.listingPin, jobId: t.protocol.jobId,
  };
  const proofExpected = {
    ...common, kind: 'proof', buyer: fx.scope.buyer, scope: fx.scope,
    requestId: '11111111-2222-4333-8aaa-555555555555', expiresAt: fx.scope.expiresAt, message: fx.proofMessage,
  };
  const proofContent = [
    `Step 1 of 2: Approve this session request proof (purchase ${common.purchase}).`,
    `Your wallet: ${common.wallet}`, `Buyer: ${fx.scope.buyer}`, `Seller: ${common.seller}`,
    `Listing: ${common.listingPin.listingId}, version ${common.listingPin.version}`,
    `Listing hash: ${common.listingPin.contentHash}`, `Job: ${common.jobId}`,
    `Request ID: ${proofExpected.requestId}`, `Route: ${fx.scope.route}`,
    `Context scope hash: ${fx.scope.contextScopeHash}`,
    `Valid until: ${new Date(fx.scope.expiresAt).toISOString()}`,
    `Scope: ${canonicalize(fx.scope)}`,
    `Exact proof: ${fx.proofMessage}`,
  ].join('\n');

  const p1 = mockPage([{ content: proofContent, buttons: ['approve', 'reject'], detached: false }]);
  assert.deepEqual(await driveStartApproval({ page: p1, expected: proofExpected, decision: 'approve' }), { kind: 'proof', decision: 'approve' });
  assert.deepEqual(p1.clicked, ['approve']);

  const delExpected = {
    ...common, kind: 'delegation',
    sessionPublicKey: fx.delegation.payload.sessionPublicKey,
    notBefore: fx.delegation.payload.notBefore,
    expiresAt: fx.delegation.payload.expiresAt,
  };
  const delContent = portal.describeIntent(fx.intent);
  const p2 = mockPage([{ content: delContent, buttons: ['approve', 'reject'], detached: false }]);
  assert.deepEqual(await driveStartApproval({ page: p2, expected: delExpected, decision: 'reject' }), { kind: 'delegation', decision: 'reject' });
  assert.deepEqual(p2.clicked, ['reject']);

  // Mismatched kind or missing token refuses without clicking.
  const p3 = mockPage([{ content: delContent, buttons: ['approve', 'reject'], detached: false }]);
  await assert.rejects(driveStartApproval({ page: p3, expected: proofExpected, decision: 'approve' }), /kind mismatch/);
  assert.deepEqual(p3.clicked, []);

  // Multiple open dialogs refuse without clicking.
  const p4 = mockPage([{ content: proofContent, buttons: ['approve', 'reject'] }, { content: delContent, buttons: ['approve', 'reject'] }]);
  await assert.rejects(driveStartApproval({ page: p4, expected: proofExpected, decision: 'approve' }), /expected exactly 1/);
  assert.deepEqual(p4.clicked, []);

  for (const [label, expected, content] of [
    ['scope', { ...proofExpected, scope: { ...fx.scope, agreementHash: 'a'.repeat(64) } }, proofContent],
    ['request', proofExpected, proofContent.replace(`Request ID: ${proofExpected.requestId}`, 'Request ID: different')],
    ['proof', proofExpected, proofContent + 'x'],
    ['version', delExpected, delContent.replace(`version ${common.listingPin.version}`, `version ${common.listingPin.version}0`)],
    ['key', delExpected, delContent.replace(delExpected.sessionPublicKey, delExpected.sessionPublicKey + '0')],
    ['authority', delExpected, delContent.replace('it does not send payment.', '')],
  ]) {
    const page = mockPage([{ content, buttons: ['approve', 'reject'] }]);
    await assert.rejects(driveStartApproval({ page, expected, decision: 'approve' }), /missing expected/, label);
    assert.deepEqual(page.clicked, [], label);
  }

  // Canonical delegation vector check (exact 821-byte wire vector and SHA-256).
  const local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'vector-authority', connectionId: 'vector-conn-1' };
  const record = wire.TP1_APPROVED_IDENTITY_RECORD;
  const binding = await wire.bindTp1Profile({ record, local, readAuthority: async (scope) => ({
    local: scope.local, chainIdentity: record.chainIdentity, provenance: 'TEST-C0', sessionId: scope.sessionId,
    participants: scope.participants.map((claim) => ({ claim, profile: binding.profile, modules: wire.TESTNET_PROFILE_TP1.tuple })),
  }) });
  const base = purchase(sameWireProfile);
  const listingPin = { listingId: 'tp1-vector-listing', version: 1, contentHash: sha256Hex('contracts-vector-listing') };
  const vecPayload = { ...base.start.delegation.payload, listingPin, profile: binding.profile };
  const vecBytes = await wire.sellerSessionDelegationSigningBytes(vecPayload, binding, local);
  assert.equal(vecBytes.length, 821);
  assert.equal(sha256Hex(vecBytes), '5d43ce506fd18689880b65a345eadd9b1f0767d0103460e54e358e464bccf922');
  const liveIntent = await portal.buildIntent(base);
  const liveDerived = portal.delegationMessage(liveIntent, liveIntent.delegation, { now, check: checkSellerSessionDelegation });
  assert.deepEqual(Buffer.from(liveDerived.message), await wire.sellerSessionDelegationSigningBytes(liveIntent.delegation, binding, local));
});

test('runStart refuses retained message lanes, bad begin proofs and 409 intent_refused on every stage without further signatures or POSTs', async () => {
  // Retained or unreadable message lane at begin proof or delegation refuses before dialog/signing with zero submits.
  for (const kind of ['signed', 'signed-held', 'dispatch-withheld', 'dispatch-unknown', 'dispatch-acknowledged', 'observed', 'unreadable']) {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
    const w = makeStagedWorld(fx, {
      onHistory: (lane) => (kind === 'unreadable'
        ? { success: false, error: { code: 'eb_indexeddb_unavailable' } }
        : { success: true, data: { lane, identity: { operationId: fx.input.view.id, pinVersion: 'pin-1', approvalRevision: 'r' }, hash: 'a'.repeat(64), records: [{ seq: 1, kind, passId: 'p1' }] } }),
    });
    await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'step' }, kind);
    assert.deepEqual([w.dialogs.length, w.signed.length, w.stage5Calls.length], [0, 0, 0], kind);
    assert.deepEqual(w.posts.map((p) => p.stage), ['start'], kind);
  }

  // Bad begin proof scope returned by /start refuses before step 1 dialog and zero /begin POST.
  {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
    fx.answers.start.json.start.resume.scope.route = '/dacs/v1/sessions/evil';
    const w = makeStagedWorld(fx);
    await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'begin' });
    assert.deepEqual([w.dialogs.length, w.signed.length], [0, 0]);
    assert.deepEqual(w.posts.map((p) => p.stage), ['start']);
  }

  // Per-stage 409 intent_refused matrix across all 6 routes stops immediately with zero further POSTs or stage5 calls.
  const stages = ['start', 'begin', 'delegation', 'presentation', 'context', 'sign'];
  for (const failStage of stages) {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === failStage
        ? { status: 409, json: { error: 'intent_refused', message: `${failStage} refused` } }
        : fx.answers[stage]),
    });
    await assert.rejects(runStart(w.runArgs()), { code: 'intent_refused', status: 409 }, failStage);
    assert.deepEqual(w.posts.map((p) => p.stage), stages.slice(0, stages.indexOf(failStage) + 1), failStage);
    assert.equal(w.stage5Calls.length, 0, failStage);
  }
});

// What the server refuses with, and the part of its text that stays true once a signature was made.
const REFUSALS = [
  ['write-fee-cap', purchaseRefusalText('write-fee-cap'), 'The fees, gas and storage of this purchase would pass its limit, or could not be read.'],
  ['seller_delegation_expiring', 'the seller session delegation expires at 2026-07-01T12:30:00.000Z, less than 5 minutes from now, so the Agreement would need a seller write it may not finish; nothing was signed or sent. Prepare a new purchase.',
    'the seller session delegation expires at 2026-07-01T12:30:00.000Z, less than 5 minutes from now, so the Agreement would need a seller write it may not finish.'],
  ['intent_refused', 'this purchase start expired. Start again to go on from the saved steps.', 'this purchase start expired.'],
  ['session_gone_reapprove', 'the seller session key of this purchase changed, so the earlier approval does not cover it; prepare the purchase again', 'the seller session key of this purchase changed, so the earlier approval does not cover it.'],
  ['invalid_state', 'nothing was sent', ''],
  ['writes_suspended', 'this purchase was paused while writes were stopped; open it and continue', 'this purchase was paused while writes were stopped.'],
];

test('once a signature was made in this Start, a refusal by the server says what it refused and the way out, never to try again or that nothing was signed', async () => {
  // Stage that refuses, and the signatures made by then; context takes none itself.
  for (const [failStage, signed] of [['begin', 1], ['delegation', 2], ['presentation', 3], ['context', 3], ['sign', 4]]) {
    for (const [code, message, kept] of REFUSALS) {
      const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
      const w = makeStagedWorld(fx, { onStage: async (stage) => (stage === failStage ? { status: 409, json: { error: code, message } } : fx.answers[stage]) });
      const err = await runStart(w.runArgs()).then(() => null, (e) => e), label = `${failStage}/${code}`;
      assert.deepEqual([err?.code, err?.status, err?.outcomeUnknown], [code, 409, undefined], label);
      assert.equal(err.message, `The server refused this step (${code})${kept ? `: ${kept}` : '.'} Your wallet already made a signature in this start, and it does not sign or send it again in this start. Nothing was paid. ${{ writes_suspended: 'This purchase is paused, and it goes on from its saved steps after the stop.', intent_refused: 'Open the saved purchase to see where it stands.' }[code] ?? 'End this purchase and prepare a new one.'}`, label);
      assert.doesNotMatch(err.message, /\b(?:try|start) again\b|nothing was (?:signed|offered|sent)|\bcontinue\b/i, label);
      assert.equal(w.signed.length, signed, label);
    }
  }
});

test('a 5xx answer after a signature is an unknown outcome with the purchase id, and not a refusal', async () => {
  const failures = [[500, 'server_error', 'internal error'], [502, 'upstream_unavailable', 'TEST gateway'], [503, 'seller_unavailable', 'the seller did not answer'], [504, 'upstream_unavailable', 'TEST gateway'], [599, 'server_error', 'TEST other']];
  for (const failStage of ['begin', 'delegation', 'presentation', 'context', 'sign']) for (const [status, error, message] of failures) {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
    const w = makeStagedWorld(fx, { onStage: async (stage) => (stage === failStage ? { status, json: { error, message } } : fx.answers[stage]) });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.deepEqual([err?.code, err?.status, err?.outcomeUnknown], [error, status, true], `${failStage}/${status}`);
    assert.equal(err.message, `The server failed after signing (${failStage}): outcome unknown, nothing is signed again. Check purchase ${fx.input.view.id} status before starting again.`, failStage);
  }
});

test('before any signature of this Start the server\'s own refusal text stays, also when an earlier Start signed', async () => {
  for (const [resumeKind, needsProof, failStage] of [['begin', true, 'start'], ['begin', false, 'begin'], ['reuse-delegation', true, 'delegation'], ['pending-presentation', true, 'presentation'], ['pending-context', true, 'context'], ['signed', true, 'sign']]) {
    for (const [code, status, message] of [['write-fee-cap', 409, purchaseRefusalText('write-fee-cap')], ['intent_refused', 409, 'this purchase start expired. Start again to go on from the saved steps.'], ['server_error', 500, 'internal error'], ['seller_unavailable', 503, 'the seller did not answer']]) {
      const fx = await makeStagedFixture({ resumeKind, needsProof });
      const w = makeStagedWorld(fx, { onStage: async (stage) => (stage === failStage ? { status, json: { error: code, message } } : fx.answers[stage]) });
      const err = await runStart(w.runArgs()).then(() => null, (e) => e), label = `${resumeKind}/${failStage}/${code}`;
      assert.deepEqual([err?.code, err?.status, err?.message, w.signed.length], [code, status, message, 0], label);
    }
  }
});
