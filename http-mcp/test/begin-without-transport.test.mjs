// The two begin steps of a seller session where the buyer session has no seller transport: they get the refusal of the transport before
// the purchase's recovery row is asked, so nothing is reserved or saved.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const installedClient = await import('@kynesyslabs/dacs-client');
const { SESSION_BEGIN_ACTIONS } = await import('../src/sdk/activation-seams.mjs');
const { invokeBuyerBegin } = await import('../src/sdk/switch-on.mjs');
const { admittedSessionWorld, sessionProtocolClient } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { endSession, openForReading, transportHeld } = await import('./helpers/no-transport-world.mjs');

test('a begin step without a seller transport gets the refusal of the transport and saves nothing', async (t) => {
  const refusal = transportHeld();
  let refused = false;
  const purchaseClientNamespace = sessionProtocolClient({ ...installedClient, createSourceDemoSellerTransport(options) {
    if (refused) throw refusal;
    return installedClient.createSourceDemoSellerTransport(options);
  } });
  const w = await admittedSessionWorld(t, { appOptions: { purchaseClientNamespace } }), buyer = await w.linkBuyer(), { prepared: { id: operationId } } = await w.openSession(buyer), { accountId, wallet } = buyer;
  const { db, services: { ops, purchases } } = w.h.app, token = ops.handoffTokenFor(operationId);
  const begin = (action) => invokeBuyerBegin(purchases, { accountId, wallet, action, args: { operationId, token, address: wallet, buyerProofSignature: 'ab'.repeat(64) } });
  await endSession({ w, accountId, wallet, operationId });
  refused = true;
  await openForReading({ w, operationId });
  for (const row of ['as it is', 'missing']) {
    if (row === 'missing') db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(operationId);
    for (const action of SESSION_BEGIN_ACTIONS) {
      const before = databaseRows(db);
      await assert.rejects(begin(action), (error) => error === refusal, `${action}, recovery row ${row}`);
      assert.equal(databaseRows(db), before, `${action}, recovery row ${row}`);
    }
  }
});
