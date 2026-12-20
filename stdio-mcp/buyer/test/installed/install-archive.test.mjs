// Runs only after installation, through `npm run test:buyer:installed`. It needs the approved core
// archive in DACS_BUYER_CANDIDATE_DIR and the installed buyer root; a missing input fails the run.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

// The approved core candidate, copied from the owner's record rather than read from the manifest or lock.
const CORE = Object.freeze({
  name: '@kynesyslabs/dacs',
  archive: 'kynesyslabs-dacs-0.1.0-alpha.0.tgz',
  integrity: 'sha512-BIEtkAJkG53JcAlvPQMdBaYAt7KjXM3eIKdZmeo775Xe0h/uOYn3Jv7Ref56BuRONX3neanAgCeNYTgcPequQw==',
});
const TAR_TIMEOUT_MS = 60_000;
const installed = fileURLToPath(new URL(`../../node_modules/${CORE.name}`, import.meta.url));

/** Relative path → sha256 of every regular file under a directory. */
function fileDigests(root) {
  const entries = readdirSync(root, {recursive: true, withFileTypes: true}).filter(entry => entry.isFile());
  return new Map(entries.map(entry => {
    const file = join(entry.parentPath, entry.name);
    return [relative(root, file), createHash('sha256').update(readFileSync(file)).digest('hex')];
  }).sort(([a], [b]) => a.localeCompare(b)));
}

test('installed core files and `./wire` export match the approved archive under `test:buyer:installed`; absent archive or install fails', async t => {
  const candidateDir = process.env.DACS_BUYER_CANDIDATE_DIR;
  assert.ok(candidateDir, 'DACS_BUYER_CANDIDATE_DIR must name the approved archive directory');
  const archive = join(candidateDir, CORE.archive);
  assert.ok(existsSync(archive), `${CORE.archive} must be in DACS_BUYER_CANDIDATE_DIR`);
  assert.ok(existsSync(join(installed, 'package.json')), 'the buyer root must be installed');
  assert.equal(`sha512-${createHash('sha512').update(readFileSync(archive)).digest('base64')}`, CORE.integrity);

  const extracted = mkdtempSync(join(tmpdir(), 'buyer-core-')); t.after(() => rmSync(extracted, {recursive: true, force: true}));
  const tar = spawnSync('tar', ['-xzf', archive, '-C', extracted], {encoding: 'utf8', timeout: TAR_TIMEOUT_MS});
  assert.equal(tar.status, 0, tar.stderr);
  assert.deepEqual([...fileDigests(installed)], [...fileDigests(join(extracted, 'package'))]);

  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  const wire = manifest.exports?.['./wire']?.import;
  assert.equal(typeof wire, 'string');
  assert.ok(existsSync(join(installed, wire)), `${wire} is built`);
  const {TP1_APPROVED_IDENTITY_RECORD} = await import(pathToFileURL(join(installed, wire)).href);
  assert.ok(TP1_APPROVED_IDENTITY_RECORD && typeof TP1_APPROVED_IDENTITY_RECORD === 'object');
});
