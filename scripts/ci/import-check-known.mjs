/**
 * Compares finalized import-check reports for http-mcp and stdio-mcp against the
 * checked-in known-findings list.
 *
 * An entry names one finding exactly: plugin, file and rule (`rule` or `kind`), then in `detail` the imported or
 * defined name or the piece of code as the checker reports it, the count, and why it is known (`cause` and
 * `removal` of a violation, `reason` of an unverifiable place). It holds no line number, so a change elsewhere in
 * the file leaves the list as it is. Two places with the same text in one file count as two, also on one line.
 * Only a rule about a whole file (WHOLE_FILE_RULES) has no `detail`. A violation is known once: its count is 1.
 *
 * Modes:
 * - Default: exits 1 only on a new or repeated violation, a new unverifiable place,
 *   or a higher unverifiable count. Vanished entries or lower counts exit 0 with one
 *   plain notice per entry and the update command.
 * - `--exact`: vanished entries and lower counts also exit 1. Use before a batch
 *   lands on `main`; `.github/workflows/import-check.yml` enables it only for pull
 *   requests whose base is `main` and pushes to `main`.
 * - `--update`: rewrites the known-findings list from the two finished reports,
 *   removing vanished entries and lowering counts while preserving remaining entries'
 *   bytes, order and format. Refuses (exit 1, writes nothing) if any entry would be
 *   added or any count raised.
 *
 * Unfinished or unreadable reports, malformed lists or invalid arguments exit 2.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRunPath } from '../../http-mcp/scripts/run-test-files.mjs';
import { decodeUtf8Strict } from '../public-gate/objects.mjs';
import { IMPORT_CHECK_LIMITS, writeRecord } from '../public-gate/redact.mjs';
import { requireCheckerReport } from './checker-report.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_KNOWN_FILE = path.join(SCRIPT_DIR, 'import-check-known-findings.json');
const PLUGINS = ['http-mcp', 'stdio-mcp'];
const RULE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const FAILURE_RULE = 'configuration-or-check-failure';
const LIST_VERSION = 2;
const VIOLATION_KEYS_PLAIN = 'cause,count,file,plugin,removal,rule';
const VIOLATION_KEYS_DETAIL = 'cause,count,detail,file,plugin,removal,rule';
const UNVERIFIABLE_KEYS_PLAIN = 'count,file,kind,plugin,reason';
const UNVERIFIABLE_KEYS_DETAIL = 'count,detail,file,kind,plugin,reason';
/** The rules whose finding is about a whole file, so the file and the rule already name it. Every other entry needs a `detail`. */
const WHOLE_FILE_RULES = new Set(['local-dacs-module', 'missing-dacs-client', 'parse-error', 'unreadable-module', 'unreadable-json', 'unsupported-module-kind', 'unsupported-lockfile', 'invalid-tsconfig']);
const PRIMITIVE_DETAIL = /^[a-z][a-z0-9-]{0,63}:.+$/;
const MAX_KNOWN_BYTES = 1024 * 1024;
const EXIT = { pass: 0, fail: 1, unverifiable: 2 };
const VALUE_FLAGS = new Set(['--run-root', '--known', '--checks']);
const BOOL_FLAGS = new Set(['--exact', '--update']);
export const UPDATE_KNOWN_COMMAND = 'node scripts/ci/import-check-known.mjs --run-root "$DACS_IMPORT_CHECK_RUN_ROOT" --known scripts/ci/import-check-known-findings.json --update';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value, expected) => isPlainObject(value) && Object.keys(value).sort().join(',') === expected;
const singleLine = (value) => typeof value === 'string' && value.trim().length > 0 && !/[\r\n]/.test(value);

function readBoundedJson(file, maxBytes) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > maxBytes) throw new Error('file is not a bounded regular file');
    const text = decodeUtf8Strict(readFileSync(fd));
    if (text === null) throw new Error('file is not valid UTF-8');
    return JSON.parse(text);
  } finally {
    closeSync(fd);
  }
}

/** Deterministic detail identifier for one checker violation, keeping the checker's full detail (including primitive name). */
export function violationDetailOf(violation) {
  return violation.detail;
}

const violationKey = (plugin, rule, file, detail) => JSON.stringify([plugin, rule, file, detail]);
const unverifiableKey = (plugin, file, kind, detail) => JSON.stringify([plugin, file, kind, detail]);
const formatViolation = (plugin, rule, file, detail) => `${plugin} ${rule} ${file} ${detail === '' ? '(module)' : detail}`;
const formatUnverifiable = (plugin, file, kind, detail) => (detail === '' ? `${plugin} ${file} ${kind}` : `${plugin} ${file} ${kind} ${detail}`);

/** Validates and parses the checked-in known-findings JSON file. Throws on any schema error, line number, missing detail or reason, or duplicate. */
export function readKnownFindings(file = DEFAULT_KNOWN_FILE) {
  const data = readBoundedJson(file, MAX_KNOWN_BYTES);
  if (!hasKeys(data, 'schemaVersion,unverifiable,violations') || data.schemaVersion !== LIST_VERSION || !Array.isArray(data.violations) || !Array.isArray(data.unverifiable)) {
    throw new Error('known findings list is malformed');
  }
  const seenViolations = new Set();
  for (const entry of data.violations) {
    const hasDetail = isPlainObject(entry) && Object.hasOwn(entry, 'detail');
    const detailOk = hasDetail
      ? hasKeys(entry, VIOLATION_KEYS_DETAIL) && singleLine(entry.detail) && (entry.rule !== 'local-protocol-primitive' || PRIMITIVE_DETAIL.test(entry.detail))
      : hasKeys(entry, VIOLATION_KEYS_PLAIN) && WHOLE_FILE_RULES.has(entry.rule);
    const valid = detailOk && PLUGINS.includes(entry.plugin) && RULE_ID.test(entry.rule)
      && isRunPath(entry.file) && singleLine(entry.cause) && singleLine(entry.removal) && entry.count === 1;
    if (!valid) throw new Error('known violation entry is malformed');
    const id = violationKey(entry.plugin, entry.rule, entry.file, hasDetail ? entry.detail : '');
    if (seenViolations.has(id)) throw new Error(`duplicate known violation: ${id}`);
    seenViolations.add(id);
  }
  const seenUnverifiable = new Set();
  for (const entry of data.unverifiable) {
    const hasDetail = isPlainObject(entry) && Object.hasOwn(entry, 'detail');
    const detailOk = hasDetail
      ? hasKeys(entry, UNVERIFIABLE_KEYS_DETAIL) && singleLine(entry.detail)
      : hasKeys(entry, UNVERIFIABLE_KEYS_PLAIN) && WHOLE_FILE_RULES.has(entry.kind);
    const valid = detailOk && PLUGINS.includes(entry.plugin) && singleLine(entry.reason)
      && (entry.file === '.' || isRunPath(entry.file)) && RULE_ID.test(entry.kind)
      && Number.isSafeInteger(entry.count) && entry.count >= 1;
    if (!valid) throw new Error('known unverifiable entry is malformed');
    const id = unverifiableKey(entry.plugin, entry.file, entry.kind, hasDetail ? entry.detail : '');
    if (seenUnverifiable.has(id)) throw new Error(`duplicate known unverifiable entry: ${id}`);
    seenUnverifiable.add(id);
  }
  return data;
}

/** Total number of known findings (violations plus sum of unverifiable counts). */
export const knownFindingsCount = (known) => known.violations.length + known.unverifiable.reduce((sum, entry) => sum + entry.count, 0);

/** True only when both parts of the known-findings list are completely empty. */
export const isReleaseReadyKnownFindings = (known) => known.violations.length === 0 && known.unverifiable.length === 0;

/** Validates one finalized plugin report; returns null when valid for known-findings comparison, else an unverifiable error string. */
function validateFinalReport(plugin, report) {
  if (!isPlainObject(report) || report.schemaVersion !== 1 || report.plugin !== plugin || !/^[0-9a-f]{32}$/.test(report.runIdentity ?? '')) {
    return `${plugin}: final report is missing or malformed`;
  }
  const { evidence, status, cause } = report;
  if (!isPlainObject(evidence) || !isPlainObject(evidence.process) || !isPlainObject(evidence.report)) {
    return `${plugin}: final report has no checker evidence (${status}/${cause})`;
  }
  if (evidence.process.signal !== null || !Number.isSafeInteger(evidence.process.status)) {
    return `${plugin}: checker did not finish normally`;
  }
  let checker;
  try {
    checker = requireCheckerReport(evidence.report);
  } catch {
    return `${plugin}: checker report schema is invalid`;
  }
  if (checker.exitCode !== evidence.process.status || checker.entries.length === 0 || checker.unverifiable[0]?.rule === FAILURE_RULE) {
    return `${plugin}: checker did not complete a valid scan`;
  }
  const verdictOk = (checker.exitCode === 0 && status === 'pass' && cause === null)
    || (checker.exitCode === 1 && status === 'fail' && (cause === null || cause === 'checker-suite-failed'))
    || (checker.exitCode === 2 && status === 'unverifiable' && cause === 'checker-unverifiable');
  if (!verdictOk) return `${plugin}: final report status disagrees with checker exit`;
  return null;
}

async function writeRegularUtf8(file, text) {
  const handle = await open(file, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isFile()) throw new Error('file is not a regular file');
    const bytes = Buffer.from(text, 'utf8');
    for (let offset = 0; offset < bytes.length;) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
      offset += bytesWritten;
    }
  } finally {
    await handle.close();
  }
}

function parseKnownArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (BOOL_FLAGS.has(flag)) {
      if (flag in parsed) throw new Error('duplicate flag');
      parsed[flag] = true;
    } else if (VALUE_FLAGS.has(flag)) {
      if (flag in parsed) throw new Error('duplicate flag');
      const next = argv[i + 1];
      if (next === undefined || VALUE_FLAGS.has(next) || BOOL_FLAGS.has(next)) throw new Error('missing value');
      parsed[flag] = next;
      i += 1;
    } else {
      throw new Error('unknown argument');
    }
  }
  if (parsed['--exact'] && parsed['--update']) throw new Error('conflicting flags');
  return parsed;
}

function collectActualFindings(reports) {
  for (const plugin of PLUGINS) {
    const error = validateFinalReport(plugin, reports?.[plugin]);
    if (error) return { error };
  }
  if (reports['http-mcp'].runIdentity !== reports['stdio-mcp'].runIdentity) {
    return { error: 'reports belong to different runs' };
  }
  const actualViolations = new Map();
  const actualUnverifiable = new Map();
  for (const plugin of PLUGINS) {
    const checker = reports[plugin].evidence.report;
    for (const violation of checker.violations) {
      const id = violationKey(plugin, violation.rule, violation.file, violationDetailOf(violation));
      actualViolations.set(id, (actualViolations.get(id) ?? 0) + 1);
    }
    for (const item of checker.unverifiable) {
      const id = unverifiableKey(plugin, item.file, item.rule, item.detail);
      actualUnverifiable.set(id, (actualUnverifiable.get(id) ?? 0) + 1);
    }
  }
  return { error: null, actualViolations, actualUnverifiable };
}

function additionsAndIncreases(actualViolations, actualUnverifiable, knownViolations, knownUnverifiable) {
  const problems = [];
  for (const [id, count] of actualViolations) {
    const [plugin, rule, file, detail] = JSON.parse(id);
    if (!knownViolations.has(id)) problems.push(`new violation: ${formatViolation(plugin, rule, file, detail)}`);
    else if (count > 1) problems.push(`repeated violation: ${formatViolation(plugin, rule, file, detail)} (${count})`);
  }
  for (const [id, count] of actualUnverifiable) {
    const [plugin, file, kind, detail] = JSON.parse(id);
    const expected = knownUnverifiable.get(id);
    if (expected === undefined) problems.push(`new unverifiable: ${formatUnverifiable(plugin, file, kind, detail)} (${count})`);
    else if (count > expected) problems.push(`unverifiable count mismatch: ${formatUnverifiable(plugin, file, kind, detail)} (actual ${count}, known ${expected})`);
  }
  return problems;
}

/**
 * Compares both finalized reports against the validated known-findings list.
 * Returns { status: 0 | 1 | 2, knownCount, summary, problems, notices, updateCommand }.
 */
export function compareKnownFindings(reports, known, { exact = false } = {}) {
  const collected = collectActualFindings(reports);
  if (collected.error) {
    return { status: EXIT.unverifiable, knownCount: 0, summary: '', problems: [collected.error], notices: [], updateCommand: '' };
  }
  const { actualViolations, actualUnverifiable } = collected;
  const knownViolations = new Map(known.violations.map((entry) => [violationKey(entry.plugin, entry.rule, entry.file, entry.detail ?? ''), entry]));
  const knownUnverifiable = new Map(known.unverifiable.map((entry) => [unverifiableKey(entry.plugin, entry.file, entry.kind, entry.detail ?? ''), entry.count]));
  const problems = additionsAndIncreases(actualViolations, actualUnverifiable, knownViolations, knownUnverifiable);
  const stale = [];

  for (const [id] of knownViolations) {
    if (!actualViolations.has(id)) {
      const [plugin, rule, file, detail] = JSON.parse(id);
      stale.push(`vanished violation: ${formatViolation(plugin, rule, file, detail)}`);
    }
  }
  for (const [id, count] of actualUnverifiable) {
    const expected = knownUnverifiable.get(id);
    if (expected !== undefined && count < expected) {
      const [plugin, file, kind, detail] = JSON.parse(id);
      const label = exact ? 'unverifiable count mismatch' : 'lower unverifiable count';
      stale.push(`${label}: ${formatUnverifiable(plugin, file, kind, detail)} (actual ${count}, known ${expected})`);
    }
  }
  for (const [id, expected] of knownUnverifiable) {
    if (!actualUnverifiable.has(id)) {
      const [plugin, file, kind, detail] = JSON.parse(id);
      stale.push(`vanished unverifiable: ${formatUnverifiable(plugin, file, kind, detail)} (known ${expected})`);
    }
  }

  if (exact) problems.push(...stale);
  if (problems.length > 0) return { status: EXIT.fail, knownCount: 0, summary: '', problems, notices: [], updateCommand: '' };

  let actualCount = 0;
  for (const count of actualViolations.values()) actualCount += count;
  for (const count of actualUnverifiable.values()) actualCount += count;
  const notices = exact ? [] : stale.map((line) => `notice: ${line}`);
  const updateCommand = notices.length > 0 ? UPDATE_KNOWN_COMMAND : '';
  const summary = actualCount > 0 ? `known findings: ${actualCount}, not release-ready` : '';
  return { status: EXIT.pass, knownCount: actualCount, summary, problems: [], notices, updateCommand };
}

/**
 * Produces an updated known-findings object from both finalized reports.
 * Removes vanished entries and lowers counts; refuses any new entry or higher count.
 */
export function updateKnownFindings(reports, known) {
  const collected = collectActualFindings(reports);
  if (collected.error) return { status: EXIT.unverifiable, problems: [collected.error], updated: null };
  const { actualViolations, actualUnverifiable } = collected;
  const knownViolations = new Map(known.violations.map((entry) => [violationKey(entry.plugin, entry.rule, entry.file, entry.detail ?? ''), entry]));
  const knownUnverifiable = new Map(known.unverifiable.map((entry) => [unverifiableKey(entry.plugin, entry.file, entry.kind, entry.detail ?? ''), entry.count]));
  const problems = additionsAndIncreases(actualViolations, actualUnverifiable, knownViolations, knownUnverifiable);
  if (problems.length > 0) return { status: EXIT.fail, problems, updated: null };

  const violations = known.violations.filter((entry) => actualViolations.has(violationKey(entry.plugin, entry.rule, entry.file, entry.detail ?? '')));
  const unverifiable = [];
  for (const entry of known.unverifiable) {
    const count = actualUnverifiable.get(unverifiableKey(entry.plugin, entry.file, entry.kind, entry.detail ?? ''));
    if (count !== undefined) unverifiable.push({ ...entry, count });
  }
  return { status: EXIT.pass, problems: [], updated: { schemaVersion: LIST_VERSION, violations, unverifiable } };
}

function worstStatus(first, second) {
  if (first === 1 || second === 1) return 1;
  if (first === 2 || second === 2) return 2;
  return 0;
}

function checksAgree(checksValue, reports) {
  const parts = checksValue.trim().split(/\s+/);
  const nums = parts.map((part) => (/^[012]$/.test(part) ? Number(part) : NaN));
  const httpExit = reports['http-mcp'].evidence.process.status;
  const stdioExit = reports['stdio-mcp'].evidence.process.status;
  const expected = [worstStatus(httpExit, stdioExit), httpExit, stdioExit];
  return nums.length === 3 && !nums.some((n, i) => n !== expected[i]);
}

async function main(argv) {
  let flags;
  try {
    flags = parseKnownArgs(argv);
  } catch {
    await writeRecord('unverifiable: invalid arguments\n', 'import-check.stderr');
    return EXIT.unverifiable;
  }
  const runRoot = flags['--run-root'];
  const knownFile = flags['--known'] ?? DEFAULT_KNOWN_FILE;
  if (!runRoot || !path.isAbsolute(runRoot)) {
    await writeRecord('unverifiable: --run-root must be an absolute path\n', 'import-check.stderr');
    return EXIT.unverifiable;
  }
  let known;
  try {
    known = readKnownFindings(knownFile);
  } catch (error) {
    await writeRecord(`unverifiable: ${error.message}\n`, 'import-check.stderr');
    return EXIT.unverifiable;
  }
  const reports = {};
  for (const plugin of PLUGINS) {
    try {
      reports[plugin] = readBoundedJson(path.join(runRoot, `import-check-${plugin}.json`), IMPORT_CHECK_LIMITS.reportBytes);
    } catch {
      await writeRecord(`unverifiable: missing or unreadable report for ${plugin}\n`, 'import-check.stderr');
      return EXIT.unverifiable;
    }
  }
  if (flags['--update']) {
    const result = updateKnownFindings(reports, known);
    if (flags['--checks'] !== undefined && result.status !== EXIT.unverifiable && !checksAgree(flags['--checks'], reports)) {
      await writeRecord(`unverifiable: finalize and checks=${flags['--checks']}\n`, 'import-check.stderr');
      return EXIT.unverifiable;
    }
    if (result.status !== EXIT.pass) {
      await writeRecord(`${result.problems.join('\n')}\n`, 'import-check.stderr');
      return result.status;
    }
    try {
      await writeRegularUtf8(knownFile, `${JSON.stringify(result.updated, null, 2)}\n`);
    } catch (error) {
      await writeRecord(`unverifiable: ${error.message}\n`, 'import-check.stderr');
      return EXIT.unverifiable;
    }
    const remaining = knownFindingsCount(result.updated);
    if (remaining > 0) await writeRecord(`known findings: ${remaining}, not release-ready\n`, 'import-check.stdout');
    return EXIT.pass;
  }

  const verdict = compareKnownFindings(reports, known, { exact: Boolean(flags['--exact']) });
  if (flags['--checks'] !== undefined && verdict.status !== EXIT.unverifiable && !checksAgree(flags['--checks'], reports)) {
    await writeRecord(`unverifiable: finalize and checks=${flags['--checks']}\n`, 'import-check.stderr');
    return EXIT.unverifiable;
  }
  if (verdict.status !== EXIT.pass) {
    await writeRecord(`${verdict.problems.join('\n')}\n`, 'import-check.stderr');
    return verdict.status;
  }
  const lines = [...verdict.notices];
  if (verdict.updateCommand) lines.push(`to update: ${verdict.updateCommand}`);
  if (verdict.summary) lines.push(verdict.summary);
  if (lines.length > 0) await writeRecord(`${lines.join('\n')}\n`, 'import-check.stdout');
  return EXIT.pass;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
