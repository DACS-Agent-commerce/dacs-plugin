import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeTempDir } from '../lib/gate-fixtures.mjs';
import { candidateArchiveName } from '../../scripts/ci/sdk-input.mjs';
import { DEMOSDK, commandOf, integrityOf, jobsOf, lockSdkPackage, lockedPackages, makeJobCheckout, readJson, readWorkflow, runSteps, stepsOf } from '../lib/workflow-fixtures.mjs';

const CORE = '@kynesyslabs/dacs';
/** A core version that only the lock of the test checkout names. */
const LOCKED_CORE = '7.7.7-lock.1';

/** A checkout whose stdio lock names LOCKED_CORE, and a run of its seed script with an npm that records its calls and exits with `npmStatus`. */
function seedWorld(edit = () => {}) {
  const checkout = makeJobCheckout(({ editJson }) => {
    editJson('stdio-mcp', 'package.json', (manifest) => { manifest.dependencies[CORE] = LOCKED_CORE; });
    editJson('stdio-mcp', 'package-lock.json', (lock) => {
      lock.packages[''].dependencies[CORE] = LOCKED_CORE;
      Object.assign(lock.packages[`node_modules/${CORE}`], { version: LOCKED_CORE, resolved: `https://registry.npmjs.org/${CORE}/-/dacs-${LOCKED_CORE}.tgz` });
      edit(lock);
    });
  });
  const lock = JSON.parse(readFileSync(path.join(checkout, 'stdio-mcp', 'package-lock.json'), 'utf8'));
  const names = ['dacs', 'dacs-client', 'dacs-node', 'demosdk'].map((name) => `kynesyslabs-${name}-${lock.packages[`node_modules/@kynesyslabs/${name}`]?.version}.tgz`);
  const folder = makeTempDir('seed');
  const [archives, cache, bin, log] = ['archives', 'cache', 'bin', 'npm.log'].map((name) => path.join(folder, name));
  for (const directory of [archives, bin]) mkdirSync(directory);
  for (const name of names) writeFileSync(path.join(archives, name), name);
  const run = (npmStatus = 0) => {
    writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexit ${npmStatus}\n`);
    chmodSync(path.join(bin, 'npm'), 0o755);
    const { status, stderr } = spawnSync(process.execPath, [path.join(checkout, 'scripts', 'ci', 'seed-sdk-cache.mjs'), 'stdio', archives, cache],
      { encoding: 'utf8', env: { PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
    const calls = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
    rmSync(log, { force: true });
    return { status, stderr, calls };
  };
  return { archives, cache, names, run };
}

test('the seed step takes every archive name from the lock and stops on a missing archive or a failed npm call', () => {
  const { archives, cache, names, run } = seedWorld();
  assert.ok(names.includes(`kynesyslabs-dacs-${LOCKED_CORE}.tgz`));
  const seeded = run();
  assert.equal(seeded.status, 0, seeded.stderr);
  assert.deepEqual(seeded.calls.sort(), names.map((name) => `cache add ${path.join(archives, name)} --cache ${cache}`).sort(), 'one call per archive the lock names');

  const failed = run(1);
  assert.notEqual(failed.status, 0);
  assert.equal(failed.calls.length, 1, 'nothing is added after a failed call');

  rmSync(path.join(archives, names.at(-1)));
  const missing = run();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, new RegExp(names.at(-1).replaceAll('.', '\\.')));
  assert.deepEqual(missing.calls, [], 'a missing archive is found before the first npm call');

  const noRecord = seedWorld((lock) => { delete lock.packages['node_modules/@kynesyslabs/dacs-node']; }).run();
  assert.notEqual(noRecord.status, 0);
  assert.match(noRecord.stderr, /@kynesyslabs\/dacs-node/);
  assert.deepEqual(noRecord.calls, []);
});

test('buyer cache additions follow package name order across both locks', () => {
  const checkout = makeJobCheckout(({ editJson }) => {
    lockSdkPackage(editJson, 'stdio-mcp/buyer', { name: '@kynesyslabs/dacs-seller', version: '1.0.0', integrity: integrityOf('seller') });
  });
  const demo = readJson(path.join(checkout, 'stdio-mcp/package-lock.json')).packages[`node_modules/${DEMOSDK}`];
  const packages = [...lockedPackages(checkout), { name: DEMOSDK, version: demo.version }];
  assert.deepEqual(packages.map(({ name }) => name), [CORE, '@kynesyslabs/dacs-client', '@kynesyslabs/dacs-node', '@kynesyslabs/dacs-seller', DEMOSDK]);
  const folder = makeTempDir('buyer-cache');
  const files = packages.map((item) => path.join(folder, candidateArchiveName(item)));
  for (const file of files) writeFileSync(file, 'fixture');
  const job = jobsOf(readWorkflow('buyer-archives.yml')).buyer;
  const steps = stepsOf(job).filter((step) => commandOf(step)?.startsWith('node scripts/ci/seed-sdk-cache.mjs '));
  const { runs, npmCalls } = runSteps(checkout, job, steps, { RUNNER_TEMP: folder, DACS_BUYER_CANDIDATE_DIR: folder }, { allowCacheAdd: true });
  assert.deepEqual(runs.map(({ status }) => status), [0]);
  assert.deepEqual(npmCalls.trimEnd().split('\n'), files.map((file) => `cache add ${file} --cache ${path.join(folder, 'buyer-npm-cache')}`));
});
