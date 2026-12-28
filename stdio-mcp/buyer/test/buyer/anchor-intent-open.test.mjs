import assert from 'node:assert/strict';
import test from 'node:test';
import { executed, reserve, run, settle, world } from './settlement-fixture.mjs';

const reopen = w => {
  w.reopen();
  return run(w, owner => w.lane.reconcileAtOpen(owner));
};

async function interrupted(t) {
  const w = await world(t);
  await reserve(w);
  const ledger = w.bytes()[0];
  w.hold = { when: 'after', pause() { throw new Error('order intent saved'); } };
  await assert.rejects(settle(w, 'anchor', executed(w, 'anchor')), /order intent saved/);
  assert.equal(w.settles, 0);
  assert.deepEqual(w.bytes()[0], ledger);
  const [intent] = w.intents();
  assert.equal(intent.state, 'open');
  return { w, ledger, intent };
}

test('reopening retires an interrupted order intent and keeps both debits until fresh evidence', async t => {
  const { w, ledger, intent } = await interrupted(t);
  const debits = w.ledger.keyedAll(), total = w.spent();
  for (let turn = 0; turn < 2; turn++) {
    assert.deepEqual((await reopen(w)).unmatched, []);
    assert.deepEqual(w.intents(), [{ ...intent, state: 'closed-refused', code: 'purchase_budget_reconciliation_required' }]);
    assert.deepEqual(w.bytes()[0], ledger);
    assert.deepEqual(w.ledger.keyedAll(), debits);
    assert.equal(w.settles, 0);
    assert.equal(w.spent(), total);
  }
  await settle(w, 'anchor', { kind: 'executed', feeOs: debits.find(row => row.stage === 'anchor').parts.networkFeeOs });
  assert.equal(w.settles, 0);
  assert.deepEqual(w.bytes()[0], ledger);
  const record = await settle(w, 'anchor', executed(w, 'anchor'));
  assert.equal(record.released, true);
  assert.deepEqual(record.remaining, record.parts);
  assert.equal(record.settlements.length, 1);
  assert.equal(record.settlements[0].id, intent.settlementId);
  assert.deepEqual((await reopen(w)).unmatched, []);
  assert.equal(w.settles, 1);
  assert.deepEqual(w.intents().map(row => row.state), ['closed-refused', 'done']);
  assert.equal(w.spent(), total);
});

test('only a matching order intent with an intact reservation can be retired', async t => {
  const { w, ledger, intent } = await interrupted(t);
  const saved = w.saved();
  for (const change of [
    doc => { doc.settlementIntents[0].settlementId = 'other'; },
    doc => { doc.settlementIntents[0].retained.storageFeeOs = '0'; },
    doc => { doc.reservations.find(row => row.key === intent.key).parts.storageFeeOs = '0'; },
    doc => { doc.settlementIntents.push({ ...intent, intentId: 'other' }); },
  ]) {
    await w.journal.read();
    await w.journal.update(doc => {
      doc.reservations = structuredClone(saved.reservations);
      doc.settlementIntents = [structuredClone(intent)];
      change(doc);
    });
    const before = w.bytes();
    const { unmatched } = await reopen(w);
    assert.equal(unmatched[0]?.purchaseId, intent.purchaseId);
    assert.deepEqual(w.bytes(), before);
    assert.equal(w.settles, 0);
    assert.deepEqual(w.bytes()[0], ledger);
  }
});

test('an unfinished refusal save leaves the open order and its charge for the next opening', async t => {
  const { w, ledger, intent } = await interrupted(t);
  let attempts = 0;
  w.fault = (before, after) => {
    if (after[0].state === 'closed-refused') {
      attempts++;
      throw new Error('save unavailable');
    }
  };
  assert.equal((await reopen(w)).unmatched[0]?.purchaseId, intent.purchaseId);
  assert.equal(attempts, 1);
  assert.deepEqual(w.intents(), [intent]);
  assert.deepEqual(w.bytes()[0], ledger);
  w.fault = null;
  assert.deepEqual((await reopen(w)).unmatched, []);
  assert.equal(w.settles, 0);
  assert.deepEqual(w.bytes()[0], ledger);
});
