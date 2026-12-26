// The page's automatic check of an open payment where the buyer session has no seller transport. The recovery row is checked before
// anything is read back, both with a session that is already open and with one that this check opens.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const { databaseRows } = await import('./helpers/database-rows.mjs');
const { endSession, linkAgain, openForReading, transportHeld } = await import('./helpers/no-transport-world.mjs');
const { paidPurchase } = await import('./helpers/paid-readback-world.mjs');

/** A paid purchase whose next buyer session gets no seller transport, and `attach`, the page's automatic check with the payment's hash. */
async function heldTransport(t) {
  const client = {}, p = await paidPurchase(t, { client });
  await endSession(p);
  client.transportRefusal = transportHeld();
  p.client = client;
  return { p, attach: () => p.services().purchases.verifyDeal({ accountId: p.accountId, operationId: p.operationId, txHash: p.signed.hash, attachOnly: true }) };
}

for (const open of [true, false]) test(`with ${open ? 'a session that is already open' : 'no session yet'} a purchase whose recovery row does not fit is not read back`, async (t) => {
  const { p, attach } = await heldTransport(t), { db } = p.w.h.app;
  const refused = async (expected, name) => {
    if (open) await openForReading(p);
    const rows = databaseRows(db), asked = p.node.asked.length;
    await assert.rejects(attach(), expected, name);
    assert.deepEqual([databaseRows(db) === rows, p.node.asked.length], [true, asked], `${name}: nothing is read or saved`);
  };
  const restore = linkAgain(p, 'TEST-linked-again');
  await refused({ code: 'recovery_generation_changed' }, 'the wallet was linked again');
  restore();
  const row = { ...db.prepare('SELECT * FROM purchase_session_recovery WHERE operation_id = ?').get(p.operationId) }, names = Object.keys(row);
  db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(p.operationId);
  await refused({ code: 'recovery_held', details: { cause: 'recovery_row_missing' } }, 'the row is missing');

  db.prepare(`INSERT INTO purchase_session_recovery (${names}) VALUES (${names.map(() => '?')})`).run(...Object.values(row));
  assert.equal((await attach()).verification.outcome, 'verified');
  assert.equal((await p.state()).status, 'settled_verified');
  // Once the payment is settled only the seller is left to ask, so the check gets the refusal of the transport.
  if (!open) await endSession(p);
  await refused((error) => error === p.client.transportRefusal, 'the payment is settled');
  assert.deepEqual(p.node.sent, []);
});
