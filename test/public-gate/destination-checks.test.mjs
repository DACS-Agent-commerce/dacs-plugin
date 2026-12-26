import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { refuseExisting } from '../../scripts/public-gate/redact.mjs';
import { writeStubGitleaks } from '../lib/stub-gitleaks.mjs';
import { completeArgs, createRepo, gateArgs, makeTempDir, ROOT_COMMIT, runGate, writeList } from '../lib/gate-fixtures.mjs';

const causeIs = (cause) => (error) => error.cause === cause;
/** A repository that does not exist: a run that got as far as git would stop with git-refused. */
const absentRepo = () => ({ dir: path.join(makeTempDir('no-repo'), 'absent'), commit: ROOT_COMMIT });
/** A private list that does not exist: a run that got as far as reading it would stop with private-list-unreadable. */
const absentList = () => path.join(makeTempDir('no-list'), 'absent.txt');

function assertRefused(result, cause) {
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, new RegExp(`^${cause}: `, 'm'));
  assert.equal(result.stdout, '');
}

test('refuseExisting accepts a free file in a real folder and refuses an existing file, a missing folder, a file folder and a symlinked folder', () => {
  const dir = makeTempDir('refuse');
  assert.equal(refuseExisting(path.join(dir, 'free.json'), 'output'), undefined);
  const existing = path.join(dir, 'existing.json');
  writeFileSync(existing, 'kept\n');
  assert.throws(() => refuseExisting(existing, 'output'), causeIs('output-exists'));
  assert.throws(() => refuseExisting(path.join(dir, 'missing', 'ev.json'), 'evidence'), causeIs('evidence-unwritable'));
  assert.throws(() => refuseExisting(path.join(existing, 'ev.json'), 'evidence'), causeIs('evidence-unwritable'));
  const real = path.join(dir, 'real');
  mkdirSync(real);
  const linked = path.join(dir, 'linked');
  symlinkSync(real, linked);
  assert.throws(() => refuseExisting(path.join(linked, 'report.json'), 'output'), causeIs('output-unwritable'));
  assert.equal(readFileSync(existing, 'utf8'), 'kept\n');
});

test('a missing --out folder is refused before the scan and nothing is written', () => {
  const dir = makeTempDir('missing-out');
  const result = runGate(gateArgs(absentRepo(), 'generic', ['--out', path.join(dir, 'missing', 'report.json')]));
  assertRefused(result, 'output-unwritable');
  assert.deepEqual(readdirSync(dir), []);
});

test('a missing --private-evidence folder is refused before the scan and nothing is written', () => {
  const dir = makeTempDir('missing-evidence');
  const out = path.join(dir, 'report.json');
  const result = runGate(completeArgs(absentRepo(), absentList(), ['--out', out, '--private-evidence', path.join(dir, 'missing', 'ev.json')]));
  assertRefused(result, 'evidence-unwritable');
  assert.ok(!existsSync(out), 'a refused run left a report file');
  assert.deepEqual(readdirSync(dir), []);
});

test('on a scannable repository, a missing evidence folder leaves no report behind, in a file or on stdout', () => {
  const repo = createRepo([{ path: 'a.txt', content: 'hello\n' }]);
  const list = writeList([['quartz', 'lantern'].join('-')]);
  const dir = makeTempDir('missing-evidence-real');
  const out = path.join(dir, 'report.json');
  const evidence = path.join(dir, 'missing', 'ev.json');
  assertRefused(runGate(completeArgs(repo, list, ['--out', out, '--private-evidence', evidence])), 'evidence-unwritable');
  assert.ok(!existsSync(out), 'a refused run left a report file');
  assertRefused(runGate(completeArgs(repo, list, ['--private-evidence', evidence])), 'evidence-unwritable');
  assert.deepEqual(readdirSync(dir), []);
});

test('an existing --out file is refused up front, before the scan, and is kept', () => {
  const dir = makeTempDir('existing-out');
  const out = path.join(dir, 'report.json');
  writeFileSync(out, 'kept\n');
  assertRefused(runGate(gateArgs(absentRepo(), 'generic', ['--out', out])), 'output-exists');
  assert.equal(readFileSync(out, 'utf8'), 'kept\n');
  assert.deepEqual(readdirSync(dir), ['report.json']);
});

test('an existing --private-evidence file is refused up front, before the scan, and is kept', () => {
  const dir = makeTempDir('existing-evidence');
  const evidence = path.join(dir, 'ev.json');
  writeFileSync(evidence, 'kept\n');
  const out = path.join(dir, 'report.json');
  assertRefused(runGate(completeArgs(absentRepo(), absentList(), ['--out', out, '--private-evidence', evidence])), 'evidence-exists');
  assert.ok(!existsSync(out), 'a refused run left a report file');
  assertRefused(runGate(completeArgs(absentRepo(), absentList(), ['--private-evidence', evidence])), 'evidence-exists');
  assert.equal(readFileSync(evidence, 'utf8'), 'kept\n');
});

test('a symlinked --out folder is refused before the scan and nothing is written through it', () => {
  const dir = makeTempDir('linked-out');
  const real = path.join(dir, 'real');
  mkdirSync(real);
  const linked = path.join(dir, 'linked');
  symlinkSync(real, linked);
  assertRefused(runGate(gateArgs(absentRepo(), 'generic', ['--out', path.join(linked, 'report.json')])), 'output-unwritable');
  assert.deepEqual(readdirSync(real), []);
});

for (const flag of ['--out', '--private-evidence']) {
  test(`refuses a symlink parent before scanning even with repeated separators for ${flag}`, () => {
    const dir = makeTempDir('repeated');
    const real = path.join(dir, 'real');
    const linked = path.join(dir, 'linked');
    mkdirSync(real);
    symlinkSync(real, linked);
    for (const separators of ['//', '////']) {
      const file = `${linked}${separators}report.json`;
      const output = flag === '--out';
      const args = output ? gateArgs(absentRepo(), 'generic', [flag, file])
        : completeArgs(absentRepo(), absentList(), ['--out', path.join(dir, 'out.json'), flag, file]);
      assertRefused(runGate(args), output ? 'output-unwritable' : 'evidence-unwritable');
    }
    assert.deepEqual(readdirSync(real), []);
    assert.ok(!existsSync(path.join(dir, 'out.json')));
  });
}

test('publish rechecks evidence created during the scan before delivering the report', () => {
  const repo = createRepo([{ path: 'a.txt', content: 'hello\n' }]);
  const scanner = writeStubGitleaks();
  // The gate runs a private copy of the extensionless CommonJS stub under TMPDIR.
  // Give that copy its own package scope even when the test runs inside an ESM checkout.
  const dir = makeTempDir('late-evidence');
  writeFileSync(path.join(dir, 'package.json'), '{"type":"commonjs"}\n', { flag: 'wx' });
  // Its version probe creates the log after option parsing, before publication.
  const evidence = path.join(path.dirname(scanner.binary), 'calls.log');
  const out = path.join(dir, 'report.json');
  assert.ok(!existsSync(evidence));
  const result = runGate(completeArgs(repo, writeList([['quartz', 'lantern'].join('-')]), [
    '--gitleaks', scanner.binary, '--gitleaks-sha256', scanner.sha256, '--out', out, '--private-evidence', evidence,
  ]), { env: { TMPDIR: dir } });
  assertRefused(result, 'evidence-exists');
  assert.ok(scanner.calls().some(({ args }) => args[0] === 'dir'));
  assert.ok(!existsSync(out));
});

for (const suffix of ['missing/../destination.json', 'destination.json/']) {
  test(`refuses an unresolved destination before scanning for either output: ${suffix}`, () => {
    const dir = makeTempDir('unresolved');
    const file = `${dir}/${suffix}`;
    const out = path.join(dir, 'report.json');
    assert.throws(() => refuseExisting(file, 'output'), causeIs('output-unwritable'));
    assert.throws(() => refuseExisting(file, 'evidence'), causeIs('evidence-unwritable'));
    assertRefused(runGate(gateArgs(absentRepo(), 'generic', ['--out', file])), 'output-unwritable');
    assertRefused(runGate(completeArgs(absentRepo(), absentList(), ['--out', out, '--private-evidence', file])), 'evidence-unwritable');
    assertRefused(runGate(completeArgs(absentRepo(), absentList(), ['--private-evidence', file])), 'evidence-unwritable');
    assert.deepEqual(readdirSync(dir), []);
  });
}
