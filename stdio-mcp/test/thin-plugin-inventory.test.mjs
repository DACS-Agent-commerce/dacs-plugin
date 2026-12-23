import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {fixture, integrityOf} from './thin-plugin-fixture.mjs';

const config = JSON.parse(fs.readFileSync(new URL('../scripts/thin-plugin.config.json', import.meta.url), 'utf8'));
const names = ['dacs_search', 'dacs_get_listing', 'dacs_buy_prepare', 'dacs_buy', 'dacs_purchase_status'];
const families = ['canonical-json', 'artifact-crypto', 'job-id', 'agreement-hash', 'payment-state', 'execution-readback'];
// The approved core candidate, copied from the owner's record rather than read from a manifest or lock.
const CORE = '@kynesyslabs/dacs';
// Only the version comes from the lock, so the fixtures follow it. The digests below stay independent of it.
const CORE_VERSION = JSON.parse(fs.readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')).packages[`node_modules/${CORE}`].version;
const CORE_INTEGRITY = 'sha512-e4xoj0zMvTdg9QHUOKj0uYz5cAbAiX22jtcOtYNbitLxkI9wb4EyB3vJWyj2H9lttk/GfbN8GVmMgqGDabL3AA==';
// The other two archives of the same approved SDK build.
const CLIENT_PIN = {name: '@kynesyslabs/dacs-client', integrity: 'sha512-tIfghDq7GkreP4cKjQ0k+pqQalNyrzcB+HxbPHQZfS9Hyer+0vg4NHNAWKtB2cb4S//1+4FmRWUMrt+s/ttysQ=='};
const NODE_PIN = {name: '@kynesyslabs/dacs-node', integrity: 'sha512-4HjyJITNEJq7PtQfSQSzDhYrEtzD8ulPE9uPUsxbfEPcD4EzYpNKUa0eU564OzY2p1lR505W02mDwp6zRuRI8A=='};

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

test('the inventory keeps all five entries, each on the required server module', () => {
  assert.deepEqual(config.entries.map(e => e.name), names);
  for (const entry of config.entries) {
    const required = entry.modules.filter(m => !m.optional);
    assert.deepEqual(required, [{file: 'src/server.ts', registration: entry.name}], entry.name);
    assert.ok(entry.modules.filter(m => m.optional).every(m => m.file.startsWith('buyer/')), entry.name);
  }
  for (const entry of config.entries) {
    const optional = entry.modules.filter(module => module.optional).map(module => module.file);
    const discovery = ['dacs_search', 'dacs_get_listing'].includes(entry.name);
    const file = discovery ? 'buyer/src/tools-discovery.mjs' : 'buyer/src/server.mjs';
    assert.deepEqual(optional, entry.name === 'dacs_buy_prepare' ? [] : [file]);
  }
  const pairs = config.entries.flatMap(e => e.modules.map(m => `${m.file}:${m.registration}`));
  assert.equal(new Set(pairs).size, pairs.length);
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

// Stays red until the Claude Code entry registers the purchase tools from the client.
test('the checker over the stdio tree exits 1 and names each entry\'s missing registration', () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/check-thin-plugin.mjs', import.meta.url))], {encoding: 'utf8'});
  assert.equal(r.status, 1);
  const report = JSON.parse(r.stdout);
  assert.equal(report.status, 'violation');
  const missing = report.violations.filter(v => v.rule === 'missing-handler-registration').map(v => v.detail);
  assert.deepEqual(missing, names.map(n => `${n}:${n}`));
});
