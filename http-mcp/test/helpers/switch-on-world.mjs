// A test world for the SDK purchases on composition: the usual harness (chain and directory fixtures, OAuth, MCP)
// with the switch turned on after loadConfig, a remote node RPC origin and a scripted TP-1 node double behind it.
// The node answers identity, fee and balance reads only. Requests to other origins go to the real fixtures.
import assert from 'node:assert/strict';
import { databaseRows } from './database-rows.mjs';
import { TP1_APPROVED_IDENTITY_RECORD, TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES } from '@kynesyslabs/dacs/wire';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import * as installedClient from '@kynesyslabs/dacs-client';
import { sha256Hex } from '../../src/util/ids.mjs';
import * as evidenceRecorder from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { loadConfig } from '../../src/config.mjs';
import { startHarness } from './harness.mjs';

export const NODE_ORIGIN = 'https://node.chain.invalid';
/** The fixture node's fees in DEM before gas. */
export const DEFAULT_NODE_FEES = Object.freeze({ networkFee: 1, rpcFee: 0 });
/** The fixture wallet's balance in OS. */
export const DEFAULT_NODE_BALANCE_OS = '1000000000000';
export const TRANSPORT_AUTHORITY = 'tp1-node';
export const HELD = 'profile_not_admitted from @kynesyslabs/dacs-client@0.1.0-alpha.0';

const answer = (response) => new Response(JSON.stringify({ result: 200, response, require_reply: false, extra: null }), { headers: { 'content-type': 'application/json' } });

/**
 * A scripted node answering block identity, network fees and wallet balance. Other messages throw.
 * `mode` is `answer`, `silent` (never answers),
 * `gated` (answers once `release()` is called) or `unreachable` (every request fails as a refused connection). `reads`
 * lists the node message of every request it received; `requested` resolves at the first request after it was last reset.
 */
export function tp1Node({ chainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity, mode = 'answer',
  fees = DEFAULT_NODE_FEES, balanceOs = DEFAULT_NODE_BALANCE_OS } = {}) {
  const node = { chainIdentity, mode, fees, balanceOs, reads: [], releases: [] };
  let notify;
  node.reset = () => { node.requested = new Promise((resolve) => { notify = resolve; }); };
  node.reset();
  node.release = () => { for (const release of node.releases.splice(0)) release(); };
  node.fetch = async (_input, init) => {
    const call = JSON.parse(init.body).params?.[0];
    node.reads.push(call?.message);
    notify();
    if (node.mode === 'silent') return new Promise(() => {});
    if (node.mode === 'unreachable') throw new TypeError('fetch failed: connect ECONNREFUSED');
    if (node.mode === 'gated') await new Promise((resolve) => node.releases.push(resolve));
    if (call?.message === 'getNetworkParameters') return answer(node.fees);
    if (call?.message === 'getAddressInfo') return answer({ balance: node.balanceOs });
    if (call?.message !== 'getBlockByNumber') throw new Error(`the node double answers no ${call?.message}`);
    const identity = node.chainIdentity;
    return answer(call.data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: identity, content: {} }
      : { number: call.data.blockNumber, status: 'confirmed', hash: 'b'.repeat(64), content: { previousHash: identity, ordered_transactions: [] } });
  };
  return node;
}

/** The chain identity of the SDK's refused fixture chain. */
export const FIXTURE_CHAIN = TP1_REFUSED_FIXTURE_CHAIN_IDENTITIES[0];

/** Sends requests for NODE_ORIGIN to `node` and the rest to the real network fixtures, recording each origin. */
export function routedFetch(node, origins = []) {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    origins.push(url.origin);
    return url.origin === NODE_ORIGIN ? node.fetch(input, init) : fetch(input, init);
  };
}

/** The configuration with SDK purchases on over NODE_ORIGIN; `settings` overrides any key. */
export const switchedOn = (settings = {}) => (config) => ({ ...config, sdkPurchases: 'on', chain: { ...config.chain, rpcUrl: NODE_ORIGIN },
  tp1TransportAuthority: TRANSPORT_AUTHORITY, ...settings });

/**
 * A startHarness `configure` that loads the harness's own settings again through the real loadConfig with SDK purchases
 * on over NODE_ORIGIN, the testnet network, TRANSPORT_AUTHORITY and the evidence recorder subpath the bin imports.
 */
export const loadedOn = () => (config) => loadConfig({ DACS_PUBLIC_ORIGIN: config.publicOrigin, DACS_ALLOW_INSECURE_LOCALHOST: '1',
  DACS_OAUTH_COOKIE_KEYS: config.cookieKeys.join(','), DACS_DATA_DIR: config.dataDir, DACS_ALLOWED_REDIRECT_ORIGINS: config.allowedRedirectOrigins.join(','),
  ...(config.directory ? { DACS_DIRECTORY_ORIGIN: config.directory.origin } : {}), DACS_SDK_PURCHASES: 'on', DACS_INTENT_APPROVAL: 'on', DACS_CHAIN_RPC_URL: NODE_ORIGIN,
  DACS_CHAIN_NETWORK: 'demos-testnet', DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY }, { recorderNamespace: evidenceRecorder });

// Capture each call separately. A later call cannot offset an extra read or
// undo a write and leave the test looking unchanged.
export function observePurchases(h, node, origins, count) {
  const rows = databaseRows(h.app.db);
  if (count !== undefined) assert.equal(JSON.parse(rows).reduce((n, [, entries]) => n + entries.length, 0), count);
  let reads = node.reads.length, sent = origins.length;
  return expectedReads => {
    assert.equal(databaseRows(h.app.db), rows);
    assert.deepEqual(node.reads.slice(reads), Array(expectedReads).fill('getBlockByNumber'));
    const requests = origins.slice(sent);
    assert.equal(requests.filter(origin => origin === NODE_ORIGIN).length, expectedReads);
    assert.deepEqual(requests.filter(origin => ![NODE_ORIGIN, h.chain.url, h.directory.url].includes(origin)), [], 'no seller request');
    reads = node.reads.length;
    sent = origins.length;
  };
}

/**
 * Starts the harness (with `env` and further createApp `appOptions`) with SDK purchases on and `node` behind the chain
 * RPC origin. Closed after the test.
 */
export async function switchOnHarness(t, { node = tp1Node(), settings = {}, origins = [], env = {}, appOptions = {} } = {}) {
  const h = await startHarness({ env, fetchImpl: routedFetch(node, origins), configure: switchedOn(settings), appOptions });
  t.after(() => h.close());
  return { h, node, origins, observe: count => observePurchases(h, node, origins, count) };
}

const isHold = (error) => error?.code === 'profile_not_admitted' && error.cause === undefined;

/** Returns what `work` resolves; the client's purchase hold is rethrown as the one fixed line HELD. */
export async function clientAction(work) {
  try {
    return await work();
  } catch (error) {
    if (isHold(error)) throw new Error(HELD, { cause: error });
    throw error;
  }
}

/**
 * Returns the error `work` rejects with. The client's purchase hold (profile_not_admitted with no cause) is
 * rethrown as the one fixed line HELD, as the expected-until-card entries name it; a call that resolves fails.
 */
export async function clientRefusal(work) {
  try {
    await work();
  } catch (error) {
    if (isHold(error)) throw new Error(HELD, { cause: error });
    return error;
  }
  throw new Error('the call was not refused');
}

/** The account id of a linked test user. */
export const accountOf = (h, user) => h.app.services.accounts.walletOwner(user.wallet.address);

/** The protocol profile the client saves for an Agreement purchase. */
export const AGREEMENT_PROFILE = 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1';

/**
 * Saves a purchase of `wallet` for `accountId` through the operation store, as the client would have, in `status` and
 * with its handoff open until `handoffExpiresAt` (stored as given). `protocol` is its terms' protocol: an Agreement
 * purchase by default, null for none. Returns its `{ id, token }`, the token being its real handoff token.
 */
export function seedHandoffPurchase(h, { accountId, wallet, key = 'seeded', handoffExpiresAt = new Date(Date.now() + 3_600_000).toISOString(), jobId = null,
  status = 'awaiting_approval', protocol = { profile: AGREEMENT_PROFILE, jobId }, state }) {
  const { operation, handoffToken } = h.app.services.ops.createIdempotent({ accountId, kind: 'purchase', idempotencyKey: key, request: { key },
    status, terms: { buyer: { accountId, wallet }, ...(protocol ? { protocol } : {}) }, termsHash: 'terms', ...(state ? { state } : {}), expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  h.app.db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(handoffExpiresAt, jobId, operation.id);
  return { id: operation.id, token: handoffToken };
}

/** Whether `error` is the client's refusal of an Agreement purchase in a buyer session that has no wallet context. */
export const prepareRefused = (error) => error?.code === 'dacs_protocol_unavailable' && error.cause === undefined;

/** The installed client namespace with its purchase service factory wrapped: `services` lists each service it built. */
export function capturedClient() {
  const services = [];
  const createPurchaseService = (options) => {
    const service = installedClient.createPurchaseService(options);
    services.push(service);
    return service;
  };
  return { services, purchaseClientNamespace: { ...installedClient, createPurchaseService } };
}

/**
 * Opens `user`'s buyer session on `h`, whose client is a capturedClient() and whose purchase hold is lifted, and returns
 * the client service the session holds. A call on it passes none of the server's own checks, the Agreement mode included.
 */
export async function openClientService(h, user, services) {
  const count = services.length;
  await assert.rejects(h.app.services.purchases.prepare(prepareArgs(h, user, 'open-session')), prepareRefused);
  assert.equal(services.length, count + 1, 'the session built one service');
  return services.at(-1);
}

/** POSTs `body` as canonical JSON to `path` of `h` (with `headers`); resolves `{ status, body }`. */
export async function postJson(h, path, body, headers = {}) {
  const response = await fetch(`${h.origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: canonicalize(body) });
  return { status: response.status, body: await response.json() };
}

/** prepare's arguments for `user`'s account and a fixture listing, in the Agreement mode. */
export const prepareArgs = (h, user, idempotencyKey = 'switch-on') => ({ accountId: accountOf(h, user), listingId: 'fixture-report', version: 1,
  seller: user.wallet.claim, idempotencyKey, protocol: 'dacs-sr2-wallet-agreement' });

/** Builds the Agreement purchase arguments the client gives the operation store, optionally with a reserved Agreement write. */
export function purchaseArgs(h, user, { key = 'order', jobId, at = Date.now() } = {}) {
  const accountId = accountOf(h, user), wallet = user.wallet.address;
  const { network, pinnedIdentity } = h.app.services.chain;
  const rail = 'demos-native:DEM', domain = { network, rail, mode: 'public-chain-read', chainIdentity: pinnedIdentity };
  const seller = 'did:demos:agent:' + 'b'.repeat(64), listingId = 'TEST-listing', version = 1;
  const expiresAt = new Date(at + 3600000).toISOString();
  const terms = { profile: 'dacs-chatgpt-plugin/fixed-price-dem-purchase/v1', operation: 'purchase', network, rail, domain,
    buyer: { accountId, wallet }, seller: { claim: seller, payee: '0x' + 'b'.repeat(64) },
    listing: { listingId, version, contentHash: 'a'.repeat(64), anchor: null }, price: { amount: '1', amountOs: '1000000000' },
    preparedAt: new Date(at).toISOString(), approvalExpiresAt: expiresAt, protocol: { profile: AGREEMENT_PROFILE, jobId: jobId ?? null } };
  const state = { preparedVerification: { checks: [], evidence: { chainMode: domain.mode } } };
  const request = { listingId, version, seller, wallet, protocol: 'dacs-sr2-wallet-agreement' };
  // prepare always saves the Agreement's progress with its terms.
  state.protocol = { stage: 'identity', attempts: [] };
  if (jobId) {
    const write = { kind: 'agreement-create', network, from: wallet, nonceFence: 0, expectedNonce: 1, jobId };
    state.protocol = { stage: 'agreement-signing', attempts: [], anchorWrite: { ...write, reservedWriteId: sha256Hex(canonicalize(write)) } };
  }
  return { accountId, kind: 'purchase', idempotencyKey: key, request, status: jobId ? 'agreement_pending' : 'awaiting_approval',
    subjectId: seller + '/' + listingId + '/v' + version, terms, termsHash: contentHash(terms), ...(jobId ? { jobId } : {}), expiresAt, state };
}

/** Records each installed factory and service call. Overrides can pause a result or stand in for wallet work. */
export function recordingClient({ session = {}, passive = {}, missing } = {}) {
  const factories = [], calls = [];
  const purchaseClientNamespace = { ...installedClient,
    createProtocolPurchases(options) {
      factories.push(options);
      return installedClient.createProtocolPurchases(options);
    },
    createPurchaseService(options) {
      factories.push(options);
      const service = installedClient.createPurchaseService(options);
      const reader = options.passiveOnly === true;
      const wrapped = { ...service };
      const overrides = reader ? passive : session;
      for (const [name, method] of Object.entries(service)) {
        if (typeof method !== 'function') continue;
        wrapped[name] = (...args) => {
          const call = { reader, name, args };
          calls.push(call);
          call.result = overrides[name] ? overrides[name](method, ...args) : method(...args);
          return call.result;
        };
      }
      if (reader && missing) delete wrapped[missing];
      return wrapped;
    },
  };
  return { purchaseClientNamespace, factories, calls };
}
