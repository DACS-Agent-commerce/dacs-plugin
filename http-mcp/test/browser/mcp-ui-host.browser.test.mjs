// Real-browser smoke and initialization-gate tests for the in-process MCP Apps
// UI host fixture (test/helpers/mcp-ui-host.mjs). Runs under the --browser
// suite; requires DACS_TEST_CHROME and DACS_TEST_DOWNLOAD_PARENT.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startUiHost } from '../helpers/mcp-ui-host.mjs';
import { browserPrerequisites, cleanupStack, launchBrowser } from '../helpers/overnight-acceptance-browser.mjs';

const NODE_MODULES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'node_modules');
const root = cleanupStack();
let host;
let page;
const pageErrors = [];

before(async () => {
  assert.deepEqual(browserPrerequisites(), [], 'browser prerequisites');
  host = await startUiHost({ nodeModules: NODE_MODULES });
  root.add('host server close', 10_000, () => host.close());
  const { browser } = await launchBrowser(root);
  const context = await browser.newContext();
  root.add('context close', 10_000, () => context.close());
  page = await context.newPage();
  page.on('pageerror', (error) => pageErrors.push(String(error?.message ?? error)));
  await page.goto(host.url);
  await page.waitForFunction(() => window.__hostReady === true, null, { timeout: 10_000 });
});

after(async () => root.run());

test('browser bridge module-load smoke loads AppBridge and PostMessageTransport without errors', async () => {
  const ready = await page.evaluate(() => ({
    hostReady: window.__hostReady,
    appBridge: typeof window.__hostBridgeExports?.AppBridge,
    postMessageTransport: typeof window.__hostBridgeExports?.PostMessageTransport,
    mount: typeof window.__host?.mount,
    sendToolResult: typeof window.__host?.sendToolResult,
  }));
  assert.deepEqual(pageErrors, [], 'no pageerror during host module load');
  assert.deepEqual(ready, {
    hostReady: true,
    appBridge: 'function',
    postMessageTransport: 'function',
    mount: 'function',
    sendToolResult: 'function',
  });
});

test('a frame that withholds ui/initialize rejects mount with bridge_initialization_timeout', async () => {
  const silentHtml = '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app">silent</div></body></html>';
  const frameUrl = host.registerFrame(silentHtml, { connectDomains: [], resourceDomains: [] });
  const outcome = await page.evaluate(async (url) => {
    try {
      const frameId = await window.__host.mount(url, 100);
      return { resolved: true, frameId };
    } catch (error) {
      return { resolved: false, message: String(error?.message ?? error) };
    }
  }, frameUrl);
  assert.equal(outcome.resolved, false, 'withheld-initialization frame must not resolve mount');
  assert.equal(outcome.message, 'bridge_initialization_timeout');
});

test('a frame whose transport rejects after ui/notifications/initialized propagates bridge_initialize_rejected', async () => {
  const handshakingHtml = `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app">handshake</div><script>
window.addEventListener('message', (e) => {
  if (e.source !== window.parent || !e.data || e.data.jsonrpc !== '2.0') return;
  if (e.data.id === 1 && e.data.result) {
    window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
  }
});
window.parent.postMessage({
  jsonrpc: '2.0',
  id: 1,
  method: 'ui/initialize',
  params: { appInfo: { name: 'handshake-probe', version: '1' }, appCapabilities: {}, protocolVersion: '2026-01-26' },
}, '*');
</script></body></html>`;
  const frameUrl = host.registerFrame(handshakingHtml, { connectDomains: [], resourceDomains: [] });
  const outcome = await page.evaluate(async (url) => {
    let closed = false;
    let initializedForwarded = false;
    let rejectAfter;
    const afterInitialized = new Promise((_resolve, reject) => { rejectAfter = reject; });
    try {
      const frameId = await window.__host.mount(url, 10_000, {
        transportFactory: (inner) => {
          const wrapped = {
            start: () => inner.start(),
            send: (message, options) => inner.send(message, options),
            close: async () => { closed = true; return inner.close(); },
            set onmessage(fn) {
              inner.onmessage = (message) => {
                fn?.(message);
                if (message?.method === 'ui/notifications/initialized') {
                  initializedForwarded = true;
                  rejectAfter(new Error('bridge_initialize_rejected'));
                }
              };
            },
            get onmessage() { return inner.onmessage; },
            set onerror(fn) { inner.onerror = fn; },
            get onerror() { return inner.onerror; },
            set onclose(fn) { inner.onclose = fn; },
            get onclose() { return inner.onclose; },
          };
          return { transport: wrapped, afterInitialized };
        },
      });
      return { resolved: true, frameId, closed, initializedForwarded };
    } catch (error) {
      return { resolved: false, message: String(error?.message ?? error), closed, initializedForwarded };
    }
  }, frameUrl);
  assert.equal(outcome.resolved, false, 'post-initialization rejection must not resolve mount');
  assert.equal(outcome.initializedForwarded, true, 'real ui/notifications/initialized was forwarded before rejection');
  assert.equal(outcome.message, 'bridge_initialize_rejected');
  assert.equal(outcome.closed, true, 'rejected mount closes its wrapped transport');
});
