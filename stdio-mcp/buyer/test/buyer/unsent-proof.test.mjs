// Earlier unsent marks are checked against the order in the wallet history, including after approval closure.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { BOTH, NOTHING, runStart, sentOf } from '../helpers/start-checks.mjs';
import { createStartWorld, HOUR, START } from '../helpers/start-world.mjs';
import { appendRecord, assertBlocksNext, buyNext, FAULTS, fileRecords, newHome, orderRecords, OTHER_LISTING, REAL, released, standing } from '../helpers/unsent-anchor.mjs';

const step = 'anchor-readback-unavailable';
const release = (world, id) => world.journal.withLock(owner => world.reconciliation.release(owner, id));
const reopen = (t, home) => createStartWorld(t, { home, ...REAL, startAt: START + HOUR / 60 });
const withheld = ['p:signed', 'p:confirm-started', 'p:confirm-withheld'];

// These closes predate the saved proof that the key was never called. Keep the client's request digest and both debits.
async function closeWithoutProof(world) {
  await world.close();
  const saved = JSON.parse(readFileSync(world.journalFile, 'utf8'));
  for (const [id, slots] of Object.entries(saved.useIntents)) {
    const slot = slots['1:anchor-create'];
    assert.deepEqual([slot.closed, slot.writeState, slot.unsigned.purchaseId], [true, 'unsent', id]);
    delete slot.unsigned;
  }
  writeFileSync(world.journalFile, JSON.stringify(saved));
}

for (const [label, closed, states, change] of [
  ['open mark without history', false, []],
  ['closed mark without history', true, []],
  ['closed mark with a signature', true, ['p:signed']],
  ['closed mark with an unknown confirmation', true, ['p:signed', 'p:confirm-started', 'p:confirm-unknown']],
  ['closed mark with another order at the same nonce', true, withheld, content => { content.data[1].metadata.logicalAddress += '-other'; }],
  ['closed mark with the approved order at a different nonce', true, withheld, content => { content.nonce++; }],
  ['closed mark with the approved order and withheld confirmation', true, withheld],
  ['closed mark with the approved signature held before confirmation', true, ['p:signed', 'p:signed-held']],
]) test(label, async t => {
  let open;
  const home = newHome(t), { world, id, saved } = await runStart(t, { home, ...REAL, before(given) {
    FAULTS.connection(given);
    given.on('service.cancel', run => {
      open = readFileSync(given.journalFile);
      return run();
    });
  } });
  assert.deepEqual(await standing(world, id), released());
  assert.equal(await release(world, id), true);
  assert.deepEqual(sentOf(world.effects()), NOTHING);
  await closeWithoutProof(world);

  const file = world.journalFile, finished = readFileSync(file);
  writeFileSync(file, open);
  if (states.length) {
    const writer = await createStartWorld(t, { home, ...REAL, skipReconcileRun: true });
    await fileRecords(writer, id, states, { change });
    await writer.close();
  }
  if (closed) writeFileSync(file, finished);
  const next = await reopen(t, home), proven = !change && (states === withheld || states.includes('p:signed-held'));
  assert.equal(next.reconciliation.heldStep(id), proven ? null : step);
  assert.equal(await release(next, id), proven);
  assert.equal(next.count('service.retireUnsentAgreementPlan'), 0);
  const result = await next.saved(id);
  assert.equal(result.approval1.closed, closed);
  assert.equal(result.slots['1:anchor-create'].closed, closed);
  assert.deepEqual(result.held, BOTH);
  assert.deepEqual(result.debits, saved.debits);
  const repeat = await next.buy();
  assert.equal(repeat.value?.purchaseId, id, repeat.message);
  assert.ok(repeat.value.message.includes(proven ? 'was not sent to the network' : 'not known whether its order record was sent'));
  if (proven) {
    assert.deepEqual(await standing(next, id), released());
    if (states === withheld) {
      const [, started] = await orderRecords(next);
      await appendRecord(next, { ...started, state: 'confirm-acknowledged' });
      await next.journal.withLock(owner => next.reconciliation.run(owner, { purchaseId: id }));
      assert.equal(next.reconciliation.heldStep(id), step);
      assert.throws(() => next.reconciliation.requireReconciled(id), { step });
      await assertBlocksNext(next, id);
      assert.deepEqual(next.pages, []);
      assert.deepEqual((await next.saved(id)).debits, saved.debits);
    }
  } else if (closed) {
    assert.throws(() => next.reconciliation.requireReconciled(), { step });
    const attempt = await buyNext(next);
    assert.deepEqual([next.pages.length, attempt.code, attempt.sent], [0, 'purchase_wallet_blocked', NOTHING]);
    assert.ok(attempt.message.includes(id));
  } else await assertBlocksNext(next, id);
  assert.deepEqual(sentOf(next.effects()), NOTHING);
  await next.close();
});

test('two closed orders at the same nonce each require their own withheld confirmation', async t => {
  const home = newHome(t), marks = [];
  const { world, id } = await runStart(t, { home, ...REAL, before(given) {
    FAULTS.connection(given);
    given.on('service.cancel', run => {
      marks.push(readFileSync(given.journalFile));
      return run();
    });
  } });
  FAULTS.connection(world);
  await world.buy(OTHER_LISTING, { newPurchase: true });
  const second = world.newest().id;
  assert.notEqual(second, id);
  assert.deepEqual(await standing(world, id), released());
  assert.deepEqual(await standing(world, second), released());
  await closeWithoutProof(world);
  const file = world.journalFile, finished = readFileSync(file);
  const nonces = [];
  for (const [index, purchaseId] of [id, second].entries()) {
    writeFileSync(file, marks[index]);
    const writer = await createStartWorld(t, { home, ...REAL, skipReconcileRun: true });
    const slot = (await writer.saved(purchaseId)).slots['1:anchor-create'];
    nonces.push(JSON.parse(slot.originalRequest).params[0].transaction.content.nonce);
    await fileRecords(writer, purchaseId, index ? withheld : ['p:signed', 'p:confirm-started', 'p:confirm-unknown']);
    await writer.close();
  }
  assert.equal(nonces[0], nonces[1]);
  writeFileSync(file, finished);
  const next = await reopen(t, home);
  assert.equal(next.reconciliation.heldStep(second), step);
  assert.equal(next.reconciliation.heldStep(id), step);
  assert.deepEqual(sentOf(next.effects()), NOTHING);
});

test('a closed order with no wallet records blocks a new purchase before its first page', async t => {
  const home = newHome(t), { world, id, saved } = await runStart(t, { home, ...REAL, before: FAULTS.connection });
  assert.deepEqual(await standing(world, id), released());
  assert.deepEqual(sentOf(world.effects()), NOTHING);
  await closeWithoutProof(world);
  const next = await reopen(t, home);
  const attempt = await buyNext(next);
  assert.deepEqual([next.pages.length, next.count('page.prepare'), attempt.code, attempt.sent], [0, 0, 'purchase_wallet_blocked', NOTHING]);
  assert.ok(attempt.message.includes(id));
  assert.deepEqual((await next.saved(id)).debits, saved.debits);
});
