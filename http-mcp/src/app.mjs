// Composition root: one Express app serving
//   GET  /health                                  liveness + configuration status
//   GET  /.well-known/oauth-protected-resource[/mcp]  RFC 9728 metadata
//   *    /oauth/*                                 built-in authorization server (builtin mode)
//   *    /portal/*                                trusted wallet signing portal
//   POST /mcp                                     MCP Streamable HTTP (2025 stateless + 2026 per-request)
//
// SDK purchases (DACS_SDK_PURCHASES) are off unless the operator turns them on
// (docs/SWITCHES.md). With the switch
// off the app builds no purchase service, wallet relay, seller transport or
// listing verifier. Routes and tools get a refusal object with the client
// purchase service's member names: its passive readers (views, status,
// readback) answer not_configured naming the client part they need, and every
// purchase action answers sdk_purchases_off. get_listing answers not_configured
// with reason sdk_purchases_off. Directory search, accounts, identity reads and
// identity actions work as usual. The identity reader has no purchase methods.
// With DACS_INTENT_APPROVAL on, the Agreement CREATE challenge, claim and pass
// routes are mounted too, over the evidence routes' delivery and one relay
// capability store. They answer sdk_purchases_off before any purchase read, so
// no capability is issued; no wallet relay is mounted.
//
// With the switch on, the server bin builds the app through
// src/sdk/enabled-bin-startup.mjs, and it gets the switch-on composition in
// src/sdk/switch-on.mjs. It shares a lazy passive reader under the startup
// TP-1 binding and builds a separate purchase service for each buyer session.
// With DACS_INTENT_APPROVAL on, it also builds the Agreement
// CREATE delivery and its challenge, claim and pass routes, which read KILL on
// every call and share the portal's relay capability store. A new
// purchase needs a working passive reader with all six read methods. Its chain reader adds the
// client's public testnet reads, pinned to the SDK record's chain identity. The
// native relay serves passive reads and retained readback. Signed phases use
// one admission and the registered transport. The composition's process
// descriptor is returned as `services.switchOn`. With
// DACS_EMBEDDED_WALLET_WRITES=testnet-tp1 it also serves GET
// /portal/api/tp1/authority, the embedded wallet's unsigned authority reading,
// observed afresh over the composition's one node connection.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { CLOSED_PURCHASE_STATUSES, createAgreementCreateDelivery } from './portal/agreement-create-delivery.mjs';
import { createAgreementCreateEvidenceRouter } from './portal/agreement-create-evidence.mjs';
import express from 'express';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { createMcpHandler, verifyBearerToken, bearerAuthChallengeResponse } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { hostHeaderValidation, originValidation } from '@modelcontextprotocol/express';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createCoordinateStore, createDirectoryClient, SDK_PROVENANCE } from '@kynesyslabs/dacs-client';
import { createDemosPublicChainReader } from '@kynesyslabs/dacs-client/substrate/demos';
import { createNodeObserver, keylessAgreementProfile } from '@kynesyslabs/dacs-client/node-wallet';
import { TP1_IDENTITY_RECORD_DIGEST } from '../public/portal/tp1-identity-record.mjs';
import { openDatabase } from './store/database.mjs';
import { createAccountService } from './accounts.mjs';
import { createChallengeService } from './wallet/challenges.mjs';
import { OperationError, createOperationStore } from './operations.mjs';
import { SIMULATION_HEADER, createDemosChainReader, isLoopbackRpc } from './sdk/chain-reader.mjs';
import { createPurchasesOff, LISTING_VERIFICATION_OFF } from './sdk/activation-seams.mjs';
import { createRecoveryGate, createRecoveryRows, recoverAtStartup, restartRefusal, watchClosings } from './sdk/purchase-recovery.mjs';
import { createRestartCheck, RECHECK_BOUNDS, startRestartReadback } from './sdk/restart-readback.mjs';
import { composeSdkPurchasesOn, preflightSwitchOn, releasePreparedOwner } from './sdk/switch-on.mjs';
import { createStopFileCheck, createStopFileCheckSync } from './stop-file.mjs';
import { createStopGuard } from './stop-guard.mjs';
import { createPurchaseReportRecorder } from './portal/purchase-report-evidence.mjs';
import { createAgreementCreateRouter } from './portal/agreement-create-routes.mjs';
import { createRelayAccess } from './wallet/relay-access.mjs';
import { PAYMENT_OPEN_STATUSES, paymentStatusText } from './sdk/purchase-refusals.mjs';
import { createReturnedPaymentReview, createSignedLaneReader } from './wallet/signed-relay-admission.mjs';
import { JOURNAL_LIMITS, createJournalHealth } from './wallet/relay-journal-room.mjs';
import { deliveryOpen, shownPurchase as resolveShownPurchase } from './sdk/unsent-agreement.mjs';
import { TP1_AUTHORITY_MAX_AGE_MS, createTp1AuthorityRouter, createTp1ProcessReader } from './portal/tp1-authority.mjs';
import { createStartIntents } from './portal/start-intent.mjs';
import { createLegacyPublicationService } from './legacy-publications.mjs';
import { createSellerIdentityReader } from './seller-identities.mjs';
import { createIdentityService, createIdentityActions } from './identities.mjs';
import { createAuthorizationServer } from './auth/authorization-server.mjs';
import { builtinTokenVerifier, discoverExternalIssuer } from './auth/token-verifier.mjs';
import { RESOURCE_SCOPES } from './auth/scopes.mjs';
import { createPortalRouter } from './portal/routes.mjs';
import { createMcpServerFactory, SERVER_INFO } from './mcp/server.mjs';
import { displayText } from './util/display-text.mjs';
import { createLogger } from './util/log.mjs';
import { createRateLimiter, clientAddress } from './util/rate-limit.mjs';
import { PURCHASE_POLL_DRAIN_MS } from './portal/purchase-poll.mjs';
import { createPurchaseStepLog } from './util/purchase-step-log.mjs';
import { assertTp1RecordCopy } from './tp1-record-copy.mjs';

function openClientJournal({ config, db }) {
  const path = join(config.dataDir, 'wallet-journal.sqlite');
  const retained = db.prepare(`SELECT 1 FROM agreement_create_deliveries UNION ALL
    SELECT 1 FROM signed_relay_grants WHERE lease_hash IS NOT NULL LIMIT 1`).get();
  const mode = retained || existsSync(path) ? 'open' : 'create';
  return openDurableWalletJournal({ path, mode,
    maxRecords: JOURNAL_LIMITS.maxRecords, maxValueBytes: JOURNAL_LIMITS.maxValueBytes, maxTotalBytes: JOURNAL_LIMITS.maxTotalBytes });
}

function passiveEvidencePorts({ db, starts, ops, journal, recorderNamespace, now }) {
  const gates = { purchasesOn: () => false, stopped: () => true, bindingCause: () => 'sdk_purchases_off' };
  const signedLane = createSignedLaneReader({ db, now });
  const delivery = createAgreementCreateDelivery({ db, starts, gates, signedLane, now });
  const readPurchase = (id, token) => {
    const operation = ops.getByHandoff(id, token);
    return operation?.kind === 'purchase' && operation.id === id ? operation : null;
  };
  const factory = recorderNamespace?.createPurchaseEvidenceRecorder;
  const recorder = factory && journal ? factory({ admission: { binding: {}, currentLocal: () => null }, journal }) : null;
  return { delivery, signedLane, journal, readPurchase, recorder };
}

function serverSecret(db, name) {
  const row = db.prepare('SELECT value FROM secrets WHERE name = ?').get(name);
  if (row) return row.value;
  db.prepare('INSERT OR IGNORE INTO secrets (name, value, created_at) VALUES (?, ?, ?)').run(name, randomBytes(32).toString('base64url'), new Date().toISOString());
  return db.prepare('SELECT value FROM secrets WHERE name = ?').get(name).value;
}

// Options of the in-process Agreement brokers this app no longer composes.
const REMOVED_BROKER_OPTIONS = Object.freeze(['dacsProtocol', 'nativeWalletTransport', 'devnetAgreementTransport', 'offlineAgreementBroker']);
// Testnet authority reads a client address may make per minute; the embedded wallet reads it before its signatures.
const TP1_AUTHORITY_READS_PER_MINUTE = 240;
// The most of one request error that reaches stderr.
const REQUEST_ERROR_MAX = 2000;
// What Express answers and prints for a request error: the status and headers of `error`, and its stack as one bounded line.
// Anything can be thrown, so `error` is only read, and a member that cannot be read is left out.
function printedError(error) {
  const read = (take) => { try { return take(); } catch { return undefined; } };
  return Object.assign(new Error(), {
    status: read(() => error.status), statusCode: read(() => error.statusCode),
    headers: read(() => (typeof error.headers === 'object' ? { ...error.headers } : undefined)),
    stack: read(() => displayText(error.stack ?? error, REQUEST_ERROR_MAX)) || 'Error',
  });
}

// Counts open paid-undelivered and handed-out orders (paused or not) without changing any row.
function countOffOpenOrders(db) {
  let paidUndelivered = 0, handedOut = 0, paused = 0;
  const handed = new Set(PAYMENT_OPEN_STATUSES);
  const rows = db.prepare(`SELECT o.status, o.terms, o.state, s.operation_id AS stop_paused
    FROM operations o LEFT JOIN stop_suspensions s ON s.operation_id = o.id
    WHERE o.kind = 'purchase'
      AND o.status IN ('payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified')`).all();
  for (const row of rows) {
    let state = {};
    let stateReadable = true;
    try {
      state = JSON.parse(row.state) ?? {};
    } catch {
      stateReadable = false;
    }
    const isPaused = Boolean(row.stop_paused) || (stateReadable && Boolean(state.protocol?.sellerSuspension));
    if (handed.has(row.status)) {
      handedOut++;
      if (isPaused) paused++;
      continue;
    }
    try {
      if (!stateReadable) {
        paidUndelivered++;
        if (isPaused) paused++;
        continue;
      }
      // Ignore sellerSuspension here only so deliveryOpen stays unchanged for its other callers.
      const openState = state.protocol?.sellerSuspension
        ? { ...state, protocol: { ...state.protocol, sellerSuspension: null } }
        : state;
      if (deliveryOpen({ status: row.status, terms: JSON.parse(row.terms), state: openState })) {
        paidUndelivered++;
        if (isPaused) paused++;
      }
    } catch {
      paidUndelivered++;
      if (isPaused) paused++;
    }
  }
  return paidUndelivered > 0 || handedOut > 0 ? { paidUndelivered, handedOut, paused } : null;
}

const ROUTER_FACTORIES = Object.freeze({ portal: createPortalRouter, agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter });

function assertRouterFactories(given) {
  const names = Object.keys(ROUTER_FACTORIES), isPlain = given !== null && typeof given === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(given));
  const wrong = isPlain ? names.find((name) => !Object.hasOwn(given, name) || typeof given[name] !== 'function') ?? Reflect.ownKeys(given).find((key) => !names.includes(key)) : 'routerFactories';
  if (wrong !== undefined) throw new TypeError(`createApp routerFactories needs exactly the portal, agreementCreate and evidence functions; ${String(wrong)} is missing, not a function or unknown`);
}

/**
 * Builds the app for `config`: the Express `app`, an async `close`, the
 * database and the services. With SDK purchases on it binds at startup first
 * (src/sdk/switch-on.mjs), over the node connection `preparedOwner` (a
 * prepareSwitchOnOwner handle for this `config`) or one of its own, and gives
 * the composition `recorderNamespace`, the evidence recorder's subpath
 * namespace or null, and `nodeWalletNamespace`, the node-wallet subpath
 * namespace its buyer sessions read their keyless sources from, and
 * `receiptsNamespace`, the receipt subpath namespace of their receipt reader (the
 * installed ones when absent). `listingVerifierFactory` and `routerFactories`
 * replace the client's listing verifier and the three router constructors for a
 * direct test of the switch-on wiring. A given map replaces all three: it holds
 * exactly the functions `portal`, `agreementCreate` and `evidence`, and any other
 * map is refused with a TypeError before the database is opened.
 * `purchaseClientNamespace` (the client root's purchase factories and fee
 * ceiling) and `walletBridgeNamespace` (the wallet bridge subpath) replace the
 * installed client's for it. `nodeObserverFactory` (the client's
 * createNodeObserver by default) builds the testnet authority route's node
 * observer over the composition's node connection. In either
 * composition it first rejects Tp1RecordCopyDrift when the browser's TP-1
 * record copy differs from the SDK's (src/tp1-record-copy.mjs). Rejects
 * TypeError before opening the database for a removed broker option or for
 * switch combinations that cannot run together, and with SDK purchases on
 * preflightSwitchOn's ConfigError (fee_ceiling_required, invalid_configuration,
 * wallet_bridge_unavailable). On failure it releases acquired resources and
 * any untaken prepared connection before rethrowing the startup error.
 */
export async function createApp(options) {
  const cleanup = {};
  try {
    return await assembleApp(options, cleanup);
  } catch (error) {
    cleanup.releaseOwner = () => releasePreparedOwner(options.preparedOwner);
    await closeApp(cleanup, { startupFailed: true });
    throw error;
  }
}

// Register each step at acquisition, but always drain the portal before its dependencies.
// The composition's relay views read the journal, so they close before it.
async function closeApp(cleanup, { startupFailed = false } = {}) {
  for (const release of [
    cleanup.stopRestartReadback, cleanup.stopWatching, cleanup.stopPurge, cleanup.drainPolls, cleanup.closeRestartSource, cleanup.closeSteps, cleanup.closeMcp,
    cleanup.closeSdk, cleanup.closeJournal, cleanup.closeDatabase, cleanup.releaseOwner,
  ]) {
    if (!release) continue;
    try {
      // Start draining in the same turn that stops the purge interval.
      const pending = release();
      if (pending) await pending;
    } catch (error) {
      // Only startup has an earlier error to preserve and no caller left to finish cleanup.
      if (!startupFailed) throw error;
    }
  }
}

async function assembleApp(options, cleanup) {
  const { config, fetchImpl = globalThis.fetch, now = () => Date.now(), logger = createLogger({ level: config.logLevel }), preparedOwner = null, recorderNamespace = null,
    listingVerifierFactory, routerFactories = ROUTER_FACTORIES, purchaseClientNamespace, walletBridgeNamespace,
    nodeWalletNamespace, receiptsNamespace, nodeObserverFactory = createNodeObserver } = options;
  assertTp1RecordCopy();
  if (options.tp1Relay !== undefined && options.tp1Relay !== null) throw new TypeError('createApp takes no caller-supplied relay');
  const removed = REMOVED_BROKER_OPTIONS.filter((name) => Object.hasOwn(options, name));
  if (removed.length > 0) throw new TypeError(`createApp takes no ${removed.join(', ')}: the client's Agreement CREATE goes only to the CREATE delivery`);
  assertRouterFactories(routerFactories);
  if (config.sellerWriteBatches === 'on') throw new TypeError('seller write batches are held until native SDK preparation and batch transport integration are reviewed');
  if (config.showcaseReportView === true && config.showcaseLedger === true) throw new TypeError('the showcase report view and the showcase ledger cannot be enabled together');
  if (config.intentApproval === 'on' && config.portalAutoAdvance === 'on') throw new TypeError('DACS_INTENT_APPROVAL=on and DACS_PORTAL_AUTO_ADVANCE=on cannot be enabled together; turn one of them off');
  // The fee ceiling, network and wallet bridge checks run before the database exists.
  const preflight = config.sdkPurchases === 'on' ? await preflightSwitchOn({ config, purchaseClientNamespace, walletBridgeNamespace }) : null;
  const db = openDatabase(config.databasePath);
  cleanup.closeDatabase = () => db.close();
  const accounts = createAccountService({ db, builtinIssuer: config.builtinIssuer, now });
  const challenges = createChallengeService({ db, origin: config.publicOrigin, ttlSeconds: config.challengeTtlSeconds, now });
  // Per-step purchase timeline at debug; one buffered summary line per stage at info.
  const purchaseSteps = createPurchaseStepLog({ logger });
  cleanup.closeSteps = () => purchaseSteps.close();
  const ops = createOperationStore({ db, timeline: purchaseSteps, handoffSecret: serverSecret(db, 'handoff-hmac-key'), now });
  const coordinates = createCoordinateStore({ db, now });
  const directory = config.directory ? createDirectoryClient({ ...config.directory, fetchImpl }) : null;
  // With SDK purchases on, the Listing verifier and the purchase service read storage programs, the chain identity,
  // nonces and transfers through the client's public testnet reader, pinned to the SDK record's chain identity.
  // A remote node's simulation header is ignored so one marked response cannot latch the public reader until restart.
  const chainFetch = config.chain && !isLoopbackRpc(config.chain.rpcUrl)
    ? async (input, init) => {
      const response = await fetchImpl(input, init);
      if (!response.headers.has(SIMULATION_HEADER)) return response;
      const headers = new Headers(response.headers);
      headers.delete(SIMULATION_HEADER);
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    }
    : fetchImpl;
  const chainReads = config.chain && config.sdkPurchases === 'on'
    ? createDemosPublicChainReader({ rpcUrl: config.chain.rpcUrl, network: 'testnet', pinnedIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, timeoutMs: config.chain.timeoutMs, fetchImpl: chainFetch })
    : null;
  const chain = config.chain ? createDemosChainReader({ ...config.chain, fetchImpl, chainReads }) : null;
  // One raw synchronous KILL check shared by delivery, both SDK factories, stop guard and wallet relay.
  const stopSync = createStopFileCheckSync({ dataDir: config.dataDir, logger });
  const stopGuard = createStopGuard({ stopped: stopSync, db, dataDir: config.dataDir, now, logger });
  const purchaseReportRecorder = createPurchaseReportRecorder({ db, ops, now });
  const held = new Map();
  const sdk = config.sdkPurchases === 'on'
    ? await composeSdkPurchasesOn({ held, config, db, accounts, ops, coordinates, challenges, directory, chain, fetchImpl, now, logger, preparedOwner, recorderNamespace,
      nodeWalletNamespace, receiptsNamespace, listingVerifierFactory, stopped: stopSync, stoppedNow: stopGuard.stoppedNow, preflight, purchaseClientNamespace })
    : null;
  if (sdk) cleanup.closeSdk = () => sdk.close();
  let clientJournal = null, clientJournalOpens = 0;
  // Hold every unfinished purchase and read it back before any route or tool can reach a purchase action.
  if (sdk) {
    clientJournalOpens++;
    clientJournal = openClientJournal({ config, db });
    cleanup.closeJournal = () => clientJournal.close();
    await recoverAtStartup({ descriptor: sdk, journal: clientJournal, db, held, logger, now });
    sdk.installRecoveryGate({ beforeAdmittedEffect: createRecoveryGate({ descriptor: sdk, held, provenUnfetched: sdk.delivery.provenUnfetched }) });
    cleanup.stopWatching = watchClosings({ ops, rows: createRecoveryRows({ db, now }), logger });
  }
  stopGuard.start();
  const offOpenOrders = sdk ? null : countOffOpenOrders(db);
  if (offOpenOrders) logger.warn('sdk_purchases_off_open_orders', { paidUndelivered: offOpenOrders.paidUndelivered, handedOut: offOpenOrders.handedOut, paused: offOpenOrders.paused });
  const verifier = sdk?.verifier ?? LISTING_VERIFICATION_OFF;
  const purchases = sdk?.purchases ?? createPurchasesOff();
  const intents = config.intentApproval === 'on';
  const starts = sdk?.starts ?? createStartIntents({ purchases, accounts, chain, now });
  const startIntents = intents ? starts : null;
  // Historical owner history and nonce-proven cancellation; no publication writer.
  const agents = createLegacyPublicationService({ db, ops, coordinates, chain });
  const identityClient = new AsyncLocalStorage();
  const sellerIdentities = createSellerIdentityReader({ config, chain, now, fetchImpl, clientKey: () => identityClient.getStore() });
  const identities = createIdentityService({ chain, accounts, now });
  const identityActions = createIdentityActions({ config, ops, accounts, coordinates, chain, now });
  const linkSecret = serverSecret(db, 'wallet-link-hmac-key');

  // ---- authorization ----
  let authServer = null;
  let issuer;
  let getVerifier;
  if (config.authMode === 'builtin') {
    authServer = await createAuthorizationServer({ config, db, accounts, now, logger });
    issuer = authServer.issuer;
    const verifier = builtinTokenVerifier({ issuer, audience: config.mcpUrl, publicJwks: authServer.publicJwks });
    getVerifier = async () => verifier;
  } else {
    issuer = config.externalIssuer.issuer;
    let pending = null;
    getVerifier = async () => {
      pending ??= discoverExternalIssuer({ ...config.externalIssuer, audience: config.mcpUrl, fetchImpl }).then((r) => r.verifier).catch((error) => {
        pending = null;
        logger.error('external_issuer_unavailable', { issuer, message: error.message });
        throw error;
      });
      return pending;
    };
  }
  const prmUrl = `${config.publicOrigin}/.well-known/oauth-protected-resource/mcp`;
  const protectedResourceMetadata = {
    resource: config.mcpUrl,
    authorization_servers: [issuer],
    scopes_supported: RESOURCE_SCOPES,
    bearer_methods_supported: ['header'],
    resource_name: 'DACS testnet commerce',
  };
  const authenticateBearer = async (header) => verifyBearerToken(header, { verifier: await getVerifier(), resourceMetadataUrl: prmUrl });
  // The existing account that the request's own proof names: a live built-in sign-in, a verified bearer, or both of one account.
  // Null with neither. Rejects not_found for a bearer that fails or names no account, and for two accounts. Each call reads the
  // stores again, keeps nothing and writes no row. The answer's cookies stay as they were: the session lookup may clear a stale one.
  async function requestAccount(req, res) {
    const cookies = res.getHeader('set-cookie'), named = new Set();
    try {
      if (req.headers.authorization !== undefined) {
        const { extra } = await authenticateBearer(req.headers.authorization).catch(() => ({}));
        named.add(accounts.existingFromToken(extra)?.id);
      }
      if (authServer) {
        const session = await authServer.provider.Session.get(authServer.provider.createContext(req, res));
        if (session.accountId) named.add(accounts.getAccount(session.accountId)?.id);
      }
    } finally {
      if (cookies === undefined) res.removeHeader('set-cookie');
      else res.setHeader('set-cookie', cookies);
    }
    if (named.has(undefined) || named.size > 1) throw new OperationError('not_found', 'account not found');
    return [...named][0] ?? null;
  }

  let currentShownPurchase = sdk?.shownPurchase ?? null;
  const services = { accounts, ops, directory, verifier, purchases, agents, identities, identityActions, sellerIdentities, linkSecret, stopGuard, shownPurchase: (args) => currentShownPurchase?.(args) ?? { status: args.status } };
  const factory = createMcpServerFactory({ config, services, logger, showcaseLivePurchase: Boolean(sdk?.startupResult?.ok && intents && directory && config.embeddedWallet?.writes === 'testnet-tp1') });
  const maxRequestBodySize = 256 * 1024;
  const mcpHandler = createMcpHandler(factory, { legacy: 'stateless', maxRequestBodySize, onerror: (error) => logger.warn('mcp_protocol_error', { message: error.message }) });
  cleanup.closeMcp = () => mcpHandler.close();
  const nodeMcp = toNodeHandler(mcpHandler, { maxRequestBodySize, onerror: (error) => logger.error('mcp_adapter_error', { message: error.message }) });

  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) app.set('trust proxy', 1);

  const publicHost = new URL(config.publicOrigin).hostname;
  const local = ['localhost', '127.0.0.1', '[::1]'];
  const allowedHosts = config.allowInsecureLocal ? [publicHost, ...local] : [publicHost];
  const readJournalHealth = createJournalHealth({ journalOf: () => clientJournal, db, now,
    onWarningChange({ status, warning, percent = null, error, warnAtPercent, maxRecords, maxTotalBytes, history, native, reserved }) {
      logger.warn('wallet_journal_warning', { status, warning, percent, error, warnAtPercent, maxRecords, maxTotalBytes, history, native, reserved });
    } });
  function walletJournalHealth() {
    const { status, warning, percent = null } = readJournalHealth();
    return { status, warning, percent };
  }
  // Liveness first: container healthchecks connect via 127.0.0.1 without the public Host.
  app.get('/health', (_req, res) => {
    let database = 'ok';
    try {
      db.prepare('SELECT 1').get();
    } catch {
      database = 'error';
    }
    const stop = stopGuard.status({ shownAs: sdk?.shownPurchase ?? null });
    res.status(database === 'ok' ? 200 : 503).json({
      status: database === 'ok' ? 'ok' : 'degraded',
      writes: stop.writes,
      suspension: { acknowledged: stop.suspension.acknowledged, since: stop.suspension.since },
      server: SERVER_INFO,
      mcp: config.mcpUrl,
      authMode: config.authMode,
      authorizationServer: issuer,
      dependencies: {
        database,
        directory: directory ? { configured: true, origin: directory.origin } : { configured: false },
        chain: chain ? { configured: true, rpcOrigin: chain.rpcOrigin, network: chain.network } : { configured: false },
        externalIssuer: config.authMode === 'external' ? { configured: true, issuer } : { configured: false },
        ...(clientJournal ? { walletJournal: walletJournalHealth() } : {}),
      },
      // A retained delivery can have a passive recorder in either mode. Its reports do not establish eligibility.
      // With the switch on, `binding` is the startup TP-1 binding: bound with its record id, or refused with its code.
      sdkPurchases: { switch: config.sdkPurchases, evidence: 'unavailable', ...(sdk ? { binding: sdk.bindingState } : {}), ...(offOpenOrders ? { openOrders: offOpenOrders } : {}) },
      sdk: SDK_PROVENANCE,
      liveness: 'This endpoint never reports chain, payment or ChatGPT installation success.',
    });
  });

  app.use(hostHeaderValidation(allowedHosts));

  // Access log: method, path (never query or fragment), status, duration.
  let oauthRequestSequence = 0;
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    // Debug only: a canceled authorization has no `finish` access-log entry.
    // Use a local sequence instead of any OAuth parameter, cookie or header.
    const request = config.logLevel === 'debug' && req.path === '/oauth/auth' ? ++oauthRequestSequence : null;
    const elapsed = () => Number((process.hrtime.bigint() - started) / 1_000_000n);
    if (request !== null) {
      logger.debug('oauth_auth_request', { request, phase: 'received', method: req.method });
      res.once('close', () => {
        if (!res.writableFinished) logger.debug('oauth_auth_request', { request, phase: 'disconnected', ms: elapsed() });
      });
    }
    res.on('finish', () => {
      const path = res.statusCode === 404 && req.path.startsWith('/portal/api/purchase/') ? '/portal/api/purchase/:id' : req.path;
      logger.info('http', { method: req.method, path, status: res.statusCode, ms: elapsed() });
      if (request !== null) logger.debug('oauth_auth_request', { request, phase: 'finished', status: res.statusCode, ms: elapsed() });
    });
    next();
  });
  const limiter = createRateLimiter({ limit: config.rateLimitPerMinute, windowMs: 60_000, now });
  app.use(['/mcp', '/portal/api', '/portal/authorize', '/oauth'], limiter);

  const prm = (_req, res) => res.set('access-control-allow-origin', '*').json(protectedResourceMetadata);
  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], prm);

  if (authServer) {
    // RFC 8414 path-insertion and OIDC suffix forms for an issuer with path /oauth.
    // oidc-provider derives its mount path from originalUrl vs url, so present
    // the request exactly as if it arrived at /oauth/.well-known/openid-configuration.
    app.get(['/.well-known/oauth-authorization-server/oauth', '/.well-known/openid-configuration/oauth', '/oauth/.well-known/oauth-authorization-server'], (req, res) => {
      req.originalUrl = '/oauth/.well-known/openid-configuration';
      req.url = '/.well-known/openid-configuration';
      authServer.callback(req, res);
    });
    app.use('/oauth', (req, res) => authServer.callback(req, res));
  }

  // The testnet pin's authority reading: one observer and reader for the process, over the composition's one node
  // connection, which the composition alone closes. Without a connection the route is absent and the wallet refuses.
  if (sdk?.owner && config.embeddedWallet.writes === 'testnet-tp1') {
    const readAuthority = createTp1ProcessReader({ observer: nodeObserverFactory({ owner: sdk.owner, clock: { now } }), record: TP1_APPROVED_IDENTITY_RECORD,
      recordDigest: TP1_IDENTITY_RECORD_DIGEST, now });
    app.use(createTp1AuthorityRouter({ config, readAuthority, limiter: createRateLimiter({ limit: TP1_AUTHORITY_READS_PER_MINUTE, windowMs: 60_000, now }), logger,
      maxAgeMs: TP1_AUTHORITY_MAX_AGE_MS, now }));
  }
  let routeInputs, tp1Relay = null, restartCheck = null;
  {
    if (!sdk && db.prepare('SELECT 1 FROM agreement_create_deliveries LIMIT 1').get()) {
      clientJournalOpens++;
      clientJournal = openClientJournal({ config, db });
      cleanup.closeJournal = () => clientJournal.close();
    }
    const { delivery, signedLane: passiveSignedLane, journal, readPurchase, recorder } = sdk
      ? sdk.createSwitchOnEvidencePorts({ journal: clientJournal })
      : passiveEvidencePorts({ db, starts, ops, journal: clientJournal, recorderNamespace, now });
    if (!sdk) currentShownPurchase = (args) => resolveShownPurchase({ ops, delivery, signedLane: passiveSignedLane, ...args, now });
    if (sdk?.restartParts) {
      const deliver = (args) => purchases.verifyDeal({ ...args, attachOnly: true })
        .catch((error) => {
          const entry = { operationId: args.operationId, cause: error?.code ?? 'unknown' };
          if (entry.cause === 'recovery_generation_changed') logger.info('purchase_restart_delivery_failed', entry);
          else logger.warn('purchase_restart_delivery_failed', entry);
        });
      // A resume that comes under a new link reads nothing back here: it goes on to the recovery gate, which decides it. A plain check
      // reads and saves a payment under a new link too.
      const { linkCurrent } = createRecoveryRows({ db, now });
      const check = createRestartCheck({ parts: sdk.restartParts, db, ops, coordinates, journal: clientJournal, held, deliver, now,
        linkCurrent: id => { try { return linkCurrent(id, accounts); } catch { return false; } }, logger, busy: id => portalRouter?.purchaseInProgress?.(id),
        deliveryStopped: stopGuard.deliveryStopped,
        paused: (id) => stopGuard.isPaused({ operationId: id, route: 'restart-readback' }),
        stopped: (id) => {
          if (!stopGuard.stoppedNow()) return false;
          stopGuard.commitObservation({ operationId: id, route: 'restart-readback', cause: 'stopped' });
          return true;
        } });
      const reviews = createReturnedPaymentReview({ db, chain, now, logger });
      currentShownPurchase = args => {
        const shown = sdk.shownPurchase(args);
        if (shown.deliveryOpen && stopGuard.isSuspended(args.operationId) && check.deliveryResuming(args)) shown.deliveryResuming = true;
        if (!reviews.found(args.operationId)) return shown;
        return { ...shown, paymentReview: paymentStatusText({ operationId: args.operationId, outcome: 'payment_to_check' }) };
      };
      const nextReview = new Map();
      const stopReviewWatch = ops.onTransition(({ id, accountId }) => {
        if (nextReview.has(id) && CLOSED_PURCHASE_STATUSES.has(ops.get(accountId, id)?.status)) nextReview.delete(id);
      });
      const review = (target, signal) => stopGuard.stoppedNow() || stopGuard.isPaused({ operationId: target.operationId, route: 'restart-readback' })
        ? Promise.resolve('readback_only') : reviews.check(target, signal);
      restartCheck = { ...check,
        due: () => [...check.due().filter(row => !reviews.covers(row.operationId)), ...reviews.due()],
        check: (target, signal) => reviews.covers(target.operationId) ? review(target, signal) : check.check(target, signal),
        recheck: async (operation, options) => {
          if (options?.resume && !linkCurrent(operation.id, accounts)) return null;
          let returned;
          try { returned = reviews.covers(operation.id); } catch (error) {
            // Without its payment record a held purchase stays held, and its payment status is unknown. No node is asked.
            if (!check.isHeld(operation.id)) throw error;
            return { outcome: 'unknown' };
          }
          if (!returned) return check.recheck(operation, options);
          if (options?.resume) return { outcome: 'readback_only' };
          const at = now();
          for (const [id, until] of nextReview) if (!(until > at)) nextReview.delete(id);
          const next = nextReview.get(operation.id);
          if (next > at) return { outcome: 'recheck_paused', retryAfterMs: next - at };
          nextReview.set(operation.id, at + RECHECK_BOUNDS.maxPauseMs);
          const outcome = await review({ operationId: operation.id }, options?.signal);
          // Keep the waiting time when the check ends as unknown.
          if (outcome !== 'unknown') nextReview.delete(operation.id);
          return { outcome };
        } };
      cleanup.closeRestartSource = () => { stopReviewWatch(); return restartCheck.shutdown(); };
    }
    const createDelivery = intents ? delivery : null;
    const relayAccess = sdk?.relayAccess ?? (intents ? createRelayAccess({ db, now }) : null);
    let native, signedAdmission = null;
    if (sdk) {
      tp1Relay = await sdk.createTp1Relay({ journal });
      // One admission for the portal and the CREATE claim. Without it the signed transport is not passed either.
      signedAdmission = sdk.createSignedAdmission({ tp1Relay });
      await signedAdmission?.resumeLeaseReturns?.();
      const { binding, ok } = sdk.startupResult, { publicOrigin } = config;
      const nativeProfile = ok && binding && publicOrigin?.startsWith('https://') && URL.canParse(publicOrigin)
        && new URL(publicOrigin).origin === publicOrigin ? keylessAgreementProfile({ binding, publicOrigin }) : null;
      native = { nativeTransportFor: sdk.createNativeTransportFor({ journal, delivery }), nativeProfile, tp1Relay,
        signedAdmission, signedTransport: signedAdmission ? tp1Relay.nativeTransport : null };
    }
    // The routers' options; with intent approval on, both hold the app's one relay capability store.
    routeInputs = Object.freeze({
      portal: Object.freeze({ config, db, authServer, accounts, challenges, purchases, identityActions, sellerIdentities, linkSecret, logger,
        stopped: createStopFileCheck({ dataDir: config.dataDir, logger }),
        stopSync, stopGuard, purchaseReportRecorder, restartCheck,
        authenticateProbeBearer: authenticateBearer, requestAccount, operations: ops, chain, fetchImpl, now,
        ...native, timeline: purchaseSteps, startIntents, createDelivery, journal, relayAccess, startupRefusal: sdk?.startupRefusal ?? null, bindingState: sdk?.bindingState,
        agreementHold: operationId => held.has(operationId) ? restartRefusal(sdk, { operationId }, held.get(operationId)) : null,
        endPurchase: sdk?.endPurchase ?? null, shownPurchase: sdk ? currentShownPurchase : null, signedLane: sdk?.signedLane ?? null }),
      agreementCreate: createDelivery
        ? Object.freeze({ delivery: createDelivery, challenges, purchases, operations: ops, accounts, relayAccess, starts: startIntents, signedAdmission, stopGuard, logger, now })
        : null,
    });
    const portalRouter = routerFactories.portal(routeInputs.portal);
    cleanup.drainPolls = async () => {
      // Let in-flight portal rechecks finish before their dependencies close,
      // but never for longer than the bound: a hung seller call must not hold
      // shutdown open. A timed-out drain closes exactly as a shutdown without a
      // drain would; any unknown outcome stays readback-only.
      if (!await portalRouter.drainPurchasePolls({ timeoutMs: PURCHASE_POLL_DRAIN_MS })) logger.warn('portal_poll_drain_timeout', { timeoutMs: PURCHASE_POLL_DRAIN_MS });
    };
    app.use(portalRouter);
    // A retained delivery pins its own chain, including after a restart with purchases off. The client's reader calls the approved
    // record's network `testnet`; any other name goes to it as it is saved.
    const readRetirementNonce = async ({ network, chainIdentity, wallet }) => {
      if (!config.chain) return { status: 'unavailable' };
      try {
        const reader = createDemosPublicChainReader({ rpcUrl: config.chain.rpcUrl, network: network === TP1_APPROVED_IDENTITY_RECORD.network ? 'testnet' : network, pinnedIdentity: chainIdentity,
          timeoutMs: config.chain.timeoutMs, fetchImpl: chainFetch });
        const nonce = await reader.getAddressNonce(wallet);
        return Number.isSafeInteger(nonce) && nonce >= 0 ? { status: 'observed', nonce } : { status: 'unavailable' };
      } catch { return { status: 'unavailable' }; }
    };
    app.use(routerFactories.evidence({ delivery, journal, readPurchase, accounts, recorder, stopGuard, logger, now, readRetirementNonce }));
  }
  if (routeInputs.agreementCreate) app.use(routerFactories.agreementCreate(routeInputs.agreementCreate));

  // Anonymous MCP calls are allowed (public discovery tools). A presented
  // bearer token must verify, or the request is refused with a challenge.
  const optionalBearer = async (req, res, next) => {
    const header = req.headers.authorization;
    if (!header) return next();
    try {
      req.auth = await authenticateBearer(header);
      return next();
    } catch (error) {
      logger.info('mcp_bearer_refused', { reason: String(error?.message ?? 'invalid').slice(0, 160) });
      const response = bearerAuthChallengeResponse(error, { resourceMetadataUrl: prmUrl });
      res.status(response.status);
      response.headers.forEach((value, key) => res.setHeader(key, value));
      return res.send(await response.text());
    }
  };
  const originHosts = [publicHost, ...config.allowedRedirectOrigins.map((o) => new URL(o).hostname), ...(config.allowInsecureLocal ? local : [])];
  app.all('/mcp', originValidation(originHosts), optionalBearer, (req, res) => identityClient.run(clientAddress(req), () => nodeMcp(req, res)));

  app.use((_req, res) => res.status(404).json({ error: 'not_found' }));
  // Express prints the stack of a request error that no route answered, and its message can quote the request.
  app.use((error, _req, _res, next) => next(printedError(error)));

  const purgeTimer = setInterval(() => authServer?.purgeExpired(), 10 * 60 * 1000);
  cleanup.stopPurge = () => clearInterval(purgeTimer);
  purgeTimer.unref();

  // In the background: the server answers while the payments that may be out are read back.
  if (restartCheck) cleanup.stopRestartReadback = startRestartReadback({ ...restartCheck, logger, now, stopped: () => stopGuard.stoppedNow() });

  const close = () => closeApp(cleanup);
  const switchOn = sdk ? Object.freeze({ ...sdk, routeInputs, tp1Relay }) : null;
  return { app, close, db, services: { ...services, challenges, coordinates, chain, switchOn, clientJournal, clientJournalOpens }, authServer, issuer, protectedResourceMetadata };
}
