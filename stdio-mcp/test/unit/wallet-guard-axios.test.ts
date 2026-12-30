/**
 * Opens the stdio-mcp wallet through its shipped opener with the installed packages
 * (including Axios 1.22.0 and @kynesyslabs/dacs/write-attempt-guard), without sending anything.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DemosChain } from '../../src/chain.js';
import { loadConfig } from '../../src/config.js';
import { SecretGuard } from '../../src/secrets.js';
import { createLegacyWalletOpener } from '../../src/wallet-policy.js';
import { MNEMONIC } from '../helpers.js';

test('shipped stdio-mcp wallet opener passes installWriteAttemptGuard with installed packages', async (t) => {
  const requests: Array<{ method: string; name?: string }> = [];
  const node = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.method !== 'POST') {
      requests.push({ method: request.method ?? 'UNKNOWN' });
      response.end('ok');
      return;
    }
    const { method, params: [call] } = JSON.parse(body);
    const name = method === 'nodeCall' ? call?.message : call?.extra;
    requests.push({ method, name });
    const data = name === 'getNetworkInfo' ? { forks: { osDenomination: { activated: true } } } : null;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ result: 200, response: data, require_reply: false, extra: '' }));
  });
  node.listen(0, '127.0.0.1');
  await once(node, 'listening');
  t.after(() => {
    node.closeAllConnections();
    node.close();
  });

  const dir = mkdtempSync(join(tmpdir(), 'wallet-guard-axios-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mnemonicPath = join(dir, 'mnemonic');
  writeFileSync(mnemonicPath, MNEMONIC, { mode: 0o600 });

  const { port } = node.address() as AddressInfo;
  const config = loadConfig({
    DEMOS_MCP_ENABLE_WRITES: '1',
    DEMOS_STATE_DIR: dir,
    DEMOS_MNEMONIC_FILE: mnemonicPath,
  });
  config.rpcIsKnownTestnet = true;

  const guard = new SecretGuard();
  const open = createLegacyWalletOpener(config, guard, new DemosChain(`http://127.0.0.1:${port}`, guard));
  const wallet = await open();

  assert.match(wallet.address, /^0x[0-9a-f]{64}$/);
  assert.ok(requests.every((r) => r.method === 'GET' || r.method === 'nodeCall'), `unexpected non-read requests: ${JSON.stringify(requests)}`);
});
