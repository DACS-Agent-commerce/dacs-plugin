// Verifies what the purchase page shows for damaged saved payment notes,
// when storage returns other text on read-back, and when a held note exists
// while the stored entry is damaged later.
import test from 'node:test';
import assert from 'node:assert/strict';
import { portalHarness, tabStorage } from './helpers/portal-auto-harness.mjs';

const ID = 'TEST';
const KEY = `dacs:payment:${ID}`;
const HASH = 'a'.repeat(64);
const PINNED = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'TEST', chainIdentity: 'b'.repeat(64), methods: ['sendTransaction'] };
const DOMAIN = { mode: 'public-chain-read', network: PINNED.network, chainIdentity: PINNED.chainIdentity };
const NATIVE = { evidence: { protocol: { stage: 'agreement-anchored', nativePayment: {} } } };
const CHECK_STATUS = "Your wallet was not asked for the payment this time. A payment for this purchase may already have been sent. Do not buy it again. Check the purchase status in ChatGPT. Also look in your wallet's history for this payment; if it is there, keep its transaction hash. Start a new purchase only if the purchase status tells you to.";
const NOT_RECORDED = 'This browser could not record the payment. This browser cannot tell yet whether the payment was sent.';
const DAMAGED_ENTRIES = [
  ['broken JSON', '{bad'],
  ['null', 'null'],
  ['empty list', '[]'],
  ['missing txHash', '{"nonce":7}'],
];
const STATUSES = ['approved', 'payment_handoff', 'payment_uncertain'];

function openPage({ auto = false, initial = 'approved', shared = tabStorage(), wallet = () => ({ success: true, data: { hash: HASH, nonce: 7 } }) } = {}) {
  const view = { evidence: { ...NATIVE.evidence, next: 'TEST-next' } };
  const h = portalHarness({ status: initial, ...view }, async (path, _body, enrich) => {
    if (path.endsWith('/handoff')) return { ok: true, data: { ...enrich({ status: 'payment_handoff', ...view }), payload: enrich.payment({ nonce: 7 }) } };
    return { ok: true, data: enrich({ status: 'payment_handoff', ...view }) };
  }, { auto, domain: DOMAIN, shared, profile: PINNED });
  h.context.fakeProvider.writeProfile = () => PINNED;
  h.context.fakeProvider.setRelayAccess = () => {};
  h.context.fakeProvider.request = async (request) => { h.wallet.push(request); return wallet(request); };
  const flow = h.document.getElementById('flow');
  h.text = () => flow.text;
  h.log = () => h.document.getElementById('log').text;
  h.buttons = () => flow.querySelectorAll('button').map((button) => button.text);
  h.click = (label) => flow.querySelectorAll('button').find((button) => button.text === label).fire('click');
  return h;
}

for (const auto of [false, true]) {
  const entry = auto ? 'automatic' : 'default';
  for (const [label, rawValue] of DAMAGED_ENTRIES) {
    for (const status of STATUSES) {
      test(`${entry} page: damaged payment note (${label}) at ${status} omits the check button and shows CHECK_STATUS`, async () => {
        const shared = tabStorage();
        shared.setItem(KEY, rawValue);
        const h = openPage({ auto, initial: status, shared });
        await h.start();
        const text = h.text();
        assert.match(text, /This payment may have been sent/, `${label} at ${status}: ${text}`);
        assert.ok(text.includes(CHECK_STATUS), `${label} at ${status}: missing CHECK_STATUS in ${text}`);
        assert.ok(!h.buttons().includes('Check this payment in your wallet'), `${label} at ${status}: unexpected check button`);
        assert.ok(!h.buttons().includes('Send payment from wallet'), `${label} at ${status}: unexpected send button`);
        assert.ok(!h.buttons().includes('Approve exact terms'), `${label} at ${status}: unexpected approve button`);
        assert.doesNotMatch(text + h.log(), /Nothing was sent|Nothing was paid|not broadcast/, `${label} at ${status}`);
        assert.equal(h.wallet.length, 0, `${label} at ${status}: wallet must not be asked`);
        assert.equal(shared.getItem(KEY), rawValue, `${label} at ${status}: damaged entry must stay untouched`);
      });
    }
  }
}

test('default page: a storage returning other text on read-back refuses before asking the wallet', async () => {
  const base = tabStorage();
  const shared = {
    getItem: (k) => (k === KEY && base.getItem(k) !== null ? '{bad' : base.getItem(k)),
    setItem: (k, v) => base.setItem(k, v),
    removeItem: (k) => base.removeItem(k),
    keys: () => base.keys(),
    notes: () => base.notes(),
  };
  const h = openPage({ auto: false, initial: 'approved', shared });
  await h.start();
  await h.click('Send payment from wallet');
  assert.equal(h.wallet.length, 0, 'wallet must not be asked when read-back is damaged');
  assert.equal(h.requests.filter(({ path }) => path.endsWith('/handoff')).length, 1);
  assert.doesNotMatch(h.log(), /never requested|not requested in this attempt/i);
  assert.ok(h.log().includes(NOT_RECORDED), `expected NOT_RECORDED in log: ${h.log()}`);
});

test('default page: a held note survives later storage damage and displays its transaction hash', async () => {
  const shared = tabStorage();
  const h = openPage({
    auto: false,
    initial: 'approved',
    shared,
    wallet: () => {
      shared.setItem(KEY, '{bad');
      return { success: false, data: { hash: HASH, nonce: 7 }, error: { code: 'outcome_unknown', message: 'TEST unknown' } };
    },
  });
  await h.start();
  await h.click('Send payment from wallet');
  assert.equal(h.wallet.length, 1);
  assert.equal(shared.getItem(KEY), '{bad', 'damaged stored entry stays untouched');
  assert.ok(h.text().includes(HASH), `expected transaction hash in warning: ${h.text()}`);
  assert.ok(!h.buttons().includes('Check this payment in your wallet'), 'hash warning replaces check button');
  assert.ok(!h.buttons().includes('Send payment from wallet'), 'no payment action may appear');
});
