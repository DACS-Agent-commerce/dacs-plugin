import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cpSync, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import * as checker from '../scripts/check-embedded-wallet-package.mjs';
import { ASSETS, assetsFor, effectiveTransform, expectedBytes, importsOf, qualifyServedGraph, walkGraph } from '../scripts/served-graph.mjs';
import { runContainerCheck } from '../scripts/check-embedded-wallet-container.mjs';
import { applyIntentHooks } from '../src/portal/intent-hooks.mjs';
import { ACTIVE_NETWORK, INACTIVE_NETWORK, fakeExtension, fakeWindow, signedTransaction } from './helpers/wallet-extension-probe-dom.mjs';
import { createExtensionProbeAdapter } from '../public/wallet-extension-probe/adapter.mjs';
import { MESSAGE_VECTORS, PROBE_NONCE, nativeVector } from '../public/wallet-extension-probe/vectors.mjs';
import { startHarness } from './helpers/harness.mjs';
import { linkAccount } from './helpers/oauth.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';

test('the plugin version and the entire SDK candidate agree with health and the installed lock', () => {
  const health = { server: { version: '1' }, sdk: { package: 'client', version: '2' } };
  const packageJson = { version: '1' };
  const client = { version: '2', integrity: 'client-integrity' };
  const core = { version: '3', integrity: 'core-integrity' };
  const candidate = { sdk: new Map([['core', core], ['client', client]]) };
  const lock = { packages: { 'node_modules/client': { ...client }, 'node_modules/core': { ...core } } };
  const check = () => checker.checkRevisionBinding({ health, packageJson, lock, candidate });
  const digest = (v, i) => createHash('sha256').update(JSON.stringify([['client', '2', client.integrity], ['core', v, i]])).digest('hex');
  assert.deepEqual(check(), []);
  packageJson.version = 'other';
  assert.match(check().join(), /graph_binding_mismatch.*server.version/);
  packageJson.version = '1';
  health.sdk.version = 'other';
  assert.match(check().join(), /graph_binding_mismatch.*candidate entry/);
  health.sdk.version = '2';
  lock.packages['node_modules/client'].integrity = 'other';
  assert.match(check().join(), /graph_binding_mismatch.*integrity/);
  lock.packages['node_modules/client'] = client;
  for (const row of [{ version: '3', integrity: 'different' }, null]) {
    if (row) lock.packages['node_modules/core'] = row;
    else delete lock.packages['node_modules/core'];
    assert.deepEqual(check(), ['graph_binding_mismatch: SDK lock digest ' + digest(row?.version ?? null, row?.integrity ?? null)
      + ' differs from candidate ' + digest('3', core.integrity)]);
  }
});


const entryUrl = '/portal/purchase/package-check';
const probe = '/portal/wallet-extension-probe/';
const portal = 'public/portal/';
const wallet = portal + 'embedded-wallet/';
const mount = '/portal/assets/';
const disabled = assetsFor('disabled');
const source = path => readFileSync(join(checker.PACKAGE_ROOT, path));
const files = new Map(ASSETS.map(d => [d.packedPath, source(d.packedPath)]));
const descriptor = path => ASSETS.find(d => d.packedPath === path);
const page = descriptor(portal + 'index.html');
const read = d => ({ status: 200, contentType: checker.expectedMime(d.packedPath), nosniff: 'nosniff', body: files.get(d.packedPath) });
const at = (url, edit) => d => {
  const response = read(ASSETS.find(a => a.servedUrl === d.servedUrl) ?? d);
  return d.servedUrl === url ? edit(response) : response;
};
const single = (findings, code, asset) => assert.deepEqual(findings.map(f => [f.code, f.asset]), [[code, asset]], JSON.stringify(findings));
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'served-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t, changes = new Map()) {
  const frozenRoot = temp(t);
  const bytes = new Map([...files, ...changes]);
  for (const [path, body] of bytes) {
    mkdirSync(dirname(join(frozenRoot, path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(frozenRoot, path), body, { mode: 0o444 });
  }
  return { frozenRoot, entryUrl, configuration: 'disabled', descriptors: disabled,
    fetchAsset: d => ({ ...read(d), body: bytes.get(ASSETS.find(a => a.servedUrl === d.servedUrl)?.packedPath ?? d.packedPath) }) };
}

test('the purchase page reaches the portal script, stylesheet, wallet and runtime with one request per URL', async t => {
  const options = fixture(t);
  const seen = new Set();
  assert.equal(page.servedUrl, entryUrl);
  const findings = await qualifyServedGraph({ ...options, fetchAsset(d) {
    assert.ok(!seen.has(d.servedUrl));
    seen.add(d.servedUrl);
    return read(d);
  } });
  assert.deepEqual(findings, []);
  assert.equal(seen.size, disabled.length);
  assert.equal([...seen][0], entryUrl);
  assert.ok(!seen.has(mount + 'index.html'));
  const walk = await walkGraph(options);
  assert.deepEqual(walk.findings, []);
  for (const name of ['portal.js', 'portal.css', 'tp1-profile.mjs', 'tp1-identity-record.mjs', 'embedded-wallet/tp1-pin.mjs']) {
    assert.ok(walk.visited.includes(mount + name), name);
  }
  assert.deepEqual([...seen].filter(url => !walk.visited.includes(url)).sort(), [
    'agreement-create-descriptor.mjs', 'agreement-create-journal.mjs', 'embedded-wallet/index.html',
    'embedded-wallet/main.mjs', 'embedded-wallet/runtime-manifest.json',
  ].map(p => mount + p));
  for (const path of [...checker.WALLET_ASSETS, ...checker.walletAssetsFor(files)]) assert.ok(disabled.includes(descriptor(path)), path);
  for (const name of ['gate', 'intent', 'signature-journal', 'start-flow', 'start', 'create-stage', 'effect-context']) {
    const d = descriptor('public/portal-intent/' + name + '.mjs');
    assert.equal(d.servedUrl, mount + 'intent/' + name + '.mjs');
    assert.ok(assetsFor('enabled').includes(d) && !disabled.includes(d));
    const absent = await walkGraph({ entryUrl: d.servedUrl, descriptors: assetsFor('enabled').filter(a => a !== d),
      fetchAsset: () => ({ status: 200, body: Buffer.alloc(0) }) });
    single(absent.findings, 'asset_undeclared', d.servedUrl);
  }
  const hooks = 'src/portal/intent-hooks.mjs';
  mkdirSync(join(options.frozenRoot, 'src/portal'), { recursive: true, mode: 0o700 });
  writeFileSync(join(options.frozenRoot, hooks), source(hooks));
  const { INTENT_HOOK_ASSETS } = await import(pathToFileURL(join(options.frozenRoot, hooks)));
  const hooked = disabled.filter(d => d.transform === 'intent-hook');
  assert.deepEqual(hooked.map(d => d.packedPath.slice(portal.length)).sort(), [...INTENT_HOOK_ASSETS].sort());
  for (const d of hooked) {
    assert.equal(effectiveTransform(d, 'disabled'), 'none');
    assert.equal(effectiveTransform(d, 'enabled'), 'intent-hook');
    assert.equal(effectiveTransform(d, 'probe'), 'none');
    assert.deepEqual(expectedBytes(d, options), files.get(d.packedPath));
  }
});

test('the enabled purchase page loads dispatch history from the Agreement creation stage', async t => {
  const stage = descriptor('public/portal-intent/create-stage.mjs');
  const options = fixture(t);
  const bodies = applyIntentHooks(join(checker.PACKAGE_ROOT, portal));
  assert.deepEqual(await qualifyServedGraph({
    ...options, configuration: 'enabled', descriptors: assetsFor('enabled'), hooks: { applyIntentHooks },
    fetchAsset(d) {
      const response = options.fetchAsset(d);
      if (d.transform === 'intent-hook') response.body = bodies.get(d.packedPath.slice(portal.length)).body;
      return response;
    },
  }), []);
  const edges = importsOf(source(stage.packedPath).toString(), stage.servedUrl, 'js');
  assert.deepEqual(edges.map(edge => [edge.kind, edge.servedUrl]), [
    ['static', mount + 'intent/effect-context.mjs'],
    ['static', mount + 'intent/intent.mjs'],
    ['dynamic', mount + 'embedded-wallet/bounded-http.mjs'],
    ['dynamic', mount + 'embedded-wallet/canonical-value.mjs'],
    ['dynamic', mount + 'embedded-wallet/dispatch-history.mjs'],
  ]);
});

test('each disabled response equals its frozen file, including the complete runtime graph', async t => {
  const options = fixture(t);
  for (const d of disabled) for (const missing of [true, false]) {
    await t.test(d.packedPath + (missing ? ' served body removed' : ' one byte altered'), async () => {
      const altered = Buffer.from(files.get(d.packedPath));
      altered[altered.length - 1] ^= 1;
      const findings = await qualifyServedGraph({ ...options, fetchAsset: at(d.servedUrl,
        r => missing ? { status: 404 } : { ...r, body: altered }) });
      const runtime = [];
      if (d.packedPath.includes('/runtime-chunks/')) {
        const copy = new Map(files);
        if (missing) copy.delete(d.packedPath);
        else copy.set(d.packedPath, altered);
        runtime.push(...checker.checkRuntimeGraphFiles(copy));
      }
      single(findings.filter(f => f.code !== 'runtime_graph'), missing ? 'asset_missing' : 'asset_bytes_differ', d.servedUrl);
      assert.deepEqual(findings.filter(f => f.code === 'runtime_graph').map(f => f.detail), runtime);
    });
  }
});

test('declared edges and independent outside inventory account for the complete disabled package', async t => {
  const options = fixture(t);
  const chunks = JSON.parse(files.get(checker.RUNTIME_MANIFEST_ASSET)).files.filter(f => f.path.startsWith('runtime-chunks/'));
  assert.equal(chunks.length, 15);
  for (const name of ['portal.js', 'portal.css', 'embedded-wallet-bridge.mjs', 'seller-session-limits.mjs', 'tp1-profile.mjs',
    'tp1-identity-record.mjs', 'agreement-create-descriptor.mjs', 'agreement-create-journal.mjs',
    ...['session-boundary', 'effect-boundary', 'rpc-auth-clock', 'tp1-pin', 'canonical-value', 'dispatch-history', 'dom', 'ui'].map(n => 'embedded-wallet/' + n + '.mjs'),
    'embedded-wallet/embedded-wallet.css', ...chunks.map(f => 'embedded-wallet/' + f.path)]) {
    const d = descriptor(portal + name);
    assert.ok(disabled.includes(d), name);
    const outside = name.startsWith('agreement-create-');
    const findings = await qualifyServedGraph({ ...options, descriptors: disabled.filter(a => a !== d) });
    single(findings, outside ? 'asset_missing' : 'asset_undeclared', mount + name);
  }
  const path = portal + 'index.html';
  const altered = Buffer.from(files.get(path).toString().replace(/<link rel="stylesheet".*>/, ''));
  single(await qualifyServedGraph(fixture(t, new Map([[path, altered]]))), 'asset_missing', mount + 'portal.css');
});

test('the edge forms resolve relative to the importing URL and include re-exports, styles and preload links', async () => {
  for (const [type, text, kind] of [
    ['js', "import './only.mjs'", 'static'], ['js', "export * from './only.mjs'", 're-export'],
    ['js', "export * as tools from './only.mjs'", 're-export'], ['js', "export {x} from './only.mjs'", 're-export'],
    ['js', "import('./only.mjs')", 'dynamic'], ['js', "const url='/portal/assets/only.mjs'", 'served-url'],
    ['css', '@import "only.mjs"', 'css'], ['css', '@import url(only.mjs)', 'css'], ['css', 'a{background:url("only.mjs")}', 'css'],
    ['html', '<link href="./only.mjs" rel="modulepreload">', 'html-link'], ['html', '<script src="./only.mjs"></script>', 'html-script'],
  ]) {
    const start = mount + 'start.' + type;
    const target = mount + 'only.mjs';
    assert.deepEqual(importsOf(text, start, type).map(e => [e.kind, e.servedUrl]), [[kind, target]]);
    const first = { ...page, servedUrl: start, packedPath: portal + 'start.' + type };
    const last = { ...page, servedUrl: target, packedPath: portal + 'only.mjs' };
    for (const declared of [true, false]) {
      const result = await walkGraph({ entryUrl: start, descriptors: declared ? [first, last] : [first],
        fetchAsset: d => d === first ? { status: 200, body: Buffer.from(text) } : { status: declared ? 404 : 200, body: Buffer.alloc(0) } });
      single(result.findings, declared ? 'asset_missing' : 'asset_undeclared', target);
    }
  }
  assert.deepEqual(importsOf('a{background:url(data:,)}', mount + 'portal.css', 'css'), []);
  assert.equal(importsOf(source('public/wallet-extension-probe/checks.mjs').toString(), probe + 'assets/checks.mjs', 'js')[0].kind, 'route-override');
});

test('unrecognized module and page loads name just their importing source', async t => {
  for (const text of ["import 'bare'", "import 'https://other.invalid/app'", 'import(x)', 'new Worker(path)', 'importScripts(path)',
    'new URL(path, import.meta.url)', '<script>run()</script>', '<iframe src="child"></iframe>']) {
    const path = portal + (text.startsWith('<') ? 'index.html' : 'portal.js');
    const changed = Buffer.concat([files.get(path), Buffer.from('\n' + text)]);
    single(await qualifyServedGraph(fixture(t, new Map([[path, changed]]))), 'import_unknown', descriptor(path).servedUrl);
  }
});

test('page, intent and override mounts are exact before the first fetch', async () => {
  for (const [configuration, path, servedUrl] of [
    ['disabled', page.packedPath, mount + 'index.html'], ['probe', 'public/wallet-extension-probe/index.html', probe + 'assets/index.html'],
    ['enabled', 'public/portal-intent/gate.mjs', mount + 'gate.mjs'], ['probe', 'public/wallet-extension-probe/main.mjs', probe + 'assets/tx-signature.mjs'],
  ]) {
    let calls = 0;
    const descriptors = assetsFor(configuration).map(d => d.packedPath === path ? { ...d, servedUrl } : d);
    single(await qualifyServedGraph({ configuration, descriptors, entryUrl: configuration === 'probe' ? probe : entryUrl,
      fetchAsset() { calls++; } }), 'asset_route_mismatch', servedUrl);
    assert.equal(calls, 0);
  }
});

test('raw paths and encoded separators are checked before resolution', async () => {
  for (const raw of ['../other', '%2e%2e/a', 'a//b', 'a\\b', 'a%2fb', 'a%2Fb', 'a%5Cb', 'a%5cb', 'bad%']) {
    for (const field of ['packedPath', 'servedUrl']) {
      const value = (field === 'packedPath' ? portal : mount) + raw;
      let calls = 0;
      const result = await walkGraph({ entryUrl, descriptors: [{ ...page, [field]: value }], fetchAsset() { calls++; } });
      single(result.findings, 'asset_path_escape', value);
      assert.equal(calls, 0);
    }
    const spec = './' + raw;
    const result = await walkGraph({ entryUrl: mount + 'portal.js', descriptors: disabled,
      fetchAsset: () => ({ status: 200, body: Buffer.from("import '" + spec + "'") }) });
    single(result.findings, 'asset_path_escape', spec);
  }
});

test('response checks require success, the declared media type and nosniff', async t => {
  const options = fixture(t);
  for (const [edit, code] of [[{ contentType: 'text/plain' }, 'asset_response_invalid'], [{ nosniff: null }, 'asset_response_invalid'], [{ status: 503 }, 'asset_missing']]) {
    single(await qualifyServedGraph({ ...options, fetchAsset: at(entryUrl, r => ({ ...r, ...edit })) }), code, entryUrl);
  }
});

test('a stalled request observes both the individual and overall deadlines', { timeout: 3000 }, async t => {
  const options = fixture(t);
  for (const overall of [false, true]) {
    let bound;
    const signal = overall ? AbortSignal.timeout(40) : undefined;
    const findings = await qualifyServedGraph({ ...options, signal, timeoutMs: overall ? 2000 : 40,
      fetchAsset(d, request) {
        if (d !== page) return read(d);
        bound = request.signal;
        return new Promise(() => {});
      } });
    assert.ok(bound.aborted);
    single(findings, overall ? 'overall_timeout' : 'asset_timeout', entryUrl);
  }
});

test('the served manifest and chunks also meet the pinned runtime contract when their frozen copies match', async t => {
  const path = checker.RUNTIME_MANIFEST_ASSET;
  const manifest = JSON.parse(files.get(path));
  assert.equal(manifest.sdk.version, '4.0.35');
  const chunk = wallet + manifest.files.find(f => f.path.startsWith('runtime-chunks/')).path;
  manifest.sdk.version = '0.0.0';
  for (const [name, bytes] of [[path, Buffer.from(JSON.stringify(manifest))], [chunk, Buffer.concat([files.get(chunk), Buffer.from(' ')])]]) {
    const changes = new Map([[name, bytes]]);
    const expected = checker.checkRuntimeGraphFiles(new Map([...files, ...changes]));
    assert.ok(expected.length);
    if (name === path) assert.match(expected.join(), /4\.0\.35/);
    const findings = await qualifyServedGraph(fixture(t, changes));
    assert.deepEqual(findings.map(f => [f.code, f.detail]), expected.map(detail => ['runtime_graph', detail]));
  }
});


function sourceCopy(t) {
  const root = join(temp(t), 'package');
  mkdirSync(root, { mode: 0o700 });
  cpSync(join(checker.PACKAGE_ROOT, 'public'), join(root, 'public'), { recursive: true });
  for (const name of ['package.json', 'package-lock.json']) writeFileSync(join(root, name), source(name));
  return root;
}

test('the frozen root and source reader validate declared paths, including symbolic links', t => {
  const dir = temp(t);
  const path = portal + 'seller-session-limits.mjs';
  const file = join(dir, path);
  assert.equal(checker.writeFrozenRoot(new Map([[path, source(path)]]), dir), dir);
  // The umask may remove read bits too, so only the write bits are checked.
  assert.equal(statSync(file).mode & 0o222, 0);
  for (const raw of ['../item', '/item', 'a//item', 'a/%2e%2e/item', 'a%5citem']) {
    assert.throws(() => checker.writeFrozenRoot(new Map([[raw, Buffer.alloc(0)]]), temp(t)), { code: 'asset_path_escape', asset: raw });
  }
  const root = sourceCopy(t);
  const name = join(root, path);
  unlinkSync(name);
  assert.throws(() => checker.readSourceFiles(root), { code: 'asset_missing', asset: path });
  symlinkSync(file, name);
  assert.throws(() => checker.readSourceFiles(root), { code: 'asset_path_escape', asset: path });
  unlinkSync(name);
  symlinkSync('seller-name.mjs', name);
  assert.deepEqual(checker.readSourceFiles(root).get(path), source(portal + 'seller-name.mjs'));
  const other = temp(t);
  symlinkSync(join(root, 'public'), join(other, 'public'));
  assert.throws(() => checker.readSourceFiles(other), { code: 'asset_path_escape' });
});

function linkTar(name, type, target) {
  const header = Buffer.alloc(512);
  header.write(name);
  header.write('        ', 148);
  header.write(type, 156);
  header.write(target, 157);
  header.write(header.reduce((a, b) => a + b).toString(8).padStart(6, '0'), 148);
  return gzipSync(header);
}

test('the tar reader validates raw names and declared link destinations before filtering entries', () => {
  const path = portal + 'seller-name.mjs';
  for (const type of ['1', '2']) {
    const tar = linkTar('package/' + path, type, '../../../outside');
    assert.throws(() => checker.parseTarEntries(tar, { declaredPaths: [path] }), { code: 'asset_path_escape', asset: path });
    assert.equal(checker.parseTarEntries(tar).size, 0);
    assert.throws(() => checker.parseTarEntries(linkTar('package/../outside', type, 'x'), { declaredPaths: [path] }), { code: 'asset_path_escape' });
  }
});

test('the optional source comparison covers every mode and is absent without a manifest', async t => {
  const prior = process.env.DACS_SDK_CANDIDATE_DIR;
  delete process.env.DACS_SDK_CANDIDATE_DIR;
  t.after(() => { if (prior !== undefined) process.env.DACS_SDK_CANDIDATE_DIR = prior; });
  const packageRoot = sourceCopy(t);
  const path = 'public/portal-intent/create-stage.mjs';
  const manifest = join(temp(t), 'candidate.json');
  writeFileSync(manifest, JSON.stringify({ files: [...files].map(([path, body]) => ({ path, bytes: body.length, sha256: checker.sha256(body) })) }));
  writeFileSync(join(packageRoot, path), Buffer.concat([source(path), Buffer.from(' ')]));
  const result = 'source wallet assets equal the frozen candidate manifest';
  const compared = await checker.runPackageCheck({ packageRoot, candidateManifest: manifest });
  assert.deepEqual(compared.results.filter(r => r.name === result), [{ name: result, ok: false, detail: path + ' differs from candidate manifest' }]);
  const ordinary = await checker.runPackageCheck({ packageRoot });
  assert.equal(ordinary.results.some(r => r.name === result || /frozen.*source|source.*frozen/.test(r.name)), false);
  assert.equal(ordinary.summary.candidateManifestSha256, 'not-compared (no --candidate-manifest)');
});

test('the served graph is qualified with runtime 4.0.35, and the extension probe\'s transaction self-check uses the server-read network answer and the fork rule while its message checks stay exact-text', async t => {
  let answer;
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    return answer === null ? new Response('', { status: 503 }) : Response.json(answer);
  });
  async function session(network, wrongMessage = false) {
    const fake = fakeExtension({
      signTransaction: tx => ({ success: true, data: signedTransaction(fake.wallet, tx, undefined, network) }),
      signMessage: message => ({ success: true, data: { type: 'ed25519', data: fake.wallet.signHex((wrongMessage ? 'x' : '') + message) } }),
    });
    const adapter = createExtensionProbeAdapter({ windowObject: fakeWindow(fake.provider), readAccount: async () => ({ currentNonce: 7, balanceOs: '1' }) });
    await adapter.discover();
    await adapter.connect();
    fake.calls.length = 0;
    return { fake, adapter, sign: () => adapter.signTransaction(nativeVector({ from: fake.wallet.address, nonce: PROBE_NONCE, timestamp: 1234 })) };
  }
  for (const server of [ACTIVE_NETWORK, INACTIVE_NETWORK]) for (const signed of [ACTIVE_NETWORK, INACTIVE_NETWORK]) {
    answer = server;
    const { sign } = await session(signed);
    assert.equal((await sign()).signatureValid, server === signed);
  }
  for (const bad of [null, {}, { chainId: 7 }, { chainId: 7, forks: { osDenomination: { activated: 1 } } }]) {
    answer = bad;
    const { fake, sign } = await session(ACTIVE_NETWORK);
    await assert.rejects(sign(), /network_unavailable/);
    assert.deepEqual(fake.calls, []);
  }
  answer = ACTIVE_NETWORK;
  const { sign, fake } = await session(answer);
  assert.ok((await sign()).signatureValid);
  answer = INACTIVE_NETWORK;
  await assert.rejects(sign(), /network_unavailable/);
  assert.equal(fake.calls.filter(c => c.method === 'signTransaction').length, 1);
  assert.deepEqual(requests, Array(10).fill(probe + 'network'));
  for (const wrong of [false, true]) for (const message of MESSAGE_VECTORS) {
    const { adapter } = await session(ACTIVE_NETWORK, wrong);
    assert.equal((await adapter.signMessage(message)).ok, !wrong);
  }
});

test('the owner probe serves its own page and the shared transaction rule at the override URL', async t => {
  const frozenRoot = checker.writeFrozenRoot(checker.readSourceFiles(checker.PACKAGE_ROOT), temp(t));
  const ownerId = 'acct_aaaaaaaaaaaaaaaa';
  const h = await startHarness({ env: { DACS_WALLET_EXTENSION_PROBE: '1', DACS_WALLET_EXTENSION_PROBE_OWNER_ACCOUNT: ownerId } });
  t.after(() => h.close());
  const identity = createEphemeralWallet();
  h.app.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ownerId, h.config.builtinIssuer, ownerId, new Date().toISOString());
  h.app.services.accounts.linkWallet({ accountId: ownerId, address: identity.address, challengeId: 'fixture' });
  const { provider } = await linkAccount({ harness: h, wallet: identity });
  const headers = { authorization: 'Bearer ' + provider.tokens().access_token };
  const descriptors = assetsFor('probe');
  const first = descriptor('public/wallet-extension-probe/index.html');
  assert.equal(first.servedUrl, probe);
  assert.equal((await checker.fetchAsset(h.origin, first)).status, 404);
  const options = { entryUrl: probe, descriptors, frozenRoot, configuration: 'probe' };
  const fetchAsset = (d, request) => checker.fetchAsset(h.origin, d, { ...request, headers });
  const walk = await walkGraph({ ...options, fetchAsset });
  assert.deepEqual(walk.findings, []);
  assert.equal(walk.visited.length, 7);
  assert.deepEqual(await qualifyServedGraph({ ...options, fetchAsset }), []);
  for (const name of ['main.mjs', 'tx-signature.mjs']) {
    const url = probe + 'assets/' + name;
    const d = descriptors.find(a => a.servedUrl === url);
    if (name === 'tx-signature.mjs') assert.equal(d.packedPath, wallet + name);
    for (const [edit, code] of [[{ status: 404 }, 'asset_missing'], [{ contentType: 'text/plain' }, 'asset_response_invalid'],
      [{ nosniff: null }, 'asset_response_invalid'], [null, 'asset_bytes_differ']]) {
      const findings = await qualifyServedGraph({ ...options, async fetchAsset(target, request) {
        const response = await fetchAsset(target, request);
        if (target !== d) return response;
        if (edit) return { ...response, ...edit };
        const body = Buffer.from(response.body);
        const comment = body.indexOf('// An');
        assert.ok(comment >= 0);
        body[comment + 3] = 97;
        return { ...response, body };
      } });
      single(findings, code, url);
    }
    const result = await walkGraph({ ...options, descriptors: descriptors.filter(a => a !== d), fetchAsset });
    single(result.findings, 'asset_undeclared', url);
  }
});

test('the disabled container check completes against the package source', async t => {
  const h = await startHarness({ env: { DACS_DIRECTORY_ORIGIN: undefined, DACS_CHAIN_RPC_URL: undefined } });
  t.after(() => h.close());
  const result = await runContainerCheck({ origin: h.origin, packageRoot: checker.PACKAGE_ROOT });
  assert.equal(result.status, 'pass', JSON.stringify(result.results.filter(r => !r.ok)));
  assert.equal(result.results.filter(r => r.name.endsWith('served graph (disabled) is closed and equals the artifact') && r.ok).length, 1);
});

test('descriptor requests use the intent mount and packed portal strings retain the asset mount', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => { calls.push(url); return new Response('asset'); });
  const origin = 'https://portal.invalid';
  await checker.fetchAsset(origin, descriptor('public/portal-intent/gate.mjs'));
  await checker.fetchAsset(origin, portal + 'portal.js');
  assert.deepEqual(calls, [origin + mount + 'intent/gate.mjs', origin + mount + 'portal.js']);
});
