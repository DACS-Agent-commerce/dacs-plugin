import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempDir } from '../lib/gate-fixtures.mjs';
import { ciSeenBySuites, IMPORT_ROWS, importRoots, importSteps, interruptRunner, isRunning, makeImportProject, makeMatrixProject, projectEnvironment, resultsOf, runTestAll, RUNNER, suitesRun, writeFixtureConfig } from '../lib/matrix-fixtures.mjs';
import { replaceOnce } from '../lib/workflow-fixtures.mjs';

const GLOB_REQUIRED_NODE_MAJOR = 22;
const EXIT = { fail: 1, unverifiable: 2 };
const ROOT = 'Root gate, lib and CI tests';
const HTTP = 'http-mcp, browser files included';
const STDIO = 'stdio typecheck and unit tests';
const PENDING_RESULTS = [
  'Checker regression suite: unverifiable (pending-P50)', 'W-6 import check, both plugins: unverifiable (pending-P50)',
  'Buyer execution suite: unverifiable (pending-P54c2d)', 'Buyer runtime refusal on the floor: unverifiable (pending-P49e)',
];
const STDIO_FLOOR_NOT_RUN = `${STDIO}: unverifiable (runtime-20.19.0-not-run)`;
/**
 * Starts `npm run test:all` in its own process group, waits until the stand-in named by HANG_AT prints its pid, then sends SIGINT
 * to that group, as a terminal does for Ctrl-C. The suites run in groups of their own, so only test:all can stop the stand-in.
 * Resolves { pid, code }.
 */
function interruptWhileHanging(dir) {
  return new Promise((resolve, reject) => {
    const child = spawn('npm', ['run', 'test:all', '--silent'], { cwd: dir, detached: true, env: projectEnvironment(dir, writeFixtureConfig(dir, { HANG_AT: 'stdio-typecheck' })), stdio: ['ignore', 'pipe', 'inherit'] });
    let hangingPid = null;
    let seen = '';
    child.on('error', reject);
    child.stdout.on('data', (chunk) => {
      seen += chunk;
      const match = hangingPid === null && /hang-pid (\d+)/.exec(seen);
      if (match) {
        hangingPid = Number(match[1]);
        process.kill(-child.pid, 'SIGINT');
      }
    });
    child.on('close', (code) => resolve({ pid: hangingPid, code }));
  });
}

test('npm run test:all, executed as package.json defines it in a temporary project, runs the matrix\'s delivered rows in order through the real root test script, fails if any suite fails, reports an absent suite or unavailable input as unverifiable, and stops its child when interrupted', async (t) => {
  if (Number(process.versions.node.split('.')[0]) < GLOB_REQUIRED_NODE_MAJOR) {
    t.skip('node --test expands the root test script\'s glob only from Node 22');
    return;
  }

  await t.test('the delivered rows run in order through the real root test script; a row whose runtime this run is not on and the pending rows are unverifiable, never a pass', async () => {
    const dir = makeMatrixProject();
    const result = await runTestAll(dir);
    assert.equal(result.status, EXIT.unverifiable, result.stdout + result.stderr);
    assert.deepEqual(suitesRun(dir), ['root', 'http-mcp', 'stdio-typecheck', 'stdio-test', 'stdio-thin-plugin']);
    assert.deepEqual(resultsOf(result.stdout), [`${ROOT}: pass`, `${HTTP}: pass`, STDIO_FLOOR_NOT_RUN, ...PENDING_RESULTS]);
  });

  await t.test('every suite runs with CI set, so the suites\' own refusals to skip in CI apply, whatever the caller\'s environment held', async () => {
    for (const callerCi of [undefined, '', 'false']) {
      const dir = makeMatrixProject();
      const result = await runTestAll(dir, callerCi === undefined ? {} : { CI: callerCi });
      assert.equal(result.status, EXIT.unverifiable, result.stdout + result.stderr);
      assert.deepEqual(ciSeenBySuites(dir), ['root=true', 'http-mcp=true', 'stdio-typecheck=true', 'stdio-test=true', 'stdio-thin-plugin=true'], `caller CI ${JSON.stringify(callerCi)}`);
    }
  });

  await t.test('a row whose suite needs a runtime this run is not on is unverifiable, never a pass, even though the commands it ran passed', async () => {
    const dir = makeMatrixProject();
    const result = await runTestAll(dir);
    assert.deepEqual(suitesRun(dir), ['root', 'http-mcp', 'stdio-typecheck', 'stdio-test', 'stdio-thin-plugin'], 'the commands ran on this run\'s runtime');
    assert.ok(resultsOf(result.stdout).includes(STDIO_FLOOR_NOT_RUN), result.stdout);
  });

  for (const [description, env, cause] of [
    ['unset', { DACS_TEST_CHROME: '' }, 'browser-unset'],
    ['not an existing file', { DACS_TEST_CHROME: path.join(os.tmpdir(), 'no-such-browser') }, 'browser-absent'],
  ]) {
    await t.test(`the http-mcp row is unverifiable (${cause}) when DACS_TEST_CHROME is ${description}, so its browser files cannot skip into a pass`, async () => {
      const dir = makeMatrixProject();
      const result = await runTestAll(dir, env);
      assert.equal(result.status, EXIT.unverifiable, result.stdout + result.stderr);
      assert.ok(resultsOf(result.stdout).includes(`${HTTP}: unverifiable (${cause})`), result.stdout);
      assert.ok(!suitesRun(dir).includes('http-mcp'));
    });
  }

  for (const [failing, expected] of [
    ['root', [`${ROOT}: fail (exit-1)`, `${HTTP}: pass`, STDIO_FLOOR_NOT_RUN]],
    ['stdio-thin-plugin', [`${ROOT}: pass`, `${HTTP}: pass`, `${STDIO}: fail (exit-1)`]],
  ]) {
    await t.test(`a failing ${failing} suite fails the run, and the other rows still run and report`, async () => {
      const dir = makeMatrixProject();
      const result = await runTestAll(dir, { FAIL_AT: failing });
      assert.equal(result.status, EXIT.fail, result.stdout + result.stderr);
      assert.deepEqual(resultsOf(result.stdout), [...expected, ...PENDING_RESULTS]);
      assert.deepEqual(suitesRun(dir), ['root', 'http-mcp', 'stdio-typecheck', 'stdio-test', 'stdio-thin-plugin']);
    });
  }

  await t.test('an absent suite is unverifiable with its own cause, not a pass and not a failure; an absent root takes the other rows\' SDK input with it, so no suite runs', async () => {
    const dir = makeMatrixProject();
    rmSync(path.join(dir, 'stdio-mcp'), { recursive: true });
    const result = await runTestAll(dir);
    assert.equal(result.status, EXIT.unverifiable, result.stdout + result.stderr);
    assert.deepEqual(resultsOf(result.stdout), [
      `${ROOT}: unverifiable (sdk-input-unavailable)`, `${HTTP}: unverifiable (sdk-input-unavailable)`, `${STDIO}: unverifiable (suite-absent)`, ...PENDING_RESULTS,
    ]);
    assert.deepEqual(suitesRun(dir), []);
  });

  await t.test('each pending row reports its own later owner, and a row put back to the earlier owner shows as another line and stays uncredited', async () => {
    const rows = PENDING_RESULTS.map((line) => /^(.*): unverifiable \(pending-(\w+)\)$/.exec(line).slice(1));
    for (const [index, [suite, owner]] of rows.entries()) {
      const dir = makeMatrixProject();
      replaceOnce(dir, 'scripts/ci/test-all.mjs', `suite: '${suite}', pending: '${owner}'`, `suite: '${suite}', pending: 'P54c2'`);
      const result = await runTestAll(dir);
      assert.equal(result.status, EXIT.unverifiable, result.stdout + result.stderr);
      const pending = resultsOf(result.stdout).slice(-PENDING_RESULTS.length);
      assert.deepEqual(pending, PENDING_RESULTS.map((line, at) => (at === index ? `${suite}: unverifiable (pending-P54c2)` : line)));
      assert.notDeepEqual(pending, PENDING_RESULTS);
    }
  });

  await t.test('an interrupt stops the running suite, runs nothing after it and exits non-zero', async () => {
    const dir = makeMatrixProject();
    const { pid, code } = await interruptWhileHanging(dir);
    assert.ok(Number.isInteger(pid), 'the hanging suite started');
    assert.notEqual(code, 0);
    assert.equal(isRunning(pid), false, 'the suite process is gone');
    assert.deepEqual(suitesRun(dir), ['root', 'http-mcp', 'stdio-typecheck']);
  });
});

const [CHECKER, IMPORTS] = IMPORT_ROWS.map(({ suite }) => suite);
const [CHECKER_PENDING, IMPORTS_PENDING, ...LAST_PENDING] = PENDING_RESULTS;
const FIRST_ROWS = [`${ROOT}: pass`, `${HTTP}: pass`, STDIO_FLOOR_NOT_RUN];
const PREPARES = ['prepare http-mcp', 'prepare stdio'];
const SCANS = ['check http-mcp', 'check stdio'];
const CLOSING = ['finalize', 'graph'];
const ALL_STEPS = ['git', ...PREPARES, 'suite', 'probe', ...SCANS, ...CLOSING];
const without = (...skipped) => ALL_STEPS.filter((step) => !skipped.includes(step));
const unverifiable = (cause) => `unverifiable (${cause})`;
const UNPREPARED = unverifiable('import-check-preparation-unavailable');
const REFUSED = 'fail (import-check-preparation-refused)';
const NO_SETUP = unverifiable('import-check-setup-unavailable');
const NOT_PROBED = unverifiable('import-check-capability-unavailable');
const NOT_SCANNED = unverifiable('import-check-scan-unavailable');
const ROW_INVALID = 'fail (import-check-row-invalid)';

/** Runs the delivered project and asserts both import rows, the steps that ran, the exit status, one run root per run and its removal. The rows around the two keep their results. */
async function assertImportRun(dir, { faults = {}, env = {}, checker, imports, steps, label }) {
  const result = await runTestAll(dir, { IMPORT_FAULTS: JSON.stringify(faults), ...env });
  assert.deepEqual(resultsOf(result.stdout), [...FIRST_ROWS, `${CHECKER}: ${checker}`, `${IMPORTS}: ${imports}`, ...LAST_PENDING], label);
  assert.deepEqual(importSteps(dir), steps, label);
  assert.equal(result.status, `${checker} ${imports}`.includes('fail') ? EXIT.fail : EXIT.unverifiable, label);
  const roots = new Set(importRoots(dir));
  assert.ok(roots.size <= 1 && [...roots].every((root) => !existsSync(root)), `${label}: one run root, removed after the run`);
  return [...roots][0];
}

test('the root test:all project exercises delivered checker and W-6 rows and keeps buyer and floor pending under their exact owners', { concurrency: 4, skip: Number(process.versions.node.split('.')[0]) < GLOB_REQUIRED_NODE_MAJOR && 'node --test expands the root test script\'s glob only from Node 22' }, async (t) => {
  const running = [];
  const subtest = (name, run) => running.push(t.test(name, run));

  subtest('the committed rows are pending: they start no import step, no commit lookup and no buyer check', async () => {
    const dir = makeImportProject({ delivered: false });
    const result = await runTestAll(dir, { DACS_BUYER_APPROVAL_RECORD: '{}' });
    assert.deepEqual(resultsOf(result.stdout), [...FIRST_ROWS, CHECKER_PENDING, IMPORTS_PENDING, ...LAST_PENDING]);
    assert.equal(result.status, EXIT.unverifiable);
    assert.deepEqual(importSteps(dir), []);
  });

  subtest('the delivered rows share one preparation and run every step once, in order; a second run has a run root of its own', async () => {
    const dir = makeImportProject();
    const env = { DACS_BUYER_APPROVAL_RECORD: '{}' };
    const first = await assertImportRun(dir, { env, checker: 'pass', imports: 'pass', steps: ALL_STEPS });
    rmSync(path.join(dir, 'import.log.roots'));
    assert.notEqual(await assertImportRun(dir, { env, checker: 'pass', imports: 'pass', steps: [...ALL_STEPS, ...ALL_STEPS] }), first);
  });

  const OUTCOMES = [
    ['http-mcp preparation refused', { 'prepare http-mcp': 1 }, 'pass', REFUSED, without('probe', ...SCANS)],
    ['http-mcp preparation unavailable', { 'prepare http-mcp': 2, finalize: 2, graph: 1 }, 'pass', UNPREPARED, without('probe', ...SCANS)],
    ['stdio preparation refused', { 'prepare stdio': 1 }, REFUSED, REFUSED, without('suite', 'probe', ...SCANS)],
    ['stdio preparation unavailable', { 'prepare stdio': 2, finalize: 2, graph: 1 }, UNPREPARED, UNPREPARED, without('suite', 'probe', ...SCANS)],
    ['both preparations unavailable', { 'prepare http-mcp': 2, 'prepare stdio': 2 }, UNPREPARED, UNPREPARED, without('suite', 'probe', ...SCANS)],
    ['one preparation unavailable, one refused', { 'prepare http-mcp': 2, 'prepare stdio': 1 }, REFUSED, REFUSED, without('suite', 'probe', ...SCANS)],
    ['a killed preparation', { 'prepare stdio': 'SIGKILL' }, UNPREPARED, UNPREPARED, without('suite', 'probe', ...SCANS)],
    ['no checker suite in the prepared tree', { 'suite script': 1 }, unverifiable('suite-absent'), 'pass', without('suite')],
    ['a failed checker suite', { suite: 1 }, 'fail (exit-1)', 'pass', ALL_STEPS],
    ['a killed probe', { probe: 'SIGKILL' }, 'pass', NOT_PROBED, without(...SCANS)],
    ['a probe that reports a violation', { probe: 1, finalize: 2, graph: 1 }, 'pass', NOT_PROBED, without(...SCANS)],
    ['a probe that cannot tell', { probe: 2, finalize: 2, graph: 1 }, 'pass', NOT_PROBED, without(...SCANS)],
    ['a violation in http-mcp', { 'check http-mcp': 1, finalize: 1 }, 'pass', 'fail (exit-1)', ALL_STEPS],
    ['a violation in stdio after an unfinished scan', { 'check http-mcp': 2, 'check stdio': 1 }, 'pass', 'fail (exit-1)', ALL_STEPS],
    ['an unfinished scan', { 'check stdio': 2, finalize: 2, graph: 1 }, 'pass', NOT_SCANNED, ALL_STEPS],
    ['a violation only finalize reports', { finalize: 1 }, 'pass', 'fail (exit-1)', ALL_STEPS],
    ['an unfinished finalize', { finalize: 2, graph: 1 }, 'pass', unverifiable('import-check-finalize-unavailable'), ALL_STEPS],
    ['a killed finalize', { finalize: 'SIGKILL' }, 'pass', unverifiable('import-check-finalize-unavailable'), ALL_STEPS],
    ['a refused graph', { graph: 1 }, 'pass', 'fail (import-check-graph-failed)', ALL_STEPS],
  ];
  for (const [label, faults, checker, imports, steps] of OUTCOMES) {
    subtest(`${label}: each row reports its own outcome and the closing steps still run`, () => assertImportRun(makeImportProject(), { faults, checker, imports, steps, label }));
  }

  for (const [file, imports, steps] of [['scripts/ci/import-check-capability.mjs', NOT_PROBED, without('probe', ...SCANS)], ['test/ci/import-check-real-graph.mjs', 'fail (import-check-graph-failed)', without('graph')]]) {
    subtest(`without ${file} the import row earns no credit`, () => {
      const dir = makeImportProject();
      rmSync(path.join(dir, file));
      return assertImportRun(dir, { checker: 'pass', imports, steps, label: file });
    });
  }

  const commit = 'a'.repeat(40);
  const answers = { short: { HEAD_ANSWER: 'aaaa\\n' }, 'no line feed': { HEAD_ANSWER: commit }, 'upper case': { HEAD_ANSWER: `${'A'.repeat(40)}\\n` }, 'too long': { HEAD_ANSWER: `${commit}\\n\\n` }, refused: { HEAD_STATUS: '128' } };
  for (const [label, env] of Object.entries(answers)) {
    subtest(`without a full commit id (${label}) neither row starts the wrapper, and the run root is removed`, async () => {
      const folder = makeTempDir('import-run');
      // npm would keep its compile cache in this folder too.
      await assertImportRun(makeImportProject(), { env: { ...env, TMPDIR: folder, NODE_DISABLE_COMPILE_CACHE: '1' }, checker: NO_SETUP, imports: NO_SETUP, steps: ['git'], label });
      assert.deepEqual(readdirSync(folder), [], label);
    });
  }

  subtest('without a temporary folder neither row starts the wrapper', () => assertImportRun(makeImportProject(), { env: { TMPDIR: '/nonexistent' }, checker: NO_SETUP, imports: NO_SETUP, steps: [], label: 'no temporary folder' }));

  subtest('with a temporary folder inside the repository neither row starts the wrapper', () => {
    const inside = makeImportProject();
    const folder = mkdtempSync(path.join(inside, 'tmp-'));
    return assertImportRun(inside, { env: { TMPDIR: folder }, checker: NO_SETUP, imports: NO_SETUP, steps: [], label: 'a temporary folder in the checkout' });
  });

  subtest('with a private list that this run did not write neither row starts the wrapper', () => {
    const taken = makeImportProject();
    writeFileSync(path.join(taken, 'taken.mjs'), `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { mkdtempSync } = fs;
fs.mkdtempSync = (...args) => {
  const folder = mkdtempSync(...args);
  fs.writeFileSync(folder + '/private-list.txt', 'other');
  return folder;
};
syncBuiltinESMExports();
`);
    return assertImportRun(taken, { env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${path.join(taken, 'taken.mjs')}` }, checker: NO_SETUP, imports: NO_SETUP, steps: ['git'], label: 'an existing list' });
  });

  subtest('without stdio-mcp both rows are unverifiable and nothing of the import check starts', async () => {
    const dir = makeImportProject();
    rmSync(path.join(dir, 'stdio-mcp'), { recursive: true });
    const result = await runTestAll(dir);
    assert.deepEqual(resultsOf(result.stdout), [
      `${ROOT}: unverifiable (sdk-input-unavailable)`, `${HTTP}: unverifiable (sdk-input-unavailable)`, ...[STDIO, CHECKER, IMPORTS].map((suite) => `${suite}: unverifiable (suite-absent)`), ...LAST_PENDING,
    ]);
    assert.deepEqual([result.status, suitesRun(dir), importSteps(dir)], [EXIT.unverifiable, [], []]);
  });

  subtest('on another Node major both rows run and neither passes', async () => {
    const dir = makeImportProject();
    replaceOnce(dir, RUNNER, 'nodeMajor(process.versions.node)', "nodeMajor('20.19.0')");
    const result = await runTestAll(dir);
    assert.deepEqual(resultsOf(result.stdout).slice(3, 5), [CHECKER, IMPORTS].map((suite) => `${suite}: unverifiable (runtime-22.23.3-not-run)`));
    assert.deepEqual(importSteps(dir), ALL_STEPS);
  });

  const [checker, imports] = IMPORT_ROWS;
  const checkerSteps = ['git', ...PREPARES, 'suite'];
  const lines = (rows) => rows.map((row) => `  ${JSON.stringify(row)},\n`).join('');
  const ROW_CASES = [
    ...Object.entries({ directory: '.', prepare: 'stdio', commands: ['npm run test:other'], runtimes: ['20.19.0'], needsBrowser: true }).map(([field, value]) => [`a checker row with another ${field}`, [{ ...checker, [field]: value }, imports], [ROW_INVALID, ROW_INVALID], []]),
    ['an import row without its last command', [checker, { ...imports, commands: imports.commands.slice(0, 5) }], ['pass', ROW_INVALID], checkerSteps],
    ['an import row with another directory', [checker, { ...imports, directory: 'http-mcp' }], ['pass', ROW_INVALID], checkerSteps],
    ['a repeated checker row', [checker, checker, imports], ['pass', ROW_INVALID, ROW_INVALID], checkerSteps],
    ['an import row before the checker row', [imports, checker], [ROW_INVALID, ROW_INVALID], []],
    ['an import row alone', [imports], [ROW_INVALID], []],
  ];
  for (const [label, rows, results, steps] of ROW_CASES) {
    subtest(`${label} is refused and starts nothing`, async () => {
      const dir = makeImportProject();
      replaceOnce(dir, RUNNER, lines(IMPORT_ROWS), lines(rows));
      const result = await runTestAll(dir);
      assert.deepEqual(resultsOf(result.stdout), [...FIRST_ROWS, ...rows.map(({ suite }, index) => `${suite}: ${results[index]}`), ...LAST_PENDING]);
      assert.deepEqual([result.status, importSteps(dir)], [EXIT.fail, steps]);
    });
  }

  // An interrupted first preparation and first scan each have a later step that does not depend on their exit, the closing steps included.
  for (const [signal, status, steps] of [['SIGINT', 130, ['prepare http-mcp', 'prepare stdio', 'check http-mcp', 'graph']], ['SIGTERM', 143, ['prepare stdio', 'graph']]]) {
    for (const at of steps) {
      subtest(`${signal} during "${at}" stops that step, starts no later one, removes the run root and exits ${status}`, async () => {
        const dir = makeImportProject();
        const { pid, status: exit, stdout } = await interruptRunner(dir, { env: projectEnvironment(dir, { IMPORT_FAULTS: JSON.stringify({ [at]: 'hang' }) }), pidFile: path.join(dir, 'import.log.pid'), signal });
        assert.equal(exit, status);
        const reported = at.startsWith('prepare') ? [] : [`${CHECKER}: pass`];
        assert.deepEqual(resultsOf(stdout), [...FIRST_ROWS, ...reported, `interrupted by ${signal}`]);
        assert.deepEqual(importSteps(dir), ALL_STEPS.slice(0, ALL_STEPS.indexOf(at) + 1));
        assert.equal(isRunning(pid), false);
        assert.ok(importRoots(dir).every((root) => !existsSync(root)));
      });
    }
  }
  subtest('child processes receive only allowlisted env vars: no secrets, GIT_*, external npm_config_*, DACS_BUYER_APPROVAL_RECORD or stray DACS_IMPORT_CHECK_*', async () => {
    const dir = makeImportProject();
    const envLog = path.join(dir, 'child-env.jsonl');
    const env = {
      ENV_LOG: envLog,
      WALLET_PRIVATE_KEY: 'secret-wallet-key',
      GITHUB_TOKEN: 'secret-token',
      GIT_DIR: '/tmp/fake-git-dir',
      npm_config_prefer_online: 'true',
      DACS_BUYER_APPROVAL_RECORD: '{"secret":1}',
      DACS_IMPORT_CHECK_CANDIDATE_DIR: '/tmp/stray-candidate',
    };
    await assertImportRun(dir, { env, checker: 'pass', imports: 'pass', steps: ALL_STEPS, label: 'allowlisted env' });
    const entries = readFileSync(envLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.ok(entries.length >= ALL_STEPS.length + 4);
    for (const { step, env: seen } of entries) {
      for (const forbidden of ['WALLET_PRIVATE_KEY', 'GITHUB_TOKEN', 'GIT_DIR', 'npm_config_prefer_online', 'DACS_BUYER_APPROVAL_RECORD', 'DACS_IMPORT_CHECK_CANDIDATE_DIR']) {
        assert.equal(seen[forbidden], undefined, `${step} must not see ${forbidden}`);
      }
    }
    const gitSeen = entries.find(({ step }) => step === 'git')?.env;
    assert.equal(gitSeen?.GIT_NO_REPLACE_OBJECTS, '1');
    assert.equal(gitSeen?.GIT_NO_LAZY_FETCH, '1');
    assert.equal(gitSeen?.GIT_TERMINAL_PROMPT, '0');
    assert.equal(gitSeen?.LC_ALL, 'C');
  });

  await Promise.all(running);
});

test('a temporary folder whose path holds a newline is refused before the private list is written', async () => {
  const base = makeTempDir('nl-parent');
  const nlDir = path.join(base, 'line\nbreak');
  mkdirSync(nlDir);
  const dir = makeImportProject();
  await assertImportRun(dir, { env: { TMPDIR: nlDir }, checker: NO_SETUP, imports: NO_SETUP, steps: ['git'], label: 'newline in TMPDIR' });
});
