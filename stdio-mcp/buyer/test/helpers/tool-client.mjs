// Calls the tools of a real, unconnected buyer server through an MCP client in this process, and notes how each tool was registered.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

/** Connect a client to `server`. Both close with the test. Returns `call(name, args)`. With `onElicit` the client says that it can ask its person, and each question calls it. */
export async function connectTools(t, server, options, onElicit) {
  const [host, peer] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 'buyer-test', version: '1' }, onElicit && { capabilities: { elicitation: {} } });
  if (onElicit) client.setRequestHandler(ElicitRequestSchema, onElicit);
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(host);
  await client.connect(peer);
  return (name, args) => client.callTool({ name, arguments: args }, undefined, options);
}

/** Require one value in both forms of a tool result. */
export function expectResult(result, expected, isError = false) {
  assert.equal(result.isError ?? false, isError);
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(JSON.parse(result.content[0].text), expected);
  assert.equal(result.content.length, 1);
}

/** Note the name and the calling line in the buyer's sources of every tool registration. The real registration still runs. */
export function watchRegistrations(t) {
  const seen = [], real = McpServer.prototype.registerTool;
  t.mock.method(McpServer.prototype, 'registerTool', function (name, ...rest) {
    const from = Error().stack.split('\n').find(line => line.includes('/buyer/src/'));
    seen.push({ name, from: from?.trim() });
    return real.call(this, name, ...rest);
  });
  return seen;
}

/** Require one registration of each tool, all four through the one shared function of server.mjs. */
export function expectSharedRegistration(seen) {
  assert.deepEqual(seen.map(({ name }) => name), ['dacs_search', 'dacs_get_listing', 'dacs_buy', 'dacs_purchase_status']);
  assert.match(seen[0].from, /^at register \(.*\/buyer\/src\/server\.mjs:\d+:\d+\)$/);
  assert.equal(new Set(seen.map(({ from }) => from)).size, 1);
}
