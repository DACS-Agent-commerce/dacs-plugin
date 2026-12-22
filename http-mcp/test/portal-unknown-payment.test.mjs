// What the purchase page shows, offers and reports for a payment that may have been sent, on the default and the
// automatic entry, in the page that sent it and in any page opened later.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { portalHarness, tabStorage } from './helpers/portal-auto-harness.mjs';

const HASH = 'a'.repeat(64);
const PINNED = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'TEST', chainIdentity: 'b'.repeat(64), methods: ['sendTransaction'] };
const DOMAIN = { mode: 'public-chain-read', network: PINNED.network, chainIdentity: PINNED.chainIdentity };
const NATIVE = { evidence: { protocol: { stage: 'agreement-anchored', nativePayment: {} } } };
const UNKNOWN = `Payment outcome unknown: the wallet may have sent transaction ${HASH}. It was not retried. Check the purchase status in ChatGPT before doing anything else.`;
const FORBIDDEN = /refused this attempt|not sent|was refused|rejected|prepare it again|cancel_wallet_handoff|TEST-next|Send payment from wallet|Approve exact terms/;
const unknownOutcome = { success: false, data: { hash: HASH, nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } };
const refusal = (code) => ({ success: false, data: null, error: { code, message: `TEST ${code}` } });

// `status` is what the server answers from the report on, and `wallet` answers each request the page makes.
function open({ status = 'payment_handoff', initial = 'approved', evidence = NATIVE, wallet, report, profile = PINNED, ...options }) {
  const view = { evidence: { ...evidence.evidence, next: 'TEST-next' } };
  const h = portalHarness({ status: initial, ...view }, async (path, _body, enrich) => {
    if (path.endsWith('/handoff')) return { ok: true, data: { ...enrich({ status: 'payment_handoff', ...view }), payload: { content: { nonce: 7 } } } };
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
function checkWarning(h, auto) {
  assert.ok(h.text().includes(UNKNOWN), h.text());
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
    for (const [answer, outcome] of [[history('signed', 'broadcast-started'), 'sent'], [history(), 'unsent'],
      [history('signed', 'broadcast-started', 'broadcast-withheld'), 'unsent'], [refusal('locked'), 'unread']]) {
      const shared = tabStorage(), asked = Promise.withResolvers();
      const closed = open({ auto, shared, wallet: () => { asked.resolve(); return new Promise(() => {}); } });
      await closed.start();
      void closed.click('Send payment from wallet');
      await asked.promise;
      const h = open({ auto, shared, wallet: () => answer });
      await h.start();
      assert.match(h.text(), /This payment may have been sent/);
      assert.doesNotMatch(h.text(), FORBIDDEN);
      assert.deepEqual(h.buttons(), [CHECK]);
      await h.click(CHECK);
      assert.deepEqual(JSON.parse(JSON.stringify(h.wallet)), [{ method: 'readEffectHistory', params: [{ lane }] }]);
      if (outcome === 'sent') checkWarning(h, false);
      if (outcome === 'unsent') assert.deepEqual(h.buttons(), ['Send payment from wallet']);
      if (outcome === 'unread') assert.deepEqual(h.buttons(), [CHECK]);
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

  test(`${entry} page: a definite wallet refusal keeps today's report and leaves no warning`, async () => {
    for (const code of ['broadcast_rejected', 'user_rejected', 'eb_persist_failed', 'held_for_review']) {
      const shared = tabStorage(), h = open({ auto, shared, wallet: () => refusal(code) });
      await h.start();
      await h.click('Send payment from wallet');
      assert.deepEqual(h.reports(), [{ token: 'TEST', walletError: `TEST ${code}`, walletErrorCode: code }]);
      assert.match(h.log(), /The operator refused this attempt at its transfer, so it was not sent/);
      assert.doesNotMatch(h.text() + h.log(), /may have been sent|may have sent/);
      assert.deepEqual(shared.keys(), []);
    }
  });
}

test('the pinned wallet is not asked when this browser cannot remember the payment', async () => {
  const blocked = { getItem: () => null, setItem() { throw new Error('TEST quota'); }, removeItem() {} };
  const h = open({ auto: false, shared: blocked, evidence: {}, wallet: () => unknownOutcome });
  await h.start();
  await h.click('Send payment from wallet');
  assert.equal(h.wallet.length, 0);
  assert.match(h.log(), /could not record the payment, so the wallet was not asked\. Nothing was sent\./);
});

test('a refused second attempt does not remove the note of an earlier one', async () => {
  const shared = tabStorage(), stale = open({ auto: false, shared, wallet: () => refusal('busy') });
  await stale.start();
  const sent = open({ auto: false, shared, wallet: () => unknownOutcome });
  await sent.start();
  await sent.click('Send payment from wallet');
  await stale.click('Send payment from wallet');
  checkWarning(stale, false);
});

test('a wallet without its own records leaves a note only for an unknown outcome', async () => {
  const profile = { profile: 'simulated-loopback', network: 'TEST', evidenceMode: 'simulated-fixture', methods: ['sendTransaction'] };
  for (const [answer, notes] of [[unknownOutcome, ['dacs:payment:TEST']], [refusal('user_rejected'), []], [{ success: true, data: { hash: HASH } }, []]]) {
    const shared = tabStorage(), h = open({ auto: false, shared, profile, evidence: {}, domain: { mode: 'simulated-fixture', network: 'TEST' }, wallet: () => { assert.deepEqual(shared.keys(), []); return answer; } });
    await h.start();
    await h.click('Send payment from wallet');
    assert.deepEqual(shared.keys(), notes);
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
