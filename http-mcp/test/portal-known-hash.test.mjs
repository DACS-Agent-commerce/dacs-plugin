// The purchase page reports a payment's transaction hash that this browser noted, or that the wallet's own record names, while the server
// has none: once per page, alone, by the report route, and only with the purchase's own wallet connected. A report without an answer is given
// again after the next click. No wallet request goes with it.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { portalHarness, tabStorage } from './helpers/portal-auto-harness.mjs';

const PAGES = ['plain', 'hooked', 'auto-advance'];
const HASH = 'a'.repeat(64), OTHER = 'c'.repeat(64);
const DOMAIN = { mode: 'public-chain-read', network: 'TEST', chainIdentity: 'b'.repeat(64) };
const PROFILE = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'TEST', chainIdentity: 'b'.repeat(64), methods: ['sendTransaction'] };
const BUYER = `0x${'1'.repeat(64)}`;
const CHECK = 'Check this payment in your wallet';
const RECHECK = 'Re-check DACS steps';
const PROMISE = 'With the wallet of this purchase connected, this page reports the payment\'s transaction hash to the server once it knows it. verify_deal only reads the saved purchase and cannot save a new hash.';
const native = (more = {}) => ({ evidence: { protocol: { stage: 'agreement-anchored', nativePayment: {} }, next: 'TEST-next', ...more } });
const REPORT = [{ token: 'TEST', txHash: HASH }];
const lost = () => { throw new TypeError('TEST dropped'); };
const refused = (error, status = 409) => () => ({ ok: false, status, data: { error, message: 'TEST the report was refused' } });
const unknownOutcome = (data) => ({ success: false, data, error: { code: 'outcome_unknown', message: 'TEST unknown' } });
// The server answers without a hash: it keeps a report of a stopped purchase apart.
const stillHeld = (_body, enrich) => ({ ok: true, data: enrich({ status: 'payment_handoff', ...native() }) });
const history = (...kinds) => ({ success: true, data: { lane: '["pay","TEST",7]', hash: kinds.length ? HASH : null, records: kinds.map((kind) => ({ kind })) } });

/** Opens `page` on the purchase `status`. `note` is this browser's note, `connected` the wallet at the start, `report` answers the reports in turn. */
async function open(page, { status = 'payment_handoff', view = native(), note = { nonce: 7, txHash: HASH }, noted = 'TEST', shared = tabStorage(), connected = BUYER, profile = PROFILE, wallet = () => assert.fail('no wallet request'), handoff = native(), report = [], recheck, token } = {}) {
  if (note) shared.setItem(`dacs:payment:${noted}`, JSON.stringify(note));
  const answers = [...report], saved = { status, ...view };
  const h = portalHarness(saved, async (path, body, enrich) => {
    if (path.endsWith('/handoff')) saved.status = 'payment_handoff';
    if (path.endsWith('/handoff')) return { ok: true, data: { ...enrich({ status: 'payment_handoff', ...handoff }), payload: enrich.payment({ nonce: 7 }) } };
    if (path.endsWith('/report')) return (answers.shift() ?? (() => ({ ok: true, data: enrich({ status: 'broadcast_reported', ...native({ reportedTxHash: body.txHash }) }) })))(body, enrich);
    if (recheck && path.endsWith('recheck')) return recheck(body, enrich);
    return { ok: true, data: enrich(saved) };
  }, { page, auto: page === 'auto-advance', pageSdk: true, domain: DOMAIN, profile, shared, ...(token ? { token } : {}) });
  h.context.fakeProvider.request = async (request) => { h.wallet.push(request); return request.method === 'connect' ? { success: true, data: h.connects ?? BUYER } : wallet(request); };
  const wear = (address) => vm.runInContext(`address=${JSON.stringify(address)}`, h.context);
  wear(connected);
  const flow = h.document.getElementById('flow');
  h.text = () => flow.text;
  h.log = () => h.document.getElementById('log').text;
  h.click = (label) => flow.querySelectorAll('button').find(({ text }) => text === label).fire('click');
  h.connect = (address = BUYER) => { h.connects = address; return vm.runInContext('connect()', h.context); };
  h.reports = () => h.requests.filter(({ path }) => path.endsWith('/report')).map(({ path, body }) => { assert.equal(path, '/portal/api/purchase/TEST/report'); return { ...body }; });
  h.checked = () => h.requests.filter(({ path }) => path.endsWith('recheck')).map(({ body }) => body.txHash);
  h.note = () => JSON.parse(h.shared.getItem('dacs:payment:TEST'));
  h.asked = () => h.wallet.map(({ method }) => method);
  h.locked = () => flow.querySelectorAll('button').filter(({ disabled }) => disabled).length;
  await h.start();
  return h;
}

for (const page of PAGES) {
  test(`${page} page: a page opened after a lost report gives the server the noted hash, once and alone`, async () => {
    for (const status of ['payment_handoff', 'payment_uncertain']) {
      const shared = tabStorage(), sent = await open(page, { status: 'approved', note: null, shared, wallet: () => ({ success: true, data: { hash: HASH, nonce: 7 } }), report: [lost] });
      await sent.click('Send payment from wallet');
      assert.deepEqual([sent.reports(), sent.asked()], [REPORT, ['sendTransaction']]);
      const h = await open(page, { status, note: null, shared });
      assert.deepEqual([h.reports(), h.asked()], [REPORT, []], status);
      assert.match(h.text(), /broadcast_reported/);
      await h.connect();
      assert.deepEqual([h.reports(), h.asked(), h.locked()], [REPORT, ['connect'], 0], status);
    }
  });

  test(`${page} page: without a connected wallet nothing is reported until the wallet of the purchase is connected`, async () => {
    const h = await open(page, { connected: null });
    assert.deepEqual(h.reports(), []);
    await h.connect(`0x${'2'.repeat(64)}`);
    assert.deepEqual(h.reports(), [], 'another wallet');
    await h.connect();
    await h.connect();
    assert.deepEqual([h.reports(), h.asked()], [REPORT, ['connect', 'connect', 'connect']]);
  });

  test(`${page} page: a hash that the wallet's own record names is reported after that check`, async () => {
    for (const kinds of [['signed', 'confirm-started', 'confirm-acknowledged', 'broadcast-started'], ['signed', 'confirm-started', 'confirm-withheld'], []]) {
      const h = await open(page, { note: { nonce: 7, txHash: null }, wallet: () => history(...kinds) }), named = kinds.at(-1) === 'broadcast-started';
      assert.deepEqual([h.reports(), h.asked()], [[], []]);
      await h.click(CHECK);
      assert.deepEqual([h.reports(), h.asked(), h.locked()], [named ? REPORT : [], ['readEffectHistory'], 0], kinds.join());
    }
  });

  test(`${page} page: the page that lost its own report shows the noted hash and gives it once more`, async () => {
    for (const next of page === 'auto-advance' ? ['connect'] : ['connect', 'recheck']) {
      const h = await open(page, { status: 'approved', note: null, wallet: () => ({ success: true, data: { hash: HASH, nonce: 7 } }), report: [lost] });
      await h.click('Send payment from wallet');
      assert.match(h.text(), /the wallet may have sent transaction a{64}/);
      assert.deepEqual([h.reports(), h.text().includes('Send payment from wallet')], [REPORT, false]);
      await (next === 'connect' ? h.connect() : h.click(RECHECK));
      assert.deepEqual(h.reports(), [...REPORT, ...REPORT], next);
      await h.connect();
      assert.deepEqual([h.reports().length, h.asked().filter((method) => method === 'sendTransaction').length, h.locked()], [2, 1, 0], next);
    }
  });

  test(`${page} page: a hash that the wallet's record names after an answer without one is still reported`, async () => {
    const kept = (_body, enrich) => ({ ok: true, data: enrich({ status: 'payment_handoff', ...native() }) });
    const h = await open(page, { status: 'approved', note: null, wallet: ({ method }) => (method === 'sendTransaction' ? { success: true, data: { nonce: 7 } } : history('signed', 'confirm-started', 'broadcast-started')), report: [kept] });
    await h.click('Send payment from wallet');
    assert.deepEqual(h.reports(), [{ token: 'TEST', txHash: null }]);
    await h.click(CHECK);
    assert.deepEqual([h.reports().slice(1), h.asked()], [REPORT, ['sendTransaction', 'readEffectHistory']]);
  });

  test(`${page} page: a hash that this page has reported is not given again`, async () => {
    // The server keeps a report of a stopped purchase apart and answers without the hash.
    const kept = (_body, enrich) => ({ ok: true, data: enrich({ status: 'payment_handoff', ...native(), verification: null, writesSuspended: true }) });
    for (const answer of [{ success: true, data: { hash: HASH, nonce: 7 } }, { success: false, data: { hash: HASH, nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } }]) {
      const h = await open(page, { status: 'approved', note: null, wallet: () => answer, report: [kept, kept] });
      await h.click('Send payment from wallet');
      assert.deepEqual(h.reports().map(({ txHash }) => txHash), [HASH]);
      // With the wallet's error the hash was a note about that error. It then goes out alone, once.
      const expected = answer.success ? [undefined] : [`Payment outcome unknown: the wallet may have sent transaction ${HASH}. It was not retried. Do not start another payment. Keep your order number: TEST.`, undefined];
      for (let i = 0; i < 2; i++) await h.connect();
      assert.deepEqual(h.reports().map(({ txHash, walletError }) => [txHash, walletError]), expected.map((error) => [HASH, error]));
    }
  });

  test(`${page} page: while the server answers the report no action can be pressed, and a payment still being read is followed`, async () => {
    const answered = Promise.withResolvers(), asked = Promise.withResolvers();
    const h = await open(page, { connected: null, report: [async (_body, enrich) => { asked.resolve(); await answered.promise; return { ok: true, data: enrich({ status: 'broadcast_reported', ...native({ reportedTxHash: HASH }), poll: { pending: true, afterMs: 1000 } }) }; }],
      recheck: (_body, enrich) => ({ ok: true, data: enrich({ status: 'payment_mismatch', ...native({ reportedTxHash: HASH }) }) }) });
    assert.equal(h.locked(), 0);
    const connected = h.connect();
    await asked.promise;
    assert.ok(h.locked() > 0);
    await h.click(RECHECK);
    assert.equal(h.requests.filter(({ path }) => path.endsWith('recheck')).length, 0);
    answered.resolve();
    await connected;
    assert.deepEqual([h.reports(), h.locked()], [REPORT, 0]);
    assert.match(h.text(), /payment_mismatch/);
  });

  test(`${page} page: a report without an answer is given again after the next connect or re-check click, and by nothing else`, async () => {
    const h = await open(page, { report: [lost, lost, lost] }), told = () => h.log().split(`The payment's transaction hash could not be reported to the server.`).length - 1;
    assert.deepEqual([h.reports(), told()], [REPORT, 1]);
    assert.match(h.text(), /the wallet may have sent transaction a{64}/);
    await h.clock.advance(60000);
    assert.equal(h.reports().length, 1, 'no timer gives it again');
    await h.connect();
    assert.deepEqual([h.reports().length, told()], [2, 2]);
    await h.click(RECHECK);
    assert.deepEqual([h.reports().length, told()], [3, 3]);
    await h.connect();
    assert.deepEqual([h.reports(), told()], [[...REPORT, ...REPORT, ...REPORT, ...REPORT], 3]);
    assert.match(h.text(), /broadcast_reported/);
    await h.connect();
    assert.deepEqual([h.reports().length, h.asked(), h.locked()], [4, ['connect', 'connect', 'connect'], 0]);
  });

  test(`${page} page: a finally refused report of the payment itself is not repeated, and a hash that was lost, refused for now or came with a wallet error is given alone once its wallet connects`, async () => {
    const sent = { success: true, data: { hash: HASH, nonce: 7 } }, unknown = unknownOutcome({ hash: HASH, nonce: 7 });
    // A wallet that says it sent this payment answers for it, also without a nonce.
    const sentOnly = { success: true, data: { hash: HASH } };
    for (const [answer, report, more] of [[sent, refused('hash_conflict'), []], [unknown, refused('hash_conflict'), REPORT], [sent, refused('rate_limited', 429), REPORT], [unknown, refused('server_error', 500), REPORT], [sent, lost, REPORT], [unknown, lost, REPORT], [sentOnly, lost, REPORT]]) {
      const h = await open(page, { status: 'approved', note: null, wallet: () => answer, report: [report] });
      await h.click('Send payment from wallet');
      assert.deepEqual([h.reports().map(({ txHash }) => txHash), h.note()], [[HASH], { nonce: 7, txHash: HASH }]);
      assert.ok(!h.text().includes(CHECK));
      await h.connect();
      await h.connect();
      assert.deepEqual([h.reports().slice(1), h.asked()], [more, ['sendTransaction', 'connect', 'connect']]);
    }
  });

  test(`${page} page: a hash that the wallet's answer names with another nonce is not noted, and only the report of the wallet's error names it`, async () => {
    for (const report of [lost, stillHeld]) {
      const h = await open(page, { status: 'approved', note: null, wallet: ({ method }) => (method === 'sendTransaction' ? unknownOutcome({ hash: OTHER, nonce: 8 }) : history()), report: [report], recheck: stillHeld });
      await h.click('Send payment from wallet');
      assert.deepEqual(h.note(), { nonce: 7, txHash: null });
      assert.match(h.log(), new RegExp(`may have sent transaction ${OTHER}`));
      await h.connect();
      await h.clock.advance(2000);
      await h.click(CHECK);
      await h.click(RECHECK);
      assert.deepEqual(h.reports().map(({ walletError, txHash }) => [typeof walletError, txHash]), [['string', OTHER]]);
      assert.deepEqual(h.checked().filter(Boolean), []);
      assert.deepEqual([h.note(), h.asked()], [{ nonce: 7, txHash: null }, ['sendTransaction', 'connect', 'readEffectHistory']]);
    }
    const h = await open(page, { status: 'approved', note: null, wallet: () => ({ success: true, data: { hash: OTHER, nonce: 8 } }), report: [stillHeld], recheck: stillHeld });
    await h.click('Send payment from wallet');
    await h.connect();
    assert.deepEqual([h.note(), h.reports(), h.asked()], [{ nonce: 7, txHash: null }, [{ token: 'TEST', txHash: null }], ['sendTransaction', 'connect']]);
  });

  test(`${page} page: a hash without a nonce is shown and goes out with the wallet's error, and alone only once the wallet's record names it`, async () => {
    const shared = tabStorage(), wallet = ({ method }) => (method === 'sendTransaction' ? unknownOutcome({ hash: HASH }) : history('signed', 'confirm-started', 'broadcast-started'));
    const h = await open(page, { status: 'approved', note: null, shared, wallet, report: [lost], recheck: stillHeld });
    await h.click('Send payment from wallet');
    assert.match(h.log(), new RegExp(`may have sent transaction ${HASH}`));
    await h.connect();
    await h.clock.advance(2000);
    await h.click(RECHECK);
    assert.match(h.text(), /the wallet may have sent transaction a{64}/);
    assert.deepEqual(h.reports().map(({ walletError, txHash }) => [typeof walletError, txHash]), [['string', HASH]]);
    assert.deepEqual(h.checked().filter(Boolean), []);
    const next = await open(page, { note: null, shared, wallet });
    assert.deepEqual([next.reports(), next.asked()], [[], []]);
    await next.click(CHECK);
    assert.deepEqual([next.note(), next.reports(), next.asked()], [{ nonce: 7, txHash: HASH }, REPORT, ['readEffectHistory']]);
  });

  test(`${page} page: a wallet error reported without a hash does not count as a report of the hash that the wallet's record names later`, async () => {
    const h = await open(page, { status: 'approved', note: null, wallet: ({ method }) => (method === 'sendTransaction' ? unknownOutcome({ nonce: 7 }) : history('signed', 'confirm-started', 'broadcast-started')), report: [stillHeld], recheck: stillHeld });
    await h.click('Send payment from wallet');
    assert.deepEqual(h.reports().map(({ walletError, txHash }) => [typeof walletError, txHash]), [['string', undefined]]);
    await h.clock.advance(2000); // The page that advances by itself reads the purchase first.
    await h.click(CHECK);
    assert.deepEqual([h.reports().slice(1), h.asked()], [REPORT, ['sendTransaction', 'readEffectHistory']]);
  });

  test(`${page} page: a wallet error that is reported after its hash leaves the hash as given`, async () => {
    // Without a native payment the hash goes out first and alone, and the error text follows.
    const answered = (_body, enrich) => ({ ok: true, data: enrich({ status: 'payment_handoff', evidence: {} }) });
    const h = await open(page, { status: 'approved', view: { evidence: {} }, note: null, wallet: () => unknownOutcome({ hash: HASH, nonce: 7 }), handoff: { evidence: {} }, report: [answered, answered], recheck: answered });
    await h.click('Send payment from wallet');
    assert.deepEqual(h.reports().map(({ walletError, txHash }) => [typeof walletError, txHash]), [['undefined', HASH], ['string', undefined]]);
    await h.connect();
    assert.equal(h.reports().length, 2);
  });

  test(`${page} page: only the purchase's wallet on its network is asked for its record of the payment`, async () => {
    const note = { nonce: 7, txHash: null };
    for (const kinds of [['signed', 'confirm-started', 'broadcast-started'], ['signed', 'confirm-started', 'confirm-withheld']]) {
      for (const [options, said] of [[{ connected: `0x${'2'.repeat(64)}` }, `Connect the wallet of this purchase (${BUYER}) to check this payment.`], [{ profile: { ...PROFILE, chainIdentity: 'd'.repeat(64) } }, 'The connected wallet cannot be matched to the network of the purchase you approved.']]) {
        const h = await open(page, { note, wallet: () => history(...kinds), ...options });
        await h.click(CHECK);
        assert.deepEqual([h.note(), h.reports(), h.asked()], [note, [], []], said);
        assert.ok(h.log().includes(said), h.log());
        assert.ok(h.text().includes(CHECK));
      }
    }
    const h = await open(page, { note, connected: `0x${'2'.repeat(64)}`, wallet: () => history('signed', 'confirm-started', 'broadcast-started') });
    await h.click(CHECK);
    await h.connect();
    await h.click(CHECK);
    assert.deepEqual([h.reports(), h.asked()], [REPORT, ['connect', 'readEffectHistory']]);
  });

  test(`${page} page: a finally refused report is told once and not repeated`, async () => {
    const finalCodes = ['agreement_payment_held', 'buyer_access_closed', 'hash_conflict', 'invalid_report', 'invalid_state', 'invalid_tx_hash', 'not_found'];
    for (const code of finalCodes) {
      const answer = refused(code, code === 'not_found' ? 404 : code === 'invalid_report' ? 400 : 409);
      const h = await open(page, { report: [answer, answer, answer] });
      assert.deepEqual(h.reports(), REPORT, code);
      assert.equal(h.log().split('The payment\'s transaction hash could not be reported to the server. (TEST the report was refused)').length - 1, 1, `${code}: ${h.log()}`);
      assert.match(h.text(), /the wallet may have sent transaction a{64}/, code);
      await h.connect();
      await h.click(RECHECK);
      assert.deepEqual([h.reports(), h.asked(), h.locked()], [REPORT, ['connect'], 0], code);
      assert.deepEqual(h.shared.notes(), ['dacs:payment:TEST'], code);
    }
  });

  test(`${page} page: a passing refusal, a timeout or an unknown code leaves the hash to be given again after a click`, async () => {
    const timeout = () => { throw new DOMException('TEST timed out', 'TimeoutError'); };
    const passing = [
      ['rate_limited', refused('rate_limited', 429), ' (TEST the report was refused)'],
      ['evidence_limit', refused('evidence_limit'), ' (TEST the report was refused)'],
      ['server_error', refused('server_error', 500), ' (TEST the report was refused)'],
      ['not_configured', refused('not_configured', 503), ' (TEST the report was refused)'],
      ['upstream_unavailable', refused('upstream_unavailable', 503), ' (TEST the report was refused)'],
      ['seller_unavailable', refused('seller_unavailable', 503), ' (TEST the report was refused)'],
      ['unknown_code', refused('TEST_unknown_code', 409), ' (TEST the report was refused)'],
      ['timeout', timeout, ''],
    ];
    for (const [label, answer, suffix] of passing) {
      const h = await open(page, { report: [answer, answer, answer] }), told = () => h.log().split(`The payment's transaction hash could not be reported to the server.${suffix}`).length - 1;
      assert.deepEqual([h.reports(), told()], [REPORT, 1], label);
      await h.connect();
      assert.deepEqual([h.reports().length, told()], [2, 2], label);
      await h.click(RECHECK);
      assert.deepEqual([h.reports().length, told()], [3, 3], label);
      await h.connect();
      assert.deepEqual([h.reports().length, told()], [4, 3], label);
      assert.match(h.text(), /broadcast_reported/, label);
      await h.connect();
      assert.deepEqual([h.reports().length, h.asked(), h.locked()], [4, ['connect', 'connect', 'connect'], 0], label);
    }
  });

  test(`${page} page: another purchase, wallet or network, a hash the server has and a status that takes none report nothing`, async () => {
    for (const [name, options] of Object.entries({
      'the note of another purchase': { noted: 'TEST-2' },
      'another wallet': { connected: `0x${'2'.repeat(64)}` },
      'another network': { profile: { ...PROFILE, chainIdentity: 'd'.repeat(64) } },
      'a hash the server has': { view: native({ reportedTxHash: OTHER }) },
      'a note that names no hash': { note: { nonce: 7, txHash: 'TEST' } },
      'a purchase before the handoff': { status: 'approved' },
      'a payment the server already reads': { status: 'broadcast_reported' },
      'a cancelled purchase': { status: 'cancelled' },
      'an expired purchase': { status: 'expired' },
      'a paid purchase': { status: 'settled_verified' },
    })) {
      const h = await open(page, options);
      assert.deepEqual([h.reports(), h.asked()], [[], []], name);
    }
  });

  test(`${page} page: the report goes out under the link that this page was opened with, as the server stores a hash`, async () => {
    const h = await open(page, { token: 'TEST-link', note: { nonce: 7, txHash: `0x${HASH.toUpperCase()}` } });
    assert.deepEqual(h.reports(), [{ token: 'TEST-link', txHash: HASH }]);
  });

  test(`${page} page: a payment answered with a 0x uppercase hash is reported in its bare form until the server answers or finally refuses it`, async () => {
    const upper = `0x${HASH.toUpperCase()}`;
    const refusedH = await open(page, { status: 'approved', note: null, wallet: () => ({ success: true, data: { hash: upper, nonce: 7 } }), report: [refused('hash_conflict')] });
    await refusedH.click('Send payment from wallet');
    assert.deepEqual(refusedH.reports().map(({ txHash }) => txHash), [HASH]);
    await refusedH.connect();
    await refusedH.click(RECHECK);
    assert.equal(refusedH.reports().length, 1);

    const lostThenHeld = await open(page, { status: 'approved', note: null, wallet: () => ({ success: true, data: { hash: upper, nonce: 7 } }), report: [lost, stillHeld] });
    await lostThenHeld.click('Send payment from wallet');
    assert.deepEqual(lostThenHeld.reports().map(({ txHash }) => txHash), [HASH]);
    await lostThenHeld.connect();
    assert.deepEqual(lostThenHeld.reports().map(({ txHash }) => txHash), [HASH, HASH]);
    await lostThenHeld.connect();
    assert.equal(lostThenHeld.reports().length, 2);
  });
}

test('auto-advance page: after its own checks have ended the page still reports the hash once its wallet is connected', async () => {
  const h = await open('auto-advance', { connected: null, recheck: refused('TEST-refused') });
  await h.clock.advance(1000);
  assert.match(h.log(), /TEST the report was refused/);
  await h.connect();
  assert.deepEqual([h.reports(), h.asked()], [REPORT, ['connect']]);
});

test('plain page: the advice says what verify_deal does and who reports the hash', async () => {
  const noted = await open('plain', { connected: null });
  assert.ok(noted.text().includes(`No resend is offered. ${PROMISE}`), noted.text());
  const without = await open('plain', { note: null });
  assert.ok(without.text().includes('If your wallet shows a transaction hash, keep it. verify_deal only reads the saved purchase and cannot save a new hash.'), without.text());
});

test('auto-advance page: a payment that needs its hash says who reports it', async () => {
  const h = await open('auto-advance', { connected: null, view: { ...native(), verification: { outcome: 'hash_required' } } });
  assert.ok(h.text().includes(`The server needs the transaction hash. ${PROMISE} Recovery remains readback-only.`), h.text());
});
