import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { recordedOrder } from './recorded-order.mjs';

const { fillTo } = await import('./approval-archive-child.mjs');
const { createColdStatus } = await import('../../src/cold-status.mjs');
const { operationIsOver } = await import('../../src/approval-records.mjs');

/** `isWhole` moves the entry and accounting rows too. */
async function moved(t, isWhole) {
  const fixture = await recordedOrder(t), { world, id, resume } = fixture;
  const ended = await resume(world);
  assert.equal(ended.status, 'order_recorded_never_paid');
  const { debits, held } = await world.saved(id);
  assert.deepEqual(held, []);
  assert.deepEqual(debits.map(row => row.settlements.length), [1, 1]);
  const { journal } = world, saved = await journal.read();
  await fillTo(journal, 530_000);
  await journal.withLock(async owner => {
    const released = world.lane.releasedStages();
    const count = await journal.archiveApprovals(owner, (key, stages) =>
      operationIsOver(world.readers.operation(key)) && stages.every(stage => released(key, false, false, isWhole).includes(stage)) && (isWhole ? 'ended' : true));
    assert.equal(count, 1);
    const { accounting, ...approvals } = journal.archivedApproval(owner, id);
    assert.deepEqual(approvals, { approvals: saved.approvals[id], useIntents: saved.useIntents[id] });
    assert.deepEqual(accounting?.entry, isWhole ? saved.entries[id] : undefined);
  });
  const after = await journal.read();
  assert.equal(after.approvals[id], undefined);
  assert.equal(after.useIntents[id], undefined);
  assert.deepEqual(after.entries[id], isWhole ? undefined : saved.entries[id]);
  assert.equal(after.reservations.some(row => row.purchaseId === id), !isWhole);
  return { ...fixture, debits, ended };
}

const cold = (w, id) => createColdStatus({ keystorePath: w.keystorePath, chainRpcUrl: 'https://example.invalid' }, w.reconciliation.heldStep)(id);
const verify = (w, id) => w.journal.withLock(owner => w.readers.walletEnding.verify({ owner, journal: w.journal, ledger: w.ledger, id }));

async function startNext(w, { id, debits, ended }, calls) {
  const checks = w.count('walletEnding.verify');
  const later = await w.startAnchored('second-report', { newPurchase: true });
  assert.equal(later.startRes.code, null, later.startRes.error?.stack);
  assert.notEqual(later.id, id);
  assert.equal(w.reconciliation.heldStep(id), null);
  assert.equal(w.count('walletEnding.verify') - checks, 0);
  assert.equal((await w.buyer.status(id)).message, ended.message);
  assert.equal((await cold(w, id)).message, ended.message);
  assert.deepEqual((await w.saved(id)).debits, debits);
  assert.equal(w.count('service.cancel'), calls);
}

for (const [what, isWhole] of [['approvals', false], ['whole records', true]]) test(`moved ${what} support fresh proof, repeated readback and a new purchase in the same session`, async t => {
  const fixture = await moved(t, isWhole), { world, id, resume, ended, debits } = fixture;
  const before = world.effects(), checks = world.count('walletEnding.verify');
  await verify(world, id);
  await world.payDriver.endUnclaimed();
  assert.equal((await resume(world)).message, ended.message);
  assert.equal(world.count('walletEnding.verify'), checks);
  assert.deepEqual((await world.saved(id)).debits, debits);
  assert.deepEqual(world.effects(), before);
  assert.equal(world.count('service.cancel'), 1);
  await startNext(world, fixture, 1);
});

test('an unpaid end that moved whole is read again after a restart and lets the next purchase start', async t => {
  const fixture = await moved(t, true), { id, restart, debits, ended } = fixture, before = await fixture.world.journal.read();
  const world = await restart(fixture.world);
  assert.equal(world.reconciliation.heldStep(id), null);
  assert.equal((await world.buyer.status(id)).message, ended.message);
  assert.deepEqual((await world.saved(id)).debits, debits);
  assert.equal((await world.journal.read()).revision, before.revision, 'reading a moved purchase writes nothing');
  await startNext(world, fixture, 0);
});

test('a new purchase stops before it is prepared while the history of an order that moved whole no longer proves its end', async t => {
  const fixture = await moved(t, true), { id, restart, debits } = fixture;
  let { world } = fixture;
  const event = world.db.prepare("SELECT seq FROM operation_events WHERE type = 'approved' AND operation_id = ?").get(id);
  const set = type => world.db.prepare('UPDATE operation_events SET type = ? WHERE operation_id = ? AND seq = ?').run(type, id, event.seq);
  /** The order is named, and nothing is prepared, saved, signed or sent. */
  const stops = async () => {
    const before = world.effects(), saved = await world.journal.read(), prepared = world.count('service.prepare');
    await assert.rejects(world.payDriver.endUnclaimed(), error => error.details?.operationId === id);
    await assert.rejects(world.buyer.buy(world.requestOf('second-report', { newPurchase: true })), error => error.details?.operationId === id);
    assert.equal(world.count('service.prepare'), prepared);
    assert.deepEqual(world.effects(), before);
    assert.deepEqual((await world.journal.read()).entries, saved.entries);
    assert.deepEqual((await world.saved(id)).debits, debits);
  };
  set('payment_nonce_used');
  await stops();
  world = await restart(world);
  assert.equal(world.reconciliation.heldStep(id), 'unmatched-reservation');
  await stops();
  // With the whole history back, the same wallet can buy again.
  set('approved');
  world = await restart(world);
  await startNext(world, fixture, 0);
});

test('without the archive a new purchase stops, and a failed read names no order that has ended', async t => {
  const { world, id } = await moved(t, true), file = world.keystorePath + '.purchase-approvals.json', text = readFileSync(file, 'utf8');
  const unavailable = new Error('journal unavailable');
  world.on('journal.read', () => { world.on('journal.read'); throw unavailable; });
  await assert.rejects(world.payDriver.endUnclaimed(), error => error === unavailable);
  unlinkSync(file);
  await assert.rejects(world.payDriver.endUnclaimed(), { code: 'approval_archive_missing' });
  writeFileSync(file, text, { mode: 0o600 });
  await world.payDriver.endUnclaimed();
  assert.equal(world.reconciliation.heldStep(id), null);
});

test('a new purchase after restart requires the sealed approvals of the ended payment', async t => {
  const fixture = await moved(t), { id, restart, debits } = fixture;
  let { world } = fixture;
  const file = world.keystorePath + '.purchase-approvals.json';
  const text = readFileSync(file, 'utf8'), changed = JSON.parse(text);
  changed.moved[id].approvals[2].closedRevision++;
  for (const state of ['missing', 'damaged', 'changed']) {
    const before = world.effects();
    if (state === 'missing') unlinkSync(file);
    else writeFileSync(file, state === 'damaged' ? '{' : JSON.stringify(changed));
    for (const view of [await world.buyer.status(id), await cold(world, id)]) {
      assert.equal(view.outcome.class, 'unknown');
      assert.match(view.message, /payment outcome is unknown/i);
    }
    await assert.rejects(verify(world, id), { code: state === 'missing' ? 'approval_archive_missing' : 'approval_archive_invalid' });
    await assert.rejects(world.payDriver.endUnclaimed(), error => error.details?.operationId === id);
    assert.deepEqual((await world.saved(id)).debits, debits);
    assert.deepEqual(world.effects(), before);
    const next = await restart(world);
    assert.equal(next.reconciliation.heldStep(id), 'unmatched-reservation');
    for (const view of [await next.buyer.status(id), await cold(next, id)]) {
      assert.equal(view.outcome.class, 'held');
      assert.equal(view.outcome.code, 'purchase_held_unmatched');
      assert.equal(view.next, 'none');
      assert.doesNotMatch(view.message, /seller was not paid/i);
    }
    const start = next.effects();
    await assert.rejects(next.payDriver.endUnclaimed(), error => error.details?.operationId === id);
    assert.deepEqual(next.effects(), start);
    assert.deepEqual((await next.saved(id)).debits, debits);
    writeFileSync(file, text, { mode: 0o600 });
    world = await restart(next);
    assert.equal(world.count('walletEnding.verify'), 0);
    assert.equal(world.reconciliation.heldStep(id), null);
    assert.deepEqual((await world.saved(id)).debits, debits);
  }
  await startNext(world, fixture, 0);
});
