// Reopen both journals and the purchase store with the client's saved dispatch history.
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOTH, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { newHome, orderRecords, REAL } from '../helpers/unsent-anchor.mjs';

for (const withheld of [false, true]) {
  const state = withheld ? 'issued' : 'claimed';
  test(`a restart closes the ${withheld ? 'withheld' : 'claimed'} order and keeps both original debits`, async t => {
    const home = newHome(t);
    const { world, id, saved, effects } = await runStart(t, { home, ...REAL, before(given) {
      if (withheld) {
        // Exercise an issued slot with the client's own refusal before transport.
        const { appendUnderLock } = given.durableJournal;
        given.durableJournal.appendUnderLock = async (lane, key, record) => {
          const result = await appendUnderLock(lane, key, record);
          if (record.state === 'confirm-started') {
            await given.guard.startSending({ phase: 'confirmTx' });
            given.stop('kill');
          }
          return result;
        };
        return;
      }
      given.on('guard.claimPreparedWrite', async run => {
        const answer = await run();
        given.stop('kill');
        return answer;
      });
    } });
    assert.equal(saved.writeState, state);
    assert.equal(saved.approval1.closed, false);
    assert.deepEqual(saved.held, BOTH);
    assert.deepEqual(sentOf(effects), { ...NOTHING, signatures: withheld ? 1 : 0 });
    assert.deepEqual((await orderRecords(world)).map(row => row.state).sort(), withheld ? ['confirm-started', 'confirm-withheld', 'signed'] : []);
    const identity = world.durableJournal.journalId;
    assert.equal((await world.journal.read()).walletJournalId, identity);
    await world.close();
    for (const n of [1, 2]) {
      const next = await createStartWorld(t, { home, ...REAL, startAt: START + n * HOUR });
      const result = await next.saved(id);
      assert.equal(next.durableJournal.journalId, identity);
      assert.equal(result.writeState, withheld ? 'issued' : 'unsent');
      assert.equal(result.approval1.closed, true, `Order approval is closed after restart ${n}`);
      assert.equal(result.slots['1:anchor-create'].closed, true, `Order creation slot is closed after restart ${n}`);
      assert.equal(next.reconciliation.heldStep(id), null);
      assert.deepEqual(result.debits, saved.debits);
      assert.deepEqual(sentOf(next.effects()), NOTHING);
      const proofs = (await next.journal.read()).withheldOrders ?? [];
      assert.equal(proofs.length, withheld ? 1 : 0);
      if (withheld) assert.equal(proofs[0].contested, false);
      await next.close();
    }
  });
}

test('an unknown confirmation keeps the wallet held after restart', async t => {
  const home = newHome(t);
  const { world, id, saved } = await runStart(t, { home, ...REAL, before(given) {
    given.on('guard.startSending', async (run, request) => {
      const answer = await run();
      if (request.phase === 'confirmTx') given.stop('kill');
      return answer;
    });
  } });
  assert.equal(saved.writeState, 'issued');
  assert.equal(world.readers.operation(id).status, 'agreement_pending');
  assert.deepEqual(sentOf(world.effects()), { ...NOTHING, signatures: 1 });
  assert.deepEqual(saved.held, BOTH);
  assert.ok((await orderRecords(world)).some(row => row.state === 'confirm-unknown'));
  await world.close();
  const next = await createStartWorld(t, { home, ...REAL, startAt: START + HOUR });
  assert.equal(next.reconciliation.heldStep(id), 'anchor-readback-unavailable');
  const reopened = await next.saved(id);
  assert.deepEqual(reopened.held, BOTH);
  assert.deepEqual(reopened.debits, saved.debits);
  assert.equal(reopened.writeState, 'issued');
  assert.deepEqual(sentOf(next.effects()), NOTHING);
});
