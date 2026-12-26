// Two buyers on one app: their real sign-ins, the app's own inventories of routes, OAuth endpoints and tools, and what a
// refused request must leave unchanged. Import this file before the app is made: it notes where each router is mounted.
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { METHODS } from 'node:http';
import express from 'express';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { canonicalize } from '@kynesyslabs/dacs';
import { databaseRows } from './database-rows.mjs';
import { linkAccount, publicFetch, CookieJar } from './oauth.mjs';
import { startBody } from './start-routes.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { CREATE_JOURNAL_HEADER } from '../../src/portal/agreement-create-delivery.mjs';

export { databaseRows };
export const SCOPE = 'dacs.account.read dacs.agents.write dacs.purchases.write dacs.identities.write';

// A mounted router keeps no readable path, so each `use` with a path notes it for the layers it adds.
const mounts = new WeakMap(), { use } = express.Router.prototype;
express.Router.prototype.use = function (...args) {
  const before = this.stack.length, result = use.apply(this, args);
  let first = args[0];
  while (Array.isArray(first) && first.length !== 0) first = first[0];
  if (typeof first !== 'function') for (const layer of this.stack.slice(before)) mounts.set(layer, args[0]);
  return result;
};

function readPaths(raw) {
  const list = Array.isArray(raw) ? raw.flat(Infinity) : [raw];
  if (list.length === 0) throw new Error('routeInventory: unreadable empty path');
  for (const part of list) {
    if (part instanceof RegExp) continue;
    if (typeof part !== 'string' || part.length === 0) throw new Error(`routeInventory: unreadable path ${String(part)}`);
  }
  return list;
}
const formatPath = (part) => (part instanceof RegExp ? part.toString() : part);
const joinPrefix = (prefix, part) => prefix + (part instanceof RegExp ? part.toString() : part.replace(/\/$/, ''));

/**
 * Every route the app `app` (an Express app) really has, as sorted `METHOD path` lines, one per registration: a route
 * mounted twice is listed twice. A router given a path, list of paths or pattern shows each as a prefix; static folders,
 * middleware with paths and the provider are `USE path`. A shared check registered over a list of paths is listed only for
 * a path that no route of its own answers. Any route or layer whose path cannot be read throws an error.
 */
export function routeInventory(app) {
  const root = app?.router ?? app;
  if (!Array.isArray(root?.stack)) throw new Error('routeInventory: unreadable router');
  const found = [], shared = [];
  (function walk(router, prefix) {
    for (const layer of router.stack) {
      if (layer.route) {
        const named = Object.keys(layer.route.methods ?? {}).map((method) => method.toUpperCase());
        if (named.length === 0) throw new Error('routeInventory: unreadable route without methods');
        const methods = METHODS.every((method) => named.includes(method)) ? ['ALL'] : named;
        const paths = readPaths(layer.route.path);
        const list = Array.isArray(layer.route.path) ? shared : found;
        for (const path of paths) for (const method of methods) list.push(`${method} ${prefix}${formatPath(path)}`);
        continue;
      }
      if (typeof layer.handle !== 'function') throw new Error('routeInventory: unreadable layer without handler');
      const recorded = mounts.has(layer);
      if (!recorded && layer.slash !== true) throw new Error(`routeInventory: unreadable mount path for ${layer.name || '<anonymous>'}`);
      if (!layer.handle.stack && layer.handle.name === 'mounted_app') throw new Error('routeInventory: unreadable mounted app');
      const mountPaths = recorded ? readPaths(mounts.get(layer)) : ['/'];
      for (const part of mountPaths) {
        const mount = joinPrefix(prefix, part);
        if (layer.handle.stack) {
          if (!Array.isArray(layer.handle.stack)) throw new Error('routeInventory: unreadable nested router');
          walk(layer.handle, mount);
        } else if (mount !== prefix || layer.slash !== true) {
          found.push(`USE ${mount || '/'}`);
        }
      }
    }
  })(root, '');
  const own = new Set(found);
  return [...found, ...shared.filter((line) => !own.has(line))].sort();
}

/** The endpoints the built-in OAuth provider announces: its discovery members that are URLs, with their paths. */
export async function oauthEndpointInventory(h) {
  const document = await (await fetch(`${h.origin}/oauth/.well-known/openid-configuration`)).json();
  delete document.issuer;
  return Object.fromEntries(Object.entries(document).filter(([, value]) => typeof value === 'string' && /^https?:/.test(value)).map(([name, value]) => [name, new URL(value).pathname]).sort());
}

/** The names of the tools an MCP client is offered. */
export async function toolInventory(client) {
  return (await client.listTools()).tools.map(({ name }) => name).sort();
}

/** Posts `body` to `path` of `h` at its public origin with `headers`, on its own connection; resolves `{ status, body, headers }`. */
export async function post(h, path, body, headers = {}) {
  const response = await publicFetch(h)(h.config.publicOrigin + path, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const text = await response.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* A page or an empty answer. */ }
  return { status: response.status, body: parsed, headers: response.headers };
}
// What each purchase action takes besides the link token, with a well-formed value for what the caller leaves out. An action
// that is not named here takes the token alone.
const HEX64 = 'ab'.repeat(32), PURCHASE_FIELDS = {
  challenge: { address: null },
  approve: { challengeId: 'chl_unknown', signature: '00'.repeat(64) },
  decline: { page: 'start' },
  report: { txHash: HEX64 },
  'native-payment/lane': { key: 'lane' },
  'native-payment/readback': { key: 'lane' },
  'agreement/identity': { address: null },
  'agreement/plan': { signature: 'signature', delegationSignature: 'signature' },
  'agreement/sign': { agreementSignature: 'signature', anchorSignature: 'signature' },
  'completion/countersign': { bundleSignature: 'signature', anchorSignature: 'signature' },
  'agreement-create/challenge': { start: 'start' },
  'agreement-create/claim': { challengeId: 'chl_unknown', signature: '00'.repeat(64), feeCeilingOs: '1' },
  'agreement-create/pass': { start: 'start', hash: HEX64, history: [] },
  'agreement-create/resume': { start: 'start' },
  'agreement-create/journal': { op: 'get', lane: 'lane' },
  'agreement-create/result': { hash: HEX64, nonce: 1, state: 'submitted' },
  'agreement-create/retire': { hash: null, history: [] },
};

/**
 * Posts a well-formed `action` of purchase `id` with the link `token` (none when undefined). `given` names any member the
 * action takes; `start` is the Start of a staged route, and `journal` the CREATE journal capability, sent in its header.
 */
export function act(h, id, action, { token, journal = 'journal', headers, ...given }) {
  const create = action.startsWith('agreement-create/'), body = action.startsWith('intent/') ? startBody(action, { token, address: given.address, intent: given.start })
    : { token, ...Object.fromEntries(Object.entries(PURCHASE_FIELDS[action] ?? {}).map(([name, value]) => [name, given[name] ?? value])) };
  if (token === undefined) delete body.token;
  return post(h, `/portal/api/purchase/${id}/${action}`, create ? canonicalize(body) : body, { origin: h.config.publicOrigin, ...(create ? { [CREATE_JOURNAL_HEADER]: journal } : {}), ...headers });
}

/** An answer without its headers, to compare two of them. */
export const said = ({ status, body }) => ({ status, body });

/** Signs `wallet` (a new one by default) in on `h` through the real OAuth flow, with a cookie jar and an OAuth client of its own. */
export async function tenant(h, { wallet = createEphemeralWallet(), scope = SCOPE } = {}) {
  const jar = new CookieJar(), fetchImpl = publicFetch(h);
  const { provider } = await linkAccount({ harness: h, wallet, scope, fetchImpl, jar });
  const token = () => provider.tokens().access_token;
  async function client() {
    const connected = new Client({ name: 'tenant', version: '1' });
    await connected.connect(new StreamableHTTPClientTransport(new URL(h.config.mcpUrl), { authProvider: provider, fetch: fetchImpl }));
    return connected;
  }
  return { wallet, address: wallet.address, provider, jar, token, bearer: () => ({ authorization: `Bearer ${token()}` }), accountId: h.app.services.accounts.walletOwner(wallet.address), client,
    /** Calls the tool `name`: resolves `{ ok, value }` with the structured result, or with the parsed error text. */
    async call(name, args = {}) {
      const connected = await client();
      try {
        const result = await connected.callTool({ name, arguments: args });
        return result.isError ? { ok: false, value: JSON.parse(result.content[0].text) } : { ok: true, value: result.structuredContent, text: result.content.map(({ text }) => text).join('\n') };
      } finally { await connected.close(); }
    } };
}

/** Two new buyers on `h`, each signed in with its own wallet, account, OAuth client and cookies. */
export async function twoTenants(h) {
  const [a, b] = await Promise.all([tenant(h), tenant(h)]);
  assert.equal(new Set([a.accountId, b.accountId, null, undefined]).size, 4, 'two accounts');
  assert.notEqual(a.address, b.address);
  assert.notEqual(a.provider.clientInformation().client_id, b.provider.clientInformation().client_id);
  return { a, b };
}

/**
 * What a refused request may not change: every database row, and the counted requests to a seller, to a wallet and through
 * the relay. `counters` returns the three counts.
 */
export const snapshot = (h, counters = () => ({ seller: 0, signer: 0, relay: 0 })) => ({ rows: databaseRows(h.app.db), ...counters() });

// The tables whose rows differ, so that a failure names them.
function changedTables(before, after) {
  const were = new Map(JSON.parse(before.rows));
  return JSON.parse(after.rows).filter(([name, rows]) => JSON.stringify(were.get(name)) !== JSON.stringify(rows)).map(([name]) => name);
}

/** Asserts that nothing changed between the two snapshots. */
export function assertNoEffect(before, after, label = '') {
  assert.deepEqual(changedTables(before, after), [], `${label}: tables that changed`);
  assert.equal(after.rows, before.rows, label);
  for (const name of ['seller', 'signer', 'relay']) assert.equal(after[name], before[name], `${label}: ${name}`);
}

/** Runs `work` and asserts that it had no effect; returns its result. */
export async function withoutEffect(h, counters, label, work) {
  const before = snapshot(h, counters), result = await work();
  assertNoEffect(before, snapshot(h, counters), label);
  return result;
}

const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex');
const publicOf = (seed) => createPublicKey(createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' })).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');

/**
 * The first of `publicKeys` (32-byte Ed25519 keys in hex) whose private key is in one of `texts`, or null. Each run of hex,
 * base64 or base64url of at least 32 bytes is decoded, and every 32-byte window of it is tried as the key's seed.
 */
export function exposesKeyOf(texts, publicKeys) {
  const known = new Set(publicKeys.map((key) => key.toLowerCase().replace(/^0x/, ''))), tried = new Set();
  assert.ok(known.size && [...known].every((key) => /^[0-9a-f]{64}$/.test(key)), 'the public keys are 32 bytes of hex');
  const found = (bytes) => {
    for (let at = 0; at + 32 <= bytes.length; at += 1) {
      const seed = bytes.subarray(at, at + 32), name = seed.toString('hex');
      if (tried.has(name)) continue;
      tried.add(name);
      const key = publicOf(seed);
      if (known.has(key)) return key;
    }
    return null;
  };
  const seen = new Set();
  for (const text of texts) {
    for (const [pattern, encodings] of [[/[0-9a-fA-F]{64,}/g, ['hex']], [/[A-Za-z0-9+/_-]{43,}/g, ['base64']]]) {
      for (const [run] of text.matchAll(pattern)) {
        if (seen.has(pattern + run)) continue;
        seen.add(pattern + run);
        for (const encoding of encodings) {
          // A run may start or end inside other text, so each alignment of its characters is decoded.
          for (let shift = 0; shift < (encoding === 'hex' ? 2 : 4); shift += 1) {
            const key = found(Buffer.from(run.slice(shift), encoding));
            if (key) return key;
          }
        }
      }
    }
  }
  return null;
}
