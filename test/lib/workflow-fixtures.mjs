import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { candidateArchiveName } from '../../scripts/ci/sdk-input.mjs';
import { REPO_ROOT, git, makeTempDir, sha256 } from './gate-fixtures.mjs';

export const WORKFLOW_DIRECTORY = path.join(REPO_ROOT, '.github', 'workflows');
const INVENTORY_FILE = path.join(REPO_ROOT, 'scripts', 'ci', 'dependency-roots.json');
const BASH = '/bin/bash';

export const readWorkflow = (file) => readFileSync(path.join(WORKFLOW_DIRECTORY, file), 'utf8');
export const workflows = () => readdirSync(WORKFLOW_DIRECTORY).filter((file) => /\.ya?ml$/.test(file)).sort().map((file) => ({ file, text: readWorkflow(file) }));

/** The text of each step of a workflow, split at the six-space `- ` that opens a step in this repo's workflow files. */
export const stepsOf = (text) => text.split(/^ {6}- /m).slice(1);

/** The one-line `run:` command of a step, or null when the step has none or runs a block. */
export const commandOf = (step) => /^(?: {8})?run: (.+)$/m.exec(step)?.[1] ?? null;

/** The job's default `working-directory` (declared before its steps), or `.`. */
const defaultDirectoryOf = (text) => /^ {8}working-directory: (\S+)$/m.exec(text.split(/^ {4}steps:$/m)[0])?.[1] ?? '.';

/** The step's own `working-directory`, else the job's default. */
export const directoryOf = (text, step) => /^ {8}working-directory: (\S+)$/m.exec(step)?.[1] ?? defaultDirectoryOf(text);

/** The inventoried dependency roots, as repo-relative paths. */
export const inventoryRoots = () => JSON.parse(readFileSync(INVENTORY_FILE, 'utf8')).roots.map(({ path: root }) => root);

/** A temporary checkout holding this repository's scripts and the manifest-and-lock pair of every inventoried root; `plant(checkout)` may then edit it. */
export function makeJobCheckout(plant = () => {}) {
  const dir = makeTempDir('job-checkout');
  cpSync(path.join(REPO_ROOT, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  mkdirSync(path.join(dir, 'http-mcp', 'scripts'), { recursive: true });
  cpSync(path.join(REPO_ROOT, 'http-mcp', 'scripts', 'candidate-archives.mjs'), path.join(dir, 'http-mcp', 'scripts', 'candidate-archives.mjs'));
  for (const root of inventoryRoots()) {
    for (const file of ['package.json', 'package-lock.json']) {
      if (!existsSync(path.join(REPO_ROOT, root, file))) continue;
      mkdirSync(path.join(dir, root), { recursive: true });
      cpSync(path.join(REPO_ROOT, root, file), path.join(dir, root, file));
    }
  }
  const editJson = (root, file, edit) => {
    const target = path.join(dir, root, file);
    const value = JSON.parse(readFileSync(target, 'utf8'));
    edit(value);
    writeFileSync(target, JSON.stringify(value));
  };
  plant({ dir, editJson });
  return dir;
}

/** A PATH folder with this `node` and an `npm` that records each call. Only cache adds may succeed when requested. */
function instrumentedPath(allowCacheAdd, dir = makeTempDir('job-path')) {
  const log = path.join(dir, 'npm-calls.log');
  symlinkSync(process.execPath, path.join(dir, 'node'));
  writeFileSync(path.join(dir, 'npm'), `#!/bin/sh\necho "$@" >> '${log}'\n${allowCacheAdd ? 'if [ "$1 $2" = "cache add" ]; then exit 0; fi\n' : ''}exit 1\n`);
  chmodSync(path.join(dir, 'npm'), 0o755);
  return { dir, npmCalls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
}

/** The text of each job of a workflow, by its id. */
export const jobsOf = (text) => Object.fromEntries(text.split(/^jobs:\n/m)[1].split(/^(?= {2}[\w-]+:$)/m).filter((part) => /^ {2}[\w-]+:$/m.test(part))
  .map((part) => [/^ {2}([\w-]+):$/m.exec(part)[1], part]));

const STEP_KEYS = new Set(['name', 'id', 'if', 'uses', 'run', 'working-directory']);
const STEP_TABLES = new Set(['env', 'with']);
const plain = (value) => /^"(.*)"$/.exec(value)?.[1] ?? value;

/** One step as { name, id, if, uses, run, 'working-directory', env, with }. Throws on a key or line this repo's workflows do not use, so nothing in a step goes unread. */
export function parseStep(step) {
  const parsed = { env: {}, with: {} };
  let block = null;
  for (const line of `        ${step}`.split('\n')) {
    if (block === 'run' && (/^ {10}/.test(line) || line === '')) {
      parsed.run += `${line.slice(10)}\n`;
      continue;
    }
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const [, key, value] = /^ {8}([\w-]+):(?: (.+))?$/.exec(line) ?? [];
    const [, name, entry] = /^ {10}([\w-]+): (.+)$/.exec(line) ?? [];
    if (STEP_TABLES.has(key) && value === undefined) block = key;
    else if (key === 'run' && value === '|') {
      block = 'run';
      parsed.run = '';
    } else if (STEP_KEYS.has(key) && value !== undefined) {
      block = null;
      parsed[key] = key === 'uses' ? value.replace(/\s+#.*$/, '') : plain(value);
    } else if (STEP_TABLES.has(block) && name !== undefined) parsed[block][name] = plain(entry);
    else throw new Error(`the step runner does not read this line: ${line}`);
  }
  return parsed;
}

const TARGET_COMMIT = 'github.event.pull_request.head.sha || github.sha';

/**
 * The value of one workflow expression. Supported: `always()`, `!cancelled()`, `runner.temp`, `vars.<name>`, `env.<name>`,
 * `steps.<id>.outcome`, `steps.<id>.outputs.<name>`, a comparison of one of them with a quoted text, several of these joined by
 * `&&`, `github.sha`, the triggering commit, and the archive cache's key, which is not computed. Throws on every other expression and on a step id the job does not have.
 */
function evaluate(expression, context) {
  const parts = expression.split(' && ');
  if (parts.length > 1) return parts.every((part) => evaluate(part, context) === true);
  const [, left, right] = /^(\S+) == '([^']*)'$/.exec(expression) ?? [];
  if (left !== undefined) return evaluate(left, context) === right;
  if (expression === 'always()' || expression === '!cancelled()') return true;
  if (expression === TARGET_COMMIT || expression === 'github.sha') return context.commit;
  if (expression === 'github.event_name' || expression === 'github.base_ref' || expression === 'github.ref') return context.github[expression.slice('github.'.length)] ?? '';
  if (/^hashFiles\('[^']+'(?:, '[^']+')*\)$/.test(expression)) return 'fixture-key';
  if (expression === 'runner.temp') return context.env.RUNNER_TEMP;
  const [, table, name] = /^(vars|env)\.(\w+)$/.exec(expression) ?? [];
  if (table) return context[table][name] ?? '';
  const [, id, output] = /^steps\.(\w+)\.(?:outcome|outputs\.(\w+))$/.exec(expression) ?? [];
  if (!context.ids.has(id)) throw new Error(`the step runner does not support this expression: ${expression}`);
  return (output ? context.steps[id]?.outputs[output] : context.steps[id]?.outcome) ?? '';
}

const EXPRESSION = /\$\{\{ (.+?) \}\}/g;
const substitute = (value, context) => value.replaceAll(EXPRESSION, (_, expression) => String(evaluate(expression, context)));
const settings = (file) => Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));

/** True when a step runs after `failed`: a condition without a status function also needs every earlier step to have succeeded, as in Actions. */
function isDue(condition, failed, context) {
  if (condition === undefined) return !failed;
  const expression = /^\$\{\{ (.+) \}\}$/.exec(condition)?.[1] ?? condition;
  return evaluate(expression, context) === true && (!failed || /\b(?:always|cancelled)\(\)/.test(expression));
}

/** Stands in for the actions the workflows use: a checkout that is already there, one folder on PATH per Node release, a cache that restores the run's `cache` folder, and uploads kept in memory. */
const ACTIONS = {
  'actions/checkout': () => {},
  'actions/setup-node': ({ 'node-version': version }, { env, tools }) => {
    const folder = path.join(tools, `node-${version}`);
    mkdirSync(folder, { recursive: true });
    if (!existsSync(path.join(folder, 'node'))) symlinkSync(process.execPath, path.join(folder, 'node'));
    env.PATH = `${folder}:${env.PATH}`;
  },
  'actions/cache': ({ path: folder }, { cache }) => {
    if (cache) cpSync(cache, folder, { recursive: true });
  },
  'actions/upload-artifact': ({ name, path: file, 'if-no-files-found': missing }, { uploads }) => {
    if (existsSync(file)) uploads[name] = readFileSync(file, 'utf8');
    else if (missing === 'error') throw new Error(`no file for the artifact ${name}`);
  },
};

/** This process's environment without what a workflow job does not have: the outer test runner's channel, npm's own settings and other import-check inputs. */
const jobEnvironment = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'NODE_TEST_CONTEXT' && !/^(?:npm_|DACS_)/i.test(name)));

/** Runs a step's command as Actions does and resolves its { status, stdout, stderr }. */
const runCommand = (command, options) => new Promise((resolve, reject) => {
  execFile(BASH, ['-e', '-c', command], { ...options, encoding: 'utf8', maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
    if (error && !Number.isInteger(error.code)) reject(error);
    else resolve({ status: error ? error.code : 0, stdout, stderr });
  });
});

/**
 * Runs the job `id` of `workflowText` in `checkout` as Actions does: conditions, step outcomes and outputs, variables that a step
 * exports, and `bash -e` for every command. `vars` are the repository's variables, `commit` the triggering commit, `npm` a folder
 * whose `npm` replaces the default one, which records its calls and fails, and `cache` a folder that the cache step restores. `before(step)` runs before each due step and may return
 * environment variables for it. Resolves { conclusion, steps, step(id or name), npmCalls, uploads, env }; a step that is not due is `skipped`.
 */
export async function runJob(workflowText, id, checkout, { vars = {}, commit = 'c'.repeat(40), github = {}, npm, cache, env = {}, before = () => ({}) } = {}) {
  const job = jobsOf(workflowText)[id];
  const [head] = job.split(/^ {4}steps:$/m);
  const parsed = stepsOf(job).map(parseStep);
  const folder = makeTempDir('job');
  const [toolFolder, runnerTemp] = ['tools', 'runner-temp'].map((name) => path.join(folder, name));
  for (const created of [toolFolder, runnerTemp]) mkdirSync(created);
  const tools = instrumentedPath(false, toolFolder);
  const context = {
    vars, commit, github, cache, steps: {}, uploads: {}, tools: tools.dir, ids: new Set(parsed.map((step) => step.id).filter(Boolean)),
    env: { ...jobEnvironment(), PATH: `${npm ? `${npm}:` : ''}${tools.dir}:${process.env.PATH}`, RUNNER_TEMP: runnerTemp, GITHUB_WORKSPACE: checkout, ...env },
  };
  for (const [, name, value] of (/^ {4}env:\n((?: {6}.+\n)+)/m.exec(head)?.[1] ?? '').matchAll(/^ {6}(\w+): (.+)$/gm)) context.env[name] = substitute(plain(value), context);
  let failed = false;
  const steps = [];
  for (const [index, step] of parsed.entries()) {
    const result = { ...step, outcome: 'skipped', outputs: {}, status: null, stdout: '', stderr: '' };
    steps.push(result);
    if (step.id) context.steps[step.id] = result;
    if (!isDue(step.if, failed, context)) continue;
    const extra = before(step, context) ?? {};
    const files = { GITHUB_ENV: path.join(tools.dir, `env-${index}`), GITHUB_OUTPUT: path.join(tools.dir, `output-${index}`) };
    for (const file of Object.values(files)) writeFileSync(file, '');
    const table = (entries) => Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, substitute(value, context)]));
    if (step.uses) {
      const action = ACTIONS[step.uses.split('@')[0]];
      if (!action) throw new Error(`the step runner does not support ${step.uses}`);
      try {
        action(table(step.with), context);
        result.status = 0;
      } catch (error) {
        Object.assign(result, { status: 1, stderr: error.message });
      }
    } else {
      const run = await runCommand(substitute(step.run, context), {
        cwd: path.join(checkout, step['working-directory'] ?? '.'), env: { ...context.env, ...table(step.env), ...files, ...extra },
      });
      Object.assign(result, run);
    }
    Object.assign(context.env, settings(files.GITHUB_ENV));
    Object.assign(result, { outputs: settings(files.GITHUB_OUTPUT), outcome: result.status === 0 ? 'success' : 'failure' });
    failed ||= result.outcome === 'failure';
  }
  const step = (key) => {
    const found = steps.filter((candidate) => candidate.id === key || candidate.name === key);
    if (found.length !== 1) throw new Error(`${found.length} steps are called ${key}`);
    return found[0];
  };
  return { conclusion: failed ? 'failure' : 'success', steps, step, npmCalls: tools.npmCalls(), uploads: context.uploads, env: context.env };
}

/** Runs the one-line commands of `steps` in order in `checkout`, each in its step's directory, stopping at the first failure as Actions does. `env` adds variables the job has, such as RUNNER_TEMP. Returns each run's { command, status, stdout, stderr } and the recorded npm calls. */
export function runSteps(checkout, workflowText, steps, env = {}, { allowCacheAdd = false } = {}) {
  const tools = instrumentedPath(allowCacheAdd);
  const runs = [];
  for (const step of steps) {
    const command = commandOf(step);
    if (command === null) continue;
    const result = spawnSync(BASH, ['-c', command], { cwd: path.join(checkout, directoryOf(workflowText, step)), encoding: 'utf8', env: { ...env, PATH: tools.dir } });
    runs.push({ command, status: result.status, stdout: result.stdout, stderr: result.stderr });
    if (result.status !== 0) break;
  }
  return { runs, npmCalls: tools.npmCalls() };
}

export const CORE = '@kynesyslabs/dacs';
export const CLIENT = '@kynesyslabs/dacs-client';
export const NODE = '@kynesyslabs/dacs-node';
export const DEMOSDK = '@kynesyslabs/demosdk';
/** The folders of the two locks a buyer install reads. */
export const BUYER_ROOTS = ['stdio-mcp', 'stdio-mcp/buyer'];
export const VERIFIER = 'scripts/ci/verify-buyer-archives.mjs';
/** Invented owner lines used as the source for fixture hashes. */
export const FIXTURE_OWNER_LINES = [
  '2026-01-01T00:00Z | Question: fixture first question? | Answer: fixture first answer',
  '2026-01-02T00:00Z | Question: fixture second question? | Answer: fixture second answer',
];
/** The SHA-256 of each invented fixture owner line, as an approval record holds them. */
export const FIXTURE_OWNER_LINE_HASHES = FIXTURE_OWNER_LINES.map((line) => sha256(line));
const LOCATOR_COMMIT = '1'.repeat(40);

export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
export const integrityOf = (label) => `sha512-${createHash('sha512').update(label).digest('base64')}`;
const bytesOf = (integrity) => Buffer.from(integrity.slice('sha512-'.length), 'base64');
/** The first 16 characters of the digest in `integrity`, as a refusal prints them. */
export const digestStart = (integrity) => integrity.slice('sha512-'.length, 'sha512-'.length + 16);
/** `integrity` with the first byte of its digest changed. */
export function otherIntegrity(integrity) {
  const bytes = bytesOf(integrity);
  bytes[0] ^= 1;
  return `sha512-${bytes.toString('base64')}`;
}

/** Replaces `from`, which must be there exactly once, in the file `relative` of `checkout`. */
export function replaceOnce(checkout, relative, from, to) {
  const file = path.join(checkout, relative);
  const parts = readFileSync(file, 'utf8').split(from);
  if (parts.length !== 2) throw new Error(`${relative} holds ${parts.length - 1} times: ${from}`);
  writeFileSync(file, parts.join(to));
}

/** Sets the pinned `OWNER_APPROVALS` package list on the second owner line in a disposable checkout's verifier. */
export function setApprovedPackages(checkout, packages) {
  const file = path.join(checkout, VERIFIER);
  const text = readFileSync(file, 'utf8');
  const entries = packages.map(({ name, version, integrity }) => ({ name, version, integrity }));
  const updated = text.replace(
    /const OWNER_APPROVALS = \[[\s\S]*?\n\];/,
    `const OWNER_APPROVALS = [\n  { hash: '${FIXTURE_OWNER_LINE_HASHES[0]}', packages: [] },\n  { hash: '${FIXTURE_OWNER_LINE_HASHES[1]}', packages: ${JSON.stringify(entries)} },\n];`,
  );
  if (updated === text && !text.includes(`hash: '${FIXTURE_OWNER_LINE_HASHES[0]}'`)) throw new Error('OWNER_APPROVALS block not found in verifier');
  writeFileSync(file, updated);
}

/**
 * A job checkout, edited by `plant`, that is its own Git repository. Its copy of the verifier expects the hashes of the fixture's
 * owner lines with empty covered-package lists by default (pass `approvedPackages` to cover specific packages).
 */
export function makeBuyerCheckout(plant, { approvedPackages = [] } = {}) {
  const checkout = makeJobCheckout(plant);
  cpSync(path.join(REPO_ROOT, 'public-gate.config.json'), path.join(checkout, 'public-gate.config.json'));
  git(checkout, ['init', '-q']);
  const expected = readFileSync(path.join(checkout, VERIFIER), 'utf8').match(/'[0-9a-f]{64}'/g);
  if (expected?.length !== 3) throw new Error('the verifier holds exactly three expected hashes');
  setApprovedPackages(checkout, approvedPackages);
  return checkout;
}

/** The SDK packages except demosdk that the two buyer locks of `checkout` name, as { name, version, integrity } in name order. */
export function lockedPackages(checkout) {
  const found = new Map();
  for (const root of BUYER_ROOTS) {
    for (const [key, { version, integrity }] of Object.entries(readJson(path.join(checkout, root, 'package-lock.json')).packages)) {
      const name = key.split('node_modules/').at(-1);
      if (name.startsWith('@kynesyslabs/') && name !== DEMOSDK && !found.has(name)) found.set(name, { name, version, integrity });
    }
  }
  for (const name of [CORE, CLIENT, NODE]) if (!found.has(name)) throw new Error(`the buyer locks do not name ${name}`);
  return [...found.values()].sort((first, second) => (first.name < second.name ? -1 : 1));
}

/** The approval record line of one package. */
export const approvalLine = ({ name, version, integrity }) => ({
  name, version, integrity, sha512: bytesOf(integrity).toString('hex'),
  provenance: { kind: 'workflow-artifact', repository: 'DACS-Agent-commerce/dacs-sdk', commit: LOCATOR_COMMIT, runId: '1', artifactId: '2' },
  locator: `https://github.com/DACS-Agent-commerce/dacs-sdk/releases/download/${LOCATOR_COMMIT}/${candidateArchiveName({ name, version })}`,
});

/** An approval record that agrees with every lock of `checkout`. */
export const approvalRecord = (checkout) => ({ schemaVersion: 2, revision: 'fixture-1', ownerLines: [...FIXTURE_OWNER_LINE_HASHES], packages: lockedPackages(checkout).map(approvalLine) });

/** A lock entry of the package's exact registry archive. */
export const registryEntry = ({ name, version, integrity }) => ({ version, resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`, integrity });

/** Records one SDK package in a manifest and its lock the way npm does: the dependency, the lock's root, the entry and its address name one version. */
export function lockSdkPackage(editJson, root, record) {
  editJson(root, 'package.json', (manifest) => { manifest.dependencies = { ...manifest.dependencies, [record.name]: record.version }; });
  editJson(root, 'package-lock.json', (lock) => {
    lock.packages[''].dependencies = { ...lock.packages[''].dependencies, [record.name]: record.version };
    lock.packages[`node_modules/${record.name}`] = { ...lock.packages[`node_modules/${record.name}`], ...registryEntry(record) };
  });
}

const NO_NETWORK = `import { appendFileSync } from 'node:fs';
import net from 'node:net';
const refuse = (what) => {
  appendFileSync(process.env.FIXTURE_REQUEST_LOG, what + '\\n');
  throw new Error('this fixture has no network');
};
globalThis.fetch = async (input) => {
  const { origin, pathname } = new URL(input.url ?? input);
  refuse(origin + pathname);
};
net.Socket.prototype.connect = () => refuse('socket');
`;

let [networkFolder, networkRuns] = [null, 0];
/** The environment that makes every network request of a Node child fail, and `requests()`, which lists what it asked for, without queries. */
export function withoutNetwork() {
  networkFolder ??= makeTempDir('no-network');
  const id = (networkRuns += 1);
  const [preload, log] = [path.join(networkFolder, `no-network-${id}.mjs`), path.join(networkFolder, `requests-${id}.log`)];
  writeFileSync(preload, NO_NETWORK.replace('process.env.FIXTURE_REQUEST_LOG', JSON.stringify(log)));
  return {
    env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(preload).href}`.trim() },
    requests: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
  };
}
