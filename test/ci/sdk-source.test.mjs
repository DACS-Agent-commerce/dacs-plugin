import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { checkSdkSource } from '../../scripts/ci/sdk-source.mjs';
import { REPO_ROOT, createHistory, git, makeTempDir } from '../lib/gate-fixtures.mjs';

const REQUIRED_FILE = 'scripts/ci/sdk-required-commits.json';
const FULL_COMMIT = /^[0-9a-f]{40}$/;
const read = (file) => readFileSync(path.join(REPO_ROOT, file), 'utf8');

test('the pinned SDK source must be the lock\'s commit and hold every required commit before anything is installed from it', () => {
  const step = (name, parents) => ({ files: { 'package.json': name }, message: name, ...(parents ? { parents } : {}) });
  const { dir: source, commits: [first, second, pinned, side] } = createHistory(
    [step('first'), step('second'), step('pinned'), step('side', [0])], { main: 2, side: 3 });
  const checkOut = (commit) => git(source, ['update-ref', '--no-deref', 'HEAD', commit]);
  checkOut(pinned);
  const accepted = { source, commit: pinned, lockCommit: pinned, required: [{ commit: first, why: 'the first part' }, { commit: second, why: 'the second part' }] };
  assert.doesNotThrow(() => checkSdkSource(accepted));
  assert.doesNotThrow(() => checkSdkSource({ ...accepted, required: [{ commit: pinned, why: 'the pin itself' }] }));

  const refuses = (change, message) => assert.throws(() => checkSdkSource({ ...accepted, ...change }), message);
  refuses({ lockCommit: second }, new RegExp(`lock names SDK commit ${second}, not the pinned ${pinned}`));
  refuses({ lockCommit: undefined }, /lock names SDK commit undefined/);
  refuses({ commit: pinned.slice(0, 12), lockCommit: pinned.slice(0, 12) }, /is not a full 40-character id/);
  refuses({ required: [{ commit: side, why: 'the side part' }] }, new RegExp(`${side} \\(the side part\\) is not in the history`));
  refuses({ required: [{ commit: 'f'.repeat(40), why: 'an unknown part' }] }, /\(an unknown part\) is not in the history/);
  refuses({ required: [{ commit: first.slice(0, 12), why: 'a short id' }] }, /\(a short id\) is not a full 40-character id/);
  refuses({ required: [] }, /names no required SDK commit/);

  const shallow = path.join(makeTempDir('shallow'), 'clone');
  execFileSync('git', ['clone', '-q', '--depth', '1', '--branch', 'main', `file://${source}`, shallow], { stdio: 'ignore' });
  refuses({ source: shallow }, /shallow/);

  checkOut(second);
  refuses({}, new RegExp(`checkout is at ${second}, not the pinned ${pinned}`));
});

/** One word group per part the pinned SDK must hold; a row dropped from the list leaves its group without a match. */
const REQUIRED_PARTS = [
  /approval reader/, /demosdk/, /unsent Agreement/, /withheld payment/, /Agreement mode/, /stays held until it is found/, /relay option/, /earlier pins/,
  /18 DEM total limit/,
  /wallet release/, /delegated purchase approvals/,
  /retained DEM payment bridge/, /relay confirmation/, /keyless relay/, /integration of the signed relay/,
  /never fetched/, /seller's journal/, /read as unknown/, /ordered by block/, /claimed once/, /payable on the approved testnet/,
];
/** A plan card code or a pull request number, which a reader outside the project cannot follow. */
const INTERNAL_CODE = /\bP\d{2,}[a-z0-9]*\b|(?:#|\bPR ?|\bpull request )\d{2,}/i;

function requiredCommitProblems(rows) {
  return [
    ...rows.flatMap(({ commit, why }, index) => [
      ...(FULL_COMMIT.test(commit) ? [] : [`row ${index} has no full commit id`]),
      ...(typeof why === 'string' && why.trim() !== '' ? [] : [`row ${index} has no reason`]),
      ...(INTERNAL_CODE.test(why) ? [`row ${index} names an internal code`] : []),
    ]),
    ...REQUIRED_PARTS.filter((part) => !rows.some(({ why }) => part.test(why))).map((part) => `no row for ${part.source}`),
  ];
}

test('every required SDK commit is a full id with its plain reason, the new shipped text names no plan card and no pull request, and no test file holds the pinned commit', () => {
  const rows = JSON.parse(read(REQUIRED_FILE));
  assert.deepEqual(requiredCommitProblems(rows), []);
  rows.forEach((row, index) => {
    const changed = (change) => requiredCommitProblems(rows.map((kept, at) => (at === index ? { ...kept, ...change } : kept)));
    assert.equal(requiredCommitProblems(rows.filter((_, at) => at !== index)).length, 1, `row ${index} is missing: ${row.why}`);
    assert.ok(changed({ commit: row.commit.slice(0, 12) }).includes(`row ${index} has no full commit id`));
    assert.ok(changed({ why: ' ' }).includes(`row ${index} has no reason`));
    assert.ok(changed({ why: `${row.why} (P99zz9)` }).includes(`row ${index} names an internal code`));
    // Built here, because the public gate refuses a request number in any file, this one included.
    assert.ok(changed({ why: `${row.why} #${'1'.repeat(4)}` }).includes(`row ${index} names an internal code`));
  });

  const recipe = read('http-mcp/docs/CI.md').split('\n## Run locally\n');
  assert.equal(recipe.length, 2, 'the recipe part ends at "Run locally"');
  const shipped = { 'http-mcp/docs/CI.md': recipe[0] };
  for (const file of [REQUIRED_FILE, 'scripts/ci/sdk-source.mjs', 'scripts/ci/seed-sdk-cache.mjs']) shipped[file] = read(file);
  for (const [file, text] of Object.entries(shipped)) assert.doesNotMatch(text, INTERNAL_CODE, file);

  const [, pinned] = /^ {2}commit: '([0-9a-f]{40})',$/m.exec(read('scripts/ci/sdk-archives.mjs'));
  const testFiles = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n')
    .filter((file) => /(?:^|\/)test\//.test(file) && /\.(?:[cm]?[jt]s|json)$/.test(file));
  assert.ok(testFiles.includes('test/ci/sdk-source.test.mjs'));
  const holdsPin = (text) => text.includes(pinned.slice(0, 8));
  assert.deepEqual(testFiles.filter((file) => holdsPin(read(file))), []);
  assert.ok(holdsPin(`a test text that names ${pinned}`));
});
