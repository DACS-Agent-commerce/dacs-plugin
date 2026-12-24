// Started by test/lib/temp-folders.test.mjs with an ending and a folder outside its own: makes folders with the fixture
// helpers, prints what the temp folder then holds as one line of JSON, and ends in the named way.
import assert from 'node:assert/strict';
import fs, { chmodSync, mkdirSync, readdirSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempDir, makeTempRoot } from '../../lib/gate-fixtures.mjs';
import { writeStubGitleaks } from '../../lib/stub-gitleaks.mjs';

const [ending, outside] = process.argv.slice(2);

const ENDINGS = {
  pass() {},
  'exit code 3'() { process.exit(3); },
  'failed test'() { test('a test that fails', () => assert.fail('the wanted failure')); },
  'uncaught error'() { throw new Error('the wanted error'); },
  'folders that cannot be removed'() {
    fs.rmdirSync = () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
    syncBuiltinESMExports();
    process.exitCode = 3;
  },
};

const folder = makeTempDir('child');
const inner = path.join(folder, 'locked', 'inner');
mkdirSync(inner, { recursive: true });
writeFileSync(path.join(inner, 'file.txt'), 'read-only', { mode: 0o400 });
writeFileSync(Buffer.concat([Buffer.from(path.join(folder, 'not-utf8-')), Buffer.from([0xff])]), 'a name that is not UTF-8');
symlinkSync(outside, path.join(folder, 'link-to-folder'));
symlinkSync(path.join(outside, 'kept.txt'), path.join(folder, 'link-to-file'));
symlinkSync('absent', path.join(folder, 'link-to-nothing'));
chmodSync(inner, 0o500);
chmodSync(path.dirname(inner), 0o000);

writeStubGitleaks();
makeTempRoot('child-root-');
// This one is a link to the outside folder by the time the process ends.
const replaced = makeTempRoot('child-link-');
rmdirSync(replaced);
symlinkSync(outside, replaced);

process.stdout.write(`${JSON.stringify(readdirSync(tmpdir()).sort())}\n`);
ENDINGS[ending]();
