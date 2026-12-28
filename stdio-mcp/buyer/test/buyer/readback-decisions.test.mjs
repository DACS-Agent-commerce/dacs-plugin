import assert from 'node:assert/strict';
import {test} from 'node:test';
import {client, createReconciliation, createSettlementEvidence, endCancelled, SENT, world} from './reconcile-fixture.mjs';
import {approve} from './purchase-world.mjs';

const {createPurchaseViewMapper, startOwnTexts} = await import('../../src/buyer-adapter.mjs');
const runtime = await import('../../src/runtime.mjs');
const {HELD_HANDOFF_TEXT, KEPT, nameKept, outcomeOf} = await import('../../src/outcomes.mjs');
const {HELD_HANDOFF_LABEL} = await import('../../src/page.mjs');

test('a cancelled handoff without a payment binding keeps its charge and explains how to check it', async t => {
  const w = await world(t), id = await w.buy('handoff');
  await approve(w, id);
  assert.equal(w.readers.operation(id).status, 'payment_handoff');
  endCancelled(w, id);
  await w.start();
  w.ports.paymentCoordinates = key => w.store.coordinates.get(key);
  const charge = w.charged(id, 'payment');
  await w.run();
  assert.equal(w.gate(id), 'payment-readback-unavailable');
  assert.equal(w.charged(id, 'payment'), charge);
  assert.deepEqual(w.record(id, 'payment').settlements, []);
  const map = createPurchaseViewMapper({readers: w.readers, clock: Date, handoffTtlMs: 1, outcomeOf, heldStep: w.reconciliation.heldStep});
  const view = map(w.readers.operation(id));
  assert.deepEqual([view.status, view.outcome.class, view.next, view.message, view.labels.status], ['cancelled', 'unknown', 'none', HELD_HANDOFF_TEXT, HELD_HANDOFF_LABEL]);
  assert.equal(nameKept(view, true).message, HELD_HANDOFF_TEXT);
  const allowed = startOwnTexts({code: view.outcome.code, view: {status: view.status, outcomeClass: view.outcome.class}, source: view});
  assert.ok(allowed.includes(HELD_HANDOFF_TEXT));
  assert.ok(!allowed.includes(`${HELD_HANDOFF_TEXT} ${KEPT}`));
  const fromRecords = createPurchaseViewMapper({readers: w.readers, clock: Date, handoffTtlMs: 1, outcomeOf, heldStep: () => null, hasPaymentBinding: () => false})(w.readers.operation(id));
  assert.deepEqual([fromRecords.status, fromRecords.outcome.class, fromRecords.message, fromRecords.labels.status], ['cancelled', 'unknown', HELD_HANDOFF_TEXT, HELD_HANDOFF_LABEL]);
  // A held payment keeps the held-handoff text and label even when a linked binding is saved.
  const bound = createPurchaseViewMapper({readers: w.readers, clock: Date, handoffTtlMs: 1, outcomeOf, heldStep: w.reconciliation.heldStep, hasPaymentBinding: () => true})(w.readers.operation(id));
  assert.deepEqual([bound.status, bound.outcome.class, bound.next, bound.message, bound.labels.status], ['cancelled', 'unknown', 'none', HELD_HANDOFF_TEXT, HELD_HANDOFF_LABEL]);
  const clearedBound = createPurchaseViewMapper({readers: w.readers, clock: Date, handoffTtlMs: 1, outcomeOf, heldStep: () => null, hasPaymentBinding: () => true})(w.readers.operation(id));
  assert.notEqual(clearedBound.message, HELD_HANDOFF_TEXT);
  const stopped = createPurchaseViewMapper({readers: w.readers, guards: {effectsStoppedReason: () => 'kill'}, clock: Date, handoffTtlMs: 1, outcomeOf, heldStep: w.reconciliation.heldStep, hasPaymentBinding: () => false})(w.readers.operation(id), {clientResult: {code: 'writes_stopped'}});
  assert.equal(stopped.outcome.code, 'writes_stopped');
  assert.notEqual(stopped.message, HELD_HANDOFF_TEXT);
  assert.notEqual(stopped.labels.status, HELD_HANDOFF_LABEL);
});

test('reconciliation requires the journal, lane and clock methods used to finish a purchase', async t => {
  const {journal, ledger, lanes: lane, ports: readers, evidence: settlementEvidence} = await world(t);
  const bad = {name: 'TypeError', message: 'reconcile_ports_invalid'};
  for (const name of ['updateApprovals', 'updateUnderOwner', 'archiveApprovals', 'releaseIssuedAnchor']) {
    assert.throws(() => createSettlementEvidence({readers, ledger, journal: {...journal, [name]: undefined}}), bad, name);
  }
  assert.throws(() => createReconciliation({journal, ledger, readers, settlementEvidence, clock: Date, lane: {...lane, releasedStages: null}}), bad);
  for (const clock of [undefined, null, {}, {now: 1}]) {
    assert.throws(() => createReconciliation({journal, ledger, lane, readers, settlementEvidence, clock}), bad);
  }
});

test('the order claim and the signed Agreement use the same wallet number', async t => {
  const w = await world(t), id = await w.buy('claim', {anchor: SENT, bindAnchor: false}), op = w.readers.operation(id);
  await w.locked(owner => w.lanes.bindReservedWrite(owner, {...w.binding(id, 'anchor'), reservedWriteId: client.readAnchorReservedWriteId(op)}));
  const {hash: txHash, content: {nonce}} = op.state.protocol.agreement.signedProjection;
  const history = structuredClone(w.readers.history(id)), claim = history.find(row => row.type === 'protocol_wallet_anchor_claimed');
  claim.data.nonce = nonce + 1;
  w.ports.history = () => history;
  w.answer = () => ({operationId: id, stage: 'anchor', status: 'verified', evidence: {txHash, nonce, chainIdentity: op.terms.domain.chainIdentity}});
  await w.run();
  assert.equal(w.gate(id), 'anchor-readback-unavailable');
  assert.deepEqual(w.record(id, 'anchor').settlements, []);
  assert.ok(!w.seen.some(([type]) => type === 'passive'));
  claim.data.nonce = nonce;
  await w.run({purchaseId: id});
  assert.equal(w.gate(id), 'open');
  assert.equal(w.record(id, 'anchor').settlements.length, 1);
});

test('runtime reconciliation looks up the requested purchase in the current coordinate store', () => {
  let coordinates = new Map();
  const readers = runtime.createReconciliationReaders(assert.fail, () => coordinates);
  assert.equal(readers.paymentCoordinates('first'), undefined);
  const saved = {operationId: 'first', expectedNonce: 7};
  coordinates = new Map([['first', saved]]);
  assert.equal(readers.paymentCoordinates('first'), saved);
  assert.equal(readers.paymentCoordinates('second'), undefined);
});
