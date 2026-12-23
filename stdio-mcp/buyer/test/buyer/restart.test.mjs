// A purchase start whose process stops, or that meets a second one on the same wallet. The stopped starts run in a child that is killed at one
// exact point; what follows runs in a new process over the same files. A CREATE whose answer is unknown is never sent again.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertHeld, BOTH, finished, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, HOUR, LISTING_ID, settle, START } from '../helpers/start-world.mjs';
import { startChild } from '../helpers/start-child.mjs';

const NEW = { newPurchase: true }, OTHER = 'another-report';
function newHome(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-restart-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
/** Open the wallet again after its process is gone, a little later. */
const reopen = (t, home, options) => createStartWorld(t, { home, startAt: START + HOUR / 60, ...options });
/** The same after a kill. The lock that the process left refuses every start, until the person removes it as BUYER.md says. */
async function reopenKilled(t, home, options) {
  const { createPurchaseJournal } = await import('../../src/journal.mjs'), LOCK = '.purchase-lock', file = join(home, readdirSync(home, { recursive: true }).find(name => name.endsWith(LOCK)));
  await assert.rejects(createPurchaseJournal({ keystorePath: file.slice(0, -LOCK.length) }).open(), { code: 'journal_locked' });
  rmSync(file);
  return reopen(t, home, options);
}
/** No page, reservation, wallet, signature or seller request of a new purchase. */
const assertNothingNew = world => assert.deepEqual([world.pages.length, world.count('lane.reserveForPurchase'), world.effects().keystoreEntries, sentOf(world.effects()), world.effects().sellerRequests], [0, 0, 0, NOTHING, 0]);
/** Every new purchase of this wallet is refused and names the one that blocks it. */
async function assertBlocked(world, id) {
  const before = world.pages.length, reserved = world.count('lane.reserveForPurchase'), sent = sentOf(world.effects());
  for (const listingId of [LISTING_ID, OTHER]) {
    const { code, error } = await world.buy(listingId, NEW);
    assert.deepEqual([code, error.details], ['purchase_wallet_blocked', { blockingPurchaseId: id, stage: 'anchor', paying: false }], listingId);
  }
  assert.deepEqual([world.pages.length, world.count('lane.reserveForPurchase'), sentOf(world.effects()), world.newest().id], [before, reserved, sent, id]);
}

test('a process that stops between the signature of the CREATE and its answer never sends it again, and only the readback decides', async t => {
  const STOPS = {
    'after the claim, before the signature': { killAt: { name: 'guard.claimPreparedWrite', when: 'after' }, taken: 0 },
    'after the signature, before the send': { killAt: { name: 'guard.finalCheck', phase: 'confirmTx', when: 'before' }, taken: 0 },
    'after the send, before its answer': { killAt: { name: 'sent' }, taken: 1 },
  };
  for (const [name, { killAt, taken }] of Object.entries(STOPS)) await t.test(name, async t => {
    const home = newHome(t), { signal, log } = await startChild(t, { home, killAt }).ended;
    assert.equal(signal, 'SIGKILL', log);
    const world = await reopenKilled(t, home), { id, status, state: { protocol } } = world.newest();
    // The restart alone asks nothing, signs nothing and sends nothing.
    assert.deepEqual([world.node.included.length, world.node.calls.filter(({ method }) => method === 'execute'), status, protocol.walletAnchor?.jobId], [taken, [], 'agreement_pending', world.newest().terms.protocol.jobId]);
    const saved = await world.saved(id);
    assert.deepEqual([saved.writeState, saved.held, saved.entry, saved.record, saved.approval1.closed === true], ['issued', BOTH, null, null, false]);
    // The purchase is unknown to its buyer, and asking for it again starts nothing.
    const [view, again, resumed] = [await world.buyer.status(id), await world.buy(), await settle(world.buyer.resume(id))];
    for (const { outcome, purchaseId } of [view, again.value]) assert.deepEqual([outcome.class, outcome.retry, purchaseId], ['unknown', 'resume', id]);
    assert.equal(resumed.code, 'resume_unbuilt');
    await assertBlocked(world, id);
    assertNothingNew(world);
    const after = await world.saved(id);
    assert.deepEqual([after.revision, after.writeState, world.node.included.length, world.node.broadcasts], [saved.revision, 'issued', taken, 0]);
  });
});

test('a wallet whose order record may be out starts nothing new in this process, after a restart or from a second process until the readback settles it', async t => {
  const HIDDEN = { program: { success: false }, getTransactionStatus: { state: 'unknown' }, searchStoragePrograms: [] };
  const run = await runStart(t, { before(world) { world.node.mode = 'lost'; world.node.changeRead = (name, answer) => name === 'getTxByHash' ? null : HIDDEN[name] ?? answer; } }), { world, id } = run;
  assertHeld(run);
  assert.deepEqual([sentOf(run.effects), world.node.included.length], [ONE_CREATE, 1]);
  await assertBlocked(world, id);
  // A second process of the same wallet, while the first one is still there.
  const { result: second, log } = await startChild(t, { home: world.home, startAt: world.clock.now(), buy: { listingId: OTHER, more: NEW } }).ended;
  assert.ok(second, log);
  assert.deepEqual([second.code, second.id, second.reserved, second.effects.pages, second.effects.keystoreEntries, sentOf(second.effects)], ['purchase_wallet_blocked', id, [], 0, 0, NOTHING]);
  await world.close();
  const again = await reopen(t, world.home, { answer: () => 'deny' });
  await assertBlocked(again, id);
  assertNothingNew(again);
  // The readback of a later step saves that the record is there. Then the wallet is free.
  await again.journal.update(document => { document.entries[id] = { agreementAnchor: 'done', payment: 'approved' }; });
  const next = await finished(again, await again.buy(OTHER, NEW));
  assert.deepEqual([next.view?.outcome.code, again.pages.length, next.id === id], ['approval_declined', 1, false]);
});

test('two processes on one keystore let one Start reach the wallet and refuse the other before any wallet effect', async t => {
  // Both are open before either one buys. The first one then stays right before its first signature.
  const home = newHome(t), other = startChild(t, { home, holdAt: { name: 'open' }, buy: { listingId: OTHER } });
  await other.held;
  const first = startChild(t, { home, refuseBegin: true, holdAt: { name: 'guard.expect' } });
  await first.held;
  other.go();
  const { result: second, log } = await other.ended;
  assert.ok(second, log);
  assert.deepEqual([second.code, second.effects.keystoreEntries, second.effects.messages, second.effects.sellerRequests, sentOf(second.effects), second.reserved], ['journal_locked', 0, 0, 0, NOTHING, []]);
  first.go();
  const { result: winner, log: firstLog } = await first.ended;
  assert.ok(winner, firstLog);
  assert.deepEqual([winner.effects.keystoreEntries, winner.effects.messages, winner.effects.sellerRequests], [1, 1, 1]);
  // Once the first one is over, the other purchase reaches the wallet too.
  const { result: later, log: laterLog } = await startChild(t, { home, startAt: START + HOUR / 60, refuseBegin: true, buy: { listingId: OTHER } }).ended;
  assert.ok(later, laterLog);
  assert.deepEqual([later.effects.keystoreEntries, later.effects.sellerRequests], [1, 1]);
});

test('two matching Start calls create one operation, one Approval 1 card and one reservation pair', async t => {
  const world = await createStartWorld(t, { answer: ({ kind }) => kind === 'start' ? 'approve' : 'deny' }), answers = await Promise.all([world.buy(), world.buy()]);
  const starts = () => world.pages.filter(({ kind }) => kind === 'start').length, operations = () => world.db.prepare('SELECT count(*) AS n FROM operations').get().n, { id } = world.newest();
  assert.deepEqual([operations(), starts(), world.count('guard.recordApproval1'), world.count('lane.reserveForPurchase'), (await world.saved(id)).reservations.length], [1, 1, 1, 1, 2]);
  assert.deepEqual(answers.map(({ code }) => code), [null, null]);
  assert.deepEqual(answers.map(({ value }) => value.purchaseId), [id, id]);
  // A purchase that is asked for as a new one is another purchase.
  await world.buy(undefined, NEW);
  assert.deepEqual([operations(), starts(), world.newest().id === id], [2, 2, false]);
});

test('a reservation left half done is not touched by time, a status call or another purchase', async t => {
  // The process stops after the reservation is saved and before the anchor ID is bound.
  const home = newHome(t), { signal, log } = await startChild(t, { home, killAt: { name: 'lane.reserveForPurchase', when: 'after' } }).ended;
  assert.equal(signal, 'SIGKILL', log);
  const world = await reopenKilled(t, home, { answer: () => 'deny' }), { id } = world.newest();
  const kept = async () => { const { reservations, debits, approval1, slots, entry } = await world.saved(id); return { reservations, debits, approval1, slots, entry }; }, before = await kept();
  assert.deepEqual([before.reservations.map(({ stage, binding }) => [stage, binding ?? null]), before.debits.length, before.approval1.closed === true], [[['anchor', null], ['payment', null]], 2, false]);
  await world.buyer.status(id);
  assert.deepEqual(await kept(), before);
  world.advance(60_000);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(await kept(), before);
  const other = await finished(world, await world.buy(OTHER, NEW));
  assert.deepEqual([other.view?.outcome.code, other.id === id, await kept()], ['approval_declined', false, before]);
  assert.deepEqual([world.count('lane.reserveForPurchase'), world.count('lane.bindReservedWrite'), world.effects().keystoreEntries], [0, 0, 0]);
});
