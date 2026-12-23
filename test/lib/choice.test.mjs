import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { ChoiceError, MAX_SELECTOR_CHARS, parseChoice, parseFlags } from '../../scripts/lib/choice.mjs';
import { REPO_ROOT, cleanScannerArgs, createRepo, defaultWordingListFile, makeTempDir, runGate, writeList } from './gate-fixtures.mjs';
import { createScenario, importCheckEnvironment } from './import-check-fixtures.mjs';

// One row per real CLI selector.
const HOSTILE_VALUES = {
  empty: '',
  unknown: 'partial',
  'wrong case': 'Generic',
  complet: 'complet',
  COMPLETE: 'COMPLETE',
  oversized: 'g'.repeat(100_000),
};

const repo = createRepo([{ path: 'a.txt', content: 'clean\n' }]);
const listFile = writeList(['unused-label']);
const COMPLETE_ONLY_FLAGS = ['--private-list', listFile, '--wording-list', defaultWordingListFile(), '--expected-root', repo.commit];
const gateWithScope = (value) => runGate(['--repo', repo.dir, '--commit', repo.commit, ...cleanScannerArgs(),
  ...(value === undefined ? [] : ['--scope', value]), ...(value === 'complete' ? COMPLETE_ONLY_FLAGS : [])]);

const sdkInputWithPrepare = (value) => spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'ci', 'sdk-input.mjs'), ...(value === undefined ? [] : ['--prepare', value])], { encoding: 'utf8' });

/** Runs an import-check command line on the fixture checkout, whose target has no plugin to prepare; `runRoot` is shared by the values of one selector. */
function importCheckIn(runRoot) {
  const env = importCheckEnvironment({ DACS_IMPORT_CHECK_RUN_ROOT: runRoot, DACS_IMPORT_CHECK_MODE: 'published', DACS_IMPORT_CHECK_TARGET_COMMIT: repo.commit, DACS_IMPORT_CHECK_PRIVATE_LIST: listFile });
  return (args) => spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'ci', 'import-check.mjs'), ...args], { env, encoding: 'utf8' });
}
const [runSubcommand, runPlugin] = [importCheckIn(makeTempDir('subcommand')), importCheckIn(makeTempDir('plugin'))];
const importCheckSubcommand = (value) => runSubcommand(value === undefined ? [] : [value, ...(value === 'finalize' ? [] : ['--plugin', 'http-mcp']), '--repo', repo.dir]);
const importCheckPlugin = (value) => runPlugin(['prepare', '--repo', repo.dir, ...(value === undefined ? [] : ['--plugin', value])]);

// `accepted` lists the exit codes a valid value may give; `field` names the report field that echoes the accepted value.
// The import-check subcommands run in the order listed, because check and finalize need the run that prepare starts.
const SELECTORS = [
  { name: 'gate --scope', valid: ['generic', 'complete'], run: gateWithScope, accepted: [0, 1], field: 'scope' },
  { name: 'sdk-input --prepare', valid: ['root', 'http-mcp', 'stdio', 'buyer'], run: sdkInputWithPrepare, accepted: [0, 2], field: 'prepare' },
  { name: 'import-check subcommand', valid: ['prepare', 'check', 'finalize'], run: importCheckSubcommand, accepted: [2], field: 'command' },
  { name: 'import-check --plugin', valid: ['http-mcp', 'stdio'], run: importCheckPlugin, accepted: [2], field: 'plugin' },
];

test('at this PR: gate `--scope` and the gate\'s own routes; later owners add their rows. Each real CLI selector accepts only its exact enum: gate --scope generic or complete; sdk-input --prepare root, http-mcp, stdio or buyer; import-check subcommand prepare, check or finalize; --plugin http-mcp or stdio when required by prepare/check; absent required, empty, unknown, wrong-case, complet, COMPLETE and 100,000-character inputs exit 2 with bounded diagnostics before any report or npm call and never default or become not-run/passed; valid bare finalize still runs, and an unknown supplied --plugin is refused; later owners register their CLI routes in this single table', async (t) => {
  for (const selector of SELECTORS) {
    for (const value of selector.valid) {
      await t.test(`${selector.name} accepts ${value}`, () => {
        const result = selector.run(value);
        assert.ok(selector.accepted.includes(result.status), result.stderr);
        assert.equal(JSON.parse(result.stdout)[selector.field], value);
      });
    }
    await t.test(`${selector.name} refuses an absent value and never defaults`, () => {
      const result = selector.run(undefined);
      assert.equal(result.status, 2);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /missing-choice/);
    });
    for (const [label, value] of Object.entries(HOSTILE_VALUES)) {
      await t.test(`${selector.name} refuses ${label} input before any report`, () => {
        const result = selector.run(value);
        assert.equal(result.status, 2);
        assert.equal(result.stdout, '');
        assert.ok(result.stderr.length <= MAX_SELECTOR_CHARS + 1);
        assert.match(result.stderr, /(?:invalid|oversized)-choice/);
      });
    }
  }
});

test('parseChoice returns only an exact member and reports the cause without echoing the value', () => {
  assert.equal(parseChoice('--scope', 'generic', ['generic', 'complete']), 'generic');
  const causes = new Map([[undefined, 'missing-choice'], ['', 'invalid-choice'], ['Generic', 'invalid-choice'],
    ['x'.repeat(MAX_SELECTOR_CHARS + 1), 'oversized-choice']]);
  for (const [value, cause] of causes) {
    assert.throws(() => parseChoice('--scope', value, ['generic', 'complete']), (error) => {
      assert.ok(error instanceof ChoiceError);
      assert.equal(error.cause, cause);
      assert.ok(!error.message.includes('Generic'));
      return true;
    });
  }
});

test('parseFlags refuses an unknown flag, a repeated flag, a missing value and a stray argument', () => {
  assert.deepEqual(parseFlags(['--a', '1', '--b', '2'], ['--a', '--b']), { '--a': '1', '--b': '2' });
  for (const argv of [['--c', '1'], ['--a', '1', '--a', '2'], ['--a'], ['stray']]) {
    assert.throws(() => parseFlags(argv, ['--a', '--b']), { cause: 'bad-arguments' });
  }
});

test('parseFlags refuses a known flag given as the value of another flag', () => {
  assert.throws(() => parseFlags(['--a', '--b'], ['--a', '--b']), { cause: 'bad-arguments', message: '--a needs a value' });
  assert.throws(() => parseFlags(['--a', '1', '--b', '--a'], ['--a', '--b']), { cause: 'bad-arguments', message: '--b needs a value' });
});

test('import-check helpers drop DACS_IMPORT_CHECK_* variables from the caller environment', () => {
  const args = ['prepare', '--plugin', 'http-mcp', '--repo', repo.dir];
  const cleanChoice = importCheckIn(makeTempDir('clean-choice'))(args);
  const cleanScenario = createScenario({ repo }).run(['prepare', '--plugin', 'http-mcp']);
  assert.deepEqual([cleanChoice.status, cleanChoice.stderr], [2, '']);
  assert.deepEqual(JSON.parse(cleanChoice.stdout), { command: 'prepare', plugin: 'http-mcp', outcome: 'unverifiable' });
  assert.deepEqual([cleanScenario.status, cleanScenario.stderr], [2, '']);
  assert.deepEqual(JSON.parse(cleanScenario.stdout), { command: 'prepare', plugin: 'http-mcp', outcome: 'unverifiable' });

  const saved = { ...process.env };
  Object.assign(process.env, {
    DACS_IMPORT_CHECK_EXTERNAL_PREPARATION: makeTempDir('outer-prep'),
    DACS_IMPORT_CHECK_METADATA_CHANGES: listFile,
    DACS_IMPORT_CHECK_CANDIDATE_DIR: makeTempDir('outer-archives'),
    DACS_IMPORT_CHECK_EXTRA: 'from-shell',
  });
  try {
    const choiceResult = importCheckIn(makeTempDir('dirty-choice'))(args);
    assert.deepEqual([choiceResult.status, choiceResult.stdout, choiceResult.stderr], [cleanChoice.status, cleanChoice.stdout, cleanChoice.stderr]);
    const scenario = createScenario({ repo });
    assert.deepEqual(
      Object.keys(scenario.env).filter((name) => name.startsWith('DACS_IMPORT_CHECK_')).sort(),
      ['DACS_IMPORT_CHECK_MODE', 'DACS_IMPORT_CHECK_PRIVATE_LIST', 'DACS_IMPORT_CHECK_RUN_ROOT', 'DACS_IMPORT_CHECK_TARGET_COMMIT'],
    );
    const scenarioResult = scenario.run(['prepare', '--plugin', 'http-mcp']);
    assert.deepEqual([scenarioResult.status, scenarioResult.stdout, scenarioResult.stderr], [cleanScenario.status, cleanScenario.stdout, cleanScenario.stderr]);
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
});
