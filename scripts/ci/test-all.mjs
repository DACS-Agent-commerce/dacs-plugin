import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { isolatedNpmEnv } from '../../http-mcp/scripts/candidate-archives.mjs';
import { KILL_GRACE_MS } from '../lib/run-bounded.mjs';
import { compareText, loadConfig } from '../public-gate/gate.mjs';
import { gitEnvironment } from '../public-gate/objects.mjs';
import { writeRecord } from '../public-gate/redact.mjs';
import { repositoryRoots } from '../public-gate/rules-private.mjs';
import { candidateArchiveName, neededSdkArchiveRecords } from './sdk-input.mjs';

const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIRECTORY, '..', '..');
const SDK_INPUT = path.join(SCRIPT_DIRECTORY, 'sdk-input.mjs');
const BUYER_VERIFIER = path.join(SCRIPT_DIRECTORY, 'verify-buyer-archives.mjs');
const STDIO_ROOT = path.join(REPO_ROOT, 'stdio-mcp');
const BUYER_ROOTS = ['stdio-mcp', 'stdio-mcp/buyer'];
/** Each result line is built only from the fixed suite names, results and causes below, so it carries nothing from the checkout. */
const RESULT_PREFIX = 'test-all: ';
const RESULT_ROUTE = 'test-all.stdout';
/** Exit statuses, as sdk-input's: 1 for a failure, 2 for what could not be verified. */
const EXIT = { pass: 0, fail: 1, unverifiable: 2 };
const SDK_INPUT_EXIT = { refused: 1, unavailable: 2 };
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 };
/** The most a child may print where its output is read: git's answer is one full commit id and a line feed. */
const MAX_COMMIT_BYTES = 41;
const MAX_RECEIPT_BYTES = 65_536;
const MAX_RECORD_BYTES = 16_384;
const MAX_LIST_BYTES = 65_536;
const GIT_DEADLINE_MS = 30_000;
const VERIFY_DEADLINE_MS = 60_000;
const STEP_DEADLINE_MS = 300_000;
const CHILD_DEADLINE_MS = 600_000;
const MINUTE_MS = 60_000;

/** Per-row command deadline in ms, never shorter than the timeout-minutes limit of the row's Actions job. */
export const ROW_DEADLINES_MS = Object.freeze({
  'Root gate, lib and CI tests': 20 * MINUTE_MS,
  'http-mcp, browser files included': 180 * MINUTE_MS,
  'stdio typecheck and unit tests': 20 * MINUTE_MS,
  'Checker regression suite': 40 * MINUTE_MS,
  'W-6 import check, both plugins': 40 * MINUTE_MS,
  'Buyer execution suite': 45 * MINUTE_MS,
  'Buyer runtime refusal on the floor': 25 * MINUTE_MS,
});

function rowDeadlineMs(suite) {
  const limit = ROW_DEADLINES_MS[suite];
  if (!Number.isFinite(limit) || limit <= 0) throw new Error(`missing deadline for ${suite}`);
  return limit;
}

/**
 * The rows of the command matrix in README.md, in its order. A delivered row names the directory it runs in, the SDK input
 * preparation `sdk-input` validates for it, its commands and the runtimes its job runs on (`needsBrowser` marks a suite whose
 * browser files skip without a browser); a pending row names the card that delivers it and starts nothing. The README's rows are
 * checked against this list in test/ci/matrix.test.mjs. The checker, import-check and buyer rows have runners of their own, which
 * accept only the delivered forms below.
 */
export const MATRIX = [
  { suite: 'Root gate, lib and CI tests', directory: '.', prepare: 'root', commands: ['npm test'], runtimes: ['22.23.3'] },
  { suite: 'http-mcp, browser files included', directory: 'http-mcp', prepare: 'http-mcp', commands: ['npm run test:ci'], runtimes: ['22.23.3'], needsBrowser: true },
  { suite: 'stdio typecheck and unit tests', directory: 'stdio-mcp', prepare: 'stdio', commands: ['npm run typecheck', 'npm test', 'npm run test:thin-plugin'], runtimes: ['20.19.0', '22.23.3'] },
  { suite: 'Checker regression suite', pending: 'P50' },
  { suite: 'W-6 import check, both plugins', pending: 'P50' },
  { suite: 'Buyer execution suite', pending: 'P54c2d' },
  { suite: 'Buyer runtime refusal on the floor', pending: 'P49e' },
];

/** The one delivered form of each row with a runner of its own. A row that differs from it in any field starts nothing. */
const CHECKER_ROW = { suite: 'Checker regression suite', directory: 'stdio-mcp', prepare: 'import-check', commands: ['npm run test:thin-plugin'], runtimes: ['22.23.3'] };
const IMPORT_ROW = {
  suite: 'W-6 import check, both plugins', directory: '.', prepare: 'import-check', runtimes: ['22.23.3'],
  commands: [
    'node scripts/ci/import-check.mjs prepare --plugin http-mcp', 'node scripts/ci/import-check.mjs prepare --plugin stdio',
    'node scripts/ci/import-check.mjs check --plugin http-mcp', 'node scripts/ci/import-check.mjs check --plugin stdio',
    'node scripts/ci/import-check.mjs finalize', 'node --test test/ci/import-check-real-graph.mjs',
  ],
};
const BUYER_ROW = { suite: 'Buyer execution suite', directory: 'stdio-mcp', prepare: 'buyer', commands: ['npm run test:buyer:expected', 'npm run test:buyer:installed'], runtimes: ['22.23.3'] };

const outcome = (result, cause) => ({ result, cause });
/** True only when a child process exited 0 without hitting its deadline or failing to spawn. */
const commandPassed = (run) => Boolean(run) && !run.spawnFailed && !run.timedOut && run.status === 0;
function exitCause({ status, signal, spawnFailed, timedOut }) {
  if (spawnFailed) return 'spawn-failed';
  if (timedOut) return 'timeout';
  return signal ? `signal-${signal}` : `exit-${status}`;
}

/** The child in progress, and the signal that interrupted this run, if one did. */
let running = null;
let interrupted = null;

function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch { /* the group is already gone */ }
}

function groupAlive(child) {
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** Stops the child in progress, with its whole process group: SIGTERM now, SIGKILL after the grace period even if the direct child already closed. */
function stopChild(graceMs = KILL_GRACE_MS) {
  running?.stop(graceMs);
}

function stopRunning(signal) {
  interrupted ??= signal;
  stopChild();
}

/** Safe environment variables inherited by child processes; secrets, GIT_*, npm_config_*, DACS_IMPORT_CHECK_* and DACS_BUYER_APPROVAL_RECORD are excluded. */
const ALLOWED_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ',
  'TMPDIR', 'TEMP', 'TMP', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
  'NODE_OPTIONS', 'NODE_DISABLE_COMPILE_CACHE', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NO_COLOR', 'FORCE_COLOR',
  'GITLEAKS_BIN', 'DACS_TEST_CHROME', 'DACS_TEST_NODE_20_19_0',
]);
const GIT_HELPER_KEYS = new Set(['GIT_NO_REPLACE_OBJECTS', 'GIT_NO_LAZY_FETCH', 'GIT_TERMINAL_PROMPT', 'LC_ALL']);

const allowedEnv = (source = process.env) => Object.fromEntries(
  Object.entries(source).filter(([name, value]) => value !== undefined && ALLOWED_ENV.has(name)),
);

/** Safe git overrides from the shared gitEnvironment() helper, without caller secrets or external GIT_* variables. */
function gitHelperEnv() {
  return Object.fromEntries(Object.entries(gitEnvironment()).filter(([name]) => GIT_HELPER_KEYS.has(name)));
}

/** Safe npm config overrides from the shared isolatedNpmEnv() helper, without caller secrets or external npm_config_* variables. */
function npmHelperEnv(work, { cache, ignoreScripts = true, created = null } = {}) {
  const helper = isolatedNpmEnv(work);
  if (created) {
    for (const file of [helper.npm_config_userconfig, helper.npm_config_globalconfig]) {
      if (!created.includes(file)) created.push(file);
    }
  }
  const config = Object.fromEntries(Object.entries(helper).filter(([name]) => /^npm_config_/i.test(name)));
  if (cache) config.npm_config_cache = cache;
  if (!ignoreScripts) delete config.npm_config_ignore_scripts;
  return config;
}

/**
 * Runs `command` in `cwd` in its own process group with this process's output, an allowlisted environment, `env` added and CI set, as in Actions. With
 * `captureBytes` its stdout is not shown but returned as `captured`; one byte more, or a read error, stops the group and gives
 * `captureFailed` instead. A child that does not finish within `deadlineMs` is stopped with its group and gives `timedOut`.
 * Resolves { status, signal } with these, { spawnFailed }, or {} when this run was interrupted before the start; never rejects.
 */
async function runInGroup(command, args, cwd, { env = {}, captureBytes = 0, deadlineMs = CHILD_DEADLINE_MS, graceMs = KILL_GRACE_MS } = {}) {
  if (interrupted) return {};
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: ['inherit', captureBytes ? 'pipe' : 'inherit', 'inherit'], detached: true, env: { ...allowedEnv(), ...env, CI: 'true' } });
    let captured = Buffer.alloc(0);
    let timedOut = false;
    let stopped = false;
    let killed = false;
    let closed = false;
    let closeResult = null;
    let deadlineTimer = null;
    let killTimer = null;
    const clearDeadline = () => {
      if (deadlineTimer !== null) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
    };
    const finish = () => {
      if (closed && (!stopped || killed)) resolve(closeResult);
    };
    const stop = (ms = graceMs) => {
      if (stopped) return;
      stopped = true;
      signalGroup(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        signalGroup(child, 'SIGKILL');
        killed = true;
        finish();
      }, ms);
    };
    running = { child, stop };
    if (deadlineMs > 0) {
      deadlineTimer = setTimeout(() => {
        timedOut = true;
        stop(graceMs);
      }, deadlineMs);
    }
    const refuseOutput = () => {
      if (captured === null) return;
      captured = null;
      stop(graceMs);
    };
    child.stdout?.on('data', (chunk) => {
      if (captured === null) return;
      captured = Buffer.concat([captured, chunk]);
      if (captured.length > captureBytes) refuseOutput();
    });
    child.stdout?.on('error', refuseOutput);
    child.once('error', () => {
      clearDeadline();
      if (killTimer !== null) clearTimeout(killTimer);
      running = null;
      resolve({ spawnFailed: true });
    });
    child.once('close', (status, signal) => {
      clearDeadline();
      running = null;
      closed = true;
      const output = captured === null ? { captureFailed: true } : { captured };
      closeResult = { status: timedOut ? null : status, signal, ...(timedOut ? { timedOut: true } : {}), ...(captureBytes ? output : {}) };
      if (stopped) {
        if (!groupAlive(child)) {
          clearTimeout(killTimer);
          killed = true;
        }
      } else {
        signalGroup(child, 'SIGKILL');
      }
      finish();
    });
  });
}

/** Runs one command line of a row. `node` is this process's own, so a row is credited for the runtime it ran on. */
function runCommand(command, cwd, options) {
  const [file, ...args] = command.split(' ');
  return runInGroup(file === 'node' ? process.execPath : file, args, cwd, options);
}

const nodeMajor = (version) => version.split('.')[0];

/** The first runtime of the row's job whose Node major version this run is not on, or null: a row is credited only when every leg of its job ran. */
function runtimeNotRun(runtimes) {
  return runtimes.find((version) => nodeMajor(version) !== nodeMajor(process.versions.node)) ?? null;
}

/** The outcome of a row whose every step passed: a pass only when this run is on every runtime of the row's job. */
function creditFor(runtimes) {
  const missingRuntime = runtimeNotRun(runtimes);
  return missingRuntime ? outcome('unverifiable', `runtime-${missingRuntime}-not-run`) : outcome('pass');
}

/** The outcome that a finished `sdk-input` check stops a row with, or null when it passed. */
function sdkInputStop(validation) {
  if (validation.status === 0) return null;
  if (validation.status === SDK_INPUT_EXIT.unavailable) return outcome('unverifiable', 'sdk-input-unavailable');
  if (validation.status === SDK_INPUT_EXIT.refused) return outcome('fail', 'sdk-input-refused');
  return outcome('fail', `sdk-input-${exitCause(validation)}`);
}

/** The cause that stops a browser suite before it starts: DACS_TEST_CHROME must name an existing file, as the workflow's step sets it; else null. */
function browserCause() {
  const browser = process.env.DACS_TEST_CHROME;
  if (!browser) return 'browser-unset';
  return existsSync(browser) ? null : 'browser-absent';
}

/**
 * Runs one delivered row: the suite must be present, its browser (if it needs one) and its SDK input available before any of its
 * commands runs. A row whose commands all pass is a pass only when this run is on every runtime of the row's job.
 */
async function runDeliveredRow({ suite, directory, prepare, commands, runtimes, needsBrowser = false }) {
  const cwd = path.join(REPO_ROOT, directory);
  if (!existsSync(path.join(cwd, 'package.json'))) return outcome('unverifiable', 'suite-absent');
  const missingBrowser = needsBrowser ? browserCause() : null;
  if (missingBrowser) return outcome('unverifiable', missingBrowser);
  const refused = sdkInputStop(await runInGroup(process.execPath, [SDK_INPUT, '--prepare', prepare], cwd));
  if (refused) return refused;
  const deadlineMs = rowDeadlineMs(suite);
  for (const command of commands) {
    const run = await runCommand(command, cwd, { deadlineMs });
    if (!commandPassed(run)) return outcome('fail', exitCause(run));
  }
  return creditFor(runtimes);
}

/** Creates a new private folder for one run, outside every folder of this repository. Throws when it cannot. */
function makeRunFolder(prefix) {
  const parent = realpathSync.native(tmpdir());
  const isInside = (root) => parent === root || parent.startsWith(root + path.sep);
  if (repositoryRoots(REPO_ROOT, loadConfig().limits).some(isInside)) throw new Error('the temporary folder is inside the repository');
  return mkdtempSync(path.join(parent, prefix));
}

/** Removes a file or folder this run created. One that cannot be removed changes no result. */
function discard(target) {
  try {
    rmSync(target, { recursive: true, force: true });
  } catch { /* it stays in the temporary folder */ }
}

/** True when the package in `directory` has every one of these scripts. */
function hasScripts(directory, names) {
  try {
    const { scripts } = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8'));
    return names.every((name) => typeof scripts[name] === 'string');
  } catch {
    return false;
  }
}

/** Creates the run root and its private list for the commit checked out here, and keeps the wrapper's inputs in `run`. Returns null, or the outcome that stops both import rows. */
async function openImportRun(run) {
  if (!existsSync(path.join(STDIO_ROOT, 'package.json'))) return outcome('unverifiable', 'suite-absent');
  const unavailable = outcome('unverifiable', 'import-check-setup-unavailable');
  try {
    run.root = makeRunFolder('import-check-');
    const head = await runInGroup('git', ['rev-parse', '--verify', 'HEAD^{commit}'], REPO_ROOT, { env: gitHelperEnv(), captureBytes: MAX_COMMIT_BYTES, deadlineMs: GIT_DEADLINE_MS });
    const commit = head.status === 0 && /^([0-9a-f]{40})\n$/.exec(head.captured?.toString('latin1') ?? '')?.[1];
    if (!commit) return unavailable;
    const entries = [REPO_ROOT, run.root, `import-check-fixture-${commit}`];
    const list = entries.map((entry) => `${entry}\n`).join('');
    if (entries.some((entry) => /[\r\n]|^\s|\s$/.test(entry)) || Buffer.byteLength(list) > MAX_LIST_BYTES) return unavailable;
    const listFile = path.join(run.root, 'private-list.txt');
    writeFileSync(listFile, list, { flag: 'wx', mode: 0o600 });
    run.env = { DACS_IMPORT_CHECK_RUN_ROOT: run.root, DACS_IMPORT_CHECK_MODE: 'published', DACS_IMPORT_CHECK_TARGET_COMMIT: commit, DACS_IMPORT_CHECK_PRIVATE_LIST: listFile };
    return null;
  } catch {
    return unavailable;
  }
}

/** The outcome that these finished preparations stop a row with, a refusal first, or null when all of them passed. */
function preparationStop(preparations) {
  if (preparations.some(({ status }) => status === 1)) return outcome('fail', 'import-check-preparation-refused');
  return preparations.every(({ status }) => status === 0) ? null : outcome('unverifiable', 'import-check-preparation-unavailable');
}

/** Prepares both plugins, the second even when the first fails, then runs the checker's own suite in the prepared stdio tree. */
async function runCheckerSuite(run) {
  const [prepareHttp, prepareStdio] = IMPORT_ROW.commands;
  const deadlineMs = rowDeadlineMs(CHECKER_ROW.suite);
  const options = { env: run.env, deadlineMs };
  run.preparations = [await runCommand(prepareHttp, REPO_ROOT, options), await runCommand(prepareStdio, REPO_ROOT, options)];
  const stopped = preparationStop([run.preparations[1]]);
  if (stopped) return stopped;
  const prepared = path.join(run.root, 'stdio', 'preparation', 'source', 'stdio-mcp');
  if (!hasScripts(prepared, ['test:thin-plugin'])) return outcome('unverifiable', 'suite-absent');
  const suite = await runCommand(CHECKER_ROW.commands[0], prepared, { env: { ...run.env, ...npmHelperEnv(run.root, { ignoreScripts: false }) }, deadlineMs });
  return commandPassed(suite) ? creditFor(CHECKER_ROW.runtimes) : outcome('fail', exitCause(suite));
}

/** Scans both prepared plugins with a checker that has just told a forbidden import from an allowed one, then closes the run, which it does after any failure too. */
async function runImportCheck(run) {
  const [, , checkHttp, checkStdio, finalize, graph] = IMPORT_ROW.commands;
  const options = { env: run.env, deadlineMs: rowDeadlineMs(IMPORT_ROW.suite) };
  const unprepared = preparationStop(run.preparations);
  const probe = unprepared ? null : await runInGroup(process.execPath, [
    'scripts/ci/import-check-capability.mjs', '--http-root', path.join(run.root, 'http-mcp', 'preparation', 'source'),
    '--stdio-root', path.join(run.root, 'stdio', 'preparation', 'source', 'stdio-mcp'), '--fixtures', 'test/fixtures/import-check-capability',
  ], REPO_ROOT, { ...options, deadlineMs: STEP_DEADLINE_MS });
  const scans = probe?.status === 0 ? [await runCommand(checkHttp, REPO_ROOT, options), await runCommand(checkStdio, REPO_ROOT, options)] : [];
  const closed = await runCommand(finalize, REPO_ROOT, options);
  const accepted = await runCommand(graph, REPO_ROOT, options);
  if (unprepared) return unprepared;
  if (probe.status !== 0) return outcome('unverifiable', 'import-check-capability-unavailable');
  if ([...scans, closed].some(({ status }) => status === 1)) return outcome('fail', 'exit-1');
  if (scans.some(({ status }) => status !== 0)) return outcome('unverifiable', 'import-check-scan-unavailable');
  if (closed.status !== 0) return outcome('unverifiable', 'import-check-finalize-unavailable');
  return accepted.status === 0 ? creditFor(IMPORT_ROW.runtimes) : outcome('fail', 'import-check-graph-failed');
}

/** Runs one of the two rows that share the import run `run`: the checker row opens and prepares it, the import row right after it uses and closes it. */
async function runImportRow(row, run) {
  const isChecker = row.suite === CHECKER_ROW.suite;
  const isInTurn = run.next === row.suite && isDeepStrictEqual(row, isChecker ? CHECKER_ROW : IMPORT_ROW);
  run.next = isInTurn && isChecker ? IMPORT_ROW.suite : null;
  if (!isInTurn) return outcome('fail', 'import-check-row-invalid');
  if (isChecker) run.stopped = await openImportRun(run);
  if (run.stopped) return run.stopped;
  return isChecker ? runCheckerSuite(run) : runImportCheck(run);
}

/**
 * Returns the SDK archives that the buyer locks name, one per package in name order, when `receipt` is exactly the verifier's line for
 * them and `candidateDir` holds exactly their files; else null. Two copies of a package that differ give null too.
 */
async function receivedArchives(receipt, record, candidateDir) {
  const locked = new Map();
  for (const found of await neededSdkArchiveRecords({ prepare: 'buyer', repo: REPO_ROOT })) {
    if (!isDeepStrictEqual(locked.get(found.name) ?? found, found)) return null;
    locked.set(found.name, found);
  }
  const archives = [...locked.values()].sort((first, second) => compareText(first.name, second.name));
  const rows = archives.map(({ name, version, integrity }) => ({ name, version, sha512: Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex') }));
  const line = JSON.stringify({ revision: JSON.parse(record).revision, candidateDir, archives: rows });
  const files = readdirSync(candidateDir, { withFileTypes: true });
  const isExact = [line, `${line}\n`].some((text) => receipt.equals(Buffer.from(text)));
  const isComplete = archives.length > 0 && files.every((file) => file.isFile()) && isDeepStrictEqual(files.map(({ name }) => name).sort(), archives.map(candidateArchiveName).sort());
  return isExact && isComplete ? archives : null;
}

/** Runs these npm calls, each as [directory, ...arguments], until one fails. Returns that failure's outcome, or null. */
async function runNpm(calls, env, deadlineMs = CHILD_DEADLINE_MS) {
  for (const [directory, ...args] of calls) {
    const run = await runInGroup('npm', args, path.join(REPO_ROOT, directory), { env, deadlineMs });
    if (!commandPassed(run)) return outcome('fail', exitCause(run));
  }
  return null;
}

/** Verifies the archives once, installs both buyer roots from them, builds stdio from nothing and runs the buyer's commands. Returns the row's outcome. */
async function runVerifiedBuyer({ record, approval, candidateDir, cache, temporary, folder, created }) {
  const verify = await runInGroup(process.execPath, [BUYER_VERIFIER, '--approval-record', approval, '--repo', REPO_ROOT, '--candidate-dir', candidateDir], REPO_ROOT, { captureBytes: MAX_RECEIPT_BYTES, deadlineMs: VERIFY_DEADLINE_MS });
  if (verify.captureFailed) return outcome('unverifiable', 'buyer-verify-receipt');
  // Each exit has one stop of its own, so that a test can remove the one for exit 1 and see a later step start.
  if (verify.status === 1) return outcome('fail', 'buyer-verify-refused');
  if (verify.status === 2) return outcome('unverifiable', 'buyer-verify-unavailable');
  if (![0, 1].includes(verify.status)) return outcome('fail', `buyer-verify-${exitCause(verify)}`);
  const archives = await receivedArchives(verify.captured, record, candidateDir);
  if (!archives) return outcome('unverifiable', 'buyer-verify-receipt');
  const refused = sdkInputStop(await runInGroup(process.execPath, [SDK_INPUT, '--prepare', 'buyer', '--candidate-dir', candidateDir], REPO_ROOT));
  if (refused) return refused;
  const deadlineMs = rowDeadlineMs(BUYER_ROW.suite);
  // npm finds these archives only in this new cache, by the sha512 in the lock. No branch installs them from the registry.
  const installEnv = { ...npmHelperEnv(folder, { cache, ignoreScripts: true, created }), DACS_BUYER_CANDIDATE_DIR: candidateDir };
  const failed = await runNpm([
    ...archives.map((archive) => ['.', 'cache', 'add', path.join(candidateDir, candidateArchiveName(archive)), '--cache', cache]),
    ...BUYER_ROOTS.map((root) => [root, 'ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', '--cache', cache]),
  ], installEnv, deadlineMs);
  if (failed) return failed;
  rmSync(path.join(STDIO_ROOT, 'dist'), { recursive: true, force: true });
  // The buyer tests write their results file to TMPDIR.
  const runEnv = { ...npmHelperEnv(folder, { cache, ignoreScripts: false, created }), DACS_BUYER_CANDIDATE_DIR: candidateDir, DACS_BUYER_NPM_CACHE: cache, TMPDIR: temporary };
  const commands = ['npm run build', ...BUYER_ROW.commands].map((command) => ['stdio-mcp', ...command.split(' ').slice(1)]);
  return await runNpm(commands, runEnv, deadlineMs) ?? creditFor(BUYER_ROW.runtimes);
}

/**
 * Runs the buyer row. Only SDK archives that the verifier has just checked against the approval record in DACS_BUYER_APPROVAL_RECORD
 * reach npm; without a usable record nothing starts. Works in a folder of its own and removes what it created there. Returns the row's outcome.
 */
export async function runBuyerRow(row) {
  if (!isDeepStrictEqual(row, BUYER_ROW)) return outcome('fail', 'buyer-row-invalid');
  const unapproved = outcome('unverifiable', 'buyer-approval-unavailable');
  const record = process.env.DACS_BUYER_APPROVAL_RECORD ?? '';
  if (record === '' || Buffer.byteLength(record) > MAX_RECORD_BYTES) return unapproved;
  if (!existsSync(BUYER_VERIFIER)) return outcome('unverifiable', 'buyer-verify-missing');
  const scripts = ['build', 'test:buyer:expected', 'test:buyer:installed'];
  if (!hasScripts(STDIO_ROOT, scripts) || !existsSync(path.join(STDIO_ROOT, 'buyer', 'package.json'))) return outcome('unverifiable', 'suite-absent');
  const unavailable = outcome('unverifiable', 'buyer-verify-unavailable');
  if (!BUYER_ROOTS.every((root) => existsSync(path.join(REPO_ROOT, root, 'package-lock.json')))) return unavailable;
  let folder = null;
  const created = [];
  try {
    folder = makeRunFolder('buyer-');
    const [approval, candidateDir, cache, temporary] = ['buyer-approval.json', 'candidate', 'npm-cache', 'buyer-tmp'].map((name) => path.join(folder, name));
    try {
      writeFileSync(approval, record, { flag: 'wx', mode: 0o600 });
      created.push(approval);
    } catch (error) {
      if (error.code !== 'EEXIST') created.push(approval); // a copy that stopped halfway is this run's own
      return unapproved;
    }
    for (const directory of [candidateDir, cache, temporary]) {
      mkdirSync(directory, { mode: 0o700 });
      created.push(directory);
    }
    return await runVerifiedBuyer({ record, approval, candidateDir, cache, temporary, folder, created });
  } catch {
    return unavailable;
  } finally {
    created.forEach(discard);
    try {
      rmdirSync(folder);
    } catch { /* it was never created, or holds something this run did not create */ }
  }
}

/** Runs one row with the runner it needs. `importRun` is what the two import rows of one pass share. */
async function runMatrixRow(row, importRun) {
  if (row.pending !== undefined) return outcome('unverifiable', `pending-${row.pending}`);
  if (row.suite === BUYER_ROW.suite) return runBuyerRow(row);
  if ([CHECKER_ROW.suite, IMPORT_ROW.suite].includes(row.suite)) return runImportRow(row, importRun);
  return runDeliveredRow(row);
}

const describe = ({ result, cause }) => (cause ? `${result} (${cause})` : result);

/**
 * Runs the matrix in order, one row at a time, and prints `test-all: <suite>: <result>` for each row. A failing row does not stop
 * the rows after it. For the root, http-mcp and stdio rows it installs nothing: the preparation commands of the README matrix run
 * first. Resolves the exit status: 1 if any suite failed, else 2 if any row is unverifiable (an absent suite, a missing browser, an
 * unavailable input, a runtime of the row's job this run is not on, or a pending row), else 0; after SIGINT or SIGTERM it stops the
 * running suite and resolves 128 plus the signal number.
 */
async function main() {
  for (const signal of Object.keys(SIGNAL_EXIT)) process.on(signal, () => stopRunning(signal));
  const results = [];
  const importRun = { next: CHECKER_ROW.suite, root: null };
  try {
    for (const row of MATRIX) {
      if (interrupted) break;
      const rowOutcome = await runMatrixRow(row, importRun);
      if (interrupted) break;
      await writeRecord(`${RESULT_PREFIX}${row.suite}: ${describe(rowOutcome)}\n`, RESULT_ROUTE);
      results.push(rowOutcome.result);
    }
  } finally {
    if (importRun.root) discard(importRun.root);
  }
  if (interrupted) {
    await writeRecord(`${RESULT_PREFIX}interrupted by ${interrupted}\n`, RESULT_ROUTE);
    return SIGNAL_EXIT[interrupted];
  }
  if (results.includes('fail')) return EXIT.fail;
  return results.includes('unverifiable') ? EXIT.unverifiable : EXIT.pass;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main();
}
