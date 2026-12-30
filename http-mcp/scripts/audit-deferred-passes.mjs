import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isRunPath, PROCESS, readExpected } from './run-test-files.mjs';

const FROZEN_ALLOWLIST_SHA256 = 'dfb9254115c5ad0ebaae92bea8ba7f0703b3fc154bba3d6258ef4f8b6e9c3a80';
const E_STAGES = ['r', 't27w', 'held'];
const SEGMENT = new Set(['P41d', 'P41dr', 'P41d2', 'P41d2a', 'P41d2b', 'P41d2br', 'P41d3',
  'P41d4', 'P41d4r', 'P41d4ra', 'P41d4rb', 'P41d5', 'P42aa2b']);
const BROWSER_GROUP_1 = new Set([
  ['test/browser/embedded-wallet-portal.browser.test.mjs', 'opt-in: a deliberate embedded choice survives later extension discovery; real SDK import; payments stay unavailable and no live transaction is attempted [browser-real + sdk-real + SIMULATED extension]'],
  ['test/browser/overnight-core-identity.browser.test.mjs', 'P5 [browser-real, C1 wording] simulated profile: sign-in, wallet link, purchase approval and status pages are headed and labelled SIMULATED; nothing says testnet without "not"'],
  ['test/browser/overnight-core-identity.browser.test.mjs', 'D1 [browser-real, accepting control] default profile: the existing wording is unchanged'],
  ['test/browser/portal.browser.test.mjs', 'OAuth account linking through the portal with a simulated wallet'],
  ['test/browser/portal.browser.test.mjs', 'embedded wallet without writes: the payment refusal does not point to an installed extension, which cannot pay either'],
].map(([file, test]) => JSON.stringify([file, test])));
const MIB = 1024 ** 2, MAX_RESULTS = 64 * MIB, MAX_LINE = 8 * MIB, MAX_FILES = 5000;
const COUNTS = ['pass', 'fail', 'skip', 'todo', 'cancel'];
const FIELDS = ['file', 'test', 'expect', 'card', 'issue', 'reason'];
const identity = ({ file, test, card }) => ({ file, test, card });
const key = ({ file, test }) => JSON.stringify([file, test]);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, fields) => record(value) && Object.keys(value).length === fields.length &&
  fields.every(field => Object.hasOwn(value, field));
const text = value => typeof value === 'string' && value.trim().length > 0;

function requireValid(condition, problem) {
  if (!condition) throw new Error(problem);
}

function checkSize(path, maximum = MIB) {
  const stat = statSync(path);
  requireValid(stat.isFile() && stat.size <= maximum, 'Invalid file or size: ' + path);
}

function readResults(path) {
  checkSize(path, MAX_RESULTS);
  const lines = readFileSync(path, 'utf8').replace(/\n$/, '').split('\n');
  requireValid(lines.length <= MAX_FILES, 'Too many results lines');
  const results = new Map();
  for (const line of lines) {
    requireValid(Buffer.byteLength(line) <= MAX_LINE, 'Oversized results line');
    const entry = JSON.parse(line);
    requireValid(exact(entry, ['file', 'exit', 'events']), 'Invalid results line');
    const { file, exit, events } = entry;
    requireValid(isRunPath(file) && file !== '.' && !file.endsWith('/') && !/[\\\0]|^[A-Za-z]:/.test(file) &&
      (exit === null || Number.isSafeInteger(exit)) && record(events), 'Invalid results for ' + file);
    requireValid(!results.has(file), 'Repeated results for ' + file);
    for (const [title, counts] of Object.entries(events)) {
      requireValid(exact(counts, COUNTS) && COUNTS.every(k => Number.isSafeInteger(counts[k]) && counts[k] >= 0),
        'Invalid counts for ' + file + ': ' + title);
    }
    results.set(file, entry);
  }
  return results;
}

function readList(path, field, digest) {
  checkSize(path);
  const bytes = readFileSync(path);
  if (digest) requireValid(createHash('sha256').update(bytes).digest('hex') === digest, 'Frozen fixture changed');
  const doc = JSON.parse(bytes);
  requireValid(exact(doc, ['schema', field]) && doc.schema === 1 && Array.isArray(doc[field]), 'Invalid ' + field);
  return doc[field];
}

function replay(fixturePath, revisionsPath) {
  const frozen = join(dirname(fixturePath), 'deferred-pass-allowlist-frozen.json');
  const rows = new Map();
  function add(row, group) {
    requireValid(exact(row, FIELDS) && FIELDS.every(field => text(row[field])) && isRunPath(row.file), 'Invalid fixture row');
    requireValid(!rows.has(key(row)), 'Duplicate fixture row: ' + row.test);
    rows.set(key(row), { row, group });
  }
  for (const row of readList(frozen, 'rows', FROZEN_ALLOWLIST_SHA256)) {
    const group = row.card === 'P42aa2b'
      ? (BROWSER_GROUP_1.has(key(row)) ? 'browser:group1' : 'browser')
      : (row.card === 'P41d' ? 'dh:' : 'e:') + row.file;
    add(row, group);
  }
  for (const entry of readList(revisionsPath, 'revisions')) {
    const fields = ['kind', 'file', 'test', 'card', 'old', 'new', 'reason'];
    const adding = entry?.kind === 'added-merged-row';
    if (adding) fields.push('stage');
    requireValid(exact(entry, fields) && text(entry.reason), 'Invalid revision');
    if (adding) {
      if (entry.stage === 't27w') {
        requireValid(entry.card === 'P41d4r', 'Changed wallet retirement identity: ' + entry.test);
      }
      requireValid(entry.old === null && (entry.stage === 'h5' || E_STAGES.includes(entry.stage)) &&
        ['file', 'test', 'card'].every(k => entry.new?.[k] === entry[k]), 'Invalid addition: ' + entry.test);
      add(entry.new, entry.stage === 'h5' ? 'h5' : 'e:' + entry.file);
    } else if (entry.kind === 'retired-row') {
      // The feature and its test were removed: the row may be neither listed nor run again.
      const item = rows.get(key(entry));
      requireValid(item?.group === 'browser' && !item.retired && item.row.card === entry.card && item.row.expect === entry.old &&
        entry.new === null, 'Invalid retirement: ' + entry.test);
      item.retired = true;
    } else {
      const row = rows.get(key(entry))?.row;
      requireValid(entry.kind === 'expect-revision' && row && row.card === entry.card && row.expect === entry.old &&
        text(entry.new) && entry.new !== entry.old, 'Invalid expectation revision: ' + entry.test);
      row.expect = entry.new;
    }
  }
  const fixture = readList(fixturePath, 'rows');
  requireValid(JSON.stringify([...rows.values()].map(item => item.row)) === JSON.stringify(fixture),
    'Fixture differs from the frozen rows and their revisions');
  return rows;
}

// Only a still-listed failure in this file can explain a nonzero exit during partial removal.
function provedExit(line, group, registry) {
  if (line.exit === 0) return true;
  if (line.exit !== 1 || (!group.startsWith('dh:') && group !== 'browser:group1')) return false;
  let failed = false;
  for (const [test, counts] of Object.entries(line.events)) {
    if (!counts.fail && !counts.cancel) continue;
    if (test === PROCESS || !registry.has(key({ file: line.file, test }))) return false;
    if (counts.fail) failed = true;
  }
  return failed;
}

function checkEvidence({ row, group }, line, live, registry) {
  if (!line || line.exit === null || !Object.hasOwn(line.events, row.test)) return false;
  const counts = line.events[row.test];
  const outcome = live ? 'fail' : 'pass';
  return COUNTS.every(k => counts[k] === (k === outcome ? 1 : 0)) &&
    (live || provedExit(line, group, registry));
}

function removalState(groups, problems) {
  let total = 0, removed = 0, later = false;
  for (const [group, counts] of groups) {
    if (group.startsWith('dh:')) {
      total += counts.total;
      removed += counts.absent;
    } else if (counts.absent) {
      if (group === 'browser' || counts.absent !== counts.total) problems.push('Invalid removal from ' + group);
      if (group.startsWith('e:')) later = true;
    }
  }
  const recovery = groups.get('h5');
  if (removed < total && (later || recovery?.absent)) problems.push('Delivery and handoff tests remain');
  if (later && recovery && !recovery.absent) problems.push('Recovery tests remain');
  if (problems.length) return null;
  if (later) return 'E';
  if (recovery?.absent) return 'D';
  if (removed === total) return 'C';
  return removed ? 'B' : 'A';
}

/** Return the removal state, absent identities and problems. Invalid inputs give a null state and a diagnostic. */
export function auditDeferredPasses({ resultsPath, fixturePath, revisionsPath, registryPath }) {
  const problems = [], absent = [];
  try {
    const rows = replay(fixturePath, revisionsPath);
    checkSize(registryPath);
    const registry = readExpected(registryPath);
    const results = readResults(resultsPath);
    const groups = new Map();
    for (const [id, live] of registry) {
      const expected = rows.get(id);
      if (expected ? JSON.stringify(live) !== JSON.stringify(expected.row) : SEGMENT.has(live.card)) {
        problems.push('Unreviewed registry row: ' + live.file + ': ' + live.test);
      }
    }
    for (const [id, item] of rows) {
      const { group, row } = item;
      const live = registry.has(id);
      if (item.retired) {
        absent.push(identity(row));
        if (live) problems.push('Retired row is still listed: ' + row.file + ': ' + row.test);
        const events = results.get(row.file)?.events;
        if (events && Object.hasOwn(events, row.test)) problems.push('Retired test still runs: ' + row.file + ': ' + row.test);
        continue;
      }
      if (!groups.has(group)) groups.set(group, { total: 0, absent: 0 });
      groups.get(group).total++;
      if (!live) {
        absent.push(identity(row));
        groups.get(group).absent++;
      }
      if (!checkEvidence(item, results.get(row.file), live, registry)) {
        problems.push('Expected one ' + (live ? 'failure' : 'pass') + ' and a valid exit for ' + row.file + ': ' + row.test);
      }
    }
    return { state: removalState(groups, problems), absent, problems };
  } catch (error) {
    return { state: null, absent, problems: [error.message] };
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) {
    console.error('Usage: node scripts/audit-deferred-passes.mjs <resultsPath>');
    process.exitCode = 2;
  } else {
    const root = fileURLToPath(new URL('../test/', import.meta.url));
    const { state, problems } = auditDeferredPasses({ resultsPath: process.argv[2],
      fixturePath: join(root, 'fixtures/deferred-pass-allowlist.json'),
      revisionsPath: join(root, 'fixtures/deferred-pass-revisions.json'),
      registryPath: join(root, 'expected-until-card.json') });
    console.log('Deferred test state:', state);
    for (const problem of problems) console.error(problem);
    process.exitCode = problems.length ? 1 : 0;
  }
}
