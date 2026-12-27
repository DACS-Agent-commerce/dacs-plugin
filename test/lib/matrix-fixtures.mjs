import { execFile, spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { REPO_ROOT, makeTempDir } from './gate-fixtures.mjs';
import { makeJobCheckout, replaceOnce } from './workflow-fixtures.mjs';

export const RUNNER = 'scripts/ci/test-all.mjs';
export const RESULT_PREFIX = 'test-all: ';
const HANG_LIMIT_MS = 60_000;
const FIXTURE_COMMIT = 'a'.repeat(40);

/** The two rows of the import check as `npm run test:all` must hold them once they are delivered. */
export const IMPORT_ROWS = [
  { suite: 'Checker regression suite', directory: 'stdio-mcp', prepare: 'import-check', commands: ['npm run test:thin-plugin'], runtimes: ['22.23.3'] },
  {
    suite: 'W-6 import check, both plugins', directory: '.', prepare: 'import-check', runtimes: ['22.23.3'],
    commands: [
      'node scripts/ci/import-check.mjs prepare --plugin http-mcp', 'node scripts/ci/import-check.mjs prepare --plugin stdio', 'node scripts/ci/import-check.mjs check --plugin http-mcp',
      'node scripts/ci/import-check.mjs check --plugin stdio', 'node scripts/ci/import-check.mjs finalize', 'node --test test/ci/import-check-real-graph.mjs',
    ],
  },
];

const FIXTURE_CONFIG_KEYS = new Set(['ORDER_LOG', 'CI_LOG', 'FAIL_AT', 'HANG_AT', 'IMPORT_LOG', 'IMPORT_FAULTS', 'IMPORT_TREES', 'IMPORT_REPORTS', 'HEAD_ANSWER', 'HEAD_STATUS', 'ENV_LOG']);

/** Writes fixture-only settings to `<dir>/fixture-config.json` and returns the remaining caller env vars. */
export function writeFixtureConfig(dir, env = {}) {
  const file = path.join(dir, 'fixture-config.json');
  const existing = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const config = { ORDER_LOG: path.join(dir, 'order.log'), CI_LOG: path.join(dir, 'ci.log'), IMPORT_LOG: path.join(dir, 'import.log'), IMPORT_FAULTS: '{}', ...existing };
  const rest = {};
  for (const [key, value] of Object.entries(env)) {
    if (FIXTURE_CONFIG_KEYS.has(key)) config[key] = value;
    else rest[key] = value;
  }
  writeFileSync(file, JSON.stringify(config));
  return rest;
}

/** A stand-in suite: records its name in ORDER_LOG and the CI value it saw in CI_LOG, fails when FAIL_AT names it, and prints its pid then waits when HANG_AT names it. */
const STUB_SUITE = `import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfgPath = path.join(root, 'fixture-config.json');
const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) : { ORDER_LOG: path.join(root, 'order.log'), CI_LOG: path.join(root, 'ci.log') };
const name = process.argv[2] ?? 'root';
appendFileSync(cfg.ORDER_LOG, name + '\\n');
appendFileSync(cfg.CI_LOG, name + '=' + process.env.CI + '\\n');
if (cfg.ENV_LOG) appendFileSync(cfg.ENV_LOG, JSON.stringify({ step: name, env: process.env }) + '\\n');
if (cfg.FAIL_AT === name) process.exit(1);
if (cfg.HANG_AT === name) {
  console.log('hang-pid ' + process.pid);
  setTimeout(() => {}, ${HANG_LIMIT_MS});
}
`;

/** Replaces the suites of the three rows that install nothing by stand-ins: a root test file, and scripts of the http-mcp and stdio manifests. */
export function plantSuites({ dir, editJson }) {
  for (const file of ['test/stub.test.mjs', 'http-mcp/stub-suite.mjs', 'stdio-mcp/stub-suite.mjs']) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), STUB_SUITE);
  }
  editJson('http-mcp', 'package.json', (manifest) => { manifest.scripts = { 'test:ci': 'node stub-suite.mjs http-mcp' }; });
  editJson('stdio-mcp', 'package.json', (manifest) => {
    manifest.scripts = { ...manifest.scripts, typecheck: 'node stub-suite.mjs stdio-typecheck', test: 'node stub-suite.mjs stdio-test', 'test:thin-plugin': 'node stub-suite.mjs stdio-thin-plugin' };
  });
}

/** A temporary project holding the repository's real scripts, root package.json (so its real `test` and `test:all` scripts) and manifests, with stand-in suites. */
export const makeMatrixProject = () => makeJobCheckout(plantSuites);

/** What every stand-in of the import check does first: log its step, check the run's inputs, then exit, kill itself or wait as IMPORT_FAULTS says for that step. */
const stepModule = (dir) => `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const cfg = JSON.parse(readFileSync(path.join(${JSON.stringify(dir)}, 'fixture-config.json'), 'utf8'));
const { DACS_IMPORT_CHECK_RUN_ROOT: root = '', DACS_IMPORT_CHECK_MODE: mode, DACS_IMPORT_CHECK_TARGET_COMMIT: commit, DACS_IMPORT_CHECK_PRIVATE_LIST: list, CI } = process.env;
const { IMPORT_LOG, IMPORT_FAULTS, IMPORT_TREES, IMPORT_REPORTS, ENV_LOG } = cfg;
export const runRoot = root;
export const faults = JSON.parse(IMPORT_FAULTS ?? '{}');
export const trees = IMPORT_TREES;
export const reports = IMPORT_REPORTS;
export const stop = (why) => { appendFileSync(IMPORT_LOG, why + '\\n'); process.exit(9); };
export function step(name) {
  appendFileSync(IMPORT_LOG, name + '\\n');
  if (ENV_LOG) appendFileSync(ENV_LOG, JSON.stringify({ step: name, env: process.env }) + '\\n');
  if (CI !== 'true' || mode !== 'published' || commit !== '${FIXTURE_COMMIT}' || !path.isAbsolute(root) || list !== path.join(root, 'private-list.txt')) stop('unbound');
  if (readFileSync(list, 'utf8') !== [${JSON.stringify(dir)}, root, 'import-check-fixture-' + commit, ''].join('\\n')) stop('other list');
  appendFileSync(IMPORT_LOG + '.roots', root + '\\n');
  const fault = faults[name];
  if (fault === 'hang') {
    writeFileSync(IMPORT_LOG + '.pid', String(process.pid));
    setTimeout(() => {}, ${HANG_LIMIT_MS});
  } else if (typeof fault === 'string') process.kill(process.pid, fault);
  else if (fault) process.exit(fault);
}
`;

/** Stands in for the wrapper: a preparation makes the prepared tree (a copy of the one below IMPORT_TREES, if set), and finalize writes the reports of IMPORT_REPORTS, if set. */
const WRAPPER = `import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { faults, reports as IMPORT_REPORTS, runRoot, step, trees as IMPORT_TREES } from './stand-in.mjs';
const [command, ...flags] = process.argv.slice(2);
step([command, ...flags].join(' ').replace('--plugin ', ''));
if (command === 'prepare') {
  const tree = path.join(flags[1], 'preparation', 'source');
  const plugin = path.join(runRoot, tree, flags[1] === 'stdio' ? 'stdio-mcp' : 'http-mcp');
  if (IMPORT_TREES) cpSync(path.join(IMPORT_TREES, tree), path.join(runRoot, tree), { recursive: true });
  else mkdirSync(plugin, { recursive: true });
  if (flags[1] === 'stdio') writeFileSync(path.join(plugin, 'package.json'), JSON.stringify({ scripts: faults['suite script'] ? {} : { 'test:thin-plugin': 'node ' + path.resolve('scripts/ci/suite.mjs') } }));
}
if (command === 'finalize' && IMPORT_REPORTS) cpSync(IMPORT_REPORTS, runRoot, { recursive: true });
`;
const SUITE = `import path from 'node:path';
import { runRoot, step, stop } from './stand-in.mjs';
step('suite');
if (process.cwd() !== path.join(runRoot, 'stdio', 'preparation', 'source', 'stdio-mcp')) stop('other folder');
`;
const PROBE = `import { existsSync } from 'node:fs';
import path from 'node:path';
import { runRoot, step, stop } from './stand-in.mjs';
step('probe');
const [http, stdio] = [path.join(runRoot, 'http-mcp', 'preparation', 'source'), path.join(runRoot, 'stdio', 'preparation', 'source', 'stdio-mcp')];
if (process.argv.slice(2).join(' ') !== ['--http-root', http, '--stdio-root', stdio, '--fixtures', 'test/fixtures/import-check-capability'].join(' ')) stop('other arguments');
if (!existsSync(path.join(http, 'http-mcp')) || !existsSync(stdio)) stop('partial tree');
`;
const GRAPH = "import { step } from '../../scripts/ci/stand-in.mjs';\nstep('graph');\n";
const verifierSentinel = (dir) => `import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
const { IMPORT_LOG } = JSON.parse(readFileSync(path.join(${JSON.stringify(dir)}, 'fixture-config.json'), 'utf8'));
appendFileSync(IMPORT_LOG, 'buyer verifier\\n');
process.exit(1);
`;
/** Answers only the commit lookup, from the checkout; HEAD_ANSWER and HEAD_STATUS change the answer. Every other query is refused, as outside a repository. */
const gitStandInMain = (dir) => `const { appendFileSync, readFileSync } = require('node:fs');
const path = require('node:path');
if (process.argv.slice(2).join(' ') !== 'rev-parse --verify HEAD^{commit}') process.exit(128);
const cfg = JSON.parse(readFileSync(path.join(${JSON.stringify(dir)}, 'fixture-config.json'), 'utf8'));
appendFileSync(cfg.IMPORT_LOG, 'git\\n');
if (cfg.ENV_LOG) appendFileSync(cfg.ENV_LOG, JSON.stringify({ step: 'git', env: process.env }) + '\\n');
if (process.cwd() !== ${JSON.stringify(dir)}) process.exit(9);
const answer = cfg.HEAD_ANSWER === undefined ? '${FIXTURE_COMMIT}\\n' : cfg.HEAD_ANSWER.replaceAll('\\\\n', '\\n');
process.stdout.write(answer);
process.exit(Number(cfg.HEAD_STATUS ?? 0));
`;
const gitStandIn = (dir) => `#!/bin/sh
exec '${process.execPath}' '${path.join(dir, 'stand-in-bin', 'git-main.cjs')}' "$@"
`;

/** Writes `text` to the new executable file `file`. */
export function writeExecutable(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  chmodSync(file, 0o755);
}

/**
 * A matrix project with offline stand-ins for git and for everything the import rows start; `delivered` also puts the delivered form
 * of both rows into its copy of the runner. Its buyer verifier only logs that it was called.
 */
export function makeImportProject({ delivered = true } = {}) {
  const dir = makeMatrixProject();
  const files = { 'scripts/ci/stand-in.mjs': stepModule(dir), 'scripts/ci/import-check.mjs': WRAPPER, 'scripts/ci/suite.mjs': SUITE, 'scripts/ci/import-check-capability.mjs': PROBE, 'scripts/ci/verify-buyer-archives.mjs': verifierSentinel(dir), 'test/ci/import-check-real-graph.mjs': GRAPH };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  }
  writeExecutable(path.join(dir, 'stand-in-bin', 'git'), gitStandIn(dir));
  writeFileSync(path.join(dir, 'stand-in-bin', 'git-main.cjs'), gitStandInMain(dir));
  cpSync(path.join(REPO_ROOT, 'public-gate.config.json'), path.join(dir, 'public-gate.config.json'));
  if (delivered) for (const row of IMPORT_ROWS) replaceOnce(dir, RUNNER, `{ suite: '${row.suite}', pending: 'P50' }`, JSON.stringify(row));
  return dir;
}

const linesOf = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
export const suitesRun = (dir) => linesOf(path.join(dir, 'order.log'));
export const ciSeenBySuites = (dir) => linesOf(path.join(dir, 'ci.log'));
/** The steps of the import check that ran, in order, and the run root each of them was given. */
export const importSteps = (dir) => linesOf(path.join(dir, 'import.log'));
export const importRoots = (dir) => linesOf(path.join(dir, 'import.log.roots'));

/** The caller's environment without this repository's own inputs and without the outer test runner's channel, which a nested `node --test` would report to instead of running its files. */
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:DACS_|NODE_TEST_CONTEXT$|NODE_PATH$)/.test(name)));
/** The environment of a run in the project `dir`: its logs, an existing file as the browser, and its stand-in commands first on PATH. */
export const projectEnvironment = (dir, env = {}) => ({
  ...CLEAN_ENV, ORDER_LOG: path.join(dir, 'order.log'), CI_LOG: path.join(dir, 'ci.log'), IMPORT_LOG: path.join(dir, 'import.log'), IMPORT_FAULTS: '{}',
  DACS_TEST_CHROME: process.execPath, PATH: `${path.join(dir, 'stand-in-bin')}:${CLEAN_ENV.PATH}`, ...env,
});

/** Runs one command and resolves its { status, signal, stdout, stderr }. */
export const run = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, { ...options, encoding: 'utf8', maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
    if (error && !Number.isInteger(error.code) && !error.signal) reject(error);
    else resolve({ status: error ? error.code : 0, signal: error?.signal ?? null, stdout, stderr });
  });
});

/** Runs the project's `npm run test:all`. */
export const runTestAll = (dir, env = {}) => run('npm', ['run', 'test:all', '--silent'], { cwd: dir, env: projectEnvironment(dir, writeFixtureConfig(dir, env)) });
export const resultsOf = (stdout) => stdout.split('\n').filter((line) => line.startsWith(RESULT_PREFIX)).map((line) => line.slice(RESULT_PREFIX.length));

export function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

/** Starts the project's runner, waits until a stand-in writes its pid to `pidFile`, then sends `signal` to the runner alone. Resolves { pid, status, stdout }. */
export async function interruptRunner(dir, { env = {}, pidFile, signal }) {
  const child = spawn(process.execPath, [path.join(dir, RUNNER)], { cwd: dir, env: writeFixtureConfig(dir, env), stdio: ['ignore', 'pipe', 'inherit'] });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  while (child.exitCode === null && !linesOf(pidFile).length) await sleep(20);
  if (child.exitCode !== null) throw new Error(`the runner ended before the stand-in waited: ${stdout}`);
  child.kill(signal);
  const status = await closed;
  return { pid: Number(linesOf(pidFile)[0]), status, stdout };
}

/** A new folder holding what a finished run's `finalize` writes: the final report of both plugins. */
export function writeReports(reports) {
  const dir = makeTempDir('import-reports');
  for (const [plugin, report] of Object.entries(reports)) writeFileSync(path.join(dir, `import-check-${plugin}.json`), JSON.stringify(report));
  return dir;
}
