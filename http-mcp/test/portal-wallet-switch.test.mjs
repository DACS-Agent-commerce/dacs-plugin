// Wallet identity and network checks right before a purchase payment or signature request,
// and in-memory recovery of an unasked handed-over payment on both the default and automatic pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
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
  wallet = embeddedWallet(), capability = 'TEST-relay-cap', onReport, serverState } = {}) {
  const state = serverState ?? { handed: false, status: initial, reportedTxHash: null };
  const h = portalHarness({ status: state.status, ...NATIVE }, async (path, body, enrich) => {
    if (path.endsWith('/challenge')) return { ok: true, data: { challengeId: 'TEST-challenge', expiresAt: new Date(Date.now() + 60_000).toISOString() } };
    if (path.endsWith('/approve')) {
      state.handed = true;
      state.status = 'payment_handoff';
      return { ok: true, data: { ...enrich({ status: 'payment_handoff', ...NATIVE }), payload: enrich.payment({ nonce: 7 }), relayAccess: { capability } } };
    }
    if (path.endsWith('/handoff')) {
      if (state.handed) return { ok: false, status: 409, data: { error: 'native_payment_already_issued', message: 'The native payment was delivered once.' } };
      state.handed = true;
      state.status = 'payment_handoff';
      return { ok: true, data: { ...enrich({ status: 'payment_handoff', ...NATIVE }), payload: enrich.payment({ nonce: 7 }), relayAccess: { capability } } };
    }
    if (path.endsWith('/report')) {
      if (body.txHash) { state.reportedTxHash = body.txHash; state.status = 'settled_verified'; }
      if (onReport) return onReport(body, enrich, state);
      return { ok: true, data: enrich({ status: state.status, ...NATIVE, ...(state.reportedTxHash ? { evidence: { ...NATIVE.evidence, reportedTxHash: state.reportedTxHash } } : {}) }) };
    }
    if (path.endsWith('/auto/recheck') || path.endsWith('/protocol/recheck')) {
      return { ok: true, data: enrich({ status: state.status, ...NATIVE, poll: { pending: false, afterMs: 1000 } }) };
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

for (const auto of [false, true]) {
  const entry = auto ? 'automatic' : 'default';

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
    assert.match(h.text(), /changed/i);
    assert.match(h.text(), /no wallet was asked/i);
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
      assert.match(h.text(), /changed/i, label);
      assert.match(h.text(), /no wallet was asked/i, label);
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
      assert.match(h.text(), /changed/i, label);
      assert.match(h.text(), /no wallet was asked/i, label);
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
    assert.match(h.text(), /Nothing was sent\. Nothing was paid\./);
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
  const agreementPending = { status: 'agreement_pending', autoAdvance: { requiresSignature: true }, evidence: { protocol: { stage: 'identity' } } };
  const bundlePending = { status: 'settled_verified', autoAdvance: { requiresSignature: true }, evidence: { protocol: { stage: 'awaiting-countersignature' } } };
  const simProfile = { profile: 'simulated-loopback', network: 'TEST', evidenceMode: 'simulated-fixture', methods: ['sendTransaction'] };
  const simDomain = { mode: 'simulated-fixture', network: 'TEST' };

  const cases = [
    {
      name: 'planAgreement identity presentation after /agreement/identity wait',
      initial: agreementPending,
      button: 'Sign the DACS Agreement',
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
      button: 'Sign the DACS Agreement',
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
      initial: { status: 'agreement_pending', autoAdvance: { requiresSignature: true }, evidence: { protocol: { stage: 'agreement-signing' } } },
      button: 'Sign the DACS Agreement',
      onApi(path, h, switched) {
        if (path.endsWith('/agreement/plan')) {
          setWallet(h, { provider: switched.provider, source: 'embedded', address: BUYER });
          return { ok: true, data: { signRequest: { agreementHash: 'TEST-ag', summary: { amount: '1', amountOs: '1', payee: 'p', deadline: 'd' }, agreementMessage: 'TEST-agreement', anchorMessage: 'TEST-anchor' } } };
        }
        return null;
      },
      expectedFirstSigns: 0,
    },
    {
      name: 'signAgreement anchor signature after agreement walletSign wait',
      initial: { status: 'agreement_pending', autoAdvance: { requiresSignature: true }, evidence: { protocol: { stage: 'agreement-signing' } } },
      button: 'Sign the DACS Agreement',
      onApi(path) {
        if (path.endsWith('/agreement/plan')) {
          return { ok: true, data: { signRequest: { agreementHash: 'TEST-ag', summary: { amount: '1', amountOs: '1', payee: 'p', deadline: 'd' }, agreementMessage: 'TEST-agreement', anchorMessage: 'TEST-anchor' } } };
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
    assert.match(h.document.getElementById('log').text, /changed/i, c.name);
    assert.match(h.document.getElementById('log').text, /no wallet was asked/i, c.name);
  }
});
