// A purchase with a claim mark in a process of its own, killed at a named call. This file is both the parent's `stopAt` and the child's program.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
export const withState = home => ({ home, ports: () => ({ stateDir: join(home, 'state') }) });

/**
 * Run `job` over `job.home` until SIGKILL. `side` is 'order' for a first purchase, or 'payment' for the newest one, whose wallet refuses the
 * payment before signing. The process ends at the first call of `name`, before or after it, or, with `marked`, at the first journal read
 * after the mark names that stage. Resolves the signal and what the child wrote.
 */
export function stopAt(job) {
  const env = { ...process.env, NODE_ENV: 'test' };
  delete env.NODE_TEST_CONTEXT;
  return new Promise(resolve => {
    execFile(process.execPath, [SELF, JSON.stringify(job)], { env, timeout: 300_000 }, (error, stdout, stderr) => resolve({ signal: error?.signal ?? null, log: stdout + stderr }));
  });
}

async function main({ home, side, name, when, marked, startAt, refuseInWallet }) {
  const { mock } = await import('node:test'), { readdirSync, readFileSync } = await import('node:fs'), t = { mock, after() {} };
  // The SDK dates a lock with new Date(), while the purchase fixture supplies Date.now().
  if (startAt !== undefined) mock.timers.enable({ apis: ['Date'], now: startAt });
  const isOrder = side === 'order', leave = () => process.kill(process.pid, 'SIGKILL');
  const open = isOrder ? (await import('./start-world.mjs')).createStartWorld : (await import('./pay-world.mjs')).createPayWorld;
  const world = await open(t, { ...withState(home), startAt, ...isOrder && { realReconciliation: true, realHistoryPort: true }, ...!isOrder && { allowAnchorHold: true } });
  const { OperationError } = await import('@kynesyslabs/dacs-client');
  let isReached = false;
  const isMarked = () => readdirSync(join(home, 'state')).some(file => /^purchase-claim-.*\.json$/.test(file) && JSON.parse(readFileSync(join(home, 'state', file))).stage === marked);
  world.on(name, async run => {
    isReached = true;
    if (!marked && when === 'before') leave();
    const answer = await run();
    if (!marked) leave();
    return answer;
  });
  if (marked) world.on('journal.read', run => { if (isReached && isMarked()) leave(); return run(); });
  if (isOrder) return world.buy();
  world.on('wallet.request', async (run, request) => {
    if (request.method !== 'sendTransaction') return run();
    if (!refuseInWallet) throw new OperationError('paid_approval_height', 'paid_approval_height');
    // Let the domain check pass. A failed signing read after the wallet takes
    // the request lets the client save its refusal before the withdrawal.
    world.node.onCall = ({ message }) => {
      if (message === 'getLastBlockNumber' || message === 'getAddressNonce') throw new TypeError('fetch failed');
    };
    try { return await run(); } finally { world.node.onCall = null; }
  });
  const { id, terms, expiresAt } = world.newest();
  return world.pay({ id, priceOs: BigInt(terms.price.amountOs), deadlineAt: Date.parse(expiresAt) });
}
if (process.argv[1] === SELF) {
  const { code, message, value } = await main(JSON.parse(process.argv[2]));
  process.stdout.write(JSON.stringify({ code, message, status: value?.status }));
  process.exit(0);
}
