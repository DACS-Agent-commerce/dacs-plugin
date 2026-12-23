import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkSdkInput } from '../../scripts/ci/sdk-input.mjs';
import { REPO_ROOT } from '../lib/gate-fixtures.mjs';
import { WORKFLOW_DIRECTORY, commandOf, directoryOf, inventoryRoots, makeJobCheckout, readWorkflow, runSteps, stepsOf, workflows } from '../lib/workflow-fixtures.mjs';

const GATE_WORKFLOW = 'public-gate.yml';
const HTTP_WORKFLOW = 'http-mcp-tests.yml';
const SHARED_INPUT_PATHS = ['scripts/ci/**', 'package.json', 'package-lock.json'];
const HTTP_VALIDATION = 'node ../scripts/ci/sdk-input.mjs --prepare http-mcp --candidate-dir "$RUNNER_TEMP/http-mcp-sdk-candidate"';
const GATE_VALIDATION = 'node scripts/ci/sdk-input.mjs --prepare root';
const NPM_COMMAND = /\bnpm\s+(?:ci|install|i|rebuild|run|test|exec)\b[^\n]*/g;
const SKIPPED_FOLDERS = new Set(['node_modules', '.git']);
const GATE_JOB = 'public-gate';
const REPORT_ARTIFACT = 'public-gate-report';
const HEAD_COMMIT_EXPRESSION = '${{ github.event.pull_request.head.sha || github.sha }}';
const REPORT_FILE_EXPRESSION = '${{ runner.temp }}/gate-report/report.json';
const PINNED_ACTION = /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}\s+# v\d+\.\d+\.\d+$/;

const literal = (text) => text.replaceAll(/[$.{|}]/g, '\\$&');
const ARCHIVE_SCRIPT = 'scripts/ci/sdk-archives.mjs';
const archiveScript = () => readFileSync(path.join(REPO_ROOT, ARCHIVE_SCRIPT), 'utf8');
/** The commands that pack the archives of a job, and that put the ones its locks name in the job's own npm cache. `up` leads from the job's folder to the repository root. */
const packInto = (folder, up) => `node ${up}${ARCHIVE_SCRIPT} "$RUNNER_TEMP/${folder}-sdk-candidate" "$RUNNER_TEMP/${folder}-sdk-work"`;
const seedInto = (cache, { prepare = 'stdio', up = '../', folder = 'stdio' } = {}) => `node ${up}scripts/ci/seed-sdk-cache.mjs ${prepare} "$RUNNER_TEMP/${folder}-sdk-candidate" "$RUNNER_TEMP/${cache}"`;
const HTTP_PACK = packInto('http-mcp', '../');
const HTTP_SEED = seedInto('http-mcp-npm-cache', { prepare: 'http-mcp', folder: 'http-mcp' });
const HTTP_INSTALL = 'npm ci --ignore-scripts --omit=optional --no-audit --no-fund --prefer-offline --cache "$RUNNER_TEMP/http-mcp-npm-cache"';

const stepIndex = (steps, marker) => {
  const found = steps.map((step, index) => (step.includes(marker) ? index : -1)).filter((index) => index >= 0);
  assert.equal(found.length, 1, `exactly one step holds ${marker}`);
  return found[0];
};

test('every action is pinned by SHA, contents are read-only, checkouts keep no credentials, no job reads a secret and none uses pull_request_target', () => {
  const all = workflows();
  assert.ok(all.some(({ file }) => file === GATE_WORKFLOW));
  for (const { file, text } of all) {
    const uses = [...text.matchAll(/^\s*(?:- )?uses: (.+)$/gm)].map((match) => match[1]);
    assert.ok(uses.length > 0, `${file} uses an action`);
    for (const reference of uses) assert.match(reference, PINNED_ACTION, `${file}: ${reference}`);
    assert.match(text, /^permissions:\n {2}contents: read\n/m, file);
    assert.doesNotMatch(text, /:\s*write\b/, `${file} grants write access`);
    for (const step of stepsOf(text).filter((candidate) => candidate.includes('actions/checkout@'))) {
      assert.match(step, /^ {10}persist-credentials: false$/m, `${file}: a checkout keeps credentials`);
    }
    assert.doesNotMatch(text, /\bsecrets\b/, `${file} reads a secret`);
    assert.doesNotMatch(text, /pull_request_target/, file);
  }
});

test('every setup-node step installs an exact Node release, so a new release cannot change a run', () => {
  for (const { file, text } of workflows()) {
    const setupNodes = stepsOf(text).filter((step) => step.includes('actions/setup-node@'));
    const matrixLine = text.match(/^ {8}node-version: \[(.+)\]$/m);
    const matrixExact = matrixLine !== null && matrixLine[1].split(', ').every((entry) => /^'\d+\.\d+\.\d+'$/.test(entry));
    for (const step of setupNodes) {
      if (step.includes('node-version: ${{ matrix.node-version }}')) {
        assert.ok(matrixExact, `${file}: the node-version matrix is not exact releases`);
      } else {
        assert.match(step, /^ {10}node-version: "\d+\.\d+\.\d+"$/m, `${file}: node-version is not an exact release`);
      }
    }
  }
});

test('the gate job is named public-gate, runs on every pull request and push with no path filter and full history, installs root dependencies and gitleaks through the bounded installer, runs generic scope and npm test, and uploads the report under a fixed name even on failure', () => {
  const text = readWorkflow(GATE_WORKFLOW);
  assert.match(text, /^name: public-gate\n/);
  assert.match(text, /^on:\n {2}pull_request:\n {2}push:\n\n/m);
  assert.doesNotMatch(text, /^\s+(?:paths|paths-ignore|branches|branches-ignore|tags):/m);
  assert.deepEqual([...text.matchAll(/^ {2}(\S[^:]*):$/gm)].map((match) => match[1]).filter((key) => key !== 'pull_request' && key !== 'push'), [GATE_JOB]);
  assert.match(text, new RegExp(`^ {4}name: ${GATE_JOB}$`, 'm'));

  const steps = stepsOf(text);
  const order = [
    'actions/checkout@', 'actions/setup-node@', 'run: npm ci', 'node scripts/ci/install-gitleaks.mjs', 'npm run gate:generic', 'run: npm test', 'actions/upload-artifact@',
  ].map((marker) => stepIndex(steps, marker));
  assert.deepEqual(order, [...order].sort((first, second) => first - second), 'the steps run in the card\'s order');
  assert.equal(order.at(-1), steps.length - 1, 'the upload is the last step');

  const [checkout, setupNode, install, installer, gate, rootTests, upload] = order.map((index) => steps[index]);
  assert.match(checkout, /^ {10}fetch-depth: 0$/m);
  assert.match(checkout, new RegExp(`^ {10}ref: ${literal(HEAD_COMMIT_EXPRESSION)}$`, 'm'));
  assert.match(setupNode, /^ {10}node-version: "22\.23\.3"$/m);
  assert.doesNotMatch(install, /--ignore-scripts|\bnpm install\b/);
  assert.match(installer, /--dir "\$\{\{ runner\.temp \}\}\/gitleaks"/);
  assert.match(gate, /sha256sum "\$\{\{ runner\.temp \}\}\/gitleaks\/gitleaks"/);
  assert.match(gate, /--commit "\$HEAD_COMMIT"/);
  assert.match(gate, new RegExp(`^ {10}HEAD_COMMIT: ${literal(HEAD_COMMIT_EXPRESSION)}$`, 'm'));
  assert.match(gate, /--gitleaks "\$\{\{ runner\.temp \}\}\/gitleaks\/gitleaks" --gitleaks-sha256 "\$GITLEAKS_SHA256"/);
  assert.ok(gate.includes(`--out "${REPORT_FILE_EXPRESSION}"`));
  assert.match(gate, /mkdir -p "\$\{\{ runner\.temp \}\}\/gate-report"/);
  assert.match(rootTests, /^ {8}run: npm test$/m);
  assert.match(rootTests, /^ {8}env:\n {10}GITLEAKS_BIN: \$\{\{ runner\.temp \}\}\/gitleaks\/gitleaks$/m, 'the root tests find the gitleaks the installer placed');

  assert.match(upload, /^ {8}if: always\(\)$/m);
  assert.match(upload, /^ {10}overwrite: true$/m, 'a re-run of the job replaces the report it uploaded before');
  assert.match(upload, new RegExp(`^ {10}name: ${REPORT_ARTIFACT}$`, 'm'));
  assert.match(upload, new RegExp(`^ {10}path: ${literal(REPORT_FILE_EXPRESSION)}$`, 'm'));
  for (const step of steps.filter((candidate) => candidate !== upload)) {
    assert.doesNotMatch(step, /^\s+(?:if|continue-on-error|shell):/m, 'a failed step must skip the rest');
    assert.doesNotMatch(step.replaceAll(/\$\{\{.*?\}\}/g, ''), /\|\||set \+e|;\s*true\b|\bexit 0\b/, 'a run line must not swallow a failure');
  }
  assert.doesNotMatch(upload, /continue-on-error/);
});

const indicesOf = (steps, matches) => steps.flatMap((step, index) => (matches(commandOf(step) ?? '') ? [index] : []));
const pathFilter = (text, event) => [...(new RegExp(`^ {2}${event}:\\n((?: {4}.*\\n)+)`, 'm').exec(text)?.[1] ?? '').matchAll(/^ {6}- '(.+)'$/gm)].map((match) => match[1]);

test('the http-mcp job runs sdk-input before both installs, http-mcp and wallet-build, and the public-gate job runs it before the root install; while the input is unavailable the http-mcp job reports unverifiable, not a test failure; both http-mcp push and pull-request filters contain scripts/ci/**, package.json and package-lock.json', async (t) => {
  const http = readWorkflow(HTTP_WORKFLOW);
  const httpSteps = stepsOf(http);
  const validations = indicesOf(httpSteps, (command) => command === HTTP_VALIDATION || command === 'node ../scripts/ci/sdk-input.mjs --prepare http-mcp');
  const installs = indicesOf(httpSteps, (command) => command.startsWith('npm ci '));

  await t.test('http-mcp validates before the http-mcp install and again before the wallet-build install', () => {
    assert.equal(validations.length, 2);
    assert.equal(installs.length, 2);
    assert.deepEqual(installs.map((index) => directoryOf(http, httpSteps[index])), ['http-mcp', 'http-mcp/wallet-build']);
    assert.deepEqual(validations.map((index) => directoryOf(http, httpSteps[index])), ['http-mcp', 'http-mcp']);
    assert.ok(validations[0] < installs[0] && installs[0] < validations[1] && validations[1] < installs[1], 'each install follows its own validation');
  });

  await t.test('public-gate validates the root input after setting up Node and before the root install', () => {
    const gate = stepsOf(readWorkflow(GATE_WORKFLOW));
    const [validation, ...extra] = indicesOf(gate, (command) => command === GATE_VALIDATION);
    assert.equal(extra.length, 0);
    assert.ok(stepIndex(gate, 'actions/setup-node@') < validation && validation < stepIndex(gate, 'run: npm ci'));
  });

  await t.test('an unavailable input stops the http-mcp job at the validation step with its own exit status and cause, before any install or test', () => {
    const [firstValidation] = validations;
    const guarded = httpSteps.slice(firstValidation, validations[1] + 1);
    for (const step of guarded) assert.doesNotMatch(step, /^\s*(?:if|continue-on-error):|\|\||set \+e/m, 'the validation is neither skipped nor tolerated');
    assert.ok(indicesOf(httpSteps, (command) => command.includes('npm run test:ci')).every((index) => index > validations[1]));
    const checkout = makeJobCheckout(({ editJson }) => editJson('http-mcp', 'package.json', (manifest) => { manifest.dependencies = { ...manifest.dependencies, '@kynesyslabs/demosdk': '^4.0.16' }; }));
    const { runs, npmCalls } = runSteps(checkout, http, httpSteps.slice(firstValidation));
    assert.equal(runs.length, 1, 'nothing runs after the validation');
    assert.equal(runs[0].status, 2, 'unverifiable is exit 2, apart from refused (1) and a failed test');
    assert.match(runs[0].stderr, /^sdk-input-unavailable: /);
    assert.equal(npmCalls, '');
  });

  await t.test('both the pull-request and push filters hold the plugin folder, the workflow and the shared validation inputs', () => {
    for (const event of ['pull_request', 'push']) {
      const filter = pathFilter(http, event);
      assert.deepEqual([...filter].sort(), ['.github/workflows/http-mcp-tests.yml', 'http-mcp/**', ...SHARED_INPUT_PATHS].sort(), event);
    }
  });
});

/**
 * Asserts the chat job's order: the packing Node release and the archive script, the release of the plugin installs and its npm, the
 * validation of the archives, the cache seed and the install that reads the seeded cache. Nothing else packs, seeds or fetches the SDK.
 */
function assertHttpSdkSetup(workflow) {
  const steps = stepsOf(workflow);
  const only = (command) => {
    const found = indicesOf(steps, (candidate) => candidate === command);
    assert.equal(found.length, 1, `exactly one step runs ${command}`);
    return found[0];
  };
  const setups = steps.flatMap((step, index) => (step.includes('actions/setup-node@') ? [index] : []));
  assert.equal(setups.length, 2);
  assert.match(steps[setups[0]], /node-version: "22\.22\.2"/, 'the archives are packed on the release the pin names');
  assert.match(steps[setups[1]], /node-version: "22\.23\.3"/);
  const npmStep = stepIndex(steps, 'npm install --global npm@10.9.9');
  assert.match(steps[npmStep], /test "\$\(node -v\)" = "v22\.23\.3"[\s\S]*npm -v.*10\.9\.9[\s\S]*test "\$\(npm -v\)" = "10\.9\.9"/, 'the plugin installs use npm 10.9.9');
  const order = [setups[0], only(HTTP_PACK), setups[1], npmStep, only(HTTP_VALIDATION), only(HTTP_SEED), only(HTTP_INSTALL)];
  assert.deepEqual(order, [...order].sort((first, second) => first - second), 'the archives are packed, validated and seeded before the install');
  for (const index of order) assert.doesNotMatch(steps[index], /^\s*(?:if|continue-on-error):|\|\||set \+e/m, 'no step of the setup is skipped or tolerated');
  assertOneRecipe(workflow);
}

/** Asserts that a workflow names no SDK commit, archive or recipe of its own: only the archive script and the lock do. */
function assertOneRecipe(workflow) {
  const code = workflow.replaceAll(/#.*$/gm, '');
  assert.doesNotMatch(code, /dacs-sdk\.git|npm pack|npm cache add|kynesyslabs-/, 'no second recipe or typed archive name');
  assert.doesNotMatch(code.replaceAll(/uses: \S+@[0-9a-f]{40}/g, ''), /\b[0-9a-f]{40}\b/, 'no second SDK commit');
}

test('http-mcp packs the pinned SDK outside the checkout, validates the archives against its lock, and installs from the cache that was seeded with them', () => {
  const workflow = readWorkflow(HTTP_WORKFLOW);
  assertHttpSdkSetup(workflow);
  const withStep = (command, replacement) => workflow.replace(`        run: ${command}\n`, replacement);
  assert.throws(() => assertHttpSdkSetup(withStep(HTTP_SEED, `        run: ": # ${HTTP_SEED}"\n`)), 'a seed command in a comment does not count');
  assert.throws(() => assertHttpSdkSetup(withStep(HTTP_SEED, `        # run: ${HTTP_SEED}\n`)), 'a seed step without a command');
  assert.throws(() => assertHttpSdkSetup(withStep(HTTP_SEED, `        run: ${HTTP_SEED.replace('http-mcp-npm-cache', 'other-npm-cache')}\n`)), 'a cache the install does not read');
  assert.throws(() => assertHttpSdkSetup(withStep(HTTP_PACK, `        run: ${HTTP_PACK} || true\n`)), 'a tolerated archive script');
  assert.throws(() => assertHttpSdkSetup(workflow.replace('node-version: "22.22.2"', 'node-version: "22.23.3"')), 'another packing release');
});

/** The problems of the pinned SDK commit: the one the archive script fetches and the one the http-mcp lock names. */
function sdkCommitProblems(script, lockCommit) {
  const named = [...script.matchAll(/\b[0-9a-f]{40}\b/g)].map(([commit]) => commit);
  if (named.length !== 1) return [`the archive script names ${named.length} full commits`];
  return named[0] === lockCommit ? [] : [`the archive script fetches ${named[0]}, the lock names ${lockCommit}`];
}

test('the http-mcp lock and the archive script name the same full SDK commit, and no workflow names one', () => {
  const { dacsSdkSourceCommit: lockCommit } = JSON.parse(readFileSync(path.join(REPO_ROOT, 'http-mcp', 'package-lock.json'), 'utf8'));
  const script = archiveScript();
  assert.match(lockCommit, /^[0-9a-f]{40}$/, 'the lockfile names a full SDK source commit');
  assert.deepEqual(sdkCommitProblems(script, lockCommit), []);
  const other = `${lockCommit.slice(0, 39)}${lockCommit.endsWith('0') ? '1' : '0'}`;
  assert.equal(sdkCommitProblems(script, other).length, 1, 'a lock that names another commit');
  assert.equal(sdkCommitProblems(script.replace(lockCommit, other), lockCommit).length, 1, 'a script that fetches another commit');
  assert.equal(sdkCommitProblems(script.replace(lockCommit, lockCommit.slice(0, 12)), lockCommit).length, 1, 'a short commit');
  assert.equal(sdkCommitProblems(`${script}\n// ${other}\n`, lockCommit).length, 1, 'a second commit in the script');
  for (const { text } of workflows()) assertOneRecipe(text);
});

/** Asserts that the archive script fetches the full history, checks the source and only then installs and packs it, without install scripts. */
function assertSourceCheckedFirst(script) {
  const at = (marker) => {
    assert.equal(script.split(marker).length, 2, `the archive script holds once: ${marker}`);
    return script.indexOf(marker);
  };
  assert.doesNotMatch(script, /--depth/, 'a shallow clone cannot answer ancestry');
  const order = [at("['fetch', SDK_REPOSITORY, PIN.commit]"), at('if (fetched !== PIN.commit)'), at('checkSdkSource({ source, commit: PIN.commit, lockCommit: dacsSdkSourceCommit, required });'),
    at("run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: source, env });"), at('for (const args of PIN.packs)')];
  assert.deepEqual(order, [...order].sort((first, second) => first - second), 'the source is checked before anything is installed from it');
  assert.match(script, /packUmask: 0o022,/);
  assert.equal([...script.matchAll(/\['--ignore-scripts'(?:, '--workspace', '@kynesyslabs\/dacs-(?:client|node)')?\]/g)].length, 3, 'core, client and node, each without scripts');
}

test('the archive script checks the lock\'s commit and the required commits on the full history before it installs or packs the SDK source', () => {
  const script = archiveScript();
  assertSourceCheckedFirst(script);
  const lines = script.split('\n');
  const check = lines.findIndex((line) => line.includes('checkSdkSource({'));
  const install = lines.findIndex((line) => line.includes("run('npm', ['ci'"));
  const moved = [...lines.slice(0, check), ...lines.slice(check + 1, install + 1), lines[check], ...lines.slice(install + 1)].join('\n');
  assert.throws(() => assertSourceCheckedFirst(moved), 'the check after the source install');
  assert.throws(() => assertSourceCheckedFirst(lines.filter((_, index) => index !== check).join('\n')), 'no check');
  assert.throws(() => assertSourceCheckedFirst(script.replace("['fetch', SDK_REPOSITORY", "['fetch', '--depth', '1', SDK_REPOSITORY")), 'a shallow fetch');
  const required = JSON.parse(readFileSync(path.join(REPO_ROOT, 'scripts', 'ci', 'sdk-required-commits.json'), 'utf8'));
  assert.ok(required.some(({ why }) => why === 'relay option of the transport facade'), 'the pin must hold the relay authorization option');
});

const cachedInstall = (cache) => `npm ci --ignore-scripts --no-audit --no-fund --prefer-offline --cache "$RUNNER_TEMP/${cache}"`;

const STDIO_WORKFLOW = 'stdio-mcp.yml';
const STDIO_VALIDATION = 'node ../scripts/ci/sdk-input.mjs --prepare stdio --candidate-dir "$RUNNER_TEMP/stdio-sdk-candidate"';
/**
 * The SHA-256 of .github/workflows/stdio-mcp.yml. Provenance: written fresh in this PR from stdio's workflow tests; no carried source.
 * A change to the file must update this value in the same PR.
 */
const STDIO_WORKFLOW_SHA256 = '9e00d146ceac49055e6367ac9e303abf24e7ea56fffa8ed149e84c0c5bad67f3';

test('stdio-mcp.yml matches its own recorded SHA-256 (written fresh in this PR from stdio\'s workflow tests, no carried source), runs the validation step after the last setup-node and before npm ci, and has the three shared-input additions in both the push and pull-request filters', async (t) => {
  const text = readWorkflow(STDIO_WORKFLOW);

  await t.test('the file\'s bytes are the recorded ones', () => {
    assert.equal(createHash('sha256').update(readFileSync(path.join(WORKFLOW_DIRECTORY, STDIO_WORKFLOW))).digest('hex'), STDIO_WORKFLOW_SHA256);
  });

  await t.test('only the validation and the cache seed stand between the last setup-node and npm ci', () => {
    const steps = stepsOf(text);
    const validation = steps.findIndex((step) => commandOf(step) === STDIO_VALIDATION);
    assert.equal(steps.filter((step) => commandOf(step) === STDIO_VALIDATION).length, 1);
    assert.equal(validation, steps.findLastIndex((step) => step.includes('actions/setup-node@')) + 1);
    assert.equal(commandOf(steps[validation + 1]), seedInto('stdio-npm-cache'));
    assert.equal(validation + 2, stepIndex(steps, 'run: npm ci --ignore-scripts'));
  });

  await t.test('both the pull-request and push filters hold the plugin folder, the workflow and the shared validation inputs', () => {
    for (const event of ['pull_request', 'push']) {
      assert.deepEqual([...pathFilter(text, event)].sort(), ['.github/workflows/stdio-mcp.yml', 'stdio-mcp/**', ...SHARED_INPUT_PATHS].sort(), event);
    }
  });
});

const LINT_WORKFLOW = 'lint.yml';
const CANDIDATE_JOBS = [STDIO_WORKFLOW, LINT_WORKFLOW];
const LINT_VALIDATION = 'node scripts/ci/sdk-input.mjs --prepare stdio --candidate-dir "$RUNNER_TEMP/stdio-sdk-candidate"';

test('lint.yml runs on the pinned ubuntu-24.04 image, like the other plugin workflows that pin it', () => {
  const jobs = readWorkflow(LINT_WORKFLOW).split('\n').filter((line) => /^\s+runs-on:/.test(line));
  assert.deepEqual(jobs, ['    runs-on: ubuntu-24.04']);
});

test('public-gate.yml runs on the pinned ubuntu-24.04 image, like the other plugin workflows that pin it', () => {
  const jobs = readWorkflow(GATE_WORKFLOW).split('\n').filter((line) => /^\s+runs-on:/.test(line));
  assert.deepEqual(jobs, ['    runs-on: ubuntu-24.04']);
});

test('lint.yml validates the stdio SDK input after the last setup-node and before the seed and install that read it; an unavailable input stops the job before any npm call', () => {
  const text = readWorkflow(LINT_WORKFLOW);
  const steps = stepsOf(text);
  const validation = steps.findIndex((step) => commandOf(step) === LINT_VALIDATION);
  assert.equal(steps.filter((step) => commandOf(step) === LINT_VALIDATION).length, 1);
  assert.equal(validation, steps.findLastIndex((step) => step.includes('actions/setup-node@')) + 1);
  assert.deepEqual(steps.slice(validation + 1).map(commandOf), [seedInto('stdio-npm-cache', { up: '' }), cachedInstall('stdio-npm-cache').replace('npm ci', 'npm ci --prefix stdio-mcp'),
    'npm ci --prefix tools/lint --ignore-scripts', 'npm run lint --prefix tools/lint'], 'lint installs and lints; the buyer tests run only in stdio-buyer.yml');
  assert.doesNotMatch(steps[validation], /^\s*(?:if|continue-on-error):|\|\||set \+e/m, 'the validation is neither skipped nor tolerated');

  const checkout = makeJobCheckout(({ editJson }) => editJson('stdio-mcp', 'package.json', (manifest) => { manifest.dependencies = { ...manifest.dependencies, '@kynesyslabs/demosdk': '^4.0.16' }; }));
  const { runs, npmCalls } = runSteps(checkout, text, steps.slice(validation));
  assert.equal(runs.length, 1, 'nothing runs after the validation');
  assert.equal(runs[0].status, 2, 'unverifiable is exit 2');
  assert.match(runs[0].stderr, /^sdk-input-unavailable: /);
  assert.equal(npmCalls, '');
});

test('a missing or altered candidate archive stops both workflows before any install, and removing the seed step fails even when the candidate version is not in the registry', async () => {
  const repo = makeJobCheckout();
  const candidateDir = path.join(repo, 'stdio-sdk-candidate');
  const cwd = path.join(repo, 'stdio-mcp'), cache = path.join(repo, 'cache');
  const name = '@kynesyslabs/demosdk', version = '0.0.0-local';
  const archive = path.join(candidateDir, 'kynesyslabs-demosdk-' + version + '.tgz');
  mkdirSync(path.join(candidateDir, 'package'), {recursive: true});
  writeFileSync(path.join(candidateDir, 'package/package.json'), JSON.stringify({name, version}));
  const bytes = execFileSync('tar', ['-czf', '-', 'package'], {cwd: candidateDir});
  const manifest = {name: 'example', version, dependencies: {[name]: version}};
  const record = {version, resolved: `https://registry.npmjs.org/${name}/-/demosdk-${version}.tgz`,
    integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64')};
  writeFileSync(path.join(cwd, 'package.json'), JSON.stringify(manifest));
  writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({lockfileVersion: 3,
    packages: {'': manifest, [`node_modules/${name}`]: record}}));
  const check = () => checkSdkInput({prepare: 'stdio', candidateDir, repo});
  for (const cause of ['candidate-archive-missing', 'candidate-archive-sha512-mismatch', 'candidate-archive-too-large']) {
    if (cause === 'candidate-archive-sha512-mismatch') writeFileSync(archive, Buffer.concat([bytes, Buffer.of(0)]));
    if (cause === 'candidate-archive-too-large') truncateSync(archive, 256 * 1024 * 1024 + 1);
    const {exitCode, report} = await check();
    assert.equal(exitCode, 2);
    assert.equal(report.roots.find(row => row.root === 'stdio-mcp').cause, cause);
    for (const file of CANDIDATE_JOBS) {
      const text = readWorkflow(file).replaceAll('$RUNNER_TEMP', repo);
      const steps = stepsOf(text);
      const {runs, npmCalls} = runSteps(repo, text, steps.slice(stepIndex(steps, '--prepare stdio')));
      assert.equal(runs.length, 1);
      assert.equal(runs[0].status, 2);
      assert.equal(npmCalls, '');
    }
  }
  writeFileSync(archive, bytes);
  assert.equal((await check()).exitCode, 0);
  const npm = (...args) => spawnSync('npm', [...args, '--ignore-scripts', '--offline', '--cache', cache],
    {cwd, encoding: 'utf8', timeout: 30_000});
  assert.match(npm('ci').stderr, /ENOTCACHED/);
  assert.equal(npm('cache', 'add', archive).status, 0);
  assert.equal(npm('ci').status, 0);
});

const npmDirectories = (text) => stepsOf(text).flatMap((step) => [...step.replaceAll(/^\s*#.*$/gm, '').matchAll(NPM_COMMAND)]
  .map(([line]) => path.posix.normalize(/--prefix[ =](\S+)/.exec(line)?.[1] ?? directoryOf(text, step)).replace(/(?<=.)\/$/, '')));

const manifestLockPairs = (relative = '.') => {
  const entries = readdirSync(path.join(REPO_ROOT, relative), { withFileTypes: true });
  const names = new Set(entries.map((entry) => entry.name));
  const here = names.has('package.json') && (names.has('package-lock.json') || names.has('npm-shrinkwrap.json')) ? [relative] : [];
  return [...here, ...entries.filter((entry) => entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)).flatMap((entry) => manifestLockPairs(path.posix.join(relative, entry.name)))];
};

const unlistedRoots = (directories, roots) => [...new Set(directories)].filter((directory) => !roots.includes(directory));
const unlistedPairs = (pairs, roots) => pairs.filter((directory) => !roots.includes(directory) && !directory.split('/').includes('fixtures'));

const UNLISTED_JOB = [
  'jobs:', '  build:', '    defaults:', '      run:', '        working-directory: tools/extra', '    steps:',
  '      - run: npm ci', '      # npm run commented-out in packages/ignored', '      - run: npm run build --prefix packages/other', '',
].join('\n');

test('dependency roots: every directory any workflow job installs, builds or tests in is an inventoried root, and every committed manifest-and-lock pair is an inventoried root or fixture; a job installing in an unlisted root, or an unlisted pair, fails', async (t) => {
  const roots = inventoryRoots();

  await t.test('every directory the committed workflows run npm in is an inventoried root', () => {
    for (const { file, text } of workflows()) {
      const directories = npmDirectories(text);
      assert.ok(directories.length > 0, `${file} runs npm somewhere`);
      assert.deepEqual(unlistedRoots(directories, roots), [], file);
    }
  });

  await t.test('every committed manifest-and-lock pair is an inventoried root or a fixture', () => {
    const pairs = manifestLockPairs();
    assert.ok(existsSync(path.join(REPO_ROOT, 'package-lock.json')) && pairs.includes('.'), 'the walk finds the root pair');
    assert.deepEqual(unlistedPairs(pairs, roots), []);
  });

  await t.test('a job installing in an unlisted root fails, whether by working-directory or --prefix', () => {
    assert.deepEqual(npmDirectories(UNLISTED_JOB), ['tools/extra', 'packages/other']);
    assert.deepEqual(unlistedRoots(npmDirectories(UNLISTED_JOB), roots), ['tools/extra', 'packages/other']);
  });

  await t.test('an unlisted pair fails and a pair under a fixtures folder does not', () => {
    assert.deepEqual(unlistedPairs(['http-mcp', 'packages/extra', 'test/fixtures/sample'], roots), ['packages/extra']);
  });
});

const BUYER_WORKFLOW = 'stdio-buyer.yml';
const ARCHIVE_COMMAND = packInto('stdio', '');
const BUYER_VALIDATION = 'node ../scripts/ci/sdk-input.mjs --prepare buyer --candidate-dir "$RUNNER_TEMP/stdio-sdk-candidate"';

/** Asserts that one job prepares the archives, and that the buyer job checks the shared files against the locks before its first install, builds stdio and then runs both suites. */
function assertBuyerSetup(text) {
  const split = text.indexOf('\n  buyer:\n');
  assert.ok(split > 0, 'the buyer job follows the archive job');
  const [archiveSteps, steps] = [stepsOf(text.slice(0, split)), stepsOf(text.slice(split))];
  assert.match(text.slice(split), /^ {4}needs: sdk$/m, 'the buyer job waits for the archives');
  assert.equal(commandOf(archiveSteps.at(-1)), ARCHIVE_COMMAND);

  const caches = [archiveSteps.at(-2), steps.find((step) => step.includes('actions/cache@'))];
  const setting = (step, name) => step?.match(new RegExp(`^ {10}${name}: (.+)$`, 'm'))?.[1];
  assert.ok(caches.every((step) => step?.includes('actions/cache@')), 'both jobs use the cache');
  assert.equal(setting(caches[0], 'key'), setting(caches[1], 'key'));
  assert.equal(setting(caches[0], 'path'), setting(caches[1], 'path'));
  for (const input of [ARCHIVE_SCRIPT, 'stdio-mcp/package-lock.json', 'stdio-mcp/buyer/package-lock.json']) assert.ok(setting(caches[0], 'key').includes(`'${input}'`), `the key covers ${input}`);
  assert.equal(setting(caches[1], 'fail-on-cache-miss'), 'true');

  const restore = steps.indexOf(caches[1]);
  assert.equal(commandOf(steps[restore + 1]), BUYER_VALIDATION, 'the check follows the restore');
  assert.ok(steps.slice(0, restore).every((step) => !/\bnpm (?:ci|install|cache|run|pack)\b/.test(step)), 'no npm command runs before the check');
  assert.equal(commandOf(steps[restore + 2]), seedInto('stdio-buyer-npm-cache', { prepare: 'buyer' }));
  for (const index of [restore + 3, restore + 4]) assert.equal(commandOf(steps[index]), cachedInstall('stdio-buyer-npm-cache'));
  assert.match(steps[restore + 4], /working-directory: stdio-mcp\/buyer/);
  assert.equal(commandOf(steps[restore + 5]), 'npm run build', 'the suite gets the compiled stdio files');
  assert.equal(commandOf(steps[restore + 6]), 'npm run test:buyer:expected');
  assert.equal(setting(steps[restore + 6], 'TMPDIR'), '${{ runner.temp }}', 'the results file has a folder');
  assert.match(steps[restore + 7], /^ {8}run: npm run test:buyer:installed$/m);
  assert.equal(setting(steps[restore + 8], 'node-version'), '"20.19.0"');
  assert.deepEqual(steps.slice(restore + 9).map(commandOf), ['node --test buyer/test/installed/purchase-floor.test.mjs buyer/test/installed/store-floor.test.mjs', 'npm run test:buyer:floor'], 'the floor tests run last, on Node 20.19.0');
  assert.doesNotMatch(text, /^\s*(?:- )?(?:if|continue-on-error|restore-keys):|\|\||set \+e/m, 'nothing is skipped, tolerated or restored under another key');
}

test('stdio-buyer.yml shares the pinned SDK archives, checks them before any install, and runs both buyer suites without a skipped or tolerated step', () => {
  const text = readWorkflow(BUYER_WORKFLOW);
  assertBuyerSetup(text);
  assert.throws(() => assertBuyerSetup(text.replace(`      - run: ${BUYER_VALIDATION}\n`, '')), 'no check of the shared files');
  assert.throws(() => assertBuyerSetup(text.replace('          fail-on-cache-miss: true\n', '')), 'missing files are tolerated');
  assert.throws(() => assertBuyerSetup(text.replace("'scripts/ci/sdk-archives.mjs', ", '')), 'a key without the pin');
  assert.throws(() => assertBuyerSetup(text.replace('    needs: sdk\n', '')), 'no wait for the archives');
  assert.throws(() => assertBuyerSetup(text.replace('      - run: npm run build\n', '')), 'no build before the suite');
  assert.throws(() => assertBuyerSetup(text.replace('      - run: npm run test:buyer:expected\n', '')), 'no buyer suite');
  assert.throws(() => assertBuyerSetup(text.replace('npm run test:buyer:expected', 'npm run test:buyer')), 'a suite without the list of expected failures');
  assert.throws(() => assertBuyerSetup(text.replace('        run: npm run test:buyer:installed', '        run: npm run test:buyer:installed || true')), 'a tolerated failure');
  assert.throws(() => assertBuyerSetup(text.replace('      - run: npm run test:buyer:floor\n', '')), 'no floor tests');
  assert.throws(() => assertBuyerSetup(text.replace('node-version: "20.19.0"', 'node-version: "22.23.3"')), 'floor tests on another Node');
  assert.deepEqual([...pathFilter(text, 'pull_request')].sort(), [
    '.github/workflows/stdio-buyer.yml', 'http-mcp/src/mcp/bounded-json.mjs', 'http-mcp/src/mcp/seller-content.mjs', 'stdio-mcp/**', ...SHARED_INPUT_PATHS,
  ].sort());
});

test('sdk-archives.mjs names one full SDK commit, and refuses restored files that do not match the locks instead of using or rebuilding them', () => {
  assert.equal([...archiveScript().matchAll(/\b[0-9a-f]{40}\b/g)].length, 1);
  const directory = mkdtempSync(path.join(tmpdir(), 'sdk-archives-'));
  try {
    const [archives, work] = [path.join(directory, 'archives'), path.join(directory, 'work')];
    mkdirSync(archives);
    const { version } = JSON.parse(readFileSync(path.join(REPO_ROOT, 'stdio-mcp', 'buyer', 'package-lock.json'), 'utf8')).packages['node_modules/@kynesyslabs/dacs'];
    writeFileSync(path.join(archives, `kynesyslabs-dacs-${version}.tgz`), 'changed');
    const { status, stdout } = spawnSync(process.execPath, [ARCHIVE_SCRIPT, archives, work], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.notEqual(status, 0);
    const report = JSON.parse(stdout);
    assert.equal(report.archives, 'restored');
    assert.equal(report.next, 'delete the stdio-sdk-archives cache entry, then run this job again');
    assert.equal(report.roots.find(({ root }) => root === 'stdio-mcp/buyer').cause, 'candidate-archive-sha512-mismatch');
    assert.deepEqual(readdirSync(work), [], 'nothing was built');
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('stdio and lint pack the pinned SDK commit on Node 22.22.2 with npm 11.19.0, validate the archives, seed a fresh cache and install from it', () => {
  assert.match(archiveScript(), /commit: '[0-9a-f]{40}',\n {2}node: '22\.22\.2',\n {2}npm: '11\.19\.0',/);
  const buyerSteps = stepsOf(readWorkflow(BUYER_WORKFLOW));
  assert.match(buyerSteps.find((step) => step.includes('actions/setup-node@')), /node-version: "22\.22\.2"/);
  const shared = buyerSteps.find((step) => step.includes('actions/cache@')).split('\n').slice(0, 4).join('\n');
  for (const file of CANDIDATE_JOBS) {
    const text = readWorkflow(file);
    const steps = stepsOf(text);
    const matrix = file === STDIO_WORKFLOW;
    const setups = steps.flatMap((step, index) => (step.includes('actions/setup-node@') ? [index] : []));
    assert.equal(setups.length, matrix ? 3 : 2);
    const [pack, restore] = setups.slice(-2);
    assert.match(steps[pack], /node-version: "22\.22\.2"/);
    assert.ok(steps[restore].includes(matrix ? 'node-version: ${{ matrix.node-version }}' : 'node-version: "22.23.3"'));
    assert.equal(restore, pack + 3, 'only the cache and the archive script run on the packing release');
    assert.ok(steps[pack + 1].startsWith(shared), 'the path and key are those of stdio-buyer.yml');
    assert.equal(commandOf(steps[pack + 2]), matrix ? ARCHIVE_COMMAND.replace('scripts/', '../scripts/') : ARCHIVE_COMMAND);
    const install = cachedInstall('stdio-npm-cache');
    assert.deepEqual(steps.slice(restore + 1, restore + 4).map(commandOf),
      [matrix ? STDIO_VALIDATION : LINT_VALIDATION, seedInto('stdio-npm-cache', { up: matrix ? '../' : '' }), matrix ? install : install.replace('npm ci', 'npm ci --prefix stdio-mcp')]);
    assert.ok(steps.slice(0, restore + 1).every((step) => !/\bnpm (?:ci|install|cache|run|pack)\b/.test(step.replaceAll(/^\s*#.*$/gm, ''))), 'no npm command runs before the check');
    assert.doesNotMatch(text, /^\s*(?:- )?(?:if|continue-on-error|restore-keys):|\|\||set \+e/m);
  }
});

test('every workflow packs with the one script, validates the archives, seeds a fresh cache from the lock and installs from it', () => {
  const jobs = [
    { file: HTTP_WORKFLOW, up: '../', folder: 'http-mcp', cache: 'http-mcp-npm-cache', prepare: 'http-mcp' },
    { file: STDIO_WORKFLOW, up: '../', folder: 'stdio', cache: 'stdio-npm-cache', prepare: 'stdio' },
    { file: LINT_WORKFLOW, up: '', folder: 'stdio', cache: 'stdio-npm-cache', prepare: 'stdio' },
    { file: BUYER_WORKFLOW, up: '../', packUp: '', folder: 'stdio', cache: 'stdio-buyer-npm-cache', prepare: 'buyer' },
  ];
  assert.deepEqual(jobs.map(({ file }) => file).sort(), workflows().filter(({ text }) => text.includes('sdk-candidate')).map(({ file }) => file), 'every workflow that installs the SDK');
  const assertJob = (text, { up, packUp = up, folder, cache, prepare }) => {
    const commands = stepsOf(text).map(commandOf);
    const validation = `node ${up}scripts/ci/sdk-input.mjs --prepare ${prepare} --candidate-dir "$RUNNER_TEMP/${folder}-sdk-candidate"`;
    const chain = [packInto(folder, packUp), validation, seedInto(cache, { prepare, up, folder })].map((command) => {
      assert.equal(commands.filter((candidate) => candidate === command).length, 1, `one step runs ${command}`);
      return commands.indexOf(command);
    });
    const install = commands.findIndex((command) => command?.startsWith('npm ci ') && command.endsWith(`--prefer-offline --cache "$RUNNER_TEMP/${cache}"`));
    assert.deepEqual([...chain, install], [...chain, install].sort((first, second) => first - second), 'packed, validated, seeded, installed');
    assertOneRecipe(text);
  };
  for (const job of jobs) {
    const text = readWorkflow(job.file);
    assertJob(text, job);
    const planted = (line) => `${text}      - run: ${line}\n`;
    assert.throws(() => assertJob(planted('npm pack --pack-destination "$RUNNER_TEMP/other"'), job), `${job.file}: a second recipe`);
    assert.throws(() => assertJob(planted(`git fetch origin ${'a'.repeat(40)}`), job), `${job.file}: a second commit`);
    assert.throws(() => assertJob(planted('npm cache add "$RUNNER_TEMP/kynesyslabs-dacs-1.0.0.tgz"'), job), `${job.file}: a typed archive name`);
    assert.throws(() => assertJob(text.replace('scripts/ci/sdk-input.mjs --prepare', 'scripts/ci/sdk-input.mjs --repo . --prepare'), job), `${job.file}: another validation`);
  }
});

test('the archive script packs the one demosdk version that all four locks name, wherever they name it', () => {
  const versions = new Set(['http-mcp', 'http-mcp/wallet-build', 'stdio-mcp', 'stdio-mcp/buyer'].flatMap((root) => {
    const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, root, 'package-lock.json'), 'utf8'));
    return Object.entries(lock.packages).filter(([key]) => key.endsWith('node_modules/@kynesyslabs/demosdk')).map(([, record]) => record.version);
  }));
  assert.deepEqual([...versions], ['4.0.35']);
});

test('stdio and http-mcp share no archive folder, npm cache or cache key, so the http-mcp job always packs the SDK itself and checks its history', () => {
  const names = (file) => new Set([...readWorkflow(file).matchAll(/(?:\$RUNNER_TEMP|\$\{\{ runner\.temp \}\})\/([\w-]+)/g)].map(([, name]) => name));
  const http = names(HTTP_WORKFLOW);
  assert.ok(http.size > 0);
  for (const file of [...CANDIDATE_JOBS, BUYER_WORKFLOW]) assert.deepEqual([...names(file)].filter((name) => http.has(name)), [], file);
  assert.doesNotMatch(readWorkflow(HTTP_WORKFLOW), /stdio-sdk-archives/);
});
