const { env, coords, validId, listing, trustedNode, approvalOrigin, simulateOlder, chainIdentity, blockOne, blockTwo } = JSON.parse(process.argv[2]);
if (simulateOlder) {
  Object.defineProperty(process, 'version', { value: 'v20.20.0' });
  Object.defineProperty(process.versions, 'node', { value: '20.20.0' });
}
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { createBuyerServerFromEnv } = await import('../../../src/server.mjs');
const { record, row } = await import('../../buyer/fixtures/listing.mjs');
const blockReply = n => n === 0 ? { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false }
  : n === '0' ? { result: 200, require_reply: false, extra: '', response: { number: 0, hash: chainIdentity } }
  : { result: 200, require_reply: false, extra: '', response: { id: n + 1, number: n, hash: n === 1 ? blockOne : blockTwo, status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {}, content: { previousHash: n === 1 ? chainIdentity : blockOne, timestamp: 1792496197, ordered_transactions: [], encrypted_transactions_hashes: {}, per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {} } } };
let storageReads = 0, blockReads = 0;
const fetchImpl = async (url, init) => {
  const target = String(url);
  if (target.startsWith(env.DACS_DIRECTORY_ORIGIN)) {
    if (target.includes('/api/dacs/sellers/')) {
      const claim = listing.seller.identity.presentedBy;
      return Object.defineProperty(Response.json({ identity: { bundleVersion: 1, presentedBy: claim, claims: [{ ref: claim }], presentation: {} }, reputation: {}, deals: [], listings: [row(listing, { catalogObservedAt: 1699999900000 })] }), 'url', { value: target });
    }
    return Object.defineProperty(Response.json({ listings: [] }), 'url', { value: target });
  }
  const { message, data } = JSON.parse(init.body).params[0];
  if (message === 'getBlockByNumber') { blockReads++; return Object.defineProperty(Response.json(blockReply(data.blockNumber)), 'url', { value: target }); }
  if (message === 'getStorageProgram') { storageReads++; return Object.defineProperty(Response.json({ result: 200, response: record(listing) }), 'url', { value: target }); }
  throw Error('unexpected ' + message);
};
const server = await createBuyerServerFromEnv(env, { clock: () => 1700000000000, runtimeDeps: { fetchImpl, now: () => 1700000000000, purchaseConfig: { trustedNode, approvalOrigin } } });
const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 't', version: '1' });
await server.connect(a); await client.connect(b);
const search = await client.callTool({ name: 'dacs_search', arguments: {} });
const first = await client.callTool({ name: 'dacs_get_listing', arguments: coords });
const blockAfterFirst = blockReads;
const second = await client.callTool({ name: 'dacs_get_listing', arguments: coords });
const buyList = await client.callTool({ name: 'dacs_buy', arguments: coords });
const buyId = await client.callTool({ name: 'dacs_buy', arguments: { purchaseId: validId } });
await client.close(); await server.close();
process.stdout.write(JSON.stringify({ version: process.version, searchOk: !search.isError, first, second, storageReads, blockAfterFirst, blockReads, buyList, buyId }));
