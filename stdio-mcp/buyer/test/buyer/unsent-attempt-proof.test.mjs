// The lane frees both stages of an ended Start that asked for its order record, on the saved proof that none was given out. Each held case
// changes one thing of a proof that frees them.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync, unlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {binding, code, dem, gate, PURCHASE, reserve, run, STAGES, world} from './settlement-fixture.mjs';

const unproven = code('purchase_release_unproven'), TIME = '2026-03-01T00:00:00.000Z', HELD = 39n * dem;
const A = {logicalAddress: 'agreement:a', agreementHash: 'a'.repeat(64)}, B = {logicalAddress: 'agreement:b', agreementHash: 'b'.repeat(64)};
const asked = (data = A) => ({type: 'protocol_wallet_anchor_intent', data});
const answered = (data = A) => ({type: 'protocol_wallet_anchor_not_issued', data: {...data, reason: 'paid-write-permit-required'}});
const planKept = {type: 'protocol_wallet_anchor_release_refused', data: {code: 'agreement_plan_busy'}};
const numbered = events => events.map((event, n) => ({seq: n + 1, at: TIME, ...event}));
const historyOf = (...events) => numbered([{type: 'created', data: {status: 'agreement_pending'}}, ...events, {type: 'cancelled', data: {}}]);
const operationId = binding(PURCHASE, 'anchor').operationId;
/** The saved proof of a Start that ended after `history`, with its Approval 1 closed at `revision`. */
const proofOf = (revision, history) => ({operation: {id: operationId, status: 'cancelled', state: {protocol: {stage: 'planned', attempts: [], walletAnchor: null}}}, history,
  approval1: {purchaseId: PURCHASE, operationId, closed: true, revision}});

/** A reserved purchase whose order record is bound. `w.proof()` is what the lane reads, and `w.release()` asks it to free both stages. */
async function ended(t, stages = ['anchor']) {
  const w = await world(t, {readUnsentStart: () => w.proof()});
  await reserve(w, PURCHASE, stages);
  const revision = w.saved().revision;
  w.request = {purchaseId: PURCHASE, operationId, bindingClosedRevision: revision};
  w.give = (history, change = () => {}) => { w.proof = () => { const proof = proofOf(revision, structuredClone(history)); change(proof); return proof; }; };
  w.release = () => run(w, owner => w.lane.releaseUnsentStart(owner, w.request));
  w.give(historyOf(asked(), answered()));
  return w;
}
const slotOf = slot => view => ({...view, useIntents: {...view.useIntents, [PURCHASE]: {'1:anchor-create': slot}}});

test('an ended Start frees both stages once when every order record it asked for has its own later record that none was given out', async t => {
  for (const [name, history, approvals] of [
    ['one', historyOf(asked(), answered())],
    ['two different ones', historyOf(asked(A), answered(A), asked(B), answered(B))],
    ['the same one twice', historyOf(asked(), answered(), asked(), answered())],
    ['two open at once', historyOf(asked(A), asked(B), answered(B), answered(A))],
    ['one that is answered after the end', numbered([{type: 'created', data: {}}, asked(), {type: 'cancelled', data: {}}, answered()])],
    ['one, and the release of its plan was refused', historyOf(asked(), answered(), planKept)],
    ['one that was approved and never claimed', historyOf(asked(), answered()), slotOf({version: 1, closed: true, writeState: 'approved'})],
  ]) await t.test(name, async t => {
    const w = await ended(t);
    w.give(history);
    w.approvals = approvals;
    assert.equal(w.spent(), HELD);
    const pair = await w.release();
    assert.equal(w.spent(), 0n);
    for (const stage of STAGES) assert.deepEqual([pair[stage].released, pair[stage].settlements.map(({id}) => id)], [true, [`unsent:${stage}:${w.request.bindingClosedRevision}`]]);
    const bytes = w.bytes();
    w.reopen();
    assert.deepEqual(await w.release(), pair);
    assert.deepEqual([w.bytes(), w.settles], [bytes, 2]);
  });
});

test('each way that a Start ends frees both stages on the history that the client saves with it', async t => {
  const wasAsked = [{type: 'created', data: {}}, asked(), answered()];
  for (const [status, last] of [
    ['cancelled', {type: 'cancelled', data: {reason: 'cancelled by account owner', nonceFence: null}}],
    ['expired', {type: 'expired', data: {reason: 'approval window elapsed'}}],
    // The client saves this end with the event of the step that met it, and has none for the end alone.
    ['agreement_rejected', {type: 'protocol_agreement', data: {stage: 'agreement-rejected', outcome: 'rejected'}}],
  ]) await t.test(status, async t => {
    const w = await ended(t);
    w.give(numbered([...wasAsked, last]), proof => { proof.operation.status = status; });
    await w.release();
    assert.deepEqual([w.spent(), w.settles], [0n, 2]);
  });
  await t.test('expired, without a request and without an order record', async t => {
    const w = await ended(t);
    w.give(numbered([{type: 'created', data: {}}, {type: 'expired', data: {}}]), proof => { proof.operation.status = 'expired'; delete proof.operation.state.protocol.walletAnchor; });
    await w.release();
    assert.deepEqual([w.spent(), w.settles], [0n, 2]);
  });
});

test('an ended Start keeps both stages reserved while anything saved leaves open whether its order record was given out', async t => {
  const w = await ended(t), answeredOnce = historyOf(asked(), answered());
  const other = type => ({type, data: {...A}});
  const HISTORIES = {
    'an intent without a record': historyOf(asked()),
    'an intent after its record': historyOf(asked(), answered(), asked()),
    'one record for two intents': historyOf(asked(), asked(), answered()),
    'a record before its intent': historyOf(answered(), asked()),
    'a record without an intent': historyOf(answered()),
    'two records for one intent': historyOf(asked(), answered(), answered()),
    'a record for another address': historyOf(asked(), answered({...A, logicalAddress: B.logicalAddress})),
    'a record for another Agreement hash': historyOf(asked(), answered({...A, agreementHash: B.agreementHash})),
    'a refused release of the plan in place of the record': historyOf(asked(), planKept),
    'a claim of the order record': historyOf(asked(), other('protocol_wallet_anchor_claimed'), answered()),
    'an unknown event of this family': historyOf(asked(), answered(), other('protocol_wallet_anchor_changed')),
    'a gap in the history': answeredOnce.map((event, n) => n < 2 ? event : {...event, seq: n + 2}),
    'an event without a type': historyOf(asked(), answered(), {data: {}}),
    'an event that is no object': [...answeredOnce, null],
    'an intent and a record without data': historyOf(asked(null), {...answered(), data: null}),
    'an intent and a record without an address': historyOf(asked({agreementHash: A.agreementHash}), answered({agreementHash: A.agreementHash})),
    'an intent and a record with an empty address': historyOf(asked({...A, logicalAddress: ''}), answered({...A, logicalAddress: ''})),
    'an intent and a record without an Agreement hash': historyOf(asked({logicalAddress: A.logicalAddress}), answered({logicalAddress: A.logicalAddress})),
    'an intent and a record whose Agreement hash is a number': historyOf(asked({...A, agreementHash: 7}), answered({...A, agreementHash: 7})),
    'a history whose end is cut': answeredOnce.slice(0, -1),
    'a history that is no list': {length: 4, 0: answeredOnce[0]},
    'no history': null,
  };
  const PROOFS = {
    'a saved order record': proof => { proof.operation.state.protocol.walletAnchor = {...A}; },
    'an unreadable order record': proof => { proof.operation.state.protocol.walletAnchor = undefined; },
    'no order record after a request for one': proof => { delete proof.operation.state.protocol.walletAnchor; },
    'an expiry whose history only shows a cancel': proof => { proof.operation.status = 'expired'; },
    'an order record that the client marked as claimed': proof => { proof.operation.state.protocol.walletAnchorClaimed = true; },
    'a stage that alone names a recorded Agreement': proof => { proof.operation.state.protocol.stage = 'agreement-anchored'; },
    'a recorded Agreement': proof => { proof.operation.state.protocol.agreement = {}; },
    'a purchase that is not over': proof => { proof.operation.status = 'agreement_pending'; },
    'an open Approval 1': proof => { proof.approval1.closed = false; },
    'an Approval 1 closed at another revision': proof => { proof.approval1.revision--; },
  };
  const APPROVALS = {
    'an issued order record': slotOf({closed: true, writeState: 'issued'}),
    'a claimed order record': slotOf({closed: false, writeState: 'claimed'}),
    'an order record saved as unsent': slotOf({closed: true, writeState: 'unsent'}),
    'an order record without a state': slotOf({closed: true}),
    'an order record that is no object': slotOf(null),
    'approvals that cannot be read': () => { throw Object.assign(Error('unreadable'), code('purchase_journal_unreadable')); },
    'approvals without the used ones': ({approvals}) => ({approvals}),
    'an approved payment': view => ({...view, approvals: {...view.approvals, [PURCHASE]: {2: {closed: false}}}}),
    'a used payment approval': view => ({...view, useIntents: {[PURCHASE]: {'2:payment': {writeState: 'approved'}}}}),
  };
  const before = w.bytes();
  const holds = async (t, name, history, change, approvals) => t.test(name, async () => {
    w.give(history, change);
    w.approvals = approvals;
    await assert.rejects(w.release(), unproven);
    assert.deepEqual([w.bytes(), w.settles, w.spent()], [before, 0, HELD]);
  });
  for (const [name, history] of Object.entries(HISTORIES)) await holds(t, name, history);
  for (const [name, change] of Object.entries(PROOFS)) await holds(t, name, answeredOnce, change);
  for (const [name, approvals] of Object.entries(APPROVALS)) await holds(t, name, answeredOnce, undefined, approvals);
  await t.test('a history that cannot be read', async () => {
    w.proof = () => { throw Error('unreadable'); };
    w.approvals = undefined;
    await assert.rejects(w.release(), unproven);
    assert.deepEqual([w.bytes(), w.spent()], [before, HELD]);
  });
  await t.test('a bound payment', async t => {
    const bound = await ended(t, STAGES), bytes = bound.bytes();
    await assert.rejects(bound.release(), unproven);
    assert.deepEqual([bound.bytes(), bound.spent()], [bytes, HELD]);
  });
  /** Save an entry of the purchase in which only `change` differs from two approved writes. */
  const withEntry = async (t, change) => {
    const entered = await ended(t);
    await run(entered, owner => entered.journal.updateUnderOwner(owner, doc => {
      doc.entries[PURCHASE] = {agreementAnchor: 'approved', payment: 'approved', ...change};
      if (Object.values(change).includes('issued')) doc.active = PURCHASE;
    }));
    return entered;
  };
  for (const write of ['agreementAnchor', 'payment']) for (const state of ['issued', 'done', 'failed']) await t.test(`a journal entry with ${write} ${state}`, async t => {
    const entered = await withEntry(t, {[write]: state}), bytes = entered.bytes();
    await assert.rejects(entered.release(), unproven);
    assert.deepEqual([entered.bytes(), entered.settles, entered.spent()], [bytes, 0, HELD]);
  });
  await t.test('a journal entry with two approved writes does not hold it', async t => {
    const entered = await withEntry(t, {});
    await entered.release();
    assert.deepEqual([entered.spent(), entered.settles], [0n, 2]);
  });
  await t.test('the same purchase without any of these changes is freed', async () => {
    w.give(answeredOnce);
    await w.release();
    assert.deepEqual([w.spent(), w.settles], [0n, 2]);
  });
});

test('an order record asked for while the release is being saved keeps both stages reserved until it has its own record', async t => {
  const w = await ended(t), pause = gate(), events = [asked(), answered(), {type: 'cancelled', data: {}}], history = more => numbered([{type: 'created', data: {}}, ...events, ...more]);
  w.give(history([]));
  await run(w, async owner => {
    w.hold = {when: 'after', ...pause};
    const releasing = w.lane.releaseUnsentStart(owner, w.request);
    await pause.reached;
    w.give(history([asked(B)]));
    pause.release();
    await assert.rejects(releasing, unproven);
    assert.deepEqual([w.settles, w.spent(), w.intents().map(({state}) => state)], [0, HELD, ['open', 'open']]);
    await assert.rejects(w.lane.releaseUnsentStart(owner, w.request), unproven);
    assert.deepEqual([w.settles, w.spent()], [0, HELD]);
    w.give(history([asked(B), answered(B)]));
    await w.lane.releaseUnsentStart(owner, w.request);
  });
  assert.deepEqual([w.settles, w.spent(), w.intents().map(({state}) => state)], [2, 0n, ['done', 'done']]);
});

const worker = fileURLToPath(new URL('./unsent-worker.mjs', import.meta.url));

test('a release that stops after a saved step is finished once in a new process, and only on the same proof', async t => {
  for (const [cut, remaining, settles] of [['intents', HELD, 2], ['anchor', 19n * dem, 1], ['both', 0n, 0]]) await t.test(cut, async t => {
    const w = await ended(t), proof = w.proof();
    writeFileSync(join(w.dir, 'start-proof.json'), JSON.stringify(proof));
    const child = spawnSync(process.execPath, [worker, w.dir, cut, JSON.stringify(w.request)], {encoding: 'utf8', timeout: 30_000});
    assert.deepEqual([child.signal, child.status], ['SIGKILL', null], child.stderr);
    unlinkSync(w.keystorePath + '.purchase-lock');
    w.reopen();
    const journal = readFileSync(w.journalFile);
    assert.equal(w.spent(), remaining);
    w.proof = () => ({...proof, history: numbered([...proof.history, asked(B)])});
    await assert.rejects(w.release(), unproven);
    assert.deepEqual([w.spent(), w.settles, readFileSync(w.journalFile)], [remaining, 0, journal]);
    w.proof = () => structuredClone(proof);
    const pair = await w.release();
    assert.deepEqual([w.spent(), w.settles], [0n, settles]);
    for (const stage of STAGES) assert.equal(pair[stage].settlements.length, 1);
    const bytes = w.bytes();
    assert.deepEqual([await w.release(), w.bytes()], [pair, bytes]);
  });
});
