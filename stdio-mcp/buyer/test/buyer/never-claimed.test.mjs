// The plugin can save its claim before the client decides whether to hand this CREATE to the wallet.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { stopAt } from '../helpers/claim-mark-child.mjs';
import { assertReleased, BOTH, coded, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, START } from '../helpers/start-world.mjs';
import { assertBlocksNext, assertBuysNext, copyHome, fileRecords, newHome, REAL, RECORD, unlockKilled } from '../helpers/unsent-anchor.mjs';

const { agreementRequestHash } = await import('@kynesyslabs/dacs-client');
const { withClaimMark } = await import('../../src/claim-mark.mjs');
const event = 'protocol_wallet_anchor_claimed', claim = 'guard.claimPreparedWrite';
const open = (t, home) => createStartWorld(t, { home, ...REAL, startAt: START + 60_000, skipReconcileRun: true,
  bindJournal: (journal, address) => withClaimMark(journal, join(home, 'state'), address) });
const reconcile = world => world.journal.withLock(owner => world.reconciliation.run(owner));

test('a coded refusal after the plugin claim and before the client claim ends once and still proves the refusal after restart', async t => {
  const home = newHome(t);
  const run = await runStart(t, { home, ...REAL, before(w) {
    w.on(claim, async run => { await run(); throw coded('purchase_journal_commit_uncertain'); });
  } });
  assertReleased(run, { code: 'purchase_journal_commit_uncertain' });
  const { world, id, saved, effects } = run;
  assert.deepEqual([world.history(id).includes(event), world.count('bridgeWallet.request'), sentOf(effects)], [false, 0, NOTHING]);
  const slot = saved.slots[RECORD];
  assert.deepEqual([slot.writeState, slot.closed, slot.unsigned?.neverClaimed, saved.held], ['unsent', true, true, BOTH]);
  assert.equal(slot.unsigned.clientRequestHash, slot.clientRequestHash);
  assert.equal(world.reconciliation.heldStep(id), null);
  await world.close();

  const next = await createStartWorld(t, { home, ...REAL, startAt: START + 60_000 });
  const again = await next.saved(id);
  assert.deepEqual([again.slots[RECORD], again.debits, sentOf(next.effects())], [slot, saved.debits, NOTHING]);
  await assertBuysNext(next, id);
  await next.close();
});

test('a stopped order without a client claim needs two matching reads and no key or dispatch record', async t => {
  const source = newHome(t);
  const { signal, log } = await stopAt({ home: source, side: 'order', name: claim, when: 'after', startAt: START });
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(source);
  for (const reason of ['claim between reads', 'mark alone', 'event alone', 'gap', 'key-closed', 'request-taken', 'dispatch']) await t.test(reason, async t => {
    const world = await open(t, copyHome(t, source)), { id, terms } = world.newest(), before = await world.saved(id);
    const create = JSON.parse(before.slots[RECORD].originalRequest).params[0], { from, to, nonce } = create.transaction.content;
    const requestHash = agreementRequestHash(create), key = 'sr2/wallet/' + JSON.stringify([terms.network, terms.domain.chainIdentity, from, to]);
    const mark = () => world.changeSaved(protocol => { protocol.walletAnchorClaimed = true; });
    const record = () => world.ops.record(id, event, { logicalAddress: create.logicalAddress, nativeAddress: to, nonce, requestHash });
    assert.equal(world.history(id).includes(event), false);
    if (reason === 'claim between reads') world.on('service.retireUnsentAgreementPlan', async run => {
      const result = await run();
      mark();
      record();
      return result;
    });
    if (reason === 'mark alone') mark();
    if (reason === 'event alone') record();
    if (reason === 'gap') world.db.prepare('DELETE FROM operation_events WHERE operation_id = ? AND seq = 2').run(id);
    if (reason === 'key-closed') await world.durableJournal.put(key, { stage: reason, requestHash });
    if (reason === 'request-taken') await world.durableJournal.put(key, { stage: reason, requestHash, nonce, requestId: 'taken' });
    if (reason === 'dispatch') await fileRecords(world, id, ['p1:signed', 'p1:signed-held']);
    await reconcile(world);
    const saved = await world.saved(id), changed = reason === 'claim between reads';
    assert.equal(world.count('service.retireUnsentAgreementPlan'), changed ? 1 : 0);
    if (changed) assert.equal(world.history(id).includes(event), true);
    assert.deepEqual([saved.writeState, saved.slots[RECORD].closed, saved.slots[RECORD].unsigned], [changed ? 'unsent' : 'claimed', false, undefined]);
    assert.deepEqual([saved.debits, sentOf(world.effects())], [before.debits, NOTHING]);
    await assertBlocksNext(world, id);
    await world.close();
  });
});
