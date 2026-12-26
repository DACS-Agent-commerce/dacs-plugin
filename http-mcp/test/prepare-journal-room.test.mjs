import test from 'node:test';
import assert from 'node:assert/strict';
import { admittedSessionWorld } from './helpers/admitted-session.mjs';
import { FIXTURE_CHAIN } from './helpers/switch-on-world.mjs';
import { JOURNAL_FULL_CODE, JOURNAL_FULL_MESSAGE } from '../src/wallet/relay-journal-room.mjs';

test('a full journal admits a saved purchase by key and refuses a new or missing key', async t => {
  const w = await admittedSessionWorld(t), buyer = await w.linkBuyer();
  const { purchases, ops, clientJournal } = w.h.app.services;
  const saved = w.prepareArgs(buyer, 'saved'), first = await purchases.prepare(saved);
  const usage = clientJournal.usage;
  const room = t.mock.method(clientJournal, 'usage', describe => ({ ...usage(describe), maxRecords: 1 }));
  const lookup = t.mock.method(ops, 'findByKey');
  const full = { code: JOURNAL_FULL_CODE, message: JOURNAL_FULL_MESSAGE };

  await assert.rejects(purchases.prepare(w.prepareArgs(buyer, 'new')), full);
  assert.deepEqual(lookup.mock.calls.map(call => call.arguments), [[buyer.accountId, 'purchase', 'new']]);
  const withoutKey = { ...saved };
  delete withoutKey.idempotencyKey;
  await assert.rejects(purchases.prepare(withoutKey), full);
  assert.equal(lookup.mock.callCount(), 1);

  room.mock.resetCalls();
  const replay = await purchases.prepare(saved);
  assert.deepEqual([replay.created, replay.operation.id], [false, first.operation.id]);
  assert.ok(room.mock.callCount() > 0, 'a repeat also checks room');
  const failure = new Error('purchase lookup unavailable');
  lookup.mock.mockImplementationOnce(() => { throw failure; });
  await assert.rejects(purchases.prepare(saved), error => error === failure);
});

for (const keyed of [true, false]) {
  test(`with room, the client can refuse prepare ${keyed ? 'with' : 'without'} a key before any purchase lookup`, async t => {
    const w = await admittedSessionWorld(t), buyer = await w.linkBuyer();
    const { purchases, ops } = w.h.app.services;
    await purchases.prepare(w.prepareArgs(buyer, 'open'));
    const args = w.prepareArgs(buyer, 'next');
    if (!keyed) delete args.idempotencyKey;
    const lookup = t.mock.method(ops, 'findByKey');
    w.node.chainIdentity = FIXTURE_CHAIN;
    await assert.rejects(purchases.prepare(args), { code: 'profile_not_admitted' });
    assert.equal(lookup.mock.callCount(), 0);
  });
}

test('at the prepared purchase limit a saved purchase is returned by its key, and a new or missing key is refused', async t => {
  const purchaseLimits = { maxUnpaidPerAccount: 20, maxUnpaidPerWallet: 20, maxStartsPerHour: 20 };
  const w = await admittedSessionWorld(t, { settings: { purchaseLimits } }), buyer = await w.linkBuyer();
  const { purchases, ops } = w.h.app.services, ids = [];
  for (let i = 0; i < 8; i += 1) ids.push((await purchases.prepare(w.prepareArgs(buyer, 'order-' + i))).operation.id);
  const lookup = t.mock.method(ops, 'findByKey');
  await assert.rejects(purchases.prepare(w.prepareArgs(buyer, 'next')), { code: 'prepared_purchase_limit' });
  assert.deepEqual(lookup.mock.calls.map(call => call.arguments), [[buyer.accountId, 'purchase', 'next']]);
  const withoutKey = w.prepareArgs(buyer, 'next');
  delete withoutKey.idempotencyKey;
  await assert.rejects(purchases.prepare(withoutKey), { code: 'prepared_purchase_limit' });
  assert.equal(lookup.mock.callCount(), 1);
  const repeat = await purchases.prepare(w.prepareArgs(buyer, 'order-0'));
  assert.deepEqual([repeat.created, repeat.operation.id], [false, ids[0]]);
});
