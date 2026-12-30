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
const CORE_INTEGRITY = 'sha512-D690zk+jGlSg7yqQnRSznTfsV7Cq0PpBRghDlZowkr7bDFUh3RnE+X249ueL9WSHCBHCHaSg0T90vlcYDJ3K2Q==';
// The other two archives of the same approved SDK build.
const CLIENT_PIN = {name: '@kynesyslabs/dacs-client', integrity: 'sha512-8tc2Tc9C9/R8HQJV+QdZzNjEg1Ydw6/9a8QSmdlvt9Ebi+NZD48x+v9qg0S9N+PK7mEXTLr/2BEhpYEEIZPqRg=='};
const NODE_PIN = {name: '@kynesyslabs/dacs-node', integrity: 'sha512-bxcRgE1bP0OdrnI82GCtBcXdwpB8VUSS6S9eNhFmub/mp+lOkkF5pTjhXnvJ0qq2+ms0Es1OMPw4C2omcYNKWg=='};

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

test('the inventory keeps all five entries on their registration modules and keeps src/server.ts in scanOnlyRoots', () => {
  assert.deepEqual(config.entries.map(e => e.name), names);
  assert.deepEqual(config.scanOnlyRoots, ['src/server.ts']);
  const byName = Object.fromEntries(config.entries.map(e => [e.name, e]));
  for (const name of ['dacs_search', 'dacs_get_listing']) {
    assert.deepEqual(byName[name], {name, modules: [{file: 'buyer/src/tools-discovery.mjs', registration: name}]});
  }
  for (const name of ['dacs_buy', 'dacs_purchase_status']) {
    assert.deepEqual(byName[name], {name, modules: [{file: 'buyer/src/server.mjs', registration: name}]});
  }
  assert.deepEqual(byName.dacs_buy_prepare, {name: 'dacs_buy_prepare', sameAs: 'dacs_buy'});
  const pairs = config.entries.flatMap(e => (e.modules ?? []).map(m => `${m.file}:${m.registration}`));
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
  assert.ok(config.forbiddenDirs.includes('src/dacs/'));
});

test('the inventory keeps all six primitive families', () => {
  assert.deepEqual(config.primitives.map(p => p.id), families);
  for (const p of config.primitives) assert.ok(p.names.length > 0, p.id);
  assert.deepEqual(config.primitives.find(p => p.id === 'execution-readback').references, ['getTxByHash']);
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
  assert.deepEqual(report.violations.filter(v => v.rule === 'local-dacs-module'), []);
  assert.deepEqual(report.waivers.filter(w => w.file === 'src/canonical.ts').map(w => w.primitive), ['canonical-json']);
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
  assert.match(buyer, /asyncresume\(input,\{isJustOpened=false\}=\{\}\)\{if\(journal\.claimMark\)awaitjournal\.claimMark\.check\(\);letview=awaitpayDriver\.resume\(input,\{isJustOpened\}\);/);
  assert.match(driver, /asyncfunctionresume\(input,\{isJustOpened=false\}=\{\}\)\{constpurchaseId=resumedId\(input\);if\(STDIO_PURCHASE_ACTIVATION!=='testnet-tp1'\)refuse\('funded_purchase_unavailable'\);/);
  assert.ok(seamProblems('The plugin opens the wallet, calls `preparePay` and broadcasts.', refusal).length > names.length);
});
