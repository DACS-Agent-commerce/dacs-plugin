// The proof that the key was never called for an order record is saved with its close, and frees the wallet after a restart. Without that save,
// and for an order record that was signed, the wallet stays held.
import assert from 'node:assert/strict';
import test from 'node:test';
import { NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { startChild } from '../helpers/start-child.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { assertBlocksNext, assertBuysNext, documentOf, endUnsigned, FAULTS, newHome, REAL, RECORD, released, standing, stillHeld, unlockKilled } from '../helpers/unsent-anchor.mjs';

const { idOf } = await import('./approval-archive-child.mjs');
const { gateRefusalText, walletBlockedText } = await import('../../src/purchase-gates.mjs');
const { blockedWalletDetails } = await import('../../src/seller-output.mjs');
const reopen = (t, home) => createStartWorld(t, { home, startAt: START + HOUR / 60, ...REAL });
/** Ended with the closing mark, but its slot was not closed. */
const marked = plansGivenUp => ({ ...stillHeld({ status: 'cancelled', writeState: 'unsent', heldStep: 'anchor-readback-unavailable' }), ends: 1, plansGivenUp });

for (const name of ['connection', 'deadline']) test(`an order record that failed before its signature (${name}) does not block the wallet after a restart`, async t => {
  const { home, id, debits } = await endUnsigned(t, FAULTS[name]), { unsigned, ...slot } = documentOf(home).useIntents[id][RECORD];
  assert.deepEqual([slot.closed, slot.writeState, unsigned.purchaseId, unsigned.originalRequestHash], [true, 'unsent', id, slot.originalRequestHash]);
  const world = await reopen(t, home);
  assert.deepEqual([await standing(world, id), sentOf(world.effects())], [released(), NOTHING]);
  await assertBuysNext(world, id);
  assert.deepEqual((await world.saved(id)).debits, debits);
  await world.close();
  // The next purchase signed its own order record, with the same nonce. That says nothing about the first one.
  const again = await reopen(t, home);
  assert.deepEqual([await standing(again, id), (await again.saved(id)).debits, sentOf(again.effects())], [released(), debits, NOTHING]);
});

test('a stop between the proof and its save keeps the wallet held', async t => {
  const home = newHome(t), { signal, log } = await startChild(t, { home, ...REAL, fault: 'connection', killAt: { name: 'saves.updateApprovals', call: 2, when: 'before' } }).ended;
  assert.equal(signal, 'SIGKILL', log);
  await unlockKilled(home);
  for (let restart = 1; restart <= 2; restart++) {
    const world = await reopen(t, home), { id } = world.newest();
    assert.equal(documentOf(home).useIntents[id][RECORD].unsigned, undefined);
    assert.deepEqual([await standing(world, id), sentOf(world.effects())], [marked(2), NOTHING]);
    await assertBlocksNext(world, id);
    await world.close();
  }
});

test('an order record that was signed and never sent gets no proof and stays held after a restart', async t => {
  const home = newHome(t), { world, id, effects } = await runStart(t, { home, ...REAL, before: FAULTS.signed });
  assert.deepEqual([sentOf(effects), documentOf(home).useIntents[id][RECORD].unsigned], [{ signatures: 1, confirms: 0, broadcasts: 0 }, undefined]);
  await world.close();
  const again = await reopen(t, home);
  assert.deepEqual([await standing(again, id), sentOf(again.effects())], [marked(1), NOTHING]);
  await assertBlocksNext(again, id);
});

test('a refusal that no saved record can clear says so and gives no advice to try again', () => {
  const id = idOf(1);
  for (const paying of [false, true]) {
    const text = walletBlockedText(id, 'anchor', paying, true), details = { blockingPurchaseId: id, stage: 'anchor', paying, final: true };
    assert.match(text, /blocked for good by purchase .* no saved record can ever prove it now\. Asking again or restarting this server does not free the wallet\./);
    assert.doesNotMatch(text, /try again|trying again|check again|may free/i);
    const blocked = given => Object.assign(new Error('blocked'), { code: 'purchase_wallet_blocked', details: given });
    assert.deepEqual(blockedWalletDetails(blocked(details)), details);
    assert.equal(gateRefusalText(blocked(details)), text);
    // Anything but a plain true keeps the text that every other hold has.
    const open = { ...details };
    delete open.final;
    for (const given of [open, { ...open, final: 'yes' }]) assert.deepEqual([blockedWalletDetails(blocked(given)), gateRefusalText(blocked(given))], [open, walletBlockedText(id, 'anchor', paying)]);
  }
});
