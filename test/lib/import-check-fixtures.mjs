import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { REPO_ROOT, createRepo, makeTempDir } from './gate-fixtures.mjs';

const WRAPPER = path.join(REPO_ROOT, 'scripts', 'ci', 'import-check.mjs');
const INPUT_PREFIX = 'DACS_IMPORT_CHECK_';
const SAVED_REPORTS = { pass: ['pass', 0], fail: ['forbidden-chain', 1], unverifiable: ['unverifiable-import', 2] };
export const CHECKER = 'stdio-mcp/scripts/check-thin-plugin.mjs';
export const STDIO_CONFIG = 'stdio-mcp/scripts/thin-plugin.config.json';
export const HTTP_CONFIG = 'http-mcp/scripts/thin-plugin.config.json';

// The stub runs from <scenario>/run/<plugin>/preparation/source/stdio-mcp/scripts and takes its orders from <scenario>/control.
const STUB_CHECKER = `import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, renameSync, watch, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const own = fileURLToPath(import.meta.url);
const control = path.resolve(own, '../../../../../../..', 'control');
const argument = (name) => process.argv[process.argv.indexOf(name) + 1];
const folder = path.basename(argument('--root'));
const orders = JSON.parse(readFileSync(path.join(control, folder + '.json'), 'utf8'));
appendFileSync(path.join(control, 'starts'), JSON.stringify({
  folder, args: process.argv.slice(2), config: readFileSync(argument('--config'), 'utf8'), environment: Object.keys(process.env),
  sha256: createHash('sha256').update(readFileSync(own)).digest('hex'),
}) + '\\n');
process.stdout.write(orders.stdout, () => {
  if (orders.signal) return process.kill(process.pid, orders.signal);
  process.exitCode = orders.exit;
  if (!orders.waits) return;
  const watcher = watch(control, release);
  function release() { if (existsSync(path.join(control, 'release'))) watcher.close(); }
  release();
  writeFileSync(path.join(control, 'pid'), String(process.pid));
  renameSync(path.join(control, 'pid'), path.join(control, 'waiting'));
});
`;

// Installs and builds offline. A file in the control folder makes one root's install fail or wait.
const STUB_NPM = `#!/bin/sh
root=$(basename "$PWD")
[ -e "$FIXTURE_CONTROL/npm-fails-$root" ] && exit 3
if [ -e "$FIXTURE_CONTROL/npm-waits" ]; then
  echo $$ > "$FIXTURE_CONTROL/pid" && mv "$FIXTURE_CONTROL/pid" "$FIXTURE_CONTROL/waiting"
  exec sleep 600
fi
case "$1" in
  ci) mkdir -p node_modules/typescript && echo parser > node_modules/typescript/index.js ;;
  run) mkdir dist && echo built > dist/server.js ;;
esac
`;

/** The files of a target commit both plugins can be prepared from: a manifest and lock per root, both checker configs and the stub checker. */
export function pluginFiles() {
  const roots = ['.', 'http-mcp', 'http-mcp/wallet-build', 'stdio-mcp'];
  const manifests = roots.flatMap((root) => [
    [path.posix.join(root, 'package.json'), '{"name":"fixture","version":"1.0.0"}'],
    [path.posix.join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{"":{"name":"fixture"}}}'],
  ]);
  const config = (name, primitive) => JSON.stringify({ entries: [{ name }], dependencyRoots: [{ path: '.' }], primitives: [{ id: primitive }] });
  return { ...Object.fromEntries(manifests), [HTTP_CONFIG]: config('http-entry', 'http-own'), [STDIO_CONFIG]: config('stdio-entry', 'shared'), [CHECKER]: STUB_CHECKER, 'README.md': 'committed\n' };
}

export const commitFiles = (files) => createRepo(Object.entries(files).map(([file, content]) => ({ path: file, content })));

function writeTree(directory, files) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    writeFileSync(path.join(directory, file), content);
  }
}

/** A stub checker's orders to print a saved report, changed by `change`, and exit with that report's status. */
export function answer(status, change = (report) => report) {
  const [name, exit] = SAVED_REPORTS[status];
  const saved = JSON.parse(readFileSync(path.join(REPO_ROOT, 'stdio-mcp/test/fixtures/thin-plugin-reports', `${name}.json`), 'utf8'));
  return { stdout: JSON.stringify(change(saved)), exit };
}

/** Resolves once `file` exists. */
const appears = (file) => new Promise((resolve) => {
  const watcher = watch(path.dirname(file), look).unref();
  function look() {
    if (!existsSync(file)) return;
    watcher.close();
    resolve();
  }
  look();
});

let npmFolder;

function stubNpmFolder() {
  if (npmFolder === undefined) {
    npmFolder = makeTempDir('stub-npm');
    writeFileSync(path.join(npmFolder, 'npm'), STUB_NPM);
    chmodSync(path.join(npmFolder, 'npm'), 0o755);
  }
  return npmFolder;
}

/** Returns the caller's environment without any `DACS_IMPORT_CHECK_` variable, with `overrides` applied; never throws. */
export function importCheckEnvironment(overrides = {}) {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith(INPUT_PREFIX));
  return { ...Object.fromEntries(inherited), ...overrides };
}

function scenarioAt(directory, repo, mode) {
  const at = (...parts) => path.join(directory, ...parts);
  const env = importCheckEnvironment({
    PATH: `${stubNpmFolder()}:${process.env.PATH}`, FIXTURE_CONTROL: at('control'),
    DACS_IMPORT_CHECK_RUN_ROOT: at('run'), DACS_IMPORT_CHECK_MODE: mode, DACS_IMPORT_CHECK_TARGET_COMMIT: repo.commit, DACS_IMPORT_CHECK_PRIVATE_LIST: at('private-list.txt'),
    ...(mode === 'candidate' && { DACS_IMPORT_CHECK_EXTERNAL_PREPARATION: at('candidate'), DACS_IMPORT_CHECK_METADATA_CHANGES: at('metadata.json'), DACS_IMPORT_CHECK_CANDIDATE_DIR: at('archives') }),
  });
  const command = (args) => [WRAPPER, ...args, '--repo', repo.dir];
  return {
    repo, env, runRoot: at('run'), at,
    /** Runs one command to its end in its own process; `extra` changes its environment. */
    run: (args, extra) => spawnSync(process.execPath, command(args), { env: { ...env, ...extra }, encoding: 'utf8' }),
    /** Starts one command and resolves once a stub in it waits, to { child, ended }; `ended` resolves { status, signal, stdout, stderr }. */
    async startUntilWaiting(args, extra) {
      const child = spawn(process.execPath, command(args), { env: { ...env, ...extra } });
      const output = { stdout: '', stderr: '' };
      for (const name of Object.keys(output)) child[name].setEncoding('utf8').on('data', (text) => { output[name] += text; });
      const ended = new Promise((resolve) => child.on('close', (status, signal) => resolve({ status, signal, ...output })));
      await Promise.race([appears(at('control', 'waiting')), ended.then(({ stderr }) => { throw new Error(`the command ended before a stub waited: ${stderr}`); })]);
      return { child, ended };
    },
    /** The environment that loads `source` into the command's process before the command. */
    preload(source) {
      writeFileSync(at('preload.mjs'), source);
      return { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(at('preload.mjs')).href}` };
    },
    order: (folder, orders) => writeFileSync(at('control', `${folder}.json`), JSON.stringify(orders)),
    starts: () => (existsSync(at('control', 'starts')) ? readFileSync(at('control', 'starts'), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line)) : []),
    text: (...parts) => readFileSync(at('run', ...parts), 'utf8'),
    json: (...parts) => JSON.parse(readFileSync(at('run', ...parts), 'utf8')),
    /** The same run at the same point in a new place, so one preparation serves many cases. */
    copy() {
      const next = makeTempDir('import-check');
      cpSync(directory, next, { recursive: true });
      return scenarioAt(next, repo, mode);
    },
  };
}

/**
 * A run root, private list and stub orders for `repo`. In candidate mode the candidate tree holds `candidateFiles` and the
 * metadata file lists `metadataChanges`. Both stub checkers pass until a test orders otherwise.
 */
export function createScenario({ repo, mode = 'published', list = ['unused-label'], candidateFiles, metadataChanges = [] }) {
  const directory = makeTempDir('import-check');
  mkdirSync(path.join(directory, 'run'), { mode: 0o700 });
  mkdirSync(path.join(directory, 'control'));
  writeFileSync(path.join(directory, 'private-list.txt'), `${list.join('\n')}\n`);
  if (mode === 'candidate') {
    writeTree(path.join(directory, 'candidate'), candidateFiles);
    writeFileSync(path.join(directory, 'metadata.json'), JSON.stringify(metadataChanges));
    mkdirSync(path.join(directory, 'archives'));
  }
  const scenario = scenarioAt(directory, repo, mode);
  for (const folder of ['http-mcp', 'stdio-mcp']) scenario.order(folder, answer('pass'));
  return scenario;
}
