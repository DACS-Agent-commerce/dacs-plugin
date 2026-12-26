import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { qualifyServedGraph } from '../scripts/served-graph.mjs';
import { withServedBin } from './helpers/served-bin.mjs';
import { installedCopies } from './helpers/installed-copy.mjs';
import { PACKAGE_ROOT, boundedSignal, fetchAsset, readSourceFiles, runInstalledBoot, writeFrozenRoot } from '../scripts/check-embedded-wallet-package.mjs';

test('the disabled package bin serves the wallet assets from a separate package copy and shuts down cleanly', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'wallet-boot-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const installedRoot = join(work, 'plugin');
  mkdirSync(installedRoot, { mode: 0o700 });
  const tarFiles = readSourceFiles(PACKAGE_ROOT);
  for (const path of ['bin', 'src', 'public', 'package.json']) {
    cpSync(join(PACKAGE_ROOT, path), join(installedRoot, path), { recursive: true });
  }
  symlinkSync(join(PACKAGE_ROOT, 'node_modules'), join(work, 'node_modules'), 'junction');

  const results = [];
  await runInstalledBoot({
    installedRoot, project: work, work, frozenRoot: writeFrozenRoot(tarFiles, join(work, 'frozen')), configuration: 'disabled', signal: t.signal,
    add: (name, ok, detail) => results.push({ name, ok, detail }),
  });
  assert.deepEqual(results.filter((r) => !r.ok), []);
  for (const name of [
    'installed bin boots on 127.0.0.1 within 30s',
    'installed server: /health ok with directory/chain/external issuer unconfigured',
    'installed server: MCP tools/list is exactly the named v2 tool set',
    'SIGTERM shutdown exits 0 within 15s',
    'server output contains no cookie key',
    'served graph (disabled) is closed and equals the artifact',
  ]) assert.equal(results.filter((r) => r.name === name).length, 1, name);
});

test('the installed graph compares separate portal copies with the original tarball', { timeout: 540_000 }, async t => {
  const graph = 'served graph (disabled) is closed and equals the artifact';
  const report = await installedCopies(t, async (boot, fixture) => {
    for (const [file, code] of [
      ['seller-session-limits.mjs', 'asset_missing'],
      ['embedded-wallet/tp1-pin.mjs', 'asset_bytes_differ'],
      ['embedded-wallet-bridge.mjs', 'asset_bytes_differ'],
    ]) {
      const failures = await boot(({ root }) => {
        const path = join(root, 'public/portal', file);
        if (code === 'asset_missing') return rmSync(path);
        const bytes = readFileSync(path);
        assert.equal(bytes.subarray(0, 3).toString(), '// ');
        bytes[3] ^= 1;
        writeFileSync(path, bytes);
      });
      assert.deepEqual(failures.map(r => [r.name, r.detail.split(' ').slice(0, 2)]),
        [[graph, [code, '/portal/assets/' + file]]], JSON.stringify(failures));
      assert.ok(!failures[0].detail.includes('; '));
    }
    await t.test('the testnet profile serves the intent graph with a refused startup binding', () => checkIntent(fixture));
  });
  assert.equal(report.status, 'pass', JSON.stringify(report.results.filter(r => !r.ok)));
  assert.deepEqual(report.results.filter(r => r.name === graph), [{ name: graph, ok: true }]);
});

async function checkIntent(fixture) {
  const rpcOrigin = 'https://rpc.dacs-package-check.invalid';
  const env = {
    DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on',
    DACS_EMBEDDED_WALLET_WRITES: 'testnet-tp1', DACS_CHAIN_NETWORK: 'demos-testnet',
    DACS_TP1_TRANSPORT_AUTHORITY: 'dacs-package-check', DACS_CHAIN_RPC_URL: rpcOrigin + '/',
  };
  await withServedBin({ ...fixture, env }, async (origin, signal) => {
    const read = async (path, method) => {
      const result = await fetch(origin + path, { method, redirect: 'manual', signal: boundedSignal(10_000, signal) });
      assert.equal(result.status, 200, path);
      return result.json();
    };
    const health = await read('/health', 'GET');
    assert.equal(health.status, 'ok');
    assert.deepEqual(health.dependencies.chain, { configured: true, rpcOrigin, network: 'demos-testnet' });
    assert.equal(health.sdkPurchases.switch, 'on');
    const { binding } = health.sdkPurchases;
    assert.equal(binding.state, 'refused');
    assert.match(binding.code, /^tp1_authority_(failed|timeout)$/);
    const profile = await read('/portal/api/embedded-wallet/profile', 'POST');
    assert.equal(profile.profile, 'testnet-tp1');
    assert.equal(profile.writes, 'testnet-tp1');
    assert.equal(profile.network, 'demos-testnet');
    const { frozenRoot } = fixture;
    const hooks = await import(pathToFileURL(join(frozenRoot, 'src/portal/intent-hooks.mjs')));
    const findings = await qualifyServedGraph({
      configuration: 'enabled', entryUrl: '/portal/purchase/package-check', frozenRoot, hooks, signal,
      fetchAsset: (d, options) => fetchAsset(origin, d, options),
    });
    assert.deepEqual(findings, []);
    assert.deepEqual((await read('/health', 'GET')).sdkPurchases.binding, binding);
  });
}
