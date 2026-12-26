import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { compareText } from '../public-gate/gate.mjs';
import { candidateArchiveName, neededSdkArchiveRecords } from './sdk-input.mjs';

/**
 * Adds the SDK archives that the locks of one preparation name to an npm cache, one `npm cache add` per archive.
 * Usage: node scripts/ci/seed-sdk-cache.mjs <preparation> <archive directory> <npm cache>
 * Exits non-zero, before any npm call, when the locks miss an SDK package or the directory misses its archive, and on the first failed npm call.
 */
const SDK_PACKAGES = ['dacs', 'dacs-client', 'dacs-node', 'demosdk'].map((name) => `@kynesyslabs/${name}`);

const [prepare, archives, cache] = process.argv.slice(2);
if (!prepare || !archives || !cache) throw new Error('usage: seed-sdk-cache.mjs <preparation> <archive directory> <npm cache>');

const records = await neededSdkArchiveRecords({ prepare });
if (prepare === 'buyer') records.sort((a, b) => compareText(a.name, b.name));
const unnamed = SDK_PACKAGES.filter((name) => !records.some((record) => record.name === name));
if (unnamed.length > 0) throw new Error(`the ${prepare} locks have no registry record of ${unnamed.join(', ')}`);
const files = [...new Set(records.map(candidateArchiveName))].map((name) => path.join(path.resolve(archives), name));
for (const file of files) if (!existsSync(file)) throw new Error(`missing SDK archive: ${file}`);
for (const file of files) {
  const { status, signal, error } = spawnSync('npm', ['cache', 'add', file, '--cache', path.resolve(cache)], { stdio: 'inherit' });
  if (error || status !== 0) throw new Error(`npm cache add ${file}: ${error?.message ?? signal ?? `exit ${status}`}`);
}
