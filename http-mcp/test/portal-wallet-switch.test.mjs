// Wallet identity and network checks right before a purchase payment or signature request,
// and in-memory recovery of an unasked handed-over payment on both the default and automatic pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import vm from 'node:vm';
import express from 'express';
import { autoAdvancePortalSource } from '../src/portal/auto-advance-assets.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { approvalMessage } from './helpers/approved-record.mjs';
import { unsignedAgreement } from './helpers/unsigned-agreement.mjs';
import { portalHarness, tabLocks, tabStorage } from './helpers/portal-auto-harness.mjs';

const BUYER = `0x${'1'.repeat(64)}`;
const OTHER_ADDR = `0x${'2'.repeat(64)}`;
const HASH = 'a'.repeat(64);
const PINNED = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'TEST', chainIdentity: 'b'.repeat(64), methods: ['sendTransaction'] };
const DOMAIN = { mode: 'public-chain-read', network: PINNED.network, chainIdentity: PINNED.chainIdentity };
const NATIVE = { evidence: { protocol: { stage: 'agreement-anchored', nativePayment: {} } } };
const LANE = '["pay","TEST",7]';
const SEND_LABEL = 'Send payment from wallet';
const APPROVE_LABEL = 'Approve exact terms';
const RECHECK_LABEL = 'Re-check DACS steps';
const KEPT_PAUSE = 'This payment stays on this page while the purchase is paused.';
const PAUSED = 'Checking this payment was paused while writes were stopped.';
const CHANGED = 'The wallet was changed before it was asked, so no wallet was asked.';
const NEXT_SIGNATURE = 'The wallet was changed, so it was not asked for the next signature.';
const emptyHistory = (lane = LANE) => ({ success: true, data: { lane, hash: null, records: [] } });
const refusal = (code, message = `TEST ${code}`, data = null) => ({ success: false, data, error: { code, message } });

/** Wraps a lock manager so the next acquisition of the payment lock pauses until released. */
function gatedLocks(shared) {
  const base = tabLocks(shared);
  let pause = null;
  return {
    arm() {
      const waiting = Promise.withResolvers(), release = Promise.withResolvers();
      pause = { waiting, release };
      return { waiting: waiting.promise, release: () => release.resolve() };
    },
    async request(name, options, work) {
      if (pause && name === 'dacs:payment:TEST') {
        const current = pause;
        pause = null;
        current.waiting.resolve();
        await current.release.promise;
      }
      return base.request(name, options, work);
    },
  };
}

/** Creates an embedded-wallet provider double that records every request and relay capability it receives. */
function embeddedWallet({ profile = PINNED, answer = async (req) => ({ success: true, data: req.method === 'sign' ? 'TEST-signature' : { hash: HASH, nonce: 7 } }) } = {}) {
  const calls = [], relayAccess = [];
  let currentProfile = profile;
  return {
    calls,
    relayAccess,
    setProfile(next) { currentProfile = next; },
    provider: {
      isDacsEmbeddedWallet: true,
      writeProfile: () => currentProfile,
      setRelayAccess(capability) { relayAccess.push(capability); },
      async request(req) {
        calls.push(req);
        return answer(req);
      },
    },
  };
}

/** Creates an extension-wallet provider double that records every request it receives. */
function extensionWallet() {
  const calls = [];
  return {
    calls,
    provider: {
      async request(req) {
        calls.push(req);
        return { success: true, data: { hash: HASH, nonce: 7 } };
      },
    },
  };
}

function setWallet(h, { provider, source = 'embedded', address = BUYER }) {
  h.context.__nextProvider = provider;
  vm.runInContext(`provider = __nextProvider; walletSource = ${JSON.stringify(source)}; address = ${JSON.stringify(address)};`, h.context);
}

/** Opens a native-payment purchase page backed by a single-handoff server double. */
function openNative({ auto = false, initial = 'approved', shared = tabStorage(), storage = tabStorage(), locks = gatedLocks(shared),
  wallet = embeddedWallet(), capability = 'TEST-relay-cap', onReport, serverState, during = () => {}, onView = () => {}, onCheck = () => undefined, changePayment = (payment) => payment, changeTerms = (terms) => terms } = {}) {
  const state = serverState ?? { handed: false, status: initial, reportedTxHash: null };
  // The harness answers /view from this object, so it follows the server state.
  const h = portalHarness({ get status() { onView(); return state.status; }, get evidence() { return { ...NATIVE.evidence, ...state.evidence }; },
    get writesSuspended() { return Boolean(state.pause); }, get sellerSuspension() { return state.pause ?? null; } }, async (path, body, enrich) => {
    await during(path);
    if (path.endsWith('/challenge')) return { ok: true, data: { challengeId: 'TEST-challenge', expiresAt: new Date(Date.now() + 60_000).toISOString() } };
    if (path.endsWith('/approve')) {
      state.handed = true;
      state.status = 'payment_handoff';
      return { ok: true, data: { ...enrich({ status: 'payment_handoff', ...NATIVE }), payload: changePayment(enrich.payment({ nonce: 7 })), relayAccess: { capability } } };
    }
    if (path.endsWith('/handoff')) {
      if (state.handed) return { ok: false, status: 409, data: { error: 'native_payment_already_issued', message: 'The native payment was delivered once.' } };
      state.handed = true;
      state.status = 'payment_handoff';
      const view = enrich({ status: 'payment_handoff', ...NATIVE });
      return { ok: true, data: { ...view, terms: changeTerms(view.terms), payload: changePayment(enrich.payment({ nonce: 7 })), relayAccess: { capability } } };
    }
    if (path.endsWith('/report')) {
      if (body.txHash) { state.reportedTxHash = body.txHash; state.status = 'settled_verified'; }
      if (onReport) return onReport(body, enrich, state);
      return { ok: true, data: enrich({ status: state.status, ...NATIVE, ...(state.reportedTxHash ? { evidence: { ...NATIVE.evidence, reportedTxHash: state.reportedTxHash } } : {}) }) };
    }
    if (path.endsWith('/auto/recheck') || path.endsWith('/protocol/recheck')) {
      return onCheck() ?? { ok: true, data: enrich({ status: state.status, ...NATIVE, poll: { pending: false, afterMs: 1000 } }) };
    }
    return { ok: true, data: enrich({ status: state.status, ...NATIVE }) };
  }, { auto, domain: DOMAIN, profile: PINNED, shared, storage, locks });
  setWallet(h, { provider: wallet.provider, source: 'embedded', address: BUYER });
  const flow = h.document.getElementById('flow');
  return {
    ...h,
    state,
    locks,
    walletDouble: wallet,
    text: () => flow.text,
    log: () => h.document.getElementById('log').text,
    buttons: () => flow.querySelectorAll('button').map((b) => b.text),
    click: (label) => flow.querySelectorAll('button').find((b) => b.text === label).fire('click'),
    reports: () => h.requests.filter((r) => r.path.endsWith('/report')).map((r) => ({ ...r.body })),
    handoffs: () => h.requests.filter((r) => r.path.endsWith('/handoff')).length,
  };
}

function assertStorageClean(h, capability) {
  assert.deepEqual(h.shared.notes(), []);
  assert.equal(h.storage.getItem('dacs:auto:TEST:payment'), null);
  for (const store of [h.shared, h.storage]) {
    for (const key of store.keys()) {
      const val = store.getItem(key);
      assert.ok(!val.includes(capability), `storage key ${key} must not contain relay access`);
      assert.ok(!val.includes('"nativeOperation"'), `storage key ${key} must not contain payment payload`);
    }
  }
}

/** The ways in which the wallet changes while the page waits. */
const CHANGES = [
  ['the wallet is locked', (h) => vm.runInContext('onEmbeddedState({ locked: true })', h.context)],
  ['the same wallet has another address', (h, { first }) => setWallet(h, { provider: first.provider, address: OTHER_ADDR })],
  ['another wallet has the same address', (h, { other }) => setWallet(h, { provider: other.provider })],
  ['another wallet has another address', (h, { other }) => setWallet(h, { provider: other.provider, address: OTHER_ADDR })],
  ['the extension is connected', (h, { ext }) => setWallet(h, { provider: ext.provider, source: 'extension' })],
];

/** Changes the wallet while a payment waits for the lock, so the page keeps that payment. */
async function refuseOnce(h, change, wallets) {
  const gate = h.locks.arm(), pending = h.click(SEND_LABEL);
  await gate.waiting;
  change(h, wallets);
  gate.release();
  await pending;
}

for (const auto of [false, true]) {
  const entry = auto ? 'automatic' : 'default';

  for (const [step, initial, label] of [['/handoff', 'approved', SEND_LABEL], ['/approve', 'awaiting_approval', APPROVE_LABEL]]) {
    test(`${entry} page: a wallet changed while ${step} runs asks no wallet and keeps the payment for one later send`, async () => {
      for (const [name, change] of CHANGES) {
        const first = embeddedWallet(), other = embeddedWallet(), ext = extensionWallet(), right = embeddedWallet();
        const h = openNative({ auto, initial, wallet: first, capability: 'CAP-answer', during: (path) => { if (path.endsWith(step)) change(h, { first, other, ext }); } });
        await h.start();
        await h.click(label);

        assert.deepEqual(first.calls.map((c) => c.method), step === '/approve' ? ['sign'] : [], name);
        assert.deepEqual([...other.calls, ...ext.calls], [], name);
        assert.deepEqual([...first.relayAccess, ...other.relayAccess], [], name);
        assert.deepEqual(h.reports(), [], name);
        assertStorageClean(h, 'CAP-answer');
        assert.ok(h.text().includes(CHANGED) && h.text().includes(BUYER), `${name}: ${h.text()}`);
        assert.ok(h.log().includes(CHANGED), `${name}: ${h.log()}`);
        assert.doesNotMatch(h.text(), /cannot tell whether a wallet sent it/, name);
        assert.ok(h.buttons().includes(SEND_LABEL), `${name}: ${JSON.stringify(h.buttons())}`);

        setWallet(h, { provider: right.provider });
        await h.click(SEND_LABEL);
        assert.deepEqual(right.relayAccess, ['CAP-answer'], name);
        assert.deepEqual(right.calls.map((c) => c.method), ['sendTransaction'], name);
        assert.deepEqual([...other.calls, ...ext.calls], [], name);
        assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }], name);
        assert.equal(h.requests.filter((r) => /\/(?:handoff|approve)$/.test(r.path)).length, 1, name);
        if (auto) h.destroy();
      }
    });
  }

  test(`${entry} page: a payment that differs from the approval is not kept when the wallet changes during /handoff`, async () => {
    const other = embeddedWallet(), right = embeddedWallet();
    const h = openNative({ auto, during: (path) => { if (path.endsWith('/handoff')) setWallet(h, { provider: other.provider }); },
      changePayment: (payment) => ({ ...payment, content: { ...payment.content, amount: '2000000000' } }) });
    await h.start();
    await h.click(SEND_LABEL);
    setWallet(h, { provider: right.provider });
    assert.match(h.log(), /The payment does not match the purchase you approved \(amount\)/);
    assert.ok(!h.buttons().includes(SEND_LABEL), JSON.stringify(h.buttons()));
    assert.ok(!h.text().includes(CHANGED), h.text());
    assert.deepEqual([...other.calls, ...right.calls, ...h.reports()], []);
    if (auto) h.destroy();
  });

  test(`${entry} page: a payment handed out with other terms than the approved ones is not kept when the wallet changes during /handoff`, async () => {
    for (const [name, changeTerms] of [['another network', (terms) => ({ ...terms, network: 'TEST-other' })],
      ['another chain', (terms) => ({ ...terms, domain: { ...terms.domain, chainIdentity: 'c'.repeat(64) } })]]) {
      const other = embeddedWallet(), right = embeddedWallet();
      const h = openNative({ auto, changeTerms, during: (path) => { if (path.endsWith('/handoff')) setWallet(h, { provider: other.provider }); } });
      await h.start();
      await h.click(SEND_LABEL);
      setWallet(h, { provider: right.provider });
      assert.match(h.log(), /The payment does not match the purchase you approved \(network\)/, name);
      assert.ok(!h.buttons().includes(SEND_LABEL), `${name}: ${JSON.stringify(h.buttons())}`);
      assert.ok(!h.text().includes(CHANGED), `${name}: ${h.text()}`);
      assert.deepEqual([...other.calls, ...right.calls, ...h.reports()], [], name);
      if (auto) h.destroy();
    }
  });

  test(`${entry} page: a repeated payment shows the saved pause beside a kept payment, during the wallet request and after a pending report`, async () => {
    for (const changedAgain of [false, true]) {
      const ext = extensionWallet(), second = embeddedWallet();
      let shown = null;
      const right = embeddedWallet({ answer: async () => { shown = h.text(); return { success: true, data: { hash: HASH, nonce: 7 } }; } });
      const h = openNative({ auto, onReport: () => ({ ok: false, status: 503, data: { message: 'TEST report failed' } }) });
      await h.start();
      await refuseOnce(h, CHANGES.at(-1)[1], { ext });
      assert.ok(h.text().includes(CHANGED) && !h.text().includes(PAUSED), h.text());
      h.state.pause = { id: 'TEST-pause' };

      if (changedAgain) {
        setWallet(h, { provider: second.provider });
        await refuseOnce(h, CHANGES.at(-1)[1], { ext });
        assert.ok(h.text().includes(CHANGED) && h.text().includes(KEPT_PAUSE) && !h.text().includes(PAUSED), h.text());
        assert.deepEqual(h.buttons(), [SEND_LABEL, RECHECK_LABEL]);
        assert.deepEqual([...second.calls, ...ext.calls, ...h.reports()], []);
      }

      setWallet(h, { provider: right.provider });
      await h.click(SEND_LABEL);
      assert.deepEqual(right.relayAccess, ['TEST-relay-cap']);
      assert.deepEqual(right.calls.map((c) => c.method), ['sendTransaction']);
      assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }]);
      for (const text of [shown, h.text()]) assert.ok(text.includes(PAUSED) && !text.includes(KEPT_PAUSE) && !text.includes(CHANGED), text);
      assert.deepEqual(h.buttons(), [RECHECK_LABEL]);

      // The click resumes the pause that the page read.
      await h.click(RECHECK_LABEL);
      assert.deepEqual(h.requests.filter((r) => r.path.endsWith('/protocol/recheck')).map((r) => ({ ...r.body })), [{ token: 'TEST', resume: true, resumeSuspensionId: 'TEST-pause' }]);
      assert.equal(right.calls.length, 1);
      assert.equal(h.handoffs(), 1);
      if (auto) h.destroy();
    }
  });

  test(`${entry} page: a settled purchase drops the kept payment, also when a later answer shows an earlier state`, async () => {
    const ext = extensionWallet(), right = embeddedWallet();
    const h = openNative({ auto });
    await h.start();
    await refuseOnce(h, CHANGES.at(-1)[1], { ext });
    setWallet(h, { provider: right.provider });
    h.state.status = 'settled_verified';
    await h.click(SEND_LABEL);
    assert.ok(h.text().includes('settled_verified') && h.text().includes('TEST-hash'), h.text());

    h.state.status = 'payment_handoff';
    await h.click(RECHECK_LABEL);
    assert.ok(h.text().includes('payment_handoff'), h.text());
    assert.ok(!h.buttons().includes(SEND_LABEL), JSON.stringify(h.buttons()));
    assert.ok(!h.text().includes(CHANGED), h.text());
    assert.deepEqual([...right.calls, ...right.relayAccess, ...ext.calls, ...h.reports()], []);
    if (auto) h.destroy();
  });

  test(`${entry} page: a kept payment offers its own button, one Re-check button beside it while a pause is saved, and Re-check alone once it is dropped`, async () => {
    const second = embeddedWallet(), ext = extensionWallet(), right = embeddedWallet();
    const h = openNative({ auto });
    await h.start();
    await refuseOnce(h, CHANGES.at(-1)[1], { ext });
    assert.deepEqual([h.buttons(), h.text().includes(PAUSED)], [[SEND_LABEL], false]);

    h.state.pause = { id: 'TEST-pause' };
    setWallet(h, { provider: second.provider });
    await refuseOnce(h, CHANGES.at(-1)[1], { ext });
    assert.deepEqual([h.buttons(), h.text().includes(KEPT_PAUSE), h.text().includes(PAUSED)], [[SEND_LABEL, RECHECK_LABEL], true, false]);

    // The purchase the click reads has another status, so the kept payment is dropped and its outcome is unknown.
    Object.assign(h.state, { pause: null, status: 'payment_uncertain' });
    setWallet(h, { provider: right.provider });
    await h.click(SEND_LABEL);
    assert.deepEqual([h.buttons(), h.text().includes(PAUSED), h.text().includes(CHANGED), h.text().includes(KEPT_PAUSE)], [[RECHECK_LABEL], false, false, false]);
    assert.deepEqual([...second.calls, ...right.calls, ...ext.calls, ...h.reports()], []);
    if (auto) h.destroy();
  });

  test(`${entry} page: while a kept payment is asked for and after its /report fails, the page does not say that no wallet was asked`, async () => {
    const first = embeddedWallet(), ext = extensionWallet();
    let shown = null;
    const right = embeddedWallet({ answer: async () => { shown = h.text(); return { success: true, data: { hash: HASH, nonce: 7 } }; } });
    const h = openNative({ auto, wallet: first, onReport: () => ({ ok: false, status: 503, data: { message: 'TEST report failed' } }) });
    await h.start();
    await refuseOnce(h, CHANGES.at(-1)[1], { ext });
    assert.ok(h.text().includes(CHANGED), h.text());

    setWallet(h, { provider: right.provider });
    await h.click(SEND_LABEL);
    assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }]);
    for (const text of [shown, h.text()]) assert.doesNotMatch(text, /no wallet was asked/i);
    assert.ok(!h.buttons().includes(SEND_LABEL), JSON.stringify(h.buttons()));
    assert.deepEqual(right.calls.map((c) => c.method), ['sendTransaction']);
    assert.deepEqual([...first.calls, ...ext.calls], []);
    if (auto) h.destroy();
  });

  test(`${entry} page: a second wallet change during the retry keeps the payment again, and it is sent once`, async () => {
    const first = embeddedWallet(), second = embeddedWallet(), ext = extensionWallet(), right = embeddedWallet();
    const h = openNative({ auto, wallet: first });
    await h.start();
    await refuseOnce(h, CHANGES.at(-1)[1], { ext });
    setWallet(h, { provider: second.provider });
    await refuseOnce(h, CHANGES.at(-1)[1], { ext });
    assert.ok(h.text().includes(CHANGED), h.text());
    assert.ok(h.buttons().includes(SEND_LABEL), JSON.stringify(h.buttons()));
    assert.deepEqual([...first.calls, ...second.calls, ...ext.calls, ...h.reports()], []);
    assertStorageClean(h, 'TEST-relay-cap');

    setWallet(h, { provider: right.provider });
    await h.click(SEND_LABEL);
    assert.deepEqual(right.calls.map((c) => c.method), ['sendTransaction']);
    assert.equal(h.handoffs(), 1);
    assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }]);
    if (auto) h.destroy();
  });

  test(`${entry} page: a click with a missing or wrong wallet repeats why the payment waits`, async () => {
    const first = embeddedWallet(), other = embeddedWallet(), ext = extensionWallet(), right = embeddedWallet();
    const h = openNative({ auto, wallet: first });
    await h.start();
    await refuseOnce(h, CHANGES[0][1], {});
    const unconnected = ['the embedded wallet is unlocked but not connected', () => { h.context.__nextProvider = other.provider; vm.runInContext("walletSource = 'embedded'; onEmbeddedProvider(__nextProvider)", h.context); }];
    for (const [name, change] of [...CHANGES.filter(([way]) => way !== 'another wallet has the same address'), unconnected]) {
      change(h, { first, other, ext });
      const before = h.log().length;
      await h.click(SEND_LABEL);
      const said = h.log().slice(before);
      assert.ok(said.includes(CHANGED) && said.includes(BUYER), `${name}: ${said}`);
      assert.doesNotMatch(said, /may already have been sent|no wallet on this page can pay|connect your wallet first/, name);
      assert.ok(h.buttons().includes(SEND_LABEL), name);
    }
    assert.deepEqual([...first.calls, ...other.calls, ...ext.calls, ...h.reports()], []);

    // Without the approval record the right wallet does not help, and the page says so.
    h.shared.removeItem('dacs:approved:TEST');
    setWallet(h, { provider: right.provider });
    const before = h.log().length;
    await h.click(SEND_LABEL);
    const said = h.log().slice(before);
    assert.match(said, /This browser has no record of the terms you approved/);
    assert.ok(!said.includes(CHANGED), said);
    assert.deepEqual(right.calls, []);
    if (auto) h.destroy();
  });

  test(`${entry} page: a click on a kept payment reads the purchase first and asks no wallet once the payment is no longer waiting`, async () => {
    // Every status except the two in which the server still waits for this payment, and those two with a recorded result.
    for (const [status, evidence] of [['agreement_pending'], ['awaiting_approval'], ['broadcast_reported'], ['payment_uncertain'], ['settled_verified'], ['payment_failed'],
      ['payment_mismatch'], ['expired'], ['terms_changed'], ['cancelled'], ['superseded'], ['agreement_rejected'],
      ['approved', { outcomeUnknown: true, next: 'TEST outcome unknown' }], ['payment_handoff', { reportedTxHash: HASH }], ['payment_handoff', { outcomeUnknown: true, next: 'TEST outcome unknown' }]]) {
      const ext = extensionWallet(), right = embeddedWallet();
      const h = openNative({ auto });
      await h.start();
      await refuseOnce(h, CHANGES.at(-1)[1], { ext });
      setWallet(h, { provider: right.provider });
      Object.assign(h.state, { status, evidence });
      const views = () => h.requests.filter((r) => r.path.endsWith('/view')).length, before = views(), logged = h.log().length;
      await h.click(SEND_LABEL);
      assert.equal(views(), before + 1, status);
      // The page shows the state it read; a refusal would send the buyer to look for a payment that nobody asked for.
      assert.equal(h.log().slice(logged), '', status);
      assert.deepEqual([...right.calls, ...right.relayAccess, ...h.reports()], [], status);
      assert.ok(!h.buttons().includes(SEND_LABEL), `${status}: ${JSON.stringify(h.buttons())}`);
      assert.ok(!h.text().includes(CHANGED), `${status}: ${h.text()}`);
      if (auto) h.destroy();
    }
  });

  test(`${entry} page: a wallet changed while a click on a kept payment reads the purchase keeps the payment`, async () => {
    const ext = extensionWallet(), other = embeddedWallet(), right = embeddedWallet();
    let reading = () => {};
    const h = openNative({ auto, onView: () => reading() });
    await h.start();
    await refuseOnce(h, CHANGES.at(-1)[1], { ext });
    setWallet(h, { provider: right.provider });
    reading = () => setWallet(h, { provider: other.provider, address: OTHER_ADDR });
    await h.click(SEND_LABEL);
    reading = () => {};
    assert.deepEqual([...right.calls, ...other.calls, ...other.relayAccess, ...h.reports()], []);
    assert.ok(h.text().includes(CHANGED), h.text());
    assert.ok(h.buttons().includes(SEND_LABEL), JSON.stringify(h.buttons()));
    if (auto) h.destroy();
  });

  test(`${entry} page: every request of the Agreement broker goes only to the wallet that was checked`, async () => {
    const profile = { profile: 'simulated-loopback', network: 'TEST', evidenceMode: 'simulated-fixture', methods: ['sendTransaction'] };
    const plan = { ...unsignedAgreement(), signRequest: { agreementHash: 'TEST-ag', summary: { amount: '1', amountOs: '1', payee: 'p', deadline: 'd' }, agreementMessage: 'TEST-agreement' } };
    const signIn = async ({ sign }) => { await sign('TEST-session'); };
    const agreement = { button: 'Sign the DACS Agreement', signs: true }, create = { button: 'Approve Agreement CREATE', signs: false };
    const cases = [
      { ...agreement, name: 'before the sign-in', onSign: 1, sessions: 0, asked: ['sign'], text: NEXT_SIGNATURE },
      { ...agreement, name: 'inside the sign-in', switchInSignIn: true, sessions: 1, asked: ['sign'], text: NEXT_SIGNATURE },
      { ...agreement, name: 'before the CREATE', switchInCreate: true, sessions: 1, asked: ['sign', 'sign'], text: NEXT_SIGNATURE },
      ...(auto ? [
        { ...create, name: 'inside the sign-in of a separate CREATE', switchInSignIn: true, sessions: 1, asked: [], text: CHANGED },
        { ...create, name: 'before a separate CREATE', switchInCreate: true, sessions: 1, asked: ['sign'], text: NEXT_SIGNATURE },
      ] : []),
    ];
    for (const c of cases) {
      const view = { id: 'TEST', status: 'agreement_pending', autoAdvance: { requiresSignature: c.signs }, ...(c.signs
        ? unsignedAgreement('agreement-signing', { limits: { payment: 'held' } })
        : { agreementSignatureSaved: true, agreementWaitingForSeller: false, delivery: { state: 'issued' }, evidence: { protocol: { stage: 'agreement-signing', limits: { payment: 'held' } } } }) };
      const switched = embeddedWallet({ profile });
      const change = () => setWallet(h, { provider: switched.provider });
      const first = embeddedWallet({ profile, answer: async () => { if (first.calls.length === c.onSign) change(); return { success: true, data: 'TEST-signature' }; } });
      const h = portalHarness(view, async (path, _body, enrich) => ({ ok: true, data: path.endsWith('/agreement/plan') ? plan : enrich(view) }),
        { auto, domain: { mode: 'simulated-fixture', network: 'TEST' }, profile });
      setWallet(h, { provider: first.provider });
      let sessions = 0;
      h.context.broker = {
        async authenticate(options) { sessions += 1; if (c.switchInSignIn) change(); await signIn(options); },
        async approveOne(wallet) { if (c.switchInCreate) change(); await wallet.request({ method: 'TEST-create' }); },
      };
      vm.runInContext('offlineAgreementBroker = broker', h.context);
      await h.start();
      await h.document.getElementById('flow').querySelectorAll('button').find((b) => b.text === c.button).fire('click');

      const log = h.document.getElementById('log').text;
      assert.deepEqual(switched.calls, [], c.name);
      assert.deepEqual(first.calls.map((call) => call.method), c.asked, c.name);
      assert.equal(sessions, c.sessions, c.name);
      assert.ok(log.includes(c.text), `${c.name}: ${log}`);
      assert.equal(h.storage.getItem('dacs:auto:TEST:create'), null, c.name);
      h.destroy();
    }
  });

  test(`${entry} page: switching to an extension while waiting for the lock asks no wallet, leaves no note or report, and recovers once on the embedded wallet`, async () => {
    const first = embeddedWallet(), ext = extensionWallet(), recovered = embeddedWallet();
    const h = openNative({ auto, wallet: first, capability: 'CAP-ext-switch' });
    await h.start();

    const gate = h.locks.arm();
    const pending = h.click(SEND_LABEL);
    await gate.waiting;
    setWallet(h, { provider: ext.provider, source: 'extension', address: BUYER });
    gate.release();
    await pending;

    assert.equal(first.calls.length, 0);
    assert.equal(ext.calls.length, 0);
    assert.deepEqual(h.reports(), []);
    assertStorageClean(h, 'CAP-ext-switch');
    assert.ok(h.text().includes(CHANGED), h.text());
    assert.ok(h.text().includes(BUYER), h.text());
    assert.doesNotMatch(h.text(), /stays held/);
    assert.ok(h.buttons().includes(SEND_LABEL), JSON.stringify(h.buttons()));

    // Clicking while still on the extension refuses and keeps the payment button available.
    await h.click(SEND_LABEL);
    assert.equal(ext.calls.length, 0);
    assert.deepEqual(h.reports(), []);
    assert.ok(h.buttons().includes(SEND_LABEL));

    // Switching back to a new embedded wallet instance gives it the relay access and sends once without a second handoff.
    setWallet(h, { provider: recovered.provider, source: 'embedded', address: BUYER });
    await h.click(SEND_LABEL);

    assert.equal(h.handoffs(), 1);
    assert.deepEqual(recovered.relayAccess, ['CAP-ext-switch']);
    assert.deepEqual(recovered.calls.map((c) => c.method), ['sendTransaction']);
    assert.equal(first.calls.length, 0);
    assert.equal(ext.calls.length, 0);
    assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }]);
    if (auto) h.destroy();
  });

  test(`${entry} page: switching to another embedded wallet or another address while waiting for the lock refuses before noting and recovers once`, async () => {
    for (const [label, mutate] of [
      ['another embedded wallet with the same address', (h, other) => setWallet(h, { provider: other.provider, source: 'embedded', address: BUYER })],
      ['another embedded wallet with another address', (h, other) => setWallet(h, { provider: other.provider, source: 'embedded', address: OTHER_ADDR })],
      ['same wallet object under another address', (h, _other, first) => setWallet(h, { provider: first.provider, source: 'embedded', address: OTHER_ADDR })],
      ['same wallet object whose network changes during the wait', (_h, _other, first) => first.setProfile({ ...PINNED, network: 'OTHER' })],
    ]) {
      const first = embeddedWallet(), other = embeddedWallet(), recovered = embeddedWallet();
      const h = openNative({ auto, wallet: first, capability: `CAP-${label}` });
      await h.start();

      const gate = h.locks.arm();
      const pending = h.click(SEND_LABEL);
      await gate.waiting;
      mutate(h, other, first);
      gate.release();
      await pending;

      assert.equal(first.calls.length, 0, label);
      assert.equal(other.calls.length, 0, label);
      assert.deepEqual(h.reports(), [], label);
      assertStorageClean(h, `CAP-${label}`);
      assert.ok(h.text().includes(CHANGED), `${label}: ${h.text()}`);
      assert.ok(h.text().includes(BUYER), label);
      assert.ok(h.buttons().includes(SEND_LABEL), label);

      // A wrong embedded address receives neither relay access nor a send request on retry.
      if (label.includes('another address')) {
        await h.click(SEND_LABEL);
        assert.deepEqual(other.relayAccess, [], label);
        assert.equal(other.calls.length, 0, label);
        assert.equal(first.calls.length, 0, label);
      }

      setWallet(h, { provider: recovered.provider, source: 'embedded', address: BUYER });
      await h.click(SEND_LABEL);
      assert.equal(h.handoffs(), 1, label);
      assert.deepEqual(recovered.relayAccess, [`CAP-${label}`], label);
      assert.deepEqual(recovered.calls.map((c) => c.method), ['sendTransaction'], label);
      assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }], label);
      if (auto) h.destroy();
    }
  });

  test(`${entry} page: locking the wallet during the wait asks nothing, leaves no note or report, and recovers after unlocking`, async () => {
    for (const [label, lockWallet] of [
      ['onEmbeddedState clears provider and address', (h) => vm.runInContext('onEmbeddedState({ locked: true })', h.context)],
      ['provider writeProfile becomes null while locked', (_h, first) => first.setProfile(null)],
    ]) {
      const first = embeddedWallet(), unlocked = embeddedWallet();
      const h = openNative({ auto, wallet: first, capability: `CAP-lock-${label}` });
      await h.start();

      const gate = h.locks.arm();
      const pending = h.click(SEND_LABEL);
      await gate.waiting;
      lockWallet(h, first);
      gate.release();
      await pending;

      assert.equal(first.calls.length, 0, label);
      assert.deepEqual(h.reports(), [], label);
      assertStorageClean(h, `CAP-lock-${label}`);
      assert.ok(h.text().includes(CHANGED), `${label}: ${h.text()}`);
      assert.ok(h.text().includes(BUYER), label);
      assert.ok(h.buttons().includes(SEND_LABEL), label);

      setWallet(h, { provider: unlocked.provider, source: 'embedded', address: BUYER });
      await h.click(SEND_LABEL);
      assert.equal(h.handoffs(), 1, label);
      assert.deepEqual(unlocked.relayAccess, [`CAP-lock-${label}`], label);
      assert.deepEqual(unlocked.calls.map((c) => c.method), ['sendTransaction'], label);
      assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }], label);
      if (auto) h.destroy();
    }
  });

  test(`${entry} page: switching after the request starts keeps existing behavior, asks the original wallet for history, and never restores the button`, async () => {
    const started = Promise.withResolvers(), answer = Promise.withResolvers();
    const first = embeddedWallet({
      answer: async (req) => {
        if (req.method === 'readEffectHistory') return emptyHistory();
        started.resolve();
        return answer.promise;
      },
    });
    const replacement = embeddedWallet();
    const h = openNative({
      auto,
      wallet: first,
      onReport: (_body, enrich) => ({
        ok: true,
        data: enrich({ status: 'payment_handoff', ...NATIVE, verification: { outcome: 'no_transaction_reported' } }),
      }),
    });
    await h.start();

    const pending = h.click(SEND_LABEL);
    await started.promise;
    // Switch to a new wallet while the sendTransaction request is in flight.
    setWallet(h, { provider: replacement.provider, source: 'embedded', address: BUYER });
    answer.resolve(refusal('user_rejected'));
    await pending;

    assert.deepEqual(first.calls.map((c) => c.method), ['sendTransaction', 'readEffectHistory']);
    assert.deepEqual(replacement.calls, []);
    assert.deepEqual(h.reports(), [{ token: 'TEST', walletError: 'TEST user_rejected', walletErrorCode: 'user_rejected' }]);
    assert.ok(!h.buttons().includes(SEND_LABEL), JSON.stringify(h.buttons()));
    assert.match(h.text(), /The price was not sent to the seller\. Recording the order may already have cost storage and network fees\./);
    if (auto) h.destroy();
  });

  test(`${entry} page: a second tab during the refusal gets no second payment, and a reload after the refusal offers no button`, async () => {
    const shared = tabStorage(), storage = tabStorage(), locks = gatedLocks(shared);
    const serverState = { handed: false, status: 'approved', reportedTxHash: null };
    const first = embeddedWallet(), ext = extensionWallet();
    const tab1 = openNative({ auto, shared, storage, locks, wallet: first, capability: 'CAP-tab1', serverState });
    await tab1.start();

    const gate = locks.arm();
    const pending = tab1.click(SEND_LABEL);
    await gate.waiting;
    setWallet(tab1, { provider: ext.provider, source: 'extension', address: BUYER });
    gate.release();
    await pending;

    assert.ok(tab1.buttons().includes(SEND_LABEL));
    assertStorageClean(tab1, 'CAP-tab1');

    // A second tab opened during the refusal sees the server's readback-only handoff and gets no second payment.
    const tab2Wallet = embeddedWallet();
    const tab2 = openNative({ auto, shared, storage: tabStorage(), locks, wallet: tab2Wallet, serverState });
    await tab2.start();
    assert.ok(!tab2.buttons().includes(SEND_LABEL), JSON.stringify(tab2.buttons()));
    assert.equal(tab2Wallet.calls.length, 0);
    assert.equal(tab2.handoffs(), 0);

    // Even a stale second tab that had rendered 'approved' before tab1's handoff gets no second payment from the server.
    const staleWallet = embeddedWallet();
    const stale = openNative({ auto, shared, storage: tabStorage(), locks, wallet: staleWallet, serverState: { ...serverState, status: 'approved', handed: true } });
    await stale.start();
    await stale.click(SEND_LABEL);
    assert.equal(staleWallet.calls.length, 0);
    assert.match(stale.log(), auto ? /Checking purchase state\. Nothing is signed or resent\./ : /delivered once/);

    // Reloading tab1 loses the in-memory payment and leaves no payment button.
    const reloadedWallet = embeddedWallet();
    const reloaded = openNative({ auto, shared, storage, locks, wallet: reloadedWallet, serverState });
    await reloaded.start();
    assert.ok(!reloaded.buttons().includes(SEND_LABEL), JSON.stringify(reloaded.buttons()));
    assert.equal(reloadedWallet.calls.length, 0);
    assert.equal(reloaded.handoffs(), 0);
    assert.match(reloaded.text(), auto ? /The purchase stays held meanwhile, and the payment will not be given out again/ : /The purchase stays held, and the payment will not be given out again\. Do not pay again/);

    // If another tab writes a payment note during tab1's refusal, tab1 drops the payment button at once.
    shared.setItem('dacs:payment:TEST', JSON.stringify({ nonce: 7, txHash: null }));
    await tab1.window.fire('storage', { key: 'dacs:payment:TEST', storageArea: shared });
    assert.ok(!tab1.buttons().includes(SEND_LABEL), JSON.stringify(tab1.buttons()));

    if (auto) { tab1.destroy(); tab2.destroy(); stale.destroy(); reloaded.destroy(); }
  });

  test(`${entry} page: approval-to-pay path keeps relay access after a lock-wait switch and sends once on recovery`, async () => {
    const first = embeddedWallet(), ext = extensionWallet(), recovered = embeddedWallet();
    const h = openNative({ auto, initial: 'awaiting_approval', wallet: first, capability: 'CAP-from-approve' });
    await h.start();

    const gate = h.locks.arm();
    const pending = h.click(APPROVE_LABEL);
    await gate.waiting;
    setWallet(h, { provider: ext.provider, source: 'extension', address: BUYER });
    gate.release();
    await pending;

    assert.deepEqual(first.calls.map((c) => c.method), ['sign']);
    assert.equal(ext.calls.length, 0);
    assert.deepEqual(h.reports(), []);
    assertStorageClean(h, 'CAP-from-approve');
    assert.ok(h.buttons().includes(SEND_LABEL));

    setWallet(h, { provider: recovered.provider, source: 'embedded', address: BUYER });
    await h.click(SEND_LABEL);
    assert.deepEqual(recovered.relayAccess, ['CAP-from-approve']);
    assert.deepEqual(recovered.calls.map((c) => c.method), ['sendTransaction']);
    assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }]);
    if (auto) h.destroy();
  });
}

test('purchase walletSign steps with a wait before the request refuse a switched wallet before signing', async () => {
  const agreementPending = { ...unsignedAgreement('identity'), autoAdvance: { requiresSignature: true } };
  const bundlePending = { status: 'settled_verified', autoAdvance: { requiresSignature: true }, evidence: { protocol: { stage: 'awaiting-countersignature' } } };
  const simProfile = { profile: 'simulated-loopback', network: 'TEST', evidenceMode: 'simulated-fixture', methods: ['sendTransaction'] };
  const simDomain = { mode: 'simulated-fixture', network: 'TEST' };

  const cases = [
    {
      name: 'planAgreement identity presentation after /agreement/identity wait',
      initial: agreementPending,
      button: 'Review the DACS purchase',
      onApi(path, h, switched) {
        if (path.endsWith('/agreement/identity')) {
          setWallet(h, { provider: switched.provider, source: 'embedded', address: BUYER });
          return { ok: true, data: { signRequest: { message: 'TEST-identity' } } };
        }
        return null;
      },
      expectedFirstSigns: 0,
    },
    {
      name: 'planAgreement delegation signature after presentation walletSign wait',
      initial: agreementPending,
      button: 'Review the DACS purchase',
      onApi(path) {
        if (path.endsWith('/agreement/identity')) {
          const scope = {
            version: 1, purpose: 'dacs-seller-session-delegation', purchaseId: 'TEST',
            listingId: 'TEST', listingVersion: 1, listingContentHash: 'x',
            sellerClaim: 'TEST-seller', buyerWallet: BUYER, appWallet: OTHER_ADDR,
            network: 'TEST', rail: 'demos-native:DEM', amountOs: '1000000000',
            issuedAt: new Date(Date.now() - 1000).toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          };
          return { ok: true, data: { signRequest: { message: 'TEST-identity', delegation: { message: 'TEST-delegation', scope } } } };
        }
        return null;
      },
      switchOnSignCall: 1,
      expectedFirstSigns: 1,
    },
    {
      name: 'signAgreement agreement signature after /agreement/plan wait',
      initial: { id: 'TEST', ...unsignedAgreement(), autoAdvance: { requiresSignature: true } },
      button: 'Sign the DACS Agreement',
      onApi(path, h, switched) {
        if (path.endsWith('/agreement/plan')) {
          setWallet(h, { provider: switched.provider, source: 'embedded', address: BUYER });
          return { ok: true, data: { ...unsignedAgreement(), signRequest: { agreementHash: 'TEST-ag', summary: { amount: '1', amountOs: '1', payee: 'p', deadline: 'd' }, agreementMessage: 'TEST-agreement', anchorMessage: 'TEST-anchor' } } };
        }
        return null;
      },
      expectedFirstSigns: 0,
    },
    {
      name: 'signAgreement anchor signature after agreement walletSign wait',
      initial: { id: 'TEST', ...unsignedAgreement(), autoAdvance: { requiresSignature: true } },
      button: 'Sign the DACS Agreement',
      onApi(path) {
        if (path.endsWith('/agreement/plan')) {
          return { ok: true, data: { ...unsignedAgreement(), signRequest: { agreementHash: 'TEST-ag', summary: { amount: '1', amountOs: '1', payee: 'p', deadline: 'd' }, agreementMessage: 'TEST-agreement', anchorMessage: 'TEST-anchor' } } };
        }
        return null;
      },
      switchOnSignCall: 1,
      expectedFirstSigns: 1,
    },
    {
      name: 'countersign bundle signature after /completion/request wait',
      initial: bundlePending,
      button: 'Counter-sign completed bundle',
      onApi(path, h, switched) {
        if (path.endsWith('/completion/request')) {
          setWallet(h, { provider: switched.provider, source: 'embedded', address: BUYER });
          return { ok: true, data: { signRequest: { bundleHash: 'TEST-b', bundleMessage: 'TEST-bundle', anchorMessage: 'TEST-bundle-anchor' } } };
        }
        return null;
      },
      expectedFirstSigns: 0,
    },
    {
      name: 'countersign anchor signature after bundle walletSign wait',
      initial: bundlePending,
      button: 'Counter-sign completed bundle',
      onApi(path) {
        if (path.endsWith('/completion/request')) {
          return { ok: true, data: { signRequest: { bundleHash: 'TEST-b', bundleMessage: 'TEST-bundle', anchorMessage: 'TEST-bundle-anchor' } } };
        }
        return null;
      },
      switchOnSignCall: 1,
      expectedFirstSigns: 1,
    },
  ];

  for (const c of cases) {
    let h;
    const switched = embeddedWallet({ profile: simProfile });
    const first = embeddedWallet({
      profile: simProfile,
      answer: async () => {
        if (c.switchOnSignCall && first.calls.length === c.switchOnSignCall) {
          setWallet(h, { provider: switched.provider, source: 'embedded', address: BUYER });
        }
        return { success: true, data: 'TEST-signature' };
      },
    });
    h = portalHarness(c.initial, async (path, _body, enrich) => {
      const custom = c.onApi(path, h, switched);
      if (custom) return custom;
      return { ok: true, data: enrich(c.initial) };
    }, { auto: false, domain: simDomain, profile: simProfile });
    h.context.checkSellerSessionDelegation = () => ({ seller: 'TEST-seller', listing: 'TEST v1', listingHash: 'x', jobId: 'TEST-job', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    h.context.describeSellerSessionDelegation = () => 'TEST delegation';
    setWallet(h, { provider: first.provider, source: 'embedded', address: BUYER });
    await h.start();
    await h.document.getElementById('flow').querySelectorAll('button').find((b) => b.text === c.button).fire('click');
    assert.equal(first.calls.length, c.expectedFirstSigns, c.name);
    assert.equal(switched.calls.length, 0, c.name);
    const log = h.document.getElementById('log').text;
    assert.ok(log.includes(c.expectedFirstSigns ? NEXT_SIGNATURE : CHANGED), `${c.name}: ${log}`);
    // Once a wallet signed, the page must not say that no wallet was asked.
    assert.equal(log.includes('no wallet was asked'), c.expectedFirstSigns === 0, c.name);
  }
});

/** The signature steps of the automatic page: the route whose answer comes before the request, and what the tab's journal holds. */
const SUMMARY = { amount: '1', amountOs: '1', payee: 'TEST-payee', deadline: 'TEST-deadline' };
const SIGN_AGREEMENT = 'Sign the DACS Agreement';
const JOURNALED_STEPS = [
  { name: 'the identity presentation', status: 'agreement_pending', stage: 'identity', button: 'Review the DACS purchase', route: '/agreement/identity',
    signed: [], held: [], signs: ['TEST-identity', 'TEST-agreement', 'TEST-anchor'], journal: ['agreement-plan-presentation', 'agreement-signature'] },
  { name: 'the Agreement of a saved plan', status: 'agreement_pending', stage: 'agreement-signing', button: SIGN_AGREEMENT, route: '/agreement/plan',
    signed: [], held: [], signs: ['TEST-agreement', 'TEST-anchor'], journal: ['agreement-signature'] },
  { name: 'the Agreement of a new plan', status: 'agreement_pending', stage: 'identity', button: 'Review the DACS purchase', route: '/agreement/plan',
    signed: ['TEST-identity'], held: ['agreement-plan-presentation'], signs: ['TEST-agreement', 'TEST-anchor'], journal: ['agreement-plan-presentation', 'agreement-signature'] },
  { name: 'the completed bundle', status: 'settled_verified', stage: 'awaiting-countersignature', button: 'Counter-sign completed bundle', route: '/completion/request',
    signed: [], held: [], signs: ['TEST-bundle', 'TEST-bundle-anchor'], journal: ['bundle'] },
  { name: 'the purchase approval', status: 'awaiting_approval', stage: 'agreement-anchored', button: APPROVE_LABEL, route: '/challenge',
    signed: [], held: [], signs: ['TEST-approval'], journal: ['approval'] },
];

for (const step of JOURNALED_STEPS) test(`automatic page: a wallet changed while ${step.route} is answered is not asked for ${step.name}, the step is not journaled, and after switching back one click signs once`, async () => {
  const profile = { profile: 'simulated-loopback', network: 'TEST', evidenceMode: 'simulated-fixture', methods: ['sendTransaction'] };
  for (const [name, change] of CHANGES.filter(([changed]) => changed !== step.accepts)) {
    const first = embeddedWallet({ profile }), other = embeddedWallet({ profile }), ext = extensionWallet();
    const view = { id: 'TEST', autoAdvance: { requiresSignature: true }, ...(step.status === 'agreement_pending'
      ? unsignedAgreement(step.stage) : { status: step.status, evidence: { protocol: { stage: step.stage } } }) };
    let changing = true, approval = null;
    const h = portalHarness(view, async (path, _body, enrich) => {
      if (path.endsWith('/agreement/plan')) Object.assign(view, unsignedAgreement());
      if (changing && path.endsWith(step.route)) { changing = false; change(h, { first, other, ext }); }
      if (path.endsWith('/challenge')) {
        approval = approvalMessage({ id: 'TEST', ...enrich(view), address: BUYER });
        return { ok: true, data: { challengeId: 'TEST-challenge', message: approval, expiresAt: new Date(Date.now() + 60_000).toISOString() } };
      }
      if (path.endsWith('/approve')) return { ok: true, data: enrich({ status: 'approved' }) };
      const signRequest = path.endsWith('/agreement/identity') ? { message: 'TEST-identity' }
        : path.endsWith('/agreement/plan') ? { agreementHash: 'TEST-hash', summary: SUMMARY, agreementMessage: 'TEST-agreement', anchorMessage: 'TEST-anchor' }
          : path.endsWith('/completion/request') ? { bundleHash: 'TEST-hash', bundleMessage: 'TEST-bundle', anchorMessage: 'TEST-bundle-anchor' } : null;
      if (signRequest) return { ok: true, data: { ...(path.endsWith('/agreement/plan') && enrich(view)), signRequest } };
      return { ok: true, data: enrich(path.endsWith('/agreement/sign') ? { status: 'awaiting_approval' } : path.endsWith('/completion/countersign') ? { status: 'settled_verified', evidence: { protocol: { stage: 'completed' } } } : view) };
    }, { profile });
    const messages = () => first.calls.map((call) => (approval !== null && call.params[0] === approval ? 'TEST-approval' : call.params[0])), journal = () => h.storage.keys().filter((key) => key.startsWith('dacs:auto:')).map((key) => key.replace('dacs:auto:TEST:', ''));
    const button = () => h.document.getElementById('flow').querySelectorAll('button').find((b) => b.text === step.button);
    try {
      setWallet(h, { provider: first.provider });
      await h.start();
      await button().fire('click');
      assert.equal(changing, false, name);
      assert.deepEqual([...other.calls, ...ext.calls], [], name);
      assert.deepEqual(messages(), step.signed, name);
      assert.deepEqual(journal(), step.held, name);
      const log = h.document.getElementById('log').text;
      assert.ok(step.says ? step.says.test(log) : log.includes(step.signed.length ? NEXT_SIGNATURE : CHANGED), `${name}: ${log}`);
      assert.doesNotMatch(log, /already made in this tab/, name);

      setWallet(h, { provider: first.provider });
      assert.notEqual(button().disabled, true, name);
      await button().fire('click');
      assert.deepEqual(messages(), [...step.signed, ...step.signs], name);
      assert.deepEqual(journal(), step.journal, name);
      assert.deepEqual([...other.calls, ...ext.calls], [], name);
      assert.equal(h.requests.filter((r) => /\/(?:agreement\/sign|completion\/countersign|approve)$/.test(r.path)).length, 1, name);
    } finally { h.destroy(); }
  }
});

test('the server serves the automatic page as the tests here run it', async () => {
  const router = createPortalRouter({ config: { portalAutoAdvance: 'on' }, db: { prepare: () => ({ get() {}, run() {} }) }, purchases: {}, logger: { error() {}, info() {}, debug() {} }, timeline: { record() {} } });
  const server = http.createServer(express().use(router));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const portal = readFileSync(new URL('../public/portal/portal.js', import.meta.url), 'utf8');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/portal/assets/auto-portal.js`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), autoAdvancePortalSource(portal));
  } finally {
    await router.drainPurchasePolls();
    server.closeAllConnections();
    await new Promise((resolve) => { server.close(resolve); });
  }
});

test('automatic page: a payment whose mark this tab cannot save asks no wallet and reports no wallet error', async () => {
  for (const [name, fail] of [['the storage throws', () => { throw new Error('TEST storage full'); }], ['the storage keeps nothing', () => {}]]) {
    const storage = tabStorage(), save = storage.setItem, wallet = embeddedWallet();
    storage.setItem = (key, value) => (key === 'dacs:auto:TEST:payment' ? fail() : save(key, value));
    const h = openNative({ auto: true, storage, wallet });
    await h.start();
    await h.click(SEND_LABEL);
    assert.deepEqual(wallet.calls, [], name);
    assert.deepEqual(h.reports(), [], name);
    assertStorageClean(h, 'TEST-relay-cap');
    h.destroy();
  }
});

test('automatic page: the next check of a purchase cancelled elsewhere removes the button of a kept payment', async () => {
  const wallet = embeddedWallet(), ext = extensionWallet();
  const h = openNative({ auto: true, wallet });
  await h.start();
  await refuseOnce(h, CHANGES.at(-1)[1], { ext });
  assert.ok(h.buttons().includes(SEND_LABEL), JSON.stringify(h.buttons()));
  h.state.status = 'cancelled';
  await h.clock.advance(Math.min(...[...h.clock.timers.values()].map((timer) => timer.ms)));
  assert.ok(h.requests.some((r) => r.path.endsWith('/auto/recheck')));
  assert.ok(!h.buttons().includes(SEND_LABEL), JSON.stringify(h.buttons()));
  assert.ok(!h.text().includes(CHANGED), h.text());
  assert.deepEqual([...wallet.calls, ...ext.calls], []);
  h.destroy();
});

test('automatic page: a page closed while a click on a kept payment reads the purchase locks the wallet and gives it nothing', async () => {
  for (const status of ['cancelled', 'payment_handoff']) {
    const right = embeddedWallet(), ext = extensionWallet();
    let reading = () => {}, locks = 0;
    const h = openNative({ auto: true, onView: () => reading() });
    // The wallet as the page opens it: a lock reports back at once, and the page then has no wallet and no address.
    h.context.__opened = { getPublicState: () => ({ locked: false }), lock() { locks += 1; vm.runInContext('onEmbeddedState({ locked: true })', h.context); } };
    vm.runInContext('embedded = __opened', h.context);
    await h.start();
    await refuseOnce(h, CHANGES.at(-1)[1], { ext });
    setWallet(h, { provider: right.provider });
    reading = () => { reading = () => {}; h.state.status = status; void h.window.fire('pagehide'); };
    const before = h.requests.length;
    await h.click(SEND_LABEL);
    assert.equal(locks, 1, status);
    assert.deepEqual(h.requests.slice(before).map((r) => r.path.split('/').at(-1)), ['view'], status);
    assert.deepEqual([...right.calls, ...right.relayAccess, ...ext.calls, ...h.reports()], [], status);
  }
});

test('automatic page: after a dropped read of a kept payment the page goes on checking when another tab changes its note, and then sends once', async () => {
  const right = embeddedWallet(), ext = extensionWallet();
  let reading = () => {};
  const h = openNative({ auto: true, onView: () => reading() });
  const send = () => h.document.getElementById('flow').querySelectorAll('button').find((b) => b.text === SEND_LABEL);
  const nextCheck = () => h.clock.advance(Math.min(...[...h.clock.timers.values()].map((timer) => timer.ms)));
  try {
    await h.start();
    await refuseOnce(h, CHANGES.at(-1)[1], { ext });
    setWallet(h, { provider: right.provider });
    h.state.status = 'approved';
    await nextCheck();
    assert.equal(h.clock.timers.size, 0, 'an approved purchase waits for the buyer');

    reading = () => { throw new Error('TEST connection down'); };
    await h.click(SEND_LABEL);
    reading = () => {};
    await h.window.fire('storage', { key: 'dacs:payment:TEST', storageArea: h.shared });
    assert.equal(h.clock.timers.size, 1, 'the next check is planned');
    assert.equal(send().disabled, true);
    assert.deepEqual(h.buttons(), [SEND_LABEL]);

    await nextCheck();
    assert.notEqual(send().disabled, true);
    assert.deepEqual([...right.calls, ...ext.calls], []);
    await h.click(SEND_LABEL);
    assert.deepEqual(right.calls.map((c) => c.method), ['sendTransaction']);
    assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }]);
  } finally { h.destroy(); }
});

for (const noted of [false, true]) test(`automatic page: a kept payment stays locked when another tab ${noted ? 'notes the payment' : 'changes its note'} after a dropped and a refused check, and Re-check DACS steps is offered once`, async () => {
  const right = embeddedWallet(), ext = extensionWallet();
  const checks = [() => { throw new Error('TEST connection down'); }, () => ({ ok: false, status: 409, data: { error: 'payment_recovery_uncertain', message: 'TEST refused' } })];
  const h = openNative({ auto: true, onCheck: () => checks.shift()?.() });
  const flowButtons = () => h.document.getElementById('flow').querySelectorAll('button');
  const event = { key: 'dacs:payment:TEST', storageArea: h.shared };
  const locked = async (labels) => {
    assert.deepEqual(h.buttons(), labels);
    const before = h.requests.length;
    for (const b of flowButtons()) if (b.text !== RECHECK_LABEL) { assert.equal(b.disabled, true, b.text); await b.fire('click'); }
    assert.equal(h.requests.length, before);
    assert.deepEqual([...right.calls, ...ext.calls], []);
  };
  try {
    await h.start();
    await refuseOnce(h, CHANGES.at(-1)[1], { ext });
    setWallet(h, { provider: right.provider });
    const nextCheck = () => h.clock.advance(Math.min(...[...h.clock.timers.values()].map((timer) => timer.ms)));
    await nextCheck();
    await h.window.fire('storage', event);
    await locked([SEND_LABEL]);
    assert.equal(h.clock.timers.size, 1);
    await nextCheck();
    assert.ok(h.log().includes('TEST refused'), h.log());
    await locked([SEND_LABEL, RECHECK_LABEL]);

    if (noted) h.shared.setItem(event.key, JSON.stringify({ nonce: 7, txHash: null }));
    await h.window.fire('storage', event);
    await locked(noted ? ['Check this payment in your wallet', RECHECK_LABEL] : [SEND_LABEL, RECHECK_LABEL]);
    assert.equal(h.clock.timers.size, 0);
    assert.notEqual(flowButtons().at(-1).disabled, true);

    await h.click(RECHECK_LABEL);
    for (const b of flowButtons()) assert.notEqual(b.disabled, true, b.text);
    if (noted) return assert.ok(!h.buttons().includes(SEND_LABEL), JSON.stringify(h.buttons()));
    await h.click(SEND_LABEL);
    assert.deepEqual(right.calls.map((c) => c.method), ['sendTransaction']);
    assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }]);
  } finally { h.destroy(); }
});

test('automatic page: after a dropped and a refused check a kept payment is not sent, and Re-check DACS steps reads the purchase once', async () => {
  const first = embeddedWallet(), right = embeddedWallet(), ext = extensionWallet();
  const refusedCheck = (error) => () => ({ ok: false, status: 409, data: { error, message: `TEST ${error}` } });
  // The first check of a paused purchase is refused, and the page reads the saved state with its pause.
  const checks = [refusedCheck('writes_suspended'), () => { throw new Error('TEST connection down'); }, refusedCheck('payment_recovery_uncertain')];
  const h = openNative({ auto: true, wallet: first, onCheck: () => checks.shift()?.() });
  const flowButton = (label) => h.document.getElementById('flow').querySelectorAll('button').find((b) => b.text === label);
  try {
    await h.start();
    await refuseOnce(h, CHANGES.at(-1)[1], { ext });
    h.state.pause = { id: 'TEST-pause' };
    while (checks.length) await h.clock.advance(Math.min(...[...h.clock.timers.values()].map((timer) => timer.ms)));
    assert.ok(h.log().includes('TEST payment_recovery_uncertain'), h.log());
    assert.deepEqual(h.buttons(), [SEND_LABEL, RECHECK_LABEL]);

    setWallet(h, { provider: right.provider });
    const before = h.requests.length, sent = () => h.requests.slice(before).map((r) => r.path.split('/').slice(5).join('/'));
    await h.click(SEND_LABEL);
    await h.clock.advance(60_000);
    assert.deepEqual(sent(), []);
    assert.deepEqual([...first.calls, ...right.calls, ...ext.calls], []);
    assert.equal(flowButton(SEND_LABEL).disabled, true);
    assert.notEqual(flowButton(RECHECK_LABEL).disabled, true);

    h.state.pause = null;
    await h.click(RECHECK_LABEL);
    assert.deepEqual(sent(), ['protocol/recheck']);
    assert.deepEqual([...first.calls, ...right.calls, ...ext.calls], []);

    // The purchase was read again, so the kept payment can be sent, once.
    assert.ok(h.text().includes(CHANGED), h.text());
    await h.click(SEND_LABEL);
    assert.deepEqual(right.calls.map((c) => c.method), ['sendTransaction']);
    assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }]);
    assert.equal(h.handoffs(), 1);
  } finally { h.destroy(); }
});

/**
 * A purchase page with a kept payment and the embedded wallet as the page opens it: a lock reports back at once, and an
 * unlock hands the page a provider, which the buyer then connects. The next automatic check is refused for good.
 */
async function refusedWithWallet() {
  const wallet = embeddedWallet({ answer: async ({ method }) => ({ success: true, data: method === 'connect' ? BUYER : { hash: HASH, nonce: 7 } }) });
  const refused = () => ({ ok: false, status: 500, data: { error: 'server_error', message: 'TEST server error' } }), checks = [refused];
  const h = openNative({ auto: true, wallet, onCheck: () => checks.shift()?.() });
  let locked = false, locks = 0;
  h.context.__opened = { getPublicState: () => ({ locked }), lock() { locked = true; locks += 1; vm.runInContext('onEmbeddedState({ locked: true })', h.context); } };
  h.context.__unlocked = wallet.provider;
  vm.runInContext('embedded = __opened', h.context);
  const page = { ...h, checks, refused, locks: () => locks, locked: () => locked,
    asked: () => wallet.calls.map((c) => c.method).filter((method) => method !== 'connect'),
    connected: () => vm.runInContext('provider === __unlocked && address !== null', h.context),
    async unlock() {
      locked = false;
      vm.runInContext('onEmbeddedProvider(__unlocked)', h.context);
      if (!locked) await h.document.getElementById('connect').fire('click');
    } };
  await h.start();
  await refuseOnce(h, () => h.context.__opened.lock());
  await page.unlock();
  assert.equal(page.connected(), true);
  const before = locks;
  await h.clock.advance(Math.min(...[...h.clock.timers.values()].map((timer) => timer.ms)));
  assert.equal(checks.length, 0);
  assert.ok(h.log().includes('TEST server error'), h.log());
  assert.deepEqual([locks - before, locked, page.connected()], [1, true, false], 'the refused check locks the wallet once');
  return page;
}

for (const [name, steps] of [
  ['Re-check DACS steps and an unlock', async (h) => { await h.click(RECHECK_LABEL); await h.unlock(); }],
  // This click is refused as well, and the page then reads the saved purchase.
  ['an unlock and a refused Re-check DACS steps', async (h) => { await h.unlock(); h.checks.push(h.refused); await h.click(RECHECK_LABEL); }],
]) test(`automatic page: after a finally refused check, ${name}, the wallet stays unlocked and a kept payment is sent once`, async () => {
  const h = await refusedWithWallet(), locks = h.locks();
  try {
    await steps(h);
    assert.equal(h.checks.length, 0);
    assert.ok(h.text().includes(CHANGED), h.text());
    assert.deepEqual([h.locked(), h.connected(), h.locks()], [false, true, locks]);
    await h.clock.advance(200_000);
    assert.deepEqual([h.locked(), h.connected(), h.locks()], [false, true, locks]);
    assert.deepEqual(h.asked(), []);

    await h.click(SEND_LABEL);
    assert.deepEqual(h.asked(), ['sendTransaction']);
    assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }]);
    assert.ok(!h.buttons().includes(SEND_LABEL), JSON.stringify(h.buttons()));
    await h.clock.advance(60_000);
    assert.deepEqual([h.asked(), h.handoffs()], [['sendTransaction'], 1]);
  } finally { h.destroy(); }
});

test('automatic page: a wallet unlocked after a finally refused check is locked after five minutes without input, and for good when the purchase ends, buyer access is closed or the page closes', async () => {
  for (const [name, final, end] of [
    ['five minutes without input', false, async (h) => { await h.clock.advance(299_999); assert.equal(h.locked(), false); await h.clock.advance(1); }],
    ['the purchase ends', true, async (h) => { h.state.status = 'cancelled'; await h.click(RECHECK_LABEL); }],
    ['buyer access is closed', true, async (h) => { h.checks.push(() => ({ ok: false, status: 409, data: { error: 'buyer_access_closed', message: 'TEST access closed' } })); await h.click(RECHECK_LABEL); assert.equal(h.checks.length, 0); }],
    ['the page closes', true, (h) => h.window.fire('pagehide')],
  ]) {
    const h = await refusedWithWallet();
    try {
      await h.unlock();
      assert.deepEqual([h.locked(), h.connected()], [false, true], name);
      await end(h);
      assert.deepEqual([h.locked(), h.connected()], [true, false], name);
      await h.unlock();
      assert.deepEqual([h.locked(), h.connected()], [final, !final], name);
      assert.deepEqual(h.asked(), [], name);
    } finally { h.destroy(); }
  }
});

test('the extension payment hold precedes approval and every wallet request', async () => {
  for (const auto of [false, true]) {
    const h = openNative({ auto, initial: 'awaiting_approval' }), extension = extensionWallet();
    try {
      await h.start();
      setWallet(h, { provider: extension.provider, source: 'extension' });
      await h.click(APPROVE_LABEL);
      assert.match(h.log(), /extension are held/);
      assert.deepEqual([extension.calls, h.checks, h.reports(), h.shared.keys()], [[], [], [], []]);
      assert.equal(h.requests.some(({ path }) => /\/(challenge|approve)$/.test(path)), false);
    } finally { h.destroy(); }
  }
});

test('the last payment read keeps the handoff for the original wallet across a provider change', async () => {
  for (const auto of [false, true]) for (const address of [BUYER, OTHER_ADDR]) {
    const wallet = embeddedWallet(), other = embeddedWallet(), h = openNative({ auto, wallet });
    const fetch = h.context.fetch;
    h.context.fetch = async (...args) => {
      const response = await fetch(...args);
      if (args[0].endsWith('/wallet-check') && h.checks.length === 2) setWallet(h, { provider: other.provider, address });
      return response;
    };
    try {
      await h.start();
      await h.click(SEND_LABEL);
      assertStorageClean(h, 'TEST-relay-cap');
      assert.deepEqual([wallet.calls, other.calls, h.reports()], [[], [], []]);
      assert.match(h.text(), /wallet was changed/i);
      setWallet(h, { provider: wallet.provider });
      await h.click(SEND_LABEL);
      assert.deepEqual([wallet.calls.map(call => call.method), other.calls, h.handoffs(), h.reports().length], [['sendTransaction'], [], 1, 1]);
    } finally { h.destroy(); }
  }
});
