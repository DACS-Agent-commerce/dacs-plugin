// A process that stops, or a write that fails, between the journal and the claim mark. The next locked start finishes only what the journal proves.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, { chmodSync, linkSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { stopAt, withState } from '../helpers/claim-mark-child.mjs';
import { createPayWorld } from '../helpers/pay-world.mjs';
import { BOTH, NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { assertBlocksNext, assertBuysNext, copyHome, fileRecords, newHome, REAL, RECORD, unlockKilled } from '../helpers/unsent-anchor.mjs';

const { createPurchaseJournal, recordWalletJournalIdentity } = await import('../../src/journal.mjs');
const { withClaimMark } = await import('../../src/claim-mark.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');
const CLAIM = 'guard.claimPreparedWrite', WITHDRAW = 'guard.withdrawPreparedWrite', OLDER = 'purchase_files_older', FAILED = 'purchase_claim_mark_failed';
const filesOf = (home, pattern) => readdirSync(join(home, 'state')).filter(name => pattern.test(name)).map(name => join(home, 'state', name));
const marks = home => filesOf(home, /^purchase-claim-.*\.json$/), steps = home => filesOf(home, /\.step/);
const markOf = home => { const [path] = marks(home); return { path, ...JSON.parse(readFileSync(path)) }; };
const journalPath = home => join(home, readdirSync(home).find(name => name.endsWith('.purchases.json')));
const documentOf = home => JSON.parse(readFileSync(journalPath(home)));
/** The journal as the buyer binds it, for the wallet that the stopped step names. */
const boundJournal = (home, { wallet }) => withClaimMark(createPurchaseJournal({ keystorePath: journalPath(home).slice(0, -'.purchases.json'.length) }), join(home, 'state'), wallet);
const stepOf = home => JSON.parse(readFileSync(steps(home)[0]));
const refusesOlder = async world => assert.equal((await world.buy('other-report', { newPurchase: true })).code, OLDER);

/** Put the purchase files of `from` back, and keep the state folder and the chain. */
function restore(t, from, home) {
  const local = dir => readdirSync(dir).filter(name => !['node.json', 'agreements.json', 'state'].includes(name));
  for (const name of local(home)) rmSync(join(home, name), { recursive: true, force: true });
  const copy = copyHome(t, from);
  for (const name of local(copy)) renameSync(join(copy, name), join(home, name));
}
async function killed(job) {
  const { signal, log } = await stopAt(job);
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(job.home);
}
const openStart = (t, home, minutes = 1) => createStartWorld(t, { ...withState(home), ...REAL, startAt: START + minutes * HOUR / 60 });
const openPay = async (t, home, startAt) => {
  const world = await createPayWorld(t, { ...withState(home), allowAnchorHold: true, ...(startAt !== undefined && { startAt }) });
  await world.journal.withLock(owner => recordWalletJournalIdentity(world.journal, owner, world.durableJournal.journalId));
  return world;
};

/** A first order claim that stopped at `cut`. */
async function stoppedOrder(t, cut) {
  const home = newHome(t);
  await killed({ home, side: 'order', name: CLAIM, ...cut });
  return home;
}
/** An anchored purchase whose payment was refused before signing and stopped at `cut` of the withdrawal. */
async function stoppedWithdrawal(t, cut) {
  const home = newHome(t), first = await openPay(t, home), { id, startRes } = await first.startAnchored();
  assert.equal(startRes.code, null, startRes.message);
  // Keep the child's and reopened world's clocks at or after commitment.verifiedAt.
  const startAt = first.clock.now();
  await first.close();
  const before = copyHome(t, home);
  await killed({ home, side: 'payment', name: WITHDRAW, ...cut, startAt });
  return { home, id, before, startAt };
}

const WITHHELD = ['p1:signed', 'p1:confirm-started', 'p1:confirm-withheld'];
test('a start finishes the first mark but signing records without a client claim keep the wallet held across starts', async t => {
  const home = await stoppedOrder(t, { when: 'after' });
  assert.equal(marks(home).length, 0);
  assert.equal(steps(home).length, 1);
  const world = await openStart(t, home), { id, state } = world.newest(), before = await world.saved(id);
  assert.deepEqual([before.writeState, before.held], ['claimed', BOTH]);
  assert.notEqual(state.protocol.walletAnchorClaimed, true);
  assert.equal(world.history(id).includes('protocol_wallet_anchor_claimed'), false);
  await assertBlocksNext(world, id);
  const mark = markOf(home), slot = documentOf(home).useIntents[id]['1:anchor-create'];
  assert.deepEqual([mark.purchaseId, mark.stage, mark.originalRequestHash], [id, 'anchor', slot.originalRequestHash]);
  assert.deepEqual(steps(home), []);
  assert.deepEqual(sentOf(world.effects()), NOTHING);
  await fileRecords(world, id, WITHHELD);
  await world.close();
  for (const minutes of [1, 2]) {
    const next = await openStart(t, home, minutes);
    await assertBlocksNext(next, id);
    const saved = await next.saved(id);
    assert.deepEqual(saved.slots[RECORD], before.slots[RECORD]);
    assert.deepEqual(saved.debits, before.debits);
    assert.deepEqual(sentOf(next.effects()), NOTHING);
    await next.close();
  }
});

test('after the client claim only the unsigned order frees the wallet and lets the mark advance', async t => {
  const home = await stoppedOrder(t, { name: 'bridgeWallet.request', when: 'before', startAt: START });
  const signed = copyHome(t, home);
  const world = await createStartWorld(t, { ...withState(signed), ...REAL, skipReconcileRun: true });
  const { id, state } = world.newest(), before = await world.saved(id);
  const claims = world.readers.history(id).filter(row => row.type === 'protocol_wallet_anchor_claimed');
  assert.deepEqual([state.protocol.walletAnchorClaimed, claims.length], [true, 1]);
  assert.deepEqual([before.writeState, before.held], ['claimed', BOTH]);
  await fileRecords(world, id, WITHHELD);
  await world.close();
  // A withheld confirmation cannot undo the signed history. An open slot keeps the full request.
  const held = await openStart(t, signed), retained = await held.saved(id);
  assert.deepEqual(retained.slots[RECORD], { ...before.slots[RECORD], writeState: 'unsent' });
  assert.deepEqual([retained.approval1.closed, retained.held, retained.debits], [false, BOTH, before.debits]);
  await assertBlocksNext(held, id);
  assert.equal(markOf(signed).purchaseId, id);
  assert.deepEqual(sentOf(held.effects()), NOTHING);
  await held.close();

  // The same stop without that signature has the exited holder and an unsigned wallet history.
  // The startup reconciler needs the mark before the adapter itself is built.
  const older = copyHome(t, home), next = await createStartWorld(t, {
    home, ...REAL, startAt: START + 60_000,
    bindJournal: (journal, address) => withClaimMark(journal, join(home, 'state'), address),
  });
  const saved = await next.saved(id), slot = saved.slots[RECORD];
  assert.deepEqual([slot.writeState, slot.closed, slot.clientRequestHash], ['unsent', true, claims[0].data.requestHash]);
  assert.deepEqual([saved.held, saved.debits, sentOf(next.effects())], [BOTH, before.debits, NOTHING]);
  await assertBuysNext(next, id);
  assert.notEqual(markOf(home).purchaseId, id);
  await next.close();
  restore(t, older, home);
  const reopened = await openStart(t, home);
  await refusesOlder(reopened);
  assert.deepEqual(sentOf(reopened.effects()), NOTHING);
});

test('a stopped order needs its exited Agreement holder and a complete unsigned wallet history', async t => {
  const source = await stoppedOrder(t, { when: 'after', startAt: START });
  const open = (t, home) => createStartWorld(t, { home, ...REAL, startAt: START + 60_000, skipReconcileRun: true,
    bindJournal: (journal, address) => withClaimMark(journal, join(home, 'state'), address) });
  const check = world => world.journal.withLock(owner => world.reconciliation.run(owner));
  for (const reason of ['missing lock', 'live', 'lease-unproven', 'other order', 'unreadable rows', 'key-called']) await t.test(reason, async t => {
    const world = await open(t, copyHome(t, source)), { id, terms } = world.newest(), wallet = world.durableJournal;
    const locks = wallet.inspectLocks();
    let readFault;
    if (reason === 'unreadable rows') {
      // Replacing entries itself would invalidate the SDK handle before the read.
      const { prepare } = DatabaseSync.prototype;
      readFault = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
        if (sql === 'SELECT key, value, digest, bytes FROM records ORDER BY seq') throw new Error('unreadable');
        return prepare.call(this, sql);
      });
    } else if (reason === 'key-called') {
      const { originalRequest } = (await world.saved(id)).slots['1:anchor-create'];
      const { from, to } = JSON.parse(originalRequest).params[0].transaction.content;
      await wallet.put('sr2/wallet/' + JSON.stringify([terms.network, terms.domain.chainIdentity, from, to]), { stage: 'key-called' });
    } else t.mock.method(wallet, 'inspectLocks', () => reason === 'missing lock' ? [] : locks.map(lock =>
      reason === 'other order' ? { ...lock, key: lock.key + 'x' } : { ...lock, holder: reason }));
    if (readFault) {
      try { await assert.rejects(check(world), { code: 'eb_history_unavailable' }); } finally { readFault.mock.restore(); }
    } else await check(world);
    const saved = await world.saved(id);
    assert.deepEqual([saved.writeState, saved.approval1.closed, saved.held], ['claimed', false, ['anchor', 'payment']]);
    assert.deepEqual(sentOf(world.effects()), NOTHING);
  });
  const first = await open(t, source), { id } = first.newest(), before = await first.saved(id);
  assert.equal(first.durableJournal.inspectLocks().find(row => row.key === 'plugin/agreement/' + id)?.holder, 'exited');
  await check(first);
  const saved = await first.saved(id);
  assert.equal(saved.writeState, 'unsent');
  assert.equal(saved.approval1.closed, true);
  assert.equal(saved.slots['1:anchor-create'].unsigned.purchaseId, id);
  assert.deepEqual(saved.debits, before.debits);
  assert.deepEqual(sentOf(first.effects()), NOTHING);
  await first.close();
  const again = await open(t, source);
  await check(again);
  assert.deepEqual((await again.saved(id)).debits, before.debits);
  assert.deepEqual(sentOf(again.effects()), NOTHING);
  await assertBuysNext(again, id);
});

test('a stop between a withdrawal and its mark is finished by the next start, and the next purchase goes on', async t => {
  const { home, id, before, startAt } = await stoppedWithdrawal(t, { when: 'after', refuseInWallet: true });
  assert.equal(markOf(home).stage, 'payment');
  assert.equal(steps(home).length, 1);
  const { entries, useIntents, active } = documentOf(home);
  assert.deepEqual([entries[id].payment, useIntents[id]['2:payment'].writeState, active], ['approved', 'approved', null]);
  const stopped = copyHome(t, home), world = await openPay(t, home, startAt + 60_000), broadcasts = world.node.included.length;
  const keys = (await world.durableJournal.entries()).filter(([key, row]) => key.startsWith('devnet/payment-key/') && row.operationId === id);
  assert.equal(keys.length, 1);
  const [, refusal] = keys[0];
  assert.deepEqual([refusal.stage, refusal.code, refusal.requestHash],
    ['key-closed', 'payment_refused_before_signature', world.newest().state.protocol.nativePaymentRequestHash]);
  const { priceOs, deadlineAt } = { priceOs: BigInt(world.newest().terms.price.amountOs), deadlineAt: Date.parse(world.newest().expiresAt) };
  const { code, message, value } = await world.pay({ id, priceOs, deadlineAt });
  assert.notEqual(code, OLDER, message);
  const mark = markOf(home);
  assert.deepEqual([mark.purchaseId, mark.stage, steps(home).length], [id, 'anchor', 0]);
  assert.equal(world.node.included.length, broadcasts);
  t.diagnostic(JSON.stringify({ code, status: value?.status, outcome: value?.outcome?.code }));
  const next = await world.buy('other-report', { newPurchase: true });
  assert.equal(next.value?.status, 'settled_verified', next.message);
  assert.equal(world.node.included.length, broadcasts + 2);
  await world.close();
  for (const copy of [before, stopped]) {
    restore(t, copy, home);
    const reopened = await openPay(t, home);
    await refusesOlder(reopened);
    assert.deepEqual(sentOf(reopened.effects()), NOTHING);
    await reopened.close();
  }
});

test('a stop before the journal change leaves the earlier mark, and a stop after the mark leaves the new one', async t => {
  for (const [name, side, cut, stage] of [
    ['before the claim', 'order', { when: 'before' }, null], ['after the mark of the claim', 'order', { marked: 'anchor' }, 'anchor'],
    ['before the withdrawal', 'payment', { when: 'before' }, 'payment'], ['after the mark of the withdrawal', 'payment', { when: 'after' }, 'anchor'],
  ]) await t.test(name, async t => {
    const home = side === 'order' ? await stoppedOrder(t, cut) : (await stoppedWithdrawal(t, cut)).home;
    assert.equal(steps(home).length, 1);
    if (name === 'after the mark of the withdrawal') {
      // No call of the buyer lies between this mark and the end of its step, so the files of that stop are put together here.
      const [path] = steps(home), step = readFileSync(path);
      await boundJournal(home, stepOf(home)).withLock(() => {});
      writeFileSync(path, step, { mode: 0o600 });
    }
    const kept = marks(home).map(path => readFileSync(path, 'utf8'));
    assert.deepEqual(kept.map(text => JSON.parse(text).stage), stage ? [stage] : []);
    // The first mark is linked into place, so a stop there can leave its second name.
    if (name === 'after the mark of the claim') linkSync(markOf(home).path, steps(home)[0] + '.tmp');
    const saved = readFileSync(journalPath(home), 'utf8');
    assert.equal(await boundJournal(home, stepOf(home)).withLock(() => 'given'), 'given');
    assert.deepEqual(steps(home), []);
    assert.deepEqual(marks(home).map(path => readFileSync(path, 'utf8')), kept);
    if (stage) assert.equal(statSync(markOf(home).path).nlink, 1);
    assert.equal(readFileSync(journalPath(home), 'utf8'), saved);
  });
});

test('only the first installation may leave a temporary name for the mark', async t => {
  const source = await stoppedOrder(t, { marked: 'anchor' }), step = stepOf(source);
  for (const [name, damage] of [
    ['no step', (mark, file) => { linkSync(mark, file + '.tmp'); rmSync(file); }],
    ['empty step', (_, file) => writeFileSync(file, '')],
    ['another file', (_, file) => writeFileSync(file + '.tmp', 'other', { mode: 0o600 })],
    ['another copy', (mark, file) => writeFileSync(file + '.tmp', readFileSync(mark), { mode: 0o600 })],
    ['another name', mark => linkSync(mark, mark + '.other')],
  ]) await t.test(name, async t => {
    const home = copyHome(t, source), [mark] = marks(home), [file] = steps(home);
    damage(mark, file);
    const state = () => filesOf(home, /^purchase-claim-/).map(path => [path, statSync(path).ino, statSync(path).nlink, readFileSync(path, 'utf8')]);
    const before = state();
    await assert.rejects(boundJournal(home, step).withLock(assert.fail), { code: OLDER });
    assert.deepEqual(state(), before);
  });
  const [mark] = marks(source), [file] = steps(source), bytes = readFileSync(mark);
  renameSync(mark, file + '.tmp');
  await boundJournal(source, step).withLock(() => {});
  assert.deepEqual(readFileSync(mark), bytes);
  assert.deepEqual(steps(source), []);
});

test('only the exact step of this journal is finished', async t => {
  const preview = await stoppedOrder(t, { when: 'before' });
  const order = await stoppedOrder(t, { when: 'after' }), { home: withdrawal, before } = await stoppedWithdrawal(t, { when: 'after' });
  const change = (home, edit) => { const step = stepOf(home); edit(step); writeFileSync(steps(home)[0], JSON.stringify(step)); };
  const reseal = (home, edit) => change(home, step => { delete step.checksum; edit(step); step.checksum = createHash('sha256').update(JSON.stringify(step)).digest('hex'); });
  for (const [name, from, damage] of [
    ['wrong prior before the first claim', preview, home => reseal(home, step => { step.prior = '0'.repeat(64); })],
    ['unrelated temporary file', order, home => writeFileSync(steps(home)[0] + '.tmp', 'other', { mode: 0o600 })],
    ['no step beside an unmarked claim', order, home => rmSync(steps(home)[0])],
    ['no step beside an unmarked withdrawal', withdrawal, home => rmSync(steps(home)[0])],
    ['a changed step', order, home => change(home, step => { step.revision--; })],
    ['a step from a later journal', order, home => reseal(home, step => { step.revision += 5; })],
    ['a step of another wallet', order, home => reseal(home, step => { step.wallet = 'other'; })],
    ['a step of another request', order, home => reseal(home, step => { step.originalRequestHash = '0'.repeat(64); })],
    ['a step of another journal', order, home => reseal(home, step => { step.walletJournalId = 'other'; })],
    ['a step from another mark', withdrawal, home => reseal(home, step => { step.prior = '0'.repeat(64); })],
    ['a missing mark after a second claim', withdrawal, home => rmSync(markOf(home).path)],
    ['purchase files from before the step', withdrawal, (home, t) => restore(t, before, home)],
  ]) await t.test(name, async t => {
    const home = copyHome(t, from);
    damage(home, t);
    const kept = [...marks(home), ...steps(home)].map(path => [path, readFileSync(path, 'utf8')]);
    await assert.rejects(boundJournal(home, stepOf(from)).withLock(() => assert.fail('the lock was given')), { code: OLDER });
    assert.deepEqual([...marks(home), ...steps(home)].map(path => [path, readFileSync(path, 'utf8')]), kept);
  });
});

for (const persistent of [false, true]) test('a failed withdrawal step retries the file alone' + (persistent ? ' and stays held if storage still fails' : ''), async t => {
  const home = newHome(t), world = await openPay(t, home), start = await world.startAnchored(), before = sentOf(world.effects());
  let requests = 0, writes = 0;
  world.on('wallet.request', (run, request) => {
    if (request.method !== 'sendTransaction') return run();
    requests++;
    throw new OperationError('paid_approval_height', 'paid_approval_height');
  });
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (requests && to.endsWith('.step') && (++writes === 1 || persistent)) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try { await world.pay(start); } finally { fault.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual([requests, writes, world.count(WITHDRAW)], [1, 2, persistent ? 0 : 1]);
  assert.deepEqual(sentOf(world.effects()), before);
  const saved = await world.saved(start.id);
  assert.equal(saved.slots['2:payment'].writeState, persistent ? 'issued' : 'approved');
  assert.equal(markOf(home).stage, persistent ? 'payment' : 'anchor');
  assert.deepEqual(steps(home), []);
  if (!persistent) {
    assert.equal(world.count('service.reportWalletResult'), 0);
    assert.equal(world.readers.operation(start.id).status, 'cancelled');
  }
});

test('when only the mark of a withdrawal cannot be written, the answer says that nothing was sent and the next purchase goes on', async t => {
  const home = newHome(t), world = await openPay(t, home), start = await world.startAnchored(), state = join(home, 'state');
  world.on('wallet.request', (run, request) => {
    if (request.method === 'sendTransaction') throw new OperationError('wallet_unavailable', 'wallet_unavailable');
    return run();
  });
  world.on(WITHDRAW, async run => { const saved = await run(); chmodSync(state, 0o500); return saved; });
  let answer, saved, blocked;
  try {
    answer = await world.pay(start);
    saved = await world.saved(start.id);
    blocked = await world.buy('other-report', { newPurchase: true });
  } finally { chmodSync(state, 0o700); }
  assert.equal(world.count(WITHDRAW), 1);
  assert.equal(world.count('service.reportWalletResult'), 0);
  assert.equal(saved.slots['2:payment'].writeState, 'approved');
  assert.equal(world.readers.operation(start.id).status, 'cancelled');
  assert.equal(answer.value?.status, 'cancelled', answer.message);
  assert.equal(markOf(home).stage, 'payment');
  // Until the mark can be saved, nothing new is claimed.
  assert.equal(blocked.code, FAILED);
  assert.equal(world.node.broadcasts, 1);
  for (const name of [WITHDRAW, 'wallet.request']) world.on(name, null);
  const next = await world.buy('other-report', { newPurchase: true });
  assert.equal(next.value?.status, 'settled_verified', next.message);
  assert.deepEqual(steps(home), []);
  assert.equal(world.node.broadcasts, 3);
});

test('when the step cannot be saved, the journal keeps the state that the answer names', async t => {
  const home = newHome(t), world = await openPay(t, home), state = join(home, 'state');
  const claims = [];
  world.on(CLAIM, run => { claims.push('claim'); return run(); });
  world.on('guard.recordPreparedWrite', async run => { const saved = await run(); chmodSync(state, 0o500); return saved; });
  let start;
  try { start = await world.startAnchored(); } finally { chmodSync(state, 0o700); }
  const { startRes, id } = start;
  assert.equal(startRes.code, FAILED, startRes.message);
  assert.deepEqual(claims, []);
  assert.equal((await world.saved(id)).slots['1:anchor-create'].writeState, 'approved');
  assert.deepEqual([world.effects().signatures, world.node.broadcasts], [0, 0]);
});
