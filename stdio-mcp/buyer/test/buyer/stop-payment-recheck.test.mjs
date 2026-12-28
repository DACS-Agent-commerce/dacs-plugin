import assert from 'node:assert/strict';
import test from 'node:test';
import { LISTING } from '../helpers/admitted-inputs.mjs';

process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('../helpers/activation-hook.mjs');
const { heldBuyer } = await import('../helpers/held-buyer.mjs');

const id = 'pur_' + 'a'.repeat(16);
function blockedBuyer(reconcile, stopped = () => false, hooks = {}) {
  const entry = { payment: 'issued' }, snapshot = { entries: { [id]: entry } };
  const reads = [], checked = [], limits = [];
  let queue = Promise.resolve(), locked = false;
  const orders = [];
  const journal = {
    withLock(work) {
      const result = queue.then(async () => {
        hooks.lock?.();
        locked = true;
        try { return await work({}); } finally { locked = false; }
      });
      queue = result.catch(() => {});
      return result;
    },
    read() {
      if (locked) { reads.push(entry.payment); hooks.read?.(reads.length); }
      else orders.push(entry.payment);
      return snapshot;
    },
    liveView: () => snapshot,
  };
  const { buyer, calls } = heldBuyer({
    journal, purchasesOf: () => [], guard: { paymentClockReady: () => true },
    guards: { effectsStopped: stopped, effectsStoppedReason: () => 'kill' },
    readers: { operationByKey: () => null, operation: () => ({ id, status: 'settled_verified' }), history: assert.fail, token: assert.fail },
    reconciliation: { heldStep: () => null, recheckPayments: hooks.round ?? (() => {}), async run(owner, { purchaseId }) {
      checked.push(purchaseId);
      return reconcile(entry, snapshot);
    } },
    ledger: { checkPurchase(amount) { limits.push(amount); throw Object.assign(new Error(), { code: 'purchase_limit_missing' }); } },
  });
  return { buyer, orders, reads, checked, limits, calls };
}

test('two Listings queued behind one verified payment each check the wallet and the daily limit', async () => {
  const { buyer, orders, reads, checked, limits, calls } = blockedBuyer(entry => { entry.payment = 'done'; });
  const requests = [LISTING, { ...LISTING, listingId: 'other-report' }];
  await Promise.all(requests.map(request => assert.rejects(buyer.buy(request), { code: 'purchase_limit_missing' })));
  assert.deepEqual(orders, ['issued', 'issued']);
  assert.deepEqual(reads, ['issued', 'issued', 'done', 'done']);
  assert.deepEqual(checked, [id]);
  assert.deepEqual(limits, [0n, 0n]);
  assert.deepEqual(calls, []);
});

test('both Listings still check the settlement of a claimed payment slot after the journal entry is done', async () => {
  const { buyer, orders, reads, checked, limits, calls } = blockedBuyer((entry, snapshot) => {
    entry.payment = 'done';
    snapshot.useIntents = { [id]: { '2:payment': { writeState: 'issued' } } };
  });
  const requests = [LISTING, { ...LISTING, listingId: 'other-report' }];
  await Promise.all(requests.map(request => assert.rejects(buyer.buy(request), {
    code: 'purchase_wallet_blocked', details: { blockingPurchaseId: id, stage: 'payment', paying: false },
  })));
  assert.deepEqual(orders, ['issued', 'issued']);
  assert.deepEqual(reads, ['issued', 'issued', 'done', 'done']);
  assert.deepEqual(checked, [id]);
  assert.deepEqual(limits, []);
  assert.deepEqual(calls, []);
});

for (const result of ['pending', 'rejected']) {
  test(`a stop during a payment check takes precedence when reconciliation is ${result}`, async () => {
    let stopped = false;
    const { buyer, orders, reads, checked, limits, calls } = blockedBuyer(async () => {
      await Promise.resolve();
      if (checked.length === 1) stopped = true;
      if (result === 'rejected') throw new Error('read unavailable');
      return 'pending';
    }, () => stopped);
    await assert.rejects(buyer.buy(LISTING), { code: 'writes_stopped', details: { reason: 'kill' } });
    stopped = false;
    await assert.rejects(buyer.buy(LISTING), {
      code: 'purchase_wallet_blocked', details: { blockingPurchaseId: id, stage: 'payment', paying: false },
    });
    assert.deepEqual(orders, ['issued', 'issued']);
    assert.deepEqual(reads, ['issued', 'issued']);
    assert.deepEqual(checked, [id, id]);
    assert.deepEqual(limits, []);
    assert.deepEqual(calls, []);
  });
}

test('another Listing gives each passive check one payment read round and leaves delivery with its purchase', async t => {
  const { createReconciliation, createSettlementEvidence } = await import('../../src/reconcile.mjs');
  const { createPaymentReads, endsWithPaymentRead, PAYMENT_READS_MS } = await import('../../src/runtime.mjs');
  const snapshot = { entries: {}, reservations: [], settlementIntents: [], useIntents: {} };
  const debits = [], effects = [], reads = [];
  const journal = {
    withLock: async work => work({}), isLive: () => true, read: () => snapshot, liveView: () => snapshot,
    approvalView: () => snapshot, archivedApproval: assert.fail, updateApprovals: assert.fail, updateUnderOwner: assert.fail,
    releaseIssuedAnchor: assert.fail, archiveApprovals: assert.fail, releaseIssuedPayment: () => effects.push('release'),
  };
  const ledger = { keyedAll: () => debits, release: () => {}, checkPurchase: () => effects.push('limit') };
  const lane = { releasedStages: assert.fail, coverage: () => {}, reconcileAtOpen: () => ({ unmatched: [] }), settleStage: () => effects.push('settle') };
  const protocol = { stage: 'seller-committed', sellerSuspension: { cause: 'writes_stopped', id: 1 } };
  const readers = {
    operationByKey: () => null, operation: key => key === id ? { id, status: 'settled_verified', state: { protocol } } : null,
    // An issued payment with no saved history must stay held without a passive read.
    history: () => [{ seq: 1, type: 'settled_verified' }], token: () => 'token', withEffectHistory: (key, stage, work) => work({ readChecked: () => [] }),
    passiveVerification: (key, stage) => endsWithPaymentRead((input, { signal }) => {
      t.mock.timers.tick(PAYMENT_READS_MS - 1);
      const before = signal.aborted;
      t.mock.timers.tick(1);
      reads.push([key, stage, before, signal.aborted]);
      signal.throwIfAborted();
    })(),
  };
  const settlementEvidence = createSettlementEvidence({ readers, journal, ledger });
  const reconciliation = createReconciliation({ readers, journal, ledger, lane, settlementEvidence, clock: Date,
    service: { protocolRecheck: () => effects.push('delivery') }, tokenOf: readers.token,
    paymentReads: createPaymentReads(new AbortController().signal) });
  await journal.withLock(owner => reconciliation.run(owner));
  snapshot.entries[id] = { payment: 'issued' };
  snapshot.useIntents[id] = { '2:payment': { writeState: 'issued' } };
  snapshot.reservations.push({ purchaseId: id, stage: 'payment', state: 'linked', binding: { operationId: id } });
  debits.push({ purchaseId: id, stage: 'anchor', settlements: [], released: true }, { purchaseId: id, stage: 'payment', settlements: [] });
  const { buyer, calls } = heldBuyer({ journal, ledger, readers, lane, reconciliation, purchasesOf: () => [],
    guard: { paymentClockReady: () => true }, guards: { effectsStopped: () => false } });
  t.mock.method(performance, 'now', () => 1);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const version of [1, 2]) {
    await assert.rejects(buyer.buy({ ...LISTING, version }), { code: 'purchase_wallet_blocked' });
    assert.equal(snapshot.entries[id].payment, 'issued');
  }
  assert.deepEqual(reads, [[id, 'payment', false, true], [id, 'payment', false, true]]);
  assert.deepEqual(effects, []);
  assert.deepEqual(calls, []);
});

for (const when of ['starting the read round', 'finishing settlement', 'checking the wallet again']) {
  test('a stop takes precedence while ' + when, async () => {
    let stopped = false;
    const {buyer, checked, limits, calls} = blockedBuyer(entry => {
      entry.payment = 'done';
      if (when === 'finishing settlement') stopped = true;
    }, () => stopped, {
      round(owner, selected) {
        assert.equal(selected, null);
        if (when === 'starting the read round') stopped = true;
      },
      read(n) { if (when === 'checking the wallet again' && n === 2) stopped = true; },
    });
    await assert.rejects(buyer.buy(LISTING), {code: 'writes_stopped', details: {reason: 'kill'}});
    assert.deepEqual(checked, when === 'starting the read round' ? [] : [id]);
    assert.deepEqual([limits, calls], [[], []]);
  });
}

test('a stop while the payment check waits for the wallet prevents a read round', async () => {
  let locks = 0, stopped = false;
  const {buyer, checked, limits, calls} = blockedBuyer(assert.fail, () => stopped, {
    lock() { if (++locks === 2) stopped = true; }, round: assert.fail,
  });
  await assert.rejects(buyer.buy(LISTING), {code: 'writes_stopped'});
  assert.equal(locks, 2);
  assert.deepEqual([checked, limits, calls], [[], [], []]);
});

test('a passive payment check ends on transport error and the next check has its own signal', async () => {
  const { createPaymentReads, endsWithPaymentRead } = await import('../../src/runtime.mjs');
  const owner = {}, checks = createPaymentReads(new AbortController().signal);
  let count = 0;
  const read = endsWithPaymentRead(async () => {
    if (++count === 1) throw new TypeError('unavailable');
    return 'included';
  });
  checks.startRound(owner);
  await checks.read(async () => {
    await assert.rejects(read(), TypeError);
    await assert.rejects(read(), { name: 'AbortError' });
  }, owner, 0, true);
  assert.equal(count, 1);
  assert.equal(await checks.read(read, owner, 0, true), 'included');
  assert.equal(count, 2);
});
