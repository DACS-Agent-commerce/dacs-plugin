import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { candidateArchiveName } from '../../scripts/ci/sdk-input.mjs';
import { makeTempDir, REPO_ROOT } from '../lib/gate-fixtures.mjs';
import { run } from '../lib/matrix-fixtures.mjs';
import { BUYER_ROOTS, DEMOSDK, lockedPackages, readJson } from '../lib/workflow-fixtures.mjs';

const FILE = 'test/ci/buyer-delivered-bytes.mjs';
const FOLDER = 'DACS_BUYER_VERIFIER_FIXTURE_DIR';

/** A folder with a record and one file under each archive name that the committed locks need. */
function completeFolder() {
  const folder = makeTempDir('delivered');
  const archives = path.join(folder, 'archives');
  mkdirSync(archives);
  writeFileSync(path.join(folder, 'buyer-approval.json'), '{}');
  const { version } = readJson(path.join(REPO_ROOT, BUYER_ROOTS[0], 'package-lock.json')).packages[`node_modules/${DEMOSDK}`];
  const names = [...lockedPackages(REPO_ROOT), { name: DEMOSDK, version }].map(candidateArchiveName);
  for (const name of names) writeFileSync(path.join(archives, name), name);
  return { folder, record: path.join(folder, 'buyer-approval.json'), archives, first: path.join(archives, names[0]) };
}

test('the run on delivered archives is not part of npm test, and fails when its folder is not named or not complete', { concurrency: 4 }, async (t) => {
  assert.equal(readJson(path.join(REPO_ROOT, 'package.json')).scripts.test, 'node --test "test/**/*.test.mjs"');
  assert.equal(FILE.endsWith('.test.mjs'), false);

  const [notNamed, noRecord, wrongSize, notExact, notRegular] = [`${FOLDER} is not set to an absolute folder`, `${FOLDER} holds no buyer-approval.json`, 'buyer-approval.json is not 1 to 16384 bytes', `${FOLDER} does not hold exactly the archives that the locks name`, 'is not a regular file'];
  const changed = (change) => () => {
    const made = completeFolder();
    change(made);
    return made.folder;
  };
  await Promise.all([
    ['no variable', () => undefined, notNamed], ['an empty variable', () => '', notNamed], ['a relative folder', () => 'delivered', notNamed],
    ['a folder that does not exist', () => path.join(makeTempDir('delivered'), 'missing'), noRecord], ['no record', changed(({ record }) => rmSync(record)), noRecord],
    ['a linked record', changed(({ record }) => { renameSync(record, `${record}.other`); symlinkSync(`${record}.other`, record); }), noRecord],
    ['an empty record', changed(({ record }) => writeFileSync(record, '')), wrongSize], ['a record over the limit', changed(({ record }) => writeFileSync(record, ' '.repeat(16385))), wrongSize],
    ['no archives', changed(({ archives }) => rmSync(archives, { recursive: true })), notExact], ['one archive missing', changed(({ first }) => rmSync(first)), notExact],
    ['a file too many', changed(({ archives }) => writeFileSync(path.join(archives, 'other.tgz'), '')), notExact], ['a linked archive', changed(({ first, record }) => { rmSync(first); symlinkSync(record, first); }), notRegular],
  ].map(([label, folderOf, cause]) => t.test(`${label} fails the run with its own cause`, async () => {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== FOLDER && name !== 'NODE_TEST_CONTEXT'));
    const folder = folderOf();
    const { status, stdout, stderr } = await run(process.execPath, ['--test', '--test-reporter=tap', FILE], { cwd: REPO_ROOT, env: { ...inherited, ...(folder !== undefined && { [FOLDER]: folder }) } });
    assert.equal(status, 1, stderr);
    assert.ok(stdout.includes(cause), stdout);
    assert.match(stdout, /^# pass 0$/m);
    assert.match(stdout, /^# skipped 0$/m);
  })));
});
