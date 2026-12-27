import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { dealOf, discover, readShard } from '../../http-mcp/scripts/run-test-files.mjs';
import { REPO_ROOT, makeTempDir } from '../lib/gate-fixtures.mjs';
import { jobsOf, parseStep, readJson, readWorkflow, stepsOf } from '../lib/workflow-fixtures.mjs';

const HTTP_MCP = path.join(REPO_ROOT, 'http-mcp');
const WORKFLOW = readWorkflow('http-mcp-tests.yml');
const MATRIX_LINE = '        shard: [1, 2, 3, 4]\n';
const RUN_LINE = 'exec npm run test:shard -- --shard ${{ matrix.shard }}/4\n';
const JOIN_LINE = 'run: node scripts/join-shard-results.mjs shards 4\n';
const AUDIT = 'node scripts/audit-deferred-passes.mjs test-events.jsonl';
const LAST_CONDITION = '    if: always()\n    runs-on';

/** The workflow with `from`, which must be there, replaced by `to` in the job `id`. */
const editJob = (id, from, to) => {
  const job = jobsOf(WORKFLOW)[id];
  assert.ok(job.includes(from), `${id} holds ${from}`);
  return WORKFLOW.replace(job, () => job.replace(from, () => to));
};

/** Asserts that the matrix, the command of the shards and the joining command name the same shards, each once. Returns them. */
function assertShards(text) {
  const { 'web-tests': job, test: last } = jobsOf(text);
  const [, count] = /^ {12}exec npm run test:shard -- --shard \$\{\{ matrix\.shard \}\}\/(\d+)$/m.exec(job) ?? [];
  assert.ok(count, 'the command gets its shard from the matrix and names the count');
  const [, listed] = /^ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}shard: \[(.+)\]\n {4}\S/m.exec(job) ?? [];
  assert.deepEqual(listed?.split(', '), Array.from({ length: Number(count) }, (_, index) => String(index + 1)), 'the matrix holds each shard once and nothing else');
  assert.equal(/^ {8}run: node scripts\/join-shard-results\.mjs shards (\d+)$/m.exec(last)?.[1], count, 'the last job joins as many shards');
  assert.match(job, /^ {10}name: http-mcp-shard-\$\{\{ matrix\.shard \}\}$/m);
  assert.match(last, /^ {10}pattern: http-mcp-shard-\*\n {10}path: http-mcp\/shards$/m);
  return listed.split(', ').map((index) => readShard(`${index}/${count}`));
}

/** Asserts that the last job is `test`, always runs, needs every other job, joins, audits, uploads, and passes only when each other job says success. */
function assertLastJob(text) {
  const jobs = jobsOf(text);
  assert.deepEqual(Object.keys(jobs), ['sdk', 'web-tests', 'test'], 'the archive job, the shards and the job that joins them');
  assert.ok(jobs.test.startsWith(`  test:\n    needs: [sdk, web-tests]\n${LAST_CONDITION}`), 'it keeps its name, needs every other job and always runs');
  const steps = stepsOf(jobs.test);
  const at = (marker) => {
    const found = steps.flatMap((step, index) => (step.includes(marker) ? [index] : []));
    assert.equal(found.length, 1, `one step holds ${marker}`);
    return found[0];
  };
  const order = ['actions/checkout@', 'actions/setup-node@', 'actions/download-artifact@', JOIN_LINE, `run: ${AUDIT}\n`, 'actions/upload-artifact@', 'Require every other job'].map(at);
  assert.deepEqual(order, steps.map((_, index) => index), 'the results are joined, audited, uploaded, and then the other jobs are read');
  for (const index of order.slice(0, 5)) assert.doesNotMatch(steps[index], /^\s*(?:if|continue-on-error):|\|\||set \+e/m, 'nothing before the upload is skipped or tolerated');
  assert.match(steps[order[5]], /^ {8}if: always\(\)$/m);
  assert.match(steps[order[5]], /^ {10}name: http-mcp-test-results$/m);
  assert.doesNotMatch(text, /continue-on-error/);

  const { if: condition, run, env } = parseStep(steps.at(-1));
  assert.equal(condition, 'always()');
  assert.doesNotMatch(run, /\$\{\{/, 'the results come through the environment');
  const sources = Object.entries(env).map(([name, value]) => [name, /^\$\{\{ needs\.([\w-]+)\.result \}\}$/.exec(value)?.[1]]);
  assert.deepEqual(sources.map(([, id]) => id), ['sdk', 'web-tests'], 'one variable for the result of each job');
  const statusOf = (results) => spawnSync('/bin/bash', ['-e', '-c', run], { env: Object.fromEntries(sources.map(([name, id]) => [name, results[id] ?? 'success'])) }).status;
  assert.equal(statusOf({}), 0, 'every job succeeded');
  for (const [, id] of sources) for (const result of ['failure', 'cancelled', 'skipped', '']) assert.equal(statusOf({ [id]: result }), 1, `${id}: ${result || 'no result'}`);
}

test('the shards of http-mcp-tests.yml hold every web test file exactly once, in the order of the whole run, with the browser files spread evenly', () => {
  const all = discover(HTTP_MCP, 'test', true).sort();
  const shares = assertShards(WORKFLOW).map((shard) => dealOf([...all].reverse(), shard));
  assert.deepEqual(shares.flat().sort(), all, 'every file is in one shard, and in no second one');
  for (const share of shares) assert.deepEqual(share, [...share].sort());
  const spread = (sizes) => Math.max(...sizes) - Math.min(...sizes);
  const browser = shares.map((share) => share.filter((file) => file.includes('/browser/') || file.endsWith('.browser.test.mjs')).length);
  assert.ok(Math.min(...browser) > 0 && spread(browser) <= 1, `browser files: ${browser}`);
  assert.ok(spread(shares.map(({ length }) => length)) <= 1);

  for (const [what, id, from, to] of [
    ['a dropped shard', 'web-tests', MATRIX_LINE, '        shard: [1, 2, 3]\n'], ['a shard twice', 'web-tests', MATRIX_LINE, '        shard: [1, 2, 3, 3]\n'],
    ['an excluded shard', 'web-tests', MATRIX_LINE, `${MATRIX_LINE}        exclude: [{ shard: 2 }]\n`], ['another count in the command', 'web-tests', RUN_LINE, RUN_LINE.replace('/4', '/5')],
    ['a fixed shard', 'web-tests', '${{ matrix.shard }}/4', '1/4'], ['no shard', 'web-tests', ' -- --shard ${{ matrix.shard }}/4', ''],
    ['a shard that stops the others', 'web-tests', 'fail-fast: false', 'fail-fast: true'], ['another count when joining', 'test', JOIN_LINE, JOIN_LINE.replace('4', '3')],
  ]) assert.throws(() => assertShards(editJob(id, from, to)), assert.AssertionError, what);
});

test('the last job of http-mcp-tests.yml is called test, always runs, and passes only when the archive job and all shards say success', () => {
  assertLastJob(WORKFLOW);
  const command = 'test "$SDK $TESTS" = "success success"';
  for (const [what, from, to] of [
    ['skipped shards pass', command, 'test "$SDK" = success && [[ "$TESTS" = success || "$TESTS" = skipped ]]'], ['cancelled shards pass', command, 'test "$SDK" = success && test "$TESTS" != failure'],
    ['a result that is not read', command, 'test "$TESTS" = success'], ['a job that is not needed', 'needs: [sdk, web-tests]', 'needs: [web-tests]'], ['no condition', LAST_CONDITION, '    runs-on'],
    ['another name', '  test:\n', '  test:\n    name: web result\n'], ['no join', `      - name: Join the results of the shards\n        ${JOIN_LINE}`, ''],
    ['a tolerated join', JOIN_LINE, JOIN_LINE.replace('4\n', '4 || true\n')], ['no audit', `run: ${AUDIT}\n`, 'run: true\n'], ['a conditional audit', `        run: ${AUDIT}\n`, `        if: success()\n        run: ${AUDIT}\n`],
  ]) assert.throws(() => assertLastJob(editJob('test', from, to)), assert.AssertionError, what);
});

test('the shards run in the container of the archive job, upload the files that the last job uploads, and test:ci is a whole run with the options of a shard and then the audit', () => {
  const jobs = jobsOf(WORKFLOW);
  const containerOf = (job) => /^ {4}container:\n {6}image: \S+\n {6}options: .+\n/m.exec(job)?.[0];
  assert.ok(containerOf(jobs['web-tests']));
  assert.equal(containerOf(jobs['web-tests']), containerOf(jobs.sdk));
  const filesOf = (job) => /^ {10}path: \|\n((?: {12}.+\n)+)/m.exec(stepsOf(job).find((step) => step.includes('actions/upload-artifact@')))?.[1];
  assert.equal(filesOf(jobs['web-tests']), ['test-results.runner.txt', 'test-results.jsonl', 'test-events.jsonl', 'test-results.jsonl.failures/*.tap'].map((name) => `            http-mcp/${name}\n`).join(''));
  assert.equal(filesOf(jobs.test), filesOf(jobs['web-tests']));
  const { scripts } = readJson(path.join(HTTP_MCP, 'package.json'));
  assert.equal(scripts['test:ci'], `${scripts['test:shard']} && ${AUDIT}`);
  assert.doesNotMatch(scripts['test:shard'], /--shard/);
});

const RESULTS = 'test-results.jsonl', EVENTS = 'test-events.jsonl', RECORD = 'test-results.runner.txt', TAPS = `${RESULTS}.failures`;
const FAILING = 'test/c.test.mjs';
const listed = (file, title) => ({ class: 'main-defect', expect: 'known cause', file, reason: 'A sample entry.', test: title });
const linesOf = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean);
const childEnvironment = () => {
  const env = { ...process.env, GITHUB_ACTIONS: 'false', GITHUB_STEP_SUMMARY: '' };
  delete env.NODE_TEST_CONTEXT;
  return env;
};
const runScript = (name, args, cwd) => spawnSync(process.execPath, [path.join(HTTP_MCP, 'scripts', name), ...args], { cwd, encoding: 'utf8', env: childEnvironment() });

/** A folder with six small test files, one of them a listed failure, and the lists of the runner. */
function makeTree() {
  const dir = makeTempDir('web-shards');
  mkdirSync(path.join(dir, 'test/browser'), { recursive: true });
  for (const name of ['browser/a.browser', 'browser/b.browser', 'c', 'd', 'e', 'f']) {
    writeFileSync(path.join(dir, `test/${name}.test.mjs`), `import test from 'node:test';\ntest('works', () => {});\n${name === 'c' ? "test('breaks', () => { throw new Error('known cause'); });\n" : ''}`);
  }
  writeFileSync(path.join(dir, 'test/known-failures.json'), JSON.stringify([listed(FAILING, 'breaks')]));
  writeFileSync(path.join(dir, 'test/expected-until-card.json'), '[]');
  return dir;
}

const OPTIONS = ['60', '--browser', '--known', 'test/known-failures.json', '--expected', 'test/expected-until-card.json', '--events'];

test('four real shard runs join into the files of one whole run; a shard, file, line or list entry that is wrong over all of them is red', async (t) => {
  const tree = makeTree();
  const whole = path.join(tree, 'whole');
  mkdirSync(whole);
  const one = runScript('run-test-files.mjs', ['.', path.join(whole, RESULTS), ...OPTIONS, path.join(whole, EVENTS)], tree);
  assert.equal(one.status, 0, one.stderr);
  for (const index of [1, 2, 3, 4]) {
    const folder = path.join(tree, 'shards', `http-mcp-shard-${index}`);
    mkdirSync(folder, { recursive: true });
    const run = runScript('run-test-files.mjs', ['.', path.join(folder, RESULTS), ...OPTIONS, path.join(folder, EVENTS), '--shard', `${index}/4`], tree);
    assert.equal(run.status, 0, run.stderr);
    writeFileSync(path.join(folder, RECORD), `- container: sample\n- host image: ${index === 4 ? 'other' : 'same'}\n`);
  }
  const fileOf = (dir, index, name) => path.join(dir, 'shards', `http-mcp-shard-${index}`, name);
  const holder = [1, 2, 3, 4].find((index) => linesOf(fileOf(tree, index, RESULTS)).some((line) => JSON.parse(line).file === FAILING));
  /** Joins a copy of the shard results after `change`. */
  const joined = (change = () => {}) => {
    const dir = makeTempDir('web-shards-join');
    for (const name of ['test', 'shards']) cpSync(path.join(tree, name), path.join(dir, name), { recursive: true });
    change(dir);
    return { dir, ...runScript('join-shard-results.mjs', ['shards', '4'], dir) };
  };
  const untimed = (file) => linesOf(file).map((line) => ({ ...JSON.parse(line), ms: 0 }));

  await t.test('the joined files are those of the whole run', () => {
    const { dir, status, stdout, stderr } = joined();
    assert.equal(status, 0, stderr);
    assert.deepEqual(untimed(path.join(dir, RESULTS)), untimed(path.join(whole, RESULTS)));
    assert.deepEqual(linesOf(path.join(dir, EVENTS)), linesOf(path.join(whole, EVENTS)));
    assert.deepEqual(readdirSync(path.join(dir, TAPS)), readdirSync(path.join(whole, TAPS)));
    assert.deepEqual(readdirSync(path.join(dir, TAPS)), ['test__c.test.mjs.tap']);
    assert.deepEqual(linesOf(path.join(dir, RECORD)), ['- container: sample', '- host image: same', '- host image: other']);
    assert.equal(stdout.trim(), one.stdout.trim().split('\n').at(-1), 'the same totals');
  });

  const setKnown = (dir, entries) => writeFileSync(path.join(dir, 'test/known-failures.json'), JSON.stringify(entries));
  const dropLast = (file) => writeFileSync(file, linesOf(file).slice(0, -1).map((line) => `${line}\n`).join(''));
  const editRow = (dir, change) => {
    const file = fileOf(dir, holder, RESULTS);
    writeFileSync(file, linesOf(file).map((line) => JSON.parse(line)).map((row) => `${JSON.stringify(row.file === FAILING ? { ...row, ...change } : row)}\n`).join(''));
  };
  for (const [what, change, message] of [
    ['a shard without results', (dir) => rmSync(path.join(dir, 'shards/http-mcp-shard-2'), { recursive: true }), /Shard 2\/4 ran no test file/],
    ['a shard that ran nothing', (dir) => { for (const name of [RESULTS, EVENTS]) writeFileSync(fileOf(dir, 3, name), ''); }, /Shard 3\/4 ran no test file/],
    ['a file that did not run', (dir) => { for (const name of [RESULTS, EVENTS]) dropLast(fileOf(dir, 1, name)); }, /Shard 1\/4 did not run exactly its share[\s\S]*did not run every test file exactly once/],
    ['a file that ran in two shards', (dir) => { for (const name of [RESULTS, EVENTS]) appendFileSync(fileOf(dir, 2, name), `${linesOf(fileOf(dir, 1, name))[0]}\n`); }, /Shard 2\/4 did not run exactly its share[\s\S]*did not run every test file exactly once/],
    ['a new test file that no shard ran', (dir) => writeFileSync(path.join(dir, 'test/g.test.mjs'), ''), /did not run every test file exactly once/],
    ['events of other files', (dir) => dropLast(fileOf(dir, 1, EVENTS)), /Shard 1\/4 has other files in test-events\.jsonl/],
    ['an unfinished line', (dir) => appendFileSync(fileOf(dir, 4, RESULTS), '{"file":'), /Shard 4\/4 left an unreadable line/],
    ['no runner record', (dir) => rmSync(fileOf(dir, 1, RECORD)), /Shard 1\/4 left no test-results\.runner\.txt/],
    ['a list entry for a file that runs nowhere', (dir) => setKnown(dir, [listed(FAILING, 'breaks'), listed('test/gone.test.mjs', 'old')]), /Known failure matches no test: test\/gone\.test\.mjs: old/],
    ['a list entry for a test that its file does not hold', (dir) => setKnown(dir, [listed(FAILING, 'breaks'), listed(FAILING, 'renamed')]), /Known failure matches no test: test\/c\.test\.mjs: renamed/],
    ['a new failure', (dir) => editRow(dir, { newFailures: ['breaks'], knownFailures: [] }), /New failure: test\/c\.test\.mjs: breaks/],
    ['a listed test that passes', (dir) => editRow(dir, { knownNowPassing: ['breaks'] }), /Known failure now passes; remove its entry: test\/c\.test\.mjs: breaks/],
    ['an expected test that no longer fails', (dir) => editRow(dir, { expectedNowPassing: ['breaks'] }), /no longer fails \(passed, skipped or todo\); remove its entry: test\/c\.test\.mjs: breaks/],
  ]) {
    await t.test(`${what} is red, and the joined files are still written`, () => {
      const { dir, status, stderr } = joined(change);
      assert.equal(status, 1, stderr);
      assert.match(stderr, message);
      for (const name of [RESULTS, EVENTS, RECORD]) assert.ok(existsSync(path.join(dir, name)), name);
    });
  }
});
