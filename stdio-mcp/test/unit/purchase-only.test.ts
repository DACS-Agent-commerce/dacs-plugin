/**
 * Purchase-only wallet mode: the legacy tools can read, but cannot load the key
 * or sign. The fence is rechecked at each use, not only at startup.
 */
import { test, type TestContext } from 'node:test';
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { Demos } from '@kynesyslabs/demosdk/websdk';
import { guardedWallet } from '../guarded-wallet.js';
import { harness, readLedgerFile, ADDR_B, MNEMONIC } from '../helpers.js';
import { loadConfig, writeBlocker } from '../../src/config.js';
import { createLegacyEffectGuard, createLegacyWalletOpener } from '../../src/wallet-policy.js';
import { installWriteAttemptGuard, WriteAttemptRefusedError } from '@kynesyslabs/dacs/write-attempt-guard';
import { SecretGuard } from '../../src/secrets.js';

const FENCED = /purchase-only wallet: legacy signing is disabled/;

function countingChain() {
  const calls: string[] = [];
  return { calls, chain: { openWallet: async (m: string) => (calls.push(m), {} as any) } };
}

test('purchase-only mode leaves read tools available but refuses legacy key loading', async () => {
  const h = await harness({ DEMOS_WALLET_MODE: 'purchase-only' });
  assert.equal(h.config.purchaseOnly, true);
  assert.equal((await h.call('demos_network_info')).isError, false);
  assert.equal((await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' })).isError, true);
  assert.equal(h.wallet.prepares, 0);
  const { calls, chain } = countingChain();
  await assert.rejects(createLegacyWalletOpener(h.config, new SecretGuard(), chain)(), FENCED);
  assert.deepEqual(calls, []);
});

test('a keystore fenced after a legacy transfer was prepared blocks that transfer before signing', async () => {
  const h = await harness();
  const key = join(h.config.stateDir, 'wallet.keystore.json');
  writeFileSync(key, 'synthetic placeholder');
  h.config.keystorePath = key;
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  assert.equal(p.isError, false, p.text);
  const code = h.channel.last().code;
  writeFileSync(`${key}.purchase-only`, '');
  const r = await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: code });
  assert.equal(r.isError, true);
  assert.match(r.text, FENCED);
  assert.equal(h.wallet.prepares, 0);
  assert.equal(h.wallet.broadcasts.length, 0);
});

test('the policy recheck blocks an already-open wallet before the SDK prepares anything', async () => {
  let opens = 0;
  const h = await harness({}, { openWallet: async () => (opens++, h.wallet) });
  assert.equal((await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' })).isError, false);
  assert.equal(opens, 1, 'control: prepare opened the wallet');
  h.config.keystorePath = join(h.config.stateDir, 'wallet.keystore.json');
  writeFileSync(`${h.config.keystorePath}.purchase-only`, '');
  const r = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  assert.equal(r.isError, true);
  assert.match(r.text, FENCED);
  assert.equal(opens, 1);
  assert.equal(h.wallet.prepares, 0);
});

test('the production opener rechecks stop markers and policy each time, before loading a key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-only-'));
  const config = loadConfig({ DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_STATE_DIR: dir, DEMOS_MNEMONIC_FILE: join(dir, 'missing') });
  config.rpcIsKnownTestnet = true;
  const { calls, chain } = countingChain();
  const open = createLegacyWalletOpener(config, new SecretGuard(), chain);
  // control: with no fence the opener goes on to key loading (here: a missing file)
  await assert.rejects(open(), (e: Error) => !FENCED.test(e.message) && e.message !== 'Writes are stopped');
  writeFileSync(join(dir, 'STOP'), '');
  await assert.rejects(open(), /^Error: Writes are stopped$/);
  rmSync(join(dir, 'STOP'));
  config.purchaseOnly = true;
  await assert.rejects(open(), FENCED);
  assert.deepEqual(calls, []);
});

test('the production opener hands the chain a recheck that refuses a marker added after the node connection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-only-'));
  const keystore = join(dir, 'wallet.keystore.json');
  const config = loadConfig({ DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_STATE_DIR: dir, DEMOS_MNEMONIC_FILE: join(dir, 'mnemonic') });
  config.rpcIsKnownTestnet = true;
  writeFileSync(join(dir, 'mnemonic'), MNEMONIC, { mode: 0o600 });
  let keyLoads = 0;
  const chain = {
    openWallet: async (_mnemonic: string, beforeKeyLoad?: () => void) => {
      assert.ok(beforeKeyLoad, 'the opener passes a recheck');
      config.keystorePath = keystore;
      writeFileSync(`${keystore}.purchase-only`, ''); // the marker appears during the node connection
      beforeKeyLoad();
      keyLoads++; // the SDK key load
      return {} as any;
    },
  };
  await assert.rejects(createLegacyWalletOpener(config, new SecretGuard(), chain)(), FENCED);
  assert.equal(keyLoads, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('every registered legacy write tool refuses before key loading', async () => {
  let opens = 0;
  const h = await harness({}, { openWallet: async () => (opens++, h.wallet) });
  const { tools } = await h.client.listTools();
  const writes = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
  assert.ok(writes.includes('demos_tx_prepare') && writes.includes('demos_tx_submit'), 'control: the write tools are registered');
  h.config.keystorePath = join(h.config.stateDir, 'wallet.keystore.json');
  writeFileSync(`${h.config.keystorePath}.purchase-only`, '');
  for (const name of writes) await h.call(name, {});
  const r = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  assert.equal(r.isError, true);
  assert.match(r.text, FENCED);
  assert.equal(opens, 0);
  assert.equal(h.wallet.prepares, 0);
});

test('a marker added while the wallet is being opened refuses the signing and never reaches the wallet', async (t) => {
  let marker = '';
  const h = await harness({}, {
    openWallet: async () => {
      writeFileSync(marker, '');
      return h.wallet;
    },
  });
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  h.config.keystorePath = join(h.config.stateDir, 'wallet.keystore.json');
  writeFileSync(h.config.keystorePath, 'synthetic placeholder'); // the lock needs a keystore that exists
  marker = `${h.config.keystorePath}.purchase-only`;
  let proofs = 0;
  h.wallet.proofPayload = async () => {
    proofs++;
    return 'synthetic proof payload';
  };
  const staged = await h.call('demos_identity_proof_payload', { context: 'github', subject: 'example-user' });
  assert.equal(staged.isError, false, staged.text);
  const r = await h.call('demos_tx_submit', { prepared_id: staged.json.prepared_id, confirmation_code: h.channel.last().code });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, FENCED);
  assert.doesNotMatch(r.text, /"status": "signed"/);
  assert.equal(proofs, 0);
});

test('a stop marker written while the wallet is being opened means no identity proof is signed', async (t) => {
  const h = await harness({}, {
    openWallet: async () => {
      writeFileSync(join(h.config.stateDir, 'KILL'), '');
      return h.wallet;
    },
  });
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  let proofs = 0;
  h.wallet.proofPayload = async () => {
    proofs++;
    return 'synthetic proof payload';
  };
  const staged = await h.call('demos_identity_proof_payload', { context: 'github', subject: 'example-user' });
  assert.equal(staged.isError, false, staged.text);
  const r = await h.call('demos_tx_submit', { prepared_id: staged.json.prepared_id, confirmation_code: h.channel.last().code });
  assert.match(r.text, /kill switch engaged/);
  assert.equal(proofs, 0);
});

test('an unreadable marker path is named with its code by the network info, the status and the wallet pages, never as a fence or missing writes', async (t) => {
  const page = async (h: Awaited<ReturnType<typeof harness>>) => {
    const response = await fetch(`${h.channel.last().approveUrl!}/approve`, { method: 'POST', body: new URLSearchParams({ passphrase: 'a long passphrase', confirm: 'a long passphrase' }) });
    return response.text();
  };
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { approval: true });
  t.after(async () => { await h.approval!.stop(); rmSync(h.config.stateDir, { recursive: true, force: true }); });
  const prepared = await h.call('demos_onboard_create_wallet');
  assert.equal(prepared.isError, false, prepared.text);
  // A file where the keystore's folder is expected.
  writeFileSync(join(h.config.stateDir, 'not-a-folder'), '');
  h.config.keystorePath = join(h.config.stateDir, 'not-a-folder', 'wallet.keystore.json');
  const blocker = 'cannot check the purchase-only marker (ENOTDIR)';
  assert.equal((await h.call('demos_network_info')).json.safety.writes, `disabled: ${blocker}`);
  const { json } = await h.call('demos_onboard_status');
  assert.equal(json.next.step, 'check wallet path');
  assert.ok(json.next.say.includes(blocker), json.next.say);
  assert.doesNotMatch(json.next.say, /Enable wallet writes/);
  const html = await page(h);
  assert.ok(html.includes(`The server ${blocker}; no wallet is created.`), html);
  assert.doesNotMatch(html, /fenced/);
});

test('a fenced wallet refuses to stage an identity proof, with no approval sent and no wallet opened', async (t) => {
  let opens = 0;
  const h = await harness({}, { openWallet: async () => (opens++, h.wallet) });
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  h.config.keystorePath = join(h.config.stateDir, 'wallet.keystore.json');
  writeFileSync(`${h.config.keystorePath}.purchase-only`, '');
  const r = await h.call('demos_identity_proof_payload', { context: 'github', subject: 'example-user' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, FENCED);
  assert.equal(h.channel.messages.length, 0, 'no approval request was sent to the human');
  assert.equal(opens, 0);
});

test('a fenced wallet refuses to stage the faucet request too, with no approval sent and no faucet call', async (t) => {
  let fetches = 0;
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { fetchImpl: async () => (fetches++, new Response('{}', { status: 200 })) });
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  h.config.keystorePath = join(h.config.stateDir, 'wallet.keystore.json');
  writeFileSync(`${h.config.keystorePath}.purchase-only`, '');
  const r = await h.call('demos_onboard_fund');
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, FENCED);
  assert.equal(h.channel.messages.length, 0, 'no approval request was sent to the human');
  assert.equal(fetches, 0, 'the faucet was not called');
});

test('a marker beside a symlinked keystore path, or beside its target, fences the wallet', () => {
  for (const besideLink of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), 'purchase-only-'));
    const config = loadConfig({ DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_STATE_DIR: dir, DEMOS_CONFIRM_CHANNELS: 'stderr' });
    config.rpcIsKnownTestnet = true;
    mkdirSync(join(dir, 'secrets'));
    const target = join(dir, 'secrets', 'wallet.keystore.json'), link = join(dir, 'wallet.keystore.json');
    writeFileSync(target, 'synthetic placeholder');
    symlinkSync(target, link);
    config.keystorePath = link;
    assert.equal(writeBlocker(config), null);
    writeFileSync(`${besideLink ? link : target}.purchase-only`, '');
    assert.match(writeBlocker(config)!, FENCED);
  }
});

test('the other server refuses to sign while a purchase start holds the lock file', async (t) => {
  for (const symlinked of [false, true]) {
    let opens = 0;
    const h = await harness({}, { openWallet: async () => (opens++, h.wallet) });
    t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
    const real = join(h.config.stateDir, 'real.keystore.json');
    writeFileSync(real, 'synthetic placeholder');
    h.config.keystorePath = symlinked ? join(h.config.stateDir, 'link.keystore.json') : real;
    if (symlinked) symlinkSync(real, h.config.keystorePath);
    const prepare = () => h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
    const lock = `${real}.purchase-lock`, marker = `${real}.purchase-only`;
    const inUse = `this wallet is in use, or a server stopped while using it (${lock}). Try again when that server has finished. ` +
      'If the file stays, stop both servers, check on the chain whether the last payment went out, then remove it.';

    writeFileSync(lock, '');
    assert.equal(writeBlocker(h.config), inUse);
    const locked = await prepare();
    assert.equal(locked.isError, true);
    assert.ok(locked.text.includes(inUse), locked.text);

    writeFileSync(marker, '');
    const fenced = await prepare();
    assert.equal(fenced.isError, true);
    assert.match(fenced.text, FENCED);
    assert.doesNotMatch(fenced.text, /in use, or a server stopped/);
    for (const file of [`${real}.purchase-initialized`, `${real}.purchases.json`]) assert.ok(fenced.text.includes(file), fenced.text);
    assert.deepEqual([opens, h.wallet.prepares], [0, 0]);

    rmSync(lock);
    rmSync(marker);
    assert.equal((await prepare()).isError, false);
    assert.equal(opens, 1);
  }
});

/** Replaces one `node:fs` function in every module while `run` runs. */
function withFs<T>(t: TestContext, method: 'lstatSync' | 'realpathSync', replacement: (path: string) => void, run: () => T): T {
  const original = fs[method] as (...args: unknown[]) => unknown;
  const mock = t.mock.method(fs, method, (path: string, ...rest: unknown[]) => { replacement(path); return original(path, ...rest); });
  syncBuiltinESMExports();
  try { return run(); } finally { mock.mock.restore(); syncBuiltinESMExports(); }
}

function fencedConfig(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-only-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_STATE_DIR: dir, DEMOS_CONFIRM_CHANNELS: 'stderr' });
  config.rpcIsKnownTestnet = true;
  const real = join(dir, 'real.keystore.json'), link = join(dir, 'link.keystore.json');
  writeFileSync(real, 'synthetic placeholder');
  symlinkSync(real, link);
  return { dir, config, real, link };
}

test('a purchase start that ends between the looks for its marker and its lock still blocks signing', (t) => {
  for (const symlinked of [false, true]) {
    const { config, real, link } = fencedConfig(t);
    config.keystorePath = symlinked ? link : real;
    const lock = `${real}.purchase-lock`;
    writeFileSync(lock, '');
    let ended = false;
    const answer = withFs(t, 'lstatSync', (path) => {
      if (ended || !path.endsWith('.purchase-lock')) return;
      ended = true;
      writeFileSync(`${real}.purchase-only`, '');
      rmSync(lock);
    }, () => writeBlocker(config));
    assert.equal(ended, true, 'control: the start ended between the two looks');
    assert.match(answer ?? 'writes allowed', FENCED);
    assert.equal(answer, writeBlocker(config), 'the text of a marker that was there from the start');
  }
});

test('a keystore path that cannot be resolved refuses every write, and only a missing one is passed over', async (t) => {
  const { dir, config, real, link } = fencedConfig(t);
  const loop = join(dir, 'loop.keystore.json'), back = join(dir, 'back.keystore.json');
  symlinkSync(back, loop);
  symlinkSync(loop, back);
  config.keystorePath = loop;
  assert.throws(() => writeBlocker(config), { code: 'ELOOP' });
  const { calls, chain } = countingChain();
  await assert.rejects(createLegacyWalletOpener(config, new SecretGuard(), chain)(), { code: 'ELOOP' });
  assert.deepEqual(calls, []);

  // The marker is beside the real keystore, so not resolving the link would miss it.
  config.keystorePath = link;
  writeFileSync(`${real}.purchase-only`, '');
  const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
  assert.throws(() => withFs(t, 'realpathSync', (path) => { if (path === link) throw denied; }, () => writeBlocker(config)), denied);
  rmSync(`${real}.purchase-only`);

  rmSync(real);
  assert.equal(writeBlocker(config), null, 'a dangling link without a marker');
  writeFileSync(`${link}.purchase-only`, '');
  assert.match(writeBlocker(config)!, FENCED);

  // The older server refuses at each of its own checks: at start, when preparing, and after an approval.
  await assert.rejects(harness({ DEMOS_KEYSTORE: loop, DEMOS_MNEMONIC_FILE: '' }), { code: 'ELOOP' });
  const h = await harness();
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  const prepare = () => h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  const prepared = await prepare();
  assert.equal(prepared.isError, false, prepared.text);
  h.config.keystorePath = loop;
  const submitted = await h.call('demos_tx_submit', { prepared_id: prepared.json.prepared_id, confirmation_code: h.channel.last().code });
  for (const refused of [submitted, await prepare()]) {
    assert.equal(refused.isError, true);
    assert.match(refused.text, /ELOOP/);
  }
  assert.match((await h.call('demos_network_info')).json.safety.writes, /^disabled: cannot check the purchase-only marker \(ELOOP\)$/);
  assert.deepEqual([h.wallet.prepares, h.wallet.broadcasts.length], [0, 0]);
});

test('a marker that is a symlink to a missing target still blocks a prepared transfer before signing', async () => {
  const h = await harness();
  const key = join(h.config.stateDir, 'wallet.keystore.json');
  writeFileSync(key, 'synthetic placeholder');
  h.config.keystorePath = key;
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  assert.equal(p.isError, false, p.text);
  const code = h.channel.last().code;
  symlinkSync(join(h.config.stateDir, 'missing-target'), `${key}.purchase-only`);
  const r = await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: code });
  assert.equal(r.isError, true);
  assert.match(r.text, FENCED);
  assert.equal(h.wallet.broadcasts.length, 0);
});

test('a marker that appears while the transfer is being signed stops it before broadcast', async () => {
  const h = await harness();
  const key = join(h.config.stateDir, 'wallet.keystore.json');
  writeFileSync(key, 'synthetic placeholder');
  h.config.keystorePath = key;
  const p = await h.call('demos_tx_prepare', { to: ADDR_B, amount_dem: '1' });
  assert.equal(p.isError, false, p.text);
  const code = h.channel.last().code;
  const preparePay = h.wallet.preparePay.bind(h.wallet);
  h.wallet.preparePay = async (...args) => {
    const tx = await preparePay(...args);
    writeFileSync(`${key}.purchase-only`, '');
    return tx;
  };
  const r = await h.call('demos_tx_submit', { prepared_id: p.json.prepared_id, confirmation_code: code });
  // signed bytes reached the RPC at confirm, so the outcome stays unknown, but nothing is broadcast
  assert.equal(r.json.status, 'unknown');
  assert.match(r.text, FENCED);
  assert.equal(h.wallet.prepares, 1);
  assert.equal(h.wallet.broadcasts.length, 0);
});

test('a stop marker that is a symlink to a missing target stops the opener before key loading', async () => {
  for (const marker of ['STOP', 'KILL']) {
    const dir = mkdtempSync(join(tmpdir(), 'purchase-only-'));
    const config = loadConfig({ DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_STATE_DIR: dir, DEMOS_MNEMONIC_FILE: join(dir, 'missing') });
    config.rpcIsKnownTestnet = true;
    const { calls, chain } = countingChain();
    symlinkSync(join(dir, 'missing-target'), join(dir, marker));
    await assert.rejects(createLegacyWalletOpener(config, new SecretGuard(), chain)(), /^Error: Writes are stopped$/);
    assert.deepEqual(calls, []);
  }
});

test('DEMOS_WALLET_MODE accepts only unset, off or purchase-only, and never echoes the value', () => {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-only-'));
  assert.equal(loadConfig({ DEMOS_STATE_DIR: dir }).purchaseOnly, false);
  assert.equal(loadConfig({ DEMOS_STATE_DIR: dir, DEMOS_WALLET_MODE: 'off' }).purchaseOnly, false);
  assert.equal(loadConfig({ DEMOS_STATE_DIR: dir, DEMOS_WALLET_MODE: 'purchase-only' }).purchaseOnly, true);
  for (const value of ['', ' ', '  purchase-only ', 'off  ', 'PURCHASE-ONLY', 'purchase-onlly', '${purchase-only}', '${DEMOS_WALLET_MODE}', 'x'.repeat(100_000)]) {
    assert.throws(
      () => loadConfig({ DEMOS_STATE_DIR: dir, DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_WALLET_MODE: value }),
      (e: Error) => e.message === 'The wallet mode setting (DEMOS_WALLET_MODE) must be off or purchase-only. Correct it in the plugin settings and restart.' && (!value.trim() || !e.message.includes(value)),
    );
  }
});

test('a marker that appears after start-up is reported by the network info and stops the backup reveal', async (t) => {
  const wf = {
    made: [] as string[],
    newMnemonic() { const m = 'abandon ability able about above absent absorb abstract absurd abuse access accident'; this.made.push(m); return m; },
    async addressOf(m: string) { return '0x' + createHash('sha256').update(m).digest('hex'); },
  };
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { approval: true, walletFactory: wf });
  t.after(async () => {
    await h.approval!.stop();
    rmSync(h.config.stateDir, { recursive: true, force: true });
  });
  const pass = 'correct horse battery staple';
  await h.call('demos_onboard_create_wallet');
  const url = h.channel.last().approveUrl!;
  await post(url + '/approve', { passphrase: pass, confirm: pass, remember: 'on' });
  // the backup is left unacknowledged (the page is not acknowledged), then the wallet is fenced
  const keystore = join(h.config.stateDir, 'wallet.keystore.json');
  const control = await h.call('demos_network_info');
  assert.match(control.json.safety.writes, /^enabled/, 'control: before the marker writes are enabled');
  writeFileSync(`${keystore}.purchase-only`, '');
  const info = await h.call('demos_network_info');
  assert.match(info.json.safety.writes, FENCED);
  const status = await h.call('demos_onboard_status');
  assert.equal(status.json.steps.writes_enabled, false);
  assert.equal(status.json.next.step, 'wallet fenced');
  assert.match(status.json.next.say, /enabling wallet writes does not lift that/);
  const r = await h.call('demos_onboard_create_wallet');
  assert.equal(r.isError, true);
  assert.match(r.text, FENCED);
  assert.equal(wf.made.length, 1, 'no second wallet');
});

test('a marker that appears while the reveal page is open refuses the phrase after the passphrase', async (t) => {
  const wf = {
    made: [] as string[],
    newMnemonic() { const m = 'zoo wrong yellow wolf wise wing winner window wide wet wedding weapon'; this.made.push(m); return m; },
    async addressOf(m: string) { return '0x' + createHash('sha256').update(m).digest('hex'); },
  };
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { approval: true, walletFactory: wf });
  t.after(async () => {
    await h.approval!.stop();
    rmSync(h.config.stateDir, { recursive: true, force: true });
  });
  const pass = 'correct horse battery staple';
  await h.call('demos_onboard_create_wallet');
  const url = h.channel.last().approveUrl!;
  await post(url + '/approve', { passphrase: pass, confirm: pass, remember: 'on' });
  const r = await h.call('demos_onboard_create_wallet');
  assert.match(r.json.step, /finish backup/, 'control: the reveal path is offered before the marker');
  const reveal = h.channel.last().approveUrl!;
  writeFileSync(`${join(h.config.stateDir, 'wallet.keystore.json')}.purchase-only`, '');
  const shown = await post(reveal + '/approve', { passphrase: pass });
  assert.match(shown, /fenced for purchase-only use/);
  for (const w of wf.made[0]!.split(' ')) assert.ok(!shown.includes(`<li>${w}</li>`));
});

test('a marker that appears while the create-wallet page is open stops the wallet from being created', async (t) => {
  const wf = {
    made: [] as string[],
    newMnemonic() { const m = 'legal winner thank year wave sausage worth useful legal winner thank yellow'; this.made.push(m); return m; },
    async addressOf(m: string) { return '0x' + createHash('sha256').update(m).digest('hex'); },
  };
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { approval: true, walletFactory: wf });
  t.after(async () => {
    await h.approval!.stop();
    rmSync(h.config.stateDir, { recursive: true, force: true });
  });
  const pass = 'correct horse battery staple';
  const r = await h.call('demos_onboard_create_wallet');
  assert.equal(r.isError, false, 'control: the create page is offered before the marker');
  const url = h.channel.last().approveUrl!;
  const keystore = join(h.config.stateDir, 'wallet.keystore.json');
  writeFileSync(`${keystore}.purchase-only`, '');
  const shown = await post(url + '/approve', { passphrase: pass, confirm: pass });
  assert.match(shown, /fenced for purchase-only use/);
  assert.equal(wf.made.length, 0, 'no phrase was generated');
  assert.equal(existsSync(keystore), false, 'no keystore was written');
});

test('a marker that appears during the address lookup stops the create form before it writes or shows anything', async (t) => {
  let marker = '';
  const wf = {
    made: [] as string[],
    newMnemonic() { const m = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above'; this.made.push(m); return m; },
    async addressOf(m: string) { writeFileSync(marker, ''); return '0x' + createHash('sha256').update(m).digest('hex'); },
  };
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { approval: true, walletFactory: wf });
  t.after(async () => {
    await h.approval!.stop();
    rmSync(h.config.stateDir, { recursive: true, force: true });
  });
  const keystore = join(h.config.stateDir, 'wallet.keystore.json');
  marker = `${keystore}.purchase-only`;
  const pass = 'correct horse battery staple';
  await h.call('demos_onboard_create_wallet');
  const url = h.channel.last().approveUrl!;
  const shown = await post(url + '/approve', { passphrase: pass, confirm: pass });
  assert.match(shown, /fenced for purchase-only use/);
  for (const w of wf.made[0]!.split(' ')) assert.ok(!shown.includes(`<li>${w}</li>`));
  assert.equal(existsSync(keystore), false, 'no keystore was written');
});

test('a marker that appears during the file work leaves no keystore and shows no phrase', async (t) => {
  let marker = '';
  let lookedUp = false;
  const wf = {
    made: [] as string[],
    newMnemonic() { const m = 'rapid olive tail sword ahead clay frost skill cruise bonus quick merry'; this.made.push(m); return m; },
    async addressOf(m: string) { lookedUp = true; return '0x' + createHash('sha256').update(m).digest('hex'); },
  };
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { approval: true, walletFactory: wf });
  t.after(async () => {
    await h.approval!.stop();
    rmSync(h.config.stateDir, { recursive: true, force: true });
  });
  const keystore = join(h.config.stateDir, 'wallet.keystore.json');
  marker = `${keystore}.purchase-only`;
  const pass = 'correct horse battery staple';
  await h.call('demos_onboard_create_wallet');
  const url = h.channel.last().approveUrl!;
  // Place the marker after the passphrase is written and before the keystore is published.
  let armed = true;
  const passFile = h.config.keystorePassphraseFile;
  const write = fs.writeFileSync;
  const hook = t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
    write(...args);
    if (armed && lookedUp && args[1] === pass + '\n') {
      armed = false;
      write(marker, '');
    }
  });
  syncBuiltinESMExports();
  let shown: string;
  try {
    shown = await post(url + '/approve', { passphrase: pass, confirm: pass, remember: 'on' });
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(armed, false, 'control: the hook ran during the file work');
  assert.match(shown, /fenced for purchase-only use/);
  for (const w of wf.made[0]!.split(' ')) assert.ok(!shown.includes(`<li>${w}</li>`));
  assert.equal(existsSync(keystore), false, 'no keystore remains');
  assert.equal(existsSync(passFile!), false, 'no passphrase file remains');
});

test('a marker that appears after publication takes back the wallet, the passphrase file and the state', async (t) => {
  const wf = {
    made: [] as string[],
    newMnemonic() { const m = 'timber wall damp cream orange idle pelican noodle swift truth olive hurry'; this.made.push(m); return m; },
    async addressOf(m: string) { return '0x' + createHash('sha256').update(m).digest('hex'); },
  };
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { approval: true, walletFactory: wf });
  t.after(async () => {
    await h.approval!.stop();
    rmSync(h.config.stateDir, { recursive: true, force: true });
  });
  const keystore = join(h.config.stateDir, 'wallet.keystore.json');
  const marker = `${keystore}.purchase-only`;
  const passFile = h.config.keystorePassphraseFile!;
  const pass = 'correct horse battery staple';
  await h.call('demos_onboard_create_wallet');
  const url = h.channel.last().approveUrl!;
  // the marker appears at the first Date construction after the keystore is published (the state write), after the first post-publication check
  let fired = false;
  const restore = onFirstDateAfterPublish(keystore, () => {
    fired = true;
    writeFileSync(marker, '');
  });
  t.after(restore);
  const shown = await post(url + '/approve', { passphrase: pass, confirm: pass, remember: 'on' });
  assert.equal(fired, true, 'control: the hook ran after publication');
  assert.match(shown, /fenced for purchase-only use/);
  for (const w of wf.made[0]!.split(' ')) assert.ok(!shown.includes(`<li>${w}</li>`));
  assert.equal(existsSync(keystore), false, 'the wallet was taken back');
  assert.equal(existsSync(passFile), false, 'the passphrase file was taken back');
  assert.equal((await h.call('demos_onboard_status')).json.steps.wallet, null, 'the onboarding state was restored');
});

for (const failed of ['keystore', 'passphrase', 'both'] as const) {
  test(`a failed take-back reports retained ${failed} files instead of claiming no wallet exists`, async (t) => {
    const wf = {
      newMnemonic: () => 'fixture-value',
      addressOf: async (m: string) => '0x' + createHash('sha256').update(m).digest('hex'),
    };
    const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { approval: true, walletFactory: wf });
    t.after(async () => {
      await h.approval!.stop();
      rmSync(h.config.stateDir, { recursive: true, force: true });
    });
    const keystore = join(h.config.stateDir, 'wallet.keystore.json');
    const passFile = h.config.keystorePassphraseFile!;
    const retained = new Set(failed === 'both' ? [keystore, passFile] : [failed === 'keystore' ? keystore : passFile]);
    const pass = 'correct horse battery staple';
    await h.call('demos_onboard_create_wallet');
    let fired = false;
    t.after(onFirstDateAfterPublish(keystore, () => {
      fired = true;
      writeFileSync(`${keystore}.purchase-only`, '');
    }));
    const unlink = fs.unlinkSync;
    t.mock.method(fs, 'unlinkSync', (path: fs.PathLike) => {
      if (retained.has(String(path))) throw Object.assign(new Error('synthetic unlink refusal'), { code: 'EACCES' });
      return unlink(path);
    });
    syncBuiltinESMExports();
    let shown: string;
    try {
      shown = await post(h.channel.last().approveUrl! + '/approve', { passphrase: pass, confirm: pass, remember: 'on' });
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(fired, true, 'the fence appeared after publication');
    assert.doesNotMatch(shown, /no wallet is created/i);
    assert.match(shown, /rollback.*incomplete/i);
    for (const file of [keystore, passFile]) {
      assert.equal(existsSync(file), retained.has(file), 'each removal was attempted independently');
      if (retained.has(file)) assert.ok(shown.includes(file), 'the retained path is reported');
    }
    assert.ok(!shown.includes('<li>fixture-value</li>'), 'the recovery phrase is never shown');
    assert.ok(!shown.includes(pass), 'the passphrase is never shown');
    assert.equal((await h.call('demos_onboard_status')).json.steps.recovery_phrase_backed_up, false);
  });
}

test('a late take-back leaves a different file at the keystore path alone', async (t) => {
  const wf = {
    made: [] as string[],
    newMnemonic() { const m = 'cargo easy gas pencil robot slim tent tomato urban vague wheel yard'; this.made.push(m); return m; },
    async addressOf(m: string) { return '0x' + createHash('sha256').update(m).digest('hex'); },
  };
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { approval: true, walletFactory: wf });
  t.after(async () => {
    await h.approval!.stop();
    rmSync(h.config.stateDir, { recursive: true, force: true });
  });
  const dir = h.config.stateDir;
  const keystore = join(dir, 'wallet.keystore.json');
  const pass = 'correct horse battery staple';
  await h.call('demos_onboard_create_wallet');
  const url = h.channel.last().approveUrl!;
  let fired = false;
  t.after(onFirstDateAfterPublish(keystore, () => {
    fired = true;
    // replace the published file by someone else's, then fence
    rmSync(keystore);
    writeFileSync(keystore, 'someone else wallet');
    writeFileSync(`${keystore}.purchase-only`, '');
  }));
  const shown = await post(url + '/approve', { passphrase: pass, confirm: pass });
  assert.equal(fired, true, 'control: the hook ran after publication');
  assert.match(shown, /fenced for purchase-only use/);
  assert.equal(readFileSync(keystore, 'utf8'), 'someone else wallet', 'the other file survived untouched');
});

test('a marker that appears during the status lookups is reported by the same status call', async (t) => {
  const wf = {
    made: [] as string[],
    newMnemonic() { const m = 'bitter ladder shop wagon actor cabin donor above lock cargo table brisk'; this.made.push(m); return m; },
    async addressOf(m: string) { return '0x' + createHash('sha256').update(m).digest('hex'); },
  };
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, { approval: true, walletFactory: wf });
  t.after(async () => {
    await h.approval!.stop();
    rmSync(h.config.stateDir, { recursive: true, force: true });
  });
  const pass = 'correct horse battery staple';
  await h.call('demos_onboard_create_wallet');
  await post(h.channel.last().approveUrl! + '/approve', { passphrase: pass, confirm: pass, remember: 'on' });
  const marker = `${join(h.config.stateDir, 'wallet.keystore.json')}.purchase-only`;
  const original = h.chain.addressInfo.bind(h.chain);
  h.chain.addressInfo = async (a: string) => {
    writeFileSync(marker, '');
    return original(a);
  };
  const status = await h.call('demos_onboard_status');
  assert.equal(status.json.steps.writes_enabled, false);
  assert.match(status.json.writes, FENCED);
});

test('a marker present at start-up keeps both reports disabled after it is removed', async (t) => {
  const h = await harness({ DEMOS_MNEMONIC_FILE: '' }, {
    beforeServer: (dir) => writeFileSync(join(dir, 'wallet.keystore.json.purchase-only'), ''),
  });
  t.after(() => rmSync(h.config.stateDir, { recursive: true, force: true }));
  const marker = join(h.config.stateDir, 'wallet.keystore.json.purchase-only');
  assert.match((await h.call('demos_network_info')).json.safety.writes, FENCED);
  rmSync(marker);
  // the write and create tools were not registered at start-up, so the reports must not say enabled
  assert.match((await h.call('demos_network_info')).json.safety.writes, FENCED);
  const status = await h.call('demos_onboard_status');
  assert.equal(status.json.steps.writes_enabled, false);
});

/** Runs `fn` once, at the first `new Date()` after `file` exists; returns the function that puts the real Date back. */
function onFirstDateAfterPublish(file: string, fn: () => void): () => void {
  const RealDate = Date;
  let done = false;
  (globalThis as any).Date = class extends RealDate {
    constructor(...a: any[]) {
      if (!done && existsSync(file)) {
        done = true;
        fn();
      }
      super(...(a as []));
    }
  };
  return () => {
    (globalThis as any).Date = RealDate;
  };
}

function post(url: string, form: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const body = new URLSearchParams(form).toString();
    const req = httpRequest(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } }, (res) => {
      let out = '';
      res.on('data', (c) => (out += c));
      res.on('end', () => resolve(out));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('each legacy effect guard uses its own opener configuration', async (t) => {
  const mk = () => {
    const dir = mkdtempSync(join(tmpdir(), 'effect-guard-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const keystorePath = join(dir, 'wallet.keystore.json');
    writeFileSync(keystorePath, 'synthetic placeholder');
    const cfg = loadConfig({ DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_STATE_DIR: dir, DEMOS_KEYSTORE: keystorePath, DEMOS_CONFIRM_CHANNELS: 'stderr' });
    cfg.rpcIsKnownTestnet = true;
    return { dir, keystorePath, cfg };
  };
  const a = mk();
  const b = mk();
  const guardA = createLegacyEffectGuard(a.cfg);
  const guardB = createLegacyEffectGuard(b.cfg);
  assert.equal(guardA(), undefined);
  assert.equal(guardB(), undefined);

  for (const [markerPath, label] of [
    [join(a.dir, 'STOP'), 'STOP'],
    [join(a.dir, 'KILL'), 'KILL'],
    [`${a.keystorePath}.purchase-only`, 'purchase-only'],
  ] as const) {
    writeFileSync(markerPath, '');
    assert.throws(() => guardA(), (e: unknown) => e instanceof WriteAttemptRefusedError && e.code === 'write_attempt_refused', label);
    assert.equal(guardB(), undefined, `${label} must not affect config B`);
    rmSync(markerPath);
    assert.equal(guardA(), undefined);
  }

  a.cfg.writesEnabled = false;
  assert.throws(() => guardA(), (e: unknown) => e instanceof WriteAttemptRefusedError && e.code === 'write_attempt_refused');
  assert.equal(guardB(), undefined);
  a.cfg.writesEnabled = true;

  // Verify opener forwards beforeEffect as third argument while keeping beforeKeyLoad as second.
  const mnFile = join(a.dir, 'mnemonic');
  writeFileSync(mnFile, MNEMONIC, { mode: 0o600 });
  a.cfg.mnemonicFile = mnFile;
  // The key comes from the mnemonic file for this one opening; the keystore's own marker is checked afterwards.
  a.cfg.keystorePath = undefined;
  let seenSecond: (() => void) | undefined;
  let seenThird: (() => undefined) | undefined;
  const open = createLegacyWalletOpener(a.cfg, new SecretGuard(), {
    openWallet: async (_m, beforeKeyLoad, beforeEffect) => {
      seenSecond = beforeKeyLoad;
      seenThird = beforeEffect;
      throw new Error('stop after capture');
    },
  });
  await assert.rejects(open(), /stop after capture/);
  a.cfg.keystorePath = a.keystorePath;
  assert.equal(typeof seenSecond, 'function');
  assert.equal(typeof seenThird, 'function');
  assert.equal(seenThird!(), undefined);
  writeFileSync(`${a.keystorePath}.purchase-only`, '');
  assert.throws(() => seenSecond!(), FENCED);
  assert.throws(() => seenThird!(), (e: unknown) => e instanceof WriteAttemptRefusedError && e.code === 'write_attempt_refused');
});

test('kept generic writers honor persisted and late wallet fences', async (t) => {
  const node = await guardedWallet(t);
  // control: a wallet that is held and let go without a marker signs, sends and is included
  const free = await node.start();
  const submitFree = await free.prepare();
  const pause = node.hold('confirmTx');
  const included = submitFree();
  await pause.reached;
  pause.release();
  const done = await included;
  assert.equal(done.json?.status, 'included', done.text);
  assert.deepEqual([node.sent.splice(0), node.signatures()], [['confirmTx', 'broadcastTx'], 3]);

  for (const [cut, sent, signed, status] of [
    ['signature', [], 0, undefined],
    ['confirmTx', [], 2, 'unknown'],
    ['retry', ['confirmTx'], 2, 'unknown'],
    ['broadcastTx', ['confirmTx'], 3, 'pending'],
  ] as const) {
    const h = await node.start();
    const submit = await h.prepare();
    const signedBefore = node.signatures();
    const held = node.hold(cut);
    const first = submit();
    await held.reached;
    // Meanwhile neither the same approval nor a new one gets a second write started.
    assert.match((await submit()).text, /already-used prepared_id/, cut);
    await assert.rejects(h.prepare(), /this wallet is in use/, cut);
    h.fence();
    held.release();
    const r = await first;
    // Nothing but the guard looks at the marker after the hold. The answer names the guard's reason.
    assert.match(r.text, FENCED, cut);
    assert.equal(r.json?.status, status, cut);
    assert.deepEqual([node.sent.splice(0), node.signatures() - signedBefore], [sent, signed], cut);
    // Before the first signature nothing can settle, so the amount is free again. After it the whole maximum stays reserved.
    assert.equal(readLedgerFile(h.config.stateDir).reservations?.length ?? 0, status ? 1 : 0, cut);

    // The marker is still there after a restart on the same folder: the old approval is refused and no new one is prepared.
    const next = await node.start(h.config.stateDir);
    next.config.keystorePath = h.config.keystorePath;
    assert.equal((await submit(next)).isError, true, cut);
    await assert.rejects(next.prepare(), FENCED, cut);
    await assert.rejects(next.open(), FENCED, cut);
    assert.deepEqual([node.sent, node.signatures() - signedBefore, next.opened()], [[], signed, null], cut);
  }
});

test('a late first confirm refusal keeps the full reservation and an unknown or pending receipt', async (t) => {
  const node = await guardedWallet(t);
  const h = await node.start();
  const submit = await h.prepare();
  const { reached, release } = node.hold('confirmTx');
  const first = submit();
  await reached;
  const reserved = readLedgerFile(h.config.stateDir).reservations;
  assert.equal(reserved?.length, 1);
  const left = h.ledger.remainingToday();
  h.fence();
  release();
  const { json, text } = await first;
  assert.equal(json.status, 'unknown', text);
  assert.deepEqual([json.receipt.chain.state, json.receipt.chain.to], ['unknown', ADDR_B]);
  assert.match(json.receipt.chain.tx_hash, /^[0-9a-f]{64}$/);
  assert.match(json.warning, /do not resubmit/);
  assert.deepEqual([readLedgerFile(h.config.stateDir).reservations, h.ledger.remainingToday()], [reserved, left]);

  // Only reads are left: a second submit is refused, and looking the transaction up signs and sends nothing.
  const signed = node.signatures();
  assert.equal((await submit()).isError, true);
  assert.equal((await h.call('demos_tx_get', { hash: json.receipt.chain.tx_hash })).isError, false);
  assert.deepEqual([node.sent, node.signatures()], [[], signed]);
});

test('the plugin installs the packed write-attempt guard on its connected ed25519 wallet', async (t) => {
  const guardEntry = import.meta.resolve('@kynesyslabs/dacs/write-attempt-guard');
  assert.equal(typeof installWriteAttemptGuard, 'function');
  const lock = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8')).packages;
  assert.deepEqual(['@kynesyslabs/demosdk', 'axios'].map((name) => lock[`node_modules/${name}`].version), ['4.0.35', '1.22.0']);
  // This package, the guard and the SDK itself find one SDK file and one Axios file.
  const sdkEntries = [import.meta.url, guardEntry].map((from) => createRequire(from).resolve('@kynesyslabs/demosdk/websdk'));
  assert.equal(sdkEntries[0], sdkEntries[1]);
  const axiosFiles = [import.meta.url, guardEntry, sdkEntries[0]!].map((from) => createRequire(from).resolve('axios/package.json'));
  assert.equal(new Set(axiosFiles).size, 1, axiosFiles.join(', '));
  assert.equal(JSON.parse(readFileSync(axiosFiles[0]!, 'utf8')).version, '1.22.0');

  const node = await guardedWallet(t);
  const h = await node.start();
  const submit = await h.prepare();
  const wallet = h.opened();
  // The opener returned a wallet that has the guard already.
  assert.throws(() => installWriteAttemptGuard(wallet.d, () => undefined), { code: 'write_attempt_already_installed' });
  assert.deepEqual([node.sent, node.signatures()], [[], 0]);
  assert.equal((await wallet.signUtf8('one guarded message')).length, 64);
  assert.equal(node.signatures(), 1);
  assert.equal((await submit()).json?.status, 'included');
  assert.deepEqual([node.sent.splice(0), node.signatures()], [['confirmTx', 'broadcastTx'], 4]);
  h.fence();
  await assert.rejects(wallet.signUtf8('one refused message'), /write attempt was refused by the installed guard/);
  assert.deepEqual([node.sent, node.signatures()], [[], 4]);

  // Another key type is refused when the guard is installed, before it changes the wallet.
  const other = new Demos();
  await other.connectWallet(MNEMONIC, { algorithm: 'falcon' });
  assert.throws(() => installWriteAttemptGuard(other, () => undefined), { code: 'write_attempt_install_invalid' });
  assert.equal(Object.hasOwn(other, 'confirm'), false);
});

test('the legacy prefix skip is removed on both surfaces', async () => {
  const { createServer } = await import('../../src/server.js');
  const h = await harness();
  for (const surface of ['full', 'keyless'] as const) {
    for (const purchaseOnly of [false, true]) {
      const server = createServer({ ...h, surface, config: { ...h.config, purchaseOnly }, openWallet: async () => h.wallet });
      const probe = (name: string) => server.registerTool(name, { description: 'probe' }, async () => ({ content: [] }));
      assert.ok(probe('demos_dacs_probe'));
      assert.ok(probe('demos_probe'));
      await server.close();
    }
  }
});
