import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { candidateArchiveName } from '../../scripts/ci/sdk-input.mjs';
import { makeTempDir } from '../lib/gate-fixtures.mjs';
import { CLIENT_ARCHIVE, makeFlowCheckout, runFlow } from '../lib/import-check-flow-fixtures.mjs';
import { approvalRecord, commandOf, jobsOf, makeBuyerCheckout, makeJobCheckout, parseStep, readWorkflow, runJob, runSteps, stepsOf } from '../lib/workflow-fixtures.mjs';

const SDK_KEY = '@kynesyslabs/demosdk';
const SDK_LOCK_KEY = `node_modules/${SDK_KEY}`;

/** Each job's own validation command, its first install, and the root that install reads. */
const JOBS = [
  { name: 'public-gate', workflow: 'public-gate.yml', validation: /sdk-input\.mjs --prepare root$/, install: 'npm ci', root: '.' },
  { name: 'http-mcp', workflow: 'http-mcp-tests.yml', validation: /sdk-input\.mjs --prepare http-mcp --candidate-dir /, install: 'npm ci ', root: 'http-mcp/wallet-build' },
];

const STDIO_JOB = { name: 'stdio-mcp', workflow: 'stdio-mcp.yml', validation: /sdk-input\.mjs --prepare stdio --candidate-dir /, install: 'npm ci ', root: 'stdio-mcp' };

const FORBIDDEN_INPUTS = [
  ['a path spec in the manifest', 'local-path-spec', (editJson, root) => editJson(root, 'package.json', (manifest) => {
    manifest.dependencies = { ...manifest.dependencies, [SDK_KEY]: 'file:../sdk' };
  })],
  ['a path resolution in the lock', 'lock-local-resolution', (editJson, root) => editJson(root, 'package-lock.json', (lock) => {
    lock.packages[SDK_LOCK_KEY] = { version: '4.0.16', resolved: 'file:../sdk' };
  })],
];

/** The job's steps from its validation through its first install, as the job runs them. */
function validationToInstall({ workflow, validation, install }) {
  const text = readWorkflow(workflow);
  const steps = stepsOf(text);
  const first = steps.findIndex((step) => validation.test(commandOf(step) ?? ''));
  const last = steps.findIndex((step, index) => index > first && (commandOf(step) ?? '').startsWith(install));
  assert.ok(first >= 0 && last > first, `${workflow} validates before its first install`);
  return { text, steps: steps.slice(first, last + 1) };
}

test('each of the public-gate and http-mcp jobs\' own preparation commands, run with a forbidden SDK spec or lock resolution and an instrumented npm, fails at validation and never invokes npm', async (t) => {
  for (const job of JOBS) {
    const { text, steps } = validationToInstall(job);

    if (job.name === 'public-gate') {
      await t.test('public-gate: with no forbidden input the validation passes and the instrumented install is reached', () => {
        const { runs, npmCalls } = runSteps(makeJobCheckout(), text, steps);
        assert.deepEqual(runs.map(({ status }) => status), [0, 1]);
        assert.equal(npmCalls, 'ci\n');
      });
    }

    for (const [label, cause, plant] of FORBIDDEN_INPUTS) {
      await t.test(`${job.name}: ${label} fails at validation with exit 1 and npm is never invoked`, () => {
        const checkout = makeJobCheckout(({ editJson }) => plant(editJson, job.root));
        const { runs, npmCalls } = runSteps(checkout, text, steps);
        assert.equal(runs.length, 1, 'the install after the validation never runs');
        assert.equal(runs[0].status, 1);
        assert.match(runs[0].stderr, /^sdk-input-refused: /);
        assert.equal(JSON.parse(runs[0].stdout).roots.find(({ root }) => root === job.root).cause, cause);
        assert.equal(npmCalls, '');
      });
    }
  }
});

test('the stdio job\'s own preparation commands, run with a forbidden SDK spec in stdio\'s manifest and an instrumented npm, fail at the validation step and never invoke npm', async (t) => {
  const { text, steps } = validationToInstall(STDIO_JOB);

  await t.test('stdio-mcp: with every packed archive present the validation passes and the instrumented npm is reached; with one missing it is not', () => {
    const runner = makeTempDir('runner-temp'), candidates = path.join(runner, 'stdio-sdk-candidate'), archives = [];
    mkdirSync(candidates);
    const checkout = makeJobCheckout(({ editJson }) => editJson(STDIO_JOB.root, 'package-lock.json', (lock) => {
      for (const [key, record] of Object.entries(lock.packages)) {
        const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
        if (!name.startsWith('@kynesyslabs/') || record.integrity === undefined) continue;
        archives.push(candidateArchiveName({ name, version: record.version }));
        record.integrity = `sha512-${createHash('sha512').update(name).digest('base64')}`;
        writeFileSync(path.join(candidates, archives.at(-1)), name);
      }
    }));
    const { runs, npmCalls } = runSteps(checkout, text, steps, { RUNNER_TEMP: runner });
    assert.deepEqual(runs.map(({ status }) => status), [0, 1], runs[0].stderr);
    const cache = path.join(runner, 'stdio-npm-cache');
    const adds = archives.map((archive) => `cache add ${path.join(candidates, archive)} --cache ${cache}`);
    assert.deepEqual(npmCalls.trim().split('\n'), [adds[0]], 'the first failed cache add stops the seed before the install');
    const seeded = runSteps(checkout, text, steps, { RUNNER_TEMP: runner }, { allowCacheAdd: true });
    assert.deepEqual(seeded.runs.map(({ status }) => status), [0, 0, 1]);
    const calls = seeded.npmCalls.trim().split('\n');
    assert.equal(calls.pop(), `ci --ignore-scripts --no-audit --no-fund --prefer-offline --cache ${cache}`);
    assert.deepEqual(calls, adds);
    const bare = runSteps(checkout, text, steps, { RUNNER_TEMP: makeTempDir('runner-temp') });
    assert.deepEqual([bare.runs.map(({ status }) => status), bare.npmCalls], [[2], '']);
  });

  const [label, cause, plant] = FORBIDDEN_INPUTS[0];
  await t.test(`stdio-mcp: ${label} fails at validation with exit 1 and npm is never invoked`, () => {
    const checkout = makeJobCheckout(({ editJson }) => plant(editJson, STDIO_JOB.root));
    const { runs, npmCalls } = runSteps(checkout, text, steps);
    assert.equal(runs.length, 1, 'the install after the validation never runs');
    assert.equal(runs[0].status, 1);
    assert.match(runs[0].stderr, /^sdk-input-refused: /);
    assert.equal(JSON.parse(runs[0].stdout).roots.find(({ root }) => root === STDIO_JOB.root).cause, cause);
    assert.equal(npmCalls, '');
  });
});

const BUYER_JOBS = ['buyer', 'buyer-floor'];

test('each import-check, buyer and buyer-floor job\'s own preparation commands, run with a forbidden SDK spec and instrumented npm, fail at validation before npm; stale dist is removed and rebuilt before use', async (t) => {
  const text = readWorkflow('buyer-archives.yml');
  const jobs = jobsOf(text);

  await t.test('import-check: a path spec committed in either plugin stops both preparations before any npm call', async () => {
    for (const root of ['http-mcp', 'stdio-mcp']) {
      const manifest = JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: { [SDK_KEY]: 'file:../sdk' } });
      const run = await runFlow(makeFlowCheckout({ files: { [`${root}/package.json`]: manifest } }));
      assert.deepEqual(['prepare_http', 'prepare_stdio', 'checker_capability', 'check_http', 'check_stdio'].map((id) => run.step(id).outcome), ['failure', 'failure', 'failure', 'skipped', 'skipped'], root);
      assert.deepEqual(run.calls, [], root);
      for (const report of Object.values(run.reports)) assert.deepEqual([report.status, report.cause], ['unverifiable', 'installation-mismatch'], root);
    }
  });

  await t.test('import-check: a restored archive that is missing or has another sha512 stops the job before any npm call, and both reports say so', async () => {
    const checkout = makeFlowCheckout();
    for (const [archives, cause] of [[{ 'other.tgz': '' }, 'candidate-archive-missing'], [{ [CLIENT_ARCHIVE]: 'other bytes' }, 'candidate-archive-sha512-mismatch']]) {
      const run = await runFlow(checkout, { archives });
      const packed = run.step('sdk_archives');
      assert.equal(packed.status, 2, cause);
      const { archives: source, roots } = JSON.parse(packed.stdout);
      assert.deepEqual([source, roots.find(({ root }) => root === 'stdio-mcp').cause], ['restored', cause]);
      assert.deepEqual(run.calls, [], cause);
      assert.deepEqual(['prepare_http', 'prepare_stdio', 'checker_suite', 'checker_capability', 'check_http', 'check_stdio'].map((id) => run.step(id).outcome), ['failure', 'failure', 'failure', 'failure', 'skipped', 'skipped'], cause);
      for (const report of Object.values(run.reports)) assert.deepEqual([report.status, report.cause], ['unverifiable', 'installation-mismatch'], cause);
      assert.deepEqual([Object.keys(run.reports).length, run.steps.at(-1).status, run.steps.at(-1).stderr], [2, 2, 'unverifiable: sdk-archives=failure\n'], cause);
    }
  });

  for (const id of BUYER_JOBS) {
    const steps = stepsOf(jobs[id]);
    const validation = steps.findIndex((step) => /sdk-input\.mjs --prepare buyer /.test(commandOf(step) ?? ''));
    const install = steps.findIndex((step) => (commandOf(step) ?? '').startsWith('npm ci '));

    for (const root of ['stdio-mcp', 'stdio-mcp/buyer']) {
      for (const [label, cause, plant] of FORBIDDEN_INPUTS) {
        await t.test(`${id}: ${label} of ${root} fails at validation with exit 1, alone and in the whole job, and npm is never invoked`, async () => {
          const checkout = makeBuyerCheckout(({ editJson }) => plant(editJson, root));
          const temp = makeTempDir('runner-temp');
          const { runs, npmCalls } = runSteps(checkout, jobs[id], steps.slice(validation, install + 1), { RUNNER_TEMP: temp, DACS_BUYER_CANDIDATE_DIR: temp });
          assert.deepEqual([runs.length, runs[0].status, npmCalls], [1, 1, '']);
          assert.match(runs[0].stderr, /^sdk-input-refused: /);
          assert.equal(JSON.parse(runs[0].stdout).roots.find((row) => row.root === root).cause, cause);

          const whole = await runJob(text, id, checkout, { vars: { DACS_BUYER_APPROVAL_RECORD: JSON.stringify(approvalRecord(checkout)) } });
          assert.equal(whole.step('Verify the SDK archives').status, 1);
          assert.equal(whole.step('Verify the SDK archives').stderr, `the SDK input is refused: ${root} ${cause}\n`);
          assert.equal(whole.npmCalls, '');
        });
      }
    }

    await t.test(`${id}: the build starts from an empty output folder`, () => {
      const parsed = steps.map(parseStep);
      const clean = parsed.findIndex((step) => step.run === 'rm -rf dist');
      const pair = parsed.slice(clean, clean + 2);
      assert.deepEqual(pair.map((step) => [step.run, step['working-directory']]), [['rm -rf dist', 'stdio-mcp'], ['npm run build', 'stdio-mcp']]);
      const [checkout, tools] = [makeJobCheckout(), makeTempDir('build-double')];
      writeFileSync(path.join(tools, 'npm'), '#!/bin/sh\n[ "$*" = "run build" ] && mkdir dist && echo built > dist/server.js\n');
      chmodSync(path.join(tools, 'npm'), 0o755);
      const dist = path.join(checkout, 'stdio-mcp', 'dist');
      mkdirSync(dist);
      writeFileSync(path.join(dist, 'stale'), '');
      const run = (step) => spawnSync('/bin/bash', ['-e', '-c', step.run], { cwd: path.join(checkout, step['working-directory']), env: { PATH: `${tools}:${process.env.PATH}` } }).status;
      assert.notEqual(run(pair[1]), 0, 'the double refuses an existing folder');
      assert.deepEqual(pair.map(run), [0, 0]);
      assert.deepEqual(readdirSync(dist), ['server.js']);
    });
  }
});
