import { isDeepStrictEqual } from 'node:util';
import { decodeUtf8Strict, GateInputError } from '../public-gate/objects.mjs';

const MAX_TEXT = 4096;
const MAX_ROWS = 20000;
const STATUS = ['pass', 'violation', 'unverifiable'];
const CREDIT = ['pass', 'fail', 'unverifiable'];
const CAUSE = [null, 'checker-suite-failed', 'checker-unverifiable'];
const FAILURE = 'configuration-or-check-failure';
const text = (value) => typeof value === 'string' && value.length <= MAX_TEXT;
const boolean = (value) => typeof value === 'boolean';
const line = (value) => Number.isSafeInteger(value) && value >= 0;
const list = (accept) => (rows) => Array.isArray(rows) && rows.length <= MAX_ROWS && rows.every(accept);
const row = (fields) => (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === Object.keys(fields).length && Object.entries(fields).every(([key, accept]) => Object.hasOwn(value, key) && accept(value[key]));
const finding = row({
  rule: (name) => text(name) && name !== FAILURE && /^[a-z][a-z0-9-]{0,63}$/.test(name), file: text, line, detail: text,
  chainKind: (kind) => ['inventory', 'import'].includes(kind), chain: (items) => list(text)(items) && items.length > 0,
  entry: (name) => name === null || text(name),
});
const caught = row({
  rule: (name) => name === FAILURE, file: (file) => file === '.', line: (number) => number === 0,
  detail: (detail) => ['arguments-failure', 'configuration-failure', 'check-failure'].includes(detail),
});
const entryRow = (value) => row({ name: text, modules: list(text), reachesClient: boolean })(value)
  || row({ name: text, modules: list(text), reachesClient: boolean, callbackReachesClient: boolean, terminal: text })(value);
const validReport = row({
  schemaVersion: (version) => version === 1, status: text, exitCode: line, summary: (value) => value !== null,
  entries: list(entryRow), modules: list(text),
  edges: list(row({ from: text, to: text, kind: text, typeOnly: boolean })),
  waivers: list(row({ file: text, line, primitive: text, reason: text })),
  skipped: list(row({ entry: text, file: text, reason: text })),
  violations: list(finding), unverifiable: (rows) => list(finding)(rows) || (Array.isArray(rows) && rows.length === 1 && caught(rows[0])),
});

function counts(violations, unverifiable) {
  const exitCode = violations ? 1 : unverifiable ? 2 : 0;
  return { violations, unverifiable, status: STATUS[exitCode], exitCode };
}

function family(report, graph) {
  const belongs = (item) => (item.chainKind === 'import') === graph;
  const violations = report.violations.filter(belongs);
  const unverifiable = report.unverifiable.filter(belongs);
  const rules = new Map();
  for (const { rule } of [...violations, ...unverifiable]) rules.set(rule, (rules.get(rule) ?? 0) + 1);
  const { status } = counts(violations.length, unverifiable.length);
  return { violations: violations.length, unverifiable: unverifiable.length, status, rules: Object.fromEntries(rules) };
}

/** Returns the original checker report or throws invalid-schema for malformed rows or inconsistent totals. */
export function requireCheckerReport(report) {
  if (!validReport(report)) throw new GateInputError('invalid-schema');
  const { entries, modules, edges, waivers, skipped, violations, unverifiable } = report;
  const overall = counts(violations.length, unverifiable.length);
  if (report.status !== overall.status || report.exitCode !== overall.exitCode
    || (unverifiable[0]?.rule === FAILURE && [entries, modules, edges, waivers, skipped, violations].some((rows) => rows.length))
    || !isDeepStrictEqual(report.summary, { graph: family(report, true), inventory: family(report, false), overall })) {
    throw new GateInputError('invalid-schema');
  }
  return report;
}

/** Returns the checked outcome or throws invalid-schema or child-exit if the run cannot support it. */
export function creditOf(report, exitStatus) {
  requireCheckerReport(report);
  if (exitStatus !== report.exitCode || (exitStatus === 0 && !report.entries.length)) throw new GateInputError('child-exit');
  return { status: CREDIT[exitStatus], cause: CAUSE[exitStatus] };
}

/** Returns one validated report and its credit. Throws child-signal, invalid-json or a credit refusal. */
export function readCheckerReport({ status, signal, stdout }) {
  if (signal) throw new GateInputError('child-signal');
  let report;
  try {
    report = JSON.parse(decodeUtf8Strict(stdout) ?? '');
  } catch {
    throw new GateInputError('invalid-json');
  }
  return { report, ...creditOf(report, status) };
}
