import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createAnchoredTemplate, createPayWorld, DAY, openFromTemplate } from './pay-world.mjs';
import { doubles } from './purchase-doubles.mjs';

let template;
export async function hold(t, { beforePay, expectedCode = 'agreement_unverified', ...options } = {}) {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), { keyless: true, ...options });
  const { id, operation } = anchored, agreement = doubles.agreements.get(operation.terms.protocol.jobId);
  world.on('service.nativePaymentLane', async run => {
    const { hash } = agreement;
    agreement.hash = 'e'.repeat(64);
    try { return await run(); } finally { agreement.hash = hash; }
  });
  beforePay?.(world);
  const result = await world.pay(anchored);
  world.on('service.nativePaymentLane');
  assert.equal(result.value?.outcome.code, expectedCode, result.error?.stack);
  const refusal = world.readers.history(id).findLast(row => row.type === 'commitment_recheck_refused');
  assert.deepEqual(refusal.data, { stage: 'wallet-native-lane-read', reason: 'agreement_unverified' });
  const { debits } = await world.saved(id);
  const day = debits[0].day;
  const total = row => Object.values(row.parts).reduce((sum, amount) => sum + BigInt(amount), 0n);
  const restart = async (before = world, more = {}) => {
    await before.close();
    return createPayWorld(t, { home: world.home, startAt: before.clock.now() + 100, allowAnchorHold: true, keyless: true, ...more });
  };
  const repeat = buyer => buyer.buyer.resume({ purchaseId: id });
  async function check(buyer, { calls = 0, entries = 0, checked = 0, cancelled = 0, released = false } = {}) {
    const { confirms, signatures, broadcasts } = buyer.effects(), saved = await buyer.saved(id);
    assert.deepEqual([signatures, confirms, broadcasts, buyer.count('service.cancel')], [0, 0, 0, calls]);
    const rows = await buyer.durableJournal.entries();
    const own = rows.flatMap(([, value]) => value.transfers ?? []).filter(row => row.operationId === id);
    const count = type => buyer.history(id).filter(event => event === type).length;
    assert.deepEqual([own.length, count('payment_close_checked'), count('cancelled')], [entries, checked, cancelled]);
    assert.deepEqual(saved.held, released ? ['anchor'] : ['anchor', 'payment']);
    assert.equal(saved.debits.length, 2);
    const { days, keyedReservations } = JSON.parse(readFileSync(buyer.ledgerFile, 'utf8'));
    assert.equal(new Set(keyedReservations.filter(row => row.day === day).map(row => row.purchaseId)).size, 1);
    const expected = debits.filter(row => !released || row.stage === 'anchor').reduce((sum, row) => sum + total(row), 0n);
    assert.equal(BigInt(days[day]), expected);
    for (const prior of debits) {
      const row = saved.debits.find(item => item.stage === prior.stage), free = released && row.stage === 'payment';
      assert.equal(row.day, day);
      assert.equal(row.settlements.length, Number(free));
      if (!free) assert.deepEqual(row, prior);
      else assert.ok(Object.values(row.remaining).every(amount => BigInt(amount) === 0n));
    }
  }
  await check(world);
  world.advance(Math.max(DAY, Date.parse(operation.expiresAt) - world.clock.now() + 1));
  return { world, id, restart, repeat, check };
}
