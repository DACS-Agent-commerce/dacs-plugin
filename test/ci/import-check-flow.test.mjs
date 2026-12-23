import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { sha256 } from '../lib/gate-fixtures.mjs';
import { commitFiles, createScenario, pluginFiles } from '../lib/import-check-fixtures.mjs';
import { BUYER_FILES, makeFlowCheckout, runFlow } from '../lib/import-check-flow-fixtures.mjs';

const PLUGINS = ['http-mcp', 'stdio-mcp'];
const outcomes = (run, ...ids) => ids.map((id) => run.step(id).outcome);
const installsIn = (run, folder) => run.calls.filter((call) => call.startsWith(`${folder} ci `)).length;
const verdicts = (run) => Object.fromEntries(PLUGINS.map((plugin) => [plugin, [run.reports[plugin].status, run.reports[plugin].cause]]));

/** Asserts the exact form of both uploaded reports and that they belong to one run. */
function assertReports(run) {
  assert.deepEqual(Object.keys(run.reports).sort(), PLUGINS);
  for (const plugin of PLUGINS) {
    const report = run.reports[plugin];
    assert.deepEqual(Object.keys(report).sort(), ['cause', 'evidence', 'plugin', 'runIdentity', 'schemaVersion', 'status']);
    assert.deepEqual([report.schemaVersion, report.plugin], [1, plugin]);
    assert.match(report.runIdentity, /^[0-9a-f]{32}$/);
  }
  assert.equal(run.reports['http-mcp'].runIdentity, run.reports['stdio-mcp'].runIdentity);
}

test('with stub npm and stub checker, failed plugin installation yields two exact reports and names preparation-failed; failed checker suite still runs both scans and fails the workflow; a control with the packed archives passes', async (t) => {
  const plain = makeFlowCheckout();
  const withBuyer = makeFlowCheckout({ files: BUYER_FILES });

  await t.test('without a buyer package both plugins are prepared and scanned, both reports pass, and nothing installs a buyer', async () => {
    const run = await runFlow(plain);
    assert.equal(run.conclusion, 'success', run.steps.map(({ name, status, stderr }) => `${name} ${status} ${stderr}`).join('\n'));
    assert.ok(run.steps.every(({ outcome }) => outcome === 'success'));
    assertReports(run);
    assert.deepEqual(verdicts(run), { 'http-mcp': ['pass', null], 'stdio-mcp': ['pass', null] });
    assert.deepEqual([installsIn(run, 'http-mcp'), installsIn(run, 'stdio-mcp'), installsIn(run, 'buyer')], [1, 1, 0]);
    for (const plugin of PLUGINS) {
      const { target, mode, candidatePreparation } = run.reports[plugin].evidence;
      assert.deepEqual([target.commit, mode, candidatePreparation], [plain.commit, 'candidate', { target, metadataChanges: [] }]);
    }
  });

  await t.test('a present buyer package is installed with stdio', async () => {
    const run = await runFlow(withBuyer);
    assert.deepEqual([run.conclusion, installsIn(run, 'buyer')], ['success', 1]);
  });

  await t.test('a failed checker suite leaves both scans and their passing reports, and fails the job as unverifiable', async () => {
    const run = await runFlow(plain, { failing: ['suite'] });
    assert.deepEqual(outcomes(run, 'checker_suite', 'checker_capability', 'check_http', 'check_stdio', 'finalize', 'real_graph'), ['failure', 'success', 'success', 'success', 'success', 'success']);
    assertReports(run);
    assert.deepEqual(verdicts(run), { 'http-mcp': ['pass', null], 'stdio-mcp': ['pass', null] });
    const last = run.steps.at(-1);
    assert.deepEqual([last.status, run.conclusion], [2, 'failure']);
    assert.match(last.stderr, /^unverifiable: checker-suite=failure\n$/);
  });

  for (const [label, failing, causes] of [
    ['http-mcp', ['http-mcp'], ['preparation-failed', 'not-run']],
    ['the buyer package', ['buyer'], ['not-run', 'preparation-failed']],
    ['http-mcp and the buyer package', ['http-mcp', 'buyer'], ['preparation-failed', 'preparation-failed']],
  ]) {
    await t.test(`a failed install of ${label} still attempts both preparations, scans neither plugin, uses no partial folder and uploads both reports with their own causes`, async () => {
      const run = await runFlow(withBuyer, { failing });
      const [http, stdio] = [failing.includes('http-mcp'), failing.includes('buyer')].map((failed) => (failed ? 'failure' : 'success'));
      assert.deepEqual(outcomes(run, 'prepare_http', 'prepare_stdio', 'checker_suite', 'checker_capability', 'check_http', 'check_stdio', 'real_graph', 'upload_http', 'upload_stdio'),
        [http, stdio, stdio, 'failure', 'skipped', 'skipped', 'failure', 'success', 'success']);
      assert.deepEqual([installsIn(run, 'http-mcp'), installsIn(run, 'buyer')], [1, 1], 'both preparations ran');
      assert.deepEqual([run.step('checker_capability').status, run.step('checker_capability').stderr], [2, 'unverifiable: both plugins must be prepared\n']);
      assert.equal(run.calls.some((call) => call.includes('test:thin-plugin')), stdio === 'success', 'the suite runs only on a complete preparation');
      assertReports(run);
      assert.deepEqual(verdicts(run), { 'http-mcp': ['unverifiable', causes[0]], 'stdio-mcp': ['unverifiable', causes[1]] });
      for (const plugin of PLUGINS) assert.equal(run.reports[plugin].evidence, null);
      assert.deepEqual([run.step('finalize').outputs.status, run.steps.at(-1).status, run.conclusion], ['2', 2, 'failure']);
    });
  }

  await t.test('without finalize there is no report to upload, and no earlier success turns the job green', async () => {
    const run = await runFlow(plain, { before: (step) => (step.id === 'finalize' ? { DACS_IMPORT_CHECK_PRIVATE_LIST: '/absent/list.txt' } : {}) });
    assert.deepEqual(outcomes(run, 'check_http', 'check_stdio', 'finalize', 'real_graph', 'upload_http', 'upload_stdio'), ['success', 'success', 'success', 'failure', 'failure', 'failure']);
    assert.deepEqual([run.step('finalize').outputs.status, run.uploads, run.steps.at(-1).status, run.conclusion], ['2', {}, 2, 'failure']);
  });

  await t.test('another target commit between prepare and check, and other candidate metadata, stop before the checker starts', () => {
    const files = pluginFiles();
    const repo = commitFiles(files);
    const published = createScenario({ repo });
    assert.equal(published.run(['prepare', '--plugin', 'http-mcp']).status, 0);
    const other = published.run(['check', '--plugin', 'http-mcp'], { DACS_IMPORT_CHECK_TARGET_COMMIT: 'e'.repeat(40) });
    assert.equal(other.status, 2);
    assert.match(other.stderr, /^run-manifest-mismatch: /);
    assert.deepEqual(published.starts(), []);

    const changed = { ...files, 'README.md': 'candidate\n' };
    const change = { path: 'README.md', beforeSha256: sha256(files['README.md']), afterSha256: sha256(changed['README.md']) };
    const candidate = createScenario({ repo, mode: 'candidate', candidateFiles: changed, metadataChanges: [change] });
    assert.equal(candidate.run(['prepare', '--plugin', 'http-mcp']).status, 0);
    writeFileSync(candidate.at('metadata.json'), JSON.stringify([{ ...change, afterSha256: sha256('other') }]));
    assert.equal(candidate.run(['check', '--plugin', 'http-mcp']).status, 2);
    assert.equal(candidate.json('http-mcp', 'check-attempt.json').cause, 'preparation-mismatch');
    assert.deepEqual(candidate.starts(), []);
  });
});
