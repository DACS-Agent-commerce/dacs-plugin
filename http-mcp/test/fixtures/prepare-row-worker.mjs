// Child-process worker for prepare-recovery-row.test.mjs: boots the real app on an existing data folder and prepares one purchase.
// Between the insert of the purchase and the insert of its recovery row it writes how many there are of each, and stands still
// until the parent kills this process with SIGKILL, for 120 seconds at most.
import { writeSync } from 'node:fs';

const { createApp } = await import('../../src/app.mjs');
const { createLogger } = await import('../../src/util/log.mjs');
const { fixtureVerifier } = await import('../helpers/admitted-session.mjs');

const { config, bridgeUrl, args } = JSON.parse(process.argv[2]);
const nodeOrigin = new URL(config.chain.rpcUrl).origin;
const tell = (message) => writeSync(1, `${JSON.stringify(message)}\n`);

// The scripted node stays with the parent.
const fetchImpl = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (new URL(url).origin !== nodeOrigin) return fetch(input, init);
  const res = await fetch(bridgeUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, method: init.method ?? 'GET', body: init.body }) });
  const payload = await res.json();
  return new Response(payload.body, { status: payload.status, headers: payload.headers });
};

const app = await createApp({ config, logger: createLogger({ level: 'error', sink: (line) => process.stderr.write(`${line}\n`) }), fetchImpl, listingVerifierFactory: () => fixtureVerifier() });
// The server reads the wallet's link again right after it inserted the purchase; the row, which holds that link, comes after.
const { accounts } = app.services, { walletLinkGeneration } = accounts;
const count = (table) => app.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
accounts.walletLinkGeneration = (wallet) => {
  const purchases = count('operations'), rows = count('purchase_session_recovery');
  if (purchases === 1 && rows === 0) {
    tell({ purchases, rows });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
    process.exit(1);
  }
  return walletLinkGeneration(wallet);
};
const { operation } = await app.services.purchases.prepare(args);
tell({ prepared: operation.id });
process.exit(0);
