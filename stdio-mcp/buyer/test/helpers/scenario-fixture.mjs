// One folder with one placeholder keystore file, and the child processes that work on the purchase store beside it. Every child gets the
// same paths, so a second child is a restart or a second process of the same wallet.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LISTING } from './admitted-inputs.mjs';
import { refusal } from './admitted-service.mjs';

const activationHook = new URL('./activation-hook.mjs', import.meta.url).href, CHILD = fileURLToPath(new URL('./admitted-child.mjs', import.meta.url));
const clientHook = new URL('./client-hold-hook.mjs', import.meta.url).href, TIMEOUT_MS = 90_000;
const SWITCH = fileURLToPath(new URL('./dacs/purchase-admission-state.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));

/** Whether this proof names the fixture's own files and one identity. */
function isProof(proof, { keystoreRealPath, databasePath, identity }) {
  return proof?.keystoreRealPath === keystoreRealPath && proof.path === databasePath && proof.ownerReleased === true && /^[0-9a-f]{32}$/.test(proof.identity)
    && proof.journalIdentity === proof.identity && (identity === undefined || proof.identity === identity);
}

/**
 * Resolve `{storeDir, keystoreRealPath, databasePath, runInAdmittedChild({scenario, job}), inspect(), dispose()}`. `scenario` is the URL of a
 * module whose default export runs in the child, and `job` is plain data for it. The run resolves the child's own answer
 * `{type: 'result', value, …}` or `{type: 'refused', code, …}`, or `{type: 'exited', code, signal}` when the child ended without one, each
 * with `pid` and with `log`, the child's stderr. With `job.barrier` that many children are opened one after the other and then start together.
 */
export async function createScenarioFixture() {
  const storeDir = await mkdtemp(join(tmpdir(), 'purchase-scenario-')), children = new Set(), waiting = [];
  let keystoreRealPath, identity, opening = Promise.resolve();
  try {
    const file = await open(join(storeDir, 'wallet.fixture'), 'wx', 0o600);
    try { await file.writeFile('test fixture path only\n'); } finally { await file.close(); }
    keystoreRealPath = await realpath(join(storeDir, 'wallet.fixture'));
  } catch (error) { await rm(storeDir, { recursive: true, force: true }); throw error; }
  const databasePath = keystoreRealPath + '.purchases.sqlite';

  const end = async child => {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    children.delete(child);
  };
  function start(scenario, job) {
    const env = { ...process.env, NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: job.activation ?? 'testnet-tp1', DACS_TEST_CLIENT_STATE_FILE: SWITCH };
    delete env.NODE_TEST_CONTEXT;
    const child = fork(CHILD, { env, execArgv: ['--import', activationHook, '--import', clientHook], serialization: 'json', stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    children.add(child);
    const answers = [], asked = [];
    let log = '', left = null;
    const answer = message => { const next = asked.shift(); if (next) next(message); else answers.push(message); };
    child.stderr.setEncoding('utf8').on('data', text => { log += text; });
    child.on('message', message => { if (message?.type) answer(message); });
    child.on('exit', (code, signal) => { left = { type: 'exited', code, signal }; for (const next of asked.splice(0)) next(left); });
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    child.on('exit', () => clearTimeout(timer));
    const next = () => answers.length || left ? Promise.resolve(answers.shift() ?? left) : new Promise(resolve => { asked.push(resolve); });
    async function open() {
      const started = await next();
      if (started.type !== 'started') return started;
      child.send({ type: 'run', scenario, job });
      return next();
    }
    return { child, log: () => log, open, next };
  }
  /** Wait until `count` children are ready. */
  const together = count => new Promise(resolve => { if (waiting.push(resolve) === count) for (const go of waiting.splice(0)) go(); });

  async function runInAdmittedChild({ scenario, job = {} }) {
    const own = { storeDir, keystoreRealPath, databasePath, ...identity !== undefined && { expectedIdentity: identity } };
    for (const [name, value] of Object.entries(own)) if (job[name] !== undefined && job[name] !== value) throw refusal('fixture_store_mismatch');
    let run;
    const opened = opening.then(async () => {
      run = start(scenario, { ...LISTING, ...job, ...own, ...identity !== undefined && { expectedIdentity: identity } });
      return run.open();
    });
    opening = opened.catch(() => {});
    let message = await opened;
    const check = async () => {
      const needed = ['ready', 'result'].includes(message.type);
      if ((needed || message.storeProof) && !isProof(message.storeProof, { keystoreRealPath, databasePath, identity })) { await end(run.child); throw refusal('fixture_store_mismatch'); }
      identity ??= message.storeProof?.identity;
    };
    await check();
    if (message.type === 'ready') {
      if (job.barrier) await together(job.barrier);
      run.child.send({ type: 'go' });
      message = await run.next();
      await check();
    }
    if (run.child.exitCode === null && run.child.signalCode === null) await once(run.child, 'exit');
    children.delete(run.child);
    return { ...message, pid: run.child.pid, log: run.log() };
  }
  async function dispose() {
    await Promise.all([...children].map(end));
    await rm(storeDir, { recursive: true, force: true });
  }
  const inspect = async () => {
    const answer = await runInAdmittedChild({ scenario: new URL('./inspect-scenario.mjs', import.meta.url).href, job: { role: 'inspect' } });
    if (answer.type !== 'result') throw Object.assign(refusal('fixture_inspect_failed'), { answer });
    return { ...answer.value, storeProof: answer.storeProof };
  };
  return { storeDir, keystoreRealPath, databasePath, runInAdmittedChild, inspect, dispose };
}

/** Run one scenario and return its value. A refusal or a crash fails the test with the child's own words. */
export async function resultOf(fixture, scenario, job) {
  const answer = await fixture.runInAdmittedChild({ scenario, job });
  if (answer.type !== 'result') throw new Error(`the child answered ${answer.type} ${answer.code}\n${answer.log}`);
  return answer.value;
}
