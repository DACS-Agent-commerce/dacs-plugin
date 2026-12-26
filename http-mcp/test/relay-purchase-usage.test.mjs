import test from 'node:test';
import assert from 'node:assert/strict';
await import('./helpers/lift-purchase-hold.mjs');
const { signedWorld, sendCreate, payable, sendPayment } = await import('./helpers/signed-relay-world.mjs');
const { JOURNAL_LIMITS, checkJournalRoom, readJournalUsage } = await import('../src/wallet/relay-journal-room.mjs');

test('the reservation for a first purchase covers the complete client journal including the wallet row', async t => {
  const s = await signedWorld(t, { journalLimits: JOURNAL_LIMITS });
  const { journal, db } = s.w;
  const { needed, usage } = checkJournalRoom({ journal, db });
  assert.deepEqual([usage.history.rows, usage.native.rows], [0, 0]);
  const create = await sendCreate(s);
  const pay = await payable(s, create);
  const afterCreate = readJournalUsage(journal);
  const payment = await sendPayment(s, pay);
  const read = await s.w.nativeTransport.binding({ phase: 'readback', address: s.wallet.address, hash: payment.tx.hash });
  assert.equal(read.disposition, 'included');
  assert.deepEqual(s.node.broadcasts, [create.tx, payment.tx]);
  const { history, native } = readJournalUsage(journal);
  const actual = { historyRows: history.rows, historyBytes: history.bytes, nativeRows: native.rows, nativeBytes: native.bytes };
  t.diagnostic(JSON.stringify({ actual, needed, create: [afterCreate.native.rows, afterCreate.native.bytes] }));
  assert.deepEqual([history.rows, native.rows], [12, 4]);
  assert.ok(history.rows > 0 && native.rows > 0 && history.bytes > 0 && native.bytes > 0);
  for (const [field, count] of Object.entries(actual)) assert.ok(count <= needed[field], `${field} requires ${count}, reserved ${needed[field]}`);
});
