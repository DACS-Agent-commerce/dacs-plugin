// While the purchase path is held, no signed relay phase or payment grant gets past the hold. This file must not lift it.
import { transport } from './helpers/signed-transport-calls.mjs';
import test from 'node:test';
import { databaseRows } from './helpers/database-rows.mjs';
import assert from 'node:assert/strict';

const { RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { signedWorld, approvePayment, lane, routes } = await import('./helpers/signed-relay-world.mjs');

test('while the purchase path is held the signed relay admits, signs, sends and mints nothing', async t => {
  const s = await signedWorld(t), admitted = [];
  for (const name of ['admitBinding', 'admitExecute', 'recordLease', 'currentAuthorization', 'preparePaymentGrant', 'grantPayment']) {
    const real = s.w.admission[name];
    s.w.admission[name] = input => { admitted.push(name); return real(input); };
  }
  const steps = lane(s, s.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES })), tx = s.signTx({ type: 'native', from: s.wallet.address });
  const before = databaseRows(s.w.db);
  for (const answer of [await steps.bind(), await steps.signature('binding'), await steps.claim('a'.repeat(32), 'a'.repeat(64)), await steps.confirm(tx),
    await steps.broadcast({ result: 200 })]) assert.deepEqual(answer, { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } });
  assert.equal(databaseRows(s.w.db), before, 'no signed phase reserved or changed a row');
  approvePayment(s.w);
  const handoff = await (await routes(t, s))('handoff', { token: 'purchase' });
  assert.deepEqual([handoff.status, handoff.body.error, handoff.body.payload], [409, 'purchase_path_held', undefined]);
  assert.deepEqual([admitted, transport.calls, s.node.calls, s.w.db.prepare('SELECT count(*) AS n FROM relay_capabilities').get().n], [[], [], [], 1]);
  assert.deepEqual(s.logger.lines.map(line => JSON.parse(line).fields.cause), Array(5).fill('purchase_path_held'));
});
