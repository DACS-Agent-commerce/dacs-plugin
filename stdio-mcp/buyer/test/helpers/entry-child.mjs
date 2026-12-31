// The real buyer server with the test activation, in a process of its own. It runs each job and prints what was answered and which files,
// databases and requests that took. The counters pass every call on unchanged. This file is both the parent's `runEntry` and the child's program.
import { linkFromWrite } from './approval-link.mjs';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const SELF = fileURLToPath(import.meta.url);

/**
 * Run the jobs one after the other in one child and resolve one list of rows for each job. `input` is plain data:
 * - jobs: `{env, calls: [[tool, args], ...]}` calls the tools of one server, and `{env, direct: true}` calls `get()` of a purchase factory.
 * - reported is the Node version that the child reports before it loads anything of the buyer.
 * - watched lists the folders whose opened files are noted. trustedNode and approvalOrigin go to the purchase config.
 * - relay is the address that answers for the node and the Directory. Without it every request fails.
 * - startAt is the child's time at its start.
 * A page is answered with no.
 */
export async function runEntry(input) {
  const env = { ...process.env, NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1' };
  delete env.NODE_TEST_CONTEXT;
  const { stdout } = await promisify(execFile)(process.execPath, [SELF, JSON.stringify(input)], { env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  return JSON.parse(stdout);
}

async function main({ jobs, reported, watched, relay, startAt, trustedNode, approvalOrigin }) {
  if (reported) {
    Object.defineProperty(process, 'version', { value: 'v' + reported, configurable: true });
    Object.defineProperty(process.versions, 'node', { value: reported, configurable: true });
  }
  const { default: fs } = await import('node:fs'), { default: sqlite } = await import('node:sqlite'), { syncBuiltinESMExports } = await import('node:module');
  let used;
  const begin = () => { used = { opened: new Set(), databases: new Set(), requests: 0, links: 0 }; };
  begin();
  for (const [owner, names] of [[fs, ['openSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'open', 'readFile', 'createReadStream']], [fs.promises, ['open', 'readFile', 'writeFile', 'mkdir']]]) {
    for (const name of names) {
      const real = owner[name];
      owner[name] = function (path, ...rest) { if (watched.some(dir => String(path).startsWith(dir))) used.opened.add(String(path)); return Reflect.apply(real, this, [path, ...rest]); };
    }
  }
  // Every use of a database starts with one of these two.
  for (const name of ['exec', 'prepare']) {
    const real = sqlite.DatabaseSync.prototype[name];
    sqlite.DatabaseSync.prototype[name] = function (sql) { used.databases.add(this.location() ?? 'memory'); return Reflect.apply(real, this, [sql]); };
  }
  syncBuiltinESMExports();

  await import('./activation-hook.mjs');
  const began = performance.now(), now = () => Math.floor(startAt + performance.now() - began), nativeFetch = globalThis.fetch;
  Date.now = now;
  const fetchImpl = async (request, init = {}) => {
    used.requests++;
    const url = String(request?.url ?? request), { method, headers, body } = init;
    if (!relay) throw new TypeError('fetch failed');
    const answer = await nativeFetch(relay, { method: 'POST', body: JSON.stringify({ url, init: { method, headers, body } }) });
    if (answer.status === 599) throw new TypeError('fetch failed');
    return Object.defineProperty(new Response(await answer.text(), { status: answer.status, headers: { 'content-type': 'application/json' } }), 'url', { value: url });
  };
  globalThis.fetch = (request, init) => new URL(request?.url ?? request).hostname === '127.0.0.1' ? nativeFetch(request, init) : fetchImpl(request, init);

  const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs'), { createBuyerServerFromEnv, stopWithClient } = await import('../../src/server.mjs');
  const { connectTools } = await import('./tool-client.mjs');
  const refuse = async link => { await nativeFetch(link); await nativeFetch(`${link}/deny`, { method: 'POST', headers: { origin: new URL(link).origin } }); };
  const terminal = createApprovalTerminal({ openSync: () => 9, closeSync() {}, writeSync(_fd, text) {
    const link = linkFromWrite(text);
    used.links++;
    setImmediate(() => refuse(link).catch(() => {}));
    return Buffer.byteLength(text);
  } });
  const runtimeDeps = { fetchImpl, now, purchaseConfig: { trustedNode, approvalOrigin } }, taken = answer => ({ answer, ...used, opened: [...used.opened].sort(), databases: [...used.databases].sort() });

  async function direct({ env }) {
    const { createPurchaseFactory, createPurchaseRuntime } = await import('../../src/runtime.mjs'), { stepFeeCeilings } = await import('../../src/fee-ceilings.mjs');
    const { purchaseConfig } = await createPurchaseRuntime(env, runtimeDeps);
    const factory = createPurchaseFactory(purchaseConfig, { fetchImpl, directoryFetchImpl: fetchImpl, chainFetchImpl: fetchImpl, clock: { now }, terminal, stepFeeCeilings,
      disconnect: new AbortController(), stopWithClient, exit: () => { throw Error('unexpected exit'); } });
    begin();
    const answer = await factory.get().then(() => ({ code: null }), ({ code }) => ({ code })), row = taken({ ...answer, built: factory.built() });
    await factory.close();
    return [row];
  }
  async function through({ env, calls }) {
    const endings = [], call = await connectTools({ after: end => endings.push(end) }, await createBuyerServerFromEnv(env, { terminal, clock: now, runtimeDeps })), rows = [];
    for (const [name, args] of calls) { begin(); rows.push(taken(await call(name, args))); }
    for (const end of endings) await end();
    return rows;
  }
  const results = [];
  for (const job of jobs) results.push(await (job.direct ? direct : through)(job));
  process.stdout.write(JSON.stringify(results));
}
if (process.argv[1] === SELF) await main(JSON.parse(process.argv[2]));
