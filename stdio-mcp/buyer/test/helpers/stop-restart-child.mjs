// Reopen a purchase without sharing a wallet session, approval handle or process-local ownership.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mock } from 'node:test';
import { deserialize } from 'node:v8';
import { createFactoryWorld, observed, settle } from './factory-world.mjs';

const { cut, from, operation, history, accountId } = deserialize(readFileSync(process.argv[2]));
const purchaseId = operation.id, STOP = 'STOP in the state folder';
const CLIENT_LIMIT = 3_600_000;
const held = process.env.DACS_TEST_FACTORY_SWITCH === 'held';
if (cut === 'approval') from.elapsed = -120_000;
const unpaid = cut === 'approval' || cut === 'decision';
const world = await createFactoryWorld({ mock, after() {} }, { from, monotonic: () => 0, openInitial: !held, answer: () => 'deny',
  chain(name) { if (unpaid && name === 'storage-program') throw new TypeError('order read unavailable'); },
});
if (cut === 'approval') assert.ok(world.clock.now() < from.startAt);
let afterReconciliation;
const before = world.effects(), events = [], lookups = [];
const watch = (port, names) => {
  const copy = { ...port };
  for (const name of names) if (typeof port[name] === 'function') copy[name] = (...args) => {
    events.push(name);
    return port[name](...args);
  };
  return copy;
};
observed.change.createBuyerAdapter = (real, ports) => {
  assert.equal(ports.accountId, accountId);
  const readers = { ...ports.readers };
  for (const name of ['operation', 'operationByKey', 'history']) readers[name] = key => {
    const value = ports.readers[name](key);
    lookups.push({ name, key, value });
    return value;
  };
  const watched = {
    ...watch(ports, ['getListing', 'walletFor', 'anchorPermit']), readers,
    page: watch(ports.page, ['prepare', 'prepareReapproval']),
    guard: watch(ports.guard, ['beginStep', 'recordApproval2', 'recordReapproval', 'recordPreparedWrite', 'finalCheck']),
    lane: watch(ports.lane, ['registerStep', 'reserveForPurchase', 'bindReservedWrite']),
    service: watch(ports.service, ['approve', 'prepareHandoff', 'nativePaymentLane', 'issueApprovalChallenge', 'cancel']),
  };
  // Exercise the unpaid decision separately with a completed reconciliation and the same saved records.
  if (unpaid) afterReconciliation = real({
    ...watched, walletFor: () => assert.fail('unexpected wallet request'),
    reconciliation: { ...ports.reconciliation, heldStep: () => null, requireReconciled(id) { assert.equal(id, purchaseId); } },
  });
  return real(watched);
};
const call = await world.serverTools({}, { timeout: CLIENT_LIMIT });
const tool = async (name, args) => JSON.parse((await call(name, args)).content[0].text);
const unchanged = () => {
  assert.deepEqual(events, []);
  assert.deepEqual(world.links, []);
  assert.deepEqual(world.effects(), before);
};
const check = view => {
  assert.equal(view.purchaseId, purchaseId);
  assert.equal(view.status, operation.status);
  if (cut === 'payment') assert.equal(view.outcome.class, 'unknown');
  if (cut === 'order') assert.deepEqual([view.outcome.class, view.outcome.code], ['suspended', 'writes_stopped']);
};
try {
  check(await tool('dacs_purchase_status', { purchaseId }));
  const refusal = await tool('dacs_buy', { purchaseId });
  assert.equal(refusal.code, held ? 'funded_purchase_unavailable' : 'writes_stopped');
  assert.equal(observed.calls.createBuyerAdapter, undefined);
  unchanged();
  if (!held) {
    world.clear(STOP);
    const { adapter, readers } = await world.factory.get();
    const retained = () => {
      assert.deepEqual(readers.operation(purchaseId), operation);
      assert.deepEqual(readers.history(purchaseId), history);
      unchanged();
    };
    retained();
    world.raise(STOP);
    assert.equal((await settle(adapter.resume({ purchaseId }))).code, 'writes_stopped');
    retained();
    world.clear(STOP);
    for (let i = 0; i < 2; i++) {
      lookups.length = 0;
      const view = await adapter.resume({ purchaseId });
      check(view);
      if (unpaid) {
        assert.equal(view.outcome.class, 'unknown');
        assert.equal(view.outcome.code, 'purchase_reconciliation_incomplete');
        assert.equal(world.factory.heldStep(purchaseId), 'anchor-readback-unavailable');
      }
      assert.ok(lookups.some(row => row.name === 'operation' && row.key === purchaseId));
      assert.ok(lookups.some(row => row.name === 'history' && row.key === purchaseId));
      retained();
    }
    lookups.length = 0;
    check(await adapter.buy(world.request));
    const matches = lookups.filter(row => row.name === 'operationByKey');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].value.id, purchaseId);
    retained();
    check(await tool('dacs_purchase_status', { purchaseId }));
    retained();
    if (unpaid) {
      const view = await afterReconciliation.resume({ purchaseId });
      check(view);
      assert.equal(view.outcome.class, 'unknown');
      if (cut === 'approval') {
        assert.equal(view.outcome.code, 'unavailable');
        assert.equal(view.message, "This purchase is held because the program was restarted and can't prove that your approval is still inside its five minutes. This call paid nothing. This version cannot end the purchase yet. The reserved amount still counts toward the daily limit of the day it is counted for.");
      } else {
        assert.equal(view.outcome.code, 'purchase_release_unproven');
        assert.equal(view.message, 'The order was recorded. The seller was not paid. After the deadline, a request for the same Listing can end this purchase. The reserved amount still counts toward the daily limit of the day it is counted for.');
      }
      retained();
    }
  }
} finally {
  await world.factory?.close();
  await call.close();
}
