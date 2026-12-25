// What the oldest Node of the read-only tools shows of a Listing. The server runs here as it ships, and three of its imports are noted.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MessageChannel, receiveMessageOnPort } from 'node:worker_threads';

// On any other version the whole file fails.
assert.match(process.version, /^v20\.19\.\d+$/, 'listing-reader-floor.test.mjs needs Node 20.19');
// Nothing here stands in for what this Node does not have.
assert.deepEqual([typeof Promise.withResolvers, typeof module.registerHooks], ['undefined', 'undefined']);

const PURCHASE_PARTS = /^node:sqlite$|\/buyer\/src\/(?:keystore-address|purchase-store|step-wallet|wallet|wallet-for|wallet-journal|wallet-seam)\.mjs$|\/dist\/keystore\.js$|\/dacs-client\/src\/node-wallet/;

test('on Node 20.19 the server starts and a Listing request gets a closed refusal, never the raw Listing', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'listing-floor-'))), { port1: seen, port2: port } = new MessageChannel();
  t.after(() => { seen.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'buyer.keystore'), JSON.stringify({ version: 1, address: '0x' + 'b'.repeat(64) }));
  module.register('../helpers/listing-floor-loader.mjs', import.meta.url, { data: { port }, transferList: [port] });
  const resolved = () => { const urls = []; for (let next = receiveMessageOnPort(seen); next; next = receiveMessageOnPort(seen)) urls.push(next.message); return urls; };

  const { createListingMarket } = await import('../helpers/listing-market.mjs'), { connectTools, expectResult } = await import('../helpers/tool-client.mjs');
  const { createBuyerServerFromEnv } = await import('../../src/server.mjs'), market = createListingMarket();
  const call = await connectTools(t, await createBuyerServerFromEnv(market.env(dir), market.options));
  const started = resolved();
  assert.ok(started.some(url => url.endsWith('/buyer/src/runtime.mjs')), 'the addresses of the start were noted');
  assert.deepEqual([started.filter(url => PURCHASE_PARTS.test(url)), market.requests], [[], []], 'the start loads no part of a purchase and asks nobody');

  const answer = await call('dacs_get_listing', market.coordinates);
  const { projections } = await import('../fixtures/noted-discovery.mjs'), { verifiers } = await import('../fixtures/noted-client.mjs'), { factories } = await import('../fixtures/noted-runtime.mjs');
  // The reader did its work, and only the check for a purchase could not be made.
  assert.deepEqual([projections.length, projections[0].row.verified, market.requests.filter(({ what }) => what === 'getStorageProgram').length], [1, true, 1]);
  assert.deepEqual(verifiers.map(({ error }) => error?.code), ['runtime_unsupported']);
  assert.ok(projections[0].error instanceof Error);
  assert.equal(projections[0].error.code, undefined);
  expectResult(answer, { code: 'buyer_operation_refused' }, true);
  for (const name of [...Object.keys(projections[0].row), 'reason', 'purchasable']) assert.ok(!JSON.stringify(answer).includes(`"${name}"`), name);
  assert.deepEqual([factories.length, readdirSync(dir)], [0, ['buyer.keystore']], 'no purchase factory was made, and nothing was written');
});
