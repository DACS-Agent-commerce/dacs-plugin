// Server close handlers preserve an already set non-zero exit code and set 1 when the exit code is 0.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createFactoryWorld, forget, observed } from '../helpers/factory-world.mjs';
import { createShownListing } from '../helpers/shown-listing.mjs';

const { createBuyerServerFromEnv } = await import('../../src/server.mjs');
const { createApprovalTerminal } = await import('../../src/approval-terminal.mjs');

const makeTerminal = () => createApprovalTerminal({
  openSync: () => 9,
  writeSync(_fd, link) { return Buffer.byteLength(link); },
  closeSync() {},
});

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');

async function callOnce(t, server, name, args) {
  const [host, peer] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'buyer-test', version: '1' });
  t.after(async () => { await client.close().catch(() => {}); });
  await server.connect(host);
  await client.connect(peer);
  return client.callTool({ name, arguments: args });
}

for (const initial of [0, 2]) {
  test(`closing.catch preserves exit code ${initial} when factory close rejects`, async t => {
    t.after(forget);
    const market = createShownListing();
    const world = await createFactoryWorld(t, { openInitial: false, directory: market.directory, chain: market.chain, answer: () => 'deny' });
    market.attach(world);
    observed.change.createApprovalGuard = (real, options) => {
      delete observed.change.createApprovalGuard;
      const made = real(options);
      return { ...made, async close() { await made.close(); throw new Error('factory close failed'); } };
    };

    const previous = process.exitCode;
    const lines = [];
    t.after(() => { process.exitCode = previous; });
    process.exitCode = initial;
    t.mock.method(process.stderr, 'write', line => { lines.push(String(line)); return true; });

    const server = await createBuyerServerFromEnv(world.env, {
      terminal: makeTerminal(),
      clock: world.clock.now,
      runtimeDeps: world.runtimeDeps,
    });
    await callOnce(t, server, 'dacs_buy', world.request);
    const beforeClose = process.exitCode;

    await assert.rejects(server.close(), { code: 'purchase_close_incomplete' });
    await Promise.resolve();
    assert.ok(lines.some(line => line.startsWith('dacs-buyer close:')), `expected close stderr line, got ${JSON.stringify(lines)}`);
    assert.equal(process.exitCode, initial || 1, `beforeClose=${beforeClose} lines=${JSON.stringify(lines)}`);
  });
}
