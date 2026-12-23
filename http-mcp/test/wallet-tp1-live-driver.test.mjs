// What of the supervised live payment run (test/live/wallet-tp1-live.mjs) can be checked without a live node or a browser:
// when it refuses to start, which server it accepts, how it judges a payment and what it saves. The payment here goes
// through the real relay router and the installed client to a scripted node. Opening the browser, the person's purchase
// and reading the wallet's records from the page are not covered.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const live = await import('./live/wallet-tp1-live.mjs');
const { rpcAuthRefusal } = await import('@kynesyslabs/dacs-client');
const recorderNamespace = await import('@kynesyslabs/dacs-client/purchase/evidence-recorder');
const { createApp } = await import('../src/app.mjs');
const { loadConfig } = await import('../src/config.mjs');
const { createEnabledApp } = await import('../src/sdk/enabled-bin-startup.mjs');
const { prepareSwitchOnOwner } = await import('../src/sdk/switch-on.mjs');
const { createLogger } = await import('../src/util/log.mjs');
const { startEnabledHttpsNode } = await import('./helpers/enabled-https-node.mjs');
const { NODE_ORIGIN, TRANSPORT_AUTHORITY, routedFetch, tp1Node } = await import('./helpers/switch-on-world.mjs');
const { signedWorld, sendCreate, payable, sendPayment } = await import('./helpers/signed-relay-world.mjs');

const NODE = 'https://node.test/', driver = fileURLToPath(new URL('./live/wallet-tp1-live.mjs', import.meta.url));
const directory = (t) => { const path = mkdtempSync(join(tmpdir(), 'live-run-')); t.after(() => rmSync(path, { recursive: true, force: true })); return path; };

test('the supervised payment run does not start without an approval reference and a new output directory', (t) => {
  const parent = directory(t), out = join(parent, 'run');
  for (const args of [[], ['--approval', 'reference'], ['--out', out], ['--approval', ' ', '--out', out], ['--approval', 'reference', '--out', parent], ['--approval', 'reference', '--out', out, '--again']]) {
    assert.equal(live.readArguments(args), null, args.join(' '));
  }
  assert.deepEqual({ ...live.readArguments(['--approval', 'reference', '--out', out]) }, { approval: 'reference', out });
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', driver, '--out', out], { encoding: 'utf8', env: {}, timeout: 30_000 });
  assert.deepEqual([status, stdout, stderr], [2, '', 'usage: wallet-tp1-live.mjs --approval <reference> --out <new directory>\n']);
  assert.deepEqual(readdirSync(parent), []);
});

test('the supervised payment run accepts only a server that mounts the relay of the approved node', async (t) => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`, logger = createLogger({ level: 'error', sink: () => {} });
  const config = loadConfig({ DACS_PUBLIC_ORIGIN: origin, DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_OAUTH_COOKIE_KEYS: 'k'.repeat(64), DACS_DATA_DIR: directory(t), DACS_SDK_PURCHASES: 'on',
    DACS_INTENT_APPROVAL: 'on', DACS_CHAIN_RPC_URL: NODE_ORIGIN, DACS_CHAIN_NETWORK: 'demos-testnet', DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY, DACS_EMBEDDED_WALLET_WRITES: 'testnet-tp1' }, { recorderNamespace });
  const { app, close, services } = await createEnabledApp({ config, recorderNamespace, prepareSwitchOnOwner, createApp, logger, fetchImpl: routedFetch(tp1Node()) });
  server.on('request', app);
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); await close(); });
  const ask = async (path, method) => { const response = await fetch(origin + path, { method, headers: { origin } }); return { status: response.status, body: await response.json() }; };
  const problem = (options = {}) => live.routeProblem({ services, purchasesHeld: false, ask, ...options });

  assert.equal(await problem(), null);
  assert.equal(await problem({ purchasesHeld: true }), 'the server still holds every purchase');
  assert.equal(await problem({ services: { switchOn: { tp1Relay: null } } }), 'the relay is not mounted');
  const changed = (path, change) => problem({ ask: async (asked, method) => { const answer = await ask(asked, method); return asked.endsWith(path) ? { ...answer, ...change(answer) } : answer; } });
  for (const name of ['recordDigest', 'chainIdentity', 'network', 'pinVersion']) {
    assert.equal(await changed('/authority', ({ body }) => ({ body: { ...body, [name]: 'other' } })), 'the node is not the approved one', name);
  }
  assert.equal(await changed('/authority', () => ({ status: 409 })), 'the node is not the approved one');
  assert.equal(await changed('/profile', () => ({ body: { writes: 'off' } })), 'the wallet profile is not announced');
  assert.equal(await changed('-wallet-rpc', () => ({ status: 404 })), 'the relay route does not answer');
});

test('the supervised payment run starts its server over the given node and stops before a browser, without a payment or a saved run', async (t) => {
  const parent = directory(t), node = await startEnabledHttpsNode({ directory: directory(t) });
  t.after(() => node.close());
  const env = { PATH: process.env.PATH, TMPDIR: parent, NODE_EXTRA_CA_CERTS: node.certPath, DACS_CHAIN_RPC_URL: node.origin, DACS_TP1_TRANSPORT_AUTHORITY: TRANSPORT_AUTHORITY, DACS_TEST_CHROME: join(parent, 'no-browser') };
  const { code, stderr } = await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', driver, '--approval', 'reference', '--out', join(parent, 'run')], { env, timeout: 30_000 })
    .then(() => ({ code: 0 }), (error) => error);
  assert.equal(code, 2, stderr);
  // While the server holds every purchase it stops there; without the hold, at the browser that is not there.
  assert.match(stderr, /^stopped: (the server still holds every purchase|browserType\.launch: )/m);
  assert.ok(node.requests.length > 0);
  assert.deepEqual([node.unexpected, readdirSync(parent).includes('run')], [[], false]);
});

/** One payment sent through the relay after its Agreement CREATE, as the run records it: at the page, at the node and in the wallet. */
async function carriedPayment(t) {
  const s = await signedWorld(t), page = live.recordPage(), network = globalThis.fetch, scripted = s.node.fetch;
  const node = live.recordNode({ nodeUrl: NODE, fetchImpl: scripted });
  s.node.fetch = node.fetch;
  await s.restart();
  const seen = t.mock.method(globalThis, 'fetch', async (url, init) => {
    const response = await network(url, init), copy = response.clone();
    page.saw({ url: () => String(url), status: () => response.status, text: () => copy.text(), request: () => ({ method: () => init.method, postData: () => init.body }) });
    return response;
  });
  const payment = await sendPayment(s, await payable(s, await sendCreate(s)));
  seen.mock.restore();
  await Promise.all([node.settled(), page.settled()]);
  const signed = Buffer.from(JSON.stringify(payment.tx)), hash = payment.tx.hash;
  const readback = await live.readBack({ nodeUrl: NODE, hash, address: payment.tx.content.from, fetchImpl: scripted });
  const refused = () => { const [status, body] = rpcAuthRefusal({ code: 'wallet_auth_replayed' }); return Response.json(body, { status }); };
  const replays = [], replay = await live.replayConfirmation({ calls: node.calls, hash, fetchImpl: async (...sent) => { replays.push(sent); return refused(); } });
  const records = ['signing-started', 'signed', 'confirm-started', 'confirm-acknowledged', 'broadcast-started', 'broadcast-acknowledged'].map((kind, index) => ({ kind, seq: index + 1, ...(kind === 'signed' && { bytes: [...signed] }) }));
  return { s, scripted, payment, hash, replays, evidence: { signed, records, page: page.calls, node: node.calls, replay, readback } };
}

test('the supervised payment run passes only one payment that went out once and is in a block as signed', async (t) => {
  const { scripted, payment, hash, replays, evidence } = await carriedPayment(t);
  const results = (changes = {}) => { const verdicts = live.judge({ ...evidence, ...changes }); return [...Object.values(verdicts).map(({ verdict }) => verdict), live.exitStatus(verdicts)]; };
  const [P, F, I] = ['PASS', 'FAIL', 'INCONCLUSIVE'];
  assert.deepEqual(results(), [P, P, P, 0], JSON.stringify(live.judge(evidence)));

  // The replay is the recorded request itself, byte for byte with its authentication.
  const confirmed = evidence.node.filter(({ body }) => body.params[0].extra === 'confirmTx' && body.params[0].data.hash === hash);
  assert.deepEqual([replays.length, confirmed.length], [1, 1]);
  assert.equal(replays[0][1], confirmed[0].init);

  const { page, node, readback, records } = evidence;
  const at = (phase) => page.findLastIndex(({ body }) => body.phase === phase || body.params?.[0].extra === phase);
  const edit = (phase, change) => page.map((call, index) => (index === at(phase) ? { ...call, ...change(call) } : call));
  const answer = (change) => ({ text }) => { const body = JSON.parse(text); change(body); return { text: JSON.stringify(body) }; };
  const again = (calls, stage) => [...calls, calls.findLast(({ body }) => body.phase === stage || body.params?.[0].extra === stage)];
  const without = (stage) => page.filter((_call, index) => index !== at(stage));
  const tx = readback.transaction, block = readback.block;
  const rows = {
    'another echo': [{ page: edit('confirmTx', answer((body) => { body.response.data.transaction.status = 'x'; })) }, [F, P, P, 1]],
    'an invalid confirmation': [{ page: edit('confirmTx', answer((body) => { body.response.data.valid = false; })) }, [I, P, P, 2]],
    'a second confirmation': [{ page: again(page, 'confirmTx') }, [P, P, F, 1]],
    'a second claim': [{ page: again(page, 'broadcast') }, [P, P, F, 1]],
    'a second broadcast': [{ page: again(page, 'broadcastTx') }, [P, P, F, 1]],
    'a second broadcast at the node': [{ node: again(node, 'broadcastTx') }, [P, P, F, 1]],
    'no claim': [{ page: without('broadcast') }, [P, P, I, 2]],
    'no broadcast': [{ page: without('broadcastTx') }, [P, P, I, 2]],
    'another connection at the lease': [{ page: edit('signature', answer((body) => { body.binding.connectionId = 'other'; })) }, [P, P, F, 1]],
    'another chain in the claim': [{ page: edit('broadcast', answer((body) => { body.binding.chainIdentity = 'other'; })) }, [P, P, F, 1]],
    'other bytes in the broadcast': [{ page: edit('broadcastTx', ({ body }) => { const other = structuredClone(body); other.params[0].data.response.data.transaction.content.amount = '1'; return { body: other }; }) }, [P, P, F, 1]],
    'not in a block yet': [{ readback: { transaction: null, block: null, nonce: 1 } }, [P, I, I, 2]],
    'listed twice': [{ readback: { ...readback, block: { ...block, content: { ordered_transactions: [hash, hash] } } } }, [P, F, F, 1]],
    'another payee': [{ readback: { ...readback, transaction: { ...tx, content: { ...tx.content, to: 'other' } } } }, [P, F, F, 1]],
    'the nonce advanced twice': [{ readback: { ...readback, nonce: payment.tx.content.nonce + 1 } }, [P, F, F, 1]],
    'a withheld broadcast': [{ page: without('broadcastTx'), records: [...records.slice(0, 5), { kind: 'broadcast-withheld' }] }, [P, P, F, 1]],
    'nothing signed': [{ signed: undefined, records: [] }, [I, I, I, 2]],
  };
  for (const [name, [changes, expected]] of Object.entries(rows)) assert.deepEqual(results(changes), expected, name);

  const replayed = async (options) => results({ replay: await live.replayConfirmation({ calls: node, hash, fetchImpl: scripted, ...options }) })[1];
  const bare = node.map((call) => ({ ...call, init: { ...call.init, headers: { 'content-type': 'application/json' } } }));
  assert.equal(await replayed(), F, 'the scripted node accepts the replay');
  assert.equal(await replayed({ fetchImpl: async () => Response.json({ error: 'wallet_auth_stale' }, { status: 409 }) }), I, 'another refusal');
  assert.equal(await replayed({ fetchImpl: async () => Response.json({ error: 'forbidden' }, { status: 403 }) }), I, 'an unnamed refusal');
  assert.equal(await replayed({ fetchImpl: async () => { throw new TypeError('reset'); } }), I, 'no answer');
  // A replay that could prove nothing is not sent at all.
  let sent = 0;
  const fetchImpl = async (...args) => { sent += 1; return scripted(...args); };
  for (const [reason, options] of [['the recorded authentication is too old', { now: () => Date.now() + 200_000 }],
    ['the recorded confirmation carries no complete authentication', { calls: bare }], ['no confirmation reached the node', { hash: 'other' }]]) {
    const replay = await live.replayConfirmation({ calls: node, hash, fetchImpl, ...options });
    assert.deepEqual([replay, sent, results({ replay })[1]], [{ notSent: reason }, 0, I]);
  }
});

test('the supervised payment run saves what it compared and no lease, capability or authentication', async (t) => {
  const { s, payment, evidence } = await carriedPayment(t), out = join(directory(t), 'run'), verdicts = live.judge(evidence);
  live.saveRun(out, { ...evidence, run: { approval: 'reference' }, verdicts });
  const names = readdirSync(out).sort(), read = (name) => readFileSync(join(out, name), 'utf8');
  assert.deepEqual(names, ['SHA256SUMS', 'bindings.json', 'broadcast.json', 'confirm-answer.json', 'lane.json', 'readback.json', 'replay.json', 'result.json', 'run.json', 'signed.bin']);
  assert.equal(read('SHA256SUMS'), ['run.json', 'signed.bin', 'confirm-answer.json', 'replay.json', 'bindings.json', 'broadcast.json', 'readback.json', 'lane.json', 'result.json']
    .map((name) => `${createHash('sha256').update(readFileSync(join(out, name))).digest('hex')}  ${name}\n`).join(''));
  assert.deepEqual([read('signed.bin'), JSON.parse(read('result.json'))], [JSON.stringify(payment.tx), verdicts]);
  assert.deepEqual(JSON.parse(read('bindings.json')).slice(-3).map(({ phase, status, binding }) => [phase, status, binding.network]), ['bind', 'signature', 'broadcast'].map((phase) => [phase, 200, 'demos-testnet']));
  const secrets = [payment.leaseId, payment.relay.capability, ...s.state.headers.map(({ signature }) => signature)], saved = names.map(read).join('\n');
  assert.ok(secrets.length > 5 && secrets.every((secret) => typeof secret === 'string' && secret.length > 20));
  assert.deepEqual(secrets.filter((secret) => saved.includes(secret)), []);
  assert.throws(() => live.saveRun(out, { ...evidence, run: {}, verdicts }), { code: 'EEXIST' });
});
