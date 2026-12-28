import assert from 'node:assert/strict';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';

const { createWalletEnding, walletEndShown } = await import('../../src/wallet-ending.mjs');
const ended = { cancelled: 1, checked: 1, entries: 1, released: true };

for (const changedPin of [false, true]) test(`an ended order keeps its text after a later payment with a ${changedPin ? 'new' : 'matching'} node pin`, async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  const first = await repeat(world);
  assert.equal(first.status, 'order_recorded_never_paid');
  assert.match(first.message, /seller was not paid/i);
  await check(world, { ...ended, calls: 1 });
  const later = await world.startAnchored('second-report', { newPurchase: true });
  assert.notEqual(later.id, id);
  const paid = await world.pay(later);
  assert.equal(paid.value?.status, 'settled_verified', paid.error?.stack ?? paid.value?.outcome.code);
  assert.equal(world.readers.operation(later.id).status, 'settled_verified');
  const next = await restart(world, changedPin ? {
    readbackEnding(_, options) {
      const pinVersion = 'next', { source } = options;
      return createWalletEnding({ ...options, source: { ...source, pins: { ...source.pins, pinVersion },
        transportBinding: { ...source.transportBinding, pinVersion } } });
    },
  } : {});
  assert.equal(next.count('walletEnding.verify'), 0);
  assert.notEqual(next.reconciliation.heldStep(id), 'unmatched-reservation');
  const after = await repeat(next);
  assert.equal(after.status, first.status);
  assert.equal(after.message, first.message);
  await check(next, ended);
});

test('the saved ending requires a cancellation and a continuous history without payment activity', async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  await repeat(world);
  const operation = world.readers.operation(id), history = world.readers.history(id), snapshot = await world.journal.read();
  assert.ok(walletEndShown(operation, history, snapshot));
  assert.equal(walletEndShown({ ...operation, status: 'payment_handoff' }, history, snapshot), false);
  for (const type of ['payment_nonce_used', 'reported_hash_replaced', 'handoff_nonce_consumed']) {
    const changed = history.map(row => row.type === 'approved' ? { ...row, type } : row);
    assert.equal(walletEndShown(operation, changed, snapshot), false);
  }
  world.db.prepare("UPDATE operation_events SET type = 'payment_nonce_used' WHERE type = 'approved' AND operation_id = ?").run(id);
  const next = await restart();
  assert.ok(next.count('walletEnding.verify') > 0);
  assert.equal(next.reconciliation.heldStep(id), 'unmatched-reservation');
  assert.doesNotMatch((await next.buyer.status(id)).message, /seller was not paid/i);
  await check(next, ended);
});

test('the saved wallet view matches the payment entry, approvals, handoff and release', async t => {
  const { world, id, repeat, check } = await hold(t);
  await repeat(world);
  const original = [world.readers.operation(id), world.readers.history(id), await world.journal.read()];
  assert.equal(walletEndShown(...original), true);
  const accepted = [];
  for (const [field, edit] of [
    ['release', ({ intent }) => { intent.release = 1; }],
    ...['priceOs', 'networkFeeOs', 'storageFeeOs'].map(name =>
      [name, ({ intent }) => { intent.retained[name] = '1'; }]),
    ['missing part', ({ intent }) => { delete intent.retained.storageFeeOs; }],
    ['payment key', ({ intent }) => { intent.key = JSON.stringify([id, 'anchor']); }],
    ['sequence', ({ intent }) => { intent.historySeq--; }],
    ...['state', 'agreementAnchor', 'reservation', 'amountOs', 'payee', 'termsHash'].map(name =>
      [name, ({ entry }) => { entry[name] = 'other'; }]),
    ['first approval', ({ records }) => { delete records[1]; }],
    ['revision', ({ records }) => { delete records[2].closedRevision; }],
    ['approval binding', ({ records }) => { records[2].bindingHash = 'f'.repeat(64); }],
    ...['2:approval-proof', '2:payment'].map(name =>
      [name, ({ slots }) => { slots[name].bindingHash = 'f'.repeat(64); }]),
    ['terms', ({ operation }) => { operation.terms.network = 'other'; }],
    ...['nonceFence', 'payloadHash'].map(name => [name, ({ history }) => {
      for (const { data } of history) if (Object.hasOwn(data, name)) data[name] = undefined;
    }]),
  ]) {
    const [operation, history, snapshot] = structuredClone(original);
    edit({ operation, history, entry: snapshot.entries[id], records: snapshot.approvals[id], slots: snapshot.useIntents[id],
      intent: snapshot.settlementIntents.find(row => row.stage === 'payment') });
    if (walletEndShown(operation, history, snapshot)) accepted.push(field);
  }
  assert.deepEqual(accepted, []);
  await check(world, { ...ended, calls: 1 });
});
