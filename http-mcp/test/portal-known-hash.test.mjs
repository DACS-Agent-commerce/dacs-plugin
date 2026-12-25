// The purchase page reports a payment's transaction hash that this browser noted, or that the wallet's own record names, while the server
// has none: once per page, alone, by the report route, and only with the purchase's own wallet connected. No wallet request goes with it.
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
const history = (...kinds) => ({ success: true, data: { lane: '["pay","TEST",7]', hash: kinds.length ? HASH : null, records: kinds.map((kind) => ({ kind })) } });

/** Opens `page` on the purchase `status`. `note` is this browser's note, `connected` the wallet at the start, `report` answers the reports in turn. */
async function open(page, { status = 'payment_handoff', view = native(), note = { nonce: 7, txHash: HASH }, noted = 'TEST', shared = tabStorage(), connected = BUYER, profile = PROFILE, wallet = () => assert.fail('no wallet request'), report = [], recheck, token } = {}) {
  if (note) shared.setItem(`dacs:payment:${noted}`, JSON.stringify(note));
  const answers = [...report], saved = { status, ...view };
  const h = portalHarness(saved, async (path, body, enrich) => {
    if (path.endsWith('/handoff')) saved.status = 'payment_handoff';
    if (path.endsWith('/handoff')) return { ok: true, data: { ...enrich({ status: 'payment_handoff', ...native() }), payload: enrich.payment({ nonce: 7 }) } };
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
      await h.connect();
      assert.equal(h.reports().length, 1);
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

  test(`${page} page: a refused or lost report is told once and not repeated`, async () => {
    for (const [answer, said] of [[refused('invalid_report'), true], [refused('hash_conflict'), true], [refused('evidence_limit'), true], [refused('not_found', 404), true], [lost, false]]) {
      const h = await open(page, { report: [answer, answer, answer] });
      assert.deepEqual(h.reports(), REPORT);
      assert.equal(h.log().split(`The payment's transaction hash could not be reported to the server.${said ? ' (TEST the report was refused)' : ''}`).length - 1, 1, h.log());
      assert.match(h.text(), /the wallet may have sent transaction a{64}/);
      await h.connect();
      await h.click(RECHECK);
      assert.deepEqual([h.reports(), h.asked(), h.locked()], [REPORT, ['connect'], 0]);
      assert.deepEqual(h.shared.notes(), ['dacs:payment:TEST']);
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
