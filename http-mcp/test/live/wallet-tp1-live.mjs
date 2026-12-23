// One supervised payment of the testnet wallet against a live node, and what it shows: that the node confirms the exact
// signed bytes, that it refuses a replayed authentication, and that the payment went out once. A person runs it from
// http-mcp, with the owner's approval for this run, node, purchase and maximum amount:
//   node --disable-warning=ExperimentalWarning test/live/wallet-tp1-live.mjs --approval <reference> --out <new directory>
// No test command starts it: its name does not end in .test.mjs. The person makes the wallet and the purchase and answers
// every consent by hand in the browser it opens. It only watches, sends the node one replayed confirmation (which moves no
// funds), reads the result back and saves it. It never pays, never retries and never reads a recovery phrase. It has not
// been run against a live node yet.
// Settings from the environment: DACS_CHAIN_RPC_URL (the approved node), DACS_TP1_TRANSPORT_AUTHORITY, DACS_TEST_CHROME,
// and any other server setting the purchase needs. Exits 0 when all three verdicts are PASS, 1 on a FAIL, otherwise 2.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { DEVNET_NATIVE_BINDING_PATH, DEVNET_NATIVE_RPC_PATH, rpcAuthRefusal } from '@kynesyslabs/dacs-client';
import { TP1_IDENTITY_RECORD, TP1_IDENTITY_RECORD_DIGEST } from '../../public/portal/tp1-identity-record.mjs';
import { EFFECT_RECORDS_DB_NAME } from '../../public/portal/embedded-wallet/effect-records.mjs';
import { RPC_AUTH_FRESHNESS_MS } from '../../public/portal/embedded-wallet/rpc-auth-clock.mjs';
import { TP1_AUTHORITY_PATH, TP1_TRANSPORT_PROFILE } from '../../public/portal/embedded-wallet/tp1-pin.mjs';

const PASS = 'PASS', FAIL = 'FAIL', INCONCLUSIVE = 'INCONCLUSIVE';
const APPROVED = ['network', 'chainIdentity', 'pinVersion'];
// The members the wallet itself compares between the relay's answers of one payment.
const BINDING = ['network', 'chainIdentity', 'bindingId', 'endpoint', 'transportAuthority', 'connectionId'];
const AUTHENTICATION = ['identity', 'timestamp', 'signature'];
// After any of these records the wallet sends nothing more for the payment.
const ENDED = /^(signed-held|(confirm|broadcast)-(withheld|unknown)|broadcast-acknowledged)$/;
const PAYMENT_WAIT_MS = 45 * 60_000;
const pick = (value, names) => Object.fromEntries(names.map((name) => [name, value?.[name]]));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const parsed = (text) => { try { return JSON.parse(text); } catch { return null; } };
const encoded = (value) => Buffer.from(JSON.stringify(value) ?? '');
const succeeded = ({ status, text }) => status >= 200 && status < 300 && parsed(text)?.result === 200;
/** The signed transaction that an `execute` body confirms or broadcasts, or undefined. */
const transactionOf = (body, stage) => body?.method !== 'execute' || body.params?.[0]?.extra !== stage ? undefined
  : stage === 'confirmTx' ? body.params[0].data : body.params[0].data?.response?.data?.transaction;
const sends = (calls, stage, hash) => calls.filter(({ body }) => transactionOf(body, stage)?.hash === hash);

/** The run's arguments, or null unless there is an approval reference and an output directory that does not exist yet. */
export function readArguments(args) {
  let values;
  try { ({ values } = parseArgs({ args, options: { approval: { type: 'string' }, out: { type: 'string' } } })); } catch { return null; }
  return values.approval?.trim() && values.out?.trim() && !existsSync(values.out) ? values : null;
}

/** Why the server at `origin` cannot carry a payment, or null. `ask(path, method)` resolves `{ status, body }`. */
export async function routeProblem({ services, purchasesHeld, ask }) {
  if (purchasesHeld) return 'the server still holds every purchase';
  if (!services.switchOn?.tp1Relay) return 'the relay is not mounted';
  const authority = await ask(TP1_AUTHORITY_PATH, 'GET');
  if (authority.status !== 200 || authority.body?.recordDigest !== TP1_IDENTITY_RECORD_DIGEST
    || !isDeepStrictEqual(pick(authority.body, APPROVED), pick(TP1_IDENTITY_RECORD, APPROVED))) return 'the node is not the approved one';
  const profile = await ask('/portal/api/embedded-wallet/profile', 'POST');
  if (profile.status !== 200 || profile.body?.writes !== TP1_TRANSPORT_PROFILE) return 'the wallet profile is not announced';
  return (await ask(DEVNET_NATIVE_RPC_PATH, 'GET')).status === 200 ? null : 'the relay route does not answer';
}

/** Passes requests on unchanged and keeps those for `nodeUrl`, with their answers. `settled()` waits for the answers. */
export function recordNode({ nodeUrl, fetchImpl = fetch }) {
  const calls = [], reading = [], { origin } = new URL(nodeUrl);
  return { calls, settled: () => Promise.all(reading), async fetch(url, init) {
    if (new URL(url instanceof Request ? url.url : url).origin !== origin || typeof init?.body !== 'string') return fetchImpl(url, init);
    const call = { url: String(url), init, body: parsed(init.body) };
    calls.push(call);
    const response = await fetchImpl(url, init);
    call.status = response.status;
    reading.push(response.clone().text().then((text) => { call.text = text; }, () => {}));
    return response;
  } };
}

/** Keeps the page's relay requests and the raw answers it received. Request headers are never read. */
export function recordPage() {
  const calls = [], reading = [];
  return { calls, settled: () => Promise.all(reading), saw(response) {
    const request = response.request(), { pathname } = new URL(response.url());
    if (request.method() !== 'POST' || ![DEVNET_NATIVE_RPC_PATH, DEVNET_NATIVE_BINDING_PATH].includes(pathname)) return;
    const call = { body: parsed(request.postData()), status: response.status() };
    calls.push(call);
    reading.push(response.text().then((text) => { call.text = text; }, () => {}));
  } };
}

/** Sends the node the recorded confirmation of `hash` once more, byte for byte, and returns what it answered. */
export async function replayConfirmation({ calls, hash, fetchImpl = fetch, now = Date.now }) {
  const call = sends(calls, 'confirmTx', hash)[0];
  if (!call) return { notSent: 'no confirmation reached the node' };
  const headers = new Headers(call.init.headers), sentAt = now(), authentication = Object.fromEntries(AUTHENTICATION.map((name) => [name, headers.get(name)]));
  if (AUTHENTICATION.some((name) => !authentication[name])) return { notSent: 'the recorded confirmation carries no complete authentication' };
  if (!(sentAt - Number(authentication.timestamp) <= RPC_AUTH_FRESHNESS_MS)) return { notSent: 'the recorded authentication is too old' };
  const saved = { sentAt, authentication: Object.fromEntries(Object.entries(authentication).map(([name, value]) => [name, sha256(value)])) };
  try {
    const response = await fetchImpl(call.url, call.init);
    return { ...saved, status: response.status, text: await response.text() };
  } catch (error) { return { ...saved, failed: error.name }; }
}

/** Reads the payment back from the node by its hash: the transaction, its block and the sender's nonce. */
export async function readBack({ nodeUrl, hash, address, fetchImpl = fetch }) {
  const ask = async (message, data) => {
    const response = await fetchImpl(nodeUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'nodeCall', params: [{ message, data }] }) });
    const text = await response.text();
    return succeeded({ status: response.status, text }) ? parsed(text).response : null;
  };
  const transaction = await ask('getTxByHash', { hash });
  const block = Number.isSafeInteger(transaction?.blockNumber) ? await ask('getBlockByNumber', { blockNumber: transaction.blockNumber }) : null;
  return { transaction, block, nonce: await ask('getAddressNonce', { address }) };
}

// How often the block lists the payment, and whether the node shows it as signed. Null while it is not in a block.
function included({ content, hash }, { transaction, block, nonce }) {
  const listed = block?.content?.ordered_transactions?.filter((entry) => entry === hash).length ?? 0;
  if (!transaction || listed === 0) return null;
  const terms = ['from', 'to', 'amount', 'nonce'];
  return listed === 1 && transaction.hash === hash && Number(nonce) === content.nonce
    && terms.every((name) => String(transaction.content?.[name]) === String(content[name]));
}

/** The three verdicts, each `{ verdict, why, ...compared values }`. `signed` holds the wallet's own retained bytes. */
export function judge({ signed, records = [], page, node, replay, readback }) {
  const payment = signed && parsed(Buffer.from(signed).toString());
  if (!payment?.hash) return Object.fromEntries(['confirmationEcho', 'nodeReplay', 'livePayment'].map((name) => [name, { verdict: INCONCLUSIVE, why: 'the wallet signed no payment' }]));
  const { hash } = payment, confirmations = sends(page, 'confirmTx', hash), broadcasts = sends(page, 'broadcastTx', hash), shown = included(payment, readback);

  const confirmationEcho = (() => {
    const answer = confirmations[0], data = answer && parsed(answer.text)?.response?.data;
    if (!answer || !succeeded(answer) || data?.valid !== true) return { verdict: INCONCLUSIVE, why: 'no accepted confirmation' };
    const echo = encoded(data.transaction), length = Math.max(echo.length, signed.length);
    for (let offset = 0; offset < length; offset += 1) if (echo[offset] !== signed[offset]) return { verdict: FAIL, why: 'the node echoes other bytes', offset };
    return { verdict: PASS, why: 'the node echoes the signed bytes', bytes: length };
  })();

  const nodeReplay = (() => {
    if (replay.status === undefined) return { verdict: INCONCLUSIVE, why: replay.notSent ?? 'the replay was not answered' };
    if (succeeded(replay)) return { verdict: FAIL, why: 'the node accepted a replayed authentication' };
    const answer = parsed(replay.text), codes = [answer, answer?.error, answer?.response, answer?.extra].flatMap((part) => (typeof part === 'string' ? [part] : [part?.code, part?.error]));
    const code = codes.map((value) => rpcAuthRefusal({ code: value })?.[1].error).find(Boolean) ?? null;
    if (code !== 'wallet_auth_replayed') return { verdict: INCONCLUSIVE, why: 'the node refused for another reason', code };
    if (shown === null) return { verdict: INCONCLUSIVE, why: 'the payment is not in a block yet', code };
    return shown ? { verdict: PASS, why: 'the node refused the replay and shows one payment', code } : { verdict: FAIL, why: 'the node shows another effect', code };
  })();

  const livePayment = (() => {
    const phase = (name) => page.filter(({ body }) => body?.phase === name), claims = phase('broadcast').filter(({ body }) => body.hash === hash);
    const before = page.slice(0, page.indexOf(confirmations[0])), last = (name) => before.findLast(({ body }) => body?.phase === name);
    const counts = { confirmations: confirmations.length, claims: claims.length, broadcasts: broadcasts.length,
      nodeConfirmations: sends(node, 'confirmTx', hash).length, nodeBroadcasts: sends(node, 'broadcastTx', hash).length };
    if (Object.values(counts).some((count) => count > 1)) return { verdict: FAIL, why: 'a request went out more than once', counts };
    const ended = records.at(-1)?.kind;
    if (/-(held|withheld)$/.test(ended ?? '')) return { verdict: FAIL, why: 'the wallet withheld the payment', ended, counts };
    if (Object.values(counts).some((count) => count === 0)) return { verdict: INCONCLUSIVE, why: 'a request was not seen', ended, counts };
    if (!encoded(transactionOf(broadcasts[0].body, 'broadcastTx')).equals(Buffer.from(signed))) return { verdict: FAIL, why: 'the broadcast carries other bytes', counts };
    const bindings = [last('bind'), last('signature'), claims[0]].map((call) => parsed(call?.text)?.binding);
    if (!bindings.every((binding) => isDeepStrictEqual(pick(binding, BINDING), pick(bindings[0], BINDING))
      && isDeepStrictEqual(pick(binding, APPROVED), pick(TP1_IDENTITY_RECORD, APPROVED)))) return { verdict: FAIL, why: 'the bindings differ', counts };
    if (shown === null) return { verdict: INCONCLUSIVE, why: 'the outcome is still unknown', ended, counts };
    return shown ? { verdict: PASS, why: 'one payment is in a block as signed', counts } : { verdict: FAIL, why: 'the node shows another payment', counts };
  })();
  return { confirmationEcho, nodeReplay, livePayment };
}

/** The exit status for `verdicts`: 0 when all pass, 1 on any failure, otherwise 2. */
export const exitStatus = (verdicts) => { const all = Object.values(verdicts).map(({ verdict }) => verdict); return all.includes(FAIL) ? 1 : all.every((verdict) => verdict === PASS) ? 0 : 2; };

/** Saves the run in the new directory `out`. Lease ids, capabilities and authentication headers are left out. */
export function saveRun(out, { run, signed, records = [], page, replay, readback, verdicts }) {
  const hash = signed && parsed(Buffer.from(signed).toString())?.hash, broadcast = sends(page, 'broadcastTx', hash)[0], json = (value) => JSON.stringify(value ?? null, null, 2) + '\n';
  const files = {
    'run.json': json(run), 'signed.bin': signed ?? '', 'confirm-answer.json': sends(page, 'confirmTx', hash)[0]?.text ?? '', 'replay.json': json(replay),
    'bindings.json': json(page.filter(({ body }) => body?.phase).map(({ body, status, text }) => ({ phase: body.phase, status, binding: parsed(text)?.binding ?? null }))),
    'broadcast.json': json(broadcast && { request: broadcast.body, status: broadcast.status, answer: broadcast.text }), 'readback.json': json(readback),
    'lane.json': json(records.map((record) => ({ ...record, bytes: undefined }))), 'result.json': json(verdicts),
  };
  mkdirSync(out, { mode: 0o700 });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(out, name), content, { mode: 0o600, flag: 'wx' });
  writeFileSync(join(out, 'SHA256SUMS'), Object.entries(files).map(([name, content]) => `${sha256(content)}  ${name}\n`).join(''), { mode: 0o600, flag: 'wx' });
}

// Runs in the page: the saved records of its payment lanes. Read only after a send, when the wallet's database exists.
async function paymentRecords(name) {
  const opened = await new Promise((resolve, reject) => { const request = indexedDB.open(name); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  try {
    const all = await new Promise((resolve, reject) => { const request = opened.transaction('records').objectStore('records').getAll(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    return all.filter(({ lane }) => lane.startsWith('["pay",')).map(({ bytes, ...record }) => ({ ...record, ...(bytes && { bytes: [...bytes] }) }));
  } finally { opened.close(); }
}

async function main({ approval, out }) {
  const { DACS_CHAIN_RPC_URL: nodeUrl, DACS_TEST_CHROME: executablePath } = process.env;
  if (!nodeUrl || !executablePath) throw new Error('DACS_CHAIN_RPC_URL and DACS_TEST_CHROME are required');
  const [{ loadConfig }, { createApp }, { createLogger }, { createEnabledApp }, { prepareSwitchOnOwner }, { purchasePathHeld }, { createLoopbackTestTlsMaterial }, recorderNamespace, { chromium }] = await Promise.all([
    import('../../src/config.mjs'), import('../../src/app.mjs'), import('../../src/util/log.mjs'), import('../../src/sdk/enabled-bin-startup.mjs'), import('../../src/sdk/switch-on.mjs'),
    import('../../src/sdk/purchase-hold.mjs'), import('../helpers/loopback-test-tls.mjs'), import('@kynesyslabs/dacs-client/purchase/evidence-recorder'), import('playwright-core')]);
  const root = fileURLToPath(new URL('../..', import.meta.url)), lock = readFileSync(join(root, 'package-lock.json')), started = new Date().toISOString();
  const node = recordNode({ nodeUrl }), page = recordPage(), tls = createLoopbackTestTlsMaterial(), server = createServer(tls);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `https://127.0.0.1:${server.address().port}`, dataDir = mkdtempSync(join(tmpdir(), 'wallet-live-'));
  let app, browser;
  try {
    const config = loadConfig({ ...process.env, DACS_PUBLIC_ORIGIN: origin, DACS_DATA_DIR: dataDir, DACS_DATABASE_PATH: '', DACS_OAUTH_COOKIE_KEYS: randomBytes(32).toString('hex'), DACS_SDK_PURCHASES: 'on',
      DACS_INTENT_APPROVAL: 'on', DACS_EMBEDDED_WALLET_WRITES: TP1_TRANSPORT_PROFILE, DACS_CHAIN_NETWORK: TP1_IDENTITY_RECORD.network }, { recorderNamespace });
    app = await createEnabledApp({ config, recorderNamespace, prepareSwitchOnOwner, createApp, logger: createLogger({ level: config.logLevel }), fetchImpl: node.fetch });
    server.on('request', app.app);
    const ask = (path, method) => new Promise((resolve, reject) => {
      httpsRequest(origin + path, { method, ca: tls.cert, headers: { origin } }, async (response) => { let text = ''; for await (const chunk of response) text += chunk; resolve({ status: response.statusCode, body: parsed(text) }); }).on('error', reject).end();
    });
    const problem = await routeProblem({ services: app.services, purchasesHeld: purchasePathHeld(), ask });
    if (problem) throw new Error(problem);

    browser = await chromium.launch({ executablePath, headless: false });
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    context.on('response', page.saw);
    await (await context.newPage()).goto(origin);
    process.stderr.write(`Server ${origin}, data in ${dataDir}. Make a new wallet, fund it for one payment, and complete one purchase by hand.\n`);
    let records = [];
    for (const until = Date.now() + PAYMENT_WAIT_MS; browser.isConnected() && Date.now() < until && !ENDED.test(records.at(-1)?.kind ?? ''); await wait(1000)) {
      if (!page.calls.some(({ body }) => transactionOf(body, 'confirmTx')?.content?.type === 'native')) continue;
      for (const tab of context.pages()) if (tab.url().startsWith(origin)) records = await tab.evaluate(paymentRecords, EFFECT_RECORDS_DB_NAME).catch(() => records);
    }
    const saved = records.find(({ kind }) => kind === 'signed')?.bytes, signed = saved && Uint8Array.from(saved), payment = signed && parsed(Buffer.from(signed).toString());
    const replay = await replayConfirmation({ calls: node.calls, hash: payment?.hash });
    const readback = payment ? await readBack({ nodeUrl, hash: payment.hash, address: payment.content.from }) : {};
    await Promise.all([node.settled(), page.settled()]);
    const verdicts = judge({ signed, records, page: page.calls, node: node.calls, replay, readback });
    const run = { pluginCommit: execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), dacsSdkSourceCommit: JSON.parse(lock).dacsSdkSourceCommit, lockSha256: sha256(lock),
      nodeVersion: process.version, chromiumVersion: browser.version(), nodeUrl, chainIdentity: TP1_IDENTITY_RECORD.chainIdentity, route: DEVNET_NATIVE_RPC_PATH, approval, started, ended: new Date().toISOString() };
    saveRun(out, { run, signed, records, page: page.calls, replay, readback, verdicts });
    for (const [name, { verdict, why }] of Object.entries(verdicts)) process.stderr.write(`${name}: ${verdict} (${why})\n`);
    return exitStatus(verdicts);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
    await app?.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const given = readArguments(process.argv.slice(2));
  if (!given) process.stderr.write('usage: wallet-tp1-live.mjs --approval <reference> --out <new directory>\n');
  process.exitCode = given ? await main(given).catch((error) => { process.stderr.write(`stopped: ${error.message}\n`); return 2; }) : 2;
}
