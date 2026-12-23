import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  compareKnownFindings, DEFAULT_KNOWN_FILE, isReleaseReadyKnownFindings, knownFindingsCount, readKnownFindings,
} from '../../scripts/ci/import-check-known.mjs';
import { makeTempDir, REPO_ROOT } from '../lib/gate-fixtures.mjs';
import { makeFlowCheckout, PRODUCT_VIOLATION, runFlow } from '../lib/import-check-flow-fixtures.mjs';

const CLI = path.join(REPO_ROOT, 'scripts', 'ci', 'import-check-known.mjs');
const RUN_ID = 'a'.repeat(32);

function makeCheckerReport({ violations = [], unverifiable = [] } = {}) {
  const exitCode = violations.length ? 1 : unverifiable.length ? 2 : 0;
  const status = ['pass', 'violation', 'unverifiable'][exitCode];
  const family = (graph) => {
    const belongs = (item) => (item.chainKind === 'import') === graph;
    const vs = violations.filter(belongs);
    const us = unverifiable.filter(belongs);
    const rules = {};
    for (const { rule } of [...vs, ...us]) rules[rule] = (rules[rule] ?? 0) + 1;
    const fExit = vs.length ? 1 : us.length ? 2 : 0;
    return { violations: vs.length, unverifiable: us.length, status: ['pass', 'violation', 'unverifiable'][fExit], rules };
  };
  return {
    schemaVersion: 1,
    status,
    exitCode,
    summary: { graph: family(true), inventory: family(false), overall: { violations: violations.length, unverifiable: unverifiable.length, status, exitCode } },
    entries: [{ name: 'tool_a', modules: ['src/app.mjs'], reachesClient: true }],
    modules: ['src/app.mjs'],
    edges: [],
    waivers: [],
    skipped: [],
    violations,
    unverifiable,
  };
}

function makeFinalReport(plugin, { violations = [], unverifiable = [], processOverride = {}, reportOverride = {}, fields = {} } = {}) {
  const report = { ...makeCheckerReport({ violations, unverifiable }), ...reportOverride };
  const status = report.exitCode === 0 ? 'pass' : report.exitCode === 1 ? 'fail' : 'unverifiable';
  const cause = report.exitCode === 0 ? null : report.exitCode === 1 ? 'checker-suite-failed' : 'checker-unverifiable';
  return {
    schemaVersion: 1,
    plugin,
    status,
    cause,
    runIdentity: RUN_ID,
    evidence: { process: { status: report.exitCode, signal: null, ...processOverride }, report },
    ...fields,
  };
}

const violationItem = (rule, file, detail = '') => ({ rule, file, line: 10, detail, chainKind: 'import', chain: [file], entry: 'tool_a' });
const unverifiableItem = (rule, file) => ({ rule, file, line: 5, detail: '', chainKind: 'import', chain: [file], entry: 'tool_a' });

const KNOWN_PRODUCT_VIOLATION = {
  schemaVersion: 1,
  violations: [{
    plugin: 'http-mcp',
    rule: 'local-dacs-module',
    file: 'src/dacs/local.mjs',
    export: '(module)',
    cause: 'local-dacs-module: fixture module under forbidden directory',
    removal: 'Remove the local module and import from the published SDK package',
  }],
  unverifiable: [],
};

test('committed import-check-known-findings.json is valid, holds all 22 violations and 212 unverifiable findings without line numbers, and refuses release', () => {
  const known = readKnownFindings(DEFAULT_KNOWN_FILE);
  assert.equal(known.violations.filter((v) => v.plugin === 'http-mcp').length, 5);
  assert.equal(known.violations.filter((v) => v.plugin === 'stdio-mcp').length, 17);
  assert.equal(known.unverifiable.filter((u) => u.plugin === 'http-mcp').reduce((s, u) => s + u.count, 0), 83);
  assert.equal(known.unverifiable.filter((u) => u.plugin === 'stdio-mcp').reduce((s, u) => s + u.count, 0), 129);
  assert.equal(knownFindingsCount(known), 234);
  assert.equal(isReleaseReadyKnownFindings(known), false);
  const raw = readFileSync(DEFAULT_KNOWN_FILE, 'utf8');
  assert.doesNotMatch(raw, /"line"\s*:/, 'no line numbers in the checked-in list');
});

test('new finding or unverifiable count mismatch is red (exit 1)', async () => {
  const run = await runFlow(makeFlowCheckout({ files: PRODUCT_VIOLATION }));
  assert.equal(run.conclusion, 'failure');
  assert.equal(run.steps.at(-1).status, 1);
  assert.match(run.steps.at(-1).stderr, /new violation: http-mcp local-dacs-module src\/dacs\/local\.mjs \(module\)/);

  const known = {
    schemaVersion: 1,
    violations: [],
    unverifiable: [{ plugin: 'http-mcp', file: 'src/app.mjs', kind: 'computed-member-read', count: 2 }],
  };
  const higher = compareKnownFindings({
    'http-mcp': makeFinalReport('http-mcp', { unverifiable: [unverifiableItem('computed-member-read', 'src/app.mjs'), unverifiableItem('computed-member-read', 'src/app.mjs'), unverifiableItem('computed-member-read', 'src/app.mjs')] }),
    'stdio-mcp': makeFinalReport('stdio-mcp'),
  }, known);
  assert.equal(higher.status, 1);
  assert.match(higher.problems[0], /count mismatch.*actual 3, known 2/);

  const lower = compareKnownFindings({
    'http-mcp': makeFinalReport('http-mcp', { unverifiable: [unverifiableItem('computed-member-read', 'src/app.mjs')] }),
    'stdio-mcp': makeFinalReport('stdio-mcp'),
  }, known);
  assert.equal(lower.status, 1);
  assert.match(lower.problems[0], /count mismatch.*actual 1, known 2/);

  const unlistedUnverifiable = compareKnownFindings({
    'http-mcp': makeFinalReport('http-mcp', { unverifiable: [unverifiableItem('computed-member-read', 'src/app.mjs'), unverifiableItem('computed-member-read', 'src/app.mjs'), unverifiableItem('computed-export', 'src/other.mjs')] }),
    'stdio-mcp': makeFinalReport('stdio-mcp'),
  }, known);
  assert.equal(unlistedUnverifiable.status, 1);
  assert.match(unlistedUnverifiable.problems[0], /new unverifiable: http-mcp src\/other\.mjs computed-export/);
});

test('vanished entry in the known-findings list is red (exit 1)', async () => {
  const run = await runFlow(makeFlowCheckout({
    files: { 'scripts/ci/import-check-known-findings.json': JSON.stringify(KNOWN_PRODUCT_VIOLATION) + '\n' },
  }));
  assert.equal(run.conclusion, 'failure');
  assert.equal(run.steps.at(-1).status, 1);
  assert.match(run.steps.at(-1).stderr, /vanished violation: http-mcp local-dacs-module src\/dacs\/local\.mjs \(module\)/);

  const vanishedUnverifiable = compareKnownFindings({
    'http-mcp': makeFinalReport('http-mcp'),
    'stdio-mcp': makeFinalReport('stdio-mcp'),
  }, {
    schemaVersion: 1,
    violations: [],
    unverifiable: [{ plugin: 'stdio-mcp', file: 'src/app.mjs', kind: 'computed-member-read', count: 1 }],
  });
  assert.equal(vanishedUnverifiable.status, 1);
  assert.match(vanishedUnverifiable.problems[0], /vanished unverifiable: stdio-mcp src\/app\.mjs computed-member-read/);
});

test('exact known findings end green with plain last line and step summary', async () => {
  const summaryFile = path.join(makeTempDir('step-summary'), 'summary.md');
  writeFileSync(summaryFile, '');
  const run = await runFlow(makeFlowCheckout({
    files: {
      ...PRODUCT_VIOLATION,
      'scripts/ci/import-check-known-findings.json': JSON.stringify(KNOWN_PRODUCT_VIOLATION) + '\n',
    },
  }), { env: { GITHUB_STEP_SUMMARY: summaryFile } });
  const last = run.steps.at(-1);
  assert.equal(run.conclusion, 'success', last.stderr);
  assert.equal(last.status, 0);
  const lastLine = last.stdout.trimEnd().split('\n').at(-1);
  assert.equal(lastLine, 'known findings: 1, not release-ready');
  assert.equal(readFileSync(summaryFile, 'utf8').trim(), 'known findings: 1, not release-ready');
});

test('release is refused until both violations and unverifiable lists are empty', () => {
  const violationOnly = { schemaVersion: 1, violations: KNOWN_PRODUCT_VIOLATION.violations, unverifiable: [] };
  const unverifiableOnly = { schemaVersion: 1, violations: [], unverifiable: [{ plugin: 'http-mcp', file: 'src/app.mjs', kind: 'computed-member-read', count: 1 }] };
  const bothEmpty = { schemaVersion: 1, violations: [], unverifiable: [] };
  assert.equal(isReleaseReadyKnownFindings(violationOnly), false);
  assert.equal(isReleaseReadyKnownFindings(unverifiableOnly), false);
  assert.equal(isReleaseReadyKnownFindings(bothEmpty), true);
});

test('a failed or missing report, a killed checker or a damaged list is red (exit 2), never known', () => {
  const emptyKnown = { schemaVersion: 1, violations: [], unverifiable: [] };

  // Missing/null evidence (failed or not-run report)
  const failedReport = compareKnownFindings({
    'http-mcp': { schemaVersion: 1, plugin: 'http-mcp', status: 'unverifiable', cause: 'preparation-failed', runIdentity: RUN_ID, evidence: null },
    'stdio-mcp': makeFinalReport('stdio-mcp'),
  }, emptyKnown);
  assert.equal(failedReport.status, 2);

  // Killed checker (signal !== null)
  const killedChecker = compareKnownFindings({
    'http-mcp': makeFinalReport('http-mcp', { processOverride: { status: null, signal: 'SIGKILL' } }),
    'stdio-mcp': makeFinalReport('stdio-mcp'),
  }, emptyKnown);
  assert.equal(killedChecker.status, 2);

  // Configuration/check failure
  const configFailure = compareKnownFindings({
    'http-mcp': {
      schemaVersion: 1, plugin: 'http-mcp', status: 'unverifiable', cause: 'checker-unverifiable', runIdentity: RUN_ID,
      evidence: {
        process: { status: 2, signal: null },
        report: {
          schemaVersion: 1, status: 'unverifiable', exitCode: 2,
          summary: {
            graph: { violations: 0, unverifiable: 0, status: 'pass', rules: {} },
            inventory: { violations: 0, unverifiable: 1, status: 'unverifiable', rules: { 'configuration-or-check-failure': 1 } },
            overall: { violations: 0, unverifiable: 1, status: 'unverifiable', exitCode: 2 },
          },
          entries: [], modules: [], edges: [], waivers: [], skipped: [], violations: [],
          unverifiable: [{ rule: 'configuration-or-check-failure', file: '.', line: 0, detail: 'check-failure' }],
        },
      },
    },
    'stdio-mcp': makeFinalReport('stdio-mcp'),
  }, emptyKnown);
  assert.equal(configFailure.status, 2);

  // CLI: missing report file
  const dir = makeTempDir('known-cli');
  const knownPath = path.join(dir, 'known.json');
  writeFileSync(knownPath, JSON.stringify(emptyKnown));
  const missingReport = spawnSync(process.execPath, [CLI, '--run-root', dir, '--known', knownPath, '--checks', '0 0 0'], { encoding: 'utf8' });
  assert.equal(missingReport.status, 2);

  // CLI: damaged list (invalid JSON, line field, duplicate)
  writeFileSync(path.join(dir, 'import-check-http-mcp.json'), JSON.stringify(makeFinalReport('http-mcp')));
  writeFileSync(path.join(dir, 'import-check-stdio-mcp.json'), JSON.stringify(makeFinalReport('stdio-mcp')));
  for (const damaged of [
    '{not json',
    JSON.stringify({ schemaVersion: 1, violations: [{ ...KNOWN_PRODUCT_VIOLATION.violations[0], line: 5 }], unverifiable: [] }),
    JSON.stringify({ schemaVersion: 1, violations: [KNOWN_PRODUCT_VIOLATION.violations[0], KNOWN_PRODUCT_VIOLATION.violations[0]], unverifiable: [] }),
    JSON.stringify({ schemaVersion: 1, violations: [], unverifiable: [{ plugin: 'http-mcp', file: 'src/app.mjs', kind: 'computed-member-read', count: 0 }] }),
  ]) {
    writeFileSync(knownPath, damaged);
    const res = spawnSync(process.execPath, [CLI, '--run-root', dir, '--known', knownPath, '--checks', '0 0 0'], { encoding: 'utf8' });
    assert.equal(res.status, 2, damaged);
  }
  assert.ok(violationItem('local-dacs-module', 'src/dacs/x.mjs').rule === 'local-dacs-module');
});
