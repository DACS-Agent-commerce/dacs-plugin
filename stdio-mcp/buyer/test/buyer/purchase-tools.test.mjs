// The four tools on a server that another program made, as the plugin entry adds them. No wallet, no node and no Directory is reached.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

// Purchases are switched off in this file.
await import('../helpers/held-switch.mjs');
const { BUYER_APPROVAL_ORIGIN, PURCHASE_TOOL_NAMES, registerPurchaseTools } = await import('../../src/purchase-tools.mjs');
const { connectTools, expectResult, expectSharedRegistration, watchRegistrations } = await import('../helpers/tool-client.mjs');

const DIRECTORY = 'https://directory.invalid', refused = { code: 'buyer_operation_refused' };
const coords = { listingId: 'report', version: 1, seller: 'did:demos:agent:' + 'a'.repeat(64) };

/** Settings as the plugin gives them, a server of another program, and each request of this process. A request gets the answer of `answer`. */
function setup(t, answer = () => { throw Error('offline'); }) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-tools-')), stateDir = join(dir, 'state'), keystorePath = join(dir, 'wallet.json'), requests = [];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(keystorePath, JSON.stringify({ version: 1, address: '0x' + 'b'.repeat(64) }), { mode: 0o600 });
  t.mock.method(globalThis, 'fetch', async url => { requests.push(new URL(url).origin); return answer(url); });
  const config = { walletMode: 'keystore', network: 'testnet', stateDir, keystorePath, directoryOrigin: DIRECTORY, writesEnabled: true, recipientAllowlist: null,
    expectedChainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, approvalOrigin: BUYER_APPROVAL_ORIGIN };
  return { dir, config, requests, server: new McpServer({ name: 'another-program', version: '1' }), files: () => readdirSync(dir, { recursive: true }).sort() };
}

test('the four tools join the server of another program, and nothing opens or asks before a call needs it', async t => {
  const seen = watchRegistrations(t), { config, requests, server, files } = setup(t, () => Response.json({ listings: [] })), before = files();
  const { close } = registerPurchaseTools(server, config);
  expectSharedRegistration(seen);
  const call = await connectTools(t, server);
  expectResult(await call('dacs_buy', coords), { code: 'funded_purchase_unavailable' }, true);
  expectResult(await call('dacs_purchase_status', { purchaseId: 'pur_' + 'a'.repeat(16) }), { code: 'purchase_not_found' }, true);
  assert.deepEqual([requests, files()], [[], before]);
  await call('dacs_search', {});
  assert.deepEqual([...new Set(requests)], [DIRECTORY]);
  const closing = close();
  assert.equal(close(), closing);
  await closing;
  expectResult(await call('dacs_buy', coords), refused, true);
  assert.deepEqual(files(), before);
});

test('the exported list and its type name exactly the tools that are registered', async t => {
  const seen = watchRegistrations(t), { config, server } = setup(t);
  await registerPurchaseTools(server, config).close();
  assert.ok(Object.isFrozen(PURCHASE_TOOL_NAMES));
  assert.deepEqual([...PURCHASE_TOOL_NAMES], seen.map(({ name }) => name));
  const [, typed] = /export const PURCHASE_TOOL_NAMES: readonly \[([^\]]+)\];/.exec(readFileSync(new URL('../../src/purchase-tools.d.mts', import.meta.url), 'utf8'));
  assert.deepEqual(typed.split(', ').map(name => name.slice(1, -1)), [...PURCHASE_TOOL_NAMES]);
});

test('a node address that cannot be used refuses only the Listing check', async t => {
  for (const chainRpcUrl of [undefined, 'not an address', 'https://rpc.invalid/path', 'http://rpc.invalid/']) {
    await t.test(String(chainRpcUrl), async t => {
      const { config, requests, server } = setup(t);
      registerPurchaseTools(server, { ...config, ...(chainRpcUrl !== undefined && { chainRpcUrl }) });
      const call = await connectTools(t, server);
      expectResult(await call('dacs_get_listing', coords), refused, true);
      assert.deepEqual(requests, []);
      expectResult(await call('dacs_buy', coords), { code: 'funded_purchase_unavailable' }, true);
      expectResult(await call('dacs_purchase_status', { purchaseId: 'pur_' + 'a'.repeat(16) }), { code: 'purchase_not_found' }, true);
    });
  }
});

test('settings that are not a checked keystore mode register nothing', t => {
  const seen = watchRegistrations(t), { config, requests, server, files } = setup(t), before = files();
  const { directoryOrigin, ...withoutDirectory } = config;
  for (const [given, code] of [
    [{ walletMode: undefined, directoryOrigin }, 'wallet_mode_required'],
    [{ ...config, terminal: {} }, 'purchase_config_invalid'],
    [{ ...config, writesEnabled: 'true' }, 'purchase_config_invalid'],
    [{ ...config, network: 'mainnet' }, 'purchase_configuration_refused'],
    [{ ...config, approvalOrigin: 'https://other.invalid' }, 'purchase_composition_invalid'],
  ]) assert.throws(() => registerPurchaseTools(server, given), { code });
  for (const given of [withoutDirectory, { ...config, directoryOrigin: 'http://directory.invalid' }]) assert.throws(() => registerPurchaseTools(server, given));
  assert.deepEqual([seen, requests, files()], [[], [], before]);
});
