// A settled submission may leave a local note during close. Only a later start can close the approval.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { BOTH, coded, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, START } from '../helpers/start-world.mjs';
import { assertBlocksNext, assertBuysNext, documentOf, newHome, REAL, RECORD } from '../helpers/unsent-anchor.mjs';

const { withClaimMark } = await import('../../src/claim-mark.mjs');
const options = home => ({ home, ...REAL, bindJournal: (journal, address) => withClaimMark(journal, join(home, 'state'), address) });
const disconnected = 'client_disconnected', event = 'protocol_wallet_anchor_claimed';

for (const at of ['plugin claim', 'client claim', 'request taken', 'stop file', 'changed nonce', 'changed note', 'old note', 'failed save', 'lost lock', 'unreadable row', 'late row'])
test(`closing at the ${at} keeps both debits and requires an intact proof before another purchase`, async t => {
  const home = newHome(t), taken = at === 'request taken', claimed = taken || at === 'client claim' || at === 'late row';
  mkdirSync(join(home, 'state'), { mode: 0o700 });
  const noted = !taken && !['failed save', 'lost lock', 'unreadable row'].includes(at), ends = noted && !['changed note', 'old note', 'late row'].includes(at);
  let row, pending, unreadable = false;
  const { world, id, operation, saved, effects } = await runStart(t, { ...options(home), before(w) {
    w.on('service.agreementSubmit', async run => {
      try { return await run(); } finally {
        const slot = Object.values(documentOf(home).useIntents ?? {}).find(slots => slots[RECORD]?.writeState === 'claimed')?.[RECORD];
        if (slot) pending = slot;
      }
    });
    if (at === 'unreadable row') w.on('reconciliation.noteRefusal', async run => {
      const { get } = w.durableJournal;
      w.durableJournal.get = key => {
        if (key.startsWith('sr2/wallet/')) { unreadable = true; throw coded('journal-error'); }
        return get(key);
      };
      try { return await run(); } finally { w.durableJournal.get = get; }
    });
    if (!claimed) w.on('service.agreementPlan', run => { w.node.nonce++; return run(); });
    if (taken) w.on('plans.put', async (run, key, value) => {
      const result = await run();
      if (value?.stage === 'request-taken') { row = value; w.stop(disconnected); }
      return result;
    });
    else if (claimed) w.on('bridgeWallet.request', () => { w.stop(disconnected); throw coded('writes_stopped'); });
    else w.on('guard.claimPreparedWrite', async run => {
      const result = await run();
      if (at === 'failed save') w.on('saves.update', () => { throw coded('purchase_journal_write_refused'); });
      if (at === 'lost lock') w.on('saves.isLockLost', () => true);
      w.stop(at === 'stop file' ? 'kill' : disconnected);
      return result;
    });
  } });
  const slot = saved.slots[RECORD], claims = world.readers.history(id).filter(e => e.type === event);
  assert.deepEqual([operation.state.protocol.walletAnchorClaimed === true, claims.length], [claimed, Number(claimed)]);
  assert.deepEqual([pending?.writeState, pending?.settledRefusal], ['claimed', undefined]);
  if (at === 'unreadable row') assert.equal(unreadable, true);
  if (taken) assert.deepEqual([row.requestHash, row.nonce], [claims[0].data.requestHash, claims[0].data.nonce]);
  assert.deepEqual([slot.writeState, slot.closed, saved.approval1.closed, saved.held, sentOf(effects)],
    ['claimed', false, false, BOTH, NOTHING]);
  assert.deepEqual([world.count('service.cancel'), world.count('service.retireUnsentAgreementPlan'), slot.unsigned], [0, 0, undefined]);
  if (noted) assert.match(slot.settledRefusal, /^[a-f0-9]{64}$/);
  else assert.equal(slot.settledRefusal, undefined);
  if (at === 'failed save') assert.equal(world.count('saves.update'), 1);
  if (at === 'late row') {
    const { from, to } = JSON.parse(slot.originalRequest).params[0].transaction.content, { network, domain } = operation.terms;
    const key = 'sr2/wallet/' + JSON.stringify([network, domain.chainIdentity, from, to]);
    await world.durableJournal.put(key, { stage: 'key-closed', requestHash: claims[0].data.requestHash });
  }
  await world.close();

  const file = join(home, 'wallet.purchases.json');
  if (at === 'changed note' || at === 'old note') {
    const journal = documentOf(home), note = slot.settledRefusal;
    if (at === 'old note') journal.revision++;
    else journal.useIntents[id][RECORD].settledRefusal = (note[0] === '0' ? '1' : '0') + note.slice(1);
    writeFileSync(file, JSON.stringify(journal));
  }
  const restart = () => createStartWorld(t, { ...options(home), startAt: START + 60_000 });
  const next = await restart(), again = await next.saved(id), after = again.slots[RECORD];
  assert.deepEqual([again.debits, after.closed, again.approval1.closed, sentOf(next.effects())], [saved.debits, ends, ends, NOTHING]);
  assert.equal(after.writeState, ends ? 'unsent' : 'claimed');
  if (!ends) return assertBlocksNext(next, id);
  assert.equal(after.settledRefusal, undefined);
  assert.deepEqual([next.count('service.cancel'), next.count('service.retireUnsentAgreementPlan')], [1, 1]);
  if (!claimed) assert.equal(after.unsigned.nonce, operation.state.protocol.anchorWrite.expectedNonce + 1);
  if (at !== 'changed nonce') return assertBuysNext(next, id);
  await next.close();
  const journal = documentOf(home);
  journal.useIntents[id][RECORD].unsigned.nonce--;
  writeFileSync(file, JSON.stringify(journal));
  const changed = await restart();
  assert.deepEqual([(await changed.saved(id)).debits, sentOf(changed.effects())], [saved.debits, NOTHING]);
  await assertBlocksNext(changed, id);
});

for (const stopFile of [false, true]) test(`the real factory drains a claimed submission on ${stopFile ? 'STOP' : 'app close'}`, async t => {
  const { createFactoryWorld, forget, observed, settle } = await import('../helpers/factory-world.mjs');
  forget();
  t.after(forget);
  const w = await createFactoryWorld(t, { answer: ({ world }) => world.effects().transactions ? 'deny' : 'approve' });
  const stop = join(w.stateDir, 'STOP'), snapshot = () => JSON.parse(readFileSync(w.keystorePath + '.purchases.json', 'utf8'));
  const sent = () => { const { transactions, confirms, broadcasts } = w.effects(); return [transactions, confirms, broadcasts]; };
  let closing, id;
  observed.change.createApprovalGuard = (real, options) => {
    const guard = real(options);
    return { ...guard, async claimPreparedWrite(owner, input) {
      const result = await guard.claimPreparedWrite(owner, input);
      id = input.purchaseId;
      if (stopFile) writeFileSync(stop, 'stop');
      else closing = w.factory.close();
      return result;
    } };
  };
  const { adapter } = await w.factory.get();
  const first = await settle(adapter.buy(w.request));
  assert.ok(id, first.error?.message);
  await (closing ?? w.factory.close());
  delete observed.change.createApprovalGuard;
  const before = snapshot(), slot = before.useIntents[id][RECORD], debits = w.reserved();
  assert.deepEqual([slot.writeState, slot.closed, before.approvals[id][1].closed, sent()], ['claimed', false, false, [0, 0, 0]]);
  assert.match(slot.settledRefusal, /^[a-f0-9]{64}$/);
  assert.deepEqual(debits.map(row => row.stage).sort(), BOTH);
  if (stopFile) {
    await assert.rejects(w.openFactory().factory.get());
    assert.deepEqual(snapshot().useIntents[id][RECORD], slot);
    rmSync(stop);
  }
  const next = await w.openFactory().factory.get(), after = snapshot().useIntents[id][RECORD];
  assert.deepEqual([after.writeState, after.closed, after.unsigned?.purchaseId, next.reconciliation.heldStep(id), w.reserved(), sent()],
    ['unsent', true, id, null, debits, [0, 0, 0]]);
  const second = await settle(next.adapter.buy({ ...w.request, newPurchase: true }));
  assert.deepEqual(sent(), [1, 1, 1], second.error?.message);
  assert.deepEqual(snapshot().useIntents[id][RECORD], after);
});
