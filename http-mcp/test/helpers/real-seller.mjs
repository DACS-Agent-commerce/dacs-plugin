// The real seller command from a checkout of the public dacs-sdk, against that checkout's own simulated node on this machine. The
// seller runs in a process of its own, started by its packed unit's start line. Of its code only the deployment record is another
// one: the record names the node, and the released record names the public node. The checkout's test helpers also set the two
// purchase switches, so `sellerTools` first requires that both ship on. DACS_SDK_SOURCE_DIR names the checkout, installed and
// built, as `node scripts/ci/seller-sdk.mjs <new directory>` at the repository root makes it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';

const SOURCE_DIR_ENV = 'DACS_SDK_SOURCE_DIR';
/** The dacs-sdk commit whose seller these tests run: the one that this package's lockfile names. */
export const { dacsSdkSourceCommit: SELLER_COMMIT } = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'));
/** The `skip` option of a test that needs the seller: false with a checkout and in CI, where a missing checkout fails the test, else the reason. */
export const SELLER_SKIP = process.env[SOURCE_DIR_ENV] || process.env.CI ? false : `${SOURCE_DIR_ENV} names no dacs-sdk checkout, so the real seller is not started`;
const READY_TIMEOUT_MS = 60_000, DAY_MS = 86_400_000;

let tools;
/** The checkout's own seller helpers. Fails with the missing part's name for another commit, an unbuilt checkout or a switch that ships off. */
export async function sellerTools() {
  if (tools) return tools;
  assert.ok(process.env[SOURCE_DIR_ENV], `${SOURCE_DIR_ENV} names no dacs-sdk checkout`);
  const app = realpathSync(process.env[SOURCE_DIR_ENV]), seller = join(app, 'packages', 'dacs-seller'), helpers = join(seller, 'test', 'helpers');
  assert.equal(execFileSync('git', ['-C', app, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), SELLER_COMMIT, 'the dacs-sdk checkout is at the seller commit');
  const shipped = (...path) => readFileSync(join(app, 'packages', ...path), 'utf8');
  assert.match(shipped('dacs-seller', 'src', 'kit-operation-guard.mjs'), /^export const KIT_OPERATION_GUARD = 'testnet-tp1';$/m, 'the seller ships with its operations on');
  assert.match(shipped('dacs-client', 'src', 'dacs', 'purchase-admission-state.mjs'), /^export const PURCHASE_ADMISSION = 'testnet-tp1';$/m, 'the client ships with purchases on');
  const load = (...path) => import(pathToFileURL(join(...path)).href);
  const [cli, { cliFixtureLoader }, { startSharedInstalledPurchaseNode }, { makeFixtureDeploymentRecord }, { WORLD_RECEIPT_FEE_CEILINGS }, { freePort }, { SELLER_SESSION_KEY_FILE }] = await Promise.all([
    load(helpers, 'installed-cli-world.mjs'), load(helpers, 'cli-fixture-loader.mjs'), load(helpers, 'cli-https-fixture-node.mjs'), load(helpers, 'fixture-deployment-record.mjs'),
    load(app, 'test', 'kit-client', 'shared-purchase-node.mjs'), load(helpers, 'caddy-harness.mjs'), load(seller, 'src', 'cli', 'config.mjs')]);
  // The seller's process gets the Node options of this test run too.
  const loaderFor = (options) => {
    const loader = cliFixtureLoader({ app, ...options }), own = process.env.NODE_OPTIONS;
    return own ? { ...loader, env: { ...loader.env, NODE_OPTIONS: `${own} ${loader.env.NODE_OPTIONS}` } } : loader;
  };
  return tools = { ...cli, app, loaderFor, startSharedInstalledPurchaseNode, makeFixtureDeploymentRecord, WORLD_RECEIPT_FEE_CEILINGS, freePort, SELLER_SESSION_KEY_FILE };
}

const privateDirectory = (...path) => { const directory = join(...path); mkdirSync(directory, { mode: 0o700 }); chmodSync(directory, 0o700); return directory; };

/** One exchange with a loopback server over `client` (node:http or node:https): `{ status, headers, body }`. */
const exchange = (client, url, { method = 'GET', headers, body, ca } = {}) => new Promise((resolve, reject) => {
  const sent = client.request(url, { method, headers, ca, agent: false }, async (reply) => {
    try {
      const chunks = [];
      for await (const chunk of reply) chunks.push(chunk);
      resolve({ status: reply.statusCode, headers: reply.headers, body: Buffer.concat(chunks) });
    } catch (error) { reject(error); }
  });
  sent.on('error', reject);
  sent.end(body);
});

/** The node's answer to the request a server's fetch made for its own node origin, as a fetch Response. */
export async function nodeExchange({ rpcUrl, ca }, input, init = {}) {
  const { pathname, search } = new URL(String(input)), { body } = init;
  const reply = await exchange(https, new URL(pathname + search, rpcUrl), { method: init.method ?? 'GET', headers: { 'content-type': 'application/json' }, body, ca });
  return new Response(reply.body, { status: reply.status, headers: { 'content-type': reply.headers['content-type'] ?? 'application/json' } });
}

/**
 * Sets up a seller at `publicOrigin` whose Listing the simulated node holds, ready for its `start` command. Resolves `{ node, listing,
 * claim, locator, record(options), start(record) }`. `record` writes a deployment record for the node: signed now by the record's
 * own key, with `ageDays` signed that long ago, with `forged` under a signature of other bytes. `start(record)` runs the command and
 * resolves its launch: `{ url, output(), stop(), exit }`, with `url` null when the command ended by itself. All of it is closed after the test.
 */
export async function preparedSeller(t, { publicOrigin }) {
  const kit = await sellerTools(), { app } = kit, defer = kit.closeInReverse(t);
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'real-seller-')));
  chmodSync(work, 0o700);
  defer(() => rmSync(work, { recursive: true, force: true }));
  const stateFile = join(work, 'ledger.json');
  const node = await kit.startSharedInstalledPurchaseNode({ directory: work, stateFile, genesisHash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity });
  defer(() => node.close());
  const allowedPorts = [Number(new URL(node.rpcUrl).port)], loader = kit.loaderFor({ work, allowedPorts, nodeCa: node.caFile });
  const install = await kit.prepareInstalledSeller({ app, work, fixtureNode: node, loader, publicOrigin });
  defer(() => install.close());
  const { dataDirectory, listing } = install, [{ content: { to: locator } }] = JSON.parse(readFileSync(stateFile, 'utf8')).applied;
  // Buyers use delegated sessions, whose key the seller's own command makes.
  const { status, stderr } = await kit.runInstalledBin({ app, work, loader, args: ['session-key', '--data-dir', dataDirectory] });
  assert.equal(status, 0, stderr);
  await kit.runSellerUserChild({ operation: 'writeSellerConfig', env: loader.env, mode: 'same-user', input: { dataDirectory, config: { ...install.config,
    listener: { ...install.config.listener, port: await kit.freePort() }, delegatedSessions: { encryptionKeyPath: join(dataDirectory, kit.SELLER_SESSION_KEY_FILE) } } } });
  await kit.rewriteSellerStartConfig({ dataDirectory, loader, enrollmentAttestationKey: kit.FIXTURE_ENROLLMENT_KEY, receiptFeeCeilings: kit.WORLD_RECEIPT_FEE_CEILINGS });
  let made = 0;
  return { node, listing, locator, claim: listing.seller.identity.presentedBy,
    enroll: (buyerClaim) => kit.preparePaidPurchase({ node, sellerClaim: listing.seller.identity.presentedBy, buyerClaim }),
    record({ ageDays = 0, forged = false } = {}) {
      const record = kit.makeFixtureDeploymentRecord({ rpcUrl: node.rpcUrl, now: Date.now() - ageDays * DAY_MS, directory: privateDirectory(work, `record-${made += 1}`) });
      if (!forged) return record;
      const envelope = JSON.parse(readFileSync(record.paths.record, 'utf8')), { value } = envelope.signature, first = value[0] === 'A' ? 'B' : 'A';
      const text = readFileSync(record.paths.record, 'utf8').replace(value, first + value.slice(1)), digest = sha256Hex(text);
      writeFileSync(record.paths.record, text);
      writeFileSync(record.paths.digest, digest);
      return { ...record, digest };
    },
    async start(fixtureRecord) {
      const startWork = privateDirectory(work, `start-${made += 1}`), startLoader = kit.loaderFor({ work: startWork, allowedPorts, nodeCa: node.caFile, fixtureRecord });
      const launch = await kit.launchUnitStart({ app, work: startWork, dataDirectory, loader: startLoader });
      defer(() => launch.stop());
      return { ...launch, approving: (during) => kit.approvingAsks({ app, work: startWork, loader: startLoader, dataDirectory }, during) };
    } };
}

/**
 * A started and ready seller at `publicOrigin` that admits `buyerClaim`. Resolves preparedSeller's result with `answer(request)`, which
 * passes a request for the public origin to the seller's listener as its TLS proxy would, `requests`, the paths it passed, `output()` of
 * the seller, and `approving(during)`: runs `during()` while the operator approves, with the seller's own command, what the seller asks.
 */
export async function runningSeller(t, { publicOrigin, buyerClaim }) {
  const seller = await preparedSeller(t, { publicOrigin }), { host } = new URL(publicOrigin), requests = [];
  seller.enroll(buyerClaim);
  const launch = await seller.start(seller.record());
  assert.ok(launch.url, `the seller did not start: ${launch.output().stderr}`);
  const ask = ({ method, path, headers, body }) => exchange(http, new URL(path, launch.url), { method, headers: { ...headers, host }, body: body?.length ? body : undefined });
  for (const end = Date.now() + READY_TIMEOUT_MS; ; await new Promise((resolve) => { setTimeout(resolve, 250); })) {
    const ready = await ask({ method: 'GET', path: '/ready' });
    if (ready.status === 200) break;
    assert.ok(Date.now() < end, `the seller is not ready: ${ready.body} ${launch.output().stderr}`);
  }
  return { ...seller, requests, output: launch.output, approving: launch.approving, async answer(request) {
    const reply = await ask(request);
    requests.push({ path: request.path, status: reply.status });
    return reply;
  } };
}
