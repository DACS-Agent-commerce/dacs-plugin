import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

test('canonical values sort keys recursively and hash the unchanged UTF-8 text', async () => {
  const { canonicalValue, sha256Hex } = await import('../public/portal/embedded-wallet/canonical-value.mjs');
  const text = '{"a":[2,1,{"c":null,"z":"e\u0301"}],"b":true}';
  assert.equal(canonicalValue({ b: true, a: [2, 1, { z: 'e\u0301', omit: undefined, c: null }] }), text);
  const cycle = {};
  cycle.self = cycle;
  for (const value of [Infinity, NaN, () => {}, Symbol(), 1n, cycle]) assert.throws(() => canonicalValue({ value }), TypeError);
  assert.equal(await sha256Hex(text), createHash('sha256').update(text).digest('hex'));
});
