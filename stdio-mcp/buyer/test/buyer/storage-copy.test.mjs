import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {MAX_CREATE_DATA_BYTES} from '../../src/approval-records.mjs';

test('the staged storage checks match their source build and load inside the buyer package', async t => {
  const cwd = fileURLToPath(new URL('../..', import.meta.url)), file = 'dist/storage_tx.js';
  const staged = JSON.parse(fs.readFileSync(join(cwd, 'package.json'), 'utf8')).files.filter(name => name.startsWith('dist/'));
  assert.ok(staged.includes(file));
  const built = name => fs.readFileSync(join(cwd, '..', name));
  for (const name of staged) assert.deepEqual(fs.readFileSync(join(cwd, name)), built(name), name);
  const dir = fs.mkdtempSync(join(tmpdir(), 'storage-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const buyer = join(dir, 'buyer'), script = 'scripts/stage-config.mjs', demo = 'scripts/demo-offline.mjs';
  fs.mkdirSync(join(buyer, 'scripts'), {recursive: true});
  for (const name of [script, demo]) fs.copyFileSync(join(cwd, name), join(buyer, name));
  fs.cpSync(join(cwd, 'src'), join(buyer, 'src'), {recursive: true});
  function build(name, bytes) {
    fs.mkdirSync(dirname(name), {recursive: true});
    fs.writeFileSync(name, bytes);
  }
  function refuses(entry, name) {
    const result = spawnSync(process.execPath, [join(buyer, entry)], {cwd: dir, encoding: 'utf8'});
    assert.equal(result.status, 1, name);
    assert.match(result.stderr, /^Cannot stage /);
    assert.ok(result.stderr.includes(basename(name)), name);
    assert.equal(result.stdout, '');
  }
  for (const wrong of staged) for (const bad of ['absent', 'directory']) {
    fs.rmSync(join(dir, 'dist'), {recursive: true, force: true});
    for (const name of staged) if (name !== wrong) build(join(dir, name), built(name));
    if (bad === 'directory') fs.mkdirSync(join(dir, wrong), {recursive: true});
    refuses(script, wrong);
    if (wrong === file) refuses(demo, wrong);
    assert.ok(!fs.existsSync(join(buyer, 'dist')), wrong);
  }
  fs.rmSync(join(dir, 'dist'), {recursive: true});
  for (const name of staged) build(join(dir, name), built(name));
  const contents = () => fs.readdirSync(join(buyer, 'dist'), {recursive: true, withFileTypes: true})
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(buyer.length + 1)).sort();
  for (const stale of [false, true]) {
    if (stale) for (const name of staged) fs.writeFileSync(join(buyer, name), 'stale');
    execFileSync(process.execPath, [join(buyer, script)], {cwd: dir});
    assert.deepEqual(contents(), staged.toSorted());
    for (const name of staged) assert.deepEqual(fs.readFileSync(join(buyer, name)), built(name), name);
  }
  // A failed run leaves the files of the last good run as they were.
  for (const name of staged) fs.writeFileSync(join(buyer, name), 'earlier');
  fs.rmSync(join(dir, staged.at(-1)));
  refuses(script, staged.at(-1));
  assert.deepEqual(contents(), staged.toSorted());
  for (const name of staged) assert.equal(fs.readFileSync(join(buyer, name), 'utf8'), 'earlier', name);

  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--offline', '--pack-destination', dir], {cwd}));
  execFileSync('tar', ['-xzf', join(dir, pack.filename), '-C', dir]);
  fs.symlinkSync(join(cwd, 'node_modules'), join(dir, 'package/node_modules'), 'dir');
  const storage = await import(pathToFileURL(join(dir, 'package', file)).href);
  assert.equal(storage.DACS_STORAGE_MAX_BYTES, MAX_CREATE_DATA_BYTES);
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const content = {message: 'a'};
  const input = {deployer: '0x' + 'ab'.repeat(32), logicalAddress: 'dacs3:agreement:example', nonce: 1,
    contentHash: digest(content), envelopeHash: digest(content), networkBinding: {network: 'demos-testnet'}};
  const payload = storage.buildStorageProgramCreatePayload({...input, data: content});
  const expected = {...input, sizeBytes: Buffer.byteLength(JSON.stringify(content)), maxFeeOs: 50_000_000_000n,
    contentHashOf: digest, envelopeHashOf: digest};
  storage.assertStorageCreatePayload(payload, expected);
  payload.data.message = 'b';
  assert.throws(() => storage.assertStorageCreatePayload(payload, expected), {code: 'storage_content_hash_mismatch'});
});
