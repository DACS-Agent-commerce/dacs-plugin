import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {MAX_CREATE_DATA_BYTES} from '../../src/approval-records.mjs';

test('the staged storage checks match their source build and load inside the buyer package', async t => {
  const cwd = fileURLToPath(new URL('../..', import.meta.url)), file = 'dist/storage_tx.js';
  const built = fs.readFileSync(join(cwd, '..', file));
  assert.deepEqual(fs.readFileSync(join(cwd, file)), built);
  const dir = fs.mkdtempSync(join(tmpdir(), 'storage-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const buyer = join(dir, 'buyer'), script = 'scripts/stage-config.mjs', target = join(buyer, file);
  fs.mkdirSync(join(buyer, 'scripts'), {recursive: true});
  fs.copyFileSync(join(cwd, script), join(buyer, script));
  fs.mkdirSync(join(dir, 'dist'));
  for (const bad of ['absent', 'directory']) {
    if (bad === 'directory') fs.mkdirSync(join(dir, file));
    const result = spawnSync(process.execPath, [join(buyer, script)], {cwd: dir, encoding: 'utf8'});
    assert.equal(result.status, 1);
    assert.match(result.stderr, /storage_tx\.js/);
    assert.ok(!fs.existsSync(target));
  }
  fs.rmdirSync(join(dir, file));
  fs.writeFileSync(join(dir, file), built);
  for (const stale of [false, true]) {
    if (stale) fs.writeFileSync(target, 'stale');
    execFileSync(process.execPath, [join(buyer, script)], {cwd: dir});
    assert.deepEqual(fs.readFileSync(target), built);
  }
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
