import { McpServer as Real } from '@modelcontextprotocol/sdk/server/mcp.js';
import { held, live, observation, send } from './state.mjs';

observation.redirects.mcp = true;
export * from '@modelcontextprotocol/sdk/server/mcp.js';

/** Keeps the callback of each tool and counts how often the connection tells the server that it closed. */
export class McpServer extends Real {
  registerTool(name, config, callback) {
    live.callbacks.set(name, callback);
    observation.handlers[name] = true;
    return super.registerTool(name, config, callback);
  }
  async connect(transport) {
    if (process.env.DACS_TEST_ENTRY_OBSERVATION_HOLD_CONNECT === '1') {
      send('entry-observation-connecting');
      await held('releaseConnect');
    }
    await super.connect(transport);
    const installed = transport.onclose, { seen } = transport;
    transport.onclose = (...args) => { seen.mcpCloseCallbackCalls++; return installed.apply(transport, args); };
    seen.connected = true;
    send('entry-observation-connected');
  }
}
