import { registerHooks } from 'node:module';
const coordinates = JSON.parse(process.argv[2]), purchaseId = process.argv[3];
const loaded = [];
registerHooks({ load(url, ctx, next) { loaded.push(url); return next(url, ctx); } });
const { createBuyerServerFromEnv } = await import('../../src/server.mjs');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const server = await createBuyerServerFromEnv({ DACS_DIRECTORY_ORIGIN: 'https://directory.invalid' }, {
  runtimeDeps: { fetchImpl: async () => Response.json({ listings: [] }) }
});
const [host, peer] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'p', version: '1' });
await server.connect(host);
await client.connect(peer);
const before = loaded.filter(u => u.includes('/buyer/src/')).map(u => u.split('/').at(-1)).sort();
const buy = await client.callTool({ name: 'dacs_buy', arguments: coordinates });
const status = await client.callTool({ name: 'dacs_purchase_status', arguments: { purchaseId } });
const listing = await client.callTool({ name: 'dacs_get_listing', arguments: coordinates });
const after = loaded.filter(u => u.includes('/buyer/src/')).map(u => u.split('/').at(-1)).sort();
await client.close();
console.log(JSON.stringify({ before, after, buy, status, listing }));
