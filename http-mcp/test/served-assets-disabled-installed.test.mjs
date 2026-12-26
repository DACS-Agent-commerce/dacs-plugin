import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CANDIDATE_DIR_ENV, readCandidate } from '../scripts/candidate-archives.mjs';
import { PACKAGE_ROOT, runPackageCheck } from '../scripts/check-embedded-wallet-package.mjs';

test('the installed disabled package check closes the graph and reports the SDK binding against the prepared candidate', { timeout: 540_000 }, async () => {
  const { archiveDir } = readCandidate(process.env[CANDIDATE_DIR_ENV], join(PACKAGE_ROOT, '..'));
  const { archives } = JSON.parse(readFileSync(join(archiveDir, 'MANIFEST.json')));
  const records = archives.map(a => [a.package, a.version, a.integrity]).sort();
  const expected = createHash('sha256').update(JSON.stringify(records)).digest('hex');
  const { status, results, summary } = await runPackageCheck({ packageRoot: PACKAGE_ROOT });
  assert.equal(status, 'pass', JSON.stringify(results.filter(r => !r.ok)));
  for (const name of ['served graph (disabled) is closed and equals the artifact', 'graph is bound to the plugin revision and the SDK manifest']) {
    assert.deepEqual(results.filter(r => r.name === name).map(r => r.ok), [true], name);
  }
  assert.equal(summary.sdkLockDigest, expected);
});
