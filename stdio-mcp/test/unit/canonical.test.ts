import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalBytes, sha256Hex } from '../../src/canonical.js';

const sha = (utf8: string) => createHash('sha256').update(utf8, 'utf8').digest('hex');

test('canonicalBytes normalizes string values to NFC and preserves decomposed member names', () => {
  const nfd = 'e\u0301';
  const nfc = '\u00e9';
  const doc = { [nfd]: nfd };
  const expected = `{"${nfd}":"${nfc}"}`;
  const got = canonicalBytes(doc);
  assert.deepEqual(Buffer.from(got), Buffer.from(expected, 'utf8'));
  assert.equal(sha256Hex(got), sha(expected));
});

test('canonicalBytes preserves an own __proto__ member created by JSON.parse', () => {
  const doc = JSON.parse('{"__proto__":{"a":1},"b":2}');
  const expected = '{"__proto__":{"a":1},"b":2}';
  const got = canonicalBytes(doc);
  assert.deepEqual(Buffer.from(got), Buffer.from(expected, 'utf8'));
  assert.equal(sha256Hex(got), sha(expected));
});

test('canonicalBytes rejects lone surrogates in values and member names', () => {
  assert.throws(() => canonicalBytes('\ud800'), /surrogate/i);
  assert.throws(() => canonicalBytes('\udc00'), /surrogate/i);
  assert.throws(() => canonicalBytes({ ['\ud800']: 'ok' }), /surrogate/i);
  assert.throws(() => canonicalBytes({ ['\udc00']: 'ok' }), /surrogate/i);
});

test('canonicalBytes rejects unsafe and non-finite numbers and non-JSON top-level values', () => {
  for (const n of [Number.MAX_SAFE_INTEGER + 1, -(Number.MAX_SAFE_INTEGER + 1), Infinity, -Infinity, NaN]) {
    assert.throws(() => canonicalBytes(n));
  }
  assert.throws(() => canonicalBytes(1n));
  assert.throws(() => canonicalBytes(undefined));
  assert.throws(() => canonicalBytes(() => {}));
  assert.throws(() => canonicalBytes(Symbol('x')));
});

test('canonicalBytes omits undefined/function/symbol object members and substitutes null in arrays', () => {
  const doc = { a: undefined, b: () => {}, c: Symbol('s'), d: 1 };
  assert.equal(Buffer.from(canonicalBytes(doc)).toString('utf8'), '{"d":1}');
  const arr = [1, undefined, () => {}, Symbol('s'), 2];
  assert.equal(Buffer.from(canonicalBytes(arr)).toString('utf8'), '[1,null,null,null,2]');
});
