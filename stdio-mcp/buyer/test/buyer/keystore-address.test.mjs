import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile, execFileSync} from 'node:child_process';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {promisify} from 'node:util';
import {OperationError} from '@kynesyslabs/dacs-client';
import {readKeystoreAddress} from '../../src/keystore-address.mjs';

const address = '0x' + 'ab'.repeat(32), source = new URL('../../src/', import.meta.url);
const refused = action => assert.throws(action, error => {
  assert.ok(error instanceof OperationError);
  assert.equal(error.code, 'keystore_address_unavailable');
  assert.equal(error.cause, undefined);
  assert.doesNotMatch(error.message, /tmp|\/|ENOENT/);
  return true;
});

test('the public address of a version-1 keystore is read and written one way', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'keystore-address-')), file = join(dir, 'wallet');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const write = content => fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  // No other member is needed, so nothing encrypted is looked at.
  for (const text of [address, address.toUpperCase().replace('0X', '0x'), address.slice(2), ` ${address} `]) {
    write({version: 1, address: text});
    assert.equal(readKeystoreAddress(file), address);
  }
  fs.chmodSync(file, 0o644);
  assert.equal(readKeystoreAddress(file), address);
  write(JSON.stringify({version: 1, address}).padEnd(65_536));
  assert.equal(readKeystoreAddress(file), address);

  for (const content of ['', '{', 'null', {version: 2, address}, {version: '1', address}, {address}, {version: 1}, {version: 1, address: 5},
    {version: 1, address: address.slice(0, -1)}, JSON.stringify({version: 1, address}).padEnd(65_537)]) {
    write(content);
    refused(() => readKeystoreAddress(file));
  }
  write({version: 1, address});
  const link = join(dir, 'link');
  fs.symlinkSync(file, link);
  for (const path of [link, dir, join(dir, 'missing'), '', undefined, 5, new URL('file://' + file)]) refused(() => readKeystoreAddress(path));
});

test('a pipe instead of a keystore is refused without waiting for it', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'keystore-pipe-')), pipe = join(dir, 'pipe');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  execFileSync('mkfifo', [pipe]);
  // In its own process, because a blocked open would also stop this test's timer. The checks after the open and the read limit
  // guard against a file that changes in between, which no case here can produce.
  const program = `import {readKeystoreAddress} from ${JSON.stringify(new URL('keystore-address.mjs', source).href)};
    try { readKeystoreAddress(${JSON.stringify(pipe)}); } catch (error) { console.log(error.code); }`;
  const {stdout} = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', program], {timeout: 5000, killSignal: 'SIGKILL'});
  assert.equal(stdout, 'keystore_address_unavailable\n');
});

test('the package holds the reader, and no buyer module decrypts a keystore', () => {
  const {files} = JSON.parse(fs.readFileSync(new URL('../package.json', source), 'utf8'));
  assert.ok(files.includes('src/keystore-address.mjs'));
  for (const name of fs.readdirSync(source)) {
    assert.doesNotMatch(fs.readFileSync(new URL(name, source), 'utf8'), /decryptMnemonic|createDecipher|scrypt|dist\/keystore\.js|\bciphertext\b/, name);
  }
});
