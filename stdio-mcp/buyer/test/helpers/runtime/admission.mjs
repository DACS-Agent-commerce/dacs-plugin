import { writeFileSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createBuyerServerFromEnv } from '../../../src/server.mjs';
const { env, coords, validId, trustedNode, approvalOrigin, dir, chainIdentity, foreign } = JSON.parse(process.argv[2]);
const blockReply = (n, prev) => n === 0 ? { result: 400, response: 'error', extra: 'Block number not provided', require_reply: false }
  : { result: 200, require_reply: false, extra: '', response: { id: n + 1, number: n, hash: n === 1 ? '4d6e8f3c5c197493d6c88cb7d3977c04714c3f3d335c5556e35c6e46a7d39c88' : 'ee41ad17448a9723b1040b41a4d375ab9071f5a9bcdd363bc22dba150faf1bd5', status: 'confirmed', proposer: '', next_proposer: '', validation_data: {}, attrs: {}, content: { previousHash: n === 1 ? prev : '4d6e8f3c5c197493d6c88cb7d3977c04714c3f3d335c5556e35c6e46a7d39c88', timestamp: 1792496197, ordered_transactions: [], encrypted_transactions_hashes: {}, per_address_transactions: {}, web2data: {}, peerlist: [], l2ps_partecipating_nodes: {}, l2ps_banned_nodes: {}, native_tables_hashes: {} } } };
let nodeReqs = 0, prevHash = chainIdentity;
const fetchImpl = async (url, init) => {
  nodeReqs++;
  const { message, data } = JSON.parse(init.body).params[0];
  if (message === 'getBlockByNumber') return Object.defineProperty(Response.json(blockReply(data.blockNumber, prevHash)), 'url', { value: String(url) });
  throw Error('unexpected ' + message);
};
const open = async (e, pc) => {
  const s = await createBuyerServerFromEnv(e, { clock: () => 1700000000000, runtimeDeps: { fetchImpl, now: () => 1700000000000, purchaseConfig: { trustedNode, approvalOrigin, ...pc } } });
  const [a, b] = InMemoryTransport.createLinkedPair(), c = new Client({ name: 't', version: '1' });
  await s.connect(a); await c.connect(b);
  return { call: (n, args) => c.callTool({ name: n, arguments: args }), close: async () => { await c.close(); await s.close(); } };
};
const out = {};
// 1. Plain HTTP -> purchase_https_required on both forms, zero node requests.
const sHttp = await open(env, { chainRpcUrl: 'http://127.0.0.1:53550/' });
out.httpListing = (await sHttp.call('dacs_buy', coords)).structuredContent.code;
out.httpId = (await sHttp.call('dacs_buy', { purchaseId: validId })).structuredContent.code;
out.httpReqs = nodeReqs;
await sHttp.close();

// 2. HTTPS with path -> rpc_endpoint_mismatch on both forms, zero node requests.
const sPath = await open(env, { chainRpcUrl: 'https://rpc.invalid/v1' });
out.pathListing = (await sPath.call('dacs_buy', coords)).structuredContent.code;
out.pathId = (await sPath.call('dacs_buy', { purchaseId: validId })).structuredContent.code;
out.pathReqs = nodeReqs;
await sPath.close();

// 3. Missing DEMOS_DAILY_CAP_DEM -> purchase_limit_invalid on both forms, zero node requests.
const sCap = await open({ ...env, DEMOS_DAILY_CAP_DEM: '' }, {});
out.capListing = (await sCap.call('dacs_buy', coords)).structuredContent.code;
out.capId = (await sCap.call('dacs_buy', { purchaseId: validId })).structuredContent.code;
out.capReqs = nodeReqs;
await sCap.close();

// 4. Malformed recipientAllowlist -> purchase_allowlist_invalid on both forms, zero node requests.
const sAllow = await open(env, { recipientAllowlist: ['not-an-address'] });
out.allowListing = (await sAllow.call('dacs_buy', coords)).structuredContent.code;
out.allowId = (await sAllow.call('dacs_buy', { purchaseId: validId })).structuredContent.code;
out.allowReqs = nodeReqs;
await sAllow.close();

// 5. STOP file -> writes_stopped on both forms, zero node requests.
writeFileSync(join(dir, 'STOP'), '');
const sStop = await open(env, {});
out.stopListing = (await sStop.call('dacs_buy', coords)).structuredContent.code;
out.stopId = (await sStop.call('dacs_buy', { purchaseId: validId })).structuredContent.code;
out.stopReqs = nodeReqs;
await sStop.close();

// With several faults the earlier gate answers: the stop file, then HTTPS, then the limit, then the allowlist. The stop file is there first in
// every case, and then it is gone.
const codesOf = async (e, pc) => {
  const s = await open(e, pc);
  const codes = [(await s.call('dacs_buy', coords)).structuredContent.code, (await s.call('dacs_buy', { purchaseId: validId })).structuredContent.code];
  await s.close();
  return codes;
};
const allFaults = { chainRpcUrl: 'http://127.0.0.1:53550/', recipientAllowlist: ['not-an-address'] };
const faulty = [['', allFaults], ['', { recipientAllowlist: ['not-an-address'] }], [env.DEMOS_DAILY_CAP_DEM, { recipientAllowlist: ['not-an-address'] }]];
const orderNow = async () => { const codes = []; for (const [cap, pc] of faulty) codes.push(await codesOf({ ...env, DEMOS_DAILY_CAP_DEM: cap }, pc)); return codes; };
out.stoppedOrder = await orderNow();
// Without its keystore the wallet counts as stopped, and the wrong setting is still what the answer names.
out.noKeystore = await codesOf({ ...env, DEMOS_DAILY_CAP_DEM: '', DEMOS_KEYSTORE: join(dir, 'missing.keystore') }, {});
rmSync(join(dir, 'STOP'));
out.order = await orderNow();
out.orderReqs = nodeReqs;

// 6. Wrong chain identity at node -> testnet_admission_refused in both MCP representations, zero journal/store files.
prevHash = foreign;
const sNode = await open(env, {});
const nodeRes = await sNode.call('dacs_buy', coords);
out.nodeRes = { isError: nodeRes.isError, structured: nodeRes.structuredContent, text: JSON.parse(nodeRes.content[0].text) };
out.filesAfterNode = readdirSync(dir);
await sNode.close();
process.stdout.write(JSON.stringify(out));
