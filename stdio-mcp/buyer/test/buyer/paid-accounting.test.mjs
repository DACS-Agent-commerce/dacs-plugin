import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {test} from 'node:test';
import {client, dem, HOUR, SENT, STAGES, world} from './reconcile-fixture.mjs';
import {READ_BACK, releaseGuard, report, setStage} from './purchase-world.mjs';

const {approvalsOf, paidRequest} = await import('./approval-archive-child.mjs');
const {addBinding, addIntent, keptRequest, markIssued} = await import('../../src/approval-records.mjs');
const {createPurchaseJournal, checkArchivedAccounting} = await import('../../src/journal.mjs');
const {createReservationLane} = await import('../../src/reservation-lane.mjs');

async function purchase(w, key) {
  const purchaseId = await w.buy(key, {anchor: SENT, bindAnchor: false}), op = w.readers.operation(purchaseId);
  const {signedProjection} = op.state.protocol.agreement;
  await w.locked(async owner => {
    await w.lanes.bindReservedWrite(owner, {...w.binding(purchaseId, 'anchor'), reservedWriteId: client.readAnchorReservedWriteId(op)});
    const slot = '2:payment';
    await w.journal.updateApprovals(owner, section => addIntent(addBinding(section,
      {purchaseId, approval: 2, binding: approvalsOf(purchaseId).approval2}),
    {purchaseId, slot, kept: keptRequest(paidRequest(purchaseId, 'payment'))}));
    await w.journal.updateApprovals(owner, section => markIssued(section, {purchaseId, slot}));
  });
  await w.pay(purchaseId, {guard: false});
  await releaseGuard(w, purchaseId);
  const hash = signedProjection.hash.split('').reverse().join('');
  await w.land(purchaseId, hash);
  assert.equal((await report(w, purchaseId, hash)).operation.status, 'settled_verified');
  w.native.state.nonce++;
  const evidence = {txHash: signedProjection.hash, nonce: signedProjection.content.nonce, chainIdentity: op.terms.domain.chainIdentity};
  w.answer = (operationId, stage) => stage === 'anchor' ? {operationId, stage, status: 'verified', evidence}
    : client.verifyDealPassive({service: w.service, accountId: w.accountId, operationId, stage});
  return purchaseId;
}
const archived = (w, id) => w.locked(owner => w.journal.archivedApproval(owner, id));
const file = w => w.keystoreRealPath + '.purchase-approvals.json';

test('settled delivery keeps the active file bounded and reopens every old binding and debit exactly once', async t => {
  const w = await world(t, {cap: 50n}), ids = [], sizes = [];
  await w.run();
  for (let n = 0; n < 6; n++) {
    // The limit funds one reservation per day. Filing never refunds yesterday's payment.
    if (n) w.clock.offset += 24 * HOUR;
    const purchaseId = await purchase(w, 'order-' + n);
    ids.push(purchaseId);
    setStage(w, purchaseId, 'completed', READ_BACK);
    const effects = {...w.transport}, verify = w.answer;
    if (!n) {
      w.answer = (id, stage) => stage === 'anchor' ? {operationId: id, stage, status: 'unavailable'} : verify(id, stage);
      await w.run({purchaseId});
      assert.equal(w.record(purchaseId, 'anchor').released, false);
      assert.ok(w.entry(purchaseId));
      assert.ok(w.saved().approvals[purchaseId]);
      w.answer = verify;
    }
    await w.run({purchaseId});
    assert.deepEqual(w.transport, effects);
    const doc = w.saved();
    assert.equal(doc.active, null);
    assert.deepEqual(doc.entries, {});
    assert.deepEqual(doc.approvals, {});
    assert.deepEqual(doc.useIntents, {});
    for (const name of ['reservations', 'moves', 'settlementIntents', 'resolutionAudit']) assert.deepEqual(doc[name] ?? [], []);
    sizes.push(fs.statSync(w.journalFile).size);
    const {accounting, approvals} = await archived(w, purchaseId);
    assert.ok(approvals[1].closed && approvals[2].closed);
    assert.equal(accounting.entry.payment, 'done');
    assert.equal(accounting.reservations.length, 2);
    assert.equal(accounting.settlementIntents.length, 2);
    assert.equal(w.ledger.remainingToday() + w.charged(purchaseId, 'anchor') + w.charged(purchaseId, 'payment'), 50n * dem);
  }
  assert.ok(Math.max(...sizes) - Math.min(...sizes) < 4, sizes.join(', '));
  const before = w.bytes(), spent = w.spent(), effects = {...w.transport};
  await w.start();
  await w.run();
  for (const purchaseId of ids) {
    await w.run({purchaseId});
    assert.equal(w.gate(purchaseId), 'open');
    const {accounting} = await archived(w, purchaseId);
    for (const stage of STAGES) {
      const row = w.record(purchaseId, stage), intent = accounting.settlementIntents.find(i => i.stage === stage);
      assert.equal(row.settlements.length, 1);
      assert.equal(intent.settlementId, row.settlements[0].id);
      assert.ok(row.released && w.charged(purchaseId, stage) > 0n);
    }
  }
  await w.locked(async owner => {
    const {matched, unmatched} = await w.lanes.reconcileAtOpen(owner);
    assert.deepEqual(unmatched, []);
    assert.equal(matched.length, 2 * ids.length);
    assert.equal(w.journal.liveView().settlementIntents.length, matched.length);
  });
  assert.deepEqual(w.bytes(), before);
  assert.equal(w.spent(), spent);
  assert.deepEqual(w.transport, effects);
  // The archived copy must neither recreate missing debits nor allow an older purchase store to resume.
  const empty = createReservationLane({journal: w.journal, ledger: {keyedAll: () => []}, clock: () => new Date(w.clock.now())});
  const {unmatched} = await w.locked(owner => empty.reconcileAtOpen(owner));
  assert.deepEqual(unmatched.map(row => row.purchaseId).sort(), [...ids].sort());
  await w.start();
  setStage(w, ids[0], 'completed', {bundle: {buyerCopyReadBack: false}});
  await assert.rejects(w.run(), {code: 'purchase_budget_reconciliation_required'});
  assert.deepEqual(w.bytes(), before);
  assert.deepEqual(w.transport, effects);
});

test('legacy approvals stay readable, a missing copy or failed readback keeps rows, and restart finishes the interrupted move', async t => {
  const w = await world(t);
  await w.run();
  const purchaseId = await purchase(w, 'first');
  setStage(w, purchaseId, 'completed', {bundle: {buyerCopyReadBack: false}});
  await w.run({purchaseId});
  assert.equal((await archived(w, purchaseId)).accounting, undefined);
  const saved = w.saved(), before = w.bytes(), effects = {...w.transport};
  assert.equal(saved.entries[purchaseId].payment, 'done');
  assert.equal(saved.settlementIntents.filter(row => row.release && row.state === 'done').length, 2);
  await w.start();
  await w.run();
  assert.deepEqual(w.bytes(), before);
  setStage(w, purchaseId, 'completed', READ_BACK);
  const path = file(w);
  let filed = false;
  const journal = createPurchaseJournal({keystorePath: w.keystorePath, fsImpl: {...fs,
    renameSync(from, to) { fs.renameSync(from, to); if (to === path) filed = true; },
    readFileSync(name, ...args) {
      if (filed && name === path) throw Object.assign(new Error('readback'), {code: 'EIO'});
      return fs.readFileSync(name, ...args);
    },
  }});
  await journal.open();
  await assert.rejects(journal.withLock(owner => journal.archiveApprovals(owner, () => true, undefined, purchaseId,
    w.readers.operation(purchaseId))), {code: 'approval_archive_invalid'});
  assert.ok(filed);
  assert.deepEqual(w.bytes(), before);
  const cut = fs.readFileSync(path, 'utf8'), damaged = JSON.parse(cut);
  damaged.moved[purchaseId].accounting.settlementIntents.pop();
  fs.writeFileSync(path, JSON.stringify(damaged));
  await assert.rejects(archived(w, purchaseId), {code: 'approval_archive_conflict'});
  await w.run({purchaseId});
  assert.deepEqual(w.bytes(), before);
  fs.writeFileSync(path, cut);
  await w.start();
  await w.run();
  assert.equal(w.entry(purchaseId), undefined);
  const {accounting} = await archived(w, purchaseId);
  assert.deepEqual(accounting.entry, saved.entries[purchaseId]);
  assert.deepEqual(accounting.reservations, saved.reservations);
  assert.deepEqual(accounting.settlementIntents, saved.settlementIntents);
  assert.equal(w.bytes()[0], before[0]);
  assert.deepEqual(w.transport, effects);
  const snapshot = await w.journal.read();
  checkArchivedAccounting(snapshot);
  fs.writeFileSync(path, JSON.stringify(damaged));
  assert.throws(() => checkArchivedAccounting(snapshot), {code: 'approval_archive_invalid'});
  await assert.rejects(w.locked(() => w.journal.liveView()), {code: 'approval_archive_invalid'});
});

const LISTS = ['reservations', 'moves', 'settlementIntents', 'resolutionAudit'];
/** What the lane, the ledger and the gate say about one purchase, wherever its rows are saved. */
const answers = (w, id) => w.locked(owner => {
  const view = w.journal.liveView();
  return {entry: view.entries[id], rows: LISTS.map(name => view[name].filter(row => row.key.includes(id))), released: w.lanes.releasedStages()(id, false, true),
    approval: w.journal.archivedApproval(owner, id).approvals, charged: STAGES.map(stage => w.charged(id, stage)), left: w.ledger.remainingToday(), gate: w.gate(id)};
});

test('a paid purchase leaves whole only once it is rejected, and every answer about it stays the same', async t => {
  const w = await world(t);
  await w.run();
  const id = await purchase(w, 'rejected');
  // An older version filed the approvals of such a purchase and left its other rows.
  for (const [stage, more] of [['payment-evidenced'], ['delivered'], ['awaiting-countersignature'], ['completed', {bundle: {buyerCopyReadBack: false}}]]) {
    setStage(w, id, stage, more);
    await w.run({purchaseId: id});
    assert.equal(w.entry(id).payment, 'done', stage);
    assert.equal((await archived(w, id)).accounting, undefined, stage);
  }
  const older = w.saved(), before = await answers(w, id), [ledger] = w.bytes(), effects = {...w.transport};
  assert.equal(before.rows[0].length, 2);
  setStage(w, id, 'delivery-rejected', {delivery: null});
  await w.start();
  assert.deepEqual(w.saved(), older, 'opening alone changes nothing');
  await w.run();
  const moved = w.saved();
  assert.deepEqual(moved.entries, {});
  for (const name of LISTS) assert.deepEqual(moved[name] ?? [], [], name);
  assert.equal(moved.revision, older.revision + 1);
  assert.deepEqual(await answers(w, id), before);
  const files = w.bytes(), archive = fs.readFileSync(file(w), 'utf8');
  assert.equal(files[0], ledger);

  // A repeat and a restart write nothing more.
  await w.run({purchaseId: id});
  await w.start();
  await w.run();
  assert.deepEqual([w.bytes(), fs.readFileSync(file(w), 'utf8'), w.transport], [files, archive, effects]);
  assert.deepEqual(await answers(w, id), before);

  // An older purchase store that shows the delivery as open holds the wallet and changes no file.
  setStage(w, id, 'delivered');
  await w.start();
  await assert.rejects(w.run(), {code: 'purchase_budget_reconciliation_required'});
  assert.deepEqual(w.bytes(), files);
});

test('a stop between the two writes leaves a rejected purchase in both files, and the next start finishes the move once', async t => {
  const w = await world(t);
  await w.run();
  const id = await purchase(w, 'cut'), path = file(w);
  setStage(w, id, 'delivered');
  await w.run({purchaseId: id});
  setStage(w, id, 'delivery-rejected', {delivery: null});
  const before = w.bytes(), rows = await answers(w, id);
  const cut = createPurchaseJournal({keystorePath: w.keystorePath, fsImpl: {...fs, renameSync(from, to) {
    if (to === w.journalFile) throw Object.assign(new Error('stopped'), {code: 'EIO'});
    fs.renameSync(from, to);
  }}});
  await cut.open();
  await assert.rejects(cut.withLock(owner => cut.archiveApprovals(owner, () => true, undefined, id, w.readers.operation(id))), {code: 'EIO'});
  const copy = fs.readFileSync(path, 'utf8');
  assert.deepEqual(JSON.parse(copy).moved[id].accounting.entry, w.entry(id));
  assert.deepEqual(w.bytes(), before);
  await w.start();
  assert.deepEqual(w.bytes(), before);
  await w.run();
  assert.equal(w.entry(id), undefined);
  assert.equal(w.saved().revision, JSON.parse(before[1]).revision + 1);
  assert.equal(fs.readFileSync(path, 'utf8'), copy);
  assert.deepEqual(await answers(w, id), rows);
  const done = w.bytes();
  await w.start();
  await w.run();
  assert.deepEqual([w.bytes(), fs.readFileSync(path, 'utf8')], [done, copy]);
});

test('a fresh group stays active until its complete file reads back, including operator history', async t => {
  const w = await world(t);
  await w.run();
  const id = await purchase(w, 'fresh'), path = file(w);
  setStage(w, id, 'completed', READ_BACK);
  fs.mkdirSync(path);
  await w.run({purchaseId: id});
  assert.equal(w.entry(id).payment, 'done');
  assert.ok(w.saved().approvals[id][2].closed);
  fs.rmdirSync(path);

  const {key, stage, settlementId} = w.intents(id).find(row => row.stage === 'anchor');
  await w.edit(doc => {
    doc.resolutionAudit = [{purchaseId: id, key, stage, kind: 'replay-settlement', state: 'pending', operatorId: 'fixture',
      assertedAt: new Date(w.clock.now()).toISOString(), target: {settlementId}}];
  });
  const move = journal => journal.withLock(owner => journal.archiveApprovals(owner, () => true, undefined, id, w.readers.operation(id)));
  assert.equal(await move(w.journal), 0);
  assert.equal(fs.existsSync(path), false);
  await w.edit(doc => { doc.resolutionAudit[0].state = 'done'; });

  const saved = w.saved(), before = w.bytes();
  const interrupted = createPurchaseJournal({keystorePath: w.keystorePath, fsImpl: {...fs,
    readFileSync(name, ...args) {
      const bytes = fs.readFileSync(name, ...args);
      if (name !== path) return bytes;
      const archive = JSON.parse(bytes);
      archive.moved[id].accounting.reservations.pop();
      return JSON.stringify(archive);
    },
  }});
  await interrupted.open();
  await assert.rejects(move(interrupted), {code: 'approval_archive_conflict'});
  assert.deepEqual(w.bytes(), before);
  assert.equal(await archived(w, id), null);
  const proof = fs.readFileSync(path, 'utf8');
  await w.start();
  await w.run();
  assert.equal(w.entry(id), undefined);
  assert.deepEqual(w.saved().resolutionAudit, []);
  const {accounting} = await archived(w, id);
  assert.deepEqual(accounting.resolutionAudit, saved.resolutionAudit);
  assert.deepEqual(accounting.settlementIntents, saved.settlementIntents);
  assert.deepEqual(accounting.reservations, saved.reservations);
  assert.equal(fs.readFileSync(path, 'utf8'), proof);
  assert.equal(w.bytes()[0], before[0]);
});
