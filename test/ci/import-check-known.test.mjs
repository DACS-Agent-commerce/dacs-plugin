import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  compareKnownFindings, DEFAULT_KNOWN_FILE, isReleaseReadyKnownFindings, knownFindingsCount, readKnownFindings, UPDATE_KNOWN_COMMAND,
} from '../../scripts/ci/import-check-known.mjs';
import { makeTempDir, REPO_ROOT } from '../lib/gate-fixtures.mjs';
import { makeFlowCheckout, PRODUCT_VIOLATION, runFlow } from '../lib/import-check-flow-fixtures.mjs';

const CLI = path.join(REPO_ROOT, 'scripts', 'ci', 'import-check-known.mjs');
const RUN_ID = 'a'.repeat(32);
const REASON = 'fixture reason';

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
const unverifiableItem = (rule, file, detail = 'obj[key]') => ({ rule, file, line: 5, detail, chainKind: 'import', chain: [file], entry: 'tool_a' });

const KNOWN_PRODUCT_VIOLATION = {
  schemaVersion: 2,
  violations: [{
    plugin: 'http-mcp',
    rule: 'local-dacs-module',
    file: 'src/dacs/local.mjs',
    count: 1,
    cause: 'local-dacs-module: fixture module under forbidden directory',
    removal: 'Remove the local module and import from the published SDK package',
  }],
  unverifiable: [],
};

function stageCliRun({ httpReport, stdioReport, known }) {
  const dir = makeTempDir('known-cli');
  const knownPath = path.join(dir, 'known.json');
  const rawKnown = `${JSON.stringify(known, null, 2)}\n`;
  writeFileSync(knownPath, rawKnown);
  writeFileSync(path.join(dir, 'import-check-http-mcp.json'), JSON.stringify(httpReport));
  writeFileSync(path.join(dir, 'import-check-stdio-mcp.json'), JSON.stringify(stdioReport));
  return { dir, knownPath, rawKnown };
}

test('committed import-check-known-findings.json is valid, holds all 17 violations and 302 unverifiable findings without line numbers, and refuses release', () => {
  const known = readKnownFindings(DEFAULT_KNOWN_FILE);
  assert.equal(known.violations.filter((v) => v.plugin === 'http-mcp').length, 6);
  assert.equal(known.violations.filter((v) => v.plugin === 'stdio-mcp').length, 11);
  assert.equal(known.unverifiable.filter((u) => u.plugin === 'http-mcp').reduce((s, u) => s + u.count, 0), 107);
  assert.equal(known.unverifiable.filter((u) => u.plugin === 'stdio-mcp').reduce((s, u) => s + u.count, 0), 195);
  assert.equal(knownFindingsCount(known), 319);
  assert.equal(isReleaseReadyKnownFindings(known), false);
  for (const v of known.violations.filter((entry) => entry.rule === 'local-protocol-primitive')) {
    assert.match(v.detail, /^[a-z][a-z0-9-]+:.+$/, `${v.plugin} ${v.file}: primitive name must be stored in detail`);
  }
  for (const u of known.unverifiable) {
    assert.equal(typeof u.detail, 'string', `${u.plugin} ${u.file} ${u.kind}: detail must be stored`);
    assert.ok(u.detail.length > 0);
    assert.ok(u.reason.length > 0, `${u.plugin} ${u.file} ${u.kind}: a reason must be stored`);
  }
  for (const u of known.unverifiable.filter((entry) => ['computed-member-read', 'computed-member-call'].includes(entry.kind))) {
    assert.match(u.detail, /[[\]]|… sha256:[0-9a-f]{64}$/, `${u.plugin} ${u.file} ${u.kind}: the detail is the code of the read or call`);
  }
  const raw = readFileSync(DEFAULT_KNOWN_FILE, 'utf8');
  assert.doesNotMatch(raw, /"line"\s*:/, 'no line numbers in the checked-in list');
});

test('new violation, repeated violation, new unverifiable and higher count are red (exit 1) in both default and --exact modes', async () => {
  const run = await runFlow(makeFlowCheckout({ files: PRODUCT_VIOLATION }));
  assert.equal(run.conclusion, 'failure');
  assert.equal(run.steps.at(-1).status, 1);
  assert.match(run.steps.at(-1).stderr, /new violation: http-mcp local-dacs-module src\/dacs\/local\.mjs \(module\)/);

  const known = {
    schemaVersion: 2,
    violations: KNOWN_PRODUCT_VIOLATION.violations,
    unverifiable: [{ plugin: 'http-mcp', file: 'src/app.mjs', kind: 'computed-member-read', detail: 'obj[key]', count: 2, reason: REASON }],
  };
  const cases = [
    [
      'new violation',
      { 'http-mcp': makeFinalReport('http-mcp', { violations: [violationItem('local-dacs-module', 'src/dacs/local.mjs'), violationItem('local-dacs-module', 'src/dacs/other.mjs')], unverifiable: [unverifiableItem('computed-member-read', 'src/app.mjs'), unverifiableItem('computed-member-read', 'src/app.mjs')] }), 'stdio-mcp': makeFinalReport('stdio-mcp') },
      /new violation: http-mcp local-dacs-module src\/dacs\/other\.mjs \(module\)/,
    ],
    [
      'repeated violation',
      { 'http-mcp': makeFinalReport('http-mcp', { violations: [violationItem('local-dacs-module', 'src/dacs/local.mjs'), violationItem('local-dacs-module', 'src/dacs/local.mjs')], unverifiable: [unverifiableItem('computed-member-read', 'src/app.mjs'), unverifiableItem('computed-member-read', 'src/app.mjs')] }), 'stdio-mcp': makeFinalReport('stdio-mcp') },
      /repeated violation: http-mcp local-dacs-module src\/dacs\/local\.mjs \(module\) \(2\)/,
    ],
    [
      'new unverifiable',
      { 'http-mcp': makeFinalReport('http-mcp', { violations: [violationItem('local-dacs-module', 'src/dacs/local.mjs')], unverifiable: [unverifiableItem('computed-member-read', 'src/app.mjs'), unverifiableItem('computed-member-read', 'src/app.mjs'), unverifiableItem('computed-export', 'src/other.mjs')] }), 'stdio-mcp': makeFinalReport('stdio-mcp') },
      /new unverifiable: http-mcp src\/other\.mjs computed-export obj\[key\] \(1\)/,
    ],
    [
      'higher unverifiable count',
      { 'http-mcp': makeFinalReport('http-mcp', { violations: [violationItem('local-dacs-module', 'src/dacs/local.mjs')], unverifiable: [unverifiableItem('computed-member-read', 'src/app.mjs'), unverifiableItem('computed-member-read', 'src/app.mjs'), unverifiableItem('computed-member-read', 'src/app.mjs')] }), 'stdio-mcp': makeFinalReport('stdio-mcp') },
      /unverifiable count mismatch: http-mcp src\/app\.mjs computed-member-read obj\[key\] \(actual 3, known 2\)/,
    ],
  ];
  for (const [label, reports, pattern] of cases) {
    for (const exact of [false, true]) {
      const verdict = compareKnownFindings(reports, known, { exact });
      assert.equal(verdict.status, 1, `${label} (exact=${exact})`);
      assert.match(verdict.problems[0], pattern, `${label} (exact=${exact})`);
    }
  }
});

test('vanished violation, vanished unverifiable and lower count exit 0 with notices, update command and actual count in default mode, and exit 1 in --exact mode', () => {
  const known = {
    schemaVersion: 2,
    violations: [
      ...KNOWN_PRODUCT_VIOLATION.violations,
      {
        plugin: 'stdio-mcp',
        rule: 'local-dacs-module',
        file: 'src/dacs/keep.ts',
        count: 1,
        cause: 'kept violation cause',
        removal: 'kept violation removal',
      },
    ],
    unverifiable: [
      { plugin: 'http-mcp', file: 'src/app.mjs', kind: 'computed-member-read', detail: 'obj[key]', count: 3, reason: REASON },
      { plugin: 'stdio-mcp', file: 'src/gone.ts', kind: 'computed-export', detail: 'obj[key]', count: 2, reason: REASON },
    ],
  };
  const reports = {
    'http-mcp': makeFinalReport('http-mcp', { unverifiable: [unverifiableItem('computed-member-read', 'src/app.mjs')] }),
    'stdio-mcp': makeFinalReport('stdio-mcp', { violations: [violationItem('local-dacs-module', 'src/dacs/keep.ts')] }),
  };

  // Default mode: exit 0, one plain notice per gone/lower entry, update command, actual found count (1 + 1 = 2)
  const relaxed = compareKnownFindings(reports, known);
  assert.equal(relaxed.status, 0);
  assert.equal(relaxed.knownCount, 2);
  assert.equal(relaxed.summary, 'known findings: 2, not release-ready');
  assert.equal(relaxed.updateCommand, UPDATE_KNOWN_COMMAND);
  assert.equal(relaxed.notices.length, 3);
  assert.match(relaxed.notices[0], /vanished violation: http-mcp local-dacs-module src\/dacs\/local\.mjs \(module\)/);
  assert.match(relaxed.notices[1], /lower unverifiable count: http-mcp src\/app\.mjs computed-member-read obj\[key\] \(actual 1, known 3\)/);
  assert.match(relaxed.notices[2], /vanished unverifiable: stdio-mcp src\/gone\.ts computed-export obj\[key\] \(known 2\)/);

  // CLI default mode vs --exact mode
  const { dir, knownPath } = stageCliRun({ httpReport: reports['http-mcp'], stdioReport: reports['stdio-mcp'], known });
  const cliDefault = spawnSync(process.execPath, [CLI, '--run-root', dir, '--known', knownPath], { encoding: 'utf8' });
  assert.equal(cliDefault.status, 0, cliDefault.stderr);
  const outLines = cliDefault.stdout.trimEnd().split('\n');
  assert.equal(outLines.length, 5);
  assert.match(outLines[0], /vanished violation: http-mcp local-dacs-module src\/dacs\/local\.mjs \(module\)/);
  assert.match(outLines[1], /lower unverifiable count: http-mcp src\/app\.mjs computed-member-read obj\[key\] \(actual 1, known 3\)/);
  assert.match(outLines[2], /vanished unverifiable: stdio-mcp src\/gone\.ts computed-export obj\[key\] \(known 2\)/);
  assert.ok(outLines[3].includes(UPDATE_KNOWN_COMMAND));
  assert.equal(outLines[4], 'known findings: 2, not release-ready');

  const cliExact = spawnSync(process.execPath, [CLI, '--run-root', dir, '--known', knownPath, '--exact'], { encoding: 'utf8' });
  assert.equal(cliExact.status, 1);
  assert.equal(cliExact.stdout, '');
  assert.match(cliExact.stderr, /vanished violation: http-mcp local-dacs-module src\/dacs\/local\.mjs \(module\)/);
  assert.match(cliExact.stderr, /unverifiable count mismatch: http-mcp src\/app\.mjs computed-member-read obj\[key\] \(actual 1, known 3\)/);
  assert.match(cliExact.stderr, /vanished unverifiable: stdio-mcp src\/gone\.ts computed-export obj\[key\] \(known 2\)/);
});

test('workflow enables --exact only for pull_request targeting main and push to refs/heads/main, and sends notices to the step summary otherwise', async () => {
  const checkout = makeFlowCheckout({
    files: { 'scripts/ci/import-check-known-findings.json': `${JSON.stringify(KNOWN_PRODUCT_VIOLATION, null, 2)}\n` },
  });
  const strictEvents = [
    ['pull_request to main', { event_name: 'pull_request', base_ref: 'main', ref: 'refs/pull/1/merge' }],
    ['push to main', { event_name: 'push', base_ref: '', ref: 'refs/heads/main' }],
  ];
  await Promise.all(strictEvents.map(async ([label, github]) => {
    const run = await runFlow(checkout, { github });
    assert.equal(run.conclusion, 'failure', label);
    assert.equal(run.steps.at(-1).status, 1, label);
    assert.match(run.steps.at(-1).stderr, /vanished violation: http-mcp local-dacs-module src\/dacs\/local\.mjs \(module\)/, label);
  }));

  const relaxedEvents = [
    ['pull_request to feature base', { event_name: 'pull_request', base_ref: 'phase0-completion', ref: 'refs/pull/2/merge' }],
    ['push to feature branch', { event_name: 'push', base_ref: '', ref: 'refs/heads/feature' }],
    ['push to tag named main', { event_name: 'push', base_ref: '', ref: 'refs/tags/main' }],
    ['workflow_dispatch on main', { event_name: 'workflow_dispatch', base_ref: '', ref: 'refs/heads/main' }],
  ];
  await Promise.all(relaxedEvents.map(async ([label, github]) => {
    const summaryFile = path.join(makeTempDir('step-summary'), 'summary.md');
    writeFileSync(summaryFile, '');
    const run = await runFlow(checkout, { github, env: { GITHUB_STEP_SUMMARY: summaryFile } });
    const last = run.steps.at(-1);
    assert.equal(run.conclusion, 'success', `${label}: ${last.stderr}`);
    assert.equal(last.status, 0, label);
    assert.match(last.stdout, /notice: vanished violation: http-mcp local-dacs-module src\/dacs\/local\.mjs \(module\)/, label);
    assert.ok(last.stdout.includes(UPDATE_KNOWN_COMMAND), label);
    assert.doesNotMatch(last.stdout, /^known findings:/m, `${label}: 0 findings left prints no not-release-ready line`);
    const summary = readFileSync(summaryFile, 'utf8');
    assert.match(summary, /notice: vanished violation: http-mcp local-dacs-module src\/dacs\/local\.mjs \(module\)/, label);
    assert.ok(summary.includes(UPDATE_KNOWN_COMMAND), label);
  }));
});

test('--update removes vanished entries and lowers counts while preserving remaining bytes and format, and refuses new or higher findings without writing', () => {
  const keptViolation = {
    plugin: 'stdio-mcp',
    rule: 'local-dacs-module',
    file: 'src/dacs/keep.ts',
    count: 1,
    cause: 'exact cause bytes — kept verbatim',
    removal: 'exact removal bytes — kept verbatim',
  };
  const initial = {
    schemaVersion: 2,
    violations: [...KNOWN_PRODUCT_VIOLATION.violations, keptViolation],
    unverifiable: [
      { plugin: 'http-mcp', file: 'src/app.mjs', kind: 'computed-member-read', detail: 'obj[key]', count: 4, reason: REASON },
      { plugin: 'stdio-mcp', file: 'buyer/src/wallet-seam.mjs', kind: 'unresolved-import', detail: '../dist/amount.js', count: 1, reason: REASON },
      { plugin: 'stdio-mcp', file: 'buyer/src/wallet-seam.mjs', kind: 'unresolved-import', detail: '../dist/spend.js', count: 1, reason: REASON },
      { plugin: 'stdio-mcp', file: 'src/gone.ts', kind: 'computed-export', detail: 'obj[key]', count: 2, reason: REASON },
    ],
  };

  // Removal + lower count: updates in place, keeps remaining bytes and format (including detail on kept entries)
  const shrink = stageCliRun({
    httpReport: makeFinalReport('http-mcp', { unverifiable: [unverifiableItem('computed-member-read', 'src/app.mjs'), unverifiableItem('computed-member-read', 'src/app.mjs')] }),
    stdioReport: makeFinalReport('stdio-mcp', {
      violations: [violationItem('local-dacs-module', 'src/dacs/keep.ts')],
      unverifiable: [unverifiableItem('unresolved-import', 'buyer/src/wallet-seam.mjs', '../dist/amount.js')],
    }),
    known: initial,
  });
  const ok = spawnSync(process.execPath, [CLI, '--run-root', shrink.dir, '--known', shrink.knownPath, '--update'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), 'known findings: 4, not release-ready');
  const expectedText = `${JSON.stringify({
    schemaVersion: 2,
    violations: [keptViolation],
    unverifiable: [
      { plugin: 'http-mcp', file: 'src/app.mjs', kind: 'computed-member-read', detail: 'obj[key]', count: 2, reason: REASON },
      { plugin: 'stdio-mcp', file: 'buyer/src/wallet-seam.mjs', kind: 'unresolved-import', detail: '../dist/amount.js', count: 1, reason: REASON },
    ],
  }, null, 2)}\n`;
  assert.equal(readFileSync(shrink.knownPath, 'utf8'), expectedText);

  // New violation: refuses, names it, writes nothing
  const newViol = stageCliRun({
    httpReport: makeFinalReport('http-mcp', { violations: [violationItem('local-dacs-module', 'src/dacs/added.mjs')] }),
    stdioReport: makeFinalReport('stdio-mcp', { violations: [violationItem('local-dacs-module', 'src/dacs/keep.ts')] }),
    known: initial,
  });
  const refuseNew = spawnSync(process.execPath, [CLI, '--run-root', newViol.dir, '--known', newViol.knownPath, '--update'], { encoding: 'utf8' });
  assert.equal(refuseNew.status, 1);
  assert.match(refuseNew.stderr, /new violation: http-mcp local-dacs-module src\/dacs\/added\.mjs \(module\)/);
  assert.equal(readFileSync(newViol.knownPath, 'utf8'), newViol.rawKnown, 'file unchanged on refused new violation');

  // Higher unverifiable count: refuses, names it, writes nothing
  const higherCount = stageCliRun({
    httpReport: makeFinalReport('http-mcp', { unverifiable: Array.from({ length: 5 }, () => unverifiableItem('computed-member-read', 'src/app.mjs')) }),
    stdioReport: makeFinalReport('stdio-mcp', { violations: [violationItem('local-dacs-module', 'src/dacs/keep.ts')] }),
    known: initial,
  });
  const refuseHigher = spawnSync(process.execPath, [CLI, '--run-root', higherCount.dir, '--known', higherCount.knownPath, '--update'], { encoding: 'utf8' });
  assert.equal(refuseHigher.status, 1);
  assert.match(refuseHigher.stderr, /unverifiable count mismatch: http-mcp src\/app\.mjs computed-member-read obj\[key\] \(actual 5, known 4\)/);
  assert.equal(readFileSync(higherCount.knownPath, 'utf8'), higherCount.rawKnown, 'file unchanged on refused higher count');

  // New unverifiable place: refuses, names it, writes nothing
  const newUnv = stageCliRun({
    httpReport: makeFinalReport('http-mcp', { unverifiable: [unverifiableItem('computed-export', 'src/new.mjs')] }),
    stdioReport: makeFinalReport('stdio-mcp', { violations: [violationItem('local-dacs-module', 'src/dacs/keep.ts')] }),
    known: initial,
  });
  const refuseNewUnv = spawnSync(process.execPath, [CLI, '--run-root', newUnv.dir, '--known', newUnv.knownPath, '--update'], { encoding: 'utf8' });
  assert.equal(refuseNewUnv.status, 1);
  assert.match(refuseNewUnv.stderr, /new unverifiable: http-mcp src\/new\.mjs computed-export obj\[key\] \(1\)/);
  assert.equal(readFileSync(newUnv.knownPath, 'utf8'), newUnv.rawKnown, 'file unchanged on refused new unverifiable');
});

test('an entry stands for one piece of code: code moved in the file stays known, another piece of code or one more on the same line is red, one fewer is a notice', async () => {
  const known = { schemaVersion: 2, violations: [], unverifiable: [{ plugin: 'http-mcp', file: 'src/app.mjs', kind: 'computed-member-read', detail: 'obj[key]', count: 2, reason: REASON }] };
  const cases = [
    ['as listed', 'export const app = (obj, key, other) => [obj[key], obj[key]];\n', 0, 0],
    ['one moved and one written with a space more', '// a line\nconst unrelated = 1;\nexport function app(obj, key) {\n  const first = obj[key];\n  return [first, unrelated, obj[ // a comment\n    key]].concat(obj[key]);\n}\n', 1, 1, /^new unverifiable: http-mcp src\/app\.mjs computed-member-read obj\[ key\] \(1\)\n$/],
    ['both moved, with other lines around them', '// a line\nconst unrelated = 1;\nexport function app(obj, key) {\n  const first = obj[key];\n  return [first, unrelated, obj[key]];\n}\n', 0, 0],
    ['one replaced on its own line', 'export const app = (obj, key, other) => [obj[key], other[key]];\n', 1, 1, /^new unverifiable: http-mcp src\/app\.mjs computed-member-read other\[key\] \(1\)\n$/],
    ['three on one line', 'export const app = (obj, key, other) => [obj[key], obj[key], obj[key]];\n', 1, 1, /^unverifiable count mismatch: http-mcp src\/app\.mjs computed-member-read obj\[key\] \(actual 3, known 2\)\n$/],
    ['one fewer', 'export const app = (obj, key, other) => [obj[key]];\n', 0, 1, /^unverifiable count mismatch: http-mcp src\/app\.mjs computed-member-read obj\[key\] \(actual 1, known 2\)\n$/],
    ['none left', 'export const app = (obj, key, other) => [obj, key, other];\n', 0, 1, /^vanished unverifiable: http-mcp src\/app\.mjs computed-member-read obj\[key\] \(known 2\)\n$/],
  ];
  for (let index = 0; index < cases.length; index += 2) {
    await Promise.all(cases.slice(index, index + 2).map(async ([label, source, status, exactStatus, problem]) => {
      const checkout = makeFlowCheckout({ files: { 'http-mcp/src/app.mjs': source, 'scripts/ci/import-check-known-findings.json': `${JSON.stringify(known, null, 2)}\n` } });
      const run = await runFlow(checkout, { github: { event_name: 'pull_request', base_ref: 'feature' } });
      const last = run.steps.at(-1);
      assert.equal(last.status, status, `${label}: ${last.stderr}`);
      if (status === 0) assert.equal(/^notice: /m.test(last.stdout), exactStatus === 1, label);
      else assert.match(last.stderr, problem, label);
      const exact = spawnSync(process.execPath, [CLI, '--run-root', run.env.DACS_IMPORT_CHECK_RUN_ROOT, '--known', path.join(checkout.dir, 'scripts/ci/import-check-known-findings.json'), '--exact'], { encoding: 'utf8' });
      assert.equal(exact.status, exactStatus, `${label} (exact): ${exact.stderr}`);
      if (exactStatus === 1) assert.match(exact.stderr, status === 0 ? problem : /^(new unverifiable|unverifiable count mismatch): /, label);
    }));
  }
});

test('exact known findings end green with plain last line and step summary', async () => {
  const summaryFile = path.join(makeTempDir('step-summary'), 'summary.md');
  writeFileSync(summaryFile, '');
  const run = await runFlow(makeFlowCheckout({
    files: {
      ...PRODUCT_VIOLATION,
      'scripts/ci/import-check-known-findings.json': `${JSON.stringify(KNOWN_PRODUCT_VIOLATION, null, 2)}\n`,
    },
  }), { env: { GITHUB_STEP_SUMMARY: summaryFile }, github: { event_name: 'pull_request', base_ref: 'main' } });
  const last = run.steps.at(-1);
  assert.equal(run.conclusion, 'success', last.stderr);
  assert.equal(last.status, 0);
  const lastLine = last.stdout.trimEnd().split('\n').at(-1);
  assert.equal(lastLine, 'known findings: 1, not release-ready');
  assert.equal(readFileSync(summaryFile, 'utf8').trim(), 'known findings: 1, not release-ready');
});

test('workflow with only unverifiable known findings ends green without continue-on-error, while status 2 with missing evidence stays red with exit 2', async () => {
  const workflowText = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'import-check.yml'), 'utf8');
  assert.doesNotMatch(workflowText, /continue-on-error/, 'import-check.yml must not use continue-on-error');

  const unverifiableOnlyKnown = {
    schemaVersion: 2,
    violations: [],
    unverifiable: [{ plugin: 'http-mcp', file: 'src/app.mjs', kind: 'computed-member-read', detail: 'obj[key]', count: 1, reason: REASON }],
  };
  const unverifiableCheckout = makeFlowCheckout({
    files: {
      'http-mcp/src/app.mjs': 'export function app(obj, key) { return obj[key]; }\n',
      'scripts/ci/import-check-known-findings.json': `${JSON.stringify(unverifiableOnlyKnown, null, 2)}\n`,
    },
  });
  for (const github of [{ event_name: 'pull_request', base_ref: 'feature' }, { event_name: 'pull_request', base_ref: 'main' }]) {
    const summaryFile = path.join(makeTempDir('step-summary'), 'summary.md');
    writeFileSync(summaryFile, '');
    const run = await runFlow(unverifiableCheckout, { env: { GITHUB_STEP_SUMMARY: summaryFile }, github });
    const last = run.steps.at(-1);
    assert.equal(run.conclusion, 'success', last.stderr);
    assert.equal(run.step('check_http').outcome, 'success');
    assert.equal(run.step('check_http').outputs.status, '2');
    assert.equal(run.step('check_stdio').outputs.status, '0');
    assert.equal(run.step('finalize').outcome, 'success');
    assert.equal(run.step('finalize').outputs.status, '2');
    assert.equal(run.step('real_graph').outcome, 'success');
    assert.equal(last.status, 0);
    assert.equal(last.stdout.trim(), 'known findings: 1, not release-ready');
    assert.equal(readFileSync(summaryFile, 'utf8').trim(), 'known findings: 1, not release-ready');
  }

  // Status 2 with missing evidence stays red with exit 2 (both in the workflow flow and in the last-step CLI directly)
  const missingEvidenceFlow = await runFlow(unverifiableCheckout, {
    before: (step) => (step.id === 'check_http' ? { DACS_IMPORT_CHECK_TARGET_COMMIT: 'e'.repeat(40) } : {}),
  });
  assert.equal(missingEvidenceFlow.step('check_http').outputs.status, '2');
  assert.equal(missingEvidenceFlow.step('finalize').outputs.status, '2');
  assert.equal(missingEvidenceFlow.reports['http-mcp'].evidence, null);
  assert.equal(missingEvidenceFlow.steps.at(-1).status, 2);
  assert.equal(missingEvidenceFlow.conclusion, 'failure');

  const staged = stageCliRun({
    httpReport: { schemaVersion: 1, plugin: 'http-mcp', status: 'unverifiable', cause: 'run-manifest-mismatch', runIdentity: RUN_ID, evidence: null },
    stdioReport: makeFinalReport('stdio-mcp'),
    known: unverifiableOnlyKnown,
  });
  const direct = spawnSync(process.execPath, [CLI, '--run-root', staged.dir, '--known', staged.knownPath, '--checks', '2 2 0'], { encoding: 'utf8' });
  assert.equal(direct.status, 2);
  assert.equal(direct.stderr, 'http-mcp: final report has no checker evidence (unverifiable/run-manifest-mismatch)\n');
});

test('replacing one unresolved import, entry-client-unverifiable tool or protocol primitive with another under the same key and count is red', () => {
  // Single unresolved import replaced by another in the same file with the same count (1 -> 1)
  const oneUnresolved = {
    schemaVersion: 2,
    violations: [],
    unverifiable: [{ plugin: 'stdio-mcp', file: 'buyer/src/wallet-seam.mjs', kind: 'unresolved-import', detail: '../dist/spend.js', count: 1, reason: REASON }],
  };
  const replacedOne = {
    'http-mcp': makeFinalReport('http-mcp'),
    'stdio-mcp': makeFinalReport('stdio-mcp', { unverifiable: [unverifiableItem('unresolved-import', 'buyer/src/wallet-seam.mjs', '../dist/other.js')] }),
  };
  for (const exact of [false, true]) {
    const verdict = compareKnownFindings(replacedOne, oneUnresolved, { exact });
    assert.equal(verdict.status, 1, `single replaced unresolved-import must be red (exact=${exact})`);
    assert.deepEqual(verdict.problems.slice(0, 1), ['new unverifiable: stdio-mcp buyer/src/wallet-seam.mjs unresolved-import ../dist/other.js (1)']);
  }

  // Three unresolved imports in the same file: one replaced by another keeping count 3
  const threeUnresolved = {
    schemaVersion: 2,
    violations: [],
    unverifiable: [
      { plugin: 'stdio-mcp', file: 'buyer/src/wallet-seam.mjs', kind: 'unresolved-import', detail: '../dist/amount.js', count: 1, reason: REASON },
      { plugin: 'stdio-mcp', file: 'buyer/src/wallet-seam.mjs', kind: 'unresolved-import', detail: '../dist/config.js', count: 1, reason: REASON },
      { plugin: 'stdio-mcp', file: 'buyer/src/wallet-seam.mjs', kind: 'unresolved-import', detail: '../dist/spend.js', count: 1, reason: REASON },
    ],
  };
  const replacedOfThree = {
    'http-mcp': makeFinalReport('http-mcp'),
    'stdio-mcp': makeFinalReport('stdio-mcp', {
      unverifiable: [
        unverifiableItem('unresolved-import', 'buyer/src/wallet-seam.mjs', '../dist/amount.js'),
        unverifiableItem('unresolved-import', 'buyer/src/wallet-seam.mjs', '../dist/config.js'),
        unverifiableItem('unresolved-import', 'buyer/src/wallet-seam.mjs', '../dist/other.js'),
      ],
    }),
  };
  for (const exact of [false, true]) {
    const verdict = compareKnownFindings(replacedOfThree, threeUnresolved, { exact });
    assert.equal(verdict.status, 1, `replaced 1 of 3 unresolved-import must be red (exact=${exact})`);
    assert.ok(verdict.problems.includes('new unverifiable: stdio-mcp buyer/src/wallet-seam.mjs unresolved-import ../dist/other.js (1)'));
  }

  // Removing one of the three without replacing it gives a notice by default and fails under --exact
  const removedOfThree = {
    'http-mcp': makeFinalReport('http-mcp'),
    'stdio-mcp': makeFinalReport('stdio-mcp', {
      unverifiable: [
        unverifiableItem('unresolved-import', 'buyer/src/wallet-seam.mjs', '../dist/amount.js'),
        unverifiableItem('unresolved-import', 'buyer/src/wallet-seam.mjs', '../dist/config.js'),
      ],
    }),
  };
  const removedDefault = compareKnownFindings(removedOfThree, threeUnresolved);
  assert.equal(removedDefault.status, 0);
  assert.equal(removedDefault.knownCount, 2);
  assert.deepEqual(removedDefault.notices, ['notice: vanished unverifiable: stdio-mcp buyer/src/wallet-seam.mjs unresolved-import ../dist/spend.js (known 1)']);
  const removedExact = compareKnownFindings(removedOfThree, threeUnresolved, { exact: true });
  assert.equal(removedExact.status, 1);
  assert.deepEqual(removedExact.problems, ['vanished unverifiable: stdio-mcp buyer/src/wallet-seam.mjs unresolved-import ../dist/spend.js (known 1)']);

  // entry-client-unverifiable: another tool taking the place of the listed tool is red
  const knownEntry = {
    schemaVersion: 2,
    violations: [],
    unverifiable: [{ plugin: 'http-mcp', file: '.', kind: 'entry-client-unverifiable', detail: 'search_agents:src/mcp/tools.mjs', count: 1, reason: REASON }],
  };
  const swappedEntry = {
    'http-mcp': makeFinalReport('http-mcp', { unverifiable: [unverifiableItem('entry-client-unverifiable', '.', 'get_listing:src/mcp/tools.mjs')] }),
    'stdio-mcp': makeFinalReport('stdio-mcp'),
  };
  assert.equal(compareKnownFindings(swappedEntry, knownEntry).status, 1);
  assert.deepEqual(compareKnownFindings(swappedEntry, knownEntry).problems, ['new unverifiable: http-mcp . entry-client-unverifiable get_listing:src/mcp/tools.mjs (1)']);

  // local-protocol-primitive: same file and symbol under a different primitive name is red
  const knownPrim = {
    schemaVersion: 2,
    violations: [{
      plugin: 'http-mcp',
      rule: 'local-protocol-primitive',
      file: 'public/portal-intent/intent.mjs',
      detail: 'agreement-hash:agreementHash',
      count: 1,
      cause: 'agreement-hash cause',
      removal: 'agreement-hash removal',
    }],
    unverifiable: [],
  };
  const swappedPrim = {
    'http-mcp': makeFinalReport('http-mcp', { violations: [violationItem('local-protocol-primitive', 'public/portal-intent/intent.mjs', 'canonical-json:agreementHash')] }),
    'stdio-mcp': makeFinalReport('stdio-mcp'),
  };
  assert.equal(compareKnownFindings(swappedPrim, knownPrim).status, 1);
  assert.deepEqual(compareKnownFindings(swappedPrim, knownPrim).problems, ['new violation: http-mcp local-protocol-primitive public/portal-intent/intent.mjs canonical-json:agreementHash']);
});

test('release is refused until both violations and unverifiable lists are empty', () => {
  const violationOnly = { schemaVersion: 2, violations: KNOWN_PRODUCT_VIOLATION.violations, unverifiable: [] };
  const unverifiableOnly = { schemaVersion: 2, violations: [], unverifiable: [{ plugin: 'http-mcp', file: 'src/app.mjs', kind: 'computed-member-read', detail: 'obj[key]', count: 1, reason: REASON }] };
  const bothEmpty = { schemaVersion: 2, violations: [], unverifiable: [] };
  assert.equal(isReleaseReadyKnownFindings(violationOnly), false);
  assert.equal(isReleaseReadyKnownFindings(unverifiableOnly), false);
  assert.equal(isReleaseReadyKnownFindings(bothEmpty), true);
});

test('two violations with one key, reports of two runs, and --checks mismatches each fail with their exact stderr line', () => {
  // Two violations with one key: refused with exact stderr in default, --exact and --update (writes nothing)
  const repeatedStage = stageCliRun({
    httpReport: makeFinalReport('http-mcp', {
      violations: [violationItem('local-dacs-module', 'src/dacs/local.mjs'), violationItem('local-dacs-module', 'src/dacs/local.mjs')],
    }),
    stdioReport: makeFinalReport('stdio-mcp'),
    known: KNOWN_PRODUCT_VIOLATION,
  });
  for (const extraArgs of [[], ['--exact'], ['--update']]) {
    const res = spawnSync(process.execPath, [CLI, '--run-root', repeatedStage.dir, '--known', repeatedStage.knownPath, ...extraArgs], { encoding: 'utf8' });
    assert.equal(res.status, 1, `repeated violation ${extraArgs.join(' ')}`);
    assert.equal(res.stderr, 'repeated violation: http-mcp local-dacs-module src/dacs/local.mjs (module) (2)\n');
    assert.equal(readFileSync(repeatedStage.knownPath, 'utf8'), repeatedStage.rawKnown);
  }

  // Reports of two different runs: exit 2 with exact stderr in compareKnownFindings and CLI modes
  const emptyKnown = { schemaVersion: 2, violations: [], unverifiable: [] };
  const differentRunReports = {
    'http-mcp': makeFinalReport('http-mcp', { fields: { runIdentity: 'a'.repeat(32) } }),
    'stdio-mcp': makeFinalReport('stdio-mcp', { fields: { runIdentity: 'b'.repeat(32) } }),
  };
  const diffVerdict = compareKnownFindings(differentRunReports, emptyKnown);
  assert.equal(diffVerdict.status, 2);
  assert.deepEqual(diffVerdict.problems, ['reports belong to different runs']);
  const diffStage = stageCliRun({ httpReport: differentRunReports['http-mcp'], stdioReport: differentRunReports['stdio-mcp'], known: emptyKnown });
  for (const extraArgs of [[], ['--exact'], ['--update']]) {
    const res = spawnSync(process.execPath, [CLI, '--run-root', diffStage.dir, '--known', diffStage.knownPath, ...extraArgs], { encoding: 'utf8' });
    assert.equal(res.status, 2, `different runs ${extraArgs.join(' ')}`);
    assert.equal(res.stderr, 'reports belong to different runs\n');
    assert.equal(readFileSync(diffStage.knownPath, 'utf8'), diffStage.rawKnown);
  }

  // --checks comparison: agreeing triplets pass; any mismatch or malformed value exits 2 with exact stderr
  const cases = [
    ['both pass', makeFinalReport('http-mcp'), makeFinalReport('stdio-mcp'), emptyKnown, '0 0 0', ['1 0 0', '0 1 0', '0 0 1', '2 0 0', '0 0', '', '0 0 3', '0 x 0']],
    [
      'violation + unverifiable',
      makeFinalReport('http-mcp', { violations: [violationItem('local-dacs-module', 'src/dacs/local.mjs')] }),
      makeFinalReport('stdio-mcp', { unverifiable: [unverifiableItem('computed-member-read', 'src/app.mjs')] }),
      { schemaVersion: 2, violations: KNOWN_PRODUCT_VIOLATION.violations, unverifiable: [{ plugin: 'stdio-mcp', file: 'src/app.mjs', kind: 'computed-member-read', detail: 'obj[key]', count: 1, reason: REASON }] },
      '1 1 2',
      ['2 1 2', '1 0 2', '1 1 0', '0 0 0'],
    ],
  ];
  for (const [label, httpReport, stdioReport, known, goodChecks, badList] of cases) {
    const staged = stageCliRun({ httpReport, stdioReport, known });
    const passRes = spawnSync(process.execPath, [CLI, '--run-root', staged.dir, '--known', staged.knownPath, '--checks', goodChecks, '--exact'], { encoding: 'utf8' });
    assert.equal(passRes.status, 0, `${label} good --checks: ${passRes.stderr}`);
    for (const badChecks of badList) {
      for (const extraArgs of [[], ['--exact'], ['--update']]) {
        const badRes = spawnSync(process.execPath, [CLI, '--run-root', staged.dir, '--known', staged.knownPath, '--checks', badChecks, ...extraArgs], { encoding: 'utf8' });
        assert.equal(badRes.status, 2, `${label} bad --checks=${JSON.stringify(badChecks)} ${extraArgs.join(' ')}`);
        assert.equal(badRes.stderr, `unverifiable: finalize and checks=${badChecks}\n`);
        assert.equal(readFileSync(staged.knownPath, 'utf8'), staged.rawKnown);
      }
    }
  }
});

test('a failed or missing report, a killed checker, conflicting flags or a damaged list is red (exit 2), never known', () => {
  const emptyKnown = { schemaVersion: 2, violations: [], unverifiable: [] };

  const failedReport = compareKnownFindings({
    'http-mcp': { schemaVersion: 1, plugin: 'http-mcp', status: 'unverifiable', cause: 'preparation-failed', runIdentity: RUN_ID, evidence: null },
    'stdio-mcp': makeFinalReport('stdio-mcp'),
  }, emptyKnown);
  assert.equal(failedReport.status, 2);

  const killedChecker = compareKnownFindings({
    'http-mcp': makeFinalReport('http-mcp', { processOverride: { status: null, signal: 'SIGKILL' } }),
    'stdio-mcp': makeFinalReport('stdio-mcp'),
  }, emptyKnown);
  assert.equal(killedChecker.status, 2);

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

  const dir = makeTempDir('known-cli');
  const knownPath = path.join(dir, 'known.json');
  writeFileSync(knownPath, JSON.stringify(emptyKnown));
  const missingReport = spawnSync(process.execPath, [CLI, '--run-root', dir, '--known', knownPath, '--checks', '0 0 0'], { encoding: 'utf8' });
  assert.equal(missingReport.status, 2);

  writeFileSync(path.join(dir, 'import-check-http-mcp.json'), JSON.stringify(makeFinalReport('http-mcp')));
  writeFileSync(path.join(dir, 'import-check-stdio-mcp.json'), JSON.stringify(makeFinalReport('stdio-mcp')));
  const conflicting = spawnSync(process.execPath, [CLI, '--run-root', dir, '--known', knownPath, '--exact', '--update'], { encoding: 'utf8' });
  assert.equal(conflicting.status, 2);
  const [violation] = KNOWN_PRODUCT_VIOLATION.violations;
  const primitive = { plugin: 'http-mcp', rule: 'local-protocol-primitive', file: 'src/app.mjs', detail: 'agreement-hash:agreementHash', count: 1, cause: 'c', removal: 'r' };
  const place = { plugin: 'http-mcp', file: 'src/app.mjs', kind: 'computed-member-read', detail: 'obj[key]', count: 1, reason: REASON };
  const listOf = (violations, unverifiable, schemaVersion = 2) => JSON.stringify({ schemaVersion, violations, unverifiable });
  const statusWith = (list) => {
    writeFileSync(knownPath, list);
    return spawnSync(process.execPath, [CLI, '--run-root', dir, '--known', knownPath, '--checks', '0 0 0'], { encoding: 'utf8' }).status;
  };
  assert.equal(statusWith(listOf([violation, primitive], [place])), 0, 'the undamaged list is read');
  assert.equal(statusWith(listOf([], [{ ...place, kind: 'parse-error', detail: undefined }])), 0, 'a rule about a whole file needs no detail');
  for (const damaged of [
    '{not json',
    listOf([violation], [], 1),
    listOf([{ ...violation, line: 5 }], []),
    listOf([violation, violation], []),
    listOf([{ ...violation, count: undefined }], []),
    listOf([{ ...violation, count: 2 }], []),
    listOf([{ ...violation, removal: undefined }], []),
    listOf([{ ...primitive, detail: 'agreementHash' }], []),
    listOf([{ ...primitive, detail: undefined }], []),
    listOf([{ ...primitive, rule: 'invalid-or-unused-waiver', detail: undefined }], []),
    listOf([], [{ ...place, line: 5 }]),
    listOf([], [place, place]),
    listOf([], [{ ...place, detail: '' }]),
    listOf([], [{ ...place, detail: undefined }]),
    listOf([], [{ ...place, detail: 'obj\n[key]' }]),
    listOf([], [{ ...place, count: 0 }]),
    listOf([], [{ ...place, reason: undefined }]),
    listOf([], [{ ...place, reason: ' ' }]),
  ]) assert.equal(statusWith(damaged), 2, damaged);
});
