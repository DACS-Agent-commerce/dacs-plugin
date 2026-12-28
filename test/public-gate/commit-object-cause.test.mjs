import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { GateInputError, readCommitObjects } from '../../scripts/public-gate/objects.mjs';
import { createAnnotatedTag, createRepo, gateArgs, git, hermeticGitEnvironment, makeTempDir, runGate } from '../lib/gate-fixtures.mjs';

const LIMITS = {
  gitDeadlineMs: 60_000,
  maxListingBytes: 1 << 20,
  maxTreeObjects: 1000,
  maxBlobBytes: 1 << 20,
  maxTotalBlobBytes: 1 << 22,
};
const OLD_WORDING = 'names a commit, not a commit';

/** A repository with one real commit plus a commit object git stores but cannot parse. */
function repoWithMalformedCommit() {
  const repo = createRepo([{ path: 'a.txt', content: 'clean\n' }]);
  const malformed = git(repo.dir, ['hash-object', '-t', 'commit', '--literally', '-w', '--stdin'], { input: Buffer.from('not a commit\n') });
  assert.equal(git(repo.dir, ['cat-file', '-t', malformed]), 'commit', 'git stores the object as a commit');
  return { ...repo, malformed };
}

const rejectsWith = (promise, cause, check = () => true) => assert.rejects(promise, (error) => {
  assert.ok(error instanceof GateInputError, `a GateInputError, not ${error}`);
  assert.equal(error.cause, cause, error.message);
  return check(error);
});

test('an unparseable commit object is git-refused, not "names a commit, not a commit"', async () => {
  const { dir, malformed } = repoWithMalformedCommit();
  await rejectsWith(readCommitObjects({ repo: dir, commit: malformed, limits: LIMITS }), 'git-refused', (error) => !error.message.includes(OLD_WORDING));
});

test('the gate stops with exit 2 and no report for an unparseable commit object, without the misleading wording', () => {
  const { dir, malformed } = repoWithMalformedCommit();
  const result = runGate(gateArgs({ dir, commit: malformed }, 'generic'));
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout.trim(), '', 'no report is written');
  assert.ok(!result.stderr.includes(OLD_WORDING), result.stderr);
});

test('a blob, a tree and a tag that does not peel to a commit still report not-a-commit, named by type', async () => {
  const repo = createRepo([{ path: 'a.txt', content: 'clean\n' }]);
  const blob = git(repo.dir, ['hash-object', '-w', '--stdin'], { input: Buffer.from('a blob\n') });
  const tagOnBlob = createAnnotatedTag(repo.dir, 'on-blob', blob);
  for (const [type, oid] of [['blob', blob], ['tree', repo.tree], ['tag', tagOnBlob]]) {
    assert.equal(git(repo.dir, ['cat-file', '-t', oid]), type);
    await rejectsWith(readCommitObjects({ repo: repo.dir, commit: oid, limits: LIMITS }), 'not-a-commit', (error) => error.message.includes(`names a ${type}, not a commit`));
  }
});

test('a tag on a commit is still refused as not itself a commit, and an absent id is still unknown-commit', async () => {
  const repo = createRepo([{ path: 'a.txt', content: 'clean\n' }]);
  const tagOnCommit = createAnnotatedTag(repo.dir, 'on-commit', repo.commit);
  await rejectsWith(readCommitObjects({ repo: repo.dir, commit: tagOnCommit, limits: LIMITS }), 'not-a-commit');
  const absent = repo.commit.length === 64 ? 'e'.repeat(64) : 'e'.repeat(40);
  await rejectsWith(readCommitObjects({ repo: repo.dir, commit: absent, limits: LIMITS }), 'unknown-commit');
});

/** A partial clone that lacks the commit's blob. Its remote answers through a script that first writes `marker`, so a fetch shows. */
function partialClone() {
  const source = createRepo([{ path: 'a.txt', content: 'only the remote has this\n' }]);
  git(source.dir, ['update-ref', 'refs/heads/main', source.commit]);
  git(source.dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  for (const name of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) git(source.dir, ['config', name, 'true']);
  const work = makeTempDir('partial'), dir = path.join(work, 'clone'), marker = path.join(work, 'fetched'), serve = path.join(work, 'serve.sh');
  git(work, ['clone', '-q', '--no-checkout', '--filter=blob:none', `file://${source.dir}`, dir]);
  writeFileSync(serve, `#!/bin/sh\n: > '${marker}'\nexec git-upload-pack "$@"\n`);
  chmodSync(serve, 0o755);
  // Git starts a fetch from a file remote on its own only when the user's own configuration allows it.
  writeFileSync(path.join(work, '.gitconfig'), `[protocol "file"]\n\tallow = always\n[remote "origin"]\n\tuploadpack = ${serve}\n`);
  const blob = git(source.dir, ['rev-parse', `${source.commit}:a.txt`]);
  const readBlob = (env) => spawnSync('git', ['-C', dir, 'cat-file', '-p', blob], { env: { ...hermeticGitEnvironment(), GIT_CONFIG_GLOBAL: path.join(work, '.gitconfig'), GIT_TERMINAL_PROMPT: '0', ...env }, encoding: 'utf8' });
  return { dir, commit: source.commit, home: work, marker, readBlob };
}

test('the gate refuses a partial clone that lacks an object, without a fetch from its remote', (t) => {
  const probe = partialClone();
  probe.readBlob({ GIT_NO_LAZY_FETCH: '1' });
  if (existsSync(probe.marker)) return t.skip('this git ignores GIT_NO_LAZY_FETCH (git 2.45 or a backport is needed)');

  const clone = partialClone();
  const { status, stdout, stderr } = runGate(gateArgs(clone, 'generic'), { env: { HOME: clone.home } });
  assert.equal(existsSync(clone.marker), false, 'nothing was fetched');
  assert.deepEqual([status, stdout], [2, ''], stderr);
  assert.match(stderr, /^(?:git-refused|malformed-listing):/);

  const control = clone.readBlob();
  assert.deepEqual([control.status, control.stdout], [0, 'only the remote has this\n'], control.stderr);
  assert.equal(existsSync(clone.marker), true, 'control: without the setting git fetches the object');
  return undefined;
});
