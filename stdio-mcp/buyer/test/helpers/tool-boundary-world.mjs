// Test helper for tool-boundary checks over the real buyer server, MCP handlers, projection,
// installed client, store, journal, lane, guard, reconciliation and shipped Start/Pay driver.
// Reuses pay-world.mjs without adding any module hook.
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPayWorld, CEILING_OS, createAnchoredTemplate, DEM, LISTING_ID, openFromTemplate, PRICE_OS, SELLER, START } from './pay-world.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');

export { CEILING_OS, createAnchoredTemplate, DEM, LISTING_ID, PRICE_OS, SELLER, START };

/** All four capability forms required for the tool-boundary scan. */
export const ALL_FORMS = Object.freeze(['token', 'tokenHex', 'approvalUrl', 'fragment']);

/** The portal path prefix emitted by the SDK approval URL. */
export const PORTAL_PATH_PREFIX = '/portal/purchase/';

const CONSOLE_METHODS = Object.freeze([
  'log', 'info', 'warn', 'error', 'debug', 'trace', 'dir', 'dirxml', 'table', 'assert', 'count', 'group', 'groupCollapsed', 'groupEnd',
]);

/** Convert a chunk passed to stdout/stderr write into UTF-8 text. */
const chunkText = chunk => (typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) || chunk instanceof Uint8Array ? Buffer.from(chunk).toString('utf8') : String(chunk ?? ''));

/**
 * Capture process.stdout, process.stderr and all console methods until restore() is called.
 * Idempotent: restoring more than once is safe.
 * Writes to stdout are recorded AND forwarded so Node's test runner IPC frames are never dropped.
 */
export function createOutputCapture() {
  const stdoutChunks = [];
  const stderrChunks = [];
  const consoleEntries = [];
  const origStdout = process.stdout.write;
  const origStderr = process.stderr.write;
  const origConsole = new Map();
  let restored = false;

  process.stdout.write = function capturedStdout(chunk, encoding, cb) {
    stdoutChunks.push(chunkText(chunk));
    return origStdout.call(process.stdout, chunk, encoding, cb);
  };
  process.stderr.write = function capturedStderr(chunk, encoding, cb) {
    stderrChunks.push(chunkText(chunk));
    const done = typeof encoding === 'function' ? encoding : cb;
    if (typeof done === 'function') done();
    return true;
  };
  for (const method of CONSOLE_METHODS) {
    if (typeof console[method] === 'function') {
      origConsole.set(method, console[method]);
      console[method] = (...args) => {
        consoleEntries.push({ method, text: args.map(arg => (typeof arg === 'string' ? arg : inspect(arg, { depth: 8, breakLength: Infinity }))).join(' ') });
      };
    }
  }

  return {
    stdout: () => stdoutChunks.join(''),
    stderr: () => stderrChunks.join(''),
    consoleText: () => consoleEntries.map(entry => entry.text).join('\n'),
    isRestored: () => restored,
    snapshot() {
      return {
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join(''),
        consoleText: consoleEntries.map(entry => entry.text).join('\n'),
      };
    },
    clear() {
      stdoutChunks.length = 0;
      stderrChunks.length = 0;
      consoleEntries.length = 0;
    },
    restore() {
      if (restored) return;
      restored = true;
      process.stdout.write = origStdout;
      process.stderr.write = origStderr;
      for (const [method, fn] of origConsole) console[method] = fn;
    },
  };
}

/**
 * Independently read all four secret forms for a purchase while it is actionable / waiting for approval.
 * Fails immediately if any form is missing or empty, or if approvalUrl does not contain "#t=".
 */
export async function capturePurchaseSecrets(world, purchaseId) {
  assert.equal(typeof purchaseId, 'string', 'purchaseId must be a string');
  assert.ok(purchaseId.length > 0, 'purchaseId must be non-empty');

  const token = world.readers.token(purchaseId);
  assert.equal(typeof token, 'string', `readers.token(${purchaseId}) must be a string`);
  assert.ok(token.length > 0, `readers.token(${purchaseId}) must be non-empty`);

  const tokenHex = Buffer.from(token, 'base64url').toString('hex');
  assert.match(tokenHex, /^[0-9a-f]+$/, `tokenHex for ${purchaseId} must be non-empty lowercase hex`);
  assert.ok(tokenHex.length >= 32, `tokenHex for ${purchaseId} must represent the token bytes`);

  const statusView = await world.service.status(world.accountId, purchaseId, token);
  const approvalUrl = statusView?.approvalUrl;
  assert.equal(typeof approvalUrl, 'string', `approvalUrl for ${purchaseId} must be a string while waiting for approval`);
  assert.ok(approvalUrl.length > 0, `approvalUrl for ${purchaseId} must be non-empty`);
  const hashIndex = approvalUrl.indexOf('#t=');
  assert.ok(hashIndex >= 0, `approvalUrl for ${purchaseId} must contain "#t="`);

  const fragment = approvalUrl.slice(hashIndex);
  assert.ok(fragment.length > 3, `fragment for ${purchaseId} must include the token value`);

  const portalPath = new URL(approvalUrl).pathname;
  assert.ok(portalPath.includes(PORTAL_PATH_PREFIX), `portalPath for ${purchaseId} must include ${PORTAL_PATH_PREFIX}`);

  return Object.freeze({ purchaseId, token, tokenHex, approvalUrl, fragment, portalPath, status: statusView.operation?.status ?? null });
}

/** Check that a captured secret record has all four forms populated and non-empty. */
export function assertCompleteSecrets(secret) {
  assert.ok(secret && typeof secret === 'object', 'secret record must be an object');
  for (const form of ALL_FORMS) {
    assert.equal(typeof secret[form], 'string', `secret.${form} must be a string`);
    assert.ok(secret[form].length > 0, `secret.${form} must be non-empty`);
  }
  assert.ok(secret.approvalUrl.includes('#t='), 'secret.approvalUrl must contain #t=');
  assert.ok(secret.fragment.startsWith('#t='), 'secret.fragment must start with #t=');
  assert.match(secret.tokenHex, /^[0-9a-f]+$/, 'secret.tokenHex must be lowercase hex');
}

/** Serialize an arbitrary value (including Errors, cause chains and own properties) for leak scanning. */
function serializeSurface(label, value, out, keyFindings, { checkApprovalUrlKey, seen = new WeakSet(), path = label }) {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    out.push({ path, text: value });
    return;
  }
  if (typeof value !== 'object' && typeof value !== 'function') {
    out.push({ path, text: String(value) });
    return;
  }
  if (seen.has(value)) return;
  seen.add(value);

  if (value instanceof Error) {
    out.push({ path: `${path}.message`, text: String(value.message ?? '') });
    if (value.stack) out.push({ path: `${path}.stack`, text: String(value.stack) });
    if (value.cause !== undefined) {
      serializeSurface(`${path}.cause`, value.cause, out, keyFindings, { checkApprovalUrlKey, seen, path: `${path}.cause` });
    }
  }

  // util.inspect form catches non-enumerable properties and getters.
  try {
    out.push({ path: `${path}[inspect]`, text: inspect(value, { depth: 8, showHidden: true, breakLength: Infinity }) });
  } catch (error) {
    out.push({ path: `${path}[inspect-error]`, text: String(error) });
  }

  // JSON form catches toJSON output and enumerable data properties.
  try {
    const json = JSON.stringify(value);
    if (typeof json === 'string') out.push({ path: `${path}[json]`, text: json });
  } catch { /* circular or BigInt; inspect and own-key walk already cover it */ }

  // Walk own property names (including non-enumerable) to detect approvalUrl keys and nested values.
  let keys = [];
  try {
    keys = Reflect.ownKeys(value);
  } catch { /* proxy or revoked object */ }
  for (const key of keys) {
    const keyStr = String(key);
    if (checkApprovalUrlKey && keyStr === 'approvalUrl') {
      keyFindings.push({ kind: 'approvalUrl-key', path: `${path}.${keyStr}` });
    }
    let desc;
    try { desc = Object.getOwnPropertyDescriptor(value, key); } catch { continue; }
    if (!desc) continue;
    if ('value' in desc) {
      serializeSurface(`${path}.${keyStr}`, desc.value, out, keyFindings, { checkApprovalUrlKey, seen, path: `${path}.${keyStr}` });
    }
  }
}

/**
 * Scan every supplied surface (tool answers in both content and structuredContent forms, views, refusals,
 * errors, stdout, stderr and console output) for any of the specified secret forms, any `approvalUrl` member
 * at any depth, and the portal path prefix.
 * Returns an array of leak descriptors (empty array means clean).
 */
export function scanForLeaks(surfaces, secrets, {
  forms = ALL_FORMS,
  checkApprovalUrlKey = true,
  checkPortalPath = true,
} = {}) {
  const texts = [];
  const findings = [];
  for (const [label, value] of Object.entries(surfaces ?? {})) {
    serializeSurface(label, value, texts, findings, { checkApprovalUrlKey, path: label });
  }
  const activeForms = new Set(forms);
  for (const secret of secrets ?? []) {
    for (const form of activeForms) {
      const needle = secret?.[form];
      if (typeof needle !== 'string' || !needle.length) continue;
      const needleLower = form === 'tokenHex' ? needle.toLowerCase() : null;
      for (const { path, text } of texts) {
        const hit = needleLower ? text.toLowerCase().includes(needleLower) : text.includes(needle);
        if (hit) findings.push({ kind: 'secret', form, purchaseId: secret.purchaseId, path });
      }
    }
    if (checkPortalPath) {
      const portalNeedle = secret?.portalPath || PORTAL_PATH_PREFIX;
      for (const { path, text } of texts) {
        if (text.includes(portalNeedle) || text.includes(PORTAL_PATH_PREFIX)) {
          findings.push({ kind: 'portal-path', purchaseId: secret.purchaseId, path });
        }
      }
    }
  }
  return findings;
}

/** Assert zero leaks across every recorded surface and output stream. */
export function assertNoLeaks(surfaces, secrets, options) {
  const leaks = scanForLeaks(surfaces, secrets, options);
  assert.deepEqual(leaks, [], `unexpected capability leaks detected: ${JSON.stringify(leaks, null, 2)}`);
}

/**
 * Create a full tool-boundary world: real pay-world buyer behind createBuyerServer and a live MCP Client
 * over InMemoryTransport, with stdout/stderr/console capture and independent secret extraction whenever
 * an approval page opens. Always call close() (or use withToolBoundaryWorld) to guarantee teardown.
 */
export async function createToolBoundaryWorld(t, { template = null, answer, ...payOpts } = {}) {
  const capture = createOutputCapture();
  const capturedSecrets = new Map();
  const toolCalls = [];
  const pendingCaptures = [];
  let closed = false;
  let world = null;
  let anchored = null;
  let server = null;
  let client = null;

  const close = async () => {
    if (closed) return;
    closed = true;
    const errors = [];
    const step = async fn => { try { await fn(); } catch (err) { errors.push(err); } };
    await Promise.allSettled(pendingCaptures);
    await step(() => client?.close());
    await step(() => server?.close());
    await step(() => world?.close());
    capture.restore();
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'tool-boundary cleanup failed');
  };

  t.after(() => close());

  try {
    const wrappedAnswer = async (page, w) => {
      // Capture secrets independently while the purchase is genuinely waiting for approval
      // (both Approval 1 in agreement_pending and Approval 2 in awaiting_approval).
      const op = w.newest();
      if (op && ['agreement_pending', 'awaiting_approval'].includes(op.status)) {
        const job = capturePurchaseSecrets(w, op.id).then(secret => {
          const prev = capturedSecrets.get(op.id);
          if (prev) {
            for (const form of ALL_FORMS) assert.equal(secret[form], prev[form], `${op.id} ${form} must remain stable across approvals`);
          }
          capturedSecrets.set(op.id, secret);
          return secret;
        });
        pendingCaptures.push(job);
        await job;
      }
      if (answer) return answer(page, w);
      return 'approve';
    };

    if (template) {
      const opened = await openFromTemplate(t, template, { ...payOpts, answer: wrappedAnswer });
      world = opened.world;
      anchored = opened.anchored;
      // Also capture the template purchase's secrets while it is awaiting_approval.
      if (anchored?.id && !capturedSecrets.has(anchored.id)) {
        capturedSecrets.set(anchored.id, await capturePurchaseSecrets(world, anchored.id));
      }
    } else {
      world = await createPayWorld(t, { ...payOpts, answer: wrappedAnswer });
    }

    const directoryClient = { search: async () => ({ listings: [], total: 0, cursor: null }) };
    const projectListing = async () => ({ verified: false, purchasable: false, fundedPurchaseAvailable: false });
    server = createBuyerServer({
      buyer: world.buyer,
      directoryClient,
      getListing: world.options.getListing,
      projectListing,
    });
    const [host, peer] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'tool-boundary-test', version: '1' });
    await server.connect(host);
    await client.connect(peer);
  } catch (error) {
    await close();
    throw error;
  }

  const callTool = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    let parsedText = null;
    try {
      if (typeof result?.content?.[0]?.text === 'string') parsedText = JSON.parse(result.content[0].text);
    } catch { /* non-JSON text is still scanned raw */ }
    const record = { name, args, result, parsedText };
    toolCalls.push(record);
    return record;
  };

  const scanAll = (extraSurfaces = {}, options = {}) => {
    const surfaces = {
      ...capture.snapshot(),
      ...Object.fromEntries(toolCalls.map((call, idx) => [`tool.${idx}.${call.name}`, {
        isError: call.result.isError ?? false,
        content: call.result.content,
        structuredContent: call.result.structuredContent,
        parsedText: call.parsedText,
      }])),
      ...extraSurfaces,
    };
    const secrets = [...capturedSecrets.values()];
    assertNoLeaks(surfaces, secrets, options);
    return { surfaces, secrets };
  };

  return {
    world,
    anchored,
    server,
    client,
    capture,
    capturedSecrets,
    toolCalls,
    callTool,
    buyTool: args => callTool('dacs_buy', args ?? world.requestOf()),
    statusTool: args => callTool('dacs_purchase_status', args),
    captureSecrets: async id => {
      const secret = await capturePurchaseSecrets(world, id);
      capturedSecrets.set(id, secret);
      return secret;
    },
    scanAll,
    isClosed: () => closed,
    close,
  };
}

/**
 * Run `fn(ctx)` inside a fresh tool-boundary world and guarantee close() runs on every path,
 * including when `fn` throws.
 */
export async function withToolBoundaryWorld(t, opts, fn) {
  const ctx = await createToolBoundaryWorld(t, opts);
  try {
    return await fn(ctx);
  } finally {
    await ctx.close();
  }
}
