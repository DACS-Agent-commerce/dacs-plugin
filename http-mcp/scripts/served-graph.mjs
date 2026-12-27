// Qualification of the bytes served at each portal mount. The inventory and
// the expected reachability of each page are separate release assertions.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as sourceHooks from '../src/portal/intent-hooks.mjs';
import { HTTP_TIMEOUT_MS, boundedSignal, checkAssetResponse, checkRuntimeGraphFiles, withTimeout } from './check-embedded-wallet-package.mjs';
import { parseRuntimeManifest, runtimeManifestPaths } from './embedded-wallet-runtime.mjs';

export const MODES = Object.freeze(['always', 'intent-on', 'probe-on']);
export const TRANSFORMS = Object.freeze(['none', 'intent-hook']);
const page = '/portal/purchase/package-check';
const probe = '/portal/wallet-extension-probe/';
const mount = '/portal/assets/';
const owner = probe + 'assets/';
const wallet = mount + 'embedded-wallet/';
const manifestUrl = wallet + 'runtime-manifest.json';
const override = owner + 'tx-signature.mjs';
const words = text => text.trim().split(/\s+/);
const modules = text => words(text).map(name => name + '.mjs');
const chunks = runtimeManifestPaths(parseRuntimeManifest(readFileSync(new URL('../public/portal/embedded-wallet/runtime-manifest.json', import.meta.url))).manifest)
  .filter(path => path.startsWith('runtime-chunks/'));
const hooks = ['portal.js', 'embedded-wallet-bridge.mjs', 'embedded-wallet/approval.mjs', 'embedded-wallet/sdk-provider.mjs'];
const asset = (path, servedUrl, mode = 'always', transform = 'none') => Object.freeze({ packedPath: 'public/' + path, servedUrl, mode, transform });
export const ASSETS = Object.freeze([
  asset('portal/index.html', page),
  ...['portal.js', 'portal.css', ...modules(`agreement-create-descriptor agreement-create-journal agreement-create-limits approved-payment
    embedded-wallet-bridge payment-notes purchased-report seller-identity seller-name seller-session-delegation seller-session-limits
    seller-text showcase-progress tp1-identity-record tp1-profile`),
  ...['index.html', 'embedded-wallet.css', 'runtime-manifest.json', ...chunks, ...modules(`approval bounded-http canonical-value demos-runtime
    dispatch-history dom effect-boundary effect-records effect-transport inner-signer lease-records main outcome-classes rpc-auth-clock sdk-provider session-boundary
    stop-state stores tp1-pin tx-signature ui vault wallet-fence`)].map(path => 'embedded-wallet/' + path)]
    .map(path => asset('portal/' + path, mount + path, 'always', hooks.includes(path) ? 'intent-hook' : 'none')),
  ...modules('create-stage effect-context gate intent signature-journal start-flow start')
    .map(path => asset('portal-intent/' + path, mount + 'intent/' + path, 'intent-on')),
  asset('wallet-extension-probe/index.html', probe, 'probe-on'),
  ...modules('adapter checks main vectors').map(path => asset('wallet-extension-probe/' + path, owner + path, 'probe-on')),
  asset('portal/embedded-wallet/tx-signature.mjs', override, 'probe-on'),
]);

const disabled = [page, mount + 'portal.js', mount + 'portal.css',
  ...modules(`approved-payment payment-notes showcase-progress seller-name seller-identity seller-session-delegation purchased-report
    seller-text seller-session-limits tp1-profile tp1-identity-record agreement-create-limits embedded-wallet-bridge`).map(p => mount + p),
  ...['embedded-wallet.css', ...modules(`ui stores dom approval vault sdk-provider session-boundary wallet-fence effect-records dispatch-history effect-boundary
    effect-transport canonical-value inner-signer lease-records outcome-classes bounded-http tp1-pin tx-signature rpc-auth-clock stop-state demos-runtime`),
  ...chunks].map(p => wallet + p)];
const standalone = [wallet + 'index.html', wallet + 'main.mjs', manifestUrl];
const create = [mount + 'agreement-create-descriptor.mjs', mount + 'agreement-create-journal.mjs'];
const ownerPage = [probe, mount + 'portal.css', ...modules('main adapter vectors checks tx-signature').map(p => owner + p)];
const reachable = { disabled, probe: ownerPage, enabled: [...disabled, ...create,
  ...modules('start start-flow intent gate create-stage effect-context signature-journal').map(p => mount + 'intent/' + p)] };
const outside = { disabled: [...standalone, ...create], enabled: standalone,
  probe: [...disabled, ...standalone, ...create].filter(url => !ownerPage.includes(url)) };

export function assetsFor(configuration) {
  if (!Object.hasOwn(reachable, configuration)) throw new Error('unknown asset configuration');
  return ASSETS.filter(d => d.mode === 'always' || d.mode === ({ enabled: 'intent-on', probe: 'probe-on' })[configuration]);
}
export const effectiveTransform = (d, configuration) => configuration === 'enabled' ? d.transform : 'none';

export function checkPath(raw) {
  let decoded;
  try { decoded = decodeURIComponent(raw); } catch { decoded = ''; }
  if (/[%]2f|%5c/i.test(raw) || /[\\\0?#]/.test(decoded) || /^[a-z]:/i.test(decoded) || decoded.split('/').some(s => !s || s === '..' || s === '.')) {
    throw Object.assign(new Error('asset_path_escape: ' + raw), { code: 'asset_path_escape', asset: raw });
  }
}
function checkUrl(url) {
  try {
    if (url === page || url === probe) return;
    if (url.startsWith(mount) || url.startsWith(owner)) return checkPath(url.slice(1));
  } catch { /* Report the entire raw URL. */ }
  throw Object.assign(new Error('asset_path_escape: ' + url), { code: 'asset_path_escape', asset: url });
}
function route({ packedPath: path, mode }) {
  if (path === 'public/portal/index.html') return page;
  if (path === 'public/wallet-extension-probe/index.html') return probe;
  if (path === 'public/portal/embedded-wallet/tx-signature.mjs' && mode === 'probe-on') return override;
  if (path === 'public/wallet-extension-probe/tx-signature.mjs') return null;
  for (const [prefix, base] of [['public/portal-intent/', mount + 'intent/'], ['public/portal/', mount], ['public/wallet-extension-probe/', owner]]) {
    if (path.startsWith(prefix)) return base + path.slice(prefix.length);
  }
  return null;
}

// These static imports join the wallet directory to the named portal modules.
const siblings = new Map([
  ['effect-transport.mjs', ['../agreement-create-limits.mjs']], ['outcome-classes.mjs', ['../payment-notes.mjs']],
  ['sdk-provider.mjs', ['../agreement-create-limits.mjs', '../tp1-identity-record.mjs']], ['tp1-pin.mjs', ['../tp1-identity-record.mjs']],
]);
// Only the browser arm of these paired wallet imports contributes a served edge.
const nodeAlternatives = new Map([
  [mount + 'intent/intent.mjs', modules('lease-records')],
  [mount + 'intent/create-stage.mjs', modules('bounded-http canonical-value dispatch-history')],
]);
export function importsOf(source, servedUrl, type) {
  const edges = [];
  const add = (kind, specifier) => {
    if (kind === 'unknown' || /^(?:[a-z][\w+.-]*:|\/\/)/i.test(specifier)) return edges.push({ kind, specifier, servedUrl: null });
    const sibling = kind === 'static' && servedUrl.startsWith(wallet) && siblings.get(servedUrl.slice(wallet.length))?.includes(specifier);
    if (!sibling) {
      try { checkPath(specifier.replace(/^\.?\//, '')); }
      catch (error) { throw Object.assign(error, { asset: specifier }); }
    }
    if (type === 'js' && !sibling && !/^(?:\.\/|\/)/.test(specifier)) return edges.push({ kind, specifier, servedUrl: null });
    const url = new URL(specifier, 'https://portal.invalid' + servedUrl).pathname;
    checkUrl(url);
    edges.push({ kind: url === override ? 'route-override' : kind, specifier, servedUrl: url });
  };
  if (type === 'manifest') {
    for (const path of runtimeManifestPaths(parseRuntimeManifest(source).manifest)) if (path !== 'demos-runtime.mjs') add('manifest-chunk', path);
  } else if (type === 'html') {
    for (const [tag, name] of source.matchAll(/<(script|link|iframe)\b[^>]*>/gi)) {
      const attr = Object.fromEntries([...tag.matchAll(/\s([\w-]+)\s*=\s*["']([^"']+)["']/g)].map(([, k, v]) => [k.toLowerCase(), v]));
      if (/^script$/i.test(name)) add(attr.src ? 'html-script' : 'unknown', attr.src ?? tag);
      if (/^iframe$/i.test(name) && attr.src) add('unknown', tag);
      if (/^link$/i.test(name) && /^(stylesheet|modulepreload)$/i.test(attr.rel) && !/^data:/i.test(attr.href)) add('html-link', attr.href ?? '');
    }
  } else if (type === 'css') {
    for (const [, path] of source.matchAll(/(?:@import\s+["']|url\(\s*["']?)([^"'\s)]+)/gi)) if (!/^data:/i.test(path)) add('css', path);
  } else {
    let js = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    const alternatives = nodeAlternatives.get(servedUrl);
    if (alternatives) {
      const pair = /^\s*inBrowser\s*\?\s*(import\s*\(\s*["']([^"']+)["']\s*\))\s*:\s*import\s*\(\s*["']([^"']+)["']\s*\)/gm;
      js = js.replace(pair, (both, browser, url, path) =>
        alternatives.some(name => url === wallet + name && path === '../portal/embedded-wallet/' + name) ? browser : both);
    }
    for (const [, op, path] of js.matchAll(/\b(import|export)\s*(?:(?:[\w$*,\s]+)?(?:\{[^}]*\})?\s*from\s*)?["']([^"']+)["']/g)) add(op === 'import' ? 'static' : 're-export', path);
    for (const [expr, path] of js.matchAll(/\bimport\s*\(\s*(?:["']([^"']+)["']\s*\))?/g)) add(path ? 'dynamic' : 'unknown', path ?? expr);
    for (const [, path] of js.matchAll(/["'](\/portal\/(?:wallet-extension-probe\/)?assets\/[^"']+)["']/g)) {
      if (!edges.some(e => e.specifier === path)) add('served-url', path);
    }
    for (const [expr] of js.matchAll(/\b(?:new\s+Worker|importScripts)\s*\(|new\s+URL\s*\([^;]*?import\.meta\.url/g)) add('unknown', expr);
  }
  return edges;
}

function requireHooks(hooks) {
  if (typeof hooks?.applyIntentHooks !== 'function') throw new TypeError('enabled configuration requires hooks.applyIntentHooks');
  return hooks;
}

function hookedBytes(d, frozenRoot, hooks) {
  const portal = 'public/portal/';
  return hooks.applyIntentHooks(join(frozenRoot, portal)).get(d.packedPath.slice(portal.length)).body;
}

export function expectedBytes(d, { frozenRoot, configuration, hooks }) {
  checkPath(d.packedPath);
  if (effectiveTransform(d, configuration) === 'intent-hook') return hookedBytes(d, frozenRoot, requireHooks(hooks));
  return readFileSync(join(frozenRoot, d.packedPath));
}

async function request(fetchAsset, d, timeoutMs, signal) {
  const bound = boundedSignal(timeoutMs, signal);
  bound.throwIfAborted();
  const stopped = new Promise((_, reject) => bound.addEventListener('abort', () => reject(bound.reason), { once: true }));
  return withTimeout(Promise.race([fetchAsset(d, { signal: bound, timeoutMs }), stopped]), timeoutMs, d.servedUrl);
}

export async function walkGraph({ entryUrl, descriptors, fetchAsset, signal, timeoutMs = HTTP_TIMEOUT_MS, inspect, complete = false, configuration, hooks }) {
  const table = new Map(descriptors.map(d => [d.servedUrl, d]));
  const findings = [], visited = [], cache = new Map();
  const report = (code, asset, detail = code) => {
    if (!findings.some(f => f.code === code && f.asset === asset)) findings.push({ code, asset, detail });
  };
  const load = async url => {
    if (cache.has(url)) return cache.get(url);
    const d = table.get(url);
    if (!d) report('asset_undeclared', url);
    let response;
    try {
      response = await request(fetchAsset, d ?? { servedUrl: url }, timeoutMs, signal);
    } catch (error) {
      const timeout = error.name === 'TimeoutError' || error.message.includes('timed out');
      report(signal?.aborted ? 'overall_timeout' : timeout ? 'asset_timeout' : 'asset_missing', url, error.message);
    }
    const body = response?.status === 200 && response.body ? response.body : null;
    if (d && !body && !findings.some(f => f.asset === url)) report('asset_missing', url, 'status ' + response?.status);
    if (response) inspect?.(d, response, report, url);
    cache.set(url, body);
    return body;
  };
  try {
    checkUrl(entryUrl);
    for (const d of descriptors) { checkPath(d.packedPath); checkUrl(d.servedUrl); }
    for (const d of descriptors) if (route(d) !== d.servedUrl) report('asset_route_mismatch', d.servedUrl, d.packedPath);
    if (findings.length) return { visited, findings };
    if (configuration === 'enabled') requireHooks(hooks);
    const pending = new Set([entryUrl]);
    for (const url of pending) {
      visited.push(url);
      const body = await load(url);
      if (signal?.aborted) break;
      if (findings.some(f => f.asset === url && f.code === 'asset_transform_unexpected')) continue;
      if (!body || url.startsWith(wallet + 'runtime-chunks/')) continue;
      const type = url === page || url === probe || url.endsWith('.html') ? 'html' : url.endsWith('.css') ? 'css' : 'js';
      const edges = importsOf(body.toString(), url, type);
      if (url === wallet + 'demos-runtime.mjs') {
        const manifest = await load(manifestUrl);
        if (manifest) edges.push(...importsOf(manifest, url, 'manifest'));
      }
      for (const edge of edges) {
        if (edge.servedUrl) pending.add(edge.servedUrl);
        else report('import_unknown', url, edge.specifier);
      }
    }
    if (complete) for (const url of table.keys()) {
      if (signal?.aborted) break;
      await load(url);
    }
  } catch (error) {
    if (error.code !== 'asset_path_escape') throw error;
    report(error.code, error.asset, error.message);
  }
  return { visited, findings };
}

export async function qualifyServedGraph(options) {
  const { configuration, descriptors = assetsFor(configuration) } = options;
  const downloaded = new Map();
  function inspect(d, response, report, url) {
    if (!d) {
      if (url.startsWith(wallet) && response.status === 200 && response.body) downloaded.set('public/portal/' + url.slice(mount.length), response.body);
      return;
    }
    let bytes;
    try { bytes = expectedBytes(d, options); }
    catch (error) { return report('asset_missing', url, error.message); }
    const problems = checkAssetResponse(d.packedPath, bytes, response);
    if (response.status !== 200 || !response.body) return;
    downloaded.set(d.packedPath, response.body);
    if (!problems.length) return;
    let code = bytes.equals(response.body) ? 'asset_response_invalid' : 'asset_bytes_differ';
    if (code === 'asset_bytes_differ' && d.transform === 'intent-hook') {
      if (configuration === 'enabled') {
        const raw = readFileSync(join(options.frozenRoot, d.packedPath));
        code = raw.equals(response.body) ? 'asset_transform_unexpected' : 'asset_hook_mismatch';
      } else {
        try {
          const transformed = hookedBytes(d, options.frozenRoot, options.hooks ?? sourceHooks);
          if (transformed.equals(response.body)) code = 'asset_transform_unexpected';
        } catch {
          // Raw bytes remain authoritative when the optional hook comparison is unavailable.
        }
      }
    }
    report(code, url, problems.join('; '));
  }
  const { findings, visited } = await walkGraph({ ...options, descriptors, inspect, complete: true });
  if (findings.some(f => ['asset_route_mismatch', 'asset_path_escape', 'overall_timeout'].includes(f.code))) return findings;
  const expected = reachable[configuration];
  const inventory = [...expected, ...outside[configuration]];
  const urls = descriptors.map(d => d.servedUrl);
  const exact = (wanted, actual) => {
    for (const url of wanted) if (!actual.includes(url) && !findings.some(f => f.asset === url)) findings.push({ code: 'asset_missing', asset: url, detail: 'expected URL absent' });
    for (const url of actual) if (!wanted.includes(url) && !findings.some(f => f.asset === url)) findings.push({ code: 'asset_undeclared', asset: url, detail: 'unexpected URL' });
  };
  exact(inventory, urls);
  if (!findings.length) exact(expected, visited);
  const runtime = checkRuntimeGraphFiles(downloaded);
  if (!findings.some(f => [manifestUrl, wallet + 'demos-runtime.mjs'].includes(f.asset))) {
    for (const detail of runtime) findings.push({ code: 'runtime_graph', asset: manifestUrl, detail });
  }
  return findings;
}
