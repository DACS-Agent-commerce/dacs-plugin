import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as client from '@kynesyslabs/dacs-client';

const { toolRaw } = await import('./helpers/flows.mjs');
const { AUTH_RETENTION_MS } = await import('../src/wallet/relay-record.mjs');
const { declinedPaymentWorld } = await import('./helpers/declined-payment-world.mjs');

// Age the saved payment against both the server and SQLite clocks. Restore the trigger before any cancel.
function swept(db, id) {
  const old = Date.now() - AUTH_RETENTION_MS - 1000;
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE name='signed_payment_fixed'").get();
  db.exec('DROP TRIGGER signed_payment_fixed');
  const { capability_hash: key } = db.prepare("UPDATE signed_relay_grants SET signed_at=?, expires_at=? WHERE operation_id=? AND kind='pay' RETURNING capability_hash").get(old, old, id);
  db.exec(sql);
  db.prepare("DELETE FROM signed_relay_auth WHERE capability_hash=? AND phase<>'broadcastTx'").run(key);
  assert.equal(db.prepare("UPDATE signed_relay_auth SET admitted_at=? WHERE capability_hash=? AND phase='broadcastTx'").run(old, key).changes, 1);
}

test('live cancel asks the client for fresh failure proof after the relay sweep', async t => {
  const calls = [];
  const purchaseClientNamespace = { ...client, createPurchaseService(options) {
    const service = client.createPurchaseService(options);
    return { ...service, cancel(args) { calls.push(args.operationId); return service.cancel(args); } };
  } };
  const w = await declinedPaymentWorld(t, { appOptions: { purchaseClientNamespace } }), order = await w.handedOut('first');
  const { hash, refused } = await w.pay(order);
  assert.equal(refused, null);
  w.node.failed.add(hash);
  // This node never applies a listed hash again. A failure at block 1 uses no nonce.
  const read = w.node.fetch, active = { activated: true, activationHeight: 0 };
  w.node.fetch = async (input, init) => {
    const call = JSON.parse(init.body).params[0];
    const reply = await read(input, init);
    if (call.message === 'getTransactionStatus' && call.data.hash === hash) {
      const result = await reply.json();
      result.response.state = 'failed';
      return Response.json(result);
    }
    if (call.message !== 'getNetworkInfo') return reply;
    const result = await reply.json();
    result.response.nodeVersion = { version: '1.0.0-rc.33' };
    Object.assign(result.response.forks, { referenceBlockRoom10: active, nonceEnforcement: active, nonceIntegrity: { activated: false, activationHeight: 100 } });
    return Response.json(result);
  };
  await w.reportHash(order, hash);
  assert.equal((await w.recheck(order)).status, 'payment_uncertain');
  assert.equal(w.coordinates(order).observation.txStatus, 'failed');
  const seen = w.seen(), { fetch } = w.node;
  swept(w.h.app.db, order.id);
  w.node.fetch = (input, init) => {
    const call = JSON.parse(init.body).params[0];
    if (call.message === 'getTransactionStatus') throw new Error('test read unavailable');
    return fetch(input, init);
  };
  const refusedCancel = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: order.id });
  assert.equal(refusedCancel.isError, true);
  assert.equal(JSON.parse(refusedCancel.content[0].text).error, 'upstream_unavailable');
  assert.equal(w.status(order), 'payment_uncertain');
  assert.deepEqual(calls, [order.id]);
  assert.equal(w.events(order, 'cancelled').length, 0);
  await assert.rejects(w.prepare('next'), { code: 'unresolved_payment' });
  w.node.fetch = fetch;
  assert.deepEqual(await w.cancel(order), { cancelled: true, status: 'cancelled' });
  assert.deepEqual(calls, [order.id, order.id]);
  assert.equal(w.events(order, 'cancelled').length, 1);
  assert.deepEqual(w.seen(), seen);
  assert.equal((await w.prepare('next')).created, true);
});
