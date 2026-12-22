import assert from 'node:assert/strict';
import { once } from 'node:events';
import { ReadStream } from 'node:tty';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createLoopbackSeller, fixtureOffer } from './adapters.mjs';
import { EXPIRED } from './page.mjs';
import { createBuyerServerFromEnv } from './server.mjs';

const self = fileURLToPath(import.meta.url);
const delivery = 'Synthetic report from the offline fixture seller.';

// The controller can inspect a simulated receipt without adding it to a tool response.
async function fixtureBuyer(origin, dir) {
  const save = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value), { flag: 'wx' });
  const env = { DACS_BUYER_WALLET_MODE: 'offline', DACS_BUYER_FIXTURE_ORIGIN: origin, DEMOS_STATE_DIR: dir };
  const host = await createBuyerServerFromEnv(env, {
    clock: () => Date.now() + (existsSync(join(dir, 'expire')) ? 300_001 : 0),
    observe({ step, purchase, error, walletCalls }) {
      if (step) return save(String(step), walletCalls);
      const failure = [EXPIRED, 'quote_changed'].find(reason => reason === error?.message);
      save('result', { receipt: purchase?.receipt, failure, calls: walletCalls });
    },
  });
  const transport = new StdioServerTransport();
  process.stdin.once('end', () => void transport.close());
  await host.connect(transport);
}

async function scenario(kind, links, write) {
  const dir = mkdtempSync(join(tmpdir(), 'offline-')), offer = fixtureOffer();
  const seller = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.setHeader('x-dacs-simulation', 'simulated-fixture');
    if (req.url === '/listings') res.end(JSON.stringify([offer]));
    else if (req.url === '/quote/fixture-report') res.end(JSON.stringify(offer));
    else res.writeHead(404).end();
  });
  const client = new Client({ name: 'offline-demo', version: '1' });
  try {
    seller.listen(0, '127.0.0.1');
    await once(seller, 'listening');
    const origin = 'http://127.0.0.1:' + seller.address().port;
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: [self, '--fixture-buyer', origin, dir], stderr: 'ignore', env: { PATH: process.env.PATH } }));
    const call = (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 8000 });
    const [coords] = (await call('dacs_search', {})).structuredContent.listings;
    assert.equal((await call('dacs_get_listing', coords)).structuredContent.verified, false);
    write('Search: fixture-report from fixture-seller on testnet.');
    const buying = call('dacs_buy', coords);
    for (const step of ['Start', 'Pay']) {
      const url = await Promise.race([links.next().then(item => item.value), buying.then(() => { throw Error('missing page'); })]);
      const request = async action => {
        const response = await fetch(url + action, { method: action ? 'POST' : 'GET',
          redirect: 'error', signal: AbortSignal.timeout(3000) });
        await response.body?.cancel();
        return response.status;
      };
      assert.equal(await request(''), 200);
      const before = step === 'Start' ? 0 : 1;
      assert.equal(readFileSync(join(dir, String(before + 1)), 'utf8'), String(before));
      write(`${step} card: wallet calls before approval ${before}.`);
      if (kind === 'expired') {
        writeFileSync(join(dir, 'expire'), '');
        break;
      }
      if (kind === 'drift' && step === 'Pay') offer.price.amount = '2';
      assert.equal(await request('/approve'), 200);
      write(`${step} approved through local page (synthetic human).`);
    }
    const result = await buying;
    const { receipt, failure, calls } = JSON.parse(readFileSync(join(dir, 'result')));
    if (kind !== 'success') {
      assert.equal(result.isError, true);
      assert.equal(calls, kind === 'expired' ? 0 : 1);
      assert.equal(failure, kind === 'expired' ? EXPIRED : 'quote_changed');
      write((kind === 'expired' ? 'Expired approval refused: ' : 'Price drift refused: ') + failure);
      return;
    }
    const { purchaseId } = result.structuredContent;
    const status = await call('dacs_purchase_status', { purchaseId });
    assert.equal(status.structuredContent.status, 'simulated_complete');
    assert.equal(calls, 2);
    assert.equal(receipt.actualSpendOs, '0');
    assert.equal(receipt.transactionHash, null);
    write('Status: simulated_complete; wallet calls 2 (Start, Pay); actual spend 0.');
    assert.equal(receipt.purchaseId, purchaseId);
    offer.result = delivery;
    const delivered = await createLoopbackSeller(origin).quote(coords.listingId);
    assert.equal(delivered.result, delivery);
    write('Delivered result (fixture; not DACS-verified): ' + delivered.result);
    write('Receipt (simulated): ' + JSON.stringify(receipt));
  } finally {
    await client.close();
    seller.closeAllConnections();
    seller.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function* terminalLinks(stream) {
  let link = '';
  for await (const bytes of stream) {
    link += bytes;
    if (link.length > 100) throw Error('invalid terminal output');
    if (/^http:\/\/127\.0\.0\.1:\d+\/a\/[\w-]{43}$/.test(link)) {
      yield link;
      link = '';
    }
  }
}

/** Run the zero-spend fixture or its refusal cases. Reject any unexpected result. */
export async function runDemo({ fail = false, write = console.log } = {}) {
  const stream = new ReadStream(Number(process.env.DEMO_MASTER));
  const links = terminalLinks(stream);
  try {
    for (const kind of fail ? ['expired', 'drift'] : ['success']) await scenario(kind, links, write);
  } finally {
    // Closing the controlling terminal signals its own foreground process group.
    process.once('SIGHUP', () => {});
    stream.destroy();
  }
}

if (process.argv[1] === self) {
  const [mode, origin, dir] = process.argv.slice(2);
  const task = mode === '--fixture-buyer' ? fixtureBuyer(origin, dir) : runDemo({ fail: mode === '--fail' });
  task.catch(() => { console.error('Offline demo failed'); process.exitCode = 1; });
}
