import { createHash, createHmac, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { creditOf } from '../ci/checker-report.mjs';
import { decodeUtf8Strict, FULL_OBJECT_ID, GateInputError } from './objects.mjs';
import { ACCOUNT_RULE_ID, HOST_RULE_ID, IP_RULE_ID } from './rules-address.mjs';
import { EVAL_RULE_ID } from './rules-eval.mjs';
import { ARCHIVE_RULE_ID, ENV_RULE_ID, HOSTING_RULE_ID } from './rules-files.mjs';
import { createPrivateMatcher, PRIVATE_RULE_ID } from './rules-private.mjs';
import { ISSUE_RULE_ID, REPORT_RULE_ID, WORDING_RULE_ID } from './rules-text.mjs';
import { SECRET_RULE_ID, SEMVER } from './secret-scan.mjs';

/** Every output route. All output leaves through this module on one of these; later checkers register theirs. */
export const DIAGNOSTIC_ROUTES = Object.freeze({ 'gate.stdout': 'stdout', 'gate.report-file': 'file', 'gate.stderr': 'stderr', 'check-report.stderr': 'stderr', 'install-gitleaks.stderr': 'stderr', 'rules-eval-child.stderr': 'stderr', 'sdk-input.stdout': 'stdout', 'sdk-input.stderr': 'stderr', 'test-all.stdout': 'stdout', 'verify-buyer-archives.stdout': 'stdout', 'verify-buyer-archives.stderr': 'stderr',
  'provenance.stdout': 'stdout', 'provenance.stderr': 'stderr',
  'import-check.stdout': 'stdout', 'import-check.stderr': 'stderr', 'import-check.evidence-file': 'file',
  'import-check.http-report-file': 'file', 'import-check.stdio-report-file': 'file', 'import-check.manifest-file': 'file',
  'import-check.state-file': 'file', 'import-check.config-file': 'file', 'import-check.mapping-file': 'file',
});

/** Schema values shared by every report: a SHA-256 digest, a rule status and an unscannable entry's cause. */
export const SHA256_HEX = /^[0-9a-f]{64}$/;
export const STATUSES = ['passed', 'findings', 'not-run', 'unscannable'];
export const UNSCANNABLE_CAUSES = ['invalid-utf8-path', 'submodule', 'limit:maxBlobBytes', 'nul-or-invalid-utf8-text', 'binary-without-disposition', 'eval-symlink', 'eval-not-text', 'eval-parse-error', 'eval-computed-member', 'eval-too-deep', 'eval-html-unreadable', 'eval-parse-timeout', 'limit:maxEvalUnitBytes'];
const SCOPES = ['generic', 'complete'];
const RULE_IDS = [ACCOUNT_RULE_ID, HOST_RULE_ID, IP_RULE_ID, EVAL_RULE_ID, ENV_RULE_ID, HOSTING_RULE_ID, ARCHIVE_RULE_ID, REPORT_RULE_ID, ISSUE_RULE_ID, PRIVATE_RULE_ID, WORDING_RULE_ID, SECRET_RULE_ID];
const KINDS = ['path', 'content'];

/** The fixed text printed after each cause; nothing else ever reaches stderr. A `limit:<name>` cause has one shared text. */
const DIAGNOSTICS = {
  'missing-choice': 'a required choice is missing', 'invalid-choice': 'a choice is not one of its allowed values',
  'oversized-choice': 'a choice value is too long', 'bad-arguments': 'the arguments are malformed (see docs/PUBLIC-GATE.md)',
  'invalid-config': 'public-gate.config.json is malformed', 'private-list-unreadable': 'the private list cannot be read as a regular file',
  'private-list-in-repo': 'the private list is inside the repository', 'private-list-empty': 'the private list holds no entry',
  'private-list-malformed': 'the private list is not UTF-8 or has a line with leading or trailing whitespace',
  'wording-list-unreadable': 'the wording list cannot be read as a regular file', 'wording-list-in-repo': 'the wording list is inside the repository',
  'wording-list-empty': 'the wording list holds no entry', 'wording-list-malformed': 'the wording list is not UTF-8, has a padded line, or has an entry that is empty or holds a tab',
  timeout: 'git did not finish before its deadline', interrupted: 'the run was interrupted', 'git-unavailable': 'git could not run',
  'git-refused': 'git refused the request', 'worktree-list-refused': 'git did not list the worktrees of the repository (git 2.36 or later is needed)',
  'unknown-commit': 'the repository has no such commit',
  'not-a-commit': '--commit names an object that is not a commit', 'empty-tree': 'the commit has no files',
  'malformed-listing': 'git ls-tree returned a record this gate cannot parse', 'malformed-batch': 'git cat-file returned an unexpected record',
  'missing-object': 'the repository is missing a blob its tree names', 'output-limit': 'git produced more output than allowed',
  'bad-ref': 'a ref is empty or starts with a dash', 'unknown-ref': 'the repository has no commit for one of the refs',
  'tag-name-mismatch': 'a selected tag ref is not named as its tag object names itself',
  'unexpected-root': 'the history does not have the expected single root commit',
  'shallow-history': 'the repository is a shallow clone, so its history is cut off',
  'pr-text-unreadable': 'the --pr-text file cannot be read', 'pr-text-malformed': 'the --pr-text file is not a JSON array of objects',
  'output-exists': 'the output file already exists', 'output-unwritable': 'the output file cannot be written',
  'evidence-exists': 'the --private-evidence file already exists', 'evidence-unwritable': 'the --private-evidence file cannot be written',
  'report-unreadable': 'the --report file cannot be read as a regular file', 'report-malformed': 'the --report file is not a gate report',
  'context-unreadable': 'the --context file cannot be read as a regular file', 'context-malformed': 'the --context file is not a review context',
  'report-not-complete': 'the report is not a complete-scope report', 'report-other-head': 'the report is for another commit than --head',
  'report-rules-differ': 'the report lists other rules than this gate registers', 'report-policy-differs': 'the report was made under another scanner identity (gate revision, configuration, root, scanner version or executable, scanner policy, exception entries or wording list) than the review context names',
  'report-refs-differ': 'the history report names other refs, or other objects for them, than the run being checked selects',
  'report-not-passing': 'the report has a finding, an unscannable entry or a rule that did not pass',
  'download-too-large': 'a download is larger than allowed', 'download-timeout': 'a download did not finish before its deadline',
  'download-http-failure': 'the download server did not answer with success', 'download-truncated': 'a download ended before its announced length',
  'download-checksum-mismatch': 'a download does not match its pinned SHA-256', 'download-redirect-refused': 'a download address or redirect is not an https URL',
  'download-too-many-redirects': 'a download was redirected too many times', 'download-destination-exists': 'the download file already exists',
  'download-failed': 'a download failed before it finished', 'subprocess-timeout': 'a subprocess did not finish before its deadline',
  'subprocess-output-limit': 'a subprocess wrote more output than allowed', 'subprocess-spawn-failed': 'a subprocess could not start',
  'unsupported-platform': 'the pinned gitleaks archive is not for this platform', 'install-exists': 'the gitleaks binary already exists in the folder',
  'install-dir-unwritable': 'the install folder cannot be prepared', 'install-extract-failed': 'the gitleaks archive could not be extracted',
  'install-binary-invalid': 'the archive does not hold gitleaks as a regular file', 'install-version-mismatch': 'the binary does not report the pinned version',
  'scanner-missing': 'the gitleaks binary cannot be copied for the scan', 'scanner-checksum-mismatch': 'the gitleaks binary does not match its SHA-256',
  'scanner-version-mismatch': 'the gitleaks binary does not report the pinned version', 'scanner-failed': 'the scanner stopped with an error status',
  'scanner-report-malformed': 'the scanner report is missing, malformed or disagrees with its status', 'stale-secret-exception': 'a secretExceptions entry names a path and blob the target does not hold',
  'stale-lockfile-disposition': 'a lockfileDispositions entry names a path the target holds only at another blob',
  'stale-eval-exception': 'an evalGeneratedFiles entry names a path the target holds only at other bytes',
  'eval-parser-failed': 'the eval parser stopped with an error status or wrote an unexpected result',
  'inventory-malformed': 'scripts/ci/dependency-roots.json is malformed', 'sdk-input-refused': 'a dependency root holds a forbidden SDK input (see the report)', 'sdk-input-unavailable': 'a dependency root cannot supply its SDK input (see the report)',
  'import-check-input': 'the import check arguments are invalid', 'repo-not-checkout-top': 'the repository is not a checkout root',
  'run-root-refused': 'the run directory cannot be used', 'run-manifest-mismatch': 'the manifest belongs to a different run',
  'run-busy': 'another command holds the run lock', 'attempt-exists': 'this step has already started',
  'preparation-failed': 'the inputs could not be prepared', 'preparation-mismatch': 'the prepared inputs differ',
  'installation-mismatch': 'the installation differs', 'checker-absent': 'the import checker is missing',
  'config-invalid': 'the checker configuration is invalid', 'checker-suite-failed': 'the checker reported a violation',
  'checker-unverifiable': 'the checker could not verify the inputs', 'check-incomplete': 'the check did not finish',
  'not-run': 'the check did not start', 'invalid-json': 'the checker did not return one JSON document',
  'invalid-schema': 'a record has the wrong shape or inconsistent values', 'child-exit': 'the exit status does not support the result',
  'child-signal': 'a signal stopped the checker', 'projection-failed': 'the result cannot be published safely',
  'internal-error': 'the gate failed unexpectedly', limit: 'a configured limit was reached',
};

/** Returns `value` when it is one of `allowed` (an array) or a string matching it (a RegExp); else throws Error. */
export function checked(value, allowed) {
  if (Array.isArray(allowed) ? allowed.includes(value) : typeof value === 'string' && allowed.test(value)) return value;
  throw new Error('a report value is outside the report schema');
}

/** Returns `value` when it is a positive safe integer; else throws Error. */
export function counted(value) {
  if (Number.isSafeInteger(value) && value > 0) return value;
  throw new Error('a report number is outside the report schema');
}

function writeNew(file, text, subject, mode) {
  try {
    writeFileSync(file, text, { flag: 'wx', mode });
  } catch (error) {
    throw new GateInputError(`${subject}-${error.code === 'EEXIST' ? 'exists' : 'unwritable'}`, `the ${subject} file cannot be created (${error.code ?? error.name})`);
  }
}

function deliver(route, text, file) {
  const sink = DIAGNOSTIC_ROUTES[route];
  if (sink === 'file') return writeNew(file, text, 'output', 0o666);
  return new Promise((resolve, reject) => {
    process[sink].write(text, (error) => (error ? reject(new GateInputError('output-unwritable', `${sink} cannot be written`)) : resolve()));
  });
}

/**
 * Builds the public report and the private evidence. The report is built field by field from enum values, object ids,
 * SHA-256 digests and positive integers, each checked against its schema, so its bytes never depend on the private list.
 * Each location is `<commit>:<position>` (the object reader's position); the evidence maps each to its exact path, or
 * `hex:<bytes>` for a name that is not UTF-8. `unscannable` is [{ entry, cause }], `findings` [{ rule, kind, entry, line? }].
 * Returns { report, evidence } as text; throws Error when a value is outside the schema.
 */
export function buildOutputs({ scope, target, scanner, rules, unscannable, findings }) {
  const commit = checked(target.commit, FULL_OBJECT_ID);
  const exactPaths = new Map();
  const locate = (entry) => {
    const location = `${commit}:${counted(entry.position)}`;
    exactPaths.set(entry.position, [location, entry.path ?? `hex:${entry.pathBytes.toString('hex')}`]);
    return location;
  };
  const { gateRevision, configSha256, expectedRoot, wordingListSha256, scannerVersion, scannerSha256, scannerPolicySha256, secretExceptionsSha256 } = scanner;
  const report = {
    scope: checked(scope, SCOPES),
    target: { commit, tree: checked(target.tree, FULL_OBJECT_ID) },
    scanner: {
      gateRevision: checked(gateRevision, SHA256_HEX), configSha256: checked(configSha256, SHA256_HEX), scannerVersion: checked(scannerVersion, SEMVER),
      scannerSha256: checked(scannerSha256, SHA256_HEX), scannerPolicySha256: checked(scannerPolicySha256, SHA256_HEX), secretExceptionsSha256: checked(secretExceptionsSha256, SHA256_HEX),
      ...(expectedRoot === undefined ? {} : { expectedRoot: checked(expectedRoot, FULL_OBJECT_ID) }),
      ...(wordingListSha256 === undefined ? {} : { wordingListSha256: checked(wordingListSha256, SHA256_HEX) }),
    },
    rules: rules.map(({ id, status }) => ({ id: checked(id, RULE_IDS), status: checked(status, STATUSES) })),
    unscannable: unscannable.map(({ entry, cause }) => ({ location: locate(entry), cause: checked(cause, UNSCANNABLE_CAUSES) })),
    findings: findings.map(({ rule, kind, entry, line }) => ({
      rule: checked(rule, RULE_IDS), kind: checked(kind, KINDS), location: locate(entry), ...(line === undefined ? {} : { line: counted(line) }),
    })),
  };
  const mapping = [...exactPaths].sort(([first], [second]) => first - second).map(([, pair]) => pair);
  return { report: `${JSON.stringify(report, null, 2)}\n`, evidence: `${JSON.stringify(Object.fromEntries(mapping), null, 2)}\n` };
}

/** Throws GateInputError(<subject>-unwritable) unless the folder `file` would be created in is a directory itself, not a symlink. */
function refuseMissingFolder(file, subject) {
  let folder;
  try {
    // dirname can leave separators that make lstat follow a directory symlink.
    // Keep the root and every unresolved component, including "..".
    const parent = path.dirname(file);
    const rootLength = path.parse(parent).root.length;
    let end = parent.length;
    while (end > rootLength && (parent[end - 1] === path.sep || parent[end - 1] === '/')) end--;
    folder = lstatSync(parent.slice(0, end));
  } catch (error) {
    throw new GateInputError(`${subject}-unwritable`, `the ${subject} folder cannot be checked (${error.code ?? error.name})`);
  }
  if (!folder.isDirectory()) throw new GateInputError(`${subject}-unwritable`, `the ${subject} folder is not a directory`);
}

/**
 * Returns when `file` does not exist and its folder is a directory (not a symlink), so the file can be created there.
 * Throws GateInputError(<subject>-exists) when it exists, GateInputError(<subject>-unwritable) when it or its folder
 * cannot be checked or the folder is not a directory. `subject` is 'output' or 'evidence'.
 */
export function refuseExisting(file, subject) {
  if (file.endsWith(path.sep) || (process.platform === 'win32' && file.endsWith('/'))) {
    throw new GateInputError(`${subject}-unwritable`, `the ${subject} path ends in a separator`);
  }
  try {
    lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return refuseMissingFolder(file, subject);
    throw new GateInputError(`${subject}-unwritable`, `the ${subject} file cannot be checked (${error.code ?? error.name})`);
  }
  throw new GateInputError(`${subject}-exists`, `the ${subject} file cannot be created (EEXIST)`);
}

/**
 * Writes `report` to stdout or to the new file `out`; only once that succeeded, writes `evidence` to the new owner-only
 * (0600) file `evidenceFile` when one is given. Before anything is written, both destination files are checked to be free
 * and their folders to be directories, so a destination refused by these checks leaves no report behind; a write can
 * still fail after them (for example on permissions or a full disk). The two writes are not atomic together: a failure
 * or crash between them leaves a report without evidence. Throws GateInputError(output-exists, output-unwritable,
 * evidence-exists or evidence-unwritable).
 */
export async function publish({ report, evidence }, { out, evidenceFile }) {
  if (out) refuseExisting(out, 'output');
  if (evidenceFile) refuseExisting(evidenceFile, 'evidence');
  await deliver(out ? 'gate.report-file' : 'gate.stdout', report, out);
  if (evidenceFile) writeNew(evidenceFile, evidence, 'evidence', 0o600);
}

/** Writes `text`, built only from fixed names, enum values and checked package names, versions and digest starts, to `route` (a stdout or stderr route). Throws GateInputError(output-unwritable). */
export function writeRecord(text, route) {
  return deliver(route, text);
}

/** Writes `<cause>: <fixed text>` to stderr, on `route` (a stderr route); a cause without a fixed text is written as internal-error. */
export function writeDiagnostic(cause, route = 'gate.stderr') {
  const known = Object.hasOwn(DIAGNOSTICS, cause) || /^limit:[A-Za-z]+$/.test(cause) ? cause : 'internal-error';
  return deliver(route, `${known}: ${DIAGNOSTICS[known.startsWith('limit:') ? 'limit' : known]}\n`);
}

const MIB = 1024 * 1024;
const MAP_KEY_BYTES = 32;
const MAP_NAME = 'import-check-private-map';
const PREPARATION_CAUSES = ['preparation-failed', 'preparation-mismatch', 'installation-mismatch'];
const PROCESS_CAUSES = ['subprocess-timeout', 'subprocess-output-limit', 'subprocess-spawn-failed', 'interrupted'];
/** Causes an internal preparation or check record may keep as its `runCause`. */
export const RUN_CAUSES = Object.freeze([...PROCESS_CAUSES, 'install-nonzero', 'build-nonzero', 'parser-unavailable', 'cache-seed-failed']);
/** Causes allowed in a final import report. */
export const IMPORT_CHECK_CAUSES = Object.freeze([
  ...PREPARATION_CAUSES, 'checker-absent', 'config-invalid', 'checker-suite-failed', 'checker-unverifiable', 'check-incomplete', 'not-run',
  ...PROCESS_CAUSES, 'invalid-json', 'invalid-schema', 'child-exit', 'child-signal', 'projection-failed', 'output-exists', 'output-unwritable',
]);
/** Byte limits shared by readers and writers, and the deadline for one projection. */
export const IMPORT_CHECK_LIMITS = Object.freeze({
  stateBytes: 4 * MIB, manifestBytes: 4 * MIB, evidenceBytes: 16 * MIB, reportBytes: 32 * MIB, mapBytes: 16 * MIB, projectionMs: 30000,
});
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, names) => record(value) && Object.keys(value).length === names.split(' ').length
  && names.split(' ').every((name) => Object.hasOwn(value, name));
const hex = (value, pattern = SHA256_HEX) => typeof value === 'string' && pattern.test(value);
const runId = (value) => hex(value, /^[a-f0-9]{32}$/);
const modeOfRun = (mode) => mode === 'published' || mode === 'candidate';
const pluginRoot = (plugin) => plugin === 'stdio' ? 'stdio-mcp' : plugin === 'http-mcp' ? plugin : null;
const validOutcome = (status, cause) => (status === 'pass' && cause === null) || (status === 'fail' && cause === 'checker-suite-failed')
  || (status === 'unverifiable' && cause !== 'checker-suite-failed' && IMPORT_CHECK_CAUSES.includes(cause));
const ensure = (valid, cause = 'projection-failed') => { if (!valid) throw new GateInputError(cause); };
const BASE_KEYS = 'schemaVersion runIdentity mode targetCommit';
const STATE_KEYS = BASE_KEYS + ' plugin state';

function validState(kind, value) {
  const { state, cause, runCause, status, preparationIdentity, evidenceSha256, record: saved } = value;
  if (!pluginRoot(value.plugin)) return false;
  if (state === 'preparing' || state === 'in-progress') return keys(value, STATE_KEYS) && kind === (state === 'preparing' ? 'preparation' : 'check');
  if (kind === 'preparation' && state === 'prepared') return keys(value, STATE_KEYS + ' record') && saved?.schemaVersion === 1
    && saved.complete === true && saved.plugin === value.plugin && saved.mode === value.mode && saved.target?.commit === value.targetCommit;
  if (runCause !== null && !(cause === 'preparation-failed' && RUN_CAUSES.includes(runCause))) return false;
  if (kind === 'preparation' && state === 'preparation-failed') return keys(value, STATE_KEYS + ' cause runCause') && PREPARATION_CAUSES.includes(cause);
  const hasEvidence = status === 'pass' || status === 'fail' || cause === 'checker-unverifiable';
  return kind === 'check' && state === 'checked' && keys(value, STATE_KEYS + ' status cause runCause preparationIdentity evidenceSha256')
    && validOutcome(status, cause) && cause !== 'check-incomplete' && (hasEvidence ? hex(evidenceSha256) : evidenceSha256 === null)
    && (hex(preparationIdentity) || (!hasEvidence && preparationIdentity === null));
}

/** Returns the run record or throws invalid-schema. Source verification checks the rest of a prepared record. */
export function requireImportCheckRecord(kind, value) {
  ensure(value?.schemaVersion === 1 && runId(value.runIdentity) && modeOfRun(value.mode) && hex(value.targetCommit, /^[a-f0-9]{40}$/)
    && (kind === 'manifest' ? keys(value, BASE_KEYS + ' privateListDigest') && hex(value.privateListDigest) : validState(kind, value)), 'invalid-schema');
  return value;
}

const count = (value) => Number.isSafeInteger(value) && value >= 0;
const target = (value) => keys(value, 'commit tree') && hex(value.commit, FULL_OBJECT_ID) && hex(value.tree, FULL_OBJECT_ID);
const relative = (file) => typeof file === 'string' && file.isWellFormed() && !/[\\\0]/.test(file)
  && file.split('/').every((part) => part && part !== '.' && part !== '..');
const change = (item) => keys(item, 'path beforeSha256 afterSha256') && relative(item.path) && !item.path.split('/').includes('dist')
  && hex(item.beforeSha256) && hex(item.afterSha256) && item.beforeSha256 !== item.afterSha256;
const installation = (item) => keys(item, 'root entriesDigest entriesCount') && hex(item.entriesDigest) && count(item.entriesCount) && item.entriesCount > 0
  && ['.', 'http-mcp', 'stdio-mcp', 'stdio-mcp/buyer'].includes(item.root);
const generatedEntry = (row) => Array.isArray(row) && row.length === 4 && relative(row[0]) && ['f', 'l'].includes(row[1]) && count(row[2]) && hex(row[3]);

function validGenerated(value) {
  return keys(value, 'root entries producer') && value.root === 'stdio-mcp/dist' && Array.isArray(value.entries)
    && value.entries.every(generatedEntry) && value.entries.some((entry) => entry[1] === 'f')
    && keys(value.producer, 'command node cwd') && value.producer.command === 'npm run build'
    && value.producer.cwd === 'stdio-mcp' && typeof value.producer.node === 'string';
}

function requireEvidence(value, identity) {
  ensure(keys(value, 'schemaVersion runIdentity plugin mode root target candidatePreparation preparationIdentity installations generated checkerSha256 configSha256 report process cause'));
  const { plugin, mode, root, candidatePreparation: candidate, installations, generated, process: child } = value;
  ensure(value.schemaVersion === 1 && value.runIdentity === identity && pluginRoot(plugin) && root === pluginRoot(plugin)
    && target(value.target) && hex(value.preparationIdentity) && hex(value.checkerSha256) && hex(value.configSha256)
    && modeOfRun(mode) && (mode === 'published' ? candidate === null : keys(candidate, 'target metadataChanges')
      && target(candidate.target) && candidate.target.commit === value.target.commit && candidate.target.tree === value.target.tree
      && Array.isArray(candidate.metadataChanges) && candidate.metadataChanges.every(change))
    && Array.isArray(installations) && installations.length && installations.every(installation)
    && (plugin === 'stdio' ? validGenerated(generated) : generated === null) && keys(child, 'status signal') && child.signal === null);
  const credit = creditOf(value.report, child.status);
  ensure(value.cause === credit.cause);
  return credit;
}

function requirePublicValue(route, value, identity) {
  if (route === 'import-check.stdout') {
    ensure((keys(value, 'command outcome') || (keys(value, 'command plugin outcome') && pluginRoot(value.plugin)))
      && ['prepare', 'check', 'finalize'].includes(value.command) && ['prepared', 'pass', 'fail', 'unverifiable'].includes(value.outcome));
  } else if (route === 'import-check.evidence-file') {
    requireEvidence(value, identity);
  } else {
    const plugin = route === 'import-check.http-report-file' ? 'http-mcp' : route === 'import-check.stdio-report-file' ? 'stdio-mcp' : null;
    ensure(plugin && keys(value, 'schemaVersion plugin status evidence cause runIdentity') && value.schemaVersion === 1
      && value.runIdentity === identity && value.plugin === plugin && validOutcome(value.status, value.cause));
    if (value.evidence === null) return ensure(value.status === 'unverifiable');
    const credit = requireEvidence(value.evidence, identity);
    ensure(value.evidence.root === plugin && value.status === credit.status && value.cause === credit.cause);
  }
}

/** Returns the SHA-256 of the UTF-8 JSON list in file order. */
export function privateListDigest(entries) {
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

function readOwned(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    ensure(info.isFile() && info.uid === process.getuid() && (info.mode & 0o777) === 0o600 && info.size <= limit);
    return JSON.parse(decodeUtf8Strict(readFileSync(fd)) ?? '');
  } finally { closeSync(fd); }
}

function replaceOwned(file, text) {
  const next = file + '.' + randomBytes(16).toString('hex');
  let fd;
  try {
    fd = openSync(next, 'wx', 0o600);
    try { writeFileSync(fd, text); } finally { closeSync(fd); }
    renameSync(next, file);
  } catch {
    if (fd !== undefined) unlinkSync(next);
    throw new GateInputError('output-unwritable');
  }
}

const validMapping = (mapping) => keys(mapping, 'runRoot runIdentity privateListDigest') && runId(mapping.runIdentity)
  && hex(mapping.privateListDigest) && typeof mapping.runRoot === 'string' && mapping.runRoot.length > 0;
function mapText({ runIdentity, privateListDigest }, key, matches) {
  return JSON.stringify({ runIdentity, privateListDigest, key: key.toString('hex'), matches: Object.fromEntries(matches) });
}
const opaqueId = (key, text) => createHmac('sha256', key).update(text).digest('hex');

/** Creates the private map once. Throws projection-failed for a bad handle or an output error on creation. */
export function writeImportCheckMapping({ runRoot, mapping }) {
  ensure(validMapping(mapping) && mapping.runRoot === runRoot);
  const key = randomBytes(MAP_KEY_BYTES);
  try {
    writeNew(path.join(runRoot, MAP_NAME + '.json'), mapText(mapping, key, []), 'output', 0o600);
  } finally { key.fill(0); }
}

function loadMatches(file, mapping, key, matches) {
  const saved = readOwned(file, IMPORT_CHECK_LIMITS.mapBytes);
  ensure(keys(saved, 'runIdentity privateListDigest key matches') && saved.runIdentity === mapping.runIdentity
    && saved.privateListDigest === mapping.privateListDigest && hex(saved.key) && record(saved.matches));
  key.write(saved.key, 'hex');
  for (const [id, text] of Object.entries(saved.matches)) {
    ensure(typeof text === 'string' && opaqueId(key, text) === id);
    matches.set(id, text);
  }
}

function redactMatches(text, matcher, key, matches) {
  const spans = [];
  matcher.eachEntry(text, (start, end) => {
    while (spans.length && start < spans.at(-1)[1]) start = Math.min(start, spans.pop()[0]);
    spans.push([start, end]);
  });
  let result = '';
  let offset = 0;
  for (const [start, end] of spans) {
    const exact = text.slice(start, end);
    const id = opaqueId(key, exact);
    ensure(!matches.has(id) || matches.get(id) === exact);
    matches.set(id, exact);
    result += text.slice(offset, start) + id;
    offset = end;
  }
  return result + text.slice(offset);
}

function projectWith({ route, value, privateList, mapping }, key, matches, checkpoint) {
  const matcher = createPrivateMatcher(privateList, checkpoint);
  const text = JSON.stringify(value, (_, item) => typeof item === 'string' ? redactMatches(item, matcher, key, matches) : item, 2) + '\n';
  const limit = route === 'import-check.evidence-file' ? IMPORT_CHECK_LIMITS.evidenceBytes : IMPORT_CHECK_LIMITS.reportBytes;
  ensure(Buffer.byteLength(text) <= limit && !matcher.hasEntry(text));
  requirePublicValue(route, JSON.parse(text), mapping.runIdentity);
  checkpoint();
  return text;
}

function withMap(options, file) {
  const { mapping, privateList, route, value } = options;
  const deadline = performance.now() + IMPORT_CHECK_LIMITS.projectionMs;
  const checkpoint = () => ensure(performance.now() < deadline);
  ensure(validMapping(mapping) && Array.isArray(privateList) && privateList.length && privateListDigest(privateList) === mapping.privateListDigest);
  const mapFile = path.join(mapping.runRoot, MAP_NAME + '.json');
  const lock = path.join(mapping.runRoot, MAP_NAME + '.lock');
  const key = Buffer.alloc(MAP_KEY_BYTES);
  const matches = new Map();
  let text, locked = false;
  try {
    try {
      writeNew(lock, '', 'output', 0o600);
      locked = true;
      loadMatches(mapFile, mapping, key, matches);
    } catch { throw new GateInputError('projection-failed'); }
    try { requirePublicValue(route, value, mapping.runIdentity); } catch (error) {
      if (error.cause === 'invalid-schema') throw error;
      throw new GateInputError('projection-failed');
    }
    try {
      text = projectWith(options, key, matches, checkpoint);
      const updated = mapText(mapping, key, matches);
      ensure(Buffer.byteLength(updated) <= IMPORT_CHECK_LIMITS.mapBytes);
      replaceOwned(mapFile, updated);
    } catch { throw new GateInputError('projection-failed'); }
    if (file !== undefined) writeNew(file, text, 'output', 0o600);
    return text;
  } finally {
    key.fill(0);
    matches.clear();
    if (locked) unlinkSync(lock);
  }
}

/** Returns projected public JSON under the map lock. Throws invalid-schema or projection-failed on refusal. */
export function projectImportCheck(options) {
  return withMap(options);
}

const stateKind = (value) => ['in-progress', 'checked'].includes(value?.state) ? 'check' : 'preparation';
function requireMove(file, value) {
  const kind = stateKind(value);
  try {
    const old = requireImportCheckRecord(kind, readOwned(file, IMPORT_CHECK_LIMITS.stateBytes));
    ensure(old.state === (kind === 'check' ? 'in-progress' : 'preparing') && old.state !== value.state
      && ['runIdentity', 'plugin', 'mode', 'targetCommit'].every((name) => old[name] === value[name]));
  } catch { throw new GateInputError('output-exists'); }
}

/**
 * Writes a new file and returns its text. Only a caller holding the run lock may replace an open state.
 * Throws invalid-schema, projection-failed, output-exists or output-unwritable on refusal.
 */
export function writeImportCheckFile(options) {
  const { route, file, value, replace = false } = options;
  const state = route === 'import-check.state-file';
  ensure(replace === false || (replace === true && state), 'invalid-schema');
  ensure(typeof route === 'string' && route.startsWith('import-check.') && DIAGNOSTIC_ROUTES[route] === 'file' && route !== 'import-check.mapping-file');
  ensure(typeof file === 'string', 'output-unwritable');
  const manifest = route === 'import-check.manifest-file';
  let text;
  if (state || manifest) {
    requireImportCheckRecord(manifest ? 'manifest' : stateKind(value), value);
    text = JSON.stringify(value) + '\n';
  } else if (route === 'import-check.config-file') {
    ensure(typeof value === 'string', 'invalid-schema');
    text = value;
  } else return withMap(options, file);
  ensure(Buffer.byteLength(text) <= (state ? IMPORT_CHECK_LIMITS.stateBytes : IMPORT_CHECK_LIMITS.manifestBytes), 'output-unwritable');
  if (replace) {
    requireMove(file, value);
    replaceOwned(file, text);
  } else writeNew(file, text, 'output', 0o600);
  return text;
}
