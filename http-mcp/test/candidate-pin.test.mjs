// The SDK pin: package.json and package-lock.json name the candidate's exact versions and sha512 values.
// Tests that compare with the candidate need DACS_SDK_CANDIDATE_DIR (see docs/CI.md) and are skipped without it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { CANDIDATE_DIR_ENV, installOffline, isolatedNpmEnv, lockedClosure, readCandidate, seedOfflineCache } from '../scripts/candidate-archives.mjs';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SDK_SCOPE = '@kynesyslabs/';
const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides'];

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
    dacs: 'sha512-1s1OEo99/agZrXX39Vnv1Pn+OFTt+D4zEbwGUqyjjCR26xIhKqkmHeSX5xXiH5ymp8AlIjzTdgiXE6M7fpXPQA==',
    'dacs-client': 'sha512-0pcKdqzGYn/6e/R95X9tJxPw10uHxUMz++6aZ9NlhlTZlWGYK4O9C7lmW4x0BuQlFChvxUyYendSc50raIB3Ng==',
    'dacs-node': 'sha512-k9OLwQxaG9tJLD9vImQvF9CPfu0lVmfcEyZbB5GZaSW61qp/BpGCch///gDN8x71tI32vhqMktqB270dmWr+TA==',
  };
  for (const [name, expected] of Object.entries(archives)) {
    const { version, integrity } = lock.packages[`node_modules/@kynesyslabs/${name}`];
    assert.equal(version, '0.1.0-alpha.4', name);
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

/**
 * What the module texts `sources` import from the SDK: { entry: [names] }, each sorted. A name counts when an import or a
 * re-export states it. An entry that is taken whole (a namespace, `export *` or an `import()` call) is listed with no name.
 */
function sdkImports(sources) {
  const found = new Map();
  const add = (specifier, names) => {
    if (!specifier || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith(SDK_SCOPE)) return;
    found.set(specifier.text, new Set([...found.get(specifier.text) ?? [], ...names]));
  };
  const named = (clause) => (clause?.elements ?? []).map((element) => (element.propertyName ?? element.name).text);
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, [...node.importClause?.name ? ['default'] : [], ...named(node.importClause?.namedBindings)]);
    else if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, named(node.exportClause));
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0], []);
    ts.forEachChild(node, visit);
  };
  for (const source of sources) visit(ts.createSourceFile('source.mjs', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS));
  return Object.fromEntries([...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([entry, names]) => [entry, [...names].sort()]));
}

const pluginSources = () => ['bin', 'src'].flatMap((folder) => readdirSync(join(PACKAGE_ROOT, folder), { recursive: true })
  .filter((file) => file.endsWith('.mjs')).map((file) => readFileSync(join(PACKAGE_ROOT, folder, file), 'utf8')));

test('the SDK names the plugin imports are read from its source, whatever form the import has', () => {
  assert.deepEqual(sdkImports([
    "import { a, b as c } from '@kynesyslabs/dacs';\nimport whole, { d } from '@kynesyslabs/dacs/wire';",
    "import {\n  a,\n  e,\n} from '@kynesyslabs/dacs';\nexport { f as g } from '@kynesyslabs/dacs-client';",
    "import * as all from '@kynesyslabs/dacs-client/node-wallet';\nexport * from '@kynesyslabs/dacs/identity';\nawait import('@kynesyslabs/dacs-client/late');",
    "// import { no } from '@kynesyslabs/dacs';\nconst text = \"import { no } from '@kynesyslabs/dacs'\";\nimport { no } from 'viem';",
  ]), {
    '@kynesyslabs/dacs': ['a', 'b', 'e'], '@kynesyslabs/dacs-client': ['f'], '@kynesyslabs/dacs-client/late': [],
    '@kynesyslabs/dacs-client/node-wallet': [], '@kynesyslabs/dacs/identity': [], '@kynesyslabs/dacs/wire': ['d', 'default'],
  });
  const imports = sdkImports(pluginSources());
  for (const [entry, name] of [['@kynesyslabs/dacs', 'canonicalize'], ['@kynesyslabs/dacs-client', 'createDirectoryClient'], ['@kynesyslabs/dacs-client', 'createPurchaseReadbackCache'],
    ['@kynesyslabs/dacs-client/node-wallet', 'isDevnetAgreementTransport'], ['@kynesyslabs/dacs-client/wallet/durable-journal', 'openDurableWalletJournal']]) {
    assert.ok(imports[entry]?.includes(name), `${entry} ${name}`);
  }
});

test('every SDK name the plugin source imports resolves from the installed interim candidate without loading better-sqlite3', { skip }, async () => {
  const work = mkdtempSync(join(tmpdir(), 'candidate-pin-'));
  try {
    const seed = await seedOfflineCache({ archiveDir: candidateDir, lock, repoRoot: REPO_ROOT, env: isolatedNpmEnv(work) });
    const project = join(work, 'project');
    mkdirSync(project);
    for (const file of ['package.json', 'package-lock.json']) cpSync(join(PACKAGE_ROOT, file), join(project, file));
    await installOffline(seed, ['ci', '--omit=dev'], { cwd: project });
    const probe = join(project, 'candidate-exports.mjs');
    cpSync(new URL('./helpers/candidate-exports.mjs', import.meta.url), probe);
    const check = (imports) => {
      const run = spawnSync(process.execPath, [probe, JSON.stringify(imports)], { cwd: project, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      return JSON.parse(run.stdout);
    };
    assert.deepEqual(check(sdkImports(pluginSources())), { missing: [], sqlite: 'absent' });
    assert.deepEqual(check({ '@kynesyslabs/dacs': ['canonicalize', 'noSuchName'], '@kynesyslabs/dacs/no-such-entry': [] }).missing,
      ['@kynesyslabs/dacs noSuchName', '@kynesyslabs/dacs/no-such-entry (ERR_PACKAGE_PATH_NOT_EXPORTED)']);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
