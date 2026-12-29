// Waiting state for an Agreement whose buyer signature is saved while the
// purchase stays agreement_pending at agreement-signing, and the server's
// boolean agreementSignatureSaved field across purchase statuses.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import express from 'express';
import { savedAgreement, requestFor } from './helpers/saved-agreement.mjs';
import { protocolView } from '@kynesyslabs/dacs-client';
import { OperationError } from '../src/operations.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { purchasePhase, signatureKind } from '../src/portal/purchase-auto-advance.mjs';
import { flush } from './helpers/portal-auto-dom.mjs';
import { portalHarness } from './helpers/portal-auto-harness.mjs';
import { purchasePageRoute } from './helpers/purchase-page-route.mjs';

const SIGN_HEADING = 'Review and sign the DACS Agreement';
const WAIT_HEADING = "Waiting for the seller's answer";
const WAIT_SENTENCE = 'Your Agreement signature is saved, the seller has not answered yet, and nothing was paid; use “Re-check DACS steps” to check again.';
const WAIT_AUTO_SENTENCE = 'Your Agreement signature is saved, the seller has not answered yet, and nothing was paid. This page checks automatically; you can also use “Re-check DACS steps”.';
const WAIT_PAUSED_SENTENCE = 'Your Agreement signature is saved, this purchase is paused, and nothing was paid; use “Re-check DACS steps” to resume or check its saved status.';
const NOT_SAVED_SENTENCE = 'Your Agreement signature is saved. This copy was not saved because newer progress exists; use “Re-check DACS steps” to read the saved status.';
const NOT_SAVED_PAUSED_SENTENCE = 'Your Agreement signature is saved and this purchase is paused. This copy was not saved because newer progress exists; use “Re-check DACS steps” to check the saved status.';
const ISSUED_HEADING = 'Agreement signed — record your order';
const ISSUED_SENTENCE = 'Your Agreement signature is saved and the order request is ready. Your wallet must now record the order; nothing was paid yet.';
const ISSUED_PLAIN_SENTENCE = 'Your Agreement signature is saved and the order request is ready. Nothing needs to be signed again, and nothing was paid. This page cannot record the order; use “Re-check DACS steps” to check its saved status.';
const ISSUED_PAUSED_SENTENCE = 'Your Agreement signature is saved and the order request is ready, but this purchase is paused and nothing was paid. Nothing needs to be signed again; use “Re-check DACS steps” to check its saved status.';
const ISSUED_STOPPED_SENTENCE = 'Your Agreement signature is saved and the order request is ready, but writes are stopped and nothing was paid. Nothing needs to be signed again; use “Re-check DACS steps” to check its saved status.';
const ISSUED_OPEN_EMBEDDED_SENTENCE = 'Your Agreement signature is saved and the order request is ready. Nothing needs to be signed again, and nothing was paid; open the embedded wallet to record the order, or use “Re-check DACS steps” to check its saved status.';
const ISSUED_ASKED_SENTENCE = 'Your Agreement signature is saved and the order request is ready. This tab already asked your wallet to record the order, and nothing needs to be signed again; use “Re-check DACS steps” to check its saved status.';
const ANSWERED_HEADING = 'Agreement signed — continue your order';
const ANSWERED_CONTINUE_SENTENCE = 'Your Agreement signature is saved and the seller has answered. Nothing needs to be signed again, and nothing was paid yet.';
const ANSWERED_PLAIN_SENTENCE = 'Your Agreement signature is saved and the seller has answered. Nothing needs to be signed again, and nothing was paid; use “Re-check DACS steps” to check this purchase again.';
const ANSWERED_PAUSED_SENTENCE = 'Your Agreement signature is saved and the seller has answered, but this purchase is paused and nothing was paid. Nothing needs to be signed again; use “Re-check DACS steps” to resume or check its saved status.';
const ANSWERED_STOPPED_SENTENCE = 'Your Agreement signature is saved and the seller has answered, but writes are stopped and nothing was paid. Nothing needs to be signed again; use “Re-check DACS steps” to check its saved status.';
const ANSWERED_OPEN_EMBEDDED_SENTENCE = 'Your Agreement signature is saved and the seller has answered. Nothing needs to be signed again, and nothing was paid; open the embedded wallet to continue this order, or use “Re-check DACS steps” to check this purchase again.';
const RECORD_ORDER_BUTTON = 'Record the DACS Agreement order';
const CONTINUE_ORDER_BUTTON = 'Continue the DACS Agreement order';
const UNKNOWN_WAIT_SENTENCE = 'Your Agreement signature is saved, and nothing was paid. The current step status is unavailable; use “Re-check DACS steps” to check again.';
const SIGN_BUTTON = 'Sign the DACS Agreement';
const RECHECK_BUTTON = 'Re-check DACS steps';
const DECLINE_BUTTON = 'No, end this purchase';
const NOT_SAVED = { savedRevision: 3, savedStage: 'agreement-signing' };
const PLAN_REQUEST = {
  agreementSigningRevision: 7,
  signRequest: {
    summary: { amount: '1', amountOs: '1000000000', payee: '0x' + '7'.repeat(64), deadline: 'TEST-deadline' },
    agreementHash: 'TEST-agreement-hash',
    agreementMessage: 'TEST-agreement-message',
  },
};

const flowOf = (h) => h.document.getElementById('flow');
const headingOf = (h) => flowOf(h).querySelector('h2')?.text ?? null;
const buttonsOf = (h) => flowOf(h).querySelectorAll('button').map((b) => b.text);
const buttonById = (h, id) => flowOf(h).querySelector(`button[id="${id}"]`);

function viewOf({ stage = 'agreement-signing', status = 'agreement_pending', agreementSignatureSaved = false, agreementWaitingForSeller = agreementSignatureSaved, delivery = null, agreementOnly = false, canDecline = true, autoAdvance, extra = {}, protocolExtra = {} } = {}) {
  const limits = agreementOnly ? { payment: 'held' } : {};
  return {
    id: 'TEST',
    status,
    agreementSignatureSaved,
    ...(!agreementSignatureSaved && stage === 'agreement-signing' ? { agreementSigningRevision: 7 } : {}),
    ...(agreementWaitingForSeller === undefined ? {} : { agreementWaitingForSeller }),
    ...(delivery === undefined ? {} : { delivery }),
    ...(canDecline === undefined ? {} : { canDecline }),
    ...(autoAdvance ? { autoAdvance } : {}),
    evidence: {
      protocol: {
        stage, revision: 7,
        ...(agreementOnly ? { limits } : {}),
        ...protocolExtra,
      },
    },
    ...extra,
  };
}

function trackTimers(h) {
  const calls = [];
  h.context.setTimeout = (fn, ms, ...args) => {
    calls.push(ms);
    return setTimeout(fn, ms, ...args);
  };
  return calls;
}

function assertWaitingState(h, { canDecline = true, sentence = WAIT_SENTENCE, heading = WAIT_HEADING } = {}) {
  assert.equal(headingOf(h), heading);
  const statusParagraphs = flowOf(h).querySelectorAll('p').filter((p) => p.text === sentence);
  assert.equal(statusParagraphs.length, 1, `expected waiting sentence once in: ${flowOf(h).text}`);
  assert.equal(buttonById(h, 'dacs-sign-agreement'), null);
  assert.ok(buttonsOf(h).includes(RECHECK_BUTTON), JSON.stringify(buttonsOf(h)));
  assert.equal(buttonsOf(h).includes(DECLINE_BUTTON), canDecline, JSON.stringify(buttonsOf(h)));
}

test('before signing, the page shows the Agreement review heading and sign button', async () => {
  for (const page of ['plain', 'hooked', 'auto-advance']) {
    for (const agreementOnly of [false, true]) {
      const initial = viewOf({
        agreementSignatureSaved: false,
        agreementOnly,
        ...(page === 'auto-advance' ? { autoAdvance: { requiresSignature: true } } : {}),
      });
      const h = portalHarness(initial, async (_path, _body, enrich) => ({ ok: true, data: enrich(initial) }), { page });
      try {
        await h.start();
        await flush();
        assert.equal(headingOf(h), SIGN_HEADING, `${page} agreementOnly=${agreementOnly}`);
        assert.ok(buttonsOf(h).includes(SIGN_BUTTON), `${page} agreementOnly=${agreementOnly}`);
        assert.ok(buttonsOf(h).includes(RECHECK_BUTTON), `${page} agreementOnly=${agreementOnly}`);
        assert.ok(buttonsOf(h).includes(DECLINE_BUTTON), `${page} agreementOnly=${agreementOnly}`);
        assert.ok(!flowOf(h).text.includes(WAIT_SENTENCE), `${page} agreementOnly=${agreementOnly}`);
        assert.equal(h.wallet.length, 0, `${page} agreementOnly=${agreementOnly}`);
      } finally {
        h.destroy();
      }
    }
  }
});

test('slow seller in the plain step-by-step profile saves one signature, shows the waiting state without timers, and re-check advances', async () => {
  let current = viewOf({ agreementSignatureSaved: false, canDecline: true });
  const h = portalHarness(current, async (path, _body, enrich) => {
    if (path.endsWith('/agreement/plan')) return { ok: true, data: PLAN_REQUEST };
    if (path.endsWith('/agreement/sign')) {
      current = viewOf({ agreementSignatureSaved: true, canDecline: true });
      return { ok: true, data: enrich(current) };
    }
    if (path.endsWith('/protocol/recheck')) {
      current = viewOf({ status: 'awaiting_approval', agreementSignatureSaved: true, canDecline: undefined });
      return { ok: true, data: enrich(current) };
    }
    return { ok: true, data: enrich(current) };
  }, { page: 'plain' });
  const timers = trackTimers(h);
  const terms = { buyer: { wallet: '0x' + '1'.repeat(64) }, listing: { listingId: 'TEST', version: 1, contentHash: 'x' }, seller: { claim: 'TEST-seller', payee: '0x' + '7'.repeat(64) }, price: { amount: '1', amountOs: '1000000000' }, domain: { mode: 'simulated-fixture', network: 'TEST', chainIdentity: null }, network: 'TEST', rail: 'demos-native:DEM', approvalExpiresAt: Date.now() + 100000, paymentPossibleUntil: Date.now() + 100000 };
  const layers = { transfer: 'not-observed', dacsPurchase: 'not-evidenced', service: 'not-delivered', completedCopies: 'not-exchanged', humanAcceptance: 'not-recorded' };
  const full = (v) => ({ ...v, terms, termsHash: 'TEST-terms-hash', evidence: { ...v.evidence, protocol: { layers, ...v.evidence.protocol } } });
  h.context.fetch = async (path, options) => {
    const body = JSON.parse(options.body);
    h.requests.push({ path, body });
    if (path.endsWith('/view')) return { ok: true, status: 200, json: async () => full(current) };
    if (path.endsWith('/wallet-check')) return { ok: true, status: 200, json: async () => ({ id: 'TEST', ready: true }) };
    if (path.endsWith('/agreement/plan')) return { ok: true, status: 200, json: async () => PLAN_REQUEST };
    if (path.endsWith('/agreement/sign')) {
      current = viewOf({ agreementSignatureSaved: true, canDecline: true });
      return { ok: true, status: 200, json: async () => full(current) };
    }
    if (path.endsWith('/protocol/recheck')) {
      current = viewOf({ status: 'awaiting_approval', agreementSignatureSaved: true, canDecline: undefined });
      return { ok: true, status: 200, json: async () => full(current) };
    }
    throw new Error(`unexpected ${path}`);
  };

  await h.start();
  await flush();
  assert.equal(headingOf(h), SIGN_HEADING);
  await buttonById(h, 'dacs-sign-agreement').fire('click');
  await flush();

  assert.equal(h.wallet.length, 1, 'exactly one Agreement signature request');
  assert.deepEqual(h.wallet.map((r) => r.params[0]), ['TEST-agreement-message']);
  assertWaitingState(h, { canDecline: true });
  assert.deepEqual(timers, [], 'no timer or automatic polling loop on plain page');
  const requestsAfterSign = h.requests.length;
  await flush();
  assert.equal(h.requests.length, requestsAfterSign, 'no background request after waiting view renders');

  // Re-check moves forward to awaiting_approval without another signature.
  await buttonById(h, 'dacs-recheck').fire('click');
  await flush();
  assert.equal(headingOf(h), 'Approve DEM testnet purchase');
  assert.ok(buttonsOf(h).includes('Approve exact terms'));
  assert.equal(h.wallet.length, 1, 'still one wallet request in all');
});

test('slow seller in the hooked SDK agreement-only profile shows the waiting state after signing and after reload', async () => {
  const waiting = viewOf({ agreementSignatureSaved: true, agreementOnly: true, canDecline: true });
  const initial = viewOf({ agreementSignatureSaved: false, agreementOnly: true, canDecline: true });
  let enrichRef;
  const h = portalHarness(initial, async (_path, _body, enrich) => {
    enrichRef = enrich;
    return { ok: true, data: enrich(waiting) };
  }, { page: 'hooked', pageSdk: true });
  await h.context.fetch('/portal/api/purchase/TEST/any', { body: '{}' });
  h.requests.length = 0;

  let walletCalls = 0;
  h.context.fakeStart = {
    covers: () => true,
    async run() {
      walletCalls += 1;
      return enrichRef(waiting);
    },
  };
  vm.runInContext('startIntent=fakeStart', h.context);

  const timers = trackTimers(h);
  await h.start();
  await flush();
  assert.equal(headingOf(h), SIGN_HEADING);
  await buttonById(h, 'dacs-sign-agreement').fire('click');
  await flush();

  assert.equal(walletCalls, 1);
  assertWaitingState(h, { canDecline: true });
  assert.deepEqual(timers, []);

  // Reloading the page in the same profile reads the saved signature and asks nothing.
  const reloaded = portalHarness(waiting, async (_path, _body, enrich) => ({ ok: true, data: enrich(waiting) }), { page: 'hooked', pageSdk: true });
  const reloadTimers = trackTimers(reloaded);
  await reloaded.start();
  await flush();
  assertWaitingState(reloaded, { canDecline: true });
  assert.equal(reloaded.wallet.length, 0);
  assert.deepEqual(reloadTimers, []);
});

test('after a reload, both plain and auto-advance pages keep the waiting state with zero wallet requests', async () => {
  for (const [page, autoAdvance] of [['plain', undefined], ['auto-advance', { requiresSignature: false }]]) {
    const waiting = viewOf({ agreementSignatureSaved: true, canDecline: true, autoAdvance });
    const h = portalHarness(waiting, async (_path, _body, enrich) => ({ ok: true, data: enrich(waiting) }), { page });
    try {
      await h.start();
      await flush();
      assertWaitingState(h, { canDecline: true, sentence: page === 'auto-advance' ? WAIT_AUTO_SENTENCE : WAIT_SENTENCE });
      assert.equal(h.wallet.length, 0, page);
    } finally {
      h.destroy();
    }
  }
});

test('second tab saving the signature before Sign or before walletSign prevents a second wallet request in both profiles', async () => {
  for (const page of ['plain', 'auto-advance']) {
    for (const timing of ['before-plan', 'before-wallet', 'not-saved-flag']) {
      const autoAdvance = page === 'auto-advance' ? { requiresSignature: timing === 'before-wallet' ? true : false } : undefined;
      let current = viewOf({ agreementSignatureSaved: false, canDecline: true, autoAdvance: page === 'auto-advance' ? { requiresSignature: true } : undefined });
      const terms = {
        buyer: { wallet: '0x' + '1'.repeat(64) },
        listing: { listingId: 'TEST', version: 1, contentHash: 'x' },
        seller: { claim: 'TEST-seller', payee: '0x' + '7'.repeat(64) },
        price: { amount: '1', amountOs: '1000000000' },
        domain: { mode: 'simulated-fixture', network: 'TEST', chainIdentity: null },
        network: 'TEST',
        rail: 'demos-native:DEM',
        approvalExpiresAt: Date.now() + 100000,
      };
      const layers = { transfer: 'not-observed', dacsPurchase: 'not-evidenced', service: 'not-delivered', completedCopies: 'not-exchanged', humanAcceptance: 'not-recorded' };
      const full = (v) => ({ ...v, terms, termsHash: 'TEST-terms-hash', evidence: { ...v.evidence, protocol: { layers, ...v.evidence.protocol } } });
      const h = portalHarness(current, async () => ({ ok: true, data: full(current) }), { page });
      let views = 0;
      h.context.fetch = async (path, options) => {
        h.requests.push({ path, body: JSON.parse(options.body) });
        if (path.endsWith('/view')) {
          views += 1;
          if (timing === 'before-plan' && views >= 2) {
            current = viewOf({ agreementSignatureSaved: true, canDecline: true, autoAdvance });
          }
          if (timing === 'not-saved-flag' && views >= 2) {
            current = viewOf({ agreementSignatureSaved: true, canDecline: true, autoAdvance, protocolExtra: { notSaved: NOT_SAVED } });
          }
          if (timing === 'before-wallet' && views >= 3) {
            current = viewOf({ agreementSignatureSaved: true, canDecline: true, autoAdvance: page === 'auto-advance' ? { requiresSignature: false } : undefined });
          }
          return { ok: true, status: 200, json: async () => full(current) };
        }
        if (path.endsWith('/agreement/plan')) return { ok: true, status: 200, json: async () => PLAN_REQUEST };
        throw new Error(`unexpected ${path}`);
      };
      try {
        await h.start();
        await flush();
        assert.equal(headingOf(h), SIGN_HEADING, `${page} ${timing}`);
        await buttonById(h, 'dacs-sign-agreement').fire('click');
        await flush();
        assert.equal(h.wallet.length, 0, `${page} ${timing}: wallet must not be asked`);
        assert.ok(!h.requests.some((r) => r.path.endsWith('/agreement/sign')), `${page} ${timing}: nothing submitted`);
        if (timing === 'before-plan' || timing === 'not-saved-flag') {
          assert.ok(!h.requests.some((r) => r.path.endsWith('/agreement/plan')), `${page} ${timing}: no saved plan fetch`);
        }
        assertWaitingState(h, {
          canDecline: true,
          heading: timing === 'not-saved-flag' ? 'DACS Agreement status' : WAIT_HEADING,
          sentence: timing === 'not-saved-flag' ? NOT_SAVED_SENTENCE : (page === 'auto-advance' ? WAIT_AUTO_SENTENCE : WAIT_SENTENCE),
        });
        if (page === 'auto-advance') {
          assert.equal(h.storage.getItem('dacs:auto:TEST:agreement-signature'), null, `${page} ${timing}: no claim written`);
        }
      } finally {
        h.destroy();
      }
    }
  }
});

test('a 202 from the plan step after another tab saved the signature renders the waiting state without throwing or asking the wallet', async t => {
  const layers = { transfer: 'not-observed', dacsPurchase: 'not-evidenced', service: 'not-delivered', completedCopies: 'not-exchanged', humanAcceptance: 'not-recorded' };
  const terms = {
    buyer: { wallet: '0x' + '1'.repeat(64) },
    listing: { listingId: 'TEST', version: 1, contentHash: 'x' },
    seller: { claim: 'TEST-seller', payee: '0x' + '7'.repeat(64) },
    price: { amount: '1', amountOs: '1000000000' },
    domain: { mode: 'simulated-fixture', network: 'TEST', chainIdentity: null },
    network: 'TEST',
    rail: 'demos-native:DEM',
    approvalExpiresAt: Date.now() + 100000,
  };
  let current = viewOf({ stage: 'identity', agreementSignatureSaved: false, canDecline: true });
  const full = (v) => ({ ...v, terms, termsHash: 'TEST-terms-hash', evidence: { ...v.evidence, protocol: { layers, ...v.evidence.protocol } } });
  const identity = { message: 'TEST-identity' };
  const route = await purchasePageRoute(t, { ...full(current), protocol: { stage: 'identity', identity } });
  const h = portalHarness(current, async () => ({ ok: true, data: full(current) }), { page: 'plain', token: route.token });
  h.context.fetch = async (path, options) => {
    h.requests.push({ path, body: JSON.parse(options.body) });
    if (path.endsWith('/view')) return { ok: true, status: 200, json: async () => full(current) };
    if (path.endsWith('/agreement/identity')) return { ok: true, status: 200, json: async () => ({ signRequest: identity }) };
    if (path.endsWith('/wallet-check')) return route.fetch(path, options);
    if (path.endsWith('/agreement/plan')) {
      current = viewOf({ stage: 'agreement-signing', agreementSignatureSaved: true, canDecline: true });
      return { ok: true, status: 202, json: async () => ({ error: 'plan_in_progress', message: 'TEST still running' }) };
    }
    throw new Error(`unexpected ${path}`);
  };
  await h.start();
  await flush();
  await buttonById(h, 'dacs-sign-agreement').fire('click');
  await flush();
  assert.deepEqual(h.wallet.map((r) => r.params[0]), ['TEST-identity'], 'only identity presentation, no Agreement signature');
  assert.deepEqual(h.requests.filter(r => r.path.endsWith('/wallet-check')).map(r => r.body.signature.step), ['identity']);
  assertWaitingState(h, { canDecline: true });
  assert.doesNotMatch(h.document.getElementById('log').text, /may still be running|TEST still running/);
});

test('purchasePhase treats agreementSignatureSaved as readback even if requiresSignature is true or omitted', () => {
  for (const extra of [{ autoAdvance: { requiresSignature: true } }, { autoAdvance: { requiresSignature: false } }, {}]) {
    const view = viewOf({ agreementSignatureSaved: true, extra });
    assert.equal(purchasePhase(view), 'readback');
    assert.equal(signatureKind(view), null);
  }
  const notSavedView = viewOf({ agreementSignatureSaved: true, protocolExtra: { notSaved: NOT_SAVED }, autoAdvance: { requiresSignature: true } });
  assert.equal(purchasePhase(notSavedView), 'readback');
  assert.equal(signatureKind(notSavedView), null);
});

test('declining in the waiting state calls decline with page=agreement, and absence of canDecline hides Decline', async () => {
  const waiting = viewOf({ agreementSignatureSaved: true, canDecline: true });
  const h = portalHarness(waiting, async (path, _body, enrich) => path.endsWith('/decline')
    ? { ok: true, data: enrich({ status: 'cancelled', agreementSignatureSaved: true, evidence: { protocol: { stage: 'agreement-signing' } } }) }
    : { ok: true, data: enrich(waiting) }, { page: 'plain' });
  await h.start();
  await flush();
  assertWaitingState(h, { canDecline: true });
  await buttonById(h, 'dacs-decline').fire('click');
  await flush();
  assert.deepEqual(h.requests.filter((r) => r.path.endsWith('/decline')).map((r) => r.body), [{ token: 'TEST', page: 'agreement' }]);
  assert.equal(headingOf(h), 'DEM testnet purchase status');
  assert.equal(h.wallet.length, 0);

  const noDecline = portalHarness(viewOf({ agreementSignatureSaved: true, canDecline: false }), async (_path, _body, enrich) => ({ ok: true, data: enrich(waiting) }), { page: 'plain' });
  await noDecline.start();
  await flush();
  assertWaitingState(noDecline, { canDecline: false });
});

test('issued request, answered seller with no request, missing wait field, and copy variants render accurately', async () => {
  // Issued request in hooked keeps the order-record heading, sentence, and button.
  const issued = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: { id: 'TEST-delivery', state: 'issued' }, canDecline: true });
  const hIssuedHooked = portalHarness(issued, async (_path, _body, enrich) => ({ ok: true, data: enrich(issued) }), { page: 'hooked' });
  try {
    vm.runInContext('startIntent={covers:()=>true,run:async()=>({kind:"create",outcome:"submitted",code:null,view:null})}', hIssuedHooked.context);
    await hIssuedHooked.start();
    await flush();
    assert.equal(headingOf(hIssuedHooked), ISSUED_HEADING);
    assert.ok(flowOf(hIssuedHooked).text.includes(ISSUED_SENTENCE));
    assert.ok(!flowOf(hIssuedHooked).text.includes(WAIT_HEADING));
    assert.ok(buttonsOf(hIssuedHooked).includes(RECORD_ORDER_BUTTON));
    assert.ok(buttonsOf(hIssuedHooked).includes(RECHECK_BUTTON));
    assert.ok(buttonsOf(hIssuedHooked).includes(DECLINE_BUTTON));
  } finally {
    hIssuedHooked.destroy();
  }

  // Issued request in plain shows no sign or record button and explains how to check status.
  const hIssuedPlain = portalHarness(issued, async (_path, _body, enrich) => ({ ok: true, data: enrich(issued) }), { page: 'plain' });
  try {
    await hIssuedPlain.start();
    await flush();
    assertWaitingState(hIssuedPlain, { canDecline: true, heading: 'DACS Agreement status', sentence: ISSUED_PLAIN_SENTENCE });
    assert.ok(!headingOf(hIssuedPlain).includes('Review and sign'));
  } finally {
    hIssuedPlain.destroy();
  }

  // Auto-advance with offlineAgreementBroker keeps Approve Agreement CREATE under the order-record heading.
  const issuedAuto = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: { id: 'TEST-delivery', state: 'issued' }, canDecline: true, autoAdvance: { requiresSignature: false } });
  const hAuto = portalHarness(issuedAuto, async (_path, _body, enrich) => ({ ok: true, data: enrich(issuedAuto) }), { page: 'auto-advance' });
  try {
    vm.runInContext('offlineAgreementBroker={approveOne:async()=>{throw new Error("TEST wait for buyer");}}', hAuto.context);
    await hAuto.start();
    await flush();
    assert.equal(headingOf(hAuto), ISSUED_HEADING);
    assert.ok(flowOf(hAuto).text.includes(ISSUED_SENTENCE));
    assert.equal(buttonById(hAuto, 'dacs-sign-agreement'), null);
    assert.ok(buttonsOf(hAuto).includes('Approve Agreement CREATE'));
  } finally {
    hAuto.destroy();
  }

  // Auto-advance issued variants: paused, stopped, not issued, without offlineAgreementBroker, and after CREATE was already asked.
  const issuedPaused = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: { id: 'TEST-delivery', state: 'issued' }, canDecline: true, extra: { writesSuspended: true }, autoAdvance: { requiresSignature: false } });
  const hIssuedPaused = portalHarness(issuedPaused, async (_path, _body, enrich) => ({ ok: true, data: enrich(issuedPaused) }), { page: 'auto-advance' });
  try {
    vm.runInContext('offlineAgreementBroker={authenticate:async()=>{},approveOne:async()=>{throw new Error("TEST broker must not run while paused");}}', hIssuedPaused.context);
    await hIssuedPaused.start();
    await flush();
    assertWaitingState(hIssuedPaused, { canDecline: true, heading: 'DACS Agreement status', sentence: ISSUED_PAUSED_SENTENCE });
    assert.ok(!buttonsOf(hIssuedPaused).includes('Approve Agreement CREATE'));
  } finally {
    hIssuedPaused.destroy();
  }

  const issuedStopped = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: { id: 'TEST-delivery', state: 'issued' }, canDecline: true, extra: { writesStopped: true }, autoAdvance: { requiresSignature: false } });
  const hIssuedStopped = portalHarness(issuedStopped, async (_path, _body, enrich) => ({ ok: true, data: enrich(issuedStopped) }), { page: 'auto-advance' });
  try {
    vm.runInContext('offlineAgreementBroker={authenticate:async()=>{},approveOne:async()=>{throw new Error("TEST broker must not run while stopped");}}', hIssuedStopped.context);
    await hIssuedStopped.start();
    await flush();
    assertWaitingState(hIssuedStopped, { canDecline: true, heading: 'DACS Agreement status', sentence: ISSUED_STOPPED_SENTENCE });
    assert.ok(!buttonsOf(hIssuedStopped).includes('Approve Agreement CREATE'));
  } finally {
    hIssuedStopped.destroy();
  }

  const waitingBroker = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: true, delivery: null, canDecline: true, autoAdvance: { requiresSignature: false } });
  const hWaitingBroker = portalHarness(waitingBroker, async (_path, _body, enrich) => ({ ok: true, data: enrich(waitingBroker) }), { page: 'auto-advance' });
  try {
    vm.runInContext('offlineAgreementBroker={authenticate:async()=>{},approveOne:async()=>{throw new Error("TEST broker must not run before issued");}}', hWaitingBroker.context);
    await hWaitingBroker.start();
    await flush();
    assertWaitingState(hWaitingBroker, { canDecline: true, sentence: WAIT_AUTO_SENTENCE });
    assert.ok(!buttonsOf(hWaitingBroker).includes('Approve Agreement CREATE'));
  } finally {
    hWaitingBroker.destroy();
  }

  const answeredBroker = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: null, canDecline: true, autoAdvance: { requiresSignature: false } });
  const hAnsweredBroker = portalHarness(answeredBroker, async (_path, _body, enrich) => ({ ok: true, data: enrich(answeredBroker) }), { page: 'auto-advance' });
  try {
    vm.runInContext('offlineAgreementBroker={authenticate:async()=>{},approveOne:async()=>{throw new Error("TEST broker must not run without issued delivery");}}', hAnsweredBroker.context);
    await hAnsweredBroker.start();
    await flush();
    assertWaitingState(hAnsweredBroker, { canDecline: true, heading: 'DACS Agreement status', sentence: ANSWERED_PLAIN_SENTENCE });
    assert.ok(!buttonsOf(hAnsweredBroker).includes('Approve Agreement CREATE'));
  } finally {
    hAnsweredBroker.destroy();
  }

  const hIssuedNoBroker = portalHarness(issuedAuto, async (_path, _body, enrich) => ({ ok: true, data: enrich(issuedAuto) }), { page: 'auto-advance' });
  try {
    await hIssuedNoBroker.start();
    await flush();
    assertWaitingState(hIssuedNoBroker, { canDecline: true, heading: 'DACS Agreement status', sentence: ISSUED_PLAIN_SENTENCE });
    assert.ok(!buttonsOf(hIssuedNoBroker).includes('Approve Agreement CREATE'));
  } finally {
    hIssuedNoBroker.destroy();
  }

  const askedStorage = new Map([['dacs:auto:TEST:create', 'asked']]);
  const storage = { getItem: (k) => askedStorage.get(k) ?? null, setItem: (k, v) => { askedStorage.set(k, String(v)); }, removeItem: (k) => { askedStorage.delete(k); } };
  const hIssuedAsked = portalHarness(issuedAuto, async (_path, _body, enrich) => ({ ok: true, data: enrich(issuedAuto) }), { page: 'auto-advance', storage });
  try {
    vm.runInContext('offlineAgreementBroker={approveOne:async()=>{throw new Error("TEST wait for buyer");}}', hIssuedAsked.context);
    await hIssuedAsked.start();
    await flush();
    assertWaitingState(hIssuedAsked, { canDecline: true, heading: 'DACS Agreement status', sentence: ISSUED_ASKED_SENTENCE });
    assert.ok(!buttonsOf(hIssuedAsked).includes('Approve Agreement CREATE'));
  } finally {
    hIssuedAsked.destroy();
  }

  // Seller answered, delivery still null: plain shows no action button; hooked continues without signing again.
  const answered = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: null, canDecline: true });
  const hAnsweredPlain = portalHarness(answered, async (_path, _body, enrich) => ({ ok: true, data: enrich(answered) }), { page: 'plain' });
  try {
    await hAnsweredPlain.start();
    await flush();
    assertWaitingState(hAnsweredPlain, { canDecline: true, heading: 'DACS Agreement status', sentence: ANSWERED_PLAIN_SENTENCE });
    assert.ok(!headingOf(hAnsweredPlain).includes('Review and sign'));
  } finally {
    hAnsweredPlain.destroy();
  }

  const hAnsweredHooked = portalHarness(answered, async (_path, _body, enrich) => ({ ok: true, data: enrich(answered) }), { page: 'hooked' });
  try {
    vm.runInContext('startIntent={covers:()=>true,run:async()=>({kind:"create",outcome:"submitted",code:null,view:null})}', hAnsweredHooked.context);
    await hAnsweredHooked.start();
    await flush();
    assert.equal(headingOf(hAnsweredHooked), ANSWERED_HEADING);
    assert.ok(flowOf(hAnsweredHooked).text.includes(ANSWERED_CONTINUE_SENTENCE));
    assert.ok(buttonsOf(hAnsweredHooked).includes(CONTINUE_ORDER_BUTTON));
    assert.ok(!buttonsOf(hAnsweredHooked).includes(SIGN_BUTTON));
    assert.ok(!flowOf(hAnsweredHooked).text.includes(WAIT_HEADING));
  } finally {
    hAnsweredHooked.destroy();
  }

  // Saved signature at another stage shows neither the "Review and sign" heading nor the Sign button, across profiles and payment modes.
  for (const page of ['plain', 'hooked', 'auto-advance']) {
    for (const stage of ['agreement-anchored', 'identity', 'committed']) {
      for (const agreementOnly of [false, true]) {
        const otherStage = viewOf({
          stage,
          agreementSignatureSaved: true,
          agreementWaitingForSeller: false,
          delivery: null,
          canDecline: true,
          protocolExtra: agreementOnly ? { limits: { payment: 'held' } } : {},
          ...(page === 'auto-advance' ? { autoAdvance: { requiresSignature: true } } : {}),
        });
        const hOtherStage = portalHarness(otherStage, async (_path, _body, enrich) => ({ ok: true, data: enrich(otherStage) }), { page });
        try {
          if (page === 'hooked') vm.runInContext('startIntent={covers:()=>true,run:async()=>{throw new Error("TEST must not run");}}', hOtherStage.context);
          await hOtherStage.start();
          await flush();
          assert.equal(headingOf(hOtherStage), 'DACS Agreement status', `${page} ${stage} held=${agreementOnly}`);
          assert.ok(!headingOf(hOtherStage).includes('Review and sign'), `${page} ${stage} held=${agreementOnly}`);
          assert.equal(buttonById(hOtherStage, 'dacs-sign-agreement'), null, `${page} ${stage} held=${agreementOnly}`);
          assert.ok(!buttonsOf(hOtherStage).includes(SIGN_BUTTON), `${page} ${stage} held=${agreementOnly}`);
          assert.ok(buttonsOf(hOtherStage).includes(RECHECK_BUTTON), `${page} ${stage} held=${agreementOnly}`);
        } finally {
          hOtherStage.destroy();
        }
      }
    }
  }

  // Answered state with paused or stopped writes hides the action button and reports the status.
  const answeredPaused = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: null, canDecline: true, extra: { writesSuspended: true } });
  const hAnsweredPaused = portalHarness(answeredPaused, async (_path, _body, enrich) => ({ ok: true, data: enrich(answeredPaused) }), { page: 'hooked' });
  try {
    vm.runInContext('startIntent={covers:()=>true,run:async()=>{throw new Error("TEST paused");}}', hAnsweredPaused.context);
    await hAnsweredPaused.start();
    await flush();
    assertWaitingState(hAnsweredPaused, { canDecline: true, heading: 'DACS Agreement status', sentence: ANSWERED_PAUSED_SENTENCE });
  } finally {
    hAnsweredPaused.destroy();
  }

  const answeredStopped = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: null, canDecline: true, extra: { writesStopped: true } });
  const hAnsweredStopped = portalHarness(answeredStopped, async (_path, _body, enrich) => ({ ok: true, data: enrich(answeredStopped) }), { page: 'hooked' });
  try {
    vm.runInContext('startIntent={covers:()=>true,run:async()=>{throw new Error("TEST stopped");}}', hAnsweredStopped.context);
    await hAnsweredStopped.start();
    await flush();
    assertWaitingState(hAnsweredStopped, { canDecline: true, heading: 'DACS Agreement status', sentence: ANSWERED_STOPPED_SENTENCE });
  } finally {
    hAnsweredStopped.destroy();
  }

  // Missing agreementWaitingForSeller or delivery shows neither "waiting" nor a new Agreement signature button.
  for (const omitKey of ['agreementWaitingForSeller', 'delivery']) {
    const missing = viewOf({ agreementSignatureSaved: true, canDecline: true, agreementWaitingForSeller: true, delivery: null });
    delete missing[omitKey];
    const hMissing = portalHarness(missing, async (_path, _body, enrich) => ({ ok: true, data: enrich(missing) }), { page: 'plain' });
    try {
      await hMissing.start();
      await flush();
      assertWaitingState(hMissing, { canDecline: true, heading: 'DACS Agreement status', sentence: UNKNOWN_WAIT_SENTENCE });
    } finally {
      hMissing.destroy();
    }
  }

  // Paused purchase (with and without notSaved) uses paused wording.
  const paused = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: true, delivery: null, canDecline: true, extra: { writesSuspended: true }, autoAdvance: { requiresSignature: false } });
  const hPaused = portalHarness(paused, async (_path, _body, enrich) => ({ ok: true, data: enrich(paused) }), { page: 'auto-advance' });
  try {
    await hPaused.start();
    await flush();
    assertWaitingState(hPaused, { canDecline: true, sentence: WAIT_PAUSED_SENTENCE });
  } finally {
    hPaused.destroy();
  }

  const pausedNotSaved = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: true, delivery: null, canDecline: true, extra: { writesSuspended: true }, protocolExtra: { notSaved: NOT_SAVED } });
  const hPausedNotSaved = portalHarness(pausedNotSaved, async (_path, _body, enrich) => ({ ok: true, data: enrich(pausedNotSaved) }), { page: 'plain' });
  try {
    await hPausedNotSaved.start();
    await flush();
    assertWaitingState(hPausedNotSaved, { canDecline: true, heading: 'DACS Agreement status', sentence: NOT_SAVED_PAUSED_SENTENCE });
  } finally {
    hPausedNotSaved.destroy();
  }

  // Auto-advance waiting view after a non-recoverable error stops polling and a redraw runs.
  const waitingAuto = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: true, delivery: null, canDecline: true, autoAdvance: { requiresSignature: false } });
  const hStopped = portalHarness(waitingAuto, async () => ({ ok: false, status: 409, data: { error: 'seller_refused', message: 'TEST stopped' } }), { page: 'auto-advance' });
  const realCreateAuto = hStopped.context.createPurchaseAutoAdvance;
  const realFetch = hStopped.context.fetch;
  let capturedRender = null;
  let lastView = null;
  hStopped.context.createPurchaseAutoAdvance = (options) => {
    capturedRender = options.render;
    return realCreateAuto(options);
  };
  hStopped.context.fetch = async (path, options) => {
    const res = await realFetch(path, options);
    if (path.endsWith('/view')) {
      const json = await res.json();
      lastView = json;
      return { ...res, json: async () => json };
    }
    return res;
  };
  try {
    await hStopped.start();
    await flush();
    assertWaitingState(hStopped, { canDecline: true, sentence: WAIT_AUTO_SENTENCE });
    await hStopped.clock.advance(500);
    await flush();
    assertWaitingState(hStopped, { canDecline: true, sentence: WAIT_SENTENCE });
    assert.ok(!flowOf(hStopped).text.includes('This page checks automatically'));
    assert.equal(typeof capturedRender, 'function');
    assert.ok(lastView);
    capturedRender(lastView);
    await flush();
    assertWaitingState(hStopped, { canDecline: true, sentence: WAIT_SENTENCE });
    assert.ok(!flowOf(hStopped).text.includes('This page checks automatically'));
  } finally {
    hStopped.destroy();
  }
});

test('Approve Agreement CREATE click re-checks ready and unpaused state before authenticating or writing its tab mark', async () => {
  const ready = viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: { id: 'TEST-delivery', state: 'issued' }, canDecline: true, autoAdvance: { requiresSignature: false } });
  const blockedVariants = [
    ['paused before click', viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: { id: 'TEST-delivery', state: 'issued' }, canDecline: true, extra: { writesSuspended: true }, autoAdvance: { requiresSignature: false } }), ISSUED_PAUSED_SENTENCE],
    ['stopped before click', viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: { id: 'TEST-delivery', state: 'issued' }, canDecline: true, extra: { writesStopped: true }, autoAdvance: { requiresSignature: false } }), ISSUED_STOPPED_SENTENCE],
    ['delivery cleared before click', viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: null, canDecline: true, autoAdvance: { requiresSignature: false } }), ANSWERED_PLAIN_SENTENCE],
  ];
  for (const [label, nextView, expectedSentence] of blockedVariants) {
    let current = ready;
    let views = 0;
    let authCalls = 0;
    let approveCalls = 0;
    const h = portalHarness(ready, async (_path, _body, enrich) => ({ ok: true, data: enrich(current) }), { page: 'auto-advance' });
    const baseFetch = h.context.fetch;
    h.context.fetch = async (path, options) => {
      if (path.endsWith('/view')) {
        views += 1;
        if (views >= 2) {
          current = nextView;
          const base = await baseFetch(path, options);
          const data = await base.json();
          return { ...base, json: async () => ({ ...data, ...current, evidence: { ...data.evidence, ...current.evidence, protocol: { ...data.evidence?.protocol, ...current.evidence?.protocol } } }) };
        }
      }
      return baseFetch(path, options);
    };
    try {
      h.context.fakeBroker = {
        authenticate: async () => { authCalls += 1; },
        approveOne: async (wallet) => { approveCalls += 1; await wallet.request({ method: 'TEST-create' }); },
      };
      vm.runInContext('offlineAgreementBroker=fakeBroker', h.context);
      await h.start();
      await flush();
      const btn = flowOf(h).querySelectorAll('button').find((b) => b.text === 'Approve Agreement CREATE');
      assert.ok(btn, label);
      await btn.fire('click');
      await flush();
      assert.equal(authCalls, 0, `${label}: authenticate not called`);
      assert.equal(approveCalls, 0, `${label}: approveOne not called`);
      assert.equal(h.wallet.length, 0, `${label}: wallet not called`);
      assert.equal(h.storage.getItem('dacs:auto:TEST:create'), null, `${label}: tab claim not written`);
      assertWaitingState(h, { canDecline: true, heading: 'DACS Agreement status', sentence: expectedSentence });
    } finally {
      h.destroy();
    }
  }

  // State changing during broker authentication stops before writing the tab claim or calling the wallet.
  let approveCalls = 0;
  let capturedRender = null;
  const hMid = portalHarness(ready, async (_path, _body, enrich) => ({ ok: true, data: enrich(ready) }), { page: 'auto-advance' });
  const realCreateAuto = hMid.context.createPurchaseAutoAdvance;
  hMid.context.createPurchaseAutoAdvance = (options) => {
    capturedRender = options.render;
    return realCreateAuto(options);
  };
  try {
    hMid.context.fakeBroker = {
      authenticate: async () => {
        capturedRender({ ...ready, writesSuspended: true });
      },
      approveOne: async (wallet) => {
        approveCalls += 1;
        await wallet.request({ method: 'TEST-create' });
      },
    };
    vm.runInContext('offlineAgreementBroker=fakeBroker', hMid.context);
    await hMid.start();
    await flush();
    const btn = flowOf(hMid).querySelectorAll('button').find((b) => b.text === 'Approve Agreement CREATE');
    assert.ok(btn);
    await btn.fire('click');
    await flush();
    assert.equal(approveCalls, 0, 'approveOne not called after pause during auth');
    assert.equal(hMid.wallet.length, 0, 'wallet not called after pause during auth');
    assert.equal(hMid.storage.getItem('dacs:auto:TEST:create'), null, 'tab claim not written after pause during auth');
  } finally {
    hMid.destroy();
  }

  // State changing inside approveOne before the wallet is asked stops before writing the tab claim or calling the wallet.
  let innerCapturedRender = null;
  const hInside = portalHarness(ready, async (_path, _body, enrich) => ({ ok: true, data: enrich(ready) }), { page: 'auto-advance' });
  const realInnerCreateAuto = hInside.context.createPurchaseAutoAdvance;
  hInside.context.createPurchaseAutoAdvance = (options) => {
    innerCapturedRender = options.render;
    return realInnerCreateAuto(options);
  };
  try {
    hInside.context.fakeBroker = {
      authenticate: async () => {},
      approveOne: async (wallet) => {
        innerCapturedRender({ ...ready, writesStopped: true });
        await wallet.request({ method: 'TEST-create' });
      },
    };
    vm.runInContext('offlineAgreementBroker=fakeBroker', hInside.context);
    await hInside.start();
    await flush();
    const btn = flowOf(hInside).querySelectorAll('button').find((b) => b.text === 'Approve Agreement CREATE');
    assert.ok(btn);
    await btn.fire('click');
    await flush();
    assert.equal(hInside.wallet.length, 0, 'wallet not called after stop inside approveOne');
    assert.equal(hInside.storage.getItem('dacs:auto:TEST:create'), null, 'tab claim not written after stop inside approveOne');
  } finally {
    hInside.destroy();
  }
});

test('Start-step pages show the continuation button only while the embedded wallet is chosen and open, and redraw on wallet changes', async () => {
  const states = [
    ['issued', viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: { id: 'TEST-delivery', state: 'issued' }, canDecline: true }), ISSUED_HEADING, ISSUED_OPEN_EMBEDDED_SENTENCE, RECORD_ORDER_BUTTON],
    ['answered-no-request', viewOf({ agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: null, canDecline: true }), ANSWERED_HEADING, ANSWERED_OPEN_EMBEDDED_SENTENCE, CONTINUE_ORDER_BUTTON],
  ];
  for (const [label, view, openHeading, closedSentence, openButton] of states) {
    const h = portalHarness(view, async (_path, _body, enrich) => ({ ok: true, data: enrich(view) }), { page: 'hooked' });
    try {
      h.context.fakeStart = { covers: () => true, run: async () => ({ kind: 'create', outcome: 'submitted', code: null, view: null }) };
      h.context.findWallet = async () => false;
      vm.runInContext("startIntent=fakeStart;walletSource='extension';provider=null;address=null;", h.context);
      await h.start();
      await flush();
      assertWaitingState(h, { canDecline: true, heading: 'DACS Agreement status', sentence: closedSentence });
      assert.ok(!buttonsOf(h).includes(openButton), `${label}: extension hides button`);

      // Unlocking the embedded wallet redraws the view and shows the continuation button.
      vm.runInContext("walletSource='embedded';onEmbeddedProvider({isDacsEmbeddedWallet:true,isLocked:()=>false,request:async()=>({success:true})});", h.context);
      await flush();
      assert.equal(headingOf(h), openHeading, `${label}: embedded unlocked heading`);
      assert.ok(buttonsOf(h).includes(openButton), `${label}: embedded unlocked button`);

      // Locking the embedded wallet redraws and hides the button with the open-embedded sentence.
      vm.runInContext('onEmbeddedState({locked:true});', h.context);
      await flush();
      assertWaitingState(h, { canDecline: true, heading: 'DACS Agreement status', sentence: closedSentence });
      assert.ok(!buttonsOf(h).includes(openButton), `${label}: locked hides button`);

      // Unlocking again restores the button; switching to extension hides it again.
      vm.runInContext('onEmbeddedProvider({isDacsEmbeddedWallet:true,isLocked:()=>false,request:async()=>({success:true})});', h.context);
      await flush();
      assert.ok(buttonsOf(h).includes(openButton), `${label}: unlocked again shows button`);
      await vm.runInContext('useExtensionWallet()', h.context);
      await flush();
      assertWaitingState(h, { canDecline: true, heading: 'DACS Agreement status', sentence: closedSentence });
      assert.ok(!buttonsOf(h).includes(openButton), `${label}: switch to extension hides button`);

      // Embedded wallet chosen and open while startIntent is null still hides the button.
      vm.runInContext("startIntent=null;walletSource='embedded';provider={isDacsEmbeddedWallet:true,isLocked:()=>false};onEmbeddedProvider(provider);", h.context);
      await flush();
      assertWaitingState(h, { canDecline: true, heading: 'DACS Agreement status', sentence: closedSentence });
      assert.ok(!buttonsOf(h).includes(openButton), `${label}: null startIntent hides button`);

      // Embedded wallet chosen and open while covers() returns false hides the button.
      vm.runInContext('startIntent={covers:()=>false,run:async()=>{throw new Error("TEST must not run");}};onEmbeddedProvider(provider);', h.context);
      await flush();
      assert.equal(headingOf(h), 'DACS Agreement status', `${label}: covers false heading`);
      assert.equal(buttonById(h, 'dacs-sign-agreement'), null, `${label}: covers false hides button`);
    } finally {
      h.destroy();
    }
  }
});

test('claimed delivery and unknown outcome keep their own views even when agreementSignatureSaved is true', async () => {
  const claimed = viewOf({ agreementSignatureSaved: true, canDecline: false, extra: { delivery: { state: 'claimed', retirement: 'issued' } } });
  const hClaimed = portalHarness(claimed, async (_path, _body, enrich) => ({ ok: true, data: enrich(claimed) }), { page: 'plain' });
  await hClaimed.start();
  await flush();
  assert.equal(headingOf(hClaimed), 'DACS Agreement status');
  assert.match(flowOf(hClaimed).text, /A wallet already fetched the Agreement request/);
  assert.ok(!flowOf(hClaimed).text.includes(WAIT_SENTENCE));

  const unknown = viewOf({ agreementSignatureSaved: true, canDecline: undefined, extra: { evidence: { outcomeUnknown: true, next: 'TEST unknown outcome', protocol: { stage: 'agreement-signing' } } } });
  const hUnknown = portalHarness(unknown, async (_path, _body, enrich) => ({ ok: true, data: enrich(unknown) }), { page: 'plain' });
  await hUnknown.start();
  await flush();
  assert.equal(headingOf(hUnknown), 'DEM testnet purchase status');
  assert.match(flowOf(hUnknown).text, /TEST unknown outcome/);
  assert.ok(!flowOf(hUnknown).text.includes(WAIT_SENTENCE));
});

test('server view reports boolean agreementSignatureSaved for every status and never exposes saved signatures', async () => {
  let operation = null;
  const planned = savedAgreement();
  const purchases = {
    portalOperation(id, token) {
      if (id !== 'TEST' || token !== 'TEST-token') throw new OperationError('not_found', 'invalid purchase token');
      return operation;
    },
    portalEvidence: (op) => ({ protocol: protocolView(op) }),
    status: () => ({ operation, history: [] }),
    verifyDeal: async () => ({ operation }),
  };

  const statuses = [
    'agreement_pending',
    'awaiting_approval',
    'approved',
    'payment_handoff',
    'broadcast_reported',
    'settled_verified',
    'cancelled',
    'expired',
    'agreement_rejected',
    'terms_changed',
    'superseded',
    'payment_failed',
    'payment_mismatch',
    'payment_uncertain',
  ];

  for (const portalAutoAdvance of ['off', 'on']) {
    const app = express();
    const router = createPortalRouter({
      config: { portalAutoAdvance },
      db: { prepare: () => ({ get() {}, run() {} }) },
      purchases,
      logger: { error() {}, info() {}, debug() {} },
      timeline: { record() {} },
    });
    app.use(router);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const post = (path) => new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${server.address().port}/portal/api/purchase/TEST/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        agent: false,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, raw, body: JSON.parse(raw) });
        });
      });
      req.on('error', reject);
      req.end(JSON.stringify({ token: 'TEST-token' }));
    });
    try {
      for (const status of statuses) {
        for (const hasSignature of [false, true]) {
          operation = {
            id: 'TEST',
            accountId: 'TEST-account',
            status,
            terms: {
              buyer: { wallet: '0x' + '1'.repeat(64) },
              seller: { claim: 'TEST-seller', payee: '0x' + '7'.repeat(64) },
              protocol: { jobId: planned.draft.jobId, profile: 'TEST' },
            },
            state: {
              protocol: {
                stage: status === 'agreement_pending' ? 'agreement-signing' : 'agreement-anchored', revision: 1,
                ...(hasSignature ? { planned, signatures: { agreement: 'TEST-secret-agreement-sig', anchor: 'TEST-secret-anchor-sig' } } : {}),
              },
            },
          };
          const paths = portalAutoAdvance === 'on' ? ['view', 'auto/recheck'] : ['view'];
          for (const path of paths) {
            const { status: code, raw, body } = await post(path);
            assert.equal(code, 200, `${portalAutoAdvance} ${status} ${hasSignature} ${path}`);
            assert.strictEqual(body.agreementSignatureSaved, hasSignature, `${portalAutoAdvance} ${status} ${hasSignature} ${path}`);
            assert.strictEqual(body.agreementWaitingForSeller, status === 'agreement_pending' && hasSignature, `${portalAutoAdvance} ${status} ${hasSignature} ${path}`);
            assert.doesNotMatch(raw, /TEST-secret-agreement-sig|TEST-secret-anchor-sig/, `${portalAutoAdvance} ${status} ${path}`);
          }
        }
      }

      // Saved seller answer or anchor intent clears agreementWaitingForSeller while keeping agreementSignatureSaved true.
      for (const [label, extraProtocol] of [
        ['proposalResult', { proposalResult: { acceptedRequestHash: 'TEST-hash' } }],
        ['walletAnchor', { walletAnchor: { logicalAddress: 'TEST-addr' } }],
        ['walletAnchorClaimed', { walletAnchorClaimed: true }],
      ]) {
        operation = {
          id: 'TEST',
          accountId: 'TEST-account',
          status: 'agreement_pending',
          terms: {
            buyer: { wallet: '0x' + '1'.repeat(64) },
            seller: { claim: 'TEST-seller', payee: '0x' + '7'.repeat(64) },
            protocol: { jobId: planned.draft.jobId, profile: 'TEST' },
          },
          state: {
            protocol: {
              stage: 'agreement-signing', revision: 1,
              planned, signatures: { agreement: 'TEST-secret-agreement-sig' },
              ...extraProtocol,
            },
          },
        };
        const { status: code, raw, body } = await post('view');
        assert.equal(code, 200, label);
        assert.strictEqual(body.agreementSignatureSaved, true, label);
        assert.strictEqual(body.agreementWaitingForSeller, false, label);
        assert.doesNotMatch(raw, /TEST-secret-agreement-sig/, label);
      }

      for (const saved of [{ planned, signatures: {} }, { planned, signatures: { agreement: '' } },
        { planned, signatures: { agreement: 1 } }, { signatures: { agreement: 'TEST-secret-agreement-sig' } }]) {
        operation.state.protocol = { stage: 'agreement-signing', ...saved };
        const { body, raw } = await post('view');
        assert.equal(body.agreementSignatureSaved, false);
        assert.equal(body.agreementWaitingForSeller, false);
        assert.equal(body.evidence.outcomeUnknown, true);
        assert.doesNotMatch(raw, /TEST-secret-agreement-sig|Sign the Agreement/i);
        for (const page of ['plain', 'auto-advance']) {
          const h = portalHarness(body, async () => assert.fail('unexpected purchase step'), { page });
          try {
            await h.start();
            assert.match(flowOf(h).text, /Agreement signature status is unknown/);
            assert.doesNotMatch(flowOf(h).text, /signature is saved|seller has not answered/i);
            assert.equal(buttonById(h, 'dacs-sign-agreement'), null);
            assert.equal(buttonById(h, 'dacs-decline'), null);
            assert.deepEqual(h.wallet, []);
          } finally { h.destroy(); }
        }
      }

      // notSaved projection does not flip agreementSignatureSaved from true to false.
      operation = {
        id: 'TEST',
        accountId: 'TEST-account',
        status: 'agreement_pending',
        terms: {
          buyer: { wallet: '0x' + '1'.repeat(64) },
          seller: { claim: 'TEST-seller', payee: '0x' + '7'.repeat(64) },
          protocol: { jobId: planned.draft.jobId, profile: 'TEST' },
        },
        state: {
          protocol: {
            stage: 'agreement-signing', revision: 1,
            notSaved: NOT_SAVED,
            planned, signatures: { agreement: 'TEST-secret-agreement-sig' },
          },
        },
      };
      const { status: code, raw, body } = await post('view');
      assert.equal(code, 200);
      assert.strictEqual(body.agreementSignatureSaved, true);
      assert.doesNotMatch(raw, /TEST-secret-agreement-sig/);
    } finally {
      await router.drainPurchasePolls();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    }
  }
});

test('reload offers one action for the proved revision and only readback after a lost signature', async t => {
  const planned = savedAgreement(), revision = 8;
  const protocol = { stage: 'agreement-signing', revision, planned };
  const terms = { buyer: { wallet: '0x' + '1'.repeat(64) }, seller: { claim: 'TEST-seller', payee: '0x' + '7'.repeat(64) },
    listing: { contentHash: 'TEST-hash' }, protocol: { jobId: planned.draft.jobId, profile: 'TEST' } };
  const route = await purchasePageRoute(t, { id: 'TEST', terms, termsHash: 'TEST-terms', status: 'agreement_pending', protocol });
  route.purchases.portalEvidence = op => ({ protocol: protocolView(op) });
  const post = async (path, body = {}) => {
    const r = await route.fetch('/portal/api/purchase/TEST/' + path, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: route.token, ...body }) });
    return { status: r.status, body: await r.json() };
  };
  const reload = async (expected, sign) => {
    const { status, body } = await post('view');
    assert.equal(status, 200);
    const h = portalHarness(body, async () => assert.fail('unexpected purchase step'), { page: 'plain' });
    try {
      await h.start();
      assert.equal(buttonsOf(h).filter(b => b === SIGN_BUTTON).length, Number(sign));
      assert.match(flowOf(h).text, expected);
      assert.ok(buttonsOf(h).includes(RECHECK_BUTTON));
      assert.deepEqual(h.wallet, []);
    } finally { h.destroy(); }
  };
  await reload(/Review and sign/, true);
  let request = requestFor(planned), submissions = 0;
  route.purchases.agreementPlan = async () => ({ operation: route.purchases.portalOperation('TEST', route.token), request });
  route.purchases.agreementSubmit = async () => { submissions++; return { operation: route.purchases.portalOperation('TEST', route.token) }; };
  const proposal = await post('agreement/plan');
  assert.equal(proposal.status, 200);
  assert.equal(proposal.body.agreementSigningRevision, revision);
  assert.equal(proposal.body.signRequest.agreementHash, planned.plan.agreementHash);
  request = { ...request, agreementHash: ' ' };
  assert.equal((await post('agreement/plan')).status, 409);
  request = requestFor(planned);
  const { agreementHash, agreementMessage, anchorMessage } = requestFor(planned);
  const agreement = { id: 'TEST', termsHash: 'TEST-terms', wallet: terms.buyer.wallet, contentHash: terms.listing.contentHash,
    agreementHash, agreementMessage, anchorMessage, revision };
  const check = () => post('wallet-check', { agreement });
  assert.equal((await check()).status, 200);
  const update = patch => route.operations.transition('TEST', 'agreement_pending', 'agreement_pending', { state: { protocol: { ...protocol, ...patch } } });
  update({ revision: revision + 1 });
  assert.equal((await check()).status, 409);
  assert.equal((await post('agreement/sign', { revision, agreementSignature: 'TEST-signed' })).status, 409);
  update({ signatures: { agreement: 'TEST-saved' }, walletAnchorClaimed: true });
  await reload(/signature is saved/i, false);
  const repeat = await post('agreement/sign', { revision, agreementSignature: 'TEST-repeat' });
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.agreementSignatureSaved, true);
  assert.equal(repeat.body.signRequest, undefined);
  assert.equal(submissions, 0);
  for (const patch of [{ walletAnchorClaimed: true }, { walletAnchorClaimed: 'bad' }, { planned: undefined },
    { signatures: { agreement: 'TEST-saved' }, planned: { ...planned, agreementMessage: undefined } }]) {
    update(patch);
    await reload(/on hold.*check the saved purchase/i, false);
    assert.equal((await check()).status, 409);
    assert.equal((await post('agreement/plan')).body.signRequest, undefined);
    assert.equal((await post('agreement/sign', { revision, agreementSignature: 'TEST-signed' })).status, 409);
  }
  assert.equal(submissions, 0);
  update({});
  route.operations.appendEvent('TEST', 'protocol_wallet_anchor_claimed', {});
  await reload(/on hold.*check the saved purchase/i, false);
  assert.equal((await check()).status, 409);
});

test('a page missing positive signing evidence never opens the wallet', async () => {
  for (const extra of [{ agreementSigningRevision: undefined }, { agreementSigningRevision: 6 }]) {
    const h = portalHarness(viewOf({ extra }), async () => assert.fail('unexpected step'), { page: 'plain' });
    try {
      await h.start();
      assert.equal(buttonById(h, 'dacs-sign-agreement'), null);
      assert.ok(buttonsOf(h).includes(RECHECK_BUTTON));
      assert.deepEqual(h.wallet, []);
    } finally { h.destroy(); }
  }
});
