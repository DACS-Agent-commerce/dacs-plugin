// Reopen both journals and the purchase store with the client's saved dispatch history.
import assert from 'node:assert/strict';
import test from 'node:test';
import { atDispatch, BOTH, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { assertBlocksNext, fileRecords, newHome, orderRecords, REAL } from '../helpers/unsent-anchor.mjs';

for (const withheld of [false, true]) {
  const state = withheld ? 'issued' : 'claimed';
  async function stoppedOrder(t, filed = false) {
    const home = newHome(t);
    const { world, id, saved, effects } = await runStart(t, { home, ...REAL, before(given) {
      if (filed) {
        atDispatch(given, async () => {
          await given.guard.startSending({ phase: 'confirmTx' });
          given.stop('kill');
        });
        return;
      }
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
    assert.deepEqual(sentOf(effects), { ...NOTHING, signatures: withheld && !filed ? 1 : 0 });
    if (filed) await fileRecords(world, id, ['p1:signed', 'p1:confirm-started', 'p1:confirm-withheld']);
    assert.deepEqual((await orderRecords(world)).map(row => row.state).sort(), withheld ? ['confirm-started', 'confirm-withheld', 'signed'] : []);
    const identity = world.durableJournal.journalId;
    assert.equal((await world.journal.read()).walletJournalId, identity);
    await world.close();
    return { home, id, saved, identity, filed };
  }
  async function restart(t, { home, id, saved, identity, filed }, n) {
    const refusals = [];
    const next = await createStartWorld(t, { home, ...REAL, startAt: START + n * HOUR, hooks: {
      async 'service.retireUnsentAgreementPlan'(run) {
        try { return await run(); }
        catch (error) { refusals.push(error.code); throw error; }
      },
    } });
    const result = await next.saved(id);
    assert.equal(next.durableJournal.journalId, identity);
    assert.equal(result.writeState, state);
    assert.deepEqual(refusals, withheld && !filed ? ['agreement_handoff_issued'] : []);
    if (!filed) {
      if (!withheld) assert.equal(next.count('service.cancel'), 0);
      assert.equal(next.count('service.retireUnsentAgreementPlan'), withheld ? 1 : 0);
      await assertBlocksNext(next, id);
    }
    assert.deepEqual(result.debits, saved.debits);
    assert.deepEqual(sentOf(next.effects()), NOTHING);
    const heldStep = next.reconciliation.heldStep(id), proofs = (await next.journal.read()).withheldOrders ?? [];
    await next.close();
    return { result, heldStep, proofs, filed };
  }
  function checkClosure({ result, heldStep, proofs, filed }, n) {
    assert.equal(result.approval1.closed, filed, `Order approval after restart ${n}`);
    assert.equal(result.slots['1:anchor-create'].closed, filed, `Order creation slot after restart ${n}`);
    assert.equal(heldStep, filed ? null : 'anchor-readback-unavailable');
    assert.equal(proofs.length, filed ? 1 : 0);
    if (filed) assert.equal(proofs[0].contested, false);
  }
  if (withheld) test('the first restart closes the withheld order approval on retirement and the second verifies it', async t => {
    const order = await stoppedOrder(t, true);
    checkClosure(await restart(t, order, 1), 1);
    checkClosure(await restart(t, order, 2), 2);
  });
  test(`a restart holds the ${withheld ? 'withheld order with its issued plan' : 'claimed order'} and keeps both original debits`, async t => {
    const order = await stoppedOrder(t);
    const first = await restart(t, order, 1);
    const second = await restart(t, order, 2);
    // Check the state after two restarts first, then the snapshot from the same journal after one.
    checkClosure(second, 2);
    checkClosure(first, 1);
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
