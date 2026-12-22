import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

// The approved core candidate, copied from the owner's record rather than read from the files it checks.
const CORE = Object.freeze({
  name: '@kynesyslabs/dacs',
  version: '0.1.0-alpha.0',
  integrity: 'sha512-BIEtkAJkG53JcAlvPQMdBaYAt7KjXM3eIKdZmeo775Xe0h/uOYn3Jv7Ref56BuRONX3neanAgCeNYTgcPequQw==',
});
const readJson = relative => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));
const readText = relative => readFileSync(new URL(relative, import.meta.url), 'utf8');

test('buyer manifest pins the core candidate by exact version and sha512, with no vendor or http-mcp path', () => {
  const manifest = readJson('../../package.json'), lock = readJson('../../package-lock.json');
  const config = readJson('../../../scripts/thin-plugin.config.json'), stdio = readJson('../../../package.json');
  assert.deepEqual(manifest.dependencies, {[CORE.name]: CORE.version, '@modelcontextprotocol/sdk': '1.32.1', zod: '^3.25.76'});
  assert.equal(lock.packages['node_modules/@modelcontextprotocol/sdk'].version, '1.32.1');
  assert.equal(lock.packages['node_modules/zod'].version, '3.25.76');
  assert.equal(lock.lockfileVersion, 3);
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  const core = lock.packages[`node_modules/${CORE.name}`];
  assert.equal(core.version, CORE.version);
  assert.equal(core.resolved, `https://registry.npmjs.org/${CORE.name}/-/dacs-${CORE.version}.tgz`);
  assert.equal(core.integrity, CORE.integrity);
  assert.equal(core.link, undefined);
  for (const [key, record] of Object.entries(lock.packages)) if (key !== '') {
    assert.match(record.resolved, /^https:\/\/registry\.npmjs\.org\//, key);
    assert.match(record.integrity, /^sha512-/, key);
  }
  for (const text of [readText('../../package.json'), readText('../../package-lock.json')]) assert.doesNotMatch(text, /file:|vendor|http-mcp|\.\.\//);
  assert.deepEqual(config.pinnedPackages.filter(p => p.name === CORE.name), [{name: CORE.name, integrity: CORE.integrity}]);
  assert.equal(stdio.scripts['test:buyer'], 'node --test --test-concurrency=1 buyer/test/buyer/*.test.mjs');
  assert.equal(stdio.scripts['test:buyer:installed'], 'node --test buyer/test/installed/install-archive.test.mjs');
  assert.equal(readText('../../.nvmrc'), '22.23.3\n');
});
