// Shared world helpers for barrier-order tests over the real server, page, keystore signer and client.
import assert from 'node:assert/strict';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createFactoryWorld, observed, settle } from './factory-world.mjs';
import { atOrderRecord } from './journal-cuts.mjs';

const nodeWalletUrl = import.meta.resolve('@kynesyslabs/dacs-client/node-wallet');
const { createEffectBoundary } = await import(new URL('./effect-boundary.mjs', nodeWalletUrl));
const { createEffectFence } = await import(new URL('./effect-fence.mjs', nodeWalletUrl));

export const STOP = 'STOP in the state folder';
export const NOT_READY = 'buyer_operation_refused';
export const REFUSED = 'agreement_rejected';
export const UNKNOWN = 'purchase_in_progress';
export const CONFIRMED = ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started'];

export const read = result => JSON.parse(result.content[0].text);
export const codeOf = ({ code, outcome = { code } }) => (outcome.code?.text ? JSON.parse(outcome.code.text.split('\n')[1]) : outcome.code);
export const later = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms));
export const connection = () => observed.calls.createStepSessionOpener.at(-1).args[0].owner;
export const stop = world => { world.raise(STOP); };
export const disconnect = () => { void connection().close(); };
export const leave = world => { world.left = world.closeServer(); };

export const effectsOf = world => {
  const { messages, transactions, confirms, broadcasts } = world.effects();
  return [messages, transactions, confirms, broadcasts];
};

export const statesOf = (records, wanted) => records
  .filter(({ kind }) => kind === wanted)
  .map(({ state, cause }) => [state, cause?.code].filter(Boolean).join(' '));

/** Deferred promise handle for deterministic barriers. */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/** Whether the next pass can acquire the connection fence: true, or the code of its refusal. */
export async function nextPass() {
  const { code, value } = await settle(Promise.race([connection().acquireConnectionFence(), later().then(() => null)]));
  value?.release();
  return code ?? value !== null;
}

/** Buy once through the real stdio server and return purchaseId, refusal/outcome code, effects and open reservations. */
export async function buy(world) {
  const call = await world.serverTools();
  const { value } = await settle(call('dacs_buy', world.request));
  const answer = value ? read(value) : null;
  await Promise.allSettled([...world.visits, world.left]);
  return {
    purchaseId: answer?.purchaseId ?? null,
    answer,
    call,
    left: [answer && codeOf(answer), effectsOf(world), world.reserved().filter(({ released }) => !released).length],
  };
}

/**
 * Build a world where `act(world, ctx)` runs once around stop question `question` after landmark `from`:
 * - `at: 'question'`: before the stop question is answered
 * - `at: 'answer'`: right after the stop question returns
 * - `at: 'read'`: at the chain read following that stop question
 * - `at: 'local'`: at the `owner.currentLocal()` read following that stop question
 * Also supports `whileOpen(world, ctx)`, `onAcquire(owner, world, ctx)`, `onFenceAcquired`, `answer`, and `fails`.
 * Exposes `advanceClock(ms)` which shifts `performance.now()` so both `clock.now()` and the approval guard stay aligned.
 */
export async function barrierWorld(t, { from, question, at = 'question', act, answer, fails, whileOpen, onAcquire, onLocal, onOpen, passAnswer } = {}) {
  let clockShift = 0;
  const realPerfNow = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => realPerfNow() + clockShift);
  const advanceClock = ms => { clockShift += ms; };

  let asked = null;
  let isDone = false;
  let world = null;
  const events = [];
  const ctx = { events, advanceClock, markDone: () => { isDone = true; } };
  const start = () => { asked = 0; };
  const run = async () => { isDone = true; await act?.(world, ctx); };

  world = await createFactoryWorld(t, {
    async answer({ number, world: current }) {
      if (number === 1) {
        if (whileOpen) { isDone = true; await whileOpen(current, ctx); }
        if (from === 'yes') start();
      }
      return passAnswer ? passAnswer(number, current, ctx) : 'approve';
    },
    async onRead(name) {
      if (asked !== null) events.push(name === 'getBlockByNumber' ? 'chain' : name);
      if (!isDone && at === 'read' && asked === question) await run();
    },
    onSigned(kind) { if (asked !== null) events.push(`${kind} signed`); },
  });

  observed.change.createStepSessionOpener = (real, inputs) => {
    const owner = (onAcquire || onLocal || at === 'local')
      ? Object.freeze({
        ...inputs.owner,
        async acquireConnectionFence() {
          if (onAcquire) await onAcquire(inputs.owner, world, ctx);
          return inputs.owner.acquireConnectionFence();
        },
        currentLocal() {
          if (!isDone && at === 'local' && asked === question) {
            isDone = true;
            act?.(world, ctx);
          }
          if (onLocal) onLocal(inputs.owner, world, ctx);
          return inputs.owner.currentLocal();
        },
      })
      : inputs.owner;
    if (onOpen) onOpen(inputs, world, ctx);
    return real({
      ...inputs,
      owner,
      stopped() {
        if (asked !== null) { asked++; events.push('stop?'); }
        if (isDone || at === 'read' || at === 'local' || asked !== question) return inputs.stopped();
        if (at === 'question') { isDone = true; act?.(world, ctx); }
        if (answer) return answer(world, ctx);
        const given = inputs.stopped();
        if (at === 'answer') { isDone = true; act?.(world, ctx); }
        return given;
      },
    });
  };

  if (from && from !== 'yes') atOrderRecord(t.mock, from, start);
  if (fails) atOrderRecord(t.mock, fails, () => {}, { fails: true });
  return { world, events, advanceClock, isReached: () => isDone };
}

/** Direct SDK effect-boundary harness for cases that cannot be synthesized through the composed buyer alone. */
export async function directBoundary({ stopped = () => false, currentRevision, replayPolicy, initialRecords = [] } = {}) {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimer(fn, delay) { const id = nextId++; timers.set(id, { fn, at: now + Math.max(0, delay) }); return id; },
    clearTimer(id) { timers.delete(id); },
    async advance(ms) {
      now += ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= now).sort((a, b) => a[1].at - b[1].at);
        if (due.length === 0) break;
        const [id, timer] = due[0];
        timers.delete(id);
        timer.fn();
      }
      for (let turn = 0; turn < 2; turn++) await new Promise(resolve => setImmediate(resolve));
    },
  };
  let local = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'test-barrier', connectionId: 'conn-1' };
  const binding = await bindTp1Profile({
    record: TP1_APPROVED_IDENTITY_RECORD,
    local,
    readAuthority: async ({ sessionId }) => ({ local, chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, sessionId, participants: [], provenance: 'test' }),
  });
  const records = structuredClone(initialRecords);
  const events = [];
  let tail = Promise.resolve();
  const fence = createEffectFence({
    acquire: async () => {
      const prior = tail;
      let unlock;
      tail = new Promise(resolve => { unlock = resolve; });
      await prior;
      events.push('fence:acquire');
      return { release: async () => { events.push('fence:release'); unlock(); } };
    },
    currentLocal: () => binding.localDigest,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const history = {
    async append(record) { records.push(structuredClone(record)); events.push(`append:${record.state}`); return { status: 'appended' }; },
    async readOperation() { return structuredClone(records); },
  };
  const boundary = createEffectBoundary({
    binding,
    currentLocal: () => local,
    stopped,
    history,
    fence,
    clock,
    currentRevision,
    replayPolicy,
  });
  const setLocal = next => { local = next; };
  const operation = {
    operationId: 'op-barrier-order',
    lane: 'create',
    kind: 'create',
    paidWrite: false,
    pinVersion: TP1_APPROVED_IDENTITY_RECORD.pinVersion,
  };
  return { boundary, fence, binding, clock, records, events, operation, setLocal };
}

export { assert };
