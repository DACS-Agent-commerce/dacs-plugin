import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const staging = 'buyer/scripts/stage-config.mjs';
const launcher = 'scripts/launch.mjs';
const buyerPackage = json(join(root, 'buyer/package.json'));

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "plugin 'copy-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function copy(dir, name) {
  mkdirSync(dirname(join(dir, name)), {recursive: true});
  copyFileSync(join(root, name), join(dir, name));
}

function run(cwd, command, args, expected = 0, modes = {}) {
  const result = spawnSync(command, args, {cwd, timeout: 90_000, encoding: 'utf8', input: '',
    env: {PATH: process.env.PATH, HOME: cwd === root ? tmpdir() : cwd, DEMOS_STATE_DIR: cwd, ...modes}});
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr);
  if (expected) assert.equal(result.stdout, '');
  return expected ? result.stderr : result.stdout;
}

test('Importing the staging script before a build has no side effects', async t => {
  const dir = folder(t);
  copy(dir, staging);
  mkdirSync(join(dir, 'buyer/src'));
  copy(dir, 'buyer/src/purchase-settings.mjs');
  const {stagedFiles} = await import(pathToFileURL(join(dir, staging)).href);
  assert.equal(process.exitCode, undefined);
  assert.equal(existsSync(join(dir, 'buyer/dist')), false);
  assert.equal(typeof stagedFiles, 'function');
});

test('The launcher checks the local buyer installation in every mode', t => {
  const dir = folder(t);
  for (const name of [launcher, staging, 'package.json', 'tsconfig.json', 'package-lock.json', 'buyer/package.json', 'buyer/package-lock.json']) copy(dir, name);
  cpSync(join(root, 'dist'), join(dir, 'dist'), {recursive: true});
  for (const name of ['alignment', 'node_modules', 'buyer/src', 'buyer/dist']) symlinkSync(join(root, name), join(dir, name), 'dir');
  const dependency = '@kynesyslabs/dacs';
  assert.ok(existsSync(join(dir, 'node_modules', dependency)));
  for (const flag of ['--version', '--help']) assert.ok(run(dir, process.execPath, ['dist/index.js', flag]).trim());
  const pin = json(join(dir, 'buyer/package-lock.json')).packages['node_modules/' + dependency];
  for (const installed of [undefined, {name: dependency, version: '0.0.0'}, {name: 'other-package', version: pin.version}]) {
    if (installed) {
      const local = join(dir, 'buyer/node_modules', dependency);
      mkdirSync(local, {recursive: true});
      writeFileSync(join(local, 'package.json'), JSON.stringify(installed));
    }
    for (const wallet of ['off', 'purchase-only']) for (const buyer of ['off', 'keystore']) {
      const message = run(dir, process.execPath, [launcher], 1, {
        DEMOS_WALLET_MODE: wallet, DACS_BUYER_WALLET_MODE: buyer, DACS_DIRECTORY_ORIGIN: 'https://directory.invalid',
      });
      assert.match(message, / && npm ci && npm ci --prefix buyer && npm run build\n/);
      assert.ok(message.includes('buyer/node_modules/' + dependency + '/package.json'));
      assert.match(message, /\nA package is missing or has the wrong version\. Run:\n/);
    }
  }
});

test('The shipped distribution contains every buyer module the plugin entry imports', t => {
  const dir = folder(t);
  const [pack] = JSON.parse(run(root, 'npm', ['pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', dir]));
  const names = pack.files.map(({path}) => path);
  for (const file of ['dist/index.js', launcher, staging, 'buyer/package.json', 'buyer/package-lock.json',
    ...buyerPackage.files.map(path => 'buyer/' + path)]) assert.ok(names.includes(file), file);
  assert.deepEqual(names.filter(path => path === 'package-lock.json' || path.startsWith('src/') || path === 'tsconfig.json'), []);
  run(dir, 'tar', ['-xzf', pack.filename]);
  const unpacked = join(dir, 'package');
  const start = () => run(unpacked, process.execPath, [launcher, '--version'], 1);
  function reinstall() {
    const message = start();
    assert.match(message, /Install the plugin again/);
    assert.doesNotMatch(message, /npm (ci|run)/);
    return message;
  }
  reinstall();
  writeFileSync(join(unpacked, 'package-lock.json'), JSON.stringify({lockfileVersion: 3}));
  reinstall();
  symlinkSync(join(root, 'node_modules'), join(unpacked, 'node_modules'), 'dir');
  const repair = start();
  assert.match(repair, / && npm ci --prefix buyer\n/);
  assert.match(repair, /\nA package is missing or has the wrong version\. Run:\n/);
  assert.doesNotMatch(repair, /npm run build|npm ci &&/);
  symlinkSync(join(root, 'buyer/node_modules'), join(unpacked, 'buyer/node_modules'), 'dir');
  assert.equal(run(unpacked, process.execPath, [launcher, '--version']).trim(), json(join(root, 'package.json')).version);
  copyFileSync(join(root, 'buyer/test/helpers/installed-client-exports.mjs'), join(unpacked, 'buyer/installed-client-exports.mjs'));
  run(unpacked, process.execPath, ['--preserve-symlinks', 'buyer/installed-client-exports.mjs']);
  for (const file of ['buyer/dist/config.js', 'dist/config.js']) {
    rmSync(join(unpacked, file));
    assert.ok(reinstall().includes(file), file);
    copy(unpacked, file);
  }
});
