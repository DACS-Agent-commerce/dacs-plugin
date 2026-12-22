import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

test("canonicalValue sorts object keys at every depth, keeps array order and string bytes unnormalized, leaves out undefined members and throws on a value with no JSON form; sha256Hex is the lowercase WebCrypto SHA-256 hex of the UTF-8 text", async () => {
  const { canonicalValue, sha256Hex } = await import('../public/portal/embedded-wallet/canonical-value.mjs');
  const text = '{"a":[2,1,{"c":null,"z":"e\u0301"}],"b":true}';
  assert.equal(canonicalValue({ b: true, a: [2, 1, { z: 'e\u0301', omit: undefined, c: null }] }), text);
  const cycle = {};
  cycle.self = cycle;
  for (const value of [Infinity, NaN, () => {}, Symbol(), 1n, cycle]) assert.throws(() => canonicalValue({ value }), TypeError);
  assert.equal(await sha256Hex(text), createHash('sha256').update(text).digest('hex'));
});
