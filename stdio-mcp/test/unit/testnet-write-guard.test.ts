import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { KNOWN_TESTNET_HOSTS, loadConfig, writeBlocker } from '../../src/config.js';

test('legacy testnet writes stay disabled', () => {
  assert.equal(KNOWN_TESTNET_HOSTS.size, 0);
  const config = loadConfig({ DEMOS_NETWORK: 'testnet', DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_RPC_URL: 'https://node.invalid' });
  assert.match(writeBlocker(config, true) ?? '', /testnet writes are refused/);
});

test('faucet defaults use reserved invalid hosts', () => {
  const config = loadConfig({});
  assert.equal(config.faucetApiUrl, 'https://faucet-api.invalid/api/request');
  assert.equal(config.faucetPageUrl, 'https://faucet.invalid');
});

test('buyer modules have no built-in RPC endpoint', () => {
  const root = join(import.meta.dirname, '../../buyer/src');
  const origins = (text: string) => text.match(/https?:\/\/[a-z\d.[\]-]+/gi) ?? [];
  const allowed = new Map([
    ['page.mjs', ['http://127.0.0.1']],
    ['runtime.mjs', ['https://rpc.example']],
    ['purchase-settings.mjs', ['https://stdio.invalid']],
  ]);
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.mjs')) continue;
    const text = readFileSync(join(root, file), 'utf8');
    for (const origin of origins(text)) assert.ok(allowed.get(file)?.includes(origin), file);
    assert.ok(origins(text).length <= (allowed.get(file)?.length ?? 0), file);
  }
  assert.equal(loadConfig({ DEMOS_RPC_URL: 'https://legacy.invalid' }).chainRpcUrl, undefined);
});
