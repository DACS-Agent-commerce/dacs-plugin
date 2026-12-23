import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile, execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, posix} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import ts from 'typescript';

const candidates = [
  {name: '@kynesyslabs/dacs', version: '0.1.0-alpha.2',
    integrity: 'sha512-zGrFQ0zxrmqwu5HCRr+IVd3JVTuzoDiliOrZBS1vOM5pEjxMZVWTO3gs79U7f+a4V5XBJwU7iR+RFwn2mGzyUg=='},
  {name: '@kynesyslabs/dacs-client', version: '0.1.0-alpha.2',
    integrity: 'sha512-lHcHbJfmMtCTfYtyz3yV6jX/56hFBhC3ep7h1gh8BhlhEya/CGBeFb5LzS4ANjxDyHhB4eAjo9MWXXJPG26FfQ=='},
  {name: '@kynesyslabs/dacs-node', version: '0.1.0-alpha.2',
    integrity: 'sha512-00A77Ug2D08HtJALDh1CgeQHL5a0b8c8OH1QcLCd3EurPK+SomJSKpN2GO80wQ8NyF7UCgQE9HfYIyGBmxx5+w=='},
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
    '@modelcontextprotocol/sdk': '1.32.1', '@noble/hashes': '^1.8.0', canonicalize: '^2.1.0', zod: '^3.25.76'});
  // The staged build reads these two packages by the same ranges as the stdio package it comes from.
  for (const name of ['@noble/hashes', 'canonicalize']) assert.equal(manifest.dependencies[name], stdio.dependencies[name], name);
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

test('every stdio script that runs buyer code stages the built files first', () => {
  const {scripts} = readJson('../../../package.json');
  const running = Object.keys(scripts).filter(name => /\bbuyer\/(src|test)\//.test(scripts[name]));
  assert.deepEqual(running.sort(), ['start:buyer', 'test:buyer', 'test:buyer:expected', 'test:buyer:floor', 'test:buyer:installed']);
  for (const name of running) assert.equal(scripts['pre' + name], 'node buyer/scripts/stage-config.mjs', name);
});

const relativeImports = text => ts.preProcessFile(text).importedFiles.map(file => file.fileName).filter(name => name.startsWith('.'));
const resolveIn = (importer, specifier) => posix.join(posix.dirname(importer), specifier);

/** The built files the buyer sources import, directly or through another built file. */
function neededBuilds() {
  const built = new Set();
  function follow(text, importer) {
    for (const path of relativeImports(text).map(name => resolveIn(importer, name))) {
      if (!path.startsWith('dist/') || built.has(path)) continue;
      built.add(path);
      follow(readText('../../../' + path), path);
    }
  }
  for (const name of readdirSync(join(buyer, 'src'))) follow(readText('../../src/' + name), 'src/' + name);
  return [...built].sort();
}

const pack = (...args) => JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--offline', ...args],
  {cwd: buyer, encoding: 'utf8', timeout: 30_000}))[0];

function unpackBuyer(t) {
  const dir = mkdtempSync(join(tmpdir(), 'packed-buyer-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const {filename} = pack('--pack-destination', dir);
  const modules = join(dir, 'node_modules'), dest = join(modules, readJson('../../package.json').name);
  mkdirSync(dest, {recursive: true});
  execFileSync('tar', ['-xzf', filename, '--strip-components=1', '-C', dest], {cwd: dir, timeout: 30_000});
  symlinkSync(join(buyer, 'node_modules'), join(dest, 'node_modules'), 'dir');
  const shipped = execFileSync('tar', ['-tzf', filename], {cwd: dir, encoding: 'utf8', timeout: 30_000}).trim().split('\n')
    .map(path => path.replace(/^package\//, ''));
  return {dir, dest, shipped};
}

function packedBuyer(t) {
  // The manifest names each module, so a new one that is left out fails here.
  const files = readdirSync(join(buyer, 'src')).map(name => 'src/' + name).sort();
  for (const name of ['activation', 'fees', 'guards', 'wallet']) assert.ok(files.includes(`src/${name}.mjs`), name);
  const built = neededBuilds();
  assert.ok(built.includes('dist/storage_tx.js'));
  assert.deepEqual(readJson('../../package.json').files.toSorted(), [...built, ...files]);
  assert.deepEqual(pack('--dry-run').files.map(entry => entry.path).sort(), [...built, 'package.json', ...files]);
  const {dir} = unpackBuyer(t);
  return source => execFileSync(process.execPath, ['--input-type=module', '-e', source], {cwd: dir, timeout: 30_000});
}

test('every file of the packed buyer loads in its own process with only the installed dependencies', async t => {
  const {dir, dest, shipped} = unpackBuyer(t);
  const modules = shipped.filter(path => /^(src|dist)\//.test(path)).sort();
  for (const folder of ['src/', 'dist/']) assert.ok(modules.some(path => path.startsWith(folder)), folder);

  // Also covers the imports a module makes only when it is used.
  const outside = modules.flatMap(path => relativeImports(readFileSync(join(dest, path), 'utf8'))
    .filter(name => !modules.includes(resolveIn(path, name))).map(name => path + ' -> ' + name));

  // The symlinks stay unresolved, so no package is found through the repository's own folders.
  const failed = [], queue = [...modules];
  async function load() {
    for (let path; (path = queue.shift());) {
      const program = `await import(${JSON.stringify(pathToFileURL(join(dest, path)).href)})`;
      await promisify(execFile)(process.execPath, ['--preserve-symlinks', '--input-type=module', '-e', program],
        {cwd: dir, env: {PATH: process.env.PATH, HOME: dir, TMPDIR: dir}, timeout: 60_000})
        .catch(error => failed.push(path + ': ' + (/^\w*Error\b.*$/m.exec(error.stderr)?.[0] ?? error.message)));
    }
  }
  await Promise.all(Array.from({length: 4}, load));
  assert.deepEqual({failed: failed.sort(), outside}, {failed: [], outside: []});
});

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

test('the packed buyer holds the wallet, its seam, its lane and every source module they import', () => {
  const listed = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline'], {cwd: buyer, encoding: 'utf8', timeout: 30_000});
  const packed = JSON.parse(listed)[0].files.map(entry => entry.path);
  function missing(files) {
    const needed = new Set(['wallet-seam.mjs', 'wallet.mjs', 'reservation-lane.mjs']);
    for (const name of needed) for (const [, module] of readText('../../src/' + name).matchAll(/from '\.\/([\w-]+\.mjs)'/g)) needed.add(module);
    for (const name of ['guards.mjs', 'fees.mjs', 'activation.mjs', 'journal.mjs']) assert.ok(needed.has(name), name);
    return [...needed].filter(name => !files.includes('src/' + name));
  }
  assert.deepEqual(missing(packed), []);
  assert.deepEqual(missing(packed.filter(path => path !== 'src/wallet-seam.mjs')), ['wallet-seam.mjs']);
});

/** The commands a guide names that CI does not run although the guide says so, or that do not exist in `stdio-mcp`. */
function unusableCommands(guide, runs) {
  const stdio = join(buyer, '..'), unusable = [];
  function exists(command) {
    const [, folder = '.', call] = /^npm (?:--prefix (\S+) )?(.+)$/.exec(command) ?? [];
    if (!call) {
      const files = command.split(' ').slice(1).filter(word => !word.startsWith('-'));
      return files.length > 0 && files.every(file => existsSync(join(stdio, file)));
    }
    if (call === 'ci') return existsSync(join(stdio, folder, 'package-lock.json'));
    const {scripts} = JSON.parse(readFileSync(join(stdio, folder, 'package.json'), 'utf8'));
    return Object.hasOwn(scripts, call === 'test' ? call : /^run (\S+)$/.exec(call)?.[1] ?? '');
  }
  for (const sentence of guide.split(/(?<=[.:])\s+|\n\n/)) {
    for (const [, inline, line] of sentence.matchAll(/`((?:npm|node) [^`\n]+)`|^((?:npm|node) .+)$/gm)) {
      const command = inline ?? line;
      if (/\bCI runs\b/.test(sentence) ? !runs.includes(command) : !exists(command)) unusable.push(command);
    }
  }
  return unusable;
}

test('CI runs each command the buyer guide says it runs, and every other command in the guide exists', () => {
  const folder = new URL('../../../../.github/workflows/', import.meta.url);
  const runs = readdirSync(folder).flatMap(name => [...readFileSync(new URL(name, folder), 'utf8').matchAll(/^\s*(?:- )?run: (.+)$/gm)].map(match => match[1]));
  const guide = readText('../../../BUYER.md');
  assert.match(guide, /\bCI runs\b/);
  assert.deepEqual(unusableCommands(guide, runs), []);
  for (const [planted, command] of [['CI runs `npm run test:integration`.', 'npm run test:integration'], ['Run `npm run absent`.', 'npm run absent'],
    ['Run this:\n\nnode --test buyer/test/absent.test.mjs\n', 'node --test buyer/test/absent.test.mjs'], ['Run `npm --prefix scripts ci`.', 'npm --prefix scripts ci']])
    assert.deepEqual(unusableCommands(guide + '\n\n' + planted, runs), [command]);
});
