import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const candidates = [
  {name: '@kynesyslabs/dacs', version: '0.1.0-alpha.1',
    integrity: 'sha512-e4xoj0zMvTdg9QHUOKj0uYz5cAbAiX22jtcOtYNbitLxkI9wb4EyB3vJWyj2H9lttk/GfbN8GVmMgqGDabL3AA=='},
  {name: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.1',
    integrity: 'sha512-tIfghDq7GkreP4cKjQ0k+pqQalNyrzcB+HxbPHQZfS9Hyer+0vg4NHNAWKtB2cb4S//1+4FmRWUMrt+s/ttysQ=='},
  {name: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.1',
    integrity: 'sha512-4HjyJITNEJq7PtQfSQSzDhYrEtzD8ulPE9uPUsxbfEPcD4EzYpNKUa0eU564OzY2p1lR505W02mDwp6zRuRI8A=='},
];
const buyer = fileURLToPath(new URL('../..', import.meta.url));
const readJson = relative => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));
const readText = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');

function checkPins(manifest, lock, pins) {
  assert.equal(lock.lockfileVersion, 3);
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  assert.equal(pins.filter(pin => pin.name === candidates[0].name).length, 1);
  assert.deepEqual(pins, candidates.map(({name, integrity}) => ({name, integrity})));
  for (const {name, version, integrity} of candidates) {
    assert.equal(manifest.dependencies[name], version);
    const record = lock.packages[`node_modules/${name}`];
    assert.equal(record.version, version);
    assert.equal(record.resolved, `https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-${version}.tgz`);
    assert.equal(record.integrity, integrity);
    assert.equal(record.name ?? name, name);
  }
  for (const [key, record] of Object.entries(lock.packages)) if (key !== '') {
    assert.match(record.resolved, /^https:\/\/registry\.npmjs\.org\//, key);
    assert.match(record.integrity, /^sha512-/, key);
    assert.equal(record.link, undefined);
  }
}

test('both manifests, both lock files and the checker config pin core, client and node to the same independent versions and sha512 values, with exactly one core entry', () => {
  const {pinnedPackages} = readJson('../../../scripts/thin-plugin.config.json');
  const stdio = readJson('../../../package.json');
  const manifest = readJson('../../package.json'), lock = readJson('../../package-lock.json');
  assert.deepEqual(manifest.dependencies, Object.fromEntries(candidates.map(({name, version}) => [name, version])));
  checkPins(stdio, readJson('../../../package-lock.json'), pinnedPackages);
  checkPins(manifest, lock, pinnedPackages);
  for (const text of [readText('../../package.json'), readText('../../package-lock.json')]) assert.doesNotMatch(text, /file:|vendor|http-mcp|\.\.\//);
  assert.equal(stdio.scripts['test:buyer'], 'node --test --test-concurrency=1 buyer/test/buyer/*.test.mjs');
  assert.equal(stdio.scripts['test:buyer:installed'], 'node --test buyer/test/installed/install-archive.test.mjs');
  assert.equal(readText('../../.nvmrc'), '22.23.3\n');
  assert.throws(() => checkPins(manifest, lock, [...pinnedPackages, pinnedPackages[0]]), assert.AssertionError);
  lock.packages['node_modules/@kynesyslabs/dacs'].integrity = 'sha512-changed';
  assert.throws(() => checkPins(manifest, lock, pinnedPackages), assert.AssertionError);
});

test('the packed buyer holds every module in src and nothing else, and a packed consumer can import the guards, activation and fee modules', t => {
  const dir = mkdtempSync(join(tmpdir(), 'packed-buyer-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const pack = (...args) => JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--offline', ...args],
    {cwd: buyer, encoding: 'utf8', timeout: 30_000}))[0];
  // The manifest names each module, so a new one that is left out fails here.
  const files = readdirSync(join(buyer, 'src')).map(name => 'src/' + name).sort();
  for (const name of ['activation', 'fees', 'guards', 'wallet']) assert.ok(files.includes(`src/${name}.mjs`), name);
  assert.deepEqual(readJson('../../package.json').files.toSorted(), files);
  assert.deepEqual(pack('--dry-run').files.map(entry => entry.path).sort(), ['package.json', ...files]);
  const {filename} = pack('--pack-destination', dir);
  execFileSync('tar', ['-xzf', filename], {cwd: dir, timeout: 30_000});
  symlinkSync(join(buyer, 'node_modules'), join(dir, 'node_modules'), 'dir');
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import './package/src/activation.mjs';
    import './package/src/guards.mjs';
    import './package/src/fees.mjs';
  `], {cwd: dir, timeout: 30_000});
});
