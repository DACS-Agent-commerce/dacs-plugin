// Tests for the first approval of a purchase whose order is recorded and not confirmed by the seller: it is open while the purchase is, and
// the call that ends the purchase closes it. Both amounts stay reserved.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { BOTH, coded, ONE_CREATE, REFUSAL, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { begun, repeated } from '../helpers/start-repeat.mjs';
import { createStartWorld } from '../helpers/start-world.mjs';

const { createPurchaseJournal } = await import('../../src/journal.mjs');

const NEVER_PAID = 'order_recorded_never_paid';
/** Start a purchase whose order is recorded. The seller refuses to confirm it, so its first approval stays open. */
async function unconfirmed(t, options = {}) {
  const run = await begun(t, { before: world => world.seller.refuse('/dacs/v1/commitments', REFUSAL), ...options }), { saved } = run.first;
  assert.deepEqual([run.first.view.status, saved.held, saved.approval1.closed, sentOf(run.world.effects())], ['agreement_pending', BOTH, false, ONE_CREATE]);
  return run;
}

test('the call that ends a recorded and unconfirmed order closes its first approval once and frees no amount', async t => {
  const run = await unconfirmed(t), { world, id } = run;
  // Before the saved time is over a repeat changes nothing.
  await world.buy();
  assert.deepEqual([(await world.saved(id)).approval1.closed, world.count('service.cancel')], [false, 0]);

  const { view, saved } = await repeated(run);
  assert.deepEqual([view.status, world.readers.operation(id).status, saved.approval1.closed, saved.held], [NEVER_PAID, 'expired', true, BOTH]);
  assert.deepEqual([world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart')], [1, 0]);
  // The closed approval keeps the state of the order record.
  assert.equal(saved.slots['1:anchor-create'].writeState, 'issued');

  const bytes = readFileSync(world.journalFile, 'utf8'), again = await repeated(run);
  assert.deepEqual([again.view, readFileSync(world.journalFile, 'utf8') === bytes, world.count('guard.closeBinding')], [view, true, 1]);
});

test('a new purchase of the same Listing closes the first approval of the order that it ends', async t => {
  const { world, id } = await unconfirmed(t);
  world.advance(Date.parse(world.readers.operation(id).expiresAt) - world.clock.now() + 1000);
  // The new purchase itself goes no further than its first look at the Listing.
  world.on('host.getListing', () => { throw coded('directory_unavailable'); });
  await world.buy(undefined, { newPurchase: true });
  const saved = await world.saved(id);
  assert.deepEqual([world.readers.operation(id).status, saved.approval1.closed, saved.held], ['expired', true, BOTH]);
});

test('a first approval whose close was not saved is closed by the next call, and the ended purchase is shown the same', async t => {
  const run = await unconfirmed(t), { world, id } = run;
  world.on('guard.closeBinding', () => { throw coded('purchase_journal_commit_uncertain'); });
  const { view, saved } = await repeated(run);
  assert.deepEqual([view.status, world.readers.operation(id).status, saved.approval1.closed, saved.held], [NEVER_PAID, 'expired', false, BOTH]);
  world.on('guard.closeBinding', null);
  const next = await repeated(run);
  assert.deepEqual([next.view, next.saved.approval1.closed, next.saved.held, world.count('service.cancel')], [view, true, BOTH, 1]);
});

test('a later call for an ended order takes the wallet lock only while its first approval is open', async t => {
  const run = await unconfirmed(t), { world } = run, locksOf = async () => { const before = world.count('journal.withLock'); await repeated(run); return world.count('journal.withLock') - before; };
  world.on('guard.closeBinding', () => { throw coded('purchase_journal_commit_uncertain'); });
  assert.deepEqual([await locksOf(), await locksOf(), world.count('guard.closeBinding')], [1, 1, 2]);
  world.on('guard.closeBinding', null);
  assert.deepEqual([await locksOf(), await locksOf(), await locksOf(), world.count('guard.closeBinding')], [1, 0, 0, 3]);
});

test('a process that stops between the end of the purchase and the close leaves the close to the next call after a restart', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'start-ended-'))), LOCK = '.purchase-lock';
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { world, id } = await unconfirmed(t, { home }), startAt = Date.parse(world.readers.operation(id).expiresAt) + 1000, real = { home, realReconciliation: true, realHistoryPort: true };
  await world.close();
  const { signal, log } = await startChild(t, { ...real, startAt, killAt: { name: 'service.cancel', when: 'after' } }).ended;
  assert.equal(signal, 'SIGKILL', log);
  const lock = join(home, readdirSync(home, { recursive: true }).find(name => name.endsWith(LOCK)));
  await assert.rejects(createPurchaseJournal({ keystorePath: lock.slice(0, -LOCK.length) }).open(), { code: 'journal_locked' });
  rmSync(lock);

  const next = await createStartWorld(t, { ...real, startAt: startAt + 1000 }), run = { world: next, id, before: next.effects() }, left = await next.saved(id);
  assert.deepEqual([next.readers.operation(id).status, left.approval1.closed, left.held], ['expired', false, BOTH]);
  const { view, saved } = await repeated(run);
  assert.deepEqual([view.status, saved.approval1.closed, saved.held, next.count('service.cancel'), next.count('guard.closeBinding')], [NEVER_PAID, true, BOTH, 0, 1]);
  const locks = next.count('journal.withLock');
  assert.deepEqual([(await repeated(run)).view, next.count('journal.withLock'), next.count('guard.closeBinding')], [view, locks, 1]);
});

test('an unconfirmed order that cannot be ended yet keeps its first approval open', async t => {
  const run = await unconfirmed(t), { world, id } = run;
  // The client refuses the cancel with both codes and saves no ending. The second one is also its answer to a purchase that has ended.
  for (const code of ['store_busy', 'invalid_state']) {
    world.on('service.cancel', async () => { throw coded(code); });
    const { saved } = await repeated(run);
    assert.deepEqual([world.readers.operation(id).status, saved.approval1.closed, saved.held, world.count('guard.closeBinding')], ['agreement_pending', false, BOTH, 0], code);
  }
});
