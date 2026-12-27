// The chat's answer after a restart for a recorded order whose time to approve is over: it follows the saved records and the wallet
// journal, as the purchase page does.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';

const { committedOrder } = await import('./helpers/relinked-purchase-world.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');

const RECORDED = 'This purchase is on hold after a restart. The order was recorded, and the price was not paid. You can end this purchase on its page or in ChatGPT.';
const UNKNOWN = /It is not known whether your wallet signed or sent something for it\. Do not start or pay it a second time\./;
const HASH = 'b'.repeat(64);

// An order at `awaiting_approval` with the receipt that the client saves for it, whose time to approve ended a minute ago.
async function endedOrder(t, key) {
  const w = await startToDeliveryWorld(t), order = await committedOrder(w, key, 'awaiting_approval'), { id } = order;
  const { db, services: { ops } } = w.h.app, { state, terms } = ops.get(w.buyer.accountId, id);
  const request = JSON.parse(Buffer.from(db.prepare('SELECT request_bytes FROM agreement_create_deliveries WHERE operation_id = ?').get(id).request_bytes).toString());
  Object.assign(state.protocol.agreement.anchorReceipt, { logicalAddress: request.logicalAddress, contentHash: request.contentHash, nativeAddress: request.transaction.content.to });
  db.prepare('UPDATE operations SET state = ?, expires_at = ? WHERE id = ?').run(JSON.stringify(state), new Date(Date.now() - 60_000).toISOString(), id);
  const lane = nativeWalletLaneKey({ network: terms.network, chainIdentity: terms.domain.chainIdentity }, w.buyer.wallet);
  // A signed payment to the seller at the account number after the order's record.
  const content = { type: 'native', from: w.buyer.wallet, to: terms.seller.payee, amount: terms.price.amountOs, nonce: Number(state.protocol.agreement.anchorReceipt.nonce) + 1 };
  const signed = [`eb/${encodeURIComponent(lane)}/${HASH}/p1/signed`, { lane, artifactHash: HASH, passId: 'p1', state: 'signed', kind: 'native', operationId: 'other-operation',
    bytes: Buffer.from(JSON.stringify({ hash: HASH, content })).toString('base64') }];
  return { w, order, signed, tool: name => w.buyer.user.call(name, { operationId: id }) };
}
const stillUnknown = ({ ok, value, text }) => {
  assert.equal(ok, true, text);
  assert.deepEqual([value.status, value.recoveryHeld], ['awaiting_approval', true]);
  assert.match(value.next, UNKNOWN);
  assert.doesNotMatch(text, /the price was not paid|You can end this purchase/);
};

test('the chat offers the end of a recorded order whose time to approve is over once the records prove it', async t => {
  const { w, order, tool } = await endedOrder(t, 'ended-proven');
  await w.restartApp();
  const before = databaseRows(w.h.app.db), { ok, value, text } = await tool('get_purchase_status');
  assert.equal(ok, true, text);
  assert.deepEqual([value.status, value.next, value.protocol.next, value.recoveryHeld], ['awaiting_approval', RECORDED, RECORDED, true]);
  assert.doesNotMatch(text, UNKNOWN);
  assert.equal(databaseRows(w.h.app.db), before);
  assert.equal((await w.route(order, 'view')).body.canDecline, true);
  const cancelled = await tool('cancel_wallet_handoff');
  assert.deepEqual([cancelled.ok, cancelled.value.status, cancelled.value.cancelled], [true, 'cancelled', true], cancelled.text);
  assert.match(cancelled.text, /The order was recorded, and the price was not paid\./);
});

test('the chat keeps the unknown outcome while the records do not prove it', async t => {
  await t.test('a signed payment in the wallet journal', async t => {
    const { w, signed, tool } = await endedOrder(t, 'ended-signed');
    await w.h.app.services.clientJournal.put(...signed);
    await w.restartApp();
    stillUnknown(await tool('get_purchase_status'));
    assert.equal((await tool('cancel_wallet_handoff')).ok, false);
  });

  await t.test('a stop that comes while the journal is read, and a journal that cannot be read', async t => {
    const { w, tool } = await endedOrder(t, 'ended-stop');
    await w.restartApp();
    const journal = w.h.app.services.clientJournal, entries = journal.entries.bind(journal), stop = join(w.h.config.dataDir, 'KILL');
    let reads = 0;
    journal.entries = async () => { reads += 1; const found = await entries(); writeFileSync(stop, 'stop'); return found; };
    try { stillUnknown(await tool('get_purchase_status')); } finally { unlinkSync(stop); }
    assert.equal(reads, 1);
    journal.entries = async () => { reads += 1; throw new Error('unreadable'); };
    stillUnknown(await tool('get_purchase_status'));
    assert.equal(reads, 2);
  });
});
