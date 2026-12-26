import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import fs, { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { context, finalReport, importScenarios, validEvidence, validState } from '../ci/import-check-evidence.test.mjs';
import * as output from '../../scripts/public-gate/redact.mjs';
import { createFetchPlan, makeBuyerArchiveBundle } from '../lib/buyer-fetch-double.mjs';
import {
  REPO_ROOT, ROOT_COMMIT, cleanScannerArgs, completeArgs, createRepo, expectedScanIdentity, expectedWordingListSha256, git, makeTempDir, runCheckReport, runGate, writeList,
} from '../lib/gate-fixtures.mjs';
import { approvalRecord, BUYER_ROOTS, CLIENT, CORE, DEMOSDK, lockSdkPackage, makeBuyerCheckout, NODE, setApprovedPackages, VERIFIER } from '../lib/workflow-fixtures.mjs';

const PRIVATE_VALUE = ['onyx', 'meridian'].join('-');
const AWKWARD_PATH = `has space/${PRIVATE_VALUE}\nline.txt`;
const DIAGNOSTIC_DIRS = ['scripts/public-gate', 'scripts/ci'];
const EMITTER_FILE = path.join('scripts', 'public-gate', 'redact.mjs');
const OUTPUT_SINK = /\bconsole\.|process\.std(?:out|err)\b|\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|writeSync)\b/;
// Exact-byte export and materialization writers are data writes, not diagnostics; later cards list theirs here.
const EXACT_BYTE_WRITERS = [path.join('scripts', 'ci', 'package-check-candidate.mjs'), path.join('scripts', 'public-gate', 'secret-scan.mjs'), path.join('scripts', 'ci', 'preparation.mjs'), path.join('scripts', 'ci', 'test-all.mjs'),
  path.join('scripts', 'ci', 'provenance.mjs')]; // writes PROVENANCE.md; its messages go through the emitter
// The eval parser child answers its parent on stdout with line numbers and fixed cause names only; its error text goes through the emitter.
const PARENT_PIPE_WRITERS = [path.join('scripts', 'public-gate', 'rules-eval-child.mjs')];

function sourceFiles(dir) {
  const full = path.join(REPO_ROOT, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full, { withFileTypes: true }).flatMap((entry) => {
    const relative = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(relative);
    return relative.endsWith('.mjs') ? [relative] : [];
  });
}

const leaksNothing = (...texts) => texts.forEach((text) => assert.ok(!text.toLowerCase().includes(PRIVATE_VALUE), 'private value leaked'));
/** Writes `value` as JSON to a new file whose name holds the private value, so a leaked path would show. */
function writeJsonFile(value) {
  const file = path.join(makeTempDir('check-input'), `${PRIVATE_VALUE}.json`);
  writeFileSync(file, JSON.stringify(value));
  return file;
}
const leakRepo = () => createRepo([{ path: AWKWARD_PATH, content: `line one\n${PRIVATE_VALUE}\n` }]);

/** A PATH folder whose git writes `stderr` and exits 128 for `rev-parse`, and runs the real git otherwise. */
function gitFailingWith(stderr) {
  const binDir = makeTempDir('fake-git');
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(path.join(binDir, 'git'), `#!/bin/sh\ncase "$*" in *rev-parse*) printf '%s' '${stderr}' >&2; exit 128;; esac\nexec "${realGit}" "$@"\n`);
  chmodSync(path.join(binDir, 'git'), 0o755);
  return { PATH: `${binDir}:${process.env.PATH}` };
}

const INSTALLER = path.join(REPO_ROOT, 'scripts', 'ci', 'install-gitleaks.mjs');
const SDK_INPUT = path.join(REPO_ROOT, 'scripts', 'ci', 'sdk-input.mjs');
const EVAL_CHILD = path.join(REPO_ROOT, 'scripts', 'public-gate', 'rules-eval-child.mjs');
const BUYER_VERIFIER = path.join(REPO_ROOT, 'scripts', 'ci', 'verify-buyer-archives.mjs');
const REGISTERED_CAUSE_SOURCES = ['scripts/lib/fetch-bounded.mjs', 'scripts/lib/run-bounded.mjs', 'scripts/ci/install-gitleaks.mjs'];
const HELPER_CAUSE = /'((?:download|subprocess|install)-[a-z-]+|unsupported-platform)'/g;

/** A checkout whose stdio manifest names the private value in an SDK spec, a refused local path. */
function sdkInputCheckout() {
  const dir = makeTempDir('sdk-input-leak');
  for (const root of ['.', 'http-mcp', 'http-mcp/wallet-build', 'stdio-mcp']) {
    mkdirSync(path.join(dir, root), { recursive: true });
    const dependencies = root === 'stdio-mcp' ? { '@kynesyslabs/demosdk': `file:../${PRIVATE_VALUE}` } : {};
    writeFileSync(path.join(dir, root, 'package.json'), JSON.stringify({ dependencies }));
    writeFileSync(path.join(dir, root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies } } }));
  }
  return dir;
}

/** A checkout for the provenance check. Its one tracked file has no row, and its name holds the private value. */
function provenanceCheckout(file = `${PRIVATE_VALUE} file.txt`) {
  const dir = makeTempDir('provenance-leak');
  const table = '# Provenance\n\nFiles: 0 (verbatim 0, edited 0, changed here 0, added 0).\n\n| Path | Blob | Disposition |\n| --- | --- | --- |\n';
  for (const [name, content] of [[file, 'x\n'], ['PROVENANCE.md', table]]) writeFileSync(path.join(dir, name), content);
  git(dir, ['init', '-q']);
  git(dir, ['add', '--all']);
  cpSync(path.join(REPO_ROOT, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  return dir;
}

function runProvenance(flags = [], dir = provenanceCheckout()) {
  return spawnSync(process.execPath, [path.join(dir, 'scripts', 'ci', 'provenance.mjs'), ...flags], { encoding: 'utf8' });
}

const scenarios = {
  ...importScenarios,
  'provenance.stdout': () => {
    const result = runProvenance(['--write']);
    assert.deepEqual([result.status, result.stderr], [0, '']);
    assert.match(result.stdout, /^Wrote 1 provenance rows, 1 new with an unknown origin\./);
    leaksNothing(result.stdout);
  },
  'provenance.stderr': () => {
    const result = runProvenance();
    assert.deepEqual([result.status, result.stderr], [1, 'index: missing: 1\nworktree: missing: 1\n']);
    leaksNothing(result.stdout, result.stderr);
    const refused = runProvenance([`--${PRIVATE_VALUE}`]);
    assert.deepEqual([refused.status, refused.stdout, refused.stderr], [1, '', 'usage: node scripts/ci/provenance.mjs [--write]\n']);
    const changed = provenanceCheckout();
    assert.equal(runProvenance(['--write'], changed).status, 0);
    writeFileSync(path.join(changed, `${PRIVATE_VALUE} file.txt`), 'y\n');
    const uncommitted = runProvenance(['--write'], changed);
    assert.deepEqual([uncommitted.status, uncommitted.stdout, uncommitted.stderr], [1, '',
      'describe the uncommitted change in the row at PROVENANCE.md line 9 and update its blob to 975fbec8256d3e8a3797e7a3611380f27c49f4ac before regenerating\n']);
    const unlisted = runProvenance(['--write'], provenanceCheckout(`${PRIVATE_VALUE}|file.txt`));
    assert.deepEqual([unlisted.status, unlisted.stdout, unlisted.stderr], [1, '', 'a tracked path cannot be represented in the provenance table\n']);
  },
  'test-all.stdout': () => {
    const checkout = sdkInputCheckout();
    cpSync(path.join(REPO_ROOT, 'scripts'), path.join(checkout, 'scripts'), { recursive: true });
    mkdirSync(path.join(checkout, 'http-mcp', 'scripts'), { recursive: true });
    cpSync(path.join(REPO_ROOT, 'http-mcp', 'scripts', 'candidate-archives.mjs'), path.join(checkout, 'http-mcp', 'scripts', 'candidate-archives.mjs'));
    const result = spawnSync(process.execPath, [path.join(checkout, 'scripts', 'ci', 'test-all.mjs')], { cwd: checkout, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^test-all: stdio typecheck and unit tests: fail \(sdk-input-refused\)$/m);
    leaksNothing(result.stdout, result.stderr);
  },
  'verify-buyer-archives.stdout': () => {
    const bundle = makeBuyerArchiveBundle([
      { name: CORE, version: '0.1.0-alpha.2' }, { name: CLIENT, version: '0.1.0-alpha.2' },
      { name: NODE, version: '0.1.0-alpha.2' }, { name: DEMOSDK, version: '4.0.35' },
    ]);
    const checkout = makeBuyerCheckout(({ editJson }) => {
      for (const root of BUYER_ROOTS) for (const item of bundle) lockSdkPackage(editJson, root, item);
      lockSdkPackage(editJson, 'http-mcp', bundle.find((item) => item.name === CORE));
    });
    setApprovedPackages(checkout, bundle.filter((item) => item.name !== DEMOSDK));
    const record = approvalRecord(checkout);
    const plan = {};
    for (const line of record.packages) plan[line.locator] = { kind: 'file', file: bundle.find((item) => item.name === line.name).file };
    const demo = readJson(path.join(checkout, 'stdio-mcp', 'package-lock.json')).packages[`node_modules/${DEMOSDK}`];
    plan[demo.resolved] = { kind: 'file', file: bundle.find((item) => item.name === DEMOSDK).file };
    const fetchDouble = createFetchPlan(plan);
    const outDir = makeTempDir('verify-stdout');
    const recordFile = path.join(outDir, 'approval.json');
    const candidateDir = path.join(outDir, 'candidate');
    writeFileSync(recordFile, JSON.stringify(record));
    mkdirSync(candidateDir);
    const result = spawnSync(process.execPath, [path.join(checkout, VERIFIER), '--approval-record', recordFile, '--repo', checkout, '--candidate-dir', candidateDir], {
      encoding: 'utf8',
      env: { ...process.env, ...fetchDouble.env, SECRET_ENV: PRIVATE_VALUE },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const receipt = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(receipt).sort(), ['archives', 'candidateDir', 'revision']);
    assert.equal(receipt.archives.length, 4);
    leaksNothing(result.stdout, result.stderr);
  },
  'verify-buyer-archives.stderr': () => {
    const record = writeJsonFile({ schemaVersion: 2, revision: PRIVATE_VALUE, ownerLines: [PRIVATE_VALUE, PRIVATE_VALUE], packages: [{ name: PRIVATE_VALUE, locator: PRIVATE_VALUE }], [PRIVATE_VALUE]: 1 });
    const run = (...flags) => spawnSync(process.execPath, [BUYER_VERIFIER, '--approval-record', record, '--repo', REPO_ROOT, ...flags], { encoding: 'utf8' });
    for (const [flags, line] of [
      [['--candidate-dir', path.dirname(record)], 'approval record: the owner lines are not the two approved ones'], [['--candidate-dir', record], '--candidate-dir is not an existing folder'],
      [['--candidate-dir', PRIVATE_VALUE], '--candidate-dir is not an absolute path'], [[`--${PRIVATE_VALUE}`, 'x'], 'the arguments are not --approval-record, --repo and --candidate-dir, each once with a value'],
    ]) {
      const result = run(...flags);
      assert.deepEqual([result.stdout, result.stderr], ['', `${line}\n`]);
      leaksNothing(result.stderr);
    }
  },
  'sdk-input.stdout': () => {
    const result = spawnSync(process.execPath, [SDK_INPUT, '--repo', sdkInputCheckout(), '--prepare', 'stdio'], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(JSON.parse(result.stdout).roots.find(({ root }) => root === 'stdio-mcp').cause, 'local-path-spec');
    leaksNothing(result.stdout, result.stderr);
  },
  'sdk-input.stderr': () => {
    const result = spawnSync(process.execPath, [SDK_INPUT, '--prepare', PRIVATE_VALUE], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(result.stderr, 'invalid-choice: a choice is not one of its allowed values\n');
    leaksNothing(result.stdout, result.stderr);
  },
  'gate.stdout': () => {
    const repo = leakRepo();
    const result = runGate(completeArgs(repo, writeList([PRIVATE_VALUE])));
    leaksNothing(result.stdout, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).findings, [
      { rule: 'R-PRIVATE', kind: 'content', location: `${repo.commit}:1`, line: 2 },
      { rule: 'R-PRIVATE', kind: 'path', location: `${repo.commit}:1` },
    ]);
  },
  'gate.report-file': () => {
    const out = path.join(makeTempDir('out'), 'report.json');
    const result = runGate(completeArgs(leakRepo(), writeList([PRIVATE_VALUE]), ['--out', out]));
    assert.equal(result.status, 1);
    leaksNothing(readFileSync(out, 'utf8'), result.stdout, result.stderr);
  },
  'gate.stderr': () => {
    const repo = leakRepo();
    const result = runGate(completeArgs(repo, writeList([PRIVATE_VALUE])), { env: gitFailingWith(`fatal: ${'x'.repeat(1012)}/${PRIVATE_VALUE}`) });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /^git-refused: git refused the request$/m);
    leaksNothing(result.stdout, result.stderr);
    assert.ok(!result.stderr.includes(PRIVATE_VALUE.slice(0, 4)) && !result.stderr.includes('fatal'));
  },
  'install-gitleaks.stderr': async () => {
    // The installer refuses any platform but its pinned archive's before it touches the folder, so the cause depends on where this runs.
    const { GITLEAKS_PIN } = await import('../../scripts/ci/install-gitleaks.mjs');
    const pinned = process.platform === GITLEAKS_PIN.platform && process.arch === GITLEAKS_PIN.arch;
    const blocker = path.join(makeTempDir('install-blocker'), PRIVATE_VALUE);
    writeFileSync(blocker, 'a file where a folder is needed\n');
    const result = spawnSync(process.execPath, [INSTALLER, '--dir', path.join(blocker, 'bin')], { encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(result.stderr, pinned ? 'install-dir-unwritable: the install folder cannot be prepared\n' : 'unsupported-platform: the pinned gitleaks archive is not for this platform\n');
    leaksNothing(result.stdout, result.stderr);
  },
  'rules-eval-child.stderr': () => {
    const result = spawnSync(process.execPath, [EVAL_CHILD], { input: `{"units": "${PRIVATE_VALUE}`, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(result.stderr, 'eval-parser-failed: the eval parser stopped with an error status or wrote an unexpected result\n');
    leaksNothing(result.stdout, result.stderr);
  },
  'check-report.stderr': () => {
    const repo = leakRepo();
    const report = JSON.parse(runGate(completeArgs(repo, writeList([PRIVATE_VALUE]))).stdout);
    const context = { gateRevision: report.scanner.gateRevision, configSha256: report.scanner.configSha256, ...expectedScanIdentity(), expectedRoot: repo.commit, wordingListSha256: expectedWordingListSha256() };
    const inputs = [
      [{ ...report, rules: [{ id: PRIVATE_VALUE, status: 'passed' }] }, 'report-rules-differ', 1],
      [{ ...report, rules: [{ id: PRIVATE_VALUE, status: PRIVATE_VALUE }] }, 'report-malformed', 2],
      [{ ...report, [PRIVATE_VALUE]: PRIVATE_VALUE }, 'report-malformed', 2],
      [report, 'report-not-passing', 1],
    ];
    for (const [input, cause, status] of inputs) {
      const result = runCheckReport(['--report', writeJsonFile(input), '--head', repo.commit, '--context', writeJsonFile(context)]);
      assert.equal(result.status, status);
      assert.match(result.stderr, new RegExp(`^${cause}: [^\\n]+\\n$`));
      leaksNothing(result.stdout, result.stderr);
    }
    const unreadable = runCheckReport(['--report', path.join(makeTempDir('check-input'), PRIVATE_VALUE), '--head', repo.commit, '--context', writeJsonFile(context)]);
    assert.match(unreadable.stderr, /^report-unreadable: /);
    leaksNothing(unreadable.stdout, unreadable.stderr);
  },
};

test('at this PR: gate `--scope` and the gate\'s own routes; later owners add their rows. A private value in a path, including one with spaces or a newline, appears in no report field, stdout or stderr record; the finding keeps rule id, location identifier, line and cause; the exact mapping is only in the private evidence file; one table enumerates the diagnostic routes; a static route check rejects direct console.*, process.std*.write or diagnostic writeFile sinks outside the emitter; stderr carries only a cause and its fixed text', async (t) => {
  await t.test('the route table holds exactly the routes this PR registers, each with a runtime scenario', () => {
    assert.deepEqual(Object.keys(output.DIAGNOSTIC_ROUTES).sort(), Object.keys(scenarios).sort());
  });

  for (const [route, scenario] of Object.entries(scenarios)) {
    await t.test(`a runtime-built list value does not reach ${route}`, scenario);
  }

  await t.test('every cause the download, subprocess and installer code can raise has a fixed diagnostic text', () => {
    const emitter = readFileSync(path.join(REPO_ROOT, EMITTER_FILE), 'utf8');
    const causes = REGISTERED_CAUSE_SOURCES.flatMap((file) => [...readFileSync(path.join(REPO_ROOT, file), 'utf8').matchAll(HELPER_CAUSE)].map(([, cause]) => cause));
    const refusals = ['import-check-input', 'repo-not-checkout-top', 'run-root-refused', 'run-manifest-mismatch', 'run-busy', 'attempt-exists'];
    for (const cause of [...output.IMPORT_CHECK_CAUSES, ...refusals]) {
      assert.match(emitter, new RegExp(`(?:'${cause}'|\\b${cause}): '[^']+'`));
    }
    assert.ok(causes.length >= 15, `found only ${causes.length} causes`);
    for (const cause of causes) assert.ok(emitter.includes(`'${cause}':`), `${cause} has no diagnostic text`);
  });

  await t.test('no diagnostic sink exists outside the emitter', () => {
    const sinks = DIAGNOSTIC_DIRS.flatMap(sourceFiles)
      .filter((file) => file !== EMITTER_FILE && !EXACT_BYTE_WRITERS.includes(file) && !PARENT_PIPE_WRITERS.includes(file))
      .filter((file) => OUTPUT_SINK.test(readFileSync(path.join(REPO_ROOT, file), 'utf8')));
    assert.deepEqual(sinks, []);
  });

  await t.test('the package candidate writer emits diagnostics through the shared route', () => {
    const file = path.join('scripts', 'ci', 'package-check-candidate.mjs');
    assert.ok(EXACT_BYTE_WRITERS.includes(file));
    const source = readFileSync(path.join(REPO_ROOT, file), 'utf8');
    assert.doesNotMatch(source, /\bconsole\.|process\.std(?:out|err)\b/);
    assert.match(source, /\bwriteDiagnostic\(/);
  });

  await t.test('the preparation, test-all and provenance writers use exact bytes and the import-check wrapper stays under the diagnostic-sink scan', () => {
    for (const file of [path.join('scripts', 'ci', 'preparation.mjs'), path.join('scripts', 'ci', 'test-all.mjs'), path.join('scripts', 'ci', 'provenance.mjs')]) {
      assert.ok(EXACT_BYTE_WRITERS.includes(file));
      assert.doesNotMatch(readFileSync(path.join(REPO_ROOT, file), 'utf8'), /\bconsole\.|process\.std(?:out|err)\b|\bwriteDiagnostic\b/);
    }
    assert.ok(!EXACT_BYTE_WRITERS.includes(path.join('scripts', 'ci', 'import-check.mjs')));
  });

  await t.test('a huge or malformed argument gives one bounded cause line and no echo', () => {
    const cases = [
      [['--repo', 'm'.repeat(70_000), '--commit', ROOT_COMMIT, '--scope', 'generic', ...cleanScannerArgs()], 'git-refused: git refused the request'],
      [['--repo', 'r', '--commit', ROOT_COMMIT, '--scope', 'm'.repeat(70_000)], 'oversized-choice: a choice value is too long'],
      [['--repo', 'r', '--commit', 'HEAD', '--scope', 'generic', ...cleanScannerArgs()], 'bad-arguments: the arguments are malformed (see docs/PUBLIC-GATE.md)'],
      [['stray'], 'bad-arguments: the arguments are malformed (see docs/PUBLIC-GATE.md)'],
    ];
    for (const [args, line] of cases) {
      const result = runGate(args);
      assert.equal(result.status, 2);
      assert.ok(result.stderr.split('\n').includes(line), result.stderr.slice(0, 200));
      assert.ok(!result.stderr.includes('mmmm') && !result.stderr.includes('HEAD'));
    }
    const missingRepo = runGate(['--repo', path.join(makeTempDir('missing'), AWKWARD_PATH), '--commit', ROOT_COMMIT, '--scope', 'generic', ...cleanScannerArgs()]);
    assert.match(missingRepo.stderr, /^git-refused: git refused the request$/m);
    leaksNothing(missingRepo.stderr);
  });
});

test('the private evidence is the only output holding the exact path, is owner-only and is never overwritten', () => {
  const repo = leakRepo();
  const evidence = path.join(makeTempDir('evidence'), 'mapping.json');
  const list = writeList([PRIVATE_VALUE]);
  const previousMask = process.umask(0o022);
  try {
    const result = runGate(completeArgs(repo, list, ['--private-evidence', evidence]));
    assert.equal(result.status, 1);
    leaksNothing(result.stdout, result.stderr);
  } finally {
    process.umask(previousMask);
  }
  assert.equal(statSync(evidence).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(evidence, 'utf8')), { [`${repo.commit}:1`]: AWKWARD_PATH });
  const again = runGate(completeArgs(repo, list, ['--private-evidence', evidence]));
  assert.equal(again.status, 2);
  assert.match(again.stderr, /^evidence-exists: /m);
  assert.equal(JSON.parse(readFileSync(evidence, 'utf8'))[`${repo.commit}:1`], AWKWARD_PATH);
  assert.equal(runGate(['--repo', repo.dir, '--commit', repo.commit, '--scope', 'generic', ...cleanScannerArgs(), '--private-evidence', evidence]).status, 2);
});

test('an existing evidence file is refused before any report is written, to a file or to stdout', () => {
  const repo = leakRepo();
  const list = writeList([PRIVATE_VALUE]);
  const dir = makeTempDir('existing-evidence');
  const evidence = path.join(dir, 'mapping.json');
  writeFileSync(evidence, 'kept\n');
  const report = path.join(dir, 'report.json');
  const toFile = runGate(completeArgs(repo, list, ['--out', report, '--private-evidence', evidence]));
  assert.equal(toFile.status, 2);
  assert.match(toFile.stderr, /^evidence-exists: /m);
  assert.ok(!existsSync(report), 'a refused run left a report file');
  const toStdout = runGate(completeArgs(repo, list, ['--private-evidence', evidence]));
  assert.equal(toStdout.status, 2);
  assert.match(toStdout.stderr, /^evidence-exists: /m);
  assert.equal(toStdout.stdout, '');
  assert.equal(readFileSync(evidence, 'utf8'), 'kept\n');
});

test('the evidence is written only after the report: a refused report destination leaves no evidence, and a failed evidence write exits 2', () => {
  const repo = leakRepo();
  const list = writeList([PRIVATE_VALUE]);
  const dir = makeTempDir('destinations');
  const existing = path.join(dir, 'existing.json');
  writeFileSync(existing, 'kept\n');
  for (const [out, cause] of [[existing, 'output-exists'], [path.join(dir, 'missing', 'report.json'), 'output-unwritable']]) {
    const evidence = path.join(dir, `${cause}-evidence.json`);
    const result = runGate(completeArgs(repo, list, ['--out', out, '--private-evidence', evidence]));
    assert.equal(result.status, 2);
    assert.match(result.stderr, new RegExp(`^${cause}: `, 'm'));
    assert.ok(!existsSync(evidence), `${cause} left evidence`);
  }
  assert.equal(readFileSync(existing, 'utf8'), 'kept\n');
  const failed = runGate(completeArgs(repo, list, ['--private-evidence', path.join(dir, 'missing', 'evidence.json')]));
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /^evidence-unwritable: /m);
});

test('the report file and the private evidence file must be different files, however the path is spelled, and nothing is written', () => {
  const repo = leakRepo();
  const list = writeList([PRIVATE_VALUE]);
  const dir = makeTempDir('destinations');
  const linkedDir = path.join(makeTempDir('destination-link'), 'link');
  symlinkSync(dir, linkedDir);
  const spellings = [
    [path.join(dir, 'same.json'), path.join(dir, 'same.json')],
    [path.join(dir, 'dot.json'), path.join(dir, '.', 'sub', '..', 'dot.json')],
    [path.join(dir, 'link.json'), path.join(linkedDir, 'link.json')],
  ];
  for (const [out, evidence] of spellings) {
    const result = runGate(completeArgs(repo, list, ['--out', out, '--private-evidence', evidence]));
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /^bad-arguments: /m);
    assert.equal(result.stdout, '');
    leaksNothing(result.stdout, result.stderr);
    assert.deepEqual(readdirSync(dir), []);
  }
});

function startRun(list) {
  const options = context(list);
  assert.equal(output.privateListDigest(options.privateList), options.mapping.privateListDigest);
  output.writeImportCheckMapping(options);
  return options;
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const finalRoute = (plugin) => plugin === 'stdio' ? 'import-check.stdio-report-file' : 'import-check.http-report-file';

function writePair(options, plugin, otherProcess) {
  const evidence = validEvidence(plugin, 1);
  const finding = evidence.report.violations[0];
  const upper = PRIVATE_VALUE.toUpperCase();
  evidence.report.entries[0].name = PRIVATE_VALUE;
  finding.file = `🌐${PRIVATE_VALUE}/index`;
  finding.chain = [upper, `${PRIVATE_VALUE}-end`];
  finding.detail = `first\nsecond\n${PRIVATE_VALUE}!`;
  evidence.candidatePreparation.metadataChanges[0].path = `dir/${PRIVATE_VALUE}`;
  if (evidence.generated) evidence.generated.entries[0][0] = PRIVATE_VALUE;
  const writes = [
    { ...options, file: path.join(options.runRoot, plugin), value: evidence },
    { ...options, file: path.join(options.runRoot, plugin + '.json'), route: finalRoute(plugin), value: finalReport(evidence) },
  ];
  if (otherProcess) {
    const script = `import { writeImportCheckFile } from './scripts/public-gate/redact.mjs';
      for (const options of JSON.parse(process.argv[1])) writeImportCheckFile(options);`;
    execFileSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify(writes)], { cwd: REPO_ROOT });
  } else {
    for (const write of writes) assert.equal(output.writeImportCheckFile(write), readFileSync(write.file, 'utf8'));
  }
  for (const { file } of writes) leaksNothing(readFileSync(file, 'utf8'));
  const projected = readJson(writes[0].file);
  assert.deepEqual(readJson(writes[1].file).evidence, projected);
  return projected;
}

test('a private value in import-check evidence and both final reports becomes an opaque id and never reaches the stdout record: a repeat keeps one id across files and processes, a case variant gets its own, overlapping matches become one id, and only the owner-only private map holds the exact values', () => {
  const options = startRun([PRIVATE_VALUE, 'meridian-end']);
  const first = writePair(options, 'http-mcp', false);
  const second = writePair(options, 'stdio', true);
  const id = first.report.entries[0].name;
  assert.match(id, /^[0-9a-f]{64}$/);
  assert.deepEqual(first.report, second.report);
  assert.equal(second.generated.entries[0][0], id);
  assert.equal(first.candidatePreparation.metadataChanges[0].path, 'dir/' + id);
  const { file, detail, chain: [upper, overlap] } = first.report.violations[0];
  assert.equal(file, `🌐${id}/index`);
  assert.equal(detail, `first\nsecond\n${id}!`);
  assert.equal(new Set([id, upper, overlap]).size, 3);
  assert.notEqual(readJson(startRun().mapFile).key, readJson(options.mapFile).key);
  const { key, matches } = readJson(options.mapFile);
  for (const [opaque, exact] of Object.entries(matches)) {
    assert.equal(opaque, createHmac('sha256', Buffer.from(key, 'hex')).update(exact).digest('hex'));
  }
  assert.deepEqual(matches, {
    [id]: PRIVATE_VALUE, [upper]: PRIVATE_VALUE.toUpperCase(), [overlap]: PRIVATE_VALUE + '-end',
  });
  assert.equal(statSync(options.mapFile).mode & 0o777, 0o600);
  const value = { command: 'finalize', outcome: 'fail' };
  assert.deepEqual(JSON.parse(output.projectImportCheck({ ...options, route: 'import-check.stdout', value })), value);
});

function noOutput(options, cause = 'projection-failed') {
  const descriptors = () => readdirSync('/proc/self/fd').length;
  const before = descriptors();
  assert.throws(() => output.writeImportCheckFile(options), { name: 'GateInputError', cause });
  assert.equal(descriptors(), before);
  assert.ok(!existsSync(options.file));
  assert.ok(!existsSync(options.lock));
}

function failRename(t, action) {
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('move failed'); });
  syncBuiltinESMExports();
  try { action(); } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
}

test('an import-check public write is projection-failed and leaves no file when the context is missing or stale, the private map is locked, readable by others, malformed, keyless, conflicting or cannot be saved, the projection passes its deadline, a private value is left or sits in a fixed field of a file or of the stdout record, or the text is over its cap; every case releases the lock and closes the map', (t) => {
  const options = { ...startRun(), value: validEvidence() };
  const { mapFile, mapping, lock } = options;
  const before = readFileSync(mapFile);
  assert.throws(() => output.writeImportCheckMapping(options), { cause: 'output-exists' });
  assert.deepEqual(readFileSync(mapFile), before);
  for (const patch of [
    { privateList: undefined }, { privateList: ['changed'] }, { mapping: undefined },
    { mapping: { ...mapping, privateListDigest: 'a'.repeat(64) } }, { mapping: { ...mapping, runIdentity: 'a'.repeat(32) } },
  ]) noOutput({ ...options, ...patch });
  writeFileSync(lock, 'held');
  assert.throws(() => output.writeImportCheckFile(options), { cause: 'projection-failed' });
  assert.equal(readFileSync(lock, 'utf8'), 'held');
  assert.deepEqual(readFileSync(mapFile), before);
  fs.unlinkSync(lock);
  chmodSync(mapFile, 0o644);
  noOutput(options);
  chmodSync(mapFile, 0o600);
  for (const patch of [
    { key: undefined }, { key: 'short' }, { matches: { ['a'.repeat(64)]: PRIVATE_VALUE } },
    { matches: [] }, { runIdentity: 'b'.repeat(32) }, { privateListDigest: 'f'.repeat(64) },
  ]) {
    writeFileSync(mapFile, JSON.stringify({ ...JSON.parse(before), ...patch }));
    noOutput(options);
  }
  writeFileSync(mapFile, '{');
  noOutput(options);
  fs.truncateSync(mapFile, output.IMPORT_CHECK_LIMITS.mapBytes + 1);
  noOutput(options);
  fs.unlinkSync(mapFile);
  noOutput(options);
  const target = mapFile + '.other';
  writeFileSync(target, before, { mode: 0o600 });
  symlinkSync(target, mapFile);
  noOutput(options);
  fs.unlinkSync(mapFile);
  fs.renameSync(target, mapFile);
  failRename(t, () => {
    const value = validEvidence();
    value.report.modules.push(PRIVATE_VALUE);
    noOutput({ ...options, value });
  });
  const now = t.mock.method(performance, 'now', () => output.IMPORT_CHECK_LIMITS.projectionMs + 1);
  now.mock.mockImplementationOnce(() => 0);
  try { noOutput(options); } finally { now.mock.restore(); }
  for (const word of ['checker-suite-failed', 'entries', '12345678']) {
    const value = validEvidence('stdio', 1);
    value.generated.entries[0][2] = 12345678;
    noOutput({ ...startRun([word]), value });
  }
  const stdout = { ...startRun(['pass']), route: 'import-check.stdout', value: { command: 'check', outcome: 'pass' } };
  assert.throws(() => output.projectImportCheck(stdout), { cause: 'projection-failed' });
  assert.ok(!existsSync(stdout.lock));
  assert.deepEqual(output.IMPORT_CHECK_LIMITS, {
    stateBytes: 4 * 2 ** 20, manifestBytes: 4 * 2 ** 20, evidenceBytes: 16 * 2 ** 20,
    reportBytes: 32 * 2 ** 20, mapBytes: 16 * 2 ** 20, projectionMs: 30000,
  });
  const large = validEvidence();
  large.report.modules = Array(4100).fill('x'.repeat(4032) + PRIVATE_VALUE);
  noOutput({ ...options, value: large });
  large.report.modules.push(...large.report.modules);
  noOutput({ ...options, route: finalRoute('stdio'), value: finalReport(large) });
});

test('a partial private map or a lock left after a stop requires a fresh run', () => {
  const options = { ...startRun(), value: validEvidence() };
  writeFileSync(options.mapFile, '{');
  noOutput(options);
  assert.throws(() => output.writeImportCheckMapping(options), { cause: 'output-exists' });
  const abandoned = startRun();
  writeFileSync(abandoned.lock, 'abandoned');
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(() => output.writeImportCheckFile({ ...abandoned, value: options.value }), { cause: 'projection-failed' });
    assert.ok(!existsSync(abandoned.file));
    assert.equal(readFileSync(abandoned.lock, 'utf8'), 'abandoned');
  }
  output.writeImportCheckFile({ ...startRun(), value: options.value });
});

test('a failed map replacement keeps the old map and publishes nothing', (t) => {
  const options = startRun();
  const before = readFileSync(options.mapFile);
  const value = validEvidence();
  value.report.modules = [PRIVATE_VALUE];
  failRename(t, () => noOutput({ ...options, value }));
  assert.deepEqual(readFileSync(options.mapFile), before);
  assert.deepEqual(readdirSync(options.runRoot), [path.basename(options.mapFile)]);
});

test('a refused public destination preserves its bytes and the saved private id', () => {
  const options = startRun();
  const value = validEvidence();
  value.report.modules = [PRIVATE_VALUE];
  writeFileSync(options.file, 'earlier');
  assert.throws(() => output.writeImportCheckFile({ ...options, value }), { cause: 'output-exists' });
  assert.equal(readFileSync(options.file, 'utf8'), 'earlier');
  assert.ok(!existsSync(options.lock));
  const [id] = Object.keys(readJson(options.mapFile).matches);
  const text = output.writeImportCheckFile({ ...options, value, file: options.file + '.new' });
  assert.deepEqual(JSON.parse(text).report.modules, [id]);
});

test('each import-check route takes only its own schema, and an evidence file or final report whose checker report was not accepted by the validator is refused and leaves no file', () => {
  const options = startRun();
  const evidence = validEvidence();
  const http = validEvidence('http-mcp', 1);
  const unknown = validEvidence('stdio', 2);
  const report = finalReport(evidence);
  const route = finalRoute('stdio');
  for (const original of [evidence, http, unknown]) {
    const value = finalReport(original);
    const input = { ...options, value, route: finalRoute(original.plugin) };
    assert.deepEqual(JSON.parse(output.projectImportCheck(input)), value);
    const bad = { ...original, report: { ...original.report, schemaVersion: 0 } };
    noOutput({ ...options, value: bad }, 'invalid-schema');
    noOutput({ ...input, value: finalReport(bad) }, 'invalid-schema');
  }
  const published = { ...http, mode: 'published', candidatePreparation: null };
  assert.deepEqual(JSON.parse(output.projectImportCheck({ ...options, value: published })), published);
  const finalPatches = [
    { status: 'unverifiable', cause: 'checker-suite-failed', evidence: null },
    { status: 'fail', cause: 'not-run', evidence: null }, { status: 'unverifiable', cause: null, evidence: null },
    { status: 'unverifiable', cause: 'unknown', evidence: null }, { status: 'fail', cause: 'checker-suite-failed', evidence: null },
    { cause: 'checker-suite-failed' }, { extra: true }, { evidence: null }, { evidence: validEvidence('stdio', 1) },
    { evidence: validEvidence('http-mcp') }, { runIdentity: 'a'.repeat(32) }, { plugin: 'http-mcp' },
    { schemaVersion: 2 }, { status: 'fail', cause: 'checker-suite-failed' },
  ];
  for (const patch of finalPatches) noOutput({ ...options, route, value: { ...report, ...patch } });
  assert.deepEqual(output.IMPORT_CHECK_CAUSES, [
    'preparation-failed', 'preparation-mismatch', 'installation-mismatch', 'checker-absent', 'config-invalid',
    'checker-suite-failed', 'checker-unverifiable', 'check-incomplete', 'not-run', 'subprocess-timeout',
    'subprocess-output-limit', 'subprocess-spawn-failed', 'interrupted', 'invalid-json', 'invalid-schema',
    'child-exit', 'child-signal', 'projection-failed', 'output-exists', 'output-unwritable',
  ]);
  for (const cause of output.IMPORT_CHECK_CAUSES.filter((item) => item !== 'checker-suite-failed')) {
    const value = { ...report, status: 'unverifiable', cause, evidence: null };
    assert.deepEqual(JSON.parse(output.projectImportCheck({ ...options, route, value })), value);
  }
  for (const patch of [
    { schemaVersion: 2 }, { plugin: 'stdio-mcp' }, { mode: 'published' }, { mode: 'other' }, { root: 'http-mcp' },
    { runIdentity: 'A'.repeat(32) }, { runIdentity: 'b'.repeat(32) }, { preparationIdentity: null },
    { installations: [] }, { candidatePreparation: null }, { generated: null }, { cause: 'checker-suite-failed' },
    { checkerSha256: '1'.repeat(63) }, { configSha256: 'A'.repeat(64) }, { extra: true },
  ]) noOutput({ ...options, value: { ...evidence, ...patch } });
  noOutput({ ...options, value: { ...http, generated: evidence.generated } });
  noOutput({ ...options, value: { ...evidence, report: { ...evidence.report, entries: [] } } });
  for (const [select, patches] of [
    [(v) => v.target, [{ commit: 'bad' }, { tree: 1 }]],
    [(v) => v.process, [{ status: 1 }, { signal: 'SIGTERM' }]],
    [(v) => v.candidatePreparation, [{ metadataChanges: null }]],
    [(v) => v.candidatePreparation.target, [{ tree: 'bad' }, { commit: 'a'.repeat(39) }]],
    [(v) => v.candidatePreparation.metadataChanges[0], [{ path: 0 }, { path: '../file' }, { beforeSha256: 'bad' }, { afterSha256: 'bad' }]],
    [(v) => v.installations[0], [{ root: 'unknown' }, { entriesDigest: 'A'.repeat(64) }, { entriesCount: 0 }, { entriesCount: -1 }, { entriesCount: 0.1 }, { entriesCount: 2 ** 53 }]],
    [(v) => v.generated, [{ root: 'dist' }, { entries: [] }, { entries: [evidence.generated.entries[1]] }]],
    [(v) => v.generated.producer, [{ command: 'build' }, { cwd: '.' }, { node: 1 }]],
  ]) {
    for (const patch of [...patches, { extra: true }]) {
      const value = validEvidence();
      Object.assign(select(value), patch);
      noOutput({ ...options, value });
    }
  }
  const entry = evidence.generated.entries[0];
  for (const row of [
    [...entry, true], entry.slice(1), [1, ...entry.slice(1)], ['../bad', ...entry.slice(1)], ['file', 'd', 1, entry[3]],
    ['file', 'f', -1, entry[3]], ['file', 'f', 2 ** 53, entry[3]], ['file', 'f', 0, 'bad'],
  ]) {
    const value = validEvidence();
    value.generated.entries.push(row);
    noOutput({ ...options, value });
  }
  for (const other of ['gate.report-file', 'import-check.stdout', 'import-check.stderr', 'import-check.mapping-file', 'unknown', 1]) {
    noOutput({ ...options, value: evidence, route: other });
  }
  for (const value of [
    { command: 'prepare', outcome: 'unknown' }, { command: 'go', outcome: 'pass' },
    { command: 'check', plugin: 'stdio-mcp', outcome: 'pass' }, { command: 'check', outcome: 'fail', extra: 1 },
  ]) assert.throws(() => output.projectImportCheck({ ...options, route: 'import-check.stdout', value }), { cause: 'projection-failed' });
});

const stateRoute = 'import-check.state-file';
const manifestRoute = 'import-check.manifest-file';
function writeState(file, value, replace = false) {
  return output.writeImportCheckFile({ file, value, replace, route: stateRoute });
}

function refusedMove(file, value, cause = 'output-exists') {
  const before = readFileSync(file);
  assert.throws(() => writeState(file, value, true), { cause });
  assert.deepEqual(readFileSync(file), before);
}

test('an import-check state file is created once, owner-only, and moves once from its open state to a final one of the same run and plugin, and a crossed, repeated or incomplete move is refused', () => {
  for (const [kind, states] of [
    ['manifest', ['manifest']], ['preparation', ['preparing', 'prepared', 'preparation-failed']], ['check', ['in-progress', 'checked']],
  ]) {
    for (const state of states) {
      const value = validState(state);
      const { file } = context();
      const route = kind === 'manifest' ? manifestRoute : stateRoute;
      const write = (record) => output.writeImportCheckFile({ route, value: record, file });
      assert.equal(output.requireImportCheckRecord(kind, value), value);
      for (const key of [...Object.keys(value), 'extra']) {
        const changed = { ...value };
        if (key === 'extra') changed[key] = 1;
        else delete changed[key];
        assert.throws(() => write(changed), { cause: 'invalid-schema' });
        assert.ok(!existsSync(file));
      }
      assert.equal(write(value), readFileSync(file, 'utf8'));
      assert.deepEqual(readJson(file), value);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.throws(() => write(value), { cause: 'output-exists' });
    }
  }
  for (const [from, to, crossed] of [
    ['preparing', 'prepared', 'checked'], ['preparing', 'preparation-failed', 'checked'], ['in-progress', 'checked', 'prepared'],
  ]) {
    const { file } = context();
    const next = validState(to);
    assert.throws(() => writeState(file, next, true), { cause: 'output-exists' });
    writeState(file, validState(from));
    refusedMove(file, validState(crossed));
    refusedMove(file, validState(from));
    for (const patch of [{ runIdentity: 'f'.repeat(32) }, { plugin: 'http-mcp' }, { mode: 'published' }, { targetCommit: 'e'.repeat(40) }]) {
      const other = { ...next, ...patch };
      if (other.record) other.record = { ...next.record, plugin: other.plugin, mode: other.mode, target: { ...next.record.target, commit: other.targetCommit } };
      refusedMove(file, other);
    }
    writeState(file, next, true);
    assert.deepEqual(readJson(file), next);
    refusedMove(file, next);
  }
  for (const patch of [
    { status: 'fail', cause: 'checker-suite-failed' }, { status: 'unverifiable', cause: 'checker-unverifiable' },
    { status: 'unverifiable', cause: 'preparation-failed', runCause: 'subprocess-timeout', preparationIdentity: null, evidenceSha256: null },
  ]) {
    const checked = { ...validState('checked'), ...patch };
    assert.equal(output.requireImportCheckRecord('check', checked), checked);
  }
  const { file, runRoot } = context();
  const open = validState('preparing');
  writeState(file, open);
  const failed = validState('preparation-failed');
  refusedMove(file, { ...failed, cause: 'installation-mismatch' }, 'invalid-schema');
  for (const patch of [{ plugin: 'http-mcp' }, { complete: false }, { target: {} }, { mode: 'published' }, { schemaVersion: 0 }]) {
    const value = validState('prepared');
    Object.assign(value.record, patch);
    refusedMove(file, value, 'invalid-schema');
  }
  for (const patch of [
    { cause: 'checker-suite-failed' }, { preparationIdentity: null }, { evidenceSha256: null }, { runCause: 'install-nonzero' },
    { status: 'unverifiable', cause: 'check-incomplete', evidenceSha256: null }, { status: 'unverifiable', cause: 'checker-suite-failed' },
    { status: 'unverifiable', cause: 'checker-unverifiable', evidenceSha256: null }, { status: 'fail', cause: 'not-run' },
    { status: 'unverifiable', cause: 'not-run' }, { preparationIdentity: 'bad' }, { evidenceSha256: 'bad' },
  ]) refusedMove(file, { ...validState('checked'), ...patch }, 'invalid-schema');
  for (const patch of [
    { plugin: 'unknown' }, { runIdentity: 'bad' }, { mode: 'other' }, { targetCommit: 'a'.repeat(64) }, { schemaVersion: 0 },
  ]) refusedMove(file, { ...open, ...patch }, 'invalid-schema');
  for (const [route, value] of [[manifestRoute, validState('manifest')], ['import-check.config-file', '{}'], ['import-check.evidence-file', validEvidence()]]) {
    assert.throws(() => output.writeImportCheckFile({ route, file, value, replace: true }), { cause: 'invalid-schema' });
  }
  assert.throws(() => output.writeImportCheckFile({ route: manifestRoute, file, value: open }), { cause: 'invalid-schema' });
  assert.throws(() => output.writeImportCheckFile({ route: 'import-check.config-file', file, value: {} }), { cause: 'invalid-schema' });
  const oversized = validState('prepared');
  oversized.record.source.path = 'x'.repeat(output.IMPORT_CHECK_LIMITS.stateBytes);
  refusedMove(file, oversized, 'output-unwritable');

  // Model the caller's exclusive run lock. Both callers observed the same open state.
  const lock = path.join(runRoot, 'run.lock');
  const move = (value, during) => {
    try { writeFileSync(lock, '', { flag: 'wx' }); } catch (error) {
      assert.equal(error.code, 'EEXIST');
      return 'run-busy';
    }
    try {
      during?.();
      return writeState(file, value, true);
    } finally { fs.unlinkSync(lock); }
  };
  move(failed, () => {
    assert.deepEqual(readJson(file), open);
    assert.equal(move(validState('prepared')), 'run-busy');
  });
  assert.deepEqual(readJson(file), failed);
});

test('a partial state or failed replacement cannot advance a check', (t) => {
  const { file, runRoot } = context();
  const next = validState('checked');
  writeState(file, validState('in-progress'));
  failRename(t, () => refusedMove(file, next, 'output-unwritable'));
  assert.deepEqual(readdirSync(runRoot), [path.basename(file)]);
  for (const broken of ['{', '{}', JSON.stringify({ ...validState('in-progress'), extra: true })]) {
    writeFileSync(file, broken);
    refusedMove(file, next);
  }
});

test('the gate revision changes when the checker-report validator changes', () => {
  const copy = makeTempDir('gate-revision');
  for (const name of ['scripts', 'public-gate.config.json']) cpSync(path.join(REPO_ROOT, name), path.join(copy, name), { recursive: true });
  const revision = () => execFileSync(process.execPath, [
    '--input-type=module', '-e', "import { gateRevision } from './scripts/public-gate/gate.mjs'; process.stdout.write(gateRevision());",
  ], { cwd: copy, encoding: 'utf8' });
  const before = revision();
  fs.appendFileSync(path.join(copy, 'scripts', 'ci', 'checker-report.mjs'), ' ');
  assert.notEqual(revision(), before);
});
