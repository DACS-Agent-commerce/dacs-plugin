import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runContainerCheck } from '../scripts/check-embedded-wallet-container.mjs';
import { PACKAGE_ROOT, sha256 } from '../scripts/check-embedded-wallet-package.mjs';
import { assetsFor } from '../scripts/served-graph.mjs';
import { withServedBin } from './helpers/served-bin.mjs';

test('the container report and served files use the same private snapshot', async t => {
  const work = mkdtempSync(join(tmpdir(), 'container-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const root = mkdtempSync(join(work, 'served-'));
  const packageRoot = mkdtempSync(join(work, 'expected-'));
  for (const path of ['bin', 'src', 'public', 'package.json']) {
    cpSync(join(PACKAGE_ROOT, path), join(root, path), { recursive: true });
    if (path === 'public' || path === 'package.json') cpSync(join(root, path), join(packageRoot, path), { recursive: true });
  }
  symlinkSync(join(PACKAGE_ROOT, 'node_modules'), join(work, 'node_modules'), 'junction');
  const expected = assetsFor('disabled').map(({ packedPath: path }) => {
    const bytes = readFileSync(join(packageRoot, path));
    return { path, bytes: bytes.length, sha256: sha256(bytes) };
  });
  const limits = 'public/portal/seller-session-limits.mjs';
  const original = readFileSync(join(packageRoot, limits));
  await withServedBin({ root, work, signal: t.signal }, async origin => {
    async function run(edit) {
      const snapshots = [];
      const events = [];
      const report = await runContainerCheck({
        origin, packageRoot, onResult: r => events.push(r),
        async afterSnapshot({ frozenRoot, sourceFiles }) {
          snapshots.push(frozenRoot);
          await setImmediate();
          assert.ok(!events.some(r => r.name.includes('/health')));
          assert.deepEqual(readFileSync(join(frozenRoot, limits)), original);
          edit?.(sourceFiles);
        },
      });
      assert.equal(snapshots.length, 1);
      assert.equal(existsSync(snapshots[0]), false);
      return report;
    }
    const failures = report => report.results.filter(r => !r.ok).map(r => r.detail);
    const clean = await run();
    assert.equal(clean.status, 'pass', JSON.stringify(failures(clean)));
    assert.deepEqual(clean.expectedAssets, expected);
    for (const path of ['public/portal/embedded-wallet/ui.mjs', limits]) {
      const file = join(root, path);
      const bytes = readFileSync(file);
      const changed = Buffer.from(bytes);
      if (path === limits) changed[changed.indexOf(' ')] = 9;
      else changed[3] ^= 1;
      writeFileSync(file, changed);
      const report = await run();
      writeFileSync(file, bytes);
      assert.equal(report.status, 'fail');
      const url = path.replace('public/portal/', '/portal/assets/');
      assert.deepEqual(failures(report), [`asset_bytes_differ ${url} body sha256 ${sha256(changed)} != ${sha256(bytes)}`]);
    }
    const rejected = await run(() => { throw new Error('snapshot callback complete'); });
    assert.equal(rejected.status, 'fail');
    assert.deepEqual(failures(rejected), ['snapshot callback complete']);
    const late = await run(files => {
      files.get(limits)[0] ^= 1;
      writeFileSync(join(packageRoot, limits), files.get(limits));
    });
    assert.equal(late.status, 'pass', JSON.stringify(failures(late)));
    assert.deepEqual(late.expectedAssets, expected);
    rmSync(join(packageRoot, limits));
    const missing = await runContainerCheck({ origin, packageRoot });
    assert.equal(missing.status, 'fail');
    assert.deepEqual(failures(missing), ['asset_missing: ' + limits]);
  });
});
