// The room counted for a transaction beside the rows that its relay calls write into the wallet journal.
import test from 'node:test';
import assert from 'node:assert/strict';
await import('./helpers/lift-purchase-hold.mjs');
const { createRequest, finish, issue, lane, payable, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { CREATE_NATIVE_TX_BYTES, CREATE_TX_EB_BYTES, JOURNAL_LIMITS, NATIVE_ROWS_PER_TX, ROWS_PER_TX, checkJournalRoom } = await import('../src/wallet/relay-journal-room.mjs');

const sum = rows => rows.reduce((total, row) => total + row.bytes, 0);
// The rows of transactions written since `before`, by namespace. A wallet has one small native row of its own, for all its transactions.
function written(journal, before) {
  const rows = journal.usage(() => null).rows.filter(row => !before.has(row.key));
  return { rows, history: rows.filter(row => row.history), native: rows.filter(row => row.key.startsWith('devnet/native-transfer/')) };
}
const keys = journal => new Set(journal.usage(() => null).rows.map(row => row.key));
const CREATE_NEED = { historyRows: ROWS_PER_TX, historyBytes: CREATE_TX_EB_BYTES, nativeRows: NATIVE_ROWS_PER_TX, nativeBytes: CREATE_NATIVE_TX_BYTES };

function covers(needed, { history, native }, label) {
  assert.ok(history.length <= needed.historyRows, `${label}: ${history.length} history rows`);
  assert.ok(sum(history) <= needed.historyBytes, `${label}: ${sum(history)} history bytes beside ${needed.historyBytes}`);
  assert.ok(native.length <= needed.nativeRows, `${label}: ${native.length} native rows`);
  assert.ok(sum(native) <= needed.nativeBytes, `${label}: ${sum(native)} native bytes beside ${needed.nativeBytes}`);
}

/** Claims an Agreement CREATE whose metadata carries `filler`; the signed content holds that metadata three times. */
async function largeCreate(s, filler) {
  const { w } = s, { request, content } = createRequest(s);
  request.transaction.content.data[1].metadata.filler = filler;
  w.db.prepare("UPDATE operations SET terms=?, job_id=? WHERE id='purchase'").run(JSON.stringify({ ...w.load().terms, network: request.network }), request.jobId);
  await w.send(request);
  const start = w.start();
  assert.ok(w.delivery.bindStart({ operationId: 'purchase', start }));
  const relay = w.delivery.claim({ operationId: 'purchase', start, consume() {}, mintRelay: () => issue(w, 'create', start.expiresAt) }).relayAccess;
  return { steps: lane(s, relay), tx: s.signTx(content) };
}

test('the room counted for an Agreement CREATE and a payment covers every row that they write', async t => {
  const s = await signedWorld(t, { journalLimits: JOURNAL_LIMITS }), { journal } = s.w;
  const create = await largeCreate(s, 'x'.repeat(60_000));
  const size = Buffer.byteLength(JSON.stringify(create.tx));
  assert.ok(size > 180_000, `a signed CREATE of ${size} bytes`);
  let before = keys(journal);
  create.leaseId = await create.steps.lease();
  await finish(create);
  covers(CREATE_NEED, written(journal, before), 'CREATE');
  const confirmed = written(journal, before).rows.find(row => row.key.endsWith('/confirm-acknowledged'));
  assert.ok(confirmed.bytes > size, 'the kept confirmation holds the whole transaction');

  const pay = await payable(s, create);
  const { needed } = checkJournalRoom({ journal, db: s.w.db, operationId: 'purchase', phase: 'pay', now: s.w.clock.now });
  before = keys(journal);
  pay.leaseId = await pay.steps.lease(pay.transfer);
  await finish(pay);
  covers(needed, written(journal, before), 'payment');
});
