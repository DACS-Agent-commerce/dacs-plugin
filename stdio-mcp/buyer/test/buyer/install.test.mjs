import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync} from 'node:fs';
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
  assert.deepEqual(manifest.dependencies, {...Object.fromEntries(candidates.map(({name, version}) => [name, version])),
    '@modelcontextprotocol/sdk': '1.32.1', zod: '^3.25.76'});
  assert.equal(lock.packages['node_modules/@modelcontextprotocol/sdk'].version, '1.32.1');
  assert.equal(lock.packages['node_modules/zod'].version, '3.25.76');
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

function packedBuyer(t) {
  const dir = mkdtempSync(join(tmpdir(), 'packed-buyer-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const pack = (...args) => JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--offline', ...args],
    {cwd: buyer, encoding: 'utf8', timeout: 30_000}))[0];
  // The manifest names each module, so a new one that is left out fails here.
  const files = readdirSync(join(buyer, 'src')).map(name => 'src/' + name).sort();
  for (const name of ['activation', 'fees', 'guards', 'wallet']) assert.ok(files.includes(`src/${name}.mjs`), name);
  assert.deepEqual(readJson('../../package.json').files.toSorted(), ['dist/storage_tx.js', ...files]);
  assert.deepEqual(pack('--dry-run').files.map(entry => entry.path).sort(), ['dist/storage_tx.js', 'package.json', ...files]);
  const {filename} = pack('--pack-destination', dir);
  const modules = join(dir, 'node_modules'), dest = join(modules, readJson('../../package.json').name);
  mkdirSync(dest, {recursive: true});
  execFileSync('tar', ['-xzf', filename, '--strip-components=1', '-C', dest], {cwd: dir, timeout: 30_000});
  symlinkSync(join(buyer, 'node_modules'), join(dest, 'node_modules'), 'dir');
  return source => execFileSync(process.execPath, ['--input-type=module', '-e', source], {cwd: dir, timeout: 30_000});
}

test('the packed buyer lists the guards, activation and fee modules with every earlier file, and a packed consumer can import them', t => {
  packedBuyer(t)(`
    import 'dacs-stdio-offline-buyer/src/activation.mjs';
    import 'dacs-stdio-offline-buyer/src/guards.mjs';
    import 'dacs-stdio-offline-buyer/src/fees.mjs';
  `);
});

test("The packed buyer reserves both canonical stage keys without the parent package", t => {
  packedBuyer(t)(`
    import assert from 'node:assert/strict';
    import {writeFileSync} from 'node:fs';
    import {createPurchaseJournal} from 'dacs-stdio-offline-buyer/src/journal.mjs';
    import {createReservationLane} from 'dacs-stdio-offline-buyer/src/reservation-lane.mjs';
    writeFileSync('wallet', 'fixture');
    const journal = createPurchaseJournal({keystorePath: 'wallet'});
    await journal.open();
    const records = [];
    const ledger = {keyedAll: () => records, keyed: key => records.find(r => r.key === key), check() {},
      reserveKeyed(key, parts) {
        const [purchaseId, stage] = JSON.parse(key);
        const row = {key, parts, purchaseId, stage, revision: 0, moves: [], settlements: []};
        records.push(row);
        return row;
      }};
    const lane = createReservationLane({ledger, journal, clock: () => new Date(0)});
    const purchaseId = 'purchase';
    await journal.withLock(o => lane.reserveForPurchase(o, {purchaseId, priceOs: 1n, storageReserveOs: 2n}));
    assert.deepEqual(records.map(r => r.key), ['anchor', 'payment'].map(stage => JSON.stringify([purchaseId, stage])));
  `);
});
