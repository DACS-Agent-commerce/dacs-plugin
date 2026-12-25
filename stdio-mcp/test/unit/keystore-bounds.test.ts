import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto, { createCipheriv, randomBytes, scryptSync } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { decryptKeystore, encryptMnemonic, type KeystoreFile } from '../../src/keystore.js';
import { MNEMONIC, PASSPHRASE } from '../helpers.js';

const BAD_FILE = 'keystore decryption failed (wrong passphrase or corrupted file)';

function makeKeystore(ivLength: number, tagLength: number): KeystoreFile {
  const N = 2 ** 14;
  const salt = randomBytes(32);
  const iv = randomBytes(ivLength);
  const key = scryptSync(PASSPHRASE.normalize('NFKC'), salt, 32, { N, r: 8, p: 1, maxmem: 256 * N * 8 + 1024 * 1024 });
  const c = createCipheriv('aes-256-gcm', key, iv, { authTagLength: tagLength });
  const ct = Buffer.concat([c.update(MNEMONIC, 'utf8'), c.final()]);
  const tag = c.getAuthTag();
  key.fill(0);
  return {
    version: 1,
    kdf: 'scrypt',
    kdfparams: { N, r: 8, p: 1, salt: salt.toString('base64') },
    cipher: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ct.toString('base64'),
  };
}

test('decryptKeystore opens a keystore written by encryptMnemonic', () => {
  const ks = encryptMnemonic(MNEMONIC, PASSPHRASE, { N: 2 ** 14 });
  assert.equal(Buffer.from(ks.iv, 'base64').length, 12);
  assert.equal(Buffer.from(ks.tag, 'base64').length, 16);
  assert.equal(decryptKeystore(ks, PASSPHRASE), MNEMONIC);
});

for (const length of [11, 13, 16]) {
  test(`decryptKeystore rejects a cryptographically valid keystore with a ${length}-byte iv`, () => {
    const ks = makeKeystore(length, 16);
    assert.equal(Buffer.from(ks.iv, 'base64').length, length);
    assert.throws(() => decryptKeystore(ks, PASSPHRASE), (error: Error) => error.message === BAD_FILE);
  });
}

for (const length of [12, 15]) {
  test(`decryptKeystore rejects a cryptographically valid keystore with a ${length}-byte tag`, () => {
    const ks = makeKeystore(12, length);
    assert.equal(Buffer.from(ks.tag, 'base64').length, length);
    assert.throws(() => decryptKeystore(ks, PASSPHRASE), (error: Error) => error.message === BAD_FILE);
  });
}

for (const length of [0, 17, 32]) {
  test(`decryptKeystore rejects an invalid ${length}-byte tag with the damaged-file message`, () => {
    const ks = encryptMnemonic(MNEMONIC, PASSPHRASE, { N: 2 ** 14 });
    const bad: KeystoreFile = { ...ks, tag: randomBytes(length).toString('base64') };
    assert.throws(() => decryptKeystore(bad, PASSPHRASE), (error: Error) => error.message === BAD_FILE);
  });
}

test('decryptKeystore rejects an empty iv and non-string iv or tag with the damaged-file message', () => {
  const ks = encryptMnemonic(MNEMONIC, PASSPHRASE, { N: 2 ** 14 });
  assert.throws(() => decryptKeystore({ ...ks, iv: '' }, PASSPHRASE), (error: Error) => error.message === BAD_FILE);
  for (const field of ['iv', 'tag'] as const) {
    const bad = { ...ks, [field]: 123 } as unknown as KeystoreFile;
    assert.throws(() => decryptKeystore(bad, PASSPHRASE), (error: Error) => error.message === BAD_FILE);
  }
});

test('decryptKeystore rejects invalid iv and tag lengths before deriving the key', (t) => {
  const valid = encryptMnemonic(MNEMONIC, PASSPHRASE, { N: 2 ** 14 });
  const badIv = { ...valid, iv: randomBytes(11).toString('base64') };
  const badTag = { ...valid, tag: randomBytes(12).toString('base64') };
  const realScrypt = crypto.scryptSync;
  let calls = 0;
  t.mock.method(crypto, 'scryptSync', (...args: Parameters<typeof crypto.scryptSync>) => {
    calls += 1;
    return realScrypt(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.throws(() => decryptKeystore(badIv, PASSPHRASE), (error: Error) => error.message === BAD_FILE);
  assert.throws(() => decryptKeystore(badTag, PASSPHRASE), (error: Error) => error.message === BAD_FILE);
  assert.equal(calls, 0);

  assert.equal(decryptKeystore(valid, PASSPHRASE), MNEMONIC);
  assert.equal(calls, 1);
});
