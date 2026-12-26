import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CANDIDATE_DIR_ENV, readCandidate } from '../../scripts/candidate-archives.mjs';
import { PACKAGE_ROOT, runInstalledBoot, runPackageCheck } from '../../scripts/check-embedded-wallet-package.mjs';

export async function installedCopies(t, exercise, { rejectCallback = false } = {}) {
  const candidate = readCandidate(process.env[CANDIDATE_DIR_ENV], join(PACKAGE_ROOT, '..'));
  const events = [];
  let calls = 0;
  let callbackError;
  const report = await runPackageCheck({
    onResult: result => events.push(result),
    async afterInstall({ installedRoot, project, work, frozenRoot, tarFiles }) {
      calls++;
      try {
        assert.equal(events.at(-1).name, 'installed package has no wallet-build directory');
        assert.ok(events.some(r => r.ok && r.name === 'installed packages equal the candidate manifest and the frozen lockfile by integrity'));
        assert.ok(!events.some(r => r.name.startsWith('installed bin boots')));
        assert.deepEqual(readFileSync(join(frozenRoot, 'package.json')), tarFiles.get('package.json'));
        const original = JSON.parse(readFileSync(join(project, 'package-lock.json')));
        async function boot(edit) {
          // A child project resolves unchanged dependencies from the offline install.
          const copy = mkdtempSync(join(project, 'copy-'));
          const root = join(copy, 'plugin');
          cpSync(installedRoot, root, { recursive: true });
          const lock = structuredClone(original);
          edit({ root, copy, project, lock });
          const results = [];
          await runInstalledBoot({
            installedRoot: root, project: copy, work, frozenRoot, configuration: 'disabled',
            lock, candidate, signal: t.signal, add: (name, ok, detail) => results.push({ name, ok, detail }),
          });
          assert.ok(results.some(r => r.name === 'SIGTERM shutdown exits 0 within 15s' && r.ok));
          return results.filter(r => !r.ok);
        }
        await exercise(boot, { root: installedRoot, work, frozenRoot, signal: t.signal });
      } catch (error) {
        callbackError = error;
        throw error;
      }
      if (rejectCallback) throw new Error('install callback complete');
    },
  });
  if (callbackError) throw callbackError;
  assert.equal(calls, 1, JSON.stringify(report.results.filter(r => !r.ok)));
  assert.equal(existsSync(report.summary.workDir), false);
  assert.deepEqual(events, report.results);
  return report;
}
