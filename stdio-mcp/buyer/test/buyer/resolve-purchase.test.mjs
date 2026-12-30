// The command with which a person repairs the records of one part of a purchase: what it shows, what it asks and when it calls the lane.
// The wallet, journal, ledger, lane, evidence and reconciliation are the shipped ones on files in a temporary folder. The terminal, the clock,
// the settings and the chain's answer are scripted. Two tests use a real terminal of their own. No key, network or node.
import assert from 'node:assert/strict';
import {execFile, execFileSync, spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test as nodeTest} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {createApprovalTerminal} from '../../src/approval-terminal.mjs';

const self = fileURLToPath(import.meta.url), isChild = ['terminal', 'pty-exec', 'kill-run', 'pty-prompt', 'terminal-live', 'signal-run', 'pty-signal', 'hold-lock'].includes(process.argv[2]);
const test = isChild ? () => {} : nodeTest;
// The fixture comes first: its loader hooks have to be there before anything loads the client.
const {ceiling, client, CONFIRM_REFUSED, dem, DISPATCH_WITHHELD, PRICE, purchaseId, SENT, STORAGE, withSettlementHistory, world} = isChild ? {} : await import('./reconcile-fixture.mjs');
const {createPurchaseViewMapper} = isChild ? {} : await import('../../src/buyer-adapter.mjs'), {limitRefusal, outcomeOf} = isChild ? {} : await import('../../src/outcomes.mjs');
const {createColdStatus} = isChild ? {} : await import('../../src/cold-status.mjs');
const {stepFeeCeilings} = isChild ? {} : await import('../../src/fee-ceilings.mjs');
const {createPurchaseFactory, createPurchaseRuntime, resolutionPortsOf} = isChild ? {} : await import('../../src/runtime.mjs');
const {DEC16_TESTNET} = isChild ? {} : await import('../../src/admission.mjs'), {BLOCK_ONE_HASH} = await import('../helpers/block-one.mjs');
const {trustedNode} = isChild ? {} : await import('../helpers/enrollment-proof-fixture.mjs');
const rpMod = await import('../../src/resolve-purchase.mjs');
const {readTerminalLine, resolvePurchase, discardTerminalInput} = rpMod;
const ENTRY = fileURLToPath(new URL('../../src/resolve-purchase.mjs', import.meta.url));
const NAME = 'Ann Example', AT = '2026-12-24T09:00:00.000Z', LATER = '2026-12-24T11:30:00.000Z', CONFIG = Object.freeze({config: 'one'});
const UNAVAILABLE = 'approval_terminal_unavailable', UNMATCHED = 'unmatched-reservation', ANCHOR_OPEN = 'anchor-readback-unavailable';
const NOTICE = 'Opening runs the same checks as starting the app. It can finish work already proved for any purchase, including recording a payment or freeing a reserved amount. '
  + 'Stopping does not undo that work. Your confirmation covers only the part shown below.';
const UNCLEAR = 'The records give no clear answer. I cannot offer a repair.', CANNOT = 'This command cannot repair these records. Keep all files and ask for help.';
const CHANGED = 'Something changed or could not be read again. I did not apply this repair. Start the command again.';
const UNCONFIRMED = 'I cannot confirm the result. Check the records again before another attempt.';
const NOT_YET = 'This version cannot open the wallet yet. Nothing was changed. (purchase_composition_invalid)';
const STOPPING = 'Stopping after this step.', INTERRUPTED = 'I cannot confirm the result of this repair. You can safely start this command again: it reads the records first.';
const CUT = 'This step did not end in time, and I cannot confirm its result. The wallet lock may be left behind. Follow "Locks" in BUYER.md before you start again.';
const QUESTION = 'To confirm exactly this, type the purchase ID. Press Enter to stop.', ASKS_NAME = 'Type your name for the record. Press Enter to stop.';
const repaired = (part, id) => `Repaired ${part} for ${id}. Restart the app to check the whole purchase and any remaining hold.`;
/** What the command itself gives the factory: no client, no page and no password. */
const recordsOnlySeams = () => ({recordsOnly: true, disconnect: new AbortController(), stopWithClient: page => page});
const keyOf = (id, stage) => JSON.stringify([id, stage]), stopped = () => { throw Error('stopped here'); };

/**
 * One run with a real terminal: the shipped lease and line reader over small scripted records, where the ledger has an amount that the
 * journal does not know. The lines are typed on the other side of that terminal. Prints what happened, with all that the terminal showed.
 */
async function atTerminal({id, args = [id], lines = [], until}) {
  const events = [], calls = [], master = Number(process.env.DEMO_MASTER), parts = {priceOs: 1_500_000_000n, networkFeeOs: 1n, storageFeeOs: 0n};
  const operation = {id, status: 'awaiting_approval', state: {protocol: {stage: 'agreement-anchored'}}}, record = {key: keyOf(id, 'payment'), purchaseId: id, stage: 'payment',
    day: '2026-12-24', parts, remaining: parts, released: false, revision: 3, settlements: [], moves: []};
  if (master) for (const line of lines) writeSync(master, line);
  const answer = await resolvePurchase({args, clock: {now: () => Date.parse(AT)}, terminal: {...createApprovalTerminal(), discardTerminalInput, readTerminalLine},
    loadSettings: async () => { events.push('settings'); return CONFIG; },
    createColdStatus: () => async () => { events.push('status'); return {purchaseId: id, status: operation.status, stage: operation.state.protocol.stage}; },
    openPorts: async () => {
      events.push('open');
      return {heldStep: () => UNMATCHED, readers: {operation: () => operation, history: () => []}, ledger: {keyedAll: () => [record]}, settlementEvidence: {}, withSettlementHistory: assert.fail,
        journal: {withLock: work => work({}), liveView: () => ({revision: 1, entries: {}, reservations: [], moves: [], settlementIntents: [], resolutionAudit: []})},
        lane: {async resolveMismatch(owner, request) { calls.push(request); }}, async close() { events.push('close'); }};
    }});
  let shown = '';
  const bytes = Buffer.alloc(4096);
  while (until && !shown.includes(until)) shown += bytes.toString('utf8', 0, readSync(master, bytes));
  console.log(JSON.stringify({answer, events, calls, shown}, (_, value) => typeof value === 'bigint' ? String(value) : value));
  process.exitCode = answer === 'resolved' ? 0 : 1;
}
/** Runs `atTerminal` in a process of its own, with a private controlling terminal or with none, and answers `{code, stdout, stderr}`. */
async function child(given, {detached = false, input = '', env = {}, extra = []} = {}) {
  const launcher = fileURLToPath(new URL('../helpers/pty-launcher.py', import.meta.url)), node = [process.execPath, '--disable-warning=ExperimentalWarning', self, 'terminal', JSON.stringify(given), ...extra];
  const running = promisify(execFile)(detached ? 'setsid' : 'python3', detached ? ['--wait', ...node] : [launcher, ...node], {env: {PATH: process.env.PATH, ...env}, timeout: 60_000});
  running.child.stdin.end(input);
  const {code = 0, stdout, stderr} = await running.catch(error => error);
  return {code, stdout, stderr};
}

/** Runs an arbitrary Node command under this process's controlling PTY, reading everything written to `/dev/tty` via DEMO_MASTER. */
async function ptyExec({argv, env = {}, input = ''}) {
  const {ReadStream} = await import('node:tty');
  const master = Number(process.env.DEMO_MASTER);
  const masterStream = new ReadStream(master);
  let stdout = '', stderr = '', shown = '';
  masterStream.on('data', chunk => { shown += chunk.toString('utf8'); });
  masterStream.on('error', () => {});
  const childProc = spawn(process.execPath, argv, {env: {PATH: process.env.PATH, ...env}, stdio: ['pipe', 'pipe', 'pipe']});
  childProc.stdout.on('data', chunk => { stdout += chunk; });
  childProc.stderr.on('data', chunk => { stderr += chunk; });
  childProc.stdin.end(input);
  const [code, signal] = await once(childProc, 'close');
  await new Promise(resolve => setTimeout(resolve, 20));
  process.stdout.write(JSON.stringify({code, signal, stdout, stderr, shown}) + '\n', () => process.exit(0));
}

/** Runs `entry` directly in a detached child (no controlling terminal) or on a real PTY via `pty-launcher.py`. */
async function runGuarded(args, {detached = false, input = '', env = {}} = {}) {
  const launcher = fileURLToPath(new URL('../helpers/pty-launcher.py', import.meta.url));
  const nodeArgs = ['--disable-warning=ExperimentalWarning', ENTRY, ...args];
  if (detached) {
    const running = promisify(execFile)('setsid', ['--wait', process.execPath, ...nodeArgs], {env: {PATH: process.env.PATH, ...env}, timeout: 60_000});
    running.child.stdin.end(input);
    const {code = 0, stdout = '', stderr = ''} = await running.catch(error => error);
    return {code, stdout, stderr, shown: ''};
  }
  const running = promisify(execFile)('python3', [launcher, process.execPath, '--disable-warning=ExperimentalWarning', self, 'pty-exec', JSON.stringify({argv: nodeArgs, env, input})], {env: {PATH: process.env.PATH}, timeout: 60_000});
  const {stdout} = await running;
  return JSON.parse(stdout);
}

/** Builds a deterministic local testnet fetchImpl for real createPurchaseFactory runs without network access. */
function localTestnetFetch(DEC16_TESTNET_IN, BLOCK_ONE_HASH_IN) {
  const BLOCK_TWO = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
  const blockReply = number => {
    if (number === 0) return {result: 400, response: 'error', extra: 'Block number not provided', require_reply: false};
    if (number === '0') return {result: 200, require_reply: false, extra: '', response: {number: 0, hash: DEC16_TESTNET_IN.chainIdentity}};
    const hashes = [DEC16_TESTNET_IN.chainIdentity, BLOCK_ONE_HASH_IN, BLOCK_TWO];
    return {result: 200, require_reply: false, extra: '', response: {id: number + 1, number, hash: hashes[number], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {},
      content: {previousHash: hashes[number - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {}, per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {}}}};
  };
  return async (url, init) => {
    const {message, data} = JSON.parse(init.body).params[0];
    const body = message === 'getBlockByNumber' ? blockReply(data.blockNumber) : {result: 200, response: 2, require_reply: false, extra: ''};
    const response = new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}});
    return Object.defineProperty(response, 'url', {value: String(url)});
  };
}

/** Child runner for real SIGKILL crash-cut recovery tests over the real purchase factory and disk files. */
async function killRun({stateDir, keystorePath, id, cut, at, lines}) {
  const {DEC16_TESTNET: TNET} = await import('../../src/admission.mjs'), B1 = BLOCK_ONE_HASH;
  const {trustedNode: tn} = await import('../helpers/enrollment-proof-fixture.mjs');
  const {createColdStatus: coldStatus} = await import('../../src/cold-status.mjs');
  const {stepFeeCeilings: feeCeilings} = await import('../../src/fee-ceilings.mjs');
  const {createPurchaseFactory: makeFactory, createPurchaseRuntime: makeRuntime, resolutionPortsOf: portsOf} = await import('../../src/runtime.mjs');
  const fetchImpl = localTestnetFetch(TNET, B1), clock = {now: () => Date.parse(at)};
  const {purchaseConfig} = await makeRuntime({
    DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '100', DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: keystorePath,
    DEMOS_RPC_URL: 'https://rpc.invalid/', DACS_DIRECTORY_ORIGIN: 'https://directory.invalid',
  }, {fetchImpl, now: clock.now, purchaseConfig: {trustedNode: tn, approvalOrigin: 'https://buyer.invalid'}});
  const seams = {fetchImpl, directoryFetchImpl: fetchImpl, chainFetchImpl: fetchImpl, clock, stepFeeCeilings: feeCeilings, ...recordsOnlySeams(), exit: () => process.exit(2)};
  const waiting = [...lines], shown = [], calls = [];
  const freezeForKill = () => {
    process.stdout.write('READY_TO_KILL\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
  };
  const answer = await resolvePurchase({
    args: [id], clock,
    terminal: {acquire: () => ({write: s => shown.push(s), close() {}}), discardTerminalInput() {}, readTerminalLine: () => waiting.shift() ?? null},
    loadSettings: async () => purchaseConfig,
    createColdStatus: coldStatus,
    async openPorts(cfg) {
      const factory = makeFactory(cfg, seams);
      try {
        const published = await factory.get(), ports = portsOf(published);
        const realSettle = ports.ledger.settle.bind(ports.ledger);
        if (cut === 'before-ledger') {
          ports.ledger.settle = () => { freezeForKill(); };
        } else if (cut === 'after-ledger') {
          ports.ledger.settle = (...args) => { const res = realSettle(...args); freezeForKill(); return res; };
        }
        const realResolve = ports.lane.resolveMismatch.bind(ports.lane);
        return Object.freeze({
          ...ports,
          lane: {...ports.lane, resolveMismatch: (owner, req) => { calls.push(req); return realResolve(owner, req); }},
          heldStep: factory.heldStep,
          close: factory.close,
        });
      } catch (error) { await factory.close().catch(() => {}); throw error; }
    },
  });
  console.log(JSON.stringify({answer, callsCount: calls.length, calls: calls.map(({kind, proof}) => ({kind, operatorId: proof.operatorId, assertedAt: proof.assertedAt, settlementId: proof.settlementId})), shown: shown.join('')}));
  process.exitCode = answer === 'resolved' ? 0 : 1;
}

/** Reads the exact POSIX termios state string of `/dev/tty` via `stty -g`. */
function ttyMode() {
  const fd = openSync('/dev/tty', 'r');
  try { return execFileSync('stty', ['-g'], {stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8'}).trim(); } finally { closeSync(fd); }
}

/** Child running `resolvePurchase` on the controlling `/dev/tty`, optionally injecting an error during input discard. */
async function terminalLive({id, failDiscard = false}) {
  const calls = [], parts = {priceOs: 1_500_000_000n, networkFeeOs: 1n, storageFeeOs: 0n};
  const operation = {id, status: 'awaiting_approval', state: {protocol: {stage: 'agreement-anchored'}}};
  const record = {key: keyOf(id, 'payment'), purchaseId: id, stage: 'payment', day: '2026-12-24', parts, remaining: parts, released: false, revision: 3, settlements: [], moves: []};
  const discard = failDiscard && discardTerminalInput
    ? () => discardTerminalInput({readSync: () => { throw Object.assign(Error('forced tty read failure'), {code: 'EIO'}); }})
    : discardTerminalInput;
  const answer = await resolvePurchase({
    args: [id], clock: {now: () => Date.parse(AT)},
    terminal: {...createApprovalTerminal(), ...(discard && {discardTerminalInput: discard}), readTerminalLine},
    loadSettings: async () => CONFIG,
    createColdStatus: () => async () => ({purchaseId: id, status: operation.status, stage: operation.state.protocol.stage}),
    openPorts: async () => ({
      heldStep: () => UNMATCHED, readers: {operation: () => operation, history: () => []}, ledger: {keyedAll: () => [record]},
      settlementEvidence: {}, withSettlementHistory: assert.fail,
      journal: {withLock: work => work({}), liveView: () => ({revision: 1, entries: {}, reservations: [], moves: [], settlementIntents: [], resolutionAudit: []})},
      lane: {async resolveMismatch(owner, request) { calls.push(request); }}, async close() {},
    }),
  });
  console.log(JSON.stringify({answer, calls: calls.map(({kind, proof}) => [kind, proof.operatorId, proof.assertedAt, proof.stage])}));
  process.exitCode = answer === 'resolved' ? 0 : 1;
}

/**
 * Interactive PTY controller launched via `pty-launcher.py`: records `stty -g` before and after, runs `terminal-live`,
 * sends `beforeStart` bytes before spawning and each `{waitFor, send}` step after its exact prompt appears on `/dev/tty`.
 */
async function ptyPrompt({id, beforeStart = [], steps = [], failDiscard = false}) {
  const {ReadStream} = await import('node:tty');
  const master = Number(process.env.DEMO_MASTER), modeBefore = ttyMode();
  const masterStream = new ReadStream(master);
  let shown = '', stdout = '', stderr = '', stepIndex = 0;
  for (const chunk of beforeStart) writeSync(master, chunk);
  const advance = () => {
    while (stepIndex < steps.length && shown.includes(steps[stepIndex].waitFor)) {
      const {send} = steps[stepIndex++];
      if (send) writeSync(master, send);
    }
  };
  masterStream.on('data', chunk => { shown += chunk.toString('utf8'); advance(); });
  masterStream.on('error', () => {});
  const childProc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', self, 'terminal-live', JSON.stringify({id, failDiscard})], {
    env: {PATH: process.env.PATH}, stdio: ['pipe', 'pipe', 'pipe'],
  });
  childProc.stdout.on('data', chunk => { stdout += chunk; });
  childProc.stderr.on('data', chunk => { stderr += chunk; });
  childProc.stdin.end();
  const [code, signal] = await once(childProc, 'close');
  await new Promise(resolve => setTimeout(resolve, 25));
  const modeAfter = ttyMode();
  process.stdout.write(JSON.stringify({code, signal, stdout, stderr, shown, modeBefore, modeAfter}) + '\n', () => process.exit(0));
}

/** Runs `ptyPrompt` in a child with a private controlling terminal via `pty-launcher.py`. */
async function runPtyPrompt(spec) {
  const launcher = fileURLToPath(new URL('../helpers/pty-launcher.py', import.meta.url));
  const {stdout} = await promisify(execFile)('python3', [launcher, process.execPath, '--disable-warning=ExperimentalWarning', self, 'pty-prompt', JSON.stringify(spec)], {
    env: {PATH: process.env.PATH}, timeout: 60_000,
  });
  return JSON.parse(stdout);
}

/**
 * Child runner for real-signal tests over the real journal, wallet lock, ledger and reservation lane. It prints READY and waits at `moment`,
 * for good with `hangs`. At a moment that ends in `-end` it sends itself `sig` as the last thing the step does. Each line of the command goes
 * to stdout at once as SAYS, also when `closedWindow` makes the terminal fail from the pause on, and EXIT names the timers and how long the
 * one with `stopMs` waited.
 */
async function signalRun({dir, keystorePath, id, moment, at, lines = [], useTty = false, sig, stopMs, hangs = false, failsWith, closedWindow = false}) {
  const timers = [], {setTimeout: startTimer} = globalThis;
  globalThis.setTimeout = (work, ms, ...rest) => {
    const entry = {ms, from: performance.now(), hasRef: null}, timer = startTimer(work, ms, ...rest);
    timers.push(entry);
    queueMicrotask(() => { entry.hasRef = timer.hasRef(); });
    return timer;
  };
  process.on('exit', () => {
    const own = timers.find(({ms}) => ms === stopMs);
    writeSync(1, 'EXIT:' + JSON.stringify({timers: timers.map(({ms, hasRef}) => [ms, hasRef]), waited: own ? performance.now() - own.from : null}) + '\n');
  });
  const {SpendLedger} = await import('../../../dist/spend.js');
  const {createPurchaseJournal} = await import('../../src/journal.mjs');
  const {createReservationLane} = await import('../../src/reservation-lane.mjs');
  const demOs = 1_000_000_000n, feeOs = 18n * demOs;
  const clock = {now: () => Date.parse(at)}, dateClock = () => new Date(clock.now());
  const ledger = new SpendLedger(dir, 100n * demOs, dateClock);
  const journal = createPurchaseJournal({keystorePath});
  const opId = id, reservedWriteId = `dem-transfer:${'0x' + 'b'.repeat(64)}:1`;
  const expectedBinding = {purchaseId: id, operationId: opId, stage: 'payment', reservedWriteId};
  const verifiedOutcome = Object.freeze({kind: 'executed', feeOs});
  const lane = createReservationLane({
    ledger, journal, clock: dateClock, currentHistorySeq: () => 5,
    isVerifiedEvidence: (outcome, bound) => outcome === verifiedOutcome && bound?.purchaseId === expectedBinding.purchaseId
      && bound?.operationId === expectedBinding.operationId && bound?.stage === expectedBinding.stage && bound?.reservedWriteId === expectedBinding.reservedWriteId,
  });
  const operation = {id, status: 'payment_uncertain', state: {protocol: {stage: 'payment-handoff'}}};
  let isClosed = false;
  const pauseForSignal = async () => {
    isClosed = closedWindow;
    process.stdout.write('READY\n');
    if (hangs) {
      setInterval(() => {}, 1000);
      await new Promise(() => {});
    }
    await once(process.stdin, 'data');
  };
  let historyCalls = 0, updateCalls = 0, passes = 0;
  const wrappedJournal = {...journal, async updateUnderOwner(owner, mutator) {
    const res = await journal.updateUnderOwner(owner, mutator);
    updateCalls++;
    if (moment === 'second-lock-repair' && updateCalls === 1) {
      await pauseForSignal();
      if (failsWith) throw Object.assign(Error('forced failure'), {code: failsWith});
    }
    return res;
  }};
  const countedJournal = {...journal, async withLock(work) {
    const pass = ++passes, result = await journal.withLock(work);
    if (moment === ['first-lock-end', 'second-lock-end'][pass - 1]) process.kill(process.pid, sig);
    return result;
  }};
  const laneWithHook = createReservationLane({
    ledger, journal: wrappedJournal, clock: dateClock, currentHistorySeq: () => 5,
    isVerifiedEvidence: (outcome, bound) => outcome === verifiedOutcome && bound?.purchaseId === expectedBinding.purchaseId
      && bound?.operationId === expectedBinding.operationId && bound?.stage === expectedBinding.stage && bound?.reservedWriteId === expectedBinding.reservedWriteId,
  });
  const waiting = [...lines], shown = [];
  const terminal = useTty
    ? {...createApprovalTerminal(), discardTerminalInput, readTerminalLine}
    : {acquire: () => ({write(s) {
      process.stdout.write('SAYS:' + JSON.stringify(s) + '\n');
      if (isClosed) throw Object.assign(Error(UNAVAILABLE), {code: UNAVAILABLE});
      shown.push(s);
    }, close() {}}), discardTerminalInput() {}, readTerminalLine: () => waiting.shift() ?? null};
  const answer = await resolvePurchase({
    args: [id], clock, terminal, ...(stopMs && {stopMs}),
    loadSettings: async () => CONFIG,
    createColdStatus: () => async () => ({purchaseId: id, status: operation.status, stage: operation.state.protocol.stage}),
    async openPorts() {
      await journal.open();
      if (moment === 'open') await journal.withLock(pauseForSignal);
      if (moment === 'open-end') process.kill(process.pid, sig);
      return {
        heldStep: () => UNMATCHED,
        journal: countedJournal,
        ledger,
        lane: moment === 'second-lock-repair' ? laneWithHook : lane,
        readers: {
          operation: () => operation,
          history: () => [],
          passiveVerification: async () => ({status: 'verified', stage: 'payment', operationId: opId, evidence: {feeOs}}),
        },
        settlementEvidence: {
          acceptPassiveResult: () => verifiedOutcome,
          isVerifiedEvidence: outcome => outcome === verifiedOutcome,
        },
        withSettlementHistory: async (owner, purchaseId, stage, work) => {
          historyCalls++;
          if ((moment === 'first-lock' && historyCalls === 1) || (moment === 'second-lock-reread' && historyCalls === 2)) await pauseForSignal();
          return work({records: [], laneOwner: owner, readChecked: async () => []});
        },
        async close() {},
      };
    },
  });
  process.stdout.write('RESULT:' + JSON.stringify({answer, passes, shown: shown.join('')}) + '\n');
  process.exitCode = answer === 'resolved' ? 0 : 1;
}

/** PTY controller that sends a real signal to `signal-run` while blocked at the first prompt. */
async function ptySignal({dir, keystorePath, id, at, sig = 'SIGINT'}) {
  const {ReadStream} = await import('node:tty');
  const master = Number(process.env.DEMO_MASTER), lockPath = `${keystorePath}.purchase-lock`;
  const masterStream = new ReadStream(master);
  let shown = '', stdout = '', stderr = '', sent = false, lockedAtQuestion = null;
  const childProc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', self, 'signal-run', JSON.stringify({dir, keystorePath, id, moment: 'at-question', at, useTty: true})], {
    env: {PATH: process.env.PATH}, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let killTimer;
  masterStream.on('data', chunk => {
    shown += chunk.toString('utf8');
    if (!sent && shown.includes(ASKS_NAME)) {
      sent = true;
      lockedAtQuestion = existsSync(lockPath);
      childProc.kill(sig);
      killTimer = setTimeout(() => { if (childProc.exitCode === null && childProc.signalCode === null) childProc.kill('SIGKILL'); }, 3000);
    }
  });
  masterStream.on('error', () => {});
  childProc.stdout.on('data', chunk => { stdout += chunk; });
  childProc.stderr.on('data', chunk => { stderr += chunk; });
  childProc.stdin.end();
  const [code, signal] = await once(childProc, 'close');
  clearTimeout(killTimer);
  await new Promise(resolve => setTimeout(resolve, 25));
  process.stdout.write(JSON.stringify({code, signal, stdout, stderr, shown, lockedAtQuestion, lockedAfter: existsSync(lockPath)}) + '\n', () => process.exit(0));
}

if (process.argv[2] === 'hold-lock') {
  const {createPurchaseJournal} = await import('../../src/journal.mjs');
  await createPurchaseJournal({keystorePath: process.argv[3]}).withLock(async () => {
    console.log('held');
    process.stdin.resume();
    await once(process.stdin, 'end');
  });
}
if (process.argv[2] === 'terminal') await atTerminal(JSON.parse(process.argv[3]));
if (process.argv[2] === 'pty-exec') await ptyExec(JSON.parse(process.argv[3]));
if (process.argv[2] === 'kill-run') await killRun(JSON.parse(process.argv[3]));
if (process.argv[2] === 'pty-prompt') await ptyPrompt(JSON.parse(process.argv[3]));
if (process.argv[2] === 'terminal-live') await terminalLive(JSON.parse(process.argv[3]));
if (process.argv[2] === 'signal-run') await signalRun(JSON.parse(process.argv[3]));
if (process.argv[2] === 'pty-signal') await ptySignal(JSON.parse(process.argv[3]));

const parts = (priceOs, networkFeeOs, storageFeeOs) => ({priceOs, networkFeeOs, storageFeeOs});
const text = amounts => Object.fromEntries(Object.entries(amounts).map(([name, amount]) => [name, String(amount)]));
/** The saved status as the shipped view of a purchase shows it, read before anything is opened. */
function savedView(w, id) {
  const operation = w.readers.operation(id);
  if (!operation) throw Object.assign(Error('no such purchase'), {code: 'purchase_not_found'});
  return createPurchaseViewMapper({readers: w.readers, guard: {reapproval: stopped}, guards: {effectsStoppedReason: () => null}, clock: w.clock, handoffTtlMs: 86_400_000, outcomeOf, heldStep: () => null})(operation);
}
/**
 * Runs the command for `id` over the wallet files of `w`, which are opened again as a new process does, with the ordinary reconciliation.
 * `lines` are the typed answers, or functions that do something first and then answer. `ports` may change what the command is given.
 */
async function command(w, id, {lines = [NAME, id], args = [id], at = AT, ports: change = given => given, open = async () => {}, write = () => {}, terminal = {}, cold = asked => savedView(w, asked), settings = CONFIG} = {}) {
  const run = {events: [], shown: '', calls: [], accepted: [], errors: [], atPrompt: []}, waiting = [...lines], {error} = console, lock = `${w.keystoreRealPath}.purchase-lock`;
  const lease = {write(shown) { run.events.push('write'); write(shown, run); run.shown += shown; }, close() { run.events.push('release'); }};
  console.error = (...words) => run.errors.push(words.join(' '));
  try {
    run.answer = await resolvePurchase({args, clock: {now: () => Date.parse(at)},
      terminal: {acquire() { run.events.push('acquire'); return lease; }, discardTerminalInput() { run.events.push('clear'); }, async readTerminalLine() {
        run.events.push('read');
        run.atPrompt.push({shown: run.shown, bytes: w.bytes(), isLocked: existsSync(lock)});
        const line = waiting.shift();
        return typeof line === 'function' ? line() : line ?? null;
      }, ...terminal},
      loadSettings: async () => { run.events.push('settings'); return settings; },
      createColdStatus(config, heldStep) { assert.equal(config, settings); assert.equal(heldStep(id), null); return async asked => { run.events.push('status'); return cold(asked); }; },
      async openPorts(config) {
        assert.equal(config, settings);
        run.events.push('open');
        run.shownAtOpen = run.shown;
        await w.start();
        await w.run();
        run.opened = w.bytes();
        await open();
        return change({heldStep: w.reconciliation.heldStep, journal: w.journal, ledger: w.ledger, readers: w.ports, withSettlementHistory: (...given) => withSettlementHistory(w.evidence, ...given),
          settlementEvidence: {...w.evidence, acceptPassiveResult(result, binding) { run.accepted.push(result); return w.evidence.acceptPassiveResult(result, binding); }},
          lane: {...w.lanes, async resolveMismatch(owner, request) { run.calls.push(request); return w.lanes.resolveMismatch(owner, request); }}, async close() { run.events.push('close'); }}, run);
      }});
  } finally { console.error = error; }
  run.waiting = waiting.length;
  run.after = w.bytes();
  return run;
}
/** Nothing was asked of the lane, and neither file changed after the opening. Everything that was opened is closed. */
function noCall(run, name, {asked = 0, answer = 'stopped', says} = {}) {
  assert.deepEqual([run.answer, run.calls, run.events.filter(event => event === 'read').length], [answer, [], asked], name);
  if (run.opened) assert.deepEqual(run.after, run.opened, name);
  assert.deepEqual(run.events.slice(run.events.includes('open') ? -2 : -1), run.events.includes('open') ? ['close', 'release'] : ['release'], name);
  if (says) assert.ok(run.shown.trimEnd().split('\n').at(-1).startsWith(says), `${name}: ${run.shown}`);
}
/** A run whose settlement was saved in the journal and never reached the ledger, as after a stop between the two. */
async function loseSettlement(w) {
  const {ledger} = w, {settle} = ledger;
  ledger.settle = stopped;
  await w.run();
  ledger.settle = settle;
}
/** Purchase `id` has paid, the chain shows its transfer, and its settlement was lost. Purchase `other` waits to pay. */
async function lostPayment(t, options) {
  const w = await world(t), other = await w.buy('other', {bindAnchor: false}), id = await w.buy('paid', options);
  await w.land(id, await w.pay(id));
  await loseSettlement(w);
  const [{settlementId, retained, state}] = w.intents(id);
  assert.deepEqual([w.intents(id).length, retained, state, w.record(id, 'payment').settlements, w.entry(id).payment], [1, text(parts(PRICE, ceiling, 0n)), 'open', [], 'issued']);
  return {w, id, other, settlementId};
}
/** Purchase `id` was cancelled with this stage bound and never sent, and the settlement that frees it was lost. */
async function lostRelease(t, stage, {states = [['p1', 'signed']], lose = true} = {}) {
  const w = await world(t), id = await w.buy('ended', stage === 'anchor' ? {anchor: states, named: true, intent: false, slot: null, committed: false} : {});
  if (stage === 'payment') { await w.bind(id, 'payment'); await w.records(id, 'payment', states, {named: true}); } else await w.edit(document => { document.entries[id].agreementAnchor = 'approved'; });
  assert.equal((await w.service.cancel({accountId: w.accountId, operationId: id})).cancelled, true);
  if (lose) await loseSettlement(w);
  return {w, id};
}
/** Another process takes the wallet lock of `w`. Answers the function that ends that process, and with it the lock. */
async function lockElsewhere(t, w) {
  const other = spawn(process.execPath, [self, 'hold-lock', w.keystorePath], {stdio: ['pipe', 'pipe', 'inherit'], timeout: 60_000}), ended = once(other, 'close');
  t.after(async () => { if (!other.stdin.writableEnded) other.stdin.end(); await ended; });
  await Promise.race([once(other.stdout, 'data'), ended.then(() => assert.fail('the other process has no lock'))]);
  return async () => { other.stdin.end(); assert.deepEqual(await ended, [0, null]); };
}
/** Both rows of a purchase are saved in the journal, and the ledger has neither amount. */
async function lostDebits(t) {
  const w = await world(t), {reserveKeyed} = w.ledger;
  w.ledger.reserveKeyed = stopped;
  await assert.rejects(w.buy('planned', {bindAnchor: false}), /stopped here/);
  w.ledger.reserveKeyed = reserveKeyed;
  const id = w.saved().active;
  await w.edit(document => { document.entries[id].agreementAnchor = 'approved'; });
  assert.deepEqual([w.saved().reservations.map(row => [row.stage, row.state]), w.ledger.keyedAll()], [[['anchor', 'open'], ['payment', 'open']], []]);
  return {w, id};
}
const audits = w => w.saved().resolutionAudit ?? [];

test('a person sees a settlement that never reached the ledger, confirms it, and it is settled once', async t => {
  const {w, id, other, settlementId} = await lostPayment(t, {anchor: SENT, named: true}), sent = {...w.transport}, day = w.record(id, 'payment').day;
  const theirs = () => [w.entry(other), w.intents(other), w.record(other, 'anchor'), w.record(other, 'payment')], before = theirs();
  const run = await command(w, id);
  assert.equal(run.answer, 'resolved');
  assert.deepEqual(run.events, ['acquire', 'settings', 'status', 'write', 'open', 'write', 'clear', 'write', 'read', 'clear', 'write', 'read', 'write', 'close', 'release']);
  assert.equal(run.shownAtOpen, NOTICE + '\n');
  // The whole screen is there before the first question.
  for (const fact of [`Purchase: ${id}`, `Saved status: ${w.readers.operation(id).status}`, 'Part: Payment to the seller', `Reserved for this part: price 1.5 DEM, network fee ${ceiling / dem} DEM, storage 0 DEM. It counts on ${day}.`,
    'A settlement was started for this part, but the spending file does not show it.', 'The chain shows that this payment was made.', `${ceiling / dem + 1n}.5 DEM stays counted on ${day}, and 0 DEM is freed.`,
    'This command signs nothing and sends nothing.']) assert.ok(run.atPrompt[0].shown.split('\n').includes(fact), `${fact}\n${run.atPrompt[0].shown}`);
  assert.ok(run.atPrompt[0].shown.endsWith(ASKS_NAME + '\n') && run.atPrompt[1].shown.endsWith(QUESTION + '\n'));
  assert.ok(!run.shown.includes(w.readers.operation(id).terms.seller.payee));
  assert.deepEqual(run.atPrompt.map(({bytes, isLocked}) => [bytes, isLocked]), [[run.opened, false], [run.opened, false]]);
  const retained = parts(PRICE, ceiling, 0n);
  assert.deepEqual(run.calls, [{purchaseId: id, kind: 'replay-settlement', proof: {operatorId: NAME, assertedAt: AT, key: keyOf(id, 'payment'), stage: 'payment', settlementId, retained, evidence: {kind: 'executed', feeOs: ceiling}}}]);
  assert.equal(run.shown.trimEnd().split('\n').at(-1), repaired('Payment to the seller', id));
  const record = w.record(id, 'payment');
  assert.deepEqual([record.settlements.map(event => [event.id, event.released, event.retained]), record.remaining, record.day], [[[settlementId, true, retained]], retained, day]);
  assert.deepEqual(audits(w).map(({operatorId, assertedAt, state, target}) => [operatorId, assertedAt, state, target]), [[NAME, AT, 'done', {settlementId}]]);
  assert.deepEqual([w.intents(id).map(row => row.state), theirs(), w.entry(id).payment], [['done'], before, 'issued']);
  // The next ordinary start records the payment. The order record, whose own answer is missing, still holds the purchase.
  await w.start();
  await w.run();
  assert.deepEqual([w.entry(id).payment, w.reconciliation.heldStep(id), w.record(id, 'payment').settlements.length, w.charged(id, 'anchor'), w.transport], ['done', ANCHOR_OPEN, 1, ceiling + STORAGE, sent]);
  noCall(await command(w, id), 'a second run', {says: 'This purchase is held for another reason, which this command cannot end.'});
});

test('a cancelled write that was never sent is released once, on the latest record of the wallet alone', async t => {
  for (const [stage, part, amounts] of [['payment', 'Payment to the seller', parts(PRICE, ceiling, 0n)], ['anchor', 'Order record', parts(0n, ceiling, STORAGE)]]) {
    const {w, id} = await lostRelease(t, stage), [{settlementId}] = w.intents(id), zero = parts(0n, 0n, 0n), total = Object.values(amounts).reduce((sum, amount) => sum + amount, 0n), other = stage === 'anchor' ? 'payment' : 'anchor';
    const run = await command(w, id), {revision} = JSON.parse(run.opened[1]), whole = total % dem ? `${total / dem}.5` : `${total / dem}`;
    assert.equal(run.answer, 'resolved', run.shown);
    for (const fact of [`Part: ${part}`, "The wallet's own record shows that this was never sent, and the order was cancelled.", `0 DEM stays counted on ${w.record(id, stage).day}, and ${whole} DEM is freed.`])
      assert.ok(run.atPrompt[0].shown.split('\n').includes(fact), `${fact}\n${run.atPrompt[0].shown}`);
    assert.deepEqual(run.calls, [{purchaseId: id, kind: 'replay-settlement', proof: {operatorId: NAME, assertedAt: AT, key: keyOf(id, stage), stage, settlementId, retained: zero,
      evidence: {kind: 'revoked', bindingClosedRevision: revision, clientOperation: 'cancelled'}}}]);
    assert.deepEqual([w.charged(id, stage), w.record(id, stage).settlements.length, w.intents(id).map(row => row.state), run.accepted, w.record(id, other).settlements], [0n, 1, ['done'], [], []]);
  }
  // The lane takes only the object that this wallet registered in this scope. Everything else is refused, and nothing is freed.
  const {w, id} = await lostRelease(t, 'payment');
  const twist = change => ({ports: given => ({...given, settlementEvidence: {...given.settlementEvidence, ...change(w.evidence)}})});
  for (const [name, change] of [['a copy of the outcome', real => ({acceptRevocation: (...args) => ({...real.acceptRevocation(...args)})})], ['a copy of the records', real => ({acceptRevocation: (binding, {records}) => real.acceptRevocation(binding, {records: [...records]})})],
    ['no array', real => ({acceptRevocation: binding => real.acceptRevocation(binding, {})})]]) noCall(await command(w, id, twist(change)), name, {says: UNCLEAR});
  assert.equal(w.charged(id, 'payment'), PRICE + ceiling);
});

test('a request that was started for a cancelled write never frees its amount', async t => {
  for (const [name, states] of Object.entries({'a refused confirm': CONFIRM_REFUSED, 'a dispatch that was held back': DISPATCH_WITHHELD})) {
    const {w, id} = await lostRelease(t, 'payment', {states, lose: false}), key = keyOf(id, 'payment');
    await w.edit(document => { (document.settlementIntents ??= []).push({stage: 'payment', key, purchaseId: id, intentId: 'cut', settlementId: `${id}:payment:9:revoked`, release: true, retained: text(parts(0n, 0n, 0n)), historySeq: 9, expectedRevision: 1, state: 'open'}); });
    noCall(await command(w, id), name, {says: UNCLEAR});
    assert.deepEqual([w.charged(id, 'payment'), w.record(id, 'payment').settlements], [PRICE + ceiling, []], name);
  }
});

async function interruptedOrder(t) {
  const w = await world(t), id = await w.buy('order', {anchor: SENT, bindAnchor: false});
  const operation = w.readers.operation(id), {signedProjection} = operation.state.protocol.agreement;
  await w.locked(owner => w.lanes.bindReservedWrite(owner, {...w.binding(id, 'anchor'), reservedWriteId: client.readAnchorReservedWriteId(operation)}));
  const evidence = {txHash: signedProjection.hash, nonce: signedProjection.content.nonce, chainIdentity: operation.terms.domain.chainIdentity};
  const proof = {status: 'verified', operationId: id, stage: 'anchor', evidence}, sent = {...w.transport};
  w.answer = () => proof;
  await loseSettlement(w);
  return {w, id, proof, operation, sent};
}

test('opening rechecks an interrupted order settlement with its own ID before offering any manual repair', async t => {
  const {w, id, proof, sent} = await interruptedOrder(t);
  const [{settlementId, historySeq, state}] = w.intents(id);
  assert.deepEqual([settlementId, state], [`${id}:anchor:${historySeq}:executed`, 'open']);
  w.answer = () => null;
  noCall(await command(w, id), 'no verified receipt', {says: 'This purchase is held for another reason'});
  assert.equal(w.intents(id)[0].state, 'closed-refused');
  assert.deepEqual([w.record(id, 'anchor').settlements, w.charged(id, 'anchor')], [[], ceiling + STORAGE]);
  w.answer = () => proof;
  noCall(await command(w, id), 'the opening check completes the order settlement');
  noCall(await command(w, id), 'the same order stays settled');
  assert.deepEqual([w.record(id, 'anchor').settlements.map(row => row.id), w.charged(id, 'anchor'), w.transport], [[settlementId], ceiling + STORAGE, sent]);
});

test('repair confirms the same verified order record twice and records its settlement once', async t => {
  const {w, id, proof, operation, sent} = await interruptedOrder(t);
  const {evidence} = proof;
  // Only an exact automatic ID is retried at opening. A separately named settlement still needs two proofs.
  await w.edit(document => { document.settlementIntents[0].settlementId = `${id}:manual:executed`; });
  const [{settlementId, state}] = w.intents(id), retained = parts(0n, ceiling, STORAGE);
  assert.equal(state, 'open');
  for (const answer of [null, {...proof, stage: 'payment'}, {...proof, operationId: purchaseId('other')},
    ...[{txHash: '0'.repeat(64)}, {nonce: evidence.nonce + 1}, {chainIdentity: 'different'}].map(change => ({...proof, evidence: {...evidence, ...change}}))]) {
    w.answer = () => answer;
    noCall(await command(w, id), 'order proof required', {says: UNCLEAR});
  }
  const original = w.ports.operation, changed = structuredClone(operation), txHash = '1'.repeat(64);
  changed.state.protocol.agreement.anchorReceipt.transactionRef.value = txHash;
  w.answer = () => proof;
  noCall(await command(w, id, {lines: [NAME, () => {
    w.ports.operation = () => changed;
    w.answer = () => ({...proof, evidence: {...evidence, txHash}});
    return id;
  }]}), 'a different receipt at confirmation', {asked: 2, says: CHANGED});
  w.ports.operation = original;
  w.answer = () => proof;
  const run = await command(w, id);
  assert.equal(run.answer, 'resolved', run.shown);
  assert.deepEqual(run.accepted, [proof, proof]);
  assert.match(run.atPrompt[0].shown, /Part: Order record\n/);
  assert.ok(run.atPrompt[0].shown.includes('The chain shows that this order record was written.'));
  assert.ok(run.atPrompt[0].shown.endsWith(ASKS_NAME + '\n') && run.atPrompt[1].shown.endsWith(QUESTION + '\n'));
  assert.deepEqual(run.calls, [{purchaseId: id, kind: 'replay-settlement', proof: {operatorId: NAME, assertedAt: AT, key: keyOf(id, 'anchor'),
    stage: 'anchor', settlementId, retained, evidence: {kind: 'executed', feeOs: ceiling}}}]);
  noCall(await command(w, id), 'already settled');
  assert.deepEqual([w.record(id, 'anchor').settlements.map(row => row.id), w.charged(id, 'anchor'), w.transport], [[settlementId], ceiling + STORAGE, sent]);
});

test("an order record's settlement is not repaired while no answer about it counts as proof", async t => {
  const w = await world(t), id = await w.buy('one', {anchor: SENT, named: true}), key = keyOf(id, 'anchor');
  await w.edit(document => { document.settlementIntents = [{stage: 'anchor', key, purchaseId: id, intentId: 'cut', settlementId: `${id}:manual:executed`, release: true, retained: text(parts(0n, ceiling, STORAGE)), historySeq: 9, expectedRevision: 1, state: 'open'}]; });
  const {status, evidence} = w.verified(id), own = {status, stage: 'anchor', operationId: id, evidence};
  for (const [name, answer, accepted] of [['its own answer', own, [own]], ["the payment's answer", w.verified(id), []], ['no answer', undefined, []]]) {
    w.answer = () => answer;
    const run = await command(w, id);
    noCall(run, name, {says: UNCLEAR});
    assert.deepEqual([run.accepted, w.charged(id, 'anchor')], [accepted, ceiling + STORAGE], name);
  }
});

test('a started reservation and a missing entry are resolved one part at a time', async t => {
  const {w, id} = await lostDebits(t), rows = () => w.saved().reservations.map(row => [row.stage, row.state]);
  const [first, second] = w.saved().reservations;
  for (const name of Object.keys(first.parts)) {
    let isLate = false;
    const shownOf = view => { const shown = structuredClone(view); if (isLate) shown.reservations[0].parts[name] = '7'; return shown; };
    noCall(await command(w, id, {lines: [NAME, () => { isLate = true; return id; }], ports: given => ({...given, journal: {...given.journal, liveView: () => shownOf(given.journal.liveView())}})}), `the planned ${name}`, {asked: 2, says: CHANGED});
  }
  const one = await command(w, id);
  assert.equal(one.answer, 'resolved', one.shown);
  for (const fact of ['Part: Order record', `Planned for this part, charged on no day: price 0 DEM, network fee ${ceiling / dem} DEM, storage ${STORAGE / dem} DEM.`, 'The started reservation is marked as given up. No amount changes.',
    "A reservation was started for this part, but the spending file shows no amount for it. The wallet's own record shows that nothing was sent for this purchase."]) assert.ok(one.atPrompt[0].shown.split('\n').includes(fact), one.shown);
  assert.deepEqual(one.calls, [{purchaseId: id, kind: 'abandoned-no-write', proof: {operatorId: NAME, assertedAt: AT, intentId: first.intentId, key: first.key, stage: 'anchor', noDispatch: true}}]);
  assert.deepEqual([rows(), w.ledger.keyedAll(), one.shown.trimEnd().split('\n').at(-1)], [[['anchor', 'abandoned-no-write'], ['payment', 'open']], [], repaired('Order record', id)]);
  const two = await command(w, id);
  assert.deepEqual([two.answer, two.calls.map(({proof}) => [proof.stage, proof.intentId]), rows()], ['resolved', [['payment', second.intentId]], [['anchor', 'abandoned-no-write'], ['payment', 'abandoned-no-write']]]);
  assert.equal(two.shown.trimEnd().split('\n').at(-1), repaired('Payment to the seller', id));
  assert.deepEqual(audits(w).map(({kind, stage, state, target}) => [kind, stage, state, target]), [first, second].map(({stage, intentId}) => ['abandoned-no-write', stage, 'done', {intentId}]));
  noCall(await command(w, id), 'nothing is left', {says: 'The opening check found no mismatch hold for this purchase.'});
});

test('an amount that only the ledger knows gets its missing entry, and stays reserved on its day', async t => {
  const w = await world(t), id = await w.buy('one'), record = w.record(id, 'payment'), ledgerFile = w.bytes()[0], spent = w.spent();
  await w.edit(document => { document.reservations = document.reservations.filter(row => row.stage !== 'payment'); });
  const run = await command(w, id);
  assert.equal(run.answer, 'resolved', run.shown);
  for (const fact of ['An amount is reserved in the spending file, but the purchase file has no entry for it.', 'The missing entry is added. The amount stays reserved on its day.', `Reserved for this part: price 1.5 DEM, network fee ${ceiling / dem} DEM, storage 0 DEM. It counts on ${record.day}.`])
    assert.ok(run.atPrompt[0].shown.split('\n').includes(fact), run.shown);
  assert.deepEqual(run.calls, [{purchaseId: id, kind: 'link-ledger-only', proof: {operatorId: NAME, assertedAt: AT, key: record.key, stage: 'payment', parts: record.parts, ledgerRevision: record.revision}}]);
  const [added] = w.saved().reservations.filter(row => row.stage === 'payment');
  assert.deepEqual([added.state, added.parts, added.ledgerRevision, w.record(id, 'payment'), w.spent(), w.bytes()[0]], ['linked', text(record.parts), record.revision, record, spent, ledgerFile]);
});

test('a started reservation is not given up while anything says that a write may have left', async t => {
  const {w, id} = await lostDebits(t), {operation, history: savedHistory, withEffectHistory} = w.ports, history = rows => async (asked, stage, work) => work({records: rows, laneOwner: {}, readChecked: async () => rows});
  const row = (state, more) => ({artifactHash: 'a'.repeat(64), passId: 'p1', state, kind: 'create', ...more});
  const entry = change => given => ({...given, journal: {...given.journal, liveView: () => { const shown = structuredClone(given.journal.liveView()); Object.assign(shown.entries[id], change); return shown; }}});
  const slot = (slotName, writeState) => given => ({...given, journal: {...given.journal, approvalView: owner => {
    const shown = structuredClone(given.journal.approvalView(owner));
    (shown.useIntents[id] ??= {})[slotName] = {writeState};
    return shown;
  }}});
  const cases = {
    'an unanswered dispatch': {effects: history([row('signed'), row('dispatch-started', {passId: 'p2'})])},
    'an unanswered dispatch of the other part': {effects: history([row('signed', {kind: 'native'}), row('dispatch-started', {passId: 'p2', kind: 'native'})])},
    'one clean and one sent artifact': {effects: history([row('signed'), row('signed', {artifactHash: 'b'.repeat(64)}), row('dispatch-started', {artifactHash: 'b'.repeat(64), passId: 'p2'})])},
    'an unreadable history': {effects: async () => stopped()}, 'a second read that fails': {effects: async (asked, stage, work) => work({records: [], laneOwner: {}, readChecked: stopped})},
    'an answer that is no history': {effects: history(undefined)},
    'a claimed order record of the client': {operation: asked => { const saved = operation(asked); return {...saved, state: {...saved.state, protocol: {...saved.state.protocol, walletAnchorClaimed: true}}}; }},
    'a payment that only the client calls issued': {
      cold: asked => ({...savedView(w, asked), status: 'payment_uncertain'}),
      operation: asked => ({...operation(asked), status: 'payment_uncertain'}),
      clientHistory: asked => [...savedHistory(asked), {type: 'payment_handoff'}],
    },
    'an order record that the journal calls done': {ports: entry({agreementAnchor: 'done'})}, 'an order record that the journal calls issued': {ports: entry({agreementAnchor: 'issued'})},
    'a payment that the journal calls issued': {ports: entry({payment: 'issued'})},
    'a claimed payment slot of the journal': {ports: slot('2:payment', 'issued')},
    'an order record that was claimed and has no ending yet': {ports: slot('1:anchor-create', 'claimed')}, 'an order record that is closed as never sent': {ports: slot('1:anchor-create', 'unsent')},
    // Last, because it stays.
    'a claimed order record of the journal': {before: () => w.keepSlot(id, 'issued')},
  };
  for (const [name, {effects = null, operation: other = operation, clientHistory = savedHistory, cold, before, ports}] of Object.entries(cases)) {
    await before?.();
    noCall(await command(w, id, {ports, ...(cold && {cold}), open: async () => { w.effects = effects; w.ports.operation = other; w.ports.history = clientHistory; }}), name, {says: UNCLEAR});
    w.effects = null;
    w.ports.operation = operation;
    w.ports.history = savedHistory;
  }
  noCall(await command(w, id, {ports: given => ({...given, journal: {...given.journal, liveView: () => { const shown = structuredClone(given.journal.liveView()); for (const row of shown.reservations) row.binding = {operationId: id, reservedWriteId: 'x'}; return shown; }}})}), 'a bound write', {says: CANNOT});
  assert.equal(w.ports.withEffectHistory, withEffectHistory);
  assert.deepEqual([w.saved().reservations.map(({state}) => state), audits(w)], [['open', 'open'], []]);
});

test('an unclear answer from the chain resolves nothing', async t => {
  const {w, id, other} = await lostPayment(t), good = w.verified(id), before = w.bytes(), refused = code => Object.assign(Error('a text of the node'), {code});
  const cases = {
    'a nonce that another transaction used': w.unused(id), 'an unused nonce with more proof': {...w.unused(id), evidence: {...w.unused(id).evidence, nonceSlotProof: true}}, 'no answer yet': w.unavailable(id),
    'an unknown status': {...good, status: 'settled'}, 'nothing': undefined, 'a refusal': refused('rpc_unavailable'), 'an aborted read': Object.assign(Error('This operation was aborted'), {name: 'AbortError'}),
    'the other part': {...good, stage: 'anchor'}, 'another purchase': {...good, operationId: other}, 'another write': {...good, evidence: {...good.evidence, nonce: good.evidence.nonce + 1}},
  };
  const reads = answer => () => { if (answer instanceof Error) throw answer; return answer; };
  for (const [name, answer] of Object.entries(cases)) {
    const passes = () => w.seen.filter(([kind]) => kind === 'passive').length, isJudged = name === 'another write';
    w.answer = reads(answer);
    const at = await command(w, id);
    noCall(at, name, {says: UNCLEAR});
    assert.deepEqual([passes(), at.accepted.length], [1, isJudged ? 1 : 0], name);
    assert.ok(!at.shown.includes('a text of the node') && !at.shown.includes('The chain shows'), name);
    // The same answer after a clear one, once the person has confirmed.
    w.answer = reads(good);
    const later = await command(w, id, {lines: [NAME, () => { w.answer = reads(answer); return id; }]});
    noCall(later, `${name}, after the confirmation`, {asked: 2, says: name === 'a refusal' ? `${CHANGED} (rpc_unavailable)` : CHANGED});
    assert.ok(!later.shown.includes('a text of the node'), name);
    assert.deepEqual([passes(), later.accepted.length], [2, isJudged ? 2 : 1], name);
  }
  assert.deepEqual([w.bytes(), w.entry(id).payment, w.charged(id, 'payment'), w.reconciliation.heldStep(id)], [before, 'issued', PRICE + ceiling, UNMATCHED]);
  await assert.rejects(w.setPayment(other, 'issued'), {code: 'purchase_journal_active_holder_invalid'});
  // The wallet's history changes while the chain is asked.
  let reading = 0;
  w.answer = () => good;
  const grown = async (asked, stage, work) => work({records: [], laneOwner: {}, readChecked: async () => reading++ ? [{artifactHash: 'a'.repeat(64), passId: 'p1', state: 'signed', kind: 'native'}] : []});
  noCall(await command(w, id, {open: async () => { w.effects = grown; }}), 'a history that grew', {says: UNCLEAR});
  assert.equal(reading, 2);
});

test("a started payment reservation beside a sent order record is given up on the payment's own records", async t => {
  // Pay's own entry of the wallet stopped between the two debits: the order record has its amount, the payment has none.
  const w = await world(t), {reserveKeyed} = w.ledger;
  w.ledger.reserveKeyed = function (key, ...rest) { return JSON.parse(key)[1] === 'payment' ? stopped() : reserveKeyed.call(this, key, ...rest); };
  await assert.rejects(w.buy('half'), /stopped here/);
  w.ledger.reserveKeyed = reserveKeyed;
  const id = w.saved().active, rows = () => w.saved().reservations.map(row => [row.stage, row.state]), {operation, history} = w.ports;
  await w.keepSlot(id, 'issued');
  await w.records(id, 'anchor', SENT, {named: true});
  assert.deepEqual([rows(), w.ledger.keyedAll().map(({stage}) => stage), w.entry(id).agreementAnchor, w.entry(id).payment], [[['anchor', 'open'], ['payment', 'open']], ['anchor'], 'done', 'approved']);
  const view = change => given => ({...given, journal: {...given.journal, ...change(given.journal)}}), log = kind => async (asked, stage, work) => work({records: [], laneOwner: {}, readChecked: async () =>
    [{artifactHash: 'a'.repeat(64), passId: 'p1', state: 'signed', kind}, {artifactHash: 'a'.repeat(64), passId: 'p2', state: 'dispatch-started', kind}]});
  const cases = {
    'a payment that the journal calls issued': {ports: view(journal => ({liveView: () => { const shown = structuredClone(journal.liveView()); shown.entries[id].payment = 'issued'; return shown; }}))},
    'a payment that the journal calls done': {ports: view(journal => ({liveView: () => { const shown = structuredClone(journal.liveView()); shown.entries[id].payment = 'done'; return shown; }}))},
    'a claimed payment slot of the journal': {ports: view(journal => ({approvalView: owner => { const shown = structuredClone(journal.approvalView(owner)); (shown.useIntents[id] ??= {})['2:payment'] = {writeState: 'issued'}; return shown; }}))},
    'a payment that only the client calls issued': {cold: asked => ({...savedView(w, asked), status: 'payment_uncertain'}), operation: asked => ({...operation(asked), status: 'payment_uncertain'}), history: asked => [...history(asked), {type: 'payment_handoff'}]},
    'a started dispatch of the payment': {effects: log('native')}, 'a started dispatch of an unknown kind': {effects: log('other')},
  };
  for (const [name, {ports, cold, effects = null, ...readers}] of Object.entries(cases)) {
    noCall(await command(w, id, {ports, ...(cold && {cold}), open: async () => { Object.assign(w, {effects}); Object.assign(w.ports, readers); }}), name, {says: UNCLEAR});
    w.effects = null;
    Object.assign(w.ports, {operation, history});
  }
  const kept = w.record(id, 'anchor'), run = await command(w, id);
  assert.equal(run.answer, 'resolved', run.shown);
  for (const fact of ['Part: Payment to the seller', "A reservation was started for this part, but the spending file shows no amount for it. The wallet's own record shows that this payment was never sent."])
    assert.ok(run.atPrompt[0].shown.split('\n').includes(fact), run.shown);
  assert.deepEqual([run.calls.map(({kind, proof}) => [kind, proof.stage]), rows(), w.record(id, 'anchor'), w.record(id, 'payment')], [[['abandoned-no-write', 'payment']], [['anchor', 'open'], ['payment', 'abandoned-no-write']], kept, undefined]);
});

test('a settlement is repaired only on the kind of proof that its name asks for, and keeps no more than what is left', async t => {
  const {w, id} = await lostPayment(t), mine = rows => rows.find(row => row.key === keyOf(id, 'payment')), whole = text(parts(PRICE, ceiling, 0n)), none = text(parts(0n, 0n, 0n));
  w.answer = () => w.verified(id);
  const named = (end, retained) => given => ({...given, journal: {...given.journal, liveView: () => {
    const shown = structuredClone(given.journal.liveView());
    Object.assign(mine(shown.settlementIntents), {settlementId: `${id}:payment:9${end}`, retained});
    return shown;
  }}});
  const proven = outcome => given => ({...given, settlementEvidence: {acceptPassiveResult: () => outcome, acceptRevocation: () => outcome, isVerifiedEvidence: asked => asked === outcome}});
  const executed = Object.freeze({kind: 'executed', feeOs: ceiling}), revoked = Object.freeze({kind: 'revoked', bindingClosedRevision: 1, clientOperation: 'cancelled'});
  for (const [name, ...changes] of [
    ['a cancelled write for an executed one', named(':executed', none), proven(revoked)], ['an executed write for a cancelled one', named(':revoked', whole), proven(executed)],
    ['an outcome that the wallet did not register', named(':executed', whole), given => ({...proven(executed)(given), settlementEvidence: {...proven(executed)(given).settlementEvidence, isVerifiedEvidence: () => false}})],
    ['a failed write', named(':failed-unused', whole)], ['a held one', named(':held', whole)], ['a name without a kind', named('', whole)], ['a longer kind', named(':not-executed', whole)],
  ]) noCall(await command(w, id, {ports: given => changes.reduce((ports, change) => change(ports), given)}), name, {says: UNCLEAR});
  // An earlier settlement left less of one amount than this one would keep.
  for (const amount of ['priceOs', 'networkFeeOs']) {
    const less = ports => ({...ports, ledger: {keyedAll: () => { const rows = structuredClone(ports.ledger.keyedAll()); mine(rows).remaining[amount]--; return rows; }}});
    noCall(await command(w, id, {ports: less}), `less left of ${amount}`, {says: UNCLEAR});
  }
  assert.deepEqual([w.charged(id, 'payment'), w.record(id, 'payment').settlements], [PRICE + ceiling, []]);
  assert.equal((await command(w, id)).answer, 'resolved');
});

test('records that do not fit each other get no question, whichever of them it is', async t => {
  const view = change => given => ({...given, journal: {...given.journal, liveView: () => { const shown = structuredClone(given.journal.liveView()); change(shown); return shown; }}});
  const debits = change => given => ({...given, ledger: {keyedAll: () => { const rows = structuredClone(given.ledger.keyedAll()); return change(rows) ?? rows; }}});
  async function refuses(w, id, cases) { for (const [name, change] of Object.entries(cases)) noCall(await command(w, id, {ports: change}), name, {says: name === 'an unreadable list of tries' ? UNCLEAR : CANNOT}); }
  const mineOf = (id, stage) => rows => rows.find(row => row.key === keyOf(id, stage));
  const tried = (id, more) => ({purchaseId: id, kind: 'replay-settlement', key: keyOf(id, 'payment'), stage: 'payment', operatorId: 'Bo', assertedAt: AT, state: 'pending', target: {settlementId: 'x'}, ...more});
  const zero = text(parts(0n, 0n, 0n)), ended = (id, stage, more) => ({stage, key: keyOf(id, stage), purchaseId: id, intentId: 'early', settlementId: `${id}:${stage}:1:executed`, retained: zero, release: true, historySeq: 1, expectedRevision: 1, state: 'done', ...more});
  const moved = (id, stage, more) => ({key: keyOf(id, stage), stage, moveId: `restart:x:${stage}`, state: 'done', ...more});

  // A settlement that was started: its reservation, its debit and an earlier try have to be the ones that belong to it.
  const paid = await lostPayment(t), {settlementId} = paid, mine = mineOf(paid.id, 'payment'), other = keyOf(paid.id, 'anchor'), again = (...more) => view(shown => { shown.resolutionAudit = more.map(change => tried(paid.id, {target: {settlementId}, ...change})); });
  paid.w.answer = () => paid.w.verified(paid.id);
  await refuses(paid.w, paid.id, {
    'a reservation under the key of the other part': view(shown => { mine(shown.reservations).key = other; }), 'a try under the key of the other part': again({key: other}), 'a debit under the key of the other part': debits(rows => { mine(rows).key = other; }),
    'a debit of another purchase under this key': debits(rows => { mine(rows).purchaseId = paid.other; }), 'a reservation under a key of another purchase': view(shown => { mine(shown.reservations).key = keyOf(paid.other, 'payment'); }),
    'two tries': again({}, {operatorId: 'Cy'}), 'two debits': debits(rows => [...rows, mine(rows)]), 'a reservation that is only started': view(shown => { mine(shown.reservations).state = 'open'; }),
    'no debit': debits(rows => rows.filter(row => row !== mine(rows))), 'a debit that is released': debits(rows => { mine(rows).released = true; }),
    'a debit that has the settlement': debits(rows => { mine(rows).settlements.push({id: settlementId, released: true, retained: parts(PRICE, ceiling, 0n), prior: parts(PRICE, ceiling, 0n)}); }),
    'a try of another kind': again({kind: 'link-ledger-only'}), 'a try for another settlement': again({target: {settlementId: 'x'}}), 'an unreadable list of tries': view(shown => { shown.resolutionAudit = null; }),
  });
  noCall(await command(paid.w, paid.id, {ports: again({}), lines: ['']}), 'its own earlier try', {asked: 1, says: 'The purchase ID was not typed. This command made no repair.'});
  for (const [name, change] of Object.entries({'another purchase': {purchaseId: paid.other}, 'another status': {status: 'payment_reported'}}))
    noCall(await command(paid.w, paid.id, {cold: asked => ({...savedView(paid.w, asked), ...change})}), `a first look at ${name}`, {says: 'The saved purchase changed while its records were opened. Start the command again.'});

  // An amount that only the ledger knows: nothing may have happened to it before.
  const w = await world(t), id = await w.buy('one'), own = mineOf(id, 'payment');
  await w.edit(document => { document.reservations = document.reservations.filter(row => row.stage !== 'payment'); });
  await refuses(w, id, {
    'a try without its settlement': view(shown => { shown.resolutionAudit = [tried(id)]; }), 'a finished settlement of the journal': view(shown => { shown.settlementIntents.push(ended(id, 'payment')); }), 'a finished move of the journal': view(shown => { shown.moves.push(moved(id, 'payment')); }),
    'a settlement of the ledger': debits(rows => { own(rows).settlements.push({id: 'early', released: false, retained: parts(0n, 0n, 0n), prior: parts(0n, 0n, 0n)}); }), 'a move of the ledger': debits(rows => { own(rows).moves.push({id: 'early'}); }), 'a released amount': debits(rows => { own(rows).released = true; }),
  });
  noCall(await command(w, id, {ports: view(shown => { shown.settlementIntents.push(ended(id, 'payment', {state: 'closed-refused', code: 'purchase_settlement_stale_evidence'})); }), lines: ['']}), 'a settlement that was refused', {asked: 1, says: 'No name was given.'});

  // A reservation that was started alone: it is open, and nothing else is known about its part. Both parts are changed, because a part without a repair leaves the next one.
  const lost = await lostDebits(t), both = change => view(shown => { for (const stage of ['anchor', 'payment']) change(shown, stage); }), unsent = names => view(shown => { shown.settlementIntents.push(ended(lost.id, 'payment', {state: 'open', ...names})); });
  await refuses(lost.w, lost.id, {
    'a linked reservation without its debit': both((shown, stage) => { mineOf(lost.id, stage)(shown.reservations).state = 'linked'; }), 'a finished settlement of it': both((shown, stage) => { shown.settlementIntents.push(ended(lost.id, stage)); }),
    'a finished move of it': both((shown, stage) => { shown.moves.push(moved(lost.id, stage)); }),
    'a release of an unsent Start, by its row': unsent({intentId: 'unsent:payment:1'}), 'a release of an unsent Start, by its settlement': unsent({settlementId: 'unsent:payment:1'}),
    'an open move of the other part': view(shown => { shown.moves.push(moved(lost.id, 'payment', {state: 'open'})); }),
  });
  for (const world of [paid.w, w, lost.w]) assert.deepEqual(audits(world), []);
});

test('an ending that is gone in the locked read stops the command at once', async t => {
  const {w, id} = await lostRelease(t, 'anchor'), seen = savedView(w, id), {status, state} = w.readers.operation(id);
  assert.deepEqual([seen.status, seen.outcome.code], [status, 'cancelled_unpaid']);
  // The same status and stage, and an entry of the history that takes the ending away.
  let isGone = true;
  const gone = given => ({...given, readers: {...given.readers, history: asked => [...given.readers.history(asked), ...(isGone ? [{seq: 99, type: 'broadcast_reported'}] : [])]}});
  noCall(await command(w, id, {ports: gone}), 'before the screen', {says: 'The saved purchase changed while its records were opened. Start the command again.'});
  isGone = false;
  noCall(await command(w, id, {ports: gone, lines: [NAME, () => { isGone = true; return id; }]}), 'after the screen', {asked: 2, says: CHANGED});
  // An ending that the first look did not show stops it too.
  noCall(await command(w, id, {cold: () => ({purchaseId: id, status, stage: state.protocol.stage, outcome: {class: 'readback-only', code: status}})}), 'a new ending', {says: 'The saved purchase changed while its records were opened. Start the command again.'});
  assert.deepEqual([w.charged(id, 'anchor'), audits(w)], [ceiling + STORAGE, []]);
});

test('a change between the screen and the answer stops the command', async t => {
  const {w, id, other} = await lostPayment(t), {operation} = w.ports, key = keyOf(id, 'payment');
  w.answer = () => w.verified(id);
  let isLate = false;
  const mine = rows => rows.find(row => row.key === key), late = change => given => isLate ? change(structuredClone(given)) ?? given : given;
  const view = change => given => ({...given, journal: {...given.journal, liveView: () => late(shown => { change(shown); return shown; })(given.journal.liveView())}});
  const debits = change => given => ({...given, ledger: {keyedAll: () => late(rows => change(rows) ?? rows)(given.ledger.keyedAll())}});
  const pending = (more, target) => shown => { shown.resolutionAudit = [...shown.resolutionAudit ?? [], {purchaseId: id, kind: 'replay-settlement', key, stage: 'payment', operatorId: 'Bo', assertedAt: AT, state: 'pending', target: {settlementId: mine(shown.settlementIntents).settlementId, ...target}, ...more}]; };
  const cases = {
    'the saved status': given => ({...given, readers: {...given.readers, operation: asked => ({...operation(asked), ...(isLate && {status: 'payment_uncertain'})})}}),
    'the hold': given => ({...given, heldStep: asked => isLate ? null : given.heldStep(asked)}), 'another hold': given => ({...given, heldStep: asked => isLate ? ANCHOR_OPEN : given.heldStep(asked)}),
    'the reservation': view(shown => { mine(shown.reservations).intentId = 'new'; }), 'the ledger revision of the reservation': view(shown => { mine(shown.reservations).ledgerRevision++; }),
    'the bound operation': view(shown => { mine(shown.reservations).binding.operationId = other; }), 'the bound write': view(shown => { mine(shown.reservations).binding.reservedWriteId += '1'; }), 'no binding': view(shown => { delete mine(shown.reservations).binding; }),
    'the key of the reservation': view(shown => { mine(shown.reservations).key = keyOf(id, 'anchor'); }), 'the planned amounts': view(shown => { mine(shown.reservations).parts.priceOs = '1'; }),
    'the settlement': view(shown => { mine(shown.settlementIntents).settlementId += '0'; }), 'the row of the settlement': view(shown => { mine(shown.settlementIntents).intentId = 'new'; }), 'the release': view(shown => { mine(shown.settlementIntents).release = false; }),
    'the retained price': view(shown => { mine(shown.settlementIntents).retained.priceOs = '1'; }), 'the retained fee': view(shown => { mine(shown.settlementIntents).retained.networkFeeOs = '1'; }),
    'a finished settlement': view(shown => { mine(shown.settlementIntents).state = 'done'; }), 'the order record first': view(shown => { shown.settlementIntents.push({...mine(shown.settlementIntents), stage: 'anchor', key: keyOf(id, 'anchor')}); }),
    'the day': debits(rows => { mine(rows).day = '2026-01-01'; }), 'the ledger revision': debits(rows => { mine(rows).revision++; }), 'the amounts': debits(rows => { mine(rows).parts.priceOs++; }), 'what is left of the amounts': debits(rows => { mine(rows).remaining.priceOs--; }),
    'no debit': debits(rows => rows.filter(row => row.key !== key)), 'a ledger that took it': debits(rows => { mine(rows).settlements.push({id: mine(w.journal.liveView().settlementIntents).settlementId, released: true, retained: parts(PRICE, ceiling, 0n), prior: parts(PRICE, ceiling, 0n)}); }),
    'another try under way': view(pending()), 'another try for another settlement': view(pending({}, {settlementId: 'x'})), 'two tries': view(shown => { pending()(shown); pending({operatorId: 'Cy'})(shown); }),
    'an unreadable list of tries': view(shown => { shown.resolutionAudit = null; }),
    'the fee of the outcome': given => ({...given, settlementEvidence: {...given.settlementEvidence, acceptPassiveResult: (...args) => { const outcome = given.settlementEvidence.acceptPassiveResult(...args); return isLate ? Object.freeze({...outcome, feeOs: 1n}) : outcome; }}}),
    'an outcome that is not registered': given => ({...given, settlementEvidence: {...given.settlementEvidence, isVerifiedEvidence: (...args) => !isLate && w.evidence.isVerifiedEvidence(...args)}}),
  };
  const lines = () => [NAME, () => { isLate = true; return id; }];
  for (const [name, change] of Object.entries(cases)) {
    isLate = false;
    noCall(await command(w, id, {lines: lines(), ports: change}), name, {asked: 2, says: CHANGED});
  }
  // A pending row that is there from the start is part of what the person reads. It must be the same one again.
  await w.edit(document => { pending()(document); });
  for (const [name, change] of Object.entries({name: audit => { audit.operatorId = 'Cy'; }, time: audit => { audit.assertedAt = LATER; }, target: audit => { audit.target.settlementId = 'x'; }, end: audit => { audit.state = 'done'; }})) {
    isLate = false;
    noCall(await command(w, id, {lines: lines().slice(1), ports: view(shown => change(shown.resolutionAudit.at(-1)))}), `the ${name} of the earlier try`, {asked: 1, says: CHANGED});
  }
  await w.edit(document => { document.resolutionAudit = []; });
  // Another process finishes the same repair while the question waits.
  const raced = await command(w, id, {lines: [NAME, async () => {
    const theirs = await w.locked(owner => withSettlementHistory(w.evidence, owner, id, 'payment', async () => {
      const outcome = w.evidence.acceptPassiveResult(w.verified(id), w.binding(id, 'payment'));
      return w.lanes.resolveMismatch(owner, {purchaseId: id, kind: 'replay-settlement', proof: {operatorId: 'Bo', assertedAt: AT, key, stage: 'payment', settlementId: w.intents(id)[0].settlementId, retained: parts(PRICE, ceiling, 0n), evidence: outcome}});
    }));
    assert.equal(theirs.length, 2);
    return id;
  }]});
  assert.deepEqual([raced.answer, raced.calls, raced.shown.trimEnd().split('\n').at(-1)], ['stopped', [], CHANGED]);
  assert.deepEqual([audits(w).map(({operatorId}) => operatorId), w.record(id, 'payment').settlements.length], [['Bo'], 1]);
});

test('a saved purchase that changed while its records were opened is not shown', async t => {
  const {w, id} = await lostRelease(t, 'payment'), {operation} = w.ports;
  const MOVED = 'The saved purchase changed while its records were opened. Start the command again.';
  noCall(await command(w, id, {ports: given => ({...given, readers: {...given.readers, operation: asked => ({...operation(asked), status: 'awaiting_approval'})}})}), 'another status', {says: MOVED});
  noCall(await command(w, id, {ports: given => ({...given, readers: {...given.readers, operation: asked => { const op = operation(asked); return {...op, state: {...op.state, protocol: {...op.state?.protocol, stage: 'other-stage'}}}; }}})}), 'another stage', {says: MOVED});
  noCall(await command(w, id, {
    cold: asked => ({...savedView(w, asked), status: 'cancelled', outcome: {class: 'ended', code: 'cancelled_unpaid', retry: 'none'}}),
    ports: given => ({...given, readers: {...given.readers, operation: asked => {
      const op = operation(asked), stage = op.state?.protocol?.stage ?? null;
      return {...op, state: {...op.state, protocol: {stage, planned: true}}};
    }}}),
  }), 'another ending', {says: MOVED});
  noCall(await command(w, id, {ports: given => ({...given, readers: {...given.readers, operation: asked => ({...operation(asked), id: purchaseId('else')})}})}), 'another purchase', {says: UNCLEAR});
  // Cancelled and expired are shown under one name here. A change from one to the other still stops the repair.
  let isLate = false;
  noCall(await command(w, id, {lines: [NAME, () => { isLate = true; return id; }], ports: given => ({...given, readers: {...given.readers, operation: asked => ({...operation(asked), ...(isLate && {status: 'expired'})})}})}), 'the raw status', {asked: 2, says: CHANGED});
  // The proof of the release names the journal's revision, so a save in between makes it another proof.
  const saved = await command(w, id, {lines: [NAME, async () => { await w.edit(() => {}); return id; }]});
  assert.deepEqual([saved.answer, saved.calls, saved.shown.trimEnd().split('\n').at(-1), w.record(id, 'payment').settlements], ['stopped', [], CHANGED, []]);
  // An ended purchase that stays as it is can be repaired.
  assert.equal((await command(w, id)).answer, 'resolved');
});

test('a result that cannot be confirmed is reported so, and the lane is never called twice', async t => {
  const {w, id} = await lostPayment(t);
  w.answer = () => w.verified(id);
  const failing = resolve => given => ({...given, lane: {...given.lane, resolveMismatch: (...args) => resolve(given.lane.resolveMismatch, args)}});
  const refused = await command(w, id, {ports: (given, run) => failing(async (_, [, request]) => { run.calls.push(request); throw Object.assign(Error('words of the lane'), {code: 'purchase_resolution_mismatch'}); })(given)});
  assert.deepEqual([refused.answer, refused.calls.length, refused.after], ['check-again', 1, refused.opened]);
  assert.ok(refused.shown.trimEnd().endsWith(`${UNCONFIRMED} (purchase_resolution_mismatch)`) && !refused.shown.includes('words of the lane'), refused.shown);
  // The repair is saved, and its answer is lost.
  const lost = await command(w, id, {ports: failing(async (resolve, args) => { await resolve(...args); throw Error('words of the disk'); })});
  assert.deepEqual([lost.answer, lost.calls.length, w.record(id, 'payment').settlements.length, audits(w).map(({state}) => state)], ['check-again', 1, 1, ['done']]);
  assert.ok(lost.shown.trimEnd().endsWith(UNCONFIRMED) && !lost.shown.includes('Repaired'), lost.shown);
});

test('only the typed purchase ID confirms', async t => {
  const {w, id, other} = await lostPayment(t);
  w.answer = () => w.verified(id);
  for (const line of ['', 'yes', 'y', other, id + ' ', ' ' + id, id + 'x', id.slice(0, -1), id.toUpperCase(), id + id, null, undefined]) noCall(await command(w, id, {lines: [NAME, line]}), `the answer ${line}`, {asked: 2, says: 'The purchase ID was not typed. This command made no repair.'});
  for (const name of ['', null, 'n'.repeat(129), 'a\tb', 'a\u0085b']) noCall(await command(w, id, {lines: [name, id]}), `the name ${name}`, {asked: 1, says: 'No name was given. This command made no repair.'});
  const longest = 'ñ'.repeat(128), run = await command(w, id, {lines: [longest, id]});
  assert.deepEqual([run.answer, audits(w).map(({operatorId}) => operatorId)], ['resolved', [longest]]);
});

test('a line from the terminal is one whole line of at most 256 bytes, and nothing after it is read', () => {
  function reader(bytes, faults = {}) {
    const source = Buffer.from(bytes), seen = [];
    let at = 0;
    return {seen, left: () => source.subarray(at).toString(), openSync(...args) { seen.push(['open', ...args]); return 7; }, closeSync(fd) { seen.push(['close', fd]); }, readSync(fd, target, offset, length) {
      const taken = Math.min(length, source.length - at);
      source.copy(target, offset, at, at + taken);
      at += taken;
      return taken;
    }, ...faults};
  }
  const closed = [['open', '/dev/tty', 'r'], ['close', 7]], word = 'x'.repeat(256);
  for (const [bytes, line, left = ''] of [['one\n', 'one'], ['\n', ''], [' a b \n', ' a b '], ['ñandú 😀\n', 'ñandú 😀'], ['\ufeffa\n', '\ufeffa'], [word + '\n', word], ['one\ntwo\n', 'one', 'two\n'],
    [word + 'x\n', null, '\n'], [word + 'x'.repeat(50), null, 'x'.repeat(49)], ['', null], ['one', null], [word, null], ['a\rb\n', null], ['a\x00\n', null], ['a\x1b[A\n', null], ['a\x7f\n', null], ['a\u0085\n', null],
    [[0xff, 0x0a], null], [[0x61, 0xc3, 0x0a], null], [[0xed, 0xa0, 0x80, 0x0a], null]]) {
    const given = reader(bytes);
    assert.deepEqual([readTerminalLine(given), given.left(), given.seen], [line, left, closed], JSON.stringify(bytes));
  }
  const refusal = {code: UNAVAILABLE, message: UNAVAILABLE};
  const noOpen = reader('a\n', {openSync: stopped}), noRead = reader('a\n', {readSync: stopped}), noClose = reader('a\n', {closeSync: stopped});
  for (const given of [noOpen, noRead, noClose]) assert.throws(() => readTerminalLine(given), refusal);
  assert.deepEqual([noOpen.seen, noRead.seen], [[], closed]);
});

test("without a person's terminal the command refuses and reads nothing", async t => {
  const id = purchaseId('one'), answers = `${NAME}\n${id}\n`;
  // Real guarded start without a controlling terminal: piped answers, --yes and env answers are ignored; zero settings or purchase reads.
  const absentDir = join(tmpdir(), `resolve-absent-${process.pid}-${Date.now()}`);
  for (const [args, options] of [[[id], {}], [[id], {input: answers}], [[id, '--yes'], {input: answers}], [[id], {env: {DACS_RESOLVE_CONFIRM: id, YES: '1', DEMOS_STATE_DIR: absentDir, DEMOS_KEYSTORE: join(absentDir, 'k.json')}}]]) {
    const {code, stdout, stderr} = await runGuarded(args, {detached: true, ...options});
    assert.deepEqual([code, stdout, stderr.startsWith(`${UNAVAILABLE}: `), stderr.trimEnd().split('\n').length, existsSync(absentDir)], [1, '', true, 1, false], JSON.stringify(args));
  }
  // Real guarded start on a working PTY with a missing, extra or malformed argument refuses before settings.
  for (const args of [[], [id, id], ['pur_short'], [id + '\n'], ['--yes']]) {
    const {code, stdout, stderr, shown} = await runGuarded(args);
    assert.deepEqual([code, stdout, stderr, shown.startsWith('purchase_id_invalid: ')], [1, '', '', true], JSON.stringify(args));
  }
  // No terminal on the child driver too.
  for (const [given, options] of [[{id}, {}], [{id}, {input: answers}], [{id, args: [id, '--yes']}, {input: answers, extra: ['--yes']}], [{id}, {env: {DACS_RESOLVE_CONFIRM: id, YES: '1'}}]]) {
    const {code, stdout, stderr} = await child(given, {detached: true, ...options});
    assert.deepEqual([code, JSON.parse(stdout), stderr.startsWith(`${UNAVAILABLE}: `), stderr.trimEnd().split('\n').length], [1, {answer: 'stopped', events: [], calls: [], shown: ''}, true, 1]);
  }
  // A terminal, and a wrong argument.
  for (const args of [[], [id, id], ['pur_short'], [id + '\n'], ['--yes']]) {
    const {code, stdout, stderr} = await child({id, args, until: 'purchase ID'});
    const {answer, events, calls, shown} = JSON.parse(stdout);
    assert.deepEqual([code, answer, events, calls, shown.startsWith('purchase_id_invalid: '), stderr], [1, 'stopped', [], [], true, ''], args.join());
  }
  // A terminal and a person typing after each question.
  const good = await runPtyPrompt({id, steps: [{waitFor: ASKS_NAME, send: `${NAME}\n`}, {waitFor: QUESTION, send: `${id}\n`}]});
  const goodOut = JSON.parse(good.stdout);
  assert.deepEqual([good.code, good.stderr, goodOut.answer, goodOut.calls], [0, '', 'resolved', [['link-ledger-only', NAME, AT, 'payment']]]);
  assert.ok(good.shown.includes(NOTICE) && good.shown.includes(repaired('Payment to the seller', id)));
  // The end of the input after the right letters is no line.
  const ended = await runPtyPrompt({id, steps: [{waitFor: ASKS_NAME, send: `${NAME}\n`}, {waitFor: QUESTION, send: `${id}\x04\x04`}]});
  assert.deepEqual([ended.code, JSON.parse(ended.stdout)], [1, {answer: 'stopped', calls: []}]);
  await t.test('a terminal that fails later stops the questions and the call', async t => {
    const {w, id: held} = await lostPayment(t), broken = Object.assign(Error(UNAVAILABLE), {code: UNAVAILABLE}), fails = part => shown => { if (shown.includes(part)) throw broken; };
    w.answer = () => w.verified(held);
    for (const [part, asked, hasOpened] of [['Opening runs', 0, false], ['Purchase: ', 0, true], [ASKS_NAME, 0, true], [QUESTION, 1, true]]) {
      const run = await command(w, held, {write: fails(part)});
      noCall(run, part, {asked});
      assert.deepEqual([run.events.includes('open'), run.errors.length, run.errors[0].startsWith(`${UNAVAILABLE}: `)], [hasOpened, 1, true], part);
    }
    noCall(await command(w, held, {lines: [() => { throw broken; }]}), 'a failed read of the name', {asked: 1});
    noCall(await command(w, held, {lines: [NAME, () => { throw broken; }]}), 'a failed read of the ID', {asked: 2});
    // What was opened stays closed properly when the opening or the closing fails.
    const unopened = await command(w, held, {open: async () => { throw Object.assign(Error('words of the node'), {code: 'rpc_identity_mismatch'}); }});
    assert.deepEqual([unopened.answer, unopened.calls, unopened.events.at(-1)], ['check-again', [], 'release']);
    assert.ok(unopened.shown.trimEnd().endsWith('Opening stopped. Earlier work may have completed. Close the app and check the records again. (rpc_identity_mismatch)'), unopened.shown);
    const unclosed = await command(w, held, {lines: [''], ports: given => ({...given, close: async () => stopped()})});
    assert.deepEqual([unclosed.answer, unclosed.calls, unclosed.events.at(-1), unclosed.errors.length], ['check-again', [], 'release', 1]);
    // The repair is done and cannot be reported.
    const unsaid = await command(w, held, {write: fails('Repaired')});
    assert.deepEqual([unsaid.answer, unsaid.calls.length, unsaid.errors, unsaid.events.slice(-2)], ['check-again', 1, [`${UNAVAILABLE}: ${UNCONFIRMED}`], ['close', 'release']]);
    assert.equal(w.record(held, 'payment').settlements.length, 1);
  });
});

test('only a setting that this version does not have lets the command say that nothing was changed', async t => {
  const {w, id} = await lostPayment(t), OPENING = 'Opening stopped. Earlier work may have completed. Close the app and check the records again.';
  async function refusedOpening(code, details, settings = CONFIG) {
    const run = await command(w, id, {settings, open: async () => { throw Object.assign(Error('words'), {code, details}); }});
    assert.deepEqual([run.calls, run.errors, run.events.includes('read'), run.events.at(-1)], [[], [], false, 'release']);
    return [run.answer, run.shown.trimEnd().split('\n').at(-1)];
  }
  const uncertain = code => ['check-again', OPENING + ' (' + code + ')'];
  for (const field of ['approvalOrigin', 'trustedNode']) {
    assert.deepEqual(await refusedOpening('purchase_composition_invalid', {field}), ['stopped', NOT_YET], field);
    // A setting that is there and refused, and the same name in another refusal, prove nothing about what was opened.
    assert.deepEqual(await refusedOpening('purchase_composition_invalid', {field}, Object.freeze({...CONFIG, [field]: 'given'})), uncertain('purchase_composition_invalid'), field);
    assert.deepEqual(await refusedOpening('rpc_identity_mismatch', {field}), uncertain('rpc_identity_mismatch'), field);
  }
  for (const details of [undefined, {field: 'keystorePath'}]) assert.deepEqual(await refusedOpening('purchase_composition_invalid', details), uncertain('purchase_composition_invalid'));
});

test('no tool and no other module can start the command', async () => {
  const folder = new URL('../../src/', import.meta.url), names = readdirSync(folder).filter(name => name.endsWith('.mjs')), source = name => readFileSync(new URL(name, folder), 'utf8');
  const naming = word => names.filter(name => source(name).includes(word)).sort();
  assert.ok(names.length > 40);
  assert.deepEqual([naming('resolveMismatch'), naming('resolutionPortsOf'), naming('resolve-purchase')], [['reservation-lane.mjs', 'resolve-purchase.mjs'], ['resolve-purchase.mjs', 'runtime.mjs'], []]);
  const own = source('resolve-purchase.mjs');
  assert.equal(own.split('.resolveMismatch(').length, 2);
  // The command uses isLimitRefusal to identify a stop at the daily limit check.
  // Nothing here can sign, send, open a wallet session, read stdin or read a keystore passphrase.
  assert.deepEqual([...own.matchAll(/from '([^']+)'/g)].map(match => match[1]).sort(), [
    '../dist/amount.js', '../dist/spend.js', './approval-terminal.mjs', './cold-status.mjs', './daily-limit.mjs', './fee-ceilings.mjs',
    './outcomes.mjs', './purchase-id.mjs', './purchase-settings.mjs', './purchase-store.mjs', './reservation-lane.mjs', './runtime.mjs',
    '@kynesyslabs/dacs-client/wallet/effect-history', 'node:fs', 'node:tty', 'node:url', 'node:util',
  ]);
  assert.doesNotMatch(own, /import\(|stdin|DEMOS_KEYSTORE_PASSPHRASE|openKeystoreWalletSession|createStepSessionOpener|step-wallet|wallet-for|\.\.\.process\.env|Object\.(?:keys|entries|values)\(process\.env/i);
  assert.deepEqual(Object.keys(await import('../../src/resolve-purchase.mjs')).sort(), ['discardTerminalInput', 'readTerminalLine', 'resolvePurchase']);
  assert.deepEqual([...source('server.mjs').match(/dacs_\w+/g)].filter((name, index, all) => all.indexOf(name) === index).sort(), ['dacs_buy', 'dacs_get_listing', 'dacs_purchase_status', 'dacs_search']);
  const stdioPkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
  assert.deepEqual([stdioPkg.scripts['preresolve:purchase'], stdioPkg.scripts['resolve:purchase']], ['node buyer/scripts/stage-config.mjs', 'node buyer/src/resolve-purchase.mjs']);
});

test('an interrupted resolution is finished under the first name and time', async t => {
  // Stopped after the audit row was saved and before the ledger was asked.
  const {w, id, settlementId} = await lostPayment(t), cut = settle => ({ports: given => { const real = w.ledger.settle; w.ledger.settle = (...args) => { settle(real, args); stopped(); }; return given; }});
  w.answer = () => w.verified(id);
  const first = await command(w, id, cut(() => {}));
  assert.deepEqual([first.answer, first.calls.length, audits(w).map(({state}) => state), w.record(id, 'payment').settlements], ['check-again', 1, ['pending'], []]);
  noCall(await command(w, id, {at: LATER, lines: ['']}), 'a person who stops', {asked: 1});
  const again = await command(w, id, {at: LATER, lines: [id]});
  assert.equal(again.answer, 'resolved', again.shown);
  assert.ok(again.atPrompt[0].shown.includes(`An earlier try by ${NAME} at ${AT} was not finished. This run finishes it under that name and time.`) && !again.shown.includes(ASKS_NAME), again.shown);
  assert.deepEqual(again.calls.map(({proof}) => [proof.operatorId, proof.assertedAt, proof.settlementId]), [[NAME, AT, settlementId]]);
  assert.deepEqual([audits(w).map(({operatorId, assertedAt, state}) => [operatorId, assertedAt, state]), w.record(id, 'payment').settlements.length], [[[NAME, AT, 'done']], 1]);

  // Stopped after the ledger took it. The next start alone finishes the rows, and no person is asked.
  const late = await lostRelease(t, 'payment');
  const second = await command(late.w, late.id, {ports: given => { const real = late.w.ledger.settle; late.w.ledger.settle = (...args) => { real.apply(late.w.ledger, args); stopped(); }; return given; }});
  assert.deepEqual([second.answer, audits(late.w).map(({state}) => state), late.w.record(late.id, 'payment').settlements.length], ['check-again', ['pending'], 1]);
  const [ledger] = late.w.bytes(), finished = await command(late.w, late.id, {at: LATER});
  noCall(finished, 'after the next start', {says: 'The opening check found no mismatch hold for this purchase.'});
  assert.deepEqual([audits(late.w).map(({operatorId, assertedAt, state}) => [operatorId, assertedAt, state]), late.w.intents(late.id).map(({state}) => state), late.w.bytes()[0]], [[[NAME, AT, 'done']], ['done'], ledger]);
});

test('a real killed child process finishes the same repair once under the first name and time', async t => {
  const {createLocalPurchaseAccount, createPurchaseOperations} = await import('@kynesyslabs/dacs-client');
  const {TP1_APPROVED_IDENTITY_RECORD} = await import('@kynesyslabs/dacs/wire');
  const {openPurchaseStore, PURCHASE_ROW_TTL_MS} = await import('../../src/purchase-store.mjs');

  async function seedRevokedCut(label) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), `resolve-kill-${label}-`))), stateDir = join(dir, 'state');
    mkdirSync(stateDir, {mode: 0o700});
    writeFileSync(join(stateDir, 'limits.json'), JSON.stringify({version: 1, dailyCapOs: String(100n * dem), setAt: AT}) + '\n', {mode: 0o600});
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const address = '0x' + 'b'.repeat(64), payee = '0x' + 'a'.repeat(64), keystorePath = join(dir, 'buyer.keystore');
    writeFileSync(keystorePath, JSON.stringify({version: 1, address}), {mode: 0o600});
    const fetchImpl = localTestnetFetch(DEC16_TESTNET, BLOCK_ONE_HASH), nowMs = Date.parse(AT), clock = {now: () => nowMs};
    const {purchaseConfig} = await createPurchaseRuntime({
      DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only',
      DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '100', DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: keystorePath,
      DEMOS_RPC_URL: 'https://rpc.invalid/', DACS_DIRECTORY_ORIGIN: 'https://directory.invalid',
    }, {fetchImpl, now: clock.now, purchaseConfig: {trustedNode, approvalOrigin: 'https://buyer.invalid'}});
    const seams = {fetchImpl, directoryFetchImpl: fetchImpl, chainFetchImpl: fetchImpl, clock, stepFeeCeilings, ...recordsOnlySeams(), exit: assert.fail};
    const seed = createPurchaseFactory({...purchaseConfig}, seams), seeded = await seed.get(), ports0 = resolutionPortsOf(seeded);
    let id;
    await ports0.journal.withLock(async owner => {
      const opened = await openPurchaseStore({owner, journal: ports0.journal, keystoreRealPath: keystorePath, clock});
      try {
        const {secret} = opened.db.prepare('SELECT handoff_secret AS secret FROM stdio_store_identity').get();
        const {accountId} = createLocalPurchaseAccount({db: opened.db, store: opened.store, wallet: address, now: clock.now});
        const ops = createPurchaseOperations({db: opened.db, store: opened.store, handoffSecret: secret, handoffTtlMs: PURCHASE_ROW_TTL_MS, now: clock.now});
        const expiresAt = new Date(nowMs + 86_400_000).toISOString();
        const domain = {network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity};
        const terms = {domain, approvalExpiresAt: expiresAt, buyer: {accountId, wallet: address}, seller: {claim: 'did:demos:agent:' + 'a'.repeat(64), payee},
          listing: {listingId: label, version: 1, contentHash: 'd'.repeat(64)}, price: {amount: '1.5', currency: 'DEM', amountOs: String(PRICE)}, rail: 'demos-native:DEM'};
        ({operation: {id}} = ops.createIdempotent({accountId, kind: 'purchase', idempotencyKey: label, request: {listingId: label}, status: 'agreement_pending', terms, termsHash: 'a'.repeat(64), expiresAt, state: {protocol: {stage: 'identity'}}}));
        ops.transition(id, 'agreement_pending', 'cancelled', {state: {protocol: {stage: 'cancelled'}}, event: 'cancelled', data: {}});
      } finally { opened.close(); }
    });
    const key = keyOf(id, 'payment'), settlementId = `${id}:payment:2:revoked`;
    const rec = ports0.ledger.reserveKeyed(key, parts(PRICE, ceiling, 0n), 'payment');
    await ports0.journal.withLock(owner => ports0.journal.updateUnderOwner(owner, doc => {
      (doc.reservations ??= []).push({intentId: 'res-pay-1', key, purchaseId: id, stage: 'payment', state: 'linked', parts: text(parts(PRICE, ceiling, 0n)), ledgerRevision: rec.revision,
        binding: {operationId: id, reservedWriteId: `dem-transfer:${address}:1`}});
      (doc.settlementIntents ??= []).push({intentId: 'settle-pay-1', settlementId, key, purchaseId: id, stage: 'payment', release: true, retained: text(parts(0n, 0n, 0n)), historySeq: 2, expectedRevision: 1, state: 'open'});
    }));
    await seed.close();
    const journalPath = `${keystorePath}.purchases.json`, lockPath = `${keystorePath}.purchase-lock`, ledgerPath = `${keystorePath}.purchase-budget/spend-ledger.json`;
    return {dir, stateDir, keystorePath, id, settlementId, journalPath, lockPath, ledgerPath, purchaseConfig, seams};
  }

  function spawnKillChild(payload) {
    const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', self, 'kill-run', JSON.stringify(payload)], {stdio: ['ignore', 'pipe', 'pipe']});
    t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); });
    return proc;
  }

  async function killAtCut(fix, cut) {
    const proc = spawnKillChild({stateDir: fix.stateDir, keystorePath: fix.keystorePath, id: fix.id, cut, at: AT, lines: [NAME, fix.id]});
    let stdout = '', stderr = '';
    proc.stderr.on('data', c => { stderr += c; });
    const closed = once(proc, 'close');
    await Promise.race([
      new Promise(resolve => {
        const onData = c => { stdout += c; if (stdout.includes('READY_TO_KILL')) { proc.stdout.off('data', onData); resolve(); } };
        proc.stdout.on('data', onData);
      }),
      closed.then(([code, signal]) => assert.fail(`child exited before cut (${code}/${signal}): ${stderr}`)),
    ]);
    const killedPid = proc.pid;
    proc.kill('SIGKILL');
    assert.deepEqual(await closed, [null, 'SIGKILL']);
    // Confirm the abandoned lock holds the dead child's PID, then remove only that abandoned lock file (per BUYER.md).
    assert.ok(existsSync(fix.lockPath), 'wallet lock stays after SIGKILL');
    assert.ok(readFileSync(fix.lockPath, 'utf8').includes(String(killedPid)), 'abandoned lock names killed pid');
    unlinkSync(fix.lockPath);
  }

  async function runCleanChild(fix, at, lines) {
    const proc = spawnKillChild({stateDir: fix.stateDir, keystorePath: fix.keystorePath, id: fix.id, cut: 'none', at, lines});
    let stdout = '', stderr = '';
    proc.stdout.on('data', c => { stdout += c; });
    proc.stderr.on('data', c => { stderr += c; });
    const [code, signal] = await once(proc, 'close');
    assert.equal(signal, null, stderr);
    return {code, stderr, ...JSON.parse(stdout)};
  }

  // Run 1: killed right after pending audit row is durably saved, before ledger write.
  const pre = await seedRevokedCut('pre-ledger');
  await killAtCut(pre, 'before-ledger');
  const preJournal = JSON.parse(readFileSync(pre.journalPath, 'utf8'));
  const preLedger = JSON.parse(readFileSync(pre.ledgerPath, 'utf8'));
  assert.deepEqual(preJournal.resolutionAudit.map(({operatorId, assertedAt, state, target}) => [operatorId, assertedAt, state, target]), [[NAME, AT, 'pending', {settlementId: pre.settlementId}]]);
  assert.deepEqual(preLedger.keyedReservations[0].settlements, []);
  // Next start at LATER displays stored name and time, asks only ID, settles once under original name and time.
  const preNext = await runCleanChild(pre, LATER, [pre.id]);
  assert.equal(preNext.code, 0, preNext.shown + preNext.stderr);
  assert.equal(preNext.answer, 'resolved');
  assert.ok(preNext.shown.includes(`An earlier try by ${NAME} at ${AT} was not finished. This run finishes it under that name and time.`) && !preNext.shown.includes(ASKS_NAME), preNext.shown);
  assert.deepEqual(preNext.calls, [{kind: 'replay-settlement', operatorId: NAME, assertedAt: AT, settlementId: pre.settlementId}]);
  const preDoneJournal = JSON.parse(readFileSync(pre.journalPath, 'utf8')), preDoneLedger = JSON.parse(readFileSync(pre.ledgerPath, 'utf8'));
  assert.deepEqual(preDoneJournal.resolutionAudit.map(({operatorId, assertedAt, state}) => [operatorId, assertedAt, state]), [[NAME, AT, 'done']]);
  assert.deepEqual([preDoneJournal.settlementIntents.map(({state}) => state), preDoneLedger.keyedReservations[0].settlements.length, preDoneLedger.keyedReservations[0].released], [['done'], 1, true]);

  // Run 2: killed right after ledger was durably written, before journal marks done.
  const post = await seedRevokedCut('post-ledger');
  await killAtCut(post, 'after-ledger');
  const postJournal = JSON.parse(readFileSync(post.journalPath, 'utf8')), postLedgerRaw = readFileSync(post.ledgerPath, 'utf8'), postLedger = JSON.parse(postLedgerRaw);
  assert.deepEqual(postJournal.resolutionAudit.map(({operatorId, assertedAt, state}) => [operatorId, assertedAt, state]), [[NAME, AT, 'pending']]);
  assert.deepEqual([postJournal.settlementIntents.map(({state}) => state), postLedger.keyedReservations[0].settlements.length, postLedger.keyedReservations[0].released], [['open'], 1, true]);
  // Next start at LATER finishes intent and audit on startup alone with no second ledger write and no operator call.
  const postNext = await runCleanChild(post, LATER, []);
  assert.equal(postNext.code, 1);
  assert.equal(postNext.answer, 'stopped');
  assert.equal(postNext.callsCount, 0);
  assert.ok(postNext.shown.includes('The opening check found no mismatch hold for this purchase.'), postNext.shown);
  const postDoneJournal = JSON.parse(readFileSync(post.journalPath, 'utf8'));
  assert.deepEqual(postDoneJournal.resolutionAudit.map(({operatorId, assertedAt, state}) => [operatorId, assertedAt, state]), [[NAME, AT, 'done']]);
  assert.deepEqual([postDoneJournal.settlementIntents.map(({state}) => state), readFileSync(post.ledgerPath, 'utf8')], [['done'], postLedgerRaw]);
});

test('opening the records can finish the proven work of another purchase, whatever the person answers', async t => {
  const w = await world(t), ended = await w.buy('ended');
  await w.bind(ended, 'payment', 99);
  assert.equal((await w.service.cancel({accountId: w.accountId, operationId: ended})).cancelled, true);
  await loseSettlement(w);
  const paid = await w.buy('paid'), hash = await w.pay(paid);
  await w.land(paid, hash);
  const run = await command(w, ended, {lines: ['']});
  noCall(run, 'a person who stops', {asked: 1});
  assert.equal(run.shownAtOpen, NOTICE + '\n');
  assert.deepEqual([w.entry(paid).payment, w.record(paid, 'payment').settlements.length, w.charged(ended, 'payment'), w.reconciliation.heldStep(ended)], ['done', 1, PRICE + ceiling, UNMATCHED]);
});

test('a purchase that is unknown, not held or held for another reason gets no operator repair', async t => {
  const {w, id, other} = await lostPayment(t), unknown = purchaseId('unknown'), files = () => readdirSync(w.dir).sort(), before = files();
  w.answer = () => w.verified(id);
  const none = await command(w, unknown);
  noCall(none, 'an unknown purchase', {says: 'The saved purchase cannot be read. Nothing was opened. (purchase_not_found)'});
  assert.deepEqual([none.events, files()], [['acquire', 'settings', 'status', 'write', 'release'], before]);
  const NOT_HELD = 'The opening check found no mismatch hold for this purchase.', ELSEWHERE = 'This purchase is held for another reason, which this command cannot end.';
  noCall(await command(w, other), 'a purchase that matches', {says: NOT_HELD});
  for (const [step, says] of [[null, NOT_HELD], [ANCHOR_OPEN, ELSEWHERE], ['payment-readback-unavailable', ELSEWHERE]]) noCall(await command(w, id, {ports: given => ({...given, heldStep: () => step})}), `held at ${step}`, {says});
  // The client answers with another purchase than the one that was asked for, or with none.
  for (const change of [operation => ({...operation, id: other}), () => undefined]) noCall(await command(w, id, {ports: given => ({...given, readers: {...given.readers, operation: asked => change(given.readers.operation(asked))}})}), 'a saved purchase of another name', {says: UNCLEAR});
  // An open move or an open release of an unsent Start on either part leaves the purchase to its own resume.
  const zero = text(parts(0n, 0n, 0n)), view = change => given => ({...given, journal: {...given.journal, liveView: () => { const shown = structuredClone(given.journal.liveView()); change(shown); return shown; }}});
  for (const stage of ['anchor', 'payment']) {
    noCall(await command(w, id, {ports: view(shown => shown.moves.push({key: keyOf(id, stage), stage, moveId: 'restart:x', state: 'open'}))}), `an open move of the ${stage}`, {says: CANNOT});
    noCall(await command(w, id, {ports: view(shown => shown.settlementIntents.push({key: keyOf(id, stage), stage, purchaseId: id, intentId: `unsent:${stage}:1`, settlementId: `unsent:${stage}:1`, retained: zero, release: true, historySeq: 1, expectedRevision: 1, state: 'open'}))}), `an unsent release of the ${stage}`, {says: CANNOT});
  }
  // Rows that contradict each other are left alone.
  const mine = rows => rows.find(row => row.key === keyOf(id, 'payment'));
  for (const [name, change] of Object.entries({'two started settlements': shown => shown.settlementIntents.push({...mine(shown.settlementIntents), settlementId: 'x'}), 'two reservations': shown => shown.reservations.push({...mine(shown.reservations), intentId: 'x'}),
    'other amounts': shown => { mine(shown.reservations).parts.priceOs = '1'; }, 'no binding': shown => { delete mine(shown.reservations).binding; }, 'a settlement that releases nothing': shown => { mine(shown.settlementIntents).release = false; },
    'a row under the key of another part': shown => { mine(shown.settlementIntents).stage = 'anchor'; }})) noCall(await command(w, id, {ports: view(change)}), name, {says: CANNOT});
  // The saved settlement keeps other amounts than the ones that the outcome gives.
  for (const name of ['priceOs', 'networkFeeOs', 'storageFeeOs']) noCall(await command(w, id, {ports: view(shown => { mine(shown.settlementIntents).retained[name] = '7'; })}), `another retained ${name}`, {says: UNCLEAR});
  // Another process has the wallet while the records are read, and then while they are read again.
  let release;
  const taken = async () => { release = await lockElsewhere(t, w); };
  const locked = await command(w, id, {open: taken});
  noCall(locked, 'a wallet that is in use', {says: `${UNCLEAR} (journal_locked)`});
  assert.ok(existsSync(`${w.keystoreRealPath}.purchase-lock`));
  await release();
  const takenAtQuestion = await command(w, id, {lines: [NAME, async () => { await taken(); return id; }]});
  noCall(takenAtQuestion, 'a wallet that is taken at the question', {asked: 2, says: `${CHANGED} (journal_locked)`});
  assert.equal(takenAtQuestion.shown.trimEnd().split('\n').at(-1), `${CHANGED} (journal_locked)`);
  await release();
  assert.equal((await command(w, id)).answer, 'resolved');
});

test('the command resolves mismatched purchases over the real purchase factory and cold status', async t => {
  const {createLocalPurchaseAccount, createPurchaseOperations} = await import('@kynesyslabs/dacs-client');
  const {TP1_APPROVED_IDENTITY_RECORD} = await import('@kynesyslabs/dacs/wire');
  const {PURCHASE_ROW_TTL_MS} = await import('../../src/purchase-store.mjs');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'resolve-factory-'))), stateDir = join(dir, 'state');
  mkdirSync(stateDir, {mode: 0o700});
  writeFileSync(join(stateDir, 'limits.json'), JSON.stringify({version: 1, dailyCapOs: String(100n * dem), setAt: AT}) + '\n', {mode: 0o600});
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const address = '0x' + 'b'.repeat(64), payee = '0x' + 'a'.repeat(64), key = join(dir, 'buyer.keystore');
  writeFileSync(key, JSON.stringify({version: 1, address}), {mode: 0o600});
  const BLOCK_TWO = 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5';
  const blockReply = number => {
    if (number === 0) return {result: 400, response: 'error', extra: 'Block number not provided', require_reply: false};
    if (number === '0') return {result: 200, require_reply: false, extra: '', response: {number: 0, hash: DEC16_TESTNET.chainIdentity}};
    const hashes = [DEC16_TESTNET.chainIdentity, BLOCK_ONE_HASH, BLOCK_TWO];
    return {result: 200, require_reply: false, extra: '', response: {id: number + 1, number, hash: hashes[number], status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {},
      content: {previousHash: hashes[number - 1], timestamp: 1_792_496_197, ordered_transactions: [], encrypted_transactions_hashes: {}, per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {}}}};
  };
  const fetchImpl = async (url, init) => {
    const {message, data} = JSON.parse(init.body).params[0];
    const body = message === 'getBlockByNumber' ? blockReply(data.blockNumber) : {result: 200, response: 2, require_reply: false, extra: ''};
    const response = new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}});
    return Object.defineProperty(response, 'url', {value: String(url)});
  };
  const nowMs = Date.parse(AT), clock = {now: () => nowMs};
  const {purchaseConfig} = await createPurchaseRuntime({
    DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '100', DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: key,
    DEMOS_RPC_URL: 'https://rpc.invalid/', DACS_DIRECTORY_ORIGIN: 'https://directory.invalid',
  }, {fetchImpl, now: clock.now, purchaseConfig: {trustedNode, approvalOrigin: 'https://buyer.invalid'}});
  const seams = {fetchImpl, directoryFetchImpl: fetchImpl, chainFetchImpl: fetchImpl, clock, stepFeeCeilings, ...recordsOnlySeams(), exit: assert.fail};

  // Seed one wallet through the real factory using a separate config object so its listing port is distinct from later runs.
  const seed = createPurchaseFactory({...purchaseConfig}, seams), seeded = await seed.get();
  let ports0 = resolutionPortsOf(seeded);
  const {openPurchaseStore} = await import('../../src/purchase-store.mjs');
  const saveOp = async idempotencyKey => {
    const domain = {network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity};
    let id;
    await ports0.journal.withLock(async owner => {
      const opened = await openPurchaseStore({owner, journal: ports0.journal, keystoreRealPath: key, clock});
      try {
        const {secret} = opened.db.prepare('SELECT handoff_secret AS secret FROM stdio_store_identity').get();
        const {accountId} = createLocalPurchaseAccount({db: opened.db, store: opened.store, wallet: address, now: clock.now});
        const ops = createPurchaseOperations({db: opened.db, store: opened.store, handoffSecret: secret, handoffTtlMs: PURCHASE_ROW_TTL_MS, now: clock.now});
        const expiresAt = new Date(nowMs + 86_400_000).toISOString();
        const terms = {domain, approvalExpiresAt: expiresAt, buyer: {accountId, wallet: address}, seller: {claim: 'did:demos:agent:' + 'a'.repeat(64), payee},
          listing: {listingId: idempotencyKey, version: 1, contentHash: 'd'.repeat(64)}, price: {amount: '1.5', currency: 'DEM', amountOs: String(PRICE)}, rail: 'demos-native:DEM'};
        ({operation: {id}} = ops.createIdempotent({accountId, kind: 'purchase', idempotencyKey, request: {listingId: idempotencyKey}, status: 'agreement_pending', terms, termsHash: 'a'.repeat(64), expiresAt, state: {protocol: {stage: 'identity'}}}));
        ops.transition(id, 'agreement_pending', 'awaiting_approval', {state: {protocol: {stage: 'seller-committed', planned: true}}, event: 'protocol_commitment', data: {stage: 'seller-committed'}});
      } finally { opened.close(); }
    });
    return id;
  };
  const linkedId = await saveOp('factory-link'), abandonId = await saveOp('factory-abandon');
  ports0.ledger.reserveKeyed(keyOf(linkedId, 'payment'), parts(PRICE, ceiling, 0n), 'payment');
  await ports0.journal.withLock(owner => ports0.journal.updateUnderOwner(owner, doc => {
    (doc.reservations ??= []).push({intentId: 'open-anchor-1', key: keyOf(abandonId, 'anchor'), purchaseId: abandonId, stage: 'anchor', state: 'open', parts: text(parts(0n, ceiling, STORAGE))});
  }));
  await seed.close();

  // The shipped command itself, with every setting that the guide names. Its node name never resolves, so it stops before the wallet and changes no file.
  const files = () => Object.fromEntries(readdirSync(dir, {recursive: true}).filter(name => !/-(?:wal|shm)$/.test(name) && statSync(join(dir, name)).isFile()).sort()
    .map(name => [name, createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')]));
  const kept = files(), shipped = await runGuarded([linkedId], {env: {DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only', DEMOS_MCP_ENABLE_WRITES: '1',
    DEMOS_DAILY_CAP_DEM: '100', DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: key, DACS_CHAIN_RPC_URL: 'https://rpc.invalid/', DACS_TRUSTED_NODE_PUBLIC_KEY: trustedNode.publicKey, DACS_DIRECTORY_ORIGIN: 'https://directory.invalid'}});
  const stoppedAtNode = 'Opening stopped. Earlier work may have completed. Close the app and check the records again. (testnet_admission_refused)';
  assert.deepEqual([shipped.code, shipped.shown.trimEnd().split(/\r?\n/), shipped.stdout, shipped.stderr], [1, [NOTICE, stoppedAtNode], '', '']);
  assert.deepEqual(files(), kept);

  const runFactoryCommand = async (id, settings = {}) => {
    const waiting = [NAME, id], shown = [], cfgForRun = Object.freeze({...purchaseConfig, ...settings});
    const answer = await resolvePurchase({
      args: [id], clock,
      terminal: {acquire: () => ({write: s => shown.push(s), close() {}}), discardTerminalInput() {}, readTerminalLine: () => waiting.shift() ?? null},
      loadSettings: async () => cfgForRun,
      createColdStatus,
      async openPorts(cfg) {
        assert.equal(cfg, cfgForRun);
        const factory = createPurchaseFactory(cfg, seams);
        try {
          const published = await factory.get();
          return Object.freeze({...resolutionPortsOf(published), heldStep: factory.heldStep, close: factory.close});
        } catch (error) { await factory.close().catch(() => {}); throw error; }
      },
    });
    return {answer, shown: shown.join('')};
  };

  const r1 = await runFactoryCommand(linkedId);
  assert.equal(r1.answer, 'resolved', r1.shown);
  assert.ok(r1.shown.includes(repaired('Payment to the seller', linkedId)), r1.shown);

  const r2 = await runFactoryCommand(abandonId);
  assert.equal(r2.answer, 'resolved', r2.shown);
  assert.ok(r2.shown.includes(repaired('Order record', abandonId)), r2.shown);

  // Reopening through the real factory shows neither purchase held any longer.
  const verify = createPurchaseFactory(Object.freeze({...purchaseConfig}), seams);
  t.after(() => verify.close());
  const pub = await verify.get(), finalPorts = resolutionPortsOf(pub);
  assert.deepEqual([verify.heldStep(linkedId), verify.heldStep(abandonId)], [null, null]);
  const finalAudit = await finalPorts.journal.withLock(() => finalPorts.journal.liveView().resolutionAudit);
  assert.deepEqual(finalAudit.map(({purchaseId: pid, kind, state, operatorId, assertedAt}) => [pid, kind, state, operatorId, assertedAt]),
    [[linkedId, 'link-ledger-only', 'done', NAME, AT], [abandonId, 'abandoned-no-write', 'done', NAME, AT]]);
  await verify.close();

  // The daily limit is for new amounts. The command reserves none, so it repairs saved records whatever the limit is.
  const limitsFile = join(stateDir, 'limits.json'), limit = readFileSync(limitsFile, 'utf8'), lowered = JSON.stringify({...JSON.parse(limit), dailyCapOs: '1'});
  for (const [how, code, change, settings = {}] of [
    ['missing', 'purchase_limit_missing', () => rmSync(limitsFile)],
    ['damaged', 'purchase_limit_damaged', () => writeFileSync(limitsFile, '{broken')],
    ['below what the day has used', 'purchase_budget_cap_exceeded', () => writeFileSync(limitsFile, lowered)],
    ['zero in the setting', 'purchase_budget_cap_exceeded', () => {}, {dailyCapOs: 0n}],
  ]) await t.test(`the daily limit is ${how}: the command repairs the records, and nothing new is reserved`, async () => {
    const open = createPurchaseFactory({...purchaseConfig}, seams), config = () => ({...purchaseConfig, ...settings});
    ports0 = resolutionPortsOf(await open.get());
    const id = await saveOp(`factory-limit-${how}`);
    ports0.ledger.reserveKeyed(keyOf(id, 'payment'), parts(PRICE, ceiling, 0n), 'payment');
    await open.close();
    change();
    try {
      await assert.rejects(createPurchaseFactory(config(), {...seams, recordsOnly: undefined}).get(), {code});
      const run = await runFactoryCommand(id, settings);
      assert.equal(run.answer, 'resolved', run.shown);
      assert.ok(run.shown.includes(repaired('Payment to the seller', id)), run.shown);
      const look = createPurchaseFactory(config(), seams), {ledger} = resolutionPortsOf(await look.get());
      try {
        const saved = ledger.keyedAll();
        assert.equal(look.heldStep(id), null);
        assert.throws(() => ledger.reserveKeyed(keyOf(id, 'anchor'), parts(0n, ceiling, STORAGE), 'purchase'), error => limitRefusal(error) === code);
        assert.deepEqual(ledger.keyedAll(), saved);
      } finally { await look.close(); }
    } finally { writeFileSync(limitsFile, limit); }
  });
});

test('only what is typed after each question counts on a real terminal, and the terminal mode is restored', async t => {
  const id = purchaseId('tty');

  await t.test('full purchase ID with Enter typed before the question, then bare Enter or EOF: stopped, no repair', async () => {
    for (const tail of ['\n', '\x04\x04']) {
      const res = await runPtyPrompt({id, steps: [{waitFor: ASKS_NAME, send: `${NAME}\n${id}\n`}, {waitFor: QUESTION, send: tail}]});
      assert.equal(res.modeAfter, res.modeBefore, 'terminal mode restored');
      assert.deepEqual([res.code, JSON.parse(res.stdout)], [1, {answer: 'stopped', calls: []}], JSON.stringify(tail));
    }
  });

  await t.test('purchase ID without Enter typed before the question, then bare Enter: stopped, no repair', async () => {
    const res = await runPtyPrompt({id, steps: [{waitFor: ASKS_NAME, send: `${NAME}\n${id}`}, {waitFor: QUESTION, send: '\n'}]});
    assert.equal(res.modeAfter, res.modeBefore, 'terminal mode restored');
    assert.deepEqual([res.code, JSON.parse(res.stdout)], [1, {answer: 'stopped', calls: []}]);
  });

  await t.test('both answers typed ahead before the first question at once: stopped, no repair', async () => {
    const res = await runPtyPrompt({id, beforeStart: [`${NAME}\n${id}\n`], steps: [{waitFor: ASKS_NAME, send: '\n'}]});
    assert.equal(res.modeAfter, res.modeBefore, 'terminal mode restored');
    assert.deepEqual([res.code, JSON.parse(res.stdout)], [1, {answer: 'stopped', calls: []}]);
  });

  await t.test('name and purchase ID typed after their questions: repaired once and mode restored', async () => {
    const res = await runPtyPrompt({id, steps: [{waitFor: ASKS_NAME, send: `${NAME}\n`}, {waitFor: QUESTION, send: `${id}\n`}]});
    assert.equal(res.modeAfter, res.modeBefore, 'terminal mode restored');
    assert.deepEqual([res.code, res.stderr, JSON.parse(res.stdout)], [0, '', {answer: 'resolved', calls: [['link-ledger-only', NAME, AT, 'payment']]}]);
  });

  await t.test('a terminal whose input cannot be cleared refuses approval_terminal_unavailable, asks nothing, and restores mode on error', async () => {
    assert.equal(typeof discardTerminalInput, 'function', 'discardTerminalInput must be exported');
    const errRes = await runPtyPrompt({id, failDiscard: true});
    assert.equal(errRes.modeAfter, errRes.modeBefore, 'terminal mode restored after error');
    assert.deepEqual([errRes.code, JSON.parse(errRes.stdout)], [1, {answer: 'stopped', calls: []}]);
    assert.ok(errRes.stderr.startsWith(`${UNAVAILABLE}: `), errRes.stderr);
    assert.ok(!errRes.shown.includes(ASKS_NAME) && !errRes.shown.includes(QUESTION), errRes.shown);

    // Direct unit checks of discardTerminalInput: non-TTY, setRawMode failure, mid-drain read failure, restore failure, close failure.
    const refusal = {code: UNAVAILABLE, message: UNAVAILABLE};
    const stub = (overrides = {}) => {
      const log = [];
      const opts = {
        openSync: (...a) => { log.push(['open', a[0]]); return 9; },
        isatty: fd => { log.push(['isatty', fd]); return true; },
        createReadStream: fd => { log.push(['stream', fd]); return {setRawMode: m => log.push(['raw', m]), destroy: () => log.push(['destroy'])}; },
        readSync: () => { log.push(['read']); throw Object.assign(Error('again'), {code: 'EAGAIN'}); },
        closeSync: fd => log.push(['close', fd]),
        ...overrides,
      };
      return {log, opts};
    };
    const ok = stub();
    discardTerminalInput(ok.opts);
    assert.deepEqual(ok.log, [['open', '/dev/tty'], ['isatty', 9], ['stream', 9], ['raw', true], ['read'], ['raw', false], ['destroy'], ['close', 9]]);

    const notTty = stub({isatty: () => false});
    assert.throws(() => discardTerminalInput(notTty.opts), refusal);
    assert.deepEqual(notTty.log, [['open', '/dev/tty'], ['close', 9]]);

    const readFail = stub({readSync: () => { throw Object.assign(Error('io'), {code: 'EIO'}); }});
    assert.throws(() => discardTerminalInput(readFail.opts), refusal);
    assert.deepEqual(readFail.log, [['open', '/dev/tty'], ['isatty', 9], ['stream', 9], ['raw', true], ['raw', false], ['destroy'], ['close', 9]]);

    const rawFail = stub({createReadStream: () => ({setRawMode: () => { throw Error('raw'); }, destroy: () => rawFail.log.push(['destroy'])})});
    assert.throws(() => discardTerminalInput(rawFail.opts), refusal);
    assert.deepEqual(rawFail.log, [['open', '/dev/tty'], ['isatty', 9], ['destroy'], ['close', 9]]);

    const restoreFail = stub({createReadStream: () => ({setRawMode: m => { restoreFail.log.push(['raw', m]); if (!m) throw Error('restore'); }, destroy: () => restoreFail.log.push(['destroy'])})});
    assert.throws(() => discardTerminalInput(restoreFail.opts), refusal);
    assert.deepEqual(restoreFail.log, [['open', '/dev/tty'], ['isatty', 9], ['raw', true], ['read'], ['raw', false], ['destroy'], ['close', 9]]);

    // Without discardTerminalInput on the injected terminal, resolvePurchase asks nothing and refuses approval_terminal_unavailable.
    const {w, id: held} = await lostPayment(t);
    w.answer = () => w.verified(held);
    const missingClear = await command(w, held, {terminal: {discardTerminalInput: undefined}});
    noCall(missingClear, 'missing clear', {asked: 0});
    assert.ok(missingClear.errors[0].startsWith(`${UNAVAILABLE}: `) && !missingClear.shown.includes(ASKS_NAME), missingClear.shown);
  });
});

/** Wallet files with a started settlement, and the child process that runs the command over them and gets a real signal. */
async function signalWorld(t) {
  const {SpendLedger} = await import('../../../dist/spend.js');
  const {createPurchaseJournal} = await import('../../src/journal.mjs');
  const id = purchaseId('sig'), address = '0x' + 'b'.repeat(64);
  const key = keyOf(id, 'payment'), settlementId = `${id}:payment:2:executed`, payParts = parts(PRICE, ceiling, 0n);

  async function seedWallet(label) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), `resolve-sig-${label}-`)));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const keystorePath = join(dir, 'wallet.keystore');
    writeFileSync(keystorePath, JSON.stringify({version: 1, address}), {mode: 0o600});
    const ledger = new SpendLedger(dir, 100n * dem, () => new Date(Date.parse(AT)));
    const rec = ledger.reserveKeyed(key, payParts, 'purchase');
    const journal = createPurchaseJournal({keystorePath});
    await journal.open();
    await journal.withLock(owner => journal.updateUnderOwner(owner, doc => {
      doc.entries[id] = {agreementAnchor: 'done', payment: 'issued'};
      doc.active = id;
      (doc.reservations ??= []).push({intentId: 'res-pay-1', key, purchaseId: id, stage: 'payment', state: 'linked', parts: text(payParts), ledgerRevision: rec.revision,
        binding: {operationId: id, reservedWriteId: `dem-transfer:${address}:1`}});
      (doc.settlementIntents ??= []).push({intentId: 'settle-pay-1', settlementId, key, purchaseId: id, stage: 'payment', release: true, retained: text(payParts), historySeq: 2, expectedRevision: 1, state: 'open'});
    }));
    const journalPath = `${keystorePath}.purchases.json`, lockPath = `${keystorePath}.purchase-lock`, ledgerPath = join(dir, 'spend-ledger.json');
    return {dir, keystorePath, journalPath, lockPath, ledgerPath, beforeJournal: readFileSync(journalPath, 'utf8'), beforeLedger: readFileSync(ledgerPath, 'utf8')};
  }

  /**
   * Sends `sig` when the child waits at `moment` and lets it go on once it has answered the signal or ended. With `hangs` the child never goes
   * on and gets the signals of `again` too. At a moment that ends in `-end` the child sends `sig` itself. No child outlives 20 seconds.
   */
  async function runSignalChild(fix, {moment, sig, again = [], lines = [NAME, id], ...more}) {
    const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', self, 'signal-run', JSON.stringify({dir: fix.dir, keystorePath: fix.keystorePath, id, moment, sig, at: AT, lines, ...more})], {
      env: {PATH: process.env.PATH}, stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL'); });
    let stdout = '', stderr = '';
    proc.stderr.on('data', chunk => { stderr += chunk; });
    proc.stdin.on('error', () => {});
    const limit = setTimeout(() => proc.kill('SIGKILL'), 20_000), closed = once(proc, 'close').finally(() => clearTimeout(limit));
    proc.stdout.on('data', chunk => { stdout += chunk; });
    const printed = async text => { while (!stdout.includes(text)) await once(proc.stdout, 'data'); };
    let lockedWhenSent = null;
    if (!moment.endsWith('-end')) {
      await Promise.race([printed('READY\n'), closed.then(([code, signal]) => assert.fail(`child ended before READY (${code}/${signal}): ${stderr}`))]);
      lockedWhenSent = existsSync(fix.lockPath);
      proc.kill(sig);
      await Promise.race([printed(`SAYS:${JSON.stringify(STOPPING + '\n')}\n`), closed]);
      for (const next of again) proc.kill(next);
      if (!more.hangs && proc.exitCode === null && proc.signalCode === null) proc.stdin.end('go\n');
    }
    const [code, signal] = await closed, found = name => [...stdout.matchAll(new RegExp(`^${name}:(.*)$`, 'gm'))].map(([, value]) => JSON.parse(value));
    return {code, signal, stderr, pid: proc.pid, lockedWhenSent, lockedAfter: existsSync(fix.lockPath), said: found('SAYS').map(line => line.trimEnd()), exit: found('EXIT')[0] ?? null, result: found('RESULT')[0] ?? null};
  }
  /** The wallet lock can be taken again by a new process. */
  async function canLock(fix) {
    const next = createPurchaseJournal({keystorePath: fix.keystorePath});
    await next.open();
    await next.withLock(() => {});
  }
  /** Both files read as after one whole repair. */
  function assertWholeRepair(fix, name) {
    const journal = JSON.parse(readFileSync(fix.journalPath, 'utf8')), ledger = JSON.parse(readFileSync(fix.ledgerPath, 'utf8'));
    assert.deepEqual([journal.resolutionAudit.map(a => a.state), journal.settlementIntents.map(s => s.state), ledger.keyedReservations[0].settlements.length], [['done'], ['done'], 1], name);
  }
  return {id, seedWallet, runSignalChild, canLock, assertWholeRepair};
}

test('real signals are caught while opening and during locked passes, leave no lock and no partial repair, and are not caught at the questions', async t => {
  const {id, seedWallet, runSignalChild, canLock, assertWholeRepair} = await signalWorld(t);
  const launcher = fileURLToPath(new URL('../helpers/pty-launcher.py', import.meta.url));

  // 1. Signals during opening, first locked pass, and second locked pass before resolveMismatch: no lock stays, no later pass starts, nothing more written, journal unchanged, exit != 0.
  for (const [moment, sig, passes] of [['open', 'SIGINT', 0], ['first-lock', 'SIGHUP', 1], ['second-lock-reread', 'SIGTERM', 2]]) {
    const fix = await seedWallet(moment);
    const res = await runSignalChild(fix, {moment, sig});
    assert.deepEqual([res.lockedWhenSent, res.lockedAfter, res.signal], [true, false, null], `${moment} (${sig}): ${res.stderr}`);
    assert.notEqual(res.code, 0, `${moment} (${sig}) must exit non-zero`);
    assert.equal(readFileSync(fix.journalPath, 'utf8'), fix.beforeJournal, `${moment}: journal unchanged`);
    assert.equal(readFileSync(fix.ledgerPath, 'utf8'), fix.beforeLedger, `${moment}: ledger unchanged`);
    assert.ok(!res.result?.shown.includes('Repaired'), `${moment}: must not report repaired`);
    if (moment !== 'second-lock-reread') assert.ok(!res.result?.shown.includes(ASKS_NAME), `${moment}: must not prompt after signal`);
    assert.deepEqual([res.result?.answer, res.result?.passes, res.said.at(-1)], ['stopped', passes, STOPPING], moment);
    // Without a set time the end is forced after 30 seconds, and that timer keeps no process alive.
    assert.deepEqual(res.exit.timers.filter(([ms]) => ms >= 1000), [[30_000, false]], moment);
    // A subsequent open + lock succeeds without journal_locked.
    await canLock(fix);
  }

  // 2. Signal during the second locked pass after resolveMismatch started: lock is released, journal finishes the whole repair (never left pending), nothing more written, exit != 0.
  {
    const fix = await seedWallet('second-lock-repair');
    const res = await runSignalChild(fix, {moment: 'second-lock-repair', sig: 'SIGINT'});
    assert.deepEqual([res.lockedWhenSent, res.lockedAfter, res.signal], [true, false, null], res.stderr);
    assert.notEqual(res.code, 0, 'interrupted repair must exit non-zero');
    assert.ok(!res.result?.shown.includes('Repaired'), 'interrupted repair must write nothing more');
    assertWholeRepair(fix, 'journal reads as after one whole repair, never pending');
    await canLock(fix);
  }

  // 3. Signal at the questions on a real terminal: nothing is caught, process stops immediately by the signal, no lock file exists.
  {
    const fix = await seedWallet('at-question');
    const {stdout} = await promisify(execFile)('python3', [launcher, process.execPath, '--disable-warning=ExperimentalWarning', self, 'pty-signal', JSON.stringify({
      dir: fix.dir, keystorePath: fix.keystorePath, id, at: AT, sig: 'SIGINT',
    })], {env: {PATH: process.env.PATH}, timeout: 60_000});
    const res = JSON.parse(stdout);
    assert.deepEqual([res.lockedAtQuestion, res.lockedAfter, res.code, res.signal], [false, false, null, 'SIGINT'], JSON.stringify(res));
    assert.equal(readFileSync(fix.journalPath, 'utf8'), fix.beforeJournal);
    assert.equal(readFileSync(fix.ledgerPath, 'utf8'), fix.beforeLedger);
  }
});

test('a step that hangs after a signal is ended in time with code 1, and the guide\'s way out for a left lock fits', async t => {
  const {seedWallet, runSignalChild, canLock} = await signalWorld(t), stopMs = 500;
  for (const [moment, sig, again] of [['open', 'SIGINT', ['SIGINT']], ['first-lock', 'SIGHUP', ['SIGTERM', 'SIGHUP']], ['second-lock-reread', 'SIGTERM', ['SIGINT']], ['second-lock-repair', 'SIGINT', ['SIGINT', 'SIGTERM']]]) {
    const fix = await seedWallet(moment), res = await runSignalChild(fix, {moment, sig, again, stopMs, hangs: true});
    assert.deepEqual([res.code, res.signal, res.result], [1, null, null], `${moment}: ${res.stderr}`);
    // The later signals neither ended it at once nor started a second timer.
    assert.ok(res.exit.waited >= stopMs - 5, `${moment}: ended after ${res.exit.waited} ms`);
    assert.deepEqual(res.exit.timers.filter(([ms]) => ms === stopMs), [[stopMs, false]], moment);
    assert.deepEqual([res.said.filter(line => line === STOPPING).length, res.said.at(-1)], [1, CUT], moment);
    // As after a kill: the lock names the process that is gone, refuses until the person removes it, and is the only thing in the way.
    assert.deepEqual([res.lockedWhenSent, res.lockedAfter, JSON.parse(readFileSync(fix.lockPath, 'utf8')).pid], [true, true, res.pid], moment);
    await assert.rejects(canLock(fix), {code: 'journal_locked'}, moment);
    unlinkSync(fix.lockPath);
    await canLock(fix);
    assert.equal(readFileSync(fix.ledgerPath, 'utf8'), fix.beforeLedger, `${moment}: ledger unchanged`);
  }
});

test('a signal in the last moment of the opening or of a pass still stops the command', async t => {
  const {seedWallet, runSignalChild, canLock, assertWholeRepair} = await signalWorld(t);
  for (const [moment, sig, passes] of [['open-end', 'SIGINT', 0], ['first-lock-end', 'SIGTERM', 1], ['second-lock-end', 'SIGHUP', 2]]) {
    const fix = await seedWallet(moment), res = await runSignalChild(fix, {moment, sig}), isRepaired = moment === 'second-lock-end';
    assert.deepEqual([res.code, res.signal, res.lockedAfter, res.result?.answer, res.result?.passes], [1, null, false, isRepaired ? 'check-again' : 'stopped', passes], `${moment}: ${res.stderr}`);
    assert.equal(res.result?.shown.includes(ASKS_NAME), isRepaired, moment);
    assert.deepEqual(res.said.slice(isRepaired ? -2 : -1), isRepaired ? [STOPPING, INTERRUPTED] : [STOPPING], moment);
    if (isRepaired) assertWholeRepair(fix, moment);
    else assert.deepEqual([readFileSync(fix.journalPath, 'utf8'), readFileSync(fix.ledgerPath, 'utf8')], [fix.beforeJournal, fix.beforeLedger], moment);
    await canLock(fix);
  }
});

test('after a signal during the repair the person is told that the result is not confirmed, and a closed window stops nothing', async t => {
  const {seedWallet, runSignalChild, canLock, assertWholeRepair} = await signalWorld(t), moment = 'second-lock-repair', code = 'purchase_journal_commit_uncertain';
  const whole = await seedWallet('told'), told = await runSignalChild(whole, {moment, sig: 'SIGINT'});
  assert.deepEqual([told.code, told.signal, told.lockedAfter, told.result?.answer, told.said.slice(-2)], [1, null, false, 'check-again', [STOPPING, INTERRUPTED]], told.stderr);
  assertWholeRepair(whole, 'told');

  const failed = await seedWallet('code'), withCode = await runSignalChild(failed, {moment, sig: 'SIGTERM', failsWith: code});
  assert.deepEqual([withCode.code, withCode.signal, withCode.lockedAfter, withCode.result?.answer, withCode.said.slice(-2)], [1, null, false, 'check-again', [STOPPING, `${INTERRUPTED} (${code})`]], withCode.stderr);
  await canLock(failed);

  // The terminal fails from the signal on. The step is still finished, the lock is given back and nothing is thrown.
  const closed = await seedWallet('window'), unseen = await runSignalChild(closed, {moment, sig: 'SIGHUP', closedWindow: true});
  assert.deepEqual([unseen.code, unseen.signal, unseen.lockedAfter, unseen.result?.answer], [1, null, false, 'check-again'], unseen.stderr);
  assert.equal(unseen.stderr, `${UNAVAILABLE}: ${UNCONFIRMED}\n`);
  assertWholeRepair(closed, 'window');
  await canLock(closed);
});
