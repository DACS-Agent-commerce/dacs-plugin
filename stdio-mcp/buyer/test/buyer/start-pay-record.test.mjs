// Saving the Pay record after authenticated anchor readback: journal first, then store, and Approval 1 close rules.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import '../helpers/start-resume-parts.mjs';
import { BOTH, coded, ONE_CREATE, REFUSAL, runStart, sentOf } from '../helpers/start-checks.mjs';
import { lastStartResumeParts } from '../helpers/start-resume-parts.mjs';
import { CEILING_OS, createStartWorld, SELLER, settle } from '../helpers/start-world.mjs';

const { createStartResume } = await import('../../src/start-resume.mjs');

const each = async (t, arms) => { for (const [name, arm] of Object.entries(arms)) await t.test(name, arm); };
const recordOf = ({ id, operation: { termsHash } }) => ({ state: 'started', agreementAnchor: 'done', payment: 'approved', termsHash, amountOs: '2500000000', feeCeilingOs: CEILING_OS, payee: SELLER.address, reservation: id });

test('Start saves the full Pay record only after the authenticated anchor readback, from the saved purchase and its own reservation', async t => {
  await t.test('both are saved once, the entry first, and Approval 1 is closed', async t => {
    const run = await runStart(t), { world, saved, view } = run, record = recordOf(run), again = await createStartWorld(t, { home: (await world.close(), world.home), startAt: world.clock.now() });
    assert.deepEqual([saved.entry, saved.record, (await again.journal.read()).active], [record, record, null]);
    // The same from a new process over the same files.
    const reread = await again.saved(run.id);
    assert.deepEqual([reread.entry, reread.record, reread.approval1.closed, reread.held], [record, record, true, BOTH]);
    const names = world.names('journal.updateUnderOwner', 'savedPurchases.savePurchase', 'guard.closeBinding', 'bridgeWallet.request');
    assert.deepEqual(names, ['bridgeWallet.request', 'journal.updateUnderOwner', 'savedPurchases.savePurchase', 'guard.closeBinding']);
    assert.deepEqual([view.outcome.class, view.outcome.code, view.next, world.count('lane.releaseUnsentStart')], ['progress', 'awaiting_approval', 'resume', 0]);
    // Closing Approval 1 drops the large bodies of the CREATE.
    assert.ok(!JSON.stringify(saved.slots).includes('exactCreate'));
  });
  /** A start that recorded its Agreement and could not save its Pay record. It offers no Pay and leaves Approval 1 open. */
  const unsaved = (run, code, left) => {
    assert.deepEqual([run.view?.outcome.class, run.view?.outcome.code, sentOf(run.effects), run.saved.approval1.closed === true, run.world.count('guard.closeBinding')], ['unknown', code, ONE_CREATE, false, 0], run.answer.message);
    assert.deepEqual([run.saved.entry, run.saved.record], left(run));
  };
  /** Change something right before Start builds its record. */
  const beforeRecord = change => world => { let isDone = false; world.on('bridgeWallet.request', async run => { const sent = await run(); if (!isDone) { isDone = true; await change(world); } return sent; }); };
  const ownerOf = world => world.argsOf('guard.beginStep').at(-1)[0];
  await each(t, {
    async 'the saved record fails, and a repeat in the same process writes only the record'(t) {
      const run = await runStart(t, { realReconciliation: true, before(world) { world.on('savedPurchases.savePurchase', () => { throw coded('purchase_store_full'); }); } }), { world, id } = run, record = recordOf(run);
      unsaved(run, 'purchase_store_full', () => [record, null]);
      world.on('savedPurchases.savePurchase', null);
      const writes = () => [world.count('journal.updateUnderOwner'), world.count('savedPurchases.savePurchase')], [entries, records] = writes(), asked = world.seller.requests.length, pages = world.pages.length;
      const repeat = () => createStartResume(lastStartResumeParts())({ purchaseId: id, operationId: id, stage: 'anchorReopen', approval: 1 });
      await repeat();
      const saved = await world.saved(id);
      assert.deepEqual([saved.entry, saved.record, saved.approval1.closed, saved.held], [record, record, true, BOTH]);
      assert.deepEqual([writes(), sentOf(world.effects()), world.seller.requests.length, world.pages.length], [[entries, records + 1], ONE_CREATE, asked, pages]);
      // Approval 1 is closed now, so one more repeat is refused and writes nothing.
      const journal = readFileSync(world.journalFile, 'utf8');
      assert.equal((await settle(repeat())).code, 'approval_binding_closed');
      assert.deepEqual([writes(), readFileSync(world.journalFile, 'utf8') === journal, (await world.saved(id)).record], [[entries, records + 1], true, record]);
    },
    async 'the saved record fails'(t) { unsaved(await runStart(t, { before(world) { world.on('savedPurchases.savePurchase', () => { throw coded('purchase_store_full'); }); } }), 'purchase_store_full', run => [recordOf(run), null]); },
    async 'an equal entry is there already'(t) {
      const run = await runStart(t, { before: beforeRecord(world => world.journal.updateUnderOwner(ownerOf(world), document => { document.entries[world.newest().id] = recordOf({ id: world.newest().id, operation: world.newest() }); })) });
      assert.deepEqual([run.view?.outcome.class, run.saved.entry, run.saved.record, run.world.count('journal.updateUnderOwner')], ['progress', recordOf(run), recordOf(run), 0]);
    },
    async 'another record is there already'(t) {
      const other = run => ({ ...recordOf(run), payee: '0x' + 'd'.repeat(64) });
      const run = await runStart(t, { before: beforeRecord(world => world.savedPurchases.savePurchase(world.newest().id, other({ id: world.newest().id, operation: world.newest() }), { owner: ownerOf(world) })) });
      unsaved(run, 'purchase_reservation_invalid', given => [null, other(given)]);
    },
    async 'the price differs from the reservation'(t) {
      const run = await runStart(t, { before(world) { world.on('journal.liveView', run => { const view = structuredClone(run()); for (const row of view.reservations ?? []) if (row.stage === 'payment') row.parts.priceOs = '2500000001'; return view; }); } });
      unsaved(run, 'purchase_reservation_invalid', () => [null, null]);
    },
    async 'the payment is not reserved'(t) {
      const run = await runStart(t, { before(world) { world.on('journal.liveView', run => { const view = structuredClone(run()); view.reservations = (view.reservations ?? []).filter(({ stage }) => stage !== 'payment'); return view; }); } });
      unsaved(run, 'purchase_reservation_invalid', () => [null, null]);
    },
    async 'the seller has not answered with its receipt'(t) {
      const run = await runStart(t, { before(world) { world.seller.refuse('/dacs/v1/commitments', REFUSAL); } });
      assert.deepEqual([run.saved.entry, run.saved.record, run.saved.approval1.closed === true, run.operation.state.protocol.sellerReceipt], [recordOf(run), recordOf(run), false, undefined]);
      assert.deepEqual(sentOf(run.effects), ONE_CREATE);
    },
  });
});
