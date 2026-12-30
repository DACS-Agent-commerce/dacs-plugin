import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../../src/server.js';
import { loadConfig } from '../../src/config.js';
import { TransmittedError, type PreparedTx } from '../../src/chain.js';
import { harness, ADDR_B } from '../helpers.js';

const PKG_ROOT = join(import.meta.dirname, '../..');
const RETIRED_TOOLS = [
  'demos_dacs_receipt_verify',
  'demos_dacs_listing_verify',
  'demos_dacs_discover',
  'demos_dacs_listing_check',
  'demos_dacs_create_offer_prepare',
  'demos_dacs_listing_prepare',
  'demos_dacs_accept_prepare',
] as const;

const KEPT_READ_TOOLS = [
  'demos_alignment_heartbeat',
  'demos_alignment_resume',
  'demos_alignment_status',
  'demos_alignment_verify',
  'demos_balance',
  'demos_identity_lookup',
  'demos_network_info',
  'demos_onboard_status',
  'demos_storage_read',
  'demos_tx_get',
] as const;
// The keyless surface has no wallet, so it registers no onboarding or alignment session.
const FULL_SURFACE_ONLY = new Set<string>(['demos_onboard_status']);

test('none of the seven demos_dacs_* names register on full or keyless surfaces in any wallet mode', async (t) => {
  for (const surface of ['full', 'keyless'] as const) {
    for (const walletMode of ['off', 'purchase-only'] as const) {
      const h = await harness({ DEMOS_WALLET_MODE: walletMode }, {});
      t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
      let tools: string[];
      if (surface === 'keyless') {
        const ks = createServer({ ...h, surface: 'keyless', openWallet: async () => { throw new Error('no wallet'); } });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        const kc = new Client({ name: 'keyless-test', version: '0' });
        await Promise.all([ks.connect(st), kc.connect(ct)]);
        tools = (await kc.listTools()).tools.map((x) => x.name);
        await Promise.all([kc.close(), ks.close()]);
      } else {
        tools = (await h.client.listTools()).tools.map((x) => x.name);
      }
      for (const retired of RETIRED_TOOLS) {
        assert.ok(!tools.includes(retired), `${surface} ${walletMode} registered ${retired}`);
      }
      for (const kept of KEPT_READ_TOOLS) {
        assert.equal(tools.includes(kept), surface === 'full' || !FULL_SURFACE_ONLY.has(kept), `${surface} ${walletMode} missing ${kept}`);
      }
    }
  }
});

test('each fitted importer loads with no reference to deleted modules', async () => {
  const srcFiles = ['keyless.ts', 'mandates.ts', 'prepare_core.ts', 'receipts.ts', 'server.ts', 'chain.ts', 'config.ts', 'wallet-policy.ts'];
  for (const f of srcFiles) {
    const text = readFileSync(join(PKG_ROOT, 'src', f), 'utf8');
    assert.doesNotMatch(text, /\.\/dacs\/|\.\/directory\.js/);
    assert.doesNotMatch(text, /verifyArtifact|SettlementEvidence/);
  }
  assert.equal(existsSync(join(PKG_ROOT, 'src/dacs')), false);
  assert.equal(existsSync(join(PKG_ROOT, 'src/directory.ts')), false);
});

test('retired Directory option and DACS tool identifiers are absent from shipped surfaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'retired-cfg-'));
  try {
    const c1 = loadConfig({ DEMOS_STATE_DIR: dir });
    const c2 = loadConfig({ DEMOS_STATE_DIR: dir, DACS_DIRECTORY_URL: 'https://obsolete.invalid' });
    assert.deepEqual(c2, c1);
    assert.equal('directoryUrl' in c2, false);
    assert.equal('directoryConfigured' in c2, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const files = [
    'src/config.ts',
    'src/server.ts',
    'buyer/src/purchase-settings.mjs',
    'buyer/src/resolve-purchase.mjs',
    '.mcp.json',
    '.claude-plugin/plugin.json',
    'commands/demos-find.md',
    'commands/demos-buy.md',
    'skills/demos-safe-flow/SKILL.md',
    'README.md',
    'SECURITY.md',
  ];
  for (const f of files) {
    const text = readFileSync(join(PKG_ROOT, f), 'utf8');
    for (const term of ['directory_url', 'DACS_DIRECTORY_URL', 'directoryConfigured', 'directoryToolSkipped', ...RETIRED_TOOLS]) {
      assert.ok(!text.includes(term), `${f} still contains ${term}`);
    }
  }
  assert.equal(existsSync(join(PKG_ROOT, 'commands/demos-verify-receipt.md')), false);
});

test('generic submit cut after reserve preserves debit and refuses the old prepared id', async (t) => {
  const h = await harness();
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  const id = p.json.prepared_id;
  const code = h.channel.last().code;
  const origRelease = h.ledger.release.bind(h.ledger);
  // Simulate process death between durable reserve and execution (release never runs).
  h.ledger.release = () => { throw new Error('simulated crash before release'); };
  h.wallet.preparePay = async () => { throw new Error('simulated crash after reserve'); };
  const r = await h.call('demos_tx_submit', { prepared_id: id, confirmation_code: code });
  assert.equal(r.isError, true);
  h.ledger.release = origRelease;
  const h2 = await harness({ DEMOS_STATE_DIR: h.config.stateDir });
  assert.equal(h2.ledger.spentToday(), 3_000_000_000n);
  const replay = await h2.call('demos_tx_submit', { prepared_id: id, confirmation_code: code });
  assert.equal(replay.isError, true);
  assert.match(replay.text, /unknown, expired, denied, cancelled or already-used/);
});

test('generic confirmation and broadcast lost replies retain debit without replay', async (t) => {
  const h = await harness();
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  const id = p.json.prepared_id;
  const code = h.channel.last().code;
  let calls = 0;
  h.wallet.preparePay = async () => {
    calls++;
    throw new TransmittedError('lost confirm reply', 'ab'.repeat(32));
  };
  const r = await h.call('demos_tx_submit', { prepared_id: id, confirmation_code: code });
  assert.equal(r.json.status, 'unknown');
  assert.equal(h.ledger.spentToday(), 3_000_000_000n);
  const replay = await h.call('demos_tx_submit', { prepared_id: id, confirmation_code: code });
  assert.equal(replay.isError, true);
  assert.equal(calls, 1);

  const p2 = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  const id2 = p2.json.prepared_id;
  const code2 = h.channel.last().code;
  let bcalls = 0;
  h.wallet.preparePay = async (to: string, amountOs: bigint, fee: bigint): Promise<PreparedTx> => ({
    hash: 'cd'.repeat(32), valid: true, message: 'ok', feeOs: fee,
    content: { type: 'native', from: h.wallet.address, to, amountOs, nonce: '1' }, opaque: {},
  });
  h.wallet.broadcast = async () => { bcalls++; throw new Error('lost broadcast reply'); };
  const r2 = await h.call('demos_tx_submit', { prepared_id: id2, confirmation_code: code2 });
  assert.equal(r2.json.status, 'unknown');
  assert.equal(h.ledger.spentToday(), 6_000_000_000n);
  const replay2 = await h.call('demos_tx_submit', { prepared_id: id2, confirmation_code: code2 });
  assert.equal(replay2.isError, true);
  assert.equal(bcalls, 1);
});

test('cold receipt signing imports only receipts.ts and keeps deterministic signature', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cold-receipt-'));
  try {
    const script = [
      "import { ReceiptSigner, buildReceipt } from './src/receipts.ts';",
      "import { SecretGuard } from './src/secrets.ts';",
      `const signer = new ReceiptSigner(${JSON.stringify(dir)}, new SecretGuard());`,
      "const r = buildReceipt({ action: 'pay', network: 'testnet', rpcUrl: 'https://rpc.invalid', preparedAt: 1, confirmedAt: 2, actionDigest: 'a'.repeat(64), approval: { method: 'out-of-band-code', channels: ['stderr'] }, spendOs: 1n }, signer);",
      "console.log(JSON.stringify({ issuer: signer.issuerClaim(), digest: r.receipt_digest, sig: r.signature.value }));",
    ].join('\n');
    const run = () => spawnSync(process.execPath, ['--import', 'tsx', '-e', script], { cwd: PKG_ROOT, encoding: 'utf8' });
    const a = run();
    assert.equal(a.status, 0, a.stderr);
    const b = run();
    assert.equal(b.status, 0, b.stderr);
    const ja = JSON.parse(a.stdout.trim());
    const jb = JSON.parse(b.stdout.trim());
    assert.equal(ja.issuer, jb.issuer);
    assert.equal(ja.digest, jb.digest);
    assert.equal(ja.sig, jb.sig);
    assert.match(ja.issuer, /^key:[0-9a-f]{64}$/);
    assert.match(ja.digest, /^[0-9a-f]{64}$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
