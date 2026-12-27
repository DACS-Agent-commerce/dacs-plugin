// Verifies that pinned wallet signing exempts only exact server-built login and
// link challenge messages from saved records, while keeping the raw signing
// option unchanged for hosts with and without the reserved "dacs-" prefix.
import { localEffect } from './helpers/wallet-check.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createSdkWalletSession } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { TP1_IDENTITY_RECORD, TP1_IDENTITY_RECORD_DIGEST } from '../public/portal/tp1-identity-record.mjs';
import { createChallengeService, PURPOSES } from '../src/wallet/challenges.mjs';
import { verifyDemosSignature } from '../src/wallet/demos-signature.mjs';
import { newId } from '../src/util/ids.mjs';
import { createFakeIndexedDb } from './helpers/indexeddb-double.mjs';
import { createFakeClock, createFakeLocks } from './helpers/wallet-fence-doubles.mjs';

globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL('http://127.0.0.1/');
const { Demos, validateMnemonic } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');

const OTHER_ADDRESS = `0x${'71'.repeat(32)}`;
const HOSTS = [
  { origin: 'https://portal.example.invalid', raw: false },
  { origin: 'https://dacs-plugin.example.invalid', raw: true },
];
const { network, chainIdentity, pinVersion } = TP1_IDENTITY_RECORD;

function authorityPayload() {
  return {
    profile: 'testnet-tp1',
    network,
    chainIdentity,
    pinVersion,
    recordDigest: TP1_IDENTITY_RECORD_DIGEST,
    observedAt: Date.now(),
  };
}

function buildLogin(origin, address) {
  const challenges = createChallengeService({ db: { prepare: () => ({ run() {} }) }, origin, ttlSeconds: 300 });
  return challenges.issue({
    purpose: PURPOSES.LOGIN,
    address,
    binding: {
      interaction: 'login-interaction-1',
      client: 'fixture-client',
      resource: `${origin}/mcp`,
      scopes: 'openid offline_access',
    },
  }).message;
}

function buildLink(origin, address, walletContext) {
  const challenges = createChallengeService({ db: { prepare: () => ({ run() {} }) }, origin, ttlSeconds: 300 });
  return challenges.issue({
    purpose: PURPOSES.LINK_WALLET,
    address,
    accountId: newId('acct'),
    binding: {
      'link-expires': String(Date.now() + 600_000),
      'link-nonce': randomBytes(16).toString('base64url'),
      'account-wallets': walletContext,
    },
  }).message;
}

async function openWallet(t, origin) {
  const previousLocation = globalThis.location;
  globalThis.location = new URL(origin);
  t.after(() => { globalThis.location = previousLocation; });

  const indexedDB = createFakeIndexedDb();
  const locks = createFakeLocks();
  const clock = createFakeClock();
  const signed = [];
  const options = [];
  const consents = [];
  const submitted = [];

  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).endsWith('/stop-state')) return Response.json({ stopped: false });
    if (String(url).endsWith('/tp1/authority')) return Response.json(authorityPayload());
    throw new Error(`unexpected fetch: ${url}`);
  });

  class SpyDemos extends Demos {
    async signMessage(message, option) {
      signed.push(message);
      options.push(option);
      return super.signMessage(message, option);
    }
  }

  const transactionTransport = {
    profile: 'testnet-tp1',
    network,
    chainIdentity,
    pinVersion,
    rpcUrl: `${origin}/portal/api/devnet-native-wallet-rpc`,
    bindingUrl: `${origin}/portal/api/devnet-native-wallet-binding`,
    authorityUrl: `${origin}/portal/api/tp1/authority`,
  };
  const wallet = createSdkWalletSession({
    DemosCtor: SpyDemos,
    validateMnemonic,
    transactionTransport,
    approve: (request) => { consents.push(request); return true; },
    indexedDB,
    locks,
    clock,
  });
  t.after(() => wallet.lock());
  const { address } = await wallet.create();
  return { wallet, address, indexedDB, signed, options, consents, submitted };
}

function swapLines(message, indexA, indexB) {
  const lines = message.split('\n');
  const next = [...lines];
  next[indexA] = lines[indexB];
  next[indexB] = lines[indexA];
  return next.join('\n');
}

function dropLine(message, index) {
  const lines = message.split('\n');
  return lines.filter((_, i) => i !== index).join('\n');
}

function variants(message, address) {
  const lines = message.split('\n');
  const list = [
    ['missing statement', dropLine(message, 2)],
    ['missing address', dropLine(message, 6)],
    ['missing first binding field', dropLine(message, 7)],
    ['missing last binding field', dropLine(message, lines.length - 4)],
    ['missing nonce', dropLine(message, lines.length - 3)],
    ['missing issued-at', dropLine(message, lines.length - 2)],
    ['missing expires-at', dropLine(message, lines.length - 1)],
    ['swapped binding fields', swapLines(message, 7, 8)],
    ['swapped closing timestamps', swapLines(message, lines.length - 2, lines.length - 1)],
    ['swapped nonce and issued-at', swapLines(message, lines.length - 3, lines.length - 2)],
    ['another address', message.replace(`address: ${address}`, `address: ${OTHER_ADDRESS}`)],
    ['extra line at end', `${message}\nextra: value`],
    ['trailing newline', `${message}\n`],
    ['extra purpose line', `${message}\npurpose: link-wallet`],
    ['carriage return line endings', message.replaceAll('\n', '\r\n')],
    ['trailing carriage return', `${message}\r`],
    ['carriage return inside last field', `${message.slice(0, -1)}\r${message.slice(-1)}`],
  ];
  return list;
}

function loginVariants(message) {
  return [
    ['renamed client label', message.replace('client: ', 'other-client: ')],
    ['renamed interaction label', message.replace('interaction: ', 'other-interaction: ')],
    ['renamed scopes label', message.replace('scopes: ', 'other-scopes: ')],
  ];
}

for (const { origin, raw } of HOSTS) {
  test(`server-built login and link challenges pass without a saved record on ${origin}`, async (t) => {
    const w = await openWallet(t, origin);
    const messages = [
      ['login', buildLogin(origin, w.address)],
      ['link (none linked)', buildLink(origin, w.address, 'none linked yet')],
      ['link (one linked)', buildLink(origin, w.address, `1 linked, first ${OTHER_ADDRESS.slice(0, 10)}…${OTHER_ADDRESS.slice(-6)}`)],
    ];
    for (const [label, message] of messages) {
      const before = w.signed.length;
      const result = await w.wallet.request({ method: 'sign', params: [message] });
      assert.equal(result.success, true, `${label}: ${JSON.stringify(result.error)}`);
      assert.equal(verifyDemosSignature({ address: w.address, message, signature: result.data.signature }), true, label);
      assert.deepEqual(w.options[before], { algorithm: 'ed25519', raw }, label);
    }
    assert.equal(w.indexedDB.opens, 0);
    assert.equal(w.consents.length, messages.length);
  });

  test(`near-miss login and link messages do not bypass saved-record handling on ${origin}`, async (t) => {
    const w = await openWallet(t, origin);
    const samples = [
      ['login', buildLogin(origin, w.address)],
      ['link', buildLink(origin, w.address, 'none linked yet')],
    ];
    const expectedCode = raw ? 'transaction_preimage_refused' : 'tp1_effect_context_required';
    for (const [kind, message] of samples) {
      const candidates = [
        ...variants(message, w.address),
        ...(kind === 'login' ? loginVariants(message) : []),
      ];
      for (const [label, candidate] of candidates) {
        const res = await w.wallet.request({ method: 'sign', params: [candidate] });
        assert.equal(res.success, false, `${kind} / ${label} should be refused without effect context`);
        assert.equal(res.error?.code, expectedCode, `${kind} / ${label}: ${JSON.stringify(res.error)}`);
      }
    }
    assert.equal(w.consents.length, 0);
    assert.equal(w.signed.length, 0);
    assert.equal(w.indexedDB.opens, 0);
  });
}

test('a non-auth message matching the login header lines on a non-dacs host uses the normal saved-record path', async (t) => {
  const origin = 'https://portal.example.invalid';
  const w = await openWallet(t, origin);
  const candidate = `${buildLogin(origin, w.address)}\nextra: value`;
  const effect = {
    ...localEffect('purchase-1', 'approval', () => w.wallet.getPublicAccount()?.address === w.address),
    approvalRevision: 'rev-1',
    submit: async (signature) => { w.submitted.push(signature); return 'accepted'; },
  };
  const res = await w.wallet.request({ method: 'sign', params: [candidate], effect });
  assert.equal(res.success, true, JSON.stringify(res.error));
  assert.equal(res.data.submitted, 'accepted');
  assert.equal(w.submitted.length, 1);
  assert.ok(w.indexedDB.opens > 0, 'normal path must open and save to the durable record store');
});
