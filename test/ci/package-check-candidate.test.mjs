import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { candidateArchiveName, MAX_ARCHIVE_BYTES } from '../../scripts/ci/sdk-input.mjs';
import { makeTempRoot } from '../lib/gate-fixtures.mjs';

const names = ['@kynesyslabs/dacs', '@kynesyslabs/dacs-client', '@kynesyslabs/dacs-node'];
const registry = 'https://registry.npmjs.org/';
const version = '1.0.0';
const integrityOf = (text) => 'sha512-' + createHash('sha512').update(text).digest('base64');
const checkout = new URL('../../', import.meta.url);

function fixture(t) {
  const dir = makeTempRoot('package-candidate-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const packages = { '': {}, 'node_modules/dev': { dev: true }, 'node_modules/optional': { optional: true } };
  for (const name of [...names, '@kynesyslabs/demosdk', 'dependency']) {
    const filename = candidateArchiveName({ name, version });
    packages['node_modules/' + name] = { version, integrity: integrityOf(name), resolved: registry + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz' };
    if (name.startsWith('@')) writeFileSync(join(dir, filename), name);
  }
  return { dir, source: checkout, lock: { packages, dacsSdkSourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim() }, manifest: join(dir, 'MANIFEST.json'), target: join(dir, 'dependency-1.0.0.tgz') };
}

test('the workflow completes the packed archives before it hands them over, and each shard seeds from them before the test user receives the candidate', () => {
  const text = readFileSync(new URL('.github/workflows/http-mcp-tests.yml', checkout), 'utf8');
  assert.match(text, /node \.\.\/scripts\/ci\/package-check-candidate\.mjs "\$RUNNER_TEMP\/http-mcp-sdk-candidate" "\$RUNNER_TEMP\/http-mcp-sdk-work\/sdk-source"[\s\S]*actions\/cache@[\s\S]*needs: sdk\n[\s\S]*fail-on-cache-miss: true\n[\s\S]*seed-sdk-cache\.mjs[\s\S]*Prepare the test user[\s\S]*export DACS_SDK_CANDIDATE_DIR="\$RUNNER_TEMP\/http-mcp-sdk-candidate"[\s\S]*exec npm run test:shard -- --shard /);
});

test('the manifest identifies the packed checkout and exactly three SDK archives before the locked downloads', async (t) => {
  const { prepareCandidate } = await import('../../scripts/ci/package-check-candidate.mjs');
  const f = fixture(t);
  const calls = [];
  await prepareCandidate({ ...f, fetchImpl: async (url, options) => {
    const { sourceCommit, archives } = JSON.parse(readFileSync(f.manifest));
    assert.equal(sourceCommit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim());
    assert.deepEqual(archives.map(a => a.package).sort(), names);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    calls.push(url);
    return new Response('dependency');
  } });
  assert.deepEqual(calls, [f.lock.packages['node_modules/dependency'].resolved]);
  assert.equal(readFileSync(f.target, 'utf8'), 'dependency');
});

test('each archive must match the lock before use and downloads share the step bound', async (t) => {
  const { prepareCandidate } = await import('../../scripts/ci/package-check-candidate.mjs');
  for (const [label, change, error] of [
    ['checkout', f => { f.lock.dacsSdkSourceCommit = 'other'; }, /checkout/],
    ['packed SDK', f => { f.lock.packages['node_modules/' + names[0]].integrity = integrityOf('other'); }, /integrity/],
    ['registry', f => { f.lock.packages['node_modules/dependency'].resolved = 'https://example.invalid/a'; }, /public-registry/],
    ['size', f => { f.reply = new Response('', { headers: { 'content-length': String(MAX_ARCHIVE_BYTES + 1) } }); }, /limit/],
    ['digest', () => {}, /integrity/],
    ['status', f => { f.reply = new Response('', { status: 404 }); }, /download/],
    ['deadline', f => { f.signal = AbortSignal.abort(); }, /abort/i],
  ]) await t.test(label, async () => {
    const f = fixture(t);
    change(f);
    let attempts = 0;
    await assert.rejects(prepareCandidate({ ...f, fetchImpl: async () => { attempts++; return f.reply ?? new Response('other'); } }), error);
    assert.equal(attempts, ['size', 'digest', 'status'].includes(label) ? 1 : 0);
    assert.equal(existsSync(f.target), false);
    if (label === 'packed SDK') assert.equal(existsSync(f.manifest), false);
  });
});
