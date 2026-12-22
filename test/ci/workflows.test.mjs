import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, truncateSync, writeFileSync } from 'node:fs';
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
// The SDK source commit the plugin pins, read from the http-mcp lockfile: CI fetches exactly this commit.
const SDK_SOURCE_COMMIT = JSON.parse(readFileSync(path.join(REPO_ROOT, 'http-mcp', 'package-lock.json'), 'utf8')).dacsSdkSourceCommit;
const SDK_FETCH = 'fetch https://github.com/DACS-Agent-commerce/dacs-sdk.git';
// The SDK head whose held transport facade takes the relay authorization option; the pin must descend from it.
const RELAY_FACADE_HEAD = 'e8be7beeebb2796c31b0314c83cbc4b26550a78b';
const LOCK_COMPARISON = 'test "$(node -p "require(\'./package-lock.json\').dacsSdkSourceCommit")" = "$(git -C "$sdk_source" rev-parse HEAD)"';
const ANCESTRY = `git -C "$sdk_source" merge-base --is-ancestor ${RELAY_FACADE_HEAD} HEAD`;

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

test('http-mcp builds the pinned SDK archives outside the checkout, validates their lock digests, and seeds the npm cache before installing', () => {
  const workflow = readWorkflow(HTTP_WORKFLOW);
  const steps = stepsOf(workflow);
  const preparation = steps.findIndex((step) => step.includes(SDK_FETCH));
  const validation = steps.findIndex((step) => commandOf(step) === HTTP_VALIDATION);
  const cache = steps.findIndex((step) => step.includes('npm cache add'));
  const install = steps.findIndex((step) => (commandOf(step) ?? '').startsWith('npm ci --ignore-scripts --omit=optional'));
  assert.ok(0 <= preparation && preparation < validation && validation < cache && cache < install);
  assert.match(steps[preparation], /npm -v.*10\.9\.9/);
  assert.match(steps[preparation], /npm install --global npm@10\.9\.9/);
  assert.match(steps[preparation], /test "\$\(npm -v\)" = "10\.9\.9"/);
  assert.match(steps[preparation], new RegExp(`umask 022[\\s\\S]*git -C "\\$sdk_source" fetch https://github\\.com/DACS-Agent-commerce/dacs-sdk\\.git ${SDK_SOURCE_COMMIT}`));
  assert.match(steps[preparation], /\$RUNNER_TEMP\/http-mcp-sdk-candidate/);
  const sourceInstalls = [...steps[preparation].matchAll(/cd "\$sdk_source" && (npm ci[^)\n]*)/g)].map((m) => m[1]);
  assert.equal(sourceInstalls.length, 1);
  assert.match(sourceInstalls[0], /--ignore-scripts/, 'the SDK source install runs no dependency scripts before the digest check');
  assert.match(steps[preparation], /umask 077[\s\S]*npm pack --json --pack-destination[^\n]*[\s\S]*cd packages\/dacs-client[\s\S]*cd \.\.\/dacs-node/);
  assert.equal([...steps[preparation].matchAll(/npm pack --json --pack-destination/g)].length, 3);
  assert.match(steps[cache], /for name in dacs dacs-client dacs-node; do/);
  assert.match(steps[cache], /kynesyslabs-\$\{name\}-0\.1\.0-alpha\.0\.tgz/);
  assert.match(steps[install], /--prefer-offline --cache "\$RUNNER_TEMP\/http-mcp-npm-cache"/);
});

function assertHttpSdkSetup(workflow) {
  const steps = stepsOf(workflow);
  const preparation = steps[stepIndex(steps, SDK_FETCH)];
  const commandLines = (step) => step.split('\n').map((line) => line.trim()
    .replace(/("[^"]*"|'[^']*')|\s+#.*$/g, (match, quoted) => quoted ?? '')
    .replace(/^run: /, '')).filter((line) => line && !line.startsWith('#'));
  const commands = commandLines(preparation);
  const position = (command) => {
    assert.equal(commands.filter((line) => line === command).length, 1, `the setup step runs exactly once: ${command}`);
    return commands.indexOf(command);
  };

  const lockedDemosdk = (root) => JSON.parse(readFileSync(path.join(REPO_ROOT, root, 'package-lock.json'), 'utf8')).packages['node_modules/@kynesyslabs/demosdk'].version;
  // Each http-mcp root's locked demosdk version has its own archive for the candidate check.
  for (const version of new Set([lockedDemosdk('http-mcp'), lockedDemosdk('http-mcp/wallet-build')])) {
    position(`npm pack @kynesyslabs/demosdk@${version} --silent --pack-destination "$archive_dir" > /dev/null`);
  }

  const checkout = position('git -C "$sdk_source" checkout -q --detach FETCH_HEAD');
  const verified = position(`test "$(git -C "$sdk_source" rev-parse HEAD)" = "${SDK_SOURCE_COMMIT}"`);
  const sourceInstall = commands.findIndex((line) => line.startsWith('(cd "$sdk_source" && npm ci'));
  assert.ok(checkout < verified && verified < sourceInstall, 'the fetched commit is verified after checkout and before anything is installed from it');
  position(`git -C "$sdk_source" ${SDK_FETCH} ${SDK_SOURCE_COMMIT}`);
  const compared = position(LOCK_COMPARISON);
  assert.ok(checkout < compared && compared < sourceInstall, 'the lockfile commit is compared with the checkout before anything is installed from it');
  const ancestry = position(ANCESTRY);
  assert.ok(verified < ancestry && ancestry < sourceInstall, 'the ancestry of the checkout is checked after its commit is verified and before anything is installed from it');

  const cacheOf = (step, prefix) => {
    const lines = commandLines(step).filter((line) => line.startsWith(prefix));
    assert.equal(lines.length, 1, `exactly one executable ${prefix}command`);
    return [...lines[0].matchAll(/ --cache ("[^"\n]+")/g)].map((match) => match[1]);
  };
  const seeded = cacheOf(steps[stepIndex(steps, 'npm cache add')], 'npm cache add ');
  const installed = cacheOf(steps.find((step) => (commandOf(step) ?? '').startsWith('npm ci --ignore-scripts --omit=optional')), 'npm ci ');
  assert.equal(seeded.length, 1);
  assert.deepEqual(installed, seeded, 'the install reads the cache the archives were added to');
}

test('http-mcp setup verifies the fetched SDK commit, packs the published demosdk at the locked version before candidate validation, and seeds the cache directory the install reads', () => {
  assertHttpSdkSetup(readWorkflow(HTTP_WORKFLOW));
});

test('the plugin lock and CI checkout name the same merged SDK source commit', () => {
  assert.match(SDK_SOURCE_COMMIT, /^[0-9a-f]{40}$/, 'the lockfile names a full SDK source commit');
  assert.notEqual(SDK_SOURCE_COMMIT, '7a05b3497f1eb94125426d37a90d3e09b2290aa7', 'not the old pin');
  const workflow = readWorkflow(HTTP_WORKFLOW);
  const fetched = [...workflow.matchAll(/dacs-sdk\.git ([0-9a-f]+)\s*$/gm)].map((match) => match[1]);
  assert.deepEqual(fetched, [SDK_SOURCE_COMMIT], 'CI fetches exactly the lockfile commit, once');
  assert.doesNotThrow(() => assertHttpSdkSetup(workflow));
  const other = `${SDK_SOURCE_COMMIT.slice(0, 39)}${SDK_SOURCE_COMMIT.endsWith('0') ? '1' : '0'}`;
  assert.throws(() => assertHttpSdkSetup(workflow.replaceAll(SDK_SOURCE_COMMIT, other)), 'a CI checkout of another commit than the lockfile names');
  assert.throws(() => assertHttpSdkSetup(workflow.replace(`${LOCK_COMPARISON}\n`, '')), 'no lockfile comparison');
  const lines = workflow.split('\n');
  const comparison = lines.findIndex((line) => line.trim() === LOCK_COMPARISON);
  const install = lines.findIndex((line) => line.includes('(cd "$sdk_source" && npm ci'));
  const moved = [...lines.slice(0, comparison), ...lines.slice(comparison + 1, install + 1), lines[comparison], ...lines.slice(install + 1)].join('\n');
  assert.throws(() => assertHttpSdkSetup(moved), 'the lockfile comparison placed after the source install');
});

test('the CI checkout of the pinned SDK source descends from the held facade relay head', () => {
  const workflow = readWorkflow(HTTP_WORKFLOW);
  const fetchLine = workflow.split('\n').find((line) => line.includes(SDK_FETCH));
  assert.ok(fetchLine, 'the SDK fetch line');
  assert.doesNotMatch(fetchLine, /--depth/, 'a shallow clone cannot answer ancestry');
  assert.doesNotThrow(() => assertHttpSdkSetup(workflow));
  const lines = workflow.split('\n');
  const ancestry = lines.findIndex((line) => line.trim() === ANCESTRY);
  const install = lines.findIndex((line) => line.includes('(cd "$sdk_source" && npm ci'));
  const moved = [...lines.slice(0, ancestry), ...lines.slice(ancestry + 1, install + 1), lines[ancestry], ...lines.slice(install + 1)].join('\n');
  for (const [label, text] of [
    ['the ancestry line removed', workflow.replace(`${ANCESTRY}\n`, '')],
    ['the short SHA', workflow.replace(ANCESTRY, ANCESTRY.replace(RELAY_FACADE_HEAD, RELAY_FACADE_HEAD.slice(0, 8)))],
    ['a changed SHA', workflow.replace(ANCESTRY, ANCESTRY.replace(RELAY_FACADE_HEAD, `${RELAY_FACADE_HEAD.slice(0, 39)}0`))],
    ['the ancestry line after the source install', moved],
  ]) {
    assert.throws(() => assertHttpSdkSetup(text), label);
  }
});

test('http-mcp setup checks ignore cache examples in comments and require executable cache seeding', () => {
  const workflow = readWorkflow(HTTP_WORKFLOW);
  const lines = workflow.split('\n');
  const seedIndex = lines.findIndex((line) => line.trim().startsWith('npm cache add '));
  assert.ok(seedIndex >= 0, 'the fixture replaces the real cache seed command');
  const seed = lines[seedIndex];
  const withSeed = (replacement) => lines.map((line, index) => index === seedIndex ? replacement : line).join('\n');
  assert.throws(() => assertHttpSdkSetup(withSeed(`            # ${seed.trim()}`)));
  assert.throws(() => assertHttpSdkSetup(withSeed(`            : # ${seed.trim()}`)));
  assert.doesNotThrow(() => assertHttpSdkSetup(withSeed(`            # Example --cache "ignored"\n${seed}`)));
  assert.doesNotThrow(() => assertHttpSdkSetup(withSeed(`${seed} # Example --cache "ignored"`)));
  assert.doesNotThrow(() => assertHttpSdkSetup(withSeed(`            # Example: ${seed}\n${seed}`)));
  assert.doesNotThrow(() => assertHttpSdkSetup(workflow.replaceAll('$RUNNER_TEMP/http-mcp-npm-cache', '$RUNNER_TEMP/cache # fixture')));
});

const STDIO_WORKFLOW = 'stdio-mcp.yml';
/**
 * The SHA-256 of .github/workflows/stdio-mcp.yml. Provenance: written fresh in this PR from stdio's workflow tests; no carried source.
 * A change to the file must update this value in the same PR.
 */
const STDIO_WORKFLOW_SHA256 = '2a57e8c585ce2b91a22af0955759c79f1552d6c1990eb1c83f56f4d393c66204';

test('stdio keeps its recorded workflow digest and both path filters', async (t) => {
  const text = readWorkflow(STDIO_WORKFLOW);

  await t.test('the file\'s bytes are the recorded ones', () => {
    assert.equal(createHash('sha256').update(readFileSync(path.join(WORKFLOW_DIRECTORY, STDIO_WORKFLOW))).digest('hex'), STDIO_WORKFLOW_SHA256);
  });

  await t.test('both the pull-request and push filters hold the plugin folder, the workflow and the shared validation inputs', () => {
    for (const event of ['pull_request', 'push']) {
      assert.deepEqual([...pathFilter(text, event)].sort(), ['.github/workflows/stdio-mcp.yml', 'stdio-mcp/**', ...SHARED_INPUT_PATHS].sort(), event);
    }
  });
});

const LINT_WORKFLOW = 'lint.yml';
const LINT_VALIDATION = 'node scripts/ci/sdk-input.mjs --prepare stdio --candidate-dir "$RUNNER_TEMP/stdio-sdk-candidate"';

test('lint.yml runs on the pinned ubuntu-24.04 image, like the other plugin workflows that pin it', () => {
  const jobs = readWorkflow(LINT_WORKFLOW).split('\n').filter((line) => /^\s+runs-on:/.test(line));
  assert.deepEqual(jobs, ['    runs-on: ubuntu-24.04']);
});

test('public-gate.yml runs on the pinned ubuntu-24.04 image, like the other plugin workflows that pin it', () => {
  const jobs = readWorkflow(GATE_WORKFLOW).split('\n').filter((line) => /^\s+runs-on:/.test(line));
  assert.deepEqual(jobs, ['    runs-on: ubuntu-24.04']);
});

const candidateJobs = [STDIO_WORKFLOW, LINT_WORKFLOW];
const seed = 'for archive in kynesyslabs-dacs-0.1.0-alpha.1.tgz kynesyslabs-dacs-client-0.1.0-alpha.1.tgz kynesyslabs-dacs-node-0.1.0-alpha.1.tgz kynesyslabs-demosdk-4.0.34.tgz; do npm cache add "$RUNNER_TEMP/stdio-sdk-candidate/$archive" --cache "$RUNNER_TEMP/stdio-npm-cache"; done';
const stdioInstall = 'npm ci --ignore-scripts --no-audit --no-fund --prefer-offline --cache "$RUNNER_TEMP/stdio-npm-cache"';
const candidateSteps = file => stepsOf(readWorkflow(file));

test('stdio and lint pack the pinned SDK commit on Node 22.22.2 with npm 11.19.0, validate the archives, seed a fresh cache and install from it', () => {
  for (const file of candidateJobs) {
    const steps = candidateSteps(file);
    const setups = steps.flatMap((step, index) => step.includes('actions/setup-node@') ? [index] : []);
    const matrix = file === STDIO_WORKFLOW;
    assert.equal(setups.length, matrix ? 3 : 2);
    const [pack, restore] = setups.slice(-2);
    assert.equal(pack, matrix ? 2 : 1);
    assert.match(steps[pack], /node-version: "22\.22\.2"/);
    assert.ok(steps[restore].includes(matrix ? 'node-version: ${{ matrix.node-version }}' : 'node-version: "22.23.3"'));
    const commands = steps.slice(pack + 1, restore).map(commandOf);
    assert.deepEqual(commands.slice(0, 14), [
      'npm install -g npm@11.19.0 --no-audit --no-fund',
      'test "$(npm --version)" = "11.19.0"',
      'git init -q "$RUNNER_TEMP/stdio-sdk-source"',
      'git -C "$RUNNER_TEMP/stdio-sdk-source" fetch --depth 1 https://github.com/DACS-Agent-commerce/dacs-sdk.git 0bf0bf85289fe4ebfbe453cc890ea6b6a744d12f',
      'git -C "$RUNNER_TEMP/stdio-sdk-source" checkout -q --detach FETCH_HEAD',
      'test "$(git -C "$RUNNER_TEMP/stdio-sdk-source" rev-parse HEAD)" = "0bf0bf85289fe4ebfbe453cc890ea6b6a744d12f"',
      'cd "$RUNNER_TEMP/stdio-sdk-source" && npm ci --ignore-scripts --no-audit --no-fund',
      'cd "$RUNNER_TEMP/stdio-sdk-source" && test ! -e dist && test ! -e packages/dacs-node/dist && test ! -e packages/create-dacs-agent/dist && mkdir -p "$RUNNER_TEMP/stdio-sdk-candidate"',
      'cd "$RUNNER_TEMP/stdio-sdk-source" && npm run build',
      'cd "$RUNNER_TEMP/stdio-sdk-source" && npm run host:build',
      'cd "$RUNNER_TEMP/stdio-sdk-source" && npm run generator:build',
      'cd "$RUNNER_TEMP/stdio-sdk-source" && npm pack --ignore-scripts --json --pack-destination "$RUNNER_TEMP/stdio-sdk-candidate"',
      'cd "$RUNNER_TEMP/stdio-sdk-source" && npm pack --ignore-scripts --json --pack-destination "$RUNNER_TEMP/stdio-sdk-candidate" --workspace @kynesyslabs/dacs-client',
      'cd "$RUNNER_TEMP/stdio-sdk-source" && npm pack --ignore-scripts --json --pack-destination "$RUNNER_TEMP/stdio-sdk-candidate" --workspace @kynesyslabs/dacs-node',
    ]);
    const validation = matrix ? 'node ../scripts/ci/sdk-input.mjs --prepare stdio --candidate-dir "$RUNNER_TEMP/stdio-sdk-candidate"' : LINT_VALIDATION;
    assert.deepEqual(steps.slice(restore + 1, restore + 4).map(commandOf),
      [validation, seed, matrix ? stdioInstall : stdioInstall.replace('npm ci', 'npm ci --prefix stdio-mcp')]);
    for (const step of steps.slice(pack)) assert.doesNotMatch(step, /^\s*(?:if|continue-on-error):|\|\||set \+e/m);
  }
});

test('stdio and lint pack the published demosdk at each locked version before the archives are validated', () => {
  const versions = new Set(['stdio-mcp', 'stdio-mcp/buyer'].flatMap(dir => {
    const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, dir, 'package-lock.json')));
    return Object.entries(lock.packages).filter(([key]) => key.endsWith('node_modules/@kynesyslabs/demosdk')).map(([, r]) => r.version);
  }));
  assert.ok(versions.size);
  for (const file of candidateJobs) {
    const steps = candidateSteps(file);
    const start = stepIndex(steps, '--workspace @kynesyslabs/dacs-node') + 1;
    const restore = steps.findLastIndex(step => step.includes('actions/setup-node@'));
    assert.deepEqual(steps.slice(start, restore).map(commandOf), [...versions].map(version =>
      `npm pack @kynesyslabs/demosdk@${version} --silent --pack-destination "$RUNNER_TEMP/stdio-sdk-candidate"`));
    assert.ok(restore < stepIndex(steps, '--prepare stdio'));
  }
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
    for (const file of candidateJobs) {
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

test('lint validates the stdio and buyer archives, installs both from the seeded cache, builds stdio and runs both buyer test commands in order', () => {
  const text = readWorkflow(LINT_WORKFLOW);
  const steps = stepsOf(text);
  const validation = stepIndex(steps, LINT_VALIDATION);
  assert.deepEqual(steps.slice(validation).map(commandOf), [
    LINT_VALIDATION, seed,
    'npm ci --prefix stdio-mcp --ignore-scripts --no-audit --no-fund --prefer-offline --cache "$RUNNER_TEMP/stdio-npm-cache"',
    'node scripts/ci/sdk-input.mjs --prepare buyer --candidate-dir "$RUNNER_TEMP/stdio-sdk-candidate"',
    'npm ci --prefix stdio-mcp/buyer --ignore-scripts --no-audit --no-fund --prefer-offline --cache "$RUNNER_TEMP/stdio-npm-cache"',
    'npm run build --prefix stdio-mcp',
    'npm run test:buyer --prefix stdio-mcp',
    'DACS_BUYER_CANDIDATE_DIR="$RUNNER_TEMP/stdio-sdk-candidate" npm run test:buyer:installed --prefix stdio-mcp',
    'npm ci --prefix tools/lint --ignore-scripts',
    'npm run lint --prefix tools/lint',
  ]);

  const checkout = makeJobCheckout(({ editJson }) => editJson('stdio-mcp', 'package.json', (manifest) => { manifest.dependencies = { ...manifest.dependencies, '@kynesyslabs/demosdk': '^4.0.16' }; }));
  const { runs, npmCalls } = runSteps(checkout, text, steps.slice(validation));
  assert.equal(runs.length, 1, 'nothing runs after the validation');
  assert.equal(runs[0].status, 2, 'unverifiable is exit 2');
  assert.match(runs[0].stderr, /^sdk-input-unavailable: /);
  assert.equal(npmCalls, '');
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
