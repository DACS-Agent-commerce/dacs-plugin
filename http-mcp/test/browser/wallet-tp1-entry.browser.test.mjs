import test from 'node:test';
import assert from 'node:assert/strict';
import { TP1_IDENTITY_RECORD, TP1_IDENTITY_RECORD_DIGEST } from '../../public/portal/tp1-identity-record.mjs';
import { createSdkWalletSession, DEVNET_AGREEMENT_STORAGE_KIND } from '../../public/portal/embedded-wallet/sdk-provider.mjs';
import { createFakeIndexedDb } from '../helpers/indexeddb-double.mjs';
import { createFakeClock, createFakeLocks } from '../helpers/wallet-fence-doubles.mjs';
import { portalAuthChallenge } from '../helpers/portal-auth-challenges.mjs';

globalThis.window ??= globalThis;
globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
globalThis.location ??= new URL('http://127.0.0.1/');
const { Demos, validateMnemonic } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');
const { origin } = location;
const { network, chainIdentity, pinVersion } = TP1_IDENTITY_RECORD;
const transactionTransport = { profile: 'testnet-tp1', network, chainIdentity, pinVersion,
  rpcUrl: origin + '/portal/api/devnet-native-wallet-rpc', bindingUrl: origin + '/portal/api/devnet-native-wallet-binding',
  authorityUrl: origin + '/portal/api/tp1/authority' };

test('sign-in and linking work while this device\'s clock is at most 10 s from the server\'s, and are refused unprompted beyond that', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  let serverAheadMs = 0, prompts = 0;
  t.mock.method(globalThis, 'fetch', async (url) => Response.json(String(url).endsWith('/stop-state') ? { stopped: false }
    : { profile: 'testnet-tp1', network, chainIdentity, pinVersion, recordDigest: TP1_IDENTITY_RECORD_DIGEST, observedAt: Date.now() + serverAheadMs }));
  const session = createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, transactionTransport, approve: () => { prompts += 1; return true; } });
  const mnemonic = new Demos().newMnemonic();
  for (const [ahead, code] of [[0], [1_000], [10_000], [10_001, 'tp1_clock_mismatch'], [-10_000], [-10_001, 'tp1_authority_stale']]) {
    for (const purpose of ['account-login', 'link-wallet']) {
      serverAheadMs = ahead;
      prompts = 0;
      session.lock();
      const { address } = await session.importMnemonic(mnemonic);
      const answer = await session.request({ method: 'sign',
        params: [portalAuthChallenge({ purpose, origin, address })] });
      const label = `${purpose}, server ahead by ${ahead} ms`;
      assert.equal(answer.error?.code, code, label);
      assert.equal(prompts, code ? 0 : 1, label);
      if (code === 'tp1_clock_mismatch') assert.match(answer.error.message, /check this device's date and time/);
    }
  }
});

test('TP-1 refuses held paths before HTTP and checks authority first on supported paths', async (t) => {
  const calls = [];
  let admitted = true;
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url);
    if (admitted) return Response.json({ profile: 'testnet-tp1', network, chainIdentity, pinVersion,
      recordDigest: TP1_IDENTITY_RECORD_DIGEST, observedAt: Date.now() });
    return Response.json({ error: 'tp1_authority_failed' }, { status: 409 });
  });
  const session = createSdkWalletSession({ DemosCtor: Demos, validateMnemonic, transactionTransport,
    indexedDB: createFakeIndexedDb(), locks: createFakeLocks(), clock: createFakeClock(),
    approve: () => { calls.push('approve'); return false; } });
  const mnemonic = new Demos().newMnemonic();
  await session.importMnemonic(mnemonic);
  const hash = 'a'.repeat(64);
  for (const [name, method, param, code = 'held_for_review'] of [
    ['native payment without an operation', 'sendTransaction', { content: { type: 'native' } }, 'tp1_effect_context_required'],
    ['Agreement CREATE without an operation', 'sendTransaction', { kind: DEVNET_AGREEMENT_STORAGE_KIND }, 'tp1_effect_context_required'],
    ['storage', 'sendTransaction', { content: { type: 'storageProgram' } }],
    ['pay resume', 'resumeEffect', { lane: '["pay","purchase",0]' }, 'signed_relay_recovery_unavailable'],
    ['create resume', 'resumeEffect', { lane: '["create","purchase"]' }, 'signed_relay_recovery_unavailable'],
    ['proof payload', 'getWeb2IdentityProofPayload', undefined, 'unsupported'],
  ]) {
    await t.test(name, async () => {
      calls.length = 0;
      const request = { method, params: param ? [param] : [] };
      for (const available of [true, false]) {
        admitted = available;
        const answer = await session.request(request);
        assert.deepEqual({ calls: [...calls], code: answer.error?.code }, { calls: [], code });
      }
    });
  }
  admitted = false;
  session.lock();
  await session.importMnemonic(mnemonic);
  for (const [method, param] of [
    ['sign', 'message'],
    ['resumeEffect', { lane: JSON.stringify(['msg', 'purchase', 'approval', hash]) }],
    ['readNativeTransfer', { hash }],
  ]) {
    await t.test(method, async () => {
      calls.length = 0;
      const answer = await session.request({ method, params: [param] });
      assert.deepEqual(calls, [transactionTransport.authorityUrl]);
      assert.equal(answer.error.code, 'tp1_authority_failed');
    });
  }
});
