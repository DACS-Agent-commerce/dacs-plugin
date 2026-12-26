import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const CORE = '@kynesyslabs/dacs';
const read = file => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const manifests = ['package.json', 'buyer/package.json'], locks = ['package-lock.json', 'buyer/package-lock.json'];

const LOCAL = /(^|[+@])(file|link):|(^|[/\\])vendor([/\\]|$)/i;

/** Each place in a manifest or lock text that names a `file:`, `link:` or `vendor` path or marks a record as a link. */
function localPaths(text) {
  const found = [];
  (function walk(value, place) {
    if (typeof value === 'string' && LOCAL.test(value)) found.push(`${place}: ${value}`);
    if (typeof value !== 'object' || value === null) return;
    for (const [key, inner] of Object.entries(value)) {
      const here = place ? `${place} > ${key}` : key;
      if (LOCAL.test(key)) found.push(here);
      if (key === 'link' && inner) found.push(`${here}: ${inner}`);
      walk(inner, here);
    }
  })(JSON.parse(text), '');
  return found;
}

/** The lines of an ignore file that name an SDK archive or a folder for one, comments included. */
const archiveLines = text => text.split(/\r?\n/).filter(line => /\.t(ar|gz)\b|archive|candidate|vendor|kynesys/i.test(line));

for (const file of [...manifests, ...locks])
  test(`stdio-mcp/${file} names no file:, link: or vendor path`, () => {
    assert.deepEqual(localPaths(read(file)), []);
  });

test('stdio-mcp/.gitignore names no candidate archive', () => {
  assert.deepEqual(archiveLines(read('.gitignore')), []);
});

/** The file's own text with one change to its parsed content. */
function changed(file, edit) {
  const content = JSON.parse(read(file));
  edit(content);
  return JSON.stringify(content);
}

for (const file of manifests)
  for (const spec of ['file:../core.tgz', 'link:../core', 'vendor/core.tgz', './vendor/core', 'git+file:../core.git'])
    test(`the dependency ${spec} in stdio-mcp/${file} is reported`, () => {
      const text = changed(file, manifest => { manifest.dependencies[CORE] = spec; });
      assert.deepEqual(localPaths(text), [`dependencies > ${CORE}: ${spec}`]);
    });

for (const file of locks) {
  const record = `node_modules/${CORE}`;
  for (const resolved of ['file:../core.tgz', 'link:../core', 'vendor/core.tgz', 'https://registry.npmjs.org/vendor/core.tgz'])
    test(`a record resolved to ${resolved} in stdio-mcp/${file} is reported`, () => {
      const text = changed(file, lock => { lock.packages[record].resolved = resolved; });
      assert.deepEqual(localPaths(text), [`packages > ${record} > resolved: ${resolved}`]);
    });

  test(`a linked record and a record for a vendor folder in stdio-mcp/${file} are reported`, () => {
    const text = changed(file, lock => {
      lock.packages[record].link = true;
      lock.packages['vendor/core'] = {version: '0.0.0'};
    });
    assert.deepEqual(localPaths(text), [`packages > ${record} > link: true`, 'packages > vendor/core']);
  });
}

const coreVersion = JSON.parse(read('package-lock.json')).packages['node_modules/' + CORE].version;
for (const line of ['*.tgz', `/kynesyslabs-dacs-${coreVersion}.tgz`, 'vendor/', 'sdk-candidate/', '!archives/core.tar'])
  test(`the ignore line ${line} is reported`, () => {
    assert.deepEqual(archiveLines(`${line}\n${read('.gitignore')}`), [line]);
  });
