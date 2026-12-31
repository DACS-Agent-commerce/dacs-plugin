import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { dealOf, discover, readShard, shareOf } from '../../http-mcp/scripts/run-test-files.mjs';
import { candidateArchiveName, checkSdkInput } from '../../scripts/ci/sdk-input.mjs';
import { REDIRECT_DEADLINE_MS, delayedRedirect, malformedLocators, redirectCases } from '../lib/buyer-archive-cases.mjs';
import { createFetchPlan, makeBuyerArchiveBundle, makeTgz, withOneByteChanged } from '../lib/buyer-fetch-double.mjs';
import { REPO_ROOT, git, makeTempDir, makeTempRoot, sha256, walkFiles } from '../lib/gate-fixtures.mjs';
import {
  BUYER_ROOTS, CLIENT, CORE, DEMOSDK, FIXTURE_OWNER_LINES, FIXTURE_OWNER_LINE_HASHES, NODE, VERIFIER, WORKFLOW_DIRECTORY, approvalLine, approvalRecord, commandOf, digestStart, directoryOf, integrityOf, inventoryRoots,
  jobsOf, lockSdkPackage, lockedPackages, makeBuyerCheckout, makeJobCheckout, otherIntegrity, parseStep, readJson, readWorkflow, registryEntry, replaceOnce, runJob, runSteps, setApprovedPackages, stepsOf, withoutNetwork, workflows,
} from '../lib/workflow-fixtures.mjs';

const GATE_WORKFLOW = 'public-gate.yml';
const HTTP_WORKFLOW = 'http-mcp-tests.yml';
const SHARED_INPUT_PATHS = ['scripts/ci/**', 'package.json', 'package-lock.json'];
const HTTP_EXTRA_PATHS = ['.github/workflows/*.yml', '.github/workflows/*.yaml', '**/*.tgz', '**/*.tar', '**/*.tar.gz', 'stdio-mcp/package-lock.json'];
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
const HTTP_COMPLETE = 'node ../scripts/ci/package-check-candidate.mjs "$RUNNER_TEMP/http-mcp-sdk-candidate" "$RUNNER_TEMP/http-mcp-sdk-work/sdk-source"';
const HTTP_FOLDER = 'echo "archives=$RUNNER_TEMP/http-mcp-sdk-candidate" >> "$GITHUB_OUTPUT"';
const HTTP_SEED = seedInto('http-mcp-npm-cache', { prepare: 'http-mcp', folder: 'http-mcp' });
const HTTP_INSTALL = 'npm ci --ignore-scripts --omit=optional --no-audit --no-fund --prefer-offline --cache "$RUNNER_TEMP/http-mcp-npm-cache"';

const stepIndex = (steps, marker) => {
  const found = steps.map((step, index) => (step.includes(marker) ? index : -1)).filter((index) => index >= 0);
  assert.equal(found.length, 1, `exactly one step holds ${marker}`);
  return found[0];
};

/** The steps of the workflow `text` that use `action`. Fails when the split into steps misses one, so that no check over them passes unseen. */
function stepsUsing(text, action, file) {
  const uses = [...text.matchAll(/^\s*(?:- +)?uses:[ \t]+(\S+)@/gm)].filter((match) => match[1] === action).length;
  const steps = stepsOf(text).filter((step) => step.includes(`${action}@`));
  assert.equal(steps.length, uses, `${file}: found ${steps.length} of its ${uses} ${action} steps`);
  return steps;
}

test('every action is pinned by SHA, contents are read-only, checkouts keep no credentials, no job reads a secret and none uses pull_request_target', () => {
  const all = workflows();
  assert.ok(all.some(({ file }) => file === GATE_WORKFLOW));
  for (const { file, text } of all) {
    const uses = [...text.matchAll(/^\s*(?:- +)?uses:[ \t]+(.+)$/gm)].map((match) => match[1]);
    assert.ok(uses.length > 0, `${file} uses an action`);
    assert.equal([...text.matchAll(/\buses:/g)].length, uses.length, `${file}: an action reference is not on a line of its own`);
    for (const reference of uses) assert.match(reference, PINNED_ACTION, `${file}: ${reference}`);
    assert.match(text, /^permissions:\n {2}contents: read\n/m, file);
    assert.doesNotMatch(text, /:\s*write\b/, `${file} grants write access`);
    for (const step of stepsUsing(text, 'actions/checkout', file)) {
      assert.match(step, /^ {10}persist-credentials: false$/m, `${file}: a checkout keeps credentials`);
    }
    assert.doesNotMatch(text, /\bsecrets\b/, `${file} reads a secret`);
    assert.doesNotMatch(text, /pull_request_target/, file);
  }
});

/** Fails when a `setup-node` step of the workflow `text` can install anything but an exact Node release. */
function assertExactNodeReleases(text, file) {
  const matrixLines = [...text.matchAll(/^ {8}node-version:(.*)$/gm)].map((match) => match[1].trim());
  assert.ok(matrixLines.length <= 1, `${file}: more than one node-version matrix`);
  if (matrixLines.length > 0) assert.doesNotMatch(text, /^ {8}include:/m, `${file}: a matrix include can add a Node release`);
  for (const step of stepsUsing(text, 'actions/setup-node', file)) {
    if (/^ {10}node-version: \$\{\{ matrix\.node-version \}\}$/m.test(step)) {
      assert.match(matrixLines[0] ?? '', /^\[(?:'\d+\.\d+\.\d+'|"\d+\.\d+\.\d+")(?:, (?:'\d+\.\d+\.\d+'|"\d+\.\d+\.\d+"))*\]$/, `${file}: the node-version matrix is not exact releases`);
    } else {
      assert.match(step, /^ {10}node-version: "\d+\.\d+\.\d+"$/m, `${file}: node-version is not an exact release`);
    }
  }
}

test('every setup-node step installs an exact Node release, so a new release cannot change a run', () => {
  for (const { file, text } of workflows()) assertExactNodeReleases(text, file);
});

test('the Node release check reads every matrix and whole lines, and refuses a workflow whose steps it cannot find', () => {
  const workflow = (matrix, version) => ['jobs:', '  test:', '    strategy:', '      matrix:', ...matrix, '    steps:',
    '      - uses: actions/setup-node@0', '        with:', ...version, ''].join('\n');
  const fromMatrix = '          node-version: ${{ matrix.node-version }}';
  const exact = "        node-version: ['20.19.0', '22.23.3']";
  const check = (text) => () => assertExactNodeReleases(text, 'fixture.yml');
  for (const matrix of [exact, exact.replaceAll("'", '"')]) assert.doesNotThrow(check(workflow([matrix], [fromMatrix])));
  assert.throws(check(workflow([exact, '        include:', "          - node-version: '22'"], [fromMatrix])), /a matrix include can add a Node release/);
  assert.throws(check(workflow([exact, "        node-version: ['22']"], [fromMatrix])), /more than one node-version matrix/);
  assert.throws(check(workflow([exact], [`          # ${fromMatrix.trim()}`, '          node-version: 22'])), /node-version is not an exact release/);
  assert.throws(check(workflow(["        node-version: ['22']"], [fromMatrix])), /the node-version matrix is not exact releases/);
  assert.throws(check(workflow([exact], [fromMatrix]).replaceAll(/^ {6}- /gm, '        - ')), /found 0 of its 1 actions\/setup-node steps/);
  for (const key of ['-  uses:  ', '- uses:\t']) {
    const spaced = (version) => check(workflow([exact], [version]).replace('- uses: ', key));
    assert.doesNotThrow(spaced(fromMatrix));
    assert.throws(spaced('          node-version: 22'), /node-version is not an exact release/);
  }
  const flowStyle = ['    steps:', '      - { uses: actions/setup-node@0, with: { node-version: 22 } }', ''].join('\n');
  assert.throws(check(flowStyle), /found 1 of its 0 actions\/setup-node steps/);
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
    assert.ok(stepIndex(httpSteps, 'npm run test:shard') > validations[1]);
    const checkout = makeJobCheckout(({ editJson }) => editJson('http-mcp', 'package.json', (manifest) => { manifest.dependencies = { ...manifest.dependencies, '@kynesyslabs/demosdk': '^4.0.16' }; }));
    const { runs, npmCalls } = runSteps(checkout, http, httpSteps.slice(firstValidation));
    assert.equal(runs.length, 1, 'nothing runs after the validation');
    assert.equal(runs[0].status, 2, 'unverifiable is exit 2, apart from refused (1) and a failed test');
    assert.match(runs[0].stderr, /^sdk-input-unavailable: /);
    assert.equal(npmCalls, '');
  });

  await t.test('both the pull-request and push filters hold the plugin folder, the workflow, the shared validation inputs, the other workflows, committed archives and the lock file that the SDK step reads', () => {
    for (const event of ['pull_request', 'push']) {
      const filter = pathFilter(http, event);
      assert.deepEqual([...filter].sort(), ['.github/workflows/http-mcp-tests.yml', 'http-mcp/**', ...SHARED_INPUT_PATHS, ...HTTP_EXTRA_PATHS].sort(), event);
    }
  });
});

/**
 * Asserts the web jobs' order. The archive job: the packing Node release and the archive script, the release of the suites, the SDK's own relay tests,
 * the remaining archives and, last, the cache entry of this run. Each shard, which waits for that job: the release of the plugin installs and its npm, the restored
 * archives, their validation, the cache seed and the install that reads the seeded cache. Nothing else packs, seeds or fetches the SDK.
 */
function assertHttpSdkSetup(workflow) {
  const { sdk, 'web-tests': shard } = jobsOf(workflow);
  const [packing, testing] = [sdk, shard].map(stepsOf);
  const all = stepsOf(workflow);
  const only = (steps, command) => {
    assert.equal(indicesOf(all, (candidate) => candidate === command).length, 1, `exactly one step runs ${command}`);
    return indicesOf(steps, (candidate) => candidate === command)[0] ?? assert.fail(`another job runs ${command}`);
  };
  const setupsOf = (steps) => steps.flatMap((step, index) => (step.includes('actions/setup-node@') ? [index] : []));
  const inOrder = (steps, order, what) => {
    assert.deepEqual(order, [...order].sort((first, second) => first - second), what);
    for (const index of order) assert.doesNotMatch(steps[index], /^\s*(?:if|continue-on-error|restore-keys):|\|\||set \+e/m, 'no step of the setup is skipped or tolerated');
  };

  const setups = setupsOf(packing);
  assert.equal(setups.length, 2);
  assert.match(packing[setups[0]], /node-version: "22\.22\.2"/, 'the archives are packed on the release the pin names');
  assert.match(packing[setups[1]], /node-version: "22\.23\.3"/);
  const handOver = stepIndex(packing, 'actions/cache@');
  assert.equal(handOver, packing.length - 1, 'the cache step comes last, so nothing is restored before packing');
  inOrder(packing, [setups[0], only(packing, HTTP_PACK), setups[1], stepIndex(packing, 'name: Run the pinned SDK relay authorization tests'), only(packing, HTTP_COMPLETE), handOver], 'the archives are packed, tested and completed before the shards get them');

  assert.match(shard, /^ {4}needs: sdk$/m, 'a shard waits for the archives');
  const testSetups = setupsOf(testing);
  assert.equal(testSetups.length, 1);
  assert.match(testing[testSetups[0]], /node-version: "22\.23\.3"/);
  const npmStep = stepIndex(testing, 'npm install --global npm@10.9.9');
  assert.match(testing[npmStep], /test "\$\(node -v\)" = "v22\.23\.3"[\s\S]*npm -v.*10\.9\.9[\s\S]*test "\$\(npm -v\)" = "10\.9\.9"/, 'the plugin installs use npm 10.9.9');
  const restore = stepIndex(testing, 'actions/cache@');
  const validation = only(testing, HTTP_VALIDATION);
  assert.equal(validation, restore + 1, 'the check follows the restore');
  inOrder(testing, [testSetups[0], npmStep, restore, validation, only(testing, HTTP_SEED), only(testing, HTTP_INSTALL)], 'the archives are restored, validated and seeded before the install');

  for (const [steps, cache] of [[packing, handOver], [testing, restore]]) {
    assert.equal(setting(steps[cache], 'key'), 'http-mcp-sdk-${{ github.run_id }}', 'the archives belong to this run alone');
    assert.equal(setting(steps[cache], 'path'), '${{ steps.sdk.outputs.archives }}');
    assert.ok(indicesOf(steps, (command) => command === HTTP_FOLDER)[0] < cache, 'the folder is named first');
  }
  assert.equal(setting(testing[restore], 'fail-on-cache-miss'), 'true');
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
  const refused = (id, from, to, what) => assert.throws(() => assertHttpSdkSetup(editJob(workflow, id, from, to)), assert.AssertionError, `${id}: ${what}`);
  const [cacheStep] = /^ {6}- uses: actions\/cache@.+\n {8}with:\n(?: {10}.+\n)+/m.exec(jobsOf(workflow).sdk);
  refused('sdk', '    steps:\n', `    steps:\n${cacheStep}`, 'archives restored before packing');
  refused('sdk', '${{ github.run_id }}', "${{ hashFiles('http-mcp/package-lock.json') }}", 'archives of another run');
  refused('sdk', `        run: ${HTTP_COMPLETE}\n`, `        run: ${HTTP_COMPLETE} || true\n`, 'tolerated missing archives');
  refused('web-tests', '    needs: sdk\n', '', 'no wait for the archives');
  refused('web-tests', '          fail-on-cache-miss: true\n', '', 'missing files are tolerated');
  refused('web-tests', `        run: ${HTTP_VALIDATION}\n`, '        run: true\n', 'no check of the shared files');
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

/** Asserts that each shard prepares the seller's SDK before the test user is set up, gives it to that user and names it to the tests. */
function assertSellerSdk(workflow) {
  const steps = stepsOf(jobsOf(workflow)['web-tests']);
  const build = steps.map(commandOf).indexOf('node ../scripts/ci/seller-sdk.mjs "$RUNNER_TEMP/http-mcp-seller-sdk" "${{ matrix.shard }}" 4');
  const [user, run] = [stepIndex(steps, 'name: Prepare the test user'), stepIndex(steps, 'npm run test:shard')];
  assert.ok(build >= 0 && build < user && user < run, 'built, handed to the test user, tested');
  assert.doesNotMatch(steps[build], /^\s*(?:if|continue-on-error):/m, 'the step itself decides which shard needs the seller');
  assert.match(steps[user], /^ {10}if \[ -d "\$RUNNER_TEMP\/http-mcp-seller-sdk" \]; then chown -R 1001:1001 "\$RUNNER_TEMP\/http-mcp-seller-sdk"; fi$/m);
  assert.match(steps[run], /^ {12}export DACS_SDK_SOURCE_DIR="\$RUNNER_TEMP\/http-mcp-seller-sdk"$/m);
}

test('the shard with the real-seller tests builds the public SDK at the commit of the lock, and those tests fail in CI without it', () => {
  const workflow = readWorkflow(HTTP_WORKFLOW);
  assertSellerSdk(workflow);
  for (const [what, from, to] of [['no build', 'node ../scripts/ci/seller-sdk.mjs', 'true # node ../scripts/ci/seller-sdk.mjs'], ['another shard count', '"${{ matrix.shard }}" 4', '"${{ matrix.shard }}" 3'],
    ['no folder for the tests', '            export DACS_SDK_SOURCE_DIR', '            # export DACS_SDK_SOURCE_DIR']]) assert.throws(() => assertSellerSdk(editJob(workflow, 'web-tests', from, to)), assert.AssertionError, what);

  const script = readFileSync(path.join(REPO_ROOT, 'scripts', 'ci', 'seller-sdk.mjs'), 'utf8');
  assert.doesNotMatch(script, /\b[0-9a-f]{40}\b/, 'the script names no commit of its own');
  const order = ["run('git', 'fetch', '-q', '--depth', '1', SDK_REPOSITORY, commit);", "run('git', 'checkout', '-q', '--detach', commit);", "run('npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund');", "run('npm', 'rebuild', 'better-sqlite3');", "for (const script of ['build', 'host:build'])"].map((line) => script.indexOf(line));
  assert.ok(order[0] > script.indexOf('dacsSdkSourceCommit: commit') && order.every((at, index) => at > (order[index - 1] ?? 0)), 'the commit of the lock is fetched, installed and built');

  const file = 'test/start-to-delivery-seller.test.mjs', all = discover(path.join(REPO_ROOT, 'http-mcp'), 'test', true);
  assert.equal([1, 2, 3, 4].filter((index) => dealOf(all, { index, count: 4 }).includes(file)).length, 1, 'one shard runs the file');
  const helper = readFileSync(path.join(REPO_ROOT, 'http-mcp', 'test', 'helpers', 'real-seller.mjs'), 'utf8');
  assert.match(helper, /^export const SELLER_SKIP = process\.env\[SOURCE_DIR_ENV\] \|\| process\.env\.CI \? false : /m, 'without a checkout the tests are skipped, but not in CI');
  assert.match(helper, /^export const \{ dacsSdkSourceCommit: SELLER_COMMIT \} = /m, 'the tests want the commit of the lock');
});

const cachedInstall = (cache) => `npm ci --ignore-scripts --no-audit --no-fund --prefer-offline --cache "$RUNNER_TEMP/${cache}"`;

const STDIO_WORKFLOW = 'stdio-mcp.yml';
const STDIO_VALIDATION = 'node ../scripts/ci/sdk-input.mjs --prepare stdio --candidate-dir "$RUNNER_TEMP/stdio-sdk-candidate"';
/**
 * The SHA-256 of .github/workflows/stdio-mcp.yml. Provenance: written fresh in this PR from stdio's workflow tests; no carried source.
 * A change to the file must update this value in the same PR.
 */
const STDIO_WORKFLOW_SHA256 = '3f6408ea5e39c531535de6a18b5fd153a72cfa4ac247797b68123db956d3d88d';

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

/** The two jobs of stdio-buyer.yml that install and test, and the condition of the last job, which reads their results. */
const BUYER_INSTALL_JOBS = ['buyer-tests', 'buyer-installed'];
const LAST_JOB_CONDITION = '    if: always()\n';
const setting = (step, name) => step?.match(new RegExp(`^ {10}${name}: (.+)$`, 'm'))?.[1];

/** Asserts that a job checks the shared files against the locks before its first install, installs both roots and builds stdio. Returns its steps after the build. */
function assertBuyerPreparation(archiveSteps, job) {
  const steps = stepsOf(job);
  assert.match(job, /^ {4}needs: sdk$/m, 'the job waits for the archives');
  assert.equal(commandOf(archiveSteps.at(-1)), ARCHIVE_COMMAND);

  const caches = [archiveSteps.at(-2), steps.find((step) => step.includes('actions/cache@'))];
  assert.ok(caches.every((step) => step?.includes('actions/cache@')), 'both jobs use the cache');
  assert.equal(setting(caches[0], 'key'), setting(caches[1], 'key'));
  assert.equal(setting(caches[0], 'path'), setting(caches[1], 'path'));
  for (const input of [ARCHIVE_SCRIPT, 'scripts/ci/sdk-required-commits.json', 'http-mcp/package-lock.json', 'stdio-mcp/package-lock.json', 'stdio-mcp/buyer/package-lock.json']) assert.ok(setting(caches[0], 'key').includes(`'${input}'`), `the key covers ${input}`);
  assert.equal(setting(caches[1], 'fail-on-cache-miss'), 'true');

  const restore = steps.indexOf(caches[1]);
  assert.equal(commandOf(steps[restore + 1]), BUYER_VALIDATION, 'the check follows the restore');
  assert.ok(steps.slice(0, restore).every((step) => !/\bnpm (?:ci|install|cache|run|pack)\b/.test(step)), 'no npm command runs before the check');
  assert.equal(commandOf(steps[restore + 2]), seedInto('stdio-buyer-npm-cache', { prepare: 'buyer' }));
  for (const index of [restore + 3, restore + 4]) assert.equal(commandOf(steps[index]), cachedInstall('stdio-buyer-npm-cache'));
  assert.match(steps[restore + 4], /working-directory: stdio-mcp\/buyer/);
  assert.equal(commandOf(steps[restore + 5]), 'npm run build', 'the suite gets the compiled stdio files');
  return steps.slice(restore + 6);
}

/** Asserts that the buyer tests run once for each shard from 1 to the count that their command names. Returns the arguments of the shards. */
function assertBuyerShards(text) {
  const job = jobsOf(text)['buyer-tests'];
  const [, count] = /^ {6}- run: npm run test:buyer:expected -- --shard \$\{\{ matrix\.shard \}\}\/(\d+)$/m.exec(job) ?? [];
  assert.ok(count, 'the command gets its shard from the matrix and names the count');
  const [, listed] = /^ {4}strategy:\n {6}fail-fast: false\n {6}matrix:\n {8}shard: \[(.+)\]\n {4}\S/m.exec(job) ?? [];
  assert.deepEqual(listed?.split(', '), Array.from({ length: Number(count) }, (_, index) => String(index + 1)), 'the matrix holds each shard once and nothing else');
  return listed.split(', ').map((index) => readShard(`${index}/${count}`));
}

/** Asserts that the last job is called `buyer`, always runs, waits for every other job, checks nothing out, and passes only when each of them says success. */
function assertBuyerResult(text) {
  const jobs = jobsOf(text);
  const others = Object.keys(jobs).slice(0, -1);
  assert.equal(Object.keys(jobs).at(-1), 'buyer', 'the job that reads the results is the last one');
  assert.ok(jobs.buyer.startsWith(`  buyer:\n    name: buyer\n    needs: [${others.join(', ')}]\n${LAST_JOB_CONDITION}    runs-on: ubuntu-24.04\n`), 'it needs every other job and always runs');
  const steps = stepsOf(jobs.buyer).map(parseStep);
  assert.deepEqual(steps.map((step) => Object.keys(step).sort()), [['env', 'run', 'with']], 'its one step is a command with an environment');
  const [{ run, env }] = steps;
  assert.doesNotMatch(run, /\$\{\{/, 'the results come through the environment');
  const sources = Object.entries(env).map(([name, value]) => [name, /^\$\{\{ needs\.([\w-]+)\.result \}\}$/.exec(value)?.[1]]);
  assert.deepEqual(sources.map(([, id]) => id), others, 'one variable for the result of each job');
  const statusOf = (results) => spawnSync('/bin/bash', ['-e', '-c', run], { encoding: 'utf8', env: Object.fromEntries(sources.map(([name, id]) => [name, results[id] ?? 'success'])) }).status;
  assert.equal(statusOf({}), 0, 'every job succeeded');
  for (const id of others) for (const result of ['failure', 'cancelled', 'skipped', '']) assert.equal(statusOf({ [id]: result }), 1, `${id}: ${result || 'no result'}`);
}

/**
 * Asserts that one job prepares the archives, that each job which installs checks the shared files against the locks before its first install and
 * builds stdio, that the shards then run the buyer tests and the other job the installed and floor tests, and that the last job reads every result.
 */
function assertBuyerSetup(text) {
  const jobs = jobsOf(text);
  assert.deepEqual(Object.keys(jobs), ['sdk', ...BUYER_INSTALL_JOBS, 'buyer'], 'the archive job, the two jobs that wait for it, and the last job');
  const [shard, installed] = BUYER_INSTALL_JOBS.map((id) => assertBuyerPreparation(stepsOf(jobs.sdk), jobs[id]));
  assertBuyerShards(text);
  assert.equal(shard.length, 1, 'a shard ends with the buyer tests');
  assert.equal(setting(shard[0], 'TMPDIR'), '${{ runner.temp }}', 'the results file has a folder');
  assert.match(installed[0], /^ {8}run: npm run test:buyer:installed$/m);
  assert.equal(commandOf(installed[1]), 'npm run test:thin-plugin', 'thin-plugin tests run on Node 22.23.3 after buyer:installed');
  assert.equal(setting(installed[2], 'node-version'), '"20.19.0"');
  assert.deepEqual(installed.slice(3).map(commandOf), ['node --test buyer/test/installed/purchase-floor.test.mjs buyer/test/installed/store-floor.test.mjs', 'npm run test:buyer:floor'], 'the floor tests run last, on Node 20.19.0');
  assertBuyerResult(text);
  // The condition of the last job is the one exception; assertBuyerResult fixes its place.
  const conditional = text.replace(jobs.buyer, () => jobs.buyer.replace(LAST_JOB_CONDITION, ''));
  assert.doesNotMatch(conditional, /^\s*(?:- )?(?:if|continue-on-error|restore-keys):|\|\||set \+e/m, 'nothing is skipped, tolerated or restored under another key, except that the last job always runs');
}

/** The workflow with `from`, which must be there, replaced by `to` in the job `id`. */
const editJob = (text, id, from, to) => {
  const job = jobsOf(text)[id];
  assert.ok(job.includes(from), `${id} holds ${from}`);
  return text.replace(job, () => job.replace(from, () => to));
};

test('stdio-buyer.yml shares the pinned SDK archives, checks them before any install, and runs both buyer suites without a skipped or tolerated step', () => {
  const text = readWorkflow(BUYER_WORKFLOW);
  assertBuyerSetup(text);
  const refused = (id, from, to, what) => assert.throws(() => assertBuyerSetup(editJob(text, id, from, to)), assert.AssertionError, `${id}: ${what}`);
  for (const id of BUYER_INSTALL_JOBS) {
    refused(id, `      - run: ${BUYER_VALIDATION}\n`, '', 'no check of the shared files');
    refused(id, '          fail-on-cache-miss: true\n', '', 'missing files are tolerated');
    refused(id, "'scripts/ci/sdk-archives.mjs', ", '', 'a key without the pin');
    refused(id, '    needs: sdk\n', '', 'no wait for the archives');
    refused(id, '      - run: npm run build\n', '', 'no build before the suite');
    refused(id, '    runs-on: ubuntu-24.04\n', `    runs-on: ubuntu-24.04\n${LAST_JOB_CONDITION}`, 'a condition');
  }
  assert.throws(() => assertBuyerSetup(text.replaceAll("'scripts/ci/sdk-archives.mjs', ", '')), 'no key with the pin');
  refused('buyer-tests', '      - run: npm run test:buyer:expected -- --shard ${{ matrix.shard }}/6\n', '', 'no buyer suite');
  refused('buyer-tests', 'npm run test:buyer:expected', 'npm run test:buyer', 'a suite without the list of expected failures');
  refused('buyer-tests', '/6\n', '/6 || true\n', 'a tolerated failure');
  refused('buyer-installed', '        run: npm run test:buyer:installed', '        run: npm run test:buyer:installed || true', 'a tolerated failure');
  refused('buyer-installed', '        run: npm run test:buyer:installed', '        if: always()\n        run: npm run test:buyer:installed', 'a conditional step');
  refused('buyer-installed', '      - run: npm run test:thin-plugin\n', '', 'no thin-plugin tests');
  refused('buyer-installed', '      - run: npm run test:buyer:floor\n', '', 'no floor tests');
  refused('buyer-installed', 'node-version: "20.19.0"', 'node-version: "22.23.3"', 'floor tests on another Node');
  const expectedPaths = [
    '.github/workflows/stdio-buyer.yml', 'http-mcp/src/mcp/bounded-json.mjs', 'http-mcp/src/mcp/seller-content.mjs',
    'http-mcp/scripts/run-test-files.mjs', 'http-mcp/package-lock.json', 'stdio-mcp/**', ...SHARED_INPUT_PATHS,
  ].sort();
  for (const event of ['pull_request', 'push']) {
    assert.deepEqual([...pathFilter(text, event)].sort(), expectedPaths, event);
  }
  assert.match(text, /^ {2}push:\n {4}branches: \[main, phase0-completion\]\n {4}paths:\n/m);
  assert.match(text, /^concurrency:\n {2}#[^\n]*\n {2}group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: true\n/m);
});

test('the matrix of stdio-buyer.yml holds the shards 1 to n of its command, and every buyer test file runs in exactly one of them', () => {
  const text = readWorkflow(BUYER_WORKFLOW);
  const shards = assertBuyerShards(text);
  const stdio = path.join(REPO_ROOT, 'stdio-mcp');
  const pattern = 'buyer/test/buyer/*.test.mjs';
  const { 'test:buyer:expected': script } = readJson(path.join(stdio, 'package.json')).scripts;
  assert.ok(script.endsWith(` ${pattern}`) && !script.includes('--shard'), 'the command itself names the whole folder');
  const files = readdirSync(path.join(stdio, path.dirname(pattern))).filter((name) => name.endsWith('.test.mjs')).map((name) => `${path.dirname(pattern)}/${name}`);
  const shares = shards.map((shard) => shareOf(files, shard));
  assert.ok(shares.every((share) => share.length > 0));
  assert.deepEqual(shares.flat().sort(), [...files].sort(), 'every file is in one shard, and in no second one');
  const holderOf = (name) => shares.findIndex((share) => share.includes(`${path.dirname(pattern)}/${name}.test.mjs`));
  assert.notEqual(holderOf('signer'), holderOf('factory-start'), 'the two longest files run side by side');

  const matrix = '        shard: [1, 2, 3, 4, 5, 6]\n';
  for (const [what, from, to] of [
    ['a dropped shard', matrix, '        shard: [1, 2, 3, 4, 5]\n'], ['a shard twice', matrix, '        shard: [1, 2, 3, 4, 5, 5]\n'], ['a shard twice beside the others', matrix, '        shard: [1, 2, 3, 4, 5, 6, 6]\n'],
    ['a shard too many', matrix, '        shard: [1, 2, 3, 4, 5, 6, 7]\n'], ['an excluded shard', matrix, `${matrix}        exclude: [{ shard: 2 }]\n`], ['another count in the command', '/6\n', '/7\n'],
    ['a fixed shard', '${{ matrix.shard }}/6', '1/6'], ['no shard', ' -- --shard ${{ matrix.shard }}/6', ''], ['a shard that stops the other', 'fail-fast: false', 'fail-fast: true'],
  ]) assert.throws(() => assertBuyerShards(editJob(text, 'buyer-tests', from, to)), assert.AssertionError, what);
});

test('the last job of stdio-buyer.yml is called buyer, always runs, needs every other job and passes only when each says success', () => {
  const text = readWorkflow(BUYER_WORKFLOW);
  assertBuyerResult(text);
  const command = 'test "$SDK $TESTS $INSTALLED" = "success success success"';
  for (const [what, from, to] of [
    ['skipped shards pass', command, 'test "$SDK $INSTALLED" = "success success" && [[ "$TESTS" = success || "$TESTS" = skipped ]]'],
    ['cancelled shards pass', command, 'test "$SDK $INSTALLED" = "success success" && test "$TESTS" != failure && test "$TESTS" != skipped'],
    ['a result that is not read', command, 'test "$SDK $TESTS" = "success success"'],
    ['a job that is not needed', 'needs: [sdk, buyer-tests, buyer-installed]', 'needs: [sdk, buyer-tests]'],
    ['one job read twice', 'needs.buyer-installed.result', 'needs.buyer-tests.result'],
    ['no condition', LAST_JOB_CONDITION, ''],
    ['another condition', LAST_JOB_CONDITION, '    if: success()\n'],
    ['another name', '    name: buyer\n', '    name: buyer result\n'],
    ['a result put into the command', '"$SDK $TESTS', '"$SDK ${{ needs.buyer-tests.result }}'],
    ['a checkout', '    steps:\n', '    steps:\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n'],
  ]) assert.throws(() => assertBuyerResult(editJob(text, 'buyer', from, to)), assert.AssertionError, what);
  const added = editJob(text, 'buyer-installed', '  buyer-installed:\n', '  buyer-more:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: exit 1\n  buyer-installed:\n');
  assert.throws(() => assertBuyerResult(added), assert.AssertionError, 'a new job that the last one does not need');
});

test('sdk-archives.mjs names one full SDK commit, and refuses restored files that do not match the locks instead of using or rebuilding them', () => {
  assert.equal([...archiveScript().matchAll(/\b[0-9a-f]{40}\b/g)].length, 1);
  const directory = makeTempRoot('sdk-archives-');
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
    { file: HTTP_WORKFLOW, installs: ['web-tests'], up: '../', folder: 'http-mcp', cache: 'http-mcp-npm-cache', prepare: 'http-mcp' },
    { file: STDIO_WORKFLOW, up: '../', folder: 'stdio', cache: 'stdio-npm-cache', prepare: 'stdio' },
    { file: LINT_WORKFLOW, up: '', folder: 'stdio', cache: 'stdio-npm-cache', prepare: 'stdio' },
    { file: BUYER_WORKFLOW, installs: BUYER_INSTALL_JOBS, up: '../', packUp: '', folder: 'stdio', cache: 'stdio-buyer-npm-cache', prepare: 'buyer' },
  ];
  // The import checker validates the archives and seeds its own cache, so its job only packs them; its steps are fixed below.
  assert.deepEqual([...jobs.map(({ file }) => file), IMPORT_WORKFLOW].sort(), workflows().filter(({ text }) => text.includes('sdk-candidate')).map(({ file }) => file), 'every workflow that installs the SDK');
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
  // A workflow with several jobs that install is read once for each of them, together with the job that packs the archives.
  const textsOf = ({ file, installs }) => {
    const whole = readWorkflow(file);
    if (!installs) return [whole];
    const parts = jobsOf(whole);
    assert.deepEqual(Object.keys(parts).filter((id) => /\bnpm ci\b/.test(parts[id])), installs, `${file}: every job that installs`);
    return installs.map((id) => parts.sdk + parts[id]);
  };
  for (const [job, text] of jobs.flatMap((entry) => textsOf(entry).map((part) => [entry, part]))) {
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
  for (const file of [...CANDIDATE_JOBS, BUYER_WORKFLOW, IMPORT_WORKFLOW]) assert.deepEqual([...names(file)].filter((name) => http.has(name)), [], file);
  assert.doesNotMatch(readWorkflow(HTTP_WORKFLOW), /stdio-sdk-archives/);
});

const IMPORT_WORKFLOW = 'import-check.yml';
const ARCHIVES_WORKFLOW = 'buyer-archives.yml';
const BUYER_JOBS = ['buyer', 'buyer-floor'];
const RUN_ROOT = '$DACS_IMPORT_CHECK_RUN_ROOT';
const checkoutOf = (ref) => ({ env: {}, uses: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1', with: { ref, 'persist-credentials': 'false' } });
const WRAPPER_COMMANDS = ['prepare --plugin http-mcp', 'prepare --plugin stdio', 'check --plugin http-mcp', 'check --plugin stdio'].map((command) => `node scripts/ci/import-check.mjs ${command}`);
const notCovered = (packages) => [...packages].sort((a, b) => (a.name < b.name ? -1 : 1)).map(({ name, version }) => `${quoted(name)} ${version}: not covered by the owner's approval`);
const VERIFY_COMMAND = `node ${VERIFIER} --approval-record "$RUNNER_TEMP/buyer-approval.json" --repo "$GITHUB_WORKSPACE" --candidate-dir "$DACS_BUYER_CANDIDATE_DIR"`;
const BUYER_SDK_INPUT = 'node scripts/ci/sdk-input.mjs --prepare buyer --candidate-dir "$DACS_BUYER_CANDIDATE_DIR"';
const BUYER_SEED = 'node scripts/ci/seed-sdk-cache.mjs buyer "$DACS_BUYER_CANDIDATE_DIR" "$RUNNER_TEMP/buyer-npm-cache"';
const VERIFY_STEP = 'Verify the SDK archives';
const parsedSteps = (job) => stepsOf(job).map(parseStep);
const quoted = (name) => JSON.stringify(name);

/** Runs one buyer job of the committed workflow in `checkout` with `record` (a value, or the text itself) as the repository variable, and without a network. */
async function runBuyerJob(job, checkout, record) {
  const network = withoutNetwork();
  const vars = record === undefined ? {} : { DACS_BUYER_APPROVAL_RECORD: typeof record === 'string' ? record : JSON.stringify(record) };
  const run = await runJob(readWorkflow(ARCHIVES_WORKFLOW), job, checkout, { vars, before: (step) => (step.name === VERIFY_STEP ? network.env : {}) });
  return { ...run, verify: run.step(VERIFY_STEP), requests: network.requests() };
}

/** Asserts that the verify step of `run` ended the job with `status` and printed exactly `lines`: no request, no output on stdout, and none of the later steps. */
function assertStopped(run, status, lines, label) {
  assert.deepEqual([run.verify.status, run.verify.stderr, run.verify.stdout], [status, lines.map((line) => `${line}\n`).join(''), ''], label);
  const after = run.steps.slice(run.steps.findIndex((step) => step.name === VERIFY_STEP) + 1);
  assert.ok(after.length > 0 && after.every(({ outcome }) => outcome === 'skipped'), 'nothing runs after the verify step');
  assert.deepEqual([run.npmCalls, run.requests, run.conclusion], ['', [], 'failure']);
}

/** Runs both buyer jobs side by side in `checkout` and asserts that each stopped with `status` and `lines`. */
async function bothJobsStop(checkout, record, status, lines, label) {
  for (const run of await Promise.all(BUYER_JOBS.map((job) => runBuyerJob(job, checkout, record)))) assertStopped(run, status, lines, label);
}

let unchanged;
/** The buyer checkout with the committed locks, made once: no job that stops at the verify step writes to it. */
const unchangedCheckout = () => (unchanged ??= makeBuyerCheckout());

/** Runs `record` (default: the one that agrees with the locks, changed by `edit`) through both buyer jobs and asserts one refusal in both. */
async function refusesInBothJobs({ plant, edit = (record) => record, record, status, lines }) {
  const checkout = plant ? makeBuyerCheckout(plant) : unchangedCheckout();
  const agreed = record ?? approvalRecord(checkout);
  const given = edit(agreed) ?? agreed;
  const expected = typeof lines === 'function' ? lines(checkout) : lines;
  assert.ok(!expected.some((line) => line.includes("not covered by the owner's approval")), 'a refusal is told apart from the coverage stop');
  await bothJobsStop(checkout, given, status, expected);
}

const place = (where, version, integrity) => `${where} ${version} ${digestStart(integrity)}`;
const sameVersion = (name, version, first, second) => `${quoted(name)} ${version}: same version, different archive: ${place(first[0], version, first[1])}, ${place(second[0], version, second[1])}`;
const otherVersion = (name, first, second) => `${quoted(name)} ${first[1]}: different version: ${place(...first)}, ${place(...second)}`;
const otherAddress = (name, root) => `${quoted(name)}: not the registry address of its own package in ${root}/package-lock.json`;
const [STDIO_LOCK, BUYER_LOCK] = BUYER_ROOTS.map((root) => `${root}/package-lock.json`);
const HTTP_LOCK = 'http-mcp/package-lock.json';
const RECORD = 'the approval record';
const OTHER_VERSION = '9.9.9-fixture.1';
const lineOf = (record, name) => record.packages.find((line) => line.name === name);
const committedCore = () => readJson(path.join(REPO_ROOT, HTTP_LOCK)).packages[`node_modules/${CORE}`];
const committed = (name) => readJson(path.join(REPO_ROOT, STDIO_LOCK)).packages[`node_modules/${name}`];
const editEntry = (editJson, root, name, edit) => editJson(root, 'package-lock.json', (lock) => edit(lock.packages[`node_modules/${name}`]));

test('import-check prepares both plugins and the buyer when present; all three jobs validate SDK input before npm; wrapper calls share one identity, checker suite runs in the prepared stdio path, reports upload under exact names, buyer roots match dependency-roots.json, and the floor refusal step is unverifiable on 20.19.0', { concurrency: 4 }, async (t) => {
  const running = [];
  const subtest = (name, run) => running.push(t.test(name, run));
  const [text, buyerText] = [IMPORT_WORKFLOW, ARCHIVES_WORKFLOW].map(readWorkflow);
  const jobs = { ...jobsOf(text), ...jobsOf(buyerText) };
  const roots = JSON.parse(readFileSync(path.join(REPO_ROOT, 'scripts', 'ci', 'dependency-roots.json'), 'utf8')).roots;

  subtest('import-check runs on every pull request and push, the two buyer jobs start only by hand, all on the pinned image with time limits, from the triggering commit, and the buyer file names no archive recipe of the test workflows', () => {
    const expected = { 'import-check': ['import-check', 40], buyer: ['buyer archives', 45], 'buyer-floor': ['buyer-floor', 25] };
    const assertShape = (workflow, name, triggers, ids, ref) => {
      const code = workflow.replaceAll(/^ *#.*\n/gm, '');
      assert.equal(code.slice(0, code.indexOf('\njobs:\n')), `name: ${name}\n\non:\n${triggers.map((trigger) => `  ${trigger}:\n`).join('')}\npermissions:\n  contents: read\n`);
      const found = jobsOf(workflow);
      assert.deepEqual(Object.keys(found), ids);
      for (const [id, job] of Object.entries(found)) {
        const [shown, timeout] = expected[id];
        assert.match(job, new RegExp(`^ {2}${id}:\\n {4}name: ${shown}\\n {4}runs-on: ubuntu-24\\.04\\n {4}timeout-minutes: ${timeout}\\n`));
        assert.deepEqual(parsedSteps(job)[0], checkoutOf(ref), id);
        assert.doesNotMatch(job, /continue-on-error|defaults:|^ {4}(?:if|needs):/m, id);
      }
    };
    const assertImport = (workflow) => assertShape(workflow, 'import-check', ['pull_request', 'push'], ['import-check'], HEAD_COMMIT_EXPRESSION);
    const assertBuyers = (workflow) => {
      assertShape(workflow, 'buyer-archives', ['workflow_dispatch'], BUYER_JOBS, '${{ github.sha }}');
      assert.doesNotMatch(workflow, /^\s*(?:- )?if:/m, 'no job or step is conditional');
    };
    assertImport(text);
    assertBuyers(buyerText);
    for (const [id, [, timeout]] of Object.entries(expected)) {
      const [whole, assertWhole] = id === 'import-check' ? [text, assertImport] : [buyerText, assertBuyers];
      const withoutLimit = whole.replace(jobs[id], jobs[id].replace(`    timeout-minutes: ${timeout}\n`, ''));
      assert.notEqual(withoutLimit, whole);
      assert.throws(() => assertWhole(withoutLimit), `${id}: a job without a time limit is refused`);
    }
    for (const trigger of ['pull_request', 'push']) {
      assert.throws(() => assertImport(text.replace(`  ${trigger}:\n`, '')), `import-check without ${trigger}`);
      assert.throws(() => assertImport(text.replace(`  ${trigger}:\n`, `  ${trigger}:\n    branches: [main]\n`)), `import-check with a filter on ${trigger}`);
      assert.throws(() => assertBuyers(buyerText.replace('  workflow_dispatch:\n', `  workflow_dispatch:\n  ${trigger}:\n`)), `the buyer jobs with ${trigger}`);
    }
    for (const line of ['    if: github.event_name != \'pull_request\'\n', '    continue-on-error: true\n']) {
      assert.throws(() => assertBuyers(buyerText.replace('    runs-on:', () => `${line}    runs-on:`)), `a buyer job with ${line.trim()}`);
    }
    for (const line of ['        if: always()\n', '        continue-on-error: true\n']) {
      assert.throws(() => assertBuyers(buyerText.replace('        run: node', () => `${line}        run: node`)), `a buyer step with ${line.trim()}`);
    }
    assert.doesNotMatch(buyerText, /sdk-archives\.mjs|stdio-sdk-archives-|stdio-sdk-candidate|stdio-buyer-npm-cache/);
    for (const workflow of [text, buyerText]) assertOneRecipe(workflow);
  });

  subtest('the import-check job packs the shared archives on the packing release, checks a tree from Git objects without metadata changes on its own runtime, runs its steps in order, each under its own condition, and gives the five wrapper calls one identity', () => {
    const job = jobs['import-check'];
    const steps = parsedSteps(job);
    assert.match(job, new RegExp(`^ {4}env:\\n {6}DACS_IMPORT_CHECK_MODE: candidate\\n {6}DACS_IMPORT_CHECK_TARGET_COMMIT: ${literal(HEAD_COMMIT_EXPRESSION)}\\n {4}steps:$`, 'm'));
    const ready = '${{ !cancelled() }}';
    const probed = "${{ !cancelled() && steps.checker_capability.outcome == 'success' }}";
    assert.deepEqual(steps.slice(1, 3).map((step) => [step.name, step.if]), [['Create the run folder and its private list', undefined], ['Write the tree of the target commit from Git objects', undefined]]);
    assert.deepEqual(steps[2].run.split('\n').slice(0, 5), ['tree="$DACS_IMPORT_CHECK_RUN_ROOT/candidate-tree"', 'mkdir "$tree"', 'git archive --output="$tree.tar" "$DACS_IMPORT_CHECK_TARGET_COMMIT"',
      'tar -xf "$tree.tar" -C "$tree"', 'echo \'[]\' > "$DACS_IMPORT_CHECK_RUN_ROOT/metadata-changes.json"']);
    assert.deepEqual(steps.slice(3, 7).map((step) => [step.with['node-version'] ?? step.run, step.if]), [['22.22.2', undefined], [undefined, undefined], [ARCHIVE_COMMAND, undefined], ['22.23.3', ready]]);
    const cacheStep = (job_) => parsedSteps(job_).find((step) => step.uses?.startsWith('actions/cache@'));
    assert.deepEqual(steps[4], cacheStep(jobsOf(readWorkflow(LINT_WORKFLOW)).eslint), 'the path and key are those of lint.yml');
    assert.match(steps.at(-1).env.RESULTS, /^sdk-archives=\$\{\{ steps\.sdk_archives\.outcome \}\} /, 'archives that were not packed or verified are unverifiable');
    assert.deepEqual(steps.slice(7).map((step) => [step.id, step.if]), [
      ['prepare_http', ready], ['prepare_stdio', ready], ['checker_suite', ready], ['checker_capability', ready], ['check_http', probed], ['check_stdio', probed],
      ['finalize', 'always()'], ['real_graph', 'always()'], ['upload_http', 'always()'], ['upload_stdio', 'always()'], [undefined, 'always()'],
    ]);
    assert.deepEqual([7, 8].map((index) => steps[index].run), WRAPPER_COMMANDS.slice(0, 2));
    for (const [index, command] of [[11, WRAPPER_COMMANDS[2]], [12, WRAPPER_COMMANDS[3]]]) {
      assert.ok(steps[index].run.startsWith(`${command} && status=0 || status=$?\n`), steps[index].run);
    }
    const byId = Object.fromEntries(steps.filter(({ id }) => id).map((step) => [step.id, step]));
    assert.match(byId.checker_suite.run, new RegExp(`^cd "${literal(RUN_ROOT)}/stdio/preparation/source/stdio-mcp" && npm run test:thin-plugin$`, 'm'));
    assert.ok(!('working-directory' in byId.checker_suite) && !/--prefix/.test(byId.checker_suite.run));
    assert.ok(byId.checker_capability.run.includes(`node scripts/ci/import-check-capability.mjs --http-root "${RUN_ROOT}/http-mcp/preparation/source" --stdio-root "${RUN_ROOT}/stdio/preparation/source/stdio-mcp" --fixtures test/fixtures/import-check-capability\n`));
    assert.match(byId.finalize.run, /node scripts\/ci\/import-check\.mjs finalize(?: |\n)/);
    assert.equal(byId.real_graph.run, 'node --test test/ci/import-check-real-graph.mjs');
    for (const [id, name] of [['upload_http', 'import-check-http-mcp'], ['upload_stdio', 'import-check-stdio-mcp']]) {
      assert.deepEqual(byId[id].with, { name, path: `\${{ env.DACS_IMPORT_CHECK_RUN_ROOT }}/${name}.json`, 'if-no-files-found': 'error', overwrite: 'true' });
    }
    for (const step of steps) assert.doesNotMatch(JSON.stringify(step.env), /DACS_IMPORT_CHECK_/, 'no step replaces a wrapper input');
    assert.equal([...job.matchAll(/DACS_IMPORT_CHECK_(?:MODE|TARGET_COMMIT):/g)].length, 2);
    assert.deepEqual([...job.matchAll(/echo "DACS_IMPORT_CHECK_(\w+)=.*" >> "\$GITHUB_ENV"/g)].map(([, name]) => name), ['RUN_ROOT', 'PRIVATE_LIST', 'EXTERNAL_PREPARATION', 'METADATA_CHANGES', 'CANDIDATE_DIR'], 'each input is exported once');
    assert.equal([...job.matchAll(/>> "\$GITHUB_ENV"/g)].length, 5);
  });

  subtest('the run root is a new private folder outside the checkout, and its list holds the checkout, the run root and the fixture entry of the commit, created once', async () => {
    const checkout = makeTempDir('checkout');
    const commit = 'd'.repeat(40);
    const run = await runJob(text, 'import-check', checkout, { commit });
    const runRoot = run.env.DACS_IMPORT_CHECK_RUN_ROOT;
    const created = run.step('Create the run folder and its private list');
    assert.equal(created.status, 0, created.stderr);
    assert.equal(path.dirname(runRoot), run.env.RUNNER_TEMP);
    assert.equal(statSync(runRoot).mode & 0o077, 0);
    assert.equal(run.env.DACS_IMPORT_CHECK_PRIVATE_LIST, path.join(runRoot, 'private-list.txt'));
    assert.equal(readFileSync(run.env.DACS_IMPORT_CHECK_PRIVATE_LIST, 'utf8'), `${checkout}\n${runRoot}\nimport-check-fixture-${commit}\n`);
    assert.match(created.run, /^set -o noclobber$/m, 'an existing list is not replaced');
    assert.deepEqual([run.env.DACS_IMPORT_CHECK_MODE, run.env.DACS_IMPORT_CHECK_TARGET_COMMIT], ['candidate', commit]);
  });

  subtest('a failed real-graph step fails the last step of the import-check job as unverifiable', async () => {
    const checkout = makeTempDir('real-graph-job');
    const npmDir = makeTempDir('real-graph-npm');
    mkdirSync(path.join(checkout, 'scripts', 'ci'), { recursive: true });
    mkdirSync(path.join(checkout, 'test', 'ci'), { recursive: true });
    writeFileSync(path.join(checkout, 'scripts', 'ci', 'import-check.mjs'), `import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const root = process.env.DACS_IMPORT_CHECK_RUN_ROOT;
if (process.argv[2] === 'prepare') mkdirSync(path.join(root, 'stdio', 'preparation', 'source', 'stdio-mcp'), { recursive: true });
if (process.argv[2] === 'finalize') for (const name of ['http-mcp', 'stdio-mcp']) writeFileSync(path.join(root, \`import-check-\${name}.json\`), '{}');
`);
    for (const script of ['import-check-capability.mjs', 'sdk-archives.mjs']) writeFileSync(path.join(checkout, 'scripts', 'ci', script), '');
    writeFileSync(path.join(checkout, 'test', 'ci', 'import-check-real-graph.mjs'), "import { test } from 'node:test';\ntest('fails', () => { throw new Error('real-graph failure'); });\n");
    writeFileSync(path.join(npmDir, 'npm'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(npmDir, 'npm'), 0o755);
    for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'fixture']]) git(checkout, args);
    const run = await runJob(text, 'import-check', checkout, { npm: npmDir, commit: git(checkout, ['rev-parse', 'HEAD']) });
    const last = run.steps.at(-1);
    assert.deepEqual(['sdk_archives', 'prepare_http', 'prepare_stdio', 'checker_suite', 'checker_capability', 'check_http', 'check_stdio', 'finalize', 'real_graph', 'upload_http', 'upload_stdio'].map((id) => run.step(id).outcome),
      ['success', 'success', 'success', 'success', 'success', 'success', 'success', 'success', 'failure', 'success', 'success']);
    assert.deepEqual([last.status, last.stderr, run.conclusion], [2, 'unverifiable: real-graph=failure\n', 'failure']);
  });

  subtest('the buyer jobs verify the archives before any other script or npm, install both buyer roots from one new cache and name the folder of every npm step', () => {
    assert.deepEqual(roots.filter(({ prepare }) => prepare.includes('buyer')).map((root) => root.path), BUYER_ROOTS, 'dependency-roots.json gives the buyer preparation both roots');
    const install = `npm ci --ignore-scripts --no-audit --no-fund --prefer-offline --cache "$RUNNER_TEMP/buyer-npm-cache"`;
    const [stdio, buyer] = BUYER_ROOTS;
    const prepared = [[VERIFY_COMMAND, undefined], [BUYER_SDK_INPUT, undefined], [BUYER_SEED, undefined], [install, stdio], [install, buyer], ['rm -rf dist', stdio], ['npm run build', stdio]];
    const own = { buyer: [['npm run test:buyer:expected', stdio], ['npm run test:buyer:installed', stdio]], 'buyer-floor': [[BUYER_SDK_INPUT, undefined]] };
    for (const id of BUYER_JOBS) {
      const steps = parsedSteps(jobs[id]);
      const verify = steps.findIndex((step) => step.name === VERIFY_STEP);
      const after = steps.slice(verify, id === 'buyer' ? undefined : -1);
      assert.deepEqual(after.map((step) => [step.run, step['working-directory']]), [...prepared, ...own[id]], id);
      assert.ok(steps.every((step) => step.if === undefined), `${id}: no step is conditional`);
      for (const step of steps) assert.ok(!/^\s*npm /m.test(step.run ?? '') || step['working-directory'], `${id}: ${step.run} names no folder`);
      assert.doesNotMatch(steps.slice(0, verify).map((step) => step.run ?? '').join('\n'), /\bnpm (?:ci|install|run|cache)\b|sdk-input|seed-sdk/, `${id}: nothing is prepared before the check`);
    }
  });

  subtest('the buyer job runs the whole list of buyer tests with the command, the results folder and the time limit that each shard in stdio-buyer.yml has', () => {
    const suiteOf = (job) => stepsOf(job).filter((step) => /\bnpm run test:buyer(?!:installed|:floor)/.test(step)).map(parseStep).map(({ run, env }) => ({ run, env }));
    const limitOf = (job) => /^ {4}timeout-minutes: (\d+)$/m.exec(job)?.[1];
    const automatic = jobsOf(readWorkflow(BUYER_WORKFLOW))['buyer-tests'];
    const whole = { run: 'npm run test:buyer:expected', env: { TMPDIR: '${{ runner.temp }}', DACS_BUYER_NPM_CACHE: '${{ runner.temp }}/buyer-npm-cache' } };
    assert.deepEqual(suiteOf(automatic), [{
      run: `${whole.run} -- --shard \${{ matrix.shard }}/6`,
      env: { ...whole.env, DACS_BUYER_CANDIDATE_DIR: '${{ runner.temp }}/stdio-sdk-candidate', DACS_BUYER_NPM_CACHE: '${{ runner.temp }}/stdio-buyer-npm-cache' },
    }]);
    assert.deepEqual(suiteOf(jobs.buyer), [whole]);
    assert.equal(limitOf(automatic), '45');
    assert.equal(limitOf(jobs.buyer), limitOf(automatic));
  });

  subtest('the buyer job keeps the path of Node 20.19.0 and then runs on 22.23.3; the floor job runs on 20.19.0 and ends in a refusal', async () => {
    const versions = (id) => parsedSteps(jobs[id]).filter((step) => step.uses?.startsWith('actions/setup-node@')).map((step) => step.with['node-version']);
    assert.deepEqual([versions('import-check'), versions('buyer'), versions('buyer-floor')], [['22.22.2', '22.23.3'], ['20.19.0', '22.23.3'], ['20.19.0']]);
    const buyer = parsedSteps(jobs.buyer);
    const kept = buyer.findIndex((step) => step.run?.includes('DACS_TEST_NODE_20_19_0'));
    assert.deepEqual([kept - 1, kept + 1].map((index) => buyer[index].with['node-version']), ['20.19.0', '22.23.3'], 'the path is saved between the two installs');
    assert.ok(kept < buyer.findIndex((step) => step.run === 'npm run test:buyer:expected'));
    const run = await runBuyerJob('buyer', makeBuyerCheckout());
    assert.match(run.env.DACS_TEST_NODE_20_19_0, /^\/.*\/node-20\.19\.0\/node$/);
    assert.match(run.env.PATH, /^[^:]*\/node-22\.23\.3:/);

    const floor = stepsOf(jobs['buyer-floor']).at(-1);
    const { run: command } = parseStep(floor);
    const result = spawnSync('/bin/bash', ['-e', '-c', command], { encoding: 'utf8' });
    assert.deepEqual([result.status, result.stdout, result.stderr], [2, '', 'unverifiable: this job has no runtime refusal suite\n']);
  });

  subtest('each buyer job copies the record byte for byte into a new file, and refuses a missing, empty or oversized one before the check', async () => {
    const checkout = makeBuyerCheckout();
    const spaced = `\t${JSON.stringify({ ...approvalRecord(checkout), revision: 'fixture \'one\' "$HOME" `x` é' })}  `;
    for (const job of BUYER_JOBS) {
      const run = await runBuyerJob(job, checkout, spaced);
      assert.equal(readFileSync(path.join(run.env.RUNNER_TEMP, 'buyer-approval.json'), 'utf8'), spaced, job);
      assert.equal(run.env.DACS_BUYER_CANDIDATE_DIR, path.join(run.env.RUNNER_TEMP, 'buyer-archives'));
      const saved = parsedSteps(jobs[job]).find((step) => step.env.APPROVAL_RECORD);
      assert.equal(saved.env.APPROVAL_RECORD, '${{ vars.DACS_BUYER_APPROVAL_RECORD }}');
      assert.match(saved.run, /flag: "wx"/, 'an existing record is not replaced');
      for (const refused of [undefined, '', 'é'.repeat(8193)]) {
        const stopped = await runBuyerJob(job, checkout, refused);
        const step = stopped.steps.find((candidate) => candidate.env.APPROVAL_RECORD);
        assert.deepEqual([step.status, step.stderr], [2, 'the approval record is missing or over 16384 bytes\n'], job);
        assert.deepEqual([stopped.verify.outcome, stopped.npmCalls], ['skipped', '']);
      }
      assert.equal((await runBuyerJob(job, checkout, 'é'.repeat(8192))).verify.status, 2, '16384 bytes reach the check');
    }
  });

  subtest('the verify step leaves the one receipt line on its own stdout', async () => {
    const receipt = '{"revision":"fixture-1","candidateDir":"/fixture","archives":[]}';
    const checkout = makeBuyerCheckout();
    const record = approvalRecord(checkout);
    writeFileSync(path.join(checkout, VERIFIER), `process.stdout.write(${JSON.stringify(`${receipt}\n`)});\n`);
    for (const job of BUYER_JOBS) assert.deepEqual([(await runBuyerJob(job, checkout, record)).verify.stdout], [`${receipt}\n`], job);
  });

  await Promise.all(running);
});

test('the buyer jobs check the record structure and compare approved packages with the locks', { concurrency: 4 }, async (t) => {
  const running = [];
  const subtest = (name, run) => running.push(t.test(name, run));

  subtest('a record without exactly the two approved owner-line hashes, in their order, is refused with its own line', async () => {
    const [first, second] = FIXTURE_OWNER_LINES;
    const [firstHash, secondHash] = FIXTURE_OWNER_LINE_HASHES;
    const part = (line, index, value) => line.split(' | ').map((text_, at) => (at === index ? value : text_)).join(' | ');
    const lines = [
      ['no field', undefined], ['one hash', [firstHash]], ['three hashes', [firstHash, secondHash, secondHash]], ['a value that is not a text', [firstHash, 2]], ['the hashes in the other order', [secondHash, firstHash]],
      ['the bare words alone', [first, second].map((line) => sha256(line.split('Answer: ')[1]))], ['one text', firstHash + secondHash],
      ...[0, 1].flatMap((at) => ['2026-01-03T00:00Z', 'Question: another question?', 'Answer: another answer'].map((value, index) => [`line ${at + 1} with ${value}`, [first, second].map((line, position) => sha256(position === at ? part(line, index, value) : line))])),
      ['a line with a trailing space', [firstHash, sha256(`${second} `)]], ['a hash in upper case', [firstHash, secondHash.toUpperCase()]],
    ];
    const checkout = makeBuyerCheckout();
    for (const [label, ownerLines] of lines) {
      await bothJobsStop(checkout, { ...approvalRecord(checkout), ownerLines }, 2, ['approval record: the owner lines are not the approved ones'], label);
    }
    for (const run of await Promise.all(BUYER_JOBS.map((job) => runBuyerJob(job, checkout, { ...approvalRecord(checkout), ownerLines: [first, second] })))) {
      assertStopped(run, 2, ['approval record: the owner lines are not the approved ones'], 'plain text instead of hashes');
      const output = run.steps.map(({ stdout, stderr }) => `${stdout}${stderr}`).join('');
      for (const line of FIXTURE_OWNER_LINES) assert.equal(output.includes(line), false, 'the verifier prints neither owner line');
    }
  });

  subtest('the committed verifier holds only the hashes of the approved owner lines, and a fixture record does not pass it', async () => {
    const checkout = makeBuyerCheckout();
    cpSync(path.join(REPO_ROOT, VERIFIER), path.join(checkout, VERIFIER));
    assertStopped(await runBuyerJob('buyer', checkout, approvalRecord(checkout)), 2, ['approval record: the owner lines are not the approved ones']);
    const source = readFileSync(path.join(REPO_ROOT, VERIFIER), 'utf8');
    assert.equal(source.match(/'[0-9a-f]{64}'/g)?.length, 4);
    assert.doesNotMatch(source, /\| ?(?:Question|Answer):/);
  });

  subtest('a malformed record is refused, each part with its own line', async () => {
    const checkout = makeBuyerCheckout();
    const malformed = (part) => `approval record: malformed ${part}`;
    const editLine = (edit) => (record) => { edit(record.packages[1], record); };
    const cases = [
      ['not JSON', 'x', 'approval record: not a JSON object'], ['a list', '[]', 'approval record: not a JSON object'],
      ['invalid schema version', (record) => { record.schemaVersion = 1; }, malformed('fields')], ['an extra field', (record) => { record.note = 'x'; }, malformed('fields')],
      ['no revision', (record) => { delete record.revision; }, malformed('fields')], ['an empty revision', (record) => { record.revision = ''; }, malformed('fields')],
      ['packages that are not a list', (record) => { record.packages = {}; }, malformed('fields')],
      ['a line that is not an object', (record) => { record.packages[1] = null; }, malformed('package line 2')],
      ['an extra field in a line', editLine((line) => { line.note = 'x'; }), malformed('package line 2')],
      ['a missing field in a line', editLine((line) => { delete line.sha512; }), malformed('package line 2')],
      ['a package name with a line break', editLine((line) => { line.name = '@kynesyslabs/dacs\nx'; }), malformed('package line 2')],
      ['a version that is not exact', editLine((line) => { line.version = '^0.1.0'; }), malformed('package line 2')],
      ['a short integrity', editLine((line) => { line.integrity = 'sha512-AAAA'; }), malformed('package line 2')],
      ['an upper-case sha512', editLine((line) => { line.sha512 = line.sha512.toUpperCase(); }), malformed('package line 2')],
      ['another provenance kind', editLine((line) => { line.provenance.kind = 'download'; }), malformed('package line 2')],
      ['another repository', editLine((line) => { line.provenance.repository = 'example/dacs-sdk'; }), malformed('package line 2')],
      ['a short provenance commit', editLine((line) => { line.provenance.commit = '1'.repeat(12); }), malformed('package line 2')],
      ['a run id that is not decimal', editLine((line) => { line.provenance.runId = 1; }), malformed('package line 2')],
      ['a rebuild with a run id', editLine((line) => { line.provenance.kind = 'source-rebuild'; }), malformed('package line 2')],
      ...['http://example.invalid/a.tgz', 'https://user:word@example.invalid/a.tgz', 'https://example.invalid/a.tgz?token=x', 'https://example.invalid/a.tgz#x', 'https://example.invalid/releases/latest/a.tgz', 'https://EXAMPLE.invalid/a.tgz', 'https://example.invalid:443/a.tgz', 'a.tgz', 7]
        .map((locator) => [`the address ${locator}`, editLine((line) => { line.locator = locator; }), malformed('package line 2')]),
      ['a second line for one package', editLine((line, record) => { record.packages.push(structuredClone(line)); }), `approval record: two lines for ${quoted(CLIENT)}`],
      ['a line for demosdk', editLine((line, record) => { record.packages.push(approvalLine({ name: DEMOSDK, ...committed(DEMOSDK) })); }), `approval record: ${quoted(DEMOSDK)} takes no line`],
    ];
    for (const [label, edit, line] of cases) {
      const record = approvalRecord(checkout);
      if (typeof edit === 'function') edit(record);
      await bothJobsStop(checkout, typeof edit === 'string' ? edit : record, 2, [line], label);
    }
    const rebuilt = approvalRecord(checkout);
    rebuilt.packages[0].provenance = { kind: 'source-rebuild', repository: 'DACS-Agent-commerce/dacs-sdk', commit: '2'.repeat(40) };
    assertStopped(await runBuyerJob('buyer', checkout, rebuilt), 1, notCovered(rebuilt.packages));
  });

  subtest('a missing, linked or oversized record file, a missing folder and a missing flag are unverifiable, each with its own line', () => {
    const checkout = makeBuyerCheckout();
    const outside = makeTempDir('verifier-inputs');
    const at = (name) => path.join(outside, name);
    mkdirSync(at('archives'));
    writeFileSync(at('record.json'), JSON.stringify(approvalRecord(checkout)));
    writeFileSync(at('large.json'), JSON.stringify(approvalRecord(checkout)).padEnd(16385));
    symlinkSync(at('record.json'), at('link.json'));
    const run = (flags) => spawnSync(process.execPath, [path.join(checkout, VERIFIER), ...Object.entries(flags).flat()], { cwd: checkout, encoding: 'utf8' });
    const flags = { '--approval-record': at('record.json'), '--repo': checkout, '--candidate-dir': at('archives') };
    const stops = (changed, status, lines) => {
      const result = run({ ...flags, ...changed });
      const expected = Array.isArray(lines) ? lines : [lines];
      assert.deepEqual([result.status, result.stderr, result.stdout], [status, expected.map((line) => `${line}\n`).join(''), '']);
    };
    stops({}, 1, notCovered(approvalRecord(checkout).packages));
    const unreadable = 'approval record: not a readable file of 1 to 16384 bytes';
    for (const name of ['absent.json', 'link.json', 'large.json', 'archives']) stops({ '--approval-record': at(name) }, 2, unreadable);
    stops({ '--candidate-dir': at('absent') }, 2, '--candidate-dir is not an existing folder');
    stops({ '--candidate-dir': at('record.json') }, 2, '--candidate-dir is not an existing folder');
    stops({ '--repo': at('absent') }, 2, '--repo is not an existing folder');
    const { '--repo': repo, ...others } = flags;
    assert.equal(repo, checkout);
    const missing = run(others);
    assert.deepEqual([missing.status, missing.stderr], [2, 'the arguments are not --approval-record, --repo and --candidate-dir, each once with a value\n']);
    assert.equal(run({ ...flags, '--expected-hash': 'x' }).stderr, missing.stderr, 'the command takes no other flag');

    const nested = path.join(checkout, 'stdio-mcp');
    symlinkSync(checkout, at('link'));
    for (const [flag, file] of [['--approval-record', 'record.json'], ['--candidate-dir', 'archives']]) {
      stops({ [flag]: path.relative(checkout, at(file)) }, 1, `${flag} is not an absolute path`);
      for (const inside of [path.join(checkout, 'absent'), nested, path.join(checkout, '.git', 'x'), path.join(at('link'), 'stdio-mcp')]) stops({ [flag]: inside }, 1, `${flag} is inside the checkout`);
    }
    stops({ '--repo': '.' }, 1, '--repo is not an absolute path');
    stops({ '--repo': nested }, 1, '--repo is inside another repository folder');
  });

  subtest('an http-mcp lock without a readable core entry is unverifiable, and one that moved without the others is refused', async () => {
    const { version, integrity } = committedCore();
    const unreadable = [`${HTTP_LOCK} has no readable entry of ${quoted(CORE)}`];
    for (const edit of [(lock) => { delete lock.packages[`node_modules/${CORE}`]; }, (lock) => { delete lock.packages[`node_modules/${CORE}`].version; },
      (lock) => { lock.packages[`node_modules/${CORE}`].integrity = 'sha512-AAAA'; }, (lock) => { lock.packages[`node_modules/${CORE}`].integrity = integrity.replace('sha512', 'sha256'); }]) {
      await refusesInBothJobs({ plant: ({ editJson }) => editJson('http-mcp', 'package-lock.json', edit), status: 2, lines: unreadable });
    }
    await refusesInBothJobs({ plant: ({ editJson }) => editJson('http-mcp', 'package-lock.json', (lock) => { lock.packages = []; }), status: 2, lines: unreadable });
    await refusesInBothJobs({ plant: ({ dir }) => rmSync(path.join(dir, HTTP_LOCK)), status: 2, lines: [`${HTTP_LOCK} is not a readable JSON object`] });
    await refusesInBothJobs({ plant: ({ dir }) => writeFileSync(path.join(dir, BUYER_LOCK), '{'), record: approvalRecord(unchangedCheckout()), status: 2, lines: [`${BUYER_LOCK} is not a readable JSON object`] });

    const moved = otherIntegrity(integrity);
    await refusesInBothJobs({
      plant: ({ editJson }) => editEntry(editJson, 'http-mcp', CORE, (entry) => { entry.integrity = moved; }), status: 1,
      lines: BUYER_ROOTS.map((root) => sameVersion(CORE, version, [`${root}/package-lock.json`, integrity], [HTTP_LOCK, moved])),
    });
    await refusesInBothJobs({
      plant: ({ editJson }) => lockSdkPackage(editJson, 'http-mcp', { name: CORE, version: OTHER_VERSION, integrity: moved }), status: 1,
      lines: BUYER_ROOTS.map((root) => otherVersion(CORE, [`${root}/package-lock.json`, version, integrity], [HTTP_LOCK, OTHER_VERSION, moved])),
    });
  });

  subtest('a buyer lock whose core differs from the http-mcp lock is refused even when the record agrees with the buyer lock; another client in the http-mcp lock changes nothing', async () => {
    const { version, integrity } = committedCore();
    const other = otherIntegrity(integrity);
    await refusesInBothJobs({
      plant: ({ editJson }) => { for (const root of BUYER_ROOTS) editEntry(editJson, root, CORE, (entry) => { entry.integrity = other; }); }, status: 1,
      lines: BUYER_ROOTS.map((root) => sameVersion(CORE, version, [`${root}/package-lock.json`, other], [HTTP_LOCK, integrity])),
    });
    const checkout = makeBuyerCheckout(({ editJson }) => lockSdkPackage(editJson, 'http-mcp', { name: CLIENT, version: OTHER_VERSION, integrity: integrityOf('client') }));
    await bothJobsStop(checkout, approvalRecord(checkout), 1, notCovered(approvalRecord(checkout).packages));
    await refusesInBothJobs({
      plant: ({ editJson }) => editJson('stdio-mcp/buyer', 'package-lock.json', (lock) => { delete lock.packages[`node_modules/${CORE}`]; }), status: 1,
      lines: [`${quoted(CORE)}: missing from ${BUYER_LOCK}`],
    });
  });

  subtest('two copies with one version and different archives, a changed record line and two versions each name the package, both places and both digests', async () => {
    for (const name of [CLIENT, NODE, DEMOSDK]) {
      const { version, integrity } = committed(name);
      const other = otherIntegrity(integrity);
      await refusesInBothJobs({ plant: ({ editJson }) => editEntry(editJson, 'stdio-mcp/buyer', name, (entry) => { entry.integrity = other; }), status: 1, lines: [sameVersion(name, version, [STDIO_LOCK, integrity], [BUYER_LOCK, other])] });
      await refusesInBothJobs({
        plant: ({ editJson }) => lockSdkPackage(editJson, 'stdio-mcp/buyer', { name, version: OTHER_VERSION, integrity }), status: 1,
        lines: [otherVersion(name, [STDIO_LOCK, version, integrity], [BUYER_LOCK, OTHER_VERSION, integrity])],
      });
      const respelled = integrity.replace(/.==$/, (last) => `${String.fromCharCode(last.charCodeAt(0) + 1)}==`);
      assert.deepEqual(Buffer.from(respelled.slice(7), 'base64'), Buffer.from(integrity.slice(7), 'base64'), 'the same digest in another spelling');
      await refusesInBothJobs({ plant: ({ editJson }) => editEntry(editJson, 'stdio-mcp/buyer', name, (entry) => { entry.integrity = respelled; }), status: 1, lines: [sameVersion(name, version, [STDIO_LOCK, integrity], [BUYER_LOCK, respelled])] });
    }
  });

  for (const [label, name] of [['core', CORE], ['client', CLIENT], ['node', NODE]]) {
    subtest(`a changed ${label} line refuses the install and names the ${label} package`, async () => {
      const { version, integrity } = committed(name);
      const other = otherIntegrity(integrity);
      const { sha512 } = approvalLine({ name, version, integrity: other });
      const change = (fields) => (record) => { Object.assign(lineOf(record, name), fields); };
      const mixed = `${quoted(name)} ${version}: integrity and sha512 of the approval record name different archives`;
      const differs = sameVersion(name, version, [STDIO_LOCK, integrity], [RECORD, other]);
      await refusesInBothJobs({ edit: change({ version: OTHER_VERSION }), status: 1, lines: [otherVersion(name, [STDIO_LOCK, version, integrity], [RECORD, OTHER_VERSION, integrity])] });
      await refusesInBothJobs({ edit: change({ integrity: other }), status: 1, lines: [mixed, differs] });
      await refusesInBothJobs({ edit: change({ sha512 }), status: 1, lines: [mixed] });
      await refusesInBothJobs({ edit: change({ integrity: other, sha512 }), status: 1, lines: [differs] });
    });
  }

  subtest('a missing line refuses the install and names the package without one', async () => {
    for (const name of [CORE, CLIENT, NODE]) {
      await refusesInBothJobs({ edit: (record) => { record.packages = record.packages.filter((line) => line.name !== name); }, status: 1, lines: [`${quoted(name)} ${committed(name).version}: no line in the approval record`] });
    }
  });

  subtest('an extra line refuses the install and names the package no lock holds', async () => {
    for (const name of ['@kynesyslabs/dacs-seller', 'left-pad']) {
      await refusesInBothJobs({ edit: (record) => { record.packages.push(approvalLine({ name, version: '1.0.0', integrity: integrityOf(name) })); }, status: 1, lines: [`${quoted(name)} 1.0.0: no buyer lock holds it`] });
    }
  });

  await Promise.all(running);
});

test('the buyer jobs validate additional packages and package addresses in the locks', { concurrency: 4 }, async (t) => {
  const running = [];
  const subtest = (name, run) => running.push(t.test(name, run));

  const fourth = (root, key, name) => ({ editJson }) => editJson(root, 'package-lock.json', (lock) => { lock.packages[key] = registryEntry({ name, version: '1.0.0', integrity: integrityOf(name) }); });

  subtest('a fourth DACS package in a buyer lock without its own line refuses the install', async () => {
    for (const root of BUYER_ROOTS) {
      for (const name of ['@kynesyslabs/dacs-seller', '@kynesyslabs/market']) {
        for (const key of [`node_modules/${name}`, `node_modules/zod/node_modules/${name}`]) {
          const plant = fourth(root, key, name);
          const lines = [`${quoted(name)} 1.0.0: no line in the approval record`];
          const withoutItsLine = (record) => { record.packages = record.packages.filter((line) => line.name !== name); };
          await refusesInBothJobs({ plant, edit: withoutItsLine, status: 1, lines });

          const checkout = makeBuyerCheckout(plant);
          const record = approvalRecord(checkout);
          withoutItsLine(record);
          const read = "await neededSdkArchiveRecords({ prepare: 'buyer', repo })";
          replaceOnce(checkout, VERIFIER, read, `(${read}).filter(({ name }) => ${JSON.stringify([CORE, CLIENT, NODE])}.includes(name))`);
          assertStopped(await runBuyerJob('buyer', checkout, record), 1, notCovered(record.packages));
        }
      }
    }
  });

  subtest('a record with one core entry and no package list is incomplete, and a list with only the core line names the other two packages', async () => {
    for (const schemaVersion of [1, 2]) {
      await refusesInBothJobs({ edit: ({ packages, ...record }) => ({ ...record, schemaVersion, core: packages.find((line) => line.name === CORE) }), status: 2, lines: ['approval record: record incomplete'] });
    }
    await refusesInBothJobs({ edit: (record) => { record.packages = [lineOf(record, CORE)]; }, status: 1, lines: [CLIENT, NODE].map((name) => `${quoted(name)} ${committed(name).version}: no line in the approval record`) });
  });

  subtest('an SDK package under another name, a link or a second copy with other bytes refuses the install', async () => {
    const client = committed(CLIENT);
    const { version, integrity } = client;
    for (const [key, entry] of [
      ['node_modules/dacs', registryEntry({ name: 'dacs', version: '1.0.0', integrity: integrityOf('dacs') })],
      ['node_modules/@Kynesyslabs/market', registryEntry({ name: '@Kynesyslabs/market', version: '1.0.0', integrity: integrityOf('market') })],
      ['node_modules/helper', { ...client, name: CLIENT }], ['node_modules/helper', { ...client }], ['node_modules/zod/node_modules/helper', { ...client }],
      ['node_modules/helper', { ...client, resolved: 'https://registry.npmjs.org/@KYNESYSLABS%2fmarket/-/market-1.0.0.tgz', name: '@KYNESYSLABS/market' }],
      ['node_modules/helper', { version, integrity, resolved: 'https://registry.npmjs.org/@kynesyslabs%2fmarket/-/market-1.0.0.tgz' }],
      ['node_modules/helper', { version, integrity, resolved: 'https://registry.npmjs.org/%40KYNESYSLABS%2Fmarket/-/market-1.0.0.tgz' }],
      ['node_modules/helper', { version, integrity, name: '%40kynesyslabs%2fmarket', resolved: 'https://registry.npmjs.org/helper/-/helper-1.0.0.tgz' }],
      ['node_modules/helper', { version, integrity, resolved: 'https://registry.npmjs.org/%40kynesyslabs%2fmarket/-/market%zz.tgz' }],
    ]) {
      for (const root of BUYER_ROOTS) {
        const name = key.split('node_modules/').at(-1);
        await refusesInBothJobs({
          plant: ({ editJson }) => editJson(root, 'package-lock.json', (lock) => { lock.packages[key] = entry; }), status: 1, edit: (record) => { record.packages.push(approvalLine({ name, version: '1.0.0', integrity: entry.integrity })); },
          lines: [`${quoted(name)}: an SDK package under another name in ${root}/package-lock.json`],
        });
      }
    }
    // A broken percent sequence is refused, not thrown.
    await refusesInBothJobs({
      plant: ({ editJson }) => editJson('stdio-mcp', 'package-lock.json', (lock) => {
        lock.packages['node_modules/helper'] = { version: '1.0.0', integrity: integrityOf('helper'), name: 'helper%zz', resolved: 'https://registry.npmjs.org/helper%zz%2/-/helper-1.0.0.tgz' };
      }), status: 1, lines: [otherAddress('helper', 'stdio-mcp')],
    });
    await refusesInBothJobs({
      plant: ({ editJson }) => editJson('stdio-mcp/buyer', 'package-lock.json', (lock) => { lock.packages[`node_modules/${CLIENT}`] = { resolved: '../client', link: true }; }),
      status: 1, lines: ['the SDK input is refused: stdio-mcp/buyer lock-local-resolution'],
    });
    const other = otherIntegrity(client.integrity);
    await refusesInBothJobs({
      plant: ({ editJson }) => editJson('stdio-mcp', 'package-lock.json', (lock) => { lock.packages[`node_modules/zod/node_modules/${CLIENT}`] = { ...client, integrity: other }; }),
      status: 1, lines: [sameVersion(CLIENT, client.version, [STDIO_LOCK, client.integrity], [STDIO_LOCK, other])],
    });
  });

  subtest('a buyer lock entry whose address is not written as the registry address of its own package refuses the install', async () => {
    const at = (rest) => ({ resolved: `https://registry.npmjs.org/${rest}` });
    const plantIn = (root, entry) => ({ editJson }) => editJson(root, 'package-lock.json', (lock) => { lock.packages['node_modules/helper'] = { version: '1.0.0', integrity: integrityOf('helper'), ...entry }; });
    const spellings = [
      at('@%6bynesyslabs/market/-/market-1.0.0.tgz'), at('d%61cs/-/d%61cs-1.0.0.tgz'), at('@kynesyslabs\\market/-/market-1.0.0.tgz'), at('@kynesys\tlabs/market/-/market-1.0.0.tgz'), at('%2540kynesyslabs%252fmarket/-/market-1.0.0.tgz'),
      at('other/-/other-1.0.0.tgz'), at('helper/-/../../@%6bynesyslabs/market/-/market-1.0.0.tgz'), at('helper/-/helper-1.0.0.tgz?x'), { resolved: 'https://example.invalid/helper/-/helper-1.0.0.tgz' }, {},
      { name: '@%6bynesyslabs/market', ...at('@%6bynesyslabs/market/-/market-1.0.0.tgz') }, { name: 'other', ...at('helper/-/helper-1.0.0.tgz') },
    ];
    for (const entry of spellings) {
      for (const root of BUYER_ROOTS) await refusesInBothJobs({ plant: plantIn(root, entry), status: 1, lines: [otherAddress('helper', root)] });
    }
    for (const entry of [at('helper/-/helper-1.0.0.tgz'), { name: '@example/other', ...at('@example/other/-/other-1.0.0.tgz') }]) {
      const checkout = makeBuyerCheckout(plantIn('stdio-mcp', entry));
      await bothJobsStop(checkout, approvalRecord(checkout), 1, notCovered(approvalRecord(checkout).packages));
    }
  });

  subtest('an SDK input the policy refuses or cannot read stops the check with that policy\'s own status and cause', async () => {
    const moved = 'https://example.invalid/demosdk.tgz';
    await refusesInBothJobs({ plant: ({ editJson }) => { for (const root of BUYER_ROOTS) editEntry(editJson, root, DEMOSDK, (entry) => { entry.resolved = moved; }); }, status: 1, lines: ['the SDK input is refused: stdio-mcp lock-local-resolution, stdio-mcp/buyer lock-local-resolution'] });
    await refusesInBothJobs({ plant: ({ editJson }) => editJson('stdio-mcp/buyer', 'package.json', (manifest) => { manifest.dependencies[CLIENT] = OTHER_VERSION; }), status: 2, lines: ['the SDK input is unavailable: stdio-mcp/buyer lock-version-mismatch'] });
  });

  await Promise.all(running);
});

/** Register each download check independently so the stream limit can be measured on its own. */
function registerBuyerArchiveTests() {
  const buyerText = readWorkflow(ARCHIVES_WORKFLOW);

  /** Builds a disposable checkout whose locks and real .tgz archives match, with a fetch plan serving every archive. */
  const makeDownloadFixture = ({ extra = [], approve = 'all', bundleOptions = {} } = {}) => {
    const base = [
      { name: CORE, version: committed(CORE).version }, { name: CLIENT, version: committed(CLIENT).version },
      { name: NODE, version: committed(NODE).version }, { name: DEMOSDK, version: committed(DEMOSDK).version }, ...extra,
    ];
    const bundle = makeBuyerArchiveBundle(base, bundleOptions);
    const checkout = makeBuyerCheckout(({ editJson }) => {
      for (const root of BUYER_ROOTS) for (const item of bundle) lockSdkPackage(editJson, root, item);
      lockSdkPackage(editJson, 'http-mcp', bundle.find((item) => item.name === CORE));
    });
    const sdkItems = bundle.filter((item) => item.name !== DEMOSDK);
    if (approve === 'all') setApprovedPackages(checkout, sdkItems);
    else if (Array.isArray(approve)) setApprovedPackages(checkout, approve);
    const record = approvalRecord(checkout);
    const demoEntry = readJson(path.join(checkout, STDIO_LOCK)).packages[`node_modules/${DEMOSDK}`];
    const plan = {};
    for (const line of record.packages) plan[line.locator] = { kind: 'file', file: bundle.find((item) => item.name === line.name).file };
    plan[demoEntry.resolved] = { kind: 'file', file: bundle.find((item) => item.name === DEMOSDK).file };
    return { checkout, bundle, sdkItems, record, demoUrl: demoEntry.resolved, plan };
  };

  /** Runs a buyer job with a fetch plan and an optional green npm stand-in that logs cwd + args. */
  const runBuyerWithPlan = async (job, checkout, record, plan, { passNpm = false, before } = {}) => {
    const fetchDouble = createFetchPlan(plan);
    const npmDir = makeTempDir('buyer-npm');
    const npmLog = path.join(npmDir, 'npm.log');
    if (passNpm) {
      writeFileSync(path.join(npmDir, 'npm'), `#!/bin/sh\necho "$PWD $*" >> '${npmLog}'\nexit 0\n`);
      chmodSync(path.join(npmDir, 'npm'), 0o755);
    }
    const vars = { DACS_BUYER_APPROVAL_RECORD: JSON.stringify(record) };
    const run = await runJob(buyerText, job, checkout, {
      vars,
      npm: passNpm ? npmDir : undefined,
      env: fetchDouble.env,
      before,
    });
    const calls = existsSync(npmLog) ? readFileSync(npmLog, 'utf8').trim().split('\n').filter(Boolean) : [];
    return { ...run, verify: run.step(VERIFY_STEP), requests: fetchDouble.requests(), calls, candidateDir: run.env.DACS_BUYER_CANDIDATE_DIR };
  };

  test('an approval whose list does not name any version or digest, one of the packages, or the locked digest of one package installs nothing', async () => {
    const { checkout: emptyCheckout, sdkItems, record: emptyRec, plan: emptyPlan } = makeDownloadFixture({ approve: [] });
    for (const job of BUYER_JOBS) {
      const run = await runBuyerWithPlan(job, emptyCheckout, emptyRec, emptyPlan);
      assert.equal(run.verify.status, 1, job);
      assert.equal(run.verify.stderr, notCovered(emptyRec.packages).map((line) => `${line}\n`).join(''));
      assert.deepEqual([run.requests, run.npmCalls], [[], '']);
    }
    const missingOne = makeDownloadFixture({ approve: sdkItems.filter((item) => item.name !== CLIENT) });
    for (const job of BUYER_JOBS) {
      const run = await runBuyerWithPlan(job, missingOne.checkout, missingOne.record, missingOne.plan);
      assert.equal(run.verify.status, 1);
      assert.equal(run.verify.stderr, `${quoted(CLIENT)} ${committed(CLIENT).version}: not covered by the owner's approval\n`);
      assert.deepEqual([run.requests, run.npmCalls], [[], '']);
    }
    const wrongDigest = makeDownloadFixture({ approve: sdkItems.map((item) => (item.name === NODE ? { ...item, integrity: otherIntegrity(item.integrity) } : item)) });
    for (const job of BUYER_JOBS) {
      const run = await runBuyerWithPlan(job, wrongDigest.checkout, wrongDigest.record, wrongDigest.plan);
      assert.equal(run.verify.status, 1);
      assert.equal(run.verify.stderr, `${quoted(NODE)} ${committed(NODE).version}: not covered by the owner's approval\n`);
      assert.deepEqual([run.requests, run.npmCalls], [[], '']);
    }
    // Control: skipping checkApprovalCoverage reaches the fetch
    replaceOnce(emptyCheckout, VERIFIER, '  checkApprovalCoverage(lines);\n', '');
    const ctrl = await runBuyerWithPlan('buyer', emptyCheckout, emptyRec, emptyPlan);
    assert.equal(ctrl.verify.status, 0);
    assert.equal(ctrl.requests.length, 4);
  });

  test('an archive that holds another package name or another version stops the whole install, also when its bytes match the approval and every lock', async () => {
    for (const name of [CORE, DEMOSDK]) for (const [label, fields] of [['another name', { name: `${name}-other` }], ['another version', { version: OTHER_VERSION }]]) {
      const { checkout, record, plan, bundle } = makeDownloadFixture({ bundleOptions: { inside: { [name]: fields } } });
      const item = bundle.find((entry) => entry.name === name);
      assert.equal(readJson(path.join(checkout, STDIO_LOCK)).packages[`node_modules/${name}`].integrity, item.integrity, `${name} ${label}: the lock names these bytes`);
      for (const job of BUYER_JOBS) {
        const run = await runBuyerWithPlan(job, checkout, record, plan);
        assert.deepEqual([run.verify.status, run.verify.stdout, run.verify.stderr], [2, '', `${quoted(name)}: archive package.json does not match ${item.version}\n`], `${job} ${name} ${label}`);
        assert.equal(run.requests.length, 4, `${job} ${name} ${label}: every archive was requested`);
        assert.deepEqual(readdirSync(run.candidateDir), [], `${job} ${name} ${label}: no archive is left`);
        assert.equal(run.npmCalls, '', `${job} ${name} ${label}: no npm call`);
      }
    }
  });

  /** Asserts that the verify step of `run` ended with `status` and exactly one line, without a receipt or a file left, and that no later step or npm call followed. */
  const assertFailed = (run, status, expectedLine, label) => {
    assert.equal(run.verify.status, status, `${label}: ${run.verify.stderr}`);
    assert.equal(run.verify.stdout, '', `${label}: no receipt`);
    assert.equal(run.verify.stderr, `${expectedLine}\n`, `${label}: exact stderr`);
    assert.deepEqual(readdirSync(run.candidateDir), [], `${label}: candidate dir emptied`);
    const after = run.steps.slice(run.steps.findIndex((step) => step.name === VERIFY_STEP) + 1);
    assert.ok(after.length > 0 && after.every(({ outcome }) => outcome === 'skipped'), `${label}: no later step ran`);
    assert.equal(run.npmCalls, '', `${label}: no npm calls`);
    assert.ok(!run.verify.stderr.includes('secret-query-token') && !run.verify.stdout.includes('secret-query-token'), `${label}: no redirect query leaked`);
  };

  for (const name of [CORE, CLIENT, NODE, DEMOSDK]) {
    test(`both buyer jobs stop before any later step when the archive of ${name} is missing, changed by one byte, cut short, behind another host or late`, async () => {
      const { checkout, bundle, record, demoUrl, plan } = makeDownloadFixture();
      const { file, version } = bundle.find((item) => item.name === name);
      const line = record.packages.find((candidate) => candidate.name === name);
      const url = line?.locator ?? demoUrl;
      const stopBoth = async (given, answers, status, expectedLine, label) => {
        const runs = await Promise.all(BUYER_JOBS.map((job) => runBuyerWithPlan(job, checkout, given, answers)));
        for (const run of runs) assertFailed(run, status, expectedLine, `${name} ${label}`);
        return runs;
      };
      for (const [label, answer, status, problem] of [
        ['missing', { kind: 'status', status: 404 }, 2, 'download failed with status 404'],
        ['changed by one byte', { kind: 'file', file: withOneByteChanged(file) }, 2, 'downloaded archive sha512 mismatch'],
        ['cut short', { kind: 'truncated', file }, 2, 'archive download truncated'],
        ['behind another host', { kind: 'redirect', location: 'https://other.invalid/a.tgz?token=secret-query-token' }, 1, 'unsafe redirect'],
      ]) {
        for (const { requests } of await stopBoth(record, { ...plan, [url]: answer }, status, `${quoted(name)}: ${problem}`, label)) assert.ok(requests.includes(url), `${name} ${label}: it was requested`);
      }
      for (const locator of line ? [url.replace('https://github.com/', 'https://github.com:8443/'), url.replace(/[^/]+$/, 'other.tgz')] : []) {
        const given = { ...record, packages: record.packages.map((other) => (other === line ? { ...line, locator } : other)) };
        for (const { requests } of await stopBoth(given, plan, 1, `${quoted(name)} ${version}: unsafe archive locator`, locator)) assert.deepEqual(requests, [], locator);
      }
      replaceOnce(checkout, VERIFIER, 'const FETCH_DEADLINE_MS = 30_000;', 'const FETCH_DEADLINE_MS = 200;');
      await stopBoth(record, { ...plan, [url]: { kind: 'hang' } }, 2, 'archive download timed out', 'late');
    });
  }

  test('both buyer jobs check each record address and follow the permitted redirects within one deadline', async () => {
    const { checkout, plan, record, demoUrl, bundle } = makeDownloadFixture();
    for (const [index, line] of record.packages.entries()) {
      for (const locator of malformedLocators(line.locator)) {
        const given = structuredClone(record);
        given.packages[index].locator = locator;
        await bothJobsStop(checkout, given, 2, [`approval record: malformed package line ${index + 1}`], locator);
      }
    }
    for (const { name } of bundle) {
      const url = record.packages.find((line) => line.name === name)?.locator ?? demoUrl;
      for (const { responses, requests, status, problem } of redirectCases(plan, url)) {
        for (const job of BUYER_JOBS) {
          const run = await runBuyerWithPlan(job, checkout, record, { ...plan, ...responses }, { passNpm: status === 0 });
          if (status === 0) {
            assert.equal(run.verify.status, 0, run.verify.stderr);
            assert.equal(run.steps.find((step) => step.run === BUYER_SDK_INPUT).status, 0);
          } else {
            assertFailed(run, status, `${quoted(name)}: ${problem}`, job);
          }
          assert.deepEqual(run.requests.sort(), requests, `${job} ${name}`);
          for (const step of run.steps) assert.doesNotMatch(step.stdout + step.stderr, /redirect-query/);
        }
      }
    }
    replaceOnce(checkout, VERIFIER, 'const FETCH_DEADLINE_MS = 30_000;', `const FETCH_DEADLINE_MS = ${REDIRECT_DEADLINE_MS};`);
    for (const url of Object.keys(plan)) {
      const { responses, requests } = delayedRedirect(plan, url);
      for (const job of BUYER_JOBS) {
        const run = await runBuyerWithPlan(job, checkout, record, responses);
        assertFailed(run, 2, 'archive download timed out', job);
        assert.deepEqual(run.requests.sort(), requests, url);
      }
    }
  });

  test('an archive that is missing, changed by one byte, cut short, over the size limit, late, at an unsafe address, behind an unsafe redirect or without its approved wire record stops the whole install', async () => {
    // Missing (404), valid archive with right package.json and other content (sha512 mismatch), cut short
    const base = makeDownloadFixture();
    const coreUrl = base.record.packages.find((line) => line.name === CORE).locator;
    const coreFile = base.bundle.find((item) => item.name === CORE).file;
    const changedValidFile = path.join(makeTempDir('changed-valid'), 'other.tgz');
    writeFileSync(changedValidFile, makeTgz({
      'package/package.json': JSON.stringify({ name: CORE, version: committed(CORE).version, exports: { './wire': './wire.js' } }),
      'package/wire.js': 'export const TP1_APPROVED_IDENTITY_RECORD = Object.freeze({});\n',
      'package/extra.txt': 'other archive content\n',
    }));

    for (const [label, override, expectedLine] of [
      ['missing', { [coreUrl]: { kind: 'status', status: 404 } }, `${quoted(CORE)}: download failed with status 404`],
      ['demosdk missing', { [base.demoUrl]: { kind: 'status', status: 404 } }, `${quoted(DEMOSDK)}: download failed with status 404`],
      ['changed valid archive', { [coreUrl]: { kind: 'file', file: changedValidFile } }, `${quoted(CORE)}: downloaded archive sha512 mismatch`],
      ['cut short', { [coreUrl]: { kind: 'truncated', file: coreFile } }, `${quoted(CORE)}: archive download truncated`],
    ]) {
      for (const job of BUYER_JOBS) {
        assertFailed(await runBuyerWithPlan(job, base.checkout, base.record, { ...base.plan, ...override }), 2, expectedLine, `${job} ${label}`);
      }
    }

    // Size limit: an endless stream. The copied verifier gets a 1 MiB limit, so the real fetch deadline cannot come first on a slow machine.
    const large = makeDownloadFixture();
    replaceOnce(large.checkout, 'scripts/ci/sdk-input.mjs', 'export const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;', 'export const MAX_ARCHIVE_BYTES = 1024 * 1024;');
    const largeUrl = large.record.packages.find((line) => line.name === CORE).locator;
    for (const job of BUYER_JOBS) {
      const run = await runBuyerWithPlan(job, large.checkout, large.record, { ...large.plan, [largeUrl]: { kind: 'stream', endless: true } });
      assertFailed(run, 2, `${quoted(CORE)}: archive exceeds ${1024 * 1024} bytes`, `${job} over the size limit`);
    }

    // Shared deadline: hanging archive and slow redirect chain
    const late = makeDownloadFixture();
    replaceOnce(late.checkout, VERIFIER, 'const FETCH_DEADLINE_MS = 30_000;', 'const FETCH_DEADLINE_MS = 200;');
    const lateUrl = late.record.packages.find((line) => line.name === CORE).locator;
    for (const job of BUYER_JOBS) {
      assertFailed(await runBuyerWithPlan(job, late.checkout, late.record, { ...late.plan, [lateUrl]: { kind: 'hang' } }), 2, 'archive download timed out', `${job} hang`);
      const hop1 = 'https://release-assets.githubusercontent.com/hop1/a.tgz?sig=secret-query-token';
      assertFailed(await runBuyerWithPlan(job, late.checkout, late.record, {
        ...late.plan,
        [lateUrl]: { kind: 'redirect', location: hop1, delayMs: 120 },
        [hop1]: { kind: 'redirect', location: 'https://release-assets.githubusercontent.com/hop2/a.tgz?sig=secret-query-token', delayMs: 150 },
      }), 2, 'archive download timed out', `${job} slow redirect`);
    }

    // Unsafe locator: nonstandard port or wrong filename (exit 1, zero requests)
    for (const [label, badLocator] of [
      ['explicit port', `https://github.com:8443/DACS-Agent-commerce/dacs-sdk/releases/download/${'1'.repeat(40)}/${candidateArchiveName({ name: CORE, version: committed(CORE).version })}`],
      ['wrong filename', `https://github.com/DACS-Agent-commerce/dacs-sdk/releases/download/${'1'.repeat(40)}/other.tgz`],
    ]) {
      const rec = structuredClone(base.record);
      rec.packages.find((line) => line.name === CORE).locator = badLocator;
      for (const job of BUYER_JOBS) {
        const run = await runBuyerWithPlan(job, base.checkout, rec, base.plan);
        assertFailed(run, 1, `${quoted(CORE)} ${committed(CORE).version}: unsafe archive locator`, `${job} ${label}`);
        assert.deepEqual(run.requests, [], `${job} ${label}: zero requests`);
      }
    }

    // Redirects: allowed github.com -> release-assets.githubusercontent.com with signed query passes without leaking query; unsafe redirects refuse
    const signedHop = 'https://release-assets.githubusercontent.com/asset/core.tgz?X-Amz-Signature=secret-query-token';
    const okRedirect = await runBuyerWithPlan('buyer', base.checkout, base.record, {
      ...base.plan,
      [coreUrl]: { kind: 'redirect', location: signedHop },
      [signedHop]: { kind: 'file', file: coreFile },
    }, { passNpm: true });
    assert.equal(okRedirect.verify.status, 0, okRedirect.verify.stderr);
    assert.ok(okRedirect.requests.includes('https://release-assets.githubusercontent.com/asset/core.tgz'));
    assert.ok(!okRedirect.verify.stdout.includes('secret-query-token'));

    const hopA = 'https://release-assets.githubusercontent.com/h1.tgz';
    const hopB = 'https://release-assets.githubusercontent.com/h2.tgz';
    const hopC = 'https://release-assets.githubusercontent.com/h3.tgz';
    const hopD = 'https://release-assets.githubusercontent.com/h4.tgz';
    const portHop = 'https://release-assets.githubusercontent.com:8443/a.tgz';
    const userHop = 'https://user@release-assets.githubusercontent.com/a.tgz';
    const passHop = 'https://:pass@release-assets.githubusercontent.com/a.tgz';
    const credHop = 'https://user:pass@release-assets.githubusercontent.com/a.tgz';
    for (const [label, planOverride, status, expectedLine] of [
      ['downgrade to http', { [coreUrl]: { kind: 'redirect', location: 'http://release-assets.githubusercontent.com/a.tgz?tok=secret-query-token' } }, 1, `${quoted(CORE)}: unsafe redirect`],
      ['another host', { [coreUrl]: { kind: 'redirect', location: 'https://evil.invalid/a.tgz?tok=secret-query-token' } }, 1, `${quoted(CORE)}: unsafe redirect`],
      ['explicit port in redirect', { [coreUrl]: { kind: 'redirect', location: portHop }, [portHop]: { kind: 'file', file: coreFile } }, 1, `${quoted(CORE)}: unsafe redirect`],
      ['username in redirect', { [coreUrl]: { kind: 'redirect', location: userHop }, [userHop]: { kind: 'file', file: coreFile } }, 1, `${quoted(CORE)}: unsafe redirect`],
      ['password in redirect', { [coreUrl]: { kind: 'redirect', location: passHop }, [passHop]: { kind: 'file', file: coreFile } }, 1, `${quoted(CORE)}: unsafe redirect`],
      ['credentials in redirect', { [coreUrl]: { kind: 'redirect', location: credHop }, [credHop]: { kind: 'file', file: coreFile } }, 1, `${quoted(CORE)}: unsafe redirect`],
      ['demosdk off registry', { [base.demoUrl]: { kind: 'redirect', location: 'https://release-assets.githubusercontent.com/d.tgz' } }, 1, `${quoted(DEMOSDK)}: unsafe redirect`],
      ['fourth hop', { [coreUrl]: { kind: 'redirect', location: hopA }, [hopA]: { kind: 'redirect', location: hopB }, [hopB]: { kind: 'redirect', location: hopC }, [hopC]: { kind: 'redirect', location: hopD } }, 1, `${quoted(CORE)}: too many redirects`],
      ['missing Location', { [coreUrl]: { kind: 'redirect' } }, 2, `${quoted(CORE)}: redirect missing Location`],
      ['malformed Location', { [coreUrl]: { kind: 'redirect', location: 'http://[::1' } }, 2, `${quoted(CORE)}: malformed redirect Location`],
    ]) {
      for (const job of BUYER_JOBS) {
        const run = await runBuyerWithPlan(job, base.checkout, base.record, { ...base.plan, ...planOverride });
        assertFailed(run, status, expectedLine, `${job} ${label}`);
      }
    }

    // Missing ./wire target and missing TP1_APPROVED_IDENTITY_RECORD
    for (const [label, bundleOptions, expectedLine] of [
      ['missing ./wire export', { coreWireTarget: null }, `${quoted(CORE)}: missing ./wire export`],
      ['missing ./wire file', { includeCoreWireFile: false }, `${quoted(CORE)}: missing TP1_APPROVED_IDENTITY_RECORD in ./wire`],
      ['missing TP1_APPROVED_IDENTITY_RECORD', { coreWireText: 'export const other = 1;\n' }, `${quoted(CORE)}: missing TP1_APPROVED_IDENTITY_RECORD in ./wire`],
    ]) {
      const noWire = makeDownloadFixture({ bundleOptions });
      for (const job of BUYER_JOBS) {
        assertFailed(await runBuyerWithPlan(job, noWire.checkout, noWire.record, noWire.plan), 2, expectedLine, `${job} ${label}`);
      }
    }

    // Fetch double self-controls: unknown URL fails; sdk-input.mjs writes nothing to fetch log
    const emptyPlanDouble = createFetchPlan({});
    const planWithoutCore = { ...base.plan };
    delete planWithoutCore[coreUrl];
    const unknownRun = await runBuyerWithPlan('buyer', base.checkout, base.record, planWithoutCore);
    assertFailed(unknownRun, 2, `${quoted(CORE)}: download failed`, 'unknown URL fails');
    const sdkProbe = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'ci', 'sdk-input.mjs'), '--prepare', 'root'], { cwd: REPO_ROOT, env: { ...process.env, ...emptyPlanDouble.env }, encoding: 'utf8' });
    assert.equal(sdkProbe.status, 0, sdkProbe.stderr);
    assert.deepEqual(emptyPlanDouble.requests(), []);
  });

  test('a record that agrees with every lock fetches and verifies every archive and reaches both installs', async () => {
    const fixture = makeDownloadFixture();
    const assertDelivery = ({ checkout, record, plan }, run) => {
      const demo = readJson(path.join(checkout, STDIO_LOCK)).packages[`node_modules/${DEMOSDK}`];
      const items = [...lockedPackages(checkout), { name: DEMOSDK, version: demo.version, integrity: demo.integrity }].sort((a, b) => (a.name < b.name ? -1 : 1));
      const archives = items.map(({ name, version, integrity }) => ({ name, version, sha512: Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex') }));
      const expected = { revision: record.revision, candidateDir: run.candidateDir, archives };
      assert.equal(run.verify.stdout, `${JSON.stringify(expected)}\n`);
      assert.deepEqual(run.requests.sort(), Object.keys(plan).sort());
      const files = items.map(candidateArchiveName);
      assert.deepEqual(readdirSync(run.candidateDir).sort(), [...files].sort());
      assert.equal(run.steps.find((step) => step.run === BUYER_SDK_INPUT).status, 0);
      assert.deepEqual(run.calls.filter((line) => line.includes(' cache add ')).map((line) => line.split(' cache add ')[1].split(' --cache ')[0]), files.map((file) => path.join(run.candidateDir, file)));
      assert.deepEqual(run.calls.filter((line) => line.includes(' ci ')).map((line) => path.relative(checkout, line.split(' ci ')[0])), BUYER_ROOTS);
    };
    const expectedFiles = fixture.bundle.map(({ filename }) => filename).sort();
    for (const job of BUYER_JOBS) {
      const run = await runBuyerWithPlan(job, fixture.checkout, fixture.record, fixture.plan, { passNpm: true });
      assert.equal(run.verify.status, 0, `${job}: ${run.verify.stderr}`);
      assertDelivery(fixture, run);
      assert.equal(run.requests.length, 4, `${job}: one request per archive`);
      const receipt = JSON.parse(run.verify.stdout);
      assert.equal(receipt.revision, fixture.record.revision);
      assert.equal(receipt.candidateDir, run.candidateDir);
      assert.deepEqual(receipt.archives.map(({ name }) => name), [CORE, CLIENT, NODE, DEMOSDK].sort());
      assert.deepEqual(readdirSync(run.candidateDir).sort(), expectedFiles);
      assert.equal(run.steps.find((s) => s.run === BUYER_SDK_INPUT).status, 0, `${job}: real sdk-input passed`);
      const cacheAdds = run.calls.filter((line) => line.includes(' cache add '));
      assert.equal(cacheAdds.length, 4, `${job}: 4 cache adds`);
      assert.deepEqual(cacheAdds.map((line) => path.basename(line.split(' ')[3])), fixture.bundle.sort((a, b) => (a.name < b.name ? -1 : 1)).map(({ filename }) => filename));
      assert.ok(run.calls.some((line) => line.startsWith(`${path.join(fixture.checkout, 'stdio-mcp')} ci `)), `${job}: stdio-mcp installed`);
      assert.ok(run.calls.some((line) => line.startsWith(`${path.join(fixture.checkout, 'stdio-mcp', 'buyer')} ci `)), `${job}: stdio-mcp/buyer installed`);
    }

    // Repeat with a fourth SDK package
    const seller = { name: '@kynesyslabs/dacs-seller', version: '0.1.0' };
    const fourthFix = makeDownloadFixture({ extra: [seller] });
    const fourthRuns = () => Promise.all(BUYER_JOBS.map((job) => runBuyerWithPlan(job, fourthFix.checkout, fourthFix.record, fourthFix.plan, { passNpm: true })));
    for (const fourthRun of await fourthRuns()) {
      assert.equal(fourthRun.verify.status, 0, fourthRun.verify.stderr);
      assertDelivery(fourthFix, fourthRun);
      assert.equal(fourthRun.requests.length, 5);
      assert.equal(JSON.parse(fourthRun.verify.stdout).archives.length, 5);
      assert.deepEqual(readdirSync(fourthRun.candidateDir).sort(), fourthFix.bundle.map(({ filename }) => filename).sort());
      assert.equal(fourthRun.calls.filter((line) => line.includes(' cache add ')).length, 5);
    }
    // Control: a verifier copy that names three packages leaves the fourth to the SDK input check, which stops both jobs before npm
    replaceOnce(fourthFix.checkout, VERIFIER, '    ...lines.map(', `    ...lines.filter(({ name }) => ['${CORE}', '${CLIENT}', '${NODE}'].includes(name)).map(`);
    for (const typed of await fourthRuns()) {
      assert.deepEqual([typed.requests.length, typed.verify.status, typed.steps.find((s) => s.run === BUYER_SDK_INPUT).status, typed.calls], [4, 0, 2, []]);
    }

    // Control: removing each verified file before sdk-input stops with exit 2 and zero npm calls
    for (const { filename } of fixture.bundle) for (const job of BUYER_JOBS) {
      const removedRun = await runBuyerWithPlan(job, fixture.checkout, fixture.record, fixture.plan, {
        passNpm: true,
        before: (step, ctx) => {
          if (step.run === BUYER_SDK_INPUT) rmSync(path.join(ctx.env.DACS_BUYER_CANDIDATE_DIR, filename));
        },
      });
      assert.equal(removedRun.verify.status, 0);
      assert.equal(removedRun.steps.find((s) => s.run === BUYER_SDK_INPUT).status, 2);
      assert.deepEqual(removedRun.calls, []);
    }
  });
  test('the committed approved owner entry covers only the three pinned archives, refuses any changed version, digest or fourth package before fetch, and leaves demosdk on its own lock rule', async () => {
    const COMMITTED_HASHES = ['5d8df0cdc378591d0092ee79220532b03b2502e51d6f62c00df36a51b4bd9063', 'd2f414ed239e8b39b01f2c87ce6c33aa36e513abe7e0c8ce76a2f46585680a19', '88e134e90a7ac64bb2c68e68156c01e01fbb590ea812b20c67f2193b34a18fdb', 'f99242bd2147ae119e2899e5a88779c03fb7d79d0adfe361f2fc4ff5ab32f5cf'];
    const makeCommittedCheckout = (plant) => {
      const dir = makeBuyerCheckout(plant);
      cpSync(path.join(REPO_ROOT, VERIFIER), path.join(dir, VERIFIER));
      return dir;
    };
    const recordFor = (dir) => ({ ...approvalRecord(dir), ownerLines: [...COMMITTED_HASHES] });

    // Exact 3 pinned packages pass coverage and reach fetch (404 from local double proves coverage passed without real network)
    const exactDir = makeCommittedCheckout();
    const exactRec = recordFor(exactDir);
    const demoUrl = readJson(path.join(exactDir, STDIO_LOCK)).packages[`node_modules/${DEMOSDK}`].resolved;
    const plan404 = Object.fromEntries([...exactRec.packages.map((line) => [line.locator, { kind: 'status', status: 404 }]), [demoUrl, { kind: 'status', status: 404 }]]);
    const reached = await runBuyerWithPlan('buyer', exactDir, exactRec, plan404);
    assert.equal(reached.verify.status, 2, reached.verify.stderr);
    assert.ok(reached.requests.length > 0, 'the three pinned packages passed approval coverage');

    // Changed version, changed digest, or fourth package -> exit 1 not covered, zero requests
    const badVersion = makeCommittedCheckout(({ editJson }) => {
      for (const root of BUYER_ROOTS) lockSdkPackage(editJson, root, { name: CLIENT, version: OTHER_VERSION, integrity: committed(CLIENT).integrity });
    });
    const resVer = await runBuyerWithPlan('buyer', badVersion, recordFor(badVersion), {});
    assert.deepEqual([resVer.verify.status, resVer.verify.stderr, resVer.requests], [1, `${quoted(CLIENT)} ${OTHER_VERSION}: not covered by the owner's approval\n`, []]);

    const badDigest = makeCommittedCheckout(({ editJson }) => {
      const other = otherIntegrity(committed(NODE).integrity);
      for (const root of BUYER_ROOTS) lockSdkPackage(editJson, root, { name: NODE, version: committed(NODE).version, integrity: other });
    });
    const resDig = await runBuyerWithPlan('buyer', badDigest, recordFor(badDigest), {});
    assert.deepEqual([resDig.verify.status, resDig.verify.stderr, resDig.requests], [1, `${quoted(NODE)} ${committed(NODE).version}: not covered by the owner's approval\n`, []]);

    const fourthPkg = makeCommittedCheckout(({ editJson }) => {
      for (const root of BUYER_ROOTS) lockSdkPackage(editJson, root, { name: '@kynesyslabs/dacs-seller', version: '0.1.0', integrity: integrityOf('seller') });
    });
    const resFourth = await runBuyerWithPlan('buyer', fourthPkg, recordFor(fourthPkg), {});
    assert.deepEqual([resFourth.verify.status, resFourth.verify.stderr, resFourth.requests], [1, '"@kynesyslabs/dacs-seller" 0.1.0: not covered by the owner\'s approval\n', []]);

    // Each of the three packages in turn: its version, its digest and its name are compared, each on its own
    for (const name of [CORE, CLIENT, NODE]) {
      const { version, integrity } = committed(name);
      await Promise.all([['version', { name, version: OTHER_VERSION, integrity }], ['digest', { name, version, integrity: otherIntegrity(integrity) }], ['name', { name: `${name}-other`, version, integrity }]].map(async ([label, other]) => {
        const changed = makeCommittedCheckout(({ editJson }) => {
          for (const root of BUYER_ROOTS) lockSdkPackage(editJson, root, other);
          if (other.name === CORE) lockSdkPackage(editJson, 'http-mcp', other);
        });
        const run = await runBuyerWithPlan('buyer', changed, recordFor(changed), {});
        assert.deepEqual([run.verify.status, run.verify.stderr, run.requests, run.npmCalls], [1, `${quoted(other.name)} ${other.version}: not covered by the owner's approval\n`, [], ''], `${name}: another ${label}`);
      }));
    }

    // demosdk keeps its own rule and is never covered by the owner answer
    const withDemoLine = recordFor(exactDir);
    withDemoLine.packages.push(approvalLine({ name: DEMOSDK, ...committed(DEMOSDK) }));
    const resDemo = await runBuyerWithPlan('buyer', exactDir, withDemoLine, {});
    assert.deepEqual([resDemo.verify.status, resDemo.verify.stderr, resDemo.requests], [2, `approval record: ${quoted(DEMOSDK)} takes no line\n`, []]);
    assert.doesNotMatch(readFileSync(path.join(REPO_ROOT, VERIFIER), 'utf8').match(/const OWNER_APPROVALS = \[[\s\S]*?\n\];/)[0], /demosdk/);
  });
}

registerBuyerArchiveTests();

const PIN_FILES = ['stdio-mcp/buyer/test/buyer/install.test.mjs', 'stdio-mcp/buyer/test/installed/install-archive.test.mjs', 'stdio-mcp/scripts/thin-plugin.config.json', 'stdio-mcp/test/thin-plugin-inventory.test.mjs'];
/** The two places that name earlier archives on purpose; each value there must differ from every digest of today's set. */
const EARLIER_ARCHIVES = { 'stdio-mcp/buyer/test/installed/install-archive.test.mjs': /^const previousCoreDigest = .*$/m, 'test/ci/sdk-pin-digests.test.mjs': /^const USED_ARCHIVES = \[\n(?: {2}\{.*\n)+\];$/m };
const FULL_DIGEST = /sha512-[A-Za-z0-9+/]{86}==/g;
const VERSION_LITERAL = /['"](\d+\.\d+\.\d+(?:-[\w.]+)?)['"]/g;
const OWN_VERSION = /@kynesyslabs\/[\w-]+['"], version: /;

/** The tracked files that may repeat a version or digest of the buyer's SDK packages, by path: those that name the core package, and every lock and manifest that pins it. */
function pinTexts() {
  const files = ['stdio-mcp', 'scripts', 'test', '.github'].flatMap((folder) => walkFiles(folder)).map((file) => path.relative(REPO_ROOT, file));
  const texts = Object.fromEntries(files.filter((file) => !/\.(?:png|woff2?|tgz)$/.test(file)).map((file) => [file, readFileSync(path.join(REPO_ROOT, file), 'utf8')]));
  return { ...Object.fromEntries(Object.entries(texts).filter(([, text]) => text.includes(CORE))), [HTTP_LOCK]: readFileSync(path.join(REPO_ROOT, HTTP_LOCK), 'utf8') };
}

const EARLIER_VERSIONS = ['0.1.0-alpha.2', '0.1.0-alpha.3'];

/** Match one verifier row per earlier archive against the complete entry in the SDK digest history. */
function currentApprovals(texts, problems) {
  const file = 'test/ci/sdk-pin-digests.test.mjs';
  const [history = ''] = EARLIER_ARCHIVES[file].exec(texts[file]) ?? [];
  const rows = [...history.matchAll(/\{ package: '([^']+)', version: '([^']+)', sha512: '(sha512-[A-Za-z0-9+/]{86}==)' \}/g)];
  const source = texts[VERIFIER] ?? '';
  const [approvals = ''] = source.match(/const OWNER_APPROVALS = \[[\s\S]*?\n\];/) ?? [];
  const current = approvals.split('\n');
  for (const [version, name] of EARLIER_VERSIONS.flatMap((earlier) => [CORE, CLIENT, NODE].map((pkg) => [earlier, pkg]))) {
    const matches = rows.filter(([, pkg, earlier]) => pkg === name && earlier === version);
    if (matches.length !== 1) {
      problems.push(`${file}: ${quoted(name)} ${version}: expected one earlier archive`);
      continue;
    }
    const [, , , digest] = matches[0];
    const index = current.indexOf(`      { name: '${name}', version: '${version}', integrity: '${digest}' },`);
    if (index < 0) problems.push(`${VERIFIER}: ${quoted(name)}: missing earlier approval`);
    else current.splice(index, 1);
  }
  if (current.some((line) => EARLIER_VERSIONS.some((version) => line.includes(`version: '${version}'`)))) problems.push(`${VERIFIER}: unexpected earlier approval`);
  return source.replace(approvals, current.join('\n'));
}

/** Every repeated version or digest in `texts` (`{ file: text }`) that differs from its lock: core from the http-mcp lock, the other packages from the buyer lock. */
function pinProblems(texts) {
  const entries = (file) => JSON.parse(texts[file]).packages;
  const entry = (file, name) => entries(file)[`node_modules/${name}`] ?? {};
  const names = Object.keys(entries(BUYER_LOCK)).map((key) => key.split('node_modules/').at(-1)).filter((name) => name.startsWith('@kynesyslabs/') && name !== DEMOSDK);
  const pins = new Map(names.map((name) => [name, { ...entry(name === CORE ? HTTP_LOCK : BUYER_LOCK, name), from: name === CORE ? HTTP_LOCK : BUYER_LOCK }]));
  const digests = [...pins.values()].map(({ integrity }) => integrity);
  const problems = [];
  for (const root of BUYER_ROOTS) {
    const [manifest, lock] = [`${root}/package.json`, `${root}/package-lock.json`];
    for (const [name, pin] of pins) {
      const own = entry(lock, name);
      if (own.version === pin.version && own.integrity !== pin.integrity) problems.push(`${lock}: ${quoted(name)} ${pin.version}: same version, different archive than ${pin.from}`);
      else if (own.version !== pin.version) problems.push(`${lock}: ${quoted(name)}: different version than ${pin.from}`);
      for (const [file, table] of [[manifest, JSON.parse(texts[manifest]).dependencies], [lock, entries(lock)[''].dependencies]]) {
        if (table[name] !== pin.version) problems.push(`${file}: the dependency ${quoted(name)}: different version than ${pin.from}`);
      }
    }
  }
  for (const [file, whole] of Object.entries({ ...texts, [VERIFIER]: currentApprovals(texts, problems) })) {
    if (file.endsWith('package-lock.json')) continue;
    const [earlier = ''] = EARLIER_ARCHIVES[file]?.exec(whole) ?? [];
    for (const [digest] of earlier.matchAll(FULL_DIGEST)) if (digests.includes(digest)) problems.push(`${file}: an earlier archive is a current one`);
    const text = whole.replace(earlier, '');
    const nameBefore = (index) => text.slice(0, index).match(/@kynesyslabs\/[\w-]+/g)?.at(-1);
    for (const match of text.matchAll(FULL_DIGEST)) {
      const name = nameBefore(match.index);
      if (pins.has(name) && match[0] !== pins.get(name).integrity) problems.push(`${file}: ${quoted(name)}: same version, different archive than ${pins.get(name).from}`);
    }
    if (!PIN_FILES.includes(file)) continue;
    for (const match of text.matchAll(VERSION_LITERAL)) {
      const line = text.slice(text.lastIndexOf('\n', match.index) + 1, match.index);
      if (OWN_VERSION.test(line) && match[1] !== pins.get(nameBefore(match.index))?.version) problems.push(`${file}: ${quoted(nameBefore(match.index))}: different version`);
    }
    for (const [archive] of text.matchAll(/kynesyslabs-[\w.-]+\.tgz/g)) {
      if (![...pins].some(([name, { version }]) => archive === `${name.slice(1).replace('/', '-')}-${version}.tgz`)) problems.push(`${file}: ${archive} is no archive of the locks`);
    }
  }
  return problems;
}

test('every repeated buyer SDK version and digest equals its lock', async (t) => {
  const texts = pinTexts();
  const digestsIn = (file) => [...texts[file].replace(EARLIER_ARCHIVES[file] ?? /(?!)/, '').matchAll(FULL_DIGEST)].map(([digest]) => digest);

  await t.test('the committed files agree, and the scan reads all of them', () => {
    assert.deepEqual(pinProblems(texts), []);
    const three = [CORE, CLIENT, NODE].map((name) => committed(name).integrity);
    for (const file of [...PIN_FILES, BUYER_LOCK]) assert.equal(new Set(digestsIn(file).filter((digest) => three.includes(digest))).size, 3, `${file} names the three archives`);
    for (const [file, pattern] of Object.entries(EARLIER_ARCHIVES)) assert.match(texts[file], pattern, `${file} still names its earlier archives`);
  });

  await t.test('the verifier names each earlier approval exactly once and keeps current digests separate', () => {
    const source = texts[VERIFIER];
    const changed = (text) => pinProblems({ ...texts, [VERIFIER]: text });
    for (const [version, name] of EARLIER_VERSIONS.flatMap((earlier) => [CORE, CLIENT, NODE].map((pkg) => [earlier, pkg]))) {
      const row = source.split('\n').find((line) => line.includes(`{ name: '${name}', version: '${version}', integrity: '`));
      const [digest] = row.match(FULL_DIGEST);
      const missing = `${VERIFIER}: ${quoted(name)}: missing earlier approval`;
      const extra = `${VERIFIER}: unexpected earlier approval`;
      const different = `${VERIFIER}: ${quoted(name)}: same version, different archive than ${name === CORE ? HTTP_LOCK : BUYER_LOCK}`;
      assert.deepEqual(changed(source.replace(row, '')), [missing]);
      assert.deepEqual(changed(source.replace(row, `${row}\n${row}`)), [extra, different]);
      assert.deepEqual(changed(source.replace(row, `${row}\n${row.replace(digest, committed(name).integrity)}`)), [extra]);
      const digit = digest.slice(7).match(/\d/).index + 7;
      const edited = digest.slice(0, digit) + (digest[digit] === '0' ? '1' : '0') + digest.slice(digit + 1);
      assert.deepEqual(changed(source.replace(digest, edited)), [missing, extra, different]);
      assert.deepEqual(changed(source.replace(committed(name).integrity, digest)), [different]);
      assert.deepEqual(changed(source.replace(row, row.replace(version, OTHER_VERSION))), [missing, different]);
    }
  });

  await t.test('one changed digest in any of the files is found and names the file', () => {
    for (const file of PIN_FILES) {
      for (const name of [CORE, CLIENT, NODE]) {
        const { integrity } = committed(name);
        const problems = pinProblems({ ...texts, [file]: texts[file].replace(integrity, otherIntegrity(integrity)) });
        assert.equal(problems.length, 1, `${file} ${name}`);
        assert.ok(problems[0].startsWith(`${file}: ${quoted(name)}: same version, different archive`), problems[0]);
      }
      const [client, node] = [CLIENT, NODE].map((name) => committed(name).integrity);
      const swapped = texts[file].replace(client, 'swap').replace(node, client).replace('swap', node);
      assert.equal(pinProblems({ ...texts, [file]: swapped }).length, 2, `${file}: the client and node digests change places`);
    }
  });

  await t.test('a changed digest in a buyer lock, a changed version and an http-mcp lock that moves alone are found', () => {
    const edited = (file, edit) => {
      const value = JSON.parse(texts[file]);
      edit(value);
      return { ...texts, [file]: JSON.stringify(value) };
    };
    for (const name of [CORE, CLIENT, NODE]) {
      const problems = pinProblems(edited(STDIO_LOCK, ({ packages }) => { packages[`node_modules/${name}`].integrity = integrityOf('other'); }));
      assert.ok(problems.some((problem) => problem.startsWith(`${STDIO_LOCK}: ${quoted(name)} `) && problem.includes('same version, different archive')), name);
    }
    const manifest = 'stdio-mcp/buyer/package.json';
    assert.deepEqual(pinProblems(edited(manifest, ({ dependencies }) => { dependencies[CLIENT] = OTHER_VERSION; })), [`${manifest}: the dependency ${quoted(CLIENT)}: different version than ${BUYER_LOCK}`]);
    const moved = pinProblems(edited(HTTP_LOCK, ({ packages }) => { packages[`node_modules/${CORE}`].integrity = integrityOf('other'); }));
    for (const file of [STDIO_LOCK, BUYER_LOCK, ...PIN_FILES]) assert.ok(moved.some((problem) => problem.startsWith(`${file}: `)), file);
    for (const file of PIN_FILES.slice(0, 2)) {
      const { version } = committed(CLIENT);
      const problems = pinProblems({ ...texts, [file]: texts[file].replace(`${CLIENT}', version: '${version}`, `${CLIENT}', version: '${OTHER_VERSION}`) });
      assert.deepEqual(problems, [`${file}: ${quoted(CLIENT)}: different version`]);
    }
    const installed = PIN_FILES[1];
    assert.equal(pinProblems({ ...texts, [installed]: texts[installed].replace(/kynesyslabs-dacs-node-[\w.-]+\.tgz/, `kynesyslabs-dacs-node-${OTHER_VERSION}.tgz`) }).length, 1);
    const [previous] = EARLIER_ARCHIVES[installed].exec(texts[installed]);
    assert.deepEqual(pinProblems({ ...texts, [installed]: texts[installed].replace(previous, previous.replace(FULL_DIGEST, committed(NODE).integrity)) }), [`${installed}: an earlier archive is a current one`]);
  });
});
