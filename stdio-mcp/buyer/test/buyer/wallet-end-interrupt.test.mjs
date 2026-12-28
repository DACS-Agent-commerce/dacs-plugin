import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';

const saved = { calls: 1, entries: 1, checked: 1, cancelled: 1 };
const intents = async world => (await world.journal.read()).settlementIntents.filter(row => row.stage === 'payment');

for (const point of ['intent', 'effect history', 'purchase journal', 'source journal', 'final check', 'read error']) {
  test(`an interruption at the ${point} keeps the debit for a fresh wallet proof`, async t => {
    const { world, id, restart, repeat, check } = await hold(t);
    let interrupted = false;
    function interrupt(at) {
      if (point !== at || interrupted) return;
      interrupted = true;
      if (at === 'read error') throw new Error('unavailable');
      world.stop('stop');
    }
    world.on('laneJournal.updateUnderOwner', async run => {
      const result = await run();
      if (world.journal.liveView().settlementIntents.some(row => row.stage === 'payment' && row.state === 'open')) {
        interrupt('intent');
        world.on('walletEnding.verify', async (verify, scope, records) => {
          interrupt('effect history');
          const journal = { ...scope.journal, async read() {
            const snapshot = await scope.journal.read();
            interrupt('purchase journal');
            interrupt('read error');
            return snapshot;
          } };
          const current = await verify({ ...scope, journal }, records);
          interrupt('source journal');
          return current;
        });
      }
      return result;
    });
    world.on('lane.settleStage', (run, owner, request, read) => !read ? run() : run(owner, request, async () => {
      const records = await read();
      interrupt('final check');
      return records;
    }));
    await repeat(world);
    assert.ok(interrupted);
    await check(world, saved);
    const [attempt] = await intents(world);
    assert.deepEqual([attempt.state, attempt.code], ['closed-refused', 'purchase_budget_reconciliation_required']);
    world.stop(null);
    const reads = world.count('walletEnding.verify');
    await world.journal.withLock(owner => world.reconciliation.run(owner, { purchaseId: id }));
    assert.ok(world.count('walletEnding.verify') > reads);
    await check(world, { ...saved, released: true });
    assert.deepEqual((await intents(world)).map(row => row.state), ['closed-refused', 'done']);
    const next = await restart();
    await check(next, { ...saved, calls: 0, released: true });
    assert.equal((await repeat(next)).status, 'order_recorded_never_paid');
    await check(next, { ...saved, calls: 0, released: true });
  });
}

test('a fresh owner checks the original payment before retiring an interrupted intent', async t => {
  const { world, id, restart, repeat, check } = await hold(t);
  let lost = false;
  world.on('laneJournal.updateUnderOwner', async run => {
    const result = await run();
    if (!lost && world.journal.liveView().settlementIntents.some(row => row.stage === 'payment')) {
      unlinkSync(world.keystorePath + '.purchase-lock');
      lost = world.journal.isLockLost();
    }
    return result;
  });
  await repeat(world);
  assert.ok(lost);
  await check(world, saved);
  assert.equal((await intents(world))[0].state, 'open');

  const pending = await restart(world, { readbackEnding: ending => ({
    ...ending, verify() { throw new Error('unavailable'); },
  }) });
  await check(pending, { ...saved, calls: 0 });
  assert.equal(pending.reconciliation.heldStep(id), 'unmatched-reservation');
  assert.equal((await intents(pending))[0].state, 'open');
  const next = await restart(pending);
  assert.deepEqual((await intents(next)).map(row => [row.state, row.code]), [
    ['closed-refused', 'purchase_budget_reconciliation_required'], ['done', undefined],
  ]);
  assert.equal((await repeat(next)).status, 'order_recorded_never_paid');
  await check(next, { ...saved, calls: 0, released: true });
});
