import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GateInputError, readCommitObjects } from '../../scripts/public-gate/objects.mjs';
import { createAnnotatedTag, createRepo, gateArgs, git, runGate } from '../lib/gate-fixtures.mjs';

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
