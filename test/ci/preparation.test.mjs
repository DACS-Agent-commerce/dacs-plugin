import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { mock, test } from 'node:test';
import { bindImportSource } from '../../scripts/ci/preparation.mjs';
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

test('aborting while the cache seed runs stops the seed process group', async (t) => {
  const ready = path.join(makeTempDir('seed-ready'), 'pid');
  fakeNpm(t, { script: `echo $$ > '${ready}'\nsleep 30 &\nwait\n` });
  const controller = new AbortController();
  const pending = bindImportSource(candidateOptions(candidateCase(), { signal: controller.signal }));
  const outcome = pending.then(() => null, (error) => error);
  while (!existsSync(ready) || readFileSync(ready, 'utf8').trim() === '') await new Promise((resolve) => { setTimeout(resolve, 10); });
  const pid = Number(readFileSync(ready, 'utf8'));
  controller.abort();
  assert.equal((await outcome).cause, 'interrupted');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
