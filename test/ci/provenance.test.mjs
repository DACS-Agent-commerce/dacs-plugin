import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs, { cpSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { checkRepository, inspectSnapshot, regenerate, totalsLine, trackedEntries, worktreeEntries } from '../../scripts/ci/provenance.mjs';
import { makeTempRoot } from '../lib/gate-fixtures.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
}

function manifest(rows, newline = true) {
  return ['# Provenance', '', totalsLine(rows), '', '| Path | Blob | Disposition |', '| --- | --- | --- |', ...rows.map(row => `| \`${row.path}\` | \`${row.blob}\` | ${row.disposition} |`)].join('\n') + (newline ? '\n' : '');
}

function rowsFor(repo) {
  return [...worktreeEntries(repo, trackedEntries(repo))].filter(([path]) => path !== 'PROVENANCE.md').map(([path, entry]) => ({ path, blob: entry.blob, disposition: 'added: fixture written for this test', category: 'added' }));
}

function fixture() {
  const repo = makeTempRoot('dacs-provenance-');
  git(repo, ['init', '--quiet']);
  writeFileSync(join(repo, 'a.txt'), 'original\n');
  git(repo, ['add', '--', 'a.txt']);
  const rows = rowsFor(repo);
  writeFileSync(join(repo, 'PROVENANCE.md'), manifest(rows));
  git(repo, ['add', '--', 'PROVENANCE.md']);
  return { repo, rows };
}

function errors(repo, snapshot) {
  return checkRepository(repo).find(result => result.name === snapshot).errors;
}

test('provenance rows, blobs, totals and final newline match both tracked snapshots', () => {
  const snapshots = checkRepository(root);
  assert.deepEqual(snapshots.map(snapshot => ({ snapshot: snapshot.name, errors: snapshot.errors.length, examples: snapshot.errors.slice(0, 3).map(error => error.message) })), [
    { snapshot: 'index', errors: 0, examples: [] },
    { snapshot: 'worktree', errors: 0, examples: [] },
  ]);
  assert.ok(snapshots.every(snapshot => snapshot.rows.length > 0), 'the check must select tracked files');
});

test('accepts a complete staged and on-disk manifest', () => {
  const { repo } = fixture();
  assert.deepEqual(errors(repo, 'index'), []);
  assert.deepEqual(errors(repo, 'worktree'), []);
});

test('fails when a tracked file has no row', () => {
  const { repo } = fixture();
  writeFileSync(join(repo, 'b.txt'), 'new\n');
  git(repo, ['add', '--', 'b.txt']);
  for (const snapshot of ['index', 'worktree']) assert.ok(errors(repo, snapshot).some(error => error.code === 'missing' && error.path === 'b.txt'));
});

test('fails when a row has a stale hash', () => {
  const { repo } = fixture();
  writeFileSync(join(repo, 'a.txt'), 'changed\n');
  git(repo, ['add', '--', 'a.txt']);
  for (const snapshot of ['index', 'worktree']) assert.ok(errors(repo, snapshot).some(error => error.code === 'stale' && error.path === 'a.txt'));
});

test('fails when the final newline is missing', () => {
  const { repo, rows } = fixture();
  writeFileSync(join(repo, 'PROVENANCE.md'), manifest(rows, false));
  git(repo, ['add', '--', 'PROVENANCE.md']);
  for (const snapshot of ['index', 'worktree']) assert.ok(errors(repo, snapshot).some(error => error.code === 'newline'));
});

test('a correct working tree cannot conceal an inconsistent staged commit', () => {
  const { repo } = fixture();
  writeFileSync(join(repo, 'a.txt'), 'staged new bytes\n');
  git(repo, ['add', '--', 'a.txt']);
  writeFileSync(join(repo, 'PROVENANCE.md'), manifest(rowsFor(repo)));
  assert.deepEqual(errors(repo, 'worktree'), []);
  assert.ok(errors(repo, 'index').some(error => error.code === 'stale'));
});

test('a correct index cannot conceal stale on-disk rows', () => {
  const { repo } = fixture();
  writeFileSync(join(repo, 'a.txt'), 'unstaged new bytes\n');
  assert.deepEqual(errors(repo, 'index'), []);
  assert.ok(errors(repo, 'worktree').some(error => error.code === 'stale'));
});

test('fails on duplicate rows even when their total was updated', () => {
  const { repo, rows } = fixture();
  const text = manifest([...rows, ...rows]);
  assert.ok(inspectSnapshot(text, trackedEntries(repo)).errors.some(error => error.code === 'duplicate'));
});

test('fails on rows for deleted files', () => {
  const { repo } = fixture();
  git(repo, ['rm', '--cached', '--force', '--quiet', '--', 'a.txt']);
  assert.ok(errors(repo, 'index').some(error => error.code === 'deleted'));
});

test('fails on incorrect category totals', () => {
  const { repo, rows } = fixture();
  const text = manifest(rows).replace('added 1', 'added 2');
  assert.ok(inspectSnapshot(text, trackedEntries(repo)).errors.some(error => error.code === 'totals'));
});

test('fails on malformed rows instead of silently ignoring them', () => {
  const { repo, rows } = fixture();
  const text = manifest(rows).replace(rows[0].blob, 'not-a-blob');
  assert.ok(inspectSnapshot(text, trackedEntries(repo)).errors.some(error => error.code === 'row'));
  assert.ok(inspectSnapshot(text, trackedEntries(repo)).errors.some(error => error.code === 'missing'));
});

test('fails when a verbatim row also records a change', () => {
  const { repo, rows } = fixture();
  for (const [disposition, refused] of [['verbatim', false], ['verbatim; changed here: a later edit', true], ['changed here after a verbatim import: a later edit', false]]) {
    const { errors } = inspectSnapshot(manifest([{ ...rows[0], disposition, category: disposition.startsWith('verbatim') ? 'verbatim' : 'changed here' }]), trackedEntries(repo));
    assert.equal(errors.some(error => error.code === 'category' && error.path === 'a.txt'), refused, disposition);
  }
});

test('fails when a disposition names a category without the text its delimiter announces', () => {
  const { repo, rows } = fixture();
  for (const [disposition, refused] of [['added', false], ['added: ', true], ['added:', true], ['added;', true], ['added: ;', true], ['added: a note', false], ['edited; a note', false]]) {
    const { errors } = inspectSnapshot(manifest([{ ...rows[0], disposition, category: disposition.startsWith('edited') ? 'edited' : 'added' }]), trackedEntries(repo));
    assert.equal(errors.some(error => error.code === 'category' && error.path === 'a.txt'), refused, disposition);
  }
});

test('fails unless the separator is the one line below the header and no blank line splits the table', () => {
  const { repo, rows } = fixture();
  const text = manifest(rows);
  const separator = '| --- | --- | --- |\n';
  const codes = changed => [...new Set(inspectSnapshot(changed, trackedEntries(repo)).errors.map(error => error.code))];
  assert.deepEqual(codes(text), []);
  assert.deepEqual(codes(text.replace(separator, '')), ['table']);
  assert.deepEqual(codes(text.replace(separator, separator + separator)), ['row']);
  assert.deepEqual(codes(text.replace(separator, `${separator}\n`)), ['row']);
  assert.deepEqual(codes(text + separator), ['row']);
});

test('excludes the manifest itself to avoid a self-referential hash', () => {
  const { repo, rows } = fixture();
  const entry = trackedEntries(repo).get('PROVENANCE.md');
  const text = manifest([...rows, { path: 'PROVENANCE.md', blob: entry.blob, disposition: 'added: invalid self row', category: 'added' }]);
  assert.ok(inspectSnapshot(text, trackedEntries(repo)).errors.some(error => error.code === 'self'));
});

test('uses Git symlink blobs and preserves paths containing spaces', () => {
  const { repo } = fixture();
  writeFileSync(join(repo, 'space name.txt'), 'space\n');
  symlinkSync('a.txt', join(repo, 'link'));
  git(repo, ['add', '--', 'space name.txt', 'link']);
  writeFileSync(join(repo, 'PROVENANCE.md'), manifest(rowsFor(repo)));
  git(repo, ['add', '--', 'PROVENANCE.md']);
  assert.deepEqual(errors(repo, 'index'), []);
  assert.deepEqual(errors(repo, 'worktree'), []);
});

test('checking and regeneration refuse a linked manifest even with a regular index entry', () => {
  const { repo } = fixture();
  const file = join(repo, 'PROVENANCE.md');
  const copy = join(makeTempRoot('provenance-copy-'), 'copy.md');
  const original = readFileSync(file, 'utf8');
  renameSync(file, copy);
  symlinkSync(copy, file);
  writeFileSync(join(repo, 'b.txt'), 'new\n');
  git(repo, ['add', '--', 'b.txt']);
  assert.throws(() => regenerate(repo), /tracked regular file/);
  assert.throws(() => checkRepository(repo), /tracked regular file/);
  assert.equal(readFileSync(copy, 'utf8'), original);
  git(repo, ['add', '--', 'PROVENANCE.md']);
  assert.throws(() => regenerate(repo), /tracked regular file/);
});

test('regeneration refuses a manifest replaced by a link just before writing', (t) => {
  const { repo } = fixture();
  const file = join(repo, 'PROVENANCE.md');
  const copy = join(repo, 'copy.md');
  const original = readFileSync(file, 'utf8');
  writeFileSync(join(repo, 'b.txt'), 'new\n');
  git(repo, ['add', '--', 'b.txt']);
  const write = fs.writeFileSync;
  const hook = t.mock.method(fs, 'writeFileSync', (path, ...args) => {
    if (path === file) {
      renameSync(file, copy);
      symlinkSync(copy, file);
    }
    return write(path, ...args);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => regenerate(repo), { code: 'ELOOP' });
  } finally {
    hook.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(copy, 'utf8'), original);
});

test('refuses unmerged index entries', () => {
  const { repo, rows } = fixture();
  execFileSync('git', ['-C', repo, 'update-index', '--index-info'], { input: `0 ${'0'.repeat(40)}\ta.txt\n100644 ${rows[0].blob} 1\ta.txt\n100644 ${rows[0].blob} 2\ta.txt\n100644 ${rows[0].blob} 3\ta.txt\n` });
  assert.throws(() => trackedEntries(repo), /unmerged/);
});

test('regeneration lists new files as unproven and is byte-for-byte deterministic', () => {
  const { repo } = fixture();
  writeFileSync(join(repo, 'b.txt'), 'new without origin evidence\n');
  git(repo, ['add', '--', 'b.txt']);
  const result = regenerate(repo);
  assert.deepEqual(result.unknown, ['b.txt']);
  const first = readFileSync(join(repo, 'PROVENANCE.md'), 'utf8');
  assert.match(first, /unknown: origin not established from git history/);
  assert.match(first, /unknown 1/);
  assert.ok(first.endsWith('\n'));
  regenerate(repo);
  assert.equal(readFileSync(join(repo, 'PROVENANCE.md'), 'utf8'), first);
  git(repo, ['add', '--', 'PROVENANCE.md']);
  assert.deepEqual(errors(repo, 'index'), []);
  assert.deepEqual(errors(repo, 'worktree'), []);
});

test('regeneration refuses to invent a description for an uncommitted content change', () => {
  const { repo } = fixture();
  writeFileSync(join(repo, 'a.txt'), 'uncommitted change\n');
  const before = readFileSync(join(repo, 'PROVENANCE.md'), 'utf8');
  assert.throws(() => regenerate(repo), /describe the uncommitted change/);
  assert.equal(readFileSync(join(repo, 'PROVENANCE.md'), 'utf8'), before);
});

test('regeneration names a recorded change without a subject as such', () => {
  const { repo } = fixture();
  const identity = ['-c', 'user.name=Provenance Fixture', '-c', 'user.email=provenance-fixture@example.invalid'];
  git(repo, [...identity, 'commit', '--quiet', '-m', 'Initial fixture']);
  writeFileSync(join(repo, 'a.txt'), 'recorded change\n');
  git(repo, ['add', '--', 'a.txt']);
  git(repo, [...identity, 'commit', '--quiet', '--allow-empty-message', '-m', '']);
  const commit = git(repo, ['rev-parse', 'HEAD']).trim();
  assert.throws(() => regenerate(repo), error => error.message.startsWith(`commit ${commit} changed a.txt without a subject`) && /^the commit that changed the file of PROVENANCE\.md line 7 has no subject: /.test(error.record));
});

test('regeneration retains the original origin and names the recorded changed commit', () => {
  const { repo } = fixture();
  const identity = ['-c', 'user.name=Provenance Fixture', '-c', 'user.email=provenance-fixture@example.invalid'];
  git(repo, [...identity, 'commit', '--quiet', '-m', 'Initial fixture']);
  writeFileSync(join(repo, 'a.txt'), 'recorded change\n');
  git(repo, ['add', '--', 'a.txt']);
  git(repo, [...identity, 'commit', '--quiet', '-m', `Change the fixture message (${'#'}12), see other${'#'}34`]);
  const changedCommit = git(repo, ['rev-parse', 'HEAD']).trim();
  regenerate(repo);
  const text = readFileSync(join(repo, 'PROVENANCE.md'), 'utf8');
  assert.match(text, /added: fixture written for this test; then changed here:/);
  assert.ok(text.includes(`recorded change ${changedCommit}: Change the fixture message (No. 12), see other No. 34`));
  git(repo, ['add', '--', 'PROVENANCE.md']);
  assert.deepEqual(errors(repo, 'index'), []);
});

test('CLI resolves its own repository when launched from a separate directory', () => {
  const { repo } = fixture();
  cpSync(join(root, 'scripts'), join(repo, 'scripts'), { recursive: true });
  const script = join(repo, 'scripts', 'ci', 'provenance.mjs');
  git(repo, ['add', '--', 'scripts/ci/provenance.mjs']);
  regenerate(repo);
  git(repo, ['add', '--', 'PROVENANCE.md']);
  const elsewhere = makeTempRoot('dacs-provenance-cwd-');
  const child = spawnSync(process.execPath, [script], { cwd: elsewhere, encoding: 'utf8' });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  assert.match(child.stdout, /index: tracked=3, rows=2, errors=0/);
  assert.match(child.stdout, /worktree: tracked=3, rows=2, errors=0/);
});

test('an import from a script on stdin runs no check and still gives the exports', () => {
  const script = pathToFileURL(join(root, 'scripts', 'ci', 'provenance.mjs')).href;
  const input = `import { totalsLine } from ${JSON.stringify(script)};\nprocess.stdout.write(totalsLine([]));\n`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-'], { cwd: makeTempRoot('dacs-provenance-stdin-'), encoding: 'utf8', input });
  assert.deepEqual([child.status, child.stdout, child.stderr], [0, totalsLine([]), '']);
});

test('CLI runs when it is started through a symlink', () => {
  const link = join(makeTempRoot('dacs-provenance-link-'), 'provenance.mjs');
  symlinkSync(join(root, 'scripts', 'ci', 'provenance.mjs'), link);
  const child = spawnSync(process.execPath, [link, '--unknown'], { encoding: 'utf8' });
  assert.deepEqual([child.status, child.stdout, child.stderr], [1, '', 'usage: node scripts/ci/provenance.mjs [--write]\n']);
});
