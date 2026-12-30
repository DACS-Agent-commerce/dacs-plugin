// Where a relay would send: a relay without a signed admission binds, signs and sends nothing. The Listing is good by the server's
// own check, so only the relay's refusals stop the purchase.
import test from 'node:test';
import assert from 'node:assert/strict';
import { RELAY_ACCESS_HEADER, RELAY_PHASES } from '../src/wallet/relay-access.mjs';
import { startHarness } from './helpers/harness.mjs';
import { linkedUser } from './helpers/flows.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { accountOf } from './helpers/switch-on-world.mjs';
import { BINDING_PATH, RPC_PATH, TX_HASH, bridgeReads, openHeldTransport, startRelay, testClock } from './helpers/relay-world.mjs';
import { assertListingPayable, verifiedListingWorld } from './helpers/purchase-hold-world.mjs';

const JOB = '1'.repeat(26);

test('relay: a correct, verified testnet DEM Listing is still refused, and nothing is signed, sent or reserved', async (t) => {
  const world = await verifiedListingWorld(t), { h } = world, accountId = accountOf(h, await linkedUser(h)), wallet = `0x${'b1'.repeat(32)}`;
  const { id } = world.savePurchase({ accountId, wallet, jobId: JOB, status: 'payment_handoff' });
  const execute = (extra) => ({ method: 'execute', params: [{ extra, data: { content: { from: wallet } } }] });
  const calls = [[BINDING_PATH, { phase: 'bind', address: wallet }], [BINDING_PATH, { phase: 'signature', address: wallet, binding: {} }],
    [BINDING_PATH, { phase: 'broadcast', address: wallet, leaseId: 'a'.repeat(32), hash: TX_HASH }], [RPC_PATH, execute('confirmTx')], [RPC_PATH, execute('broadcastTx')]];
  await t.test("the server's own check calls the Listing payable", () => assertListingPayable(world));
  await t.test('the server mounts no native relay with the switch off and refuses every signed action on the passive relay with it on', async t => {
    const off = await startHarness();
    t.after(() => off.close());
    assert.equal(off.app.services.switchOn, null);
    const before = databaseRows(off.app.db);
    const { relayAccess } = h.app.services.switchOn;
    const { capability } = relayAccess.mint({ operationId: id, phases: RELAY_PHASES });
    assert.equal(relayAccess.admit({ presented: capability, wallet, phase: 'broadcast' }).live, true);
    const check = world.observe();
    for (const [path, body] of calls) {
      const post = (origin, headers = {}) => fetch(origin + path, { method: 'POST',
        headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) });
      assert.equal((await post(off.origin)).status, 404, path);
      assert.equal(databaseRows(off.app.db), before);
      for (const headers of [{}, { [RELAY_ACCESS_HEADER]: capability }]) {
        const response = await post(h.origin, headers);
        assert.deepEqual([response.status, (await response.json()).error], [403, 'relay_access_denied'], JSON.stringify(body));
        check(0);
      }
    }
  });
  await t.test('the relay itself refuses to bind, sign or send for the purchase, even with its live capability', async (t) => {
    const saved = [], held = await openHeldTransport({ readNode: bridgeReads, onPut: (key) => saved.push(key) });
    t.after(() => held.close());
    const relay = await startRelay({ db: h.app.db, transport: held.transport, clock: testClock(Date.now()) });
    t.after(() => relay.close());
    const { capability } = relay.relayAccess.mint({ operationId: id, phases: RELAY_PHASES });
    assert.equal(relay.relayAccess.admit({ presented: capability, wallet, phase: 'broadcast' }).live, true);
    const rows = databaseRows(h.app.db), sent = held.nodeRequests.length, puts = saved.length;
    for (const [path, body] of calls) {
      const answer = await relay.post(path, body, capability);
      assert.deepEqual([answer.status, answer.body.error], [403, 'relay_access_denied'], JSON.stringify(body));
      assert.deepEqual([databaseRows(h.app.db), held.nodeRequests.length, saved.length], [rows, sent, puts]);
    }
  });
});
