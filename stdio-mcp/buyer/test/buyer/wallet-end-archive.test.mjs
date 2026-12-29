import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { recordedOrder } from './recorded-order.mjs';

const { fillTo } = await import('./approval-archive-child.mjs');
const { createColdStatus } = await import('../../src/cold-status.mjs');
const { operationIsOver } = await import('../../src/approval-records.mjs');

async function moved(t) {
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
      operationIsOver(world.readers.operation(key)) && stages.every(stage => released(key).includes(stage)));
    assert.equal(count, 1);
    assert.deepEqual(journal.archivedApproval(owner, id), { approvals: saved.approvals[id], useIntents: saved.useIntents[id] });
  });
  const after = await journal.read();
  assert.equal(after.approvals[id], undefined);
  assert.equal(after.useIntents[id], undefined);
  assert.deepEqual(after.entries[id], saved.entries[id]);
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

test('moved approvals support fresh proof, repeated readback and a new purchase in the same session', async t => {
  const fixture = await moved(t), { world, id, resume, ended, debits } = fixture;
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
