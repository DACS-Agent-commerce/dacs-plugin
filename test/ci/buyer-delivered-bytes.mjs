// Runs the buyer archive check on delivered archives. It is not part of `npm test`: it needs a folder with the approval record and
// the archives that were fetched for it, and fails without one. It serves the archives from that folder and sends nothing over the network.
//
//   DACS_BUYER_VERIFIER_FIXTURE_DIR=<absolute folder> node --test test/ci/buyer-delivered-bytes.mjs
//
// The folder holds `buyer-approval.json`, the record exactly as the repository variable has it, and `archives/`, the files that
// scripts/ci/verify-buyer-archives.mjs wrote for it. Node 22.23.3 runs the `buyer` job and the buyer runner of `npm run test:all`,
// Node 20.19.0 runs the `buyer-floor` job. Both files stay as they are, and every copy made here is removed again.
import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { candidateArchiveName } from '../../scripts/ci/sdk-input.mjs';
import { createFetchPlan, withOneByteChanged } from '../lib/buyer-fetch-double.mjs';
import { watchGate } from '../lib/buyer-gate-watch.mjs';
import { git, makeTempDir, REPO_ROOT, sha256 } from '../lib/gate-fixtures.mjs';
import { projectEnvironment, run, RUNNER, writeExecutable } from '../lib/matrix-fixtures.mjs';
import { BUYER_ROOTS, DEMOSDK, lockedPackages, makeBuyerCheckout, readJson, readWorkflow, runJob, VERIFIER } from '../lib/workflow-fixtures.mjs';

const FOLDER = 'DACS_BUYER_VERIFIER_FIXTURE_DIR';
const MAX_RECORD_BYTES = 16384;
/** Who runs the check on each Node release: a job of a workflow, or the buyer runner. */
const CALLERS = { '22.23.3': ['buyer', 'runner'], '20.19.0': ['buyer-floor'] };
const WORKFLOW_OF = { buyer: 'buyer-archives.yml', 'buyer-floor': 'buyer-archives.yml' };
const VERIFY_STEP = 'Verify the SDK archives';
const BUYER_ROW = { suite: 'Buyer execution suite', directory: 'stdio-mcp', prepare: 'buyer', commands: ['npm run test:buyer:expected', 'npm run test:buyer:installed'], runtimes: ['22.23.3'] };
const OWNER_LINES = 'approval record: the owner lines are not the two approved ones';

const isRegularFile = (file) => lstatSync(file, { throwIfNoEntry: false })?.isFile() === true;

/** Reads the folder. Fails unless it is absolute and holds the record and exactly one regular file for every archive that the committed buyer locks name. */
function readInputs(folder = '') {
  assert.ok(path.isAbsolute(folder), `${FOLDER} is not set to an absolute folder`);
  const [recordFile, archives] = ['buyer-approval.json', 'archives'].map((name) => path.join(folder, name));
  assert.ok(isRegularFile(recordFile), `${FOLDER} holds no buyer-approval.json`);
  const record = readFileSync(recordFile, 'utf8');
  assert.ok(record.length > 0 && Buffer.byteLength(record) <= MAX_RECORD_BYTES, `buyer-approval.json is not 1 to ${MAX_RECORD_BYTES} bytes`);
  const demosdk = readJson(path.join(REPO_ROOT, BUYER_ROOTS[0], 'package-lock.json')).packages[`node_modules/${DEMOSDK}`];
  const items = [...lockedPackages(REPO_ROOT), { name: DEMOSDK, version: demosdk.version, integrity: demosdk.integrity }].sort((first, second) => (first.name < second.name ? -1 : 1))
    .map((item) => ({ ...item, sha512: Buffer.from(item.integrity.slice('sha512-'.length), 'base64').toString('hex'), file: path.join(archives, candidateArchiveName(item)) }));
  const found = existsSync(archives) ? readdirSync(archives).sort() : [];
  assert.deepEqual(found, items.map(({ file }) => path.basename(file)).sort(), `${FOLDER} does not hold exactly the archives that the locks name`);
  for (const { file } of items) assert.ok(isRegularFile(file), `${path.basename(file)} is not a regular file`);
  const { revision, packages } = JSON.parse(record);
  for (const item of items) item.url = item.name === DEMOSDK ? demosdk.resolved : packages.find(({ name }) => name === item.name).locator;
  return { recordFile, record, revision, items, plan: Object.fromEntries(items.map(({ url, file }) => [url, { kind: 'file', file }])) };
}

/** A checkout with the committed scripts, manifests and locks; its verifier is the committed one, with its own expected values. */
function committedCheckout() {
  const checkout = makeBuyerCheckout();
  cpSync(path.join(REPO_ROOT, VERIFIER), path.join(checkout, VERIFIER));
  return checkout;
}

/** A folder with an `npm` that logs each call, with the sha512 of a file that is added to the cache, and succeeds. */
function loggingNpm() {
  const folder = makeTempDir('buyer-npm');
  const log = path.join(folder, 'calls.jsonl');
  writeExecutable(path.join(folder, 'npm'), `#!/usr/bin/env node
const { createHash } = require('node:crypto');
const { appendFileSync, readFileSync } = require('node:fs');
const argv = process.argv.slice(2);
const sha512 = argv[0] === 'cache' ? createHash('sha512').update(readFileSync(argv[2])).digest('hex') : undefined;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ cwd: process.cwd(), argv, sha512 }) + '\\n');
`);
  return { folder, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []) };
}

/**
 * Runs one job up to its installs. `verify` is the exit status and the stderr of the verifier, `receipt` its stdout with the
 * folder it names, `left` the files in that folder, and `gate` the exit status of the SDK input check, or null when it did not run.
 */
async function runInJob(job, checkout, record, { npm, options }) {
  const result = await runJob(readWorkflow(WORKFLOW_OF[job]), job, checkout, { vars: { DACS_BUYER_APPROVAL_RECORD: record }, npm: npm.folder, env: { NODE_OPTIONS: options } });
  const { status, stderr, stdout } = result.step(VERIFY_STEP);
  const candidateDir = result.env.DACS_BUYER_CANDIDATE_DIR;
  const left = readdirSync(candidateDir).sort();
  rmSync(result.env.RUNNER_TEMP, { recursive: true, force: true });
  return { verify: [status, stderr], receipt: { stdout, candidateDir }, left, gate: result.steps.find(({ run: command }) => command?.startsWith('node scripts/ci/sdk-input.mjs --prepare buyer ')).status };
}

/** Runs the committed buyer runner, which itself takes only the exact receipt and removes its files. Its outcome gives the exit status of the verifier or of the SDK input check that stopped it. */
async function runInRunner(checkout, record, { npm, options }) {
  const folder = makeTempDir('buyer-driver');
  const [driver, answer] = ['driver.mjs', 'answer.json'].map((name) => path.join(folder, name));
  writeFileSync(driver, `import { writeFileSync } from 'node:fs';
import { runBuyerRow } from ${JSON.stringify(path.join(checkout, RUNNER))};
writeFileSync(${JSON.stringify(answer)}, JSON.stringify(await runBuyerRow(${JSON.stringify(BUYER_ROW)})));
`);
  const { status, stderr } = await run(process.execPath, [driver], { cwd: checkout, env: projectEnvironment(checkout, { PATH: `${npm.folder}:${process.env.PATH}`, NODE_OPTIONS: options, DACS_BUYER_APPROVAL_RECORD: record }) });
  assert.equal(status, 0, stderr);
  const { result, cause = '' } = readJson(answer);
  const stopped = { 'fail buyer-verify-refused': [1, null], 'unverifiable buyer-verify-unavailable': [2, null], 'unverifiable sdk-input-unavailable': [0, 2], 'pass ': [0, 0] }[`${result} ${cause}`];
  assert.ok(stopped, `the runner ended with ${result} ${cause}`);
  return { verify: [stopped[0], stopped[0] === 0 ? '' : stderr], gate: stopped[1] };
}

/** Runs `caller` on `record` with the archives served from `plan`; `remove` names a file to remove between the verifier and the SDK input check. */
async function runCaller(caller, checkout, { record, plan, remove }) {
  const [double, gate, npm] = [createFetchPlan(plan), watchGate({ remove }), loggingNpm()];
  const settings = { npm, options: `${double.env.NODE_OPTIONS} ${gate.option}` };
  const result = await (caller === 'runner' ? runInRunner(checkout, record, settings) : runInJob(caller, checkout, record, settings));
  const calls = npm.calls();
  return {
    ...result, requests: double.requests().sort(), gateCalls: gate.calls().length,
    added: calls.filter(({ argv }) => argv[0] === 'cache').map(({ argv, sha512 }) => [path.basename(argv[2]), sha512]),
    installs: calls.filter(({ argv }) => argv[0] === 'ci').map(({ cwd }) => path.relative(checkout, cwd)),
  };
}

test('both buyer jobs and the buyer runner accept the approval record with its delivered archives, and refuse a changed byte or citation', { concurrency: 2 }, async (t) => {
  const callers = CALLERS[process.versions.node];
  assert.ok(callers, `this file runs on Node ${Object.keys(CALLERS).join(' or ')}, not on ${process.versions.node}`);
  const { recordFile, record, revision, items, plan } = readInputs(process.env[FOLDER]);
  const inputs = () => [recordFile, ...items.map(({ file }) => file)].map((file) => sha256(readFileSync(file)));
  const before = inputs();
  const rows = items.map(({ name, version, sha512 }) => ({ name, version, sha512 }));
  const urls = items.map(({ url }) => url).sort();
  const files = items.map(({ file }) => path.basename(file));

  await Promise.all(callers.map((caller) => t.test(caller, async (sub) => {
    const checkout = committedCheckout();
    const start = (change = {}) => runCaller(caller, checkout, { record, plan, ...change });
    const refuses = async (label, change, [status, line], requests) => {
      const found = await start(change);
      assert.deepEqual([found.verify, found.gate, found.gateCalls, found.added, found.installs, found.left ?? []], [[status, `${line}\n`], null, 0, [], [], []], label);
      if (requests) assert.deepEqual(found.requests, requests, label);
    };

    const accepted = await start();
    assert.deepEqual([accepted.verify, accepted.gate, accepted.gateCalls === 0], [[0, ''], 0, false]);
    assert.deepEqual([accepted.requests, accepted.added, accepted.installs], [urls, items.map(({ sha512 }, index) => [files[index], sha512]), BUYER_ROOTS]);
    if (accepted.receipt) {
      const { stdout, candidateDir } = accepted.receipt;
      assert.equal(stdout, `${JSON.stringify({ revision, candidateDir, archives: rows })}\n`);
      assert.deepEqual(accepted.left, [...files].sort());
    }

    const gateExits = {};
    for (const [index, { name, url, file }] of items.entries()) {
      const changed = withOneByteChanged(file);
      try {
        await refuses(`${name} with one other byte`, { plan: { ...plan, [url]: { kind: 'file', file: changed } } }, [2, `${JSON.stringify(name)}: downloaded archive sha512 mismatch`]);
      } finally {
        rmSync(path.dirname(changed), { recursive: true, force: true });
      }
      await refuses(`${name} behind another host`, { plan: { ...plan, [url]: { kind: 'redirect', location: 'https://other.invalid/a.tgz' } } }, [1, `${JSON.stringify(name)}: unsafe redirect`]);
      const removed = await start({ remove: files[index] });
      assert.deepEqual([removed.verify, removed.gate, removed.added, removed.installs], [[0, ''], 2, [], []], `${name} removed before the SDK input check`);
      gateExits[files[index]] = removed.gate;
    }
    const given = JSON.parse(record);
    const [first, second] = given.ownerLines;
    for (const [label, ownerLines] of [['in the other order', [second, first]], ['with one other digit', [first, second.replace(/.$/, (digit) => (digit === '0' ? '1' : '0'))]]]) {
      await refuses(`owner lines ${label}`, { record: JSON.stringify({ ...given, ownerLines }) }, [2, OWNER_LINES], []);
    }
    sub.diagnostic(JSON.stringify({ caller, head: git(REPO_ROOT, ['rev-parse', 'HEAD']), runtime: process.versions.node, revision, archives: rows, receipt: accepted.receipt?.stdout.trimEnd(), gateExits: { accepted: accepted.gate, ...gateExits } }));
  })));
  assert.deepEqual(inputs(), before, 'the record and the archives are unchanged');
});
