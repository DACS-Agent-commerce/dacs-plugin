// Starts one of the two real entries for a test: behind the test hooks, on a terminal of its own, with a wallet, a state folder and a scenario in
// one private folder. Nothing it starts can reach the network. Each start has its own process and folder, and `close` removes both.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {contentHash} from '@kynesyslabs/dacs/canonical';
import {LATEST_PROTOCOL_VERSION} from '@modelcontextprotocol/sdk/types.js';
import {entropyToMnemonic} from '@scure/bip39';
import {wordlist} from '@scure/bip39/wordlists/english.js';
import {encryptMnemonic, writeKeystore} from '../../../dist/keystore.js';
import {STDIO_PURCHASE_ACTIVATION} from '../../src/activation.mjs';
import {trustedNode} from '../helpers/enrollment-proof-fixture.mjs';
import {createPageDriver} from '../helpers/page-driver.mjs';
import {readBuyerTestCounts, readBuyerTestEvents} from '../helpers/test-counts.mjs';
import {activeRow} from './fixtures/directory-rows.mjs';
import {CLAIM, LOCATOR, MARKER, PUB, record, revocationFixture} from './fixtures/listing.mjs';
import {BUYER_ADDRESS} from './signer-world.mjs';

export {createPageDriver};

const START_MS = 30_000, EXIT_MS = 5_000, OS_PER_DEM = 1_000_000_000n, PASSPHRASE = 'fixture passphrase';
export const NODE_URL = 'https://rpc.invalid/', DIRECTORY_ORIGIN = 'https://directory.invalid';
const pathOf = name => fileURLToPath(new URL(name, import.meta.url));
const ENTRIES = {plugin: pathOf('../../../dist/index.js'), standalone: pathOf('../../src/server.mjs')};
const launcherFile = pathOf('../helpers/pty-launcher.py'), relayFile = pathOf('../helpers/terminal-relay.mjs');

/** Every option with the values it takes. */
const OPTIONS = {
  entry: ['plugin', 'standalone'],
  activation: ['none', 'held', 'testnet-tp1'],
  identity: ['testnet', 'mainnet'],
  directoryScenario: ['supported', 'unsupported', 'invalid', 'revoked'],
  dailyCapDem: [200, 10],
  stop: ['none', 'state-kill', 'state-stop', 'keystore-kill'],
  stateDir: ['directory', 'missing', 'file', 'symlink'],
  legacyRpcOnly: [false, true],
  preloadFault: ['none', 'drop-node-options', 'swap-activation'],
};
/** A frozen copy of the options. Throws for anything but a plain object with exactly these own values, and names the first field that is wrong. */
function checkedOptions(given) {
  const isPlain = given !== null && typeof given === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(given));
  const fields = isPlain ? Object.getOwnPropertyDescriptors(given) : {}, options = {};
  if (!isPlain || Reflect.ownKeys(fields).some(name => !Object.hasOwn(OPTIONS, name) || !('value' in fields[name]))) throw new TypeError('invalid options');
  for (const [name, values] of Object.entries(OPTIONS)) {
    const value = fields[name]?.value;
    const conflicts = (name === 'stateDir' && value !== 'directory' && options.stop !== 'none') || (name === 'preloadFault' && value !== 'none' && options.activation === 'none');
    if (!values.includes(value) || conflicts) throw new TypeError(`invalid ${name}`);
    options[name] = value;
  }
  return Object.freeze(options);
}

// One line for each hook, in the order in which a child loads them.
const hooks = new Map();
const activationHook = new URL('../helpers/activation-hook.mjs', import.meta.url).href; hooks.set('activation', `--import="${activationHook}"`);
const nodeHook = new URL('../helpers/entry-node-hook.mjs', import.meta.url).href; hooks.set('node', `--import="${nodeHook}"`);
const signHook = new URL('../helpers/keystore-sign-hook.mjs', import.meta.url).href; hooks.set('sign', `--import="${signHook}"`);
const sellerHook = new URL('../helpers/seller-connector-hook.mjs', import.meta.url).href; hooks.set('seller', `--import="${sellerHook}"`);
const observeHook = new URL('../helpers/entry-observe-hook.mjs', import.meta.url).href; hooks.set('observe', `--import="${observeHook}"`);

/** The NODE_OPTIONS text of a child. It leaves out the hooks named in `omit`, and the activation hook when the shipped value is used. */
export function preloadOptions({activation, omit = []}) {
  return [...hooks].filter(([name]) => !omit.includes(name) && (name !== 'activation' || activation !== 'none')).map(([, option]) => option).join(' ');
}

const filesIn = root => ({countsPath: join(root, 'counts.json'), scenario: join(root, 'scenario.json'), keystore: join(root, 'keys', 'wallet.json'),
  state: join(root, 'state'), moved: join(root, 'state-moved'), target: join(root, 'state-target')});

/** The whole environment of a child whose private folder is `root`. */
export function entryEnvironment({activation, identity, dailyCapDem, legacyRpcOnly, preloadFault}, root) {
  const files = filesIn(root), selected = preloadFault === 'swap-activation' ? {held: 'testnet-tp1', 'testnet-tp1': 'held'}[activation] : activation;
  return {
    PATH: process.env.PATH, HOME: root, TMPDIR: root, NODE_ENV: 'test',
    NODE_OPTIONS: preloadOptions({activation, omit: preloadFault === 'drop-node-options' ? ['activation'] : []}),
    ...(activation !== 'none' && {DACS_TEST_ACTIVATION_FIXTURE: selected}),
    DEMOS_NETWORK: 'testnet', DEMOS_WALLET_MODE: 'purchase-only', DACS_BUYER_WALLET_MODE: 'keystore', DEMOS_MCP_ENABLE_WRITES: '1',
    DEMOS_STATE_DIR: files.state, DEMOS_KEYSTORE: files.keystore, DEMOS_KEYSTORE_PASSPHRASE: PASSPHRASE, DEMOS_DAILY_CAP_DEM: String(dailyCapDem),
    [legacyRpcOnly ? 'DEMOS_RPC_URL' : 'DACS_CHAIN_RPC_URL']: NODE_URL, DACS_DIRECTORY_ORIGIN: DIRECTORY_ORIGIN, DACS_TRUSTED_NODE_PUBLIC_KEY: trustedNode.publicKey,
    DACS_BUYER_TEST_COUNTS: files.countsPath, DACS_BUYER_TEST_DIRECTORY: files.scenario, DACS_BUYER_TEST_IDENTITY: identity,
  };
}

// The fixture node asks 1 DEM as its network fee. The order record costs that, 1 DEM gas and 1 DEM for its storage.
const PRICE = {amount: '1', currency: 'DEM'}, CREATE_DEM = 3n, PAYEE = `0x${PUB}`;
/**
 * What the node and the Directory answer: a signed Listing for 1 DEM, its Directory row and chain records, and the one payment that fits it. Every
 * time follows `now`. `'unsupported'` has a negotiable price, the row of `'invalid'` lacks its readiness, and `'revoked'` has a signed marker.
 */
export function scenarioOf(name, now = Date.now()) {
  const pricing = name === 'unsupported' ? {kind: 'negotiable', bandCenter: PRICE, minPct: 10, maxPct: 10} : {kind: 'fixed', price: PRICE};
  const {listing, marker, binding} = revocationFixture({pricing}, {now}), shown = activeRow(), isRevoked = name === 'revoked';
  const listingPin = {listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing)};
  const row = activeRow({...listingPin, anchor: {kind: 'storage-program', locator: LOCATOR}, seller: {...shown.seller, primaryClaim: listing.seller.identity.presentedBy},
    pricing: {...shown.pricing, kind: pricing.kind, priceHint: PRICE.amount}, catalogObservedAt: now - 60_000, ...(isRevoked && {status: 'revoked', revocation: binding})});
  if (name === 'invalid') delete row.transactionReadiness;
  return {now, seller: CLAIM, participants: [CLAIM, `did:demos:agent:${BUYER_ADDRESS.slice(2)}`], listingPin, row,
    programs: {[LOCATOR]: record(listing), ...(isRevoked && {[MARKER]: record(listing, {storageAddress: MARKER, data: marker})})},
    payment: {payee: PAYEE, amountOs: String(OS_PER_DEM), feeCeilingOs: String((18n - CREATE_DEM) * OS_PER_DEM)}};
}
/** What the four pages of that purchase show, for the page driver. */
const cardsOf = ({listingPin: {listingId, version}}) => ({
  1: [`<b>START the purchase of ${listingId}</b>`, '<td>Approval</td><td>Start</td>', `<td>Listing</td><td>${listingId} v${version}</td>`, '<td>Price</td><td>1 DEM</td>', `<td>Payee</td><td>${PAYEE}</td>`],
  create: [`<b>RECORD the Agreement for ${CREATE_DEM} DEM</b>`],
  2: [`<b>PAY 1 DEM → ${CLAIM}</b>`, '<td>Approval</td><td>Pay</td>', `<td>Payee</td><td>${PAYEE}</td>`],
  payment: [`<b>PAY 1 DEM → ${PAYEE}</b>`],
});

const isAlive = pid => { try { return process.kill(pid, 0); } catch { return false; } };
/** True when the promise settles within the time. */
async function settles(promise, ms) {
  const timer = new AbortController();
  const isSettled = await Promise.race([promise.then(() => true, () => true), wait(ms, false, {signal: timer.signal}).catch(() => false)]);
  timer.abort();
  return isSettled;
}
/** Each approval link in the bytes of a terminal, in order. The terminal shows them one after the other without a break. */
async function* linksIn(terminal) {
  let text = '';
  for await (const chunk of terminal.setEncoding('utf8')) {
    text += chunk;
    for (let found; (found = /http:\/\/127\.0\.0\.1:\d{1,5}\/a\/[\w-]{43}/.exec(text)); text = text.slice(found.index + found[0].length)) yield found[0];
  }
}

/**
 * Starts a program with exactly this environment on a private terminal. Returns its three streams, the `links` on its terminal, its `messages` so far,
 * `sync()` for those already sent, `started` with its process number, `finished` with `{code, signal, isLost}`, and `stop()`.
 */
export function startUnderTerminal({command, args, env}) {
  const launcher = spawn('python3', [launcherFile, process.execPath, relayFile], {env: {PATH: process.env.PATH}, stdio: ['pipe', 'pipe', 'pipe', 'ipc', 'pipe']});
  const {stdin, stdout, stderr} = launcher, messages = [], started = Promise.withResolvers();
  let end, synced;
  stdin.on('error', () => {});
  launcher.on('message', given => {
    if ('pid' in given) started.resolve(given.pid);
    else if ('message' in given) messages.push(given.message);
    else if ('synced' in given) synced.resolve();
    else end = given;
  });
  launcher.send({command, args, env}, () => {});
  started.promise.catch(() => {});
  const finished = (async () => {
    await Promise.all([once(launcher, 'exit'), once(launcher, 'disconnect')]);
    started.reject(new Error('the program did not start'));
    synced?.reject(new Error('the program ended'));
    if (end) return {...end, isLost: false};
    // The launcher is gone without a word about the program, which is in its process group.
    const pid = await started.promise.catch(() => undefined);
    try { process.kill(-launcher.pid, 'SIGKILL'); } catch { /* The group is empty. */ }
    for (let left = EXIT_MS; pid && isAlive(pid) && left > 0; left -= 20) await wait(20);
    if (pid && isAlive(pid)) throw new Error('the program is still running');
    return {code: null, signal: null, isLost: true};
  })();
  finished.catch(() => {});

  async function sync() {
    synced = Promise.withResolvers();
    launcher.send({sync: true}, () => {});
    await Promise.race([synced.promise, finished]);
  }
  /** Ends the input and waits for the end. A program that stays is ended by force, first by the relay, then with its whole group. */
  async function stop() {
    stdin.end();
    let wasForced = false;
    for (const force of [() => launcher.kill('SIGTERM'), () => process.kill(-launcher.pid, 'SIGKILL')]) {
      if (await settles(finished, EXIT_MS)) break;
      wasForced = true;
      force();
    }
    return {...await finished, wasForced};
  }
  return {stdin, stdout, stderr, links: linksIn(launcher.stdio[4]), messages, sync, started: started.promise, finished, stop};
}

/** The client's side of the protocol over the two pipes. Every result is handed on as it came. */
function openProtocol({stdin, stdout}) {
  const waiting = new Map();
  let last = 0, closed;
  function end(error) {
    closed ??= error;
    for (const {reject} of waiting.values()) reject(closed);
    waiting.clear();
  }
  const send = message => stdin.write(`${JSON.stringify({jsonrpc: '2.0', ...message})}\n`);
  createInterface({input: stdout}).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return end(new Error('the entry wrote something else to its protocol output')); }
    const {id, method, result, error} = message, call = method === undefined ? waiting.get(id) : undefined;
    if (!call) return undefined;
    waiting.delete(id);
    return error ? call.reject(Object.assign(new Error(error.message), {code: error.code})) : call.resolve(result);
  });
  return {end, notify: method => send({method}), request(method, params) {
    if (closed) return Promise.reject(closed);
    const call = Promise.withResolvers();
    waiting.set(++last, call);
    send({id: last, method, params});
    return call.promise;
  }};
}

/** Writes the private folder: the scenario, a wallet made for tests and an empty state folder. */
function writeFolder(root, scenario) {
  const files = filesIn(root);
  for (const folder of [dirname(files.keystore), files.state]) mkdirSync(folder, {mode: 0o700});
  writeFileSync(files.scenario, JSON.stringify(scenario), {mode: 0o600});
  writeKeystore(files.keystore, encryptMnemonic(entropyToMnemonic(new Uint8Array(32).fill(3), wordlist), PASSPHRASE, {N: 2 ** 14, address: BUYER_ADDRESS}));
}
/** Puts the stop marker or the wrong state folder in place, once the entry runs, and checks what is there. */
function changeFolder(root, {stop, stateDir}) {
  const {keystore, state, moved, target} = filesIn(root);
  const marker = {'state-kill': join(state, 'KILL'), 'state-stop': join(state, 'STOP'), 'keystore-kill': join(dirname(realpathSync(keystore)), 'KILL')}[stop];
  if (marker) writeFileSync(marker, '', {mode: 0o600});
  if (stateDir !== 'directory') renameSync(state, moved);
  if (stateDir === 'file') writeFileSync(state, '', {mode: 0o600});
  if (stateDir === 'symlink') { mkdirSync(target, {mode: 0o700}); symlinkSync(target, state); }
  const found = lstatSync(state, {throwIfNoEntry: false});
  const isThere = {directory: found?.isDirectory(), missing: found === undefined, file: found?.isFile(), symlink: found?.isSymbolicLink()}[stateDir];
  if (!isThere || (marker && !lstatSync(marker).isFile())) throw new Error('the state folder is not as asked');
}

/**
 * Starts one real entry and returns `{client, countsPath, page, close}`. `client` has the `initializeResult`, `listTools()` and `callTool({name, arguments})`,
 * `page` is the page driver of the first purchase, and the counts are read from `countsPath` before `close()`. Every option must be given. A start that
 * fails removes everything before it rejects, and an error of that removal is the `cleanup` of the rejection.
 */
export async function startEntry(given) {
  const options = checkedOptions(given), scenario = scenarioOf(options.directoryScenario), root = mkdtempSync(join(tmpdir(), 'entry-')), {countsPath} = filesIn(root);
  const live = new AbortController(), purchase = Promise.withResolvers();
  const expected = options.activation === 'none' ? [] : [{kind: 'dacs-test-activation', heldConstant: STDIO_PURCHASE_ACTIVATION, activationValue: options.activation}];
  let program, protocol, closing, errors = '', isRunning = false, hasPurchase = false;
  const checkActivation = () => { if (!isDeepStrictEqual(program.messages, expected)) throw new Error('the activation read back is not the one asked for'); };

  const close = () => closing ??= (async () => {
    const problems = [], attempt = async work => { try { await work(); } catch (error) { problems.push(error); } };
    live.abort();
    purchase.resolve();
    protocol?.end(new Error('the test entry is closed'));
    if (program) {
      await attempt(async () => {
        const {code, signal, isLost, wasForced} = await program.stop();
        if (isLost || wasForced || (isRunning && code !== 0)) throw new Error(`the test entry ended with ${signal ?? code}${isLost ? ', after its launcher' : ''}${wasForced ? ', by force' : ''}`);
      });
      if (isRunning) await attempt(checkActivation);
    }
    await attempt(() => rmSync(root, {recursive: true, force: true}));
    if (lstatSync(root, {throwIfNoEntry: false})) problems.push(new Error('the private folder is still there'));
    if (problems.length) throw new AggregateError(problems, problems.map(({message}) => message).join('; '));
  })();

  /** Everything that has to be there before the first tool call. */
  async function begin() {
    const initializeResult = await protocol.request('initialize', {protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: {name: 'entry-fixture', version: '1'}});
    protocol.notify('notifications/initialized');
    await program.sync();
    checkActivation();
    readBuyerTestCounts(countsPath);
    if (!readBuyerTestEvents(countsPath).armed.network) throw new Error('the network is not observed');
    changeFolder(root, options);
    return initializeResult;
  }
  try {
    writeFolder(root, scenario);
    program = startUnderTerminal({command: process.execPath, args: [ENTRIES[options.entry]], env: entryEnvironment(options, root)});
    program.stderr.setEncoding('utf8').on('data', text => { errors = (errors + text).slice(-4_000); });
    protocol = openProtocol(program);
    const timer = new AbortController();
    const initializeResult = await Promise.race([begin(), program.finished.then(({code}) => { throw new Error(`the test entry ended at its start with ${code}: ${errors.trim()}`); }),
      wait(START_MS, undefined, {signal: timer.signal}).then(() => { throw new Error('the test entry did not start in time'); })]).finally(() => timer.abort());
    isRunning = true;
    program.finished.finally(() => protocol.end(new Error('the test entry ended'))).catch(() => {});
    const request = async (method, params) => { checkActivation(); return protocol.request(method, params); };
    return Object.freeze({countsPath, close, client: Object.freeze({initializeResult, listTools: () => request('tools/list', {}), callTool({name, arguments: args}) {
      const answer = request('tools/call', {name, arguments: args});
      if (name === 'dacs_buy') { hasPurchase = true; answer.then(purchase.resolve, purchase.resolve); }
      return answer;
    }}), page: createPageDriver({links: program.links, pending: purchase.promise, cards: cardsOf(scenario), hasStarted: () => hasPurchase, signal: live.signal})});
  } catch (error) {
    await close().catch(cleanup => { error.cleanup = cleanup; });
    throw error;
  }
}
