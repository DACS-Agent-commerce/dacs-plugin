import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createReconciliation, world} from './reconcile-fixture.mjs';
const {purchaseRoom, PURCHASE_JOURNAL_MAX_BYTES} = await import('../../src/journal.mjs');
const {paymentRecheckFrom} = await import('../../src/runtime.mjs');

async function competingPayments(t) {
  const w = await world(t), other = await w.buy('other'), id = await w.buy('order');
  const hash = await w.pay(id), txHash = 'b'.repeat(64), nonce = w.nonceOf(id);
  const coords = w.store.coordinates, original = coords.get(id), proof = {supersededBy: other, txHash};
  const consumed = {txHash, txNonce: nonce, txStatus: 'confirmed', slotConsumed: true, slotBlockNumber: 23};
  const snapshot = {...consumed, ...proof, nativeLaneResolved: true};
  const change = (key, status, data) => w.ops().transition(key, w.readers.operation(key).status, status, {data});
  const save = values => w.store.db.prepare('UPDATE write_coordinates SET observation = ? WHERE operation_id = ?').run(JSON.stringify(values), id);
  coords.save({...original, operationId: other});
  assert.ok(coords.reportHash(other, txHash));
  assert.ok(coords.recordObservation(other, consumed, true, txHash));
  change(other, 'settled_verified', {txHash});
  change(id, 'superseded', proof);
  w.ports.paymentCoordinates = key => w.store.coordinates.get(key);
  return {w, id, other, hash, txHash, proof, nonce, snapshot, save};
}

test('a restart between the supersession and the resolution asks the client to finish that payment', async t => {
  const {w, id, snapshot, save} = await competingPayments(t);
  save({...snapshot, nativeLaneResolved: false});
  assert.equal(w.readers.history(id).at(-1).type, 'superseded');
  const before = w.bytes(), sent = {...w.transport}, calls = [];
  await w.start();
  const service = {protocolRecheck: paymentRecheckFrom({readers: w.ports, accountId: w.accountId, deliveryService: assert.fail, useRetainedPayment: assert.fail,
    paymentService: () => ({verifyDeal(request) {
      calls.push(request);
      return w.service.verifyDeal(request);
    }})})};
  const reconciliation = createReconciliation({journal: w.journal, lane: w.lanes, ledger: w.ledger, readers: w.ports,
    settlementEvidence: w.evidence, service, clock: w.clock, tokenOf: w.readers.token});
  await w.locked(owner => reconciliation.recheckPayments(owner));
  assert.deepEqual(calls, [{accountId: w.accountId, operationId: id}]);
  const last = w.readers.history(id).at(-1);
  // The fixture records dispatch stages without transaction bytes. The SDK cannot
  // prove that this wallet's own transfer failed from another settlement alone.
  assert.equal(last.type, 'native_supersession_pending');
  assert.deepEqual(last.data, {reason: "the wallet's payment cannot be recovered from the journal: a signed record on the payer lane is not a transaction; this step wrote and sent nothing, and the payment may have been sent: do not pay again"});
  assert.equal(w.store.coordinates.get(id).observation.nativeLaneResolved, false);
  await w.locked(owner => reconciliation.recheckPayments(owner, id));
  assert.deepEqual(calls, Array(2).fill({accountId: w.accountId, operationId: id}));
  assert.deepEqual(w.readers.history(id).at(-1), last);
  assert.deepEqual([w.bytes(), w.transport, w.entry(id).payment], [before, sent, 'issued']);
});

test('each field of the competing settlement must agree with the saved supersession', async t => {
  const {w, id, other, proof, nonce, snapshot, save} = await competingPayments(t);
  save(snapshot);
  w.ops().record(id, 'native_supersession_resolved', proof);
  const before = w.bytes(), winner = w.readers.operation(other), coordinates = w.store.coordinates.get(other);
  const {operation, paymentCoordinates} = w.ports;
  const check = async (label, purchase, saved) => {
    w.ports.operation = key => key === other ? purchase : operation(key);
    w.ports.paymentCoordinates = key => key === other ? saved : paymentCoordinates(key);
    await w.run();
    assert.equal(w.gate(id), 'payment-readback-unavailable', label);
    assert.deepEqual(w.bytes(), before, label);
  };
  await check('status', {...winner, status: 'payment_uncertain'}, coordinates);
  await check('account', {...winner, accountId: 'another'}, coordinates);
  await check('chain', {...winner, terms: {...winner.terms, domain: {...winner.terms.domain, chainIdentity: 'different'}}}, coordinates);
  for (const [field, value] of Object.entries({verifiedAt: null, operationId: id, reportedTxHash: 'c'.repeat(64), from: 'another', network: 'another', expectedNonce: nonce + 1}))
    await check(field, winner, {...coordinates, [field]: value});
  for (const [field, value] of Object.entries({txHash: 'c'.repeat(64), slotConsumed: false, txNonce: nonce + 1}))
    await check(field, winner, {...coordinates, observation: {...coordinates.observation, [field]: value}});
});

test('a saved transfer consuming the same wallet number settles only the network fee, once', async t => {
  const {w, id, hash, proof, nonce, snapshot, save} = await competingPayments(t);
  const before = w.bytes(), effects = {...w.transport}, held = async () => {
    await w.start();
    await w.run();
    assert.equal(w.gate(id), 'payment-readback-unavailable');
    assert.deepEqual(w.bytes(), before);
  };
  w.answer = () => w.unused(id);
  save(snapshot);
  await held();
  w.ops().record(id, 'native_supersession_resolved', proof);
  for (const change of [{txHash: hash}, {nativeLaneResolved: false}, {txNonce: nonce + 1}, {txStatus: 'pending'}, {slotConsumed: false}, {supersededBy: id}]) {
    save({...snapshot, ...change});
    await held();
  }
  save(snapshot);
  for (const round of [1, 2]) {
    await w.start();
    await w.run();
    const row = w.record(id, 'payment');
    assert.equal(w.gate(id), 'open', round);
    assert.equal(w.entry(id).payment, 'failed');
    const full = purchaseRoom({...w.saved(), store: 'x'.repeat(PURCHASE_JOURNAL_MAX_BYTES)}, id);
    assert.equal(full.payment, 'unknown');
    assert.match(full.message, /superseded.*network fee.*daily limit/);
    assert.equal(row.released, true);
    assert.equal(row.settlements.length, 1);
    assert.deepEqual(row.remaining, {networkFeeOs: row.parts.networkFeeOs, storageFeeOs: 0n, priceOs: 0n});
    assert.deepEqual(w.transport, effects);
  }
});
