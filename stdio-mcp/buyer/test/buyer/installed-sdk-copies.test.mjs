import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {basename, dirname, join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const CORE = '@kynesyslabs/dacs', CLIENT = '@kynesyslabs/dacs-client', NODE = '@kynesyslabs/dacs-node', CHAIN = '@kynesyslabs/demosdk';
const SDK = [CORE, CLIENT, NODE, CHAIN];
const roots = {stdio: fileURLToPath(new URL('../../..', import.meta.url)), buyer: fileURLToPath(new URL('../..', import.meta.url))};

/** The package name a folder has by its place in a `node_modules` folder. */
function placedName(path) {
  const parent = dirname(path), scoped = basename(parent).startsWith('@');
  return basename(scoped ? dirname(parent) : parent) === 'node_modules' ? (scoped ? basename(parent) + '/' : '') + basename(path) : undefined;
}

/** The package name in a folder's own manifest; other packages may ship a manifest that isn't JSON, so only one that names the scope is parsed. */
function manifestName(path) {
  const file = join(path, 'package.json'), text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  return text.includes('@kynesyslabs/') ? JSON.parse(text).name : undefined;
}

/** Every copy of each SDK package below a root's `node_modules`, at any depth, by its place or its manifest. A link is a copy of its own. */
function installedCopies(root) {
  const modules = join(root, 'node_modules');
  assert.ok(existsSync(modules), `${modules} is missing: install this root first`);
  const copies = Object.fromEntries(SDK.map(name => [name, []]));
  // Real folders come before links, so a folder is reported under its own path.
  const folders = [modules], links = [], seen = new Set();
  for (let folder; (folder = folders.pop() ?? links.pop());) {
    const real = realpathSync(folder);
    if (seen.has(real)) continue;
    seen.add(real);
    for (const entry of readdirSync(folder, {withFileTypes: true})) {
      const path = join(folder, entry.name), link = entry.isSymbolicLink();
      const isFolder = link ? statSync(path, {throwIfNoEntry: false})?.isDirectory() : entry.isDirectory();
      if (!isFolder && !link) continue;
      for (const name of new Set([placedName(path), isFolder ? manifestName(path) : undefined]))
        if (SDK.includes(name)) copies[name].push(relative(root, path) + (link ? ' (link)' : ''));
      if (isFolder) (link ? links : folders).push(path);
    }
  }
  for (const paths of Object.values(copies)) paths.sort();
  return copies;
}

/** Where a root's client finds core and the node package: the first match in the folders Node searches from the client's real place. */
function clientFinds(root) {
  const installed = join(root, 'node_modules', CLIENT);
  assert.ok(existsSync(installed), `${installed} is missing: install this root first`);
  const {resolve} = createRequire(join(realpathSync(installed), 'package.json'));
  return Object.fromEntries([CORE, NODE].map(name => {
    const found = resolve.paths(name).map(folder => join(folder, name)).find(path => existsSync(path));
    return [name, found && relative(realpathSync(root), realpathSync(found))];
  }));
}

const inspect = root => ({copies: installedCopies(root), client: clientFinds(root)});
const at = name => `node_modules/${name}`;
const once = () => ({copies: Object.fromEntries(SDK.map(name => [name, [at(name)]])), client: {[CORE]: at(CORE), [NODE]: at(NODE)}});

for (const [name, root] of Object.entries(roots))
  test(`the ${name} root holds one copy of each SDK package and of the chain SDK, and its client finds core and the node package there`, () => {
    assert.deepEqual(inspect(root), once());
  });

function put(folder, name) {
  mkdirSync(folder, {recursive: true});
  writeFileSync(join(folder, 'package.json'), JSON.stringify({name, version: '0.0.0'}));
}

/** A temporary root with one copy of each given package. */
function rootWith(t, names = SDK) {
  const root = mkdtempSync(join(tmpdir(), 'sdk-copies-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  for (const name of names) put(join(root, at(name)), name);
  return root;
}

function link(target, path) {
  mkdirSync(dirname(path), {recursive: true});
  symlinkSync(target, path, 'dir');
}

test('one copy of each package in a given root is reported as one', t => {
  const root = rootWith(t);
  put(join(root, 'node_modules/other'), 'other');
  assert.deepEqual(inspect(root), once());
});

for (const name of SDK) {
  test(`a second copy of ${name} nested under another package is reported`, t => {
    const root = rootWith(t), nested = `node_modules/other/node_modules/${name}`, expected = once();
    put(join(root, nested), name);
    expected.copies[name].push(nested);
    assert.deepEqual(inspect(root), expected);
  });

  test(`a link to the installed ${name} is reported as a second copy`, t => {
    const root = rootWith(t), nested = `node_modules/other/node_modules/${name}`, expected = once();
    link(join(root, at(name)), join(root, nested));
    expected.copies[name].push(nested + ' (link)');
    assert.deepEqual(inspect(root), expected);
  });

  test(`${name} that is only linked into a root is reported as a link`, t => {
    const root = rootWith(t, SDK.filter(other => other !== name)), elsewhere = rootWith(t);
    link(join(elsewhere, at(name)), join(root, at(name)));
    assert.deepEqual(installedCopies(root), {...once().copies, [name]: [at(name) + ' (link)']});
  });
}

test('a copy under another folder name, a copy inside a linked package and a link without a target are reported', t => {
  const root = rootWith(t), elsewhere = rootWith(t, []), expected = once().copies;
  put(join(root, 'node_modules/renamed'), CORE);
  put(join(elsewhere, 'linked/node_modules', NODE), NODE);
  link(join(elsewhere, 'linked'), join(root, 'node_modules/linked'));
  link(join(elsewhere, 'absent'), join(root, 'node_modules/other/node_modules', CHAIN));
  expected[CORE].push('node_modules/renamed');
  expected[NODE].push(`node_modules/linked/node_modules/${NODE}`);
  expected[CHAIN].push(`node_modules/other/node_modules/${CHAIN} (link)`);
  assert.deepEqual(installedCopies(root), expected);
});

for (const name of [CORE, NODE]) {
  test(`a client that finds ${name} nested below itself is reported`, t => {
    const root = rootWith(t), nested = `${at(CLIENT)}/node_modules/${name}`;
    put(join(root, nested), name);
    assert.deepEqual(clientFinds(root), {...once().client, [name]: nested});
  });

  test(`a client that finds ${name} in the folder above its root is reported`, t => {
    const above = rootWith(t), root = join(above, 'inner');
    for (const other of SDK) if (other !== name) put(join(root, at(other)), other);
    assert.deepEqual(inspect(root), {copies: {...once().copies, [name]: []}, client: {...once().client, [name]: `../${at(name)}`}});
  });
}

test('a linked client looks for core and the node package at its real place', t => {
  const root = rootWith(t, [CORE, NODE, CHAIN]), elsewhere = rootWith(t);
  link(join(elsewhere, at(CLIENT)), join(root, at(CLIENT)));
  const place = name => relative(realpathSync(root), realpathSync(join(elsewhere, at(name))));
  assert.deepEqual(clientFinds(root), {[CORE]: place(CORE), [NODE]: place(NODE)});
});

test('a root without an install, without the client or without the packages the client needs is an error', t => {
  assert.throws(() => inspect(rootWith(t, [])), {name: 'AssertionError', message: /node_modules is missing: install this root first$/});
  assert.throws(() => inspect(rootWith(t, [CORE, NODE, CHAIN])), {name: 'AssertionError', message: /dacs-client is missing: install this root first$/});
  assert.deepEqual(clientFinds(rootWith(t, [CLIENT])), {[CORE]: undefined, [NODE]: undefined});
});
