import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT, makeTempDir, walkFiles } from './gate-fixtures.mjs';

const CHILD = path.join(REPO_ROOT, 'test', 'fixtures', 'temp-folders', 'child.mjs');
const FIXTURES = path.join(REPO_ROOT, 'test', 'lib', 'gate-fixtures.mjs');
/** A folder of another process in the same temp folder, with a prefix that the fixtures use too. */
const OTHER = 'gate-root-other';
const MADE = ['child-link-', 'child-root-', 'gate-root-', 'gate-stub-gitleaks-'];

/** Runs the child with its own temp folder until it has ended `ending`; returns its result, what it made there and what is left. */
function runChild(ending) {
  const [temp, outside] = ['tmp', 'outside'].map((name) => path.join(makeTempDir('child-run'), name));
  mkdirSync(path.join(temp, OTHER), { recursive: true });
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'kept.txt'), 'kept');
  chmodSync(outside, 0o500);
  const env = { ...process.env, TMPDIR: temp };
  delete env.NODE_TEST_CONTEXT;
  const { status, signal, stdout, stderr } = spawnSync(process.execPath, [CHILD, ending, outside], { encoding: 'utf8', env, timeout: 60_000 });
  const [line] = stdout.split('\n', 1);
  assert.ok(line.startsWith('['), stderr);
  const made = JSON.parse(line).filter((name) => name !== OTHER);
  assert.deepEqual(made.map((name) => name.slice(0, -6)), MADE);
  assert.equal(statSync(outside).mode & 0o777, 0o500, 'the folder behind the links keeps its mode');
  assert.equal(readFileSync(path.join(outside, 'kept.txt'), 'utf8'), 'kept', 'the folder behind the links keeps its file');
  return { status, signal, stdout, stderr, made, left: readdirSync(temp).sort() };
}

for (const [ending, status, output] of [
  ['pass', 0, /^/],
  ['exit code 3', 3, /^/],
  ['failed test', 1, /the wanted failure/],
  ['uncaught error', 1, /the wanted error/],
]) {
  test(`a process that ends with "${ending}" removes the folders it made, and only those, and exits ${status}`, () => {
    const child = runChild(ending);
    assert.deepEqual([child.status, child.signal], [status, null], child.stderr);
    assert.match(child.stdout + child.stderr, output);
    assert.deepEqual(child.left, [OTHER]);
    assert.doesNotMatch(child.stderr, /temporary folder not removed/);
  });
}

test('a folder that cannot be removed is named on stderr, and the exit code stays the same', () => {
  const child = runChild('folders that cannot be removed');
  assert.deepEqual([child.status, child.signal], [3, null], child.stderr);
  // The link is not a folder, so it is gone; each of the others is named.
  const kept = child.made.filter((name) => !name.startsWith('child-link-'));
  assert.deepEqual(child.left, [...kept, OTHER].sort());
  const named = [...child.stderr.matchAll(/^temporary folder not removed \(EBUSY\): (.+)$/gm)].map(([, folder]) => path.basename(folder));
  assert.deepEqual(named.sort(), kept);
});

test('the tests make their folders in the temp folder with makeTempRoot only', () => {
  const makers = walkFiles('test').filter((file) => readFileSync(file, 'utf8').split('\n').some((line) => /mkdtemp.*tmpdir\(\)/.test(line)));
  assert.deepEqual(makers, [FIXTURES]);
});
