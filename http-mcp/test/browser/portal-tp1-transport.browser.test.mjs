import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromeSkipReason } from '../helpers/embedded-wallet-fixtures.mjs';
import { enabledBinEnv, spawnBin, startEnabledHttpsNode } from '../helpers/enabled-https-node.mjs';
import { openPortal, testBrowser, transport } from '../helpers/portal-tp1.mjs';
import { readTp1Transport } from '../../public/portal/embedded-wallet/tp1-pin.mjs';
import { DACS_STORAGE_ANCHOR_CHAIN_IDENTITY } from '../../public/portal/embedded-wallet/sdk-provider.mjs';

const options = { skip: chromeSkipReason() || false };
const announced = { writes: 'testnet-tp1', ...transport() };
const otherChain = { chainIdentity: 'a'.repeat(64) };
const proof = 'getWeb2IdentityProofPayload';
const malformed = 'tp1_profile_malformed';
const held = { testnet: { profile: 'held', network: announced.network } };

test('the page rejects malformed testnet wallet announcements before approval or signing', options, async (t) => {
  const browser = await testBrowser(t);
  const read = (input) => readTp1Transport(input, new URL(announced.rpcUrl).origin, DACS_STORAGE_ANCHOR_CHAIN_IDENTITY);
  assert.deepEqual(read(transport()), { ...transport(), held: false, devnetNative: true, tp1: true });
  for (const key of ['rpcUrl', 'bindingUrl', 'authorityUrl']) {
    assert.equal(read({ ...transport(), [key]: announced[key] + '/other' }).refused, malformed);
  }
  for (const key of ['held', 'writes', 'devnetNative', 'tp1', 'unexpected']) {
    assert.equal(read({ ...transport(), [key]: true }).refused, malformed);
  }
  const cases = [['an extra member', { ...transport(), unexpected: true }], ['a conflicting held profile', { ...transport(), ...held }],
    ['a wrong profile', { ...transport(), profile: 'simulated-loopback' }]];
  for (const key of Object.keys(transport())) {
    const candidate = transport();
    delete candidate[key];
    assert.equal(read(candidate).refused, malformed);
    cases.push(['missing ' + key, candidate]);
  }
  for (const [label, candidate] of cases) {
    await t.test(label, async (t) => {
      const { page, headers, log } = await openPortal(t, browser, { profile: { writes: announced.writes, ...candidate } });
      assert.deepEqual(await page.evaluate(() => window.transport), candidate.profile === announced.profile ? candidate : { profile: announced.profile });
      for (const method of ['sign', proof]) {
        const result = await page.evaluate((method) => window.wallet.request({ method, params: method === 'sign' ? ['login'] : [] }), method);
        assert.equal(result.error?.code, malformed);
      }
      assert.deepEqual((await log()).events, []);
      assert.deepEqual(headers, []);
    });
  }
  await t.test('a held announcement remains held', async (t) => {
    const { page } = await openPortal(t, browser, { profile: { writes: 'off', ...held } });
    assert.deepEqual(await page.evaluate(() => window.transport), { profile: 'testnet-held', network: announced.network });
  });
  await t.test('a simulated profile with a broker hint still uses only the loopback transport', async (t) => {
    const profile = { writes: 'simulated-loopback', rpcUrl: new URL('/portal/api/wallet-rpc', announced.rpcUrl).href,
      network: 'simulated', agreementBroker: { enabled: true, kind: 'loopback-test-only' } };
    const { page } = await openPortal(t, browser, { profile });
    assert.equal(await page.evaluate(() => window.transport.profile), profile.writes);
  });
});

test('the enabled bin serves a testnet page that passes all seven announcement members to the wallet without loading a broker', options, async (t) => {
  const browser = await testBrowser(t);
  const directory = await mkdtemp(join(tmpdir(), 'portal-page-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const node = await startEnabledHttpsNode({ mode: 'answer', directory });
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const env = enabledBinEnv({ node, port, dataDir: join(directory, 'store'), settings: {
    DACS_CHAIN_NETWORK: announced.network, DACS_EMBEDDED_WALLET_WRITES: announced.writes } });
  const bin = spawnBin({ binPath: fileURLToPath(new URL('../../bin/dacs-chatgpt-plugin.mjs', import.meta.url)), env });
  t.after(async () => { bin.child.kill(); await bin.closed; await node.close(); });
  assert.ok(await bin.listening, bin.lines.join('\n'));
  const { page, requests } = await openPortal(t, browser, { bin: env.DACS_PUBLIC_ORIGIN });
  assert.ok(requests.some((r) => r.url.endsWith('/portal/assets/intent/start.mjs') && r.method === 'GET'));
  assert.ok(requests.some((r) => r.url.endsWith('/embedded-wallet/profile') && r.method === 'POST'));
  assert.deepEqual(await page.evaluate(() => window.transport), transport(env.DACS_PUBLIC_ORIGIN));
  const profile = await page.evaluate(() => window.wallet.writeProfile());
  assert.equal(profile.profile, announced.profile);
  assert.deepEqual(profile.methods, ['sendTransaction', 'readNativeTransfer']);
  assert.ok(node.requests.length > 0);
  assert.deepEqual(node.unexpected, []);
});

test('the page repeats authority for login and holds proof requests', options, async (t) => {
  const browser = await testBrowser(t);
  await t.test('the page proof action refuses identity writes before a wallet request', async (t) => {
    const { page, click, log } = await openPortal(t, browser, { flow: 'identity', status: 'awaiting_public_proof' });
    await click('Get proof text from my wallet');
    await page.locator('#log .bad').filter({ hasText: 'cannot send payments, publish listings or change identities' }).waitFor();
    assert.deepEqual(await log(), { calls: [], events: [], results: [] });
  });
  for (const method of ['sign', proof]) {
    for (const [label, profile, answer, code] of [
      ['matching authority', announced], ['wrong announcement', { ...announced, ...otherChain }, undefined, 'tp1_identity_unapproved'],
      ['missing member', { ...announced, rpcUrl: undefined }, undefined, malformed],
      ['different authority', announced, otherChain, 'tp1_identity_unapproved'], ['unreachable authority', announced, 'abort', 'tp1_authority_failed'],
    ]) {
      await t.test(method + ' with ' + label, async (t) => {
        const { page, click, log, headers } = await openPortal(t, browser, { flow: 'authorize', profile, answer });
        for (let attempt = 1; attempt <= (answer ? 2 : 1); attempt++) {
          if (method === 'sign') await click('Sign in and allow');
          else await page.evaluate((method) => window.wallet.request({ method, params: [] }), method);
          await page.waitForFunction((count) => window.results.length === count, attempt);
          const { calls, results, events } = await log();
          assert.deepEqual(calls, Array(attempt).fill(method));
          if (method === proof && profile === announced) {
            assert.equal(results.at(-1).success, false);
            assert.equal(results.at(-1).error.code, 'unsupported');
            assert.deepEqual(events, []);
            assert.deepEqual(headers, []);
            continue;
          }
          assert.equal(results.at(-1).success, !code);
          assert.equal(results.at(-1).error?.code, code);
          if (code) assert.deepEqual(events, answer ? Array(attempt).fill('GET') : []);
          else assert.deepEqual(events, ['GET', 'approve', 'sign', 'GET']);
          assert.deepEqual(headers, []);
        }
      });
    }
  }
});
