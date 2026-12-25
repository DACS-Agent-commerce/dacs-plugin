// The app itself with SDK purchases on over a node double, and the signed relay's world over it: the composition's own admission,
// transport, stores and passive resolver, with the buyer's purchase in its database. Only the node and the buyer are the test's.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as client from '@kynesyslabs/dacs-client';
import * as recorderNamespace from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { createApp } from '../../src/app.mjs';
import { loadConfig } from '../../src/config.mjs';
import { createAgreementCreateEvidenceRouter } from '../../src/portal/agreement-create-evidence.mjs';
import { createAgreementCreateRouter } from '../../src/portal/agreement-create-routes.mjs';
import { createPortalRouter } from '../../src/portal/routes.mjs';
import { createEnabledApp } from '../../src/sdk/enabled-bin-startup.mjs';
import { prepareSwitchOnOwner } from '../../src/sdk/switch-on.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { loadPurchase, seedAgreement } from './create-delivery-world.mjs';
import { HOUR, recordingLogger } from './relay-world.mjs';
import { buyerRequests, signedNode } from './signed-relay-world.mjs';
import { NODE_ORIGIN, TRANSPORT_AUTHORITY, routedFetch, saveRow, tp1Node } from './switch-on-world.mjs';
import { TEST_FEE_LIMIT } from './fee-limits.mjs';

/**
 * Starts the enabled app over `node`; `relay: 'reject'` makes the keyless relay factory fail. `portal` and `agreementCreate` are the
 * options the composition gave its routers, and `passive` lists the phase of each request the passive resolver served. Each relay
 * request is signed in as the seeded buyer, 'acct-relay'.
 */
export async function enabledApp(t, { relay, node = tp1Node(), dataDir } = {}) {
  const dir = dataDir ?? mkdtempSync(join(tmpdir(), 'signed-app-')), logger = recordingLogger(), captured = {}, passive = [];
  if (!dataDir) t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({ DACS_PUBLIC_ORIGIN: 'https://127.0.0.1:9443', DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_DATA_DIR: dir, DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64),
    DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on', DACS_CHAIN_RPC_URL: NODE_ORIGIN, DACS_CHAIN_NETWORK: 'demos-testnet', DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY }, { recorderNamespace });
  const purchaseClientNamespace = { ...client, async createKeylessSignedRelayTransport(options) {
    if (relay === 'reject') throw new client.OperationError('keyless_relay_options_invalid', 'invalid options');
    return client.createKeylessSignedRelayTransport(options);
  } };
  function portal(options) {
    captured.portal = options;
    return createPortalRouter({ ...options, requestAccount: async () => 'acct-relay', nativeTransportFor: (lane, request) => { passive.push(request.phase); return options.nativeTransportFor(lane, request); } });
  }
  const routerFactories = { portal, agreementCreate: options => createAgreementCreateRouter(captured.agreementCreate = options), evidence: createAgreementCreateEvidenceRouter };
  const app = await createEnabledApp({ config, recorderNamespace, prepareSwitchOnOwner, logger, fetchImpl: routedFetch(node),
    createApp: options => createApp({ ...options, purchaseClientNamespace, routerFactories }) });
  let closed;
  const close = () => closed ??= app.close(), server = app.app.listen(0, '127.0.0.1');
  t.after(close); t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  await new Promise(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const post = (path, body) => fetch(origin + path, { method: 'POST', body: JSON.stringify(body),
    headers: { origin: config.publicOrigin, 'content-type': 'application/json', 'x-dacs-relay-access': 'A'.repeat(43) } }).then(async response => ({ status: response.status, body: await response.json() }));
  return { app, sdk: app.services.switchOn, node, logger, config, origin, passive, post, close, ...captured };
}

/** The signed world over an enabled app: it takes the flows of signed-relay-world.mjs. `close()` closes the app itself. */
export async function appWorld(t, previous) {
  const node = signedNode(), wallet = previous?.wallet ?? createEphemeralWallet(), clock = { now: () => Date.now() };
  const { app, sdk, portal, logger, config, origin, passive, close } = await enabledApp(t, { node, dataDir: previous?.dataDir }), { db } = app;
  if (!previous) {
    seedAgreement(db, wallet, { at: clock.now(), handoffExpiresAt: clock.now() + HOUR });
    saveRow({ app }, { operationId: 'purchase', accountId: 'acct-relay', wallet: wallet.address });
  }
  const load = () => loadPurchase(db, 'purchase');
  const w = { db, wallet, load, delivery: sdk.delivery, relayAccess: sdk.relayAccess, admission: portal.signedAdmission, nativeTransport: portal.signedTransport,
    owner: sdk.owner, transportBinding: portal.nativeProfile.transportBinding, start: () => sdk.starts.issue(load(), wallet.address),
    send: request => sdk.delivery.walletFactoryFor('purchase')({ anchorJournal: null }).request({ method: 'sendTransaction', params: [request] }, TEST_FEE_LIMIT) };
  return { w, wallet, clock, node, logger, passive, close, dataDir: config.dataDir, ...buyerRequests({ wallet: () => wallet, clock, origin: () => origin, publicOrigin: config.publicOrigin }) };
}
