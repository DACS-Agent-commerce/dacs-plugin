import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { mock, test } from 'node:test';
import { GateInputError } from '../../scripts/public-gate/objects.mjs';
import { KILL_GRACE_MS } from '../../scripts/lib/run-bounded.mjs';
import { bindImportSource, prepareImportInputs, verifyPreparedImportInputs } from '../../scripts/ci/preparation.mjs';
import { REPO_ROOT, createRepo, makeTempDir, sha256, snapshotTree } from '../lib/gate-fixtures.mjs';

const SDK = '@kynesyslabs/demosdk';
const SDK_VERSION = '4.0.16';
const ARCHIVE_NAME = 'kynesyslabs-demosdk-4.0.16.tgz';
const ARCHIVE_BYTES = 'bytes of the sdk archive';
const CHANGED_FILE = 'stdio-mcp/src/server.ts';
const ORIGINAL_SERVER = 'export const server = 1;\n';
const CHANGED_SERVER = 'export const server = 20;\n';
const EXECUTABLE_FILES = { 'scripts/run.sh': '100755' };
const DIGEST_PREFIX = 'dacs-import-source-v1\n';

const sha512Integrity = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
const modeOf = (file) => EXECUTABLE_FILES[file] ?? '100644';
const byBytes = ([first], [second]) => Buffer.compare(Buffer.from(first), Buffer.from(second));

/** The files of a small plugin tree: a manifest and lock per root, the SDK pinned in http-mcp and stdio, and a few sources. */
function sourceFiles() {
  const dependencies = { [SDK]: SDK_VERSION };
  const record = { version: SDK_VERSION, resolved: `https://registry.npmjs.org/${SDK}/-/demosdk-${SDK_VERSION}.tgz`, integrity: sha512Integrity(ARCHIVE_BYTES) };
  const pair = (withSdk) => ({
    'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', ...(withSdk && { dependencies }) }),
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'fixture', ...(withSdk && { dependencies }) }, ...(withSdk && { [`node_modules/${SDK}`]: record }) } }),
  });
  const roots = { '.': pair(false), 'http-mcp': pair(true), 'http-mcp/wallet-build': pair(false), 'stdio-mcp': pair(true) };
  const manifests = Object.entries(roots).flatMap(([root, files]) => Object.entries(files).map(([name, content]) => [path.posix.join(root, name), content]));
  return Object.fromEntries([...manifests, [CHANGED_FILE, ORIGINAL_SERVER], ['scripts/run.sh', '#!/bin/sh\n'], ['README.md', 'readme\n']]);
}

const withBuyer = (files) => ({ ...files, 'stdio-mcp/buyer/package.json': '{"name":"buyer"}', 'stdio-mcp/buyer/package-lock.json': '{"lockfileVersion":3,"packages":{"":{"name":"buyer"}}}' });

/** `files` with a buyer whose own manifest and lock pin the SDK, so an archive is needed even when the stdio root is refused. */
const withSdkBuyer = (files) => ({ ...files, 'stdio-mcp/buyer/package.json': files['stdio-mcp/package.json'], 'stdio-mcp/buyer/package-lock.json': files['stdio-mcp/package-lock.json'] });

function writeTree(dir, files) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
    chmodSync(path.join(dir, file), modeOf(file) === '100755' ? 0o755 : 0o644);
  }
  return dir;
}

const entriesOf = (files) => Object.entries(files).map(([file, content]) => ({ path: file, content, mode: modeOf(file) }));
const commitOf = (files) => createRepo(entriesOf(files));

/** A target commit, an external preparation holding `external` (default: the target's own files) and the archive directory. */
function candidateCase({ files = sourceFiles(), external = files, archive = ARCHIVE_BYTES } = {}) {
  const repo = commitOf(files);
  const archives = makeTempDir('archives');
  if (archive !== null) writeFileSync(path.join(archives, ARCHIVE_NAME), archive);
  return { repo, files, preparation: writeTree(makeTempDir('external'), external), archives, runDir: path.join(makeTempDir('runs'), 'run') };
}

function candidateOptions(fixture, extra = {}) {
  return {
    repo: fixture.repo.dir, targetCommit: fixture.repo.commit, plugin: 'stdio', mode: 'candidate', externalPreparation: { directory: fixture.preparation },
    candidateDir: fixture.archives, runDir: fixture.runDir, ...extra,
  };
}

/** A target commit and the options that bind it in published mode. */
function publishedCase(files = sourceFiles()) {
  const repo = commitOf(files);
  return { repo, options: { repo: repo.dir, targetCommit: repo.commit, plugin: 'stdio', mode: 'published', runDir: path.join(makeTempDir('runs'), 'run') } };
}

/** Puts an `npm` first on PATH that records its calls and exits with `status`; returns the recorded calls. */
function fakeNpm(t, { status = 0, script = '' } = {}) {
  const dir = makeTempDir('fake-npm');
  const log = path.join(dir, 'calls.log');
  writeFileSync(path.join(dir, 'npm'), `#!/bin/sh\necho "$@" >> '${log}'\n${script}exit ${status}\n`);
  chmodSync(path.join(dir, 'npm'), 0o755);
  const original = process.env.PATH;
  process.env.PATH = `${dir}:${original}`;
  t.after(() => { process.env.PATH = original; });
  return () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
}

/** Asserts the call rejects with `expected`'s fields and that no cache seed or install started. */
async function assertRefused(promise, calls, expected, label) {
  await assert.rejects(promise, (error) => {
    for (const [field, value] of Object.entries(expected)) assert.equal(error[field], value, `${field}: ${error.cause} ${error.message}`);
    return true;
  }, label);
  assert.deepEqual(calls(), [], label);
}

/** The control of a refusal: the same case with its one wrong input put right reaches the cache seed, in a new run directory. */
async function assertReachesSeed(options, calls, label) {
  await bindImportSource({ ...options, runDir: path.join(makeTempDir('runs'), 'run') });
  assert.equal(calls().length, 1, label);
  assert.match(calls()[0], /^cache add /, label);
}

const digestOf = (rows) => sha256(Buffer.concat([Buffer.from(DIGEST_PREFIX), Buffer.from(JSON.stringify(rows))]));
const rowsOf = (files) => Object.entries(files).map(([file, content]) => [file, modeOf(file), Buffer.byteLength(content), sha256(content)]).sort(byBytes);
const changeFor = (before, after, file = CHANGED_FILE) => ({ path: file, beforeSha256: sha256(before), afterSha256: sha256(after) });
const changedServer = (files) => ({ ...files, [CHANGED_FILE]: CHANGED_SERVER });

/** Runs `mutate(sourceDir)` when the written source is first walked, which is after it is written and before it is trusted. */
function mutateWrittenSource(t, runDir, mutate) {
  const original = fsPromises.readdir;
  let pending = true;
  mock.method(fsPromises, 'readdir', async (dir, ...rest) => {
    if (pending && dir === path.join(runDir, 'source')) {
      pending = false;
      mutate(dir);
    }
    return original(dir, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
}

async function assertMismatchBeforeCopy(t, options) {
  const calls = fakeNpm(t);
  await assertRefused(bindImportSource(options), calls, { cause: 'preparation-mismatch' });
  assert.equal(existsSync(path.join(options.runDir, 'source')), false);
}

for (const [plugin, file] of [['stdio', 'stdio-mcp/dist/index.js'], ['http-mcp', 'dist/nested/index.js']]) {
  test(`candidate refuses ${file} before copying even when it matches the target`, async (t) => {
    const fixture = candidateCase({ files: { ...sourceFiles(), [file]: 'built\n' } });
    await assertMismatchBeforeCopy(t, candidateOptions(fixture, { plugin }));
  });
}

test('only external files below dist are excluded from otherwise matching sources', async (t) => {
  fakeNpm(t);
  const files = { ...sourceFiles(), 'lib/dist': 'file', 'dist-src/\uFEFFname': 'source', 'src/\uFFFD': 'valid UTF-8' };
  const fixture = candidateCase({ files, external: { ...files, 'stdio-mcp/node_modules/pkg/dist/index.js': 'ignored' } });
  mkdirSync(path.join(fixture.preparation, 'dist'));
  const { binding } = await bindImportSource(candidateOptions(fixture));
  assert.equal(binding.source.filesDigest, digestOf(rowsOf(files)));
  const published = publishedCase({ ...files, 'dist/index.js': 'committed' });
  const { sourceRoot } = await bindImportSource(published.options);
  assert.equal(readFileSync(path.join(sourceRoot, 'dist/index.js'), 'utf8'), 'committed');
});

for (const kind of ['live', 'dangling']) {
  test(`candidate refuses a ${kind} symlink as the external root before copying`, async (t) => {
    const fixture = candidateCase();
    const link = path.join(makeTempDir('links'), 'external');
    symlinkSync(kind === 'live' ? fixture.preparation : 'missing', link);
    await assertMismatchBeforeCopy(t, candidateOptions(fixture, { externalPreparation: { directory: link + path.sep } }));
  });
}

for (const [label, metadataChanges] of [
  ['null', [null]],
  ['undefined', [undefined]],
  ['a missing slot', Array(1)],
  ['a non-string before digest', [{ ...changeFor('a', 'b'), beforeSha256: { toString: null } }]],
  ['a non-string after digest', [{ ...changeFor('a', 'b'), afterSha256: { toString: null } }]],
]) {
  test(`candidate reports a preparation mismatch for ${label} in metadata changes`, async (t) => {
    await assertMismatchBeforeCopy(t, candidateOptions(candidateCase(), { metadataChanges }));
  });
}

function addInvalidName(dir) {
  writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([0xff])]), 'invalid');
}

test('candidate refuses a nested invalid UTF-8 name before looking it up', async (t) => {
  const fixture = candidateCase();
  addInvalidName(path.join(fixture.preparation, 'stdio-mcp', 'src'));
  await assertMismatchBeforeCopy(t, candidateOptions(fixture));
});

test('the written source recheck refuses invalid UTF-8 names before lookup', async (t) => {
  const calls = fakeNpm(t);
  const fixture = candidateCase();
  mutateWrittenSource(t, fixture.runDir, addInvalidName);
  await assertRefused(bindImportSource(candidateOptions(fixture)), calls, { cause: 'preparation-mismatch' });
});

// Exercise the real listing and filesystem walks at the boundary with a small Git tree.
function setGateLimits(t, limits) {
  const configPath = path.join(REPO_ROOT, 'public-gate.config.json');
  const read = fs.readFileSync;
  const config = JSON.parse(read(configPath));
  Object.assign(config.limits, limits);
  const bytes = Buffer.from(JSON.stringify(config));
  mock.method(fs, 'readFileSync', (file, ...args) => file === configPath ? bytes : read(file, ...args));
  syncBuiltinESMExports();
  t.after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });
}

for (const mode of ['published', 'candidate']) {
  test(`${mode} walks accept exactly maxTreeObjects files plus directories`, async (t) => {
    fakeNpm(t);
    const files = { ...sourceFiles(), 'a/b/c/d/e/f/g/h/i/j/k/l/m/file': 'nested' };
    setGateLimits(t, { maxTreeObjects: Object.keys(files).length });
    const options = mode === 'published' ? publishedCase(files).options : candidateOptions(candidateCase({ files }));
    const { binding } = await bindImportSource(options);
    assert.equal(binding.source.filesDigest, digestOf(rowsOf(files)));
  });
}

test('candidate rejects one regular file beyond maxTreeObjects', async (t) => {
  const calls = fakeNpm(t);
  const fixture = candidateCase();
  setGateLimits(t, { maxTreeObjects: Object.keys(fixture.files).length });
  writeFileSync(path.join(fixture.preparation, 'extra'), 'extra');
  await assertRefused(bindImportSource(candidateOptions(fixture)), calls, { cause: 'limit:maxTreeObjects' });
});

test('candidate bounds directory traversal separately even with no extra files', async (t) => {
  const calls = fakeNpm(t);
  const fixture = candidateCase();
  setGateLimits(t, { maxListingBytes: 2048 });
  mkdirSync(path.join(fixture.preparation, ...Array(12).fill('d'.repeat(180))), { recursive: true });
  await assertRefused(bindImportSource(candidateOptions(fixture)), calls, { cause: 'limit:maxListingBytes' });
  assert.equal(existsSync(fixture.runDir), true, 'the Git listing passed before the external walk');
});

test('a preparation for another target, an extra or changed source file, a changed config, an uncommitted source difference, an unrecorded metadata change, or a record whose claimed target differs from its contents is unverifiable with cause preparation-mismatch; an archive off its pin preserves the SDK-input unavailable cause and exit 2', async (t) => {
  const mismatch = { cause: 'preparation-mismatch' };
  const sourceCases = [
    ['an extra source file', (files) => ({ ...files, 'stdio-mcp/src/extra.ts': 'extra\n' })],
    ['a changed source file or an uncommitted source difference', changedServer],
    ['a changed config file', (files) => ({ ...files, 'stdio-mcp/package.json': JSON.stringify({ ...JSON.parse(files['stdio-mcp/package.json']), private: true }) })],
    ['a missing source file', (files) => Object.fromEntries(Object.entries(files).filter(([file]) => file !== 'README.md'))],
    ['a pre-existing dist file', (files) => ({ ...files, 'stdio-mcp/dist/index.js': 'built\n' })],
    ['a preparation of another target', (files) => ({ ...files, 'README.md': 'another target\n', 'unrelated.txt': 'another tree\n' })],
  ];
  for (const [label, makeExternal] of sourceCases) {
    await t.test(`${label} is a preparation mismatch`, async (t) => {
      const calls = fakeNpm(t);
      const fixture = candidateCase({ external: makeExternal(sourceFiles()) });
      await assertRefused(bindImportSource(candidateOptions(fixture)), calls, mismatch);
    });
  }

  await t.test('a changed file mode is a preparation mismatch', async (t) => {
    const calls = fakeNpm(t);
    const fixture = candidateCase();
    chmodSync(path.join(fixture.preparation, 'README.md'), 0o755);
    await assertRefused(bindImportSource(candidateOptions(fixture)), calls, mismatch);
  });

  await t.test('a symlink in the preparation is a preparation mismatch and is not followed', async (t) => {
    const calls = fakeNpm(t);
    const fixture = candidateCase();
    symlinkSync(path.join(fixture.preparation, 'README.md'), path.join(fixture.preparation, 'link.md'));
    await assertRefused(bindImportSource(candidateOptions(fixture)), calls, mismatch);
  });

  await t.test('a symlink named node_modules in an installation root is a preparation mismatch', async (t) => {
    const calls = fakeNpm(t);
    const fixture = candidateCase();
    symlinkSync(fixture.archives, path.join(fixture.preparation, 'stdio-mcp', 'node_modules'));
    await assertRefused(bindImportSource(candidateOptions(fixture)), calls, mismatch);
  });

  const external = changedServer(sourceFiles());
  const right = changeFor(ORIGINAL_SERVER, CHANGED_SERVER);
  // Each list is wrong in one way only: the preparation is otherwise the one its other items describe.
  const metadataCases = [
    ['an unrecorded change', []],
    ['a wrong before digest', [changeFor('other', CHANGED_SERVER)]],
    ['a wrong after digest', [changeFor(ORIGINAL_SERVER, 'other')]],
    ['equal before and after digests', [changeFor(ORIGINAL_SERVER, ORIGINAL_SERVER)], { external: sourceFiles(), corrected: [] }],
    ['a duplicate path', [right, right]],
    ['a malformed path', [right, { ...right, path: '../stdio-mcp/src/server.ts' }]],
    ['a directory instead of a file path', [right, { ...right, path: 'stdio-mcp/src' }]],
    ['a malformed digest', [{ ...right, afterSha256: sha256(CHANGED_SERVER).toUpperCase() }]],
    ['an extra key', [{ ...right, note: 'why' }]],
    ['a path the target does not hold', [right, changeFor('a', 'b', 'new-file.txt')]],
  ];
  for (const [label, metadataChanges, { external: prepared = external, corrected = [right] } = {}] of metadataCases) {
    await t.test(`a metadata change list with ${label} is a preparation mismatch`, async (t) => {
      const calls = fakeNpm(t);
      const fixture = candidateCase({ external: prepared });
      await assertRefused(bindImportSource(candidateOptions(fixture, { metadataChanges })), calls, mismatch);
      await assertReachesSeed(candidateOptions(fixture, { metadataChanges: corrected }), calls);
    });
  }

  await t.test('a metadata change under dist is a preparation mismatch even when its digests are right', async (t) => {
    const calls = fakeNpm(t);
    const files = { ...sourceFiles(), 'stdio-mcp/dist/index.js': 'built\n' };
    const fixture = candidateCase({ files, external: { ...files, 'stdio-mcp/dist/index.js': 'rebuilt\n' } });
    const metadataChanges = [changeFor('built\n', 'rebuilt\n', 'stdio-mcp/dist/index.js')];
    await assertRefused(bindImportSource(candidateOptions(fixture, { metadataChanges })), calls, mismatch);
  });

  const claimCases = [
    ['another commit', (record, fixture) => ({ ...record, target: { ...record.target, commit: 'b'.repeat(fixture.repo.commit.length) } })],
    ['another tree', (record, fixture) => ({ ...record, target: { ...record.target, tree: 'c'.repeat(fixture.repo.tree.length) } })],
    ['another metadata change list', (record) => ({ ...record, metadataChanges: [] })],
  ];
  for (const [label, claim] of claimCases) {
    await t.test(`a claimed record naming ${label} is a preparation mismatch`, async (t) => {
      const calls = fakeNpm(t);
      const fixture = candidateCase({ external });
      const record = { target: { commit: fixture.repo.commit, tree: fixture.repo.tree }, metadataChanges: [right] };
      await assertRefused(bindImportSource(candidateOptions(fixture, { metadataChanges: [right], externalPreparation: { directory: fixture.preparation, record: claim(record, fixture) } })), calls, mismatch);
    });
  }

  for (const [label, change] of [
    ['a written file whose bytes change', (dir) => writeFileSync(path.join(dir, 'README.md'), 'tampered\n')],
    ['an extra regular path in the written source', (dir) => writeFileSync(path.join(dir, 'extra.txt'), 'extra\n')],
  ]) {
    await t.test(`${label} after the source is written is a preparation mismatch before any cache seed`, async (t) => {
      const calls = fakeNpm(t);
      const fixture = candidateCase();
      mutateWrittenSource(t, fixture.runDir, change);
      await assertRefused(bindImportSource(candidateOptions(fixture)), calls, mismatch);
    });
  }

  const sdkCases = [
    ['a committed local-path SDK spec is refused with exit 1', { cause: 'sdk-input-refused', exitCode: 1, rootCause: 'local-path-spec' },
      withSdkBuyer(sourceFiles()), { 'stdio-mcp/package.json': JSON.stringify({ name: 'fixture', dependencies: { [SDK]: 'file:../sdk.tgz' } }) }, ARCHIVE_BYTES],
    ['an archive off its lock pin is unavailable with exit 2 and its own cause', { cause: 'sdk-input-unavailable', exitCode: 2, rootCause: 'candidate-archive-sha512-mismatch' }, sourceFiles(), {}, 'other bytes'],
    ['a missing archive is unavailable with exit 2', { cause: 'sdk-input-unavailable', exitCode: 2, rootCause: 'candidate-archive-missing' }, sourceFiles(), {}, null],
  ];
  for (const [label, expected, files, wrongFiles, archive] of sdkCases) {
    await t.test(label, async (t) => {
      const calls = fakeNpm(t);
      await assertRefused(bindImportSource(candidateOptions(candidateCase({ files: { ...files, ...wrongFiles }, archive }))), calls, expected);
      await assertReachesSeed(candidateOptions(candidateCase({ files })), calls);
    });
  }

  for (const [label, directory] of [['omitted', undefined], ['not a directory', path.join(REPO_ROOT, 'package.json')]]) {
    await t.test(`a candidate directory that is ${label} is unavailable with exit 2 before any source is copied`, async (t) => {
      const calls = fakeNpm(t);
      const fixture = candidateCase();
      await assertRefused(bindImportSource(candidateOptions(fixture, { candidateDir: directory })), calls, { cause: 'sdk-input-unavailable', exitCode: 2, rootCause: 'candidate-archive-missing' });
      assert.equal(existsSync(path.join(fixture.runDir, 'source')), false);
    });
  }

  await t.test('a matching preparation with one recorded metadata change and every archive reaches the cache seed, and its digest follows the byte contract', async (t) => {
    const calls = fakeNpm(t);
    const fixture = candidateCase({ external });
    const result = await bindImportSource(candidateOptions(fixture, { metadataChanges: [right] }));
    assert.equal(result.binding.source.filesDigest, digestOf(rowsOf(external)));
    assert.notEqual(result.binding.source.filesDigest, digestOf(rowsOf(sourceFiles())));
    assert.deepEqual(result.binding.candidatePreparation, { target: { commit: fixture.repo.commit, tree: fixture.repo.tree }, metadataChanges: [right] });
    assert.deepEqual(result.binding.source.metadataChanges, [right]);
    assert.equal(result.binding.source.materializedFrom, 'external-preparation');
    assert.equal(readFileSync(path.join(result.sourceRoot, CHANGED_FILE), 'utf8'), CHANGED_SERVER);
    assert.deepEqual(result.binding.archives, [{ name: SDK, version: SDK_VERSION, integrity: sha512Integrity(ARCHIVE_BYTES), archiveSha512: createHash('sha512').update(ARCHIVE_BYTES).digest('hex') }]);
    assert.equal(calls().length, 1);
    assert.match(calls()[0], /^cache add .*kynesyslabs-demosdk-4\.0\.16\.tgz/);
  });

  await t.test('the change list is sorted by path bytes in the record, and a matching claimed record and node_modules at an installation root are accepted', async (t) => {
    fakeNpm(t);
    const second = changeFor('readme\n', 'edited\n', 'README.md');
    const edited = { ...changedServer(sourceFiles()), 'README.md': 'edited\n' };
    const fixture = candidateCase({ external: { ...edited, 'stdio-mcp/node_modules/dep/index.js': 'installed\n', 'node_modules/dep/index.js': 'installed\n' } });
    const record = { target: { commit: fixture.repo.commit, tree: fixture.repo.tree }, metadataChanges: [second, right] };
    const result = await bindImportSource(candidateOptions(fixture, { metadataChanges: [right, second], externalPreparation: { directory: fixture.preparation, record } }));
    assert.deepEqual(result.binding.candidatePreparation.metadataChanges.map((change) => change.path), ['README.md', CHANGED_FILE]);
    assert.equal(existsSync(path.join(result.sourceRoot, 'stdio-mcp', 'node_modules')), false);
    assert.equal(result.binding.source.filesDigest, digestOf(rowsOf(edited)));
  });

  await t.test('a claimed record with the same values in another key order is accepted', async (t) => {
    fakeNpm(t);
    const fixture = candidateCase({ external });
    const { path: file, beforeSha256, afterSha256 } = right;
    const record = { metadataChanges: [{ afterSha256, path: file, beforeSha256 }], target: { tree: fixture.repo.tree, commit: fixture.repo.commit } };
    const result = await bindImportSource(candidateOptions(fixture, { metadataChanges: [right], externalPreparation: { directory: fixture.preparation, record } }));
    assert.deepEqual(result.binding.candidatePreparation, record);
  });

  await t.test('two SDK packages with one archive file name are a preparation mismatch even when their integrity is equal', async (t) => {
    const calls = fakeNpm(t);
    const files = sourceFiles();
    const manifest = JSON.parse(files['stdio-mcp/package.json']);
    const lock = JSON.parse(files['stdio-mcp/package-lock.json']);
    for (const [name, version] of [['@kynesyslabs/tool', '1.0.0-2.0.0'], ['@kynesyslabs/tool-1.0.0', '2.0.0']]) {
      manifest.dependencies[name] = version;
      lock.packages[''].dependencies[name] = version;
      lock.packages[`node_modules/${name}`] = { version, resolved: `https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-${version}.tgz`, integrity: sha512Integrity(ARCHIVE_BYTES) };
    }
    const fixture = candidateCase({ files: { ...files, 'stdio-mcp/package.json': JSON.stringify(manifest), 'stdio-mcp/package-lock.json': JSON.stringify(lock) } });
    writeFileSync(path.join(fixture.archives, 'kynesyslabs-tool-1.0.0-2.0.0.tgz'), ARCHIVE_BYTES);
    await assertRefused(bindImportSource(candidateOptions(fixture)), calls, mismatch);
  });

  await t.test('node_modules outside an installation root is a preparation mismatch', async (t) => {
    const calls = fakeNpm(t);
    const fixture = candidateCase({ external: { ...sourceFiles(), 'http-mcp/wallet-build/node_modules/dep/index.js': 'installed\n' } });
    await assertRefused(bindImportSource(candidateOptions(fixture)), calls, mismatch);
  });
});

test('published mode checks a fresh materialization from Git objects: a modified or untracked working file in the checkout changes nothing, and the binding names the materialized commit and tree', async (t) => {
  const calls = fakeNpm(t);
  const { repo, options } = publishedCase();
  writeFileSync(path.join(repo.dir, 'README.md'), 'edited in the checkout\n');
  writeFileSync(path.join(repo.dir, 'untracked.txt'), 'untracked\n');
  const before = snapshotTree(repo.dir);
  const result = await bindImportSource(options);

  assert.equal(snapshotTree(repo.dir), before);
  assert.deepEqual(result.binding.target, { commit: repo.commit, tree: repo.tree });
  assert.equal(result.binding.mode, 'published');
  assert.equal(result.binding.source.materializedFrom, 'git-objects');
  assert.equal(result.binding.candidatePreparation, null);
  assert.deepEqual(result.binding.archives, []);
  assert.equal(result.binding.source.filesDigest, digestOf(rowsOf(sourceFiles())));
  assert.equal(readFileSync(path.join(result.sourceRoot, 'README.md'), 'utf8'), 'readme\n');
  assert.equal(existsSync(path.join(result.sourceRoot, 'untracked.txt')), false);
  assert.equal(statSync(path.join(result.sourceRoot, 'scripts', 'run.sh')).mode & 0o111, 0o111);
  assert.equal(statSync(path.join(result.sourceRoot, 'README.md')).mode & 0o111, 0);
  assert.equal(statSync(result.runDir).mode & 0o777, 0o700);
  assert.deepEqual(calls(), []);
});

test('a run directory that already exists, lies inside the checkout or inside a git directory is refused and nothing is written there', async (t) => {
  const calls = fakeNpm(t);
  const existing = publishedCase().options;
  mkdirSync(existing.runDir);
  await assertRefused(bindImportSource(existing), calls, { cause: 'run-directory-refused' });
  assert.deepEqual(readdirSync(existing.runDir), []);

  const { repo, options } = publishedCase();
  for (const runDir of [path.join(repo.dir, 'run'), path.join(repo.dir, '.git', 'run')]) {
    await assertRefused(bindImportSource({ ...options, runDir }), calls, { cause: 'run-directory-refused' });
    assert.equal(existsSync(runDir), false);
  }
});

test('a tree with a symlink, a submodule, a path that is not valid UTF-8 or two paths that are the same after normalization is refused before any file is written', async (t) => {
  const calls = fakeNpm(t);
  const files = sourceFiles();
  const control = candidateCase({ files });
  // The third item is what a preparation can hold for the entry; for the two equal paths it is exactly what the target holds.
  const cases = [
    ['a symlink', [{ path: 'link', content: 'README.md', mode: '120000' }], { link: 'README.md' }],
    ['a submodule', [{ path: 'module', content: 'd'.repeat(40), mode: '160000' }], {}],
    ['a path that is not valid UTF-8', [{ path: Buffer.from([0x66, 0xff, 0x2e, 0x74]), content: 'x' }], {}],
    ['paths equal after normalization', [{ path: 'café.txt', content: 'composed' }, { path: 'café.txt', content: 'decomposed' }], { 'café.txt': 'composed', 'café.txt': 'decomposed' }],
  ];
  for (const [label, entries, prepared] of cases) {
    const repo = createRepo([...entriesOf(files), ...entries]);
    const preparation = writeTree(makeTempDir('external'), { ...files, ...prepared });
    const candidate = candidateOptions({ ...control, repo, preparation, runDir: path.join(makeTempDir('runs'), 'run') });
    const published = { repo: repo.dir, targetCommit: repo.commit, plugin: 'stdio', mode: 'published', runDir: path.join(makeTempDir('runs'), 'run') };
    for (const options of [published, candidate]) {
      await assertRefused(bindImportSource(options), calls, { cause: 'source-tree-refused' }, `${label}, ${options.mode}`);
      assert.equal(existsSync(path.join(options.runDir, 'source')), false, `${label}, ${options.mode}`);
    }
  }

  // The same files and archive without the bad entry.
  await assertReachesSeed(candidateOptions(control), calls);
});

test('a target that is not a full commit id or names no commit is refused with the object reader\'s cause', async (t) => {
  const calls = fakeNpm(t);
  const { options } = publishedCase();
  await assertRefused(bindImportSource({ ...options, targetCommit: 'HEAD' }), calls, { cause: 'not-a-commit' });
  const runDir = path.join(makeTempDir('runs'), 'run');
  await assertRefused(bindImportSource({ ...options, targetCommit: 'a'.repeat(40), runDir }), calls, { cause: 'unknown-commit' });
});

test('import-check.json is the exact plugin inventory, and the binding installs the roots of the selected entry with the buyer only when present', async (t) => {
  fakeNpm(t);
  const written = JSON.parse(readFileSync(path.join(REPO_ROOT, 'import-check.json'), 'utf8'));
  assert.deepEqual(written, {
    schemaVersion: 1,
    plugins: {
      'http-mcp': { sdkPolicyPrepares: ['root', 'http-mcp'], sdkPolicyRoots: ['.', 'http-mcp', 'http-mcp/wallet-build'], installRoots: ['.', 'http-mcp'] },
      stdio: {
        sdkPolicyPrepares: ['root', 'stdio'], sdkPolicyRoots: ['.', 'stdio-mcp'], installRoots: ['.', 'stdio-mcp'],
        optionalBuyer: { whenPresent: 'stdio-mcp/buyer', sdkPolicyPrepare: 'buyer', sdkPolicyRoots: ['stdio-mcp', 'stdio-mcp/buyer'], installRoot: 'stdio-mcp/buyer' },
      },
    },
  });
  const rootsOf = async (plugin, files) => (await bindImportSource({ ...publishedCase(files).options, plugin })).binding.installRoots;
  assert.deepEqual(await rootsOf('http-mcp', sourceFiles()), ['.', 'http-mcp']);
  assert.deepEqual(await rootsOf('stdio', sourceFiles()), ['.', 'stdio-mcp']);
  assert.deepEqual(await rootsOf('stdio', withBuyer(sourceFiles())), ['.', 'stdio-mcp', 'stdio-mcp/buyer']);
});

test('an unknown plugin or mode is refused before a run directory is created', async (t) => {
  const calls = fakeNpm(t);
  const { options } = publishedCase();
  await assertRefused(bindImportSource({ ...options, plugin: 'other' }), calls, { cause: 'bad-preparation-request' });
  await assertRefused(bindImportSource({ ...options, mode: 'cached' }), calls, { cause: 'bad-preparation-request' });
  assert.equal(existsSync(options.runDir), false);
});

test('a cache seed that exits nonzero is refused with its own cause', async (t) => {
  const calls = fakeNpm(t, { status: 1 });
  await assert.rejects(bindImportSource(candidateOptions(candidateCase())), (error) => error.cause === 'cache-seed-failed');
  assert.equal(calls().length, 1);
});

/** Whether the background child `pid` of the process group `group` has stopped. Where no init reaps it, it stays as a zombie; that counts as stopped. */
function hasStopped(pid, group) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error.code === 'ESRCH';
  }
  try {
    const [state, , processGroup] = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ');
    return state === 'Z' && Number(processGroup) === group;
  } catch {
    return false;
  }
}

test('aborting while the cache seed runs stops the seed process group', async (t) => {
  const ready = path.join(makeTempDir('seed-ready'), 'pids');
  fakeNpm(t, { script: `sleep 30 &\necho $$ $! > '${ready}'\nwait\n` });
  const controller = new AbortController();
  const pending = bindImportSource(candidateOptions(candidateCase(), { signal: controller.signal }));
  const outcome = pending.then(() => null, (error) => error);
  while (!existsSync(ready) || readFileSync(ready, 'utf8').trim() === '') await new Promise((resolve) => { setTimeout(resolve, 10); });
  const [leader, child] = readFileSync(ready, 'utf8').trim().split(' ').map(Number);
  assert.ok(leader > 0 && child > 0 && leader !== child);
  controller.abort();
  assert.equal((await outcome).cause, 'interrupted');
  assert.throws(() => process.kill(leader, 0), { code: 'ESRCH' });
  const deadline = Date.now() + 5000;
  while (!hasStopped(child, leader) && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 10); });
  assert.equal(hasStopped(child, leader), true, 'the background child has stopped too');
});

const CLIENT = '@kynesyslabs/dacs-client';
const CLIENT_ARCHIVE = 'kynesyslabs-dacs-client-1.0.0.tgz';
const CHECKER = 'stdio-mcp/scripts/check-thin-plugin.mjs';
const CI_ARGS = 'ci --ignore-scripts --prefer-offline --no-audit --no-fund';
const nextRun = (options) => ({ ...options, runDir: path.join(makeTempDir('runs'), 'run') });
const pluginPath = (plugin) => plugin === 'stdio' ? 'stdio-mcp' : 'http-mcp';
const pathsFor = (sourceRoot, plugin) => ({
  sourceRoot, pluginRoot: path.join(sourceRoot, pluginPath(plugin)), checkerPath: path.join(sourceRoot, CHECKER),
});

async function refuses(promise, cause) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof GateInputError, error.stack);
    assert.equal(error.cause, cause, error.stack);
    return true;
  });
}

// Runs as the scripted npm child. Signal readiness only after a partial write.
function scriptedNpm() {
  const fs = require('node:fs');
  const path = require('node:path');
  const scenario = fs.readFileSync(path.join(__dirname, 'scenario'), 'utf8');
  const stage = process.argv[2];
  if (stage === 'cache') return;
  const build = stage === 'run';
  const root = path.basename(process.cwd());
  const output = build ? 'dist' : 'node_modules';
  if (scenario === 'missing ' + stage) return;
  fs.mkdirSync(output);
  if (scenario === 'empty ' + stage) return;
  if (scenario === 'links only') {
    fs.symlinkSync('../package.json', output + '/manifest');
    return;
  }
  if (scenario === 'invalid bytes') fs.writeFileSync(Buffer.concat([Buffer.from(output + '/'), Buffer.of(255)]), '');
  const partial = scenario === 'partial' && root === 'http-mcp';
  const overlap = scenario === 'overlap' && root === 'source';
  if (partial || overlap || scenario === 'pause ' + stage) {
    fs.writeFileSync(output + '/partial', 'unfinished');
    const watcher = fs.watch(output, () => {});
    process.once('SIGUSR2', () => watcher.close());
    process.stdout.write(String(process.pid));
    if (scenario !== 'overlap') return;
  }
  if (scenario === 'nonzero ' + stage) process.exit(3);
  if (scenario === 'overflow ' + stage) {
    process.stdout.write(Buffer.alloc(512 * 1024));
    process.stderr.write(Buffer.alloc(512 * 1024 + 1));
    return;
  }
  if (build) {
    fs.writeFileSync('dist/server.js', 'compiled');
    if (scenario.startsWith('staged')) {
      if (scenario === 'staged parent') {
        fs.mkdirSync('other');
        fs.symlinkSync('other', 'buyer');
      }
      fs.mkdirSync('buyer/dist', { recursive: true });
      if (scenario === 'staged link') fs.symlinkSync('../../dist/server.js', 'buyer/dist/server.js');
      else fs.writeFileSync('buyer/dist/server.js', scenario === 'staged changed' ? 'compiler' : 'compiled');
      if (scenario === 'staged extra') fs.writeFileSync('buyer/dist/extra.js', 'compiled');
    }
  } else {
    fs.mkdirSync('node_modules/.bin');
    fs.mkdirSync('node_modules/typescript');
    fs.writeFileSync('node_modules/typescript/index.js', 'parser');
    fs.symlinkSync('../typescript/index.js', 'node_modules/.bin/tsc');
    if (scenario === 'hide run' && root === 'stdio-mcp') fs.unlinkSync(path.join(process.env.PATH, 'npm'));
  }
  if (scenario === 'escape ' + stage) fs.symlinkSync(process.execPath, output + '/outside');
  if (scenario === 'dangling') fs.symlinkSync('absent', output + '/link');
  if (scenario === 'oversized') fs.truncateSync('node_modules/typescript/index.js', 256 * 1024 * 1024 + 1);
  if (scenario === 'bad name') fs.writeFileSync(output + '/bad\\name', '');
}

function recordNpm(t, real = false) {
  const tools = makeTempDir('recorder');
  const log = path.join(tools, 'events');
  const scenario = (value) => writeFileSync(path.join(tools, 'scenario'), value);
  scenario('');
  writeFileSync(path.join(tools, 'script.cjs'), `(${scriptedNpm})();`);
  if (real) {
    const proxy = 'http://127.0.0.1:1';
    const previous = process.env;
    process.env = { ...previous, HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, NO_PROXY: '', no_proxy: '' };
    t.after(() => { process.env = previous; });
  }
  const command = real ? `'${npmBinary}'` : `'${process.execPath}' '${tools}/script.cjs'`;
  fakeNpm(t, { script: `printf '%s\\t%s\\t%s\\n' "$PWD" "$npm_config_cache" "$*" >> '${log}'\nexec ${command} "$@"\n` });
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n').map((line) => line.split('\t')) : [];
  return { calls, scenario };
}

function checkCommands(calls, runDir, roots, build) {
  const commands = roots.map((root) => [root, CI_ARGS]);
  if (build) commands.push(['stdio-mcp', 'run build']);
  assert.deepEqual(calls().filter(([, , args]) => !args.startsWith('cache add ')),
    commands.map(([root, args]) => [path.join(runDir, 'source', root), path.join(runDir, 'npm/npm-cache'), args]));
}

function entryRows(directory) {
  const rows = [];
  for (const file of readdirSync(directory, { recursive: true })) {
    const location = path.join(directory, file);
    const info = fs.lstatSync(location);
    if (info.isDirectory()) continue;
    const link = info.isSymbolicLink();
    const bytes = link ? fs.readlinkSync(location, { encoding: 'buffer' }) : readFileSync(location);
    rows.push([file, link ? 'l' : 'f', bytes.length, sha256(bytes)]);
  }
  return rows.sort(byBytes);
}

function installation(root, rows) {
  const entriesDigest = sha256('dacs-import-install-v1\n' + JSON.stringify([root, rows]));
  return { root, entriesDigest, entriesCount: rows.length };
}

function identity(record) {
  const { target, plugin, mode, runtime, source, candidatePreparation: candidate, archives, installations, parser, generated } = record;
  const metadata = (list) => list.map((item) => [item.path, item.beforeSha256, item.afterSha256]);
  return sha256('dacs-import-preparation-v1\n' + JSON.stringify([
    1, target.commit, target.tree, plugin, mode, runtime.node, source.filesDigest, metadata(source.metadataChanges),
    candidate && [candidate.target.commit, candidate.target.tree, metadata(candidate.metadataChanges)],
    archives.map((item) => [item.name, item.version, item.integrity, item.archiveSha512]),
    installations.map((item) => [item.root, item.entriesDigest, item.entriesCount]),
    [parser.root, parser.installationDigest],
    generated && [generated.root, generated.entries, generated.producer.command, generated.producer.node, generated.producer.cwd],
  ]));
}

function assertParser(record, root) {
  const installed = record.installations.find((item) => item.root === root);
  assert.deepEqual(record.parser, { root, installationDigest: installed.entriesDigest });
}

test("a matching preparation passes, and its evidence records the target tree and the preparation identity", async (t) => {
  const { calls } = recordNpm(t);
  const files = withBuyer(sourceFiles());
  const fixture = candidateCase({ files, external: changedServer(files) });
  const options = candidateOptions(fixture, { metadataChanges: [changeFor(ORIGINAL_SERVER, CHANGED_SERVER)] });
  const { runDir, sourceRoot, record } = await prepareImportInputs(options);
  assert.equal(runDir, fixture.runDir);
  assert.equal(sourceRoot, path.join(runDir, 'source'));
  assert.deepEqual(record.target, { commit: fixture.repo.commit, tree: fixture.repo.tree });
  assert.equal(record.complete, true);
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.source.filesDigest, digestOf(rowsOf(changedServer(files))));
  assert.deepEqual(record.candidatePreparation, { target: record.target, metadataChanges: options.metadataChanges });
  const roots = ['.', 'stdio-mcp', 'stdio-mcp/buyer'];
  checkCommands(calls, runDir, roots, true);
  const link = '../typescript/index.js';
  assert.deepEqual(record.installations, roots.map((root) => installation(root, [
    ['.bin/tsc', 'l', link.length, sha256(link)], ['typescript/index.js', 'f', 6, sha256('parser')],
  ])));
  assertParser(record, 'stdio-mcp');
  assert.equal(record.preparationIdentity, identity(record));
  assert.equal(JSON.stringify(record).includes(runDir), false);
  const before = calls();
  const bare = nextRun({ ...options, externalPreparation: fixture.preparation });
  await refuses(prepareImportInputs(bare), 'bad-preparation-request');
  assert.ok(!existsSync(bare.runDir));
  writeFileSync(path.join(fixture.archives, ARCHIVE_NAME), 'changed');
  await refuses(prepareImportInputs(nextRun(options)), 'sdk-input-unavailable');
  assert.deepEqual(calls(), before);
  const plain = sourceFiles();
  for (const name of ['package.json', 'package-lock.json']) plain['http-mcp/' + name] = plain['stdio-mcp/' + name] = plain[name];
  const published = await prepareImportInputs(publishedCase(plain).options);
  assert.deepEqual(published.record.archives, []);
  assert.equal(published.record.candidatePreparation, null);
  assert.equal(existsSync(path.join(published.runDir, 'archives')), false);
});

const executable = (name) => childProcess.execFileSync('which', [name], { encoding: 'utf8' }).trim();
const npmBinary = executable('npm');
const typescript = path.join(REPO_ROOT, 'node_modules/typescript');
const clientSource = 'export function register(name) { return name; }\n';
let packages;

function packFixtures() {
  const dist = makeTempDir('packages');
  const pack = (folder) => {
    const name = childProcess.execFileSync(npmBinary, ['pack', '--silent', '--ignore-scripts', '--no-audit', '--offline', folder],
      { cwd: dist, encoding: 'utf8' }).trim();
    return readFileSync(path.join(dist, name));
  };
  const compiler = pack(typescript);
  assert.ok(compiler.length <= JSON.parse(readFileSync(path.join(REPO_ROOT, 'public-gate.config.json'))).limits.maxBlobBytes);
  const client = pack(writeTree(makeTempDir('client'), {
    'package.json': JSON.stringify({
      name: CLIENT, version: '1.0.0', exports: { '.': './index.js' }, types: './index.d.ts',
      scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(\'marker\', \'ran\')"' },
    }),
    'index.js': clientSource,
    'index.d.ts': 'export declare function register(name: string, description?: string, schema?: object, handler?: () => unknown): string;\n',
  }));
  return { compiler, client };
}

function packageFiles(root, { client, compiler }) {
  const dependencies = {};
  const name = root || 'fixture';
  const packages = { '': { name, version: '1.0.0', dependencies } };
  if (client) {
    dependencies[CLIENT] = '1.0.0';
    packages['node_modules/' + CLIENT] = {
      version: '1.0.0', resolved: `https://registry.npmjs.org/${CLIENT}/-/dacs-client-1.0.0.tgz`,
      integrity: sha512Integrity(client), hasInstallScript: true,
    };
  }
  const tarball = 'fixture-packages/typescript.tgz';
  if (compiler) {
    dependencies.typescript = 'file:' + tarball;
    packages['node_modules/typescript'] = {
      version: '5.9.3', resolved: dependencies.typescript, integrity: sha512Integrity(compiler), bin: { tsc: 'bin/tsc' },
    };
  }
  const scripts = root === 'stdio-mcp' ? { build: `tsc -p tsconfig.json && node -e "require('fs').cpSync('dist', 'buyer/dist', { recursive: true })"` } : {};
  const prefix = root ? root + '/' : '';
  return {
    [prefix + 'package.json']: JSON.stringify({ ...packages[''], scripts }),
    [prefix + 'package-lock.json']: JSON.stringify({ lockfileVersion: 3, packages }),
    ...(compiler && { [prefix + tarball]: compiler }),
  };
}

const realFixtures = new Map();

function realOptions(plugin, parser = true) {
  if (!realFixtures.has(parser)) realFixtures.set(parser, realFixture(parser));
  return nextRun(candidateOptions(realFixtures.get(parser), { plugin }));
}

function realFixture(parser) {
  packages ??= packFixtures();
  const { client, compiler } = packages;
  const entry = `import { register } from '${CLIENT}';\nregister('example', '', {}, () => register);\n`;
  const scan = 'stdio-mcp/scripts/thin-plugin-scan.mjs';
  const files = {
    ...sourceFiles(), ...packageFiles('', parser ? { compiler } : { client }),
    ...packageFiles('http-mcp', { client }), ...packageFiles('stdio-mcp', packages),
    'http-mcp/index.js': entry, [CHANGED_FILE]: entry,
    'stdio-mcp/tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist', target: 'ES2022', moduleResolution: 'node' }, include: ['src'] }),
    [CHECKER]: readFileSync(path.join(REPO_ROOT, CHECKER)), [scan]: readFileSync(path.join(REPO_ROOT, scan)),
  };
  const fixture = candidateCase({ files, archive: null });
  writeFileSync(path.join(fixture.archives, CLIENT_ARCHIVE), client);
  return fixture;
}

function runChecker({ checkerPath, pluginRoot }, expected = 0, rule) {
  const file = path.basename(pluginRoot) === 'stdio-mcp' ? 'dist/server.js' : 'index.js';
  const config = path.join(makeTempDir('config'), 'check.json');
  writeFileSync(config, JSON.stringify({
    entries: [{ name: 'example', modules: [{ file, registration: 'example' }] }],
    dependencyRoots: [{ path: '.' }], primitives: [{ names: ['forbidden'] }],
  }));
  const env = { ...process.env };
  delete env.NODE_PATH;
  const result = childProcess.spawnSync(process.execPath, [checkerPath, '--root', pluginRoot, '--config', config], { env, encoding: 'utf8' });
  assert.equal(result.status, expected, result.stderr);
  if (rule) assert.ok(JSON.parse(result.stdout).unverifiable.some((item) => item.rule === rule), result.stderr);
}

function watchCalls(t, observe) {
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    const child = spawn(command, args, options);
    if (command === 'npm') observe(child, args, options.cwd);
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

function onWalk(t, visit) {
  const readdir = fsPromises.readdir;
  t.mock.method(fsPromises, 'readdir', (dir, ...rest) => {
    visit(dir);
    return readdir(dir, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test("an old installed export map, and an old installed implementation, beside otherwise matching source, lock and archives, including an installation interrupted before it completes, never produce passing evidence; a fresh run-owned installation from the verified lock and approved archives with lifecycle scripts disabled is the positive control, and its evidence records the installation identity", async (t) => {
  await t.test('both stale client trees fail the checker and are replaced by fresh installs', async (t) => {
    const options = realOptions('http-mcp');
    const { calls } = recordNpm(t, true);
    for (const oldMap of [true, false]) {
      const directory = makeTempDir('obsolete');
      fs.cpSync(options.externalPreparation.directory, directory, { recursive: true });
      const clientPath = 'http-mcp/node_modules/' + CLIENT;
      writeTree(directory, {
        [clientPath + '/package.json']: JSON.stringify({ name: CLIENT, exports: { [oldMap ? './old' : '.']: './index.js' } }),
        [clientPath + (oldMap ? '/index.js' : '/old.js')]: 'obsolete',
      });
      mkdirSync(path.join(directory, 'node_modules'));
      symlinkSync(typescript, path.join(directory, 'node_modules/typescript'));
      runChecker(pathsFor(directory, options.plugin), 2, 'unresolved-import');
      const { record, runDir, sourceRoot } = await prepareImportInputs(nextRun({ ...options, externalPreparation: { directory } }));
      assert.equal(record.generated, null);
      const client = path.join(sourceRoot, clientPath);
      assert.equal(readFileSync(path.join(client, 'index.js'), 'utf8'), clientSource);
      assert.ok(!existsSync(path.join(client, 'marker')));
      const rows = entryRows(path.join(sourceRoot, 'http-mcp/node_modules'));
      assert.deepEqual(record.installations[1], installation('http-mcp', rows));
      checkCommands(() => calls().filter(([cwd]) => cwd.startsWith(runDir + '/')), runDir, ['.', 'http-mcp'], false);
      runChecker(pathsFor(sourceRoot, options.plugin));
    }
  });
  await t.test('interrupting a partial plugin install requires a fresh run', async (t) => {
    const { scenario } = recordNpm(t);
    const options = candidateOptions(candidateCase(), { plugin: 'http-mcp' });
    const abort = new AbortController();
    scenario('partial');
    watchCalls(t, (child) => child.stdout.once('data', () => abort.abort()));
    await refuses(prepareImportInputs({ ...options, signal: abort.signal }), 'interrupted');
    const partial = 'source/http-mcp/node_modules/partial';
    assert.ok(existsSync(path.join(options.runDir, partial)));
    scenario('');
    const fresh = await prepareImportInputs(nextRun(options));
    assert.equal(fresh.record.complete, true);
    assert.ok(!existsSync(path.join(fresh.runDir, partial)));
  });
  await t.test('a source edit between binding and installation stops npm', async (t) => {
    const { calls } = recordNpm(t);
    const { options } = publishedCase();
    let listings = 0;
    const second = nextRun(options);
    let remaining;
    onWalk(t, (dir) => {
      if (dir === path.join(options.runDir, 'source')) listings++;
      if (dir === path.join(second.runDir, 'source') && remaining-- === 0) writeFileSync(path.join(dir, CHANGED_FILE), CHANGED_SERVER);
    });
    await bindImportSource(options);
    remaining = listings;
    await refuses(prepareImportInputs(second), 'preparation-mismatch');
    assert.deepEqual(calls(), []);
  });
  await t.test('missing, empty, unsafe and oversized installations are refused', async (t) => {
    const { scenario } = recordNpm(t);
    const { options } = publishedCase();
    for (const fault of ['missing ci', 'empty ci', 'links only', 'dangling', 'escape ci', 'bad name', 'invalid bytes', 'oversized']) {
      scenario(fault);
      await refuses(prepareImportInputs(nextRun(options)), fault === 'oversized' ? 'limit:maxInstalledFileBytes' : 'installation-mismatch');
    }
  });
});

test("stdio's dist is built after source verification in the run-owned directory and recorded with its producer and hashes; a stale or pre-existing dist in the preparation is a mismatch, never an exception, and cannot supply passing evidence; the actual checker without a required generated module is unverifiable, and with it built it runs", async (t) => {
  await t.test('the built entry is required by the actual checker', async (t) => {
    const options = realOptions('stdio');
    const { calls } = recordNpm(t, true);
    const { record, sourceRoot, runDir } = await prepareImportInputs(options);
    checkCommands(calls, runDir, ['.', 'stdio-mcp'], true);
    const root = 'stdio-mcp/dist';
    const dist = path.join(sourceRoot, root);
    assert.deepEqual(record.generated, {
      root, entries: entryRows(dist), producer: { command: 'npm run build', node: process.version, cwd: 'stdio-mcp' },
    });
    assert.equal(existsSync(path.join(sourceRoot, 'stdio-mcp/buyer')), false, 'the staged copies and the folder that the build made are removed');
    const paths = pathsFor(sourceRoot, options.plugin);
    runChecker(paths);
    fs.renameSync(dist, dist + '-aside');
    runChecker(paths, 2, 'missing-entry-module');
    fs.renameSync(dist + '-aside', dist);
    runChecker(paths);
  });
  await t.test('staged copies of built files are removed, and a changed, extra or linked one stops the preparation', async (t) => {
    const { scenario } = recordNpm(t);
    const { options } = publishedCase();
    scenario('staged equal');
    const { record, sourceRoot } = await prepareImportInputs(nextRun(options));
    assert.equal(existsSync(path.join(sourceRoot, 'stdio-mcp/buyer')), false);
    assert.deepEqual(record.generated.entries, entryRows(path.join(sourceRoot, 'stdio-mcp/dist')));
    const withOwnBuyer = await prepareImportInputs(publishedCase(withBuyer(sourceFiles())).options);
    assert.deepEqual(fs.readdirSync(path.join(withOwnBuyer.sourceRoot, 'stdio-mcp/buyer')).sort(), ['node_modules', 'package-lock.json', 'package.json']);
    for (const fault of ['staged changed', 'staged extra', 'staged link', 'staged parent']) {
      scenario(fault);
      await refuses(prepareImportInputs(nextRun(options)), 'preparation-mismatch');
    }
  });
  await t.test('prebuilt files stop installation and unsafe builds cannot complete', async (t) => {
    const { calls, scenario } = recordNpm(t);
    const files = { ...sourceFiles(), 'stdio-mcp/dist/server.js': 'stale' };
    await refuses(prepareImportInputs(candidateOptions(candidateCase({ external: files }))), 'preparation-mismatch');
    await refuses(prepareImportInputs(publishedCase(files).options), 'preparation-mismatch');
    const staged = { ...withBuyer(sourceFiles()), 'stdio-mcp/buyer/dist/server.js': 'stale' };
    await refuses(prepareImportInputs(publishedCase(staged).options), 'preparation-mismatch');
    assert.deepEqual(calls(), []);
    for (const fault of ['missing run', 'empty run', 'escape run']) {
      scenario(fault);
      await refuses(prepareImportInputs(publishedCase().options), 'preparation-mismatch');
    }
  });
});

test("for http-mcp, with all plugin inputs installed but no materialization root, the actual checker reports parser-unavailable and exit 2; install the verified materialization root with lifecycle scripts disabled and the same valid tree passes; for stdio, its own root install supplies the parser and is its parser root (stdio-mcp/package.json:53,56), so no absent-parser negative control is claimed after that install; both plugins record the actual parser root and its installation identity", async (t) => {
  const http = realOptions('http-mcp');
  const stdio = realOptions('stdio');
  const absent = realOptions('http-mcp', false);
  const { calls } = recordNpm(t, true);
  const { record, sourceRoot } = await prepareImportInputs(http);
  assertParser(record, '.');
  const paths = pathsFor(sourceRoot, http.plugin);
  const modules = path.join(sourceRoot, 'node_modules');
  fs.renameSync(modules, modules + '-aside');
  runChecker(paths, 2, 'parser-unavailable');
  fs.renameSync(modules + '-aside', modules);
  runChecker(paths);
  assertParser((await prepareImportInputs(stdio)).record, 'stdio-mcp');
  await refuses(prepareImportInputs(absent), 'parser-unavailable');
  const outside = nextRun(absent);
  writeTree(path.dirname(outside.runDir), { 'node_modules/typescript/index.js': 'outside' });
  await refuses(prepareImportInputs(outside), 'parser-unavailable');
  assert.ok(calls().filter(([, , args]) => args.startsWith('ci')).every(([, , args]) => args === CI_ARGS));
});

function outputInodes({ sourceRoot, record }) {
  const outputs = [...record.installations.map(({ root }) => root + '/node_modules'), record.generated.root];
  return outputs.flatMap((dir) => {
    const root = path.join(sourceRoot, dir);
    return entryRows(root).map(([file]) => fs.lstatSync(path.join(root, file)).ino);
  });
}

test("two independent run directories interleave materialization, installation and build without sharing outputs or identities; interrupting one run cannot supply passing evidence to it or affect the other run, which completes with its own source, installation and generated-output records", async (t) => {
  for (const interrupt of [false, true]) {
    await t.test(interrupt ? 'only the cancelled run stops' : 'overlapping runs share no output', async (t) => {
      const { calls, scenario } = recordNpm(t);
      scenario('overlap');
      const first = candidateOptions(candidateCase());
      const second = nextRun(first);
      const controller = new AbortController();
      const waiting = new Map();
      watchCalls(t, (child, args, cwd) => {
        if (args[0] !== 'ci' || path.basename(cwd) !== 'source') return;
        child.stdout.once('data', (pid) => {
          waiting.set(path.dirname(cwd), Number(pid));
          if (waiting.size === 2) {
            if (interrupt) controller.abort();
            else process.kill(waiting.get(first.runDir), 'SIGUSR2');
            process.kill(waiting.get(second.runDir), 'SIGUSR2');
          }
        });
      });
      const left = prepareImportInputs({ ...first, signal: controller.signal });
      const [a, b] = await Promise.all([interrupt ? refuses(left, 'interrupted') : left, prepareImportInputs(second)]);
      assert.equal(waiting.size, 2);
      assert.equal(new Set(calls().map(([, cache]) => cache)).size, 2);
      assert.equal(b.record.source.filesDigest, digestOf(rowsOf(sourceFiles())));
      assert.equal(b.record.installations.length, 2);
      assert.deepEqual(b.record.generated.entries, entryRows(path.join(b.sourceRoot, 'stdio-mcp/dist')));
      assert.equal(b.record.preparationIdentity, identity(b.record));
      if (!interrupt) {
        assert.notEqual(a.runDir, b.runDir);
        const inodes = new Set(outputInodes(a));
        assert.ok(outputInodes(b).every((inode) => !inodes.has(inode)));
      }
    });
  }
  await t.test('cancellation during the final output walk prevents completion', async (t) => {
    recordNpm(t);
    const controller = new AbortController();
    onWalk(t, (dir) => { if (dir.endsWith('/stdio-mcp/dist')) controller.abort(); });
    await refuses(prepareImportInputs({ ...publishedCase().options, signal: controller.signal }), 'interrupted');
  });
});

function verificationRequest({ repo, targetCommit, plugin, mode, metadataChanges }, { sourceRoot, record }) {
  return { repo, targetCommit, plugin, mode, metadataChanges, sourceRoot, record };
}

function reseal(record, change) {
  const copy = structuredClone(record);
  change(copy);
  copy.preparationIdentity = identity(copy);
  return copy;
}

async function refusedBeforeCheck(request, cause = 'preparation-mismatch') {
  let starts = 0;
  await refuses(verifyPreparedImportInputs(request).then((paths) => {
    starts++;
    runChecker(paths);
  }), cause);
  assert.equal(starts, 0);
}

test("after a complete record is saved, a changed or added installed file, a removed or linked installation tree, or another parser supplier is refused as installation-mismatch before the checker starts; the unchanged saved preparation verifies and the actual checker passes", async (t) => {
  const http = realOptions('http-mcp');
  const stdio = realOptions('stdio');
  const { calls } = recordNpm(t, true);
  const control = await prepareImportInputs(http);
  const saved = JSON.parse(JSON.stringify(verificationRequest(http, control)));
  runChecker(await verifyPreparedImportInputs(saved));
  for (const fault of ['change', 'add', 'remove', 'link']) {
    const prepared = await prepareImportInputs(nextRun(http));
    const tree = path.join(prepared.sourceRoot, 'http-mcp/node_modules');
    if (fault === 'change') writeFileSync(path.join(tree, CLIENT, 'index.js'), 'changed');
    if (fault === 'add') writeFileSync(path.join(tree, 'extra.js'), 'extra');
    if (fault === 'remove') fs.rmSync(tree, { recursive: true });
    if (fault === 'link') {
      fs.renameSync(tree, tree + '-aside');
      symlinkSync(tree + '-aside', tree);
    }
    await refusedBeforeCheck(verificationRequest(http, prepared), 'installation-mismatch');
  }
  const prepared = await prepareImportInputs(stdio);
  const wrong = reseal(prepared.record, (r) => { r.parser = { root: '.', installationDigest: r.installations[0].entriesDigest }; });
  await refusedBeforeCheck({ ...verificationRequest(stdio, prepared), record: wrong }, 'installation-mismatch');
  assert.equal(calls().filter(([, , args]) => args === CI_ARGS).length, 12);
});

function prepareInChild(options) {
  const script = `
    import { readFileSync } from 'node:fs';
    import { prepareImportInputs } from './scripts/ci/preparation.mjs';
    const result = await prepareImportInputs(JSON.parse(readFileSync(0, 'utf8')));
    process.stdout.write(JSON.stringify(result));
  `;
  const saved = childProcess.execFileSync(process.execPath, ['--input-type=module', '-e', script],
    { input: JSON.stringify(options), cwd: REPO_ROOT, encoding: 'utf8' });
  return verificationRequest(options, JSON.parse(saved));
}

function savedCase(plugin) {
  const files = { ...sourceFiles(), ...packageFiles('', { client: 'client archive' }), 'notes.txt': 'before' };
  const external = { ...files, 'notes.txt': 'after', 'README.md': 'changed' };
  const metadataChanges = [changeFor('before', 'after', 'notes.txt'), changeFor(files['README.md'], 'changed', 'README.md')];
  const fixture = candidateCase({ files, external });
  writeFileSync(path.join(fixture.archives, CLIENT_ARCHIVE), 'client archive');
  return { request: prepareInChild(candidateOptions(fixture, { plugin, metadataChanges })), external };
}

const reverseKeys = (value) => {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reverseKeys(child)]));
};

test("a completed preparation record survives a separate check invocation, verifies the same canonical digests and parser supplier, and refuses altered saved fields before the checker starts", async (t) => {
  const { calls } = recordNpm(t);
  for (const plugin of ['http-mcp', 'stdio']) {
    const files = { ...sourceFiles(), 'examples/dist/entry.js': 'tracked example' };
    const published = prepareInChild({ ...publishedCase(files).options, plugin });
    assert.deepEqual(await verifyPreparedImportInputs(published), pathsFor(published.sourceRoot, plugin));
    mkdirSync(path.join(published.sourceRoot, '../archives'));
    await refusedBeforeCheck(published);
    await refusedBeforeCheck({ ...published, metadataChanges: [changeFor('a', 'b')] }, 'bad-preparation-request');
    const { request } = savedCase(plugin);
    const run = path.dirname(request.sourceRoot);
    const original = snapshotTree(run);
    assert.deepEqual(await verifyPreparedImportInputs(request), pathsFor(request.sourceRoot, plugin));
    assert.equal(snapshotTree(run), original);
    assert.deepEqual(await verifyPreparedImportInputs(reverseKeys({ ...request, metadataChanges: [...request.metadataChanges].reverse() })),
      pathsFor(request.sourceRoot, plugin));
    assert.ok(!existsSync(path.join(request.sourceRoot, CHECKER)));
  }
  const { request, external } = savedCase('stdio');
  const { record, sourceRoot, metadataChanges } = request;
  const before = calls();
  const refuse = (patch, cause) => refusedBeforeCheck({ ...request, ...patch }, cause);
  assert.equal(record.preparationIdentity, identity(record));
  assert.deepEqual(record.archives.map(({ name }) => name), [CLIENT, SDK]);
  await refuse({ plugin: 'other' }, 'bad-preparation-request');
  await refuse({ mode: 'other' }, 'bad-preparation-request');
  await refuse({ targetCommit: 'not-an-id' }, 'not-a-commit');
  await refuse({ metadataChanges: metadataChanges.slice(1) });
  await refuse({ metadataChanges: [{ ...metadataChanges[0], afterSha256: sha256('wrong') }, metadataChanges[1]] });
  for (const invalid of [null, { ...record, complete: false }, { ...record, additional: 1 }]) await refuse({ record: invalid });
  for (const edit of [
    (r) => { delete r.archives; }, (r) => { r.source.materializedFrom = 'git-objects'; },
    (r) => { r.parser.extra = true; }, (r) => { r.installations[0].entriesDigest = sha256('edited'); },
    (r) => { r.archives.reverse(); },
  ]) {
    const saved = structuredClone(record);
    edit(saved);
    await refuse({ record: saved });
  }
  for (const edit of [
    (r) => { r.archives.reverse(); }, (r) => { r.archives[0].archiveSha512 = '0'.repeat(128); },
    (r) => { r.runtime.node = 'v0.0.1'; }, (r) => { r.plugin = 'http-mcp'; }, (r) => { r.target.tree = '0'.repeat(40); },
    (r) => { r.generated.entries[0][1] = 'file'; }, (r) => { r.generated.entries[0][2] = '1'; },
    (r) => { r.generated.entries[0][0] = '/absolute'; }, (r) => { r.generated.entries[0][0] = '../relative'; },
  ]) await refuse({ record: reseal(record, edit) });
  for (const edit of [
    (r) => { r.installations.reverse(); }, (r) => { r.installations[0].entriesDigest = sha256('edited'); },
  ]) await refuse({ record: reseal(record, edit) }, 'installation-mismatch');

  const installed = path.join(sourceRoot, 'node_modules/added.js');
  const sourceEdit = path.join(sourceRoot, 'extra.js');
  writeFileSync(installed, 'added');
  writeFileSync(sourceEdit, 'changed');
  await refuse({ record: { ...record, complete: false } });
  await refuse({}, 'installation-mismatch');
  fs.unlinkSync(installed);
  await refuse({});
  fs.unlinkSync(sourceEdit);

  const moved = sourceRoot + '-moved';
  fs.renameSync(sourceRoot, moved);
  await refuse({ sourceRoot: moved });
  fs.renameSync(moved, sourceRoot);
  const server = path.join(sourceRoot, CHANGED_FILE);
  writeFileSync(server, CHANGED_SERVER);
  await refuse({});
  await refuse({ record: reseal(record, (r) => { r.source.filesDigest = digestOf(rowsOf(changedServer(external))); }) });
  writeFileSync(server, ORIGINAL_SERVER);

  const dist = path.join(sourceRoot, 'stdio-mcp/dist');
  const output = path.join(dist, 'server.js');
  const original = readFileSync(output);
  writeFileSync(output, 'changed');
  await refuse({});
  fs.unlinkSync(output);
  await refuse({});
  writeFileSync(output, original);
  writeFileSync(path.join(dist, 'extra'), 'added');
  await refuse({});
  fs.unlinkSync(path.join(dist, 'extra'));

  const archives = path.join(sourceRoot, '../archives');
  const archive = path.join(archives, ARCHIVE_NAME);
  const aside = path.join(sourceRoot, '../original');
  fs.renameSync(archive, aside);
  await refuse({});
  symlinkSync(aside, archive);
  await refuse({});
  fs.unlinkSync(archive);
  writeFileSync(archive, 'changed');
  await refuse({});
  fs.renameSync(aside, archive);
  writeFileSync(path.join(archives, 'unused'), 'extra');
  await refuse({});
  fs.unlinkSync(path.join(archives, 'unused'));

  for (const file of ['stdio-mcp/package.json', 'stdio-mcp/package-lock.json']) {
    const contents = JSON.parse(external[file]);
    if (contents.dependencies) contents.dependencies[SDK] = 'file:other.tgz';
    else contents.packages['node_modules/inner/node_modules/' + SDK] = {
      ...contents.packages['node_modules/' + SDK], integrity: sha512Integrity('different'),
    };
    const edited = JSON.stringify(contents);
    writeFileSync(path.join(sourceRoot, file), edited);
    const changes = [...record.source.metadataChanges, changeFor(external[file], edited, file)];
    const saved = reseal(record, (r) => {
      r.source.filesDigest = digestOf(rowsOf({ ...external, [file]: edited }));
      r.source.metadataChanges = changes;
      r.candidatePreparation.metadataChanges = changes;
    });
    await refuse({ metadataChanges: changes, record: saved });
    writeFileSync(path.join(sourceRoot, file), external[file]);
  }
  const controller = new AbortController();
  onWalk(t, (dir) => { if (dir === dist) controller.abort(); });
  await refuse({ signal: controller.signal }, 'interrupted');
  assert.deepEqual(calls(), before);
});

test("install and build each preserve timeout, output-limit, spawn-failure, nonzero-exit and active-interruption causes without a complete record", async (t) => {
  const { options } = publishedCase();
  const gitBinary = executable('git');
  for (const stage of ['ci', 'run']) {
    const build = stage === 'run';
    const outcomes = [
      ['timeout', 'subprocess-timeout'], ['overflow', 'subprocess-output-limit'], ['hide', 'subprocess-spawn-failed'],
      ['nonzero', build ? 'build-nonzero' : 'install-nonzero'], ['abort', 'interrupted'],
    ];
    for (const [fault, cause] of outcomes) {
      await t.test(`published ${build ? 'build' : 'install'} reports ${cause}`, async (t) => {
        const run = nextRun(options);
        const { scenario } = recordNpm(t);
        const controller = new AbortController();
        const paused = fault === 'timeout' || fault === 'abort';
        scenario((paused ? 'pause' : fault) + ' ' + stage);
        if (fault === 'hide') {
          const directory = process.env.PATH.split(path.delimiter)[0];
          symlinkSync(gitBinary, path.join(directory, 'git'));
          process.env.PATH = directory;
          if (!build) fs.unlinkSync(path.join(directory, 'npm'));
        }
        let attempts = 0;
        let pid;
        const stops = [];
        const kill = process.kill;
        if (fault === 'timeout') t.mock.method(process, 'kill', (target, signal) => {
          if (signal === 'SIGTERM') stops.push(target);
          return kill(target, signal);
        });
        watchCalls(t, (child, args) => {
          if (args[0] !== stage) return;
          attempts++;
          if (!paused) return;
          if (fault === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] });
          child.stdout.once('data', (bytes) => {
            pid = Number(bytes);
            assert.equal(pid, child.pid);
            if (fault === 'abort') return controller.abort();
            t.mock.timers.tick(299_999);
            assert.deepEqual(stops, []);
            assert.ok(process.kill(pid, 0));
            t.mock.timers.tick(1);
            assert.deepEqual(stops, [-pid]);
            t.mock.timers.tick(KILL_GRACE_MS);
          });
        });
        let starts = 0;
        await refuses(prepareImportInputs({ ...run, signal: controller.signal }).then(({ sourceRoot }) => {
          starts++;
          runChecker(pathsFor(sourceRoot, run.plugin));
        }), cause);
        assert.equal(attempts, 1);
        assert.equal(starts, 0);
        if (paused) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      });
    }
  }
});
