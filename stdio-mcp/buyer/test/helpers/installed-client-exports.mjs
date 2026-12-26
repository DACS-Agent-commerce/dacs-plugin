// Run beside the installed buyer to resolve public client entries from that package.
import assert from 'node:assert/strict';
import {readdirSync, readFileSync, statSync} from 'node:fs';

const base = new URL('./src/', import.meta.url);
const imports = new Set();
for (const name of readdirSync(base)) {
  const text = readFileSync(new URL(name, base), 'utf8');
  for (const [, specifier] of text.matchAll(/(?:from\s+|import\s*\(\s*)['"](@kynesyslabs\/dacs-client[^'"]*)['"]/g)) {
    imports.add(specifier);
  }
}
assert.ok(imports.has('@kynesyslabs/dacs-client'));
assert.ok(imports.has('@kynesyslabs/dacs-client/node-wallet'));
for (const specifier of imports) {
  const url = new URL(import.meta.resolve(specifier));
  assert.ok(url.href.startsWith(new URL('./node_modules/@kynesyslabs/dacs-client/', import.meta.url).href), specifier);
  assert.ok(statSync(url).isFile(), specifier);
}
