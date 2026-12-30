// Every purchase that is over leaves the journal whole, with its entry, reservations and settlements. These tests use the real journal, records,
// ledger, lane and guard on real files. No key, network, sleep or wall clock.
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import * as fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {addBinding, addIntent, APPROVAL_ARCHIVE_MAX_BYTES, closeSlots, endClaim, keptRequest, markIssued, movedApprovals} from '../../src/approval-records.mjs';
import {isReserved, PURCHASE_JOURNAL_MAX_BYTES, withMoved} from '../../src/journal.mjs';
import {hasPaymentBinding, plainRefusal} from '../../src/outcomes.mjs';
import {createPurchaseGates} from '../../src/purchase-gates.mjs';
import {approvalsOf, completed, DAY, filesOf, fillTo, finish, idOf, leaveRoom, openWorld, paidRequest, START, STAGES} from './approval-archive-child.mjs';

const childFile = fileURLToPath(new URL('./approval-archive-child.mjs', import.meta.url));
const ABOVE_TRIGGER = 530_000, LISTS = ['reservations', 'moves', 'settlementIntents', 'resolutionAudit'];
const ANCHOR = '1:anchor-create', RUNNING = idOf(50), NEXT = idOf(51), FULL = idOf(99);

function directory(t, prefix = 'finished-archive-') {
  const dir = fs.mkdtempSync(join(tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}
const text = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
const both = dir => { const {journal, archive} = filesOf(dir); return [text(journal), text(archive)]; };
const journalOf = dir => JSON.parse(both(dir)[0]);
const movedOf = dir => JSON.parse(both(dir)[1] ?? '{"moved":{}}').moved;
const locked = (w, work) => w.journal.withLock(work);
const approve = (w, owner, id) => w.guard.recordApproval1(owner, approvalsOf(id, {now: w.now}).approval1);
const moveAll = w => locked(w, owner => w.journal.archiveApprovals(owner, () => 'ended'));
const gatesOf = w => createPurchaseGates({journal: w.journal, lane: w.lane, readOperation: id => w.operations.get(id), service: {prepare: assert.fail}, assertPayeeAllowed: assert.fail});
const ledgerText = dir => fs.readdirSync(dir, {recursive: true}).filter(name => name.endsWith('spend-ledger.json')).map(name => text(join(dir, name))).join();
const temporary = dir => fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
async function refuses(dir, code, action) {
  const start = both(dir);
  await assert.rejects(async () => action(), {code});
  assert.deepEqual(both(dir), start, `${code} changes no file`);
}

/** Settle one stage through the lane with the outcome of an unpaid end: the payment failed, or its approval was taken back. */
const unpaid = (w, kind) => async (owner, id, stage) => {
  if (stage === 'anchor') return w.settle(owner, id, stage);
  await w.lane.bindReservedWrite(owner, {purchaseId: id, operationId: id, stage, reservedWriteId: `dem-transfer:${id}:7`});
  const {revision} = w.journal.liveView();
  const outcome = kind === 'revoked' ? {kind, bindingClosedRevision: revision, clientOperation: 'cancelled'} : {kind, feeOs: 1n, evidence: {}};
  return w.lane.settleStage(owner, {purchaseId: id, stage, settlementId: `${id}:${kind}`, outcome, historySeq: 1, expectedRevision: revision});
};
/** A purchase whose order record was claimed and then saved as never sent. It keeps its amounts for the day. */
async function neverSent(w, owner, id, status) {
  await approve(w, owner, id);
  await w.lane.reserveForPurchase(owner, {purchaseId: id, priceOs: 1_000_000_000n, storageReserveOs: 2_000_000_000n});
  const slot = {purchaseId: id, slot: ANCHOR};
  for (const change of [
    section => addIntent(section, {...slot, kept: keptRequest(paidRequest(id, 'anchor-create'))}), section => markIssued(section, {...slot, writeState: 'claimed'}),
    section => endClaim(section, {...slot, writeState: 'unsent'}), section => closeSlots(section, {purchaseId: id, approval: 1, closedRevision: w.journal.liveView().revision + 1}),
  ]) await w.journal.updateApprovals(owner, change);
  w.operations.set(id, {id, status});
}
/** Every end without a delivery, by the status the client saves. */
const ENDS = {
  payment_failed: (w, owner, id) => end(w, owner, id, 'payment_failed', {agreementAnchor: 'done', payment: 'failed'}, {settle: unpaid(w, 'failed-unused')}),
  payment_mismatch: (w, owner, id) => end(w, owner, id, 'payment_mismatch', {agreementAnchor: 'done', payment: 'done'}, {settle: w.settle}),
  cancelled: (w, owner, id) => end(w, owner, id, 'cancelled', {agreementAnchor: 'done', payment: 'approved'}, {issued: [ANCHOR], settle: unpaid(w, 'revoked')}),
  agreement_rejected: (w, owner, id) => end(w, owner, id, 'agreement_rejected', {agreementAnchor: 'done', payment: 'approved'}, {issued: [ANCHOR], settle: unpaid(w, 'revoked')}),
  terms_changed: (w, owner, id) => end(w, owner, id, 'terms_changed', {agreementAnchor: 'done', payment: 'approved'}, {issued: [ANCHOR], settle: unpaid(w, 'revoked')}),
  superseded: (w, owner, id) => neverSent(w, owner, id, 'superseded'),
  expired: (w, owner, id) => neverSent(w, owner, id, 'expired'),
};
async function end(w, owner, id, status, entry, options) {
  await finish(w, owner, id, {...options, operation: {id, status}});
  await w.journal.updateUnderOwner(owner, document => { document.entries[id] = entry; });
}

/** What the lane, the ledger and the readers of a saved snapshot say about these purchases, wherever their records are. */
async function answers(w, ids) {
  const file = await w.journal.read();
  return locked(w, async owner => {
    const view = w.journal.liveView(), section = w.journal.approvalView(owner), released = w.lane.releasedStages(), found = await w.lane.reconcileAtOpen(owner);
    const own = ids.map(id => {
      const {approvals, useIntents} = w.journal.archivedApproval(owner, id) ?? {approvals: section.approvals[id], useIntents: section.useIntents[id]};
      const saved = withMoved(file, id), rows = Object.fromEntries(LISTS.map(name => [name, view[name].filter(row => row.key.startsWith(`["${id}"`))]));
      assert.deepEqual([saved.entries[id], saved.approvals[id], saved.useIntents[id]], [view.entries[id], approvals, useIntents]);
      return {id, entry: view.entries[id], rows, approvals, useIntents, released: [released(id), released(id, true)], isReserved: isReserved(saved, id), isBound: hasPaymentBinding(saved, id)};
    });
    const matched = found.matched.map(row => JSON.stringify(row, (_, value) => typeof value === 'bigint' ? String(value) : value)).sort();
    return structuredClone({own, matched, unmatched: found.unmatched, left: w.ledger.remainingToday(), ledger: ledgerText(w.dir)});
  });
}
/** Nothing of these purchases is left in the journal, and the archive has each one whole. */
function movedWhole(dir, ids) {
  const document = journalOf(dir), moved = movedOf(dir);
  for (const id of ids) {
    assert.ok(moved[id]?.accounting, `${id} is in the archive`);
    assert.ok(!JSON.stringify(document).includes(id), `${id} has left the journal`);
  }
}

let base, baseIds, baseAnswers;
/** Two finished purchases, one with an entry and one never sent, and a running one. The day of the reservations is over. */
before(async () => {
  base = fs.mkdtempSync(join(tmpdir(), 'finished-archive-base-'));
  const w = await openWorld(base);
  baseIds = [idOf(1), idOf(2)];
  await locked(w, async owner => {
    await ENDS.payment_failed(w, owner, idOf(1));
    await ENDS.expired(w, owner, idOf(2));
    await approve(w, owner, RUNNING);
  });
  await fillTo(w.journal, ABOVE_TRIGGER);
  w.now += DAY;
  baseAnswers = await answers(w, [...baseIds, RUNNING]);
});
after(() => fs.rmSync(base, {recursive: true, force: true}));
const copyOfBase = t => { const dir = directory(t); fs.cpSync(base, dir, {recursive: true}); return dir; };
const later = (dir, options) => openWorld(dir, {now: START + DAY, ...options});
/** Finish an interrupted move, and require the answers of before. */
async function finishes(dir) {
  const w = await later(dir);
  assert.deepEqual(await answers(w, [...baseIds, RUNNING]), baseAnswers, 'nothing is lost or counted twice before the next run');
  await moveAll(w);
  movedWhole(dir, baseIds);
  assert.deepEqual(await answers(w, [...baseIds, RUNNING]), baseAnswers);
}

test('every finished end leaves whole, and the lane, the ledger, the day and every reader answer as before', async t => {
  const dir = directory(t), w = await openWorld(dir), ids = Object.keys(ENDS).map((_, n) => idOf(n + 1));
  await locked(w, async owner => { for (const [n, make] of Object.values(ENDS).entries()) await make(w, owner, ids[n]); });
  await fillTo(w.journal, ABOVE_TRIGGER);
  const unsent = ids.slice(-2), sent = ids.slice(0, -2);
  // On the day of the reservation what was never sent stays, because its amounts still count for that day.
  const first = await answers(w, ids);
  assert.deepEqual(first.unmatched, []);
  await locked(w, owner => approve(w, owner, NEXT));
  movedWhole(dir, sent);
  assert.deepEqual(Object.keys(movedOf(dir)).sort(), sent);
  assert.deepEqual(await answers(w, ids), first);

  // The first move brought the journal below the trigger.
  await fillTo(w.journal, ABOVE_TRIGGER);
  w.now += DAY;
  const second = await answers(w, ids);
  await locked(w, async owner => { await w.guard.closeBinding(owner, {purchaseId: NEXT, approval: 1}); await approve(w, owner, RUNNING); });
  movedWhole(dir, [...sent, ...unsent]);
  assert.deepEqual(await answers(w, ids), second);
  assert.deepEqual(await answers(await openWorld(dir, {now: w.now}), ids), second, 'after a restart');

  // Each ID stays used: the purchase, its operation and its reserved write.
  for (const id of ids) {
    await refuses(dir, 'approval_binding_closed', () => locked(w, owner => approve(w, owner, id)));
    await assert.rejects(locked(w, owner => w.lane.reserveForPurchase(owner, {purchaseId: id, priceOs: 2_000_000_000n, storageReserveOs: 2_000_000_000n})), undefined, id);
    const row = {stage: 'anchor', key: JSON.stringify([id, 'anchor']), purchaseId: id, intentId: 'again', state: 'open', parts: {priceOs: '1', networkFeeOs: '0', storageFeeOs: '0'}};
    await refuses(dir, 'approval_binding_closed', () => locked(w, owner => w.journal.updateUnderOwner(owner, document => { document.reservations.push(row); })));
    await refuses(dir, 'approval_binding_closed', () => locked(w, owner => w.journal.updateUnderOwner(owner, document => { document.entries[id] = {agreementAnchor: 'done', payment: 'approved'}; })));
  }
  await locked(w, async owner => {
    await w.lane.reserveForPurchase(owner, {purchaseId: RUNNING, priceOs: 1_000_000_000n, storageReserveOs: 2_000_000_000n});
    // The lane knows a used write by its operation and its own ID together.
    await assert.rejects(w.lane.bindReservedWrite(owner, {purchaseId: RUNNING, operationId: sent[0], stage: 'anchor', reservedWriteId: 'create-' + sent[0]}));
    await w.lane.bindReservedWrite(owner, {purchaseId: RUNNING, operationId: RUNNING, stage: 'anchor', reservedWriteId: 'create-' + RUNNING});
  });
  assert.deepEqual((await answers(w, ids)).own, second.own);
});

test('every unfinished state keeps the whole purchase in the journal', async t => {
  const dir = directory(t), w = await openWorld(dir), key = (id, stage) => JSON.stringify([id, stage]);
  const failed = ENDS.payment_failed, row = (document, id, stage) => document.settlementIntents.find(each => each.key === key(id, stage));
  const cases = {
    'an open approval': {make: approve},
    'a claimed payment without a settlement': {make: (each, owner, id) => finish(each, owner, id, {stages: ['anchor'], settle: each.settle, operation: {id, status: 'payment_failed'}})},
    'an uncertain payment': {make: failed, status: 'payment_uncertain'},
    'a payment that was sent': {make: failed, status: 'payment_submitted'},
    'no saved purchase': {make: failed, status: null},
    'an open reservation': {make: failed, change: (document, id) => { document.reservations.push({...document.reservations.find(each => each.purchaseId === id), intentId: 'open-one', state: 'open', binding: undefined}); }},
    'an open day move': {make: failed, change: (document, id) => { (document.moves ??= []).push({stage: 'payment', key: key(id, 'payment'), moveId: 'm1:payment', state: 'open'}); }},
    'an open settlement': {make: failed, change: (document, id) => { row(document, id, 'payment').state = 'open'; }},
    'a settlement that releases nothing': {make: failed, change: (document, id) => { row(document, id, 'payment').release = false; }},
    'an open decision': {make: failed, change: (document, id) => { (document.resolutionAudit ??= []).push({purchaseId: id, key: key(id, 'anchor'), stage: 'anchor', kind: 'replay-settlement',
      state: 'pending', operatorId: 'fixture', assertedAt: new Date(START).toISOString(), target: {settlementId: 'open-one'}}); }},
    'a day that is not over': {make: ENDS.superseded},
    // The approvals of these two may leave, as before, but not their accounting.
    'another amount in the ledger': {make: failed, change: (document, id) => { row(document, id, 'payment').retained.networkFeeOs = '2'; }, isPartial: true},
    'a payment marked done and never settled': {make: async (each, owner, id) => { await approve(each, owner, id); await each.guard.closeBinding(owner, {purchaseId: id, approval: 1});
      await each.journal.updateUnderOwner(owner, document => { document.entries[id] = {agreementAnchor: 'approved', payment: 'done'}; }); each.operations.set(id, {id, status: 'cancelled'}); }, isPartial: true},
  };
  const names = Object.keys(cases), ids = names.map((_, n) => idOf(n + 1)), control = idOf(40);
  await locked(w, async owner => {
    for (const [n, {make}] of Object.values(cases).entries()) await make(w, owner, ids[n]);
    await failed(w, owner, control);
    for (const [n, {status}] of Object.values(cases).entries()) if (status !== undefined) w.operations.set(ids[n], status && {id: ids[n], status});
    await w.journal.updateUnderOwner(owner, document => {
      for (const [n, {change}] of Object.values(cases).entries()) change?.(document, ids[n]);
      for (const each of document.reservations) if (each.binding === undefined) delete each.binding;
    });
  });
  await fillTo(w.journal, ABOVE_TRIGGER);
  const kept = document => ids.map(id => [document.entries[id], ...LISTS.map(name => (document[name] ?? []).filter(each => each.key.startsWith(`["${id}"`)))]);
  const saved = journalOf(dir), ledger = ledgerText(dir);
  await locked(w, owner => approve(w, owner, NEXT));
  const document = journalOf(dir), moved = movedOf(dir);
  movedWhole(dir, [control]);
  assert.deepEqual(kept(document), kept(saved));
  for (const [n, id] of ids.entries()) {
    assert.equal(moved[id]?.accounting, undefined, names[n]);
    if (!cases[names[n]].isPartial) assert.deepEqual([document.approvals[id], id in moved], [saved.approvals[id], false], names[n]);
  }
  assert.equal(ledgerText(dir), ledger);
});

test('an active purchase and an issued payment stay even when the caller says that they are over', async t => {
  for (const [payment, active] of [['failed', true], ['issued', true]]) {
    const dir = directory(t), w = await openWorld(dir), id = idOf(1);
    await locked(w, async owner => {
      await ENDS.payment_failed(w, owner, id);
      await w.journal.updateUnderOwner(owner, document => { document.entries[id].payment = payment; if (active) document.active = id; });
    });
    await fillTo(w.journal, ABOVE_TRIGGER);
    const start = both(dir);
    assert.equal(await moveAll(w), 0, payment);
    assert.deepEqual(both(dir), start, payment);
  }
  // A purchase that sent nothing but has a bound payment keeps its accounting too.
  const dir = directory(t), w = await openWorld(dir), id = idOf(1);
  await locked(w, async owner => {
    await ENDS.expired(w, owner, id);
    await w.lane.bindReservedWrite(owner, {purchaseId: id, operationId: id, stage: 'payment', reservedWriteId: `dem-transfer:${id}:7`});
  });
  await fillTo(w.journal, ABOVE_TRIGGER);
  w.now += DAY;
  await moveAll(w);
  assert.equal(movedOf(dir)[id].accounting, undefined);
  assert.equal(journalOf(dir).reservations.filter(row => row.purchaseId === id).length, 2);
});

function start(...args) {
  const child = fork(childFile, args.map(String)), exited = once(child, 'exit');
  let answer;
  child.on('message', message => { if (message !== 'locked') answer = message; });
  return {child, ended: exited.then(([status, signal]) => ({answer, status, signal}))};
}

test('a kill at every file step loses nothing, counts nothing twice, and the next run finishes', async t => {
  const seen = new Set();
  async function stopBefore(step) {
    const dir = copyOfBase(t), result = await start('kill', dir, step, 'ended').ended;
    if (result.signal === null) assert.deepEqual(result, {answer: {moved: baseIds.length}, status: 0, signal: null});
    else assert.equal(result.signal, 'SIGKILL');
    const [id] = baseIds;
    seen.add([Boolean(movedOf(dir)[id]), id in journalOf(dir).entries].join());
    // The stopped process left its lock, which only a person removes.
    fs.rmSync(filesOf(dir).lock, {force: true});
    await finishes(dir);
    return result.signal === null;
  }
  // Two at a time, until a child ends by itself.
  for (let step = 1; !(await Promise.all([stopBefore(step), stopBefore(step + 1)])).includes(true); step += 2);
  assert.deepEqual([...seen].sort(), ['false,true', 'true,false', 'true,true']);
});

/** node:fs whose `step`-th call that opens, writes, syncs, renames or reads back fails while `state.armed`. */
function failing(state) {
  const impl = {...fs};
  for (const name of ['openSync', 'writeSync', 'fsyncSync', 'renameSync', 'readFileSync']) impl[name] = (...args) => {
    if (state.armed && --state.left === 0) { state.failed = name; throw Object.assign(new Error('failed ' + name), {code: 'EIO'}); }
    return fs[name](...args);
  };
  return impl;
}

test('a failed write, sync, rename or readback changes no answer, leaves no part behind, and the next run finishes', async t => {
  const failed = [];
  for (let step = 1; ; step++) {
    const dir = copyOfBase(t), state = {left: step}, w = await later(dir, {fsImpl: failing(state)}), [journal] = both(dir);
    const result = await locked(w, async owner => {
      state.armed = true;
      try { return await w.journal.archiveApprovals(owner, () => 'ended'); } catch (error) { return error; } finally { state.armed = false; }
    });
    if (!state.failed) { assert.equal(result, baseIds.length); break; }
    failed.push(state.failed);
    assert.ok(result instanceof Error, `step ${step}: ${state.failed}`);
    if (result.code !== 'purchase_journal_commit_uncertain') assert.equal(both(dir)[0], journal, `step ${step}: the journal is unchanged`);
    assert.deepEqual(temporary(dir), [], `step ${step}`);
    await finishes(dir);
  }
  for (const name of ['writeSync', 'renameSync']) assert.equal(failed.filter(each => each === name).length, 2, `${name} of both files`);
  assert.ok(failed.filter(each => each === 'fsyncSync').length >= 4 && failed.includes('readFileSync'), failed.join());
});

test('of two processes one moves the purchases and the other changes nothing', async t => {
  const dir = copyOfBase(t), first = start('race', dir, 0, 'ended');
  await once(first.child, 'message');
  const files = both(dir);
  assert.deepEqual((await start('race', dir, 0, 'ended').ended).answer, {code: 'journal_locked'});
  assert.deepEqual(both(dir), files);
  first.child.send('go');
  assert.deepEqual((await first.ended).answer, {moved: baseIds.length});
  await finishes(dir);
});

test('a missing, damaged or different archive refuses what needs it and changes nothing', async t => {
  const dir = copyOfBase(t), {archive} = filesOf(dir), w = await later(dir), [id] = baseIds;
  await moveAll(w);
  const good = text(archive), changed = JSON.parse(good);
  changed.moved[id].accounting.settlementIntents.pop();
  for (const [bytes, code] of [[null, 'approval_archive_missing'], ['{', 'approval_archive_invalid'], [JSON.stringify(changed), 'approval_archive_invalid'], [good + ' '.repeat(APPROVAL_ARCHIVE_MAX_BYTES), 'approval_archive_invalid']]) {
    if (bytes === null) fs.unlinkSync(archive); else fs.writeFileSync(archive, bytes);
    const each = await later(dir), ledger = ledgerText(dir);
    for (const action of [
      owner => each.journal.liveView() && owner, owner => each.journal.archivedApproval(owner, id), owner => approve(each, owner, NEXT),
      owner => each.lane.reserveForPurchase(owner, {purchaseId: RUNNING, priceOs: 1n, storageReserveOs: 1n}), owner => each.lane.reconcileAtOpen(owner),
    ]) await refuses(dir, code, () => locked(each, action));
    await refuses(dir, code, async () => withMoved(await each.journal.read(), id));
    assert.equal(ledgerText(dir), ledger);
  }
  fs.writeFileSync(archive, good);
  assert.deepEqual(await answers(await later(dir), [...baseIds, RUNNING]), baseAnswers);

  // A stop between the two files leaves the rows in both. Other bytes in the archive then refuse the rest of the move.
  const cut = copyOfBase(t), files = filesOf(cut), {text: whole} = movedApprovals(journalOf(cut), {moved: {}}, baseIds, baseIds), other = JSON.parse(whole);
  other.moved[id].accounting.reservations[0].parts.priceOs = '7';
  fs.writeFileSync(files.archive, JSON.stringify(other));
  const half = await later(cut);
  await refuses(cut, 'approval_archive_conflict', () => moveAll(half));
  await refuses(cut, 'approval_archive_conflict', () => locked(half, owner => approve(half, owner, NEXT)));
  fs.writeFileSync(files.archive, whole);
  await finishes(cut);
});

test('a full archive starts no new purchase, moves nothing and leaves a running one alone', async t => {
  const dir = directory(t), w = await openWorld(dir), id = idOf(1), {archive, journal} = filesOf(dir), moved = {};
  await locked(w, async owner => { await ENDS.payment_failed(w, owner, id); await approve(w, owner, RUNNING); });
  // Finished purchases of earlier days, built with the shipped changes and sealed as a move seals them.
  for (let n = 1000, bytes = 0; bytes < APPROVAL_ARCHIVE_MAX_BYTES - 70_000; n++) {
    const each = idOf(n), empty = {approvals: {}, useIntents: {}};
    let section = addBinding(empty, {purchaseId: each, approval: 1, binding: approvalsOf(each, {padding: 60_000}).approval1});
    section = closeSlots(section, {purchaseId: each, approval: 1, closedRevision: 1});
    moved[each] = {approvals: section.approvals[each], useIntents: section.useIntents[each] ?? {}};
    bytes += Buffer.byteLength(JSON.stringify(moved[each]));
  }
  /** Seal `moved` with one more purchase, whose text fills the archive up to `left` bytes. */
  const seal = left => {
    const each = idOf(999), make = padding => {
      const section = closeSlots(addBinding({approvals: {}, useIntents: {}}, {purchaseId: each, approval: 1, binding: approvalsOf(each, {padding}).approval1}), {purchaseId: each, approval: 1, closedRevision: 1});
      return {...journalOf(dir), approvals: {...journalOf(dir).approvals, ...section.approvals}};
    };
    const size = Buffer.byteLength(movedApprovals(make(0), {moved}, [each]).text), document = make(APPROVAL_ARCHIVE_MAX_BYTES - left - size);
    const {text: bytes, members} = movedApprovals(document, {moved}, [each]);
    assert.equal(Buffer.byteLength(bytes), APPROVAL_ARCHIVE_MAX_BYTES - left);
    fs.writeFileSync(archive, bytes, {mode: 0o600});
    fs.writeFileSync(journal, JSON.stringify({...document, ...members}));
  };
  seal(100);
  const full = await openWorld(dir);
  full.operations = w.operations;
  await full.journal.read();
  await gatesOf(full).beforeNew();
  await locked(full, owner => leaveRoom(full.journal, owner, FULL, {bound: 'file', short: 1}));
  const start = both(dir), ledger = ledgerText(dir);
  await assert.rejects(gatesOf(full).beforeNew(), {code: 'approval_archive_full'});
  assert.match(plainRefusal('approval_archive_full'), /is full.*Nothing was lost.*Do not delete the file\./);
  await locked(full, async owner => {
    assert.equal(await full.journal.archiveApprovals(owner, () => 'ended'), 0);
    await assert.rejects(full.journal.archiveApprovals(owner, () => 'ended', FULL), {code: 'approval_archive_full'});
  });
  assert.deepEqual([both(dir), ledgerText(dir)], [start, ledger]);
  await locked(full, owner => full.guard.closeBinding(owner, {purchaseId: RUNNING, approval: 1}));
  assert.equal(journalOf(dir).approvals[RUNNING][1].closed, true);
  assert.equal(both(dir)[1], start[1]);
});

test('the accounting of a paid purchase makes room for a new one only when its delivery is over, for the gate as for the first approval', async t => {
  const dir = directory(t), w = await openWorld(dir), id = idOf(1), waiting = completed({id, state: {protocol: {stage: 'delivery'}}});
  const settle = async (owner, purchaseId, stage) => {
    await w.lane.bindReservedWrite(owner, {purchaseId, operationId: purchaseId, stage, reservedWriteId: stage === 'anchor' ? 'create-' + purchaseId : `dem-transfer:${purchaseId}:7`});
    await w.lane.settleStage(owner, {purchaseId, stage, settlementId: `${purchaseId}:${stage}:executed`, outcome: {kind: 'executed', feeOs: 1n}, historySeq: 1, expectedRevision: w.journal.liveView().revision});
  };
  await locked(w, async owner => {
    await finish(w, owner, id, {settle, operation: waiting});
    await w.journal.updateUnderOwner(owner, document => { document.entries[id] = {state: 'executed', agreementAnchor: 'done', payment: 'done',
      termsHash: 'a'.repeat(64), amountOs: '1000000000', feeCeilingOs: '1', payee: '0x' + 'cd'.repeat(32), reservation: id}; });
    // Only the approvals leave after both settlements, because the delivery is still open.
    assert.equal(await w.journal.archiveApprovals(owner, () => true, undefined, id, waiting), 1);
    await leaveRoom(w.journal, owner, NEXT, {bound: 'file', short: 1});
  });
  assert.equal(movedOf(dir)[id].accounting, undefined);
  await refuses(dir, 'approval_record_full', () => gatesOf(w).beforeNew());
  await refuses(dir, 'purchase_history_full', () => locked(w, owner => approve(w, owner, NEXT)));
  assert.ok(journalOf(dir).entries[id]);

  w.operations.set(id, completed({id}));
  const start = both(dir);
  await gatesOf(w).beforeNew();
  assert.deepEqual(both(dir), start);
  await locked(w, owner => approve(w, owner, NEXT));
  movedWhole(dir, [id]);
});

test('more finished purchases than one journal holds are bought one after another and all stay counted', async t => {
  const dir = directory(t), w = await openWorld(dir), total = 14, ids = [];
  let written = 0, spent = 0n;
  for (let n = 1; n <= total; n++) {
    const id = idOf(n);
    if (n % 5 === 0) { w.now += DAY; spent = 0n; }
    const left = w.ledger.remainingToday();
    await gatesOf(w).beforeNew();
    await locked(w, async owner => {
      await ENDS[n % 2 ? 'payment_failed' : 'cancelled'](w, owner, id);
      // Refused attempts are part of the accounting. They make each purchase large enough for a short test.
      await w.journal.updateUnderOwner(owner, document => {
        const settled = document.settlementIntents.find(row => row.purchaseId === id);
        for (let tries = 0; tries < 60; tries++) document.settlementIntents.push({...settled, settlementId: `${id}:refused:${tries}`, state: 'closed-refused', code: '\u0001'.repeat(256)});
      });
    });
    ids.push(id);
    const document = journalOf(dir);
    written += Buffer.byteLength(JSON.stringify(document.settlementIntents.filter(row => row.purchaseId === id)));
    spent += STAGES.map(stage => w.ledger.keyed(JSON.stringify([id, stage])).remaining).reduce((sum, {priceOs, networkFeeOs, storageFeeOs}) => sum + priceOs + networkFeeOs + storageFeeOs, 0n);
    assert.ok(left > w.ledger.remainingToday());
    assert.equal(w.ledger.remainingToday(), 1_000_000n * 1_000_000_000n - spent, `the day's total after purchase ${n}`);
    assert.ok(fs.statSync(filesOf(dir).journal).size < PURCHASE_JOURNAL_MAX_BYTES);
  }
  assert.ok(written > PURCHASE_JOURNAL_MAX_BYTES, `${written} bytes of accounting`);
  const again = await openWorld(dir, {now: w.now}), {own, unmatched} = await answers(again, ids);
  assert.deepEqual(unmatched, []);
  for (const {id, rows, released} of own) assert.deepEqual([rows.reservations.length, rows.settlementIntents.length, [...released[0]].sort()], [2, 62, STAGES], id);
  assert.ok(Object.values(movedOf(dir)).filter(({accounting}) => accounting).length > total / 2);
});
