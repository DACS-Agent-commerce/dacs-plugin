// One purchase start in a process of its own, for tests that stop a process, that start another one on the same wallet, or that change what
// the adapter takes from the client. This file is both the parent's `startChild` and the child's program.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url), TIMEOUT_MS = 600_000;

/**
 * Start a child that buys once over `job.home`, or in a folder of its own. `job` is plain data:
 * - killAt ends the process with SIGKILL at a named call of the world, `{name, when: 'before' | 'after', phase?}`, or `{name: 'sent'}`, where
 *   the node took the CREATE and its answer is not read yet. `call` picks one of several calls, counted from the
 *   opening of the world, and `stage` the save of a plan of the client by its stage.
 * - fault is what the step meets after the claim of its CREATE, by its name in unsent-anchor.mjs. With `openOnly` the child buys nothing.
 * - holdAt keeps the process at a named call, or at `{name: 'open'}` before it buys, until `go()`. `held` resolves when it is there.
 * - walletCode is the code with which the wallet of the step refuses to open.
 * - refuseBegin lets the seller refuse the first request, reserveOs replaces the client's storage reserve, startAt and buy are passed on.
 * - answer names what the person does on a page, by its kind. Without it every page is approved.
 * `ended` resolves `{code, signal, result}`. `result` is what the child answered, and undefined when it was stopped.
 */
export function startChild(t, job) {
  const env = { ...process.env, NODE_ENV: 'test' };
  delete env.NODE_TEST_CONTEXT;
  const child = fork(SELF, [JSON.stringify(job)], { env, serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }), held = Promise.withResolvers();
  let result, log = '';
  child.stderr.setEncoding('utf8').on('data', text => { log += text; });
  child.on('message', message => { if (message.held) held.resolve(); else ({ result } = message); });
  const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
  const ended = once(child, 'exit').then(([code, signal]) => {
    clearTimeout(timer);
    held.reject(new Error(`the child left before it was held\n${log}`));
    // Report a successful child's diagnostics separately from its result.
    if (code === 0 && log) t.diagnostic(log);
    return { code, signal, result, log: code === 0 ? undefined : log };
  });
  held.promise.catch(() => {});
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await ended; });
  return { held: held.promise, go: () => child.send('go'), ended };
}

async function main(job) {
  await import('./start-resume-parts.mjs');
  const { adapterClient } = await import('./start-client.mjs');
  if (job.reserveOs) adapterClient.reserveOs = job.reserveOs;
  const { mock } = await import('node:test'), { createStartWorld, settle } = await import('./start-world.mjs'), { REFUSAL } = await import('./start-checks.mjs');
  const { lastStartResumeParts } = await import('./start-resume-parts.mjs'), { createStartResume } = await import('../../src/start-resume.mjs'), { FAULTS, standing } = await import('./unsent-anchor.mjs');
  const endings = [], leave = () => process.kill(process.pid, 'SIGKILL'), { killAt, holdAt } = job;
  const hold = async () => { process.send({ held: true }); await once(process, 'message'); };
  let calls = 0;
  const killHook = (run, ...args) => {
    if ((killAt.phase && args[0]?.phase !== killAt.phase) || (killAt.stage && args[1]?.stage !== killAt.stage) || (killAt.call && ++calls !== killAt.call)) return run();
    return killAt.when === 'after' ? Promise.resolve(run()).finally(leave) : leave();
  };
  const world = await createStartWorld({ mock, after: end => { endings.unshift(end); } }, {
    ...job.home && { home: job.home }, ...job.startAt && { startAt: job.startAt }, ...job.limitOs !== undefined && { limitOs: BigInt(job.limitOs) },
    realReconciliation: Boolean(job.realReconciliation), realHistoryPort: Boolean(job.realHistoryPort), skipReconcileRun: Boolean(job.skipReconcileRun),
    answer: page => job.answer?.[page.kind] ?? 'approve', hooks: { ...killAt && !['sent', 'ledger.settle'].includes(killAt.name) && { [killAt.name]: killHook },
      ...job.openOnly && holdAt && { [holdAt.name]: async run => { await hold(); return run(); } } },
  });
  if (job.refuseBegin) world.seller.refuse('begin', REFUSAL);
  if (job.walletCode) world.on('adapter.walletFor', () => { throw Object.assign(new Error(job.walletCode), { code: job.walletCode }); });
  if (job.fault) FAULTS[job.fault](world);
  if (killAt?.name === 'sent') world.node.afterApplied = leave;
  else if (killAt?.name === 'ledger.settle') {
    const origSettle = world.ledger.settle.bind(world.ledger);
    world.ledger.settle = (...args) => {
      calls++;
      if (killAt.call && calls !== killAt.call) return origSettle(...args);
      if (killAt.when === 'before') leave();
      const res = origSettle(...args);
      if (killAt.when === 'after') leave();
      return res;
    };
  }
  if (holdAt?.name === 'open') await hold();
  else if (holdAt && !job.openOnly) world.on(holdAt.name, async run => { world.on(holdAt.name, null); await hold(); return run(); });
  if (job.openOnly) {
    const { id } = world.newest(), stands = await standing(world, id), effects = world.effects();
    for (const end of endings) await end();
    process.send({ result: { id, stands, effects } });
    process.disconnect();
    return;
  }
  if (job.resume) {
    const resumeStartStage = createStartResume(lastStartResumeParts());
    const id = job.resume.purchaseId ?? world.newest()?.id;
    const operationId = job.resume.operationId ?? id;
    const { code, message, value: op, error } = await settle(resumeStartStage({ ...job.resume, purchaseId: id, operationId }));
    const effects = world.effects();
    const { value: saved } = id ? await settle(world.saved(id)) : {};
    for (const end of endings) await end();
    process.send({ result: { code, message, step: error?.step ?? null, status: op?.status ?? null, diagnostics: op?.diagnostics ?? null, id, effects, saved,
      counts: { cancel: world.count('service.cancel'), retire: world.count('service.retireUnsentAgreementPlan'), close: world.count('guard.closeBinding'), release: world.count('lane.releaseUnsentStart'), walletFor: world.count('adapter.walletFor') } } });
    process.disconnect();
    return;
  }
  const { code, message, value: view } = await world.buy(job.buy?.listingId, job.buy?.more), id = world.newest()?.id ?? null, effects = world.effects();
  // Another process may hold the wallet lock, and then nothing can be read back here.
  const { value: saved } = id ? await settle(world.saved(id)) : {};
  for (const end of endings) await end();
  process.send({ result: { code, message, view: view && { ...view }, id, effects, saved, reserved: world.argsOf('lane.reserveForPurchase').map(([, input]) => input) } });
  process.disconnect();
}
if (process.argv[1] === SELF) await main(JSON.parse(process.argv[2]));
