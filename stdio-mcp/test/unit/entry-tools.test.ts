/**
 * The plugin entry registers the four buyer tools over stdio, only with both
 * wallet modes on, and never over keyless http. This test starts the entry in a
 * child process for every wallet-mode and buyer-wallet-mode combination accepted
 * by loadConfig and checks the exact tool list over MCP. The combination with both
 * modes on needs the buyer's packages and `npm run build` first.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadConfig, writeBlocker } from '../../src/config.js';

const ENTRY_PATH = join(import.meta.dirname, '../../src/index.ts');
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

const BUYER_TOOLS = [
  'dacs_search',
  'dacs_get_listing',
  'dacs_buy',
  'dacs_purchase_status',
] as const;

const WRONG_BUYER_TOOLS = 'The buyer tools belong on stdio with both wallet modes on, and nowhere else.';

const WALLET_MODES = [undefined, 'off', 'purchase-only'] as const;
const BUYER_WALLET_MODES = [undefined, 'off', 'keystore'] as const;

type WalletMode = (typeof WALLET_MODES)[number];
type BuyerWalletMode = (typeof BUYER_WALLET_MODES)[number];
interface ModeCombo {
  walletMode: WalletMode;
  buyerWalletMode: BuyerWalletMode;
  label: string;
}

const EXPECTED_STDIO_TOOLS = [
  'demos_alignment_heartbeat',
  'demos_alignment_resume',
  'demos_alignment_status',
  'demos_alignment_verify',
  'demos_balance',
  'demos_dacs_discover',
  'demos_dacs_listing_check',
  'demos_dacs_listing_verify',
  'demos_dacs_receipt_verify',
  'demos_identity_lookup',
  'demos_network_info',
  'demos_onboard_status',
  'demos_storage_read',
  'demos_tx_get',
] as const;

const EXPECTED_STDIO_WRITE_TOOLS = [
  ...EXPECTED_STDIO_TOOLS,
  'demos_dacs_accept_prepare',
  'demos_dacs_create_offer_prepare',
  'demos_dacs_listing_prepare',
  'demos_identity_attest_prepare',
  'demos_identity_proof_payload',
  'demos_onboard_check_proof',
  'demos_onboard_create_wallet',
  'demos_onboard_fund',
  'demos_onboard_set_limit',
  'demos_onboard_test_payment',
  'demos_tx_cancel',
  'demos_tx_prepare',
  'demos_tx_submit',
].sort();

// KNOWN_TESTNET_HOSTS is empty in this release (testnet-write-guard.test.ts), so the mainnet
// opt-in with the repository's non-routable fixture URLs is the config where the entry passes
// writeBlocker and registers write tools past server.ts:590 without touching the network.
const WRITES_ON_ENV: Record<string, string> = {
  DEMOS_MCP_ENABLE_WRITES: '1',
  DEMOS_NETWORK: 'mainnet',
  DEMOS_ALLOW_MAINNET: '1',
  DEMOS_RPC_URL: 'https://rpc.example',
  DACS_DIRECTORY_URL: 'https://directory.invalid',
};

const EXPECTED_HTTP_TOOLS = [
  'demos_alignment_heartbeat',
  'demos_alignment_resume',
  'demos_alignment_status',
  'demos_alignment_verify',
  'demos_balance',
  'demos_dacs_accept_prepare',
  'demos_dacs_create_offer_prepare',
  'demos_dacs_discover',
  'demos_dacs_listing_check',
  'demos_dacs_listing_prepare',
  'demos_dacs_listing_verify',
  'demos_dacs_receipt_verify',
  'demos_identity_attest_prepare',
  'demos_identity_lookup',
  'demos_network_info',
  'demos_storage_read',
  'demos_tx_get',
  'demos_tx_prepare',
] as const;

function childEnv(
  stateDir: string,
  walletMode: WalletMode,
  buyerWalletMode: BuyerWalletMode,
  extra?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: stateDir,
    TMPDIR: tmpdir(),
    DEMOS_STATE_DIR: stateDir,
    DEMOS_MCP_ENABLE_WRITES: '0',
    DEMOS_CONFIRM_CHANNELS: 'stderr',
    DEMOS_APPROVAL_PAGE: '0',
    DACS_DIRECTORY_ORIGIN: 'https://directory.invalid',
    ...extra,
  };
  if (walletMode !== undefined) env.DEMOS_WALLET_MODE = walletMode;
  if (buyerWalletMode !== undefined) env.DACS_BUYER_WALLET_MODE = buyerWalletMode;
  return env;
}

function formatMode(value: string | undefined): string {
  return value === undefined ? '<unset>' : value;
}

function acceptedCombinations(stateDir: string): ModeCombo[] {
  const accepted: ModeCombo[] = [];
  for (const walletMode of WALLET_MODES) {
    for (const buyerWalletMode of BUYER_WALLET_MODES) {
      try {
        loadConfig(childEnv(stateDir, walletMode, buyerWalletMode));
      } catch {
        continue;
      }
      accepted.push({
        walletMode,
        buyerWalletMode,
        label: `DEMOS_WALLET_MODE=${formatMode(walletMode)} DACS_BUYER_WALLET_MODE=${formatMode(buyerWalletMode)}`,
      });
    }
  }
  return accepted;
}

function assertEntryTools(actual: readonly string[], expected: readonly string[], label: string): void {
  const buyerToolsIn = (names: readonly string[]) => names.filter((name) => (BUYER_TOOLS as readonly string[]).includes(name)).sort();
  const presentBuyerTools = buyerToolsIn(actual);
  assert.deepEqual(
    presentBuyerTools,
    buyerToolsIn(expected),
    `${label}: wrong buyer tools on the plugin entry (${presentBuyerTools.join(', ') || 'none'}). ${WRONG_BUYER_TOOLS}`,
  );

  const sortedActual = [...actual].sort();
  const sortedExpected = [...expected].sort();
  const missing = sortedExpected.filter((name) => !sortedActual.includes(name));
  const unexpected = sortedActual.filter((name) => !sortedExpected.includes(name));
  const duplicates = sortedActual.filter((name, i) => i > 0 && name === sortedActual[i - 1]);
  assert.deepEqual(
    sortedActual,
    sortedExpected,
    `${label}: tool list changed (missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'}; duplicates: ${duplicates.join(', ') || 'none'})`,
  );
}

async function listStdioTools(combo: ModeCombo, extra?: Record<string, string>): Promise<string[]> {
  const stateDir = mkdtempSync(join(tmpdir(), 'entry-tools-stdio-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', TSX_LOADER, ENTRY_PATH],
    env: childEnv(stateDir, combo.walletMode, combo.buyerWalletMode, extra),
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer | string) => {
    stderr += chunk.toString();
  });
  const client = new Client({ name: 'entry-tools-test', version: '0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    return tools.map((tool) => tool.name);
  } catch (err) {
    throw new Error(`${combo.label} (stdio) failed: ${(err as Error).message}\nstderr:\n${stderr}`);
  } finally {
    await client.close().catch(() => {});
    await transport.close().catch(() => {});
    rmSync(stateDir, { recursive: true, force: true });
  }
}

async function listHttpTools(combo: ModeCombo): Promise<string[]> {
  const stateDir = mkdtempSync(join(tmpdir(), 'entry-tools-http-'));
  const child = spawn(process.execPath, ['--import', TSX_LOADER, ENTRY_PATH, '--transport', 'http'], {
    env: childEnv(stateDir, combo.walletMode, combo.buyerWalletMode, { DEMOS_MCP_HTTP_PORT: '0' }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(child, 'exit');
  let stderr = '';
  try {
    let url = '';
    let authFile = '';
    for await (const chunk of child.stderr.setEncoding('utf8')) {
      stderr += chunk;
      const m = /keyless http (http:\/\/127\.0\.0\.1:\d+\/mcp) [^\n]*auth_file=([^\n]+)\n/.exec(stderr);
      if (m) {
        url = m[1]!;
        authFile = m[2]!.trim();
        break;
      }
    }
    if (!url || !authFile) {
      throw new Error(`keyless http entry exited before listening\nstderr:\n${stderr}`);
    }
    const { bearer } = JSON.parse(readFileSync(authFile, 'utf8')) as { bearer: string };
    const client = new Client({ name: 'entry-tools-http-test', version: '0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      return tools.map((tool) => tool.name);
    } finally {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 5_000);
      timer.unref();
      await exited;
      clearTimeout(timer);
    }
    rmSync(stateDir, { recursive: true, force: true });
  }
}

async function runPooled<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

test('plugin entry over stdio registers the exact expected tools, and the buyer tools only with both modes on, in every accepted mode combination', { timeout: 180_000 }, async () => {
  const probeDir = mkdtempSync(join(tmpdir(), 'entry-tools-probe-'));
  let combos: ModeCombo[];
  try {
    combos = acceptedCombinations(probeDir);
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  assert.ok(combos.length > 0, 'at least one accepted mode combination must run');
  await runPooled(combos, 3, async (combo) => {
    const names = await listStdioTools(combo);
    const expected = EXPECTED_STDIO_TOOLS.filter(name => combo.walletMode !== 'purchase-only' || !name.startsWith('demos_dacs_'));
    const hasBuyer = combo.walletMode === 'purchase-only' && combo.buyerWalletMode === 'keystore';
    assertEntryTools(names, hasBuyer ? [...expected, ...BUYER_TOOLS] : expected, `stdio (${combo.label})`);
  });
  assert.deepEqual(
    combos.map((c) => [c.walletMode, c.buyerWalletMode]),
    [
      [undefined, undefined],
      [undefined, 'off'],
      [undefined, 'keystore'],
      ['off', undefined],
      ['off', 'off'],
      ['off', 'keystore'],
      ['purchase-only', undefined],
      ['purchase-only', 'off'],
      ['purchase-only', 'keystore'],
    ],
  );
});

test('plugin entry over stdio with writes enabled registers the exact expected write tools and no buyer tools', { timeout: 180_000 }, async () => {
  const probeDir = mkdtempSync(join(tmpdir(), 'entry-tools-writes-probe-'));
  let combos: ModeCombo[];
  try {
    combos = acceptedCombinations(probeDir).filter((combo) =>
      writeBlocker(loadConfig(childEnv(probeDir, combo.walletMode, combo.buyerWalletMode, WRITES_ON_ENV)), true) === null,
    );
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  assert.deepEqual(
    combos.map((c) => [c.walletMode, c.buyerWalletMode]),
    [
      [undefined, undefined],
      [undefined, 'off'],
      [undefined, 'keystore'],
      ['off', undefined],
      ['off', 'off'],
      ['off', 'keystore'],
    ],
  );
  await runPooled(combos, 3, async (combo) => {
    const names = await listStdioTools(combo, WRITES_ON_ENV);
    assertEntryTools(names, EXPECTED_STDIO_WRITE_TOOLS, `stdio writes on (${combo.label})`);
  });
});

test('plugin entry over keyless http registers the exact expected tools and no buyer tools in every accepted mode combination', { timeout: 180_000 }, async () => {
  const probeDir = mkdtempSync(join(tmpdir(), 'entry-tools-probe-'));
  let combos: ModeCombo[];
  try {
    combos = acceptedCombinations(probeDir);
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  assert.ok(combos.length > 0, 'at least one accepted mode combination must run');
  await runPooled(combos, 3, async (combo) => {
    const names = await listHttpTools(combo);
    const expected = EXPECTED_HTTP_TOOLS.filter(name => combo.walletMode !== 'purchase-only' || !name.startsWith('demos_dacs_'));
    assertEntryTools(names, expected, `http (${combo.label})`);
  });
});

test('tool-list check turns red for any buyer tool, missing tool, unexpected tool, or duplicate', () => {
  for (const tool of BUYER_TOOLS) {
    assert.equal((EXPECTED_STDIO_TOOLS as readonly string[]).includes(tool), false, tool);
    assert.equal((EXPECTED_STDIO_WRITE_TOOLS as readonly string[]).includes(tool), false, tool);
    assert.equal((EXPECTED_HTTP_TOOLS as readonly string[]).includes(tool), false, tool);
    for (const sample of [[...EXPECTED_STDIO_TOOLS, tool], [...EXPECTED_STDIO_WRITE_TOOLS, tool], [tool]]) {
      assert.throws(
        () => assertEntryTools(sample, EXPECTED_STDIO_TOOLS, 'control'),
        (err: unknown) =>
          err instanceof assert.AssertionError &&
          err.message.includes(tool) &&
          err.message.includes(WRONG_BUYER_TOOLS),
      );
    }
    const withBuyer = [...EXPECTED_STDIO_TOOLS, ...BUYER_TOOLS];
    assertEntryTools(withBuyer, withBuyer, 'control');
    assert.throws(
      () => assertEntryTools(withBuyer.filter((name) => name !== tool), withBuyer, 'control'),
      (err: unknown) => err instanceof assert.AssertionError && err.message.includes(WRONG_BUYER_TOOLS),
    );
  }

  for (const [surface, expected] of [
    ['stdio', EXPECTED_STDIO_TOOLS],
    ['stdio-writes', EXPECTED_STDIO_WRITE_TOOLS],
    ['http', EXPECTED_HTTP_TOOLS],
  ] as const) {
    assert.throws(
      () => assertEntryTools(expected.slice(1), expected, surface),
      (err: unknown) =>
        err instanceof assert.AssertionError &&
        err.message.includes('missing:') &&
        err.message.includes(expected[0]!),
    );
    assert.throws(
      () => assertEntryTools([...expected, 'demos_unlisted_tool'], expected, surface),
      (err: unknown) =>
        err instanceof assert.AssertionError &&
        err.message.includes('unexpected:') &&
        err.message.includes('demos_unlisted_tool'),
    );
    assert.throws(
      () => assertEntryTools([...expected, expected[0]!], expected, surface),
      (err: unknown) =>
        err instanceof assert.AssertionError &&
        err.message.includes('duplicates:') &&
        err.message.includes(expected[0]!),
    );
  }
});
