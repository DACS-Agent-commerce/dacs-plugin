import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

// These tests are about the oldest Node the read-only tools support. On any other version the whole file fails.
assert.match(process.version, /^v20\.19\.\d+$/, 'runtime-floor.test.mjs needs Node 20.19');

const buyer = fileURLToPath(new URL('../..', import.meta.url));
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const load = () => import('../../src/runtime-floor.mjs');

const admitted = ['22.13.0', '22.13.1', '22.23.3', '22.100.0', '23.4.0', '23.11.1', '24.0.0', '24.15.0', '25.0.0', '100.0.0'];
const refused = ['0.12.0', '18.0.0', '20.19.0', '21.20.0', '22.0.0', '22.12.0', '22.12.9', '23.0.0', '23.3.0', '23.3.9'];
const malformed = ['', 'v', '22', '22.13', '22.13.0.1234', '22.13.0-rc.1', 'vv22.13.0', ' 22.13.0', '22.x.0', 'latest', null, 24];

function refuses(run, version) {
  assert.throws(run, error => {
    assert.equal(error.code, 'runtime_unsupported');
    assert.ok(error.message.includes(String(version)), error.message);
    return true;
  }, `admitted ${version}`);
}

test('purchases run from Node 22.13 and from 23.4, and on no version between or below', async () => {
  const {PURCHASE_NODE_RANGE, purchaseRuntimeSupported, requirePurchaseRuntime} = await load();
  assert.equal(PURCHASE_NODE_RANGE, '^22.13.0 || >=23.4.0');
  for (const version of admitted.flatMap(plain => [plain, 'v' + plain])) {
    assert.equal(purchaseRuntimeSupported(version), true, version);
    assert.equal(requirePurchaseRuntime(version), undefined);
  }
  for (const version of refused.flatMap(plain => [plain, 'v' + plain])) {
    assert.equal(purchaseRuntimeSupported(version), false, version);
    refuses(() => requirePurchaseRuntime(version), version);
  }
});

test('text that is not a Node release version is refused', async () => {
  const {purchaseRuntimeSupported, requirePurchaseRuntime} = await load();
  for (const version of malformed) {
    assert.equal(purchaseRuntimeSupported(version), false, String(version));
    refuses(() => requirePurchaseRuntime(version), version);
  }
});

test('without an argument the check refuses the running Node 20.19 and names it', async () => {
  const {purchaseRuntimeSupported, requirePurchaseRuntime} = await load();
  assert.equal(purchaseRuntimeSupported(), false);
  refuses(() => requirePurchaseRuntime(), process.versions.node);
});

test('the packed buyer installs on Node 20.19 and its floor loads there without another module', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'buyer-floor-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const [{filename}] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--offline', '--pack-destination', dir],
    {cwd: buyer, encoding: 'utf8', timeout: 60_000}));
  execFileSync('tar', ['-xzf', filename], {cwd: dir, timeout: 30_000});

  const engines = {node: '^20.19.0 || >=22.12.0'};
  assert.deepEqual(readJson(join(dir, 'package/package.json')).engines, engines);
  assert.deepEqual(readJson(join(buyer, 'package-lock.json')).packages[''].engines, engines);

  // Nothing is installed next to the unpacked files.
  const {requirePurchaseRuntime} = await import(pathToFileURL(join(dir, 'package/src/runtime-floor.mjs')).href);
  refuses(() => requirePurchaseRuntime(), process.versions.node);
  assert.doesNotMatch(readFileSync(join(buyer, 'src/runtime-floor.mjs'), 'utf8'), /\bimport\b|\bfrom\s*['"]/);
});
