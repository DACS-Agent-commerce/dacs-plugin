import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { BOTH, coded, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { doubles } from '../helpers/purchase-doubles.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { appendRecord, assertBlocksNext, assertBuysNext, assertClientClaim, buyNext, FAULTS, fileRecords, newHome, orderRecords, REAL, released, standing, unlockKilled } from '../helpers/unsent-anchor.mjs';

const slot = '1:anchor-create';

async function ended(t, cut, status, { clientClaim = false } = {}) {
  const home = newHome(t);
  const { world, id, saved } = await runStart(t, { home, ...REAL, before(w) {
    if (clientClaim) {
      // The client saves the CREATE claim before asking the wallet for the signed bytes.
      w.on('bridgeWallet.request', () => { w.stop('kill'); throw coded('writes_stopped'); });
    } else if (cut === 'claimed') {
      w.on('guard.claimPreparedWrite', async run => {
        const result = await run();
        w.stop('kill');
        return result;
      });
    } else if (cut === 'unknown') {
      w.on('guard.startSending', async (run, { phase }) => {
        const result = await run();
        if (phase === 'confirmTx') w.stop('kill');
        return result;
      });
    } else {
      const { appendUnderLock } = w.durableJournal;
      w.durableJournal.appendUnderLock = async (lane, key, record) => {
        const result = await appendUnderLock(lane, key, record);
        if (cut === 'signed' && record.kind === 'create' && record.state === 'signed') {
          w.stop('kill');
          throw new Error('signed record saved');
        }
        if (cut === 'withheld' && record.state === 'confirm-started') {
          await w.guard.startSending({ phase: 'confirmTx' });
          w.stop('kill');
        }
        return result;
      };
    }
  } });
  assert.equal(saved.writeState, ['claimed', 'signed'].includes(cut) ? 'claimed' : 'issued');
  assert.equal(saved.approval1.closed, false);
  assert.deepEqual(saved.held, BOTH);
  const rows = (await orderRecords(world)).map(row => row.state).sort();
  assert.deepEqual(rows, cut === 'claimed' ? [] : cut === 'signed' ? ['signed'] : ['confirm-started', 'confirm-' + cut, 'signed']);
  await world.close();
  const next = await createStartWorld(t, { home, ...REAL, skipReconcileRun: true, startAt: START + (status === 'expired' ? HOUR : 1000) });
  const request = { accountId: next.accountId, operationId: id };
  if (status === 'expired') await assert.rejects(next.service.cancel(request), { code: 'invalid_state' });
  else await next.service.cancel(request);
  assert.equal(next.readers.operation(id).status, status);
  const stages = (await next.durableJournal.entries()).map(([, row]) => row?.stage).filter(Boolean);
  assert.deepEqual(stages.sort(), clientClaim ? ['handoff-issued'] : cut === 'claimed' ? ['prepared'] : ['handoff-issued', 'key-called']);
  if (clientClaim) assertClientClaim(next, id);
  assert.deepEqual(sentOf(world.effects()), { ...NOTHING, signatures: cut === 'claimed' ? 0 : 1 });
  await next.close();
  return { home, id, saved };
}

for (const [cut, status] of [['claimed', 'cancelled'], ['unknown', 'expired'], ['signed', 'cancelled'], ['withheld', 'cancelled']]) {
  test(`an ended ${cut} order keeps its saved amounts through two restarts`, async t => {
    const { home, id, saved } = await ended(t, cut, status);
    for (const n of [1, 2]) {
      const refusals = [];
      const w = await createStartWorld(t, { home, ...REAL, startAt: START + n * HOUR, hooks: {
        async 'service.retireUnsentAgreementPlan'(run) {
          try { return await run(); }
          catch (error) { refusals.push(error.code); throw error; }
        },
      } });
      const now = await w.saved(id);
      const view = await w.buyer.status(id);
      if (saved.writeState === 'issued') assert.deepEqual(refusals, ['agreement_handoff_issued']);
      assert.deepEqual(now.debits, saved.debits);
      assert.equal(now.writeState, saved.writeState);
      assert.equal(now.approval1.closed, false);
      assert.equal(now.slots[slot].closed, false);
      assert.equal(w.reconciliation.heldStep(id), 'anchor-readback-unavailable');
      assert.deepEqual(sentOf(w.effects()), NOTHING);
      const answer = await buyNext(w);
      assert.equal(answer.code, 'purchase_wallet_blocked');
      assert.deepEqual(answer.sent, NOTHING);
      assert.equal((await w.saved(id)).approval1.closed, false);
      const resumed = await w.buyer.resume({ purchaseId: id });
      for (const shown of [view, resumed]) {
        assert.match(shown.message, /unknown/);
        assert.match(shown.message, /seller was not paid/);
        assert.match(shown.message, /another wallet/);
      }
      assert.deepEqual((await w.saved(id)).debits, saved.debits);
      assert.equal((await w.saved(id)).approval1.closed, false);
      assert.deepEqual(sentOf(w.effects()), NOTHING);
      await w.close();
    }
  });
}

test('a saved retirement lets a different Listing finish closing the order before starting', async t => {
  let interrupted = false;
  const { world, id, saved } = await runStart(t, { ...REAL, before(w) {
    FAULTS.connection(w);
    w.on('service.retireUnsentAgreementPlan', async run => {
      const result = await run();
      assert.deepEqual(result, { retired: true });
      interrupted = true;
      throw new Error('answer unavailable');
    });
  } });
  assert.equal(interrupted, true);
  assert.equal(saved.writeState, 'unsent');
  assert.equal(saved.approval1.closed, false);
  assert.deepEqual(saved.held, BOTH);
  assert.deepEqual(sentOf(world.effects()), NOTHING);
  world.on('service.retireUnsentAgreementPlan', () => undefined);
  const held = await buyNext(world);
  assert.equal(held.code, 'purchase_wallet_blocked');
  assert.deepEqual(held.sent, NOTHING);
  assert.equal((await world.saved(id)).approval1.closed, false);
  world.on('service.retireUnsentAgreementPlan', null);
  const next = await buyNext(world);
  assert.equal(next.code, null, next.message);
  assert.deepEqual(next.sent, { signatures: 1, confirms: 1, broadcasts: 1 });
  assert.deepEqual(await standing(world, id), released());
  assert.deepEqual((await world.saved(id)).debits, saved.debits);
  assert.deepEqual(world.node.included.map(({ signed }) => signed.content.data[1].data.jobId), [world.newest().terms.protocol.jobId]);
});

test('one owner finishes the saved retirement after a process exits between saves', async t => {
  const home = newHome(t);
  const killed = await startChild(t, { home, ...REAL, fault: 'connection', killAt: { name: 'service.retireUnsentAgreementPlan', when: 'after' } }).ended;
  assert.equal(killed.signal, 'SIGKILL', killed.log);
  await unlockKilled(home);
  const writer = await createStartWorld(t, { home, ...REAL, skipReconcileRun: true });
  await fileRecords(writer, writer.newest().id, ['p:signed', 'p:signed-held']);
  await writer.close();
  const open = { home, ...REAL, startAt: START + HOUR, openOnly: true };
  const first = startChild(t, { ...open, holdAt: { name: 'saves.updateApprovals' } });
  await first.held;
  const second = await startChild(t, open).ended;
  assert.match(second.log, /journal_locked/);
  first.go();
  const result = await first.ended;
  assert.equal(result.code, 0, result.log);
  const { id, stands, effects } = result.result;
  assert.deepEqual(stands, released());
  assert.deepEqual(sentOf(effects), NOTHING);
  let before;
  for (const n of [2, 3]) {
    const next = await createStartWorld(t, { home, ...REAL, startAt: START + n * HOUR });
    assert.deepEqual(await standing(next, id), released());
    const saved = await next.saved(id);
    assert.deepEqual(saved, before ?? saved);
    before = saved;
    assert.equal(next.count('saves.updateApprovals'), 0);
    assert.deepEqual(sentOf(next.effects()), NOTHING);
    if (n === 3) await assertBuysNext(next, id);
    await next.close();
  }
});

test('a signed order with an unknown confirmation keeps its plan after cancellation', async t => {
  const home = newHome(t);
  const { world, id, operation, saved } = await runStart(t, { home, ...REAL, before: FAULTS.signed });
  const stages = (await world.durableJournal.entries()).map(([, row]) => row?.stage).filter(Boolean);
  assert.deepEqual(stages.sort(), ['handoff-issued', 'key-called']);
  assert.deepEqual((await orderRecords(world)).map(row => row.state).sort(), ['confirm-started', 'confirm-unknown', 'signed']);
  assert.deepEqual(sentOf(world.effects()), { ...NOTHING, signatures: 1 });
  assert.equal(operation.status, 'cancelled');
  assert.equal(saved.writeState, 'unsent');
  assert.equal(saved.approval1.closed, false);
  assert.deepEqual(saved.held, BOTH);
  await world.close();
  const next = await createStartWorld(t, { home, ...REAL, startAt: START + HOUR });
  assert.deepEqual((await next.saved(id)).debits, saved.debits);
  assert.equal((await buyNext(next)).code, 'purchase_wallet_blocked');
  assert.deepEqual(sentOf(next.effects()), NOTHING);
});

test('the client saves an authenticated commitment rejection after the order receipt', async t => {
  const put = doubles.agreements.set.bind(doubles.agreements);
  t.mock.method(doubles.agreements, 'set', (key, record) => {
    record.commitment = { status: 'rejected', authenticated: true, reason: 'commitment declined' };
    return put(key, record);
  });
  const home = newHome(t);
  const { world, id, operation, saved } = await runStart(t, { home, ...REAL });
  assert.equal(operation.status, 'agreement_rejected');
  assert.ok(operation.state.protocol.agreement.anchorReceipt);
  assert.equal(saved.writeState, 'issued');
  assert.equal(saved.entry.agreementAnchor, 'done');
  assert.equal(saved.approval1.closed, true);
  assert.equal(saved.slots['2:payment'], undefined);
  assert.deepEqual(saved.held, BOTH);
  await world.close();
  const next = await createStartWorld(t, { home, ...REAL, startAt: START + HOUR });
  assert.deepEqual((await next.saved(id)).debits, saved.debits);
  assert.deepEqual(sentOf(next.effects()), NOTHING);
});

test('an earlier journal and an unreadable journal leave the saved claim held', async t => {
  const home = newHome(t);
  let earlier;
  const { world, id, saved } = await runStart(t, { home, ...REAL, before(w) {
    w.on('guard.startSending', async (run, { phase }) => {
      if (phase === 'confirmTx') earlier = readFileSync(w.journalFile);
      const result = await run();
      if (phase === 'confirmTx') w.stop('kill');
      return result;
    });
  } });
  assert.equal(saved.writeState, 'issued');
  assert.equal(JSON.parse(earlier).useIntents[id][slot].writeState, 'claimed');
  await world.close();
  const client = await createStartWorld(t, { home, ...REAL, skipReconcileRun: true });
  await client.service.cancel({ accountId: client.accountId, operationId: id });
  assert.equal(client.readers.operation(id).status, 'cancelled');
  await client.close();
  writeFileSync(world.journalFile, '{');
  await assert.rejects(client.journal.open(), { code: 'purchase_journal_unreadable' });
  assert.equal(readFileSync(world.journalFile, 'utf8'), '{');
  writeFileSync(world.journalFile, earlier);
  const next = await createStartWorld(t, { home, ...REAL, startAt: START + HOUR });
  assert.ok((await orderRecords(next)).some(row => row.state === 'confirm-unknown'));
  assert.equal((await buyNext(next)).code, 'purchase_wallet_blocked');
  assert.deepEqual(sentOf(next.effects()), NOTHING);
  const held = await next.saved(id);
  assert.equal(held.writeState, 'claimed');
  assert.equal(held.approval1.closed, false);
  assert.deepEqual(held.debits, saved.debits);
  assert.equal(next.count('service.retireUnsentAgreementPlan'), 0);
});

for (const repeat of ['purchase ID', 'different Listing']) {
  test(`an ended claim uses its saved wallet decision on a repeat by ${repeat}`, async t => {
    const { home, id, saved } = await ended(t, 'claimed', 'cancelled', { clientClaim: true });
    const w = await createStartWorld(t, { home, ...REAL, startAt: START + HOUR });
    await fileRecords(w, id, ['a:signed']);
    const held = await w.buyer.resume({ purchaseId: id });
    assert.match(held.message, /not known whether its order record was sent/);
    assert.match(held.message, /wallet stays blocked/);
    assert.match(held.message, /dacs_buy with its purchase ID/);
    await assertBlocksNext(w, id);
    assert.deepEqual(w.pages, []);
    assert.deepEqual(sentOf(w.effects()), NOTHING);
    assert.equal(w.count('service.retireUnsentAgreementPlan'), 0);
    const before = await w.saved(id);
    assert.deepEqual([before.writeState, before.approval1.closed, before.debits], ['claimed', false, saved.debits]);
    const [signed] = await orderRecords(w);
    const { bytes, ...record } = signed;
    assert.ok(bytes);
    await appendRecord(w, { ...record, state: 'signed-held' });
    // The pass stopped before dispatch, but the client never saw a key call for these bytes.
    let refusal;
    w.on('service.retireUnsentAgreementPlan', async run => {
      try { return await run(); }
      catch (error) { refusal = error.code; throw error; }
    });
    if (repeat === 'purchase ID') {
      const shown = await w.buyer.resume({ purchaseId: id });
      assert.match(shown.message, /was not sent to the network/);
      assert.match(shown.message, /wallet stays blocked until the client closes the order plan/);
    } else {
      await assertBlocksNext(w, id);
    }
    assert.equal(refusal, 'agreement_signed_record_present');
    assert.equal(w.count('service.retireUnsentAgreementPlan'), 1);
    assert.deepEqual(await standing(w, id), {
      status: 'cancelled', writeState: 'unsent', isClosed: false, held: BOTH,
      heldStep: 'anchor-readback-unavailable', ends: 1, plansGivenUp: 1,
    });
    if (repeat === 'purchase ID') await assertBlocksNext(w, id);
    const after = await w.saved(id);
    assert.deepEqual([after.approval1.closed, after.debits], [false, saved.debits]);
    assert.deepEqual(w.pages, []);
    assert.deepEqual(sentOf(w.effects()), NOTHING);
    assert.deepEqual(w.node.included, []);
  });
}

for (const proven of [true, false]) {
  test(`an open unsent mark reports dispatch with ${proven ? 'a held signature' : 'only a signature'} on file`, async t => {
    const home = newHome(t);
    const refuse = () => { throw new Error('plan held'); };
    const { world, id, saved } = await runStart(t, { home, ...REAL, before(w) {
      FAULTS.connection(w);
      w.on('service.retireUnsentAgreementPlan', refuse);
    } });
    assert.equal(saved.writeState, 'unsent');
    assert.equal(saved.approval1.closed, false);
    await fileRecords(world, id, proven ? ['p:signed', 'p:signed-held'] : ['p:signed']);
    await world.close();
    const w = await createStartWorld(t, { home, ...REAL, startAt: START + HOUR, hooks: { 'service.retireUnsentAgreementPlan': refuse } });
    for (const shown of [await w.buyer.status(id), await w.buyer.resume({ purchaseId: id })]) {
      if (proven) {
        assert.match(shown.message, /Its order record was not sent to the network\. The seller was not paid\./);
        assert.match(shown.message, /order plan/);
      } else {
        assert.match(shown.message, /not known whether its order record was sent/);
        assert.doesNotMatch(shown.message, /was not sent/);
      }
      assert.match(shown.message, /wallet stays blocked/);
      assert.match(shown.message, /dacs_buy/);
    }
    await assertBlocksNext(w, id);
    const current = await w.saved(id);
    assert.deepEqual([current.writeState, current.approval1.closed, current.debits], ['unsent', false, saved.debits]);
    assert.equal(w.reconciliation.heldStep(id), 'anchor-readback-unavailable');
    assert.equal(w.count('service.retireUnsentAgreementPlan'), proven ? 3 : 0);
    assert.deepEqual(w.pages, []);
    assert.deepEqual(sentOf(w.effects()), NOTHING);
  });
}
