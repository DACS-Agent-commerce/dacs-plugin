import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isRunPath } from '../../http-mcp/scripts/run-test-files.mjs';
import { parseFlags } from '../lib/choice.mjs';
import { decodeUtf8Strict } from '../public-gate/objects.mjs';
import { IMPORT_CHECK_LIMITS, writeRecord } from '../public-gate/redact.mjs';
import { requireCheckerReport } from './checker-report.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_KNOWN_FILE = path.join(SCRIPT_DIR, 'import-check-known-findings.json');
const PLUGINS = ['http-mcp', 'stdio-mcp'];
const RULE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const FAILURE_RULE = 'configuration-or-check-failure';
const VIOLATION_KEYS = 'cause,export,file,plugin,removal,rule';
const UNVERIFIABLE_KEYS = 'count,file,kind,plugin';
const MAX_KNOWN_BYTES = 1024 * 1024;
const EXIT = { pass: 0, fail: 1, unverifiable: 2 };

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

/** Deterministic export/symbol identifier for one checker violation, with no line number. */
export function violationExportOf(violation) {
  if (violation.rule === 'local-protocol-primitive') {
    const colon = violation.detail.indexOf(':');
    return colon >= 0 ? violation.detail.slice(colon + 1) : violation.detail;
  }
  if (violation.rule === 'missing-handler-registration') return violation.detail.split(':')[0];
  return violation.detail === '' ? '(module)' : violation.detail;
}

const violationKey = (plugin, rule, file, symbol) => JSON.stringify([plugin, rule, file, symbol]);
const unverifiableKey = (plugin, file, kind) => JSON.stringify([plugin, file, kind]);

/** Validates and parses the checked-in known-findings JSON file. Throws on any schema error, line number or duplicate. */
export function readKnownFindings(file = DEFAULT_KNOWN_FILE) {
  const data = readBoundedJson(file, MAX_KNOWN_BYTES);
  if (!hasKeys(data, 'schemaVersion,unverifiable,violations') || data.schemaVersion !== 1 || !Array.isArray(data.violations) || !Array.isArray(data.unverifiable)) {
    throw new Error('known findings list is malformed');
  }
  const seenViolations = new Set();
  for (const entry of data.violations) {
    const valid = hasKeys(entry, VIOLATION_KEYS) && PLUGINS.includes(entry.plugin) && RULE_ID.test(entry.rule)
      && isRunPath(entry.file) && singleLine(entry.export) && singleLine(entry.cause) && singleLine(entry.removal);
    if (!valid) throw new Error('known violation entry is malformed');
    const id = violationKey(entry.plugin, entry.rule, entry.file, entry.export);
    if (seenViolations.has(id)) throw new Error(`duplicate known violation: ${id}`);
    seenViolations.add(id);
  }
  const seenUnverifiable = new Set();
  for (const entry of data.unverifiable) {
    const valid = hasKeys(entry, UNVERIFIABLE_KEYS) && PLUGINS.includes(entry.plugin)
      && (entry.file === '.' || isRunPath(entry.file)) && RULE_ID.test(entry.kind)
      && Number.isSafeInteger(entry.count) && entry.count >= 1;
    if (!valid) throw new Error('known unverifiable entry is malformed');
    const id = unverifiableKey(entry.plugin, entry.file, entry.kind);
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

/**
 * Compares both finalized reports against the validated known-findings list.
 * Returns { status: 0 | 1 | 2, knownCount, summary, problems }.
 */
export function compareKnownFindings(reports, known) {
  for (const plugin of PLUGINS) {
    const error = validateFinalReport(plugin, reports?.[plugin]);
    if (error) return { status: EXIT.unverifiable, knownCount: 0, summary: '', problems: [error] };
  }
  if (reports['http-mcp'].runIdentity !== reports['stdio-mcp'].runIdentity) {
    return { status: EXIT.unverifiable, knownCount: 0, summary: '', problems: ['reports belong to different runs'] };
  }
  const problems = [];
  const knownViolations = new Map(known.violations.map((entry) => [violationKey(entry.plugin, entry.rule, entry.file, entry.export), entry]));
  const actualViolations = new Map();
  const knownUnverifiable = new Map(known.unverifiable.map((entry) => [unverifiableKey(entry.plugin, entry.file, entry.kind), entry.count]));
  const actualUnverifiable = new Map();

  for (const plugin of PLUGINS) {
    const checker = reports[plugin].evidence.report;
    for (const violation of checker.violations) {
      const symbol = violationExportOf(violation);
      const id = violationKey(plugin, violation.rule, violation.file, symbol);
      actualViolations.set(id, (actualViolations.get(id) ?? 0) + 1);
    }
    for (const item of checker.unverifiable) {
      const id = unverifiableKey(plugin, item.file, item.rule);
      actualUnverifiable.set(id, (actualUnverifiable.get(id) ?? 0) + 1);
    }
  }

  for (const [id, count] of actualViolations) {
    const [plugin, rule, file, symbol] = JSON.parse(id);
    if (!knownViolations.has(id)) problems.push(`new violation: ${plugin} ${rule} ${file} ${symbol}`);
    else if (count > 1) problems.push(`repeated violation: ${plugin} ${rule} ${file} ${symbol} (${count})`);
  }
  for (const [id] of knownViolations) {
    if (!actualViolations.has(id)) {
      const [plugin, rule, file, symbol] = JSON.parse(id);
      problems.push(`vanished violation: ${plugin} ${rule} ${file} ${symbol}`);
    }
  }
  for (const [id, count] of actualUnverifiable) {
    const [plugin, file, kind] = JSON.parse(id);
    const expected = knownUnverifiable.get(id);
    if (expected === undefined) problems.push(`new unverifiable: ${plugin} ${file} ${kind} (${count})`);
    else if (count !== expected) problems.push(`unverifiable count mismatch: ${plugin} ${file} ${kind} (actual ${count}, known ${expected})`);
  }
  for (const [id, expected] of knownUnverifiable) {
    if (!actualUnverifiable.has(id)) {
      const [plugin, file, kind] = JSON.parse(id);
      problems.push(`vanished unverifiable: ${plugin} ${file} ${kind} (known ${expected})`);
    }
  }

  if (problems.length > 0) return { status: EXIT.fail, knownCount: 0, summary: '', problems };
  const knownCount = knownFindingsCount(known);
  const summary = knownCount > 0 ? `known findings: ${knownCount}, not release-ready` : '';
  return { status: EXIT.pass, knownCount, summary, problems: [] };
}

function worstStatus(first, second) {
  if (first === 1 || second === 1) return 1;
  if (first === 2 || second === 2) return 2;
  return 0;
}

async function main(argv) {
  let flags;
  try {
    flags = parseFlags(argv, ['--run-root', '--known', '--checks']);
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
  const verdict = compareKnownFindings(reports, known);
  if (flags['--checks'] !== undefined && verdict.status !== EXIT.unverifiable) {
    const parts = flags['--checks'].trim().split(/\s+/);
    const nums = parts.map((part) => (/^[012]$/.test(part) ? Number(part) : NaN));
    const httpExit = reports['http-mcp'].evidence.process.status;
    const stdioExit = reports['stdio-mcp'].evidence.process.status;
    const expected = [worstStatus(httpExit, stdioExit), httpExit, stdioExit];
    if (nums.length !== 3 || nums.some((n, i) => n !== expected[i])) {
      await writeRecord(`unverifiable: finalize and checks=${flags['--checks']}\n`, 'import-check.stderr');
      return EXIT.unverifiable;
    }
  }
  if (verdict.status !== EXIT.pass) {
    await writeRecord(`${verdict.problems.join('\n')}\n`, 'import-check.stderr');
    return verdict.status;
  }
  if (verdict.summary) await writeRecord(`${verdict.summary}\n`, 'import-check.stdout');
  return EXIT.pass;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
