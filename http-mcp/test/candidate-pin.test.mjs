// The SDK pin: package.json and package-lock.json name the candidate's exact versions and sha512 values.
// Tests that compare with the candidate need DACS_SDK_CANDIDATE_DIR (see docs/CI.md) and are skipped without it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CANDIDATE_DIR_ENV, installOffline, isolatedNpmEnv, lockedClosure, readCandidate, seedOfflineCache } from '../scripts/candidate-archives.mjs';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SDK_SCOPE = '@kynesyslabs/';
const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides'];
const CLIENT_NAMES = ['createSqlitePurchaseStore', 'PURCHASE_STATE_SCHEMA', 'sellerSessionTransitionState', 'OperationError', 'OutboundError', 'WalletFormatError', 'purchaseNext', 'networkIdentityLabel', 'PURCHASE_STATUS_HELP',
  'rpcAuthRefusal', 'transferRefusal', 'DEVNET_NATIVE_RPC_PATH', 'DEVNET_NATIVE_BINDING_PATH', 'SellerRefusedError', 'SellerUnavailableError', 'createPurchaseService'];
const NODE_WALLET_NAMES = ['isDevnetAgreementTransport', 'createHeldTransportFacade', 'createNodeWalletSession', 'passContext'];
const JOURNAL_NAMES = ['openDurableWalletJournal'];
const CORE_NAMES = ['canonicalize'];

const candidateDir = process.env[CANDIDATE_DIR_ENV];
const skip = candidateDir ? false : `${CANDIDATE_DIR_ENV} names no archive directory`;
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const pkg = readJson(join(PACKAGE_ROOT, 'package.json'));
const lock = readJson(join(PACKAGE_ROOT, 'package-lock.json'));

test('package.json pins the SDK packages to exact candidate versions with no file:, vendor or bundled dependency', async (t) => {
  const specs = DEPENDENCY_SECTIONS.flatMap((section) => Object.entries(pkg[section] ?? {}).map(([name, spec]) => ({ section, name, spec })));
  const sdkSpecs = specs.filter(({ name }) => name.startsWith(SDK_SCOPE));
  assert.deepEqual(sdkSpecs.filter(({ section }) => section === 'dependencies').map(({ name }) => name).sort(), ['@kynesyslabs/dacs', '@kynesyslabs/dacs-client', '@kynesyslabs/demosdk']);
  for (const { section, name, spec } of sdkSpecs) assert.match(spec, EXACT_VERSION, `${section} ${name}`);
  assert.deepEqual(specs.filter(({ spec }) => /^(file|link|git|https?):|vendor|\//.test(spec)), []);
  assert.equal(pkg.bundleDependencies, undefined);
  assert.equal(pkg.bundledDependencies, undefined);
  assert.equal(existsSync(join(PACKAGE_ROOT, 'vendor')), false);
  assert.equal(execFileSync('git', ['ls-files', '*.tgz'], { cwd: REPO_ROOT, encoding: 'utf8' }), '', 'no archive is committed');
  assert.equal(pkg.dependencies['@kynesyslabs/demosdk'], '4.0.35');
  assert.equal(pkg.overrides['@kynesyslabs/demosdk'], '4.0.35');
  assert.equal(pkg.overrides.avsc, '5.4.7', 'avsc comes from the registry, not from a git address');
  assert.equal(pkg.dependencies.viem, '2.57.18');

  await t.test('the versions equal the candidate manifest', { skip }, () => {
    const { sdk } = readCandidate(candidateDir, REPO_ROOT);
    for (const name of ['@kynesyslabs/dacs', '@kynesyslabs/dacs-client']) assert.equal(pkg.dependencies[name], sdk.get(name).version, name);
  });
});

test('package-lock.json integrity for each SDK package equals the candidate manifest\'s sha512', { skip }, async (t) => {
  const candidate = readCandidate(candidateDir, REPO_ROOT);
  assert.deepEqual([...candidate.sdk.keys()].sort(), ['@kynesyslabs/dacs', '@kynesyslabs/dacs-client', '@kynesyslabs/dacs-node']);
  for (const [name, { version, integrity }] of candidate.sdk) {
    const record = lock.packages[`node_modules/${name}`];
    assert.equal(record.version, version, name);
    assert.equal(record.integrity, integrity, name);
    assert.equal(record.resolved, `https://registry.npmjs.org/${name}/-/${name.slice(SDK_SCOPE.length)}-${version}.tgz`, name);
  }
  assert.equal(lockedClosure(lock, candidate).size > candidate.sdk.size, true, 'the lock closure holds more than the SDK');

  for (const name of candidate.sdk.keys()) {
    await t.test(`one altered integrity of ${name} in the lockfile fails the closure check`, () => {
      const altered = structuredClone(lock);
      altered.packages[`node_modules/${name}`].integrity = `sha512-${'A'.repeat(86)}==`;
      assert.throws(() => lockedClosure(altered, candidate), /differs from the candidate manifest/);
    });
  }
});

/** The problems of the SDK source pin: the lockfile's dacsSdkSourceCommit and the commit in the archive script's PIN, which CI fetches. */
function sourcePinProblems(lockfile, archiveScript) {
  const commit = lockfile.dacsSdkSourceCommit;
  if (commit === undefined) return ['package-lock.json has no dacsSdkSourceCommit (npm may drop the custom key; restore it)'];
  if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) return ['dacsSdkSourceCommit is not a full 40-character commit'];
  const fetched = [...archiveScript.matchAll(/^ {2}commit: '([0-9a-f]+)',$/gm)].map((match) => match[1]);
  return fetched.length === 1 && fetched[0] === commit ? [] : [`CI fetches ${fetched.join(', ') || 'no SDK commit'}, not ${commit}`];
}

test('the plugin lock and CI use the reviewed SDK source and matching archive versions', async (t) => {
  const archiveScript = readFileSync(join(REPO_ROOT, 'scripts', 'ci', 'sdk-archives.mjs'), 'utf8');
  assert.deepEqual(sourcePinProblems(lock, archiveScript), []);
  // Keep the reviewed archive bytes pinned even when no candidate directory is supplied.
  const archives = {
    dacs: 'sha512-8YXPO9PUpFpZhZ5y1PkbnTX+IgWnT9th7ppLV+SaLaPCyHPDX+xfTPwQkcn8ZLuUf5ZhJv7JizisqTBnfSyWYQ==',
    'dacs-client': 'sha512-j6yhcvxJf0P697xcHHTcjmULfXq0Mmu17eiZYCx89/bDvcdDpWMQZhHFBMtwi5P1sdrcibHJehT+g4rmtZA0pg==',
    'dacs-node': 'sha512-bXhd3lmkol0yuoipBLCYtW4Dmd3rMaToLJ1B9eoji8BTCZSqULT34nrp4/sj+SeQdAlznqUaDOfT9HgevIqDpA==',
  };
  for (const [name, expected] of Object.entries(archives)) {
    const { version, integrity } = lock.packages[`node_modules/@kynesyslabs/${name}`];
    assert.equal(version, '0.1.0-alpha.1', name);
    assert.equal(integrity, expected, name);
  }
  const { dacsSdkSourceCommit, ...withoutKey } = lock;
  assert.match(sourcePinProblems(withoutKey, archiveScript)[0], /has no dacsSdkSourceCommit/);
  const other = `${dacsSdkSourceCommit.slice(0, 39)}${dacsSdkSourceCommit.endsWith('0') ? '1' : '0'}`;
  assert.equal(sourcePinProblems({ ...lock, dacsSdkSourceCommit: other }, archiveScript).length, 1, 'a changed source commit refuses');
  assert.equal(sourcePinProblems({ ...lock, dacsSdkSourceCommit: dacsSdkSourceCommit.slice(0, 12) }, archiveScript).length, 1, 'a short commit refuses');
  assert.equal(sourcePinProblems(lock, archiveScript.replaceAll(dacsSdkSourceCommit, other)).length, 1, 'a changed CI commit refuses');

  await t.test('the candidate archives were packed from that commit and match the lock', { skip }, () => {
    const manifest = JSON.parse(readFileSync(join(candidateDir, 'MANIFEST.json'), 'utf8'));
    assert.equal(manifest.sourceCommit, dacsSdkSourceCommit, 'MANIFEST.json names the SDK commit its archives were packed from');
    const candidate = readCandidate(candidateDir, REPO_ROOT);
    assert.ok(lockedClosure(lock, candidate).size > candidate.sdk.size);
    const altered = structuredClone(lock);
    const locked = altered.packages['node_modules/@kynesyslabs/dacs-client'];
    locked.version = `${locked.version}.1`;
    assert.throws(() => lockedClosure(altered, candidate), /differs from the candidate manifest/, 'a changed version refuses');
  });
});

test('every SDK name the plugin imports from the client root, its node-wallet and durable-journal entries and the core resolves from the installed interim candidate without loading better-sqlite3', { skip }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'candidate-pin-'));
  try {
    const seed = await seedOfflineCache({ archiveDir: candidateDir, lock, repoRoot: REPO_ROOT, env: isolatedNpmEnv(work) });
    const project = join(work, 'project');
    mkdirSync(project);
    for (const file of ['package.json', 'package-lock.json']) cpSync(join(PACKAGE_ROOT, file), join(project, file));
    await installOffline(seed, ['ci', '--omit=dev'], { cwd: project });
    const probe = `
      const client = await import('@kynesyslabs/dacs-client');
      const nodeWallet = await import('@kynesyslabs/dacs-client/node-wallet');
      const journal = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
      const core = await import('@kynesyslabs/dacs');
      const { createRequire } = await import('node:module');
      const absent = (entry, names) => names.filter((name) => entry[name] === undefined);
      const missing = [...absent(client, ${JSON.stringify(CLIENT_NAMES)}), ...absent(nodeWallet, ${JSON.stringify(NODE_WALLET_NAMES)}),
        ...absent(journal, ${JSON.stringify(JOURNAL_NAMES)}), ...absent(core, ${JSON.stringify(CORE_NAMES)})];
      let sqlite = 'absent';
      try { createRequire(process.cwd() + '/probe.cjs').resolve('better-sqlite3'); sqlite = 'resolves'; } catch { /* not installed */ }
      console.log(JSON.stringify({ missing, sqlite }));`;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: project, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), { missing: [], sqlite: 'absent' });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
