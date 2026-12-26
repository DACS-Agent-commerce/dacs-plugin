// Run the installed entry point with a local listener double. The entry point owns signal handling and logging.
import { registerHooks } from 'node:module';
import { HOSTILE } from './hostile-text.mjs';

export const loadConfig = () => ({ dataDir: process.argv[3], databasePath: ':memory:', port: 0, host: 'TEST', mcpUrl: 'TEST-mcp', authMode: 'TEST-auth', logLevel: 'info' });
export const startupFailure = () => null;
export const createEnabledApp = () => { throw new Error('purchases are off'); };
export const prepareSwitchOnOwner = createEnabledApp;
export function createApp() {
  const server = { address: () => ({ address: 'TEST', port: 0 }), close: fn => fn(), closeIdleConnections() {} };
  return {
    app: { listen(_port, _host, ready) { queueMicrotask(ready); return server; } },
    close: async () => { throw new Error(HOSTILE[process.argv[2]]); },
  };
}

const bin = new URL('../../bin/dacs-chatgpt-plugin.mjs', import.meta.url);
const local = new Set(['../src/config.mjs', '../src/app.mjs', '../src/sdk/enabled-bin-startup.mjs', '../src/sdk/switch-on.mjs']);
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === bin.href && local.has(specifier)) return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  },
});
setImmediate(async () => {
  await import(bin.href);
  process.emit('SIGTERM');
});
