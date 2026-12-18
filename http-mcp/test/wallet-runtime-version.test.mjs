import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

test("the embedded browser runtime is bound to its manifest version: runtime-manifest.json's sdk.version, the shipped runtime chunks and every runtime label in the wallet sources agree; the server's own demosdk dependency is not part of the check", () => {
  const root = new URL('../public/portal/embedded-wallet/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('runtime-manifest.json', root)));
  const version = manifest.sdk.version;
  assert.ok(manifest.runtimeLabel.includes(version));
  assert.ok(manifest.shippedPackages.includes(manifest.sdk.name + '@' + version));
  for (const { path, sha256 } of manifest.files) {
    assert.equal(createHash('sha256').update(readFileSync(new URL(path, root))).digest('hex'), sha256);
  }
  for (const path of ['sdk-provider.mjs', '../../../src/portal/wallet-rpc.mjs']) {
    const labels = readFileSync(new URL(path, root), 'utf8').match(/\b4\.\d+\.\d+\b/g);
    assert.deepEqual(new Set(labels), new Set([version]));
  }
});
