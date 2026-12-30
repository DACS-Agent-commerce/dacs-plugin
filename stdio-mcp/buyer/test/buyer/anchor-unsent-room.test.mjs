// A purchase whose order record was never sent leaves the full history once the day of its reservation is over. Its amounts stay with that day.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { assertSaysKept, BOTH, NOTHING, ONE_CREATE, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, HOUR } from '../helpers/start-world.mjs';
import { FAULTS, newHome, OTHER_LISTING, REAL, released, standing } from '../helpers/unsent-anchor.mjs';

// These load the product too, so they come after the test world.
const { idOf, leaveRoom } = await import('./approval-archive-child.mjs');
const { archivableStages, withMoved } = await import('../../src/journal.mjs');
const { plainRefusal } = await import('../../src/outcomes.mjs');
const MAKES_ROOM = /A purchase that ended before its order record was sent makes room once the day of its reservation is over \(UTC\)\./;
const documentOf = world => JSON.parse(readFileSync(world.journalFile, 'utf8'));
const debitsOf = (world, id) => world.ledger.keyedAll().filter(row => row.purchaseId === id).map(({ stage, day, released, remaining }) => ({ stage, day, released, remaining }));
/** Fill the journal until one more purchase fits only if another one moves to the archive. */
const fill = world => world.journal.withLock(owner => leaveRoom(world.journal, owner, idOf(9999), { bound: 'section', short: 1 }));

test('a full history refuses a new purchase on the day of the reservation and says when there is room, and the day after it takes one', async t => {
  const { world, id } = await runStart(t, { home: newHome(t), ...REAL, before: FAULTS.connection }), { home } = world, charged = debitsOf(world, id);
  assert.deepEqual([await standing(world, id), charged.map(({ stage, released: isFree }) => [stage, isFree]).sort()], [released(), [['anchor', false], ['payment', false]]]);
  await fill(world);
  world.on('anchorPermit.requestWallet', null);
  const full = readFileSync(world.journalFile, 'utf8'), pages = world.pages.length, refused = await world.buy(OTHER_LISTING, { newPurchase: true });
  assert.deepEqual([refused.code, world.pages.length, sentOf(world.effects())], ['approval_record_full', pages, NOTHING]);
  assert.match(plainRefusal('approval_record_full'), MAKES_ROOM);
  assert.equal(readFileSync(world.journalFile, 'utf8'), full);

  world.advance(24 * HOUR);
  const next = await world.buy(OTHER_LISTING, { newPurchase: true });
  assert.deepEqual([next.code, next.value?.status, sentOf(world.effects())], [null, 'awaiting_approval', ONE_CREATE], next.message);
  const { approvals, useIntents, reservations } = documentOf(world), whole = withMoved(await world.journal.read(), id), { useIntents: moved, approvals: closed } = await world.journal.withLock(owner => world.journal.archivedApproval(owner, id));
  assert.deepEqual([id in approvals, id in useIntents, moved['1:anchor-create'].writeState, closed[1].closed], [false, false, 'unsent', true]);
  // Nothing was freed or moved to another day. Both reservations left the full file with the purchase and are still saved, in the archive.
  assert.deepEqual(reservations.filter(row => row.purchaseId === id), []);
  assert.deepEqual([debitsOf(world, id), whole.reservations.filter(row => row.purchaseId === id).map(({ state }) => state)], [charged, ['linked', 'linked']]);

  // A repeat of the same request shows the ending and changes nothing.
  const before = [readFileSync(world.journalFile, 'utf8'), world.history(id)], again = await world.buy();
  assert.deepEqual([again.code, again.value?.purchaseId, again.value?.status, again.value?.next], [null, id, 'cancelled', 'none'], again.message);
  assertSaysKept(again.value);
  assert.deepEqual([[readFileSync(world.journalFile, 'utf8'), world.history(id)], debitsOf(world, id), sentOf(world.effects())], [before, charged, ONE_CREATE]);
  const later = world.clock.now();
  await world.close();
  // The archive preserves the amounts and the proof that was saved with the close, so the restart does not hold the wallet.
  assert.equal(moved['1:anchor-create'].unsigned.purchaseId, id);
  const restarted = await createStartWorld(t, { home, startAt: later, ...REAL });
  assert.deepEqual([restarted.reconciliation.heldStep(id), (await restarted.saved(id)).held, debitsOf(restarted, id), sentOf(restarted.effects())], [null, BOTH, charged, NOTHING]);
});

test('only a closed purchase that sent nothing may leave with reserved amounts, and only its own stages are asked about', async t => {
  const { world, id } = await runStart(t, { ...REAL, before: FAULTS.connection }), saved = documentOf(world), other = idOf(9999);
  const changed = change => { const document = structuredClone(saved); change(document, document.useIntents[id]['1:anchor-create']); return archivableStages(document, id, other); };
  assert.deepEqual(changed(() => {}), ['anchor']);
  for (const [name, change] of Object.entries({
    'claimed': (_, slot) => { slot.writeState = 'claimed'; },
    'issued': (_, slot) => { slot.writeState = 'issued'; },
    'without a state': (_, slot) => { delete slot.writeState; },
    'not closed': (_, slot) => { slot.closed = false; },
    'a payment that was claimed too': (document, slot) => { document.useIntents[id]['2:payment'] = { ...slot, writeState: 'issued' }; },
    'a reservation that is still open': document => { document.reservations.find(row => row.purchaseId === id).state = 'open'; },
    'an open move to another day': document => { (document.moves ??= []).push({ stage: 'anchor', key: JSON.stringify([id, 'anchor']), moveId: 'm1:anchor', state: 'open' }); },
  })) assert.equal(changed(change), null, name);
  await world.journal.withLock(async () => {
    const stages = isUnsent => world.lane.releasedStages()(id, isUnsent);
    assert.deepEqual([stages(true), stages()], [null, null], 'on the day of the reservation');
    world.advance(24 * HOUR);
    assert.deepEqual([[...stages(true)].sort(), stages()], [BOTH, null], 'after it');
    world.advance(-48 * HOUR);
    assert.equal(stages(true), null, 'with a clock behind the reservation');
  });
});
