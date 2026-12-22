import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { GateInputError } from '../../scripts/public-gate/objects.mjs';

const directory = new URL('../../stdio-mcp/test/fixtures/thin-plugin-reports/', import.meta.url);
const saved = (name) => JSON.parse(readFileSync(new URL(name, directory)));
const result = (report) => ({ status: report.exitCode, signal: null, stdout: Buffer.from(JSON.stringify(report)) });
const refused = (fn, cause = 'invalid-schema') => assert.throws(fn, (error) => error instanceof GateInputError && error.cause === cause);
const caught = (detail) => {
  const inventory = { violations: 0, unverifiable: 1, status: 'unverifiable', rules: { 'configuration-or-check-failure': 1 } };
  return {
    ...saved('pass.json'), status: 'unverifiable', exitCode: 2, entries: [], modules: [], edges: [],
    summary: { graph: saved('pass.json').summary.graph, inventory, overall: { violations: 0, unverifiable: 1, status: 'unverifiable', exitCode: 2 } },
    unverifiable: [{ rule: 'configuration-or-check-failure', file: '.', line: 0, detail }],
  };
};

test('a checker report counts only as one complete schema-1 document whose rows, summary and exit status agree: every malformed variant is refused with its own cause and every saved checker report keeps its own result', async () => {
  const { requireCheckerReport, creditOf, readCheckerReport } = await import('../../scripts/ci/checker-report.mjs');
  const files = readdirSync(directory).filter((file) => file.endsWith('.json'));
  assert.equal(files.length, 8);
  const reports = [...files.map(saved), ...['arguments-failure', 'configuration-failure', 'check-failure'].map(caught)];
  for (const report of reports) {
    const status = ['pass', 'fail', 'unverifiable'][report.exitCode];
    const cause = [null, 'checker-suite-failed', 'checker-unverifiable'][report.exitCode];
    assert.equal(requireCheckerReport(report), report);
    assert.deepEqual(creditOf(report, report.exitCode), { status, cause });
    assert.deepEqual(readCheckerReport(result(report)), { report, status, cause });
  }
  const pass = saved('pass.json');
  const violation = saved('forbidden-chain.json');
  const unknown = saved('unverifiable-import.json');
  const failure = caught('check-failure');
  const invalid = (report) => {
    refused(() => requireCheckerReport(report));
    refused(() => creditOf(report, report.exitCode));
    refused(() => readCheckerReport(result(report)));
  };
  for (const patch of [
    { schemaVersion: 2 }, { extra: true }, { exitCode: 0 }, { status: 'pass' }, { modules: [1] },
    { modules: ['x'.repeat(4097)] }, { modules: Array(20001).fill('') }, { edges: null }, { summary: null },
  ]) invalid({ ...violation, ...patch });
  for (const [family, patch] of [
    ['graph', { violations: 0 }], ['graph', { rules: {} }], ['inventory', { rules: { unseen: 1 } }],
    ['inventory', { status: 'violation' }], ['overall', { exitCode: 0 }], ['overall', { extra: 0 }],
  ]) {
    const summary = structuredClone(violation.summary);
    Object.assign(summary[family], patch);
    invalid({ ...violation, summary });
  }
  const badFinding = [
    { rule: 'Bad' }, { rule: 'a'.repeat(65) }, { file: 0 }, { line: -1 }, { detail: false }, { chainKind: 'graph' },
    { chain: 'file' }, { chain: [] }, { chain: [0] }, { entry: false },
  ];
  for (const [report, key, patches] of [
    [violation, 'violations', badFinding], [unknown, 'unverifiable', badFinding],
    [pass, 'entries', [{ name: 1 }, { modules: [null] }, { reachesClient: 1 }]],
    [pass, 'edges', [{ from: 1 }, { to: null }, { kind: 2 }, { typeOnly: 'false' }]],
    [saved('primitive-and-waiver.json'), 'waivers', [{ file: 1 }, { line: 0.1 }, { primitive: null }, { reason: false }]],
    [saved('optional-absent.json'), 'skipped', [{ entry: null }, { file: false }, { reason: 1 }]],
    [failure, 'unverifiable', [{ file: 'elsewhere' }, { line: 1 }, { detail: 'other' }]],
  ]) {
    const [row, ...rest] = report[key];
    for (const patch of [{ extra: true }, ...patches]) invalid({ ...report, [key]: [{ ...row, ...patch }, ...rest] });
    for (const field of Object.keys(row)) {
      const partial = { ...row };
      delete partial[field];
      invalid({ ...report, [key]: [partial, ...rest] });
    }
  }
  invalid({ ...failure, entries: pass.entries });
  invalid({ ...failure, status: 'pass', exitCode: 0 });
  invalid({ ...pass, violations: failure.unverifiable });
  invalid({ ...violation, violations: [{ ...violation.violations[0], rule: 'configuration-or-check-failure' }] });
  const clean = result(pass);
  const stdout = Buffer.concat([Buffer.of(32), clean.stdout, Buffer.of(10)]);
  assert.deepEqual(readCheckerReport({ ...clean, stdout }).report, pass);
  for (const text of ['', ' ', '{}{}', stdout.toString() + '{}', clean.stdout.subarray(0, -1), Buffer.of(255)]) {
    refused(() => readCheckerReport({ ...clean, stdout: Buffer.from(text) }), 'invalid-json');
  }
  refused(() => readCheckerReport({ ...clean, signal: 'SIGTERM', status: null }), 'child-signal');
  refused(() => readCheckerReport({ ...clean, status: 1 }), 'child-exit');
  refused(() => readCheckerReport(result({ ...pass, entries: [] })), 'child-exit');
});
