// Outside text in log lines and in the two operator commands. The scan's controls edit the source in memory only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createAuthorizationServer } from '../src/auth/authorization-server.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { formatOpsHealth } from '../src/ops/health.mjs';
import { operatorLinesText, operatorListText } from '../src/ops/output-text.mjs';
import { formatTimeline, formatTimelineSource, MAX_TIMELINE_LOG_BYTES } from '../src/ops/purchase-timeline.mjs';
import { displayText } from '../src/util/display-text.mjs';
import { createLogger } from '../src/util/log.mjs';
import { LOG_ENTRIES_MAX, LOG_EVENT_FIELDS, LOG_NOT_LOGGED, LOG_STRING_MAX, scrubFields } from '../src/util/log-scrub.mjs';
import { PURCHASE_STEP_FIELDS, createPurchaseStepLog } from '../src/util/purchase-step-log.mjs';
import { startHarness, CALLBACK_URL } from './helpers/harness.mjs';
import { canary, HOSTILE, KINDS, RAW, freshFetch } from './helpers/hostile-text.mjs';
import { DYNAMIC_LOG_CALLS, LINE_EVENT_ALIASES, LOGGER_HANDOFFS, PACKAGE_EVENTS, checkLine, scanLogCalls } from './helpers/log-call-scan.mjs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const lineOf = (file, text) => read(file).split(text)[0].split('\n').length;
function recorder() {
  const lines = [];
  return { lines, logger: createLogger({ level: 'debug', sink: line => lines.push(line) }) };
}

const app = 'src/app.mjs', authz = 'src/auth/authorization-server.mjs', switchOn = 'src/sdk/switch-on.mjs', recovery = 'src/sdk/purchase-recovery.mjs';
const anchor = '  const purchaseSteps = createPurchaseStepLog({ logger });\n';
// Lines that no fixture runs, each on its own line after the anchor.
const added = [
  "  const unrun = (eventName, sellerText) => logger.info(eventName, { detail: sellerText });",
  '  const log = logger;',
  '  const audit = createLogger({ level: config.logLevel });',
  '  const noteAudit = (eventName, sellerText) => audit.info(eventName, { detail: sellerText });',
  "  const noteEvent = (sellerText) => audit.info('audit_note', { detail: sellerText });",
  '  JSON.stringify(audit);',
  "  const spreadNote = (sellerText) => audit.info('audit_note', { ...sellerText });",
  "  const keyNote = (sellerText) => audit.info('audit_note', { [sellerText]: 1 });",
  "  const objectNote = (sellerText) => audit.info('audit_note', sellerText);",
  "  const aliasNote = () => audit.info('server_error', {});",
];
const at = line => 'log-call:' + app + ':' + (lineOf(app, anchor) + 1 + line);
const providers = "for (const event of ['grant.error', 'authorization.error', 'server_error'])";
const secondCall = 'return createPurchaseService({ ...shared, ...options, verifier: atStartup.verifier, protocol });';
const offline = 'scripts/off-surface.mjs', loadLog = "const { createLogger } = await load('src/util/log.mjs');";
const edits = [
  { file: offline, find: loadLog, replace: loadLog + "\nconst audit = createLogger(); audit.warn('tool_error', { unexpected: true });" },
  { file: app, find: 'const entry = { operationId: args.operationId, cause:', replace: 'const entry = { note: 1, operationId: args.operationId, cause:' },
  { file: app, find: anchor, replace: anchor + added.join('\n') + '\n' },
  { file: 'src/portal/routes.mjs', find: "logger.error('portal_error', { path: req.route.path, message: 'portal_internal_error' });", replace: "logger.error('portal_error', { path: req.route.path, message: 'portal_internal_error', detail: req.body });" },
  { file: authz, find: providers, replace: providers.replace("'server_error'", "'server_error', 'interaction.ended'") },
  { file: switchOn, find: secondCall, replace: secondCall.replace('createPurchaseService(', 'renamedPurchaseService(') },
];
const fields = { ...LOG_EVENT_FIELDS, purchase_step: [...LOG_EVENT_FIELDS.purchase_step, 'detail'], buyer_funds_read_failed: ['kind', 'errorCode', 'detail'] };
for (const event of ['listening', 'shutdown', 'shutdown_error']) delete fields[event];
const shipped = scanLogCalls(), broken = scanLogCalls({ edits, fields });
const unlisted = scanLogCalls({ calls: [], aliases: { 'grant.error': 'oauth_error' }, handoffs: LOGGER_HANDOFFS.slice(0, -1),
  packageEvents: { '@kynesyslabs/dacs-client': PACKAGE_EVENTS['@kynesyslabs/dacs-client'].slice(0, -1) } });
const reported = new Set();
/** The changed source reports each of `ids`, and the shipped source reports none. */
function reports(...ids) {
  assert.deepEqual(shipped.problems, []);
  for (const id of ids) {
    assert.ok(broken.problems.includes(id), id + '\n' + broken.problems.join('\n'));
    reported.add(id);
  }
}

test('every log call in the source has an event row and a declared field list', () => {
  assert.deepEqual([...shipped.found.keys()].sort(), Object.keys(LOG_EVENT_FIELDS).sort());
  reports('log:purchase_restart_delivery_failed#note', 'log:portal_error#detail', 'log:purchase_step#detail has no call', 'log:listening', 'log:listening#host', 'log:listening#port', 'log:listening#mcp', 'log:listening#authMode',
    'log:shutdown', 'log:shutdown#signal', 'log:shutdown_error', 'log:shutdown_error#message',
    'log:buyer_funds_read_failed#message', 'log:buyer_funds_read_failed#detail has no call');
});

test('a log call whose event is not a string literal fails the scan unless it names its events', () => {
  const step = 'src/util/purchase-step-log.mjs';
  for (const [file, text, reason] of [[recovery, 'logger.warn(error.code', 'nonliteral-event'], [recovery, "'purchase_recovery_readback', result", 'nonliteral-fields'], [step, "logger?.debug('purchase_step'", 'nonliteral-fields']]) {
    const id = 'log-call:' + file + ':' + lineOf(file, text) + '#' + reason;
    assert.ok(unlisted.problems.includes(id), id + '\n' + unlisted.problems.join('\n'));
  }
  assert.equal(DYNAMIC_LOG_CALLS.length, 3);
});

test('an unrun log call with a computed event and a hostile field fails the inventory', () => {
  reports(at(0) + '#nonliteral-event', at(6) + '#spread', at(7) + '#computed-key', at(8) + '#nonliteral-fields');
});

test('the offline script logger uses the same event fields as static imports', () => {
  reports('log:tool_error#unexpected');
});

test('a logger that is aliased fails the scan', () => {
  reports(at(1) + '#logger-use');
});

test('a logger created under any other name has its calls scanned even when no fixture runs them', () => {
  reports(at(3) + '#nonliteral-event', 'log:audit_note#detail', 'log:audit_note');
});

test('a logger handed to a function the scan cannot resolve fails the inventory', () => {
  reports(at(5) + '#unresolved-binding');
});

test('the provider event names in the source equal the alias table and no other call uses them', () => {
  const line = 'log-call:' + authz + ':' + lineOf(authz, providers) + '#provider-event';
  reports(line, at(9) + '#alias-collision', 'log:server_error');
  assert.ok(unlisted.problems.includes(line));
});

test('the listed logger handoffs are current, and a package log event that is not listed fails', () => {
  reports('stale-logger-handoff:' + switchOn + '#' + secondCall.slice('return '.length, -1), 'log-call:' + switchOn + ':' + lineOf(switchOn, secondCall) + '#unresolved-binding');
  assert.ok(unlisted.problems.includes('log-call:@kynesyslabs/dacs-client#delivery_deadline_sweep_failed'));
  assert.ok(unlisted.problems.some(id => id.startsWith('log-call:' + app) && id.endsWith('#unresolved-binding')));
  // Every problem of the changed source belongs to a case above.
  assert.deepEqual(broken.problems.filter(id => !reported.has(id)), []);
});

test('an event and a field that a line does not declare are refused when the line is read', () => {
  const line = more => JSON.stringify({ at: new Date(0).toISOString(), level: 'info', event: 'shutdown', ...more });
  assert.equal(checkLine(line({ signal: 'SIGTERM' })), 'shutdown');
  assert.equal(checkLine(line({ event: 'recovery_unreadable', operationId: 'x' })), 'code');
  assert.equal(checkLine(line({ event: 'buyer_funds_read_failed', message: 'x' })), 'buyer_funds_read_failed');
  const event = 'agreement_create_error', fields = { path: '/purchase', code: 'server_error', message: 'detail' };
  const creation = { event, ...scrubFields(fields, event) };
  assert.deepEqual(creation, { event, path: fields.path, cause: fields.code });
  assert.equal(checkLine(line(creation)), event);
  assert.throws(() => checkLine(line({ ...creation, message: fields.message })), { message: /log-line:undeclared-member:agreement_create_error#message/ });
  assert.throws(() => checkLine(line({ event: 'other' })), { message: /log-line:no-row:other/ });
  assert.throws(() => checkLine(line({ detail: 1 })), { message: /log-line:undeclared-member:shutdown#detail/ });
  assert.throws(() => checkLine(line({ event: 'buyer_funds_read_failed', operationId: 'x' })), { message: /log-line:undeclared-member:buyer_funds_read_failed#operationId/ });
  assert.throws(() => checkLine(line({ signal: '\u202e' })), { message: /log-line:raw-character/ });
});

test('the package scan checks event names and fields on direct and property logger calls', t => {
  const packageRoot = mkdtempSync(join(tmpdir(), 'log-calls-'));
  t.after(() => rmSync(packageRoot, { recursive: true, force: true }));
  const src = join(packageRoot, '@kynesyslabs/dacs-client', 'src');
  mkdirSync(src, { recursive: true, mode: 0o700 });
  // Source for the parser only.
  writeFileSync(join(src, 'calls.mjs'), `
    logger.warn('buyer_funds_read_failed', { kind, errorCode, message });
    logger?.warn('payment_close_unresolved', { operationId, errorCode });
    opts.logger?.warn('delivery_deadline_purchase_check_failed', { operationId, extra });
    this.logger.warn('delivery_deadline_sweep_failed');
    opts.otherLogger.warn('unrelated');
    'logger'.warn('literal_receiver');
    logger.child('child_context');
  `);
  assert.deepEqual(scanLogCalls({ packageRoot }).problems, ['log:delivery_deadline_purchase_check_failed#extra']);
});

test('client warnings log the fields of each funds and deadline check', () => {
  const { lines, logger } = recorder();
  const fields = { operationId: 'operation', kind: 'read', errorCode: null, message: 'line\nbreak', extra: 'other' };
  for (const [event, expected] of [
    ['buyer_funds_read_failed', { kind: 'read', errorCode: null, message: 'line\\u{A}break' }],
    ['payment_close_unresolved', { operationId: 'operation', errorCode: null }],
    ['delivery_deadline_purchase_check_failed', { operationId: 'operation' }],
    ['delivery_deadline_sweep_failed', {}],
  ]) {
    logger.warn(event, fields);
    const text = lines.at(-1);
    assert.equal(checkLine(text), event);
    const entry = JSON.parse(text);
    assert.deepEqual(entry, { at: entry.at, level: 'warn', event, ...expected });
  }
});

/** `value` as a line may hold it: escaped, cut at the limit and marked. */
function checkText(value, kind) {
  assert.equal(value, displayText(HOSTILE[kind], LOG_STRING_MAX));
  assert.doesNotMatch(value, RAW);
  assert.ok(value.includes(canary) && value.length <= LOG_STRING_MAX + 1);
  if (kind === 'oversized') assert.ok(value.endsWith('…') && value.length === LOG_STRING_MAX + 1);
  if (kind === 'control') assert.ok(value.startsWith('\\u{A}\\u{202E}'));
}

test('every kind of outside text in every declared log field is escaped, cut and kept inside its field', () => {
  const { lines, logger } = recorder();
  for (const [event, keys] of Object.entries(LOG_EVENT_FIELDS)) for (const kind of KINDS) {
    const text = HOSTILE[kind], values = Object.fromEntries(keys.filter(key => key !== 'event').map(key => [key, text]));
    logger.error(event, { ...values, [text]: text, detail: text, nested: HOSTILE.nested });
    const line = lines.at(-1);
    assert.equal(checkLine(line, { canary }), event);
    const { at: time, level, event: name, ...members } = JSON.parse(line);
    assert.ok(Date.parse(time) && level === 'error' && name === event);
    const printed = keys.filter(key => key !== 'event').map(key =>
      key === 'code' ? 'cause' : event === 'tp1_startup_binding_refused' && key === 'cause' ? 'startupCause' : key);
    assert.deepEqual(Object.keys(members), printed, event);
    for (const [key, value] of Object.entries(members)) {
      if (key === 'errorCode') assert.equal(value, LOG_NOT_LOGGED);
      else checkText(value, kind);
    }
  }
  logger.error(HOSTILE.control, { message: HOSTILE.instruction });
  assert.deepEqual(Object.keys(JSON.parse(lines.at(-1))), ['at', 'level', 'event', 'fields']);
  assert.doesNotMatch(lines.at(-1), RAW);
  // A nested object is read only through its listed keys, and an accessor is never called.
  const step = { step: HOSTILE.control, phase: { [canary]: canary }, [canary]: canary, get action() { return assert.fail('accessor called'); } };
  assert.deepEqual(scrubFields({ purchaseId: 'x', jobId: () => 1, steps: [step, canary, HOSTILE.nested] }, 'purchase_timeline'),
    { purchaseId: 'x', jobId: LOG_NOT_LOGGED, steps: [{ step: '\\u{A}\\u{202E}' + canary, phase: LOG_NOT_LOGGED, action: LOG_NOT_LOGGED }, canary, {}] });
  for (const code of [null, -32000, 'ECONNREFUSED', 'agreement_handoff_issued']) assert.deepEqual(scrubFields({ errorCode: code }, 'payment_close_unresolved'), { errorCode: code });
  for (const code of ['0x' + 'a'.repeat(64), 'a'.repeat(64), 'two words', ['listed'], true]) assert.deepEqual(scrubFields({ errorCode: code }, 'payment_close_unresolved'), { errorCode: LOG_NOT_LOGGED });
  assert.deepEqual(scrubFields({ message: HOSTILE.nested }, 'tool_error'), { message: LOG_NOT_LOGGED });
  assert.deepEqual(scrubFields({ scopes: [[[[[canary]]]]] }, 'mcp_tool'), { scopes: [[[[LOG_NOT_LOGGED]]]] });
  for (const none of [undefined, null, canary, [canary]]) assert.deepEqual(scrubFields(none, 'tool_error'), {});
  // The step log itself drops a member that is not a step's, before it buffers the step or calls any logger.
  const handed = [], keep = (_, fields) => handed.push(fields), steps = createPurchaseStepLog({ logger: { info: keep, debug: keep } });
  steps.record({ purchaseId: 'TEST-purchase', jobId: 'TEST-job', timestampMs: 1, step: 'sign', phase: 'complete', signature: canary, [canary]: 1 });
  steps.close();
  assert.equal(handed.length, 2);
  assert.ok(!JSON.stringify(handed).includes(canary), JSON.stringify(handed));
});

test('a real OAuth error line from the running server is matched to its row and its description is checked', async t => {
  const h = await startHarness();
  t.after(() => h.close());
  const metadata = await (await freshFetch(h.origin + '/oauth/.well-known/openid-configuration')).json();
  const registration = await freshFetch(metadata.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [CALLBACK_URL], token_endpoint_auth_method: 'none', client_name: HOSTILE.instruction }) });
  assert.equal(registration.status, 201);
  const { client_id: id } = await registration.json();
  const ask = async run => {
    h.logs.length = 0;
    await (await run()).body?.cancel();
    const rows = h.logs.map(line => ({ row: checkLine(line, { canary }), line: JSON.parse(line) })).filter(({ row }) => row === 'oauth_error');
    assert.equal(rows.length, 1);
    const [{ line }] = rows;
    assert.deepEqual(Object.keys(line), ['at', 'level', 'event', 'error', 'description', 'client']);
    assert.equal(line.client, 'registered');
    return line.event;
  };
  const authorization = new URL(metadata.authorization_endpoint);
  authorization.search = new URLSearchParams({ client_id: id, redirect_uri: CALLBACK_URL, response_type: 'code' });
  assert.equal(await ask(() => freshFetch(authorization, { redirect: 'manual' })), 'authorization.error');
  assert.equal(await ask(() => freshFetch(metadata.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: id, code: 'TEST-never-issued', redirect_uri: CALLBACK_URL, code_verifier: 'a'.repeat(43) }) })), 'grant.error');
  // An outside path and an outside error message reach a line only inside their own field.
  h.logs.length = 0;
  await (await freshFetch(h.origin + '/portal/' + encodeURIComponent(HOSTILE.control))).body?.cancel();
  const request = JSON.parse(h.logs.find(line => checkLine(line, { canary }) === 'http'));
  assert.ok(request.path.includes(canary));

  const { lines, logger } = recorder(), db = openDatabase(':memory:');
  t.after(() => db.close());
  const { provider } = await createAuthorizationServer({ db, logger, accounts: { getAccount: () => undefined, listWallets: () => [] },
    config: { mcpUrl: h.origin + '/mcp', builtinIssuer: h.origin, publicOrigin: h.origin, cookieKeys: ['test-cookie-key'], trustProxy: false, accessTokenTtlSeconds: 600,
      cimdAllowedHosts: [], allowedRedirectOrigins: [], allowLoopbackRedirects: false } });
  for (const event of Object.keys(LINE_EVENT_ALIASES)) for (const kind of KINDS) {
    provider.emit(event, { oidc: { client: { clientId: id } } }, { error: 'invalid_request', error_description: HOSTILE[kind] });
    const line = lines.at(-1), { description, ...others } = JSON.parse(line);
    assert.equal(checkLine(line, { canary }), 'oauth_error');
    assert.throws(() => checkLine(line, { aliases: {} }), { message: new RegExp('log-line:no-row:' + event) });
    assert.equal(others.event, event);
    assert.ok(!JSON.stringify(others).includes(canary));
    // The hook itself keeps the first 200 characters.
    assert.equal(description, displayText(HOSTILE[kind].slice(0, 200)));
    assert.doesNotMatch(description, RAW);
  }
  provider.emit('server_error', {}, { message: '\u202e'.repeat(200) });
  assert.equal(JSON.parse(lines.at(-1)).description, '\\u{202E}'.repeat(25) + '…');
  assert.equal(lines.length, 3 * KINDS.length + 1);
});

test('a request error that no route answered is printed as one escaped and cut line, with its status and page unchanged', async t => {
  // Express prints request errors unless the app was created for tests.
  const { NODE_ENV } = process.env;
  process.env.NODE_ENV = 'production';
  let h;
  try { h = await startHarness(); } finally { if (NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = NODE_ENV; }
  t.after(() => h.close());
  const print = t.mock.method(console, 'error', () => {}), json = 'application/json', view = '/portal/api/purchase/x/view';
  for (const [path, type, body, status, page] of [
    [view, json, '\u001b]0;' + canary + '\u0007\u202e', 400, 'Bad Request'], [view, json, '\n', 400, 'Bad Request'], [view, json + ';charset="\u0085' + canary + '"', '{}', 415, 'Unsupported Media Type'],
    [view, json, JSON.stringify('x'.repeat(70_000)), 413, 'Payload Too Large'], ['/portal/purchase/%zz' + canary.padEnd(6000, 'x'), null, null, 400, 'Bad Request'], ['/portal/assets/..%2f' + canary, null, null, 403, 'Forbidden'],
  ]) {
    print.mock.resetCalls();
    const response = await freshFetch(h.origin + path, body === null ? {} : { method: 'POST', headers: { 'content-type': type }, body });
    assert.equal(response.status, status, path.slice(0, 60));
    assert.ok((await response.text()).includes('<pre>' + page + '</pre>'), page);
    // Express prints after it has answered.
    for (const end = Date.now() + 10_000; !print.mock.callCount() && Date.now() < end;) await new Promise(setImmediate);
    const lines = print.mock.calls.map(call => call.arguments);
    assert.deepEqual(lines.map(line => line.length), [1], path.slice(0, 60));
    const [[line]] = lines;
    assert.doesNotMatch(line, RAW);
    assert.match(line, /^\w*Error: /);
    assert.ok(line.length <= 2001, String(line.length));
    if (path.length > 6000) assert.ok(line.includes(canary) && line.endsWith('…'));
  }
});

/** An app whose routes throw the errors of `thrown`, one path each, in the given environment, and what it prints. */
async function throwing(t, env, thrown) {
  const { NODE_ENV } = process.env, portal = () => Object.entries(thrown).reduce((router, [name, make]) => router.get('/TEST/' + name, () => { throw make(); }), express.Router());
  process.env.NODE_ENV = env;
  let h;
  try { h = await startHarness({ appOptions: { routerFactories: { portal: options => Object.assign(portal(options), { drainPurchasePolls: async () => {} }), agreementCreate: () => express.Router(), evidence: () => express.Router() } } }); }
  finally { if (NODE_ENV === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = NODE_ENV; }
  t.after(() => h.close());
  const print = t.mock.method(console, 'error', () => {});
  return async name => {
    print.mock.resetCalls();
    const response = await freshFetch(h.origin + '/TEST/' + name), html = await response.text();
    for (const end = Date.now() + 10_000; !print.mock.callCount() && Date.now() < end;) await new Promise(setImmediate);
    assert.equal(print.mock.callCount(), 1, name);
    return { status: response.status, allow: response.headers.get('allow'), page: /<pre>([^]*)<\/pre>/.exec(html)[1], line: print.mock.calls[0].arguments[0] };
  };
}
const refuseRead = () => { throw new Error(HOSTILE.control); };
const ODD = {
  frozen: () => Object.freeze(Object.assign(new Error(HOSTILE.control), { status: 418, headers: { allow: 'GET' } })),
  'fixed-stack': () => Object.defineProperty(new Error('TEST'), 'stack', { value: HOSTILE.control, writable: false }),
  'refusing-stack': () => Object.defineProperty(new Error(HOSTILE.control), 'stack', { get: refuseRead }),
  'refusing-status': () => Object.defineProperty(Object.assign(new Error('TEST'), { stack: HOSTILE.control }), 'status', { get: refuseRead }),
  'refusing-headers': () => Object.assign(new Error('TEST'), { stack: HOSTILE.control, headers: { get allow() { return refuseRead(); } } }),
  'empty-stack': () => Object.assign(new Error(HOSTILE.control), { stack: '' }),
  'odd-stack': () => Object.assign(new Error('TEST'), { stack: { toString: refuseRead } }),
  bare: () => Object.assign(Object.create(null), { message: HOSTILE.control, status: 409 }),
  revoked: () => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy; },
  symbol: () => Symbol(HOSTILE.control), text: () => HOSTILE.control, number: () => 5,
};

test('a frozen or odd error is answered with its status and printed as one bounded line', async t => {
  const ask = await throwing(t, 'production', ODD), cleaned = displayText(HOSTILE.control);
  const status = { frozen: 418, bare: 409 }, page = { 418: 'I&#' + '39;m a Teapot', 409: 'Conflict', 500: 'Internal Server Error' };
  const line = { 'refusing-stack': 'Error', 'empty-stack': 'Error', 'odd-stack': 'Error', bare: 'Error', revoked: 'Error', symbol: 'Symbol(' + cleaned + ')', number: '5' };
  for (const name of Object.keys(ODD)) {
    const answer = await ask(name);
    assert.deepEqual([answer.status, answer.page, answer.allow], [status[name] ?? 500, page[status[name] ?? 500], name === 'frozen' ? 'GET' : null], name);
    if (name === 'frozen') assert.ok(answer.line.startsWith('Error: ' + cleaned), answer.line); else assert.equal(answer.line, line[name] ?? cleaned, name);
    assert.doesNotMatch(answer.line, RAW, name);
  }
});

test('the error page outside production shows the printed line and nothing else of the error', async t => {
  const ask = await throwing(t, 'development', { control: () => Object.assign(new Error(HOSTILE.control), { status: 418 }), markup: () => new Error(HOSTILE.markup), long: () => new Error(HOSTILE.long), bare: ODD.bare });
  const shown = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#' + '39;').replaceAll('  ', ' &nbsp;');
  for (const name of ['control', 'markup', 'long', 'bare']) {
    const { page, line } = await ask(name);
    assert.equal(page, shown(line), name);
    assert.ok(!page.includes('<') && !RAW.test(page) && line.length <= 2001, name);
    assert.equal(line.includes(canary), name !== 'bare', name);
  }
});

test('only the listed files write to the terminal themselves', () => {
  const found = {};
  for (const folder of ['src', 'bin']) for (const name of readdirSync(new URL('../' + folder, import.meta.url), { recursive: true }).filter(name => name.endsWith('.mjs'))) {
    const writes = read(folder + '/' + name).match(/\bconsole\s*[.[]|\bprocess\s*\.\s*std(?:out|err)\b/g);
    if (writes) found[folder + '/' + name] = writes.length;
  }
  // The logger's one line, a refused setting, a directory warning, the health report, the v4 order check and the offline tester's words about its own run.
  assert.deepEqual(found, { 'src/util/log.mjs': 1, 'bin/dacs-chatgpt-plugin.mjs': 2, 'bin/dacs-ops-health.mjs': 4, 'bin/dacs-check-v4-orders.mjs': 3, 'bin/dacs-chatgpt-offline-test.mjs': 8 });
});

test('the start script prints a fixed directory warning, matches server log rows and escapes and cuts the close error', t => {
  const posix = process.platform !== 'win32';
  const dataDir = mkdtempSync(join(tmpdir(), posix ? HOSTILE.control : canary));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  if (posix) chmodSync(dataDir, 0o755);
  const script = fileURLToPath(new URL('./helpers/output-server.mjs', import.meta.url));
  for (const kind of KINDS) {
    const child = spawnSync(process.execPath, ['--no-warnings', script, kind, dataDir], { encoding: 'utf8', timeout: 30_000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const lines = child.stderr.trim().split('\n');
    if (posix) {
      const warning = lines.shift();
      assert.equal(warning, 'DACS_DATA_DIR allows group or other access. Recommended mode is 0700.');
      assert.doesNotMatch(warning, RAW);
    }
    assert.deepEqual(lines.map(line => checkLine(line, { canary })), ['listening', 'shutdown', 'shutdown_error']);
    const [listening, shutdown, failed] = lines.map(line => JSON.parse(line));
    assert.deepEqual(Object.keys(listening), ['at', 'level', 'event', 'host', 'port', 'mcp', 'authMode']);
    assert.equal(shutdown.signal, 'SIGTERM');
    assert.deepEqual(Object.keys(failed), ['at', 'level', 'event', 'message']);
    checkText(failed.message, kind);
  }
});

const refuse = name => () => assert.fail(name);
/** Counts every way of reading `target`. */
function counted(target) {
  const reads = { descriptors: 0, values: 0 };
  let lengths = 0;
  return { reads, lengths: () => lengths, proxy: new Proxy(target, {
    ownKeys: refuse('ownKeys'), has: refuse('has'),
    getOwnPropertyDescriptor(value, key) { if (key === 'length') lengths++; else reads.descriptors++; return Reflect.getOwnPropertyDescriptor(value, key); },
    get(value, key) { if (key !== 'length') reads.values++; return Reflect.get(value, key); },
  }) };
}

test('one log line holds a limited number of values, however its lists are nested', () => {
  const nest = (depth, width) => Array.from({ length: width }, () => depth ? nest(depth - 1, width) : canary);
  const count = value => Array.isArray(value) ? value.reduce((sum, item) => sum + 1 + count(item), 0) : 0;
  const deep = scrubFields({ scopes: nest(2, 128) }, 'mcp_tool').scopes;
  assert.ok(count(deep) > 4000 && count(deep) <= 4096 + 3, String(count(deep)));
  assert.deepEqual([deep.at(-1), deep.at(-2).at(-1)], ['…', '…']);
  // The same list in many places is read only until the line is full.
  const list = counted(Array(128).fill('x'));
  scrubFields({ scopes: Array(128).fill(Array(128).fill(list.proxy)) }, 'mcp_tool');
  assert.ok(list.reads.descriptors + list.lengths() <= 4096, String(list.reads.descriptors));
  // A full buffer of whole steps fits.
  const step = Object.fromEntries(PURCHASE_STEP_FIELDS.map(key => [key, 'x'])), { steps } = scrubFields({ steps: Array(LOG_ENTRIES_MAX).fill(step) }, 'purchase_timeline');
  delete step.purchaseId;
  delete step.jobId;
  assert.deepEqual([steps.length, steps.at(-1)], [LOG_ENTRIES_MAX, step]);
});

test('an event that is no text is written as one marked line', () => {
  const { lines, logger } = recorder();
  for (const event of [Symbol(canary), Object.assign(Object.create(null), { [canary]: canary }), { toString: refuse('toString') }, { toString: () => 'tool_error' }, ['tool_error'], () => canary, 5, null, undefined]) {
    logger.error(event, { message: canary });
    const { at: time, ...line } = JSON.parse(lines.at(-1));
    assert.ok(Date.parse(time));
    assert.deepEqual(line, { level: 'error', event: LOG_NOT_LOGGED, fields: LOG_NOT_LOGGED });
    assert.deepEqual(scrubFields({ message: canary }, event), { fields: LOG_NOT_LOGGED });
  }
  assert.equal(lines.length, 9);
});

test('log fields are read by declared key only and never enumerated', () => {
  const many = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => ['k' + i, i]));
  const unknown = counted(many);
  assert.deepEqual(scrubFields(unknown.proxy, 'undeclared'), { fields: LOG_NOT_LOGGED });
  assert.deepEqual(unknown.reads, { descriptors: 0, values: 0 });
  const nested = counted(many);
  assert.deepEqual(scrubFields({ message: nested.proxy }, 'tool_error'), { message: LOG_NOT_LOGGED });
  assert.deepEqual(nested.reads, { descriptors: 0, values: 0 });
  const declared = counted({ ...many, method: 'GET', path: '/mcp', status: 200, ms: 1 });
  assert.deepEqual(scrubFields(declared.proxy, 'http'), { method: 'GET', path: '/mcp', status: 200, ms: 1 });
  assert.deepEqual(declared.reads, { descriptors: 4, values: 0 });
  const list = counted(Array(200_000).fill('x'));
  assert.deepEqual(scrubFields({ scopes: list.proxy }, 'mcp_tool').scopes, [...Array(LOG_ENTRIES_MAX).fill('x'), '…']);
  assert.deepEqual(list.reads, { descriptors: LOG_ENTRIES_MAX, values: 0 });
  assert.equal(list.lengths(), 1);
  const points = '😀'.repeat(5_000_000), original = String.prototype.codePointAt;
  let seen = 0;
  try {
    String.prototype.codePointAt = function (i) { if (this.length === points.length) seen++; return original.call(this, i); };
    assert.equal(scrubFields({ message: points }, 'tool_error').message, '😀'.repeat(LOG_STRING_MAX / 2) + '…');
  } finally { String.prototype.codePointAt = original; }
  assert.ok(seen <= LOG_STRING_MAX + 1, String(seen));
  // The default buffer of 100 steps stays whole through the logger and the timeline command.
  const { lines, logger } = recorder(), steps = createPurchaseStepLog({ logger: { info: logger.info, debug() {} } });
  for (let i = 0; i < 100; i++) steps.record({ purchaseId: 'TEST-purchase', timestampMs: 1000 + i, step: 'step' + i, phase: 'complete', action: HOSTILE.control, echo: canary });
  steps.close();
  assert.equal(lines.length, 1);
  assert.equal(checkLine(lines[0], { canary }), 'purchase_timeline');
  assert.deepEqual(JSON.parse(lines[0]).steps.map(row => row.step), Array.from({ length: 100 }, (_, i) => 'step' + i));
  assert.deepEqual(Object.keys(JSON.parse(lines[0]).steps[0]), ['timestampMs', 'step', 'phase', 'action']);
  assert.equal(formatTimeline(lines[0]).split('\n').length, 102);
});

test('hidden characters of every class are written as their code', () => {
  // A separator, the fillers that show as blank letters, a joiner, a variation selector and a tag character.
  const hidden = ['\u2028', '\u2029', '\u3164', '\u115f', '\uffa0', '\u034f', '\ufe0f', '\u180b', '\u{E0100}', '\u{E0049}', '\u00ad', '\u200d', '\u0007', '\u009b'];
  for (const char of hidden) assert.equal(displayText('a' + char + 'b'), 'a\\u{' + char.codePointAt(0).toString(16).toUpperCase() + '}b');
  assert.equal(displayText('é 한 😀 \u00a0'), 'é 한 😀 \u00a0');
});

const health = more => ({ healthy: false, at: 'now', purchases: [], stuck: [], legacyPublications: [], seller: { journals: null, unconfirmed: [] }, signatureAuthorityUnavailable: [], signatureFormMismatch: [], ...more });
const rows = {
  purchase: (text, timeline = []) => ({ purchaseId: text, stage: text, ageMs: 1, outcome: text, causeCode: text, lastAttemptDispatched: false, createRetirement: text, timeline }),
  event: text => ({ at: text, gapMs: 1, lane: text, stage: text, source: text }),
  stuck: (text, unresolvedWrites = [text]) => ({ purchaseId: text, stage: text, ageMs: 1, thresholdMs: 1, outcome: text, unresolvedWrites, nextExpected: text }),
  legacy: text => ({ operationId: text, status: text, nextExpected: text }),
  unconfirmed: text => ({ source: text, recordId: text, hash: text, stage: text, nextExpected: text }),
  unavailable: text => ({ source: text, recordId: text }),
  mismatch: (text, purchaseIds = [text]) => ({ hash: text, purchaseIds }),
};
const stepOf = (text, purchaseId, timestampMs = 1000) => ({ event: 'purchase_step', purchaseId, timestampMs, step: text, phase: text, artifactKind: text, action: text, stage: text, hash: text, durationMs: text });

test('every kind of outside text in operator output is escaped, cut and kept on its own line', () => {
  for (const kind of KINDS) {
    const text = HOSTILE[kind];
    const report = formatOpsHealth(health({ purchases: [rows.purchase(text, [rows.event(text)])], stuck: [rows.stuck(text)], legacyPublications: [rows.legacy(text)],
      seller: { journals: [text], unconfirmed: [rows.unconfirmed(text)] }, signatureAuthorityUnavailable: [rows.unavailable(text)], signatureFormMismatch: [rows.mismatch(text)] }));
    const lines = report.split('\n');
    assert.equal(lines.length, 10);
    assert.deepEqual(lines.map(line => line.split(' ')[0]), ['STUCK', 'purchase', '', 'stuck', 'legacy', 'seller', 'seller', 'signature', 'signature', '']);
    // A whole log line must fit in the part of the log that the command reads.
    const short = text.slice(0, 10_000), timeline = formatTimeline(JSON.stringify(stepOf(short, short)));
    assert.equal(timeline.split('\n').length, 3);
    for (const line of [...lines.slice(1, -1), timeline.split('\n')[0], timeline.split('\n')[2]]) {
      assert.doesNotMatch(line, RAW);
      assert.ok(line.includes(canary), line);
      assert.ok(line.length < 10 * LOG_STRING_MAX);
      if (kind === 'oversized') assert.ok(line.includes('…'));
      if (kind === 'control') assert.ok(line.includes('\\u{202E}'));
    }
  }
});

test('the health and timeline texts keep to 65,536 characters and their marks, their first lines included', () => {
  const limit = 65_536, mark = '…\n'.length;
  for (const width of [150, 173, 187, 196, 199, 200]) for (const at of ['now', 'n'.repeat(200)]) {
    const text = 'w'.repeat(width), rest = { purchases: Array(128).fill(rows.purchase(text)), legacyPublications: Array(128).fill(rows.legacy(text)), signatureAuthorityUnavailable: Array(128).fill(rows.unavailable(text)) };
    const whole = formatOpsHealth(health({ at, stuck: Array(128).fill(rows.stuck(text)), ...rest }));
    assert.ok(whole.length > limit - 1500 && whole.length <= limit + 2 * mark, String(whole.length));
    assert.ok(whole.startsWith('STUCK ' + at + '\n') && whole.endsWith('…\n'));
    const recent = formatOpsHealth(health({ at, purchases: Array(128).fill(rows.purchase(text, Array(4).fill(rows.event(text)))) }));
    assert.ok(recent.length > limit - 1500 && recent.length <= limit + mark, String(recent.length));
    const timeline = formatTimeline(Array.from({ length: 400 }, (_, i) => JSON.stringify(stepOf(text, 'p' + i % 4, i))).join('\n'));
    assert.ok(timeline.length > limit - 1500 && timeline.length <= limit + 1 && timeline.startsWith('…\n'), String(timeline.length));
    assert.match(timeline, /\n\s*396 \|.*$/);
  }
});

test('the timeline keeps the last 128 purchases by their latest log entry', () => {
  const rows = Array.from({ length: 200 }, (_, i) => JSON.stringify(stepOf('read', 'purchase-' + i, i)));
  rows.push(JSON.stringify(stepOf('finish', 'purchase-0', 200)), JSON.stringify(stepOf('read', 'newest', 201)));
  const text = formatTimeline(rows.join('\n'));
  assert.ok(text.startsWith('…\npurchase-74\n'));
  assert.equal(text.match(/elapsed ms/g).length, 128);
  assert.doesNotMatch(text, /\npurchase-73\n/);
  assert.match(text, /\npurchase-0\n[\s\S]*finish[\s\S]*\nnewest\n/);
});

test('the timeline takes the last 4,096 of 6,000 log lines and the last 128 steps', () => {
  const rows = Array.from({ length: 6000 }, (_, i) => JSON.stringify({
    event: 'purchase_step', purchaseId: 'purchase', timestampMs: i, step: 'step-' + i, phase: 'done', pad: 'x'.repeat(40),
  }));
  const lines = formatTimeline(rows.join('\n')).split('\n');
  assert.deepEqual(lines.slice(0, 2), ['…', 'purchase']);
  assert.equal(lines.length, 131);
  assert.match(lines[3], /^\s*3968 \|.*step-5872 done$/);
  assert.match(lines.at(-1), /^\s*4095 \|.*step-5999 done$/);
});

test('the timeline includes both ends of a full 4 MiB log and marks older input', () => {
  const first = JSON.stringify(stepOf('read', 'first')), last = JSON.stringify(stepOf('done', 'last'));
  const log = ' '.repeat(MAX_TIMELINE_LOG_BYTES - first.length - last.length - 1) + first + '\n' + last;
  const text = formatTimeline(log);
  assert.ok(text.startsWith('first\n') && text.includes('\nlast\n') && !text.includes('…'));
  assert.equal(formatTimeline(JSON.stringify(stepOf('read', 'older')) + '\n' + log), '…\n' + text);
});

test('the timeline keeps the newest steps with their purchase headings in 1,024 output lines', () => {
  const rows = Array.from({ length: 1200 }, (_, i) => JSON.stringify({
    event: 'purchase_step', purchaseId: 'p' + Math.floor(i / 120), timestampMs: i, step: 'step-' + i, phase: 'done',
  }));
  const lines = formatTimeline(rows.join('\n')).split('\n');
  assert.equal(lines.length, 1025);
  assert.deepEqual(lines.slice(0, 2), ['…', 'p1']);
  assert.match(lines[3], /step-202 done$/);
  assert.match(lines.at(-1), /step-1199 done$/);
});

test('operator lists and the timeline stop at their caps and keep ordinary output unchanged', () => {
  const size = 200_000, limit = 129;
  const run = (make, build) => {
    const list = counted(Array(size).fill(make('x'))), text = formatOpsHealth(health(build(list.proxy)));
    assert.ok(list.reads.values > 100 && list.reads.values <= limit, String(list.reads.values));
    assert.ok(text.includes('…'));
    return text;
  };
  run(rows.purchase, purchases => ({ purchases }));
  run(rows.event, timeline => ({ purchases: [rows.purchase('x', timeline)] }));
  run(rows.stuck, stuck => ({ stuck }));
  run(String, writes => ({ stuck: [rows.stuck('x', writes)] }));
  run(rows.legacy, legacyPublications => ({ legacyPublications }));
  run(String, journals => ({ seller: { journals, unconfirmed: [] } }));
  run(rows.unconfirmed, unconfirmed => ({ seller: { journals: [], unconfirmed } }));
  run(rows.unavailable, signatureAuthorityUnavailable => ({ signatureAuthorityUnavailable }));
  run(rows.mismatch, signatureFormMismatch => ({ signatureFormMismatch }));
  run(String, ids => ({ signatureFormMismatch: [rows.mismatch('x', ids)] }));
  // One budget covers the whole report: later purchases are not read once it is spent, and what needs attention stays.
  const events = Array(128).fill(rows.event('x')), purchases = counted(Array(128).fill(rows.purchase('x', events)));
  const report = formatOpsHealth(health({ purchases: purchases.proxy, stuck: [rows.stuck('stays')] }));
  assert.ok(purchases.reads.values < 10, String(purchases.reads.values));
  // 1,024 lines and the marker line, each ended by a newline.
  assert.equal(report.split('\n').length - 1, 1025);
  assert.ok(report.includes('\n…\nstuck stays '));
  const wide = formatOpsHealth(health({ stuck: Array(128).fill(rows.stuck('w'.repeat(200))), signatureFormMismatch: Array(128).fill(rows.mismatch('w'.repeat(200))) }));
  assert.ok(wide.length <= 65_536 + 2 * '…\n'.length && wide.endsWith('…\n'), String(wide.length));

  let given = 0;
  const source = { next: () => ({ done: given++ >= size, value: JSON.stringify(stepOf('x', 'p' + given % 500, given)) }) };
  const many = formatTimelineSource(source);
  assert.ok(given <= 4097, String(given));
  assert.ok(many.split('\n').length <= 1025 && many.startsWith('…\n'));
  const one = formatTimelineSource([...Array(200)].map((_, i) => JSON.stringify(stepOf('x', 'one', i))).values());
  assert.equal(one.split('\n').length, 2 + 128 + 1);
  const late = formatTimeline(JSON.stringify(stepOf('x', 'early')) + '\n' + ' '.repeat(1_048_576) + '\n' + JSON.stringify(stepOf('x', 'late-id')));
  assert.ok(late.startsWith('early\n') && late.includes('\nlate-id\n') && !late.includes('…'));
  assert.equal(formatTimeline(''), '');

  assert.equal(formatOpsHealth(health({ healthy: true, purchases: [{ ...rows.purchase('one', [rows.event('e')]), causeCode: null, lastAttemptDispatched: true, createRetirement: 'none' }], seller: { journals: ['a', 'b'], unconfirmed: [] }, signatureFormMismatch: [rows.mismatch('h', ['p', 'q'])] })),
    'HEALTHY now\npurchase one stage=one ageMs=1 outcome=one\n  e gapMs=1 e:e source=e\nseller journals: a, b\nseller unconfirmed writes: none\nsignature form mismatch hash=h purchases=p,q next=nothing is resent; the record stays at rest and is reported\n');
  assert.equal(formatOpsHealth(health()), 'STUCK now\nrecent purchases: none\nseller journals: not selected\n');
  assert.equal(formatTimeline([stepOf('a', 'one', 5), { ...stepOf('b', 'one', 9), durationMs: null, artifactKind: undefined, action: undefined, stage: undefined, hash: 'f'.repeat(64), count: 3, lastTimestampMs: 20 }].map(item => JSON.stringify(item)).join('\n')),
    'one\n  elapsed ms | duration ms | gap ms | step\n           0 |           a |      0 | a a a a a a\n           4 |           — |      4 | b b ffffffffffff x3 over 11 ms');
  assert.equal(operatorListText(['a', 'b', 'c'], { maxElements: 2 }), 'a, b…');
  assert.equal(operatorListText(['aa', 'bb'], { maxUnits: 5 }), 'aa…');
  assert.equal(operatorLinesText(['a', 'b', 'c'].values(), { maxLines: 2 }), 'a\nb\n…\n');
  assert.equal(operatorLinesText(['aa', 'bb'].values(), { maxUnits: 5 }), 'aa\n…\n');
  assert.equal(displayText('a\u200bb\u2028\u{E0049}c'), 'a\\u{200B}b\\u{2028}\\u{E0049}c');
  assert.equal(displayText('\u202e\u202e', 9), '\\u{202E}…');
  assert.deepEqual([undefined, null, 5, false].map(value => displayText(value)), ['', '', '5', 'false']);
});
