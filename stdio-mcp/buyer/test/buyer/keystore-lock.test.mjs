// The older server and the purchase server on one keystore, in two real processes, with a node made by this file.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {keystoreLinked} from '../../../dist/config.js';
import {encryptMnemonic, writeKeystore} from '../../../dist/keystore.js';
import {createPurchaseJournal} from '../../src/journal.mjs';
import {PASSPHRASE} from './keystore-lock-worker.mjs';

const worker = new URL('./keystore-lock-worker.mjs', import.meta.url);
const MNEMONIC = 'legal winner thank year wave sausage worth useful legal winner thank yellow';
const PAYEE = '0x' + 'ab'.repeat(32);
const LIMIT = {timeout: 90_000};

/** Answers the older server's chain client. `hold(name)` keeps the next request of that name waiting until its release is called. */
async function startNode(t) {
  const seen = [], sent = new Map(), held = new Map();
  const ok = response => ({result: 200, response, require_reply: false, extra: ''});
  const reads = {
    getNetworkInfo: () => ok({nodeVersion: {version: '0.9.8'}, forks: {osDenomination: {activated: true}}}),
    getNetworkParameters: () => ok({networkFee: 1, rpcFee: 1, additionalFee: 0}),
    getLastBlockNumber: () => ok(100),
    getAddressNonce: () => ok(3),
    getTransactionStatus: ({hash}) => ok(sent.has(hash) ? {state: 'included', blockNumber: 101} : {state: 'unknown'}),
    getTxByHash: ({hash}) => ok(sent.has(hash) ? {...sent.get(hash), blockNumber: 101, status: 'confirmed'} : null),
    confirmTx: tx => ok({data: {valid: true, message: 'ok', gas_operation: null, transaction: tx}}),
    broadcastTx: validity => {
      const {transaction} = validity.response?.data ?? validity.data ?? validity;
      sent.set(transaction.hash, transaction);
      return ok('accepted');
    },
  };
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.method !== 'POST') return response.end('ok');
    const {method, params: [call]} = JSON.parse(body), name = method === 'nodeCall' ? call.message : call.extra;
    seen.push(name);
    const gate = held.get(name);
    if (gate) { gate.arrived(); await gate.released; }
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(reads[name]?.(call.data) ?? ok(null)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    /** How many signed payments the node was given to confirm, and how many to broadcast. */
    writes: () => ['confirmTx', 'broadcastTx'].map(name => seen.filter(one => one === name).length),
    hold(name) {
      const gate = {};
      const arrived = new Promise(resolve => { gate.arrived = resolve; });
      gate.released = new Promise(resolve => { gate.release = () => { held.delete(name); resolve(); }; });
      held.set(name, gate);
      return {arrived, release: gate.release};
    },
  };
}

function child(t, args, options) {
  const process_ = spawn(process.execPath, args, {env: {PATH: process.env.PATH, HOME: tmpdir(), TMPDIR: tmpdir(), NODE_ENV: 'test'}, ...options});
  let stderr = '';
  process_.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  const exited = once(process_, 'exit').then(([status, signal]) => ({status, signal, stderr}));
  t.after(() => { process_.kill('SIGKILL'); return exited; });
  return {process: process_, exited};
}

async function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'keystore-lock-')), key = join(dir, 'wallet.keystore'), stateDir = join(dir, 'state');
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  mkdirSync(stateDir);
  writeKeystore(key, encryptMnemonic(MNEMONIC, PASSPHRASE, {N: 2 ** 14}));
  const node = await startNode(t);
  const w = {dir, key, stateDir, node, lock: key + '.purchase-lock', marker: key + '.purchase-only'};

  /** Start one worker and wait until it is ready. */
  w.start = async (mode, keystorePath = key, state = stateDir) => {
    const started = child(t, [fileURLToPath(worker), mode, keystorePath, state, node.url], {stdio: ['ignore', 'ignore', 'pipe', 'ipc']});
    const waiting = new Map();
    let calls = 0, ready;
    const up = new Promise(resolve => { ready = resolve; });
    started.process.on('message', message => { if (message.ready) ready(); else waiting.get(message.id)(message); });
    started.call = (name, args) => new Promise(resolve => {
      const id = calls++;
      waiting.set(id, resolve);
      started.process.send({id, name, args});
    });
    const early = await Promise.race([up, started.exited]);
    assert.equal(early, undefined, early?.stderr);
    return started;
  };
  /** Let the older server prepare a payment; the answer is the human's approval of it. */
  w.approved = async server => {
    const {text, code, isError} = await server.call('demos_tx_prepare', {to: PAYEE, amount_dem: '1'});
    assert.equal(isError, false, text);
    return {prepared_id: JSON.parse(text).prepared_id, confirmation_code: code};
  };
  /** Open the purchase factory's wallet in a separate process. It is stopped once the file `written` exists (its marker), and otherwise ends by itself. */
  w.startPurchaseServer = async (written = w.marker) => {
    const env = {PATH: process.env.PATH, HOME: dir, TMPDIR: tmpdir(), NODE_ENV: 'test', DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_NETWORK: 'testnet',
      DEMOS_WALLET_MODE: 'purchase-only', DEMOS_MCP_ENABLE_WRITES: '1', DEMOS_DAILY_CAP_DEM: '100', DEMOS_STATE_DIR: stateDir, DEMOS_KEYSTORE: key,
      DEMOS_RPC_URL: 'https://rpc.invalid/', DACS_DIRECTORY_ORIGIN: 'https://directory.invalid'};
    const started = child(t, ['--import', worker.href, fileURLToPath(worker), 'purchaseWallet'], {env, stdio: ['pipe', 'ignore', 'pipe']});
    let ended = false;
    started.exited.then(() => { ended = true; });
    while (!ended && !existsSync(written)) await delay(20);
    started.process.kill();
    return {...await started.exited, marker: existsSync(w.marker)};
  };
  return w;
}

/** What both servers must tell a person who finds the lock taken. */
function saysWhatToDo(text, lock) {
  assert.ok(text.includes(lock), text);
  for (const part of [/in use, or a server stopped while using it/, /try again when that server has finished/i,
    /stop both servers, check on the chain whether the last payment went out, then remove/]) assert.match(text, part);
}

test('a purchase server that starts while the other server signs is refused, and the payment ends normally', LIMIT, async t => {
  const w = await world(t), link = join(w.dir, 'link.keystore');
  symlinkSync(w.key, link);
  // The older server is given a link to the keystore, so this also needs one lock for two paths.
  const server = await w.start('older', link), approval = await w.approved(server);
  const nonce = w.node.hold('getAddressNonce');
  const submitted = server.call('demos_tx_submit', approval);
  // The older server has made its last check and has not signed yet.
  await nonce.arrived;
  assert.deepEqual(w.node.writes(), [0, 0], 'control: nothing is signed yet');
  const lock = existsSync(w.lock) && readFileSync(w.lock, 'utf8');
  const purchase = await w.startPurchaseServer();
  nonce.release();
  const answer = await submitted;
  const {status} = JSON.parse(answer.text);
  assert.deepEqual({purchaseServerStarted: purchase.marker, signed: w.node.writes()[0], broadcast: w.node.writes()[1], status},
    {purchaseServerStarted: false, signed: 1, broadcast: 1, status: 'included'});
  assert.equal(purchase.status, 1);
  saysWhatToDo(purchase.stderr, w.lock);
  const {server: holder, since, ...rest} = JSON.parse(lock);
  assert.equal(holder, 'demos-mcp');
  assert.ok(Date.now() - Date.parse(since) < LIMIT.timeout);
  assert.deepEqual(Object.keys(rest).sort(), ['pid', 'token'], 'the lock names no key and no path');
  assert.equal(existsSync(w.lock), false, 'the lock is given back');
  assert.equal((await w.startPurchaseServer()).marker, true, 'the purchase server starts afterwards');
});

for (const version of [1, 2]) {
  test(`a journal of version ${version} stops the start with the exact files to move, and the start works once they are moved`, LIMIT, async t => {
    const w = await world(t), base = realpathSync(w.key), journal = base + '.purchases.json', initialized = base + '.purchase-initialized';
    const content = JSON.stringify({version, revision: 0, active: null, entries: {}});
    writeFileSync(journal, content);
    writeFileSync(initialized, '');
    writeFileSync(w.marker, '');
    const refused = await w.startPurchaseServer(w.key + '.never-written');
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /^Buyer startup refused: This keystore has a purchase journal of an earlier version/m);
    const include = ['.purchase-approvals.json', '.purchases.sqlite', '.purchases.sqlite-wal', '.purchases.sqlite-shm',
      '.wallet-journal.sqlite', '.wallet-journal.sqlite-wal'].map(suffix => base + suffix).join(', ') + ` and ${base}.wallet-journal.sqlite-shm whenever present.`;
    for (const part of [`Move ${journal} and ${initialized} aside together.`, `Include ${include}`,
      `Leave ${base}.purchase-only and ${base}.purchase-budget in place.`]) assert.ok(refused.stderr.includes(part), refused.stderr);
    assert.equal(refused.stderr.includes(PASSPHRASE), false);
    assert.equal(readFileSync(journal, 'utf8'), content, 'the old journal is unchanged');
    assert.deepEqual([existsSync(initialized), existsSync(w.lock)], [true, false]);

    for (const file of [journal, initialized]) renameSync(file, file + '.old');
    const started = await w.startPurchaseServer(journal);
    assert.doesNotMatch(started.stderr, /startup refused/);
    assert.equal(JSON.parse(readFileSync(journal, 'utf8')).version > 2, true, 'a new journal');
    assert.deepEqual([existsSync(initialized), started.marker], [true, true], 'the marker that stops the other server stayed');
    assert.equal(readFileSync(journal + '.old', 'utf8'), content);
  });
}

test('the other server refuses while a purchase server holds the lock, and the same approval works afterwards', LIMIT, async t => {
  const w = await world(t), server = await w.start('older'), approval = await w.approved(server);
  const purchase = await w.start('heldPurchaseStart'), before = readFileSync(w.lock, 'utf8');
  const refused = await server.call('demos_tx_submit', approval);
  assert.equal(refused.isError, true);
  saysWhatToDo(refused.text, w.lock);
  assert.deepEqual(w.node.writes(), [0, 0]);
  assert.equal(readFileSync(w.lock, 'utf8'), before, 'the lock of the other server is left alone');
  writeFileSync(join(w.stateDir, 'release'), '');
  await purchase.exited;
  assert.equal(existsSync(w.lock) || existsSync(w.marker), false, 'control: that start failed and left nothing');
  const paid = await server.call('demos_tx_submit', approval);
  assert.equal(JSON.parse(paid.text).status, 'included', paid.text);
  assert.deepEqual(w.node.writes(), [1, 1]);
});

test('a purchase server whose keystore folder takes no file names the setting to check, and writes nothing', LIMIT, async t => {
  const w = await world(t), before = readdirSync(w.dir).sort();
  let purchase;
  chmodSync(w.dir, 0o500);
  try {
    assert.throws(() => writeFileSync(join(w.dir, 'control'), ''), {code: 'EACCES'}, 'control: this user cannot write there');
    await assert.rejects(createPurchaseJournal({keystorePath: w.key}).withLock(assert.fail), {code: 'journal_folder_not_writable'});
    purchase = await w.startPurchaseServer();
  } finally { chmodSync(w.dir, 0o700); }
  assert.deepEqual([purchase.marker, purchase.status], [false, 1]);
  assert.equal(purchase.stderr, 'Buyer startup refused: The folder of the keystore must be writable for the wallet lock; check DEMOS_KEYSTORE.\n');
  assert.deepEqual([readdirSync(w.dir).sort(), readdirSync(w.stateDir)], [before, []]);
  assert.deepEqual(w.node.writes(), [0, 0]);
});

test('a keystore with two hard links is refused by both servers with the same text, whichever name each one uses', LIMIT, async t => {
  const w = await world(t), second = join(w.dir, 'second.keystore');
  linkSync(w.key, second);
  const server = await w.start('older', second), approval = await w.approved(server);
  const before = readdirSync(w.dir).sort(), purchase = await w.startPurchaseServer();
  assert.deepEqual([purchase.marker, purchase.status], [false, 1]);
  assert.equal(purchase.stderr, `Buyer startup refused: ${keystoreLinked(realpathSync(w.key))}\n`);
  const paid = await server.call('demos_tx_submit', approval);
  assert.equal(paid.isError, true, paid.text);
  assert.ok(paid.text.includes(keystoreLinked(realpathSync(second))), paid.text);
  assert.deepEqual([readdirSync(w.dir).sort(), w.node.writes()], [before, [0, 0]], 'no lock, no marker, no signature');
  rmSync(second);
  assert.equal((await w.startPurchaseServer()).marker, true, 'the purchase server starts with one name');
});

for (const [when, name, writes] of [['before the signature', 'getAddressNonce', [0, 0]], ['after the signature', 'confirmTx', [1, 0]], ['during the broadcast', 'broadcastTx', [1, 1]]]) {
  test(`a server that stops ${when} leaves the lock, and both servers refuse with the steps to take`, LIMIT, async t => {
    const w = await world(t), server = await w.start('older'), approval = await w.approved(server);
    const request = w.node.hold(name);
    server.call('demos_tx_submit', approval);
    await request.arrived;
    server.process.kill('SIGKILL');
    await server.exited;
    request.release();
    const left = readFileSync(w.lock, 'utf8');
    // A dead process does not make the lock free: its last payment may have gone out.
    assert.throws(() => process.kill(JSON.parse(left).pid, 0), {code: 'ESRCH'});

    const purchase = await w.startPurchaseServer();
    assert.deepEqual([purchase.marker, purchase.status], [false, 1]);
    saysWhatToDo(purchase.stderr, w.lock);
    const next = await w.start('older', w.key, mkdtempSync(join(w.dir, 'state-')));
    // Its write tools stay off, so the refusal is read from its safety report.
    const info = await next.call('demos_network_info');
    saysWhatToDo(JSON.parse(info.text).safety.writes, w.lock);
    assert.equal((await next.call('demos_tx_prepare', {to: PAYEE, amount_dem: '1'})).isError, true);
    assert.deepEqual(w.node.writes(), writes, 'nothing more was signed or sent');
    assert.equal(readFileSync(w.lock, 'utf8'), left, 'nobody removed the lock');
  });
}
