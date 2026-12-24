// Child-process worker for restart-killed-delivery.test.mjs: boots the real app on an existing data folder so the
// startup readback verifies the paid purchase, saves `restart_delivery_started`, and starts the delivery request against
// the parent's scripted seller, which holds the reply open until the parent kills this process with SIGKILL.
import '../helpers/lift-purchase-hold.mjs';
import * as installedClient from '@kynesyslabs/dacs-client';

const { createApp } = await import('../../src/app.mjs');
const { createLogger } = await import('../../src/util/log.mjs');
const { fixtureVerifier, sessionProtocolClient } = await import('../helpers/admitted-session.mjs');

const { config, bridgeUrl } = JSON.parse(process.argv[2]);
const nodeOrigin = new URL(config.chain.rpcUrl).origin;

const fetchImpl = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (new URL(url).origin !== nodeOrigin) return fetch(input, init);
  const res = await fetch(`${bridgeUrl}/node`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, method: init.method ?? 'GET', body: init.body }) });
  const payload = await res.json();
  return new Response(payload.body, { status: payload.status, headers: payload.headers });
};

let app;
const recheck = async (operation) => {
  const txHash = app.services.coordinates.get(operation.id)?.reportedTxHash ?? null;
  const res = await fetch(`${bridgeUrl}/seller/deliver`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operationId: operation.id, jobId: operation.terms.protocol?.jobId ?? null, txHash, stage: operation.state?.protocol?.stage ?? null }) });
  if (!res.ok) throw Object.assign(new Error('TEST seller error'), { code: 'upstream_unavailable' });
  return operation;
};

const purchaseClientNamespace = sessionProtocolClient(installedClient, { recheck });
app = await createApp({ config, logger: createLogger({ level: 'error', sink: (line) => process.stderr.write(`${line}\n`) }), fetchImpl, purchaseClientNamespace, listingVerifierFactory: () => fixtureVerifier() });
setInterval(() => {}, 60_000);
