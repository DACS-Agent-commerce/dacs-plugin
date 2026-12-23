import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { ChoiceError, parseChoice, parseFlags } from '../lib/choice.mjs';
import { KILL_GRACE_MS, runBounded } from '../lib/run-bounded.mjs';
import { loadConfig } from '../public-gate/gate.mjs';
import { decodeUtf8Strict, GateInputError, gitEnvironment } from '../public-gate/objects.mjs';
import { IMPORT_CHECK_LIMITS, privateListDigest, projectImportCheck, requireImportCheckRecord, RUN_CAUSES, writeDiagnostic, writeImportCheckFile, writeImportCheckMapping, writeRecord } from '../public-gate/redact.mjs';
import { readPrivateList, repositoryRoots } from '../public-gate/rules-private.mjs';
import { creditOf, readCheckerReport } from './checker-report.mjs';
import { checkMetadataChanges, checkSavedRecord, prepareImportInputs, verifyPreparedImportInputs } from './preparation.mjs';

const DEFAULT_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const COMMANDS = ['prepare', 'check', 'finalize'];
/** The repository folder of each `--plugin` value. */
const PLUGIN_FOLDERS = { 'http-mcp': 'http-mcp', stdio: 'stdio-mcp' };
const PLUGINS = Object.keys(PLUGIN_FOLDERS);
const REPORT_ROUTES = { 'http-mcp': 'import-check.http-report-file', stdio: 'import-check.stdio-report-file' };
const MODES = ['published', 'candidate'];
const INPUT_PREFIX = 'DACS_IMPORT_CHECK_';
const CANDIDATE_INPUTS = ['EXTERNAL_PREPARATION', 'METADATA_CHANGES', 'CANDIDATE_DIR'];
const TARGET_COMMIT = /^[0-9a-f]{40}$/;
const WRITABLE_BY_OTHERS = 0o022;
const EXIT = { prepared: 0, pass: 0, fail: 1, unverifiable: 2 };
const CHECKER_CONFIG = path.join('scripts', 'thin-plugin.config.json');
const CHECKER_DEADLINE_MS = 120_000;
const CHECKER_OUTPUT_BYTES = 4 * 1024 * 1024;
const CHECKER_FILE_BYTES = 1024 * 1024;
const CONFIG_BYTES = 256 * 1024;
const METADATA_BYTES = 64 * 1024;
const GIT_OUTPUT_BYTES = 64 * 1024;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const stateFile = (runRoot, plugin, kind) => path.join(runRoot, plugin, `${kind}-attempt.json`);
const evidenceFile = (runRoot, plugin) => path.join(runRoot, plugin, 'import-check-evidence.json');

/** Returns what `action` returns; whatever it throws becomes a GateInputError with `cause`. */
function orRefuse(cause, message, action) {
  try {
    return action();
  } catch {
    throw new GateInputError(cause, message);
  }
}

/** Reads a regular file of at most `maxBytes` without following a link. Throws the file system's error, or limit:maxBytes. */
function readBounded(file, maxBytes) {
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.size > maxBytes) throw new GateInputError('limit:maxBytes', `${file} is not a regular file of at most ${maxBytes} bytes`);
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

const parseJson = (bytes) => JSON.parse(decodeUtf8Strict(bytes) ?? '');
const readJson = (file, maxBytes) => parseJson(readBounded(file, maxBytes));
const isAbsoluteDirectory = (value) => path.isAbsolute(value) && statSync(value, { throwIfNoEntry: false })?.isDirectory() === true;

/** Returns the real path of `repo` when it is the top folder of a Git checkout. Throws repo-not-checkout-top, or runBounded's cause when git did not finish. */
async function requireCheckoutTop(repo, limits, signal) {
  const refusal = ['repo-not-checkout-top', '--repo is not the top folder of a Git checkout'];
  const directory = orRefuse(...refusal, () => realpathSync.native(repo));
  const { status, stdout } = await runBounded({ command: 'git', args: ['-C', directory, 'rev-parse', '--show-toplevel'], env: gitEnvironment(), maxOutputBytes: GIT_OUTPUT_BYTES, deadlineMs: limits.gitDeadlineMs, signal });
  const top = orRefuse(...refusal, () => realpathSync.native(stdout.toString().replace(/\n$/, '')));
  if (status !== 0 || top !== directory) throw new GateInputError(...refusal);
  return directory;
}

/** Returns the real path of an existing run root that only its owner can write and that lies outside every folder of `repo`. Throws run-root-refused. */
function requireRunRoot(runRoot, repo, limits) {
  const refusal = ['run-root-refused', 'the run root must be an existing private directory outside the repository'];
  const directory = orRefuse(...refusal, () => realpathSync.native(runRoot));
  const info = statSync(directory);
  const isPrivate = path.isAbsolute(runRoot) && info.isDirectory() && info.uid === process.getuid() && (info.mode & WRITABLE_BY_OTHERS) === 0;
  const inside = (root) => directory === root || directory.startsWith(root + path.sep);
  if (!isPrivate || repositoryRoots(repo, limits).some(inside)) throw new GateInputError(...refusal);
  return directory;
}

/** Reads every input of one invocation. Writes nothing. Throws import-check-input or the cause of the input it refuses. */
async function readInputs(repoFlag, signal) {
  const { limits } = loadConfig();
  const repo = await requireCheckoutTop(repoFlag ?? DEFAULT_REPO, limits, signal);
  const input = (name, accepts) => {
    const value = process.env[INPUT_PREFIX + name];
    if (value === undefined || !accepts(value)) throw new GateInputError('import-check-input', `${INPUT_PREFIX}${name} is missing or invalid`);
    return value;
  };
  const mode = input('MODE', (value) => MODES.includes(value));
  const targetCommit = input('TARGET_COMMIT', (value) => TARGET_COMMIT.test(value));
  const listFile = input('PRIVATE_LIST', path.isAbsolute);
  const runRootInput = input('RUN_ROOT', (value) => value !== '');
  const candidate = { metadataChanges: [] };
  if (mode === 'candidate') {
    candidate.externalPreparation = { directory: input('EXTERNAL_PREPARATION', isAbsoluteDirectory) };
    candidate.candidateDir = input('CANDIDATE_DIR', isAbsoluteDirectory);
    candidate.metadataChanges = orRefuse('import-check-input', 'the metadata changes are missing or malformed', () => checkMetadataChanges(readJson(input('METADATA_CHANGES', path.isAbsolute), METADATA_BYTES)));
  } else if (CANDIDATE_INPUTS.some((name) => process.env[INPUT_PREFIX + name] !== undefined)) {
    throw new GateInputError('import-check-input', 'published mode takes no candidate input');
  }
  const runRoot = requireRunRoot(runRootInput, repo, limits);
  return { repo, mode, targetCommit, runRoot, privateList: readPrivateList(listFile, { repo, limits }), ...candidate };
}

/** Runs `work` holding the run's one lock. A killed command leaves the lock behind, so the run root stays refused. Throws run-busy. */
async function withRunLock(runRoot, work) {
  const file = path.join(runRoot, 'import-check-run.lock');
  try {
    closeSync(openSync(file, 'wx', 0o600));
  } catch (error) {
    throw new GateInputError(error.code === 'EEXIST' ? 'run-busy' : 'run-root-refused', `the run lock cannot be taken (${error.code})`);
  }
  try {
    return await work();
  } finally {
    unlinkSync(file);
  }
}

/**
 * Returns this invocation's inputs with the run's identity and the emitter's options. The first prepare creates the private map
 * and then the manifest. Throws run-manifest-mismatch when there is no valid manifest or it names another target, mode or list.
 */
function openRun(command, inputs) {
  const { runRoot, mode, targetCommit, privateList } = inputs;
  const file = path.join(runRoot, 'import-check-manifest.json');
  const digest = privateListDigest(privateList);
  const runFor = (runIdentity) => ({ ...inputs, identity: { schemaVersion: 1, runIdentity, mode, targetCommit }, emission: { privateList, mapping: { runRoot, runIdentity, privateListDigest: digest } } });
  if (command === 'prepare' && !existsSync(file)) {
    const run = runFor(randomBytes(16).toString('hex'));
    writeImportCheckMapping({ runRoot, mapping: run.emission.mapping });
    writeImportCheckFile({ route: 'import-check.manifest-file', file, value: { ...run.identity, privateListDigest: digest } });
    return run;
  }
  return orRefuse('run-manifest-mismatch', 'the run root does not hold a run with these inputs', () => {
    const manifest = requireImportCheckRecord('manifest', readJson(file, IMPORT_CHECK_LIMITS.manifestBytes));
    const run = runFor(manifest.runIdentity);
    if (!isDeepStrictEqual(manifest, { ...run.identity, privateListDigest: digest })) throw new Error('other inputs');
    return run;
  });
}

/** Creates the one `kind` record a plugin gets in a run, in its open `state`, and returns it. Throws attempt-exists. */
function startAttempt({ runRoot, identity }, plugin, kind, state) {
  const file = stateFile(runRoot, plugin, kind);
  const value = { ...identity, plugin, state };
  orRefuse('output-unwritable', 'the plugin folder cannot be created', () => mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }));
  try {
    writeImportCheckFile({ route: 'import-check.state-file', file, value });
  } catch (error) {
    throw error.cause === 'output-exists' ? new GateInputError('attempt-exists', `${plugin} already has a ${kind} record`) : error;
  }
  return value;
}

/** Returns the saved `kind` record of this run, or null when there is none. Throws when it is malformed, too large or of another run. */
function readAttempt({ runRoot, identity }, plugin, kind) {
  const file = stateFile(runRoot, plugin, kind);
  if (!existsSync(file)) return null;
  const saved = requireImportCheckRecord(kind, readJson(file, IMPORT_CHECK_LIMITS.stateBytes));
  if (Object.entries({ ...identity, plugin }).some(([name, value]) => saved[name] !== value)) throw new GateInputError('invalid-schema', 'the record belongs to another run');
  return saved;
}

/** The recorded cause of a refused preparation, and the internal run cause behind it. */
function preparationFault({ cause }) {
  if (cause === 'preparation-mismatch' || cause === 'installation-mismatch') return { cause, runCause: null };
  if (cause === 'sdk-input-refused' || cause === 'sdk-input-unavailable') return { cause: 'installation-mismatch', runCause: null };
  return { cause: 'preparation-failed', runCause: RUN_CAUSES.includes(cause) ? cause : null };
}

/** Returns { record } for a complete preparation of this run, else the { cause, runCause } that stops its check. */
function readPreparation(run, plugin) {
  try {
    const saved = readAttempt(run, plugin, 'preparation');
    if (saved === null) return { cause: 'not-run', runCause: null };
    if (saved.state === 'preparing') return { cause: 'preparation-failed', runCause: 'interrupted' };
    if (saved.state === 'preparation-failed') return { cause: saved.cause, runCause: saved.runCause };
    checkSavedRecord(saved.record);
    return { record: saved.record };
  } catch {
    return { cause: 'preparation-mismatch', runCause: null };
  }
}

/** Prepares `plugin` once and records the result. Returns the outcome. */
async function prepare(run, plugin) {
  const { runRoot, repo, targetCommit, mode, externalPreparation, metadataChanges, candidateDir, signal } = run;
  const attempt = startAttempt(run, plugin, 'preparation', 'preparing');
  const result = await prepareImportInputs({ repo, targetCommit, plugin, mode, externalPreparation, metadataChanges, candidateDir, runDir: path.join(runRoot, plugin, 'preparation'), signal })
    .then(({ record }) => ({ state: 'prepared', record }), (error) => ({ state: 'preparation-failed', ...preparationFault(error) }));
  writeImportCheckFile({ route: 'import-check.state-file', file: stateFile(runRoot, plugin, 'preparation'), value: { ...attempt, ...result }, replace: true });
  return result.state === 'prepared' ? 'prepared' : 'unverifiable';
}

/** Returns the plugin's checker config text with the primitives of stdio's config. Throws config-invalid. */
function mergeConfig(sourceRoot, pluginRoot) {
  return orRefuse('config-invalid', 'a checker config is missing or invalid', () => {
    const { primitives } = readJson(path.join(sourceRoot, PLUGIN_FOLDERS.stdio, CHECKER_CONFIG), CONFIG_BYTES);
    const config = readJson(path.join(pluginRoot, CHECKER_CONFIG), CONFIG_BYTES);
    if (!Array.isArray(primitives) || primitives.length === 0 || config === null || typeof config !== 'object' || Array.isArray(config)) throw new Error('not a checker config');
    return JSON.stringify({ ...config, primitives });
  });
}

/** Runs the checker once on `pluginRoot` with `configText` in a new directory that is always removed. Resolves runBounded's result. */
async function runChecker({ runRoot, signal }, { pluginRoot, checkerPath }, configText) {
  const directory = orRefuse('config-invalid', 'the checker config directory cannot be created', () => mkdtempSync(path.join(runRoot, 'checker-config-')));
  try {
    const config = path.join(directory, 'config.json');
    orRefuse('config-invalid', 'the checker config cannot be written', () => writeImportCheckFile({ route: 'import-check.config-file', file: config, value: configText }));
    // The checker is code from the target commit, so it gets none of this process's environment.
    return await runBounded({
      command: process.execPath, args: [checkerPath, '--root', pluginRoot, '--config', config], cwd: pluginRoot, env: {},
      maxOutputBytes: CHECKER_OUTPUT_BYTES, deadlineMs: CHECKER_DEADLINE_MS, graceMs: KILL_GRACE_MS, signal,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Runs the bound checker and saves its evidence. Returns the credit and the evidence digest. Throws a GateInputError with the cause of a run that earns none. */
async function collectEvidence(run, plugin, record, { sourceRoot, pluginRoot, checkerPath }) {
  const checkerSha256 = sha256(orRefuse('checker-absent', 'the checker is not a readable regular file', () => readBounded(checkerPath, CHECKER_FILE_BYTES)));
  const configText = mergeConfig(sourceRoot, pluginRoot);
  const child = await runChecker(run, { pluginRoot, checkerPath }, configText);
  if (run.signal.aborted) throw new GateInputError('interrupted', 'the check was interrupted before its evidence was written');
  const { report, status, cause } = readCheckerReport(child);
  const evidence = {
    schemaVersion: 1, runIdentity: run.identity.runIdentity, plugin, mode: run.mode, root: PLUGIN_FOLDERS[plugin],
    target: record.target, candidatePreparation: record.candidatePreparation, preparationIdentity: record.preparationIdentity, installations: record.installations, generated: record.generated,
    checkerSha256, configSha256: sha256(configText), report, process: { status: child.status, signal: child.signal }, cause,
  };
  const text = writeImportCheckFile({ ...run.emission, route: 'import-check.evidence-file', file: evidenceFile(run.runRoot, plugin), value: evidence });
  return { status, cause, evidenceSha256: sha256(text) };
}

/** Rechecks the preparation and runs the checker on it. Returns the fields of the final check record. */
async function checkPrepared(run, plugin) {
  const { record, ...stopped } = readPreparation(run, plugin);
  const preparationIdentity = record?.preparationIdentity ?? null;
  const unverifiable = ({ cause, runCause = null }) => ({ status: 'unverifiable', cause, runCause, preparationIdentity, evidenceSha256: null });
  if (!record) return unverifiable(stopped);
  const { runRoot, repo, targetCommit, mode, metadataChanges, signal } = run;
  let paths;
  try {
    paths = await verifyPreparedImportInputs({ sourceRoot: path.join(runRoot, plugin, 'preparation', 'source'), record, repo, targetCommit, plugin, mode, metadataChanges, signal });
  } catch (error) {
    return unverifiable(error.cause === 'interrupted' ? { cause: 'interrupted' } : preparationFault(error));
  }
  try {
    return { ...await collectEvidence(run, plugin, record, paths), runCause: null, preparationIdentity };
  } catch (error) {
    if (!(error instanceof GateInputError)) throw error;
    return unverifiable({ cause: error.cause });
  }
}

/** Checks `plugin` once and records the result. Returns the outcome. */
async function check(run, plugin) {
  const attempt = startAttempt(run, plugin, 'check', 'in-progress');
  const result = await checkPrepared(run, plugin);
  writeImportCheckFile({ route: 'import-check.state-file', file: stateFile(run.runRoot, plugin, 'check'), value: { ...attempt, state: 'checked', ...result }, replace: true });
  return result.status;
}

/** Returns the evidence of a finished check when it still agrees with the check record, the preparation and this invocation. Throws when anything differs. */
function readCreditedEvidence(run, plugin, attempt) {
  const bytes = readBounded(evidenceFile(run.runRoot, plugin), IMPORT_CHECK_LIMITS.evidenceBytes);
  const evidence = parseJson(bytes);
  // The emitter refuses evidence outside its exact schema or of another run.
  projectImportCheck({ ...run.emission, route: 'import-check.evidence-file', value: evidence });
  const { record } = readPreparation(run, plugin);
  const found = {
    digest: sha256(bytes), plugin: evidence.plugin, mode: evidence.mode, target: evidence.target, credit: creditOf(evidence.report, evidence.process.status),
    identities: [evidence.preparationIdentity, attempt.preparationIdentity], metadataChanges: record?.candidatePreparation?.metadataChanges ?? [],
  };
  const expected = {
    digest: attempt.evidenceSha256, plugin, mode: run.mode, target: record?.target, credit: { status: attempt.status, cause: attempt.cause },
    identities: [record?.preparationIdentity, record?.preparationIdentity], metadataChanges: run.metadataChanges,
  };
  if (!isDeepStrictEqual(found, expected)) throw new GateInputError('check-incomplete', 'the evidence does not belong to this check');
  return evidence;
}

/** Returns the { status, cause, evidence } of `plugin`'s final report. Only a finished check with matching evidence is credited. */
function resolveOutcome(run, plugin) {
  const unverifiable = (cause) => ({ status: 'unverifiable', cause, evidence: null });
  try {
    const attempt = readAttempt(run, plugin, 'check');
    if (attempt === null) return unverifiable(readPreparation(run, plugin).cause ?? 'not-run');
    if (attempt.state !== 'checked') return unverifiable('check-incomplete');
    return { status: attempt.status, cause: attempt.cause, evidence: attempt.evidenceSha256 === null ? null : readCreditedEvidence(run, plugin, attempt) };
  } catch {
    return unverifiable('check-incomplete');
  }
}

/** Writes both final reports, the second even when the first cannot be written. Returns the worst outcome. */
async function finalize(run) {
  const outcomes = [];
  for (const plugin of PLUGINS) {
    const { status, cause, evidence } = resolveOutcome(run, plugin);
    outcomes.push(status);
    const value = { schemaVersion: 1, plugin: PLUGIN_FOLDERS[plugin], status, evidence, cause, runIdentity: run.identity.runIdentity };
    try {
      writeImportCheckFile({ ...run.emission, route: REPORT_ROUTES[plugin], file: path.join(run.runRoot, `import-check-${PLUGIN_FOLDERS[plugin]}.json`), value });
    } catch (error) {
      outcomes.push('unverifiable');
      await writeDiagnostic(error.cause, 'import-check.stderr');
    }
  }
  return ['fail', 'unverifiable', 'pass'].find((outcome) => outcomes.includes(outcome));
}

/** Parses the command line. Returns { command, plugin, repo }; `plugin` is undefined for finalize. Throws ChoiceError. */
function parseCommand([subcommand, ...rest]) {
  const command = parseChoice('subcommand', subcommand, COMMANDS);
  const takesPlugin = command !== 'finalize';
  const flags = parseFlags(rest, takesPlugin ? ['--plugin', '--repo'] : ['--repo']);
  return { command, plugin: takesPlugin ? parseChoice('--plugin', flags['--plugin'], PLUGINS) : undefined, repo: flags['--repo'] };
}

/** Runs one command and returns its exit code. A recorded outcome is printed as one JSON record on stdout; a refused command prints one cause on stderr and returns 2. */
async function main(argv, signal) {
  try {
    const { command, plugin, repo } = parseCommand(argv);
    const inputs = await readInputs(repo, signal);
    return await withRunLock(inputs.runRoot, async () => {
      const run = { ...openRun(command, inputs), signal };
      const outcome = await { prepare, check, finalize }[command](run, plugin);
      const value = { command, ...(plugin && { plugin }), outcome };
      await writeRecord(projectImportCheck({ ...run.emission, route: 'import-check.stdout', value }), 'import-check.stdout');
      return EXIT[outcome];
    });
  } catch (error) {
    const known = error instanceof ChoiceError || error instanceof GateInputError;
    await writeDiagnostic(known ? error.cause : 'internal-error', 'import-check.stderr');
    return EXIT.unverifiable;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const interrupt = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM']) process.once(name, () => interrupt.abort(new GateInputError('interrupted', `interrupted by ${name}`)));
  process.exitCode = await main(process.argv.slice(2), interrupt.signal);
}
