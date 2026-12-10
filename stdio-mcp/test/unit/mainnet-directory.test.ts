/**
 * the default Directory is testnet, so a mainnet setup gets the Directory discovery
 * tools only when DACS_DIRECTORY_URL is set explicitly. Testnet behaviour is unchanged.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { harness } from '../helpers.js';
import { DEFAULT_DIRECTORY_URL, loadConfig } from '../../src/config.js';

const MAINNET = { DEMOS_NETWORK: 'mainnet', DEMOS_ALLOW_MAINNET: '1', DEMOS_RPC_URL: 'https://rpc.example' };
const DISCOVERY_TOOLS = ['demos_dacs_discover', 'demos_dacs_listing_check'] as const;

/** A Directory that answers every request with HTTP 503, so a registered tool reports the status. */
async function unavailableDirectory() {
  const server = http.createServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unavailable' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

type CallResult = { isError?: boolean; text: string };
const callTool = async (h: Awaited<ReturnType<typeof harness>>, name: string, args: Record<string, unknown>): Promise<CallResult> => {
  try {
    const r = await h.call(name, args);
    return { isError: r.isError, text: String(r.text) };
  } catch (e) {
    return { isError: true, text: String((e as Error)?.message ?? e) };
  }
};
const argsFor = (name: string): Record<string, unknown> =>
  name === 'demos_dacs_discover' ? { q: 'x' } : { listing_id: 'svc-1', version: 1, seller: 'did:demos:agent:' + '1'.repeat(64) };

// ---- config ----
test('testnet: discovery is configured with the default Directory', () => {
  const c = loadConfig({});
  assert.equal(c.network, 'testnet');
  assert.equal(c.directoryUrl, DEFAULT_DIRECTORY_URL);
  assert.equal(c.directoryConfigured, true);
});

test('testnet: an explicit DACS_DIRECTORY_URL is configured', () => {
  const c = loadConfig({ DACS_DIRECTORY_URL: 'https://directory.example' });
  assert.equal(c.directoryUrl, 'https://directory.example');
  assert.equal(c.directoryConfigured, true);
});

test('mainnet without DACS_DIRECTORY_URL: discovery is not configured', () => {
  for (const unset of [undefined, '', '   ', '${user_config.directory_url}']) {
    const env: Record<string, string> = { ...MAINNET };
    if (unset !== undefined) env.DACS_DIRECTORY_URL = unset;
    const c = loadConfig(env);
    assert.equal(c.network, 'mainnet');
    assert.equal(c.directoryConfigured, false, JSON.stringify(unset));
  }
});

test('mainnet with an explicit DACS_DIRECTORY_URL: discovery is configured for that origin', () => {
  const c = loadConfig({ ...MAINNET, DACS_DIRECTORY_URL: 'https://mainnet-directory.example' });
  assert.equal(c.directoryUrl, 'https://mainnet-directory.example');
  assert.equal(c.directoryConfigured, true);
});

test('mainnet: an invalid explicit DACS_DIRECTORY_URL is still refused at config load', () => {
  assert.throws(() => loadConfig({ ...MAINNET, DACS_DIRECTORY_URL: 'http://directory.example' }), /DACS_DIRECTORY_URL/);
});

// ---- tool registration ----
test('testnet: both discovery tools are registered and query the configured Directory', async () => {
  const dir = await unavailableDirectory();
  try {
    const h = await harness({ DACS_DIRECTORY_URL: dir.url });
    const r = await callTool(h, 'demos_dacs_discover', { q: 'x' });
    assert.equal(r.isError, true);
    assert.match(r.text, /HTTP 503/);
    for (const name of DISCOVERY_TOOLS) {
      assert.doesNotMatch((await callTool(h, name, argsFor(name))).text, /not found/i, name);
    }
  } finally {
    await dir.close();
  }
});

test('mainnet with an explicit DACS_DIRECTORY_URL: both discovery tools are registered', async () => {
  const dir = await unavailableDirectory();
  try {
    const h = await harness({ ...MAINNET, DACS_DIRECTORY_URL: dir.url });
    assert.equal(h.config.network, 'mainnet');
    const r = await callTool(h, 'demos_dacs_discover', { q: 'x' });
    assert.equal(r.isError, true);
    assert.match(r.text, /HTTP 503/);
    for (const name of DISCOVERY_TOOLS) {
      assert.doesNotMatch((await callTool(h, name, argsFor(name))).text, /not found/i, name);
    }
  } finally {
    await dir.close();
  }
});

test('mainnet without DACS_DIRECTORY_URL: neither discovery tool is registered', async () => {
  const h = await harness({ ...MAINNET, DACS_DIRECTORY_URL: '' });
  assert.equal(h.config.network, 'mainnet');
  assert.equal(h.config.directoryConfigured, false);
  for (const name of DISCOVERY_TOOLS) {
    const r = await callTool(h, name, argsFor(name));
    assert.equal(r.isError, true, name);
    assert.match(r.text, /not found/i, name);
  }
});
