import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, makeTempDir, sha256 } from '../lib/gate-fixtures.mjs';
import { CAPABILITY_FIXTURES, EARLIER_CHECKER, PRODUCT_VIOLATION, makeFlowCheckout, runFlow } from '../lib/import-check-flow-fixtures.mjs';
import { HTTP_TOOLS, realGraphProblems, resultLabels } from '../lib/real-graph-acceptance.mjs';
import { CLIENT, readJson } from '../lib/workflow-fixtures.mjs';

const PROBE = path.join(REPO_ROOT, 'scripts', 'ci', 'import-check-capability.mjs');
const STDIO_ROOT = path.join(REPO_ROOT, 'stdio-mcp');
const FIXTURES = path.join(REPO_ROOT, CAPABILITY_FIXTURES);
const FIXTURE_FILES = ['manifest.json', 'src/tool.mjs', 'src/app.mjs', 'src/app-forbidden.mjs', 'src/dacs/blocked.mjs'];
const SCRIPTS = ['check-thin-plugin.mjs', 'thin-plugin-scan.mjs'];
const PROBE_TITLE = 'the adapted checker recognizes both tool-name positions and scans unregistered app.mjs; a forbidden import or export violates; the Base checker makes the workflow unverifiable before product scans';

/** A tree with the committed http-mcp manifest and lock and an installed client in a real folder. */
function makeHttpRoot() {
  const dir = makeTempDir('http-root');
  const client = path.join(dir, 'http-mcp', 'node_modules', CLIENT);
  mkdirSync(client, { recursive: true });
  for (const file of ['package.json', 'package-lock.json']) cpSync(path.join(REPO_ROOT, 'http-mcp', file), path.join(dir, 'http-mcp', file));
  writeFileSync(path.join(client, 'package.json'), JSON.stringify({ name: CLIENT, version: '1.0.0' }));
  writeFileSync(path.join(client, 'index.js'), 'export const sdk = {};\n');
  return dir;
}

const httpRoot = makeHttpRoot();

function probe({ http = httpRoot, stdio = STDIO_ROOT, fixtures = FIXTURES, args } = {}) {
  const temp = makeTempDir('probe-temp');
  const result = spawnSync(process.execPath, [PROBE, ...(args ?? ['--http-root', http, '--stdio-root', stdio, '--fixtures', fixtures])], { cwd: REPO_ROOT, encoding: 'utf8', env: { ...process.env, TMPDIR: temp } });
  assert.deepEqual([result.stdout, readdirSync(temp)], ['', []], 'the probe prints nothing on stdout and leaves nothing behind');
  return result;
}

function gives(options, status, cause) {
  const result = probe(options);
  assert.match(result.stderr, cause === undefined ? /^$/ : new RegExp(`^${cause}: [^\\n]+\\n$`));
  assert.equal(result.status, status);
}

/** A stdio root whose checker runs the committed one and then applies `edit` to its `report`; `before` runs first and sees the checked folder as `root`. */
function makeStdioRoot({ before = '', edit = '', print = 'process.stdout.write(JSON.stringify(report));' } = {}) {
  const dir = makeTempDir('stdio-root');
  mkdirSync(path.join(dir, 'scripts'));
  cpSync(path.join(STDIO_ROOT, 'scripts', 'thin-plugin.config.json'), path.join(dir, 'scripts', 'thin-plugin.config.json'));
  writeFileSync(path.join(dir, 'scripts', SCRIPTS[0]), `import { readFileSync, writeFileSync } from 'node:fs';
import { checkThinPlugin, summarize } from ${JSON.stringify(pathToFileURL(path.join(STDIO_ROOT, 'scripts', SCRIPTS[0])).href)};
const argument = (name) => process.argv[process.argv.indexOf(name) + 1];
const root = argument('--root');
${before}
const report = checkThinPlugin(root, JSON.parse(readFileSync(argument('--config'), 'utf8')));
${edit}
process.exitCode = report.exitCode;
${print}
`);
  return dir;
}

const NO_FINDINGS = "Object.assign(report, { status: 'pass', exitCode: 0, violations: [], unverifiable: [], summary: summarize([], []) });";

/** Asserts that a job run stopped at the probe: neither plugin was scanned, both reports say so, and the job is unverifiable. */
function assertNothingScanned(run) {
  assert.deepEqual(['prepare_http', 'prepare_stdio', 'checker_suite', 'checker_capability', 'check_http', 'check_stdio', 'real_graph'].map((id) => run.step(id).outcome),
    ['success', 'success', 'success', 'failure', 'skipped', 'skipped', 'failure']);
  for (const plugin of ['http-mcp', 'stdio-mcp']) {
    const { status, cause, evidence } = run.reports[plugin];
    assert.deepEqual([status, cause, evidence], ['unverifiable', 'not-run', null], plugin);
  }
  assert.deepEqual([run.step('finalize').outputs.status, run.steps.at(-1).status, run.conclusion], ['2', 2, 'failure']);
}

test(PROBE_TITLE, async (t) => {
  await t.test('the committed checker passes both controls', () => {
    gives({}, 0);
    gives({ fixtures: CAPABILITY_FIXTURES }, 0);
  });

  await t.test('the second control also counts when the forbidden module is exported instead of imported', () => {
    const before = "const app = root + '/src/app.mjs';\nwriteFileSync(app, readFileSync(app, 'utf8').replace(\"import './dacs/blocked.mjs'\", \"export * from './dacs/blocked.mjs'\"));";
    gives({ stdio: makeStdioRoot({ before }) }, 0);
  });

  await t.test('each committed probe file, deleted or changed by one byte, stops the probe before the checker starts', () => {
    const stdio = makeStdioRoot({ before: "writeFileSync(new URL('../started', import.meta.url), '');" });
    for (const file of FIXTURE_FILES) {
      for (const damage of [(target) => rmSync(target), (target) => writeFileSync(target, `${readFileSync(target, 'utf8')} `)]) {
        const fixtures = makeTempDir('fixtures');
        cpSync(FIXTURES, fixtures, { recursive: true });
        damage(path.join(fixtures, file));
        gives({ fixtures, stdio }, 2, 'import-check-input');
      }
    }
    assert.deepEqual(readdirSync(stdio), ['scripts']);
    gives({ stdio }, 0);
    assert.ok(readdirSync(stdio).includes('started'), 'the unchanged files do start it');
  });

  await t.test('the manifest lists the four probe files with their hashes', () => {
    const { files } = readJson(path.join(FIXTURES, 'manifest.json'));
    assert.deepEqual(files, Object.fromEntries(FIXTURE_FILES.slice(1).map((file) => [file, sha256(readFileSync(path.join(FIXTURES, file)))])));
  });

  await t.test('the checker from before the change reports a missing registration, so the probe is a violation and never a pass', () => {
    const stdio = makeTempDir('earlier-stdio');
    mkdirSync(path.join(stdio, 'scripts'));
    for (const file of SCRIPTS) cpSync(path.join(EARLIER_CHECKER, file), path.join(stdio, 'scripts', file));
    cpSync(path.join(STDIO_ROOT, 'scripts', 'thin-plugin.config.json'), path.join(stdio, 'scripts', 'thin-plugin.config.json'));
    mkdirSync(path.join(stdio, 'node_modules', 'typescript'), { recursive: true });
    writeFileSync(path.join(stdio, 'node_modules', 'typescript', 'index.js'), `module.exports = require(${JSON.stringify(path.join(REPO_ROOT, 'node_modules', 'typescript'))});\n`);
    gives({ stdio }, 1, 'checker-suite-failed');
  });

  await t.test('a report that lacks an entry, a module or the expected violation, has another shape or comes with another exit status is unverifiable', () => {
    for (const [edit, cause] of [
      ['report.entries = report.entries.slice(1);', 'checker-unverifiable'], ["report.entries[1].modules = ['src/other.mjs'];", 'checker-unverifiable'], ['report.entries[0].reachesClient = false;', 'checker-unverifiable'],
      ["report.modules = report.modules.filter((file) => file !== 'src/app.mjs');", 'checker-unverifiable'],
      [`if (report.exitCode === 1) ${NO_FINDINGS}`, 'checker-unverifiable'],
      ["if (report.exitCode === 1) report.violations[0].file = 'src/app.mjs';", 'checker-unverifiable'],
      ["if (report.exitCode === 1) report.modules = ['src/tool.mjs'];", 'checker-unverifiable'],
      ['report.schemaVersion = 2;', 'invalid-schema'], ['report.note = 1;', 'invalid-schema'],
    ]) gives({ stdio: makeStdioRoot({ edit }) }, 2, cause);
    gives({ stdio: makeStdioRoot({ print: "process.stdout.write('{');" }) }, 2, 'invalid-json');
    gives({ stdio: makeStdioRoot({ print: 'process.stdout.write(JSON.stringify(report)); process.exitCode = 3;' }) }, 2, 'child-exit');
    gives({ stdio: makeStdioRoot({ before: "writeFileSync(root + '/package-lock.json', '{');" }) }, 2, 'checker-unverifiable');
  });

  await t.test('an incomplete installation, a linked one, missing primitives and other arguments are unverifiable', () => {
    const emptied = makeHttpRoot();
    rmSync(path.join(emptied, 'http-mcp', 'node_modules'), { recursive: true });
    gives({ http: emptied }, 2, 'import-check-input');
    symlinkSync(path.join(httpRoot, 'http-mcp', 'node_modules'), path.join(emptied, 'http-mcp', 'node_modules'));
    gives({ http: emptied }, 2, 'import-check-input');
    for (const config of ['{"primitives":[]}', '{}', '{', 'null']) {
      const stdio = makeStdioRoot();
      writeFileSync(path.join(stdio, 'scripts', 'thin-plugin.config.json'), config);
      gives({ stdio }, 2, 'config-invalid');
    }
    gives({ stdio: makeTempDir('no-checker') }, 2, 'config-invalid');
    gives({ http: path.relative(REPO_ROOT, httpRoot) }, 2, 'import-check-input');
    gives({ stdio: 'stdio-mcp' }, 2, 'import-check-input');
    gives({ args: ['--http-root', httpRoot, '--stdio-root', STDIO_ROOT] }, 2, 'import-check-input');
    gives({ args: ['--http-root', httpRoot, '--stdio-root', STDIO_ROOT, '--fixtures', FIXTURES, '--other', 'x'] }, 2, 'bad-arguments');
  });

  await t.test('in the job, the earlier checker or a missing probe file stops both product scans, and the committed checker lets a real violation through as a violation', async () => {
    const earlier = await runFlow(makeFlowCheckout({ earlierChecker: true, files: PRODUCT_VIOLATION }));
    assert.equal(earlier.step('checker_capability').status, 1);
    assertNothingScanned(earlier);
    const incomplete = await runFlow(makeFlowCheckout({ files: { [`${CAPABILITY_FIXTURES}/src/dacs/blocked.mjs`]: 'export const blocked = false;\n' } }));
    assert.equal(incomplete.step('checker_capability').status, 2);
    assertNothingScanned(incomplete);

    const adapted = await runFlow(makeFlowCheckout({ files: PRODUCT_VIOLATION }));
    assert.deepEqual(['checker_capability', 'check_http', 'check_stdio', 'real_graph', 'upload_http', 'upload_stdio'].map((id) => adapted.step(id).outcome), ['success', 'success', 'success', 'success', 'success', 'success']);
    assert.deepEqual([adapted.step('check_http').outputs.status, adapted.step('check_stdio').outputs.status, adapted.step('finalize').outputs.status], ['1', '0', '1']);
    assert.deepEqual([adapted.reports['http-mcp'].status, adapted.reports['http-mcp'].cause, adapted.reports['stdio-mcp'].status], ['fail', 'checker-suite-failed', 'pass']);
    assert.deepEqual(adapted.reports['http-mcp'].evidence.report.violations.map(({ rule, file }) => [rule, file]), [['local-dacs-module', 'src/dacs/local.mjs']]);
    assert.deepEqual([adapted.steps.at(-1).status, adapted.conclusion], [1, 'failure'], 'a violation is exit 1, apart from unverifiable');
  });
});

test('the acceptance of the real http-mcp graph needs a finished scan of the thirteen tools and src/app.mjs, and accepts a product violation without hiding it', async (t) => {
  const finding = (rule, detail = '') => ({ rule, file: 'src/other.mjs', line: 1, detail, chainKind: 'inventory', chain: ['src/other.mjs'], entry: null });
  const passing = () => ({
    schemaVersion: 1, plugin: 'http-mcp', status: 'pass', cause: null, runIdentity: 'a'.repeat(32),
    evidence: {
      process: { status: 0, signal: null },
      report: {
        schemaVersion: 1, status: 'pass', exitCode: 0, modules: ['src/app.mjs', 'src/mcp/server.mjs'], violations: [], unverifiable: [],
        entries: HTTP_TOOLS.map((name) => ({ name, modules: ['src/mcp/server.mjs'], reachesClient: true })),
      },
    },
  });
  const failing = (cause = 'checker-suite-failed') => {
    const report = passing();
    Object.assign(report, { status: 'fail', cause });
    Object.assign(report.evidence.report, { status: 'violation', exitCode: 1, violations: [finding('raw-primitive')] });
    report.evidence.report.entries[0].reachesClient = false;
    report.evidence.process.status = 1;
    return report;
  };
  const labels = (result) => [`server-import: ${result}`, `served-assets: ${result}`, 'browser: not met'];

  await t.test('a pass and a violation with either recorded cause are accepted, and the violation stays in the report', () => {
    assert.deepEqual(realGraphProblems(passing()), []);
    assert.deepEqual(resultLabels(passing()), labels('pass'));
    for (const cause of ['checker-suite-failed', null]) {
      const report = failing(cause);
      const before = structuredClone(report);
      assert.deepEqual(realGraphProblems(report), []);
      assert.deepEqual(resultLabels(report), labels('fail'));
      assert.deepEqual(report, before);
    }
    const unverifiable = passing();
    Object.assign(unverifiable, { status: 'unverifiable', cause: 'checker-unverifiable' });
    Object.assign(unverifiable.evidence.report, { status: 'unverifiable', exitCode: 2, unverifiable: [finding('computed-member-read')] });
    unverifiable.evidence.process.status = 2;
    assert.deepEqual(realGraphProblems(unverifiable), []);
    assert.deepEqual(resultLabels(unverifiable), labels('unverifiable'));
    const configFailed = structuredClone(unverifiable);
    configFailed.evidence.report.unverifiable.push(finding('configuration-or-check-failure'));
    assert.equal(realGraphProblems(configFailed).length, 1);
    assert.deepEqual(resultLabels(configFailed), labels('unverifiable'));
  });

  await t.test('the tool list is the committed configuration\'s', () => {
    const { entries } = readJson(path.join(REPO_ROOT, 'http-mcp', 'scripts', 'thin-plugin.config.json'));
    assert.deepEqual(entries.map(({ name }) => name).sort(), HTTP_TOOLS);
  });

  // The third value is the result of the violation after the edit; the pass after the edit is always unverifiable.
  for (const [label, edit, violation = 'fail'] of [
    ['a missing tool', ({ evidence }) => { evidence.report.entries.pop(); }], ['another tool', ({ evidence }) => { evidence.report.entries[0].name = 'other'; }],
    ['src/app.mjs not scanned', ({ evidence }) => { evidence.report.modules.shift(); }],
    ['a registration that was not found', ({ evidence }) => { evidence.report.violations.push(finding('missing-handler-registration', 'search_agents:search_agents')); }],
    ['a refused configuration', ({ evidence }) => { evidence.report.unverifiable.push(finding('invalid-config')); }],
    ['no evidence', (report) => { report.evidence = null; }], ['another checker exit', ({ evidence }) => { evidence.process.status = 2; }], ['a checker that a signal stopped', ({ evidence }) => { evidence.process = { status: null, signal: 'SIGKILL' }; }],
    ['another checker status', ({ evidence }) => { evidence.report.status = 'unverifiable'; }],
    ...['checker-unverifiable', 'not-run', 'preparation-failed', 'subprocess-timeout'].map((cause) => [`unverifiable with ${cause}`, (report) => { Object.assign(report, { status: 'unverifiable', cause }); }, 'unverifiable']),
  ]) {
    await t.test(`${label} is a problem in a pass and in a violation`, () => {
      for (const [report, result] of [[passing(), 'unverifiable'], [failing(), violation]]) {
        edit(report);
        assert.equal(realGraphProblems(report).length, 1);
        assert.deepEqual(resultLabels(report), labels(result));
      }
    });
  }

  await t.test('a pass with the cause of a violation, and no report at all, are problems', () => {
    const otherCause = { ...passing(), cause: 'checker-suite-failed' };
    assert.equal(realGraphProblems(otherCause).length, 1);
    assert.deepEqual(resultLabels(otherCause), labels('unverifiable'));
    assert.equal(realGraphProblems(null).length, 1);
    for (const missing of [null, undefined]) assert.deepEqual(resultLabels(missing), labels('unverifiable'));
  });

  await t.test('the labels of a pass whose evidence has another shape are unverifiable', () => {
    for (const evidence of [{ process: { status: 0, signal: null }, report: {} }, { process: {}, report: { ...passing().evidence.report, entries: null } }]) {
      assert.deepEqual(resultLabels({ ...passing(), evidence }), labels('unverifiable'));
    }
  });

  await t.test('the step prints the three labels once each and in order for every report, and fails without its run root and on a missing or malformed report', () => {
    const env = { ...process.env };
    // A nested `node --test` that inherits this variable reports to the outer runner instead of running its file.
    delete env.NODE_TEST_CONTEXT;
    delete env.DACS_IMPORT_CHECK_RUN_ROOT;
    /** Runs the step and requires the labels of `result` in its output. The runner puts `# ` before what a test file prints, or prints it as it is. */
    const runs = (runRoot, result) => {
      const run = spawnSync(process.execPath, ['--test', 'test/ci/import-check-real-graph.mjs'], { cwd: REPO_ROOT, encoding: 'utf8', env: { ...env, ...(runRoot && { DACS_IMPORT_CHECK_RUN_ROOT: runRoot }) } });
      const printed = run.stdout.split('\n').map((line) => line.replace(/^# /, '')).filter((line) => /^(?:server-import|served-assets|browser)\b/.test(line));
      assert.deepEqual(printed, labels(result), run.stdout);
      return run;
    };
    const runRoot = makeTempDir('reports');
    const write = (plugin, value) => writeFileSync(path.join(runRoot, `import-check-${plugin}.json`), typeof value === 'string' ? value : JSON.stringify(value));
    for (const missing of [undefined, 'relative/run']) assert.match(runs(missing, 'unverifiable').stdout, /DACS_IMPORT_CHECK_RUN_ROOT must be an absolute path/);
    write('stdio-mcp', { ...passing(), plugin: 'stdio-mcp' });
    assert.notEqual(runs(runRoot, 'unverifiable').status, 0, 'no http-mcp report');
    rmSync(path.join(runRoot, 'import-check-stdio-mcp.json'));
    write('http-mcp', passing());
    assert.notEqual(runs(runRoot, 'pass').status, 0, 'no stdio report');
    write('stdio-mcp', { ...passing(), plugin: 'stdio-mcp' });
    assert.equal(runs(runRoot, 'pass').status, 0);
    assert.notEqual(runs(path.relative(REPO_ROOT, runRoot), 'unverifiable').status, 0, 'the same reports by a relative path');
    write('stdio-mcp', { ...passing(), plugin: 'stdio-mcp', runIdentity: 'b'.repeat(32) });
    assert.notEqual(runs(runRoot, 'pass').status, 0, 'another run');
    write('stdio-mcp', { ...passing(), plugin: 'stdio-mcp' });
    write('http-mcp', failing());
    assert.equal(runs(runRoot, 'fail').status, 0, 'a violation in a finished scan');
    for (const report of ['{', { ...passing(), schemaVersion: 2 }, { ...passing(), evidence: { process: {}, report: {} } }, { ...passing(), status: 'unverifiable', cause: 'not-run', evidence: null }]) {
      write('http-mcp', report);
      assert.notEqual(runs(runRoot, 'unverifiable').status, 0);
    }
  });
});
