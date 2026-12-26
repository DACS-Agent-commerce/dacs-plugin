// The four registered tools of the real server over the buyer of buyer-world.mjs, for a test child. A client that leaves stops its open
// approval through the two functions that the shipped start uses. No wallet, reservation or seller can be reached: a call there counts.
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { STDIO_PURCHASE_ACTIVATION } from '../../src/activation.mjs';
import { createBuyerAdapter } from '../../src/buyer-adapter.mjs';
import { projectBuyerListing } from '../../src/listing.mjs';
import { createBuyerServer, stopWithClient, watchClientClose } from '../../src/server.mjs';
import { openBuyer, touchedBy } from './buyer-world.mjs';

/**
 * Build the unconnected server. Every option but these three goes to openBuyer. `spy(buyer)` may stand between the tools and the adapter,
 * `extra` is handed to the adapter and to the server beside their own inputs, and `rows` is what a search finds. `reads` lists every
 * purchase ID that was looked up in the store.
 */
export function serveBuyer(world, { spy = buyer => buyer, extra = {}, rows = [], ...options } = {}) {
  const b = openBuyer(world, options), reads = [], disconnect = new AbortController(), { readers, verifier, mode, getListing } = b.inputs;
  const inputs = { ...b.inputs, page: stopWithClient(b.inputs.page, disconnect.signal), readers: { ...readers, operation(id) { reads.push(id); return readers.operation(id); } } };
  const projectListing = (result, request) => projectBuyerListing(result, { request, verifier, activation: STDIO_PURCHASE_ACTIVATION, mode });
  const server = createBuyerServer({ ...extra, buyer: spy(createBuyerAdapter({ ...extra, ...inputs })), directoryClient: { search: async () => ({ listings: rows }) }, getListing, projectListing });
  watchClientClose(server, disconnect);
  return { b, inputs, reads, server };
}

/** One tool answer as plain data with `isError`, after a check that both of its forms say the same. */
export function told({ content, structuredContent, isError = false }) {
  assert.deepEqual(content, [{ type: 'text', text: JSON.stringify(structuredContent) }]);
  return { ...JSON.parse(content[0].text), isError };
}

/** The same server with a connected client that would accept every question asked in the chat. `asked` runs one call and says what it touched. */
export async function openServer(world, options) {
  const served = serveBuyer(world, options), { b, reads, server } = served, [host, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'buyer-test', version: '1' }, { capabilities: { elicitation: { form: {} } } });
  let elicited = 0;
  client.setRequestHandler(ElicitRequestSchema, () => { elicited++; return { action: 'accept', content: { approve: true } }; });
  await server.connect(host);
  await client.connect(peer);
  const call = async (name, args) => told(await client.callTool({ name, arguments: args }));
  async function asked(name, args) {
    const before = reads.length, { value, touched } = await touchedBy(b, () => call(name, args));
    return { answer: value, touched, reads: reads.length - before };
  }
  return { ...served, client, call, asked, buy: more => asked('dacs_buy', { ...b.request, ...more }), status: purchaseId => asked('dacs_purchase_status', { purchaseId }), elicited: () => elicited };
}
