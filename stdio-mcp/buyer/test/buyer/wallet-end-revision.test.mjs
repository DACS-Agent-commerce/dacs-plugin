import assert from 'node:assert/strict';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { hold } from '../helpers/wallet-end.mjs';

const { createWalletEnding } = await import('../../src/wallet-ending.mjs');

const saved = { entries: 1, checked: 1, cancelled: 1 };
const attempts = async world => (await world.journal.read()).settlementIntents.filter(row => row.stage === 'payment');
const saveOther = doc => { doc.entries.pur_aaaaaaaaaaaaaaaa = { agreementAnchor: 'failed', payment: 'failed' }; };

for (const stopped of [false, true]) {
  test(`an interrupted intent is checked after another purchase is saved ${stopped ? 'during a STOP restart' : 'before restart'}`, async t => {
    const { world, id, restart, repeat, check } = await hold(t);
    const settle = t.mock.method(Object.getPrototypeOf(world.ledger), 'settle');
    world.on('laneJournal.updateUnderOwner', async run => {
      const result = await run();
      if (world.journal.liveView().settlementIntents.some(row => row.stage === 'payment' && row.state === 'open')) {
        world.stop('stop');
        throw new Error('interrupted');
      }
      return result;
    });
    await repeat(world);
    await check(world, { ...saved, calls: 1 });
    const [intent] = await attempts(world);
    assert.equal(intent.state, 'open');

    let prior = world;
    const file = join(world.home, 'state', 'STOP');
    if (stopped) {
      writeFileSync(file, '', { mode: 0o600 });
      prior = await restart(world, { readbackEnding: (_, options) =>
        createWalletEnding({ ...options, stopped: () => existsSync(file) }) });
      assert.equal(prior.reconciliation.heldStep(id), 'unmatched-reservation');
      assert.deepEqual(await attempts(prior), [intent]);
      await check(prior, saved);
    }
    const updated = await prior.journal.update(saveOther);
    if (stopped) unlinkSync(file);
    assert.ok(updated.revision > intent.expectedRevision + 1);
    assert.equal(settle.mock.callCount(), 0);
    const next = await restart(prior);
    assert.deepEqual((await attempts(next)).map(row => row.state), ['closed-refused', 'done']);
    assert.equal((await repeat(next)).status, 'order_recorded_never_paid');
    await check(next, { ...saved, released: true });
    assert.equal(settle.mock.callCount(), 1);
    assert.equal(settle.mock.calls[0].arguments[1], intent.settlementId);
  });
}

test('a revision change after the wallet check retries the stale decision under the same owner', async t => {
  const { world, repeat, check } = await hold(t);
  const settle = t.mock.method(world.ledger, 'settle');
  const errors = [];
  let checks = 0;
  world.on('lane.settleStage', async (run, owner, request, read) => {
    if (!read) return run();
    try {
      return await run(owner, request, async () => {
        const records = await read();
        if (++checks === 1) await world.journal.updateUnderOwner(owner, saveOther);
        return records;
      });
    } catch (error) { errors.push(error.code); throw error; }
  });
  assert.equal((await repeat(world)).status, 'order_recorded_never_paid');
  assert.deepEqual(errors, ['purchase_settlement_stale_evidence']);
  assert.equal(checks, 2);
  assert.deepEqual((await attempts(world)).map(row => [row.state, row.code]), [
    ['closed-refused', 'purchase_settlement_stale_evidence'], ['done', undefined],
  ]);
  assert.equal(settle.mock.callCount(), 1);
  await check(world, { ...saved, calls: 1, released: true });
});
