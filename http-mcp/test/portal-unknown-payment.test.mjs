// What the purchase page shows, offers and reports for a payment that may have been sent, on the default and the
// automatic entry, in the page that sent it and in any page opened later.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { portalHarness, tabLocks, tabStorage } from './helpers/portal-auto-harness.mjs';
import { transactionWallet } from './helpers/tp1-transaction-wallet.mjs';
import { UNKNOWN_PAYMENTS } from './helpers/unknown-outcome-cases.mjs';

const HASH = 'a'.repeat(64);
const PINNED = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'TEST', chainIdentity: 'b'.repeat(64), methods: ['sendTransaction'] };
const DOMAIN = { mode: 'public-chain-read', network: PINNED.network, chainIdentity: PINNED.chainIdentity };
const NATIVE = { evidence: { protocol: { stage: 'agreement-anchored', nativePayment: {} } } };
const UNKNOWN = `Payment outcome unknown: the wallet may have sent transaction ${HASH}. It was not retried. Do not start another payment. Keep your order number: TEST. This page shows the payment once the server finds it on the chain.`;
const FORBIDDEN = /refused this attempt|not sent|was refused|rejected|prepare it again|cancel_wallet_handoff|TEST-next|Send payment from wallet|Approve exact terms/;
const unknownOutcome = { success: false, data: { hash: HASH, nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } };
const refusal = (code) => ({ success: false, data: null, error: { code, message: `TEST ${code}` } });

// `status` is what the server answers from the report on, and `wallet` answers each request the page makes.
function open({ status = 'payment_handoff', initial = 'approved', evidence = NATIVE, wallet, report, profile = PINNED, ...options }) {
  const view = { evidence: { ...evidence.evidence, next: 'TEST-next' } };
  const h = portalHarness({ status: initial, ...view }, async (path, _body, enrich) => {
    if (path.endsWith('/handoff')) return { ok: true, data: { ...enrich({ status: 'payment_handoff', ...view }), payload: enrich.payment({ nonce: 7 }) } };
    if (path.endsWith('/report') && report) return report(_body, enrich);
    return { ok: true, data: enrich({ status, ...view }) };
  }, { domain: DOMAIN, ...options });
  h.context.fakeProvider.writeProfile = () => profile;
  h.context.fakeProvider.setRelayAccess = () => {};
  h.context.fakeProvider.request = async (request) => { h.wallet.push(request); return wallet(request); };
  const flow = h.document.getElementById('flow');
  h.text = () => flow.text;
  h.log = () => h.document.getElementById('log').text;
  h.buttons = () => flow.querySelectorAll('button').map((button) => button.text);
  h.click = (label) => flow.querySelectorAll('button').find((button) => button.text === label).fire('click');
  h.reports = () => h.requests.filter(({ path }) => path.endsWith('/report')).map(({ body }) => ({ ...body }));
  return h;
}
const recheck = (auto) => (auto ? ['Re-check DACS steps'] : []);
function checkWarning(h, auto, hash = HASH) {
  assert.ok(h.text().includes(UNKNOWN.replace(HASH, hash)), h.text());
  assert.doesNotMatch(h.text() + h.log(), FORBIDDEN);
  assert.deepEqual(h.buttons(), recheck(auto));
}

for (const auto of [false, true]) {
  const entry = auto ? 'automatic' : 'default';

  test(`${entry} page: an unknown payment outcome shows the hash and no payment action, whatever the server answers`, async () => {
    for (const status of ['payment_handoff', 'cancelled', 'approved']) for (const evidence of [NATIVE, {}]) {
      const h = open({ auto, status, evidence, wallet: () => unknownOutcome });
      await h.start();
      await h.click('Send payment from wallet');
      checkWarning(h, auto && status !== 'cancelled');
      const native = evidence === NATIVE;
      assert.deepEqual(h.reports(), [...(native ? [] : [{ token: 'TEST', txHash: HASH }]),
        { token: 'TEST', walletError: UNKNOWN, ...(native && { txHash: HASH }), ...(native && auto && { walletErrorCode: 'outcome_unknown' }) }]);
      assert.equal(h.wallet.length, 1);
    }
  });

  test(`${entry} page: every unknown answer of the testnet wallet itself is shown with its hash, kept and never paid again`, async (t) => {
    for (const [name, arrange] of UNKNOWN_PAYMENTS) {
      const w = await transactionWallet(t, 'pay'), shared = tabStorage(), methods = [];
      arrange(w);
      // The page's requests are answered by the running wallet, not by a written answer.
      const wallet = ({ method }) => { methods.push(method); return w.send(); };
      const h = open({ auto, shared, wallet });
      await h.start();
      const [pay] = h.document.getElementById('flow').querySelectorAll('button').filter((button) => button.text === 'Send payment from wallet');
      await pay.fire('click');
      const { hash } = w.signed, posts = w.posts.length;
      checkWarning(h, auto, hash);
      assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: hash }, name);
      await pay.fire('click');
      const later = open({ auto, shared, initial: 'payment_handoff', wallet });
      await later.start();
      checkWarning(later, auto, hash);
      assert.deepEqual(methods, ['sendTransaction'], name);
      // The wallet itself holds the payment too, whoever asks.
      w.indexedDB.failReads(Infinity);
      assert.equal((await w.send()).error.code, 'outcome_unknown');
      assert.deepEqual([w.posts.length, w.inputs.length], [posts, 1], name);
      w.restore();
    }
  });

  test(`${entry} page: an unknown payment outcome keeps the warning when its report is lost`, async () => {
    const h = open({ auto, wallet: () => unknownOutcome, report: () => { throw new TypeError('TEST dropped'); } });
    await h.start();
    await h.click('Send payment from wallet');
    checkWarning(h, auto);
    assert.match(h.log(), /The wallet result could not be reported to the server\./);
  });

  test(`${entry} page: the hash of an unknown payment is reported when the error text is lost, and the other way round`, async () => {
    for (const lost of ['walletError', 'txHash']) {
      const h = open({ auto, evidence: {}, wallet: () => unknownOutcome, report: (body, enrich) => {
        if (lost in body) throw new TypeError('TEST dropped');
        return { ok: true, data: enrich({ status: 'payment_handoff', evidence: {} }) };
      } });
      await h.start();
      await h.click('Send payment from wallet');
      assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }, { token: 'TEST', walletError: UNKNOWN }]);
      checkWarning(h, auto);
      assert.match(h.log(), /The wallet result could not be reported to the server\./);
    }
  });

  test(`${entry} page: a later tab still shows an unknown payment and offers no payment action`, async () => {
    const shared = tabStorage(), sent = open({ auto, shared, wallet: () => unknownOutcome });
    await sent.start();
    await sent.click('Send payment from wallet');
    for (const initial of ['approved', 'payment_handoff', 'awaiting_approval', 'cancelled']) for (const evidence of [NATIVE, {}]) {
      const h = open({ auto, shared, initial, evidence });
      await h.start();
      assert.ok(h.text().includes(UNKNOWN));
      assert.doesNotMatch(h.text(), FORBIDDEN);
      assert.deepEqual(h.buttons(), recheck(auto && initial === 'payment_handoff'), initial);
    }
    const uncertain = open({ auto, shared, initial: 'payment_uncertain', evidence: {} });
    await uncertain.start();
    assert.ok(uncertain.text().includes(UNKNOWN));
    // Once the server knows the outcome, or before any payment, the note is not shown.
    for (const initial of ['settled_verified', 'broadcast_reported', 'payment_failed', 'payment_mismatch', 'agreement_pending']) {
      const known = open({ auto, shared, initial, evidence: {} });
      await known.start();
      assert.ok(!known.text().includes(UNKNOWN), initial);
    }
  });

  test(`${entry} page: a page closed during the send warns after a reload until the wallet's record is read`, async () => {
    const lane = '["pay","TEST",7]', CHECK = 'Check this payment in your wallet';
    const history = (...kinds) => ({ success: true, data: { lane, hash: kinds.length ? HASH : null, records: kinds.map((kind) => ({ kind })) } });
    const confirmed = ['signed', 'confirm-started', 'confirm-acknowledged'];
    for (const [answer, outcome] of [
      ...[[], ['broadcast-started'], ['broadcast-started', 'broadcast-withheld'], ['broadcast-started', 'broadcast-unknown'], ['signed-held']]
        .map((then) => [history(...confirmed, ...then), 'sent']),
      [history('signed', 'confirm-started'), 'sent'], [history('signed', 'confirm-started', 'confirm-unknown'), 'sent'], [history('observed'), 'sent'], [history('signed', 'observed'), 'sent'],
      [history('signed'), 'unsent'], [history('signed', 'signed-held'), 'unsent'], [history('signed', 'confirm-started', 'confirm-withheld'), 'unsent'],
      [history('signing-started'), 'unsent'], [history('signing-started', 'signed', 'confirm-started', 'confirm-withheld'), 'unsent'],
      [history('signing-started', 'signed', 'confirm-started'), 'sent'], [history('signing-started', ...confirmed, 'broadcast-started'), 'sent'],
      [history(), 'empty'], [refusal('locked'), 'unread']]) {
      const shared = tabStorage(), asked = Promise.withResolvers();
      const closed = open({ auto, shared, wallet: () => { asked.resolve(); return new Promise(() => {}); } });
      await closed.start();
      void closed.click('Send payment from wallet');
      await asked.promise;
      // The closed tab holds no lock any more.
      const h = open({ auto, shared, locks: tabLocks({}), wallet: () => answer });
      await h.start();
      assert.match(h.text(), /This payment may have been sent/);
      assert.doesNotMatch(h.text(), FORBIDDEN);
      assert.deepEqual(h.buttons(), [CHECK]);
      await h.click(CHECK);
      assert.deepEqual(JSON.parse(JSON.stringify(h.wallet)), [{ method: 'readEffectHistory', params: [{ lane }] }]);
      if (outcome === 'sent') checkWarning(h, false);
      if (outcome === 'unsent') assert.deepEqual(h.buttons(), ['Send payment from wallet']);
      if (outcome === 'unread' || outcome === 'empty') assert.deepEqual(h.buttons(), [CHECK]);
      assert.equal(/no record of this payment, but it may already have been sent\. Do not start another payment\. Keep your order number: TEST\./.test(h.log()), outcome === 'empty');
      assert.doesNotMatch(h.log(), /cancel/i);
      assert.deepEqual(shared.notes(), outcome === 'unsent' ? [] : ['dacs:payment:TEST']);
      assert.deepEqual(h.reports(), []);
    }
  });

  test(`${entry} page: an accepted payment whose report is lost is not offered again after a reload`, async () => {
    const shared = tabStorage(), h = open({ auto, shared, wallet: () => ({ success: true, data: { hash: HASH, nonce: 7 } }), report: () => { throw new TypeError('TEST dropped'); } });
    await h.start();
    await h.click('Send payment from wallet');
    assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }]);
    const later = open({ auto, shared, initial: 'payment_handoff', evidence: {} });
    await later.start();
    checkWarning(later, auto);
  });

  test(`${entry} page: two tabs that ask at the same moment reach the wallet once`, async () => {
    for (const evidence of [NATIVE, {}]) {
      const shared = tabStorage(), answered = Promise.withResolvers();
      const tabs = [0, 1].map(() => open({ auto, shared, evidence, wallet: () => answered.promise }));
      await Promise.all(tabs.map((h) => h.start()));
      const clicks = tabs.map((h) => h.click('Send payment from wallet'));
      const second = await Promise.race(tabs.map((h, index) => clicks[index].then(() => h)));
      assert.equal(tabs[0].wallet.length + tabs[1].wallet.length, 1);
      assert.equal(second.wallet.length, 0);
      assert.match(second.log(), /The wallet was not asked again\./);
      assert.match(second.text(), /This payment may have been sent/);
      assert.doesNotMatch(second.text() + second.log(), FORBIDDEN);
      assert.deepEqual(second.reports(), []);
      // While the first tab is still asking, the second one does not read the wallet's record either.
      await second.click('Check this payment in your wallet');
      assert.equal(second.wallet.length, 0);
      answered.resolve(unknownOutcome);
      await Promise.all(clicks);
      assert.equal(tabs[0].wallet.length + tabs[1].wallet.length, 1);
      assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: HASH });
    }
  });

  test(`${entry} page: a wallet failure that does not prove that nothing was signed keeps the warning`, async () => {
    for (const code of ['broadcast_rejected', 'confirm_rejected', 'eb_persist_failed', 'eb_lane_not_empty', 'locked', 'stale_plan', 'payment_cancelled']) {
      const shared = tabStorage(), h = open({ auto, shared, wallet: () => refusal(code) });
      await h.start();
      await h.click('Send payment from wallet');
      assert.deepEqual(h.reports(), [{ token: 'TEST', walletError: `TEST ${code}`, walletErrorCode: code }]);
      assert.match(h.text(), /This payment may have been sent/, code);
      assert.deepEqual(h.buttons(), ['Check this payment in your wallet', ...recheck(auto)], code);
      assert.doesNotMatch(h.log(), /refused this attempt|not sent/, code);
      assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: null });
    }
  });

  test(`${entry} page: a definite wallet refusal keeps today's report and leaves no warning`, async () => {
    for (const code of ['user_rejected', 'held_for_review']) {
      const shared = tabStorage(), h = open({ auto, shared, wallet: () => refusal(code) });
      await h.start();
      await h.click('Send payment from wallet');
      assert.deepEqual(h.reports(), [{ token: 'TEST', walletError: `TEST ${code}`, walletErrorCode: code }]);
      assert.match(h.log(), /The operator refused this attempt at its transfer, so it was not sent.*Do not start another payment\. Keep your order number: TEST\./);
      assert.doesNotMatch(h.log(), /Cancel it|cancel_wallet_handoff|prepare it again/);
      assert.doesNotMatch(h.text() + h.log(), /may have been sent|may have sent/);
      assert.deepEqual(shared.notes(), []);
    }
  });
}

// What a browser that keeps no payment note answers: its storage throws, is missing or forgets, or it has no lock manager or one that refuses.
const NOTELESS = {
  'storage that refuses': { shared: { ...tabStorage(), setItem() { throw new Error('TEST quota'); } } },
  'storage that forgets': { shared: { ...tabStorage(), setItem() {} } },
  'no storage': { shared: null },
  'no locks': { locks: null },
  'locks without request': { locks: {} },
  'locks that refuse': { locks: { request: async () => { throw new Error('TEST SecurityError'); } } },
};
const NOT_ASKED = /could not record the payment, so the wallet was not asked\. This attempt sent nothing\./;
const NOT_CALLED = /operator refused|refused this attempt|Do not start another payment|could not be reported/;

test('a browser that cannot note a payment is told so before the server hands the payment out', async () => {
  for (const auto of [false, true]) for (const [name, options] of Object.entries(NOTELESS)) for (const evidence of [NATIVE, {}]) for (const [initial, label] of [['approved', 'Send payment from wallet'], ['awaiting_approval', 'Approve exact terms']]) {
    const locks = tabLocks({}), h = open({ auto, initial, evidence, locks, wallet: () => unknownOutcome, ...options });
    await h.start();
    const before = h.requests.length;
    await h.click(label);
    assert.deepEqual([h.wallet, h.requests.slice(before).map(({ path }) => path)], [[], []], name);
    if (options.shared) assert.deepEqual(options.shared.notes(), [], name);
    assert.match(h.log(), NOT_ASKED, name);
    assert.doesNotMatch(h.log(), NOT_CALLED, name);
    assert.ok(h.buttons().includes(label), name);
    assert.doesNotMatch(h.text(), /may have been sent/, name);
  }
});

test('a payment handed out that this browser then cannot note reports no wallet error', async () => {
  // The check before the handoff passes and the note itself is not kept, or the lock for the send is refused.
  const items = tabStorage(), full = { ...items, setItem: (key, value) => { if (key.startsWith('dacs:payment:') && !key.endsWith(':check')) throw new Error('TEST quota'); items.setItem(key, value); } };
  const working = tabLocks({}), refusing = { request: async (name, ...rest) => { if (!name.endsWith(':check')) throw new Error('TEST SecurityError'); return working.request(name, ...rest); } };
  for (const auto of [false, true]) for (const options of [{ shared: full, locks: tabLocks({}) }, { locks: refusing }]) for (const evidence of [NATIVE, {}]) {
    const h = open({ auto, evidence, wallet: () => unknownOutcome, ...options });
    await h.start();
    await h.click('Send payment from wallet');
    assert.deepEqual([h.wallet, h.reports()], [[], []]);
    assert.equal(h.requests.filter(({ path }) => path.endsWith('/handoff')).length, 1);
    assert.match(h.log(), NOT_ASKED);
    assert.doesNotMatch(h.log(), NOT_CALLED);
    assert.doesNotMatch(h.text(), /may have been sent/);
  }
});

test('once the wallet was asked, a lock manager that fails leaves the payment noted and its result reported', async () => {
  const working = tabLocks({}), failing = { request: async (name, ...rest) => {
    const answer = await working.request(name, ...rest);
    if (!name.endsWith(':check')) throw new Error('TEST lock lost');
    return answer;
  } };
  const shared = tabStorage(), h = open({ auto: false, shared, locks: failing, wallet: () => ({ success: true, data: { hash: HASH, nonce: 7 } }) });
  await h.start();
  await h.click('Send payment from wallet');
  assert.equal(h.wallet.length, 1);
  assert.deepEqual(h.reports(), [{ token: 'TEST', walletError: 'TEST lock lost' }]);
  assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: HASH });
  checkWarning(h, false);
});

test('the check for a payment note leaves nothing behind and does not hold up another tab', async () => {
  const shared = tabStorage(), tabs = [0, 1].map(() => open({ auto: false, shared, evidence: {}, wallet: () => refusal('user_rejected') }));
  await Promise.all(tabs.map((h) => h.start()));
  await tabs[0].click('Send payment from wallet');
  assert.deepEqual(shared.notes(), []);
  await tabs[1].click('Send payment from wallet');
  assert.deepEqual([tabs[0].wallet.length, tabs[1].wallet.length, shared.notes()], [1, 1, []]);
});

test('a tab that cannot see the note of another tab yet still does not ask the wallet', async () => {
  // Browsers do not say when a second tab sees what the first one stored.
  const shared = tabStorage(), late = tabStorage(), locks = tabLocks({}), asked = Promise.withResolvers();
  const first = open({ auto: false, shared, locks, wallet: () => { asked.resolve(); return new Promise(() => {}); } });
  const second = open({ auto: false, shared: late, locks, wallet: () => unknownOutcome });
  await Promise.all([first.start(), second.start()]);
  void first.click('Send payment from wallet');
  await asked.promise;
  await second.click('Send payment from wallet');
  assert.deepEqual([second.wallet, second.reports(), late.notes()], [[], [], []]);
  assert.match(second.log(), /another tab is asking a wallet for it\. The wallet was not asked again\./);
  assert.doesNotMatch(second.log(), /refused this attempt|not sent/);
});

test('a tab opened before an earlier payment does not ask any wallet again', async () => {
  const unpinned = { profile: 'simulated-loopback', network: 'TEST', evidenceMode: 'simulated-fixture', methods: ['sendTransaction'] };
  for (const [profile, domain] of [[PINNED, DOMAIN], [unpinned, { mode: 'simulated-fixture', network: 'TEST' }]]) for (const evidence of [NATIVE, {}]) {
    const shared = tabStorage(), stale = open({ auto: false, shared, evidence, profile, domain, wallet: () => refusal('user_rejected') });
    await stale.start();
    const sent = open({ auto: false, shared, evidence, profile, domain, wallet: () => unknownOutcome });
    await sent.start();
    await sent.click('Send payment from wallet');
    assert.equal(sent.wallet.length, 1);
    await stale.click('Send payment from wallet');
    assert.deepEqual([stale.wallet, stale.reports()], [[], []]);
    checkWarning(stale, false);
    assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: HASH });
  }
});

test('a wallet without its own records leaves a note only for an unknown outcome', async () => {
  const profile = { profile: 'simulated-loopback', network: 'TEST', evidenceMode: 'simulated-fixture', methods: ['sendTransaction'] };
  for (const [answer, notes] of [[unknownOutcome, ['dacs:payment:TEST']], [refusal('user_rejected'), []], [{ success: true, data: { hash: HASH } }, []]]) {
    const shared = tabStorage(), h = open({ auto: false, shared, profile, evidence: {}, domain: { mode: 'simulated-fixture', network: 'TEST' }, wallet: () => { assert.deepEqual(shared.notes(), []); return answer; } });
    await h.start();
    await h.click('Send payment from wallet');
    assert.deepEqual(shared.notes(), notes);
  }
});

test('an unknown Agreement CREATE outcome reaches the page as the wallet states it, and nothing calls it refused', async () => {
  const message = 'the broadcast may or may not have reached the node. It is not retried; the server checks the chain for this transaction';
  const anchored = { stage: 'agreement-signing' };
  const h = portalHarness({ status: 'agreement_pending', evidence: { protocol: anchored } }, async (path, _body, enrich) => {
    const view = enrich({ status: 'agreement_pending', evidence: { protocol: anchored } });
    return { ok: true, data: path.endsWith('/plan') ? { ...view, signRequest: { summary: {}, agreementMessage: 'TEST-terms' } } : view };
  }, { auto: false });
  // The broker hands the page's wallet one CREATE and passes on its error.
  h.context.broker = { authenticate: async () => {}, async approveOne(wallet) {
    const answer = await wallet.request({ method: 'sendTransaction' });
    throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
  } };
  const { request } = h.context.fakeProvider;
  h.context.fakeProvider.request = async (sent) => (sent.method === 'sign' ? request(sent) : { ...unknownOutcome, error: { code: 'outcome_unknown', message } });
  vm.runInContext('offlineAgreementBroker = broker', h.context);
  await h.start();
  await h.document.getElementById('flow').querySelectorAll('button').find((button) => button.text === 'Sign the DACS Agreement').fire('click');
  assert.ok(h.document.getElementById('log').text.includes(message));
  assert.doesNotMatch(h.document.getElementById('log').text, /refused|rejected|not sent/);
});
