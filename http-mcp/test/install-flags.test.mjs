import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const flag = /--omit=optional(?:[\s'"\],;&|]|$)/;
// The wallet-build install is the one install that must keep optional packages:
// esbuild's platform binary is an optional dependency.
const walletBuildStep = /^( *)- run: [^\n]*\n\1 {2}working-directory: http-mcp\/wallet-build\n/gm;
const sdkSourceStep = /^ {6}- name: Pack the pinned SDK source\n[\s\S]*?(?=^ {6}- name: Validate the SDK input before the http-mcp install)/m;

function missingFlags(file, source) {
  // Preserve offsets for diagnostics, including continued shell commands.
  const workflow = file === '.github/workflows/http-mcp-tests.yml' ? source.replace(sdkSourceStep, (s) => s.replace(/[^\n]/g, ' ')) : source;
  const code = workflow.replace(/^\s*(?:\/\/|#)[^\n]*/gm, (s) => s.replace(/[^\n]/g, ' '))
    .replace(walletBuildStep, (s) => s.replace(/[^\n]/g, ' '))
    .replace(/\\\r?\n/g, (s) => ' '.repeat(s.length));
  const commands = /\b(installOffline)\([^,]*,\s*\[[^\]]*\]|\bnpm\s+(?:ci|install)\b[^\n;&|`'"]*|\[\s*(?:npmCli\(['"]npm['"]\)\s*,\s*)?['"](?:ci|install)['"][^\]]*\]/g;
  return [...code.matchAll(commands)].filter(([command, helper]) => !helper && !flag.test(command))
    .map((match) => `${file}:${source.slice(0, match.index).split('\n').length}: install requires --omit=optional`);
}

function requireFlags(files) {
  const problems = files.flatMap(([file, source]) => missingFlags(file, source));
  assert.deepEqual(problems, [], problems.join('\n'));
}

// The entries of a `paths:` or `paths-ignore:` list in the `on:` block only say when a workflow starts.
// Everything else in the file counts, comments and lists in another form included.
function withoutTriggerPaths(source) {
  let inTrigger = false;
  let listIndent = -1;
  return source.split('\n').filter((line) => {
    if (/^\s*(?:#|$)/.test(line)) return true;
    const indent = line.search(/\S/);
    if (indent === 0) inTrigger = /^(?:on|'on'|"on"):\s*(?:#.*)?$/.test(line);
    if (inTrigger && listIndent >= 0 && indent >= listIndent && /^\s*- /.test(line)) return false;
    listIndent = inTrigger && /^\s+paths(?:-ignore)?:\s*(?:#.*)?$/.test(line) ? indent : -1;
    return true;
  }).join('\n');
}

// A cache key only compares the files that its `hashFiles` names. The rest of the key counts, and so does `hashFiles` anywhere else.
const withoutCacheKeyFiles = (source) => source.replace(/^( +key: [\w.-]*)\$\{\{ hashFiles\([^()\n]*\) \}\}$/gm, '$1');

const usesHttpMcp = (source) => /http-mcp|wallet-build/.test(withoutCacheKeyFiles(withoutTriggerPaths(source)));

function filesUnder(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    if (entry.name === 'node_modules') return [];
    return entry.isDirectory() ? filesUnder(file) : /\.(?:[cm]?js|sh|json)$/.test(file) && !file.endsWith('package-lock.json') ? [file] : [];
  });
}

test('http-mcp installs always pass --omit=optional', () => {
  const workflows = readdirSync(join(root, '.github/workflows'))
    .filter((name) => /\.ya?ml$/.test(name)).map((name) => `.github/workflows/${name}`)
    .filter((file) => usesHttpMcp(readFileSync(join(root, file), 'utf8')));
  assert.ok(workflows.includes('.github/workflows/http-mcp-tests.yml'), 'the http-mcp workflow is checked');
  const files = [...filesUnder('http-mcp/scripts'), ...filesUnder('http-mcp/test/helpers'),
    ...filesUnder('http-mcp/wallet-build'), 'http-mcp/package.json',
    'http-mcp/Dockerfile', 'http-mcp/test/overnight-package.test.mjs', ...workflows];
  requireFlags(files.map((file) => [file, readFileSync(join(root, file), 'utf8')]));
  // These callers use a shared helper that appends the flag to every command.
  const helper = readFileSync(join(root, 'http-mcp/scripts/candidate-archives.mjs'), 'utf8');
  assert.match(helper, /export const installOffline\b[^;]*\.\.\.npmArgs[^;]*['"]--omit=optional['"]/);
  assert.equal(existsSync(join(root, 'http-mcp/.npmrc')), false);
});

test('wallet-build installs keep optional packages so esbuild finds its platform binary', () => {
  const lock = JSON.parse(readFileSync(join(root, 'http-mcp/wallet-build/package-lock.json'), 'utf8'));
  assert.equal(lock.packages['node_modules/@esbuild/linux-x64'].optional, true);
  const workflow = readFileSync(join(root, '.github/workflows/http-mcp-tests.yml'), 'utf8');
  const installs = [...workflow.matchAll(/^ *- run: (npm (?:ci|install)[^\n]*)\n *working-directory: http-mcp\/wallet-build\n/gm)];
  assert.equal(installs.length, 1);
  assert.doesNotMatch(installs[0][1], /--omit=optional/);
  const instructions = readFileSync(join(root, 'http-mcp/docs/EMBEDDED-WALLET-SDK.md'), 'utf8');
  const buildInstall = instructions.match(/^cd wallet-build\n(npm (?:ci|install)[^\n]*)\n/m);
  assert.ok(buildInstall, 'the build instructions show the wallet-build install');
  assert.doesNotMatch(buildInstall[1], /--omit=optional/);
});

test('install flag fixture exempts only a workflow step that runs in wallet-build', () => {
  const step = (directory) => `    steps:\n      - run: npm ci --ignore-scripts\n        working-directory: ${directory}\n`;
  assert.deepEqual(missingFlags('workflow.yml', step('http-mcp/wallet-build')), []);
  assert.deepEqual(missingFlags('workflow.yml', step('http-mcp')), [
    'workflow.yml:2: install requires --omit=optional',
  ]);
});

test('install flag fixture skips a workflow that names http-mcp only in its trigger paths', () => {
  const workflow = ({ trigger = '', steps = '' } = {}) => `on:
  pull_request:
    paths:
      - 'stdio-mcp/**'
      # Files the buyer reads.
      - 'http-mcp/src/mcp/bounded-json.mjs'
  push:
    paths-ignore:
    - 'http-mcp/wallet-build/**'
${trigger}jobs:
  buyer:
    steps:
      - run: npm ci --ignore-scripts
        working-directory: stdio-mcp
${steps}`;
  assert.equal(usesHttpMcp(workflow()), false);
  const step = workflow({ steps: '      - run: npm ci --ignore-scripts\n        working-directory: http-mcp\n' });
  assert.equal(usesHttpMcp(step), true);
  assert.deepEqual(missingFlags('workflow.yml', step), [
    'workflow.yml:13: install requires --omit=optional',
    'workflow.yml:15: install requires --omit=optional',
  ]);
  for (const [name, source] of [
    ['a command', workflow({ steps: '      - run: npm ci --prefix http-mcp\n' })],
    ['a script', workflow({ steps: '      - run: node http-mcp/scripts/candidate-archives.mjs\n' })],
    ['an environment value', workflow({ steps: '      - run: npm ci\n        env:\n          TARGET: http-mcp\n' })],
    ['a paths list outside the trigger', workflow({ steps: '      - uses: example/action\n        with:\n          paths:\n            - http-mcp\n' })],
    ['another trigger list', workflow({ trigger: '    branches:\n      - http-mcp\n' })],
  ]) assert.equal(usesHttpMcp(source), true, name);
});

test('install flag fixture skips a workflow that names http-mcp only among the files of a cache key', () => {
  const FILES = "${{ hashFiles('scripts/archives.mjs', 'http-mcp/package-lock.json') }}";
  const workflow = (line, more = '') => `on: push
jobs:
  lint:
    steps:
      - uses: actions/cache@example
        with:
          ${line}
      - run: npm ci --ignore-scripts
        working-directory: stdio-mcp
${more}`;
  const key = `key: archives-${FILES}`;
  assert.equal(usesHttpMcp(workflow(key)), false);
  const step = workflow(key, '      - run: npm ci --ignore-scripts\n        working-directory: http-mcp\n');
  assert.equal(usesHttpMcp(step), true);
  assert.deepEqual(missingFlags('workflow.yml', step), [
    'workflow.yml:8: install requires --omit=optional',
    'workflow.yml:10: install requires --omit=optional',
  ]);
  for (const [name, line] of [
    ['the text of the key', `key: http-mcp-${FILES}`],
    ['text after the file list', `key: archives-${FILES}-http-mcp`],
    ['a cached folder', 'path: http-mcp/node_modules'],
    ['a file list in another value', `lock: ${FILES}`],
  ]) assert.equal(usesHttpMcp(workflow(line)), true, name);
});

test('install flag fixture exempts SDK source setup but still checks the plugin install', () => {
  const workflow = `      - name: Pack the pinned SDK source
        run: |
          npm install --global npm@10.9.9
          (cd "$sdk_source" && npm ci --no-audit --no-fund)
      - name: Validate the SDK input before the http-mcp install
        run: node ../scripts/ci/sdk-input.mjs --prepare http-mcp
      - run: npm ci --ignore-scripts
`;
  assert.deepEqual(missingFlags('.github/workflows/http-mcp-tests.yml', workflow), [
    '.github/workflows/http-mcp-tests.yml:7: install requires --omit=optional',
  ]);
});

test('install flag fixture reports the file and line of each missing flag', () => {
  const file = relative(root, join(root, 'fixtures/install.sh'));
  const source = '# setup\nnpm ci --ignore-scripts\nnpm install --omit=optional && npm ci\n';
  assert.throws(() => requireFlags([[file, source]]), /fixtures\/install\.sh:2:[\s\S]*fixtures\/install\.sh:3:/);
  assert.deepEqual(missingFlags(file, source), [
    'fixtures/install.sh:2: install requires --omit=optional',
    'fixtures/install.sh:3: install requires --omit=optional',
  ]);
  assert.deepEqual(missingFlags('fixture.mjs', "runNpm([\n  'install', tarball\n]);"), [
    'fixture.mjs:1: install requires --omit=optional',
  ]);
  assert.deepEqual(missingFlags('fixture.sh', 'npm ci \\\n  --omit=optional\n'), []);
});
