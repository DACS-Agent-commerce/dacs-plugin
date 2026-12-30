// Missing cases from card P49c1ac: rows 20, 21, and 22(b).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { atWalletRecord, createPayBarrierTemplate, createPayBarrierWorld, MARKERS, openPayBarrierFromTemplate, settle } from '../helpers/pay-barrier-world.mjs';
import { createAnchoredTemplate, createPayWorld, DAY, DEM, openFromTemplate, START } from '../helpers/pay-world.mjs';

let barrierTpl = null;
let anchoredTpl = null;
const getBarrierTpl = () => (barrierTpl ??= createPayBarrierTemplate());
const getAnchoredTpl = t => (anchoredTpl ??= createAnchoredTemplate(t));

const MIDNIGHT = Math.ceil(START / DAY) * DAY;

function ledgerSummary(world) {
  const rows = world.ledger.keyedAll();
  const byDay = {};
  for (const row of rows) {
    if (!row || row.released) continue;
    const day = row.day;
    byDay[day] ??= { total: 0n, purchases: new Set() };
    byDay[day].purchases.add(row.purchaseId);
    for (const value of Object.values(row.remaining ?? row.parts ?? {})) byDay[day].total += BigInt(value);
  }
  return {
    active: Object.fromEntries(
      Object.entries(byDay).sort().map(([day, { total, purchases }]) => [day, { total: String(total), count: purchases.size }]),
    ),
  };
}

test('P49c1ac row 20: a held payment counts once against the daily limit across restart, readback, and purchase-ID buy', async t => {
  for (const [label, from, question] of [
    ['held before the authority read', 'signed', 1],
    ['held at the last check', 'dispatch-started', 1],
  ]) {
    await t.test(label, async t => {
      let asked = null;
      let isDone = false;
      let refWorld = null;
      const { world, anchored } = await openPayBarrierFromTemplate(t, await getBarrierTpl(), {
        wrapStopped(base) {
          return () => {
            if (asked !== null) asked++;
            if (!isDone && asked === question) {
              isDone = true;
              refWorld.raise(MARKERS.STOP);
            }
            return base();
          };
        },
      });
      refWorld = world;
      atWalletRecord(t.mock, 'native', from, () => { asked = 0; });

      const id = anchored.id;
      const res = await world.pay(anchored);
      assert.equal(isDone, true, 'STOP raised at the target wallet step');
      assert.equal(res.code, null);
      assert.notEqual(res.value?.status, 'settled_verified');
      const before = ledgerSummary(world);
      const countBefore = Object.values(before.active).reduce((sum, entry) => sum + entry.count, 0);
      assert.equal(countBefore, 1, JSON.stringify(before));
      await world.close();

      // Restart on the same files, clear STOP, read back, and buy by purchase ID.
      const reopened = await createPayBarrierWorld(t, { home: world.home, allowAnchorHold: true });
      reopened.clear(MARKERS.STOP);
      const sigsBefore = reopened.sigs.transactions;
      const broadcastsBefore = reopened.node.broadcasts;

      const statusView = await settle(reopened.buyer.status(id));
      assert.equal(statusView.code, null);
      assert.deepEqual(ledgerSummary(reopened), before, 'status read keeps day debit and count unchanged');

      const again = await settle(reopened.payDriver.resume({ purchaseId: id }));
      assert.equal(again.code, null);
      assert.notEqual(again.value?.status, 'settled_verified');
      assert.deepEqual(ledgerSummary(reopened), before, 'purchase-ID resume keeps day debit and count unchanged');
      assert.equal(reopened.sigs.transactions, sigsBefore);
      assert.equal(reopened.node.broadcasts, broadcastsBefore);
      await reopened.close();
    });
  }
});

test('P49c1ac row 21: a purchase ended and freed before payment handoff is never brought back across resume, repeat buy, and restart', async t => {
  const { world, anchored } = await openFromTemplate(t, await getAnchoredTpl(t), { answer: () => 'deny' });
  const id = anchored.id;
  // End the purchase before any payment handoff by declining Approval 2.
  const ended = await world.pay(anchored);
  assert.equal(ended.code, null);
  assert.equal(ended.value.status, 'order_recorded_never_paid');
  const savedAfterEnd = await world.saved(id);
  const ledgerBefore = readFileSync(world.ledgerFile, 'utf8');
  const sigsBefore = world.effects().signatures;
  const broadcastsBefore = world.node.broadcasts;

  // Resume and repeated buy in the same process.
  const resumed = await settle(world.payDriver.resume({ purchaseId: id }));
  assert.equal(resumed.code, null);
  assert.equal(resumed.value.status, 'order_recorded_never_paid');
  assert.equal(world.effects().signatures, sigsBefore);
  assert.equal(world.node.broadcasts, broadcastsBefore);
  assert.equal(readFileSync(world.ledgerFile, 'utf8'), ledgerBefore);

  // Restart on the same files.
  await world.close();
  const next = await createPayWorld(t, { home: world.home, startAt: START + 120_000, allowAnchorHold: true });
  const afterRestart = await settle(next.payDriver.resume({ purchaseId: id }));
  assert.equal(afterRestart.code, null);
  assert.equal(afterRestart.value.status, 'order_recorded_never_paid');
  assert.equal(next.effects().signatures, 0);
  assert.equal(next.node.broadcasts, 0);
  assert.equal(readFileSync(next.ledgerFile, 'utf8'), ledgerBefore);
  assert.deepEqual((await next.saved(id)).entry, savedAfterEnd.entry);
});

test('P49c1ac row 22(b): midnight between recorded Approval 2 and coverage check lets one resume pay on the new day if it fits, or refuses without signing if it has no room', async t => {
  const oldDay = new Date(MIDNIGHT - 60_000).toISOString().slice(0, 10);
  const newDay = new Date(MIDNIGHT + 60_000).toISOString().slice(0, 10);

  await t.test('new day has room: resume pays once and counts on the new day', async t => {
    const world = await createPayWorld(t, { startAt: MIDNIGHT - 60_000 });
    const anchored = await world.startAnchored();
    const id = anchored.id;
    let moved = false;
    world.on('guard.recordApproval2', async run => {
      const out = await run();
      if (!moved) {
        moved = true;
        world.advance(120_000);
      }
      return out;
    });

    const sigsBefore = world.effects().signatures;
    const broadcastsBefore = world.node.broadcasts;
    const first = await world.pay(anchored);
    assert.equal(moved, true, 'clock crossed midnight right after Approval 2 was recorded');
    assert.equal(first.code, null, first.message);
    assert.equal(first.value.outcome?.cause ?? first.value.outcome?.code, 'purchase_reservation_day_changed', JSON.stringify(first.value));
    assert.equal(world.effects().signatures - sigsBefore, 0);
    assert.equal(world.node.broadcasts - broadcastsBefore, 0);

    // DECIDED: the saved approval stands for the exact payment; one resume goes on and counts on the new day.
    const resumed = await settle(world.payDriver.resume({ purchaseId: id }));
    assert.equal(resumed.code, null, resumed.message);
    assert.equal(resumed.value.status, 'settled_verified', JSON.stringify(resumed.value));
    assert.equal(world.effects().signatures - sigsBefore, 1);
    assert.equal(world.node.broadcasts - broadcastsBefore, 1);
    const { active } = ledgerSummary(world);
    assert.equal(active[oldDay], undefined, `old day must have no active debit: ${JSON.stringify(active)}`);
    assert.equal(active[newDay]?.count, 1, `new day must count the one purchase: ${JSON.stringify(active)}`);
  });

  await t.test('new day has no room: resume refuses without a signature or payment', async t => {
    const world = await createPayWorld(t, { startAt: MIDNIGHT - 60_000 });
    const anchored = await world.startAnchored();
    const id = anchored.id;
    let moved = false;
    world.on('guard.recordApproval2', async run => {
      const out = await run();
      if (!moved) {
        moved = true;
        world.advance(120_000);
      }
      return out;
    });

    const sigsBefore = world.effects().signatures;
    const broadcastsBefore = world.node.broadcasts;
    const first = await world.pay(anchored);
    assert.equal(moved, true, 'clock crossed midnight right after Approval 2 was recorded');
    assert.equal(first.code, null, first.message);
    assert.equal(first.value.outcome?.cause ?? first.value.outcome?.code, 'purchase_reservation_day_changed', JSON.stringify(first.value));
    assert.equal(world.effects().signatures - sigsBefore, 0);
    assert.equal(world.node.broadcasts - broadcastsBefore, 0);

    world.ledger.reserve({ priceOs: 1000n * DEM, networkFeeOs: 0n, storageFeeOs: 0n }, 'other');
    const resumed = await settle(world.payDriver.resume({ purchaseId: id }));
    assert.equal(resumed.code, null, resumed.message);
    assert.notEqual(resumed.value.status, 'settled_verified', JSON.stringify(resumed.value));
    assert.equal(resumed.value.outcome?.cause ?? resumed.value.outcome?.code, 'purchase_budget_cap_exceeded', JSON.stringify(resumed.value));
    assert.equal(world.effects().signatures - sigsBefore, 0);
    assert.equal(world.node.broadcasts - broadcastsBefore, 0);
  });
});
