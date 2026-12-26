import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SIGNALS_LISTINGS_RESOURCE_URI } from '../src/mcp/ui.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
test('the signals listing resource is the version 6 URI', () => {
  // Hosts cache a view by its URI, so a changed view needs a new number here.
  assert.equal(SIGNALS_LISTINGS_RESOURCE_URI, 'ui://dacs/listings-v6.html');
});
test('current consumer guides name the served GitHub signals resource version', () => {
  const version = SIGNALS_LISTINGS_RESOURCE_URI.split('/').at(-1).replace('.html', '');
  for (const path of ['README.md','docs/TESTER-QUICKSTART.md','docs/PURCHASED-REPORT-VIEW.md']) {
    const named = read(path).match(/listings-v(?!3\b)\d+/g);
    assert.ok(named?.length && named.every(name => name === version), path);
  }
});
