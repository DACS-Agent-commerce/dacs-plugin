// Gives the shipped entry an observed module for seven of its own imports. Each one runs the real module. Every other import passes unchanged.
import { registerHooks } from 'node:module';

const entry = new URL('../../../src/server.mjs', import.meta.url).href;
const observed = {
  './runtime.mjs': './observed-runtime.mjs',
  './entry-events.mjs': './observed-events.mjs',
  './buyer-adapter.mjs': './observed-tools.mjs',
  './fee-ceilings.mjs': './observed-fees.mjs',
  './approval-terminal.mjs': './observed-terminal.mjs',
  '@modelcontextprotocol/sdk/server/stdio.js': './observed-stdio.mjs',
  '@modelcontextprotocol/sdk/server/mcp.js': './observed-mcp.mjs',
};
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL !== entry || !Object.hasOwn(observed, specifier)) return next(specifier, context);
    return { url: new URL(observed[specifier], import.meta.url).href, shortCircuit: true };
  },
});
