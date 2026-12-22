import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as emitter from '../../scripts/public-gate/redact.mjs';

const target = { commit: 'a'.repeat(40), tree: 'b'.repeat(40) };
const digest = 'c'.repeat(64);
const run = { schemaVersion: 1, runIdentity: 'd'.repeat(32), mode: 'candidate' };
const reports = ['pass', 'forbidden-chain', 'unverifiable-import'];
const causes = [null, 'checker-suite-failed', 'checker-unverifiable'];
const privateValue = ['onyx', 'meridian'].join('-');
const listDigest = (entries) => createHash('sha256').update(JSON.stringify(entries)).digest('hex');

/** Returns a fresh evidence value based on the saved report for this exit status. */
export function validEvidence(plugin = 'stdio', status = 0) {
  const saved = new URL(`../../stdio-mcp/test/fixtures/thin-plugin-reports/${reports[status]}.json`, import.meta.url);
  const root = plugin === 'stdio' ? 'stdio-mcp' : 'http-mcp';
  return {
    ...run, plugin, root, target: { ...target }, preparationIdentity: digest,
    candidatePreparation: { target: { ...target }, metadataChanges: [{ path: 'package.json', beforeSha256: digest, afterSha256: 'e'.repeat(64) }] },
    installations: ['.', root].map((name) => ({ root: name, entriesDigest: digest, entriesCount: 1 })),
    generated: plugin === 'stdio' ? {
      root: 'stdio-mcp/dist', entries: [['main.js', 'f', 42, digest], ['alias', 'l', 7, digest]],
      producer: { command: 'npm run build', node: process.version, cwd: root },
    } : null,
    checkerSha256: digest, configSha256: digest, report: JSON.parse(readFileSync(saved)),
    process: { status, signal: null }, cause: causes[status],
  };
}

/** Returns a final report with the result of its saved checker run. */
export function finalReport(evidence) {
  return {
    schemaVersion: 1, plugin: evidence.root, runIdentity: evidence.runIdentity, evidence,
    status: ['pass', 'fail', 'unverifiable'][evidence.process.status], cause: evidence.cause,
  };
}

/** Builds a manifest or one of the states for a single prepared run. */
export function validState(state) {
  const common = { ...run, targetCommit: target.commit };
  if (state === 'manifest') return { ...common, privateListDigest: listDigest([privateValue]) };
  const { plugin, mode, target: source, candidatePreparation, installations, generated, preparationIdentity } = validEvidence();
  const record = {
    schemaVersion: 1, plugin, mode, target: source, runtime: { node: process.version }, candidatePreparation,
    source: { filesDigest: digest, materializedFrom: 'external-preparation', metadataChanges: candidatePreparation.metadataChanges },
    archives: [], installations, parser: { root: '.', installationDigest: digest }, generated, preparationIdentity, complete: true,
  };
  const fields = {
    prepared: { record }, 'preparation-failed': { cause: 'preparation-failed', runCause: 'install-nonzero' },
    checked: { status: 'pass', cause: null, runCause: null, preparationIdentity, evidenceSha256: digest },
  };
  return { ...common, plugin, state, ...fields[state] };
}

/** Gives each scenario an isolated root and the ordered list identity used to create its map. */
export function context(privateList = [privateValue]) {
  const runRoot = mkdtempSync(path.join(tmpdir(), 'import-check-'));
  const mapping = { runRoot, runIdentity: run.runIdentity, privateListDigest: listDigest(privateList) };
  return { runRoot, mapping, privateList, file: path.join(runRoot, 'output'), route: 'import-check.evidence-file',
    mapFile: path.join(runRoot, 'import-check-private-map.json'), lock: path.join(runRoot, 'import-check-private-map.lock') };
}

function checkPublic(route, plugin) {
  const options = context();
  emitter.writeImportCheckMapping(options);
  const evidence = validEvidence(plugin, 1);
  evidence.report.entries[0].name = privateValue;
  const value = route === 'import-check.evidence-file' ? evidence : finalReport(evidence);
  const text = emitter.writeImportCheckFile({ ...options, route, value });
  assert.equal(readFileSync(options.file, 'utf8'), text);
  assert.ok(!text.includes(privateValue));
  const result = JSON.parse(text);
  assert.match((result.evidence ?? result).report.entries[0].name, /^[a-f0-9]{64}$/);
}

function checkInternal(route, value) {
  const { file } = context();
  const text = emitter.writeImportCheckFile({ route, value, file });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.deepEqual(typeof value === 'string' ? text : JSON.parse(text), value);
}

/** Pairs each registered output with its input and the check on the resulting bytes. */
export const importScenarios = {
  'import-check.evidence-file': () => checkPublic('import-check.evidence-file', 'stdio'),
  'import-check.http-report-file': () => checkPublic('import-check.http-report-file', 'http-mcp'),
  'import-check.stdio-report-file': () => checkPublic('import-check.stdio-report-file', 'stdio'),
  'import-check.manifest-file': () => checkInternal('import-check.manifest-file', validState('manifest')),
  'import-check.state-file': () => checkInternal('import-check.state-file', validState('prepared')),
  'import-check.config-file': () => checkInternal('import-check.config-file', `  {"value":"${privateValue}"}\n`),
  'import-check.mapping-file': () => {
    const options = context();
    assert.equal(emitter.writeImportCheckMapping(options), undefined);
    assert.equal(statSync(options.mapFile).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(options.mapFile)).runIdentity, run.runIdentity);
  },
  'import-check.stdout': () => {
    const options = context();
    emitter.writeImportCheckMapping(options);
    const value = { command: 'check', plugin: 'stdio', outcome: 'pass' };
    const project = (input) => emitter.projectImportCheck({ ...options, route: 'import-check.stdout', value: input });
    assert.deepEqual(JSON.parse(project(value)), value);
    assert.throws(() => project({ ...value, plugin: privateValue }), { cause: 'projection-failed' });
  },
  'import-check.stderr': () => {
    const url = new URL('../../scripts/public-gate/redact.mjs', import.meta.url).href;
    const script = `import { writeDiagnostic } from '${url}'; await writeDiagnostic(process.argv[1], 'import-check.stderr');`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, privateValue], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, 'internal-error: the gate failed unexpectedly\n');
  },
};
