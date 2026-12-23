// In-process loopback host fixture for MCP Apps UI frames.
// Resolves and serves the full browser module graph of the installed
// `@modelcontextprotocol/ext-apps/app-bridge` entry, registers UI frames with
// their CSP and a refusing wallet-provider observer, and exposes `window.__host`
// for mounting, bridge-message tracing and sending tool results.
import http from 'node:http';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const BRIDGE_ENTRY = '@modelcontextprotocol/ext-apps/app-bridge';
const BUILTINS = new Set(builtinModules.flatMap((name) => (name.startsWith('node:') ? [name, name.slice(5)] : [name, `node:${name}`])));

function parsePackageSpecifier(specifier) {
  const parts = specifier.split('/');
  const pkgName = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  const rest = specifier.startsWith('@') ? parts.slice(2).join('/') : parts.slice(1).join('/');
  return { pkgName, subpath: rest ? `./${rest}` : '.' };
}

function selectExportTarget(target) {
  let current = target;
  while (current && typeof current === 'object' && !Array.isArray(current)) {
    current = current.browser ?? current.import ?? current.default ?? null;
  }
  return typeof current === 'string' ? current : null;
}

function resolvePackageExport(pkgDir, subpath) {
  const pkgPath = join(pkgDir, 'package.json');
  if (!existsSync(pkgPath)) throw new Error(`package.json not found for ${pkgDir}`);
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const exp = pkg.exports;
  let rel = null;
  if (!exp) {
    if (subpath !== '.') throw new Error(`unsupported subpath ${subpath} for ${pkg.name} without exports`);
    rel = pkg.browser && typeof pkg.browser === 'string' ? pkg.browser : pkg.module ?? pkg.main ?? 'index.js';
  } else if (typeof exp === 'string') {
    if (subpath === '.') rel = exp;
  } else if (Object.hasOwn(exp, subpath)) {
    rel = selectExportTarget(exp[subpath]);
  } else {
    for (const [pattern, target] of Object.entries(exp)) {
      if (!pattern.includes('*')) continue;
      const [prefix, suffix] = pattern.split('*');
      if (subpath.startsWith(prefix) && subpath.endsWith(suffix)) {
        const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
        const selected = selectExportTarget(target);
        if (selected) {
          rel = selected.replace('*', matched);
          break;
        }
      }
    }
  }
  if (!rel) throw new Error(`unresolved package export ${subpath} in ${pkg.name}`);
  return resolve(pkgDir, rel);
}

function extractModuleSpecifiers(filePath, source) {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const specifiers = [];
  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return specifiers;
}

function resolveRelativeFile(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [base, `${base}.js`, `${base}.mjs`, join(base, 'index.js'), join(base, 'index.mjs')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`unresolved relative import ${specifier} from ${fromFile}`);
}

function resolveBarePackageDir(fromFile, nodeModulesRoot, pkgName) {
  let cursor = dirname(fromFile);
  while (cursor.startsWith(nodeModulesRoot)) {
    const nested = join(cursor, 'node_modules', ...pkgName.split('/'));
    if (existsSync(join(nested, 'package.json'))) return nested;
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const top = join(nodeModulesRoot, ...pkgName.split('/'));
  if (existsSync(join(top, 'package.json'))) return top;
  throw new Error(`unresolved bare package ${pkgName} from ${fromFile}`);
}

function buildBrowserModuleGraph(nodeModules) {
  const root = realpathSync(resolve(nodeModules));
  const files = new Map(); // urlPath -> realFilePath
  const imports = {}; // bareSpecifier -> urlPath
  const visited = new Set();

  function registerFile(realPath) {
    if (!realPath.startsWith(`${root}${sep}`)) {
      throw new Error(`resolved module escapes node_modules: ${realPath}`);
    }
    const relPosix = relative(root, realPath).split(sep).join(posix.sep);
    const urlPath = `/modules/${relPosix}`;
    files.set(urlPath, realPath);
    return urlPath;
  }

  function walk(filePath) {
    const realPath = realpathSync(filePath);
    const urlPath = registerFile(realPath);
    if (visited.has(realPath)) return urlPath;
    visited.add(realPath);
    const source = readFileSync(realPath, 'utf8');
    for (const spec of extractModuleSpecifiers(realPath, source)) {
      if (BUILTINS.has(spec) || spec.startsWith('node:')) {
        throw new Error(`browser module graph reached Node-only import ${spec} in ${relative(root, realPath)}`);
      }
      if (spec.startsWith('.') || spec.startsWith('/')) {
        walk(resolveRelativeFile(realPath, spec));
      } else {
        const { pkgName, subpath } = parsePackageSpecifier(spec);
        const pkgDir = resolveBarePackageDir(realPath, root, pkgName);
        const resolved = resolvePackageExport(pkgDir, subpath);
        const mapped = walk(resolved);
        if (!Object.hasOwn(imports, spec)) imports[spec] = mapped;
      }
    }
    return urlPath;
  }

  const { pkgName, subpath } = parsePackageSpecifier(BRIDGE_ENTRY);
  const entryFile = resolvePackageExport(join(root, ...pkgName.split('/')), subpath);
  imports[BRIDGE_ENTRY] = walk(entryFile);
  return { imports, files };
}

function buildFrameCsp(csp) {
  const connectDomains = Array.isArray(csp?.connectDomains) ? csp.connectDomains : [];
  const resourceDomains = Array.isArray(csp?.resourceDomains) ? csp.resourceDomains : [];
  const frameDomains = Array.isArray(csp?.frameDomains) ? csp.frameDomains : [];
  const baseUriDomains = Array.isArray(csp?.baseUriDomains) ? csp.baseUriDomains : [];
  const connectSrc = connectDomains.length ? connectDomains.join(' ') : "'none'";
  const resourceList = resourceDomains.length ? resourceDomains.join(' ') : "'none'";
  const scriptSrc = ["'unsafe-inline'", ...resourceDomains].join(' ');
  const styleSrc = ["'unsafe-inline'", ...resourceDomains].join(' ');
  const frameSrc = frameDomains.length ? frameDomains.join(' ') : "'none'";
  const baseUri = baseUriDomains.length ? baseUriDomains.join(' ') : "'self'";
  return [
    "default-src 'none'",
    `connect-src ${connectSrc}`,
    `script-src ${scriptSrc}`,
    `style-src ${styleSrc}`,
    `img-src ${resourceList}`,
    `font-src ${resourceList}`,
    `media-src ${resourceList}`,
    `frame-src ${frameSrc}`,
    `base-uri ${baseUri}`,
  ].join('; ');
}

const WALLET_PROVIDER_OBSERVER_SCRIPT = `<script>(function(){const log=[];window.__walletRequests=log;const provider={request(req){log.push({method:req?.method??null,params:req?.params??null,at:performance.now()});throw new Error('wallet_request_refused');}};window.__demosProviderCaptured=provider;window.demos=provider;})();</script>`;

function injectProviderObserver(html) {
  const firstScript = html.search(/<script\b/i);
  if (firstScript !== -1) {
    return `${html.slice(0, firstScript)}${WALLET_PROVIDER_OBSERVER_SCRIPT}${html.slice(firstScript)}`;
  }
  const bodyClose = html.search(/<\/body>/i);
  if (bodyClose !== -1) {
    return `${html.slice(0, bodyClose)}${WALLET_PROVIDER_OBSERVER_SCRIPT}${html.slice(bodyClose)}`;
  }
  return `${html}${WALLET_PROVIDER_OBSERVER_SCRIPT}`;
}

function hostPageHtml(imports) {
  const importMapJson = JSON.stringify({ imports }).replaceAll('<', '\\u003c');
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>MCP Apps UI Host</title>
  <script type="importmap">${importMapJson}</script>
</head>
<body>
  <div id="frames"></div>
  <script type="module">
    import { AppBridge, PostMessageTransport } from '${BRIDGE_ENTRY}';

    window.__hostBridgeExports = { AppBridge, PostMessageTransport };

    let nextFrame = 1;
    const frames = new Map();
    let lastFrameId = null;

    const host = {
      openLinks: [],
      messages: [],
      async mount(frameUrl, timeoutMs = 10000, { transportFactory } = {}) {
        const frameId = 'frame-' + (nextFrame++);
        const iframe = document.createElement('iframe');
        iframe.setAttribute('sandbox', 'allow-scripts');
        iframe.style.width = '640px';
        iframe.style.height = '480px';
        document.getElementById('frames').appendChild(iframe);

        const baseTransport = new PostMessageTransport(iframe.contentWindow, iframe.contentWindow);
        const recordingTransport = {
          start: () => baseTransport.start(),
          send: (message, options) => baseTransport.send(message, options),
          close: () => baseTransport.close(),
          set onmessage(handler) {
            baseTransport.onmessage = (message) => {
              if (message && typeof message === 'object' && typeof message.method === 'string') {
                host.messages.push({ frameId, method: message.method, params: message.params ?? null, at: performance.now() });
              }
              handler?.(message);
            };
          },
          get onmessage() { return baseTransport.onmessage; },
          set onerror(handler) { baseTransport.onerror = handler; },
          get onerror() { return baseTransport.onerror; },
          set onclose(handler) { baseTransport.onclose = handler; },
          get onclose() { return baseTransport.onclose; },
        };

        const custom = transportFactory ? transportFactory(recordingTransport) : { transport: recordingTransport, afterInitialized: Promise.resolve() };
        const transport = custom.transport;
        const afterInitialized = custom.afterInitialized ?? Promise.resolve();
        // Prevent unhandled-rejection noise if timeout fires before afterInitialized settles.
        afterInitialized.catch(() => {});

        const bridge = new AppBridge(null, { name: 'mcp-ui-host', version: '1' }, { openLinks: {} });
        bridge.onopenlink = async ({ url }) => {
          host.openLinks.push(url);
          return {};
        };

        let resolveInitialized;
        const initialized = new Promise((resolve) => { resolveInitialized = resolve; });
        bridge.oninitialized = () => resolveInitialized();

        let timer;
        const deadline = new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('bridge_initialization_timeout')), timeoutMs);
        });

        try {
          await Promise.race([
            (async () => {
              await bridge.connect(transport);
              iframe.src = frameUrl;
              await initialized;
              await afterInitialized;
            })(),
            deadline,
          ]);
        } catch (error) {
          clearTimeout(timer);
          await Promise.resolve().then(() => transport.close?.()).catch(() => {});
          iframe.remove();
          throw error;
        }
        clearTimeout(timer);
        frames.set(frameId, { frameId, bridge, transport, iframe });
        lastFrameId = frameId;
        return frameId;
      },
      async sendToolResult(result, frameId = lastFrameId) {
        const entry = frames.get(frameId);
        if (!entry) throw new Error('unknown frameId: ' + String(frameId));
        return entry.bridge.sendToolResult(result);
      },
    };

    window.__host = host;
    window.__hostReady = true;
  </script>
</body>
</html>`;
}

export async function startUiHost({ nodeModules }) {
  const { imports, files } = buildBrowserModuleGraph(nodeModules);
  const indexHtml = hostPageHtml(imports);
  const frames = new Map();
  let frameSeq = 1;

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(indexHtml);
      return;
    }
    if (req.method === 'GET' && files.has(reqUrl.pathname)) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      res.end(readFileSync(files.get(reqUrl.pathname)));
      return;
    }
    if (req.method === 'GET' && frames.has(reqUrl.pathname)) {
      const frame = frames.get(reqUrl.pathname);
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': frame.cspHeader,
      });
      res.end(frame.html);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  return {
    url: `${origin}/`,
    registerFrame(html, csp) {
      const path = `/frames/${frameSeq++}`;
      frames.set(path, { html: injectProviderObserver(html), cspHeader: buildFrameCsp(csp) });
      return `${origin}${path}`;
    },
    async close() {
      frames.clear();
      const closed = new Promise((resolveClose) => server.close(resolveClose));
      server.closeAllConnections?.();
      await closed;
    },
  };
}
