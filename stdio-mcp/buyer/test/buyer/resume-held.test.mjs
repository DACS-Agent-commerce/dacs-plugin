// With purchases switched off a purchase is not continued, and nothing of it is read.
import assert from 'node:assert/strict';
import test from 'node:test';

await import('../helpers/held-switch.mjs');
const { STDIO_PURCHASE_ACTIVATION } = await import('../../src/activation.mjs');
const { createBuyerAdapter, unboundPurchasePorts } = await import('../../src/buyer-adapter.mjs');
const { createPayDriver } = await import('../../src/engine-pay.mjs');

test('resume is refused while purchases are switched off, before any port is used', async () => {
  const used = [], port = name => new Proxy({}, { get: (_target, member) => (...args) => { used.push([name, member, args]); throw new Error(`${name}.${String(member)}`); } });
  const names = ['service', 'protocol', 'readers', 'savedPurchases', 'lane', 'guard', 'gates', 'journal', 'page', 'clock', 'resuming'];
  const calls = ['runStepFrame', 'resumeStartStage', 'mapPurchaseView', 'outcomeOf', 'countsToday'];
  const driver = createPayDriver({ ...Object.fromEntries(names.map(name => [name, port(name)])), ...Object.fromEntries(calls.map(name => [name, () => { used.push([name]); throw new Error(name); }])) });
  assert.equal(STDIO_PURCHASE_ACTIVATION, 'held');
  await assert.rejects(driver.resume({ purchaseId: 'pur_0123456789abcdef' }), { code: 'funded_purchase_unavailable' });
  await assert.rejects(driver.resume({ purchaseId: 'x' }), { code: 'purchase_id_invalid' });
  assert.deepEqual(used, []);
});

test('adapter resume checks the ID and the purchase switch before reading the claim mark or journal', async () => {
  const used = [], base = unboundPurchasePorts();
  const journal = {
    ...base.journal,
    read() { used.push('journal.read'); throw new Error('journal.read'); },
    withLock() { used.push('journal.withLock'); throw new Error('journal.withLock'); },
    claimMark: {
      check() { used.push('journal.claimMark.check'); throw new Error('journal.claimMark.check'); },
      protect: guard => guard,
    },
  };
  const buyer = createBuyerAdapter({
    ...base,
    journal,
    async getListing() { used.push('getListing'); },
    page: { prepare() { used.push('page.prepare'); } },
    terminal: { acquire() { used.push('terminal.acquire'); } },
    guards: { effectsStopped: () => false, effectsStoppedReason: () => null },
    mode: 'keystore',
    clock: { now: () => 0 },
  });
  assert.equal(STDIO_PURCHASE_ACTIVATION, 'held');
  await assert.rejects(buyer.resume({ purchaseId: 'x' }), { code: 'purchase_id_invalid' });
  await assert.rejects(buyer.resume({ purchaseId: 'pur_0123456789abcdef' }), { code: 'funded_purchase_unavailable' });
  await assert.rejects(buyer.resume({ purchaseId: 'pur_0123456789abcdef', extra: true }), { code: 'purchase_id_invalid' });
  assert.deepEqual(used, []);
});
