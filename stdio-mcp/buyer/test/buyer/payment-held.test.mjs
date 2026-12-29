// What stays held after a sent payment was read without an answer, over the real factory, journal, ledger and wallet records.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createFactoryWorld, forget, settle } from '../helpers/factory-world.mjs';

const { readApprovalArchive } = await import('../../src/approval-records.mjs');
const PAYMENT_READS = ['getTransactionStatus', 'getTxByHash'], OUT = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'];
test.beforeEach(forget);

const journalOf = w => JSON.parse(readFileSync(`${w.keystorePath}.purchases.json`, 'utf8'));
const isLocked = w => existsSync(`${w.keystorePath}.purchase-lock`);
/** What the journal, the approval record and the ledger hold for a purchase. */
function heldFor(w, id) {
  const journal = journalOf(w), { entries, reservations, active, approvals, useIntents } = journal, rows = w.reserved().filter(row => row.purchaseId === id);
  const linked = reservations.find(row => row.purchaseId === id && row.stage === 'payment');
  // Only after settlement does the closed approval move out of the live journal.
  const record = entries[id].payment === 'done'
    ? readApprovalArchive(readFileSync(`${w.keystorePath}.purchase-approvals.json`, 'utf8'), journal).sealed[id]
    : { useIntents: useIntents[id], approvals: approvals[id] };
  return { payment: entries[id].payment, order: entries[id].agreementAnchor, active, claim: record.useIntents['2:payment'], approval: record.approvals[2], binding: linked.binding, reservation: linked.state,
    amounts: rows.map(({ stage, day, parts, remaining, released, settlements }) => ({ stage, day, parts, remaining, released, settlements })) };
}

/**
 * Buys while `isUnread(status)` says which reads of the payment have no answer. `status` is what the client has saved when the node is asked.
 */
async function buyUnread(t, isUnread) {
  const seen = { isOver: false, unread: 0 };
  let readers = null, id = null;
  const w = await createFactoryWorld(t, { onRead(name, world) {
    if (seen.isOver || world?.node.broadcasts !== 2 || !PAYMENT_READS.includes(name)) return;
    id ??= journalOf(world).active;
    if (isUnread(readers.operation(id)?.status)) { seen.unread++; throw new TypeError('fetch failed'); }
  } });
  const published = await w.factory.get();
  ({ readers } = published);
  const { code, value } = await settle(published.adapter.buy(w.request));
  await Promise.allSettled(w.visits);
  assert.equal(code, null);
  assert.ok(seen.unread > 0, 'a read of the payment had no answer');
  return { w, seen, id: value.purchaseId, view: value, ...published };
}

for (const [name, { isUnread, statuses }] of Object.entries({
  'the client\'s own read': { isUnread: () => true, statuses: OUT },
  'the second, passive read': { isUnread: status => status === 'settled_verified', statuses: ['settled_verified'] },
})) test(`after ${name} of a payment failed, everything stays held but the lock of the process, and a later opening settles it once`, async t => {
  const { w, seen, id, view, adapter, readers } = await buyUnread(t, isUnread), sent = w.effects();
  assert.ok(statuses.includes(view.status), view.status);
  assert.equal(isLocked(w), false, 'the lock of the running process is given back');

  const held = heldFor(w, id), { terms, state: { protocol } } = readers.operation(id), row = held.amounts.find(({ stage }) => stage === 'payment');
  assert.deepEqual([held.payment, held.claim.writeState, held.approval.closed, held.reservation], ['issued', 'issued', false, 'linked']);
  assert.deepEqual([row.released, row.settlements, row.remaining], [false, [], row.parts], 'the whole amount is held');
  assert.match(held.binding.reservedWriteId, new RegExp(`^dem-transfer:${terms.buyer.wallet}:[1-9][0-9]*$`), 'the account number stays bound to this payment');
  assert.ok(protocol.agreement.anchorReceipt, 'the recorded order is still there');
  assert.equal(held.active, id, 'the purchase still holds the wallet');

  // The wallet starts no other purchase, and neither that refusal nor a repeat changes what is held.
  const other = await settle(adapter.buy({ ...w.request, newPurchase: true }));
  assert.deepEqual([other.code, other.error?.details?.blockingPurchaseId], ['purchase_wallet_blocked', id]);
  assert.equal((await adapter.buy(w.request)).purchaseId, id);
  assert.deepEqual([heldFor(w, id), isLocked(w)], [held, false]);
  assert.deepEqual(w.effects(), sent, 'nothing was signed, sent or asked');

  await w.factory.close();
  seen.isOver = true;
  const { adapter: later } = await w.openFactory().factory.get(), done = heldFor(w, id), settled = done.amounts.find(({ stage }) => stage === 'payment');
  assert.equal((await later.status(id)).status, 'settled_verified');
  assert.deepEqual([done.claim.writeState, done.claim.closed], ['issued', true]);
  assert.deepEqual([done.payment, done.approval.closed, settled.settlements.length, settled.settlements[0].retained], ['done', true, 1, row.parts]);
  assert.deepEqual(w.effects(), sent);
});
