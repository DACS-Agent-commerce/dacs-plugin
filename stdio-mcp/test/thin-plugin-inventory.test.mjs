import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import ts from 'typescript';
import {createRequire} from 'node:module';
import {summarize} from '../scripts/check-thin-plugin.mjs';
import {createModuleScanner} from '../scripts/thin-plugin-scan.mjs';
import {fixture, integrityOf} from './thin-plugin-fixture.mjs';

const config = JSON.parse(fs.readFileSync(new URL('../scripts/thin-plugin.config.json', import.meta.url), 'utf8'));
const names = ['dacs_search', 'dacs_get_listing', 'dacs_buy_prepare', 'dacs_buy', 'dacs_purchase_status'];
const families = ['canonical-json', 'artifact-crypto', 'job-id', 'agreement-hash', 'payment-state', 'execution-readback'];
// The approved core candidate, copied from the owner's record rather than read from a manifest or lock.
const CORE = '@kynesyslabs/dacs';
// Only the version comes from the lock, so the fixtures follow it. The digests below stay independent of it.
const CORE_VERSION = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')).packages[`node_modules/${CORE}`].version;
const CORE_INTEGRITY = 'sha512-1s1OEo99/agZrXX39Vnv1Pn+OFTt+D4zEbwGUqyjjCR26xIhKqkmHeSX5xXiH5ymp8AlIjzTdgiXE6M7fpXPQA==';
// The other two archives of the same approved SDK build.
const CLIENT_PIN = {name: '@kynesyslabs/dacs-client', integrity: 'sha512-0pcKdqzGYn/6e/R95X9tJxPw10uHxUMz++6aZ9NlhlTZlWGYK4O9C7lmW4x0BuQlFChvxUyYendSc50raIB3Ng=='};
const NODE_PIN = {name: '@kynesyslabs/dacs-node', integrity: 'sha512-k9OLwQxaG9tJLD9vImQvF9CPfu0lVmfcEyZbB5GZaSW61qp/BpGCch///gDN8x71tI32vhqMktqB270dmWr+TA=='};

/** A fixture whose server imports the core from a registry lock record with the given integrity, pinned to integrityOf('core'). */
function coreFixture(t, integrity) {
  const f = fixture(t, `import {core} from '${CORE}';`);
  f.change('package.json', p => { p.dependencies[CORE] = CORE_VERSION; });
  f.change('package-lock.json', p => {
    p.packages[''].dependencies[CORE] = CORE_VERSION;
    p.packages[`node_modules/${CORE}`] = {version: CORE_VERSION, resolved: `https://registry.npmjs.org/${CORE}/-/dacs-${CORE_VERSION}.tgz`, integrity};
  });
  f.put(`node_modules/${CORE}/package.json`, {name: CORE, version: CORE_VERSION, exports: {'.': './index.js'}});
  f.put(`node_modules/${CORE}/index.js`, 'export const core = {};');
  f.config.pinnedPackages = [{name: CORE, integrity: integrityOf('core')}];
  return f;
}
const coreScanned = r => r.modules.includes(`node_modules/${CORE}/index.js`);

test('the inventory keeps all five entries on their registration modules, required runtime roots, terminals, and purchase-tools.mjs in scanOnlyRoots', () => {
  assert.deepEqual(config.entries.map(e => e.name), names);
  assert.deepEqual(config.scanOnlyRoots, ['buyer/src/purchase-tools.mjs']);
  const byName = Object.fromEntries(config.entries.map(e => [e.name, e]));
  assert.deepEqual(byName.dacs_search, {name: 'dacs_search', terminal: 'directory-search', modules: [{file: 'buyer/src/tools-discovery.mjs', registration: 'dacs_search'}]});
  assert.deepEqual(byName.dacs_get_listing, {name: 'dacs_get_listing', terminal: 'listing-verifier', modules: [{file: 'buyer/src/tools-discovery.mjs', registration: 'dacs_get_listing'}]});
  assert.deepEqual(byName.dacs_buy, {name: 'dacs_buy', terminal: 'purchase-buy', modules: [{file: 'buyer/src/server.mjs', registration: 'dacs_buy'}, {file: 'buyer/src/runtime.mjs', composition: true}]});
  assert.deepEqual(byName.dacs_purchase_status, {name: 'dacs_purchase_status', terminal: 'purchase-status', modules: [{file: 'buyer/src/server.mjs', registration: 'dacs_purchase_status'}, {file: 'buyer/src/runtime.mjs', composition: true}]});
  assert.deepEqual(byName.dacs_buy_prepare, {name: 'dacs_buy_prepare', sameAs: 'dacs_buy'});
  const pairs = config.entries.flatMap(e => (e.modules ?? []).filter(m => !m.composition).map(m => `${m.file}:${m.registration}`));
  assert.equal(new Set(pairs).size, pairs.length);
  // Only a person at a terminal repairs a purchase, so no tool is listed on that command.
  assert.doesNotMatch(JSON.stringify(config), /resolve.?purchase/i);
});

test('the inventory keeps the root dependency checks and the buyer roots as optional', () => {
  assert.deepEqual(config.dependencyRoots, [{path: '.'}, {path: 'buyer', optional: true}]);
});

test('the core candidate is a package boundary only under its pinned integrity', async t => {
  await t.test('the inventory pins exactly the approved core candidate', () => {
    assert.deepEqual(config.pinnedPackages, [{name: CORE, integrity: CORE_INTEGRITY}, CLIENT_PIN, NODE_PIN]);
  });
  await t.test('a registry record with the pinned integrity is a package boundary', t => {
    const r = coreFixture(t, integrityOf('core')).run();
    assert.equal(r.exitCode, 0, JSON.stringify(r.violations));
    assert.ok(!coreScanned(r));
  });
  await t.test('the client candidate is a package boundary only under its pinned integrity', t => {
    const client = '@kynesyslabs/dacs-client';
    const f = fixture(t, 'export const ok = 1;');
    f.config.pinnedPackages = [{name: client, integrity: integrityOf('registry')}];
    const ok = f.run();
    assert.equal(ok.exitCode, 0, JSON.stringify(ok.violations));
    assert.ok(!ok.modules.includes(`node_modules/${client}/index.js`));
    f.change('package-lock.json', p => { p.packages[`node_modules/${client}`].integrity = integrityOf('wrong-client'); });
    const bad = f.run();
    assert.equal(bad.exitCode, 1);
    assert.deepEqual(bad.violations.filter(v => v.rule === 'pinned-integrity-mismatch').map(v => v.detail), [`packages["node_modules/${client}"] (${client})`]);
    assert.ok(bad.modules.includes(`node_modules/${client}/index.js`));
    f.config.pinnedPackages = [{name: client, integrity: integrityOf('other-pin')}];
    f.change('package-lock.json', p => { p.packages[`node_modules/${client}`].integrity = integrityOf('registry'); });
    assert.equal(f.run().violations.some(v => v.rule === 'pinned-integrity-mismatch'), true);
    assert.equal(CORE_INTEGRITY.length > 0 && CLIENT_PIN.name === client && NODE_PIN.name === '@kynesyslabs/dacs-node', true);
  });
  await t.test('a registry record with another integrity is refused and scanned as local code', t => {
    const r = coreFixture(t, integrityOf('other')).run();
    assert.equal(r.exitCode, 1);
    assert.deepEqual(r.violations.filter(v => v.rule === 'pinned-integrity-mismatch').map(v => v.detail), [`packages["node_modules/${CORE}"] (${CORE})`]);
    assert.ok(coreScanned(r));
  });
  await t.test('a file: record with another integrity keeps the existing resolution refusal as well', t => {
    const f = coreFixture(t, integrityOf('other'));
    f.change('package-lock.json', p => { p.packages[`node_modules/${CORE}`].resolved = `file:vendor/dacs-${CORE_VERSION}.tgz`; });
    const rules = f.run().violations.map(v => v.rule);
    assert.ok(rules.includes('pinned-integrity-mismatch'));
    assert.ok(rules.includes('non-registry-lock-resolution'));
  });
  for (const [name, pins] of [
    ['not a list', {name: CORE, integrity: integrityOf('core')}],
    ['an entry without integrity', [{name: CORE}]],
    ['an entry with a short digest', [{name: CORE, integrity: 'sha512-AAAA'}]],
    ['an entry outside the SDK scope', [{name: 'left-pad', integrity: integrityOf('core')}]],
    ['a duplicate name', [{name: CORE, integrity: integrityOf('core')}, {name: CORE, integrity: integrityOf('other')}]],
  ]) await t.test(`a pin list with ${name} refuses invalid-config`, t => {
    const f = coreFixture(t, integrityOf('core'));
    f.config.pinnedPackages = pins;
    const r = f.run();
    assert.equal(r.exitCode, 2);
    assert.deepEqual(r.unverifiable.map(u => u.rule), ['invalid-config']);
  });
});

test('the inventory keeps the forbidden-directory fence', () => {
  for (const entry of ['src/dacs/', 'src/chain.ts', 'buyer/src/protocol.mjs', 'dist/chain.js', 'dist/dacs/', 'buyer/dist/chain.js', 'buyer/dist/dacs/']) {
    assert.ok(config.forbiddenDirs.includes(entry), entry);
  }
});

test('the inventory keeps all six primitive families', () => {
  assert.deepEqual(config.primitives.map(p => p.id), families);
  for (const p of config.primitives) assert.ok(p.names.length > 0, p.id);
  assert.deepEqual(config.primitives.find(p => p.id === 'execution-readback').references, ['getTxByHash']);
});

test('the qualification suite names this file and two of its tests', () => {
  const file = 'test/thin-plugin-inventory.test.mjs', own = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const required = ['the inventory keeps the forbidden-directory fence', 'the inventory keeps all six primitive families'].map(test => ({file, test}));
  assert.deepEqual(JSON.parse(fs.readFileSync(new URL('../qualification-suite.json', import.meta.url), 'utf8')), {kind: 'plugin-regression:stdio', runner: 'node-test', files: [file], required});
  for (const {test: title} of required) assert.equal(own.split(`\ntest('${title}', `).length, 2, title);
});

test('The offline demo is gone and its terminal launcher stays in the tests', () => {
  const root = new URL('../', import.meta.url), at = name => new URL(name, root);
  const launcher = 'buyer/test/helpers/pty-launcher.py';
  for (const name of ['buyer/src/demo.mjs', 'buyer/scripts/demo-offline.mjs', 'buyer/scripts/demo-pty.py',
    'buyer/claude_desktop_config.buyer.json', 'buyer/claude_desktop_config.buyer.README.md', 'buyer/test/buyer/demo.test.mjs',
    'scripts/demo-offline.mjs', 'claude_desktop_config.buyer.json']) assert.ok(!fs.existsSync(at(name)), name);
  for (const name of [launcher, 'buyer/test/buyer/pty-child.test.mjs']) assert.ok(fs.existsSync(at(name)), name);

  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(at(dir || './'), {withFileTypes: true})) {
      if (entry.isDirectory() && !['node_modules', 'dist', '.git'].includes(entry.name)) walk(`${dir}${entry.name}/`);
      else if (entry.isFile()) files.push(dir + entry.name);
    }
  })('');
  const text = name => fs.readFileSync(at(name), 'utf8');
  assert.deepEqual(files.filter(name => name.endsWith('.py') && text(name).includes('TIOCSCTTY')), [launcher]);
  const shipped = files.filter(name => !/^(buyer\/)?test\//.test(name));
  assert.ok(shipped.includes('buyer/src/server.mjs') && shipped.includes('BUYER.md'));
  const removed = /demo-offline|demo-pty|demo:offline|pty-launcher|\bdemo\.mjs|claude_desktop_config\.buyer|^#+ .*offline demo/im;
  assert.deepEqual(shipped.filter(name => removed.test(text(name))), []);
  for (const step of ['npm run build', 'npm run start:buyer', 'node buyer/scripts/stage-config.mjs']) assert.ok(text('BUYER.md').includes('`' + step + '`'), step);

  const stdio = JSON.parse(text('package.json')), buyer = JSON.parse(text('buyer/package.json'));
  assert.equal(stdio.scripts['start:buyer'], 'node buyer/src/server.mjs');
  assert.equal(buyer.private, true);
  // An entry covers the launcher when it names the file, a folder above it, or a pattern that starts above it.
  const covers = (entry, path) => {
    const name = entry.replace(/^(\.?\/)+/, '').replace(/\/+$/, ''), [fixed] = name.split(/[*?[{!(]/);
    return name === '' || name === '.' || (fixed === name ? `${path}/`.startsWith(`${name}/`) : path.startsWith(fixed));
  };
  for (const [manifest, path] of [[stdio, launcher], [buyer, launcher.replace('buyer/', '')]]) {
    assert.ok(manifest.files.length > 0);
    assert.deepEqual(manifest.files.filter(entry => covers(entry, path)), []);
    assert.doesNotMatch(JSON.stringify([manifest.bin, manifest.exports, manifest.scripts]), /pty-launcher|test\/helpers/);
  }
});

const FACTORIES = ['fixtureOffer', 'createFixtureSeller', 'createLoopbackSeller', 'createOfflineWallet'];
const RETIRED = [...FACTORIES, 'EVIDENCE_MODE'], TOOLS = ['dacs_search', 'dacs_get_listing', 'dacs_buy', 'dacs_purchase_status'];

/** Everything in the shipped buyer modules (path to text) that brings back a simulated seller or wallet, or another way to approve. */
function simulationFaults(modules) {
  const faults = [], add = (file, what) => faults.push(`${file}: ${what}`), registered = [];
  for (const [file, text] of Object.entries(modules)) {
    const literal = node => node && ts.isStringLiteralLike(node) ? node.text : undefined;
    const imported = specifier => {
      if (specifier === undefined) return add(file, 'computed import');
      if (!specifier.startsWith('.')) return;
      const target = path.posix.join(path.posix.dirname(file), specifier);
      if (!/^(buyer\/src|buyer\/dist|dist)\//.test(target)) add(file, `import of ${target}`);
    };
    (function walk(node) {
      if (ts.isIdentifier(node) && FACTORIES.includes(node.text)) add(file, node.text);
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) imported(literal(node.moduleSpecifier));
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) imported(literal(node.arguments[0]));
      if (literal(node) === 'offline') add(file, 'offline mode');
      if (/elicit/i.test(ts.isIdentifier(node) ? node.text : literal(node) ?? '')) add(file, 'elicitation');
      if (ts.isCallExpression(node) && /(^|\.)register(Tool)?$/.test(node.expression.getText()) && literal(node.arguments[0]) !== undefined) registered.push(literal(node.arguments[0]));
      // A renamed copy still has the shape: a seller lists and quotes and cannot buy, a simulated wallet returns the simulated receipt.
      if (ts.isObjectLiteralExpression(node)) {
        const members = node.properties.map(p => p.name?.getText());
        if (members.includes('list') && members.includes('quote') && !members.includes('buy')) add(file, 'a seller');
        if (node.properties.some(p => ts.isPropertyAssignment(p) && p.name.getText() === 'kind' && literal(p.initializer) === 'simulated-receipt')) add(file, 'a simulated wallet');
      }
      ts.forEachChild(node, walk);
    })(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));
  }
  if (registered.toSorted().join() !== TOOLS.toSorted().join()) faults.push(`tools: ${registered}`);
  return faults;
}

/** The names that a file takes from `target`, by import, re-export or destructured dynamic import. */
function importedNames(file, text, target = 'adapters.mjs') {
  const names = [], suffix = new RegExp(`(^|/)${target.replace('.', '\\.')}$`);
  (function walk(node) {
    const dynamic = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
    const specifier = dynamic ? node.arguments[0] : node.moduleSpecifier;
    if (specifier && ts.isStringLiteralLike(specifier) && suffix.test(specifier.text)) {
      const declaration = dynamic ? ts.findAncestor(node, ts.isVariableDeclaration)?.name : node.importClause?.namedBindings ?? node.exportClause;
      names.push(...declaration?.elements?.map(e => (e.propertyName ?? e.name).text) ?? [dynamic ? 'module' : '*']);
    }
    ts.forEachChild(node, walk);
  })(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));
  return names;
}

test('Shipped buyer modules contain no fixture seller or simulated wallet', async t => {
  const root = fileURLToPath(new URL('../', import.meta.url)), read = name => fs.readFileSync(path.join(root, name), 'utf8');
  const under = dir => fs.readdirSync(path.join(root, dir), {recursive: true}).map(name => path.posix.join(dir, name)).filter(name => name.endsWith('.mjs'));
  const modules = Object.fromEntries(under('buyer/src').map(name => [name, read(name)]));
  for (const name of ['buyer-adapter', 'runtime', 'server', 'tools-discovery']) assert.ok(`buyer/src/${name}.mjs` in modules, name);
  assert.deepEqual(simulationFaults(modules), []);
  assert.ok(!fs.existsSync(path.join(root, 'buyer/src/adapters.mjs')));
  // The scan finds real imports in a shipped file and retired adapter imports. The server loads the adapter for its fixed sentences, with other
  // modules in one step, and for its tools.
  assert.deepEqual(importedNames('server', modules['buyer/src/server.mjs'], 'buyer-adapter.mjs'), ['module', 'createPurchaseTools']);
  assert.deepEqual(importedNames('control', `import {${RETIRED.join(', ')}} from './adapters.mjs';`), RETIRED);
  for (const name of [...Object.keys(modules), ...under('buyer/test')]) {
    for (const removed of ['adapters.mjs', 'engine.mjs']) assert.deepEqual(importedNames(name, read(name), removed), [], `${name} loads ${removed}`);
  }
  for (const [manifest, prefix] of [['package.json', 'buyer/'], ['buyer/package.json', '']]) {
    const {files, bin, exports, main} = JSON.parse(read(manifest));
    assert.doesNotMatch(JSON.stringify([files, bin, exports, main]), new RegExp(`"(\\./)?${prefix}test\\b`), manifest);
  }

  const seller = read('buyer/test/helpers/fixture-seller.mjs'), wallet = read('buyer/test/helpers/simulated-wallet.mjs');
  for (const [name, file, added] of [
    ['a factory export', 'buyer-adapter', 'export function createOfflineWallet() {}'],
    ['a server import', 'server', "import {createFixtureSeller} from './adapters.mjs';"],
    ['a buyer import under another name', 'buyer-adapter', "import {createOfflineWallet as local} from './adapters.mjs';"],
    ['an unexported default', 'buyer-adapter', 'function local(wallet = createOfflineWallet()) {}'],
    ['a helper import', 'runtime', "import * as local from '../test/helpers/fixture-seller.mjs';"],
    ['a dynamic helper import', 'runtime', "await import('../test/helpers/page-double.mjs');"],
    ['a computed import', 'runtime', 'await import(process.env.LOCAL);'],
    ['a helper re-export', 'buyer-adapter', "export * from '../test/helpers/simulated-wallet.mjs';"],
    ['a renamed seller', 'buyer-adapter', seller.replace(/^import.*$/gm, '').replace(/fixtureOffer|createFixtureSeller|createLoopbackSeller/g, name => 'local' + name.length)],
    ['a renamed wallet', 'buyer-adapter', wallet.replace(/^import.*$/gm, '').replace('createOfflineWallet', 'local')],
    ['the offline mode', 'runtime', "if (mode === 'offline') start();"],
    ['approval by elicitation', 'server', 'server.server.elicitInput({});'],
    ['a fixture tool', 'server', "register('demos_dacs_search', server, {}, run, {});"],
  ]) await t.test(`finds ${name}`, () => {
    const target = `buyer/src/${file}.mjs`;
    assert.notDeepEqual(simulationFaults({...modules, [target]: modules[target] + '\n' + added}), []);
  });
});

test('the source-tree assertion rejects every src/dacs/ path; a forbidden module imported from a configured entry fails the checker, and the build fails on that import once the module is absent', t => {
  const pkgRoot = fileURLToPath(new URL('../', import.meta.url));
  const dacsDir = path.join(pkgRoot, 'src', 'dacs');
  assert.equal(fs.existsSync(dacsDir), false, 'src/dacs/ must be absent from the source tree');
  assert.ok(config.forbiddenDirs.includes('src/dacs/'));
  assert.equal(config.entries.length, 5);
  assert.equal(config.primitives.length, 6);

  // An isolated fixture importing a forbidden module from a configured entry fails the checker.
  const importing = fixture(t, `import './dacs/local.js';`);
  importing.put('src/dacs/local.ts', 'export const harmless = 1;');
  const impReport = importing.run();
  assert.equal(impReport.exitCode, 1);
  assert.ok(impReport.violations.some(v => v.rule === 'local-dacs-module' && v.file === 'src/dacs/local.ts'));

  // An isolated copy with src/dacs/ absent and an entry importing ./dacs/jcs.js fails tsc.
  const tmpCopy = fs.mkdtempSync(path.join(os.tmpdir(), 'p49g-tsc-'));
  t.after(() => fs.rmSync(tmpCopy, {recursive: true, force: true}));
  fs.cpSync(path.join(pkgRoot, 'tsconfig.json'), path.join(tmpCopy, 'tsconfig.json'));
  fs.mkdirSync(path.join(tmpCopy, 'src'), {recursive: true});
  fs.writeFileSync(path.join(tmpCopy, 'src', 'entry.ts'), "import { canonicalBytes } from './dacs/jcs.js';\nexport const x = canonicalBytes;\n");
  const tscBin = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const tsc = spawnSync(process.execPath, [tscBin, '-p', 'tsconfig.json', '--noEmit'], {cwd: tmpCopy, encoding: 'utf8'});
  assert.notEqual(tsc.status, 0, 'tsc must fail when src/dacs/jcs.js is absent');

  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/check-thin-plugin.mjs', import.meta.url))], {encoding: 'utf8'});
  const report = JSON.parse(r.stdout);
  // No violation is left. The reads that the checker cannot follow are in the reviewed list of the import check, so the answer is still 2.
  assert.deepEqual(report.violations, []);
  assert.deepEqual([r.status, report.exitCode, report.status], [2, 2, 'unverifiable']);
  assert.equal(report.modules.includes('src/canonical.ts'), false, 'src/server.ts is no longer a scanOnlyRoot');
  const legacyCfg = path.join(tmpCopy, 'legacy-scan.json');
  fs.writeFileSync(legacyCfg, JSON.stringify({...config, scanOnlyRoots: ['src/server.ts']}));
  const lr = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/check-thin-plugin.mjs', import.meta.url)), '--config', legacyCfg], {encoding: 'utf8'});
  const legacyReport = JSON.parse(lr.stdout);
  assert.deepEqual(legacyReport.waivers.filter(w => w.file === 'src/canonical.ts').map(w => w.primitive), ['canonical-json']);
  assert.deepEqual(legacyReport.violations.filter(v => v.rule === 'local-protocol-primitive'), []);
});

test('src/server.ts registers none of the four purchase tools yet', () => {
  const ts = createRequire(import.meta.url)('typescript');
  const sink = () => {};
  const scan = createModuleScanner({
    ts,
    config: {primitives: []},
    resolve: () => null,
    rel: p => p,
    report: {violation: sink, unverifiable: sink, waiver: sink, edge: sink},
    modules: new Map(),
  });
  const serverFile = fileURLToPath(new URL('../src/server.ts', import.meta.url));
  const {registrations} = scan(serverFile);
  assert.ok(registrations.length > 0, 'src/server.ts registers tools');
  for (const tool of ['dacs_search', 'dacs_get_listing', 'dacs_buy', 'dacs_purchase_status']) {
    assert.ok(!registrations.includes(tool), `src/server.ts does not register ${tool} yet`);
  }
});

const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const plain = cell => cell.trim().replaceAll('`', '');
/** Source text without white space, so that a pattern does not depend on how the source is laid out. */
const compact = text => text.replace(/\s+/g, '');
/** The guide's sections by level-two heading, in order. Two sections under one heading are refused: a Map would keep only the last. */
function guideSections(text = read('docs/thin-plugin.md')) {
  const sections = text.split(/^## /m).slice(1).map(s => [s.slice(0, s.indexOf('\n')), s.slice(s.indexOf('\n') + 1)]);
  const headings = column(sections, 0);
  assert.deepEqual(headings.filter((heading, i) => headings.indexOf(heading) !== i), [], 'headings used more than once');
  return new Map(sections);
}
/** The tables of a section, each as its body rows of unquoted cells. */
const tables = section => (section.match(/(?:^\|.*\n)+/gm) ?? []).map(t => t.trim().split('\n').slice(2).map(row => row.split('|').slice(1, -1).map(plain)));
const column = (rows, i) => rows.map(row => row[i]);

const sentencesOf = text => text.replace(/\s+/g, ' ').trim().split(/(?<=\.) /);

/** What a description of the client requirement leaves out or weakens. */
function clientProblems(text, client) {
  const sentences = sentencesOf(text), problems = [];
  const says = (name, ...patterns) => sentences.some(s => s.includes(`\`${name}\``) && patterns.every(p => p.test(s)));
  if (!says(CORE, /\bdifferent package\b/, /\bdoes not count\b/)) problems.push('the core is not the client');
  if (!says(client, /\bevery module of a tool must reach\b/, /\bthrough imports that run\b/)) problems.push('every module reaches the client at run time');
  if (sentences.some(s => /\b(?:satisf(?:y|ies)|suffices?|enough|instead of the client)\b/i.test(s))) problems.push('a weaker client requirement');
  return problems;
}

test('a guide with two sections under one heading is refused', () => {
  assert.deepEqual([...guideSections('# Guide\n## One\na\n## Two\nb\n')], [['One', 'a\n'], ['Two', 'b\n']]);
  assert.throws(() => guideSections('# Guide\n## One\na\n## Two\nb\n## One\nc\n'), /headings used more than once/);
});

test('documented exit codes and families match the checker\'s report fields', t => {
  const guide = guideSections(), source = read('scripts/check-thin-plugin.mjs');
  assert.deepEqual([...guide.keys()], ['What it checks', 'Running it', 'Exit codes', 'Report', 'Inventory', 'Waivers', 'The signing and transmission seam', 'In CI', 'Current result']);

  const outcomes = ['', 'export function deriveJobId(x) { return x; }', 'await import(target);'].map(body => fixture(t, body).run());
  assert.deepEqual(tables(guide.get('Exit codes'))[0].map(row => row.slice(0, 2)), outcomes.map(r => [String(r.exitCode), r.status]));

  const [fields, summary] = tables(guide.get('Report'));
  assert.deepEqual(column(fields, 0), Object.keys(outcomes[0]));
  assert.deepEqual(summary.map(row => [row[0], row[1].split(', ')]), Object.entries(summarize([], [])).map(([name, family]) => [name, Object.keys(family)]));

  const [keys, primitives] = tables(guide.get('Inventory'));
  const keysRead = [source, read('scripts/thin-plugin-scan.mjs')].flatMap(s => [...s.matchAll(/(?<![\w.-])config\??\.(\w+)/g)].map(m => m[1]));
  assert.deepEqual(column(keys, 0).sort(), [...new Set(keysRead)].sort());
  for (const [key, required] of keys) {
    const f = fixture(t); delete f.config[key];
    assert.equal(f.run().unverifiable.some(u => u.rule === 'invalid-config'), required === 'yes', key);
  }
  assert.deepEqual(column(primitives, 0), config.primitives.map(p => p.id));

  // The guide names a blocking rule exactly while the checker still reports it over this package.
  const client = compact(source).match(/constCLIENT='([^']+)';/)[1], current = guide.get('Current result');
  const clientRule = compact(source).match(/\[CLIENT\]\)issue\(violations,'([\w-]+)'/)[1];
  const report = JSON.parse(spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/check-thin-plugin.mjs', import.meta.url))], {encoding: 'utf8'}).stdout);
  const reported = rule => report.violations.some(v => v.rule === rule);
  // The manifest and the lock are separate rules: a declared client without a lock record is another finding.
  const declared = !!JSON.parse(read('package.json')).dependencies[client];
  const locked = !!JSON.parse(read('package-lock.json')).packages[`node_modules/${client}`];
  assert.equal(reported(clientRule), !declared);
  assert.equal(report.violations.some(v => v.rule === 'missing-lock-resolution' && v.detail.includes(`node_modules/${client}"`)), declared && !locked);
  for (const name of ['In CI', 'Current result']) assert.equal(guide.get(name).includes(`\`${clientRule}\``) && guide.get(name).includes(`\`${client}\``), !declared, name);
  assert.ok(current.includes(`exits \`${report.exitCode}\` (\`${report.status}\`)`));
  assert.equal(current.includes('`missing-handler-registration`'), reported('missing-handler-registration'));
  const entryRules = [...report.violations, ...report.unverifiable].map(v => v.rule).filter(rule => /^entry-.*client/.test(rule));
  assert.equal(entryRules.length > 0, report.entries.some(e => !e.reachesClient));
  for (const rule of new Set(entryRules)) assert.ok(current.includes(`\`${rule}\``), rule);
  assert.ok(JSON.parse(read('buyer/package.json')).dependencies[CORE]);
  assert.deepEqual(clientProblems(current, client), []);
  // The same check refuses a guide that weakens either half of the requirement.
  assert.deepEqual(clientProblems(`The buyer's \`${CORE}\` satisfies the client requirement. One type-only import of \`${client}\` is enough.`, client),
    ['the core is not the client', 'every module reaches the client at run time', 'a weaker client requirement']);
});

test('the example checker workflow uses the repository action pins and stays outside CI', () => {
  const example = read('docs/thin-plugin-workflow.yml'), workflows = new URL('../../.github/workflows/', import.meta.url);
  const values = (text, key) => [...text.matchAll(new RegExp(`^\\s*(?:- )?${key}: (.+)$`, 'gm'))].map(m => m[1]);
  // Each command with the folder it runs in: the step's own, else the job's default.
  const commands = text => {
    const [job, steps] = text.split(/^ +steps:\n/m), [fallback] = values(job, 'working-directory');
    return steps.split(/^ {6}- /m).filter(step => values(step, 'run').length).map(step => [values(step, 'run')[0], values(step, 'working-directory')[0] ?? fallback]);
  };
  assert.match(example, /^# EXAMPLE ONLY: /);
  // The example needs a checkout and Node only. Each pin has to be one that the stdio workflow uses.
  const pins = values(fs.readFileSync(new URL('stdio-mcp.yml', workflows), 'utf8'), 'uses');
  assert.deepEqual(values(example, 'uses').map(pin => pin.split('@')[0]), ['actions/checkout', 'actions/setup-node']);
  for (const pin of values(example, 'uses')) assert.ok(pins.includes(pin), pin);

  const row = read('../README.md').split('\n').find(line => line.startsWith('| Checker regression suite |'));
  const install = 'npm ci --ignore-scripts --no-audit --no-fund';
  const expected = [['node ../scripts/ci/sdk-input.mjs --prepare buyer', 'stdio-mcp'], [install, 'stdio-mcp'], [install, 'stdio-mcp/buyer'],
    ['npm run build', 'stdio-mcp'], [row.match(/`([^`]+)`/)[1], 'stdio-mcp']];
  assert.deepEqual(commands(example), expected);
  // The buyer's folder on the build step instead of its install is another workflow.
  const folder = '\n        working-directory: stdio-mcp/buyer';
  const moved = example.replace(folder, '').replace('- run: npm run build', `- run: npm run build${folder}`);
  assert.notDeepEqual(commands(moved), expected);

  for (const file of fs.readdirSync(workflows)) assert.ok(!fs.readFileSync(new URL(file, workflows), 'utf8').includes('thin-plugin-workflow'), file);
});

/** What is missing from, or wrong in, a description of the purchase tools' signing boundary. */
function seamProblems(text, refusal) {
  const sentences = sentencesOf(text);
  const says = (...patterns) => sentences.some(s => patterns.every(p => p.test(s)));
  const problems = names.filter(name => !text.includes(`\`${name}\``));
  if (!says(/\bclient prepares and transmits\b/, /\breads\b.*\bback independently\b/)
    || sentences.some(s => /\bclient\b.*\b(?:not|never|cannot)\b.*\btransmit/i.test(s))) problems.push('client transmission and readback');
  if (!says(/\blater\b/, /\bguarded signer\b/)) problems.push('later guarded signer');
  if (!says(/\brefuses\b/, new RegExp(`\`${refusal}\``))) problems.push('funded refusal');
  // Only the separate wallet tools may be said to open a wallet, prepare a payment or broadcast.
  if (sentences.some(s => /\bwallet open|\bopens? (?:a|the) wallet|preparePay|\bbroadcast/i.test(s) && !s.includes('`demos_*`'))) problems.push('purchase tools that transmit');
  // Any sentence about paying has to say that it is not possible.
  if (sentences.some(s => /\bfunded purchases?\b|\bpays?\b|\bpaid\b|\bpayments?\b/i.test(s) && !/\b(?:no|not|never|cannot|unavailable|refuse[sd]?)\b/i.test(s))) problems.push('a working funded purchase');
  return problems;
}

test('the signing and transmission seam keeps the purchase boundary', () => {
  const seam = guideSections().get('The signing and transmission seam');
  const [walletSeam, buyer, driver] = ['wallet-seam', 'buyer-adapter', 'engine-pay'].map(name => compact(read(`buyer/src/${name}.mjs`)));
  const refusal = walletSeam.match(/exportconstFUNDED_HOLD='(\w+)';/)[1];
  assert.deepEqual(seamProblems(seam, refusal), []);
  assert.ok(!seam.includes('@kynesyslabs/'));
  // The same check refuses the plugin-side story and a claim that funded purchases work.
  assert.ok(seamProblems(`${seam}\nWallet open, \`preparePay\` and broadcast stay in the plugin.`, refusal).includes('purchase tools that transmit'));
  for (const claim of ['A funded purchase now works.', 'The buyer can now pay for purchases with wallet funds.']) {
    assert.deepEqual(seamProblems(`${seam}\n${claim}`, refusal), ['a working funded purchase'], claim);
  }
  assert.deepEqual(seamProblems(`${seam}\nThe client does not transmit the purchase.`, refusal), ['client transmission and readback']);
  assert.deepEqual(seamProblems(`${seam}\nA funded purchase is unavailable today.`, refusal), []);
  // The refusal the guide names is still what guards every funded call in the buyer.
  const guards = [...walletSeam.matchAll(/async(\w+)\(\)\{requireFundedPurchase\(\);\}/g)].map(m => m[1]);
  assert.deepEqual(guards, ['start', 'purchase']);
  // Buy and the pay driver refuse right after reading their inputs. Only the local claim check precedes the driver.
  assert.match(buyer, /asyncbuy\(args,\{isJustOpened=false\}=\{\}\)\{const\{[^{}]+\}=purchaseInput\(args,'newPurchase'\);if\(STDIO_PURCHASE_ACTIVATION!=='testnet-tp1'\)refuse\('funded_purchase_unavailable'\);/);
  assert.match(buyer, /asyncresume\(input,\{isJustOpened=false\}=\{\}\)\{demand\(isObject\(input\)&&Reflect\.ownKeys\(input\)\.length===1&&Object\.hasOwn\(input,'purchaseId'\),'purchase_id_invalid'\);const\{purchaseId:askedId\}=input;demand\(isPurchaseId\(askedId\),'purchase_id_invalid'\);if\(STDIO_PURCHASE_ACTIVATION!=='testnet-tp1'\)refuse\('funded_purchase_unavailable'\);if\(journal\.claimMark\)awaitjournal\.claimMark\.check\(\);letview=awaitpayDriver\.resume\(\{purchaseId:askedId\},\{isJustOpened\}\);/);
  assert.match(driver, /asyncfunctionresume\(input,\{isJustOpened=false\}=\{\}\)\{constpurchaseId=resumedId\(input\);if\(STDIO_PURCHASE_ACTIVATION!=='testnet-tp1'\)refuse\('funded_purchase_unavailable'\);/);
  assert.ok(seamProblems('The plugin opens the wallet, calls `preparePay` and broadcasts.', refusal).length > names.length);
});

const CLIENT_PKG = '@kynesyslabs/dacs-client';
const checkerCli = fileURLToPath(new URL('../scripts/check-thin-plugin.mjs', import.meta.url));
const cliRun = (f) => {
  f.put('policy.json', f.config);
  const r = spawnSync(process.execPath, [checkerCli, '--root', f.root, '--config', path.join(f.root, 'policy.json')], {encoding: 'utf8'});
  return {status: r.status, report: JSON.parse(r.stdout)};
};

const EXPECTED_TERMINALS = {
  dacs_search: 'directory-search',
  dacs_get_listing: 'listing-verifier',
  dacs_buy: 'purchase-buy',
  dacs_purchase_status: 'purchase-status',
};

function assertProductionInventory(cfg) {
  const byName = Object.fromEntries(cfg.entries.map(e => [e.name, e]));
  for (const [name, term] of Object.entries(EXPECTED_TERMINALS)) {
    assert.equal(byName[name]?.terminal, term, `${name} terminal`);
  }
  assert.deepEqual(byName.dacs_buy_prepare, {name: 'dacs_buy_prepare', sameAs: 'dacs_buy'});
}

/** A self-contained fixture modeling the four buyer tools, registerDiscoveryTools, createPurchaseTools and runtime.mjs. */
function fourToolFixture(t, edits = {}) {
  const f = fixture(t);
  f.change(`node_modules/${CLIENT_PKG}/package.json`, p => {
    p.exports = {'.': './index.js', './node-wallet': './node-wallet.js'};
  });
  f.put(`node_modules/${CLIENT_PKG}/index.js`, 'export const createListingVerifier = () => ({ verify: async () => ({}) }); export const sdk = {};');
  f.put(`node_modules/${CLIENT_PKG}/node-wallet.js`, 'export const createNodeTransportOwner = () => ({ close: async () => {} });');
  f.put('buyer/src/directory.mjs', edits.directory ?? 'export function createDirectoryClient() { return { search: async () => ({}) }; }');
  f.put('buyer/src/listing.mjs', edits.listing ?? 'export function createListingVerifier() { return { getListing: async () => ({}) }; }');
  f.put('buyer/src/tools-discovery.mjs', edits.discovery ?? [
    'export function registerDiscoveryTools(server, { directoryClient, getListing, projectListing, register }) {',
    "  register('dacs_search', server, {}, args => directoryClient.search(args), {});",
    "  register('dacs_get_listing', server, {}, async args => { const req = { ...args }; return projectListing(await getListing(req), req); }, {});",
    '}',
  ].join('\n'));
  f.put('buyer/src/buyer-adapter.mjs', edits.adapter ?? [
    'export function createPurchaseTools(buyer) {',
    '  const answering = run => async args => ({ result: await run(args), isError: false });',
    '  const buy = answering(args => args.purchaseId ? buyer.resume(args) : buyer.buy(args));',
    '  return Object.freeze({ buy, status: answering(args => buyer.status(args.purchaseId)) });',
    '}',
  ].join('\n'));
  f.put('buyer/src/runtime.mjs', edits.runtime ?? [
    `import { createListingVerifier } from '${CLIENT_PKG}';`,
    `import { createNodeTransportOwner } from '${CLIENT_PKG}/node-wallet';`,
    'function createListingPort() {',
    '  async function init() { const owner = createNodeTransportOwner(); const verifier = createListingVerifier(); return { owner, verifier }; }',
    '  return Object.freeze({ ready: () => init() });',
    '}',
    'export const listingPortFor = () => createListingPort();',
    'export function createPurchaseFactory() {',
    '  const port = listingPortFor();',
    '  return Object.freeze({ get: async () => { await port.ready(); return { adapter: { buy: async () => ({}), resume: async () => ({}), status: async () => ({}) } }; } });',
    '}',
  ].join('\n'));
  f.put('buyer/src/purchase-tools.mjs', edits.purchaseTools ?? [
    `import '${CLIENT_PKG}';`,
    "import { createDirectoryClient } from './directory.mjs';",
    "import { createListingVerifier } from './listing.mjs';",
    "import { registerDiscoveryTools } from './tools-discovery.mjs';",
    'function register(name, server, schema, handler, options) { server.registerTool(name, options, handler); }',
    'export function registerPurchaseTools(server, config) {',
    '  let factory;',
    '  const directoryClient = createDirectoryClient(config);',
    '  const { getListing } = createListingVerifier({ directory: directoryClient });',
    '  const projectListing = async (result, request) => {',
    "    const { listingPortFor } = await import('./runtime.mjs');",
    '    const ready = await listingPortFor(config).ready();',
    '    return { result, request, verifier: ready.verifier };',
    '  };',
    '  const runPurchase = async call => {',
    "    const { createPurchaseFactory } = await import('./runtime.mjs');",
    '    factory ??= createPurchaseFactory(config);',
    '    const { adapter } = await factory.get();',
    '    return call(adapter);',
    '  };',
    '  const buyer = Object.freeze({',
    '    buy: coords => runPurchase(a => a.buy(coords)),',
    '    resume: input => runPurchase(a => a.resume(input)),',
    '    status: id => runPurchase(a => a.status(id)),',
    '  });',
    '  registerDiscoveryTools(server, { directoryClient, getListing, projectListing, register });',
    "  register('dacs_buy', server, {}, async args => (await import('./buyer-adapter.mjs')).createPurchaseTools(buyer).buy(args), {});",
    "  register('dacs_purchase_status', server, {}, async args => (await import('./buyer-adapter.mjs')).createPurchaseTools(buyer).status(args), {});",
    '}',
  ].join('\n'));
  f.config.forbiddenDirs = ['src/dacs/', 'src/chain.ts', 'buyer/src/protocol.mjs', 'dist/chain.js', 'dist/dacs/', 'buyer/dist/chain.js', 'buyer/dist/dacs/'];
  f.config.entries = [
    {name: 'dacs_search', terminal: 'directory-search', modules: [{file: 'buyer/src/tools-discovery.mjs', registration: 'dacs_search'}]},
    {name: 'dacs_get_listing', terminal: 'listing-verifier', modules: [{file: 'buyer/src/tools-discovery.mjs', registration: 'dacs_get_listing'}]},
    {name: 'dacs_buy_prepare', sameAs: 'dacs_buy'},
    {name: 'dacs_buy', terminal: 'purchase-buy', modules: [{file: 'buyer/src/purchase-tools.mjs', registration: 'dacs_buy'}, {file: 'buyer/src/runtime.mjs', composition: true}]},
    {name: 'dacs_purchase_status', terminal: 'purchase-status', modules: [{file: 'buyer/src/purchase-tools.mjs', registration: 'dacs_purchase_status'}, {file: 'buyer/src/runtime.mjs', composition: true}]},
  ];
  return f;
}

test('9a: node:sqlite counts as built in on every Node version, and no other unknown name does', t => {
  const f = fixture(t, "await import('node:sqlite');");
  const ok = cliRun(f);
  assert.equal(ok.status, 0, JSON.stringify(ok.report.unverifiable));
  assert.ok(ok.report.edges.some(e => e.kind === 'builtin' && e.to === 'node:sqlite'));
  assert.ok(!ok.report.unverifiable.some(u => u.rule === 'unresolved-import'));
  for (const badSpec of ['sqlite', 'node:not-a-module']) {
    const g = fixture(t, `await import('${badSpec}');`);
    const bad = cliRun(g);
    assert.equal(bad.status, 2, badSpec);
    assert.ok(bad.report.unverifiable.some(u => u.rule === 'unresolved-import'), badSpec);
  }
});

test('9b: search and Listing pass on their callback, and every other module must reach the client itself', t => {
  const f = fourToolFixture(t);
  const pass = cliRun(f);
  assert.equal(pass.status, 0, JSON.stringify({v: pass.report.violations, u: pass.report.unverifiable}));
  for (const row of pass.report.entries) {
    assert.equal(row.reachesClient, true, row.name);
    assert.equal(row.callbackReachesClient, true, row.name);
  }
  assert.deepEqual(pass.report.entries.map(e => e.terminal), ['directory-search', 'listing-verifier', 'purchase-buy', 'purchase-buy', 'purchase-status']);

  // Without terminal on dacs_search, tools-discovery.mjs must satisfy the per-module client rule.
  const noTerm = fourToolFixture(t);
  delete noTerm.config.entries[0].terminal;
  const nt = cliRun(noTerm);
  assert.equal(nt.status, 1);
  assert.deepEqual(nt.report.violations.map(v => [v.rule, v.detail]), [['entry-does-not-reach-client', 'dacs_search:buyer/src/tools-discovery.mjs']]);

  // A runtime.mjs composition root without a client import fails entry-does-not-reach-client.
  const noClient = fourToolFixture(t, {
    runtime: 'export const listingPortFor = () => ({ ready: async () => ({ verifier: {} }) }); export function createPurchaseFactory() { return { get: async () => ({ adapter: { buy() {}, resume() {}, status() {} } }) }; }',
  });
  const nc = cliRun(noClient);
  assert.equal(nc.status, 1);
  assert.ok(nc.report.violations.some(v => v.rule === 'entry-does-not-reach-client' && v.detail.includes('buyer/src/runtime.mjs')));
});

test('9c: a malformed inventory row or an unreadable handler never passes', t => {
  for (const [label, repl] of [
    ['spread', "register('dacs_buy', server, {}, ...handlers);"],
    ['missing handler', "register('dacs_buy', server, {});"],
    ['string handler', "register('dacs_buy', server, {}, 'not-a-fn', {});"],
  ]) {
    const f = fourToolFixture(t);
    const p = path.join(f.root, 'buyer/src/purchase-tools.mjs');
    f.put('buyer/src/purchase-tools.mjs', fs.readFileSync(p, 'utf8').replace("register('dacs_buy', server, {}, async args => (await import('./buyer-adapter.mjs')).createPurchaseTools(buyer).buy(args), {});", repl));
    const r = cliRun(f);
    assert.equal(r.status, 2, label);
    assert.ok(r.report.unverifiable.some(u => u.rule === 'handler-not-traceable'), label);
    assert.ok(!r.report.violations.some(v => v.rule === 'handler-does-not-reach-client'), label);
  }

  const badTerm = fourToolFixture(t); badTerm.config.entries[0].terminal = 'unknown-terminal';
  assert.equal(cliRun(badTerm).status, 2);
  assert.ok(cliRun(badTerm).report.unverifiable.some(u => u.rule === 'invalid-entry'));

  for (const [label, mod] of [
    ['extra key', {file: 'buyer/src/runtime.mjs', composition: true, extra: 1}],
    ['other path', {file: 'buyer/src/other.mjs', composition: true}],
    ['registration', {file: 'buyer/src/runtime.mjs', composition: true, registration: 'dacs_buy'}],
    ['optional', {file: 'buyer/src/runtime.mjs', composition: true, optional: true}],
  ]) {
    const f = fourToolFixture(t); f.config.entries[3].modules[1] = mod;
    const r = cliRun(f);
    assert.equal(r.status, 2, label);
    assert.ok(r.report.unverifiable.some(u => u.rule === 'invalid-entry-module'), label);
  }
  const dup = fourToolFixture(t); dup.config.entries[3].modules.push({file: 'buyer/src/runtime.mjs', composition: true});
  assert.ok(cliRun(dup).report.unverifiable.some(u => u.rule === 'invalid-entry-module'));

  const absent = fourToolFixture(t); fs.rmSync(path.join(absent.root, 'buyer/src/runtime.mjs'));
  assert.equal(cliRun(absent).status, 2);
  assert.ok(cliRun(absent).report.unverifiable.some(u => u.rule === 'missing-entry-module'));

  const compOnly = fourToolFixture(t); compOnly.config.entries[3].modules = [{file: 'buyer/src/runtime.mjs', composition: true}];
  const co = cliRun(compOnly);
  assert.equal(co.status, 1);
  assert.ok(co.report.violations.some(v => v.rule === 'missing-handler-registration' && v.detail === 'dacs_buy:composition-only'));
  assert.equal(co.report.entries.find(e => e.name === 'dacs_buy').callbackReachesClient, false);

  const valid = structuredClone(fourToolFixture(t).config);
  assertProductionInventory(valid);
  const dropped = structuredClone(valid); delete dropped.entries[0].terminal;
  assert.throws(() => assertProductionInventory(dropped));
  const swapped = structuredClone(valid); [swapped.entries[0].terminal, swapped.entries[1].terminal] = [swapped.entries[1].terminal, swapped.entries[0].terminal];
  assert.throws(() => assertProductionInventory(swapped));
});

test('10-12: missing registrations, stub callbacks, forbidden paths and primitives fail in the 4-tool fixture', t => {
  // Missing each of the four registrations fails.
  for (const name of ['dacs_search', 'dacs_get_listing', 'dacs_buy', 'dacs_purchase_status']) {
    const f = fourToolFixture(t);
    const target = ['dacs_search', 'dacs_get_listing'].includes(name) ? 'buyer/src/tools-discovery.mjs' : 'buyer/src/purchase-tools.mjs';
    const src = fs.readFileSync(path.join(f.root, target), 'utf8');
    f.put(target, src.replace(`'${name}'`, `'renamed_${name}'`));
    const r = cliRun(f);
    assert.equal(r.status, 1, name);
    assert.ok(r.report.violations.some(v => v.rule === 'missing-handler-registration' && v.detail === `${name}:${name}`), name);
    assert.equal(r.report.entries.find(e => e.name === name).callbackReachesClient, false, name);
  }

  // Test 11: stub dacs_buy beside unrelated client import fails both dacs_buy and dacs_buy_prepare.
  const synthStub = fixture(t);
  synthStub.put('src/server.ts', fs.readFileSync(path.join(synthStub.root, 'src/server.ts'), 'utf8')
    .replace("server.registerTool('dacs_buy', {}, () => sdk);", "server.registerTool('dacs_buy', {}, () => ({paid:true}));"));
  const sr = cliRun(synthStub);
  assert.equal(sr.status, 1);
  assert.ok(sr.report.violations.some(v => v.rule === 'handler-does-not-reach-client' && v.detail === 'dacs_buy'));

  // Stubs in the 4-tool fixture.
  for (const [label, from, to, expected] of [
    ['stub dacs_buy', "register('dacs_buy', server, {}, async args => (await import('./buyer-adapter.mjs')).createPurchaseTools(buyer).buy(args), {});", "register('dacs_buy', server, {}, () => ({paid:true}), {});", ['dacs_buy', 'dacs_buy_prepare']],
    ['stub directoryClient', 'const directoryClient = createDirectoryClient(config);', 'const directoryClient = { search: async () => ({}) };', ['dacs_search']],
    ['stub getListing', 'const { getListing } = createListingVerifier({ directory: directoryClient });', 'const getListing = async () => ({});', ['dacs_get_listing']],
    ['stub projectListing', "const projectListing = async (result, request) => {\n    const { listingPortFor } = await import('./runtime.mjs');\n    const ready = await listingPortFor(config).ready();\n    return { result, request, verifier: ready.verifier };\n  };", 'const projectListing = async (result) => result;', ['dacs_get_listing']],
    ['stub buy delegate', 'buy: coords => runPurchase(a => a.buy(coords)),', 'buy: async () => ({ ok: true }),', ['dacs_buy', 'dacs_buy_prepare']],
    ['stub resume delegate', 'resume: input => runPurchase(a => a.resume(input)),', 'resume: async () => ({ ok: true }),', ['dacs_buy', 'dacs_buy_prepare']],
    ['stub status delegate', 'status: id => runPurchase(a => a.status(id)),', 'status: async () => ({ ok: true }),', ['dacs_purchase_status']],
  ]) {
    const f = fourToolFixture(t);
    const p = path.join(f.root, 'buyer/src/purchase-tools.mjs');
    f.put('buyer/src/purchase-tools.mjs', fs.readFileSync(p, 'utf8').replace(from, to));
    const r = cliRun(f);
    assert.equal(r.status, 1, label);
    for (const name of expected) {
      assert.ok(r.report.violations.some(v => v.rule === 'handler-does-not-reach-client' && v.detail === name), `${label}: ${name}`);
      assert.equal(r.report.entries.find(e => e.name === name).callbackReachesClient, false, `${label}: ${name}`);
    }
  }

  // Test 10: forbidden primitive in runtime.mjs fails even with broken callback.
  const prim = fourToolFixture(t);
  prim.put('buyer/src/runtime.mjs', fs.readFileSync(path.join(prim.root, 'buyer/src/runtime.mjs'), 'utf8') + '\nexport function deriveJobId(x) { return x; }\n');
  const pr = cliRun(prim);
  assert.equal(pr.status, 1);
  assert.ok(pr.report.violations.some(v => v.rule === 'local-protocol-primitive' && v.file === 'buyer/src/runtime.mjs'));

  // Test 12: excluded buyer/src/protocol.mjs does not exist and forbidden paths fail local-dacs-module.
  assert.ok(!fs.existsSync(fileURLToPath(new URL('../buyer/src/protocol.mjs', import.meta.url))));
  for (const forbidden of ['src/dacs/x.ts', 'src/chain.ts', 'buyer/src/protocol.mjs', 'dist/chain.js', 'dist/dacs/x.js', 'buyer/dist/chain.js', 'buyer/dist/dacs/x.js']) {
    const f = fourToolFixture(t);
    f.put(forbidden, 'export const bad = 1;');
    const relRaw = path.posix.relative('buyer/src', forbidden);
    const relFromRuntime = relRaw.startsWith('.') ? relRaw : `./${relRaw}`;
    f.put('buyer/src/runtime.mjs', `import '${relFromRuntime}';\n` + fs.readFileSync(path.join(f.root, 'buyer/src/runtime.mjs'), 'utf8'));
    const r = cliRun(f);
    assert.equal(r.status, 1, forbidden);
    assert.ok(r.report.violations.some(v => v.rule === 'local-dacs-module' && v.file === forbidden), forbidden);
  }
});

test('23: a sameAs entry copies its target, malformed sameAs is invalid-entry, and plain duplicates stay refused', t => {
  const f = fourToolFixture(t);
  const ok = cliRun(f);
  assert.equal(ok.status, 0);
  const buy = ok.report.entries.find(e => e.name === 'dacs_buy');
  const prep = ok.report.entries.find(e => e.name === 'dacs_buy_prepare');
  assert.deepEqual(prep, {...buy, name: 'dacs_buy_prepare'});
  assert.ok(!ok.report.unverifiable.some(u => u.rule === 'duplicate-entry-registration'));

  for (const bad of [
    {name: 'dacs_buy_prepare', sameAs: 'absent'},
    {name: 'dacs_buy_prepare', sameAs: 'dacs_other_alias'},
    {name: 'dacs_buy_prepare', sameAs: 'dacs_buy', modules: [{file: 'buyer/src/purchase-tools.mjs', registration: 'dacs_buy'}]},
  ]) {
    const g = fourToolFixture(t);
    g.config.entries[2] = bad;
    if (bad.sameAs === 'dacs_other_alias') g.config.entries.push({name: 'dacs_other_alias', sameAs: 'dacs_buy'});
    const r = cliRun(g);
    assert.notEqual(r.status, 0, JSON.stringify(bad));
    assert.ok(r.report.unverifiable.some(u => u.rule === 'invalid-entry'), JSON.stringify(bad));
  }

  const dup = fourToolFixture(t);
  dup.config.entries[2] = {name: 'dacs_buy_prepare', modules: [{file: 'buyer/src/purchase-tools.mjs', registration: 'dacs_buy'}]};
  const dr = cliRun(dup);
  assert.equal(dr.status, 2);
  assert.ok(dr.report.unverifiable.some(u => u.rule === 'duplicate-entry-registration'));
});

test('real tree cases 9-12: all five entries pass callback proofs, and mutations on a real copy fail by exact rule and file', t => {
  const pkgRoot = fileURLToPath(new URL('../', import.meta.url));
  const checker = fileURLToPath(new URL('../scripts/check-thin-plugin.mjs', import.meta.url));
  const runOn = (root, cfgPath) => {
    const args = [checker, '--root', root, ...(cfgPath ? ['--config', cfgPath] : [])];
    const r = spawnSync(process.execPath, args, {encoding: 'utf8'});
    return {status: r.status, report: JSON.parse(r.stdout)};
  };

  // Case 9: present tree passes every entry's runtime reach and callback proof with zero inventory violations.
  const real = runOn(pkgRoot);
  assert.equal(real.report.summary.inventory.violations, 0, JSON.stringify(real.report.violations));
  assert.deepEqual(real.report.violations, []);
  for (const row of real.report.entries) {
    assert.equal(row.reachesClient, true, row.name);
    assert.equal(row.callbackReachesClient, true, row.name);
  }
  assert.deepEqual(real.report.entries.map(e => [e.name, e.terminal]), [
    ['dacs_search', 'directory-search'],
    ['dacs_get_listing', 'listing-verifier'],
    ['dacs_buy_prepare', 'purchase-buy'],
    ['dacs_buy', 'purchase-buy'],
    ['dacs_purchase_status', 'purchase-status'],
  ]);

  // Single copy of the real tree (excluding node_modules, copying referenced package folders directly).
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'p49e3-real-'));
  t.after(() => fs.rmSync(copy, {recursive: true, force: true}));
  fs.cpSync(pkgRoot, copy, {
    recursive: true,
    filter: src => !/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(path.relative(pkgRoot, src)),
  });
  const pkgDirs = new Set(real.report.edges.filter(e => e.kind === 'package').map(e => {
    const marker = 'node_modules/';
    const idx = e.to.lastIndexOf(marker);
    if (idx < 0) return null;
    const prefix = e.to.slice(0, idx + marker.length);
    const rest = e.to.slice(idx + marker.length);
    const pkg = rest.startsWith('@') ? rest.split('/').slice(0, 2).join('/') : rest.split('/')[0];
    return prefix + pkg;
  }).filter(Boolean));
  for (const relPkg of pkgDirs) {
    const srcDir = path.join(pkgRoot, relPkg);
    if (fs.existsSync(srcDir)) fs.cpSync(srcDir, path.join(copy, relPkg), {recursive: true});
  }
  const withMutated = (relFile, transform, check) => {
    const full = path.join(copy, relFile);
    const existed = fs.existsSync(full);
    const orig = existed ? fs.readFileSync(full, 'utf8') : null;
    fs.mkdirSync(path.dirname(full), {recursive: true});
    fs.writeFileSync(full, transform(orig ?? ''));
    try { check(runOn(copy)); }
    finally { if (existed) fs.writeFileSync(full, orig); else fs.rmSync(full, {force: true}); }
  };

  // Baseline copy matches real tree entry rows.
  const base = runOn(copy);
  assert.deepEqual(base.report.entries, real.report.entries);
  assert.equal(base.report.summary.inventory.violations, 0, JSON.stringify(base.report.violations));

  // Case 10: forbidden import/primitive in buyer/src/runtime.mjs and buyer/src/purchase-tools.mjs.
  for (const target of ['buyer/src/runtime.mjs', 'buyer/src/purchase-tools.mjs']) {
    withMutated('src/dacs/planted.ts', () => 'export const bad = 1;\n', () => {
      const relRaw = path.posix.relative(path.posix.dirname(target), 'src/dacs/planted.ts');
      const spec = relRaw.startsWith('.') ? relRaw : `./${relRaw}`;
      withMutated(target, s => `import '${spec}';\n${s}`, r => {
        assert.equal(r.status, 1, target);
        assert.ok(r.report.violations.some(v => v.rule === 'local-dacs-module' && v.file === 'src/dacs/planted.ts'), target);
      });
    });
    withMutated(target, s => `${s}\nexport function deriveJobId(x) { return x; }\n`, r => {
      assert.equal(r.status, 1, target);
      assert.ok(r.report.violations.some(v => v.rule === 'local-protocol-primitive' && v.file === target), target);
    });
  }

  // A canonical JSON copy planted beside the hash check and the two orderings of the real reconciliation is found.
  withMutated('buyer/src/reconcile.mjs', s => {
    const from = '  function isSameOrder(operation, receipt, slot, history, rows) {';
    assert.ok(s.includes(from));
    return s.replace(from, `  const keysOf = v => Object.keys(v).sort();\n  const encode = v => keysOf(v).map(k => JSON.stringify(k) + JSON.stringify(v[k])).join();\n${from}`);
  }, r => {
    assert.equal(r.status, 1);
    assert.deepEqual(r.report.violations.map(v => [v.rule, v.file, v.detail]), [['local-protocol-primitive', 'buyer/src/reconcile.mjs', 'canonical-json:createReconciliation']]);
  });

  // Case 11: stubbing discovery or purchase delegates on the real copy fails callback proof.
  for (const [label, file, from, to, expected] of [
    ['stub directoryClient', 'buyer/src/purchase-tools.mjs',
      'const directoryClient = createDirectoryClient({ origin: purchaseConfig.directoryOrigin, fetchImpl });',
      'const directoryClient = { search: async () => ({}) };', ['dacs_search']],
    ['stub getListing', 'buyer/src/purchase-tools.mjs',
      'const getListing = lazyListingReader(purchaseConfig, directoryClient, fetchImpl, clock);',
      'const getListing = async () => ({});', ['dacs_get_listing']],
    ['stub projectListing', 'buyer/src/server.mjs',
      'return projectBuyerListing(result, { request, activation: STDIO_PURCHASE_ACTIVATION, mode: \'keystore\', verifier: { async verify(asked) {',
      'return result; /* ', ['dacs_get_listing']],
    ['stub buy delegate', 'buyer/src/server.mjs',
      'buy: coords => whileRunning(() => runPurchase((a, isJustOpened) => a.buy(coords, { isJustOpened }), coords)),',
      'buy: async () => ({ ok: true }),', ['dacs_buy', 'dacs_buy_prepare']],
    ['stub resume delegate', 'buyer/src/server.mjs',
      'resume: input => whileRunning(() => runPurchase((a, isJustOpened) => a.resume(input, { isJustOpened }), input)),',
      'resume: async () => ({ ok: true }),', ['dacs_buy', 'dacs_buy_prepare']],
    ['stub status delegate', 'buyer/src/server.mjs',
      'return view.verified === true ? view : await coldStatus(id);',
      'return saved;', ['dacs_purchase_status']],
  ]) {
    if (label === 'stub projectListing') {
      withMutated(file, s => s.replace(/const projectListing = async \(result, request\) => \{[\s\S]*?\n {2}\};/, 'const projectListing = async result => result;'), r => {
        assert.equal(r.status, 1, label);
        for (const name of expected) {
          assert.ok(r.report.violations.some(v => v.rule === 'handler-does-not-reach-client' && v.detail === name), `${label}: ${name}`);
          assert.equal(r.report.entries.find(e => e.name === name).callbackReachesClient, false, `${label}: ${name}`);
        }
      });
      continue;
    }
    if (label === 'stub status delegate') {
      withMutated(file, s => s.replace(/const status = async id => \{[\s\S]*?\n {2}\};/, 'const status = async () => ({ ok: true });'), r => {
        assert.equal(r.status, 1, label);
        for (const name of expected) {
          assert.ok(r.report.violations.some(v => v.rule === 'handler-does-not-reach-client' && v.detail === name), `${label}: ${name}`);
          assert.equal(r.report.entries.find(e => e.name === name).callbackReachesClient, false, `${label}: ${name}`);
        }
      });
      continue;
    }
    withMutated(file, s => {
      assert.ok(s.includes(from), `pattern missing for ${label}`);
      return s.replace(from, to);
    }, r => {
      assert.equal(r.status, 1, label);
      for (const name of expected) {
        assert.ok(r.report.violations.some(v => v.rule === 'handler-does-not-reach-client' && v.detail === name), `${label}: ${name}`);
        assert.equal(r.report.entries.find(e => e.name === name).callbackReachesClient, false, `${label}: ${name}`);
      }
    });
  }

  // Case 12: excluded buyer/src/protocol.mjs is absent and every forbidden path fails local-dacs-module.
  assert.ok(!fs.existsSync(path.join(pkgRoot, 'buyer/src/protocol.mjs')));
  for (const forbidden of ['src/chain.ts', 'buyer/src/protocol.mjs', 'dist/chain.js', 'dist/dacs/x.js', 'buyer/dist/chain.js', 'buyer/dist/dacs/x.js']) {
    const runCheck = () => {
      const relRaw = path.posix.relative('buyer/src', forbidden);
      const spec = relRaw.startsWith('.') ? relRaw : `./${relRaw}`;
      withMutated('buyer/src/runtime.mjs', s => `import '${spec}';\n${s}`, r => {
        assert.equal(r.status, 1, forbidden);
        assert.ok(r.report.violations.some(v => v.rule === 'local-dacs-module' && v.file === forbidden), forbidden);
      });
    };
    if (fs.existsSync(path.join(copy, forbidden))) runCheck();
    else withMutated(forbidden, () => 'export const bad = 1;\n', runCheck);
  }
  assert.deepEqual(runOn(copy).report.entries, real.report.entries);
});
