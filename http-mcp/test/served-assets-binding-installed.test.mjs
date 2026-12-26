import assert from 'node:assert/strict';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { installedCopies } from './helpers/installed-copy.mjs';
import { fileURLToPath } from 'node:url';
import { lockedClosure, readCandidate } from '../scripts/candidate-archives.mjs';
import { makeCandidateFixture, sha512 } from './helpers/candidate-fixture.mjs';

test('the locked closure requires the candidate manifest to match the SDK client integrity', (t) => {
  const { work, archiveDir, lock, manifest } = makeCandidateFixture();
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const closure = () => lockedClosure(lock, readCandidate(archiveDir, repo));
  const client = manifest.archives.find((entry) => entry.package === '@kynesyslabs/dacs-client');
  const key = `${client.package}@${client.version}`;
  assert.equal(closure().get(key).integrity, client.integrity);

  client.integrity = sha512('another client archive');
  writeFileSync(join(archiveDir, 'MANIFEST.json'), JSON.stringify(manifest));
  assert.throws(closure, { message: '@kynesyslabs/dacs-client in the lockfile differs from the candidate manifest' });
});

test('installed health binds the plugin, SDK entry and full lock digest before cleanup', { timeout: 540_000 }, async t => {
  const report = await installedCopies(t, async boot => {
    function replace(path, from, to) {
      const source = readFileSync(path, 'utf8');
      assert.ok(source.includes(from));
      writeFileSync(path, source.replace(from, to));
    }
    const checks = [
      [({ root }) => replace(join(root, 'src/mcp/server.mjs'), "version: '1.0.0'", "version: '1.0.1'"),
        /^server\.version differs from package\.json$/],
      [({ project, copy }) => {
        const client = 'node_modules/@kynesyslabs/dacs-client';
        cpSync(join(project, client), join(copy, client), { recursive: true });
        replace(join(copy, client, 'src/dacs/listing.mjs'), 'version: DACS_SDK_VERSION,', "version: '0.0.0',");
      }, /^no candidate entry for the reported SDK$/],
      [({ lock }) => { lock.packages['node_modules/@kynesyslabs/dacs-node'].integrity = sha512('alternate archive'); },
        /^SDK lock digest [0-9a-f]{64} differs from candidate [0-9a-f]{64}$/],
    ];
    for (const [edit, expected] of checks) {
      const failures = await boot(edit);
      assert.deepEqual(failures.map(r => r.name), ['graph is bound to the plugin revision and the SDK manifest'], JSON.stringify(failures));
      const [code, ...details] = failures[0].detail.split(': ');
      assert.equal(code, 'graph_binding_mismatch');
      assert.equal(details.length, 1);
      assert.match(details[0], expected);
    }
  }, { rejectCallback: true });
  assert.equal(report.status, 'fail');
  assert.deepEqual(report.results.filter(r => !r.ok), [{ name: 'package/install/boot', ok: false, detail: 'install callback complete' }]);
  assert.ok(!report.results.some(r => r.name.startsWith('installed bin boots')));
});
