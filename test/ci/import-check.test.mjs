import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { IMPORT_CHECK_LIMITS } from '../../scripts/public-gate/redact.mjs';
import { REPO_ROOT, git, makeTempDir, sha256, snapshotTree } from '../lib/gate-fixtures.mjs';
import { CHECKER, HTTP_CONFIG, STDIO_CONFIG, answer, commitFiles, createScenario, pluginFiles } from '../lib/import-check-fixtures.mjs';

const FOLDERS = { 'http-mcp': 'http-mcp', stdio: 'stdio-mcp' };
const PLUGINS = Object.keys(FOLDERS);
const EXIT = { prepared: 0, pass: 0, fail: 1, unverifiable: 2 };
const EVIDENCE = 'import-check-evidence.json';
const COMMON_INPUTS = ['RUN_ROOT', 'MODE', 'TARGET_COMMIT', 'PRIVATE_LIST'].map((name) => `DACS_IMPORT_CHECK_${name}`);
const CANDIDATE_INPUTS = ['EXTERNAL_PREPARATION', 'METADATA_CHANGES', 'CANDIDATE_DIR'].map((name) => `DACS_IMPORT_CHECK_${name}`);
const OPAQUE_ID = /[0-9a-f]{64}/;
const FILES = pluginFiles();
const target = commitFiles(FILES);
const without = (file) => Object.fromEntries(Object.entries(FILES).filter(([name]) => name !== file));

/** Asserts that a command stopped before it recorded an outcome, with one fixed cause line. */
function refused(result, cause) {
  assert.match(result.stderr, new RegExp(`^${cause}: [^\\n]+\\n$`));
  assert.deepEqual([result.status, result.stdout], [2, '']);
}

/** Asserts that a command recorded `outcome` and printed it as its one record. */
function recorded(result, command, plugin, outcome) {
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { command, ...(plugin && { plugin }), outcome });
  assert.equal(result.status, EXIT[outcome]);
}

const prepare = (scenario, plugin, outcome = 'prepared') => recorded(scenario.run(['prepare', '--plugin', plugin]), 'prepare', plugin, outcome);
const check = (scenario, plugin, outcome = 'pass', extra = {}) => recorded(scenario.run(['check', '--plugin', plugin], extra), 'check', plugin, outcome);
const finalize = (scenario, outcome = 'pass') => recorded(scenario.run(['finalize']), 'finalize', undefined, outcome);
const attemptOf = (scenario, plugin) => scenario.json(plugin, 'check-attempt.json');
const reportFile = (plugin) => `import-check-${FOLDERS[plugin]}.json`;
const sourceOf = (scenario, plugin, ...parts) => path.join(scenario.runRoot, plugin, 'preparation', 'source', ...parts);

/** Asserts the status and cause of `plugin`'s final report and returns its evidence. */
function reported(scenario, plugin, status, cause = null) {
  const { evidence, runIdentity, ...rest } = scenario.json(reportFile(plugin));
  assert.deepEqual(rest, { schemaVersion: 1, plugin: FOLDERS[plugin], status, cause });
  assert.equal(runIdentity, scenario.json('import-check-manifest.json').runIdentity);
  return evidence;
}

/** Asserts that `plugin`'s check kept `cause` without evidence, and that finalize reports the same. */
function keepsCause(scenario, plugin, cause, runCause = null) {
  const attempt = attemptOf(scenario, plugin);
  assert.deepEqual([attempt.state, attempt.status, attempt.cause, attempt.runCause, attempt.evidenceSha256], ['checked', 'unverifiable', cause, runCause, null]);
  assert.equal(existsSync(path.join(scenario.runRoot, plugin, EVIDENCE)), false);
  finalize(scenario, 'unverifiable');
  assert.equal(reported(scenario, plugin, 'unverifiable', cause), null);
}

/** Asserts that a checker started `times` times and that each one was the committed file. */
function ranCommittedChecker(scenario, times) {
  assert.deepEqual(scenario.starts().map((start) => start.sha256), Array(times).fill(sha256(FILES[CHECKER])));
}

function rewrite(scenario, parts, change) {
  const file = path.join(scenario.runRoot, ...parts);
  writeFileSync(file, JSON.stringify(change(JSON.parse(readFileSync(file, 'utf8')))));
}

const templates = {};

/** A copy of one published run whose two plugins are prepared. */
function preparedRun() {
  if (!templates.prepared) {
    templates.prepared = createScenario({ repo: target });
    for (const plugin of PLUGINS) prepare(templates.prepared, plugin);
  }
  return templates.prepared.copy();
}

/** A copy of one published run whose two plugins are prepared and passed their checks. */
function checkedRun() {
  if (!templates.checked) {
    templates.checked = preparedRun();
    for (const plugin of PLUGINS) check(templates.checked, plugin);
  }
  return templates.checked.copy();
}

const changedReadme = { ...FILES, 'README.md': 'candidate\n' };
const readmeChange = { path: 'README.md', beforeSha256: sha256(FILES['README.md']), afterSha256: sha256(changedReadme['README.md']) };
const candidateRun = () => createScenario({ repo: target, mode: 'candidate', candidateFiles: changedReadme, metadataChanges: [readmeChange] });

test('with the checker absent each plugin is unverifiable checker-absent and the job exits 2; the subcommand and required prepare/check --plugin enums are registered; finalize never turns an unknown supplied plugin into not-run or passed; omitting each required published input in turn refuses before evidence', async (t) => {
  for (const [label, checker] of [['missing', undefined], ['a folder', { [`${CHECKER}/index.mjs`]: 'folder' }]]) {
    await t.test(`a checker that is ${label} is checker-absent for both plugins`, () => {
      const scenario = createScenario({ repo: commitFiles({ ...without(CHECKER), ...checker }) });
      for (const plugin of PLUGINS) {
        prepare(scenario, plugin);
        check(scenario, plugin, 'unverifiable');
        assert.equal(attemptOf(scenario, plugin).cause, 'checker-absent');
      }
      finalize(scenario, 'unverifiable');
      for (const plugin of PLUGINS) assert.equal(reported(scenario, plugin, 'unverifiable', 'checker-absent'), null);
    });
  }

  await t.test('a command line outside the enums refuses before the run root is used', () => {
    const scenario = createScenario({ repo: target });
    for (const [args, cause] of [
      [['prepare', '--plugin', 'stdio-mcp'], 'invalid-choice'], [['check', '--plugin', 'stdio-mcp'], 'invalid-choice'], [['verify', '--plugin', 'stdio'], 'invalid-choice'],
      [['prepare'], 'missing-choice'], [['check'], 'missing-choice'], [['prepare', '--plugin', 'x'.repeat(5000)], 'oversized-choice'],
      [['finalize', '--plugin', 'other'], 'bad-arguments'], [['finalize', '--plugin', 'stdio'], 'bad-arguments'], [['finalize', 'stray'], 'bad-arguments'],
    ]) refused(scenario.run(args), cause);
    assert.deepEqual(readdirSync(scenario.runRoot), []);
  });

  await t.test('each absent or malformed common input refuses every command', () => {
    const scenario = createScenario({ repo: target });
    const malformed = [['DACS_IMPORT_CHECK_MODE', 'Published'], ['DACS_IMPORT_CHECK_TARGET_COMMIT', target.commit.slice(0, 12)], ['DACS_IMPORT_CHECK_PRIVATE_LIST', 'private-list.txt']];
    for (const [name, value] of [...COMMON_INPUTS.map((input) => [input, undefined]), ...malformed]) {
      refused(scenario.run(['prepare', '--plugin', 'http-mcp'], { [name]: value }), 'import-check-input');
    }
    for (const name of COMMON_INPUTS) refused(scenario.run(['finalize'], { [name]: undefined }), 'import-check-input');
    refused(scenario.run(['finalize'], { DACS_IMPORT_CHECK_PRIVATE_LIST: scenario.at('absent') }), 'private-list-unreadable');
    assert.deepEqual(readdirSync(scenario.runRoot), []);
  });
});

test("with a stub checker it runs once per plugin with --root and --config, and the job's status is the worse of the two", async (t) => {
  for (const [http, stdio, worse] of [['pass', 'pass', 'pass'], ['pass', 'fail', 'fail'], ['fail', 'unverifiable', 'fail'], ['unverifiable', 'pass', 'unverifiable']]) {
    await t.test(`${http} and ${stdio} give ${worse}`, () => {
      const scenario = preparedRun();
      scenario.order('http-mcp', answer(http));
      scenario.order('stdio-mcp', answer(stdio));
      check(scenario, 'http-mcp', http);
      check(scenario, 'stdio', stdio);
      const starts = scenario.starts();
      assert.deepEqual(starts.map(({ folder }) => folder), ['http-mcp', 'stdio-mcp']);
      PLUGINS.forEach((plugin, index) => {
        const [root, folder, config, file, ...others] = starts[index].args;
        assert.deepEqual([root, folder, config, others], ['--root', sourceOf(scenario, plugin, FOLDERS[plugin]), '--config', []]);
        assert.ok(path.isAbsolute(file));
        assert.equal(starts[index].sha256, sha256(FILES[CHECKER]));
        assert.deepEqual(starts[index].environment.filter((name) => name.startsWith('DACS_')), []);
      });
      finalize(scenario, worse);
      const causes = { pass: null, fail: 'checker-suite-failed', unverifiable: 'checker-unverifiable' };
      assert.ok(reported(scenario, 'http-mcp', http, causes[http]));
      assert.ok(reported(scenario, 'stdio', stdio, causes[stdio]));
    });
  }
});

test('a plugin passes only after a normal exit 0 with one complete schema-valid report whose three fields pass; a valid report followed by exit 1, a signal, a second JSON document or truncation is unverifiable', async (t) => {
  for (const [status, cause] of [['pass', null], ['fail', 'checker-suite-failed'], ['unverifiable', 'checker-unverifiable']]) {
    await t.test(`a valid ${status} report with its own exit status is kept with its evidence`, () => {
      const scenario = preparedRun();
      const orders = answer(status);
      scenario.order('http-mcp', orders);
      check(scenario, 'http-mcp', status);
      ranCommittedChecker(scenario, 1);
      const attempt = attemptOf(scenario, 'http-mcp');
      assert.deepEqual([attempt.status, attempt.cause, attempt.evidenceSha256], [status, cause, sha256(scenario.text('http-mcp', EVIDENCE))]);
      finalize(scenario, status === 'fail' ? 'fail' : 'unverifiable');
      const evidence = reported(scenario, 'http-mcp', status, cause);
      assert.deepEqual(evidence, scenario.json('http-mcp', EVIDENCE));
      assert.deepEqual(evidence.report, JSON.parse(orders.stdout));
      assert.deepEqual(evidence.process, { status: orders.exit, signal: null });
      assert.equal(evidence.checkerSha256, sha256(FILES[CHECKER]));
      assert.equal(reported(scenario, 'stdio', 'unverifiable', 'not-run'), null);
    });
  }

  const pass = answer('pass');
  for (const [label, orders, cause] of [
    ['a passing report with exit 1', { ...pass, exit: 1 }, 'child-exit'],
    ['a passing report that ends in a signal', { ...pass, signal: 'SIGTERM' }, 'child-signal'],
    ['two JSON documents', { ...pass, stdout: pass.stdout + pass.stdout }, 'invalid-json'],
    ['a truncated report', { ...pass, stdout: pass.stdout.slice(0, -1) }, 'invalid-json'],
    ['a passing report without entries', answer('pass', (report) => ({ ...report, entries: [] })), 'child-exit'],
    ['a report with an unknown field', answer('pass', (report) => ({ ...report, note: 'extra' })), 'invalid-schema'],
  ]) {
    await t.test(`${label} is unverifiable ${cause}`, () => {
      const scenario = preparedRun();
      scenario.order('http-mcp', orders);
      check(scenario, 'http-mcp', 'unverifiable');
      ranCommittedChecker(scenario, 1);
      keepsCause(scenario, 'http-mcp', cause);
    });
  }

  await t.test('an installed file changed after prepare stops the check before the checker starts', () => {
    const scenario = preparedRun();
    writeFileSync(sourceOf(scenario, 'http-mcp', 'http-mcp', 'node_modules', 'typescript', 'index.js'), 'changed\n');
    check(scenario, 'http-mcp', 'unverifiable');
    assert.deepEqual(scenario.starts(), []);
    keepsCause(scenario, 'http-mcp', 'installation-mismatch');
  });
});

/** A preload under which reading the open file `suffix` fails as a broken disk does; opening it and its size stay as they are. */
const readFails = (suffix) => `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
fs.readFileSync = (file, ...rest) => {
  if (typeof file === 'number' && fs.readlinkSync('/proc/self/fd/' + file).endsWith('/${suffix}')) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
  return read(file, ...rest);
};
syncBuiltinESMExports();
`;

test("primitives come from stdio's config at run time; a missing, unreadable or empty list is unverifiable", async (t) => {
  await t.test('each checker gets its own fields with the primitives of stdio', () => {
    const scenario = preparedRun();
    for (const plugin of PLUGINS) check(scenario, plugin);
    const [http, stdio] = scenario.starts().map(({ config }) => JSON.parse(config));
    const [own, shared] = [HTTP_CONFIG, STDIO_CONFIG].map((file) => JSON.parse(FILES[file]));
    assert.deepEqual(http, { ...own, primitives: shared.primitives });
    assert.deepEqual(stdio, shared);
    PLUGINS.forEach((plugin, index) => assert.equal(scenario.json(plugin, EVIDENCE).configSha256, sha256(scenario.starts()[index].config)));
  });

  for (const [label, files] of [
    ['a missing stdio config', without(STDIO_CONFIG)],
    ['a stdio config that cannot be read as a file', { ...without(STDIO_CONFIG), [`${STDIO_CONFIG}/entry`]: '{}' }],
    ['a stdio config that is not JSON', { ...FILES, [STDIO_CONFIG]: '{' }],
    ['an empty primitives list', { ...FILES, [STDIO_CONFIG]: '{"primitives":[]}' }],
    ['primitives that are not a list', { ...FILES, [STDIO_CONFIG]: '{"primitives":{"length":1}}' }],
    ['a stdio config over 256 KiB', { ...FILES, [STDIO_CONFIG]: FILES[STDIO_CONFIG].padEnd(256 * 1024 + 1) }],
    ['a missing config of the plugin', without(HTTP_CONFIG)],
    ['a plugin config that is not an object', { ...FILES, [HTTP_CONFIG]: '[]' }],
  ]) {
    await t.test(`${label} is config-invalid`, () => {
      const scenario = createScenario({ repo: commitFiles(files) });
      prepare(scenario, 'http-mcp');
      check(scenario, 'http-mcp', 'unverifiable');
      assert.deepEqual(scenario.starts(), []);
      keepsCause(scenario, 'http-mcp', 'config-invalid');
    });
  }

  for (const [label, config] of [['stdio', STDIO_CONFIG], ['the plugin', HTTP_CONFIG]]) {
    await t.test(`a config of ${label} that is an ordinary file whose read fails is config-invalid`, () => {
      const scenario = preparedRun();
      check(scenario, 'http-mcp', 'unverifiable', scenario.preload(readFails(config)));
      assert.deepEqual(scenario.starts(), []);
      keepsCause(scenario, 'http-mcp', 'config-invalid');
    });
  }
});

// The deadline passes as soon as the checker waits, so the test does not wait for it.
const DEADLINE_ONCE_WAITING = `import { existsSync } from 'node:fs';
const schedule = globalThis.setTimeout;
globalThis.setTimeout = (callback, delay, ...rest) => {
  if (delay !== 120000) return schedule(callback, delay, ...rest);
  const poll = setInterval(() => {
    if (!existsSync(process.env.FIXTURE_CONTROL + '/waiting')) return;
    clearInterval(poll);
    callback();
  }, 20);
  return poll;
};
`;

/** Runs a check whose checker prints a passing report and then stays, until the deadline passes. */
function checkPastDeadline(scenario) {
  scenario.order('http-mcp', { ...answer('pass'), waits: true });
  check(scenario, 'http-mcp', 'unverifiable', scenario.preload(DEADLINE_ONCE_WAITING));
}

/** Starts a check whose checker prints a passing report and then stays; resolves once it does. */
function startWaitingCheck(scenario) {
  scenario.order('http-mcp', { ...answer('pass'), waits: true });
  return scenario.startUntilWaiting(['check', '--plugin', 'http-mcp']);
}

test('the merged config is written under a new temporary directory, never in the checkout, and removed after the run', async (t) => {
  const before = snapshotTree(target.dir);
  const removed = (scenario) => {
    const [start] = scenario.starts();
    const directory = path.dirname(start.args[3]);
    assert.equal(path.dirname(directory), scenario.runRoot);
    assert.equal(existsSync(directory), false);
    assert.deepEqual(readdirSync(scenario.runRoot).filter((name) => name.startsWith('checker-config-')), []);
    assert.equal(snapshotTree(target.dir), before);
  };
  await t.test('after a normal exit', () => {
    const scenario = preparedRun();
    for (const plugin of PLUGINS) check(scenario, plugin);
    removed(scenario);
    const [http, stdio] = scenario.starts();
    assert.notEqual(path.dirname(http.args[3]), path.dirname(stdio.args[3]));
  });
  await t.test('after a timeout', () => {
    const scenario = preparedRun();
    checkPastDeadline(scenario);
    removed(scenario);
  });
  await t.test('after an abort', async () => {
    const scenario = preparedRun();
    const { child, ended } = await startWaitingCheck(scenario);
    child.kill('SIGINT');
    recorded(await ended, 'check', 'http-mcp', 'unverifiable');
    removed(scenario);
  });
});

test('a checker past its deadline is killed and unverifiable with a timeout cause; non-JSON or oversized output is unverifiable', async (t) => {
  await t.test('a checker that stays after a passing report is killed at the deadline', () => {
    const scenario = preparedRun();
    checkPastDeadline(scenario);
    const pid = Number(readFileSync(scenario.at('control', 'waiting'), 'utf8'));
    assert.ok(pid > 0, 'the checker recorded its pid');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    keepsCause(scenario, 'http-mcp', 'subprocess-timeout');
  });
  for (const [label, stdout, cause] of [['text that is not JSON', 'not a report', 'invalid-json'], ['no output', '', 'invalid-json'], ['output over 4 MiB', ' '.repeat(4 * 1024 * 1024) + answer('pass').stdout, 'subprocess-output-limit']]) {
    await t.test(`${label} is ${cause}`, () => {
      const scenario = preparedRun();
      scenario.order('http-mcp', { stdout, exit: 0 });
      check(scenario, 'http-mcp', 'unverifiable');
      assert.equal(scenario.starts()[0].sha256, sha256(FILES[CHECKER]));
      keepsCause(scenario, 'http-mcp', cause);
    });
  }
});

/** Makes writing the first final report fail as a full or read-only disk would. */
const FIRST_REPORT_UNWRITABLE = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const write = fs.writeFileSync;
fs.writeFileSync = (file, ...rest) => {
  if (String(file).endsWith('/import-check-http-mcp.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
  return write(file, ...rest);
};
syncBuiltinESMExports();
`;

test("the plugins run one after the other; one plugin's failure does not stop the other's report, and an existing or unwritable first final report still allows the second report attempt and makes the job nonzero", async (t) => {
  await t.test('a second command during a check is run-busy, and the checks complete in order', async () => {
    const scenario = preparedRun();
    scenario.order('http-mcp', { ...answer('fail'), waits: true });
    const { ended } = await scenario.startUntilWaiting(['check', '--plugin', 'http-mcp']);
    for (const args of [['check', '--plugin', 'stdio'], ['finalize']]) refused(scenario.run(args), 'run-busy');
    assert.equal(scenario.starts().length, 1);
    writeFileSync(scenario.at('control', 'release'), '');
    recorded(await ended, 'check', 'http-mcp', 'fail');
    check(scenario, 'stdio');
    assert.deepEqual(scenario.starts().map(({ folder }) => folder), ['http-mcp', 'stdio-mcp']);

    const states = () => ['preparation-attempt.json', 'check-attempt.json', EVIDENCE].map((name) => scenario.text('http-mcp', name));
    const before = states();
    scenario.order('http-mcp', answer('pass'));
    for (const command of ['prepare', 'check']) refused(scenario.run([command, '--plugin', 'http-mcp']), 'attempt-exists');
    assert.deepEqual(states(), before);
    assert.equal(scenario.starts().length, 2);
    finalize(scenario, 'fail');
    reported(scenario, 'http-mcp', 'fail', 'checker-suite-failed');
    reported(scenario, 'stdio', 'pass');
  });

  await t.test('an existing first report is kept and the second is written', () => {
    const scenario = checkedRun();
    writeFileSync(path.join(scenario.runRoot, reportFile('http-mcp')), 'kept\n');
    const result = scenario.run(['finalize']);
    assert.deepEqual([result.status, JSON.parse(result.stdout)], [2, { command: 'finalize', outcome: 'unverifiable' }]);
    assert.match(result.stderr, /^output-exists: [^\n]+\n$/);
    assert.equal(scenario.text(reportFile('http-mcp')), 'kept\n');
    reported(scenario, 'stdio', 'pass');
  });

  await t.test('an unwritable first report leaves the second written', () => {
    const scenario = checkedRun();
    const result = scenario.run(['finalize'], scenario.preload(FIRST_REPORT_UNWRITABLE));
    assert.deepEqual([result.status, JSON.parse(result.stdout)], [2, { command: 'finalize', outcome: 'unverifiable' }]);
    assert.match(result.stderr, /^output-unwritable: [^\n]+\n$/);
    assert.equal(existsSync(path.join(scenario.runRoot, reportFile('http-mcp'))), false);
    reported(scenario, 'stdio', 'pass');
  });
});

test('candidate mode runs the checker on the bound preparation and published mode a fresh materialization; a committed file: SDK resolution fails even when pinnedPackages pins it', async (t) => {
  await t.test('a candidate tree with its listed change is checked and named in the evidence', () => {
    const scenario = candidateRun();
    for (const plugin of PLUGINS) {
      prepare(scenario, plugin);
      check(scenario, plugin);
      assert.equal(readFileSync(sourceOf(scenario, plugin, 'README.md'), 'utf8'), changedReadme['README.md']);
    }
    finalize(scenario);
    for (const plugin of PLUGINS) {
      const evidence = reported(scenario, plugin, 'pass');
      assert.deepEqual([evidence.mode, evidence.candidatePreparation], ['candidate', { target: { commit: target.commit, tree: target.tree }, metadataChanges: [readmeChange] }]);
    }
  });

  await t.test('a candidate tree with an unlisted change is a preparation mismatch', () => {
    const scenario = candidateRun();
    writeFileSync(scenario.at('metadata.json'), '[]');
    prepare(scenario, 'http-mcp', 'unverifiable');
    check(scenario, 'http-mcp', 'unverifiable');
    assert.deepEqual(scenario.starts(), []);
    keepsCause(scenario, 'http-mcp', 'preparation-mismatch');
  });

  await t.test('published mode checks the committed bytes and refuses a source file changed after prepare', () => {
    writeFileSync(path.join(target.dir, 'README.md'), 'working copy\n');
    const scenario = createScenario({ repo: target });
    for (const plugin of PLUGINS) prepare(scenario, plugin);
    rmSync(path.join(target.dir, 'README.md'));
    assert.equal(readFileSync(sourceOf(scenario, 'stdio', 'README.md'), 'utf8'), FILES['README.md']);
    writeFileSync(sourceOf(scenario, 'http-mcp', 'README.md'), 'changed\n');
    check(scenario, 'http-mcp', 'unverifiable');
    assert.deepEqual(scenario.starts(), []);
    keepsCause(scenario, 'http-mcp', 'preparation-mismatch');
  });

  await t.test('malformed metadata refuses before anything is prepared', () => {
    const scenario = candidateRun();
    const text = JSON.stringify([readmeChange]);
    for (const content of [
      Buffer.from([0x5b, 0xff, 0x5d]), text.padEnd(64 * 1024 + 1), '{}', '[', JSON.stringify([{ ...readmeChange, note: 'extra' }]), JSON.stringify([{ path: 'README.md', beforeSha256: readmeChange.beforeSha256 }]),
      JSON.stringify([{ ...readmeChange, afterSha256: 'A'.repeat(64) }]), JSON.stringify([readmeChange, readmeChange]), JSON.stringify([{ ...readmeChange, path: '../README.md' }]),
      JSON.stringify([{ ...readmeChange, path: '/README.md' }]), JSON.stringify([{ ...readmeChange, afterSha256: readmeChange.beforeSha256 }]),
    ]) {
      writeFileSync(scenario.at('metadata.json'), content);
      refused(scenario.run(['prepare', '--plugin', 'http-mcp']), 'import-check-input');
    }
    assert.deepEqual(readdirSync(scenario.runRoot), []);
    writeFileSync(scenario.at('metadata.json'), text.padEnd(64 * 1024));
    prepare(scenario, 'http-mcp');
  });

  await t.test('candidate mode needs all three of its inputs and published mode refuses each', () => {
    const [candidate, published] = [candidateRun(), createScenario({ repo: target })];
    for (const name of CANDIDATE_INPUTS) {
      refused(candidate.run(['prepare', '--plugin', 'http-mcp'], { [name]: undefined }), 'import-check-input');
      refused(candidate.run(['prepare', '--plugin', 'http-mcp'], { [name]: candidate.at('absent') }), 'import-check-input');
      refused(published.run(['prepare', '--plugin', 'http-mcp'], { [name]: candidate.env[name] }), 'import-check-input');
    }
    assert.deepEqual([...readdirSync(candidate.runRoot), ...readdirSync(published.runRoot)], []);
  });

  await t.test('a committed local SDK path is an installation mismatch although the checker config pins it', () => {
    const [name, spec] = ['@kynesyslabs/dacs', 'file:fixtures/dacs.tgz'];
    const integrity = `sha512-${Buffer.alloc(64, 1).toString('base64')}`;
    const dependencies = { [name]: spec };
    const scenario = createScenario({ repo: commitFiles({
      ...FILES, 'stdio-mcp/package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies }),
      'stdio-mcp/package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'fixture', dependencies }, [`node_modules/${name}`]: { version: '0.1.0', resolved: spec, integrity } } }),
      [STDIO_CONFIG]: JSON.stringify({ ...JSON.parse(FILES[STDIO_CONFIG]), pinnedPackages: [{ name, integrity }] }),
    }) });
    prepare(scenario, 'stdio', 'unverifiable');
    check(scenario, 'stdio', 'unverifiable');
    assert.deepEqual(scenario.starts(), []);
    keepsCause(scenario, 'stdio', 'installation-mismatch');
  });
});

test("one plugin's failed installation leaves the other plugin's check running; finalize writes both reports, with preparation-failed or checker-suite-failed as the explicit cause for a plugin it prevented", async (t) => {
  for (const [stdio, overall, cause] of [['pass', 'unverifiable', null], ['fail', 'fail', 'checker-suite-failed']]) {
    await t.test(`http-mcp cannot be installed and stdio's checker reports ${stdio}`, () => {
      const scenario = createScenario({ repo: target });
      writeFileSync(scenario.at('control', 'npm-fails-http-mcp'), '');
      scenario.order('stdio-mcp', answer(stdio));
      prepare(scenario, 'http-mcp', 'unverifiable');
      prepare(scenario, 'stdio');
      check(scenario, 'http-mcp', 'unverifiable');
      check(scenario, 'stdio', stdio);
      assert.deepEqual(scenario.starts().map(({ folder }) => folder), ['stdio-mcp']);
      const { cause: kept, runCause } = attemptOf(scenario, 'http-mcp');
      assert.deepEqual([kept, runCause], ['preparation-failed', 'install-nonzero']);
      finalize(scenario, overall);
      assert.equal(reported(scenario, 'http-mcp', 'unverifiable', 'preparation-failed'), null);
      assert.ok(reported(scenario, 'stdio', stdio, cause));
    });
  }
});

test("a bound stub checker emits runtime-built private-list values in violations, entries and paths: each plugin's import-check-evidence.json, both final reports, stdout and stderr contain none; the root import-check.json is a separate inventory and cannot be read as evidence; list-matching paths use opaque ids, and only the private mapping retains exact values", async (t) => {
  const [shared, inHttp, inStdio] = [['onyx', 'meridian'], ['quartz', 'basin'], ['amber', 'lagoon']].map((words) => words.join('-'));

  await t.test('two prepares, two checks and one finalize publish opaque ids only', () => {
    const scenario = createScenario({ repo: target, list: [shared, inHttp, inStdio] });
    const violationWith = (own) => answer('fail', (report) => {
      report.entries[0].name = shared;
      report.violations[0].file = `src/${shared}/${own}.ts`;
      report.violations[0].detail = `calls ${own}`;
      return report;
    });
    scenario.order('http-mcp', violationWith(inHttp));
    scenario.order('stdio-mcp', violationWith(inStdio));
    const results = [];
    for (const args of [...PLUGINS.map((plugin) => ['prepare', '--plugin', plugin]), ...PLUGINS.map((plugin) => ['check', '--plugin', plugin]), ['finalize']]) results.push(scenario.run(args));
    assert.deepEqual(results.map(({ status }) => status), [0, 0, 1, 1, 1]);
    ranCommittedChecker(scenario, 2);
    const published = [...PLUGINS.map((plugin) => scenario.text(plugin, EVIDENCE)), ...PLUGINS.map((plugin) => scenario.text(reportFile(plugin))), ...results.flatMap(({ stdout, stderr }) => [stdout, stderr])];
    for (const text of published) for (const value of [shared, inHttp, inStdio]) assert.equal(text.includes(value), false);

    const map = scenario.json('import-check-private-map.json');
    assert.equal(statSync(path.join(scenario.runRoot, 'import-check-private-map.json')).mode & 0o777, 0o600);
    const ids = Object.fromEntries(Object.entries(map.matches).map(([id, value]) => [value, id]));
    assert.deepEqual(Object.keys(ids).sort(), [shared, inHttp, inStdio].sort());
    for (const [plugin, own] of [['http-mcp', inHttp], ['stdio', inStdio]]) {
      for (const evidence of [scenario.json(plugin, EVIDENCE), scenario.json(reportFile(plugin)).evidence]) {
        assert.equal(evidence.report.entries[0].name, ids[shared]);
        assert.equal(evidence.report.violations[0].file, `src/${ids[shared]}/${ids[own]}.ts`);
        assert.equal(evidence.report.violations[0].detail, `calls ${ids[own]}`);
        assert.match(evidence.report.entries[0].name, OPAQUE_ID);
      }
    }
  });

  await t.test('a list entry equal to a fixed value of the evidence is projection-failed', () => {
    const scenario = createScenario({ repo: target, list: [['npm', 'run', 'build'].join(' ')] });
    for (const plugin of PLUGINS) prepare(scenario, plugin);
    check(scenario, 'http-mcp');
    check(scenario, 'stdio', 'unverifiable');
    keepsCause(scenario, 'stdio', 'projection-failed');
    assert.ok(reported(scenario, 'http-mcp', 'pass'));
  });

  await t.test('the plugin inventory in place of the evidence credits nothing', () => {
    const scenario = checkedRun();
    cpSync(path.join(REPO_ROOT, 'import-check.json'), path.join(scenario.runRoot, 'http-mcp', EVIDENCE));
    finalize(scenario, 'unverifiable');
    assert.equal(reported(scenario, 'http-mcp', 'unverifiable', 'check-incomplete'), null);
  });
});

test('a separate-process finalize binds both final reports to the published target commit and tree, complete preparation identity and one run identity; a binding-only state, mutated complete record or missing per-plugin evidence report is unverifiable, never pass', async (t) => {
  await t.test('both reports name the target, the preparation, the installations, the checker and the config', () => {
    const scenario = checkedRun();
    finalize(scenario);
    for (const plugin of PLUGINS) {
      const evidence = reported(scenario, plugin, 'pass');
      const { record } = scenario.json(plugin, 'preparation-attempt.json');
      assert.deepEqual(evidence.target, { commit: target.commit, tree: target.tree });
      assert.deepEqual([evidence.preparationIdentity, evidence.installations, evidence.generated], [record.preparationIdentity, record.installations, record.generated]);
      assert.equal(evidence.installations.length, 2);
      assert.equal(evidence.generated?.root, plugin === 'stdio' ? 'stdio-mcp/dist' : undefined);
      assert.equal(evidence.runIdentity, scenario.json('import-check-manifest.json').runIdentity);
      const start = scenario.starts().find(({ folder }) => folder === FOLDERS[plugin]);
      assert.deepEqual([evidence.checkerSha256, evidence.configSha256], [start.sha256, sha256(start.config)]);
    }
  });

  const preparation = ['http-mcp', 'preparation-attempt.json'];
  const evidence = ['http-mcp', EVIDENCE];
  const attempt = ['http-mcp', 'check-attempt.json'];
  const inRecord = (change) => (state) => ({ ...state, record: { ...state.record, ...change(state.record) } });
  const remove = (parts) => (scenario) => rmSync(path.join(scenario.runRoot, ...parts));
  const replaceEvidence = (scenario, change) => {
    rewrite(scenario, evidence, change);
    rewrite(scenario, attempt, (state) => ({ ...state, evidenceSha256: sha256(scenario.text(...evidence)) }));
  };
  for (const [label, damage] of [
    ['a binding-only preparation', (scenario) => rewrite(scenario, preparation, inRecord(() => ({ complete: undefined })))],
    ['a changed source digest in the record', (scenario) => rewrite(scenario, preparation, inRecord(({ source }) => ({ source: { ...source, filesDigest: 'a'.repeat(64) } })))],
    ['a changed installation in the record', (scenario) => rewrite(scenario, preparation, inRecord(({ installations }) => ({ installations: installations.map((item) => ({ ...item, entriesCount: 9 })) })))],
    ['a removed preparation', remove(preparation)],
    ['removed evidence', remove(evidence)],
    ['evidence with other bytes', (scenario) => rewrite(scenario, evidence, (value) => value)],
    ['the evidence of the other plugin', (scenario) => cpSync(path.join(scenario.runRoot, 'stdio', EVIDENCE), path.join(scenario.runRoot, ...evidence))],
    ['evidence over its size limit', (scenario) => truncateSync(path.join(scenario.runRoot, ...evidence), IMPORT_CHECK_LIMITS.evidenceBytes + 1)],
    ['evidence with an extra field and a matching digest', (scenario) => replaceEvidence(scenario, (value) => ({ ...value, note: 'extra' }))],
    ['evidence of a violation under a recorded pass', (scenario) => replaceEvidence(scenario, (value) => ({ ...value, report: JSON.parse(answer('fail').stdout), process: { status: 1, signal: null }, cause: 'checker-suite-failed' }))],
    ['a check record of another run', (scenario) => rewrite(scenario, attempt, (state) => ({ ...state, runIdentity: 'b'.repeat(32) }))],
    ['a check record naming another preparation', (scenario) => rewrite(scenario, attempt, (state) => ({ ...state, preparationIdentity: 'c'.repeat(64) }))],
    ['an open attempt that also carries a pass and its evidence digest', (scenario) => rewrite(scenario, attempt, (state) => ({ ...state, state: 'in-progress' }))],
  ]) {
    await t.test(`${label} is check-incomplete`, () => {
      const scenario = checkedRun();
      damage(scenario);
      finalize(scenario, 'unverifiable');
      assert.equal(reported(scenario, 'http-mcp', 'unverifiable', 'check-incomplete'), null);
      assert.ok(reported(scenario, 'stdio', 'pass'));
    });
  }

  for (const [label, damage] of [['changed', (scenario) => rewrite(scenario, evidence, (value) => value)], ['removed', remove(evidence)]]) {
    await t.test(`${label} evidence of an unverifiable checker is check-incomplete`, () => {
      const scenario = preparedRun();
      scenario.order('http-mcp', answer('unverifiable'));
      check(scenario, 'http-mcp', 'unverifiable');
      check(scenario, 'stdio');
      damage(scenario);
      finalize(scenario, 'unverifiable');
      assert.equal(reported(scenario, 'http-mcp', 'unverifiable', 'check-incomplete'), null);
      assert.ok(reported(scenario, 'stdio', 'pass'));
    });
  }
});

test('a later invocation with a different target commit, mode or private-list contents refuses before checker spawn or public evidence credit', async (t) => {
  const otherCommit = git(target.dir, ['commit-tree', target.tree, '-m', 'other']);
  const changes = {
    'target commit': () => ({ DACS_IMPORT_CHECK_TARGET_COMMIT: otherCommit }),
    mode: () => { const { env } = candidateRun(); return { DACS_IMPORT_CHECK_MODE: 'candidate', ...Object.fromEntries(CANDIDATE_INPUTS.map((name) => [name, env[name]])) }; },
    'private list': (scenario) => { writeFileSync(scenario.at('private-list.txt'), 'another-label\n'); return {}; },
  };
  for (const [label, change] of Object.entries(changes)) {
    await t.test(`another ${label} refuses check and finalize`, () => {
      const [prepared, checked] = [preparedRun(), checkedRun()];
      const before = checked.starts().length;
      refused(prepared.run(['check', '--plugin', 'http-mcp'], change(prepared)), 'run-manifest-mismatch');
      assert.deepEqual(prepared.starts(), []);
      assert.equal(existsSync(path.join(prepared.runRoot, 'http-mcp', 'check-attempt.json')), false);
      refused(checked.run(['finalize'], change(checked)), 'run-manifest-mismatch');
      assert.equal(checked.starts().length, before);
      for (const plugin of PLUGINS) assert.equal(existsSync(path.join(checked.runRoot, reportFile(plugin))), false);
    });
  }

  await t.test('no manifest, or a malformed one, refuses', () => {
    const empty = createScenario({ repo: target });
    for (const args of [['check', '--plugin', 'http-mcp'], ['finalize']]) refused(empty.run(args), 'run-manifest-mismatch');
    assert.deepEqual(readdirSync(empty.runRoot), []);
    const malformed = preparedRun();
    writeFileSync(path.join(malformed.runRoot, 'import-check-manifest.json'), '{}');
    for (const args of [['prepare', '--plugin', 'stdio'], ['check', '--plugin', 'http-mcp'], ['finalize']]) refused(malformed.run(args), 'run-manifest-mismatch');
    assert.deepEqual(malformed.starts(), []);
  });

  const otherChange = { ...readmeChange, afterSha256: 'd'.repeat(64) };
  await t.test('other candidate metadata at check stops before the checker starts', () => {
    const scenario = candidateRun();
    prepare(scenario, 'http-mcp');
    writeFileSync(scenario.at('metadata.json'), JSON.stringify([otherChange]));
    check(scenario, 'http-mcp', 'unverifiable');
    assert.deepEqual(scenario.starts(), []);
    keepsCause(scenario, 'http-mcp', 'preparation-mismatch');
  });

  await t.test('other candidate metadata at finalize credits nothing', () => {
    const scenario = candidateRun();
    for (const plugin of PLUGINS) {
      prepare(scenario, plugin);
      check(scenario, plugin);
    }
    writeFileSync(scenario.at('metadata.json'), JSON.stringify([otherChange]));
    finalize(scenario, 'unverifiable');
    for (const plugin of PLUGINS) assert.equal(reported(scenario, plugin, 'unverifiable', 'check-incomplete'), null);
  });
});

test('a repository path that is not the top of a Git checkout, given with --repo or by default, refuses before any work', async (t) => {
  const checkout = commitFiles(FILES);
  const runRoot = path.join(checkout.dir, 'run');
  mkdirSync(runRoot, { mode: 0o700 });
  mkdirSync(path.join(checkout.dir, 'folder'));
  const scenario = createScenario({ repo: checkout });
  const run = (args, script = path.join(REPO_ROOT, 'scripts/ci/import-check.mjs')) => spawnSync(process.execPath, [script, 'prepare', '--plugin', 'http-mcp', ...args], {
    env: { ...scenario.env, DACS_IMPORT_CHECK_RUN_ROOT: runRoot }, cwd: checkout.dir, encoding: 'utf8',
  });
  for (const [label, repo] of [
    ['a subfolder', path.join(checkout.dir, 'folder')], ['the .git directory', path.join(checkout.dir, '.git')],
    ['a directory outside Git', mkdtempSync(path.join(tmpdir(), 'outside-git-'))], ['an absent path', path.join(checkout.dir, 'absent')],
  ]) {
    await t.test(`${label} is refused`, () => {
      refused(run(['--repo', repo]), 'repo-not-checkout-top');
      assert.deepEqual(readdirSync(runRoot), []);
    });
  }
  await t.test('scripts placed in a folder of another checkout refuse without --repo', () => {
    const copy = path.join(checkout.dir, 'folder');
    for (const file of ['scripts', 'http-mcp/scripts', 'public-gate.config.json', 'import-check.json']) cpSync(path.join(REPO_ROOT, file), path.join(copy, file), { recursive: true });
    refused(run([], path.join(copy, 'scripts/ci/import-check.mjs')), 'repo-not-checkout-top');
    assert.deepEqual(readdirSync(runRoot), []);
  });
});

test('a run root that is missing, relative, writable by other users or inside any folder of the repository refuses and stays empty', async (t) => {
  const checkout = commitFiles(FILES);
  const scenario = createScenario({ repo: checkout });
  const worktree = path.join(makeTempDir('worktree'), 'linked');
  git(checkout.dir, ['worktree', 'add', '-q', '--detach', worktree, checkout.commit]);
  const folder = (parent, mode = 0o700) => {
    const made = path.join(parent, 'run-root');
    mkdirSync(made);
    chmodSync(made, mode);
    return made;
  };
  const file = path.join(makeTempDir('file'), 'run-root');
  writeFileSync(file, '');
  const refuses = (runRoot, extra = {}) => refused(scenario.run(['prepare', '--plugin', 'http-mcp'], { DACS_IMPORT_CHECK_RUN_ROOT: runRoot, ...extra }), 'run-root-refused');
  for (const [label, runRoot] of [
    ['writable by everyone', folder(makeTempDir('shared'), 0o777)], ['writable by its group', folder(makeTempDir('group'), 0o770)],
    ['in the checkout', folder(checkout.dir)], ['in the .git directory', folder(path.join(checkout.dir, '.git'))], ['in a linked worktree', folder(worktree)],
  ]) {
    await t.test(`a run root ${label} is refused`, () => {
      refuses(runRoot);
      assert.deepEqual(readdirSync(runRoot), []);
    });
  }
  await t.test('a run root that is absent, relative, a file or owned by another user is refused', () => {
    refuses(scenario.at('absent'));
    assert.equal(existsSync(scenario.at('absent')), false);
    refuses(path.relative(process.cwd(), scenario.runRoot));
    refuses(file);
    refuses(scenario.runRoot, scenario.preload('process.getuid = () => -1;\n'));
    assert.deepEqual(readdirSync(scenario.runRoot), []);
  });
});

/** Makes a Git command that reads objects wait, so a check can be stopped while it rechecks the source. */
function gitThatWaits(scenario) {
  const folder = makeTempDir('stub-git');
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  writeFileSync(path.join(folder, 'git'), `#!/bin/sh\ncase "$*" in *cat-file*) : > "$FIXTURE_CONTROL/waiting"; exec sleep 600 ;; esac\nexec "${real}" "$@"\n`);
  chmodSync(path.join(folder, 'git'), 0o755);
  return { PATH: `${folder}:${scenario.env.PATH}` };
}

/** Delivers SIGTERM after the checker ended, while its config directory is removed. */
const SIGNAL_AFTER_CHECKER = `import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const { rm } = fs;
fs.rm = (...args) => { process.kill(process.pid, 'SIGTERM'); return rm(...args); };
syncBuiltinESMExports();
`;

test('a failed, absent or interrupted preparation or check keeps its own cause through check and finalize and never passes', async (t) => {
  await t.test('no preparation is not-run, and so is a completed preparation nobody checked', () => {
    const scenario = createScenario({ repo: target });
    prepare(scenario, 'stdio');
    check(scenario, 'http-mcp', 'unverifiable');
    assert.deepEqual(scenario.starts(), []);
    keepsCause(scenario, 'http-mcp', 'not-run');
    assert.equal(reported(scenario, 'stdio', 'unverifiable', 'not-run'), null);
  });

  await t.test('a terminated prepare is preparation-failed with the run cause interrupted', async () => {
    const scenario = createScenario({ repo: target });
    writeFileSync(scenario.at('control', 'npm-waits'), '');
    const { child, ended } = await scenario.startUntilWaiting(['prepare', '--plugin', 'http-mcp']);
    child.kill('SIGTERM');
    recorded(await ended, 'prepare', 'http-mcp', 'unverifiable');
    check(scenario, 'http-mcp', 'unverifiable');
    keepsCause(scenario, 'http-mcp', 'preparation-failed', 'interrupted');
  });

  await t.test('a killed prepare leaves the run busy, and its open state is preparation-failed', async () => {
    const scenario = createScenario({ repo: target });
    writeFileSync(scenario.at('control', 'npm-waits'), '');
    const { child, ended } = await scenario.startUntilWaiting(['prepare', '--plugin', 'http-mcp']);
    child.kill('SIGKILL');
    process.kill(Number(readFileSync(scenario.at('control', 'waiting'), 'utf8')), 'SIGKILL');
    assert.equal((await ended).signal, 'SIGKILL');
    refused(scenario.run(['check', '--plugin', 'http-mcp']), 'run-busy');
    rmSync(path.join(scenario.runRoot, 'import-check-run.lock'));
    const unchecked = scenario.copy();
    finalize(unchecked, 'unverifiable');
    assert.equal(reported(unchecked, 'http-mcp', 'unverifiable', 'preparation-failed'), null);
    check(scenario, 'http-mcp', 'unverifiable');
    keepsCause(scenario, 'http-mcp', 'preparation-failed', 'interrupted');
  });

  const state = ['http-mcp', 'preparation-attempt.json'];
  for (const [label, damage] of [
    ['a malformed', (scenario) => writeFileSync(path.join(scenario.runRoot, ...state), '{')],
    ['an oversized', (scenario) => truncateSync(path.join(scenario.runRoot, ...state), IMPORT_CHECK_LIMITS.stateBytes + 1)],
    ['another run\'s', (scenario) => rewrite(scenario, state, (value) => ({ ...value, runIdentity: 'b'.repeat(32) }))],
    ['an incomplete', (scenario) => rewrite(scenario, state, (value) => ({ ...value, record: { ...value.record, parser: undefined } }))],
  ]) {
    await t.test(`${label} preparation state is preparation-mismatch`, () => {
      const scenario = preparedRun();
      damage(scenario);
      check(scenario, 'http-mcp', 'unverifiable');
      assert.deepEqual(scenario.starts(), []);
      keepsCause(scenario, 'http-mcp', 'preparation-mismatch');
    });
  }

  await t.test('a check terminated during the recheck is interrupted without a checker start', async () => {
    const scenario = preparedRun();
    const { child, ended } = await scenario.startUntilWaiting(['check', '--plugin', 'http-mcp'], gitThatWaits(scenario));
    child.kill('SIGTERM');
    recorded(await ended, 'check', 'http-mcp', 'unverifiable');
    assert.deepEqual(scenario.starts(), []);
    keepsCause(scenario, 'http-mcp', 'interrupted');
  });

  await t.test('a check terminated during the checker run is interrupted', async () => {
    const scenario = preparedRun();
    const { child, ended } = await startWaitingCheck(scenario);
    child.kill('SIGTERM');
    recorded(await ended, 'check', 'http-mcp', 'unverifiable');
    keepsCause(scenario, 'http-mcp', 'interrupted');
  });

  await t.test('a passing result that a signal overtakes before the evidence is written is interrupted', () => {
    const scenario = preparedRun();
    check(scenario, 'http-mcp', 'unverifiable', scenario.preload(SIGNAL_AFTER_CHECKER));
    assert.equal(scenario.starts().length, 1);
    keepsCause(scenario, 'http-mcp', 'interrupted');
  });
});

/** Runs `effect` in place of the command's write or rename to a file whose path ends in `suffix`. */
const atWriteOf = (suffix, effect) => `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { renameSync, writeFileSync } = fs;
const reached = (file) => { if (String(file).endsWith(${JSON.stringify(suffix)})) { ${effect} } };
fs.writeFileSync = (file, ...rest) => { reached(file); return writeFileSync(file, ...rest); };
fs.renameSync = (from, to) => { reached(to); return renameSync(from, to); };
syncBuiltinESMExports();
`;

test('a command killed between two of its writes leaves the run busy, and no later command credits what it left', async (t) => {
  /** Kills `args` at its write to `suffix`, sees the next command refused as busy, and removes the lock. */
  const killAt = (scenario, args, suffix, when = 'true') => {
    assert.equal(scenario.run(args, scenario.preload(atWriteOf(suffix, `if (${when}) process.kill(process.pid, 'SIGKILL');`))).signal, 'SIGKILL');
    refused(scenario.run(['finalize']), 'run-busy');
    rmSync(path.join(scenario.runRoot, 'import-check-run.lock'));
  };
  await t.test('prepare killed after the private map and before the manifest', () => {
    const scenario = createScenario({ repo: target });
    killAt(scenario, ['prepare', '--plugin', 'http-mcp'], 'import-check-manifest.json');
    refused(scenario.run(['check', '--plugin', 'http-mcp']), 'run-manifest-mismatch');
    refused(scenario.run(['prepare', '--plugin', 'http-mcp']), 'output-exists');
  });
  await t.test('check killed after the evidence and before its final record', () => {
    const scenario = preparedRun();
    killAt(scenario, ['check', '--plugin', 'http-mcp'], 'check-attempt.json', 'fs.existsSync(file)');
    assert.ok(existsSync(path.join(scenario.runRoot, 'http-mcp', EVIDENCE)));
    refused(scenario.run(['check', '--plugin', 'http-mcp']), 'attempt-exists');
    finalize(scenario, 'unverifiable');
    assert.equal(reported(scenario, 'http-mcp', 'unverifiable', 'check-incomplete'), null);
  });
  await t.test('finalize killed after the first report publishes nothing more from its run root', () => {
    const scenario = checkedRun();
    killAt(scenario, ['finalize'], reportFile('stdio'));
    const first = scenario.text(reportFile('http-mcp'));
    const { status, stdout } = scenario.run(['finalize']);
    assert.deepEqual([status, stdout], [2, '']);
    assert.equal(scenario.text(reportFile('http-mcp')), first);
    assert.equal(existsSync(path.join(scenario.runRoot, reportFile('stdio'))), false);
  });
});

test('a check whose final record cannot be written stays open and is check-incomplete despite its evidence', () => {
  const scenario = preparedRun();
  refused(scenario.run(['check', '--plugin', 'http-mcp'], scenario.preload(atWriteOf('check-attempt.json', "if (fs.existsSync(file)) throw new Error('disk full');"))), 'output-unwritable');
  assert.equal(attemptOf(scenario, 'http-mcp').state, 'in-progress');
  assert.ok(existsSync(path.join(scenario.runRoot, 'http-mcp', EVIDENCE)));
  finalize(scenario, 'unverifiable');
  assert.equal(reported(scenario, 'http-mcp', 'unverifiable', 'check-incomplete'), null);
});
