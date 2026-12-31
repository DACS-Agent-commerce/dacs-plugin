// What the purchase page shows, offers and reports for a payment that may have been sent, on the default and the
// automatic entry, in the page that sent it and in any page opened later.
import { unsignedAgreement } from './helpers/unsigned-agreement.mjs';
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
// The page adds how to check again only where it shows that button; the report to the server never names it.
const UNKNOWN_NOTE = `Payment outcome unknown: the wallet may have sent transaction ${HASH}. It was not retried. Do not start another payment. Keep your order number: TEST.`;
const UNKNOWN = `${UNKNOWN_NOTE} Use “Re-check DACS steps” to check again.`;
const PAYMENT_UNKNOWN = 'Payment status: unknown. Do not pay again. You can ask to cancel; the cancel checks the wallet once more.';
const PAYMENT_UNKNOWN_SHORT = 'Payment status: unknown. Do not pay again.';
const NOT_SENT = 'The price was not sent to the seller. Recording the order may already have cost storage and network fees. You can ask to cancel this purchase. Keep your order number: TEST.';
const NOT_SENT_TERMS = 'The price was not sent to the seller. Recording the order may already have cost storage and network fees. This payment has the same terms as a cancelled payment. You can ask to cancel this purchase. Keep your order number: TEST.';
const NOT_SENT_CANCELLED = 'This purchase was cancelled. The price was not sent to the seller. Recording the order may already have cost storage and network fees. Keep your order number: TEST.';
const STOPPED_UNCLEAR = 'Your wallet stopped with an error. This payment may have been sent. Do not pay again. Keep your order number: TEST.';
const PROTOCOL_NEXT = 'Separately approve the exact native DEM debit.';
const LANE = '["pay","TEST",7]';
const FORBIDDEN = /refused this attempt|not sent|was refused|rejected|prepare it again|cancel_wallet_handoff|TEST-next|Send payment from wallet|Approve exact terms/;
const unknownOutcome = { success: false, data: { hash: HASH, nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } };
const refusal = (code, message = `TEST ${code}`, data = null) => ({ success: false, data, error: { code, message } });
const emptyHistory = (lane = LANE, hash = null, records = []) => ({ success: true, data: { lane, hash, records } });
const historyOf = (kinds, { lane = LANE, hash = null } = {}) => emptyHistory(lane, hash, kinds.map((kind) => ({ kind })));
const walletWithHistory = (sendReply, historyReply = () => emptyHistory()) => (req) => (req.method === 'readEffectHistory' ? historyReply(req) : typeof sendReply === 'function' ? sendReply(req) : sendReply);
const reportView = (status, { evidence = NATIVE, verification = null, paymentStatus } = {}) => (_body, enrich) => ({
  ok: true, data: enrich({ status, ...evidence, ...(verification !== undefined ? { verification } : {}), ...(paymentStatus ? { paymentStatus } : {}) }),
});
const autoView = (status, verification, { evidence = NATIVE } = {}) => (_body, enrich) => ({
  ok: true, data: enrich({ status, ...evidence, verification, poll: { pending: false, afterMs: 1000 } }),
});
const DIRECT_NO_TX = reportView('payment_handoff', { verification: { outcome: 'no_transaction_reported' }, paymentStatus: PAYMENT_UNKNOWN });
const UNCERTAIN = reportView('payment_uncertain', { verification: null, paymentStatus: PAYMENT_UNKNOWN });
const AUTO_NOT_BROADCAST = autoView('payment_handoff', { outcome: 'not_broadcast', detail: 'buyer nonce unchanged since handoff' });
const AUTO_HASH_REQUIRED = autoView('payment_uncertain', { outcome: 'hash_required' });
const handoffs = (h) => h.requests.filter(({ path }) => /\/(approve|handoff)$/.test(path)).length;

// `status` is what the server answers from the report on, and `wallet` answers each request the page makes. `nonce` is the payment's.
function open({ status = 'payment_handoff', initial = 'approved', initialView = {}, handoffView = {}, evidence = NATIVE, wallet, report, recheck, profile = PINNED, nonce = 7, ...options }) {
  const view = { evidence: { ...evidence.evidence, next: 'TEST-next' } };
  const h = portalHarness({ status: initial, ...view, ...initialView }, async (path, _body, enrich) => {
    if (path.endsWith('/handoff')) return { ok: true, data: { ...enrich({ status: 'payment_handoff', ...view, ...handoffView }), payload: enrich.payment({ nonce }) } };
    if (path.endsWith('/report') && report) return report(_body, enrich);
    if ((path.endsWith('/auto/recheck') || path.endsWith('/protocol/recheck')) && recheck) return recheck(_body, enrich);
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
// The page and its log name the re-check button only while the page shows it.
function checkNamed(h) {
  if (!h.buttons().includes('Re-check DACS steps')) assert.doesNotMatch(h.text() + h.log(), /“Re-check DACS steps”/);
}
function checkWarning(h, auto, hash = HASH) {
  assert.ok(h.text().includes((auto ? UNKNOWN : UNKNOWN_NOTE).replace(HASH, hash)), h.text());
  checkNamed(h);
  assert.doesNotMatch(h.text() + h.log(), FORBIDDEN);
  assert.deepEqual(h.buttons(), recheck(auto));
}
function checkProven(h, auto, expected, { buttons = recheck(auto), raw, readCount = 1 } = {}) {
  const text = h.text(), log = h.log();
  assert.equal(text.split(expected).length - 1, 1, text);
  assert.ok(!text.includes(PAYMENT_UNKNOWN) && !log.includes(PAYMENT_UNKNOWN), `${text}\n${log}`);
  assert.doesNotMatch(text + log, /may have been sent|may have sent|operator refused|refused this attempt|Do not pay again|Do not start another payment|TEST-next|Send payment from wallet|Approve exact terms/);
  if (raw) assert.ok(!(text + log).includes(raw), `${text}\n${log}`);
  assert.deepEqual(h.buttons(), buttons);
  assert.deepEqual(h.shared.notes(), []);
  const reads = h.wallet.filter((r) => r.method === 'readEffectHistory');
  assert.equal(reads.length, readCount);
  if (readCount === 1) assert.equal(reads[0].params[0].lane, LANE);
  assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length, 1);
}
function checkUnclear(h, auto, { buttons = ['Check this payment in your wallet', 'Re-check DACS steps'], note = { nonce: 7, txHash: null }, paymentStatus = false } = {}) {
  const text = h.text(), log = h.log();
  assert.match(text, /This payment may have been sent/);
  if (paymentStatus) assert.ok(text.includes(PAYMENT_UNKNOWN), text);
  assert.ok(log.includes(STOPPED_UNCLEAR), log);
  assert.doesNotMatch(text + log, /The price was not sent|Nothing was sent|Nothing was paid|not broadcast|refused this attempt|operator refused|Send payment from wallet|Approve exact terms/);
  assert.deepEqual(h.buttons(), buttons);
  assert.deepEqual(JSON.parse(h.shared.getItem('dacs:payment:TEST')), note);
}

test('default page: a check that runs out of time names the re-check button only where the page shows it, and then shows one', async () => {
  const names = (h) => h.log().split(/Use “Re-check DACS steps” to (?:look again|continue)\./).length - 1;
  for (const evidence of [NATIVE, {}]) for (const status of ['broadcast_reported', 'payment_uncertain', 'cancelled']) for (const paused of [false, true]) {
    const label = JSON.stringify([evidence, status, paused]), open_ = evidence === NATIVE && status !== 'cancelled';
    const pending = { status, evidence: evidence.evidence, writesSuspended: paused, poll: { pending: true, afterMs: 1000 } };
    const h = open({ auto: false, evidence, wallet: () => ({ success: true, data: { hash: HASH, nonce: 7 } }), report: (_body, enrich) => ({ ok: true, data: enrich(pending) }) });
    let waiting = null;
    h.context.recheckPurchase = async (id, token, { onPending }) => {
      const view = await h.context.api('/portal/api/purchase/TEST/report', {});
      onPending(view);
      waiting = [h.buttons(), names(h)];
      return { ...view, poll: { pending: true, deadlineReached: true } };
    };
    await h.start();
    await h.click('Send payment from wallet');
    assert.deepEqual(waiting, [open_ ? ['Re-check DACS steps'] : [], 0], label);
    // The time limit always leaves the click on the page, once, and the text that names it.
    assert.deepEqual(h.buttons(), ['Re-check DACS steps'], label);
    if (paused) {
      assert.match(h.log(), /The check reached its time limit\./, label);
      assert.match(h.log(), /Use “Re-check DACS steps” to continue\./, label);
      assert.doesNotMatch(h.log(), /Still checking|server keeps checking/i, label);
    } else {
      assert.match(h.log(), /Still checking the DACS steps\. The server keeps checking\./, label);
      assert.match(h.log(), /Use “Re-check DACS steps” to look again\./, label);
    }
    assert.doesNotMatch(h.log(), /Nothing was resent/, label);
    assert.equal(names(h), 1, h.log());
    assert.equal(h.text().includes('was paused while writes were stopped'), open_ && paused, label);
    assert.equal(h.wallet.length, 1, label);
  }
});

test('an explicit resume at the polling deadline shows a check in progress on both pages', async () => {
  for (const auto of [false, true]) {
    const initialView = { writesSuspended: true, sellerSuspension: { id: 'TEST-pause' } };
    const h = open({ auto, initial: 'payment_uncertain', initialView, wallet: () => unknownOutcome });
    const resumes = [];
    h.context.recheckPurchase = async (id, token, options) => {
      resumes.push([options.resume, options.resumeSuspensionId]);
      const view = await h.context.api('/portal/api/purchase/TEST/view', {});
      return { ...view, poll: { pending: true, deadlineReached: true } };
    };
    await h.start();
    assert.match(h.text(), /Checking this payment was paused/);
    await h.click('Re-check DACS steps');
    assert.deepEqual(resumes, [[true, 'TEST-pause']]);
    assert.match(h.text(), /Checking this payment is in progress/);
    assert.doesNotMatch(h.text() + h.log(), /Checking this payment was paused/);
    assert.deepEqual(h.buttons(), ['Re-check DACS steps']);
    assert.deepEqual([h.wallet, handoffs(h)], [[], 0]);
  }
});

test('default page: a continued check answered with a running pause shows it as in progress', async () => {
  const initialView = { writesSuspended: false, sellerSuspension: { id: 'TEST-pause' } };
  const h = open({ auto: false, initial: 'payment_uncertain', initialView, wallet: () => unknownOutcome });
  const resumes = [];
  h.context.recheckPurchase = async (id, token, options) => {
    resumes.push([options.resume, options.resumeSuspensionId]);
    const view = await h.context.api('/portal/api/purchase/TEST/view', {});
    return { ...view, writesSuspended: true, poll: { pending: true, deadlineReached: true } };
  };
  await h.start();
  await h.click('Re-check DACS steps');
  assert.deepEqual(resumes, [[true, 'TEST-pause']]);
  assert.match(h.text(), /Checking this payment is in progress/);
  assert.doesNotMatch(h.text() + h.log(), /Checking this payment was paused|The check reached its time limit\./);
  assert.match(h.log(), /The server keeps checking\. Use “Re-check DACS steps” to look again\./);
  assert.deepEqual(h.buttons(), ['Re-check DACS steps']);
  assert.deepEqual([h.wallet, handoffs(h)], [[], 0]);
});

test('default page: a timeout before any server answer reports an unknown state instead of claiming the server is checking', async () => {
  for (const [initial, initialView, started] of [
    ['payment_uncertain', {}, true],
    ['payment_uncertain', { writesSuspended: true, sellerSuspension: { id: 'TEST-pause' } }, true],
    ['payment_handoff', { writesSuspended: true, paymentNotSent: true }, false],
  ]) {
    const h = open({ auto: false, initial, initialView, wallet: () => unknownOutcome });
    h.context.recheckPurchase = async () => ({ poll: { pending: true, deadlineReached: true } });
    await h.start();
    await h.click('Re-check DACS steps');
    const label = JSON.stringify({ initial, initialView, started });
    assert.match(h.log(), /The check timed out before any answer\. The page does not know the state\./, label);
    assert.doesNotMatch(h.log(), /Still checking|server keeps checking/i, label);
    assert.doesNotMatch(h.text(), /Checking this payment is in progress/i, label);
    assert.equal(h.log().includes('Do not pay again.'), started, label);
    assert.deepEqual(h.buttons().filter((b) => b === 'Re-check DACS steps'), ['Re-check DACS steps'], label);
    assert.deepEqual([h.wallet, handoffs(h)], [[], 0], label);
  }
});

test('the paused payment message is reserved for an open payment outcome', async () => {
  for (const auto of [false, true]) for (const initial of ['approved', 'payment_handoff']) {
    const initialView = { writesSuspended: true, paymentNotSent: initial === 'payment_handoff' };
    const h = open({ auto, initial, initialView, wallet: () => unknownOutcome });
    await h.start();
    if (initial === 'approved') {
      h.shared.setItem('dacs:payment:TEST', JSON.stringify({ nonce: 7, txHash: null }));
      await h.click('Send payment from wallet');
      assert.match(h.text(), /This payment may have been sent/);
    } else assert.match(h.text(), /The price was not sent to the seller/);
    assert.doesNotMatch(h.text(), /Checking this payment was paused|Send payment from wallet/);
    assert.equal(h.buttons().filter((button) => button === 'Re-check DACS steps').length, 1);
    assert.deepEqual([h.wallet, handoffs(h)], [[], 0]);
  }
});

test('default page: the text of an unknown outcome is logged before a pending report is followed up and names no button, in either order of the two reports', async () => {
  // A payment without the DACS protocol sends its hash and its error on their own, and either answer can be the pending one.
  for (const [evidence, first] of [[NATIVE, 'walletError'], [{}, 'txHash'], [{}, 'walletError']]) for (const ends of ['settled_verified', 'broadcast_reported', 'refused', 'time']) {
    const label = JSON.stringify([evidence, first, ends]), answer = (status, more = {}) => ({ status, evidence: evidence.evidence ?? {}, ...more });
    const h = open({ auto: false, evidence, wallet: () => unknownOutcome, report: (body, enrich) => ({ ok: true,
      data: enrich(answer('payment_uncertain', first in body ? { poll: { pending: true, afterMs: 1000 } } : {})) }) });
    let logged = null;
    h.context.recheckPurchase = async () => {
      logged = h.log();
      if (ends === 'refused') throw Object.assign(new Error('TEST the node is away'), { code: 'TEST-away' });
      const view = await h.context.api('/portal/api/purchase/TEST/view', {});
      return { ...view, status: ends === 'time' ? 'payment_uncertain' : ends, poll: ends === 'time' ? { pending: true, deadlineReached: true } : { pending: false } };
    };
    await h.start();
    await h.click('Send payment from wallet');
    assert.ok(logged?.includes(UNKNOWN_NOTE), `${label}: ${logged}`);
    assert.doesNotMatch(logged, /“Re-check DACS steps”/, label);
    assert.equal(h.log().split(UNKNOWN_NOTE).length - 1, 1, `${label}: ${h.log()}`);
    assert.equal(h.log().includes('Use “Re-check DACS steps” to look again.'), ends === 'time', label);
    checkNamed(h);
    assert.equal(h.wallet.length, 1, label);
  }
});

for (const auto of [false, true]) {
  const entry = auto ? 'automatic' : 'default';

  test(`${entry} page: an unknown payment outcome shows the hash and no payment action, whatever the server answers`, async () => {
    for (const status of ['payment_handoff', 'cancelled', 'approved']) for (const evidence of [NATIVE, {}]) {
      const h = open({ auto, status, evidence, wallet: () => unknownOutcome });
      await h.start();
      await h.click('Send payment from wallet');
      checkWarning(h, (auto && status !== 'cancelled') || (evidence === NATIVE && status === 'payment_handoff'));
      const native = evidence === NATIVE;
      assert.deepEqual(h.reports(), [...(native ? [] : [{ token: 'TEST', txHash: HASH }]),
        { token: 'TEST', walletError: UNKNOWN_NOTE, ...(native && { txHash: HASH }), ...(native && auto && { walletErrorCode: 'outcome_unknown' }) }]);
      assert.equal(h.wallet.length, 1);
    }
  });

  test(`${entry} page: every unknown answer of the testnet wallet itself is shown with its hash, kept and never paid again`, async (t) => {
    for (const [name, arrange] of UNKNOWN_PAYMENTS) {
      const w = await transactionWallet(t, 'pay'), shared = tabStorage(), methods = [];
      arrange(w);
      // The page's requests are answered by the running wallet, not by a written answer.
      const wallet = ({ method }) => { methods.push(method); return w.send(); };
      // The page hands out the payment that this wallet sends, so both have one nonce.
      const { nonce } = w.request.content, h = open({ auto, shared, wallet, nonce });
      await h.start();
      const [pay] = h.document.getElementById('flow').querySelectorAll('button').filter((button) => button.text === 'Send payment from wallet');
      await pay.fire('click');
      const { hash } = w.signed, posts = w.posts.length;
      checkWarning(h, true, hash);
      assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), { nonce, txHash: hash }, name);
      await pay.fire('click');
      const later = open({ auto, shared, initial: 'payment_handoff', wallet });
      await later.start();
      checkWarning(later, true, hash);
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
    checkWarning(h, true);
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
      assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: HASH }, { token: 'TEST', walletError: UNKNOWN_NOTE }]);
      checkWarning(h, auto);
      assert.match(h.log(), /The wallet result could not be reported to the server\./);
    }
  });

  test(`${entry} page: a later tab still shows an unknown payment and offers no payment action`, async () => {
    const shared = tabStorage(), sent = open({ auto, shared, wallet: () => unknownOutcome });
    await sent.start();
    await sent.click('Send payment from wallet');
    for (const initial of ['approved', 'payment_handoff', 'awaiting_approval', 'cancelled', 'expired']) for (const evidence of [NATIVE, {}]) {
      const h = open({ auto, shared, initial, evidence });
      await h.start();
      assert.ok(h.text().includes((auto || evidence === NATIVE) && initial === 'payment_handoff' ? UNKNOWN : UNKNOWN_NOTE), h.text());
      checkNamed(h);
      assert.doesNotMatch(h.text(), FORBIDDEN);
      assert.deepEqual(h.buttons(), recheck((auto || evidence === NATIVE) && initial === 'payment_handoff'), initial);
    }
    const uncertain = open({ auto, shared, initial: 'payment_uncertain', evidence: {} });
    await uncertain.start();
    assert.ok(uncertain.text().includes(auto ? UNKNOWN : UNKNOWN_NOTE));
    checkNamed(uncertain);
    // Once the server knows the outcome, or before any payment, the note is not shown.
    for (const initial of ['settled_verified', 'broadcast_reported', 'payment_failed', 'payment_mismatch', 'agreement_pending']) {
      const known = open({ auto, shared, initial, evidence: {} });
      await known.start();
      assert.ok(!known.text().includes(UNKNOWN_NOTE), initial);
    }
  });

  test(`${entry} page: a re-check button that the next answer takes away is no longer named`, async () => {
    const shared = tabStorage();
    shared.setItem('dacs:payment:TEST', JSON.stringify({ nonce: 7, txHash: HASH }));
    const h = open({ auto, shared, initial: 'payment_handoff', recheck: autoView('cancelled', null) });
    await h.start();
    checkWarning(h, true);
    await h.click('Re-check DACS steps');
    checkWarning(h, false);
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
      checkNamed(h);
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
      assert.deepEqual(tabs.map(handoffs).sort(), [0, 1]);
      assert.equal(tabs[0].wallet.length + tabs[1].wallet.length, 1);
      assert.equal(second.wallet.length, 0);
      assert.match(second.log(), /already have been sent, or another tab is asking a wallet for it\./);
      assert.match(second.log(), CANNOT_TELL);
      assert.doesNotMatch(second.log(), /not asked again|try again/i);
      assert.match(second.text(), /This payment may have been sent/);
      assert.doesNotMatch(second.text() + second.log(), FORBIDDEN);
      assert.deepEqual(second.reports(), []);
      // While the first tab is still asking, the second one does not read the wallet's record either.
      await second.click('Check this payment in your wallet');
      assert.equal(second.wallet.length, 0);
      answered.resolve(unknownOutcome);
      await Promise.all(clicks);
      assert.deepEqual(tabs.map(handoffs).sort(), [0, 1]);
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
      assert.deepEqual(h.buttons(), ['Check this payment in your wallet', 'Re-check DACS steps'], code);
      assert.doesNotMatch(h.log(), /refused this attempt|not sent/, code);
      assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: null });
    }
  });

  test(`${entry} page: a definite wallet refusal says that nothing was sent and offers no payment`, async () => {
    for (const [code, data, report] of [
      ['user_rejected', null, undefined],
      ['held_for_review', null, undefined],
      ['user_rejected', { lane: LANE, state: 'held' }, DIRECT_NO_TX],
      ['user_rejected', { lane: LANE }, UNCERTAIN],
    ]) {
      const shared = tabStorage(), h = open({ auto, shared, report, wallet: walletWithHistory(refusal(code, `TEST ${code}`, data)) });
      await h.start();
      await h.click('Send payment from wallet');
      assert.deepEqual(h.reports(), [{ token: 'TEST', walletError: `TEST ${code}`, walletErrorCode: code }]);
      checkProven(h, auto, NOT_SENT, { raw: `TEST ${code}` });
      assert.doesNotMatch(h.text() + h.log(), /same terms as a cancelled/);
    }
    // Without a readable empty wallet record, or with any data.state other than held, even user_rejected keeps the warning.
    for (const [sendReply, historyReply] of [
      [refusal('user_rejected'), () => refusal('locked')],
      [refusal('user_rejected', 'TEST user_rejected', { lane: LANE, state: 'withheld' }), () => emptyHistory()],
      [refusal('user_rejected', 'TEST user_rejected', { lane: LANE, state: 'unknown' }), () => emptyHistory()],
      [refusal('user_rejected', 'TEST user_rejected', { lane: LANE, state: null }), () => emptyHistory()],
    ]) {
      const shared = tabStorage(), h = open({ auto, shared, report: DIRECT_NO_TX, wallet: walletWithHistory(sendReply, historyReply) });
      await h.start();
      await h.click('Send payment from wallet');
      checkUnclear(h, auto, { paymentStatus: true });
    }
  });

  test(`${entry} page: a fresh empty history proves a stop before transmission`, async () => {
    for (const code of ['upstream_unavailable', 'stale_plan', 'network_binding_unavailable', 'writes_stopped', 'stop_check_timeout', 'tp1_authority_timeout', 'sdk_error']) {
      const shared = tabStorage(), h = open({ auto, shared, report: UNCERTAIN, wallet: walletWithHistory(refusal(code, `TEST ${code}`, { lane: LANE, state: 'held' })) });
      await h.start();
      await h.click('Send payment from wallet');
      assert.deepEqual(h.reports(), [{ token: 'TEST', walletError: `TEST ${code}`, walletErrorCode: code }]);
      checkProven(h, auto, NOT_SENT, { raw: `TEST ${code}` });
    }
  });

  test(`${entry} page: an inconclusive or non-empty history keeps the warning`, async () => {
    const raw = 'TEST upstream_unavailable; it was not broadcast';
    const cases = [
      ['missing data', () => ({ success: true })],
      ['refusal', () => refusal('locked')],
      ['throw', () => { throw new Error('TEST read failed'); }],
      ['non-array records', () => ({ success: true, data: { lane: LANE, hash: null, records: '[]' } })],
      ['missing records', () => ({ success: true, data: { lane: LANE, hash: null } })],
      ['wrong id', () => emptyHistory('["pay","OTHER",7]')],
      ['wrong nonce', () => emptyHistory('["pay","TEST",8]')],
      ['hash on empty list', () => emptyHistory(LANE, HASH, [])],
      ['non-hex hash on empty list', () => emptyHistory(LANE, 'not-a-hex-hash', [])],
      ['txHash field on empty list', () => ({ success: true, data: { lane: LANE, hash: null, txHash: HASH, records: [] } })],
      ['signing-started', () => historyOf(['signing-started'])],
      ['signed', () => historyOf(['signed'])],
      ['signed then signed-held', () => historyOf(['signed', 'signed-held'])],
      ['signed then confirm-withheld', () => historyOf(['signed', 'confirm-started', 'confirm-withheld'])],
      ['signed then confirm-started', () => historyOf(['signed', 'confirm-started'])],
      ['signed then confirm-acknowledged', () => historyOf(['signed', 'confirm-started', 'confirm-acknowledged'])],
    ];
    for (const [label, historyReply] of cases) {
      const shared = tabStorage(), h = open({ auto, shared, report: UNCERTAIN, wallet: walletWithHistory(refusal('upstream_unavailable', raw), historyReply) });
      await h.start();
      await h.click('Send payment from wallet');
      assert.deepEqual(h.reports(), [{ token: 'TEST', walletError: raw, walletErrorCode: 'upstream_unavailable' }], label);
      checkUnclear(h, auto, { paymentStatus: true });
      assert.equal(h.wallet.filter((r) => r.method === 'readEffectHistory').length, 1, label);
    }
    // A second tab with a started signature leaves a record in this lane, so even a decline keeps the warning.
    for (const code of ['user_rejected', 'held_for_review']) {
      const shared = tabStorage(), h = open({ auto, shared, report: DIRECT_NO_TX, wallet: walletWithHistory(refusal(code), () => historyOf(['signing-started'])) });
      await h.start();
      await h.click('Send payment from wallet');
      checkUnclear(h, auto, { paymentStatus: true });
    }
    // Busy needs the server's direct report answer as well as an empty history.
    const shared = tabStorage(), h = open({ auto, shared, report: UNCERTAIN, wallet: walletWithHistory(refusal('busy')) });
    await h.start();
    await h.click('Send payment from wallet');
    checkUnclear(h, auto, { paymentStatus: true });
  });

  test(`${entry} page: a locked wallet, a changed payload or a failed save keeps the warning, whatever the server answers`, async () => {
    const neverProves = ['locked', 'payload_mismatch', 'tp1_fence_timeout', 'eb_persist_failed', 'eb_durability_unavailable', 'eb_indexeddb_unavailable', 'eb_web_locks_unavailable'];
    for (const code of neverProves) {
      for (const historyReply of [() => emptyHistory(), ...(code === 'locked' ? [() => refusal('locked')] : [])]) {
        for (const report of [DIRECT_NO_TX, reportView('payment_handoff', { verification: null }), UNCERTAIN]) {
          const shared = tabStorage(), h = open({ auto, shared, report, wallet: walletWithHistory(refusal(code, `TEST ${code}`, { lane: LANE, state: 'held' }), historyReply) });
          await h.start();
          await h.click('Send payment from wallet');
          checkUnclear(h, auto);
        }
      }
    }
  });

  test(`${entry} page: only the direct report with an empty history proves busy stopped, and existing hashes or other statuses block proof`, async () => {
    const ok = open({ auto, shared: tabStorage(), report: DIRECT_NO_TX, wallet: walletWithHistory(refusal('busy')) });
    await ok.start();
    await ok.click('Send payment from wallet');
    checkProven(ok, auto, NOT_SENT, { raw: 'TEST busy' });

    for (const [, report, historyReply] of [
      ['handoff null verification', reportView('payment_handoff', { verification: null }), () => emptyHistory()],
      ['uncertain with outcome', reportView('payment_uncertain', { verification: { outcome: 'no_transaction_reported' }, paymentStatus: PAYMENT_UNKNOWN }), () => emptyHistory()],
      ['refused history with direct reply', DIRECT_NO_TX, () => refusal('locked')],
      ['signing-started with direct reply', DIRECT_NO_TX, () => historyOf(['signing-started'])],
      ['confirm-started with direct reply', DIRECT_NO_TX, () => historyOf(['signed', 'confirm-started'])],
      ['empty history with hash and direct reply', DIRECT_NO_TX, () => emptyHistory(LANE, HASH, [])],
      ['reported hash in direct reply', reportView('payment_handoff', { evidence: { evidence: { ...NATIVE.evidence, reportedTxHash: HASH } }, verification: { outcome: 'no_transaction_reported' }, paymentStatus: PAYMENT_UNKNOWN }), () => emptyHistory()],
    ]) {
      const h = open({ auto, shared: tabStorage(), report, wallet: walletWithHistory(refusal('busy'), historyReply) });
      await h.start();
      await h.click('Send payment from wallet');
      checkUnclear(h, auto);
    }

    // If another tab writes a note with a known hash or another nonce before the direct report answers, that note is never cleared.
    for (const otherNote of [{ nonce: 7, txHash: HASH }, { nonce: 8, txHash: null }]) {
      const shared = tabStorage();
      const raced = open({ auto, shared, wallet: walletWithHistory(refusal('busy')), report: (_body, enrich) => {
        shared.setItem('dacs:payment:TEST', JSON.stringify(otherNote));
        return DIRECT_NO_TX(_body, enrich);
      } });
      await raced.start();
      await raced.click('Send payment from wallet');
      assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), otherNote);
      assert.doesNotMatch(raced.text() + raced.log(), /The price was not sent|Nothing was sent|Nothing was paid/);
      if (otherNote.txHash) assert.ok(raced.text().includes(UNKNOWN), raced.text());
      else assert.match(raced.text(), /This payment may have been sent/);
    }

    // A report moving to broadcast_reported, a handoff that already carried a reported hash, or a wallet refusal carrying a hash all block proof.
    const broadcast = open({ auto, shared: tabStorage(), report: reportView('broadcast_reported', { verification: null }), wallet: walletWithHistory(refusal('user_rejected')) });
    await broadcast.start();
    await broadcast.click('Send payment from wallet');
    assert.doesNotMatch(broadcast.text() + broadcast.log(), /The price was not sent|Nothing was sent|Nothing was paid/);
    assert.ok(broadcast.log().includes(STOPPED_UNCLEAR));

    const blocked = open({ auto, shared: tabStorage(), handoffView: { evidence: { ...NATIVE.evidence, reportedTxHash: HASH } }, report: DIRECT_NO_TX,
      wallet: walletWithHistory(refusal('user_rejected')) });
    await blocked.start();
    await blocked.click('Send payment from wallet');
    checkUnclear(blocked, auto, { paymentStatus: true });

    const withHash = open({ auto, shared: tabStorage(), report: DIRECT_NO_TX,
      wallet: walletWithHistory(refusal('user_rejected', 'TEST user_rejected', { lane: LANE, state: 'held', hash: HASH })) });
    await withHash.start();
    await withHash.click('Send payment from wallet');
    checkUnclear(withHash, auto, { paymentStatus: true });
  });

  test(`${entry} page: unknown outcomes and hashes survive a direct no-transaction reply`, async () => {
    for (const reply of [
      { success: false, data: { nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } },
      unknownOutcome,
    ]) {
      const shared = tabStorage(), h = open({ auto, shared, report: DIRECT_NO_TX, wallet: () => reply });
      await h.start();
      await h.click('Send payment from wallet');
      const expectedHash = reply.data.hash ?? 'unknown';
      const expectedText = UNKNOWN.replace(HASH, expectedHash), expectedReport = UNKNOWN_NOTE.replace(HASH, expectedHash);
      if (reply.data.hash) checkWarning(h, true, HASH);
      else {
        assert.match(h.text(), /This payment may have been sent/);
        assert.ok(h.text().includes(PAYMENT_UNKNOWN), h.text());
        assert.deepEqual(h.buttons(), ['Check this payment in your wallet', 'Re-check DACS steps']);
        if (!auto) assert.ok(h.log().includes(expectedText), h.log());
      }
      assert.deepEqual(h.reports(), [{ token: 'TEST', walletError: expectedReport, ...(reply.data.hash && { txHash: HASH }), ...(auto && { walletErrorCode: 'outcome_unknown' }) }]);
      assert.equal(h.wallet.length, 1);
      assert.ok(!h.log().includes(STOPPED_UNCLEAR));
      assert.doesNotMatch(h.text() + h.log(), /The price was not sent|Nothing was sent|Nothing was paid/);
      assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: reply.data.hash ?? null });
    }
    const working = tabLocks({}), failing = { request: async (name, ...rest) => {
      const answer = await working.request(name, ...rest);
      if (!name.endsWith(':check')) throw new Error('TEST lock lost');
      return answer;
    } };
    const shared = tabStorage(), h = open({ auto, shared, locks: failing, report: DIRECT_NO_TX, wallet: () => ({ success: true, data: { hash: HASH, nonce: 7 } }) });
    await h.start();
    await h.click('Send payment from wallet');
    assert.equal(h.wallet.length, 1);
    assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: HASH });
    checkWarning(h, true);
  });

  test(`${entry} page: a later outcome or recheck proves nothing`, async () => {
    const viewOnly = open({ auto, initial: 'payment_handoff', initialView: { verification: { outcome: 'no_transaction_reported' }, paymentStatus: PAYMENT_UNKNOWN } });
    await viewOnly.start();
    assert.ok(viewOnly.text().includes(PAYMENT_UNKNOWN), viewOnly.text());
    assert.doesNotMatch(viewOnly.text(), /The price was not sent|Nothing was sent|Nothing was paid/);
    assert.equal(viewOnly.wallet.length, 0);
    assert.deepEqual(viewOnly.reports(), []);

    const shared = tabStorage();
    shared.setItem('dacs:payment:TEST', JSON.stringify({ nonce: 7, txHash: null }));
    const noted = open({ auto, shared, initial: 'payment_handoff', initialView: { verification: { outcome: 'no_transaction_reported' }, paymentStatus: PAYMENT_UNKNOWN },
      wallet: () => emptyHistory() });
    await noted.start();
    assert.match(noted.text(), /This payment may have been sent/);
    assert.ok(noted.text().includes(PAYMENT_UNKNOWN));
    await noted.click('Check this payment in your wallet');
    assert.match(noted.log(), /has no record of this payment, .* Use “Re-check DACS steps” to check again\./);
    assert.match(noted.text(), /This payment may have been sent/);
    assert.doesNotMatch(noted.text(), /The price was not sent|Nothing was sent|Nothing was paid/);
    assert.deepEqual(noted.reports(), []);

    // A recheck returning the real route's not_broadcast or hash_required after an unclear refusal never creates proof and keeps the warning.
    for (const [label, recheckReply] of [['not_broadcast', AUTO_NOT_BROADCAST], ['hash_required', AUTO_HASH_REQUIRED]]) {
      const unclear = open({ auto, shared: tabStorage(), report: UNCERTAIN, recheck: recheckReply,
        wallet: walletWithHistory(refusal('upstream_unavailable'), () => refusal('locked')) });
      await unclear.start();
      await unclear.click('Send payment from wallet');
      checkUnclear(unclear, auto, { paymentStatus: true });
      if (auto) {
        await unclear.click('Re-check DACS steps');
        assert.match(unclear.text(), /This payment may have been sent/, label);
        assert.doesNotMatch(unclear.text(), /The price was not sent|Nothing was sent|Nothing was paid/, label);
      }
    }
  });

  test(`${entry} page: a non-native refusal keeps its original path`, async () => {
    const shared = tabStorage(), h = open({ auto, shared, evidence: {},
      report: reportView('payment_handoff', { evidence: {}, verification: { outcome: 'no_transaction_reported' } }),
      wallet: walletWithHistory(refusal('upstream_unavailable')) });
    await h.start();
    await h.click('Send payment from wallet');
    assert.equal(h.wallet.length, 1);
    assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: null });
    assert.match(h.text(), /This payment may have been sent/);
    assert.ok(h.log().includes(auto ? 'Checking purchase state. Nothing is signed or resent.' : 'TEST upstream_unavailable'), h.log());
    assert.ok(!h.log().includes(STOPPED_UNCLEAR));
    assert.doesNotMatch(h.text() + h.log(), /The price was not sent|Nothing was sent|Nothing was paid/);
    assert.deepEqual(h.reports(), [{ token: 'TEST', walletError: 'TEST upstream_unavailable' }]);
  });

  test(`${entry} page: a payment with a cancelled payment's terms names that reason`, async () => {
    const shared = tabStorage(), h = open({ auto, shared, report: reportView('payment_handoff', { verification: null }),
      wallet: walletWithHistory(refusal('payment_cancelled')) });
    await h.start();
    await h.click('Send payment from wallet');
    checkProven(h, auto, NOT_SENT_TERMS, { raw: 'TEST payment_cancelled' });
    assert.ok(!h.text().includes(NOT_SENT));
  });

  test(`${entry} page: after the operator's cancel the page names the purchase as cancelled and offers no payment`, async () => {
    for (const code of ['payment_cancelled', 'relay_access_denied']) {
      const shared = tabStorage(), storage = tabStorage();
      const h = open({ auto, shared, storage, report: reportView('cancelled', { verification: null }), wallet: walletWithHistory(refusal(code)) });
      await h.start();
      await h.click('Send payment from wallet');
      checkProven(h, auto, NOT_SENT_CANCELLED, { buttons: [], raw: `TEST ${code}` });
      const reloaded = open({ auto, shared, storage, initial: 'cancelled', wallet: walletWithHistory(refusal(code)) });
      await reloaded.start();
      assert.doesNotMatch(reloaded.text(), /The price was not sent|Nothing was sent|Nothing was paid|Send payment from wallet/);
      assert.equal(h.wallet.filter((r) => r.method === 'sendTransaction').length + reloaded.wallet.length, 1);

      for (const kinds of [['signing-started'], ['signed', 'confirm-started']]) {
        const kept = open({ auto, shared: tabStorage(), report: reportView('cancelled', { verification: null }),
          wallet: walletWithHistory(refusal(code), () => historyOf(kinds)) });
        await kept.start();
        await kept.click('Send payment from wallet');
        assert.match(kept.text(), /cancelled/);
        checkUnclear(kept, auto, { buttons: ['Check this payment in your wallet'] });
      }
    }
  });

  test(`${entry} page: a lost report still leaves the buyer with one of the two messages`, async () => {
    const lost = () => { throw new TypeError('TEST dropped'); };
    for (const code of ['user_rejected', 'upstream_unavailable']) {
      const shared = tabStorage(), h = open({ auto, shared, handoffView: { verification: null }, report: lost, wallet: walletWithHistory(refusal(code)) });
      await h.start();
      await h.click('Send payment from wallet');
      checkProven(h, auto, NOT_SENT, { raw: `TEST ${code}` });
      assert.ok(!h.text().includes(NOT_SENT_TERMS));
      assert.equal(h.log().split('The wallet result could not be reported to the server.').length - 1, 1, h.log());
      assert.doesNotMatch(h.log(), /TEST dropped/);
    }
    for (const [code, historyReply] of [
      ['user_rejected', () => refusal('locked')],
      ['locked', () => refusal('locked')],
      ['locked', () => emptyHistory()],
      ['busy', () => emptyHistory()],
      ['eb_persist_failed', () => emptyHistory()],
      ['upstream_unavailable', () => historyOf(['signed', 'confirm-started'])],
    ]) {
      const shared = tabStorage(), h = open({ auto, shared, report: lost, wallet: walletWithHistory(refusal(code), historyReply) });
      await h.start();
      await h.click('Send payment from wallet');
      checkUnclear(h, auto);
      assert.equal(h.log().split('The wallet result could not be reported to the server.').length - 1, 1, h.log());
      assert.doesNotMatch(h.log(), /TEST dropped/);
    }
    const nonNative = open({ auto, shared: tabStorage(), evidence: {}, report: lost, wallet: walletWithHistory(refusal('upstream_unavailable')) });
    await nonNative.start();
    await nonNative.click('Send payment from wallet');
    assert.match(nonNative.log(), auto ? /Checking purchase state\. Nothing is signed or resent\./ : /TEST dropped/);
    assert.doesNotMatch(nonNative.text() + nonNative.log(), /The price was not sent|Nothing was sent|Nothing was paid/);

    // When the server refuses a native payment report, the log holds the server's reason while keeping the page outcome.
    const refused = () => ({ ok: false, status: 503, data: { error: 'not_configured', message: 'the wallet report is not recorded on this server' } });
    const provenRefused = open({ auto, shared: tabStorage(), report: refused, wallet: walletWithHistory(refusal('user_rejected')) });
    await provenRefused.start();
    await provenRefused.click('Send payment from wallet');
    checkProven(provenRefused, auto, NOT_SENT, { raw: 'TEST user_rejected' });
    assert.ok(provenRefused.log().includes('the wallet report is not recorded on this server'), provenRefused.log());

    const unclearRefused = open({ auto, shared: tabStorage(), report: refused, wallet: walletWithHistory(refusal('locked')) });
    await unclearRefused.start();
    await unclearRefused.click('Send payment from wallet');
    checkUnclear(unclearRefused, auto);
    assert.ok(unclearRefused.log().includes('the wallet report is not recorded on this server'), unclearRefused.log());
  });

  test(`${entry} page: the proof ends with the page, yields for good to later evidence, and listens to another tab`, async () => {
    const NATIVE_NEXT = { evidence: { protocol: { stage: 'agreement-anchored', nativePayment: {}, next: PROTOCOL_NEXT } } };
    // Reload forgets the proof and shows the server's status again.
    const shared0 = tabStorage(), storage0 = tabStorage();
    const first = open({ auto, shared: shared0, storage: storage0, evidence: NATIVE_NEXT, report: DIRECT_NO_TX, wallet: walletWithHistory(refusal('user_rejected')) });
    await first.start();
    await first.click('Send payment from wallet');
    checkProven(first, auto, NOT_SENT, { raw: 'TEST user_rejected' });
    assert.ok(!first.text().includes(PROTOCOL_NEXT), first.text());
    const reloaded = open({ auto, shared: shared0, storage: storage0, initial: 'payment_handoff', evidence: NATIVE_NEXT,
      initialView: { verification: { outcome: 'no_transaction_reported' }, paymentStatus: PAYMENT_UNKNOWN } });
    await reloaded.start();
    assert.doesNotMatch(reloaded.text(), /The price was not sent|Nothing was sent|Nothing was paid/);
    assert.ok(reloaded.text().includes(PAYMENT_UNKNOWN));
    assert.ok(reloaded.text().includes(PROTOCOL_NEXT), reloaded.text());
    assert.equal(reloaded.wallet.length, 0);

    // Repeating not_broadcast at payment_handoff or hash_required at payment_uncertain (the real /auto/recheck answers, with no paymentStatus) keeps the proof.
    if (auto) {
      for (const [label, report, recheckReply] of [
        ['not_broadcast at payment_handoff', DIRECT_NO_TX, AUTO_NOT_BROADCAST],
        ['hash_required at payment_uncertain', UNCERTAIN, AUTO_HASH_REQUIRED],
      ]) {
        const repeat = open({ auto, shared: tabStorage(), evidence: NATIVE_NEXT, report, wallet: walletWithHistory(refusal('user_rejected')), recheck: recheckReply });
        await repeat.start();
        await repeat.click('Send payment from wallet');
        checkProven(repeat, auto, NOT_SENT);
        assert.ok(!repeat.text().includes(PROTOCOL_NEXT), label);
        await repeat.click('Re-check DACS steps');
        checkProven(repeat, auto, NOT_SENT);
        assert.ok(!repeat.text().includes(PROTOCOL_NEXT), `${label} after recheck`);
      }

      // Each contrary answer (using the real /auto/recheck shape without paymentStatus) ends the proof for good, shows the unknown-status warning once, and restores p.next when still at payment_handoff.
      const cleanReply = AUTO_NOT_BROADCAST;
      for (const [label, contrary, cleanup, restoresNext] of [
        ['payment note', (h) => { h.shared.setItem('dacs:payment:TEST', JSON.stringify({ nonce: 7, txHash: null })); return autoView('payment_handoff', { outcome: 'not_broadcast' }, { evidence: NATIVE_NEXT }); }, (h) => h.shared.removeItem('dacs:payment:TEST'), true],
        ['reported hash', () => autoView('payment_handoff', { outcome: 'not_broadcast' }, { evidence: { evidence: { ...NATIVE_NEXT.evidence, reportedTxHash: HASH } } }), () => {}, true],
        ['nonce advanced to payment_uncertain with hash_required', () => autoView('payment_uncertain', { outcome: 'hash_required' }, { evidence: NATIVE_NEXT }), () => {}, false],
        ['changed status to broadcast_reported', () => autoView('broadcast_reported', { outcome: 'pending' }, { evidence: NATIVE_NEXT }), () => {}, false],
        ['other verification outcome', () => autoView('payment_handoff', { outcome: 'network_identity_mismatch', reason: 'network_identity_mismatch' }, { evidence: NATIVE_NEXT }), () => {}, true],
      ]) {
        let nextReply = cleanReply;
        const shared = tabStorage(), h = open({ auto, shared, evidence: NATIVE_NEXT, report: reportView('payment_handoff', { evidence: NATIVE_NEXT, verification: { outcome: 'no_transaction_reported' }, paymentStatus: PAYMENT_UNKNOWN }),
          wallet: walletWithHistory(refusal('user_rejected')), recheck: (b, enrich) => nextReply(b, enrich) });
        await h.start();
        await h.click('Send payment from wallet');
        checkProven(h, auto, NOT_SENT);
        assert.ok(!h.text().includes(PROTOCOL_NEXT), `${label} hidden while proven`);
        nextReply = contrary(h);
        await h.click('Re-check DACS steps');
        assert.doesNotMatch(h.text(), /The price was not sent|Nothing was sent|Nothing was paid/, label);
        assert.equal(h.text().split(PAYMENT_UNKNOWN_SHORT).length - 1, 1, `${label}: ${h.text()}`);
        if (restoresNext) assert.ok(h.text().includes(PROTOCOL_NEXT), `${label} restores p.next`);
        cleanup(h);
        nextReply = autoView('payment_handoff', { outcome: 'not_broadcast' }, { evidence: NATIVE_NEXT });
        await h.click('Re-check DACS steps');
        assert.doesNotMatch(h.text(), /The price was not sent|Nothing was sent|Nothing was paid/, `${label} stays ended`);
        assert.equal(h.text().split(PAYMENT_UNKNOWN_SHORT).length - 1, 1, `${label} keeps warning once`);
      }

      // When a later answer carries paymentStatus, the warning still appears only once; terminal statuses drop it.
      for (const [terminal, outcome] of [['payment_failed', 'mismatch'], ['settled_verified', 'verified']]) {
        let stageReply = AUTO_HASH_REQUIRED;
        const ended = open({ auto, shared: tabStorage(), report: DIRECT_NO_TX, wallet: walletWithHistory(refusal('user_rejected')), recheck: (b, enrich) => stageReply(b, enrich) });
        await ended.start();
        await ended.click('Send payment from wallet');
        checkProven(ended, auto, NOT_SENT);
        await ended.click('Re-check DACS steps');
        assert.equal(ended.text().split(PAYMENT_UNKNOWN_SHORT).length - 1, 1, `${terminal}: ${ended.text()}`);
        stageReply = UNCERTAIN;
        await ended.click('Re-check DACS steps');
        assert.equal(ended.text().split(PAYMENT_UNKNOWN_SHORT).length - 1, 1, `never duplicated (${terminal}): ${ended.text()}`);
        stageReply = autoView(terminal, { outcome });
        await ended.click('Re-check DACS steps');
        assert.ok(!ended.text().includes(PAYMENT_UNKNOWN_SHORT), `dropped at ${terminal}: ${ended.text()}`);
      }

      // An answer that the time to approve is over with an unknown outcome ends the proof (whether the status changes or stays at handoff): only that text stands, and nothing is offered to sign or pay.
      const RAN_OUT = 'The time to approve this purchase is over. TEST outcome not known.';
      for (const ranOutStatus of ['awaiting_approval', 'payment_handoff']) {
        const ranOut = open({ auto, shared: tabStorage(), evidence: NATIVE_NEXT, report: DIRECT_NO_TX, wallet: walletWithHistory(refusal('user_rejected')),
          recheck: autoView(ranOutStatus, null, { evidence: { evidence: { ...NATIVE_NEXT.evidence, outcomeUnknown: true, next: RAN_OUT } } }) });
        await ranOut.start();
        await ranOut.click('Send payment from wallet');
        checkProven(ranOut, auto, NOT_SENT);
        await ranOut.click('Re-check DACS steps');
        assert.ok(ranOut.text().includes(RAN_OUT), ranOut.text());
        assert.doesNotMatch(ranOut.text(), /The price was not sent|Nothing was sent|Nothing was paid|Send payment from wallet|Approve exact terms/);
        assert.ok(!ranOut.text().includes(PROTOCOL_NEXT), ranOut.text());
      }

      // A report that is answered with an unknown outcome never proves that nothing was paid, whatever the wallet's own record says.
      for (const status of ['payment_handoff', 'payment_uncertain']) {
        const unsure = open({ auto, shared: tabStorage(), evidence: NATIVE_NEXT, wallet: walletWithHistory(refusal('user_rejected')),
          report: reportView(status, { evidence: { evidence: { ...NATIVE_NEXT.evidence, outcomeUnknown: true, next: RAN_OUT } } }) });
        await unsure.start();
        await unsure.click('Send payment from wallet');
        assert.ok(unsure.text().includes(RAN_OUT), unsure.text());
        assert.ok(unsure.log().includes(STOPPED_UNCLEAR), unsure.log());
        assert.doesNotMatch(unsure.text() + unsure.log(), /The price was not sent|Nothing was sent|Nothing was paid|Send payment from wallet|Approve exact terms/, status);
      }

      // Moving from payment_handoff to cancelled keeps the proof and shows the cancelled text.
      const cancelled = open({ auto, shared: tabStorage(), report: DIRECT_NO_TX, wallet: walletWithHistory(refusal('user_rejected')),
        recheck: autoView('cancelled', null) });
      await cancelled.start();
      await cancelled.click('Send payment from wallet');
      checkProven(cancelled, auto, NOT_SENT);
      await cancelled.click('Re-check DACS steps');
      checkProven(cancelled, auto, NOT_SENT_CANCELLED, { buttons: [] });
    }

    // Another tab writing a payment note fires storage and ends the proof at once, and for good; unrelated keys or storage areas are ignored.
    const shared = tabStorage();
    const h = open({ auto, shared, evidence: NATIVE_NEXT, report: reportView('payment_handoff', { evidence: NATIVE_NEXT, verification: { outcome: 'no_transaction_reported' } }),
      recheck: AUTO_NOT_BROADCAST, wallet: walletWithHistory(refusal('user_rejected')) });
    await h.start();
    await h.click('Send payment from wallet');
    checkProven(h, auto, NOT_SENT);
    assert.ok(!h.text().includes(PROTOCOL_NEXT));
    shared.setItem('dacs:payment:TEST', JSON.stringify({ nonce: 7, txHash: null }));
    await h.window.fire('storage', { key: 'dacs:payment:OTHER', storageArea: shared });
    assert.ok(h.text().includes(NOT_SENT), 'other storage key is ignored');
    await h.window.fire('storage', { key: 'dacs:payment:TEST', storageArea: h.storage });
    assert.ok(h.text().includes(NOT_SENT), 'other storage area is ignored');
    await h.window.fire('storage', { key: 'dacs:payment:TEST', storageArea: shared });
    assert.doesNotMatch(h.text(), /The price was not sent|Nothing was sent|Nothing was paid/);
    assert.match(h.text(), /This payment may have been sent/);
    assert.equal(h.text().split(PAYMENT_UNKNOWN_SHORT).length - 1, 1, h.text());
    assert.ok(h.text().includes(PROTOCOL_NEXT), 'p.next returns once proof ends');
    shared.removeItem('dacs:payment:TEST');
    await h.window.fire('storage', { key: 'dacs:payment:TEST', storageArea: shared });
    if (auto) await h.click('Re-check DACS steps');
    assert.doesNotMatch(h.text(), /The price was not sent|Nothing was sent|Nothing was paid/);
    assert.equal(h.text().split(PAYMENT_UNKNOWN_SHORT).length - 1, 1, h.text());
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
const NOT_REQUESTED = /This browser could not record the payment\. The approval was signed\. The payment was not requested in this attempt\./;
const CANNOT_TELL = /This browser cannot tell yet whether the payment was sent\./;
const NOT_CALLED = /operator refused|refused this attempt|Do not start another payment|could not be reported/;

test('a browser that cannot note a payment is told so before the server hands the payment out', async () => {
  for (const auto of [false, true]) for (const [name, options] of Object.entries(NOTELESS)) for (const evidence of [NATIVE, {}]) for (const [initial, label] of [['approved', 'Send payment from wallet'], ['awaiting_approval', 'Approve exact terms']]) {
    const locks = tabLocks({}), h = open({ auto, initial, evidence, locks, wallet: () => unknownOutcome, ...options });
    await h.start();
    const before = h.requests.length;
    await h.click(label);
    assert.deepEqual([h.wallet, h.requests.slice(before).map(({ path }) => path)], [[], []], name);
    if (options.shared) assert.deepEqual(options.shared.notes(), [], name);
    assert.equal(handoffs(h), 0, name);
    const readable = name === 'storage that refuses' || name === 'storage that forgets';
    assert.match(h.log(), readable ? (initial === 'awaiting_approval' ? NOT_ASKED : NOT_REQUESTED) : CANNOT_TELL, name);
    if (!readable) assert.doesNotMatch(h.log(), /not requested|sent nothing|wallet was not asked/i, name);
    assert.doesNotMatch(h.log(), /never requested/i, name);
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
    assert.equal(handoffs(h), 1);
    assert.match(h.log(), NOT_REQUESTED);
    assert.doesNotMatch(h.log(), NOT_ASKED);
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
  assert.equal(handoffs(h), 1);
  assert.doesNotMatch(h.log(), /sent nothing|nothing was paid|never requested|not requested in this attempt/i);
  assert.deepEqual(JSON.parse(shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: HASH });
  checkWarning(h, true);
});

test('the check for a payment note leaves nothing behind and does not hold up another tab', async () => {
  const shared = tabStorage(), tabs = [0, 1].map(() => open({ auto: false, shared, evidence: {}, wallet: () => refusal('user_rejected') }));
  await Promise.all(tabs.map((h) => h.start()));
  await tabs[0].click('Send payment from wallet');
  assert.deepEqual(tabs.map(handoffs), [1, 0]);
  assert.deepEqual(shared.notes(), []);
  await tabs[1].click('Send payment from wallet');
  assert.deepEqual(tabs.map(handoffs), [1, 1]);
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
  assert.deepEqual([handoffs(first), handoffs(second)], [1, 0]);
  assert.deepEqual([second.wallet, second.reports(), late.notes()], [[], [], []]);
  assert.match(second.log(), /another tab is asking a wallet for it\./);
  assert.match(second.log(), /Wait for the other tab to finish or close it\. Then check the purchase status in ChatGPT\./);
  assert.doesNotMatch(second.log(), /again/i);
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
    assert.deepEqual([handoffs(sent), handoffs(stale)], [1, 0]);
    assert.deepEqual([stale.wallet, stale.reports()], [[], []]);
    checkWarning(stale, evidence === NATIVE);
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
  const pending = { id: 'TEST', ...unsignedAgreement() };
  const h = portalHarness(pending, async (path, _body, enrich) => {
    const view = enrich(pending);
    return { ok: true, data: path.endsWith('/plan') ? { ...view, signRequest: { agreementHash: 'TEST-plan', summary: {}, agreementMessage: 'TEST-terms' } } : view };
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
  assert.ok(h.document.getElementById('log').text.includes(message), h.document.getElementById('log').text);
  assert.doesNotMatch(h.document.getElementById('log').text, /refused|rejected|not sent/);
});

test('staged Start hooked page keeps the same proven-unsent, unclear-refusal and unknown-outcome rules for native payments', async () => {
  const proven = open({ auto: false, page: 'hooked', shared: tabStorage(), report: DIRECT_NO_TX,
    wallet: walletWithHistory(refusal('user_rejected', 'TEST user_rejected', { lane: LANE, state: 'held' })) });
  await proven.start();
  await proven.click('Send payment from wallet');
  checkProven(proven, false, NOT_SENT, { raw: 'TEST user_rejected' });

  for (const [label, sendReply, historyReply] of [
    ['fence timeout', refusal('tp1_fence_timeout', 'TEST timeout', { lane: LANE, state: 'held' }), () => emptyHistory()],
    ['unreadable history', refusal('user_rejected', 'TEST user_rejected', { lane: LANE, state: 'held' }), () => refusal('locked')],
  ]) {
    const unclear = open({ auto: false, page: 'hooked', shared: tabStorage(), report: DIRECT_NO_TX, wallet: walletWithHistory(sendReply, historyReply) });
    await unclear.start();
    await unclear.click('Send payment from wallet');
    checkUnclear(unclear, false, { paymentStatus: true });
    assert.ok(label);
  }

  const hashlessUnknown = open({ auto: false, page: 'hooked', shared: tabStorage(), report: DIRECT_NO_TX,
    wallet: () => ({ success: false, data: { lane: LANE, state: 'unknown' }, error: { code: 'outcome_unknown', cause: 'tp1_fence_timeout', message: 'TEST unknown' } }) });
  await hashlessUnknown.start();
  await hashlessUnknown.click('Send payment from wallet');
  assert.match(hashlessUnknown.text(), /This payment may have been sent/);
  assert.ok(hashlessUnknown.text().includes(PAYMENT_UNKNOWN), hashlessUnknown.text());
  assert.doesNotMatch(hashlessUnknown.text() + hashlessUnknown.log(), /The price was not sent|Nothing was sent|Nothing was paid|Send payment from wallet/);
  assert.deepEqual(hashlessUnknown.buttons(), ['Check this payment in your wallet', 'Re-check DACS steps']);
  assert.deepEqual(JSON.parse(hashlessUnknown.shared.getItem('dacs:payment:TEST')), { nonce: 7, txHash: null });
});

for (const auto of [false, true]) {
  test(`${auto ? 'automatic' : 'default'} page: a payment that the server refuses because it may already be out draws the saved purchase again and offers no payment`, async () => {
    const SEND = 'Send payment from wallet', APPROVE = 'Approve exact terms', NOT_KNOWN = 'TEST it is not known whether this payment was sent.';
    const HELD = auto ? 'the payment will not be given out again' : 'This payment was given to the purchase page once';
    // Another tab went on with the purchase: this page still shows the button of an earlier state.
    const secondTab = ({ initial, route, code, after }) => {
      const server = { view: { status: initial, ...NATIVE }, unread: false }, message = `TEST ${code}`;
      const h = portalHarness({ get status() { return server.view.status; }, get evidence() { if (server.unread) throw new Error('TEST read failed'); return server.view.evidence; } }, async (path, _body, enrich) => {
        if (path.endsWith('/challenge')) return { ok: true, data: { challengeId: 'TEST-challenge', expiresAt: new Date(Date.now() + 60_000).toISOString() } };
        if (path.endsWith(route)) {
          if (after) server.view = after; else server.unread = true;
          return { ok: false, status: 409, data: { error: code, message } };
        }
        return { ok: true, data: enrich(server.view) };
      }, { auto, domain: DOMAIN, profile: PINNED });
      const flow = h.document.getElementById('flow');
      return Object.assign(h, { message, text: () => flow.text, log: () => h.document.getElementById('log').text, buttons: () => flow.querySelectorAll('button').map((button) => button.text),
        click: (label) => flow.querySelectorAll('button').find((button) => button.text === label).fire('click'), views: () => h.requests.filter(({ path }) => path.endsWith('/view')).length });
    };
    const GIVEN = { status: 'payment_handoff', ...NATIVE }, UNSURE = { status: 'payment_handoff', evidence: { ...NATIVE.evidence, outcomeUnknown: true, next: NOT_KNOWN } };
    for (const code of ['signed_relay_recovery_unavailable', 'native_payment_already_issued']) {
      for (const [initial, label, route] of [['approved', SEND, '/handoff'], ['awaiting_approval', APPROVE, '/approve']]) {
        for (const [after, expected] of [[GIVEN, HELD], [UNSURE, NOT_KNOWN], [null, null]]) {
          const h = secondTab({ initial, route, code, after }), name = JSON.stringify([code, route, expected]);
          await h.start();
          assert.ok(h.buttons().includes(label), name);
          const views = h.views();
          await h.click(label);
          // The automatic page answers this conflict with a check of its own and says so.
          const told = auto && code === 'native_payment_already_issued' ? 'Checking purchase state. Nothing is signed or resent.' : h.message;
          assert.ok(h.log().includes(told), `${name}: ${h.log()}`);
          assert.equal(h.views(), views + 1, name);
          assert.equal(h.wallet.filter(({ method }) => method === 'sendTransaction').length, 0, name);
          if (after === null) continue; // Nothing new could be read, so the page keeps what it showed and the reason.
          assert.ok(h.text().includes(expected), `${name}: ${h.text()}`);
          assert.deepEqual(h.buttons().filter((button) => [SEND, APPROVE].includes(button)), [], name);
          assert.doesNotMatch(h.text() + h.log(), /The price was not sent|Nothing was sent|Nothing was paid/, name);
        }
      }
    }
    // Any other refusal keeps the page as it is.
    const other = secondTab({ initial: 'approved', route: '/handoff', code: 'recovery_held', after: GIVEN }), views = (await other.start(), other.views());
    await other.click(SEND);
    assert.deepEqual([other.views(), other.buttons().includes(SEND)], [views, true]);
  });
}
