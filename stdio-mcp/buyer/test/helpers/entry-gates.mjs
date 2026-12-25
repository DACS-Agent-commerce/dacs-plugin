// The checks that dacs_buy makes before it opens a purchase, each with one setting that it refuses, and a note of what this process opens.
import fs, { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import sqlite from 'node:sqlite';
import { createBuyerServerFromEnv } from '../../src/server.mjs';
import { connectTools } from './tool-client.mjs';

/** The checks in their order. Each has its refusal and the setting that brings it. The activation is a constant of the process, so it has none. */
export const GATES = {
  runtime: { code: 'runtime_unsupported', version: 'v22.13.0' },
  activation: { code: 'funded_purchase_unavailable' },
  address: { code: 'purchase_https_required', purchaseConfig: { chainRpcUrl: 'http://127.0.0.1:53550/' } },
  limit: { code: 'purchase_limit_invalid', env: { DEMOS_DAILY_CAP_DEM: '' } },
  receivers: { code: 'purchase_allowlist_invalid', purchaseConfig: { recipientAllowlist: ['not-an-address'] } },
  stop: { code: 'writes_stopped', isStopped: true },
};

/** Every file below `dir` with its bytes. SQLite's shared index and an empty log of it are left out. */
export const filesOf = dir => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
  .map(({ parentPath, name }) => join(parentPath, name)).sort().map(path => [path, readFileSync(path, 'base64')])
  .filter(([path, bytes]) => !path.endsWith('-shm') && !(path.endsWith('-wal') && bytes === '')));

/**
 * Notes which purchase files of the keystore this process opens and which databases it uses, until the test ends. The spend files and the
 * limits are not among them, because the check of the daily limit reads those. Every call runs unchanged. `take()` gives the notes since the last one.
 */
export function watchPurchaseFiles(t, keystorePath) {
  const opened = new Set(), databases = new Set(), mocks = [];
  const isPurchaseFile = path => path.startsWith(keystorePath) && !path.startsWith(keystorePath + '.purchase-budget');
  for (const [owner, names] of [[fs, ['openSync', 'readFileSync', 'writeFileSync', 'open', 'readFile', 'createReadStream']], [fs.promises, ['open', 'readFile', 'writeFile']]]) {
    for (const name of names) {
      const real = owner[name];
      mocks.push(t.mock.method(owner, name, function (path, ...rest) { if (isPurchaseFile(String(path))) opened.add(String(path)); return Reflect.apply(real, this, [path, ...rest]); }));
    }
  }
  // Every use of a database starts with one of these two.
  for (const name of ['exec', 'prepare']) {
    const real = sqlite.DatabaseSync.prototype[name];
    mocks.push(t.mock.method(sqlite.DatabaseSync.prototype, name, function (sql) { databases.add(this.location() ?? 'memory'); return Reflect.apply(real, this, [sql]); }));
  }
  syncBuiltinESMExports();
  t.after(() => { for (const { mock } of mocks) mock.restore(); syncBuiltinESMExports(); });
  return { take() { const seen = { opened: [...opened].sort(), databases: [...databases].sort() }; opened.clear(); databases.clear(); return seen; } };
}

/** Runs `run(call)` with the tools of a server of its own, whose settings have the faults `names`, and closes that server. `version` replaces the reported
 * version of the runtime check. A call that the node or the Directory would answer goes to `options.fetchImpl`. */
export async function withFaults(names, { env, stateDir, options, version }, run) {
  const faults = names.map(name => GATES[name]), reported = version ?? faults.find(fault => fault.version)?.version, stop = join(stateDir, 'STOP');
  const own = Object.getOwnPropertyDescriptor(process, 'version'), ends = [];
  const { purchaseConfig, ...deps } = options.runtimeDeps;
  if (faults.some(fault => fault.isStopped)) writeFileSync(stop, '');
  if (reported) Object.defineProperty(process, 'version', { ...own, value: reported });
  try {
    const server = await createBuyerServerFromEnv(Object.assign({}, env, ...faults.map(fault => fault.env)),
      { ...options, runtimeDeps: { ...deps, purchaseConfig: Object.assign({}, purchaseConfig, ...faults.map(fault => fault.purchaseConfig)) } });
    return await run(await connectTools({ after: end => ends.push(end) }, server));
  } finally {
    Object.defineProperty(process, 'version', own);
    rmSync(stop, { force: true });
    for (const end of ends) await end();
  }
}
