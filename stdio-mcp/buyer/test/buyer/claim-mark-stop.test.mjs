// A process that stops, or a write that fails, between the journal and the claim mark. The next locked start finishes only what the journal proves.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { stopAt, withState } from '../helpers/claim-mark-child.mjs';
import { createPayWorld } from '../helpers/pay-world.mjs';
import { NOTHING, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { assertBlocksNext, assertBuysNext, copyHome, fileRecords, newHome, REAL, unlockKilled } from '../helpers/unsent-anchor.mjs';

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
const openPay = async (t, home) => {
  const world = await createPayWorld(t, { ...withState(home), allowAnchorHold: true });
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
  await first.close();
  const before = copyHome(t, home);
  await killed({ home, side: 'payment', name: WITHDRAW, ...cut });
  return { home, id, before };
}

test('a stop between the first claim and its mark is finished by the next start, and the next purchase goes on', async t => {
  const home = await stoppedOrder(t, { when: 'after' });
  assert.equal(marks(home).length, 0);
  assert.equal(steps(home).length, 1);
  const world = await openStart(t, home), { id } = world.newest();
  assert.equal((await world.saved(id)).writeState, 'claimed');
  // The mark no longer blocks the wallet. The order itself stays held until the wallet's records prove that it was not sent.
  await assertBlocksNext(world, id);
  const mark = markOf(home), slot = documentOf(home).useIntents[id]['1:anchor-create'];
  assert.deepEqual([mark.purchaseId, mark.stage, mark.originalRequestHash], [id, 'anchor', slot.originalRequestHash]);
  assert.deepEqual(steps(home), []);
  assert.deepEqual(sentOf(world.effects()), NOTHING);
  await fileRecords(world, id, ['p1:signed', 'p1:confirm-started', 'p1:confirm-withheld']);
  await world.close();
  const older = copyHome(t, home), next = await openStart(t, home);
  await assertBuysNext(next, id);
  assert.notEqual(markOf(home).purchaseId, id);
  await next.close();
  restore(t, older, home);
  const reopened = await openStart(t, home);
  await refusesOlder(reopened);
  assert.deepEqual(sentOf(reopened.effects()), NOTHING);
});

test('a stop between a withdrawal and its mark is finished by the next start, and the next purchase goes on', async t => {
  const { home, id, before } = await stoppedWithdrawal(t, { when: 'after' });
  assert.equal(markOf(home).stage, 'payment');
  assert.equal(steps(home).length, 1);
  const { entries, useIntents, active } = documentOf(home);
  assert.deepEqual([entries[id].payment, useIntents[id]['2:payment'].writeState, active], ['approved', 'approved', null]);
  const stopped = copyHome(t, home), world = await openPay(t, home), broadcasts = world.node.included.length;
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

test('only the exact step of this journal is finished', async t => {
  const order = await stoppedOrder(t, { when: 'after' }), { home: withdrawal, before } = await stoppedWithdrawal(t, { when: 'after' });
  const change = (home, edit) => { const step = stepOf(home); edit(step); writeFileSync(steps(home)[0], JSON.stringify(step)); };
  const reseal = (home, edit) => change(home, step => { delete step.checksum; edit(step); step.checksum = createHash('sha256').update(JSON.stringify(step)).digest('hex'); });
  for (const [name, from, damage] of [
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
