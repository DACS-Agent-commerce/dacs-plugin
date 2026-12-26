import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { PACKAGE_ROOT, RUNTIME_MANIFEST_ASSET, expectedMime, readSourceFiles, writeFrozenRoot } from '../scripts/check-embedded-wallet-package.mjs';
import { assetsFor, expectedBytes, importsOf, qualifyServedGraph } from '../scripts/served-graph.mjs';

const portal = 'public/portal/';
const entryUrl = '/portal/purchase/package-check';
const hooksPath = 'src/portal/intent-hooks.mjs';
const descriptors = assetsFor('enabled');
const intent = descriptors.filter(d => d.mode === 'intent-on');
const hooked = descriptors.filter(d => d.transform === 'intent-hook');

async function fixture(t, change) {
  const work = mkdtempSync(join(tmpdir(), 'intent-graph-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const files = readSourceFiles(PACKAGE_ROOT);
  files.set(hooksPath, readFileSync(join(PACKAGE_ROOT, hooksPath)));
  change?.(files);
  const frozenRoot = writeFrozenRoot(files, join(work, 'expected'));
  const served = writeFrozenRoot(files, join(work, 'served'));
  const hooks = await import(pathToFileURL(join(frozenRoot, hooksPath)));
  const independent = await import(pathToFileURL(join(served, hooksPath)));
  const bodies = independent.applyIntentHooks(join(served, portal));
  const options = { configuration: 'enabled', frozenRoot, hooks, entryUrl };
  const raw = d => readFileSync(join(served, d.packedPath));
  const transformed = d => bodies.get(d.packedPath.slice(portal.length)).body;
  async function check(target, edit, code, configuration = 'enabled', omit = false) {
    const findings = await qualifyServedGraph({
      ...options, configuration,
      descriptors: assetsFor(configuration).filter(d => !omit || d !== target),
      fetchAsset({ servedUrl }) {
        const d = descriptors.find(item => item.servedUrl === servedUrl);
        const body = configuration === 'enabled' && hooked.includes(d) ? transformed(d) : raw(d);
        const answer = { body, status: 200, contentType: expectedMime(d.packedPath), nosniff: 'nosniff' };
        return d === target ? edit(answer) : answer;
      },
    });
    assert.deepEqual(findings.map(f => [f.code, f.asset]), code ? [[code, target.servedUrl]] : [], JSON.stringify(findings));
  }
  return { check, options, raw, transformed };
}

test('the enabled graph covers the seven intent modules and their served bytes', async t => {
  const { check } = await fixture(t);
  assert.deepEqual(intent.map(d => d.packedPath).sort(),
    ['create-stage', 'effect-context', 'gate', 'intent', 'signature-journal', 'start-flow', 'start'].map(name => 'public/portal-intent/' + name + '.mjs'));
  await check();
  for (const d of intent) {
    await t.test(d.packedPath + ' served body removed', () => check(d, () => ({ status: 404 }), 'asset_missing'));
    await t.test(d.packedPath + ' one byte altered', () => check(d, r => {
      r.body[r.body.length - 1] ^= 1;
      return r;
    }, 'asset_bytes_differ'));
    await t.test(d.packedPath + ' descriptor omitted', () => check(d, r => r, 'asset_undeclared', 'enabled', true));
  }
});

test('each intent insertion matches the frozen hooks and each configuration selects its own bytes', async t => {
  const { check, options, raw, transformed } = await fixture(t);
  assert.equal(hooked.length, 4);
  for (const d of hooked) {
    const served = transformed(d);
    assert.deepEqual(expectedBytes(d, options), served);
    await check(d, r => ({ ...r, body: raw(d) }), 'asset_transform_unexpected');
    await check(d, r => ({ ...r, body: served }), 'asset_transform_unexpected', 'disabled');
    for (const hook of options.hooks.INTENT_HOOKS.filter(h => portal + h.asset === d.packedPath)) {
      await t.test(hook.name, () => {
        const body = Buffer.from(served);
        const start = body.indexOf(hook.replacement);
        assert.ok(start >= 0);
        const offset = [...hook.replacement].findIndex((c, i) => c !== hook.anchor[i]);
        assert.ok(offset >= 0);
        body[start + offset] ^= 1;
        return check(d, r => ({ ...r, body }), 'asset_hook_mismatch');
      });
    }
  }
});

const stageUrl = '/portal/assets/intent/create-stage.mjs';
const browserImport = "import('/portal/assets/embedded-wallet/bounded-http.mjs')";
const nodePath = '../portal/embedded-wallet/bounded-http.mjs';

test('the creation stage limits Node alternatives to three wallet modules', () => {
  const extra = '../portal/embedded-wallet/ui.mjs';
  const js = `inBrowser ? import('/portal/assets/embedded-wallet/ui.mjs') : import('${extra}')`;
  assert.throws(() => importsOf(js, stageUrl, 'js'), { code: 'asset_path_escape', asset: extra });
});

test('the wallet import pairs belong to the creation stage alone', () => {
  const js = `inBrowser ? ${browserImport} : import('${nodePath}')`;
  assert.throws(() => importsOf(js, '/portal/assets/intent/start.mjs', 'js'), { code: 'asset_path_escape', asset: nodePath });
});

test('a Node alternative requires the adjacent browser import of the same module', () => {
  for (const js of [
    `import('${nodePath}')`,
    `inBrowser ? import('/portal/assets/embedded-wallet/canonical-value.mjs') : import('${nodePath}')`,
    `inBrowser ? '/portal/assets/embedded-wallet/bounded-http.mjs' : import('${nodePath}')`,
    `${browserImport}; import('${nodePath}')`,
  ]) {
    assert.throws(() => importsOf(js, stageUrl, 'js'), { code: 'asset_path_escape', asset: nodePath });
  }
});

test('static wallet imports in the creation stage follow the path check', () => {
  const js = `${browserImport}; import '${nodePath}'`;
  assert.throws(() => importsOf(js, stageUrl, 'js'), { code: 'asset_path_escape', asset: nodePath });
});

test('enabled comparisons require a hook function before requesting assets', async t => {
  const { options } = await fixture(t);
  const error = { name: 'TypeError', message: 'enabled configuration requires hooks.applyIntentHooks' };
  const fetchAsset = t.mock.fn();
  const { configuration, frozenRoot } = options;
  const input = { configuration, frozenRoot, entryUrl, fetchAsset };
  await assert.rejects(qualifyServedGraph(input), error);
  assert.equal(fetchAsset.mock.callCount(), 0);
  assert.throws(() => expectedBytes(hooked[0], input), error);
});

test('the disabled graph compares raw bytes and visits later assets when hook anchors are absent', async t => {
  const { options, raw } = await fixture(t);
  const script = hooked.find(d => d.packedPath === portal + 'portal.js');
  const ui = descriptors.find(d => d.packedPath === portal + 'embedded-wallet/ui.mjs');
  const hook = options.hooks.INTENT_HOOKS.find(h => portal + h.asset === script.packedPath);
  const hooks = { applyIntentHooks: root => options.hooks.applyIntentHooks(root, [{ ...hook, anchor: 'alternate anchor' }]) };
  const findings = await qualifyServedGraph({
    ...options, configuration: 'disabled', hooks,
    fetchAsset(d) {
      if (d === ui) return { status: 404 };
      const body = raw(d);
      if (d === script) body[body.length - 1] ^= 1;
      return { status: 200, body, contentType: expectedMime(d.packedPath), nosniff: 'nosniff' };
    },
  });
  assert.deepEqual(findings.map(f => [f.code, f.asset]), [
    ['asset_bytes_differ', script.servedUrl],
    ['asset_missing', ui.servedUrl],
  ]);
});

test('the UI response has the expected header and file revision', async t => {
  const { check } = await fixture(t);
  const ui = descriptors.find(d => d.packedPath === portal + 'embedded-wallet/ui.mjs');
  await check(ui, r => ({ ...r, nosniff: '' }), 'asset_response_invalid', 'disabled');
  await check(ui, r => ({ ...r, body: Buffer.concat([r.body, Buffer.from('\n// alternate revision\n')]) }), 'asset_bytes_differ', 'disabled');
});

test('matching runtime copies use the pinned SDK version', async t => {
  const { check } = await fixture(t, files => {
    const manifest = JSON.parse(files.get(RUNTIME_MANIFEST_ASSET));
    manifest.sdk.version = '0.0.0';
    files.set(RUNTIME_MANIFEST_ASSET, Buffer.from(JSON.stringify(manifest)));
  });
  await check(descriptors.find(d => d.packedPath === RUNTIME_MANIFEST_ASSET), r => r, 'runtime_graph', 'disabled');
});
