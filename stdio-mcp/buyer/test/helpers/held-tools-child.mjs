// A process of its own with purchases switched off: the real buyer behind the registered tools, over ports that note each call and fail.
// The first argument is a JSON list of `dacs_buy` arguments. Prints `{activation, answers, calls}` as JSON.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

await import('../helpers/held-switch.mjs');
const { STDIO_PURCHASE_ACTIVATION } = await import('../../src/activation.mjs');
const { createBuyerServer } = await import('../../src/server.mjs');
const { heldBuyer } = await import('./held-buyer.mjs');

const { buyer, calls } = heldBuyer(), never = name => () => { calls.push(name); throw Error(name); };
const server = createBuyerServer({ buyer, directoryClient: { search: never('search') }, getListing: never('getListing'), projectListing: never('projectListing') });
const [host, peer] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 'held-tools', version: '1' }), answers = [];
await server.connect(host);
await client.connect(peer);
for (const args of JSON.parse(process.argv[2])) answers.push(await client.callTool({ name: 'dacs_buy', arguments: args }));
await client.close();
await server.close();
process.stdout.write(JSON.stringify({ activation: STDIO_PURCHASE_ACTIVATION, answers, calls }));
