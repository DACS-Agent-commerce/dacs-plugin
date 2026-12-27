import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createBuyerServerFromEnv } from '../../../src/server.mjs';
const { env, forms, versions, blocks, trustedNode, approvalOrigin } = JSON.parse(process.argv[2]), rows = [];
let asked = 0;
const fetchImpl = async (url, init) => { asked++; return Object.defineProperty(Response.json(blocks[JSON.parse(init.body).params[0].data?.blockNumber] ?? {}), 'url', { value: String(url) }); };
for (const [version, isStopped] of versions) {
  if (isStopped) writeFileSync(env.DEMOS_STATE_DIR + '/STOP', '');
  Object.defineProperty(process, 'version', { value: 'v' + version, configurable: true });
  Object.defineProperty(process.versions, 'node', { value: version, configurable: true });
  const server = await createBuyerServerFromEnv(env, { clock: () => 1700000000000, runtimeDeps: { fetchImpl, now: () => 1700000000000, purchaseConfig: { trustedNode, approvalOrigin } } });
  const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 't', version: '1' });
  await server.connect(a); await client.connect(b);
  const answers = [];
  for (const form of forms) answers.push((await client.callTool({ name: 'dacs_buy', arguments: form })).structuredContent);
  await client.close(); await server.close();
  if (isStopped) rmSync(env.DEMOS_STATE_DIR + '/STOP');
  rows.push({ version, answers, asked, files: readdirSync(env.DEMOS_STATE_DIR).sort() });
}
process.stdout.write(JSON.stringify(rows));
