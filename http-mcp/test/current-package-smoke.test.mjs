// Current tester package smoke: the exact tarball `npm pack --offline
// --ignore-scripts` writes from this checkout, compared with the checkout and
// then run from a test-owned extraction. Child processes get a fresh env
// (PATH/TMPDIR plus the documented server settings), never a HOME override.
//
// STAGED RUNTIME, NOT A CLEAN INSTALL: the tarball is extracted by this test
// into <tmp>/project/node_modules/<plugin>, and the other production
// dependencies are LINKED from this checkout's existing node_modules after each
// one is checked against package-lock.json. Every child runs with
// --preserve-symlinks, so a module resolves only by its place in that project:
// a package the project lacks is not found in the checkout. No npm install,
// cache or registry is used, so a genuine clean-machine `npm install <tarball>`
// is not proven here (overnight-package.test.mjs does that). Every chain,
// directory, seller and proof service is a SIMULATED loopback fixture: not
// testnet, ChatGPT, payment, Listing/Vet or security evidence.
//
// Tarball: DACS_CURRENT_PACKAGE_TGZ (with its pack.json alongside) checks that
// one instead of a fresh pack.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createHttpsServer } from 'node:https';
import { createServer } from 'node:net';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isolatedNpmEnv } from '../scripts/candidate-archives.mjs';
import { parseTarEntries, checkShippedFileSet, checkRuntimeGraphFiles, walletAssetsFor, fetchAsset, checkAssetResponse, checkToolSet, checkHealthUnconfigured } from '../scripts/check-embedded-wallet-package.mjs';
import { importFindings, inside, probePort } from '../scripts/check-offline-tester-package.mjs';
import { forbiddenPackagePaths } from '../scripts/package-paths.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const SOURCE = realpathSync(resolve(here, '..'));
const PACKAGE_NAME = '@dacs-agent-commerce/dacs-chatgpt-plugin';
const SDK_PACKAGES = ['@kynesyslabs/dacs', '@kynesyslabs/dacs-client', '@kynesyslabs/demosdk'];
const CANARY = 'public/portal/__installed-copy-canary.txt';
const ENTRYPOINTS = ['bin/dacs-ops-health.mjs', 'src/ops/health.mjs', 'src/ops/purchase-timeline.mjs', 'src/ops/output-text.mjs', 'bin/dacs-chatgpt-plugin.mjs',
  'bin/dacs-chatgpt-offline-test.mjs', 'bin/offline-fixtures/operator.mjs', 'src/app.mjs', 'src/portal/routes.mjs', 'src/sdk/switch-on.mjs', 'src/util/display-text.mjs',
  'src/util/log-scrub.mjs', 'public/portal/index.html', 'public/portal/portal.js', 'public/portal/embedded-wallet-bridge.mjs', 'public/portal/embedded-wallet/main.mjs',
  'public/portal/embedded-wallet/sdk-provider.mjs', 'docs/OFFLINE-TESTER.md', 'docs/CURRENT-TESTER-PACKAGE.md'];

const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

const state = {};
// File-level: the staged project is shared by every test below.
after(() => { if (state.work) rmSync(state.work, { recursive: true, force: true }); });

/** A new folder for this file's runs. Node resolves bare specifiers up through every ancestor node_modules, so it lies under the first base with none above it. */
function workDir() {
  if (state.work) return state.work;
  const above = (dir) => { const out = []; for (let d = dir; ; d = dirname(d)) { if (existsSync(join(d, 'node_modules'))) out.push(join(d, 'node_modules')); if (d === dirname(d)) return out; } };
  const bases = [tmpdir(), '/tmp'].filter(existsSync).map((b) => realpathSync(b));
  const base = bases.find((b) => above(b).length === 0);
  assert.ok(base, `every staging base has an ancestor node_modules: ${bases.map((b) => above(b).join(',')).join('; ')}`);
  return state.work = realpathSync(mkdtempSync(join(base, 'dacs-cps-')));
}

/** The tarball to check and npm's report of it: the one DACS_CURRENT_PACKAGE_TGZ names, or a fresh pack of this checkout. */
function packedTarball(env = process.env) {
  if (env.DACS_CURRENT_PACKAGE_TGZ) {
    const tgz = resolve(env.DACS_CURRENT_PACKAGE_TGZ);
    return { tgz, report: readJson(join(dirname(tgz), 'pack.json')), source: 'DACS_CURRENT_PACKAGE_TGZ' };
  }
  const work = workDir(), out = join(work, 'pack'), npm = join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  mkdirSync(out);
  const report = JSON.parse(execFileSync(process.execPath, [npm, 'pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', out],
    { cwd: SOURCE, env: isolatedNpmEnv(work), encoding: 'utf8', timeout: 120_000, maxBuffer: 1 << 26 }));
  return { tgz: join(out, report[0].filename), report, source: 'npm pack of this checkout' };
}

// Paths (outside node_modules/) whose packed bytes differ from or are absent in `root`.
function sourceMismatches(entries, root) {
  const out = [];
  for (const [rel, bytes] of entries) {
    if (rel.startsWith('node_modules/')) continue;
    const abs = join(root, rel);
    if (!existsSync(abs)) out.push(`${rel}: absent from source`);
    else if (sha256(readFileSync(abs)) !== sha256(bytes)) out.push(`${rel}: bytes differ`);
  }
  return out;
}

// Source files the package.json "files" allowlist plus npm's always-included files select.
function expectedShipped(root) {
  const pkg = readJson(join(root, 'package.json'));
  const out = new Set(['package.json']);
  const walk = (rel) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(child);
      else if (e.isFile()) out.add(child);
    }
  };
  for (const entry of pkg.files) {
    const rel = entry.replace(/\/$/, '');
    if (!existsSync(join(root, rel))) continue;
    if (statSync(join(root, rel)).isDirectory()) walk(rel);
    else out.add(rel);
  }
  return out;
}

test('tarball receipt: npm-reported integrity/shasum and entry count equal the exact bytes', { timeout: 150_000 }, (t) => {
  const located = packedTarball(), tgz = readFileSync(located.tgz), [packed] = located.report;
  assert.equal(packed.name, PACKAGE_NAME);
  assert.equal(packed.integrity, `sha512-${createHash('sha512').update(tgz).digest('base64')}`);
  assert.equal(packed.shasum, createHash('sha1').update(tgz).digest('hex'));
  const entries = parseTarEntries(tgz);
  assert.equal(entries.size, packed.entryCount);
  assert.deepEqual([...entries.keys()].sort(), packed.files.map((f) => f.path).sort());
  Object.assign(state, { packed, entries });
  t.diagnostic(JSON.stringify({ from: located.source, sha256: sha256(tgz), entries: entries.size }));
});

test('source-bound inventory: every entry is this checkout byte-for-byte, the set equals the files allowlist, no forbidden path ships', () => {
  const { entries, packed } = state;
  assert.ok(entries, 'receipt test must pass first');
  // Control for the comparison itself: one altered byte is reported, nothing else.
  const altered = new Map([...entries].slice(0, 3));
  const [first] = altered.keys();
  altered.set(first, Buffer.concat([altered.get(first), Buffer.from('x')]));
  assert.deepEqual(sourceMismatches(altered, SOURCE), [`${first}: bytes differ`]);
  assert.deepEqual(sourceMismatches(entries, SOURCE), []);
  const own = [...entries.keys()].sort();
  assert.deepEqual(own, [...expectedShipped(SOURCE)].sort());
  for (const rel of ENTRYPOINTS) assert.ok(entries.has(rel), `entry point ${rel} ships`);
  assert.deepEqual(checkShippedFileSet(own, packed.bundled).findings, []);
  assert.deepEqual(forbiddenPackagePaths(own), []);
  assert.deepEqual(own.filter((p) => /^(deploy|test|scripts|vendor|wallet-build|references|node_modules)\//.test(p) || /(^|\/)\.env$/.test(p)), []);
  assert.deepEqual(checkRuntimeGraphFiles(entries), []);
  const pkg = JSON.parse(entries.get('package.json'));
  assert.deepEqual(pkg.bin, { 'dacs-chatgpt-plugin': './bin/dacs-chatgpt-plugin.mjs', 'dacs-ops-health': './bin/dacs-ops-health.mjs' });
  assert.equal(pkg.private, true);
});

test('SDK packages: none ships inside the package; the shipped manifest pins one exact version of each, the lock file its sha512, and the installed copy is that version', () => {
  const { entries, packed } = state;
  assert.ok(entries);
  assert.deepEqual(packed.bundled ?? [], []);
  const { dependencies } = JSON.parse(entries.get('package.json')), lock = readJson(join(SOURCE, 'package-lock.json')).packages;
  for (const name of SDK_PACKAGES) {
    const locked = lock[`node_modules/${name}`];
    assert.match(dependencies[name], /^\d+\.\d+\.\d+(?:-[0-9a-z.]+)?$/, `${name}: no range`);
    assert.equal(locked.version, dependencies[name], name);
    assert.match(locked.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/, name);
    assert.equal(readJson(join(SOURCE, 'node_modules', name, 'package.json')).version, dependencies[name], name);
  }
});

test('staged tester project: extracted package plus linked, lock-checked production dependencies; no dev dependency', (t) => {
  const { entries } = state;
  assert.ok(entries);
  const project = join(workDir(), 'project'), installed = join(project, 'node_modules', ...PACKAGE_NAME.split('/'));
  for (const [rel, bytes] of entries) {
    const dest = join(installed, rel);
    assert.ok(inside(installed, resolve(dest)), `safe path ${rel}`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
  }
  writeFileSync(join(project, 'package.json'), `${JSON.stringify({ name: 'dacs-current-package-smoke', version: '0.0.0', private: true }, null, 2)}\n`);
  const prod = Object.entries(readJson(join(SOURCE, 'package-lock.json')).packages).filter(([k, e]) => k && !e.dev && !e.link);
  const top = prod.filter(([k]) => /^node_modules\/(@[^/]+\/)?[^/]+$/.test(k));
  const missing = [];
  for (const [key, entry] of top) {
    if (!existsSync(join(SOURCE, key))) { if (!entry.optional) missing.push(key); continue; }
    mkdirSync(dirname(join(project, key)), { recursive: true });
    symlinkSync(join(SOURCE, key), join(project, key), 'dir');
  }
  assert.deepEqual(missing, [], 'every locked production dependency exists in the checkout');
  const drift = [];
  for (const [key, entry] of prod) {
    const path = join(project, key, 'package.json'), version = existsSync(path) ? readJson(path).version : null;
    if (version !== entry.version && !(entry.optional && version === null)) drift.push(`${key}: ${version} != ${entry.version}`);
  }
  assert.deepEqual(drift, []);
  assert.equal(existsSync(join(project, 'node_modules', 'playwright-core')), false);
  writeFileSync(join(installed, CANARY), 'installed copy\n'); // distinguishes installed from source serving
  // Loaded before the program in each child: writes every module resolution to RESOLUTIONS when the child exits.
  const recorder = join(state.work, 'record-resolutions.mjs');
  copyFileSync(join(SOURCE, 'test/helpers/record-resolutions.mjs'), recorder);
  Object.assign(state, { project, installed, recorder });
  t.diagnostic(JSON.stringify({ mode: 'staged-linked-locked-deps (NOT a clean npm install)', topLevelLinked: top.length, lockChecked: prod.length }));
});

const freePort = () => new Promise((r, j) => { const s = createServer(); s.once('error', j); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

/** Starts an installed bin as a tester would, with only the given env; collects its output, exit and module resolutions (the file `RESOLUTIONS`). */
function startInstalled(t, bin, args, { cwd, env, record }) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--preserve-symlinks', '--import', pathToFileURL(state.recorder).href, join(state.installed, 'bin', bin), ...args],
    { cwd, env: { ...env, RESOLUTIONS: record }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const run = { child, out: '', err: '', async wait(ms) {
    let timer;
    try {
      return await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
    } finally { clearTimeout(timer); }
  } };
  child.stdout.on('data', (c) => { run.out += c; });
  child.stderr.on('data', (c) => { run.err += c; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  return run;
}

/** What importFindings reports for every module the recorded program resolved from inside the project. */
function findingsOf(record) {
  const fromProject = readJson(record).filter(([parent]) => parent.startsWith('file:') && inside(state.project, fileURLToPath(parent)));
  return { urls: fromProject.map(([, url]) => url), findings: [...new Set(fromProject.flatMap(([, url]) => importFindings({ url, projectRoot: state.project, packageRoot: state.installed, sourceRoot: SOURCE })))] };
}

test('documented normal server start from the installed bin: health, readiness, restart, start on copied data, SIGTERM exit 0 (no HOME override)', { timeout: 240_000 }, async (t) => {
  assert.ok(state.installed);
  const work = join(state.work, 'normal');
  mkdirSync(work, { mode: 0o700 });
  const port = await freePort();
  const keys = [randomBytes(32).toString('base64url'), randomBytes(32).toString('base64url')];
  const origin = `http://127.0.0.1:${port}`;
  const envFor = (data) => ({ PATH: process.env.PATH, TMPDIR: work, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port),
    DACS_PUBLIC_ORIGIN: origin, DACS_ALLOW_INSECURE_LOCALHOST: '1', DACS_DATA_DIR: data, DACS_OAUTH_COOKIE_KEYS: keys.join(',') });
  let output = '';
  const steps = [], record = join(work, 'resolutions.json');
  const cycle = async (label, data) => {
    const run = startInstalled(t, 'dacs-chatgpt-plugin.mjs', [], { cwd: work, env: envFor(data), record });
    let health = null;
    for (const end = Date.now() + 60_000; !health && Date.now() < end && run.child.exitCode === null && run.child.signalCode === null; await run.wait(250)) {
      health = await fetch(`${origin}/health`).then((r) => r.json()).catch(() => null);
    }
    assert.ok(health, `${label}: no health answer; stderr: ${run.err.slice(0, 500)}`);
    assert.deepEqual(checkHealthUnconfigured(health), [], `${label}: /health ok, directory/chain/external issuer unconfigured`);
    assert.equal((await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)).status, 200, `${label}: ready`);
    run.child.kill('SIGTERM');
    assert.deepEqual(await run.wait(20_000), { code: 0, signal: null }, `${label}: SIGTERM exit 0`);
    output += run.out + run.err;
    steps.push(label);
  };
  const data = join(work, 'data');
  mkdirSync(data, { mode: 0o700 });
  await cycle('first start', data);
  const dbs = readdirSync(data).filter((n) => /\.(sqlite3?|db)$/.test(n));
  assert.ok(dbs.length > 0, 'state persisted to DACS_DATA_DIR');
  assert.deepEqual(dbs.filter((d) => existsSync(join(data, `${d}-wal`)) && statSync(join(data, `${d}-wal`)).size > 0), [], 'clean close (no pending WAL)');
  await cycle('restart on same data', data);
  // After a clean stop the data folder alone is the server's state.
  cpSync(data, join(work, 'copied'), { recursive: true });
  chmodSync(join(work, 'copied'), 0o700);
  for (const dir of readdirSync(join(work, 'copied'), { recursive: true, withFileTypes: true })) {
    if (dir.isDirectory()) chmodSync(join(dir.parentPath, dir.name), 0o700);
  }
  await cycle('start on copied data', join(work, 'copied'));
  assert.ok(!keys.some((k) => output.includes(k)), 'logs free of cookie keys');
  const { urls, findings } = findingsOf(record);
  assert.ok(urls.some((url) => url.endsWith('/src/app.mjs')));
  assert.deepEqual(findings, []);
  t.diagnostic(JSON.stringify({ steps, childEnv: Object.keys(envFor(data)) }));
});

test('documented tester startup: installed offline launcher CLI --json serves installed assets, MCP tools, simulated profile; SIGTERM closes every service', { timeout: 180_000 }, async (t) => {
  assert.ok(state.installed);
  const record = join(state.work, 'launcher-resolutions.json');
  const run = startInstalled(t, 'dacs-chatgpt-offline-test.mjs', ['--json'], { cwd: state.project, env: { PATH: process.env.PATH, TMPDIR: state.work }, record });
  for (const end = Date.now() + 60_000; !run.out.includes('\n') && Date.now() < end && run.child.exitCode === null && run.child.signalCode === null;) await run.wait(100);
  const summary = JSON.parse(run.out.split('\n')[0] || 'null');
  assert.ok(summary, `start line; stderr: ${run.err.slice(0, 300)}`);
  assert.equal(summary.status, 'running');
  assert.match(summary.notice, /SIMULATED/);
  assert.match(summary.mcp, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const health = await (await fetch(summary.health)).json();
  assert.equal(health.status, 'ok');
  assert.equal(health.dependencies.chain.configured, true);
  const canary = await fetch(`${summary.plugin}/portal/assets/${CANARY.replace('public/portal/', '')}`);
  assert.equal(canary.status, 200, 'assets are served from the installed copy, not the source checkout');
  assert.equal(await canary.text(), 'installed copy\n');
  const problems = [];
  for (const path of [...walletAssetsFor(state.entries), 'public/portal/portal.js']) {
    const p = checkAssetResponse(path, state.entries.get(path), await fetchAsset(summary.plugin, path));
    if (p.length) problems.push(`${path}: ${p.join(', ')}`);
  }
  assert.deepEqual(problems, []);
  const profile = await (await fetch(`${summary.plugin}/portal/api/embedded-wallet/profile`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
  assert.equal(profile.writes, 'simulated-loopback');
  assert.equal(profile.evidenceMode, 'simulated-fixture');
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const client = new Client({ name: 'current-package-smoke', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(summary.mcp)));
  const { tools } = await client.listTools();
  await client.close();
  assert.deepEqual(checkToolSet(tools.map((x) => x.name)), []);
  run.child.kill('SIGTERM');
  const stop = await run.wait(15_000);
  assert.deepEqual(stop, { code: 0, signal: null });
  const services = [summary.plugin, summary.fixtures.chain, summary.fixtures.directory, summary.fixtures.proofs];
  for (const origin of services) assert.equal(await probePort(origin), 'refused', origin);
  assert.doesNotMatch(run.out + run.err, /mnemonic|private key|cookie/i);
  state.launcher = record;
  t.diagnostic(JSON.stringify({ tools: tools.length, assets: walletAssetsFor(state.entries).length + 1, services: services.length }));
});

test('installed import graph: every module the installed launcher loads resolves inside the tester project', () => {
  assert.ok(state.launcher, 'the launcher test must pass first');
  const { urls, findings } = findingsOf(state.launcher);
  assert.ok(urls.some((url) => url.endsWith('/bin/offline-fixtures/operator.mjs')));
  assert.ok(urls.some((url) => url === pathToFileURL(join(state.installed, 'src/app.mjs')).href));
  assert.ok(urls.some((url) => url.startsWith(pathToFileURL(join(state.project, 'node_modules', '@kynesyslabs/dacs/')).href)));
  // Oracle control: a checkout runtime module is reported.
  assert.notDeepEqual(importFindings({ url: pathToFileURL(join(SOURCE, 'src/app.mjs')).href, projectRoot: state.project, packageRoot: state.installed, sourceRoot: SOURCE }), []);
  assert.deepEqual(findings, []);
});

// A loopback address that the https rule of the chain setting accepts.
const CHAIN_HOST = '127.0.0.2';
const PAGE_FILES = '/portal/assets/';

/**
 * Starts a simulated testnet node on HTTPS in this process, with its certificate in `dir`. It answers block, fee, balance and
 * nonce reads and the storage programs in `programs`. `writes` names every other request; those get no answer.
 */
async function startSimulatedChain(cleanup, dir) {
  const { createLoopbackTestTlsMaterial } = await import('./helpers/loopback-test-tls.mjs');
  const { tp1Node } = await import('./helpers/switch-on-world.mjs');
  const { key, cert } = createLoopbackTestTlsMaterial({ san: `IP:${CHAIN_HOST}` }), certPath = join(dir, 'chain-cert.pem');
  writeFileSync(certPath, cert, { mode: 0o600 });
  const script = tp1Node(), writes = [];
  const server = createHttpsServer({ key, cert }, async (req, res) => {
    let asked = req.url;
    try {
      const body = String(await buffer(req));
      if (body) asked = JSON.parse(body).params?.[0]?.message;
      const answer = asked === 'getAddressNonce' ? Response.json({ result: 200, response: 0, require_reply: false, extra: null }) : await script.fetch(`https://${CHAIN_HOST}${req.url}`, { body });
      res.writeHead(answer.status, { 'content-type': 'application/json' }).end(await answer.text());
    } catch {
      writes.push(asked);
      req.socket.destroy();
    }
  });
  await new Promise((r, j) => { server.once('error', j); server.listen(0, CHAIN_HOST, r); });
  cleanup.add('simulated chain', 5000, () => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  return { origin: `https://${CHAIN_HOST}:${server.address().port}/`, certPath, programs: script.programs, writes };
}

/** The bytes the installed server gives for a page file: the packed file, with the insertions `hooks` has for it. */
function packedPageFile(name, hooks) {
  const packed = state.entries.get(name.startsWith('intent/') ? name.replace('intent/', 'public/portal-intent/') : `public/portal/${name}`);
  const own = hooks.filter(({ asset }) => asset === name);
  return own.length === 0 ? packed : Buffer.from(own.reduce((text, { anchor, replacement }) => text.replace(anchor, () => replacement), String(packed)));
}

test('Chrome links the installed built-in wallet and opens a prepared purchase', { timeout: 240_000 }, async (t) => {
  assert.ok(state.installed);
  const { enabledBinEnv } = await import('./helpers/enabled-https-node.mjs');
  const { linkedUser, portal, tokenFrom, tool } = await import('./helpers/flows.mjs');
  const { openWalletLink } = await import('./helpers/wallet-link.mjs');
  const { UI, assertNoSecrets, createCleanupStack, freshPassword, launchTestChrome, openRecordedPage, uiCreate, uiShownPhrase, uiUnlock } = await import('./helpers/embedded-wallet-fixtures.mjs');
  const { startDirectoryFixture } = await import('./fixtures/directory-server.mjs');
  const { fixtureListing, fixtureLocator, summaryFor } = await import('./fixtures/listings.mjs');
  const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
  const { INTENT_HOOKS } = await import(pathToFileURL(join(state.installed, 'src/portal/intent-hooks.mjs')).href);

  const work = join(state.work, 'purchase'), data = join(work, 'data'), record = join(work, 'resolutions.json'), refusedHosts = join(work, 'refused-hosts.json');
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const cleanup = createCleanupStack();
  t.after(() => cleanup.run());
  // The chain, the directory and the seller are this test's own; the installed server reaches them over loopback.
  const chain = await startSimulatedChain(cleanup, work), directory = await startDirectoryFixture();
  cleanup.add('directory fixture', 5000, () => directory.close());
  const seller = createEphemeralWallet(), listing = fixtureListing(seller, { listingId: 'current-package', publicEndpoint: 'https://seller.example' }), locator = fixtureLocator('current-package');
  chain.programs.set(locator, { data: listing, owner: seller.address });
  directory.add(summaryFor(listing, locator), listing);

  const port = await freePort(), origin = `http://127.0.0.1:${port}`, server = { origin, mcpUrl: `${origin}/mcp` };
  const settings = { TMPDIR: work, DACS_DIRECTORY_ORIGIN: directory.url, DACS_EMBEDDED_WALLET_WRITES: 'testnet-tp1', REFUSED_HOSTS_FILE: refusedHosts,
    NODE_OPTIONS: `--import=${new URL('./helpers/loopback-only-process.mjs', import.meta.url).href}` };
  const run = startInstalled(t, 'dacs-chatgpt-plugin.mjs', [], { cwd: work, env: enabledBinEnv({ node: chain, dataDir: data, port, settings }), record });
  let health = null;
  for (const end = Date.now() + 60_000; !health && Date.now() < end && run.child.exitCode === null && run.child.signalCode === null; await run.wait(250)) health = await fetch(`${origin}/health`).then((r) => r.json()).catch(() => null);
  assert.equal(health?.sdkPurchases.binding.state, 'bound', `stderr: ${run.err.slice(0, 500)}`);
  const canary = await fetch(origin + PAGE_FILES + CANARY.replace('public/portal/', ''));
  assert.deepEqual([canary.status, await canary.text()], [200, 'installed copy\n'], 'the pages are served from the installed copy');

  const launched = await launchTestChrome(cleanup), rec = await openRecordedPage(launched.browser, cleanup), { page } = rec, blocked = [], loaded = [];
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (new URL(url).origin === origin) return route.continue();
    blocked.push(url);
    return route.abort();
  });
  page.on('response', (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith(PAGE_FILES)) loaded.push(response.body().then(sha256, ({ message }) => message).then((hash) => [pathname.slice(PAGE_FILES.length), hash]));
  });
  const wallet = page.locator('#embedded-wallet'), dialog = page.getByRole('dialog'), password = freshPassword(), user = await linkedUser(server);
  const connect = async (address) => {
    await page.getByRole('button', { name: 'Connect wallet' }).click();
    await page.getByText(`Connected: ${address} (experimental embedded wallet)`, { exact: true }).waitFor();
  };
  await openWalletLink(page, await tool(server, user, 'start_wallet_link'));
  await page.getByRole('button', { name: 'Use the experimental embedded wallet' }).click();
  const address = await uiCreate(wallet, password), phrase = await uiShownPhrase(wallet);
  await connect(address);
  await page.getByRole('button', { name: 'Sign and link' }).click();
  await dialog.getByText('purpose: link-wallet', { exact: false }).waitFor();
  await dialog.getByRole('button', { name: UI.approve }).click();
  await page.getByRole('heading', { name: 'Wallet linked' }).waitFor();

  const purchase = await tool(server, user, 'prepare_purchase', { listingId: listing.listingId, version: 1, seller: seller.claim, walletAddress: address,
    idempotencyKey: 'current-package-purchase', protocol: 'dacs-sr2-wallet-agreement' });
  assert.equal(purchase.status, 'agreement_pending', JSON.stringify(purchase));
  assert.deepEqual([purchase.terms.buyerWallet, purchase.terms.payee, purchase.terms.amountOs], [address, seller.address, '2500000000']);
  await page.goto(purchase.approvalUrl);
  await page.getByRole('heading', { name: 'Review the DACS purchase', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Use the experimental embedded wallet' }).click();
  assert.equal(await uiUnlock(wallet, password), address);
  await connect(address);
  assert.deepEqual(rec.consoleErrors, []);
  const [answer] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === `/portal/api/purchase/${purchase.operationId}/intent/start`),
    page.locator('#dacs-sign-agreement').click(),
  ]);
  const start = await answer.json();

  // Before the Agreement is complete the page can neither ask for a payment approval nor be handed a payment.
  for (const step of ['challenge', 'handoff']) {
    const { status, payload } = await portal(server, `/portal/api/purchase/${purchase.operationId}/${step}`, { token: tokenFrom(purchase.approvalUrl), address });
    assert.deepEqual([status, payload], [409, undefined], step);
  }
  const files = new Map(await Promise.all(loaded));
  for (const name of ['portal.js', 'embedded-wallet-bridge.mjs', 'embedded-wallet/sdk-provider.mjs', 'intent/start.mjs']) assert.ok(files.has(name), `the browser loaded ${name}`);
  assert.deepEqual([...files].filter(([name, hash]) => hash !== sha256(packedPageFile(name, INTENT_HOOKS) ?? '')), [], 'every page file the browser loaded is the packed one');
  await rec.context.close();
  run.child.kill('SIGTERM');
  assert.deepEqual(await run.wait(20_000), { code: 0, signal: null });
  const { urls, findings } = findingsOf(record);
  assert.ok(urls.includes(pathToFileURL(join(state.installed, 'src/portal/start-intent.mjs')).href));
  assert.deepEqual(findings, [], 'the server loaded no module of the checkout');
  assertNoSecrets(rec.requests, [password, phrase], 'browser requests');
  assertNoSecrets([run.out, run.err], [password, phrase], 'server output');
  assert.deepEqual([blocked, readJson(refusedHosts)], [[], []], 'nothing leaves this machine');
  t.diagnostic(JSON.stringify({ chrome: launched.version, executable: launched.executablePath, pageFiles: files.size, chainWrites: chain.writes.length, start: [answer.status(), start.error], resume: start.start?.resume?.kind }));
  assert.equal(answer.status(), 200);
  assert.deepEqual(Object.keys(start).sort(), ['delivery', 'expiresAt', 'id', 'paidWriteFeeCeilingOs', 'start', 'status', 'terms', 'termsHash']);
  assert.deepEqual([start.id, start.status, start.delivery, start.error, start.paidWriteFeeCeilingOs], [purchase.operationId, 'agreement_pending', null, undefined, '18000000000']);
  assert.match(start.termsHash, /^[0-9a-f]{64}$/);
  assert.equal(start.expiresAt, new Date(Date.parse(start.expiresAt)).toISOString());
  assert.deepEqual(Object.keys(start.start).sort(), ['delegation', 'intent', 'listing', 'resume', 'wallet']);
  assert.deepEqual(Object.keys(start.start.intent).sort(), ['expiresAt', 'id']);
  assert.match(start.start.intent.id, /^[A-Za-z0-9_-]+$/);
  assert.equal(start.start.intent.expiresAt, new Date(Date.parse(start.start.intent.expiresAt)).toISOString());
  assert.ok(Date.parse(start.start.intent.expiresAt) <= Date.parse(start.expiresAt));
  assert.deepEqual(start.start.listing, listing);
  assert.equal(start.start.delegation, null);
  assert.deepEqual(start.start.wallet, { plannedNonce: 1 });
  const { resume } = start.start;
  assert.deepEqual(Object.keys(resume).sort(), ['kind', 'message', 'needsProof', 'scope']);
  assert.deepEqual([resume.kind, resume.needsProof], ['begin', true]);
  assert.deepEqual(Object.keys(resume.scope).sort(), ['agreementHash', 'buyer', 'contextScopeHash', 'expiresAt', 'jobId', 'listingPin', 'route', 'seller']);
  assert.deepEqual([resume.scope.buyer, resume.scope.seller, resume.scope.jobId, resume.scope.agreementHash, resume.scope.route, resume.scope.expiresAt],
    [`did:demos:agent:${address.slice(2)}`, seller.claim, start.terms.protocol.jobId, null, '/dacs/v1/sessions/begin', Date.parse(start.expiresAt)]);
  assert.deepEqual(resume.scope.listingPin, { listingId: listing.listingId, version: 1, contentHash: start.terms.listing.contentHash });
  assert.match(resume.scope.contextScopeHash, /^[0-9a-f]{64}$/);
  const beginPrefix = 'dacs-session-begin:v1:';
  assert.ok(resume.message.startsWith(beginPrefix));
  const proof = JSON.parse(resume.message.slice(beginPrefix.length));
  assert.deepEqual(Object.keys(proof).sort(), ['buyer', 'expiresAt', 'jobId', 'listingPin', 'requestId', 'scopeHash', 'seller']);
  assert.deepEqual([proof.buyer, proof.seller, proof.jobId, proof.listingPin, proof.expiresAt],
    [resume.scope.buyer, resume.scope.seller, resume.scope.jobId, resume.scope.listingPin, resume.scope.expiresAt]);
  assert.match(proof.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(proof.scopeHash, /^[0-9a-f]{64}$/);
  assert.equal(chain.writes.length, 0, 'a Start makes no writes to the simulated chain');
});
