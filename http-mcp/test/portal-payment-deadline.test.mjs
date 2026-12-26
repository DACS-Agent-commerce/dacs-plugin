import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { DEM_DELIVERY_CONTEXT_SOURCE, DEVNET_NATIVE_COMMITMENT_MARKER, protocolView } from '@kynesyslabs/dacs-client';
import { tp1WireProfile } from '../public/portal/tp1-profile.mjs';
import { autoAdvancePortalSource } from '../src/portal/auto-advance-assets.mjs';
import { createPurchaseAutoAdvance as createController } from '../src/portal/purchase-auto-advance.mjs';
import { AGREEMENT_PROFILE } from '../src/sdk/purchase-hold.mjs';
import { CHECK_STATUS, approvalMessage, matchingPayment, saveApproval } from './helpers/approved-record.mjs';
import { tabStorage } from './helpers/portal-auto-harness.mjs';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';

const id = 'fixture-purchase', address = '0x' + '1'.repeat(64), deadline = Date.parse('2026-01-01T00:00:05Z');
const profile = { profile: 'testnet-tp1', network: 'TEST', chainIdentity: 'b'.repeat(64), evidenceMode: 'testnet-tp1-pinned', methods: ['sendTransaction'] };
const terms = {
  network: profile.network, rail: 'demos-native:DEM', domain: { mode: 'public-chain-read', network: profile.network, chainIdentity: profile.chainIdentity },
  buyer: { wallet: address }, seller: { claim: 'fixture', payee: '0x' + '7'.repeat(64) }, price: { amount: '1', amountOs: '1000000000' },
  listing: { listingId: 'fixture', version: 1 }, protocol: { profile: AGREEMENT_PROFILE, wireProfile: tp1WireProfile(), jobId: 'fixture-job' }, approvalExpiresAt: deadline + 60_000,
};
const purchase = { id, address, terms, termsHash: 'fixture-terms' };

// The page loads this fixture in place of its embedded wallet bridge.
export function openEmbeddedWallet(_root, { onProviderReady }) {
  onProviderReady(window.fixture);
  return { getPublicState: () => ({ locked: false }), lock() {} };
}

export { createPurchaseWalletIdle } from '../src/portal/purchase-auto-advance.mjs';

// Expose the page's controller so the test can observe its calls.
export function createPurchaseAutoAdvance(options) {
  window.controller = createController(options);
  return window.controller;
}

function automaticEntry(t) {
  const directory = mkdtempSync(join(tmpdir(), 'pay-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'auto-portal.mjs');
  const source = readFileSync(new URL('../public/portal/portal.js', import.meta.url), 'utf8');
  writeFileSync(file, autoAdvancePortalSource(source));
  return pathToFileURL(file).href;
}

function paymentView(status, native = true) {
  const protocol = { ...terms.protocol, ...(native && {
    agreementContext: DEM_DELIVERY_CONTEXT_SOURCE, sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER,
    sellerAgreementProjection: 'public-signed-create', nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment',
  }) };
  const agreement = { hash: 'c'.repeat(64), artifact: { terms: { deadline } },
    terms: { deadline, price: terms.price, payee: terms.seller.payee } };
  const operation = { ...purchase, status, terms: { ...terms, protocol }, state: { protocol: { stage: 'seller-committed', agreement } } };
  const projected = protocolView(operation);
  assert.equal(projected.agreement.deadline, agreement.artifact.terms.deadline);
  assert.equal(Boolean(projected.nativePayment), native);
  return { ...purchase, status, terms: operation.terms, evidence: { protocol: projected } };
}

async function click(t, status, until, { view = paymentView(status), automatic = false, fresh } = {}) {
  let now = deadline - 1;
  let refreshing = false;
  const reach = step => { if (step === until) now = deadline; };
  t.mock.method(Date, 'now', () => now);
  const calls = [], relays = [], document = fakeDocument(), localStorage = tabStorage(), window = new Node('window');
  const writes = t.mock.method(localStorage, 'setItem');
  const button = status === 'approved' ? 'Send payment from wallet' : 'Approve exact terms';
  if (status === 'approved') saveApproval({ ...purchase, storage: localStorage });
  window.demos = { request: () => assert.fail('unexpected extension request') };
  window.fixture = {
    isDacsEmbeddedWallet: true, writeProfile: () => profile,
    setRelayAccess(value) { relays.push(value); reach('relay'); },
    async request({ method, effect }) {
      if (method === 'connect') return { data: address };
      calls.push(method);
      if (method === 'sign') {
        if (until === 'refresh' || fresh) {
          reach('refresh');
          refreshing = true;
          calls.push(effect.approval(), await effect.approvalRefresh());
          if (fresh) calls.push(effect.approval());
          throw new Error('fixture approval check');
        }
        if (until === 'submit') {
          reach('submit');
          return { data: { signature: 'fixture-signature', submitted: await effect.submit('fixture-signature') } };
        }
        reach('signed');
        return { data: 'fixture-signature' };
      }
      return { data: { hash: 'a'.repeat(64) } };
    },
  };
  const locks = { async request(name, _options, work) {
    if (name === `dacs:payment:${id}`) {
      calls.push('lock');
      await flush();
      reach('lock');
    }
    return work({});
  } };
  const fetch = async path => {
    const route = path.split('/').at(-1);
    const reply = data => ({ ok: true, json: async () => data });
    if (route === 'profile') return reply({ writes: 'off' });
    if (route === 'view') return reply(refreshing && fresh ? fresh : view);
    calls.push(route);
    reach(route);
    if (route === 'challenge') return reply({ challengeId: 'fixture', message: approvalMessage(purchase), expiresAt: new Date(terms.approvalExpiresAt).toISOString() });
    if (route === 'report') return reply({ ...view, status: 'broadcast_reported' });
    return reply({ ...view, status: 'payment_handoff', relayAccess: { capability: 'fixture' }, payload: matchingPayment(terms, address) });
  };
  const location = { pathname: `/portal/purchase/${id}`, hash: '' };
  for (const [key, value] of Object.entries({ Node, document, window, fetch, location, localStorage, sessionStorage: tabStorage(), navigator: { locks } })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key));
  }
  const entry = automatic ? automaticEntry(t) : new URL(`../public/portal/portal.js?case=${encodeURIComponent(t.name)}`, import.meta.url).href;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (automatic && context.parentURL === entry) {
      if (specifier === './purchase-auto-advance.mjs') return { url: import.meta.url, shortCircuit: true };
      if (specifier.startsWith('./')) return next(new URL(specifier, new URL('../public/portal/', import.meta.url)).href, context);
    }
    return specifier === '/portal/assets/embedded-wallet-bridge.mjs' ? { url: import.meta.url, shortCircuit: true } : next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  if (automatic) t.after(() => window.fire('pagehide'));
  await import(entry);
  await flush();
  const mark = automatic && t.mock.method(window.controller, 'markWrite');
  const recover = automatic && t.mock.method(window.controller, 'recover');
  const element = key => document.getElementById(key);
  await element('use-embedded').fire('click');
  await element('connect').fire('click');
  const action = element('flow').querySelectorAll('button').find(b => b.text === button);
  assert.ok(action, element('flow').text);
  reach('click');
  await action.fire('click');
  const approvals = writes.mock.calls.filter(({ arguments: [key] }) => key === `dacs:approved:${id}`).length;
  return { calls, approvals, relays, notes: localStorage.notes(), log: element('log').text,
    codes: automatic && recover.mock.calls.map(({ arguments: [error] }) => error.code),
    marks: automatic && mark.mock.callCount(), payment: sessionStorage.getItem(`dacs:auto:${id}:payment`) };
}

for (const [status, until, expected] of [
  ['awaiting_approval', 'click', []],
  ['approved', 'click', []],
  ['awaiting_approval', 'challenge', ['challenge']],
  ['awaiting_approval', 'approve', ['challenge', 'sign', 'approve']],
  ['approved', 'handoff', ['handoff']],
  ['approved', 'lock', ['handoff', 'lock']],
]) test(`Pay checks the Agreement deadline at ${until} for ${status}`, async t => {
  const { calls, notes, log } = await click(t, status, until);
  assert.deepEqual(calls, expected, log);
  assert.deepEqual(notes, []);
  assert.match(log, /Agreement deadline/);
});

test('the wallet approval and its refresh use the Agreement deadline while the challenge is current', async t => {
  const { calls } = await click(t, 'awaiting_approval', 'refresh');
  assert.deepEqual(calls, ['challenge', 'sign', 'approval_consumed', 'approval_consumed']);
});

for (const agreement of [null, {}, { deadline: String(deadline) }]) {
  test(`Pay requires the signed Agreement time for a wire purchase with ${JSON.stringify(agreement)}`, async t => {
    const view = paymentView('approved');
    view.evidence.protocol.agreement = agreement && { ...agreement, price: terms.price, payee: terms.seller.payee };
    const { calls, log } = await click(t, 'approved', 'none', { view });
    assert.deepEqual(calls, [], log);
    assert.match(log, /Agreement deadline/);
  });
}

test('one millisecond before the Agreement deadline the page requests one signature, payment and report', async t => {
  const { calls, approvals, log } = await click(t, 'awaiting_approval', 'none');
  assert.deepEqual(calls, ['challenge', 'sign', 'approve', 'lock', 'sendTransaction', 'report'], log);
  assert.equal(approvals, 1);
});

for (const until of ['signed', 'submit']) {
  test(`Pay checks the Agreement time before storing and posting approval at ${until}`, async t => {
    const { calls, approvals, notes, log } = await click(t, 'awaiting_approval', until);
    assert.deepEqual({ calls, approvals, notes }, { calls: ['challenge', 'sign'], approvals: 0, notes: [] }, log);
    assert.match(log, /Agreement deadline/);
  });
}

for (const native of [false, true]) {
  const kind = native ? 'with native payment' : 'without native payment';
  for (const until of ['none', 'click']) {
    test(`Pay uses the client Agreement view ${kind} ${until === 'click' ? 'at' : 'before'} the deadline`, async t => {
      const { calls, log } = await click(t, 'approved', until, { view: paymentView('approved', native) });
      assert.deepEqual(calls, until === 'click' ? [] : ['handoff', 'lock', 'sendTransaction', 'report'], log);
      if (until === 'click') assert.match(log, /Agreement deadline/);
    });
  }
}

for (const until of ['lock', 'none']) {
  test(`Automatic Pay acquires the payment lock ${until === 'lock' ? 'at' : 'before'} the Agreement deadline`, async t => {
    const { calls, notes, marks, payment, log } = await click(t, 'approved', until, { automatic: true });
    if (until === 'lock') {
      assert.deepEqual({ calls, notes, marks, payment }, { calls: ['handoff', 'lock'], notes: [], marks: 0, payment: null }, log);
      assert.match(log, /Agreement deadline/);
    } else {
      assert.deepEqual(calls, ['handoff', 'lock', 'sendTransaction', 'report'], log);
      assert.equal(marks, 1);
      assert.equal(payment, 'asked');
    }
  });
}

for (const state of ['current', 'expired', 'missing']) {
  test(`Approval refresh uses the ${state} deadline from the matching purchase view`, async t => {
    const fresh = paymentView('awaiting_approval');
    if (state === 'expired') fresh.evidence.protocol.agreement.deadline = deadline - 1;
    if (state === 'missing') delete fresh.evidence.protocol.agreement.deadline;
    const { calls } = await click(t, 'awaiting_approval', 'none', { fresh });
    const result = state === 'current' ? true : 'approval_consumed';
    assert.deepEqual(calls, ['challenge', 'sign', true, result, result]);
  });
}

for (const until of ['approve', 'handoff', 'relay']) {
  test(`Automatic Pay checks relay access and returns the deadline code at ${until}`, async t => {
    const status = until === 'approve' ? 'awaiting_approval' : 'approved';
    const { calls, relays, codes, notes, marks, log } = await click(t, status, until, { automatic: true });
    assert.deepEqual(calls, until === 'approve' ? ['challenge', 'sign', 'approve'] : ['handoff'], log);
    assert.deepEqual(relays, until === 'relay' ? ['fixture'] : []);
    assert.deepEqual(codes, ['approval_consumed']);
    assert.deepEqual(notes, []);
    assert.equal(marks, 0);
    assert.match(log, /Agreement deadline/);
    assert.ok(log.includes(CHECK_STATUS), log);
  });
}
