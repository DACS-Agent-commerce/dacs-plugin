// Run by hand, never by a test run: one real purchase on the public testnet with a throwaway key. It spends testnet DEM.
//
//   node stdio-mcp/buyer/test/live/testnet-purchase.mjs --settings <absolute path of settings.json> [--readback <purchase id>]
//
// It starts the built plugin as one child whose purchase activation a test-only hook sets, for that child alone. A person approves
// Start and Pay on the page that the child names; nothing here approves. With --readback it only reads a purchase of the same
// state folder. The settings file holds paths and public values, never a private key or a passphrase. The state folder needs a saved daily
// limit of at least 40 DEM (limits.json, as BUYER.md shows). The child is stopped on every exit.
// The key and passphrase files stay: a purchase that stopped half-way is read with the same key. The person who ran it deletes them
// once the run is recorded, and after a failed run only when nobody needs to read it any more.
import {spawn, spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {readFileSync, statSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {SELLER_DATA_BEGIN, SELLER_DATA_END, SELLER_DATA_LABEL} from '../../src/seller-data.mjs';
import {archiveProblems, lockedArchives} from './scripted-node-purchase.mjs';

const REPO = fileURLToPath(new URL('../../../..', import.meta.url)), STDIO = join(REPO, 'stdio-mcp');
const HOOK = new URL('../helpers/activation-hook.mjs', import.meta.url).href;
// Allow both drains, all part limits and the final wait for a wallet lock. Record closing has no fixed limit.
const DAILY_CAP_DEM = '40', MAX_PRICE_OS = 1_000_000_000n, STOP_MS = 120_000;

const isText = value => typeof value === 'string' && value.length > 0;
const matches = pattern => value => typeof value === 'string' && pattern.test(value);
const isHttpsRoot = value => isText(value) && URL.canParse(value) && new URL(value).protocol === 'https:' && `${new URL(value).origin}/` === value;
const isHttpsOrigin = value => isText(value) && isHttpsRoot(`${value}/`);
const isPath = value => isText(value) && isAbsolute(value);
const isPrivateFile = value => {
  const found = isPath(value) ? statSync(value, {throwIfNoEntry: false}) : undefined;
  return Boolean(found?.isFile()) && (found.mode & 0o777) === 0o600;
};
/** The one form in which the client takes the key of the node: 32 bytes as 43 base64url characters, whose last one has no stray bits. Not hex. */
const isNodeKey = value => matches(/^[A-Za-z0-9_-]{43}$/)(value) && Buffer.from(value, 'base64url').toString('base64url') === value;
/** Every setting: its check and the one environment variable it goes to. The last three are arguments of the purchase tool. */
const SETTINGS = {
  rpcUrl: [isHttpsRoot, 'DACS_CHAIN_RPC_URL'],
  directoryOrigin: [isHttpsOrigin, 'DACS_DIRECTORY_ORIGIN'],
  trustedNodePublicKey: [isNodeKey, 'DACS_TRUSTED_NODE_PUBLIC_KEY'],
  stateDir: [isPath, 'DEMOS_STATE_DIR'],
  keystore: [isPrivateFile, 'DEMOS_KEYSTORE'],
  passphraseFile: [isPrivateFile, 'DEMOS_KEYSTORE_PASSPHRASE_FILE'],
  payee: [matches(/^0x[0-9a-f]{64}$/), 'DEMOS_RECIPIENT_ALLOWLIST'],
  listingId: [isText],
  listingVersion: [value => Number.isSafeInteger(value) && value > 0],
  seller: [matches(/^did:demos:agent:[0-9a-f]{64}$/)],
};

/** Returns the settings that `text` holds. Throws for text that is not a JSON object and for a missing, unknown or wrongly typed key. */
export function readSettings(text) {
  const settings = JSON.parse(text);
  if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('the settings are not a JSON object');
  const unknown = Object.keys(settings).filter(key => !Object.hasOwn(SETTINGS, key));
  if (unknown.length) throw new Error(`unknown setting: ${unknown.join(', ')}`);
  for (const [key, [accepts]] of Object.entries(SETTINGS)) {
    if (!Object.hasOwn(settings, key)) throw new Error(`missing setting: ${key}`);
    if (!accepts(settings[key])) throw new Error(`refused setting: ${key}`);
  }
  return settings;
}

/** The whole environment of the child. Nothing of the caller's environment reaches it. */
export function childEnvironment(settings) {
  const named = Object.entries(SETTINGS).filter(([, [, variable]]) => variable).map(([key, [, variable]]) => [variable, settings[key]]);
  return {...Object.fromEntries(named), DEMOS_NETWORK: 'testnet', DEMOS_DAILY_CAP_DEM: DAILY_CAP_DEM, DEMOS_WALLET_MODE: 'purchase-only',
    DEMOS_MCP_ENABLE_WRITES: '1', DACS_BUYER_WALLET_MODE: 'keystore', NODE_ENV: 'test', DACS_TEST_ACTIVATION_FIXTURE: 'testnet-tp1',
    NODE_OPTIONS: `--import=${HOOK}`};
}

/** Lists why no child may start: `changed` is what git says about the checkout, `archives` the problems of the installed archives. */
export function checkoutRefusals({changed, archives}) {
  return [...(changed ? ['the checkout is not clean'] : []), ...archives];
}

/**
 * Lists why the started child may not buy. `activation` is what the hook reported and `info` the child's own network answer. A
 * variable that the plugin does not read shows here as a value other than the setting. `identity` is null for the approved chain.
 */
export function childRefusals({activation, info, identity}, settings) {
  const {safety = {}} = info, refusals = [];
  if (activation?.shippedValue !== 'testnet-tp1' || activation.activationValue !== 'testnet-tp1') refusals.push('the shipped activation is not testnet-tp1');
  if (info.network !== 'testnet') refusals.push('the network is not testnet');
  if (info.rpc_url !== settings.rpcUrl) refusals.push('the plugin uses another node than rpcUrl');
  if (safety.daily_cap_dem !== DAILY_CAP_DEM) refusals.push('the plugin uses another daily cap');
  if (safety.recipient_allowlist !== '1 address(es)') refusals.push('the plugin does not hold exactly the one payee');
  if (identity !== null) refusals.push(`the live chain is not the approved testnet: ${identity}`);
  return refusals;
}

/** Returns the value inside one seller-data block of an answer. A value without its block, with the wrong label, cut, or invalid JSON is undefined. */
function opened(block) {
  if (block?.label !== SELLER_DATA_LABEL || block?.truncated !== false || typeof block?.text !== 'string') return undefined;
  const [begin, line, end, ...more] = block.text.split('\n');
  if (begin !== SELLER_DATA_BEGIN || end !== SELLER_DATA_END || more.length !== 0) return undefined;
  try { return JSON.parse(line); } catch { return undefined; }
}

/** Lists why the Listing in this answer of the plugin may not be bought. */
export function listingRefusals(answer, settings) {
  const [verified, price, payee] = [answer.verified, answer.price, answer.payee].map(opened);
  const inDem = price?.currency === 'DEM' && /^[1-9][0-9]*$/.test(price.amountOs), refusals = [];
  if (verified !== true) refusals.push('the Listing is not verified');
  if (!inDem || BigInt(price.amountOs) > MAX_PRICE_OS) refusals.push('the price is not a DEM price of at most 1 DEM');
  if (payee?.address !== settings.payee) refusals.push('the payee is not the one in the settings');
  return refusals;
}

/** Runs `work` and then, whatever happened, stops `child` and waits for its end. An interrupt ends the work first. */
export async function withChild(child, work) {
  const ended = once(child, 'exit'), interrupted = Promise.withResolvers(), interrupt = () => interrupted.reject(new Error('interrupted'));
  const early = ended.then(([code, signal]) => { throw new Error(`the plugin ended early: ${signal ?? code}`); });
  process.on('SIGINT', interrupt).on('SIGTERM', interrupt);
  try {
    return await Promise.race([work(), early, interrupted.promise]);
  } finally {
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
    await ended;
    clearTimeout(force);
    process.off('SIGINT', interrupt).off('SIGTERM', interrupt);
  }
}

/** Speaks MCP with `child` over its input and output. `tool` calls one tool once and never again. */
async function connect(child) {
  const waiting = new Map();
  let last = 0;
  createInterface({input: child.stdout}).on('line', line => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const send = message => child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', ...message})}\n`);
  const request = (method, params) => new Promise(resolve => {
    last += 1;
    waiting.set(last, resolve);
    send({id: last, method, params});
  });
  await request('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'testnet-purchase', version: '0'}});
  send({method: 'notifications/initialized'});
  return async (name, args = {}) => {
    const {error, result} = await request('tools/call', {name, arguments: args}), text = result?.content?.map(part => part.text).join('');
    if (error || result.isError) throw new Error(`${name}: ${error?.message ?? text}`);
    return JSON.parse(text);
  };
}

/** What git says about the checkout `repo`. Throws when git fails, so an unreadable checkout never counts as a clean one. */
export function git(repo, ...args) {
  const {status, stdout, stderr, error} = spawnSync('git', ['-C', repo, ...args], {encoding: 'utf8'});
  if (error || status !== 0) throw new Error(`git ${args[0]}: ${error?.message ?? stderr.trim()}`);
  return stdout.trim();
}

const show = (what, value) => process.stdout.write(`${JSON.stringify({at: new Date().toISOString(), [what]: value}, null, 2)}\n`);
const stopOn = refusals => { if (refusals.length) throw new Error(`refused: ${refusals.join('; ')}`); };

/** Reads the live chain identity as the buyer does. Returns null for the approved testnet, or the code of the refusal. */
async function readIdentity({rpcUrl}) {
  const {createTestnetAdmission} = await import('../../src/admission.mjs');
  return createTestnetAdmission({rpcUrl}).admit().then(() => null, error => error.code ?? error.message);
}

async function main() {
  const {values: {settings: file, readback}} = parseArgs({options: {settings: {type: 'string'}, readback: {type: 'string'}}});
  const settings = readSettings(readFileSync(file, 'utf8')), locked = lockedArchives(REPO);
  // npm checked the sha512 of each archive it installed and wrote it down here.
  const installed = root => JSON.parse(readFileSync(join(root, 'node_modules/.package-lock.json'), 'utf8')).packages;
  const archives = [STDIO, join(STDIO, 'buyer')].flatMap(root => archiveProblems(locked, installed(root)));
  stopOn(checkoutRefusals({changed: git(REPO, 'status', '--porcelain'), archives}));
  show('run', {head: git(REPO, 'rev-parse', 'HEAD'), archives: locked});

  const child = spawn(process.execPath, [join(STDIO, 'dist/index.js')], {env: childEnvironment(settings), stdio: ['pipe', 'pipe', 'inherit', 'ipc']});
  const reported = once(child, 'message').then(([message]) => message);
  await withChild(child, async () => {
    const activation = await reported, tool = await connect(child), {listingId, listingVersion: version, seller} = settings;
    const info = await tool('demos_network_info');
    stopOn(childRefusals({activation, info, identity: await readIdentity(settings)}, settings));
    show('network', info);
    if (readback !== undefined) return show('status', await tool('dacs_purchase_status', {purchaseId: readback}));
    const listing = await tool('dacs_get_listing', {listingId, version, seller});
    stopOn(listingRefusals(listing, settings));
    show('listing', listing);
    // Once. Whatever comes back, or nothing, is read with --readback and never bought again.
    const purchase = await tool('dacs_buy', {listingId, version, seller});
    show('purchase', purchase);
    process.stdout.write('Approve Start and Pay on the page. Press Enter here when the purchase has ended.\n');
    await once(process.stdin, 'data');
    return show('status', await tool('dacs_purchase_status', {purchaseId: purchase.purchaseId}));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
  process.stdin.unref?.();
}
