#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants, lstatSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeRecord } from '../public-gate/redact.mjs';

const MANIFEST = 'PROVENANCE.md';
const CATEGORIES = ['verbatim', 'edited', 'changed here', 'added', 'unknown'];
const ROW = /^\| `([^`]+)` \| `([0-9a-f]{40}|[0-9a-f]{64})` \| (.+) \|$/;
const HEADER = '| Path | Blob | Disposition |';
const SEPARATOR = '| --- | --- | --- |';
const TOTALS = /^Files: \d+ \(.+\)\.$/;

/** A refusal whose `record` names no path, so the command line may print it; the message has the detail for a test. */
class Refusal extends Error {
  constructor(message, record = message) {
    super(message);
    this.record = record;
  }
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function trackedEntries(repo) {
  const entries = new Map();
  for (const record of git(repo, ['ls-files', '--stage', '-z']).toString('utf8').split('\0')) {
    if (!record) continue;
    const match = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(record);
    if (!match || match[3] !== '0') throw new Refusal('unmerged or unreadable index entry');
    const [, mode, blob, , path] = match;
    if (!['100644', '100755', '120000'].includes(mode)) throw new Refusal(`unsupported tracked mode ${mode}: ${path}`, `unsupported tracked mode ${mode}`);
    if (path.includes('`') || path.includes('|') || /[\r\n\uFFFD]/.test(path)) throw new Refusal(`path cannot be represented in the provenance table: ${JSON.stringify(path)}`, 'a tracked path cannot be represented in the provenance table');
    entries.set(path, { mode, blob });
  }
  return entries;
}

export function worktreeEntries(repo, entries) {
  const algorithm = git(repo, ['rev-parse', '--show-object-format']).toString().trim();
  const result = new Map();
  for (const [path, entry] of entries) {
    let bytes;
    try {
      const location = resolve(repo, path);
      const stat = lstatSync(location);
      if (entry.mode === '120000') {
        if (!stat.isSymbolicLink()) throw new Error('expected a symlink');
        bytes = readlinkSync(location, { encoding: 'buffer' });
      } else {
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('expected a regular file');
        bytes = path === MANIFEST
          ? readFileSync(location, { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK })
          : readFileSync(location);
      }
      const blob = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      const current = { ...entry, blob };
      if (path === MANIFEST && stat.isFile()) current.text = bytes.toString('utf8');
      result.set(path, current);
    } catch (error) {
      result.set(path, { ...entry, blob: null, error: error.message });
    }
  }
  return result;
}

/** The category that a disposition starts with, alone or with text behind its delimiter. */
function categoryOf(disposition) {
  return CATEGORIES.find(category => {
    if (disposition === category) return true;
    // `verbatim` takes no note: a row that also records a change is `changed here`, not an unchanged copy.
    if (category === 'verbatim' || !disposition.startsWith(category)) return false;
    return /^[:; ]\s*[^\s:;]/.test(disposition.slice(category.length));
  });
}

export function parseManifest(text) {
  const lines = text.split('\n');
  const rows = [];
  const errors = [];
  let totalsIndex = -1;
  let table = false;
  let headerIndex = -1;
  for (const [index, line] of lines.entries()) {
    if (TOTALS.test(line)) {
      if (totalsIndex !== -1) errors.push({ code: 'totals', message: 'more than one totals line' });
      totalsIndex = index;
    }
    if (line === HEADER) {
      if (table) errors.push({ code: 'table', message: 'more than one provenance table' });
      table = true;
      headerIndex = index;
      continue;
    }
    if (!table) continue;
    if (index === headerIndex + 1) {
      if (line === SEPARATOR) continue;
      errors.push({ code: 'table', line: index + 1, message: 'the line below the table header is not its separator' });
    }
    if (line === '' && index === lines.length - 1) continue;
    const match = ROW.exec(line);
    if (!match) {
      errors.push({ code: 'row', line: index + 1, message: `malformed provenance row at line ${index + 1}` });
      continue;
    }
    const [, path, blob, disposition] = match;
    const category = categoryOf(disposition);
    if (!category) errors.push({ code: 'category', path, line: index + 1, message: `unknown disposition category: ${path}` });
    rows.push({ path, blob, disposition, category, line: index + 1 });
  }
  if (!table) errors.push({ code: 'table', message: 'provenance table is missing' });
  if (totalsIndex === -1) errors.push({ code: 'totals', message: 'totals line is missing or malformed' });
  return { lines, rows, errors, totalsIndex, headerIndex };
}

export function totalsLine(rows) {
  const counts = Object.fromEntries(CATEGORIES.map(category => [category, rows.filter(row => row.category === category).length]));
  const categories = CATEGORIES.filter(category => category !== 'unknown' || counts.unknown > 0);
  return `Files: ${rows.length} (${categories.map(category => `${category} ${counts[category]}`).join(', ')}).`;
}

export function inspectSnapshot(text, entries) {
  const parsed = parseManifest(text);
  const errors = [...parsed.errors];
  if (!text.endsWith('\n')) errors.push({ code: 'newline', message: 'PROVENANCE.md has no final newline' });
  const seen = new Set();
  for (const row of parsed.rows) {
    if (seen.has(row.path)) errors.push({ code: 'duplicate', path: row.path, line: row.line, message: `duplicate row: ${row.path}` });
    seen.add(row.path);
    if (row.path === MANIFEST) errors.push({ code: 'self', path: row.path, line: row.line, message: 'PROVENANCE.md must exclude itself (its hash would refer to itself)' });
    const entry = entries.get(row.path);
    if (!entry) errors.push({ code: 'deleted', path: row.path, line: row.line, message: `row is not tracked: ${row.path}` });
    else if (entry.error) errors.push({ code: 'unreadable', path: row.path, line: row.line, message: `cannot read ${row.path}: ${entry.error}` });
    else if (row.blob !== entry.blob) errors.push({ code: 'stale', path: row.path, line: row.line, message: `stale blob: ${row.path} (${row.blob} != ${entry.blob})` });
  }
  for (const [path, entry] of entries) {
    if (path === MANIFEST) continue;
    if (!seen.has(path)) errors.push({ code: 'missing', path, message: `tracked file has no row: ${path}` });
    if (entry.error && !seen.has(path)) errors.push({ code: 'unreadable', path, message: `cannot read ${path}: ${entry.error}` });
  }
  if (parsed.totalsIndex !== -1 && parsed.lines[parsed.totalsIndex] !== totalsLine(parsed.rows)) errors.push({ code: 'totals', message: `wrong totals; expected ${totalsLine(parsed.rows)}` });
  return { errors, rows: parsed.rows, tracked: entries.size, totals: totalsLine(parsed.rows) };
}

/** One line for each kind of error: its count and the first manifest lines. Paths stay out: scripts/ci prints none. */
export function summarize(errors) {
  return [...new Set(errors.map(error => error.code))].map(code => {
    const same = errors.filter(error => error.code === code);
    const lines = same.flatMap(error => error.line ?? []);
    const places = lines.length ? ` (PROVENANCE.md lines ${lines.slice(0, 20).join(', ')}${lines.length > 20 ? ', ...' : ''})` : '';
    return `${code}: ${same.length}${places}`;
  });
}

// Use the checked bytes without reopening the path after the worktree walk.
function manifestText(entries) {
  const text = entries.get(MANIFEST)?.text;
  if (text === undefined) throw new Refusal('PROVENANCE.md must be a tracked regular file');
  return text;
}

export function checkRepository(repo) {
  const index = trackedEntries(repo);
  const snapshots = [];
  if (!index.has(MANIFEST)) throw new Refusal('PROVENANCE.md is not tracked');
  const stagedText = git(repo, ['show', `:${MANIFEST}`]).toString('utf8');
  snapshots.push({ name: 'index', ...inspectSnapshot(stagedText, index) });
  const worktree = worktreeEntries(repo, index);
  const text = manifestText(worktree);
  snapshots.push({ name: 'worktree', ...inspectSnapshot(text, worktree) });
  return snapshots;
}

function changeReason(repo, { path, blob: oldBlob, line }, newBlob) {
  // A commit message is evidence of the recorded change, not a claim about an upstream origin.
  // The public gate refuses number-sign references in files, so `No.` replaces the sign in a subject.
  let recorded = [];
  try {
    const recordedBlob = git(repo, ['rev-parse', `HEAD:${path}`]).toString().trim();
    if (recordedBlob === newBlob) recorded = git(repo, ['log', '-1', '--format=%H%x00%s', '--', path]).toString().trim().split('\0');
  } catch {
    // New files or an incomplete history cannot establish a recorded change.
  }
  const [sha, subject] = recorded;
  if (sha && subject) return `recorded change ${sha}: ${subject.replaceAll('|', '\\|').replace(/(\w?)#(?=\d)/g, (_, before) => `${before && `${before} `}No. `)} (${oldBlob} to ${newBlob})`;
  if (sha) throw new Refusal(`commit ${sha} changed ${path} without a subject: describe the change in its existing row and update its blob to ${newBlob} before regenerating`, `the commit that changed the file of PROVENANCE.md line ${line} has no subject: describe the change in that row and update its blob to ${newBlob} before regenerating`);
  throw new Refusal(`describe the uncommitted change to ${path} in its existing row and update its blob to ${newBlob} before regenerating`, `describe the uncommitted change in the row at PROVENANCE.md line ${line} and update its blob to ${newBlob} before regenerating`);
}

export function regenerate(repo) {
  if (!constants.O_NOFOLLOW) throw new Refusal('writing PROVENANCE.md requires O_NOFOLLOW');
  const index = trackedEntries(repo);
  const entries = worktreeEntries(repo, index);
  const text = manifestText(entries);
  const parsed = parseManifest(text);
  if (parsed.errors.length) throw new Refusal(parsed.errors.map(error => error.message).join('\n'), summarize(parsed.errors).join('\n'));
  const existing = new Map();
  for (const row of parsed.rows) {
    if (existing.has(row.path)) throw new Refusal(`duplicate row: ${row.path}`, `duplicate row at PROVENANCE.md line ${row.line}`);
    existing.set(row.path, row);
  }
  const unknown = [];
  const paths = [...existing.keys()].filter(path => path !== MANIFEST && entries.has(path));
  paths.push(...[...entries.keys()].filter(path => path !== MANIFEST && !existing.has(path)).sort());
  const rows = paths.map(path => {
    const entry = entries.get(path);
    if (entry.error) throw new Refusal(`cannot read ${path}: ${entry.error}`, 'a tracked file cannot be read');
    const prior = existing.get(path);
    if (!prior) {
      unknown.push(path);
      return { path, blob: entry.blob, disposition: 'unknown: origin not established from git history', category: 'unknown' };
    }
    let { disposition, category } = prior;
    if (prior.blob !== entry.blob) {
      const reason = changeReason(repo, prior, entry.blob);
      if (category === 'verbatim') {
        disposition = `changed here: ${reason}; previous disposition: ${disposition}`;
        category = 'changed here';
      } else disposition += `; then changed here: ${reason}`;
    }
    return { path, blob: entry.blob, disposition, category };
  });
  const preamble = parsed.lines.slice(0, parsed.headerIndex);
  preamble[parsed.totalsIndex] = totalsLine(rows);
  if (rows.some(row => row.category === 'unknown') && !preamble.some(line => line.includes('Rows marked `unknown`'))) {
    preamble.splice(parsed.totalsIndex, 0, 'Rows marked `unknown` have no origin established from the available git history; their presence records coverage, not an attribution.', '');
  }
  const output = [...preamble, HEADER, SEPARATOR, ...rows.map(row => `| \`${row.path}\` | \`${row.blob}\` | ${row.disposition} |`)].join('\n') + '\n';
  const validation = inspectSnapshot(output, entries);
  if (validation.errors.length) throw new Refusal(validation.errors.map(error => error.message).join('\n'), summarize(validation.errors).join('\n'));
  // Refuse a link even if it replaced the manifest after the read.
  const flag = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_TRUNC;
  writeFileSync(resolve(repo, MANIFEST), output, { flag });
  return { rows: rows.length, unknown };
}

export async function main(args = process.argv.slice(2)) {
  if (args.some(arg => arg !== '--write')) throw new Refusal('usage: node scripts/ci/provenance.mjs [--write]');
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  if (args.includes('--write')) {
    const { rows, unknown } = regenerate(repo);
    await writeRecord(`Wrote ${rows} provenance rows, ${unknown.length} new with an unknown origin. Stage PROVENANCE.md and rerun the checker.\n`, 'provenance.stdout');
    return;
  }
  for (const { name, tracked, rows, errors } of checkRepository(repo)) {
    await writeRecord(`${name}: tracked=${tracked}, rows=${rows.length}, errors=${errors.length}\n`, 'provenance.stdout');
    if (errors.length) {
      process.exitCode = 1;
      await writeRecord(summarize(errors).map(line => `${name}: ${line}\n`).join(''), 'provenance.stderr');
    }
  }
}

/** True when this file is the script being run. An entry path that does not resolve, such as the `-` of a script on stdin, is an import. */
function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try {
    await main();
  } catch (error) {
    process.exitCode = 1;
    await writeRecord(`${error instanceof Refusal ? error.record : 'the check could not finish'}\n`, 'provenance.stderr');
  }
}
