import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/store/database.mjs';
import { RELAY_PHASES } from '../src/wallet/relay-access.mjs';
import { createSdkWalletSession } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { BINDING_PATH, HOUR, RPC_PATH, TX_HASH, openHeldTransport, seedPurchase, startRelay, testClock } from './helpers/relay-world.mjs';
import { authority, payment, transport } from './helpers/portal-tp1.mjs';

test('the native relay refuses signed phases once and admits passive readback with a capability', async (t) => {
  const db = openDatabase(':memory:');
  const held = await openHeldTransport();
  const clock = testClock();
  const relay = await startRelay({ db, clock, transport: held.transport });
  t.after(async () => { await relay.close(); await held.close(); db.close(); });

  globalThis.window = globalThis;
  globalThis.location = new URL(relay.origin);
  globalThis.document = { baseURI: relay.origin + '/', currentScript: null };
  const { Demos } = await import('../public/portal/embedded-wallet/demos-runtime.mjs');
  const calls = [];
  const send = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === transport(relay.origin).authorityUrl) return Response.json(authority());
    const response = await send(url, init);
    const body = JSON.parse(init.body);
    calls.push([body.phase ?? body.method, response.status, init.headers['x-dacs-relay-access']]);
    return response;
  });
  const session = createSdkWalletSession({ DemosCtor: Demos, transactionTransport: transport(relay.origin), approve: () => true });
  t.after(() => session.lock());
  const { address } = await session.create();
  const operationId = 'purchase';
  seedPurchase(db, { operationId, wallet: address });
  const { capability } = relay.relayAccess.mint({ operationId, phases: RELAY_PHASES });
  const read = () => session.request({ method: 'readNativeTransfer', params: [{ hash: TX_HASH }] });
  const denied = 'relay_access_denied';
  assert.equal((await read()).error.code, denied);
  session.setRelayAccess(capability);
  const sign = t.mock.method(Demos.prototype, 'sign');
  // Without an approved operation the wallet neither signs nor calls the relay.
  const result = await session.request({ method: 'sendTransaction', params: [payment(address)] });
  assert.equal(result.error.code, 'tp1_effect_context_required');
  assert.equal(sign.mock.callCount(), 0);
  for (const [path, body] of [[BINDING_PATH, { phase: 'signature', address }], [RPC_PATH, { method: 'execute' }]]) {
    const response = await relay.post(path, body, capability);
    assert.equal(response.status, 403);
    assert.equal(response.body.error, denied);
  }
  clock.at += HOUR + 1;
  // The retained record has no such hash. Only an admitted passive read reaches this answer.
  assert.equal((await read()).error.code, 'not_issued');
  assert.deepEqual(calls, [['readback', 403, undefined], ['signature', 403, capability],
    ['execute', 403, capability], ['readback', 500, capability]]);
  assert.deepEqual(held.nodeRequests, []);
});
