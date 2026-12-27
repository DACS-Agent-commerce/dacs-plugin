// Ordinary message signing stays separate from transaction signing: `sign`
// refuses a transaction hash and any "demos-tx:v1:" string before consent, while
// the wallet's own RPC-auth digest still signs through a module-private path.
import { localEffect } from './helpers/wallet-check.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { canonicalize, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { contentHash, networkIdentityLabel, normalizeDemAmount } from '@kynesyslabs/dacs-client';
// The client's own approval binding and claim-to-address rule, which its package entry does not export.
import { approvalBinding, PURCHASE_RAIL } from '../node_modules/@kynesyslabs/dacs-client/src/purchases.mjs';
import { addressForClaim } from '../node_modules/@kynesyslabs/dacs-client/src/signatures.mjs';
import * as providerModule from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { SELLER_SESSION_DELEGATION_PREFIX } from '../public/portal/seller-session-delegation.mjs';
import { newId } from '../src/util/ids.mjs';
import { createChallengeService, renderChallengeMessage, PURPOSES } from '../src/wallet/challenges.mjs';
import { verifyDemosSignature } from '../src/wallet/demos-signature.mjs';

const { createSdkWalletSession, createDevnetNativeWalletTransport } = providerModule;
globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/' };
globalThis.location = new URL('http://127.0.0.1/');
const { Demos, Identities, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');

const HASH = createHash('sha256').update('a transaction body').digest('hex');
const PAYEE = `0x${'71'.repeat(32)}`;

async function setup(extra = {}) {
  const signed = [], handed = [], options = [];
  class SpyDemos extends Demos {
    constructor(...args) {
      super(...args);
      // The bytes the SDK's own crypto is handed, exactly.
      const sign = this.crypto.sign.bind(this.crypto);
      this.crypto.sign = (algorithm, bytes) => { handed.push(Buffer.from(bytes)); return sign(algorithm, bytes); };
    }
    async signMessage(message, option) {
      signed.push(message);
      options.push(option);
      return super.signMessage(message, option);
    }
  }
  const approvals = [];
  const wallet = createSdkWalletSession({
    DemosCtor: SpyDemos, IdentitiesCtor: Identities, validateMnemonic,
    approve: async (request) => { approvals.push(request); return true; },
    ...extra,
  });
  const { address } = await wallet.create();
  return { wallet, signed, handed, options, approvals, address };
}

const refusal = (res, label) => { assert.equal(res.success, false, label); assert.equal(res.error.code, 'transaction_preimage_refused', label); };

const BOM = '\uFEFF';
const PREIMAGE = /^(0x)?[0-9a-fA-F]{64}$/;
const isPreimage = (text) => PREIMAGE.test(text) || text.startsWith('demos-tx:v1:');
// Check the signed bytes and what a verifier dropping one or all marks would see.
const readings = (bytes) => {
  const once = new TextDecoder().decode(bytes);
  return [Buffer.from(bytes).toString('utf8'), once, once.replace(/^\uFEFF+/, '')];
};
const preimageReached = (handed) => handed.some((bytes) => readings(bytes).some(isPreimage));
// demosdk 4.0.35 encryption/unifiedCrypto.js:18,313 preserves the mark in the Ed25519 input.
const signedText = (bytes) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);

const MIXED = HASH.slice(0, 20).toUpperCase() + HASH.slice(20);
const HASHES = [['lowercase', HASH], ['uppercase', HASH.toUpperCase()], ['mixed-case', MIXED]];
// Every transaction signing form: bare, 0x and 0X hashes in each case, and the
// same with the domain prefix.
const FORMS = HASHES.flatMap(([label, hash]) => ['', '0x', '0X'].flatMap((prefix) => [
  [`${label} ${prefix || 'bare'} hash`, `${prefix}${hash}`],
  [`${label} ${prefix || 'bare'} hash in the domain form`, `demos-tx:v1:7:${prefix}${hash}`],
]));
// Zero-width and other default-ignorable characters (U+FEFF is covered apart).
const IGNORABLE = ['\u200B', '\u200C', '\u200D', '\u2060', '\u00AD', '\u034F', '\u061C', '\u180E', '\u200E', '\u200F', '\u202E', '\u2061', '\u3164', '\uFE0F', '\uFFA0', '\u{E0020}'];
const SPACES = [' ', '\t', '\n', '\r\n'];

for (const [label, message] of [
  ['bare lowercase hash', HASH],
  ['0x-prefixed hash', `0x${HASH}`],
  ['uppercase hash', HASH.toUpperCase()],
  ['0x-prefixed uppercase hash', `0x${HASH.toUpperCase()}`],
  ['mixed-case hash', HASH.slice(0, 20).toUpperCase() + HASH.slice(20)],
]) {
  test(`sign refuses a transaction hash before consent: ${label}`, async (t) => {
    const { wallet, signed, approvals } = await setup();
    t.after(() => wallet.lock());
    refusal(await wallet.request({ method: 'sign', params: [message] }));
    assert.equal(approvals.length, 0);
    assert.equal(signed.length, 0);
  });
}

for (const [label, message] of [
  ['domain string with chain id', `demos-tx:v1:7:${HASH}`],
  ['domain string with 0x hash and big chain id', `demos-tx:v1:9007199254740991:0x${HASH}`],
  ['bare prefix', 'demos-tx:v1:'],
  ['malformed after the prefix', 'demos-tx:v1:not a hash at all'],
]) {  test(`sign refuses the demos-tx:v1: prefix before consent: ${label}`, async (t) => {
    const { wallet, signed, approvals } = await setup();
    t.after(() => wallet.lock());
    refusal(await wallet.request({ method: 'sign', params: [message] }));
    assert.equal(approvals.length, 0);
    assert.equal(signed.length, 0);
  });
}

// Even a verifier that strips a mark must never see a signed transaction preimage.
for (const [label, leading] of [['one', BOM], ['two', BOM + BOM], ['three', BOM.repeat(3)]]) {
  test(`sign refuses every transaction form behind ${label} leading U+FEFF before consent`, async (t) => {
    const { wallet, signed, handed, approvals } = await setup();
    t.after(() => wallet.lock());
    const forms = [...FORMS, ['bare domain prefix', 'demos-tx:v1:'], ['malformed after the prefix', 'demos-tx:v1:not a hash at all']];
    for (const [form, text] of forms) refusal(await wallet.request({ method: 'sign', params: [leading + text] }), form);
    assert.equal(approvals.length, 0);
    assert.equal(signed.length, 0);
    assert.equal(handed.length, 0);
  });
}

// Zero-width and default-ignorable characters are kept by the SDK, so a message
// with one next to a hash signs those exact bytes, which are not a transaction
// form: they sign verbatim. Only a domain-form message that still begins with
// "demos-tx:v1:" (the character comes later) is refused.
test('sign: a default-ignorable character before, inside or after a hash signs verbatim unless the text still begins with demos-tx:v1:', async (t) => {
  const { wallet, signed, handed, approvals, address } = await setup();
  t.after(() => wallet.lock());
  let refused = 0, signedCount = 0;
  for (const [form, text] of FORMS) {
    const domain = text.startsWith('demos-tx:v1:');
    for (const char of IGNORABLE) {
      for (const [where, message, stillPrefixed] of [
        ['before', char + text, false],
        ['inside, near the front', text.slice(0, 5) + char + text.slice(5), false],
        ['inside, near the end', text.slice(0, -20) + char + text.slice(-20), domain],
        ['after', text + char, domain],
      ]) {
        const label = `${form}, U+${char.codePointAt(0).toString(16)} ${where}`;
        const calls = handed.length;
        const res = await wallet.request({ method: 'sign', params: [message] });
        if (stillPrefixed) {
          refusal(res, label);
          assert.equal(handed.length, calls, label);
          refused += 1;
          continue;
        }
        assert.equal(res.success, true, label);
        assert.equal(handed.length, calls + 1, label);
        assert.equal(signedText(handed.at(-1)), message, label);
        assert.equal(preimageReached([handed.at(-1)]), false, label);
        assert.equal(verifyDemosSignature({ address, message, signature: res.data.signature }), true, label);
        signedCount += 1;
      }
    }
  }
  assert.ok(refused > 100 && signedCount > 600, `${refused} refused, ${signedCount} signed`);
  assert.equal(approvals.length, signedCount);
  assert.equal(signed.length, signedCount);
});

test('sign: U+FEFF inside or after a hash is kept by the SDK and signs verbatim; spaces, tabs and newlines around a hash sign verbatim', async (t) => {
  const { wallet, handed, approvals, address } = await setup();
  t.after(() => wallet.lock());
  const messages = [];
  for (const [form, text] of FORMS) {
    const domain = text.startsWith('demos-tx:v1:');
    for (const [where, message, stillPrefixed] of [
      ['U+FEFF inside', text.slice(0, 5) + BOM + text.slice(5), false],
      ['U+FEFF after', text + BOM, domain],
      ...SPACES.flatMap((space) => [
        [`${JSON.stringify(space)} before`, space + text, false],
        [`${JSON.stringify(space)} after`, text + space, domain],
        [`${JSON.stringify(space)} both sides`, space + text + space, false],
        [`U+FEFF then ${JSON.stringify(space)} before`, BOM + space + text, false],
      ]),
    ]) {
      const label = `${form}, ${where}`;
      const calls = handed.length;
      const res = await wallet.request({ method: 'sign', params: [message] });
      if (stillPrefixed) {
        refusal(res, label);
        assert.equal(handed.length, calls, label);
        continue;
      }
      assert.equal(res.success, true, label);
      assert.equal(handed.length, calls + 1, label);
      assert.equal(preimageReached([handed.at(-1)]), false, label);
      assert.equal(signedText(handed.at(-1)), message);
      assert.equal(verifyDemosSignature({ address, message: signedText(handed.at(-1)), signature: res.data.signature }), true, label);
      messages.push(message);
    }
  }
  assert.ok(messages.length > 200);
  assert.equal(approvals.length, messages.length);
});

// Pins the exact bytes the SDK signs. The refusal lets these through because the
// SDK signs them as they are and they are not a transaction form. A future SDK that
// trims or normalises a message changes the bytes and turns these tests red.
// `handed` is what the SDK crypto receives; the signature is checked over the
// expected bytes, so what is actually signed is pinned as well.
const utf8 = (text) => Buffer.from(text, 'utf8');
async function signOnce(message) {
  const { wallet, handed, approvals, address } = await setup();
  const res = await wallet.request({ method: 'sign', params: [message] });
  wallet.lock();
  assert.equal(res.success, true, JSON.stringify(message));
  assert.equal(approvals.length, 1);
  assert.equal(handed.length, 1);
  const bytes = handed[0];
  assert.equal(preimageReached([bytes]), false, JSON.stringify(message));
  const signedOver = (text) => verifyDemosSignature({ address, message: text, signature: res.data.signature });
  return { bytes, signedOver };
}

for (const [name, space] of [['space', ' '], ['tab', '\t'], ['LF', '\n'], ['CRLF', '\r\n']]) {
  for (const [form, hash] of [['bare hash', HASH], ['0x hash', `0x${HASH}`]]) {
    for (const [where, message] of [['before', space + hash], ['after', hash + space], ['both sides', space + hash + space]]) {
      test(`SDK signs the exact bytes: ${name} ${where} a ${form} is not trimmed`, async () => {
        const { bytes, signedOver } = await signOnce(message);
        assert.deepEqual([...bytes], [...utf8(message)]);
        assert.equal(bytes.length, utf8(hash).length + utf8(space).length * (where === 'both sides' ? 2 : 1));
        assert.equal(isPreimage(message), false);
        assert.equal(signedOver(message), true);
        assert.equal(signedOver(hash), false, 'not a signature over the bare hash');
      });
    }
  }
}

for (const [name, char] of [['U+200B', '\u200B'], ['U+200C', '\u200C'], ['U+200D', '\u200D'], ['U+2060', '\u2060']]) {
  for (const [form, hash] of [['bare hash', HASH], ['0x hash', `0x${HASH}`]]) {
    test(`SDK signs the exact bytes: ${name} inside a ${form} is not removed`, async () => {
      const message = hash.slice(0, 30) + char + hash.slice(30);
      const { bytes, signedOver } = await signOnce(message);
      assert.deepEqual([...bytes], [...utf8(message)]);
      assert.equal(bytes.length, utf8(hash).length + utf8(char).length);
      assert.equal(isPreimage(message), false);
      assert.equal(signedOver(message), true);
      assert.equal(signedOver(hash), false, 'not a signature over the hash without the character');
    });
  }
}

// The SDK protocol guard still uses a default decoder (websdk/utils/txSignaturePreimage.js:120-125).
test('a marked DACS proof is refused before approval or signing', async (t) => {
  const { wallet, signed, handed, approvals } = await setup();
  t.after(() => wallet.lock());
  const message = BOM + `dacs-evidence:v1:${HASH}`;
  refusal(await wallet.request({ method: 'sign', params: [message] }), message);
  assert.deepEqual([approvals.length, signed.length, handed.length], [0, 0, 0]);
});

test('SDK signs the exact bytes including one leading U+FEFF before ordinary text', async () => {
  for (const text of ['hello', 'please sign it', `note: dacs-evidence:v1:${HASH}`, `${HASH} and more`, ` ${HASH}`, `x ${HASH}`]) {
    const label = JSON.stringify(text);
    const { bytes, signedOver } = await signOnce(BOM + text);
    assert.deepEqual([...bytes], [...utf8(BOM + text)], label);
    assert.equal(isPreimage(text), false, label);
    assert.equal(signedOver(text), false, `${label}: stripping the mark invalidates the signature`);
    assert.equal(signedOver(BOM + text), true, `${label}: signed with the mark`);
  }
});

// The SDK does not normalise, so a compatibility variant of the prefix or of a
// hash signs its own bytes (which are not a transaction form), and the
// signature verifies over exactly those bytes.
test('sign: NFC and NFKC variants of demos-tx:v1: and of a hash sign verbatim', async (t) => {
  const { wallet, handed, approvals, address } = await setup();
  t.after(() => wallet.lock());
  const fullwidthDigit = HASH.replace(/[0-9]/, (d) => String.fromCharCode(0xFF10 + Number(d)));
  const variants = [
    `demos-tx\uFF1Av1:7:${HASH}`,
    `demos-tx:v\u00B9:7:${HASH}`,
    `demos-tx:v\uFF11:7:${HASH}`,
    `demos\uFF0Dtx:v1:7:${HASH}`,
    `\uFF44emos-tx:v1:7:${HASH}`,
    fullwidthDigit,
    `0x${fullwidthDigit}`,
    `demos-tx\uFF1Av1:7:${fullwidthDigit}`,
  ];
  for (const message of variants) {
    assert.notEqual(message.normalize('NFKC'), message, 'a real compatibility variant');
    assert.equal(message.normalize('NFC'), message);
    const calls = handed.length;
    const res = await wallet.request({ method: 'sign', params: [message] });
    assert.equal(res.success, true, message);
    assert.equal(handed.length, calls + 1);
    assert.equal(signedText(handed.at(-1)), message, 'the SDK signs the text as given');
    assert.equal(isPreimage(signedText(handed.at(-1))), false, message);
    assert.equal(verifyDemosSignature({ address, message, signature: res.data.signature }), true, message);
    assert.equal(verifyDemosSignature({ address, message: message.normalize('NFKC'), signature: res.data.signature }), false, message);
  }
  assert.equal(approvals.length, variants.length);
});

test('reserved protocol messages are refused before approval or signing', async (t) => {
  const { wallet, signed, handed, approvals } = await setup();
  t.after(() => wallet.lock());
  for (const message of [`dacs-unknown:v1:${HASH}`, 'demos-l2ps:foo', 'l2ps-settlement:foo', 'l2ps-im:foo', 'demos-web2:foo', 'dw2p']) {
    refusal(await wallet.request({ method: 'sign', params: [message] }), message);
  }
  assert.deepEqual([approvals.length, signed.length, handed.length], [0, 0, 0]);
});

test('the seller session delegation the portal builds signs its exact bytes after approval, and near misses are refused before it', async (t) => {
  const { wallet, signed, handed, approvals, address } = await setup();
  t.after(() => wallet.lock());
  const message = `${SELLER_SESSION_DELEGATION_PREFIX}{"buyer":"did:demos:agent:${address.slice(2)}","version":"1"}`;
  for (const other of [
    message.replace(SELLER_SESSION_DELEGATION_PREFIX, 'dacs-chatgpt-plugin:seller-session-delegation:v1:'),
    message.replace(':v1:', ':v2:'), SELLER_SESSION_DELEGATION_PREFIX, `${SELLER_SESSION_DELEGATION_PREFIX}[]`, BOM + message,
  ]) refusal(await wallet.request({ method: 'sign', params: [other] }), other);
  assert.deepEqual([approvals.length, signed.length, handed.length], [0, 0, 0]);
  const result = await wallet.request({ method: 'sign', effect: localEffect('purchase', 'delegation', () => wallet.getPublicAccount()?.address === address), params: [message] });
  assert.equal(result.success, true, JSON.stringify(result.error));
  assert.deepEqual(approvals, [{ method: 'sign', address, message }]);
  assert.deepEqual(handed, [Buffer.from(message, 'utf8')]);
  assert.equal(verifyDemosSignature({ address, message, signature: result.data.signature }), true);
});

test('the session begin proof the SDK and gate build signs its exact bytes after approval, and near misses are refused before it', async (t) => {
  const approvals = [];
  let accept = false;
  const { wallet, signed, handed, options, address } = await setup({ approve: (request) => { approvals.push(request); return accept; } });
  t.after(() => wallet.lock());
  const buyer = `did:demos:agent:${address.slice(2)}`;
  const jobId = generateCanonicalJobId();
  const requestId = '11111111-2222-4333-8aaa-555555555555';
  const listingPin = { listingId: 'market-report.v2', version: 3, contentHash: HASH };
  const body = { requestId, jobId, buyer, seller: SELLER, listingPin, scopeHash: createHash('sha256').update('scope').digest('hex'), expiresAt: 1793104200000 };
  const prefix = 'dacs-session-begin:v1:';
  const message = `${prefix}${canonicalize(body)}`;
  const nearMisses = [
    ['leading BOM', BOM + message],
    ['double BOM', BOM + BOM + message],
    ['uppercase prefix', message.replace('dacs-session-begin', 'dacs-Session-begin')],
    ['uppercase version', message.replace(':v1:', ':V1:')],
    ['other version', message.replace(':v1:', ':v2:')],
    ['missing brace', prefix],
    ['array body', `${prefix}[]`],
    ['string body', `${prefix}"x"`],
    ['invalid json', `${prefix}{bad}`],
    ['extra member', `${prefix}${canonicalize({ ...body, extra: 1 })}`],
    ['extra listingPin member', `${prefix}${canonicalize({ ...body, listingPin: { ...listingPin, extra: 1 } })}`],
    ['missing scopeHash', `${prefix}${canonicalize(Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'scopeHash')))}`],
    ['non-canonical whitespace', `${prefix}{ ${message.slice(prefix.length + 1)}`],
    ['uppercase scopeHash', `${prefix}${canonicalize({ ...body, scopeHash: body.scopeHash.toUpperCase() })}`],
    ['uppercase requestId', `${prefix}${canonicalize({ ...body, requestId: requestId.toUpperCase() })}`],
    ['wrong buyer', `${prefix}${canonicalize({ ...body, buyer: `did:demos:agent:${PAYEE.slice(2)}` })}`],
    ['seller equal to buyer', `${prefix}${canonicalize({ ...body, seller: buyer })}`],
    ['malformed seller', `${prefix}${canonicalize({ ...body, seller: 'did:demos:agent:not-hex' })}`],
    ['uppercase seller', `${prefix}${canonicalize({ ...body, seller: SELLER.toUpperCase() })}`],
    ['malformed jobId', `${prefix}${canonicalize({ ...body, jobId: 'not-a-ulid' })}`],
    ['malformed listingId dots', `${prefix}${canonicalize({ ...body, listingPin: { ...listingPin, listingId: '..' } })}`],
    ['malformed listingId newline', `${prefix}${canonicalize({ ...body, listingPin: { ...listingPin, listingId: 'bad\nid' } })}`],
    ['listingPin version zero', `${prefix}${canonicalize({ ...body, listingPin: { ...listingPin, version: 0 } })}`],
    ['listingPin version negative', `${prefix}${canonicalize({ ...body, listingPin: { ...listingPin, version: -1 } })}`],
    ['listingPin version float', `${prefix}${canonicalize({ ...body, listingPin: { ...listingPin, version: 1.5 } })}`],
    ['malformed listing contentHash', `${prefix}${canonicalize({ ...body, listingPin: { ...listingPin, contentHash: HASH.toUpperCase() } })}`],
    ['negative expiresAt', `${prefix}${canonicalize({ ...body, expiresAt: -1 })}`],
    ['float expiresAt', `${prefix}${canonicalize({ ...body, expiresAt: 1.5 })}`],
    ['string expiresAt', `${prefix}${canonicalize({ ...body, expiresAt: String(body.expiresAt) })}`],
  ];
  for (const [label, other] of nearMisses) refusal(await wallet.request({ method: 'sign', params: [other] }), label);
  assert.deepEqual([approvals.length, signed.length, handed.length], [0, 0, 0]);
  accept = false;
  const denied = await wallet.request({ method: 'sign', effect: localEffect('purchase', 'begin', () => wallet.getPublicAccount()?.address === address), params: [message] });
  assert.equal(denied.error.code, 'user_rejected');
  assert.deepEqual([signed.length, handed.length], [0, 0]);
  accept = true;
  const result = await wallet.request({ method: 'sign', effect: localEffect('purchase', 'begin', () => wallet.getPublicAccount()?.address === address), params: [message] });
  assert.equal(result.success, true, JSON.stringify(result.error));
  const prompt = { method: 'sign', address, message };
  assert.deepEqual(approvals, [prompt, prompt]);
  assert.deepEqual(handed, [Buffer.from(message, 'utf8')]);
  assert.deepEqual(options, [{ algorithm: 'ed25519', raw: true }]);
  assert.equal(verifyDemosSignature({ address, message, signature: result.data.signature }), true);
});

test('other portal messages through real createSdkWalletSession: presentation and agreement anchor sign; held completion texts stay refused', async (t) => {
  const { wallet, signed, handed, options, approvals, address } = await setup();
  t.after(() => wallet.lock());
  const jobId = generateCanonicalJobId();
  const allowed = [
    `dacs-bundle-presentation:v1:${HASH}`,
    `dacs-chatgpt-plugin/fixture-sr2-write/v1:dacs3:agreement:${jobId}:${HASH}`,
  ];
  // Completion counter-sign messages in portal.js:742,744 (held in SDK) remain refused by the wallet.
  for (const refused of [
    `dacs-fault-bundle:v1:${HASH}`,
    `dacs-chatgpt-plugin/fixture-sr2-write/v1:stor-${'a'.repeat(40)}:${HASH}`,
    BOM + allowed[0],
    BOM + allowed[1],
    allowed[0].replace(HASH, HASH.toUpperCase()),
  ]) refusal(await wallet.request({ method: 'sign', params: [refused] }), refused);
  assert.deepEqual([approvals.length, signed.length, handed.length], [0, 0, 0]);
  for (const message of allowed) {
    const res = await wallet.request({ method: 'sign', effect: localEffect('purchase', 'signature', () => wallet.getPublicAccount()?.address === address), params: [message] });
    assert.equal(res.success, true, JSON.stringify(res.error));
    assert.equal(verifyDemosSignature({ address, message, signature: res.data.signature }), true);
  }
  assert.deepEqual(signed, allowed);
  assert.deepEqual(options, allowed.map(() => ({ algorithm: 'ed25519', raw: true })));
});

test('a dacs- portal can sign its own login challenge only after approval', async (t) => {
  const previous = globalThis.location;
  t.after(() => { globalThis.location = previous; });
  const approvals = [];
  let accept = false;
  const { wallet, signed, handed, address } = await setup({ approve: (request) => { approvals.push(request); return accept; } });
  t.after(() => wallet.lock());
  for (const origin of ['https://dacs-plugin.example.invalid', 'https://dacs-shop.example.org:8443']) {
    globalThis.location = new URL(origin);
    const challenges = createChallengeService({ db: { prepare: () => ({ run() {} }) }, origin, ttlSeconds: 300 });
    const { message } = challenges.issue({ purpose: PURPOSES.LOGIN, address,
      binding: { client: 'fixture', interaction: 'login-1', resource: `${origin}/mcp`, scopes: 'openid' } });
    const before = signed.length, prompts = approvals.length;
    for (const other of [
      message.replace(globalThis.location.host, 'dacs-other.example.org'),
      message.replace(`origin: ${origin}`, 'origin: https://dacs-other.example.org'),
      message.replace(`resource: ${origin}`, 'resource: https://dacs-other.example.org'),
      message.replace(address, PAYEE), message.replace('account-login', 'unknown'),
      message.replace('Sign in', 'Sign something else'), message.replace('nonce: ', 'nonce: x'), message + '\nextra', BOM + message,
    ]) refusal(await wallet.request({ method: 'sign', params: [other] }), other);
    assert.deepEqual([approvals.length, signed.length, handed.length], [prompts, before, before]);
    accept = false;
    const denied = await wallet.request({ method: 'sign', params: [message] });
    assert.equal(denied.error.code, 'user_rejected');
    assert.deepEqual([signed.length, handed.length], [before, before]);
    accept = true;
    const result = await wallet.request({ method: 'sign', params: [message] });
    assert.equal(result.success, true, JSON.stringify(result.error));
    const prompt = { method: 'sign', address, message };
    assert.deepEqual(approvals.slice(prompts), [prompt, prompt]);
    assert.deepEqual(handed[before], Buffer.from(message, 'utf8'));
    assert.equal(verifyDemosSignature({ address, message, signature: result.data.signature }), true);
  }
});

test('a dacs- portal can link the unlocked wallet only after approval of the exact challenge', async (t) => {
  const previous = globalThis.location;
  t.after(() => { globalThis.location = previous; });
  const approvals = [];
  let accept = false;
  const { wallet, address, signed, handed } = await setup({ approve: (request) => { approvals.push(request); return accept; } });
  t.after(() => wallet.lock());
  const origin = 'https://dacs-plugin.example.invalid';
  globalThis.location = new URL(origin);
  const challenges = createChallengeService({ db: { prepare: () => ({ run() {} }) }, origin, ttlSeconds: 300 });
  for (const context of ['none linked yet', `1 linked, first ${PAYEE.slice(0, 10)}…${PAYEE.slice(-6)}`]) {
    const accountId = newId('acct');
    const { message } = challenges.issue({ purpose: PURPOSES.LINK_WALLET, address, accountId,
      binding: { 'link-expires': String(Date.now() + 600000), 'link-nonce': 'A'.repeat(22), 'account-wallets': context } });
    const before = signed.length, prompts = approvals.length;
    for (const other of [
      message.replace(globalThis.location.host, 'dacs-other.example.org'),
      message.replace(`origin: ${origin}`, 'origin: https://dacs-other.example.org'),
      message.replace(address, PAYEE), message.replace('link-wallet', 'account-login'),
      message.replace('Link this wallet', 'Approve'), message.replace(accountId, 'new-or-existing-by-wallet'),
      message.replace(context, 'unknown'), message.replace('link-expires: ', 'link-expires: x'),
      message.replace('link-nonce: ', 'link-nonce: x'), message.replace('\nnonce: ', '\nnonce: x'),
      message + '\nextra', BOM + message,
    ]) refusal(await wallet.request({ method: 'sign', params: [other] }), other);
    assert.equal(approvals.length, prompts);
    accept = false;
    const denied = await wallet.request({ method: 'sign', params: [message] });
    assert.equal(denied.error.code, 'user_rejected');
    assert.deepEqual([signed.length, handed.length], [before, before]);
    accept = true;
    const result = await wallet.request({ method: 'sign', params: [message] });
    assert.equal(result.success, true, JSON.stringify(result.error));
    const prompt = { method: 'sign', address, message };
    assert.deepEqual(approvals.slice(prompts), [prompt, prompt]);
    assert.deepEqual(handed[before], Buffer.from(message, 'utf8'));
    assert.equal(verifyDemosSignature({ address, message, signature: result.data.signature }), true);
  }
});

const DACS_ORIGINS = ['https://dacs-plugin.example.invalid', 'https://dacs-shop.example.org:8443'];
function restoreLocationAfter(t) {
  const previous = globalThis.location;
  t.after(() => { globalThis.location = previous; });
}
// Issues a challenge through the server's own service and renderer.
const issueAt = (origin, request) => createChallengeService({ db: { prepare: () => ({ run() {} }) }, origin, ttlSeconds: 300 }).issue(request).message;
const randomId = () => randomBytes(16).toString('base64url');
// The binding of agreement-create-routes.mjs, with ids made as the server makes them.
const claimRequest = (address) => ({ purpose: PURPOSES.AGREEMENT_CREATE_CLAIM, address, accountId: newId('acct'), binding: {
  operation: newId('pur'), 'terms-hash': HASH, 'agreement-hash': createHash('sha256').update('agreement').digest('hex'), start: randomId(),
  delivery: randomId(), 'request-hash': createHash('sha256').update('request').digest('hex'), 'delivery-expires': String(Date.now() + 600000),
} });
const OFFLINE_SESSION = { purpose: PURPOSES.OFFLINE_AGREEMENT_BROKER, binding: { operation: 'pur_0123456789abcdef', wallet: PAYEE, 'terms-hash': HASH,
  job: `0${'A'.repeat(25)}`, 'agreement-hash': HASH, network: 'demos-devnet', authorization: 'one immutable Agreement CREATE; no payment or completion' } };

test('a dacs- portal signs the exact bytes of an Agreement record claim only after approval', async (t) => {
  const approvals = [];
  let accept = false;
  const { wallet, signed, handed, options, address } = await setup({ approve: (request) => { approvals.push(request); return accept; } });
  t.after(() => wallet.lock());
  restoreLocationAfter(t);
  for (const origin of DACS_ORIGINS) {
    globalThis.location = new URL(origin);
    const message = issueAt(origin, claimRequest(address));
    const before = signed.length, prompts = approvals.length;
    accept = false;
    const denied = await wallet.request({ method: 'sign', effect: localEffect('purchase', 'createClaim', () => wallet.getPublicAccount()?.address === address), params: [message] });
    assert.equal(denied.error.code, 'user_rejected');
    assert.deepEqual([signed.length, handed.length], [before, before]);
    accept = true;
    const result = await wallet.request({ method: 'sign', effect: localEffect('purchase', 'createClaim', () => wallet.getPublicAccount()?.address === address), params: [message] });
    assert.equal(result.success, true, JSON.stringify(result.error));
    const prompt = { method: 'sign', address, message };
    assert.deepEqual(approvals.slice(prompts), [prompt, prompt]);
    assert.deepEqual(handed.slice(before), [Buffer.from(message, 'utf8')]);
    assert.deepEqual(options.slice(before), [{ algorithm: 'ed25519', raw: true }]);
    assert.equal(verifyDemosSignature({ address, message, signature: result.data.signature }), true);
  }
});

const BAD_HASHES = [HASH.slice(1), `${HASH}0`, HASH.toUpperCase(), `0x${HASH}`, `${HASH.slice(1)}g`];
const BAD_RANDOM_IDS = ['A'.repeat(21), 'A'.repeat(23), `${'A'.repeat(21)}=`, `${'A'.repeat(21)}é`];
const badIds = (prefix) => [`${prefix}_${'A'.repeat(15)}`, `${prefix}_${'A'.repeat(17)}`, `${prefix}_${'A'.repeat(15)}.`, 'A'.repeat(16), `idn_${'A'.repeat(16)}`];
const BAD_TIMES = ['2026-10-03', '2026-10-03T00:00:00Z', '2026-10-03 00:00:00.000Z', '2026-10-03T00:00:00.000+00:00', 'Invalid Date'];
const BAD_CLAIM_VALUES = {
  account: [...badIds('acct'), 'new-or-existing-by-wallet'],
  'agreement-hash': BAD_HASHES,
  delivery: BAD_RANDOM_IDS,
  'delivery-expires': ['NaN', '0', `0${'1'.repeat(12)}`, '1'.repeat(12), '1'.repeat(14), '-1700000000000', '1.7e12'],
  operation: badIds('pur'),
  'request-hash': BAD_HASHES,
  start: BAD_RANDOM_IDS,
  'terms-hash': BAD_HASHES,
  nonce: BAD_RANDOM_IDS,
  'issued-at': BAD_TIMES,
  'expires-at': BAD_TIMES,
};
const HEADER_LINES = 7; // host, blank, statement, blank, origin, purpose, address

// Every way one line of `message` can be missing, repeated, renamed, out of order or badly formed, each with a label.
function alteredChallenges(message, badValues) {
  const lines = message.split('\n'), names = lines.slice(HEADER_LINES).map((line) => line.slice(0, line.indexOf(': ')));
  assert.deepEqual(names, Object.keys(badValues), 'every binding and closing line has bad values');
  const altered = [];
  const add = (label, change) => { const copy = [...lines]; change(copy); altered.push([label, copy.join('\n')]); };
  names.forEach((name, index) => {
    const at = HEADER_LINES + index, value = lines[at].slice(name.length + 2);
    add(`${name} missing`, (copy) => copy.splice(at, 1));
    add(`${name} repeated`, (copy) => copy.splice(at, 0, lines[at]));
    add(`a line added before ${name}`, (copy) => copy.splice(at, 0, 'extra: value'));
    add(`${name} renamed`, (copy) => { copy[at] = `${'x'.repeat(name.length)}: ${value}`; });
    if (index > 0) add(`${name} before ${names[index - 1]}`, (copy) => { [copy[at - 1], copy[at]] = [lines[at], lines[at - 1]]; });
    for (const bad of ['', ` ${value}`, `${value} `, `${value}\t`, ...badValues[name]]) add(`${name}: ${JSON.stringify(bad)}`, (copy) => { copy[at] = `${name}: ${bad}`; });
  });
  lines.forEach((_, at) => add(`a carriage return after line ${at + 1}`, (copy) => { copy[at] += '\r'; }));
  for (const [label, tail] of [['a line', '\nextra'], ['a newline', '\n'], ['a field', '\naccount: other'], ['a second message', `\n${message}`]]) altered.push([`${label} at the end`, message + tail]);
  altered.push(['a leading U+FEFF', BOM + message], ['two leading U+FEFF', BOM + BOM + message]);
  return altered;
}

// Each text `alter(message)` lists is refused before approval on a dacs- portal, and the unaltered challenge of `request(address)` signs.
async function assertAlteredRefused(t, request, alter) {
  const { wallet, signed, handed, approvals, address } = await setup();
  t.after(() => wallet.lock());
  restoreLocationAfter(t);
  const [origin] = DACS_ORIGINS;
  globalThis.location = new URL(origin);
  const message = issueAt(origin, request(address));
  for (const [label, text] of alter(message, address)) {
    assert.notEqual(text, message, label);
    refusal(await wallet.request({ method: 'sign', params: [text] }), label);
  }
  assert.deepEqual([approvals.length, signed.length, handed.length], [0, 0, 0]);
  // The unaltered challenge is accepted, so each refusal above is for its alteration.
  assert.equal((await wallet.request({ method: 'sign', effect: localEffect('purchase', 'createClaim', () => wallet.getPublicAccount()?.address === address), params: [message] })).success, true);
}

// The challenge of `request` with another header, and every alteration of its later lines.
const alteredInFull = (request, badValues) => (message, address) => {
  const [origin, otherOrigin] = DACS_ORIGINS, { purpose } = request(address);
  return [
    ['another portal', issueAt(otherOrigin, request(address))],
    ['another host line', message.replace(new URL(origin).host, new URL(otherOrigin).host)],
    ['another origin line', message.replace(`origin: ${origin}`, `origin: ${otherOrigin}`)],
    ['another scheme', message.replace(`origin: ${origin}`, `origin: ${origin.replace('https', 'http')}`)],
    ['another wallet', issueAt(origin, request(PAYEE))],
    ['another purpose', message.replace(`purpose: ${purpose}`, `purpose: ${PURPOSES.OFFLINE_AGREEMENT_BROKER}`)],
    ['another statement', message.replace('will ask separately', 'will not ask separately')],
    ...alteredChallenges(message, badValues),
  ];
};

test('a dacs- portal refuses every altered Agreement record claim before approval', (t) => assertAlteredRefused(t, claimRequest, alteredInFull(claimRequest, BAD_CLAIM_VALUES)));

const SELLER = `did:demos:agent:${'5e'.repeat(32)}`, OTHER_SELLER = `did:demos:agent:${'a1'.repeat(32)}`;
// The purchase approval as the pinned client binds it, for terms made the way its prepare makes them.
function approvalRequest(address, { price = '2.5', dacs = false } = {}) {
  const { network, chainIdentity } = TP1_APPROVED_IDENTITY_RECORD, accountId = newId('acct');
  const terms = {
    network, rail: PURCHASE_RAIL, domain: { network, rail: PURCHASE_RAIL, mode: 'public-chain-read', chainIdentity }, buyer: { accountId, wallet: address },
    seller: { claim: SELLER, payee: addressForClaim(SELLER) }, listing: { listingId: 'market-report.v2', version: 3, contentHash: contentHash({ listing: 'fixture' }) },
    price: normalizeDemAmount(price), ...(dacs ? { protocol: { jobId: generateCanonicalJobId() } } : {}),
  };
  const state = dacs ? { protocol: { agreement: { hash: contentHash({ agreement: 'fixture' }) }, commitment: { contentHash: contentHash({ commitment: 'fixture' }), signer: SELLER } } } : {};
  return { purpose: PURPOSES.APPROVE_PURCHASE, address, accountId, binding: approvalBinding({ id: newId('pur'), accountId, terms, termsHash: contentHash(terms), state }) };
}
const dacsApprovalRequest = (address) => approvalRequest(address, { dacs: true });
const DACS_FIELDS = ['dacs-agreement', 'dacs-commitment', 'dacs-commitment-signer', 'dacs-job'];

test('a dacs- portal signs the exact bytes of a purchase approval, with and without its DACS fields, only after approval', async (t) => {
  const approvals = [];
  let accept = false;
  const { wallet, signed, handed, options, address } = await setup({ approve: (request) => { approvals.push(request); return accept; } });
  t.after(() => wallet.lock());
  restoreLocationAfter(t);
  // Whole, fractional, the smallest and the largest price the client accepts.
  const requests = ['3', '2.5', '0.000000001', '9007199.254740991'].flatMap((price) => [false, true].map((dacs) => approvalRequest(address, { price, dacs })));
  for (const origin of DACS_ORIGINS) {
    globalThis.location = new URL(origin);
    for (const request of requests) {
      const message = issueAt(origin, request);
      assert.equal(DACS_FIELDS.every((name) => message.includes(`\n${name}: `)), Object.hasOwn(request.binding, 'dacs-job'));
      const before = signed.length, prompts = approvals.length;
      accept = false;
      const denied = await wallet.request({ method: 'sign', effect: localEffect('purchase', 'approval', () => wallet.getPublicAccount()?.address === address), params: [message] });
      assert.equal(denied.error.code, 'user_rejected', message);
      assert.deepEqual([signed.length, handed.length], [before, before]);
      accept = true;
      const result = await wallet.request({ method: 'sign', effect: localEffect('purchase', 'approval', () => wallet.getPublicAccount()?.address === address), params: [message] });
      assert.equal(result.success, true, JSON.stringify(result.error));
      const prompt = { method: 'sign', address, message };
      assert.deepEqual(approvals.slice(prompts), [prompt, prompt]);
      assert.deepEqual(handed.slice(before), [Buffer.from(message, 'utf8')]);
      assert.deepEqual(options.slice(before), [{ algorithm: 'ed25519', raw: true }]);
      assert.equal(verifyDemosSignature({ address, message, signature: result.data.signature }), true);
    }
  }
});

const BAD_CLAIMS = [OTHER_SELLER, SELLER.toUpperCase(), SELLER.replace('did', 'DID'), SELLER.slice(0, -1), `${SELLER}0`, addressForClaim(SELLER)];
const BAD_APPROVAL_VALUES = {
  account: BAD_CLAIM_VALUES.account,
  amount: ['2.50 DEM', '02.5 DEM', '2,5 DEM', '+2.5 DEM', '25e-1 DEM', '2.5', '2.5 dem', '2.5  DEM', '2.5 DEM (testnet)', '2.6 DEM', '2500000000 DEM'],
  'amount-os': ['0', '-2500000000', '02500000000', '2500000000.0', '2.5e9', '0x9502f900', '2_500_000_000', '2500000001', 'NaN', '9'.repeat(400)],
  commitment: BAD_HASHES,
  'dacs-agreement': BAD_HASHES,
  'dacs-commitment': BAD_HASHES,
  'dacs-commitment-signer': BAD_CLAIMS,
  'dacs-job': [`8${'A'.repeat(25)}`, `0${'A'.repeat(24)}`, `0${'A'.repeat(26)}`, `0${'a'.repeat(25)}`, `0${'I'.repeat(25)}`],
  listing: ['market-report', ...[['market-report', '3'], ['market-report', 'v0'], ['market-report', 'v03'], ['market-report', 'v1.5'], ['', 'v3'], ['.', 'v3'], ['..', 'v3'], ['market report', 'v3'],
    ['market@', 'v3'], ['a'.repeat(129), 'v3'], ['marché', 'v3']].map(([id, version]) => `${id}@${version}`)],
  'listing-hash': BAD_HASHES,
  network: ['testnet', 'mainnet', 'demos-devnet', 'DEMOS-TESTNET'],
  // The client's label for a purchase with no bound chain or no identity, then a simulated chain, another chain and other spellings.
  'network-identity': [networkIdentityLabel(null), networkIdentityLabel({ chainIdentity: null }), networkIdentityLabel({}), 'SIMULATED fixture (no real chain identity)', networkIdentityLabel({ chainIdentity: HASH }),
    TP1_APPROVED_IDENTITY_RECORD.chainIdentity, `genesis 0x${TP1_APPROVED_IDENTITY_RECORD.chainIdentity}`, `genesis ${TP1_APPROVED_IDENTITY_RECORD.chainIdentity.toUpperCase()}`],
  operation: badIds('pur'),
  payee: [PAYEE, addressForClaim(OTHER_SELLER), addressForClaim(SELLER).slice(2), addressForClaim(SELLER).toUpperCase(), SELLER],
  rail: ['demos-native', 'demos-native:dem', 'evm:USDC', 'demos-native:DEM@1'],
  seller: BAD_CLAIMS,
  'terms-hash': BAD_HASHES,
  nonce: BAD_RANDOM_IDS,
  'issued-at': BAD_TIMES,
  'expires-at': BAD_TIMES,
};
const BAD_PLAIN_APPROVAL_VALUES = Object.fromEntries(Object.entries(BAD_APPROVAL_VALUES).filter(([name]) => !DACS_FIELDS.includes(name)));

test('a dacs- portal refuses every altered purchase approval before approval', (t) => assertAlteredRefused(t, approvalRequest, alteredInFull(approvalRequest, BAD_PLAIN_APPROVAL_VALUES)));

test('a dacs- portal refuses every altered purchase approval with DACS fields before approval', (t) => assertAlteredRefused(t, dacsApprovalRequest, alteredInFull(dacsApprovalRequest, BAD_APPROVAL_VALUES)));

test('a dacs- portal refuses a purchase approval with only some of its four DACS fields before approval', (t) => assertAlteredRefused(t, dacsApprovalRequest, (message) => {
  const lines = message.split('\n'), partial = [];
  for (let kept = 1; kept < 2 ** DACS_FIELDS.length - 1; kept += 1) {
    const dropped = DACS_FIELDS.filter((_, bit) => !(kept & (1 << bit)));
    partial.push([`without ${dropped.join(', ')}`, lines.filter((line) => !dropped.some((name) => line.startsWith(`${name}: `))).join('\n')]);
  }
  assert.equal(partial.length, 14);
  return partial;
}));

test('a dacs- portal refuses a purchase approval whose two amounts disagree, or whose price is above the client\'s limit, before approval', (t) => assertAlteredRefused(t, approvalRequest, (message) => [
  ['2.5', '2500000001'], ['2.500000001', '2500000000'], ['2.5', '25000000000'], ['25', '2500000000'], ['2.50', '2500000000'], ['3.0', '3000000000'], ['3.', '3000000000'], ['.5', '500000000'],
  ['0', '0'], ['9007199.254740992', '9007199254740992'], ['9007199.254740993', '9007199254740993'],
].map(([amount, os]) => [`${amount} DEM, ${os} OS`, message.replace(/^amount: .*$/m, `amount: ${amount} DEM`).replace(/^amount-os: .*$/m, `amount-os: ${os}`)])));

test('a dacs- portal refuses the offline Agreement session challenge before approval', async (t) => {
  const { wallet, signed, handed, approvals, address } = await setup();
  t.after(() => wallet.lock());
  restoreLocationAfter(t);
  for (const origin of DACS_ORIGINS) {
    globalThis.location = new URL(origin);
    refusal(await wallet.request({ method: 'sign', params: [issueAt(origin, { ...OFFLINE_SESSION, address, accountId: newId('acct') })] }), origin);
  }
  assert.deepEqual([approvals.length, signed.length, handed.length], [0, 0, 0]);
});

test('a page without a web origin refuses a dacs- challenge before approval', async (t) => {
  const { wallet, signed, handed, approvals, address } = await setup();
  t.after(() => wallet.lock());
  restoreLocationAfter(t);
  const message = issueAt(DACS_ORIGINS[0], claimRequest(address));
  for (const location of [undefined, { origin: 'null' }]) {
    globalThis.location = location;
    refusal(await wallet.request({ method: 'sign', params: [message] }), String(location?.origin));
  }
  assert.deepEqual([approvals.length, signed.length, handed.length], [0, 0, 0]);
});

test('a portal whose host does not start with dacs- signs all five challenges as ordinary messages', async (t) => {
  const { wallet, signed, handed, options, approvals, address } = await setup();
  t.after(() => wallet.lock());
  restoreLocationAfter(t);
  const origin = 'https://plugin.example.test', accountId = newId('acct');
  globalThis.location = new URL(origin);
  const terms = { amount: '2.5 DEM', 'amount-os': '2500000000', commitment: HASH, listing: 'market-report', 'listing-hash': HASH, network: 'demos-testnet',
    'network-identity': `genesis ${HASH}`, operation: newId('pur'), payee: PAYEE, rail: 'demos-native:DEM', seller: `did:demos:agent:${PAYEE.slice(2)}`, 'terms-hash': HASH };
  const requests = [
    { purpose: PURPOSES.LOGIN, binding: { client: 'fixture', interaction: 'login-1', resource: `${origin}/mcp`, scopes: 'openid' } },
    { purpose: PURPOSES.LINK_WALLET, accountId, binding: { 'link-expires': String(Date.now() + 600000), 'link-nonce': randomId(), 'account-wallets': 'none linked yet' } },
    { purpose: PURPOSES.APPROVE_PURCHASE, accountId, binding: terms },
    { purpose: PURPOSES.APPROVE_PURCHASE, accountId, binding: { ...terms, 'dacs-job': `0${'A'.repeat(25)}`, 'dacs-agreement': HASH, 'dacs-commitment': HASH, 'dacs-commitment-signer': terms.seller } },
    { ...OFFLINE_SESSION, accountId },
    claimRequest(address),
  ];
  assert.deepEqual(new Set(requests.map(({ purpose }) => purpose)), new Set(Object.values(PURPOSES)));
  const messages = requests.map((request) => issueAt(origin, { ...request, address }));
  for (const message of messages) {
    const result = await wallet.request({ method: 'sign', effect: localEffect('purchase', 'signature', () => wallet.getPublicAccount()?.address === address), params: [message] });
    assert.equal(result.success, true, JSON.stringify(result.error));
    assert.equal(verifyDemosSignature({ address, message, signature: result.data.signature }), true);
  }
  assert.deepEqual(approvals, messages.map((message) => ({ method: 'sign', address, message })));
  assert.deepEqual(signed, messages);
  assert.deepEqual(handed, messages.map((message) => Buffer.from(message, 'utf8')));
  assert.deepEqual(options, messages.map(() => ({ algorithm: 'ed25519', raw: false })));
});

test('ordinary messages still sign after exact approval: DACS agreement, portal challenge, and text that merely holds a hash', async (t) => {
  const { wallet, signed, approvals, address } = await setup();
  t.after(() => wallet.lock());
  const messages = [
    `dacs-payee-bound-agreement:v1:${HASH}`,
    `dacs-evidence:v1:${HASH}`,
    renderChallengeMessage({
      origin: 'https://plugin.example.test', purpose: PURPOSES.LOGIN, address, binding: { account: 'acct_fixture' },
      nonce: 'fixture-nonce', issuedAt: '2026-10-03T00:00:00.000Z', expiresAt: '2026-10-03T00:05:00.000Z',
    }),
    `please sign ${HASH}`,
    `${HASH} and more`,
    `${HASH}\n`,
    ` ${HASH}`,
    HASH.slice(1),
    `${HASH}0`,
    `0x${HASH}0`,
    `x demos-tx:v1:7:${HASH}`,
  ];
  for (const message of messages) {
    const res = await wallet.request({ method: 'sign', effect: localEffect('purchase', 'signature', () => wallet.getPublicAccount()?.address === address), params: [message] });
    assert.equal(res.success, true, message);
    assert.equal(verifyDemosSignature({ address, message, signature: res.data.signature }), true);
  }
  assert.deepEqual(signed, messages);
  assert.deepEqual(approvals.map((a) => a.message), messages);
});

test('RPC authentication still signs its digest; the digest itself is refused as a page message', async (t) => {
  const { wallet, signed, approvals, address } = await setup({
    transactionTransport: createDevnetNativeWalletTransport({ profile: 'devnet-native', network: 'devnet-test', rpcUrl: 'http://127.0.0.1/portal/api/devnet-native-wallet-rpc', bindingUrl: 'http://127.0.0.1/portal/api/devnet-native-wallet-binding' }),
  });
  t.after(() => wallet.lock());
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init }); return { ok: false, json: async () => ({ error: 'network_binding_unavailable' }) }; };
  t.after(() => { globalThis.fetch = realFetch; });
  const tx = { content: { type: 'native', from: address, to: PAYEE, amount: '2500000000', nonce: 1, data: ['native', { nativeOperation: 'send', args: [PAYEE, '2500000000'] }] } };
  const res = await wallet.request({ method: 'sendTransaction', params: [tx],
    effect: localEffect('purchase', 'payment', () => wallet.getPublicAccount()?.address === address) });
  assert.equal(res.success, false);
  assert.equal(calls.length, 1);
  const headers = calls[0].init.headers;
  assert.equal(headers.identity, `ed25519:${address}`);
  const digest = createHash('sha256').update(`ed25519:${address}:${headers.timestamp}`).digest('hex');
  assert.deepEqual(signed, [digest]);
  assert.match(headers.signature, /^[0-9a-f]{128}$/);
  assert.equal(verifyDemosSignature({ address, message: digest, signature: headers.signature }), true);
  assert.equal(approvals.length, 0);
  // The same digest, asked for by a page, is a 64-hex string: refused.
  refusal(await wallet.request({ method: 'sign', params: [digest] }));
  assert.deepEqual(signed, [digest]);
  assert.equal(approvals.length, 0);
});

test('no page request method or exported name reaches the internal RPC-auth signer', async (t) => {
  const { wallet, signed, approvals } = await setup();
  t.after(() => wallet.lock());
  const surface = [...Object.keys(providerModule), ...Object.keys(wallet)];
  assert.deepEqual(surface.filter((name) => /sign|auth/i.test(name)), []);
  for (const method of ['signRpcAuthDigest', 'sourceAuthHeaders', 'signMessage', 'signRpcAuth', 'rpcAuth', 'sha256HexOfText']) {
    for (const params of [undefined, [HASH], [{ address: '0x', timestamp: '1' }], ['0x', '1']]) {
      const res = await wallet.request({ method, params });
      assert.equal(res.success, false, method);
      assert.equal(res.error.code, 'unsupported', method);
    }
  }
  assert.equal(signed.length, 0);
  assert.equal(approvals.length, 0);
});

// Fixed-seed generator (mulberry32).
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('property: no input reaches the SDK signer as a hash or a demos-tx:v1: string (2400 random cases, fixed seed)', async (t) => {
  const { wallet, signed, handed, approvals, address } = await setup();
  t.after(() => wallet.lock());
  const rand = seeded(0x316);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const hex = () => Array.from({ length: 64 }, () => pick('0123456789abcdef')).join('');
  const recase = (text) => pick([(s) => s, (s) => s.toUpperCase(), (s) => [...s].map((c) => (rand() < 0.5 ? c.toUpperCase() : c)).join('')])(text);
  const pieces = [BOM, BOM, ...IGNORABLE, ...SPACES, 'x', 'note: ', 'please sign '];
  const noise = () => Array.from({ length: rand() < 0.5 ? 0 : 1 + Math.floor(rand() * 3) }, () => pick(pieces)).join('');
  const lead = () => (rand() < 0.3 ? BOM.repeat(1 + Math.floor(rand() * 2)) : '') + noise();
  const core = () => {
    const kind = Math.floor(rand() * 6);
    const hash = recase(hex());
    if (kind === 0) return hash;
    if (kind === 1) return pick(['0x', '0X']) + hash;
    if (kind === 2) return `demos-tx:v1:${Math.floor(rand() * Number.MAX_SAFE_INTEGER)}:${pick(['', '0x'])}${hash}`;
    if (kind === 3) return pick(['demos-tx:v1:', 'demos-tx:v1:junk']);
    if (kind === 4) return `${pick(['sign ', 'proof of ', ''])}${hash}${pick([' and more', '0', ''])}`;
    return `dacs-evidence:v1:${hash}`;
  };
  const verifierText = (message) => new TextDecoder().decode(new TextEncoder().encode(message));
  let refused = 0, ok = 0, rawStringPasses = 0;
  const CASES = 2400;
  for (let i = 0; i < CASES; i += 1) {
    let message = core();
    if (rand() < 0.4) { const at = Math.floor(rand() * message.length); message = message.slice(0, at) + pick(pieces) + message.slice(at); }
    message = lead() + message + noise();
    const calls = handed.length, asked = approvals.length;
    // A check on the raw string passes this message, yet a verifier dropping the mark sees a transaction form.
    const rawStringMisses = !isPreimage(message) && isPreimage(verifierText(message));
    const res = await wallet.request({ method: 'sign', params: [message] });
    if (rawStringMisses) {
      rawStringPasses += 1;
      refusal(res, JSON.stringify(message));
    }
    if (!res.success) {
      refusal(res, JSON.stringify(message));
      assert.equal(handed.length, calls, 'a refused message never reaches the signer');
      assert.equal(approvals.length, asked, 'a refused message is never shown for approval');
      refused += 1;
      continue;
    }
    ok += 1;
    assert.equal(handed.length, calls + 1);
    assert.equal(preimageReached(handed.slice(calls)), false, JSON.stringify(message));
    assert.equal(signedText(handed.at(-1)), message);
    assert.equal(verifyDemosSignature({ address, message: signedText(handed.at(-1)), signature: res.data.signature }), true, JSON.stringify(message));
  }
  // Not vacuous: the generator hit messages a raw-string check passes, and each was refused above.
  assert.equal(refused + ok, CASES);
  t.diagnostic(`${CASES} cases: ${refused} refused, ${ok} signed, ${rawStringPasses} that a raw-string check passes`);
  assert.ok(refused > 300 && ok > 300 && rawStringPasses > 50, `${refused} refused, ${ok} signed, ${rawStringPasses} raw-string misses`);
  assert.equal(signed.length, ok);
  assert.equal(approvals.length, ok);
});
