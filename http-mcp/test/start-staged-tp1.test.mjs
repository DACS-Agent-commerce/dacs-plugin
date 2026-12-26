// Staged testnet Start flow tests: six-stage ordering, begin proof and full Start approvals,
// challenge expiry reporting, browser drop cuts, failed-bootstrap handling, decline rules without
// server decline reporting, consent checks and second-tab isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { START_ANNOUNCEMENT } from '../public/portal-intent/gate.mjs';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { verifyDemosSignature } from '../src/wallet/demos-signature.mjs';
import { makeRealWalletStagedWorld, makeStagedFixture, makeStagedWorld } from './helpers/start-staged-tp1-world.mjs';
import { portalHarness } from './helpers/portal-auto-harness.mjs';
import { flush } from './helpers/portal-auto-dom.mjs';

const later = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };

test('fresh staged Start approves begin proof (step 1 of 2), then Start (step 2 of 2), signs in exact order, and calls stage5', async () => {
  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
  const w = makeStagedWorld(fx);
  const view = await runStart(w.runArgs());

  assert.equal(view.status, 'awaiting_approval');
  assert.deepEqual(w.posts.map((p) => p.stage), ['start', 'begin', 'delegation', 'presentation', 'context', 'sign']);
  assert.equal(w.dialogs.length, 2);
  assert.match(w.dialogs[0].message, /Step 1 of 2:/);
  assert.match(w.dialogs[1].message, /Step 2 of 2:/);
  assert.match(w.dialogs[1].message, /session delegation, identity presentation, DACS Agreement/);
  assert.doesNotMatch(w.dialogs[1].message, /Start this purchase with one approval/);

  // Exact signing order: begin proof (delegation lane), delegation, identity-presentation, agreement.
  assert.deepEqual(w.signed.map((s) => s.purpose), ['delegation', 'delegation', 'identity-presentation', 'agreement']);
  // Each signed POST carries only its own signature; context is unsigned.
  assert.equal(typeof w.posts[1].body.buyerProofSignature, 'string');
  assert.equal(typeof w.posts[2].body.delegationSignature, 'string');
  assert.equal(typeof w.posts[3].body.signature, 'string');
  assert.deepEqual(Object.keys(w.posts[4].body).sort(), ['intent', 'token']);
  assert.equal(typeof w.posts[5].body.agreementSignature, 'string');
  assert.equal(w.stage5Calls.length, 1);
  assert.equal(w.stage5Calls[0].recovery, undefined);
});

test('saved begin body omits proof approval and proof signature, then completes from delegation', async () => {
  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: false });
  const w = makeStagedWorld(fx);
  const view = await runStart(w.runArgs());

  assert.equal(view.status, 'awaiting_approval');
  assert.equal(w.dialogs.length, 1, 'only step 2 dialog is shown');
  assert.match(w.dialogs[0].message, /Step 2 of 2:/);
  assert.doesNotMatch(w.dialogs[0].message, /After your session request proof/);
  assert.deepEqual(Object.keys(w.posts[1].body).sort(), ['intent', 'token']);
  assert.deepEqual(w.signed.map((s) => s.purpose), ['delegation', 'identity-presentation', 'agreement']);
});

test('decline rule 1: declining step 1 or step 2 signs nothing, sends no later stage POST, and shows refusal text', async () => {
  for (const [label, needsProof, dialog] of [
    ['decline step 1 proof', true, () => 'rejected'],
    ['decline step 2 start', false, () => 'rejected'],
  ]) {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof });
    const w = makeStagedWorld(fx, { dialog });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err, label);
    assert.equal(w.signed.length, 0, `${label}: zero signatures`);
    assert.equal(w.posts.some((p) => p.url.includes('/decline')), false, `${label}: no decline among the stage POSTs`);
    assert.equal(w.posts.some((p) => p.stage === 'delegation'), false, `${label}: no delegation POST`);
    assert.equal(w.stage5Calls.length, 0, `${label}: no stage5`);
    assert.ok(err.message.length > 0, `${label}: refusal text shown`);
  }
});

test('decline rule 2: "Nothing was sent" appears only for a No at step 1 with confirmed empty wallet records; step 2 and every resume set notSent false', async () => {
  // Case A: step 1 declined, wallet records read and empty -> says "Nothing was sent" and notSent: true.
  {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
    const w = makeStagedWorld(fx, { dialog: () => 'rejected' });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err);
    assert.equal(w.historyCalls.length > 0, true, 'wallet records were read');
    assert.equal(err.notSent, true);
    assert.match(err.message, /Nothing was sent/);
  }
  // Case B: step 1 declined, wallet records unreadable -> does NOT say "Nothing was sent", notSent: false.
  {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
    let reads = 0;
    const w = makeStagedWorld(fx, {
      dialog: () => 'rejected',
      onHistory: (lane) => (++reads === 1
        ? { success: true, data: { lane, identity: null, hash: null, records: [] } }
        : { success: false, error: { code: 'eb_indexeddb_unavailable' } }),
    });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err);
    assert.equal(err.notSent, false);
    assert.equal(err.outcomeUnknown, true);
    assert.doesNotMatch(err.message, /nothing was (signed|sent|paid)/i);
    assert.match(err.message, /outcome unknown/i);
    assert.ok(err.message.includes(fx.input.view.id));
    assert.match(err.message, /could not be confirmed empty|may have been sent|check the purchase status/i);
  }
  // Case C: step 1 declined, wallet records non-empty -> does NOT say "Nothing was sent", notSent: false.
  {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
    let reads = 0;
    const w = makeStagedWorld(fx, {
      dialog: () => 'rejected',
      onHistory: (lane) => (++reads === 1
        ? { success: true, data: { lane, identity: null, hash: null, records: [] } }
        : { success: true, data: { lane, identity: { operationId: fx.input.view.id, pinVersion: 'pin-1', approvalRevision: 'r' }, hash: 'a'.repeat(64), records: [{ seq: 1, kind: 'signed', passId: 'p1' }] } }),
    });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err);
    assert.equal(err.notSent, false);
    assert.equal(err.outcomeUnknown, true);
    assert.doesNotMatch(err.message, /nothing was (signed|sent|paid)/i);
    assert.match(err.message, /outcome unknown/i);
    assert.ok(err.message.includes(fx.input.view.id));
    assert.match(err.message, /could not be confirmed empty|may have been sent|check the purchase status/i);
  }
  // Case D: step 1 approved, step 2 declined -> exact step 2 text, notSent: false, never "Nothing was sent".
  {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
    const w = makeStagedWorld(fx, { dialog: (_req, n) => (n === 1 ? true : 'rejected') });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err);
    assert.equal(w.dialogs.length, 2);
    assert.equal(w.signed.length, 1, 'step 1 proof was signed before step 2 decline');
    assert.equal(w.posts.some((p) => p.stage === 'delegation'), false);
    assert.equal(err.notSent, false);
    assert.doesNotMatch(err.message, /Nothing was sent/);
    assert.equal(err.message, `Step 2 was not approved. Nothing was paid, but the order record may already exist. Keep the order number ${fx.input.view.id} and check its status before you start again.`);
  }
  // Case E: step 2 declined with needsProof: false and on every resume -> exact step 2 text, notSent: false.
  for (const [label, opts] of [
    ['saved begin (needsProof: false)', { resumeKind: 'begin', needsProof: false }],
    ['reuse-delegation', { resumeKind: 'reuse-delegation' }],
    ['pending-presentation', { resumeKind: 'pending-presentation' }],
    ['pending-context', { resumeKind: 'pending-context' }],
    ['accepted', { resumeKind: 'accepted' }],
    ['signed', { resumeKind: 'signed' }],
  ]) {
    const fx = await makeStagedFixture(opts);
    const w = makeStagedWorld(fx, { dialog: () => 'rejected' });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err, label);
    assert.equal(err.notSent, false, label);
    assert.doesNotMatch(err.message, /Nothing was sent/, label);
    assert.equal(err.message, `Step 2 was not approved. Nothing was paid, but the order record may already exist. Keep the order number ${fx.input.view.id} and check its status before you start again.`, label);
  }
});

test('decline rule 3: status text never claims the buyer declined, only that the step was not approved', async () => {
  for (const [label, opts, dialog, pattern] of [
    ['step 1 reject', { resumeKind: 'begin', needsProof: true }, () => 'rejected', /step 1 was not approved/i],
    ['step 1 timeout', { resumeKind: 'begin', needsProof: true }, () => false, /not approved in time/i],
    ['step 2 (saved begin)', { resumeKind: 'begin', needsProof: false }, () => 'rejected', /^Step 2 was not approved\./],
    ['step 1 approved then step 2', { resumeKind: 'begin', needsProof: true }, (_req, n) => (n === 1 ? true : 'rejected'), /^Step 2 was not approved\./],
  ]) {
    const fx = await makeStagedFixture(opts);
    const w = makeStagedWorld(fx, { dialog });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err, label);
    assert.match(err.message, pattern, label);
    assert.doesNotMatch(err.message, /\bdeclined\b/i, label);
    for (const entry of w.logs) assert.doesNotMatch(entry.text, /\bdeclined\b/i, label);
  }
});

test('consent protection: page never signs or sends when displayed bytes differ from what was approved', async () => {
  const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: false });
  fx.answers.begin = {
    status: 200,
    json: { delegation: { payload: fx.delegation.payload, message: `${fx.delegation.message} ` } },
  };
  const w = makeStagedWorld(fx);
  await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'delegation' });
  assert.equal(w.signed.length, 0);
  assert.equal(w.posts.some((p) => p.stage === 'delegation'), false);
});

test('expired seller challenge between stage 2 and stage 3 signs no identity and sends unsigned expiry report', async () => {
  const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
  const w = makeStagedWorld(fx, {
    onStage: async (stage) => {
      if (stage === 'delegation') {
        w.time = fx.challenge.expiresAt + 1;
        return fx.answers.delegation;
      }
      if (stage === 'presentation') {
        return { status: 409, json: { error: 'context_challenge_expired', message: 'seller challenge expired' } };
      }
      return fx.answers[stage];
    },
  });
  await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'expiry' });
  assert.equal(w.signed.length, 0, 'no identity or delegation signature');
  const pres = w.posts.find((p) => p.stage === 'presentation');
  assert.ok(pres, 'expiry report was posted');
  assert.deepEqual(Object.keys(pres.body).sort(), ['intent', 'token'], 'expiry report carries no signature');
});

test('held context answer after gate.finish or second-tab announcement refuses before Vet check, Agreement signing and stage 4', async () => {
  for (const [label, drop] of [
    ['finish', (w) => w.gate.finish()],
    ['second-tab peer start', (w) => w.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: w.wallet })],
  ]) {
    const fx = await makeStagedFixture({ resumeKind: 'pending-context' });
    const reached = later();
    const release = later();
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => {
        if (stage === 'context') { reached.resolve(); await release.promise; return fx.answers.context; }
        return fx.answers[stage];
      },
    });
    let vetCalls = 0;
    const origCheckVet = w.gate.checkVetRefs;
    const wrappedGate = { ...w.gate, checkVetRefs: async (...args) => { vetCalls += 1; return origCheckVet(...args); } };
    const args = { ...w.runArgs(), gate: wrappedGate };
    const pending = runStart(args);
    await reached.promise;
    const signedBefore = w.signed.length;
    drop(w);
    release.resolve();
    await assert.rejects(pending, { name: 'IntentMismatch', field: 'superseded' }, label);
    assert.equal(vetCalls, 0, `${label}: zero checkVetRefs calls`);
    assert.equal(w.signed.length, signedBefore, `${label}: zero new signatures`);
    assert.equal(w.posts.some((p) => p.stage === 'sign'), false, `${label}: no stage 4 POST`);
  }
});

test('second tab opening a Start prevents the first tab from signing or submitting and leaves the second tab intact', async () => {
  const fx1 = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
  const fx2 = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
  const reached = later();
  const release = later();
  const tab1 = makeStagedWorld(fx1, {
    onStage: async (stage) => {
      if (stage === 'delegation') { reached.resolve(); await release.promise; }
      return fx1.answers[stage];
    },
  });
  const tab2 = makeStagedWorld(fx2);
  const firstRun = runStart(tab1.runArgs());
  await reached.promise;
  // Second tab announces its Start on the shared channel -> first tab drops its approval.
  tab1.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: tab1.wallet });
  const secondView = await runStart(tab2.runArgs());
  assert.equal(secondView.status, 'awaiting_approval');
  release.resolve();
  await assert.rejects(firstRun, { name: 'IntentMismatch', field: 'superseded' });
  assert.equal(tab1.signed.length, 0, 'first tab signed nothing after peer Start');
  assert.equal(tab1.posts.some((p) => p.stage === 'presentation' || p.stage === 'sign'), false);
});

test('two tabs at step 1: opening the step 1 dialog announces to peer tabs so the older dialog signs nothing', async () => {
  const fx1 = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
  const fx2 = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
  const tab1DialogOpened = later();
  const tab1DialogDecision = later();
  const tab2DialogOpened = later();
  const tab2DialogDecision = later();
  const announcements = [];
  let tab1, tab2;
  tab1 = makeStagedWorld(fx1, {
    announce: (msg) => { announcements.push({ from: 1, msg }); tab2?.gate.peerStarted(msg); },
    dialog: async (_req, n) => {
      if (n === 1) { tab1DialogOpened.resolve(); return tab1DialogDecision.promise; }
      return true;
    },
  });
  tab2 = makeStagedWorld(fx2, {
    announce: (msg) => { announcements.push({ from: 2, msg }); tab1?.gate.peerStarted(msg); },
    dialog: async (_req, n) => {
      if (n === 1) { tab2DialogOpened.resolve(); return tab2DialogDecision.promise; }
      return true;
    },
  });

  const run1 = runStart(tab1.runArgs());
  await tab1DialogOpened.promise;
  assert.equal(tab1.dialogs.length, 1);

  const run2 = runStart(tab2.runArgs());
  await tab2DialogOpened.promise;
  assert.equal(tab2.dialogs.length, 1);
  assert.ok(announcements.some((a) => a.from === 2 && a.msg.type === START_ANNOUNCEMENT && a.msg.wallet === tab2.wallet), 'tab 2 announced at step 1');

  // Approving tab 1's older step 1 dialog signs nothing and posts no /begin.
  tab1DialogDecision.resolve(true);
  await assert.rejects(run1, { name: 'IntentMismatch', field: 'superseded' });
  assert.equal(tab1.signed.length, 0, 'older step 1 dialog signed nothing');
  assert.equal(tab1.posts.some((p) => p.stage === 'begin'), false, 'older tab did not POST /begin');

  // Tab 2 completes normally.
  tab2DialogDecision.resolve(true);
  const view2 = await run2;
  assert.equal(view2.status, 'awaiting_approval');
  assert.equal(tab2.signed.length, 4);
});

test('failed bootstrap throws before buildIntent, dialog or stage5 with bootstrapCode and freshPurchase, and renders on mounted portal (plain and auto-advance)', async () => {
  for (const [resumeKind, expectedCode, expectedFresh, expectedReason] of [
    ['failed-fresh', 'context_challenge_expired', true, 'this purchase bootstrap ended; prepare a fresh purchase'],
    ['failed-vet', 'party_vet_non_pass', false, 'this purchase bootstrap ended; no fresh purchase is offered'],
  ]) {
    const fx = await makeStagedFixture({ resumeKind });
    const w = makeStagedWorld(fx);
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err);
    assert.equal(err.name, 'IntentMismatch');
    assert.equal(err.code, 'intent_mismatch');
    assert.equal(err.field, 'bootstrap');
    assert.equal(err.bootstrapCode, expectedCode);
    assert.equal(err.freshPurchase, expectedFresh);
    assert.equal(err.message, `Nothing was signed: ${expectedReason}`);
    assert.doesNotMatch(err.message, /\[object Object\]/);
    assert.equal(w.dialogs.length, 0);
    assert.equal(w.signed.length, 0);
    assert.equal(w.stage5Calls.length, 0);

    // Mounted page (plain and auto-advance) renders bootstrapCode as a text node without hook drift.
    for (const page of ['plain', 'auto-advance']) {
      const h = portalHarness(
        { status: 'agreement_pending', evidence: { protocol: { stage: 'identity' } } },
        async () => ({ ok: true, data: {} }),
        { page, pageSdk: false },
      );
      await h.start();
      const btn = h.context.action('Fail test', async () => { throw err; }, { id: 'fail-btn' });
      h.document.getElementById('flow').append(btn);
      await btn.fire('click');
      await flush();
      const logText = h.document.getElementById('log').text;
      assert.ok(logText.includes(expectedCode), `${page}: renders ${expectedCode}`);
      assert.ok(logText.includes(expectedReason), `${page}: renders reason`);
      h.destroy?.();
    }
  }
});

test('pending and accepted resumes restore retained challenge time and nonce without repeating earlier signatures', async () => {
  for (const resumeKind of ['pending-presentation', 'pending-context', 'accepted']) {
    const fx = await makeStagedFixture({ resumeKind });
    const w = makeStagedWorld(fx);
    const view = await runStart(w.runArgs());
    assert.equal(view.status, 'awaiting_approval');
    assert.deepEqual(w.signed.map((s) => s.purpose), ['agreement'], `${resumeKind}: only Agreement signed`);
    assert.equal(w.posts.some((p) => p.stage === 'delegation'), false);
    if (resumeKind === 'accepted') {
      assert.equal(w.posts.some((p) => p.stage === 'presentation' || p.stage === 'context'), false);
    }
  }
});

test('full six-stage Start runs end to end through the real createSdkWalletSession sign without a stand-in', async (t) => {
  const w = await makeRealWalletStagedWorld(t, { resumeKind: 'begin', needsProof: true });
  const fx = w.fixture;
  const view = await runStart(w.runArgs());

  assert.equal(view.status, 'awaiting_approval');
  assert.deepEqual(w.posts.map((p) => p.stage), ['start', 'begin', 'delegation', 'presentation', 'context', 'sign']);
  assert.equal(w.dialogs.length, 2);
  assert.equal(w.signed.length, 4);
  assert.equal(w.stage5Calls.length, 1);
  assert.equal(verifyDemosSignature({ address: w.wallet, message: fx.proofMessage, signature: w.posts[1].body.buyerProofSignature }), true);
  assert.equal(verifyDemosSignature({ address: w.wallet, message: fx.delegation.message, signature: w.posts[2].body.delegationSignature }), true);
  assert.equal(verifyDemosSignature({ address: w.wallet, message: fx.identityMessage, signature: w.posts[3].body.signature }), true);
  assert.equal(verifyDemosSignature({ address: w.wallet, message: `dacs-payee-bound-agreement:v1:${fx.plan.agreementHash}`, signature: w.posts[5].body.agreementSignature }), true);
});

test('wallet locked, second tab, lost live state or persist failure after signing reports unknown outcome with order number and never signs or sends twice', async () => {
  for (const [stageName, resumeKind, expectedSigned] of [
    ['begin', 'begin', 1],
    ['delegation', 'begin', 2],
    ['presentation', 'reuse-delegation', 1],
    ['sign', 'accepted', 1],
  ]) {
    for (const [label, mode] of [
      ['wallet locked during POST', 'lock'],
      ['second tab during POST', 'peer'],
      ['lost live state (finish) during POST', 'finish'],
      ['record persist failed after send', 'persist'],
    ]) {
      const fx = await makeStagedFixture({ resumeKind, needsProof: true });
      const w = makeStagedWorld(fx, {
        onStage: async (stage) => {
          if (stage === stageName) {
            if (mode === 'lock') w.locked = true;
            if (mode === 'peer') w.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: w.wallet });
            if (mode === 'finish') w.gate.finish();
          }
          return fx.answers[stage];
        },
        onWorld: mode === 'persist' ? (world) => {
          if (w.signed.length === expectedSigned - 1) {
            const origAppend = world.records.append;
            world.records.append = async (lane, rev, rec) => {
              if (rec.kind === 'dispatch-acknowledged') throw new Error('persist failed');
              return origAppend(lane, rev, rec);
            };
          }
        } : undefined,
      });
      const err = await runStart(w.runArgs()).then(() => null, (e) => e);
      assert.ok(err, `${stageName}/${label}`);
      assert.equal(err.outcomeUnknown, true, `${stageName}/${label}`);
      assert.match(err.message, /outcome unknown/i, `${stageName}/${label}`);
      assert.ok(err.message.includes(fx.input.view.id), `${stageName}/${label}: includes order number`);
      assert.match(err.message, /check purchase .* status before starting again/i, `${stageName}/${label}`);
      assert.doesNotMatch(err.message, /nothing was (signed|sent|paid)|the wallet did not sign/i, `${stageName}/${label}`);
      assert.equal(w.signed.length, expectedSigned, `${stageName}/${label}: no second signature`);
      assert.equal(w.posts.filter((p) => p.stage === stageName).length, 1, `${stageName}/${label}: no second send`);
      assert.equal(w.stage5Calls.length, 0, `${stageName}/${label}: no stage5`);
    }
  }

  // Resumes that already had an earlier signature also report unknown outcome (never "Nothing was signed") on live-state loss.
  for (const [label, opts, failStage] of [
    ['saved begin (needsProof: false)', { resumeKind: 'begin', needsProof: false }, 'begin'],
    ['reuse-delegation', { resumeKind: 'reuse-delegation' }, 'delegation'],
    ['pending-context', { resumeKind: 'pending-context' }, 'context'],
    ['signed resume', { resumeKind: 'signed' }, 'sign'],
  ]) {
    const fx = await makeStagedFixture(opts);
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => {
        if (stage === failStage) w.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: w.wallet });
        return fx.answers[stage];
      },
    });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err && err.name === 'IntentMismatch' && err.field === 'superseded', label);
    assert.equal(err.outcomeUnknown, true, label);
    assert.match(err.message, /outcome unknown/i, label);
    assert.ok(err.message.includes(fx.input.view.id), label);
    assert.doesNotMatch(err.message, /nothing was (signed|sent|paid)|the wallet did not sign/i, label);
    assert.equal(w.signed.length, 0, label);
  }
});

test('mounted hooked page click: unreadable signed answers, known refusals, and post-sign lock/second-tab/persist faults render plain text on the page', async () => {
  const clickStart = async (runFn) => {
    const h = portalHarness(
      { status: 'agreement_pending', evidence: { protocol: { stage: 'identity' } } },
      async () => ({ ok: true, data: {} }),
      { page: 'hooked', pageSdk: true },
    );
    h.context.spy = { covers: () => true, run: runFn };
    vm.runInContext('startIntent = spy', h.context);
    await h.start();
    const btn = h.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]');
    assert.ok(btn, 'Start button mounted on page');
    await btn.fire('click');
    await flush();
    const text = h.document.getElementById('log').text;
    h.destroy?.();
    return text;
  };

  // Unreadable answers on clicked page: proxy 502 HTML, 500 uppercase code, and 202 on sign all display lost-connection unknown outcome with order number.
  for (const [label, reply] of [
    ['proxy 502 HTML', { status: 502, raw: '<html>502 Bad Gateway</html>' }],
    ['500 uppercase error', { status: 500, json: { error: 'INTERNAL_ERROR', message: 'boom' } }],
    ['202 on sign', { status: 202, json: { error: 'plan_in_progress', message: 'wait' } }],
  ]) {
    const fx = await makeStagedFixture({ resumeKind: 'accepted' });
    const w = makeStagedWorld(fx, { onStage: async (stage) => (stage === 'sign' ? reply : fx.answers[stage]) });
    const logText = await clickStart(() => runStart(w.runArgs()));
    assert.match(logText, /Connection lost after signing \(sign\): outcome unknown, nothing is signed again/i, label);
    assert.ok(logText.includes(fx.input.view.id), `${label}: order number on page`);
    assert.match(logText, /check purchase .* status before starting again/i, label);
    assert.doesNotMatch(logText, /nothing was (signed|sent|paid)|\bbounded_(malformed|shape)\b/i, label);
    assert.equal(w.signed.length, 1, `${label}: single signature`);
    assert.equal(w.posts.filter((p) => p.stage === 'sign').length, 1, `${label}: single send`);
  }

  // Known refusal on clicked page stays that refusal (409 write-fee-cap).
  {
    const fx = await makeStagedFixture({ resumeKind: 'accepted' });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'sign' ? { status: 409, json: { error: 'write-fee-cap', message: 'fee exceeds 18 DEM' } } : fx.answers[stage]),
    });
    const logText = await clickStart(() => runStart(w.runArgs()));
    assert.ok(logText.includes('fee exceeds 18 DEM'), 'known refusal text shown on page');
    assert.doesNotMatch(logText, /Connection lost after signing/i);
  }

  // Post-sign faults on clicked page: wallet locked, second tab, and post-send persist failure on Agreement POST.
  for (const [label, mode] of [
    ['wallet locked', 'lock'],
    ['second tab', 'peer'],
    ['post-send persist failure', 'persist'],
  ]) {
    const fx = await makeStagedFixture({ resumeKind: 'accepted' });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => {
        if (stage === 'sign' && mode === 'lock') w.locked = true;
        if (stage === 'sign' && mode === 'peer') w.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet: w.wallet });
        return fx.answers[stage];
      },
      onWorld: mode === 'persist' ? (world) => {
        const origAppend = world.records.append;
        world.records.append = async (lane, rev, rec) => {
          if (rec.kind === 'dispatch-acknowledged') throw new Error('persist failed');
          return origAppend(lane, rev, rec);
        };
      } : undefined,
    });
    const logText = await clickStart(() => runStart(w.runArgs()));
    assert.match(logText, /outcome unknown/i, label);
    assert.ok(logText.includes(fx.input.view.id), `${label}: order number on page`);
    assert.match(logText, /check purchase .* status before starting again/i, label);
    assert.doesNotMatch(logText, /nothing was (signed|sent|paid)|the wallet did not sign/i, label);
    assert.equal(w.signed.length, 1, `${label}: single signature`);
    assert.equal(w.posts.filter((p) => p.stage === 'sign').length, 1, `${label}: single send`);
  }
});

test('Start refuses wrong_wallet, not_configured and intent_unsupported before any dialog or signature', async () => {
  for (const [status, code, message] of [
    [409, 'wrong_wallet', 'connect the wallet bound to this purchase'],
    [503, 'not_configured', 'admitted buyer session is unavailable'],
    [409, 'intent_unsupported', 'this purchase keeps per-step wallet approvals'],
  ]) {
    const fx = await makeStagedFixture({ resumeKind: 'begin', needsProof: true });
    const w = makeStagedWorld(fx, {
      onStage: async () => ({ status, json: { error: code, message } }),
    });
    await assert.rejects(runStart(w.runArgs()), { code, status }, code);
    assert.deepEqual(w.posts.map((p) => p.stage), ['start'], code);
    assert.equal(w.dialogs.length, 0, code);
    assert.equal(w.signed.length, 0, code);
    assert.equal(w.stage5Calls.length, 0, code);
  }
});

test('delegation bundle nonce mismatch refuses before identity signing, while valid challenge derives exact presentation bytes', async () => {
  // Mismatched sessionNonce between seller challenge and unsigned bundle refuses with zero identity signatures.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const badChallenge = { ...fx.challenge, sessionNonce: 'ff'.repeat(32) };
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'delegation'
        ? { status: 200, json: { ...fx.answers.delegation.json, challenge: badChallenge } }
        : fx.answers[stage]),
    });
    await assert.rejects(runStart(w.runArgs()), { name: 'IntentMismatch', field: 'job' });
    assert.equal(w.signed.length, 0);
    assert.equal(w.posts.some((p) => p.stage === 'presentation'), false);
  }

  // Valid challenge signs exact dacs-bundle-presentation:v1:<sha256> matching the served identity.message.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx);
    await runStart(w.runArgs());
    const idSig = w.signed.find((s) => s.purpose === 'identity-presentation');
    assert.ok(idSig);
    assert.equal(idSig.message, fx.identityMessage);
    assert.match(idSig.message, /^dacs-bundle-presentation:v1:[0-9a-f]{64}$/);
  }
});

test('resume of every saved stage (draft, reuse-delegation, pending 202 poll, accepted and signed past challenge expiry) skips prior signatures and rejects bad resume nonce', async () => {
  // Saved unsigned delegation draft (resume: null) skips /begin, shows step 2 only, signs delegation -> identity -> agreement.
  {
    const fx = await makeStagedFixture({ resumeKind: 'draft' });
    const w = makeStagedWorld(fx);
    await runStart(w.runArgs());
    assert.deepEqual(w.posts.map((p) => p.stage), ['start', 'delegation', 'presentation', 'context', 'sign']);
    assert.equal(w.dialogs.length, 1);
    assert.deepEqual(w.signed.map((s) => s.purpose), ['delegation', 'identity-presentation', 'agreement']);
    assert.equal(w.stage5Calls.length, 1);
    assert.equal(w.stage5Calls[0].recovery, undefined);
  }

  // pending-presentation polls 202 unsigned at >=2s spacing then completes context and Agreement.
  {
    const fx = await makeStagedFixture({ resumeKind: 'pending-presentation' });
    let presCalls = 0;
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => {
        if (stage === 'presentation') {
          presCalls += 1;
          if (presCalls === 1) return { status: 202, json: { error: 'context_attempt_pending', message: 'still checking' } };
        }
        return fx.answers[stage];
      },
    });
    await runStart(w.runArgs());
    assert.equal(presCalls, 2);
    assert.deepEqual(w.signed.map((s) => s.purpose), ['agreement']);
    assert.ok(w.waits.length >= 1 && w.waits.every((ms) => ms >= 2000));
  }

  // Accepted and signed resumes still succeed after the original seller challenge expired (no first-admission expiry recheck).
  for (const resumeKind of ['accepted', 'signed']) {
    const fx = await makeStagedFixture({ resumeKind });
    const w = makeStagedWorld(fx);
    w.time = fx.challenge.expiresAt + 60_000;
    const view = await runStart(w.runArgs());
    assert.equal(view.status, 'awaiting_approval', resumeKind);
    assert.equal(w.signed.filter((s) => s.purpose === 'identity-presentation').length, 0, `${resumeKind}: zero identity signatures`);
    assert.equal(w.signed.filter((s) => s.purpose === 'agreement').length, resumeKind === 'accepted' ? 1 : 0, resumeKind);
    assert.equal(w.stage5Calls.length, 1, resumeKind);
  }

  // Missing or foreign challenge.sessionNonce on pending/accepted/signed resume refuses before Agreement signing.
  for (const resumeKind of ['pending-context', 'accepted', 'signed']) {
    const fxMissing = await makeStagedFixture({ resumeKind });
    const noNonceStart = structuredClone(fxMissing.answers.start.json);
    delete noNonceStart.start.resume.challenge.sessionNonce;
    const w1 = makeStagedWorld(fxMissing, { onStage: async () => ({ status: 200, json: noNonceStart }) });
    await assert.rejects(runStart(w1.runArgs()), { code: 'bounded_shape' }, `${resumeKind}: missing nonce`);
    assert.equal(w1.signed.length, 0, `${resumeKind}: missing nonce zero signatures`);

    const fxForeign = await makeStagedFixture({ resumeKind });
    const badNonceStart = structuredClone(fxForeign.answers.start.json);
    badNonceStart.start.resume.challenge.sessionNonce = 'ee'.repeat(32);
    const w2 = makeStagedWorld(fxForeign, { onStage: async () => ({ status: 200, json: badNonceStart }) });
    await assert.rejects(runStart(w2.runArgs()), { name: 'IntentMismatch', field: 'identity_nonce' }, `${resumeKind}: foreign nonce`);
    assert.equal(w2.signed.length, 0, `${resumeKind}: foreign nonce zero signatures`);
    assert.equal(w2.posts.some((p) => p.stage === 'sign'), false, `${resumeKind}: no stage 4 POST`);
  }
});

test('seller-key change refuses session_gone_reapprove with zero renewals, and a fresh unpaid purchase with a new key requires fresh approvals', async () => {
  // Existing purchase with changed seller key -> 409 session_gone_reapprove, zero renewal or further stage POSTs, zero signatures.
  {
    const fx = await makeStagedFixture({ resumeKind: 'reuse-delegation' });
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => (stage === 'start'
        ? { status: 409, json: { error: 'session_gone_reapprove', message: 'the seller session key changed' } }
        : fx.answers[stage]),
    });
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err);
    assert.equal(err.code, 'session_gone_reapprove');
    assert.match(err.message, /new unpaid purchase/i);
    assert.deepEqual(w.posts.map((p) => p.stage), ['start']);
    assert.equal(w.dialogs.length, 0);
    assert.equal(w.signed.length, 0);
  }

  // Distinct fresh unpaid purchase with new jobId and new seller sessionPublicKey.
  const freshJob = '01M4F1QVZYWQKAXBWNQPHZXXZT';
  const fxNew = await makeStagedFixture({ resumeKind: 'begin', needsProof: true, sessionKeySeed: 9, jobId: freshJob, purchaseId: 'pur_fresh_key_01', recordId: 'rec_fresh_key_000001' });

  // Declining step 2 dialog on the new key signs zero delegations and posts no /delegation.
  {
    const w = makeStagedWorld(fxNew, { dialog: (_req, n) => (n === 1 ? true : 'rejected') });
    await assert.rejects(runStart(w.runArgs()), { code: 'not_approved_in_time' });
    assert.equal(w.signed.filter((s) => s.purpose === 'delegation').length, 1, 'only step 1 proof signed');
    assert.equal(w.posts.some((p) => p.stage === 'delegation'), false);
  }

  // Approving both fresh step 1 proof and fresh step 2 draft completes with one new delegation signature naming the new job and key.
  {
    const w = makeStagedWorld(fxNew);
    const view = await runStart(w.runArgs());
    assert.equal(view.status, 'awaiting_approval');
    assert.equal(w.dialogs.length, 2);
    assert.ok(w.dialogs[1].message.includes(fxNew.delegation.payload.sessionPublicKey));
    assert.ok(w.dialogs[1].message.includes(freshJob));
    assert.equal(w.signed.length, 4);
    assert.equal(w.stage5Calls.length, 1);
    assert.equal(w.stage5Calls[0].id, 'pur_fresh_key_01');
  }
});

test('held sign answer dropped by gate.finish refuses via captureLive before stage5, and context_challenge_failed throws IntentMismatch before buildIntent or dialog', async () => {
  // Held stage 4 answer after finish refuses before stage5.
  {
    const fx = await makeStagedFixture({ resumeKind: 'signed' });
    const reached = later(), release = later();
    const w = makeStagedWorld(fx, {
      onStage: async (stage) => {
        if (stage === 'sign') { reached.resolve(); await release.promise; return fx.answers.sign; }
        return fx.answers[stage];
      },
    });
    const pending = runStart(w.runArgs());
    await reached.promise;
    w.gate.finish();
    release.resolve();
    await assert.rejects(pending, { name: 'IntentMismatch', field: 'superseded' });
    assert.equal(w.stage5Calls.length, 0);
  }

  // Failed bootstrap context_challenge_failed (validator_lost) throws before buildIntent, gate.open or stage5.
  {
    const fx = await makeStagedFixture({ resumeKind: 'failed-validator-lost' });
    const w = makeStagedWorld(fx);
    const err = await runStart(w.runArgs()).then(() => null, (e) => e);
    assert.ok(err);
    assert.equal(err.name, 'IntentMismatch');
    assert.equal(err.field, 'bootstrap');
    assert.equal(err.bootstrapCode, 'context_challenge_failed');
    assert.equal(err.freshPurchase, true);
    assert.equal(w.dialogs.length, 0);
    assert.equal(w.signed.length, 0);
    assert.equal(w.stage5Calls.length, 0);
  }
});
