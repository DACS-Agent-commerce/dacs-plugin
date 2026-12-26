import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { publicationBaseSurface } from './helpers/publication-base-surface.mjs';
import { CURRENT_LISTINGS_RESOURCE_URI, SIGNALS_LISTINGS_RESOURCE_URI } from '../src/mcp/ui.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
test('the cached signals listing resource uses the version 6 URI', () => {
  // Hosts cache a view by its URI, so a changed view needs a new number here.
  assert.equal(SIGNALS_LISTINGS_RESOURCE_URI, 'ui://dacs/listings-v6.html');
});
test('the current listing view has the same bytes across status views and the cached views stay readable', async () => {
  const cached = {
    off: ['ui://dacs/listings-v3.html', '717983175bb1ba4c47d7853a1a59ffcb47abbc8c46f01125f8aee126d669a87a'],
    on: ['ui://dacs/listings-v6.html', 'e62a6169a58500793f076d636cbec4bbacbf68833b1022505ec5a40d71ad0809'],
  };
  assert.equal(CURRENT_LISTINGS_RESOURCE_URI, 'ui://dacs/listings-v7.html');
  for (const [identityGithubSignals, [uri, expected]] of Object.entries(cached)) {
    for (const options of [{}, { showcaseLedger: true }, { showcaseReportView: true }]) {
      const { html } = await publicationBaseSurface({ ...options, identityGithubSignals });
      const digest = name => createHash('sha256').update(html.find(view => view.uri === name).html).digest('hex');
      assert.equal(digest(uri), expected);
      assert.equal(digest(CURRENT_LISTINGS_RESOURCE_URI), 'c083611862ddc57b70f3a24e8d4e18f201a77a517980e927606f72f5f257c1e6');
    }
  }
});
test('current consumer guides name the listing resource used by both tools', () => {
  const version = CURRENT_LISTINGS_RESOURCE_URI.split('/').at(-1).replace('.html', '');
  for (const path of ['README.md','docs/TESTER-QUICKSTART.md','docs/PURCHASED-REPORT-VIEW.md']) {
    const named = read(path).match(/listings-v\d+/g);
    assert.ok(named?.length && named.every(name => name === version), path);
  }
});
