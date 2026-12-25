import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../../src/config.js';
import { decryptKeystore, loadMnemonic, type KeystoreFile } from '../../src/keystore.js';
import { SecretGuard } from '../../src/secrets.js';
import { MNEMONIC } from '../helpers.js';

// The program is started from its source, so these tests need no build output.
const ENTRY_PATH = join(import.meta.dirname, '../../src/index.ts');
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

function runCli(args: string[], input?: string, env?: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, ['--import', TSX_LOADER, ENTRY_PATH, ...args], { env, timeout: 60_000 }, (error, stdout, stderr) => {
      const code = error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
      resolve({ code, stdout, stderr });
    });
    if (input !== undefined) child.stdin?.end(input);
    else child.stdin?.end();
  });
}

test('keystore create reads the passphrase file with readPassphrase and keeps edge spaces', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ks-create-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pf = join(dir, 'wallet.passphrase');
  const ksPath = join(dir, 'wallet.keystore.json');
  const edgePass = '  throwaway pass edge  ';
  writeFileSync(pf, `${edgePass}\n`, { mode: 0o600 });
  chmodSync(pf, 0o600);

  const res = await runCli(['keystore', 'create', '--out', ksPath, '--passphrase-file', pf], MNEMONIC, {
    PATH: process.env.PATH ?? '',
  });
  assert.equal(res.code, 0, res.stderr);
  assert.equal(existsSync(ksPath), true);

  const cfg = loadConfig({ DEMOS_KEYSTORE: ksPath, DEMOS_KEYSTORE_PASSPHRASE_FILE: pf });
  assert.equal(loadMnemonic(cfg, new SecretGuard()), MNEMONIC);

  const ks = JSON.parse(readFileSync(ksPath, 'utf8')) as KeystoreFile;
  assert.equal(decryptKeystore(ks, edgePass), MNEMONIC);
  assert.throws(() => decryptKeystore(ks, edgePass.trim()), /keystore decryption failed/);
});

test('keystore create refuses a passphrase file that is a link or readable by others', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ks-create-refuse-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const realPf = join(dir, 'real.passphrase');
  const linkPf = join(dir, 'link.passphrase');
  const ksPath = join(dir, 'wallet.keystore.json');
  writeFileSync(realPf, 'throwaway-pass-value\n', { mode: 0o600 });
  chmodSync(realPf, 0o600);
  symlinkSync(realPf, linkPf);

  const linkRes = await runCli(['keystore', 'create', '--out', ksPath, '--passphrase-file', linkPf], MNEMONIC, {
    PATH: process.env.PATH ?? '',
  });
  assert.notEqual(linkRes.code, 0);
  assert.match(linkRes.stderr, /must not be a link/);
  assert.equal(existsSync(ksPath), false);

  chmodSync(realPf, 0o644);
  const modeRes = await runCli(['keystore', 'create', '--out', ksPath, '--passphrase-file', realPf], MNEMONIC, {
    PATH: process.env.PATH ?? '',
  });
  assert.notEqual(modeRes.code, 0);
  assert.match(modeRes.stderr, /chmod 600/);
  assert.equal(existsSync(ksPath), false);
});

test('keystore create refuses DEMOS_KEYSTORE_PASSPHRASE with edge whitespace without printing it or writing a file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ks-create-env-ws-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ksPath = join(dir, 'wallet.keystore.json');
  const secret = 'throwaway-env-edge';
  for (const value of [` ${secret}`, `${secret} `, `${secret}\r`, `${secret}\n`, '   ']) {
    const res = await runCli(['keystore', 'create', '--out', ksPath], MNEMONIC, {
      PATH: process.env.PATH ?? '',
      DEMOS_KEYSTORE_PASSPHRASE: value,
    });
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /DEMOS_KEYSTORE_PASSPHRASE/);
    assert.equal(res.stderr.includes(secret), false);
    assert.equal(res.stderr.includes(value), false);
    assert.equal(existsSync(ksPath), false);
  }
});

test('keystore create refuses an unfilled DEMOS_KEYSTORE_PASSPHRASE without writing a file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ks-create-env-ref-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ksPath = join(dir, 'wallet.keystore.json');
  const res = await runCli(['keystore', 'create', '--out', ksPath], MNEMONIC, {
    PATH: process.env.PATH ?? '',
    DEMOS_KEYSTORE_PASSPHRASE: '${user_config.passphrase}',
  });
  assert.notEqual(res.code, 0);
  assert.match(res.stderr, /DEMOS_KEYSTORE_PASSPHRASE must not start with/);
  assert.equal(res.stderr.includes('user_config'), false);
  assert.equal(existsSync(ksPath), false);
});

test('keystore create names --passphrase-file when the file is missing, empty, or unreadable', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ks-create-pf-err-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ksPath = join(dir, 'wallet.keystore.json');
  const missingPf = join(dir, 'missing.passphrase');
  const emptyPf = join(dir, 'empty.passphrase');
  const unreadablePf = join(dir, 'unreadable.passphrase');
  writeFileSync(emptyPf, '\n', { mode: 0o600 });
  chmodSync(emptyPf, 0o600);
  writeFileSync(unreadablePf, 'throwaway-pass-value\n', { mode: 0o600 });
  chmodSync(unreadablePf, 0o000);
  t.after(() => { if (existsSync(unreadablePf)) chmodSync(unreadablePf, 0o600); });

  for (const [label, pf] of [['missing', missingPf], ['empty', emptyPf], ['unreadable', unreadablePf]] as const) {
    const res = await runCli(['keystore', 'create', '--out', ksPath, '--passphrase-file', pf], MNEMONIC, {
      PATH: process.env.PATH ?? '',
    });
    assert.notEqual(res.code, 0, label);
    assert.match(res.stderr, /--passphrase-file/, label);
    assert.equal(res.stderr.includes('DEMOS_KEYSTORE_PASSPHRASE_FILE'), false, label);
    assert.equal(existsSync(ksPath), false, label);
  }
});

test('keystore create prefers --passphrase-file over DEMOS_KEYSTORE_PASSPHRASE and requires a file argument', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ks-create-pf-rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pf = join(dir, 'wallet.passphrase');
  const ksPath = join(dir, 'wallet.keystore.json');
  const filePass = 'throwaway-file-pass';
  const envPass = ' throwaway-env-other ';
  writeFileSync(pf, `${filePass}\n`, { mode: 0o600 });
  chmodSync(pf, 0o600);

  const missingArg = await runCli(['keystore', 'create', '--out', ksPath, '--passphrase-file'], MNEMONIC, {
    PATH: process.env.PATH ?? '',
    DEMOS_KEYSTORE_PASSPHRASE: 'throwaway-valid-env',
  });
  assert.notEqual(missingArg.code, 0);
  assert.match(missingArg.stderr, /--passphrase-file FILE is required/);
  assert.equal(existsSync(ksPath), false);

  const res = await runCli(['keystore', 'create', '--out', ksPath, '--passphrase-file', pf], MNEMONIC, {
    PATH: process.env.PATH ?? '',
    DEMOS_KEYSTORE_PASSPHRASE: envPass,
  });
  assert.equal(res.code, 0, res.stderr);
  const ks = JSON.parse(readFileSync(ksPath, 'utf8')) as KeystoreFile;
  assert.equal(decryptKeystore(ks, filePass), MNEMONIC);
  assert.throws(() => decryptKeystore(ks, envPass), /keystore decryption failed/);
});
