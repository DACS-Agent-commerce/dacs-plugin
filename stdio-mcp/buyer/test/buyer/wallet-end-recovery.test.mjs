import assert from 'node:assert/strict';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';

const { withSettlementHistory } = await import('../../src/reconcile.mjs');
const committed = { entries: 1, checked: 1, cancelled: 1 };
const stageOf = async world => (await world.journal.read()).settlementIntents.findLast(row => row.stage === 'payment')?.state;
function changeProof(world, id) {
  const update = world.db.prepare("UPDATE operation_events SET data = ? WHERE operation_id = ? AND type = 'payment_close_checked'");
  const { data } = world.readers.history(id).find(row => row.type === 'payment_close_checked');
  update.run(JSON.stringify({ ...data, nonceFence: data.nonceFence + 1 }), id);
  return buyer => buyer.db.prepare("UPDATE operation_events SET data = ? WHERE operation_id = ? AND type = 'payment_close_checked'").run(JSON.stringify(data), id);
}

function replay(world, id, assertedAt) {
  const { settlementEvidence, journal, lane } = world, stage = 'payment';
  return journal.withLock(owner => withSettlementHistory(settlementEvidence, owner, id, stage, async ({ readChecked }) => {
    const { settlementIntents, reservations } = journal.liveView();
    const { key, settlementId } = settlementIntents.find(row => row.stage === stage);
    const binding = { purchaseId: id, stage, ...reservations.find(row => row.key === key).binding };
    const evidence = settlementEvidence.acceptRevocation(binding, { records: await readChecked() });
    const retained = { priceOs: 0n, networkFeeOs: 0n, storageFeeOs: 0n };
    return lane.resolveMismatch(owner, { kind: 'replay-settlement', purchaseId: id,
      proof: { operatorId: 'test', assertedAt, key, stage, settlementId, retained, evidence } });
  }));
}

for (const missing of [false, true]) test(`the checked fence is read again after saving the intent with the debit ${missing ? 'unavailable' : 'present'}`, async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  let restore;
  world.on('laneJournal.updateUnderOwner', async run => {
    const result = await run();
    if (!restore && world.journal.liveView().settlementIntents.some(row => row.stage === 'payment')) {
      restore = changeProof(world, id);
      if (missing) t.mock.method(world.ledger, 'keyed', () => undefined);
    }
    return result;
  });
  await repeat(world);
  assert.ok(restore);
  await check(world, { ...committed, calls: 1 });
  assert.equal(await stageOf(world), missing ? 'open' : 'closed-refused');
  const next = await restart();
  await check(next, committed);
  assert.equal(next.reconciliation.heldStep(id), 'unmatched-reservation');
  const at = new Date(next.clock.now()).toISOString();
  await assert.rejects(replay(next, id, at), /wallet_close_unproven/);
  await check(next, committed);
  restore(next);
  if (missing) {
    await replay(next, id, at);
    await replay(next, id, at);
  } else {
    await repeat(next);
    await repeat(next);
  }
  await check(next, { ...committed, released: true });
  assert.equal(await stageOf(next), 'done');
  await check(await restart(next), { ...committed, released: true });
});

test('a debit already returned needs the closing proof to mark its saved intent done', async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  world.on('laneJournal.updateUnderOwner', run => {
    if (world.ledger.keyedAll().some(row => row.stage === 'payment' && row.released)) throw new Error('interrupted');
    return run();
  });
  await repeat(world);
  await check(world, { ...committed, calls: 1, released: true });
  assert.equal(await stageOf(world), 'open');
  const restore = changeProof(world, id);
  const next = await restart();
  await check(next, { ...committed, released: true });
  assert.equal(await stageOf(next), 'open');
  restore(next);
  const final = await restart(next);
  await check(final, { ...committed, released: true });
  assert.equal(await stageOf(final), 'done');
});

test('restart completes the local entry after a committed cancellation', async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  for (const journal of ['journal', 'readJournal']) world.on(journal + '.updateUnderOwner', () => { throw new Error('interrupted'); });
  await repeat(world);
  await check(world, { ...committed, calls: 1 });
  assert.equal((await world.saved(id)).entry.payment, 'approved');
  const next = await restart();
  assert.equal((await next.saved(id)).entry.payment, 'failed');
  await repeat(next);
  await check(next, { ...committed, released: true });
});
