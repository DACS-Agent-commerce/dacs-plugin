import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

/** Give a purchase with local storage and two approval pages time to finish within the test deadline. */
export async function connectOutputClient(t, server) {
  const [host, peer] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 'purchase-output', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(host);
  await client.connect(peer);
  return (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 210_000 });
}
