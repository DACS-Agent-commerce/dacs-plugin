import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { isReleaseReadyKnownFindings, readKnownFindings } from '../../scripts/ci/import-check-known.mjs';
import { candidateArchiveName, MAX_ARCHIVE_BYTES } from '../../scripts/ci/sdk-input.mjs';
import { MATRIX, ROW_DEADLINES_MS } from '../../scripts/ci/test-all.mjs';
import { fixture as installedClient } from '../../stdio-mcp/test/thin-plugin-fixture.mjs';
import { REDIRECT_DEADLINE_MS, delayedRedirect, malformedLocators, redirectCases } from '../lib/buyer-archive-cases.mjs';
import { createFetchPlan, makeBuyerArchiveBundle, makeTgz, withOneByteChanged } from '../lib/buyer-fetch-double.mjs';
import { watchGate } from '../lib/buyer-gate-watch.mjs';
import { REPO_ROOT, makeTempDir } from '../lib/gate-fixtures.mjs';
import { CAPABILITY_FIXTURES, EARLIER_CHECKER } from '../lib/import-check-flow-fixtures.mjs';
import { IMPORT_ROWS, importSteps, interruptRunner, isRunning, makeImportProject, plantSuites, projectEnvironment, resultsOf, run, runTestAll, RUNNER, writeExecutable, writeFixtureConfig, writeReports } from '../lib/matrix-fixtures.mjs';
import { HTTP_TOOLS } from '../lib/real-graph-acceptance.mjs';
import {
  approvalLine, approvalRecord, BUYER_ROOTS, CLIENT, CORE, DEMOSDK, directoryOf, integrityOf, jobsOf, lockedPackages, lockSdkPackage, makeBuyerCheckout, NODE, otherIntegrity, parseStep, readJson, replaceOnce, setApprovedPackages, stepsOf,
  VERIFIER, withoutNetwork, workflows,
} from '../lib/workflow-fixtures.mjs';

const MATRIX_HEADER = '| Suite | Command | Prepared by | Runtime | Actions job | Owner card | Stage |';
/** The card that later delivers each pending row. A pending row may name a workflow that exists, but only under this owner. */
const PENDING_OWNERS = {
  'Checker regression suite': 'P50', 'W-6 import check, both plugins': 'P50', 'Buyer execution suite': 'P54c2d', 'Buyer runtime refusal on the floor': 'P49e',
};
const PENDING_SUITES = Object.keys(PENDING_OWNERS);
const [CHECKER, IMPORTS, BUYER, FLOOR] = PENDING_SUITES;
/** The Actions job cell of each pending row. */
const PENDING_JOBS = {
  [CHECKER]: '`import-check.yml`',
  [IMPORTS]: '`import-check.yml`',
  [BUYER]: '`buyer-archives.yml`, job `buyer` (started by hand)',
  [FLOOR]: '`buyer-archives.yml`, job `buyer-floor` (started by hand)',
};
const DIRECT_SUITES = ['Root gate, lib and CI tests', 'http-mcp, browser files included', 'stdio typecheck and unit tests'];
/** False until a real run of the import-check job on published SDK packages is recorded. It changes together with the two rows, never to follow them. */
const IMPORT_ROWS_DELIVERED = false;
/** The README lines of the two import rows once they are delivered. */
const DELIVERED_LINES = {
  [CHECKER]: `| ${CHECKER} | \`npm run test:thin-plugin\` in \`stdio-mcp\` | \`node scripts/ci/import-check.mjs prepare --plugin stdio\` validates SDK input, installs and builds in the prepared tree at \`<runRoot>/stdio/preparation/source/stdio-mcp\` | 22.23.3 | \`import-check.yml\`, job \`import-check\` | P50 | delivered |`,
  [IMPORTS]: `| ${IMPORTS} | ${IMPORT_ROWS[1].commands.map((command) => `\`${command}\``).join(', ')} at the root | \`import-check\` validates SDK input before installs for \`http-mcp\` and \`stdio-mcp\` in separate prepared trees and builds stdio | 22.23.3 | \`import-check.yml\`, job \`import-check\` | P50 | delivered |`,
};
const COLUMNS = ['suite', 'command', 'prepared', 'runtime', 'job', 'owner', 'stage'];
const VERSION = /\d+\.\d+\.\d+/g;
const FLOOR_RUNTIME = '20.19.0';

const readme = () => readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
const inventory = () => JSON.parse(readFileSync(path.join(REPO_ROOT, 'scripts', 'ci', 'dependency-roots.json'), 'utf8')).roots;
const workflowTexts = () => Object.fromEntries(workflows().map(({ file, text }) => [file, text]));
const spans = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]);

/** The matrix rows of a README, each as an object keyed by COLUMNS. */
function matrixRows(text) {
  const lines = text.split('\n');
  const start = lines.indexOf(MATRIX_HEADER);
  assert.ok(start >= 0, 'the README holds the command matrix');
  const body = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith('|')) break;
    body.push(line);
  }
  return body.map((line) => Object.fromEntries(line.slice(1, -1).split('|').map((cell, index) => [COLUMNS[index], cell.trim()])));
}

/** A command that its workflow runs in parts: each shard runs the first part and adds only the shard option, and the last job runs the second one over the joined results. */
const WEB_AUDIT = 'node scripts/audit-deferred-passes.mjs test-events.jsonl';
const IN_PARTS = { 'npm run test:ci': ['npm run test:shard -- --shard ${{ matrix.shard }}/4', WEB_AUDIT] };
/** An npm command that checks or tests, up to the end of its line. */
const TEST_COMMAND = /\bnpm (?:test\b|run (?:typecheck|test:)).*$/;
/** The highest time limit that a job, or any job or step of a workflow, sets in minutes; undefined when there is none. */
const limitMinutes = (text) => [...text.matchAll(/^\s+timeout-minutes:\s*(\d+)\s*$/gm)].map(([, minutes]) => Number(minutes)).sort((first, second) => second - first)[0];

/** What one job does, read from its workflow text: its runtimes, the directories it runs `npm ci` in, its validation target and its steps. */
function jobFacts(text) {
  const steps = stepsOf(text);
  const commandLines = (step) => step.split('\n').map((line) => line.trim().replace(/^(?:- )?run: /, ''));
  const validationCommand = /sdk-input\.mjs --prepare (\S+)(?: --candidate-dir \S+)?$/m;
  const validation = steps.findIndex((step) => validationCommand.test(step));
  const installs = steps.flatMap((step, index) => (commandLines(step).some((line) => line.startsWith('npm ci')) ? [{ index, directory: directoryOf(text, step) }] : []));
  // A Node release that a later setup-node step replaces before the first install only packs the SDK archives; the suites never run on it.
  const setups = steps.slice(0, installs[0]?.index).filter((step) => step.includes('uses: actions/setup-node@'));
  const suiteText = setups.slice(0, -1).reduce((rest, step) => rest.replace(step, ''), text);
  return {
    steps,
    runtimes: [...new Set([...suiteText.matchAll(/^\s+node-version: (.+)$/gm)].flatMap((match) => match[1].match(VERSION) ?? []))],
    target: validationCommand.exec(steps[validation] ?? '')?.[1],
    validatedBeforeInstalls: validation >= 0 && installs.length > 0 && installs.every(({ index }) => index > validation),
    installDirectories: installs.map(({ directory }) => directory),
    runsCommand: (command, directory) => (IN_PARTS[command] ?? [command]).every((part) => steps.some((step) => directoryOf(text, step) === directory
      && commandLines(step).some((line) => line === part || line.endsWith(` ${part}`)))),
    testCommands: steps.flatMap((step) => commandLines(step).flatMap((line) => TEST_COMMAND.exec(line)?.[0] ?? [])),
  };
}

/** The directory a Command cell names: "at the root", or "in `dir`". */
const commandDirectory = (cell) => (cell.includes('at the root') ? '.' : /\bin `([^`]+)`/.exec(cell)?.[1]);

function deliveredRowProblems(row, texts, roots) {
  const [file, job] = spans(row.job);
  const text = job === undefined ? texts[file] : jobsOf(texts[file] ?? 'jobs:\n')[job];
  if (text === undefined) return [`${row.suite}: no workflow ${row.job}`];
  const problems = [];
  const facts = jobFacts(text);
  const directory = commandDirectory(row.command);
  const commands = spans(row.command).filter((span) => span !== directory);
  for (const command of commands) {
    if (!facts.runsCommand(command, directory)) problems.push(`${row.suite}: the job does not run \`${command}\` in ${directory}`);
  }
  const named = commands.flatMap((command) => IN_PARTS[command] ?? [command]);
  for (const command of facts.testCommands.filter((run) => !named.includes(run))) problems.push(`${row.suite}: the row does not name \`${command}\`, which the job runs`);
  if (JSON.stringify([...(row.runtime.match(VERSION) ?? [])].sort()) !== JSON.stringify([...facts.runtimes].sort())) problems.push(`${row.suite}: runtime ${row.runtime} is not the job's ${facts.runtimes}`);
  if (!facts.validatedBeforeInstalls) problems.push(`${row.suite}: the job does not validate before it installs`);
  if (!row.prepared.includes(`sdk-input --prepare ${facts.target}`)) problems.push(`${row.suite}: preparation is not sdk-input --prepare ${facts.target}`);
  const needed = roots.filter(({ path: root, prepare, optional }) => prepare.includes(facts.target) && !(optional && !facts.installDirectories.includes(root))).map(({ path: root }) => root);
  if (JSON.stringify([...needed].sort()) !== JSON.stringify([...facts.installDirectories].sort())) problems.push(`${row.suite}: the job installs ${facts.installDirectories}, the inventory needs ${needed}`);
  for (const installed of facts.installDirectories) {
    if (!(installed === '.' ? row.prepared.includes('at the root') : spans(row.prepared).includes(installed))) problems.push(`${row.suite}: the preparation does not name ${installed}`);
  }
  return problems;
}

const READY = '${{ !cancelled() }}';
const PROBED = "${{ !cancelled() && steps.checker_capability.outcome == 'success' }}";
const RUN_ROOT = '$DACS_IMPORT_CHECK_RUN_ROOT';
const upload = (plugin) => ({ name: `import-check-${plugin}`, path: `\${{ env.DACS_IMPORT_CHECK_RUN_ROOT }}/import-check-${plugin}.json`, 'if-no-files-found': 'error', overwrite: 'true' });
const [PREPARE_HTTP, PREPARE_STDIO, CHECK_HTTP, CHECK_STDIO, FINALIZE, GRAPH] = IMPORT_ROWS[1].commands;
/** The one job behind both import rows: what stands above its steps, and each step's id, condition, command or action, and settings. */
const IMPORT_JOB_HEAD = `  import-check:
    name: import-check
    runs-on: ubuntu-24.04
    timeout-minutes: 40
    env:
      DACS_IMPORT_CHECK_MODE: candidate
      DACS_IMPORT_CHECK_TARGET_COMMIT: \${{ github.event.pull_request.head.sha || github.sha }}
`;
const IMPORT_JOB_STEPS = [
  [undefined, undefined, 'actions/checkout', { ref: '${{ github.event.pull_request.head.sha || github.sha }}', 'persist-credentials': 'false' }],
  [undefined, undefined, `set -o noclobber
run_root="$(mktemp -d "$RUNNER_TEMP/import-check.XXXXXXXX")"
printf '%s\\n' "$GITHUB_WORKSPACE" "$run_root" "import-check-fixture-$DACS_IMPORT_CHECK_TARGET_COMMIT" > "$run_root/private-list.txt"
echo "DACS_IMPORT_CHECK_RUN_ROOT=$run_root" >> "$GITHUB_ENV"
echo "DACS_IMPORT_CHECK_PRIVATE_LIST=$run_root/private-list.txt" >> "$GITHUB_ENV"`, {}],
  [undefined, undefined, `tree="$DACS_IMPORT_CHECK_RUN_ROOT/candidate-tree"
mkdir "$tree"
git archive --output="$tree.tar" "$DACS_IMPORT_CHECK_TARGET_COMMIT"
tar -xf "$tree.tar" -C "$tree"
echo '[]' > "$DACS_IMPORT_CHECK_RUN_ROOT/metadata-changes.json"
echo "DACS_IMPORT_CHECK_EXTERNAL_PREPARATION=$tree" >> "$GITHUB_ENV"
echo "DACS_IMPORT_CHECK_METADATA_CHANGES=$DACS_IMPORT_CHECK_RUN_ROOT/metadata-changes.json" >> "$GITHUB_ENV"
echo "DACS_IMPORT_CHECK_CANDIDATE_DIR=$RUNNER_TEMP/stdio-sdk-candidate" >> "$GITHUB_ENV"`, {}],
  [undefined, undefined, 'actions/setup-node', { 'node-version': '22.22.2' }],
  [undefined, undefined, 'actions/cache', { path: '${{ runner.temp }}/stdio-sdk-candidate', key: "stdio-sdk-archives-${{ hashFiles('scripts/ci/sdk-archives.mjs', 'scripts/ci/sdk-required-commits.json', 'http-mcp/package-lock.json', 'stdio-mcp/package-lock.json', 'stdio-mcp/buyer/package-lock.json') }}" }],
  ['sdk_archives', undefined, 'node scripts/ci/sdk-archives.mjs "$RUNNER_TEMP/stdio-sdk-candidate" "$RUNNER_TEMP/stdio-sdk-work"', {}],
  [undefined, READY, 'actions/setup-node', { 'node-version': '22.23.3' }],
  ['prepare_http', READY, PREPARE_HTTP, {}],
  ['prepare_stdio', READY, PREPARE_STDIO, {}],
  ['checker_suite', READY, `[ "\${{ steps.prepare_stdio.outcome }}" = success ] || { echo "unverifiable: stdio must be prepared" >&2; exit 2; }
cd "${RUN_ROOT}/stdio/preparation/source/stdio-mcp" && npm run test:thin-plugin`, {}],
  ['checker_capability', READY, `[ "\${{ steps.prepare_http.outcome }} \${{ steps.prepare_stdio.outcome }}" = "success success" ] || { echo "unverifiable: both plugins must be prepared" >&2; exit 2; }
node scripts/ci/import-check-capability.mjs --http-root "${RUN_ROOT}/http-mcp/preparation/source" --stdio-root "${RUN_ROOT}/stdio/preparation/source/stdio-mcp" --fixtures test/fixtures/import-check-capability`, {}],
  ['check_http', PROBED, `${CHECK_HTTP} && status=0 || status=$?
echo "status=$status" >> "$GITHUB_OUTPUT"
[ "$status" -eq 0 ] || [ "$status" -eq 1 ] || [ "$status" -eq 2 ] || exit "$status"`, {}],
  ['check_stdio', PROBED, `${CHECK_STDIO} && status=0 || status=$?
echo "status=$status" >> "$GITHUB_OUTPUT"
[ "$status" -eq 0 ] || [ "$status" -eq 1 ] || [ "$status" -eq 2 ] || exit "$status"`, {}],
  ['finalize', 'always()', `${FINALIZE} && status=0 || status=$?
echo "status=$status" >> "$GITHUB_OUTPUT"
[ "$status" -eq 0 ] || [ "$status" -eq 1 ] || [ "$status" -eq 2 ] || exit "$status"`, {}],
  ['real_graph', 'always()', GRAPH, {}],
  ['upload_http', 'always()', 'actions/upload-artifact', upload('http-mcp')],
  ['upload_stdio', 'always()', 'actions/upload-artifact', upload('stdio-mcp')],
  [undefined, 'always()', `for result in $RESULTS; do [ "\${result#*=}" = success ] || { echo "unverifiable: $result" >&2; exit 2; }; done
exact=()
if { [ "$EVENT_NAME" = pull_request ] && [ "$BASE_REF" = main ]; } || { [ "$EVENT_NAME" = push ] && [ "$REF" = refs/heads/main ]; }; then exact=(--exact); fi
out="$(node scripts/ci/import-check-known.mjs --run-root "$DACS_IMPORT_CHECK_RUN_ROOT" --known scripts/ci/import-check-known-findings.json --checks "$CHECKS" "\${exact[@]}")" && status=0 || status=$?
[ -z "$out" ] || printf '%s\\n' "$out"
[ -n "\${GITHUB_STEP_SUMMARY:-}" ] && [ -n "$out" ] && printf '%s\\n' "$out" >> "$GITHUB_STEP_SUMMARY"
exit "$status"`, {
    RESULTS: ['sdk-archives=sdk_archives', 'prepare-http-mcp=prepare_http', 'prepare-stdio-mcp=prepare_stdio', 'checker-suite=checker_suite', 'checker-capability=checker_capability', 'real-graph=real_graph', 'upload-http-mcp=upload_http', 'upload-stdio-mcp=upload_stdio']
      .map((pair) => pair.replace(/=(.+)$/, '=${{ steps.$1.outcome }}')).join(' '),
    CHECKS: '${{ steps.finalize.outputs.status }} ${{ steps.check_http.outputs.status }} ${{ steps.check_stdio.outputs.status }}',
    EVENT_NAME: '${{ github.event_name }}',
    BASE_REF: '${{ github.base_ref }}',
    REF: '${{ github.ref }}',
  }],
];

/** Every way the import-check job differs from the one that both delivered rows rest on. A step this file cannot read is a difference too. */
function importJobProblems(text) {
  if (text === undefined || text.match(/^ {2}import-check:$/gm)?.length !== 1) return ['there is not exactly one import-check job'];
  const job = jobsOf(text)['import-check'];
  const steps = stepsOf(job).map((step) => {
    try {
      const { id, if: condition, uses, run: command, with: settings, env, 'working-directory': directory } = parseStep(step);
      return [id, condition, uses?.split('@')[0] ?? command.trimEnd(), { ...settings, ...env, ...(directory && { directory }) }];
    } catch (error) {
      return [error.message];
    }
  });
  const problems = job.split(/^ {4}steps:$/m)[0] === IMPORT_JOB_HEAD ? [] : ['the job has another runner, time limit or run identity'];
  for (let index = 0; index < Math.max(steps.length, IMPORT_JOB_STEPS.length); index += 1) {
    if (!isDeepStrictEqual(steps[index], IMPORT_JOB_STEPS[index])) problems.push(`step ${index + 1} of the import-check job is not ${JSON.stringify(IMPORT_JOB_STEPS[index]?.slice(0, 3) ?? 'expected')}`);
  }
  return problems;
}

/** Every way the two delivered import rows differ from their agreed lines and job, or are blocked by remaining known findings. */
function importRowProblems(text, texts, knownFindings = readKnownFindings()) {
  const jobProblems = importJobProblems(texts['import-check.yml']);
  const knownProblems = isReleaseReadyKnownFindings(knownFindings) ? [] : ['known findings remain; both parts of import-check-known-findings.json must be empty before release'];
  return Object.entries(DELIVERED_LINES).flatMap(([suite, line]) => [
    ...(text.split('\n').includes(line) ? [] : ['the delivered row is not the agreed one']),
    ...jobProblems,
    ...(suite === IMPORTS ? knownProblems : []),
  ].map((problem) => `${suite}: ${problem}`));
}

/** Every way the rows of `npm run test:all` differ from the README's; the delivered import rows must equal IMPORT_ROWS in every field. */
function entryProblems(text, entries) {
  const rows = matrixRows(text);
  const problems = isDeepStrictEqual(entries.map(({ suite }) => suite), rows.map(({ suite }) => suite)) ? [] : ['test:all runs other rows, or in another order'];
  rows.forEach((row, index) => {
    const entry = entries[index] ?? {};
    const importRow = IMPORT_ROWS.find(({ suite }) => suite === row.suite);
    const agrees = entry.pending !== undefined
      ? isDeepStrictEqual(entry, { suite: row.suite, pending: entry.pending }) && row.stage === `pending: ${entry.pending}`
      : row.stage === 'delivered' && (importRow ? isDeepStrictEqual(entry, importRow) : commandDirectory(row.command) === entry.directory
        && isDeepStrictEqual(spans(row.command).filter((span) => span !== entry.directory), entry.commands)
        && row.prepared.includes(`sdk-input --prepare ${entry.prepare}`) && isDeepStrictEqual(entry.runtimes, row.runtime.match(VERSION)));
    if (!agrees) problems.push(`${row.suite}: test:all holds another row`);
  });
  return problems;
}

/** Every way the README matrix, the workflows that exist and the inventory disagree, and every row in another state than expected; empty when all match. */
export function matrixProblems(text, texts, roots, { importDelivered = IMPORT_ROWS_DELIVERED, knownFindings = readKnownFindings() } = {}) {
  const rows = matrixRows(text);
  const problems = [];
  const [delivered, pending] = [rows.filter((row) => row.stage === 'delivered'), rows.filter((row) => row.stage !== 'delivered')];
  if (importDelivered) problems.push(...importRowProblems(text, texts, knownFindings));
  const importSuites = importDelivered ? Object.keys(DELIVERED_LINES) : [];
  for (const row of delivered.filter(({ suite }) => !importSuites.includes(suite))) {
    problems.push(...deliveredRowProblems(row, texts, roots));
    if (!DIRECT_SUITES.includes(row.suite)) problems.push(`${row.suite}: nothing has delivered this row`);
  }
  for (const row of pending) {
    const owner = PENDING_OWNERS[row.suite];
    const [file, job] = spans(row.job);
    if (importSuites.includes(row.suite)) problems.push(`${row.suite}: both import rows are delivered together`);
    if (row.job !== PENDING_JOBS[row.suite] || texts[file] === undefined || (job !== undefined && jobsOf(texts[file])[job] === undefined)) problems.push(`${row.suite}: no job ${row.job}`);
    if (row.stage !== `pending: ${owner}` || row.owner.split(', ').at(-1) !== owner) problems.push(`${row.suite}: a pending row must read "pending: ${owner}" and name ${owner} last`);
  }
  const buyerRows = rows.filter((row) => /buyer/i.test(row.suite));
  if (buyerRows.length !== 2 || !buyerRows.every((row) => row.prepared.includes('sdk-input --prepare buyer'))) problems.push('both buyer rows are prepared by sdk-input --prepare buyer');
  const floor = buyerRows.find((row) => /floor/i.test(row.suite));
  if (!floor || !floor.prepared.includes('install both stdio and buyer roots') || !floor.prepared.includes('`npm run build` in stdio on the floor leg before refusal tests only') || floor.runtime !== FLOOR_RUNTIME) problems.push('the buyer-floor row keeps the stdio build on 20.19.0 before refusal tests only');
  const members = roots.filter(({ prepare }) => prepare.includes('buyer')).map(({ path: root }) => root);
  if (JSON.stringify(members.sort()) !== JSON.stringify(['stdio-mcp', 'stdio-mcp/buyer'])) problems.push(`the buyer preparation covers ${members}, not both stdio and buyer roots`);
  return problems;
}

/** Every way the per-row deadlines in `scripts/ci/test-all.mjs` fall below their Actions job limits in `.github/workflows`. */
function deadlineProblems(text, texts, deadlines = ROW_DEADLINES_MS) {
  const rows = matrixRows(text);
  const problems = [];
  for (const row of rows) {
    const [file, job] = spans(row.job);
    const workflow = texts[file];
    const jobText = job === undefined ? workflow : jobsOf(workflow ?? 'jobs:\n')[job];
    if (jobText === undefined) {
      problems.push(`${row.suite}: no workflow job ${row.job}`);
      continue;
    }
    const minutes = limitMinutes(jobText);
    if (minutes === undefined) {
      problems.push(`${row.suite}: job ${row.job} has no timeout-minutes`);
      continue;
    }
    const minMs = minutes * 60_000;
    const configured = deadlines[row.suite];
    if (!Number.isFinite(configured) || configured < minMs) {
      problems.push(`${row.suite}: deadline ${configured} ms is below job limit ${minMs} ms`);
    }
  }
  const suites = new Set(rows.map(({ suite }) => suite));
  for (const suite of Object.keys(deadlines)) {
    if (!suites.has(suite)) problems.push(`${suite}: unknown row deadline`);
  }
  return problems;
}

/** `text` with `from` replaced by `to` on the one line that holds `marker`. */
const editLine = (text, marker, from, to) => text.split('\n').map((line) => (line.includes(marker) ? line.replace(from, to) : line)).join('\n');

test('intermediate stage: the README\'s delivered rows equal the commands, preparation and runtimes of the jobs that exist (public-gate, http-mcp, stdio), and each delivered job validates and prepares its roots before use; every other row is pending under its own later owner and uncredited; mutating a delivered row\'s command, runtime or root, or deleting a delivered job, fails; buyer is explicitly a preparation member of both stdio and buyer roots, and the pending buyer-floor row explicitly retains stdio build on 20.19.0 before refusal tests only', async (t) => {
  const [text, texts, roots] = [readme(), workflowTexts(), inventory()];

  await t.test('the committed README matches the committed workflows and inventory', () => {
    assert.deepEqual(matrixProblems(text, texts, roots), []);
    assert.deepEqual(matrixRows(text).filter((row) => row.stage === 'delivered').map((row) => row.job), ['`public-gate.yml`', '`http-mcp-tests.yml`', '`stdio-mcp.yml`']);
    assert.deepEqual(matrixRows(text).filter((row) => row.stage !== 'delivered').map((row) => row.suite), PENDING_SUITES);
  });

  await t.test('the rows npm run test:all runs are the README\'s rows, in order, with the same commands, directories, preparations and runtimes', () => {
    assert.deepEqual(entryProblems(text, MATRIX), []);
    for (const [index, field, value] of [[0, 'commands', ['npm run other']], [1, 'directory', 'stdio-mcp'], [2, 'prepare', 'root'], [2, 'runtimes', ['22.23.3']], [3, 'pending', 'P49e'], [5, 'pending', 'P54c2c'], [5, 'commands', []]]) {
      const changed = MATRIX.map((entry, at) => (at === index ? { ...entry, [field]: value } : entry));
      assert.deepEqual(entryProblems(text, changed), [`${MATRIX[index].suite}: test:all holds another row`], field);
    }
    assert.notDeepEqual(entryProblems(text, [...MATRIX].reverse()), []);
  });

  const MUTATIONS = [
    ['a delivered row\'s command', editLine(text, '`public-gate.yml`', '`npm test`', '`npm run other`')],
    ['a delivered row\'s runtime', editLine(text, '`stdio-mcp.yml`', '20.19.0', '20.19.1')],
    ['a delivered row\'s root', editLine(text, '`http-mcp-tests.yml`', 'in `http-mcp`', 'in `stdio-mcp`')],
    ['a delivered row\'s preparation target', editLine(text, '`stdio-mcp.yml`', 'sdk-input --prepare stdio', 'sdk-input --prepare root')],
    ['the buyer row with its owner before this one', editLine(text, 'Buyer execution suite', '| P54c2d | pending: P54c2d', '| P54c2c | pending: P54c2c')],
    ['the checker row with its owner before this one', editLine(text, 'Checker regression suite', '| P50 | pending: P50', '| P54c2c | pending: P54c2c')],
    ['the import row with its owner before this one', editLine(text, 'W-6 import check', ', P50 | pending: P50', ', P54c2c | pending: P54c2c')],
    ['the buyer row with the floor job', editLine(text, 'Buyer execution suite', 'job `buyer`', 'job `buyer-floor`')],
    ['a pending row with another owner', editLine(text, 'Checker regression suite', 'pending: P50', 'pending: P54a1')],
    ['the buyer-floor build on the floor leg', editLine(text, 'Buyer runtime refusal', 'on the floor leg before refusal tests only', 'on every leg')],
  ];
  for (const [what, mutated] of MUTATIONS) {
    await t.test(`mutating ${what} fails`, () => {
      assert.notEqual(mutated, text);
      assert.notDeepEqual(matrixProblems(mutated, texts, roots), []);
    });
  }

  await t.test('a test command that a delivered job runs and its row does not name fails', () => {
    for (const [file, suite, nextStep] of [['public-gate.yml', DIRECT_SUITES[0], '      - uses: actions/upload-artifact@'],
      ['http-mcp-tests.yml', DIRECT_SUITES[1], '      - name: Install the pinned terminal driver\n'], ['stdio-mcp.yml', DIRECT_SUITES[2], '      - run: npm run build\n']]) {
      const workflow = changed(texts[file], nextStep, `      - run: npm run test:other\n${nextStep}`);
      assert.deepEqual(matrixProblems(text, { ...texts, [file]: workflow }, roots), [`${suite}: the row does not name \`npm run test:other\`, which the job runs`], file);
    }
    const shorter = editLine(text, '`stdio-mcp.yml`', ', `npm run test:thin-plugin`', '');
    assert.deepEqual(matrixProblems(shorter, texts, roots), [`${DIRECT_SUITES[2]}: the row does not name \`npm run test:thin-plugin\`, which the job runs`]);
  });

  await t.test('deleting a delivered job fails', () => {
    for (const file of ['public-gate.yml', 'http-mcp-tests.yml', 'stdio-mcp.yml']) {
      const { [file]: removed, ...others } = texts;
      assert.ok(removed !== undefined);
      assert.notDeepEqual(matrixProblems(text, others, roots), [], file);
    }
  });

  await t.test('deleting the job of a pending buyer row fails', () => {
    for (const job of ['buyer', 'buyer-floor']) {
      const workflow = texts['buyer-archives.yml'];
      assert.notDeepEqual(matrixProblems(text, { ...texts, 'buyer-archives.yml': workflow.replace(jobsOf(workflow)[job], '') }, roots), [], job);
    }
  });

  await t.test('a delivered job that installs before it validates fails', () => {
    const validation = 'node ../scripts/ci/sdk-input.mjs --prepare stdio';
    const moved = texts['stdio-mcp.yml'].replace(`      - run: ${validation}\n`, '').replace('      - run: npm ci', `      - run: npm ci\n      - run: ${validation}\n      - run: npm ci`);
    assert.notDeepEqual(matrixProblems(text, { ...texts, 'stdio-mcp.yml': moved }, roots), []);
  });

  await t.test('a buyer root dropped from the buyer preparation fails', () => {
    assert.notDeepEqual(matrixProblems(text, texts, roots.map((root) => (root.path === 'stdio-mcp' ? { ...root, prepare: ['stdio'] } : root))), []);
  });
});

test('every row deadline in test-all.mjs is at least its Actions job timeout-minutes (http-mcp >= 180 min) and lowering any row fails', async () => {
  const [text, texts] = [readme(), workflowTexts()];
  assert.deepEqual(deadlineProblems(text, texts, ROW_DEADLINES_MS), []);
  assert.ok(ROW_DEADLINES_MS['http-mcp, browser files included'] >= 180 * 60_000);
  assert.equal(ROW_DEADLINES_MS[BUYER], 45 * 60_000, 'the buyer row gets the time limit that each shard of stdio-buyer.yml has');
  assert.match(jobsOf(texts['stdio-buyer.yml'])['buyer-tests'], /^ {4}timeout-minutes: 45$/m);
  for (const row of matrixRows(text)) {
    const [file, job] = spans(row.job);
    const jobText = job === undefined ? texts[file] : jobsOf(texts[file])[job];
    const limitMs = limitMinutes(jobText) * 60_000;
    const shorter = { ...ROW_DEADLINES_MS, [row.suite]: limitMs - 1 };
    assert.ok(deadlineProblems(text, texts, shorter).some((problem) => problem.startsWith(`${row.suite}: `)), `${row.suite}: shorter deadline must fail`);
    const missing = { ...ROW_DEADLINES_MS };
    delete missing[row.suite];
    assert.ok(deadlineProblems(text, texts, missing).some((problem) => problem.startsWith(`${row.suite}: `)), `${row.suite}: missing deadline must fail`);
  }
  // Runtime check: runDeliveredRow actually enforces ROW_DEADLINES_MS for the row it runs
  const dir = makeImportProject({ delivered: false });
  replaceOnce(dir, RUNNER, "'Root gate, lib and CI tests': 20 * MINUTE_MS,", "'Root gate, lib and CI tests': 500,");
  replaceOnce(dir, RUNNER, 'deadlineMs = CHILD_DEADLINE_MS, graceMs = KILL_GRACE_MS', 'deadlineMs = CHILD_DEADLINE_MS, graceMs = 150');
  const timed = await runTestAll(dir, { HANG_AT: 'root' });
  assert.equal(timed.status, 1, timed.stdout);
  assert.ok(resultsOf(timed.stdout).includes('Root gate, lib and CI tests: fail (timeout)'), timed.stdout);
});

test('with the import-check and buyer workflows present each pending row keeps its own later owner; a missing or swapped owner, or a delivered mark without its runner, fails', async (t) => {
  const [text, texts, roots] = [readme(), workflowTexts(), inventory()];
  const stageOf = (suite) => `pending: ${PENDING_OWNERS[suite]}`;
  const withCells = (suite, change) => text.split('\n').map((line) => (line.startsWith(`| ${suite} |`) ? change(line.split(' | ')).join(' | ') : line)).join('\n');
  /** Sets the last two cells of a row: the owner and the stage. */
  const ending = (owner, stage) => (cells) => [...cells.slice(0, -2), owner ?? cells.at(-2), `${stage} |`];

  await t.test('the four rows name jobs of the two workflows, and the rows of npm run test:all carry the same owners', () => {
    assert.deepEqual(matrixProblems(text, texts, roots), []);
    for (const suite of PENDING_SUITES) {
      const row = matrixRows(text).find((candidate) => candidate.suite === suite);
      const [file, job] = spans(PENDING_JOBS[suite]);
      assert.equal(row.job, PENDING_JOBS[suite]);
      assert.ok(Object.hasOwn(jobsOf(texts[file]), job ?? 'import-check'), `${file} holds the job`);
      assert.equal(row.stage, stageOf(suite));
      assert.equal(MATRIX.find((entry) => entry.suite === suite).pending, PENDING_OWNERS[suite]);
    }
    assert.deepEqual(matrixRows(text).filter(({ suite }) => PENDING_SUITES.includes(suite)).map(({ owner }) => owner), ['P50', 'P54c1a, P54c1b, P50', 'P54c2d', 'P49e']);
  });

  for (const suite of PENDING_SUITES) {
    const own = PENDING_OWNERS[suite];
    const other = own === 'P49e' ? 'P50' : 'P49e';
    for (const [label, change] of [
      ['its earlier owner', ending(null, 'pending: P54c2')], ['the other later owner in the stage', ending(null, `pending: ${other}`)], ['the other later owner in both cells', ending(other, `pending: ${other}`)],
      ['the owner cell of the other', ending(other, stageOf(suite))], ['no owner', ending('', stageOf(suite))], ['a delivered mark', ending(null, 'delivered')],
    ]) {
      await t.test(`${suite} with ${label} fails`, () => {
        const changed = withCells(suite, change);
        assert.notEqual(changed, text);
        assert.ok(matrixProblems(changed, texts, roots).some((problem) => problem.startsWith(`${suite}: `)));
      });
    }
  }
});

/** `text` with the first `from` replaced by `to`; it must be there. */
function changed(text, from, to) {
  assert.ok(text.includes(from), from);
  return text.replace(from, () => to);
}

const ARCHIVE_SCRIPT = 'scripts/ci/sdk-archives.mjs';
/** The jobs that pack the SDK archives from a commit, by workflow and job. No other job may. */
const ARCHIVE_JOBS = ['http-mcp-tests.yml sdk', 'import-check.yml import-check', 'lint.yml eslint', 'stdio-buyer.yml sdk', 'stdio-mcp.yml test'];
/** What names those archives: the script, the cache key, the shared folder and the npm cache that is filled from it. */
const ARCHIVE_NAMES = ['sdk-archives.mjs', 'stdio-sdk-archives-', 'stdio-sdk-candidate', 'stdio-buyer-npm-cache'];
const WORKFLOWS = '.github/workflows/';

/** Every use of the packed SDK archives in `files` (path to text) outside ARCHIVE_JOBS and their workflows, every listed job that does not pack them, and every step or output there that hands them on. */
function testArchiveProblems(files) {
  const problems = [];
  const packing = [];
  for (const [file, text] of Object.entries(files)) {
    const workflow = file.startsWith(WORKFLOWS) ? file.slice(WORKFLOWS.length) : null;
    if (!ARCHIVE_JOBS.some((place) => place.split(' ')[0] === workflow)) {
      if (file !== ARCHIVE_SCRIPT) problems.push(...ARCHIVE_NAMES.filter((name) => text.includes(name)).map((name) => `${file} names ${name}`));
      continue;
    }
    if (/\bnpm publish\b|\bgh release\b/.test(text)) problems.push(`${file} publishes`);
    for (const [id, job] of Object.entries(jobsOf(text))) {
      if (job.replaceAll(/hashFiles\([^)]*\)/g, '').includes(ARCHIVE_NAMES[0])) packing.push(`${workflow} ${id}`);
      const outputs = /^ {4}outputs:\n(?: {6}.+\n)+/m.exec(job)?.[0] ?? '';
      const handsOn = [outputs, ...stepsOf(job).filter((step) => step.includes('actions/upload-artifact@'))];
      if (handsOn.some((part) => /sdk-candidate|sdk-archives|\.tgz/.test(part))) problems.push(`${file}, job ${id}, hands the archives on`);
    }
  }
  problems.push(...packing.filter((place) => !ARCHIVE_JOBS.includes(place)).map((place) => `another job packs the archives: ${place}`));
  return [...problems, ...ARCHIVE_JOBS.filter((place) => !packing.includes(place)).map((place) => `this job does not pack the archives: ${place}`)];
}

test('only the listed jobs of the test workflows pack the SDK archives from a commit, and no job hands them on', async (t) => {
  const paths = [WORKFLOWS, 'scripts/ci/'].flatMap((folder) => readdirSync(path.join(REPO_ROOT, folder)).map((name) => `${folder}${name}`));
  const files = Object.fromEntries(paths.map((file) => [file, readFileSync(path.join(REPO_ROOT, file), 'utf8')]));
  const found = testArchiveProblems(files);
  const added = (changes) => testArchiveProblems({ ...files, ...changes }).filter((problem) => !found.includes(problem));

  await t.test('the committed workflows and CI scripts use them in the listed jobs only', () => assert.deepEqual(found, []));

  await t.test('a name of the archives in another workflow or script is found', () => {
    for (const file of [`${WORKFLOWS}public-gate.yml`, `${WORKFLOWS}release.yml`, 'scripts/ci/test-all.mjs']) for (const name of ARCHIVE_NAMES) {
      assert.deepEqual(added({ [file]: `${files[file] ?? 'jobs:\n'}# ${name}\n` }), [`${file} names ${name}`]);
    }
  });

  await t.test('another job of a listed workflow that packs them, and a listed job that does not, are found', () => {
    const file = `${WORKFLOWS}lint.yml`;
    const step = `      - run: node ${ARCHIVE_SCRIPT} "$RUNNER_TEMP/a" "$RUNNER_TEMP/b"\n`;
    assert.ok(files[file].endsWith('\n'));
    assert.deepEqual(added({ [file]: `${files[file]}\n  other:\n    steps:\n${step}` }), ['another job packs the archives: lint.yml other']);
    assert.deepEqual(added({ [file]: changed(files[file], `      - run: node ${ARCHIVE_SCRIPT} `, '      - run: node other.mjs ') }), ['this job does not pack the archives: lint.yml eslint']);
  });

  await t.test('a listed workflow that publishes, uploads the archives or names them in a job output is found', () => {
    for (const [workflow, id] of ARCHIVE_JOBS.map((place) => place.split(' '))) {
      const file = `${WORKFLOWS}${workflow}`;
      const [text, handsOn] = [files[file], `${file}, job ${id}, hands the archives on`];
      const withStep = (step) => ({ [file]: text.replace(jobsOf(text)[id], (job) => job.replace(/^ {4}steps:\n/m, (line) => `${line}${step}`)) });
      for (const command of ['npm publish', 'gh release create v1']) assert.deepEqual(added(withStep(`      - run: ${command}\n`)), [`${file} publishes`]);
      assert.deepEqual(added(withStep('      - uses: actions/upload-artifact@0\n        with:\n          path: ${{ runner.temp }}/stdio-sdk-candidate\n')), [handsOn]);
      const withOutput = text.replace(jobsOf(text)[id], (job) => job.replace(/^ {4}steps:\n/m, (line) => `    outputs:\n      folder: stdio-sdk-candidate\n${line}`));
      assert.deepEqual(added({ [file]: withOutput }), [handsOn]);
    }
  });
});

test('delivered matrix rows match their jobs: the two import rows are pending together until a real run is recorded, and in a delivered copy every change to a row or to the shared job is found for both', async (t) => {
  const [committed, texts, roots] = [readme(), workflowTexts(), inventory()];
  const workflow = texts['import-check.yml'];
  const lineOf = (suite) => committed.split('\n').find((line) => line.startsWith(`| ${suite} |`));
  const text = Object.entries(DELIVERED_LINES).reduce((rest, [suite, line]) => changed(rest, lineOf(suite), line), committed);
  const entries = MATRIX.map((entry) => IMPORT_ROWS.find(({ suite }) => suite === entry.suite) ?? entry);
  const EMPTY_KNOWN = { schemaVersion: 1, violations: [], unverifiable: [] };
  const delivered = { importDelivered: true, knownFindings: EMPTY_KNOWN };
  const affected = (problems) => [CHECKER, IMPORTS].filter((suite) => problems.some((problem) => problem.startsWith(`${suite}: `)));

  await t.test('only the state this file expects passes: one row alone, a README without its runner row, and either state taken for the other are found', () => {
    assert.deepEqual([matrixProblems(text, texts, roots, delivered), entryProblems(text, entries)], [[], []]);
    assert.ok(matrixProblems(text, texts, roots, { importDelivered: true }).some((problem) => problem.includes('known findings remain')), 'non-empty committed known findings refuse release');
    assert.deepEqual(affected(matrixProblems(committed, texts, roots, delivered)), [CHECKER, IMPORTS]);
    assert.deepEqual(affected(matrixProblems(text, texts, roots, { importDelivered: false })), [CHECKER, IMPORTS]);
    assert.deepEqual([affected(entryProblems(text, MATRIX)), affected(entryProblems(committed, entries))], [[CHECKER, IMPORTS], [CHECKER, IMPORTS]]);
    for (const suite of [CHECKER, IMPORTS]) {
      const half = changed(committed, lineOf(suite), DELIVERED_LINES[suite]);
      assert.deepEqual([affected(matrixProblems(half, texts, roots)), affected(matrixProblems(half, texts, roots, delivered))], [[suite], [CHECKER, IMPORTS].filter((other) => other !== suite)]);
    }
  });

  await t.test('a changed cell or runner field of a delivered row is found for that row', () => {
    for (const [index, suite] of [CHECKER, IMPORTS].entries()) {
      const line = DELIVERED_LINES[suite];
      const cells = line.split(' | ');
      cells.slice(1).forEach((cell, at) => {
        const other = cells.map((value, position) => (position === at + 1 ? 'other' : value)).join(' | ');
        assert.deepEqual(affected(matrixProblems(changed(text, line, other), texts, roots, delivered)), [suite], cell);
      });
      for (const [field, value] of Object.entries({ directory: 'http-mcp', prepare: 'stdio', commands: [], runtimes: ['20.19.0'], needsBrowser: true })) {
        const other = entries.map((entry) => (entry.suite === suite ? { ...entry, [field]: value } : entry));
        assert.deepEqual(affected(entryProblems(text, other)), [suite], `${index} ${field}`);
      }
    }
  });

  const step = (id) => `      - ${stepsOf(jobsOf(workflow)['import-check']).find((part) => part.startsWith(`id: ${id}\n`))}`;
  const [prepareHttp, prepareStdio, suite, probe, checkHttp, checkStdio, finalize, graph, uploadHttp] = ['prepare_http', 'prepare_stdio', 'checker_suite', 'checker_capability', 'check_http', 'check_stdio', 'finalize', 'real_graph', 'upload_http'].map(step);
  const inJob = (from, to) => () => changed(workflow, from, to);
  const JOB_CHANGES = {
    'the job is deleted': () => changed(workflow, jobsOf(workflow)['import-check'], ''),
    'the job is there twice': () => `${workflow}${jobsOf(workflow)['import-check']}`,
    'a preparation stands in another job': () => `${changed(workflow, prepareStdio, '')}\n  other:\n    steps:\n${prepareStdio}`,
    'the preparations are swapped': inJob(prepareHttp + prepareStdio, prepareStdio + prepareHttp),
    'a preparation is left out': inJob(prepareHttp, ''),
    'the suite runs before the preparation': inJob(prepareStdio + suite, suite + prepareStdio),
    'npm installs directly': inJob(prepareHttp, `      - run: npm ci\n${prepareHttp}`),
    'the mode is another': inJob('DACS_IMPORT_CHECK_MODE: candidate', 'DACS_IMPORT_CHECK_MODE: published'),
    'a step has its own run root': inJob(checkHttp, checkHttp.replace('        run: |', '        env:\n          DACS_IMPORT_CHECK_RUN_ROOT: /other\n        run: |')),
    'the suite runs in the checkout': inJob('cd "$DACS_IMPORT_CHECK_RUN_ROOT/stdio/preparation/source/stdio-mcp" && npm run', 'cd stdio-mcp && npm run'),
    'the suite runs without its preparation': inJob('[ "${{ steps.prepare_stdio.outcome }}" = success ] ||', 'true ||'),
    'the probe runs without both preparations': inJob('= "success success" ] ||', '!= "" ] ||'),
    'the probe reads another tree': inJob('--http-root "$DACS_IMPORT_CHECK_RUN_ROOT/http-mcp/preparation/source"', '--http-root http-mcp'),
    'a scan is left out': inJob(checkStdio, ''),
    'the scans are swapped': inJob(checkHttp + checkStdio, checkStdio + checkHttp),
    'the scans depend on the suite': inJob(checkHttp, checkHttp.replace('steps.checker_capability', 'steps.checker_suite')),
    'the scans do not depend on the probe': inJob(checkHttp, checkHttp.replace(PROBED, READY)),
    'the probe follows the scans': inJob(probe + checkHttp + checkStdio, checkHttp + checkStdio + probe),
    'finalize names a plugin': inJob(FINALIZE, `${FINALIZE} --plugin stdio`),
    'the exit of finalize is not kept': inJob(finalize, finalize.replace('          echo "status=$status" >> "$GITHUB_OUTPUT"\n', '')),
    'the graph check is left out': inJob(graph, ''),
    'finalize runs only after success': inJob(finalize, finalize.replace('        if: always()\n', '')),
    'an upload is left out': inJob(uploadHttp, ''),
    'an upload takes the other report': inJob('/import-check-http-mcp.json', '/import-check-stdio-mcp.json'),
    'an upload accepts a missing report': inJob('if-no-files-found: error', 'if-no-files-found: warn'),
    'the last step ignores an outcome': inJob(' real-graph=${{ steps.real_graph.outcome }}', ''),
    'the job runs on another Node': inJob('node-version: "22.23.3"', 'node-version: "20.19.0"'),
  };
  for (const [label, change] of Object.entries(JOB_CHANGES)) {
    await t.test(`${label}: found for both rows`, () => {
      const other = change();
      assert.notEqual(other, workflow);
      assert.deepEqual(affected(matrixProblems(text, { ...texts, 'import-check.yml': other }, roots, delivered)), [CHECKER, IMPORTS]);
    });
  }
});

/** Stages the two prepared trees the real probe reads: http-mcp's manifest, lock and installed miniature client, and stdio's committed checker with a parser. Returns their folders. */
function makeCapabilityRoots(t, stageRoot) {
  const httpRoot = path.join(stageRoot, 'http-mcp', 'preparation', 'source');
  const stdioRoot = path.join(stageRoot, 'stdio', 'preparation', 'source', 'stdio-mcp');
  const { root } = installedClient(t);
  for (const name of ['package.json', 'package-lock.json', 'node_modules']) cpSync(path.join(root, name), path.join(httpRoot, 'http-mcp', name), { recursive: true });
  for (const name of ['check-thin-plugin.mjs', 'thin-plugin-scan.mjs', 'thin-plugin.config.json']) cpSync(path.join(REPO_ROOT, 'stdio-mcp', 'scripts', name), path.join(stdioRoot, 'scripts', name));
  mkdirSync(path.join(stdioRoot, 'node_modules', 'typescript'), { recursive: true });
  writeFileSync(path.join(stdioRoot, 'node_modules', 'typescript', 'index.js'), `module.exports = require(${JSON.stringify(path.join(REPO_ROOT, 'node_modules', 'typescript'))});\n`);
  return { httpRoot, stdioRoot };
}

const importResults = (stdout) => resultsOf(stdout).filter((line) => [CHECKER, IMPORTS].some((suite) => line.startsWith(suite)));

test('W-6 probes capability with the committed probe files and the real checker, and accepts the reports with the real graph test', { concurrency: 4 }, async (t) => {
  const running = [];
  const subtest = (name, body) => running.push(t.test(name, body));
  const HELPER = 'scripts/ci/import-check-capability.mjs';
  const remove = (file) => rmSync(file, { recursive: true });
  const spoil = (file) => appendFileSync(file, '\n// changed');
  const probeFiles = ['manifest.json', 'src/tool.mjs', 'src/app.mjs', 'src/app-forbidden.mjs', 'src/dacs/blocked.mjs'].map((file) => path.join(CAPABILITY_FIXTURES, file));
  const cases = {
    'nothing is changed': null,
    ...Object.fromEntries(probeFiles.flatMap((file) => [[`${file} is missing`, ({ dir }) => remove(path.join(dir, file))], [`${file} is changed`, ({ dir }) => spoil(path.join(dir, file))]])),
    'the probe does not parse': ({ dir }) => writeFileSync(path.join(dir, HELPER), 'if ('),
    'the parser is missing': ({ stdioRoot }) => remove(path.join(stdioRoot, 'node_modules')),
    'the installed graph is missing': ({ httpRoot }) => remove(path.join(httpRoot, 'http-mcp')),
    'the checker is the one from before tool names could stand at another argument': ({ stdioRoot }) => cpSync(EARLIER_CHECKER, path.join(stdioRoot, 'scripts'), { recursive: true }),
  };
  for (const [label, spoilCase] of Object.entries(cases)) {
    subtest(`${label}: ${spoilCase ? 'the plugins are not scanned, the run is closed and the import row earns nothing' : 'the probe passes and both plugins are scanned'}`, async (sub) => {
      const dir = makeImportProject();
      cpSync(path.join(REPO_ROOT, HELPER), path.join(dir, HELPER));
      cpSync(path.join(REPO_ROOT, CAPABILITY_FIXTURES), path.join(dir, CAPABILITY_FIXTURES), { recursive: true });
      const stageRoot = makeTempDir('prepared-trees');
      const roots = makeCapabilityRoots(sub, stageRoot);
      spoilCase?.({ dir, ...roots });
      const result = await runTestAll(dir, { IMPORT_TREES: stageRoot });
      assert.deepEqual(importResults(result.stdout), [`${CHECKER}: pass`, `${IMPORTS}: ${spoilCase ? 'unverifiable (import-check-capability-unavailable)' : 'pass'}`], result.stderr);
      assert.deepEqual(importSteps(dir), ['git', 'prepare http-mcp', 'prepare stdio', 'suite', ...(spoilCase ? [] : ['check http-mcp', 'check stdio']), 'finalize', 'graph']);
    });
  }

  const report = (plugin, checker = {}, fields = {}) => ({
    schemaVersion: 1, plugin, status: 'pass', cause: null, runIdentity: 'a'.repeat(32), ...fields,
    evidence: { process: { status: 0, signal: null }, report: { schemaVersion: 1, status: 'pass', exitCode: 0, entries: HTTP_TOOLS.map((name) => ({ name })), modules: ['src/app.mjs'], violations: [], unverifiable: [], ...checker } },
  });
  const graphs = {
    'complete reports of one run': [{}, {}, 'pass'],
    'a missing tool': [{ entries: HTTP_TOOLS.slice(1).map((name) => ({ name })) }], 'an app module that was not scanned': [{ modules: [] }],
    'a tool without its registration': [{ violations: [{ rule: 'missing-handler-registration', detail: 'x' }] }], 'a refused configuration': [{ unverifiable: [{ rule: 'invalid-config' }] }],
    'another schema': [{}, { schemaVersion: 2 }], 'another run': [{}, { runIdentity: 'b'.repeat(32) }],
  };
  for (const [label, [checker, fields, expected = 'fail (import-check-graph-failed)']] of Object.entries(graphs)) {
    subtest(`${label}: the import row is "${expected}" although every other step exits 0`, async () => {
      const dir = makeImportProject();
      for (const file of ['test/ci/import-check-real-graph.mjs', 'test/lib/real-graph-acceptance.mjs']) {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        cpSync(path.join(REPO_ROOT, file), path.join(dir, file));
      }
      const result = await runTestAll(dir, { IMPORT_REPORTS: writeReports({ 'http-mcp': report('http-mcp', checker, fields), 'stdio-mcp': report('stdio-mcp') }) });
      assert.deepEqual(importResults(result.stdout), [`${CHECKER}: pass`, `${IMPORTS}: ${expected}`], result.stderr);
    });
  }
  await Promise.all(running);
});

/** The delivered form of the buyer row. Until its own delivery the committed runner holds it only as pending. */
const BUYER_ROW = { suite: BUYER, directory: 'stdio-mcp', prepare: 'buyer', commands: ['npm run test:buyer:expected', 'npm run test:buyer:installed'], runtimes: ['22.23.3'] };
/** The buyer test commands of the jobs in `workflow`, in their order. */
const buyerCommands = (workflow) => Object.values(jobsOf(workflow)).flatMap(stepsOf).map((step) => /^(?: {8})?run: (npm run test:buyer:(?:expected|installed)\b.*)$/m.exec(step)?.[1]).filter(Boolean);

test('the local buyer row runs the whole list of buyer tests: the shards of stdio-buyer.yml use its commands and add only the shard option', () => {
  const texts = workflowTexts();
  const [suite, installed] = BUYER_ROW.commands;
  assert.deepEqual(buyerCommands(texts['stdio-buyer.yml']), [`${suite} -- --shard \${{ matrix.shard }}/3`, installed]);
  assert.deepEqual(buyerCommands(texts['buyer-archives.yml']), BUYER_ROW.commands, 'the job that the row names runs the whole list too');
  const scripts = JSON.parse(readFileSync(path.join(REPO_ROOT, 'stdio-mcp', 'package.json'), 'utf8')).scripts;
  for (const text of [...BUYER_ROW.commands, ...BUYER_ROW.commands.map((command) => scripts[command.slice('npm run '.length)])]) assert.ok(text && !text.includes('--shard'), `no shard in: ${text}`);
});

test('the web row runs the whole list of web tests: the parts that http-mcp-tests.yml runs are those of npm run test:ci, and a workflow without one of them is found', () => {
  const [text, texts, roots] = [readme(), workflowTexts(), inventory()];
  const scripts = JSON.parse(readFileSync(path.join(REPO_ROOT, 'http-mcp', 'package.json'), 'utf8')).scripts;
  assert.equal(scripts['test:ci'], `${scripts['test:shard']} && ${WEB_AUDIT}`);
  for (const [from, to] of [['npm run test:shard', 'npm run test'], [`run: ${WEB_AUDIT}`, 'run: true']]) {
    const file = changed(texts['http-mcp-tests.yml'], from, to);
    assert.ok(matrixProblems(text, { ...texts, 'http-mcp-tests.yml': file }, roots).some((problem) => problem.includes('does not run `npm run test:ci`')), from);
  }
});

const BUYER_MANIFEST = 'stdio-mcp/package.json';
const BUYER_LISTS = ['expected', 'known'].map((name) => `stdio-mcp/buyer/${name}-failures.json`);
const BUYER_TESTS = 'stdio-mcp/buyer/test/buyer';
const FULL_BUYER_SCRIPTS = {
  'test:buyer': 'node --test --test-concurrency=1 buyer/test/buyer/*.test.mjs',
  'test:buyer:installed': 'node --test buyer/test/installed/install-archive.test.mjs buyer/test/installed/config-pack.test.mjs',
};

/** Names each script or file that keeps the full buyer suite from being ready. */
function buyerSuiteProblems(read, list) {
  const problems = [];
  const check = (file, inspect, optional = false) => {
    try {
      inspect(JSON.parse(read(file)));
    } catch (error) {
      if (!optional || error.code !== 'ENOENT') problems.push(file);
    }
  };
  const names = (dir) => {
    try {
      return list(dir);
    } catch (error) {
      if (error.code !== 'ENOENT') problems.push(dir);
      return [];
    }
  };
  check(BUYER_MANIFEST, ({ scripts }) => {
    for (const [name, command] of Object.entries(FULL_BUYER_SCRIPTS)) {
      if (scripts?.[name] !== command) problems.push(name);
    }
  });
  const empty = (value) => Array.isArray(value) && value.length === 0;
  for (const file of BUYER_LISTS) check(file, (entries) => {
    if (!empty(entries)) problems.push(file);
  }, true);
  for (const name of names(BUYER_TESTS)) {
    if (!name.endsWith('-owed.json')) continue;
    const file = `${BUYER_TESTS}/${name}`;
    check(file, (record) => {
      if (!empty(record?.cases)) problems.push(file);
    });
  }
  const parked = `${BUYER_TESTS}/owed`;
  for (const name of names(parked)) problems.push(`${parked}/${name}`);
  return problems;
}

test('the buyer suite inventory checks the full commands, both failure lists and all parked cases', () => {
  const problems = buyerSuiteProblems((file) => readFileSync(path.join(REPO_ROOT, file), 'utf8'), (dir) => readdirSync(path.join(REPO_ROOT, dir)));
  const row = MATRIX.find(({ suite }) => suite === BUYER);
  const outstanding = BUYER_LISTS.filter((file) => {
    const list = path.join(REPO_ROOT, file), entries = existsSync(list) ? JSON.parse(readFileSync(list, 'utf8')) : [];
    assert.ok(Array.isArray(entries));
    return entries.length > 0;
  });
  assert.deepEqual(problems, row.pending ? outstanding : []);
});

test('the buyer suite inventory identifies each changed command, unreadable input and remaining case by name', () => {
  const manifest = (scripts) => JSON.stringify({ scripts });
  const empty = { [BUYER_MANIFEST]: manifest(FULL_BUYER_SCRIPTS), [BUYER_LISTS[0]]: '[]', [BUYER_LISTS[1]]: '[]' };
  const inspect = (changes) => {
    const files = { ...empty, ...changes };
    const read = (file) => {
      if (files[file] === undefined) throw Object.assign(new Error(file), { code: 'ENOENT' });
      if (files[file] instanceof Error) throw files[file];
      return files[file];
    };
    return buyerSuiteProblems(read, (dir) => Object.keys(files).filter((file) => path.dirname(file) === dir).map((file) => path.basename(file)));
  };
  assert.deepEqual(inspect({}), []);
  assert.deepEqual(inspect({ [BUYER_LISTS[0]]: undefined, [BUYER_LISTS[1]]: undefined }), []);
  for (const name of Object.keys(FULL_BUYER_SCRIPTS)) {
    for (const command of [undefined, 'node --test buyer/test/buyer/install.test.mjs']) {
      assert.deepEqual(inspect({ [BUYER_MANIFEST]: manifest({ ...FULL_BUYER_SCRIPTS, [name]: command }) }), [name]);
    }
  }
  const denied = Object.assign(new Error('unreadable'), { code: 'EACCES' });
  for (const value of [undefined, '{', 'null', denied]) assert.deepEqual(inspect({ [BUYER_MANIFEST]: value }), [BUYER_MANIFEST]);
  for (const file of BUYER_LISTS) {
    assert.deepEqual(inspect({ [file]: undefined }), []);
    for (const value of ['[{"test":"remaining"}]', 'null', '{}', '{', denied]) assert.deepEqual(inspect({ [file]: value }), [file]);
  }
  const [first, second, parked] = ['listing-owed.json', 'another-owed.json', 'owed/one.test.mjs'].map((file) => `${BUYER_TESTS}/${file}`);
  const cases = '{"cases":["one"]}';
  for (const value of [cases, '{}', 'null', '{"cases":{}}', '{', denied]) assert.deepEqual(inspect({ [first]: value }), [first]);
  assert.deepEqual(inspect({ [first]: cases, [second]: cases }), [first, second]);
  assert.deepEqual(inspect({ [first]: '{"cases":[]}', [parked]: '' }), [parked]);
});

const BUYER_STEPS = ['verify', 'sdk-input', 'cache:core', 'cache:client', 'cache:node', 'cache:demosdk', 'install:stdio', 'install:buyer', 'build:stdio', 'buyer:test', 'buyer:installed'];
const SELLER = '@kynesyslabs/dacs-seller';
const LABELS = { [CORE]: 'core', [CLIENT]: 'client', [NODE]: 'node', [DEMOSDK]: 'demosdk', [SELLER]: 'seller' };
const SDK_INPUT = 'scripts/ci/sdk-input.mjs';
const VERIFY_FLAGS = ['--approval-record', '--repo', '--candidate-dir'];
const ON_ROW_RUNTIME = process.versions.node.startsWith('22.');
const BUYER_PASS = ON_ROW_RUNTIME ? 'pass' : 'unverifiable (runtime-22.23.3-not-run)';
const NO_RECEIPT = 'unverifiable (buyer-verify-receipt)';

/** What the three buyer stand-ins share: their settings, and the logs of their calls and of their order. A step that `hang` names waits. */
const STAND_IN = `const { appendFileSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const settings = JSON.parse(readFileSync(path.join(__dirname, 'stand-ins.json'), 'utf8'));
const record = (log, call, label) => {
  appendFileSync(path.join(__dirname, log), JSON.stringify(call) + '\\n');
  appendFileSync(path.join(__dirname, 'order.log'), label + '\\n');
  if (settings.recordEnv) appendFileSync(path.join(__dirname, 'env.calls.jsonl'), JSON.stringify({ label, env: process.env, tmpMode: process.env.TMPDIR && statSync(process.env.TMPDIR).mode & 0o777 }) + '\\n');
  if (settings.hang !== label) return true;
  writeFileSync(path.join(__dirname, 'hang.pid'), String(process.pid));
  setTimeout(() => {}, 60000);
  return false;
};
module.exports = { temp: __dirname, settings, record };
`;
/** Checks its arguments and the copied record, writes one regular file per locked archive and prints their receipt, also when it exits 1. */
const verifierStandIn = (temp) => `import { readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import standIn from '${temp}/stand-in.cjs';
const { settings, record } = standIn;
const [first, approval, second, repo, third, candidateDir, ...more] = process.argv.slice(2);
if (record('verify.calls.jsonl', process.argv.slice(2), 'verify')) {
  const isExpected = [first, second, third].join() === '${VERIFY_FLAGS}' && more.length === 0 && repo === '${temp}/project' && path.dirname(approval) === path.dirname(candidateDir)
    && readdirSync(candidateDir).length === 0 && readFileSync(approval).equals(readFileSync('${temp}/expected-record'));
  if (!isExpected) process.exit(97);
  if (settings.verifyExit !== 2) {
    for (const { file, content } of settings.archives) writeFileSync(path.join(candidateDir, file), content);
    for (const file of settings.removed) rmSync(path.join(candidateDir, file));
    for (const file of settings.added) writeFileSync(path.join(candidateDir, file), file);
    for (const file of settings.linked) symlinkSync('${temp}/expected-record', path.join(candidateDir, file));
    const receipt = JSON.stringify({ revision: 'fixture-1', candidateDir, archives: settings.archives.map(({ name, version, sha512 }) => ({ name, version, sha512 })) }) + '\\n';
    process.stdout.write(settings.receipt === null ? receipt : Buffer.from(settings.receipt.replaceAll('@receipt@', receipt.trimEnd()), 'latin1'));
  }
  if (settings.lingers) { process.on('SIGTERM', () => {}); setTimeout(() => record('verify.calls.jsonl', [], 'never killed'), 15000); }
  if (typeof settings.verifyExit === 'string') process.kill(process.pid, settings.verifyExit);
  process.exitCode = settings.verifyExit;
}
`;
/** Keeps every export of the real module. As a command it logs the buyer's check and requires every archive; the other rows' checks pass. */
const sdkInputStandIn = (temp) => `import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import standIn from '${temp}/stand-in.cjs';
export * from './sdk-input-real.mjs';
const { settings, record } = standIn;
const argv = process.argv.slice(2);
if (realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && argv[1] === 'buyer' && record('sdk-input.calls.jsonl', argv, 'sdk-input')) {
  const isExpected = argv.length === 4 && argv[0] === '--prepare' && argv[2] === '--candidate-dir' && settings.archives.every(({ file }) => existsSync(path.join(argv[3], file)));
  process.exitCode = isExpected ? settings.exits['sdk-input'] ?? 0 : 98;
}
`;
/** Logs the buyer's npm calls. An install fails unless its cache got every verified archive, a build unless the old output is gone. Every other call goes to the real npm. */
const npmStandIn = (temp, realNpm) => `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const { temp, settings, record } = require('${temp}/stand-in.cjs');
const argv = process.argv.slice(2);
const folder = { 'stdio-mcp': 'stdio', 'stdio-mcp/buyer': 'buyer' }[path.relative(path.join(temp, 'project'), process.cwd())];
const scripts = { 'run build': 'build:' + folder, 'run test:buyer:expected': 'buyer:test', 'run test:buyer:installed': 'buyer:installed' };
const archive = argv[0] === 'cache' && settings.archives.find(({ file }) => file === path.basename(argv[2]));
const label = argv[0] === 'cache' ? 'cache:' + archive.label : argv[0] === 'ci' ? 'install:' + folder : scripts[argv.join(' ')];
if (!label) process.exit(spawnSync('${realNpm}', argv, { stdio: 'inherit' }).status ?? 1);
if (record('npm.calls.jsonl', { cwd: process.cwd(), argv }, label)) {
  const cache = argv[argv.indexOf('--cache') + 1];
  const candidateDir = process.env.DACS_BUYER_CANDIDATE_DIR;
  let isReady = existsSync(candidateDir ?? '');
  if (archive) {
    isReady &&= path.dirname(argv[2]) === candidateDir && readFileSync(argv[2], 'utf8') === archive.content;
    appendFileSync(path.join(cache, 'added'), archive.file + '\\n');
  } else if (argv[0] === 'ci') isReady &&= argv.includes('--prefer-offline') && readFileSync(path.join(cache, 'added'), 'utf8') === settings.archives.map(({ file }) => file + '\\n').join('');
  else if (argv[1] === 'build') {
    isReady &&= !existsSync('dist');
    mkdirSync('dist', { recursive: true });
    writeFileSync('dist/index.js', '');
  } else isReady &&= existsSync('dist/index.js');
  process.exitCode = isReady ? settings.exits[label] ?? 0 : 96;
}
`;
/** Makes the runner's own buyer folder the fixture's; COPY_FAILS also makes the copy of the record stop halfway. */
const pinModule = (temp) => `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const { mkdtempSync, writeFileSync } = fs;
fs.mkdtempSync = (prefix, ...rest) => (path.basename(prefix).startsWith('buyer-') ? '${temp}' : mkdtempSync(prefix, ...rest));
if (process.env.COPY_FAILS) fs.writeFileSync = (file, data, options) => {
  if (path.basename(String(file)) !== 'buyer-approval.json') return writeFileSync(file, data, options);
  writeFileSync(file, 'half', options);
  throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
};
syncBuiltinESMExports();
`;

const REAL_NPM = process.env.PATH.split(':').map((folder) => path.join(folder, 'npm')).find((file) => existsSync(file));
/** The files around a buyer project, which its runner takes for its own folder. */
const beside = ({ projectRoot }, name) => path.join(path.dirname(projectRoot), name);
const adjust = (fixture, settings) => writeFileSync(beside(fixture, 'stand-ins.json'), JSON.stringify({ ...readJson(beside(fixture, 'stand-ins.json')), ...settings }));

/** A buyer project whose locks name small archives, with stand-ins for npm and the SDK input check and the committed verifier under the fixture's owner-line hashes. */
function makeBuyerProject({ plant, extra = [] } = {}) {
  const temp = makeTempDir('buyer-runner');
  const projectRoot = path.join(temp, 'project');
  const contentOf = ({ name, version }) => `archive of ${name} ${version}`;
  renameSync(makeBuyerCheckout((job) => {
    plantSuites(job);
    for (const root of BUYER_ROOTS) {
      const { packages } = readJson(path.join(job.dir, root, 'package-lock.json'));
      const locked = [CORE, CLIENT, NODE, DEMOSDK].map((name) => ({ name, version: packages[`node_modules/${name}`].version }));
      for (const archive of [...locked, ...extra]) lockSdkPackage(job.editJson, root, { ...archive, integrity: integrityOf(contentOf(archive)) });
    }
    const { version } = readJson(path.join(job.dir, 'http-mcp', 'package-lock.json')).packages[`node_modules/${CORE}`];
    lockSdkPackage(job.editJson, 'http-mcp', { name: CORE, version, integrity: integrityOf(contentOf({ name: CORE, version })) });
    plant?.(job);
  }), projectRoot);
  const at = (name) => path.join(temp, name);
  const record = JSON.stringify(approvalRecord(projectRoot));
  const { version, integrity } = readJson(path.join(projectRoot, 'stdio-mcp', 'package-lock.json')).packages[`node_modules/${DEMOSDK}`];
  const archives = [...lockedPackages(projectRoot), { name: DEMOSDK, version, integrity }].sort((first, second) => (first.name < second.name ? -1 : 1))
    .map((archive) => ({ ...archive, sha512: approvalLine(archive).sha512, file: candidateArchiveName(archive), content: contentOf(archive), label: LABELS[archive.name] }));
  const files = {
    'stand-in.cjs': STAND_IN, 'pin.mjs': pinModule(temp), 'expected-record': record, 'project/scripts/ci/sdk-input-real.mjs': readFileSync(path.join(projectRoot, SDK_INPUT)), [`project/${SDK_INPUT}`]: sdkInputStandIn(temp),
    'stand-ins.json': JSON.stringify({ archives, removed: [], added: [], linked: [], receipt: null, verifyExit: 0, exits: { 'buyer:test': 0 } }),
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(at(name), text);
  writeExecutable(at('bin/npm'), npmStandIn(temp, REAL_NPM));
  mkdirSync(path.join(projectRoot, 'stdio-mcp', 'dist'));
  writeFileSync(path.join(projectRoot, 'stdio-mcp', 'dist', 'stale.js'), '');
  writeFixtureConfig(projectRoot, { ORDER_LOG: at('suites.log'), CI_LOG: at('ci.log') });
  return {
    projectRoot, candidateDir: at('candidate'), verifyCalls: at('verify.calls.jsonl'), sdkInputCalls: at('sdk-input.calls.jsonl'), npmCalls: at('npm.calls.jsonl'), orderLog: at('order.log'),
    env: { DACS_BUYER_APPROVAL_RECORD: record },
  };
}

/** A buyer project whose verifier is a stand-in with the exit `verifyExit`; `failAt` names the buyer command that fails, `buyer:test` with 7 or `buyer:installed` with 8. */
function makeBuyerRunnerFixture({ verifyExit = 0, failAt, ...project } = {}) {
  const fixture = makeBuyerProject(project);
  writeFileSync(path.join(fixture.projectRoot, VERIFIER), verifierStandIn(path.dirname(fixture.projectRoot)));
  const { exits } = readJson(beside(fixture, 'stand-ins.json'));
  adjust(fixture, { verifyExit, exits: { ...exits, ...(failAt && { [failAt]: { 'buyer:test': 7, 'buyer:installed': 8 }[failAt] }) } });
  return fixture;
}

const textOf = (file) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
const orderOf = ({ orderLog }) => textOf(orderLog).split('\n').filter(Boolean);
const callsOf = (file) => textOf(file).split('\n').filter(Boolean).map((line) => JSON.parse(line));
const LEFT_BEHIND = ['buyer-approval.json', 'candidate', 'npm-cache', 'buyer-tmp', 'npm-userconfig', 'npm-globalconfig'];
const leftBehind = (fixture) => LEFT_BEHIND.filter((name) => existsSync(beside(fixture, name)));

/**
 * The environment of a buyer run: the fixture's npm first on PATH, its folder pinned, and its record last. Node's own warnings are off in every
 * child, because the tests compare stderr exactly. The option is in NODE_OPTIONS, which the runner passes on.
 */
const buyerEnvironment = (fixture, env = {}) => {
  const options = env.NODE_OPTIONS ?? fixture.env.NODE_OPTIONS ?? `${process.env.NODE_OPTIONS ?? ''} --import=${beside(fixture, 'pin.mjs')}`;
  return projectEnvironment(fixture.projectRoot, {
    ORDER_LOG: beside(fixture, 'suites.log'), CI_LOG: beside(fixture, 'ci.log'), PATH: `${beside(fixture, 'bin')}:${process.env.PATH}`,
    ...fixture.env, ...env, NODE_OPTIONS: `--no-warnings ${options}`.trim(),
  });
};

/** Calls one function of a copy of the project's runner in its own process and resolves { found, described, stderr }: the outcome, and the text the runner prints for it. */
async function callRunner(fixture, { call = 'runBuyerRow', args = [BUYER_ROW], env } = {}) {
  const exposed = path.join(fixture.projectRoot, 'scripts', 'ci', 'exposed.mjs');
  writeFileSync(exposed, `${textOf(path.join(fixture.projectRoot, RUNNER))}\nexport { describe, runInGroup, runMatrixRow };\n`);
  const [driver, answer] = [beside(fixture, 'driver.mjs'), beside(fixture, 'answer.json')];
  writeFileSync(driver, `import { writeFileSync } from 'node:fs';
import * as runner from '${exposed}';
const found = await runner[${JSON.stringify(call)}](...${JSON.stringify(args)});
writeFileSync('${answer}', JSON.stringify({ found, described: runner.describe(found) }, (key, value) => (value?.type === 'Buffer' ? value.data.length : value)));
`);
  const { status, stderr } = await run(process.execPath, [driver], { cwd: fixture.projectRoot, env: buyerEnvironment(fixture, env) });
  assert.equal(status, 0, stderr);
  return { ...readJson(answer), stderr };
}

/** Runs the buyer row and asserts the printed outcome, the steps that ran and that nothing is left of the run's own files. */
async function assertBuyerRow(fixture, described, steps, { label, ...options } = {}) {
  const result = await callRunner(fixture, options);
  assert.equal(result.described, described, `${label}: ${result.stderr}`);
  assert.deepEqual(orderOf(fixture), steps, label);
  assert.deepEqual(leftBehind(fixture), [], label);
  return result;
}

test('the buyer path verifies approved bytes, installs both roots, builds and runs both suites; the pending buyer row starts none of it', { concurrency: 4 }, async (t) => {
  const running = [];
  const subtest = (name, body) => running.push(t.test(name, body));

  subtest('the complete buyer suite runs against its list of expected failures: every step runs once, in order, with its exact arguments, and npm gets only the verified archives', async () => {
    const fixture = makeBuyerRunnerFixture();
    await assertBuyerRow(fixture, BUYER_PASS, BUYER_STEPS);
    const { projectRoot, candidateDir } = fixture;
    const [cache, stdio] = [beside(fixture, 'npm-cache'), path.join(projectRoot, 'stdio-mcp')];
    assert.deepEqual(callsOf(fixture.verifyCalls), [['--approval-record', beside(fixture, 'buyer-approval.json'), '--repo', projectRoot, '--candidate-dir', candidateDir]]);
    assert.deepEqual(callsOf(fixture.sdkInputCalls), [['--prepare', 'buyer', '--candidate-dir', candidateDir]]);
    const install = ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline', '--cache', cache];
    assert.deepEqual(callsOf(fixture.npmCalls), [
      ...readJson(beside(fixture, 'stand-ins.json')).archives.map(({ file }) => ({ cwd: projectRoot, argv: ['cache', 'add', path.join(candidateDir, file), '--cache', cache] })),
      { cwd: stdio, argv: install }, { cwd: path.join(stdio, 'buyer'), argv: install }, ...['build', 'test:buyer:expected', 'test:buyer:installed'].map((script) => ({ cwd: stdio, argv: ['run', script] })),
    ]);
    assert.equal(callsOf(fixture.npmCalls).filter(({ argv }) => argv[0] === 'cache').length, 4, 'one call per package, although both locks name it');
    assert.deepEqual(readdirSync(path.join(stdio, 'dist')), ['index.js'], 'the old output is gone');
  });

  subtest('the buyer commands write their results to a private folder of the run, whatever TMPDIR the caller has, and the run removes it', async () => {
    for (const env of [{}, { TMPDIR: undefined }]) {
      const fixture = makeBuyerRunnerFixture();
      adjust(fixture, { recordEnv: true });
      await assertBuyerRow(fixture, BUYER_PASS, BUYER_STEPS, { env });
      const recorded = callsOf(beside(fixture, 'env.calls.jsonl')).filter(({ label }) => ['build:stdio', 'buyer:test', 'buyer:installed'].includes(label));
      assert.deepEqual(recorded.map(({ env: { TMPDIR }, tmpMode }) => [TMPDIR, tmpMode]), Array(3).fill([beside(fixture, 'buyer-tmp'), 0o700]));
    }
  });

  subtest('a run without a pinned folder removes its own', async () => {
    const fixture = makeBuyerRunnerFixture();
    const folder = beside(fixture, 'tmp');
    mkdirSync(folder);
    await assertBuyerRow(fixture, BUYER_PASS, BUYER_STEPS, { env: { TMPDIR: folder, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '' } });
    assert.deepEqual([path.dirname(path.dirname(callsOf(fixture.verifyCalls)[0][1])), readdirSync(folder)], [folder, []]);
  });

  subtest('a temporary folder inside the checkout is refused before anything is written there', async () => {
    const fixture = makeBuyerRunnerFixture();
    const folder = path.join(fixture.projectRoot, 'tmp');
    mkdirSync(folder);
    await assertBuyerRow(fixture, 'unverifiable (buyer-verify-unavailable)', [], { env: { TMPDIR: folder } });
    assert.deepEqual(readdirSync(folder), []);
  });

  subtest('the dispatcher and the exported runner give one outcome; a row that differs in any field starts nothing', async () => {
    const [direct, dispatched] = [makeBuyerRunnerFixture(), makeBuyerRunnerFixture()];
    const results = [await callRunner(direct), await callRunner(dispatched, { call: 'runMatrixRow' })];
    assert.deepEqual(results[0], results[1]);
    const calls = (fixture) => ['verifyCalls', 'sdkInputCalls', 'npmCalls', 'orderLog'].map((name) => textOf(fixture[name]).replaceAll(path.dirname(fixture.projectRoot), ''));
    assert.deepEqual(calls(direct), calls(dispatched));
    const others = [{ directory: '.' }, { prepare: 'stdio' }, { commands: [...BUYER_ROW.commands].reverse() }, { commands: BUYER_ROW.commands.slice(0, 1) }, { runtimes: ['20.19.0'] }, { needsBrowser: true }, { suite: 'other' }].map((change) => ({ ...BUYER_ROW, ...change }));
    const { runtimes, ...shorter } = BUYER_ROW;
    assert.ok(runtimes);
    const fixture = makeBuyerRunnerFixture();
    for (const row of [...others, shorter]) await assertBuyerRow(fixture, 'fail (buyer-row-invalid)', [], { args: [row], label: JSON.stringify(row) });
    for (const row of [...others.slice(0, -1), shorter]) await assertBuyerRow(fixture, 'fail (buyer-row-invalid)', [], { call: 'runMatrixRow', args: [row], label: JSON.stringify(row) });
  });

  subtest('the committed test:all reports the buyer row as pending and starts no buyer step, whatever the approval record says', async () => {
    const fixture = makeBuyerRunnerFixture();
    const result = await run(REAL_NPM, ['run', 'test:all', '--silent'], { cwd: fixture.projectRoot, env: buyerEnvironment(fixture) });
    assert.deepEqual(resultsOf(result.stdout), [
      ...DIRECT_SUITES.slice(0, 2).map((suite) => `${suite}: pass`), `${DIRECT_SUITES[2]}: unverifiable (runtime-20.19.0-not-run)`, `${CHECKER}: unverifiable (pending-P50)`, `${IMPORTS}: unverifiable (pending-P50)`,
      `${BUYER}: unverifiable (pending-P54c2d)`, `${FLOOR}: unverifiable (pending-P49e)`,
    ]);
    assert.deepEqual([result.status, orderOf(fixture), leftBehind(fixture)], [2, [], []]);
  });

  subtest('Approval input is copied exactly once or stops before any buyer child.', async () => {
    const refused = 'unverifiable (buyer-approval-unavailable)';
    const fixture = makeBuyerRunnerFixture();
    for (const [label, record] of Object.entries({ unset: undefined, empty: '', 'one byte too long': 'x'.repeat(16385), 'too long only in bytes': 'é'.repeat(8193) })) {
      const { described } = await callRunner(fixture, { env: { DACS_BUYER_APPROVAL_RECORD: record } });
      assert.deepEqual([described, orderOf(fixture), leftBehind(fixture)], [refused, [], []], label);
    }
    await assertBuyerRow(fixture, refused, [], { env: { COPY_FAILS: '1' }, label: 'a copy that stops halfway' });
    writeFileSync(beside(fixture, 'buyer-approval.json'), 'other');
    const { described } = await callRunner(fixture);
    assert.deepEqual([described, orderOf(fixture), textOf(beside(fixture, 'buyer-approval.json'))], [refused, [], 'other'], 'an existing file stays as it is');

    const longest = makeBuyerRunnerFixture();
    const padded = longest.env.DACS_BUYER_APPROVAL_RECORD.padEnd(16384);
    writeFileSync(beside(longest, 'expected-record'), padded);
    await assertBuyerRow(longest, BUYER_PASS, BUYER_STEPS, { env: { DACS_BUYER_APPROVAL_RECORD: padded }, label: '16384 bytes' });
  });

  subtest('any receipt but the exact one stops the row before the SDK input check and npm', async () => {
    const probe = makeBuyerRunnerFixture();
    const { archives } = readJson(beside(probe, 'stand-ins.json'));
    const rows = archives.map(({ name, version, sha512 }) => ({ name, version, sha512 }));
    const [core, ...others] = rows;
    const receiptOf = (change) => JSON.stringify({ revision: 'fixture-1', candidateDir: probe.candidateDir, archives: rows, ...change });
    const receipts = {
      'no output': '', 'two receipts': '@receipt@\n@receipt@\n', 'two line feeds': '@receipt@\n\n', 'text after it': '@receipt@ x', 'text before it': ' @receipt@', 'half of it': receiptOf().slice(0, 100), 'a byte that is not UTF-8': '@receipt@\xff',
      'another revision': receiptOf({ revision: 'fixture-2' }), 'another folder': receiptOf({ candidateDir: `${probe.candidateDir}-2` }), 'another field': receiptOf({ note: 1 }), 'no revision': receiptOf({ revision: undefined }),
      'a repeated field': receiptOf().replace('{"revision"', '{"revision":"fixture-1","revision"'), 'a list that is not one': receiptOf({ archives: {} }), 'no archive': receiptOf({ archives: [] }),
      'a missing row': receiptOf({ archives: others }), 'a row twice': receiptOf({ archives: [core, ...rows] }), 'swapped rows': receiptOf({ archives: [others[0], core, ...others.slice(1)] }),
      'another name': receiptOf({ archives: [{ ...core, name: SELLER }, ...others] }), 'another version': receiptOf({ archives: [{ ...core, version: '9.9.9' }, ...others] }),
      'another digest': receiptOf({ archives: [{ ...core, sha512: '0'.repeat(128) }, ...others] }), 'a field too many in a row': receiptOf({ archives: [{ ...core, note: 1 }, ...others] }),
    };
    for (const [label, receipt] of Object.entries(receipts)) {
      rmSync(probe.orderLog, { force: true });
      adjust(probe, { receipt });
      await assertBuyerRow(probe, NO_RECEIPT, ['verify'], { label });
    }
    rmSync(probe.orderLog);
    adjust(probe, { receipt: '@receipt@' });
    await assertBuyerRow(probe, BUYER_PASS, BUYER_STEPS, { label: 'the line feed at the end is optional' });
  });

  subtest('a missing, unlisted, linked or replaced archive file stops the row before npm', async () => {
    const fixture = makeBuyerRunnerFixture();
    const { archives } = readJson(beside(fixture, 'stand-ins.json'));
    for (const { file } of archives) {
      for (const change of [{ removed: [file], linked: [] }, { removed: [file], linked: [file] }]) {
        rmSync(fixture.orderLog, { force: true });
        adjust(fixture, change);
        await assertBuyerRow(fixture, NO_RECEIPT, ['verify'], { label: JSON.stringify(change) });
      }
    }
    rmSync(fixture.orderLog);
    adjust(fixture, { removed: [], linked: [], added: ['kynesyslabs-dacs-9.9.9.tgz'] });
    await assertBuyerRow(fixture, NO_RECEIPT, ['verify'], { label: 'an unlisted file' });

    // The real SDK input check compares the bytes with the locks, so a file that changes after the verifier's receipt is never installed.
    const real = makeBuyerRunnerFixture();
    cpSync(path.join(real.projectRoot, 'scripts', 'ci', 'sdk-input-real.mjs'), path.join(real.projectRoot, SDK_INPUT));
    const withoutLog = BUYER_STEPS.filter((step) => step !== 'sdk-input');
    await assertBuyerRow(real, BUYER_PASS, withoutLog, { label: 'the locked bytes' });
    for (const [index, archive] of archives.entries()) {
      rmSync(real.orderLog);
      adjust(real, { archives: archives.with(index, { ...archive, content: `${archive.content}.` }) });
      await assertBuyerRow(real, 'unverifiable (sdk-input-unavailable)', ['verify'], { label: archive.name });
    }
  });

  subtest('stdout of 65536 bytes is kept, one byte more stops the child with its whole group, also a child that ignores SIGTERM', async () => {
    const fixture = makeBuyerRunnerFixture();
    const write = (bytes) => ({ call: 'runInGroup', args: [process.execPath, ['-e', `process.stdout.write('x'.repeat(${bytes}))`], '/', { captureBytes: 65536 }] });
    assert.deepEqual((await callRunner(fixture, write(65536))).found, { status: 0, signal: null, captured: 65536 });
    assert.equal((await callRunner(fixture, write(65537))).found.captureFailed, true);
    adjust(fixture, { receipt: 'x'.repeat(65537), lingers: true });
    await assertBuyerRow(fixture, NO_RECEIPT, ['verify']);
  });

  subtest('each exit of the verifier stops the row with its own cause', async () => {
    for (const [verifyExit, described] of [[1, 'fail (buyer-verify-refused)'], [2, 'unverifiable (buyer-verify-unavailable)'], [7, 'fail (buyer-verify-exit-7)'], ['SIGKILL', 'fail (buyer-verify-signal-SIGKILL)']]) {
      await assertBuyerRow(makeBuyerRunnerFixture({ verifyExit }), described, ['verify'], { label: verifyExit });
    }
  });

  subtest('one statement stops a refused verification: without it the same run reaches an install, and the other stops still hold', async () => {
    const stop = "if (verify.status === 1) return outcome('fail', 'buyer-verify-refused');";
    for (const [verifyExit, isStopped] of [[1, false], [2, true]]) {
      const fixture = makeBuyerRunnerFixture({ verifyExit });
      replaceOnce(fixture.projectRoot, RUNNER, stop, '');
      await callRunner(fixture);
      assert.equal(orderOf(fixture).includes('install:stdio'), !isStopped);
    }
    const missing = makeBuyerRunnerFixture();
    replaceOnce(missing.projectRoot, RUNNER, stop, '');
    rmSync(path.join(missing.projectRoot, VERIFIER));
    await assertBuyerRow(missing, 'unverifiable (buyer-verify-missing)', []);
  });

  subtest('a missing verifier, package, suite or lock stops the row before any child', async () => {
    const editScripts = (edit) => ({ editJson }) => editJson('stdio-mcp', 'package.json', ({ scripts }) => edit(scripts));
    const removed = (file) => (fixture) => rmSync(path.join(fixture.projectRoot, file));
    const cases = [
      ['buyer-verify-missing', {}, removed(VERIFIER)], ['suite-absent', {}, removed('stdio-mcp/package.json')], ['suite-absent', {}, removed('stdio-mcp/buyer/package.json')],
      ...['build', 'test:buyer:expected', 'test:buyer:installed'].map((name) => ['suite-absent', { plant: editScripts((scripts) => { delete scripts[name]; }) }, () => {}]),
      ...BUYER_ROOTS.map((root) => ['buyer-verify-unavailable', {}, removed(`${root}/package-lock.json`)]),
    ];
    for (const [cause, project, change] of cases) {
      const fixture = makeBuyerRunnerFixture(project);
      change(fixture);
      await assertBuyerRow(fixture, `unverifiable (${cause})`, [], { label: cause });
    }
  });

  subtest('Each failed buyer command stops at its own exit.', async () => {
    await assertBuyerRow(makeBuyerRunnerFixture({ failAt: 'buyer:test' }), 'fail (exit-7)', BUYER_STEPS.slice(0, 10));
    await assertBuyerRow(makeBuyerRunnerFixture({ failAt: 'buyer:installed' }), 'fail (exit-8)', BUYER_STEPS);
  });

  subtest('a failed SDK input check, cache, install or build stops the row there', async () => {
    for (const [exit, described] of [[1, 'fail (sdk-input-refused)'], [2, 'unverifiable (sdk-input-unavailable)'], [7, 'fail (sdk-input-exit-7)']]) {
      const fixture = makeBuyerRunnerFixture();
      adjust(fixture, { exits: { 'sdk-input': exit } });
      await assertBuyerRow(fixture, described, BUYER_STEPS.slice(0, 2), { label: exit });
    }
    for (const step of BUYER_STEPS.slice(2, 9)) {
      const fixture = makeBuyerRunnerFixture();
      adjust(fixture, { exits: { [step]: 5 } });
      await assertBuyerRow(fixture, 'fail (exit-5)', BUYER_STEPS.slice(0, BUYER_STEPS.indexOf(step) + 1), { label: step });
    }
    const fixture = makeBuyerRunnerFixture();
    await assertBuyerRow(fixture, 'fail (spawn-failed)', BUYER_STEPS.slice(0, 2), { env: { PATH: '/nonexistent' }, label: 'no npm' });
  });

  subtest('A fourth SDK package in the buyer locks reaches the receipt, the folder check and the cache.', async () => {
    const extra = [{ name: SELLER, version: '0.1.0' }];
    const steps = [...BUYER_STEPS.slice(0, 5), 'cache:seller', ...BUYER_STEPS.slice(5)];
    const fixture = makeBuyerRunnerFixture({ extra });
    await assertBuyerRow(fixture, BUYER_PASS, steps);
    const { archives } = readJson(beside(fixture, 'stand-ins.json'));
    const at = archives.findIndex(({ name }) => name === SELLER);
    const other = makeBuyerRunnerFixture({ extra });
    adjust(other, { archives: archives.toSpliced(at, 1) });
    await assertBuyerRow(other, NO_RECEIPT, ['verify'], { label: 'no row and no file' });
  });

  subtest('copies of one SDK package that differ between the two locks stop the row, whichever of them the receipt names', async () => {
    const integrity = integrityOf('other bytes');
    const plant = ({ editJson }) => editJson('stdio-mcp/buyer', 'package-lock.json', ({ packages }) => { packages[`node_modules/${CLIENT}`].integrity = integrity; });
    const fixture = makeBuyerRunnerFixture({ plant });
    await assertBuyerRow(fixture, NO_RECEIPT, ['verify'], { label: 'the copy in the stdio lock' });
    const { archives } = readJson(beside(fixture, 'stand-ins.json'));
    rmSync(fixture.orderLog);
    adjust(fixture, { archives: archives.map((archive) => (archive.name === CLIENT ? { ...archive, integrity, sha512: approvalLine({ ...archive, integrity }).sha512 } : archive)) });
    await assertBuyerRow(fixture, NO_RECEIPT, ['verify'], { label: 'the copy in the buyer lock' });
  });

  for (const [signal, status, hang] of [['SIGINT', 130, 'verify'], ['SIGTERM', 143, 'install:stdio']]) {
    subtest(`${signal} during ${hang} stops it, starts nothing after it, removes the run's files and exits ${status}; the next run starts afresh`, async () => {
      const fixture = makeBuyerRunnerFixture();
      replaceOnce(fixture.projectRoot, RUNNER, `{ suite: '${BUYER}', pending: 'P54c2d' }`, JSON.stringify(BUYER_ROW));
      adjust(fixture, { hang });
      const stopped = await interruptRunner(fixture.projectRoot, { env: buyerEnvironment(fixture), pidFile: beside(fixture, 'hang.pid'), signal });
      assert.equal(stopped.status, status);
      assert.deepEqual(resultsOf(stopped.stdout).slice(5), [`interrupted by ${signal}`]);
      assert.deepEqual([orderOf(fixture), leftBehind(fixture), isRunning(stopped.pid)], [BUYER_STEPS.slice(0, BUYER_STEPS.indexOf(hang) + 1), [], false]);
      rmSync(fixture.orderLog);
      adjust(fixture, { hang: null });
      await assertBuyerRow(fixture, BUYER_PASS, BUYER_STEPS, { label: 'the next run' });
    });
  }
  subtest('a silent child that passes its deadline is stopped with its group, and a hanging verifier fails with timeout and removes its run folder', async () => {
    const fixture = makeBuyerRunnerFixture();
    const silent = { call: 'runInGroup', args: [process.execPath, ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 5000);"], '/', { deadlineMs: 500, graceMs: 150 }] };
    const timed = await callRunner(fixture, silent);
    assert.equal(timed.found.timedOut, true);
    assert.notEqual(timed.found.status, 0);

    const hanging = makeBuyerRunnerFixture();
    replaceOnce(hanging.projectRoot, RUNNER, 'const VERIFY_DEADLINE_MS = 60_000;', 'const VERIFY_DEADLINE_MS = 1500;');
    replaceOnce(hanging.projectRoot, RUNNER, 'deadlineMs = CHILD_DEADLINE_MS, graceMs = KILL_GRACE_MS', 'deadlineMs = CHILD_DEADLINE_MS, graceMs = 200');
    writeFileSync(path.join(hanging.projectRoot, VERIFIER), `import { appendFileSync, writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
appendFileSync(${JSON.stringify(hanging.orderLog)}, 'verify\\n');
writeFileSync(${JSON.stringify(beside(hanging, 'hang.pid'))}, String(process.pid));
setTimeout(() => {}, 8000);
`);
    await assertBuyerRow(hanging, 'fail (buyer-verify-timeout)', ['verify'], { label: 'hanging verifier' });
    assert.equal(isRunning(Number(textOf(beside(hanging, 'hang.pid')))), false);
  });

  subtest('buyer children get only allowlisted env vars and isolated npm config, never secrets, GIT_*, external npm_config_* or DACS_BUYER_APPROVAL_RECORD', async () => {
    const fixture = makeBuyerRunnerFixture();
    adjust(fixture, { recordEnv: true });
    await assertBuyerRow(fixture, BUYER_PASS, BUYER_STEPS, {
      env: {
        WALLET_PRIVATE_KEY: 'secret-wallet-key',
        GITHUB_TOKEN: 'secret-token',
        GIT_DIR: '/tmp/fake-git-dir',
        npm_config_prefer_online: 'true',
      },
      label: 'buyer env allowlist',
    });
    const entries = callsOf(beside(fixture, 'env.calls.jsonl'));
    assert.deepEqual(entries.map(({ label }) => label), BUYER_STEPS);
    for (const { label, env: seen } of entries) {
      for (const forbidden of ['WALLET_PRIVATE_KEY', 'GITHUB_TOKEN', 'GIT_DIR', 'npm_config_prefer_online', 'DACS_BUYER_APPROVAL_RECORD']) {
        assert.equal(seen[forbidden], undefined, `${label} must not see ${forbidden}`);
      }
      if (label.startsWith('cache:') || label.startsWith('install:')) {
        assert.equal(seen.npm_config_userconfig, beside(fixture, 'npm-userconfig'));
        assert.equal(seen.npm_config_globalconfig, beside(fixture, 'npm-globalconfig'));
        assert.equal(seen.npm_config_ignore_scripts, 'true');
      }
      if (label.startsWith('build:') || label.startsWith('buyer:')) {
        assert.equal(seen.npm_config_userconfig, beside(fixture, 'npm-userconfig'));
        assert.equal(seen.npm_config_globalconfig, beside(fixture, 'npm-globalconfig'));
        assert.equal(seen.npm_config_ignore_scripts, undefined);
      }
    }
  });

  await Promise.all(running);
});

test('the buyer runner calls the real verifier once and starts nothing after any of its refusals', { concurrency: 4 }, async (t) => {
  const running = [];
  const REFUSED = 'fail (buyer-verify-refused)';
  const UNAVAILABLE = 'unverifiable (buyer-verify-unavailable)';
  const OWNER_LINES = 'approval record: the owner lines are not the approved ones';
  /** Runs the row with the committed verifier, whose two expected hashes are the fixture's, and asserts the outcome, the verifier's one line and that no later child started. */
  const refuses = (title, described, line, { edit = (record) => record, change = () => {}, ...project } = {}) => running.push(t.test(title, async () => {
    const fixture = makeBuyerProject(project);
    change(fixture);
    const record = JSON.parse(fixture.env.DACS_BUYER_APPROVAL_RECORD);
    const given = edit(record) ?? record;
    const network = withoutNetwork();
    const env = { ...network.env, NODE_OPTIONS: `${network.env.NODE_OPTIONS} --import=${beside(fixture, 'pin.mjs')}`, DACS_BUYER_APPROVAL_RECORD: typeof given === 'string' ? given : JSON.stringify(given) };
    const { stderr } = await assertBuyerRow(fixture, described, [], { env });
    assert.equal(stderr.split('\n').length, 2, stderr);
    assert.ok(line instanceof RegExp ? line.test(stderr) : stderr === `${line}\n`, stderr);
    assert.deepEqual([callsOf(fixture.sdkInputCalls), callsOf(fixture.npmCalls), network.requests()], [[], [], []]);
  }));
  const lineOf = (record, name) => record.packages.find((line) => line.name === name);
  const named = (name) => new RegExp(`^"${name}" `);

  refuses('the buyer runner refuses the fixture owner lines under the committed verifier', UNAVAILABLE, OWNER_LINES, { change: ({ projectRoot }) => cpSync(path.join(REPO_ROOT, VERIFIER), path.join(projectRoot, VERIFIER)) });
  refuses('the buyer runner refuses a changed core line and names the package', REFUSED, named(CORE), { edit: (record) => { Object.assign(lineOf(record, CORE), approvalLine({ ...lineOf(record, CORE), integrity: otherIntegrity(lineOf(record, CORE).integrity) })); } });
  await Promise.all(running);
});

/** Builds a real-verifier buyer runner fixture with valid .tgz archives that its approval covers, real sdk-input and a fetch plan. */
function makeRealDownloadRunnerFixture({ extra = [], bundleOptions = {} } = {}) {
  const fixture = makeBuyerProject({ extra });
  cpSync(path.join(fixture.projectRoot, 'scripts', 'ci', 'sdk-input-real.mjs'), path.join(fixture.projectRoot, SDK_INPUT));
  const locks = readJson(path.join(fixture.projectRoot, 'stdio-mcp', 'package-lock.json')).packages;
  const pkgs = [CORE, CLIENT, NODE, DEMOSDK, ...extra.map(({ name }) => name)].map((name) => ({ name, version: locks[`node_modules/${name}`].version }));
  const bundle = makeBuyerArchiveBundle(pkgs, bundleOptions);
  for (const root of BUYER_ROOTS) {
    const pkgPath = path.join(fixture.projectRoot, root, 'package.json');
    const lockPath = path.join(fixture.projectRoot, root, 'package-lock.json');
    const manifest = readJson(pkgPath);
    const lock = readJson(lockPath);
    for (const item of bundle) {
      manifest.dependencies = { ...manifest.dependencies, [item.name]: item.version };
      lock.packages[''].dependencies = { ...lock.packages[''].dependencies, [item.name]: item.version };
      lock.packages[`node_modules/${item.name}`] = { ...lock.packages[`node_modules/${item.name}`], version: item.version, resolved: `https://registry.npmjs.org/${item.name}/-/${item.name.split('/').at(-1)}-${item.version}.tgz`, integrity: item.integrity };
    }
    writeFileSync(pkgPath, JSON.stringify(manifest));
    writeFileSync(lockPath, JSON.stringify(lock));
  }
  const httpLockPath = path.join(fixture.projectRoot, 'http-mcp', 'package-lock.json');
  const httpLock = readJson(httpLockPath);
  const coreItem = bundle.find((item) => item.name === CORE);
  httpLock.packages[`node_modules/${CORE}`] = { ...httpLock.packages[`node_modules/${CORE}`], version: coreItem.version, integrity: coreItem.integrity };
  writeFileSync(httpLockPath, JSON.stringify(httpLock));
  const sdkItems = bundle.filter((item) => item.name !== DEMOSDK);
  setApprovedPackages(fixture.projectRoot, sdkItems);
  const recordObj = approvalRecord(fixture.projectRoot);
  const recordText = JSON.stringify(recordObj);
  fixture.env.DACS_BUYER_APPROVAL_RECORD = recordText;
  const archives = bundle.sort((a, b) => (a.name < b.name ? -1 : 1)).map((item) => ({ ...item, file: item.filename, content: item.bytes.toString('utf8'), label: LABELS[item.name] }));
  adjust(fixture, { archives });
  const demoUrl = readJson(path.join(fixture.projectRoot, 'stdio-mcp', 'package-lock.json')).packages[`node_modules/${DEMOSDK}`].resolved;
  const plan = {};
  for (const line of recordObj.packages) plan[line.locator] = { kind: 'file', file: bundle.find((item) => item.name === line.name).file };
  plan[demoUrl] = { kind: 'file', file: bundle.find((item) => item.name === DEMOSDK).file };
  return { fixture, bundle, sdkItems, recordObj, demoUrl, plan };
}

/** Runs the buyer row of a real-verifier fixture with its archives served from `plan`, and asserts its outcome and npm steps. Resolves the run with its `requests` and the `gateCalls` of the SDK input check. */
async function runPlanned({ fixture }, plan, described, steps, { label, remove } = {}) {
  const [double, gate] = [createFetchPlan(plan), watchGate({ remove })];
  const env = { NODE_OPTIONS: `${double.env.NODE_OPTIONS} ${gate.option} --import=${beside(fixture, 'pin.mjs')}` };
  rmSync(fixture.orderLog, { force: true });
  const result = await assertBuyerRow(fixture, described, steps, { env, label });
  return { ...result, requests: double.requests(), gateCalls: gate.calls() };
}

/** Runs the committed `test:all` of a real-verifier fixture. Resolves its exit `status` and result `lines`, and the `calls` of the buyer row: requests, SDK input checks, npm steps and files left. */
async function testAllPlanned({ fixture, plan }) {
  const [double, gate] = [createFetchPlan(plan), watchGate()];
  rmSync(fixture.orderLog, { force: true });
  const { status, stdout } = await run(REAL_NPM, ['run', 'test:all', '--silent'], {
    cwd: fixture.projectRoot, env: buyerEnvironment(fixture, { NODE_OPTIONS: `${double.env.NODE_OPTIONS} ${gate.option} --import=${beside(fixture, 'pin.mjs')}` }),
  });
  return { status, lines: resultsOf(stdout), calls: [double.requests(), gate.calls(), orderOf(fixture), leftBehind(fixture)] };
}

test('the buyer runner with the real verifier: an approval covers only what it names, every archive is checked, agreeing archives reach both installs, and the pending row earns nothing', { concurrency: 4 }, async (t) => {
  const running = [];
  const subtest = (name, body) => running.push(t.test(name, body));
  const [REFUSED, UNAVAILABLE] = ['fail (buyer-verify-refused)', 'unverifiable (buyer-verify-unavailable)'];
  const NPM_STEPS = BUYER_STEPS.filter((step) => step !== 'verify' && step !== 'sdk-input');
  const locatorOf = ({ recordObj, demoUrl }, name) => recordObj.packages.find((line) => line.name === name)?.locator ?? demoUrl;
  const itemOf = ({ bundle }, name) => bundle.find((item) => item.name === name);
  const quoted = (name) => JSON.stringify(name);
  /** Asserts that the row stopped at the verifier with `described` and one line on stderr: no SDK input check and no npm step. */
  const stopsAtVerifier = async (project, plan, described, line, label) => {
    const result = await runPlanned(project, plan, described, [], { label });
    assert.deepEqual([result.stderr, result.gateCalls], [`${line}\n`, []], label);
    return result;
  };

  for (const [what, approve, names] of [
    ['any version or digest', () => [], [CORE, CLIENT, NODE]],
    ['one of the packages', (items) => items.filter(({ name }) => name !== CLIENT), [CLIENT]],
    ['the locked digest of one package', (items) => items.map((item) => (item.name === NODE ? { ...item, integrity: otherIntegrity(item.integrity) } : item)), [NODE]],
  ]) {
    subtest(`the buyer runner installs nothing under an approval whose list does not name ${what}`, async () => {
      const project = makeRealDownloadRunnerFixture();
      setApprovedPackages(project.fixture.projectRoot, approve(project.sdkItems));
      const lines = names.map((name) => `${quoted(name)} ${itemOf(project, name).version}: not covered by the owner's approval`);
      const { requests } = await stopsAtVerifier(project, project.plan, REFUSED, lines.join('\n'), what);
      assert.deepEqual(requests, []);
    });
  }

  for (const name of [CORE, CLIENT, NODE, DEMOSDK]) {
    subtest(`the buyer runner stops before the SDK input check and npm when the archive of ${name} is missing, changed by one byte, cut short, behind another host or late`, async () => {
      const project = makeRealDownloadRunnerFixture();
      const [url, { file }] = [locatorOf(project, name), itemOf(project, name)];
      for (const [label, answer, described, line] of [
        ['missing', { kind: 'status', status: 404 }, UNAVAILABLE, 'download failed with status 404'],
        ['changed by one byte', { kind: 'file', file: withOneByteChanged(file) }, UNAVAILABLE, 'downloaded archive sha512 mismatch'],
        ['cut short', { kind: 'truncated', file }, UNAVAILABLE, 'archive download truncated'],
        ['behind another host', { kind: 'redirect', location: 'https://other.invalid/a.tgz?token=redirect-query' }, REFUSED, 'unsafe redirect'],
      ]) {
        const { requests } = await stopsAtVerifier(project, { ...project.plan, [url]: answer }, described, `${quoted(name)}: ${line}`, label);
        assert.ok(requests.includes(url), label);
      }
      replaceOnce(project.fixture.projectRoot, VERIFIER, 'const FETCH_DEADLINE_MS = 30_000;', 'const FETCH_DEADLINE_MS = 200;');
      await stopsAtVerifier(project, { ...project.plan, [url]: { kind: 'hang' } }, UNAVAILABLE, 'archive download timed out', 'late');
    });
  }

  subtest('the buyer runner checks each record address and follows the permitted redirects within one deadline', async () => {
    const project = makeRealDownloadRunnerFixture();
    const { fixture, plan, recordObj } = project;
    const original = fixture.env.DACS_BUYER_APPROVAL_RECORD;
    for (const [index, line] of recordObj.packages.entries()) {
      for (const locator of malformedLocators(line.locator)) {
        const record = structuredClone(recordObj);
        record.packages[index].locator = locator;
        fixture.env.DACS_BUYER_APPROVAL_RECORD = JSON.stringify(record);
        const stopped = await stopsAtVerifier(project, plan, UNAVAILABLE, `approval record: malformed package line ${index + 1}`, locator);
        assert.deepEqual(stopped.requests, []);
      }
    }
    fixture.env.DACS_BUYER_APPROVAL_RECORD = original;
    for (const { name } of project.bundle) {
      for (const { responses, requests, status, problem } of redirectCases(plan, locatorOf(project, name))) {
        const answers = { ...plan, ...responses };
        const run = status === 0
          ? await runPlanned(project, answers, BUYER_PASS, NPM_STEPS)
          : await stopsAtVerifier(project, answers, status === 1 ? REFUSED : UNAVAILABLE, `${quoted(name)}: ${problem}`, name);
        assert.deepEqual(run.requests.sort(), requests, name);
        assert.doesNotMatch(run.stderr, /redirect-query/);
      }
    }
    replaceOnce(fixture.projectRoot, VERIFIER, 'const FETCH_DEADLINE_MS = 30_000;', `const FETCH_DEADLINE_MS = ${REDIRECT_DEADLINE_MS};`);
    for (const url of Object.keys(plan)) {
      const { responses, requests } = delayedRedirect(plan, url);
      const run = await stopsAtVerifier(project, responses, UNAVAILABLE, 'archive download timed out', url);
      assert.deepEqual(run.requests.sort(), requests, url);
    }
  });

  subtest('the buyer runner stops before npm when an archive is another complete one, over the size limit, at an unsafe address, behind a fourth redirect or without its approved wire record', async () => {
    const project = makeRealDownloadRunnerFixture();
    const coreUrl = locatorOf(project, CORE);
    const started = performance.now();
    await stopsAtVerifier(project, { ...project.plan, [coreUrl]: { kind: 'stream', endless: true } }, UNAVAILABLE, `${quoted(CORE)}: archive exceeds ${MAX_ARCHIVE_BYTES} bytes`, 'over the size limit');
    t.diagnostic(`Buyer runner archive size check took ${Math.round(performance.now() - started)} ms`);
    const other = path.join(makeTempDir('other-archive'), 'other.tgz');
    writeFileSync(other, makeTgz({
      'package/package.json': JSON.stringify({ name: CORE, version: itemOf(project, CORE).version, exports: { './wire': './wire.js' } }),
      'package/wire.js': 'export const TP1_APPROVED_IDENTITY_RECORD = Object.freeze({});\n', 'package/extra.txt': 'other content\n',
    }));
    await stopsAtVerifier(project, { ...project.plan, [coreUrl]: { kind: 'file', file: other } }, UNAVAILABLE, `${quoted(CORE)}: downloaded archive sha512 mismatch`, 'another complete archive');
    const hops = [1, 2, 3, 4].map((hop) => `https://release-assets.githubusercontent.com/hop-${hop}.tgz`);
    const chain = Object.fromEntries([coreUrl, ...hops.slice(0, 3)].map((from, index) => [from, { kind: 'redirect', location: hops[index] }]));
    const { requests } = await stopsAtVerifier(project, { ...project.plan, ...chain }, REFUSED, `${quoted(CORE)}: too many redirects`, 'a fourth redirect');
    assert.equal(requests.includes(hops[3]), false);
    const given = project.fixture.env.DACS_BUYER_APPROVAL_RECORD;
    for (const name of [CORE, CLIENT, NODE]) {
      const { version } = itemOf(project, name);
      for (const change of [(url) => url.replace('https://github.com/', 'https://github.com:8443/'), (url) => url.replace(/[^/]+$/, 'other.tgz')]) {
        const record = JSON.parse(given);
        const line = record.packages.find((candidate) => candidate.name === name);
        line.locator = change(line.locator);
        project.fixture.env.DACS_BUYER_APPROVAL_RECORD = JSON.stringify(record);
        const stopped = await stopsAtVerifier(project, project.plan, REFUSED, `${quoted(name)} ${version}: unsafe archive locator`, line.locator);
        assert.deepEqual(stopped.requests, [], line.locator);
      }
    }
    for (const [bundleOptions, line] of [
      [{ coreWireTarget: null }, 'missing ./wire export'], [{ includeCoreWireFile: false }, 'missing TP1_APPROVED_IDENTITY_RECORD in ./wire'], [{ coreWireText: 'export const other = 1;\n' }, 'missing TP1_APPROVED_IDENTITY_RECORD in ./wire'],
    ]) {
      const noWire = makeRealDownloadRunnerFixture({ bundleOptions });
      await stopsAtVerifier(noWire, noWire.plan, UNAVAILABLE, `${quoted(CORE)}: ${line}`, line);
    }
  });

  subtest('archives that agree with the record and every lock are requested once each and reach both installs, and one that is removed after the verification stops the row at the SDK input check', async () => {
    const project = makeRealDownloadRunnerFixture();
    const { fixture, plan, bundle } = project;
    const passed = await runPlanned(project, plan, BUYER_PASS, NPM_STEPS);
    assert.deepEqual([passed.requests.sort(), passed.gateCalls], [Object.keys(plan).sort(), [['--prepare', 'buyer', '--candidate-dir', fixture.candidateDir]]]);
    for (const { filename } of bundle) {
      const stopped = await runPlanned(project, plan, 'unverifiable (sdk-input-unavailable)', [], { remove: filename, label: filename });
      assert.deepEqual([stopped.requests.length, stopped.gateCalls.length], [4, 1], filename);
    }
  });

  subtest('a fourth SDK package with its own lock entries, record line and approval is one more request, file and cache call, and a verifier copy that names three packages does not pass it', async () => {
    const project = makeRealDownloadRunnerFixture({ extra: [{ name: SELLER, version: '0.1.0' }] });
    const steps = [...NPM_STEPS.slice(0, 3), 'cache:seller', ...NPM_STEPS.slice(3)];
    const passed = await runPlanned(project, project.plan, BUYER_PASS, steps);
    assert.deepEqual(passed.requests.sort(), Object.keys(project.plan).sort());
    assert.equal(passed.requests.length, 5);
    replaceOnce(project.fixture.projectRoot, VERIFIER, '    ...lines.map(', `    ...lines.filter(({ name }) => ['${CORE}', '${CLIENT}', '${NODE}'].includes(name)).map(`);
    const typed = await runPlanned(project, project.plan, 'unverifiable (buyer-verify-receipt)', []);
    assert.equal(typed.requests.length, 4);
  });

  subtest('a pending buyer row is not credited even when every archive verifies and both buyer commands pass', async () => {
    const project = makeRealDownloadRunnerFixture();
    const { projectRoot } = project.fixture;
    await runPlanned(project, project.plan, BUYER_PASS, NPM_STEPS);
    /** What the committed `test:all` must do: every row's exact line, exit 2 and nothing started for the buyer row. */
    const assertUncredited = ({ status, lines, calls }) => {
      assert.deepEqual(lines, [
        ...DIRECT_SUITES.slice(0, 2).map((suite) => `${suite}: pass`), `${DIRECT_SUITES[2]}: unverifiable (runtime-20.19.0-not-run)`, `${CHECKER}: unverifiable (pending-P50)`, `${IMPORTS}: unverifiable (pending-P50)`,
        `${BUYER}: unverifiable (pending-P54c2d)`, `${FLOOR}: unverifiable (pending-P49e)`,
      ]);
      assert.deepEqual([status, calls], [2, [[], [], [], []]]);
    };
    assertUncredited(await testAllPlanned(project));
    assert.deepEqual([MATRIX.find((entry) => entry.suite === BUYER), matrixRows(readme()).find((row) => row.suite === BUYER).stage], [{ suite: BUYER, pending: 'P54c2d' }, 'pending: P54c2d']);

    const pendingStop = '  if (row.pending !== undefined) return';
    replaceOnce(projectRoot, RUNNER, pendingStop, `  if (row.suite === BUYER_ROW.suite) return runBuyerRow(BUYER_ROW);\n${pendingStop}`);
    const credited = await testAllPlanned(project);
    assert.ok(credited.lines.includes(`${BUYER}: ${BUYER_PASS}`), 'the copy takes the result of the runner');
    assert.throws(() => assertUncredited(credited), assert.AssertionError);
  });

  await Promise.all(running);
});

test('a surviving grandchild that ignores SIGTERM is killed with SIGKILL after the grace period even when the direct child already closed', async () => {
  const fixture = makeBuyerRunnerFixture();
  const gcPidFile = beside(fixture, 'grandchild.pid');
  const childCode = `
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(`process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(gcPidFile)}, String(process.pid)); setTimeout(() => {}, 15000);`)}], { stdio: 'ignore' });
    process.on('SIGTERM', () => process.exit(0));
    setTimeout(() => {}, 15000);
  `;
  let gcPid = null;
  try {
    const result = await callRunner(fixture, { call: 'runInGroup', args: [process.execPath, ['-e', childCode], '/', { deadlineMs: 1200, graceMs: 200 }] });
    gcPid = Number(textOf(gcPidFile));
    assert.ok(Number.isInteger(gcPid) && gcPid > 0, 'grandchild started');
    assert.equal(result.found.timedOut, true);
    // A killed process is gone a moment after the signal. This one would run for 15 s, so a wait of 5 s can't pass without the signal.
    for (const until = Date.now() + 5_000; isRunning(gcPid) && Date.now() < until;) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(isRunning(gcPid), false, 'grandchild process group was sent SIGKILL');
  } finally {
    if (gcPid && isRunning(gcPid)) try { process.kill(gcPid, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('a command that passes its deadline and exits 0 on SIGTERM never counts as passed', async () => {
  const fixture = makeBuyerRunnerFixture();
  const exitZeroOnTerm = "process.on('SIGTERM', () => process.exit(0)); setTimeout(() => {}, 10000);";
  const direct = await callRunner(fixture, {
    call: 'runInGroup',
    args: [process.execPath, ['-e', exitZeroOnTerm], '/', { deadlineMs: 300, graceMs: 150 }],
  });
  assert.equal(direct.found.timedOut, true);
  assert.notEqual(direct.found.status, 0);

  const dir = makeImportProject({ delivered: false });
  writeFileSync(path.join(dir, 'test', 'stub.test.mjs'), `${exitZeroOnTerm}\n`);
  replaceOnce(dir, RUNNER, "'Root gate, lib and CI tests': 20 * MINUTE_MS,", "'Root gate, lib and CI tests': 400,");
  replaceOnce(dir, RUNNER, 'deadlineMs = CHILD_DEADLINE_MS, graceMs = KILL_GRACE_MS', 'deadlineMs = CHILD_DEADLINE_MS, graceMs = 150');
  const res = await runTestAll(dir);
  assert.equal(res.status, 1, res.stdout);
  assert.ok(resultsOf(res.stdout).includes('Root gate, lib and CI tests: fail (timeout)'), res.stdout);
});

test('on another Node major the buyer row runs every step and is unverifiable, never a pass', async () => {
  const fixture = makeBuyerRunnerFixture();
  replaceOnce(fixture.projectRoot, RUNNER, 'nodeMajor(process.versions.node)', "nodeMajor('20.19.0')");
  await assertBuyerRow(fixture, 'unverifiable (runtime-22.23.3-not-run)', BUYER_STEPS);
});
