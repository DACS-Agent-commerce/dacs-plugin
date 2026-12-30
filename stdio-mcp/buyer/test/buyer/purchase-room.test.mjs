// A purchase starts, and its payment is sent, only while the journal has room for all it may still have to save. The rows run in a child
// process with the installed wallet and counted key calls, like those of signer.test.mjs.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs';
import {after, before, test} from 'node:test';
import {canonicalize} from '@kynesyslabs/dacs';
import {PAID_WRITE_FEE_CEILING_OS} from '@kynesyslabs/dacs-client';
import {addBinding, largestRest, MAX_APPROVAL_SECTION_BYTES, NEW_TEXT_BYTES, requireTextSizes} from '../../src/approval-records.mjs';
import {createReservationLane} from '../../src/reservation-lane.mjs';
import {laneView, PURCHASE_JOURNAL_MAX_BYTES, purchaseRoom} from '../../src/journal.mjs';
import {approvalRecordHasRoom, createPurchaseGates} from '../../src/purchase-gates.mjs';
import {approvalsOf, DAY, filesOf, fillTo, finish, idOf, leaveRoom, leftAfterMove} from './approval-archive-child.mjs';
import {
  CREATE_COST, createWorld, makePurchase, MESSAGE_KINDS, NOW, paidStep, refuses, sendsOnce, serveRows, signedCreate, START_KINDS, startRows,
} from './signer-world.mjs';

const rows = [];
const row = (title, run) => rows.push({title, run});
const FULL = 'purchase_history_full', TOO_LONG = 'approval_text_too_long', BOUNDS = ['section', 'file'];
const document = w => JSON.parse(fs.readFileSync(w.journalFile, 'utf8'));
const bytesOf = value => Buffer.byteLength(JSON.stringify(value));
const bind = (id, padding) => section => addBinding(section, {purchaseId: id, approval: 1, binding: approvalsOf(id, {now: NOW, padding}).approval1});
/** The bytes still free under one bound once the largest rest of `id` is saved. */
function free(w, id, bound) {
  const saved = document(w), {approvals = {}, useIntents = {}} = saved, {section, other} = largestRest(saved, id);
  return bound === 'section' ? MAX_APPROVAL_SECTION_BYTES - bytesOf({approvals, useIntents}) - section : PURCHASE_JOURNAL_MAX_BYTES - bytesOf(saved) - section - other;
}
/** The same without one more renewal: its record, its closing and its delegation. */
function freeForResult(w, id, bound) {
  const {request, payload, bindingDigests} = NEW_TEXT_BYTES.delegation;
  return free(w, id, bound) + largestRest(document(w), id).renewal + 2 * (request + payload + bindingDigests);
}
/** The plain message for a full history, with what is known of the payment. */
const messageOf = (id, payment, start = false) => `The purchase history is full. The payment of purchase ${id} ${payment}. ` +
  (start ? 'Finish or close other purchases, then start again. A purchase that ended before its order record was sent makes room once the day of its reservation is over (UTC).' : payment === NOT_SENT ? 'Close this purchase and start a new one.' :
    "Resume this purchase to finish it: that moves finished purchases to the archive and reads this payment's result back. It never signs or sends again.");
const AGAIN = id => `The purchase history is full. The payment of purchase ${id} was not sent. Finish or close other purchases, then approve the payment again.`;
const NOT_SENT = 'was not sent', UNKNOWN = 'may have been sent, and its result is not known yet';

/** Make every signature of Start and claim its write. */
const start = (w, owner, purchase) => w.step(owner, purchase, 1, async () => {
  for (const kind of START_KINDS) await w.sign(owner, await w.input(purchase, kind));
  const {shown} = await w.runPaid(owner, await w.paidInput(owner, purchase, 'anchor-create'), 'record');
  await w.claim(owner, shown);
});

/**
 * Take a purchase through every signature of Start and Pay, claim both of its writes and send the payment. Returns the payment's run.
 * The CREATE is not sent, because the wallet would first read it back from the chain and this node cannot answer that.
 */
async function complete(w, owner, purchase) {
  let run;
  await w.preparePaid(owner, purchase, 'payment');
  await start(w, owner, purchase);
  await w.step(owner, purchase, 2, async () => {
    await w.sign(owner, await w.input(purchase, 'approval-proof'));
    await sendsOnce(w, run = await w.runPaid(owner, await w.paidInput(owner, purchase, 'payment')));
  });
  return run;
}

row('with exactly enough room a new purchase starts and finishes, and with one byte less it is refused with nothing signed', async t => {
  for (const bound of BOUNDS) for (const short of [1, 0]) {
    const w = await createWorld(t), purchase = w.add(makePurchase()), {id} = purchase;
    await w.journal.withLock(async owner => {
      await leaveRoom(w.journal, owner, id, {bound, short});
      assert.equal(free(w, id, bound) + short, 0);
      assert.ok(free(w, id, BOUNDS.find(name => name !== bound)) > 0, 'only one bound is reached');
      if (!short) return complete(w, owner, purchase);
      await refuses(w, FULL, () => w.guard.recordApproval1(owner, purchase.approval1).catch(error => {
        assert.equal(error.message, messageOf(id, NOT_SENT, true));
        throw error;
      }));
      assert.equal(document(w).approvals?.[id], undefined);
      assert.deepEqual([w.guard.lastRefusal(id).code, w.permits], [FULL, 0]);
    });
    if (!short) assert.equal(document(w).entries[id].payment, 'issued');
  }
});

row('with one byte less than a payment needs its claim is refused with nothing signed or sent, and it stays not sent', async t => {
  for (const bound of BOUNDS) {
    const w = await createWorld(t);
    await paidStep(w, 'payment', async ({owner, purchase: {id}, input}) => {
      const {shown, permit} = await w.runPaid(owner, input, 'permit');
      await leaveRoom(w.journal, owner, id, {bound, short: 1, issued: true});
      await refuses(w, FULL, () => w.claim(owner, shown).catch(error => {
        assert.deepEqual([error.purchaseId, error.payment, error.message], [id, 'not sent', messageOf(id, NOT_SENT)]);
        throw error;
      }));
      const {active, entries, useIntents} = document(w);
      assert.deepEqual([active, entries[id].payment, useIntents[id]['2:payment'].writeState], [null, 'approved', 'approved']);
      // The permit is of no use without the claim.
      const start = w.effects(), answer = await w.send(shown.originalRequest, permit, shown.material.feeCeilingOs);
      assert.deepEqual([answer.success, w.refusal.code], [false, 'approval_write_unclaimed']);
      assert.deepEqual({...w.effects(), rpcSignatures: null}, {...start, rpcSignatures: null});
    });
  }
});

row('with one byte less than a payment needs its approval is refused with nothing saved or signed, and with room again the same approval goes on', async t => {
  for (const bound of BOUNDS) for (const short of [1, 0]) {
    const w = await createWorld(t), purchase = w.add(makePurchase()), {id} = purchase;
    await w.journal.withLock(async owner => {
      await w.preparePaid(owner, purchase, 'payment', {approvals: [1]});
      await leaveRoom(w.journal, owner, id, {bound, short});
      assert.equal(free(w, id, bound) + short, 0);
      if (short) {
        await refuses(w, FULL, () => w.guard.recordApproval2(owner, purchase.approval2).catch(error => {
          assert.deepEqual([error.payment, error.message], ['not sent', AGAIN(id)]);
          throw error;
        }));
        assert.equal(document(w).approvals[id][2], undefined);
        if (bound === 'section') return;
        await w.journal.updateUnderOwner(owner, saved => { saved.reservations = saved.reservations.filter(({purchaseId}) => purchaseId !== 'filler'); });
      }
      await w.guard.recordApproval2(owner, purchase.approval2);
      await w.step(owner, purchase, 2, async () => w.sign(owner, await w.input(purchase, 'approval-proof')));
    });
  }
});

row('with exactly enough room at the claim, a renewal, an unknown result, a stop and the result of a sent payment are each saved and read by the next open', async t => {
  for (const bound of BOUNDS) {
    const w = await createWorld(t), purchase = makePurchase(), {id} = purchase, other = idOf(7001);
    const reopened = async () => { const saved = document(w); await w.reopen(); assert.deepEqual(await w.journal.read(), saved); return saved; };
    await paidStep(w, 'payment', async ({owner, input}) => {
      const {shown, permit} = await w.runPaid(owner, input, 'permit');
      await leaveRoom(w.journal, owner, id, {bound, issued: true});
      await w.claim(owner, shown);
      assert.equal(free(w, id, bound), 0);
      await sendsOnce(w, {shown, permit});
      // Another purchase cannot take the room that is kept.
      await refuses(w, FULL, () => w.journal.updateApprovals(owner, bind(other, 0)));
      if (bound === 'file') await refuses(w, FULL, () => w.journal.updateUnderOwner(owner, saved => { saved.entries[other] = {...saved.entries[id], payment: 'approved', reservation: other}; }));
    }, {purchase});
    assert.equal(purchaseRoom(await reopened(), id).payment, 'unknown');

    // One renewal, signed. It leaves the room for the result.
    await w.journal.withLock(async owner => {
      const renewal = await w.renewal(purchase), start = w.artifacts();
      await w.guard.recordReapproval(owner, renewal);
      await w.step(owner, purchase, 'R', async () => w.sign(owner, await w.renewalInput(purchase, renewal)), {stages: ['payment']});
      assert.equal(w.artifacts(), start + 1);
    });
    assert.deepEqual([(await reopened()).approvals[id].R.round, freeForResult(w, id, bound) >= 0], [1, true]);

    await w.journal.withLock(async owner => {
      const {journal} = w.effects();
      await w.settle(owner, id, 'payment', {outcome: {kind: 'unknown'}});
      assert.equal(w.effects().journal, journal, 'an unknown result saves nothing and keeps everything');
    });
    assert.equal(purchaseRoom(await reopened(), id).payment, 'unknown');

    await w.journal.withLock(async owner => { for (const approval of [1, 2, 'R']) await w.guard.closeBinding(owner, {purchaseId: id, approval}); });
    assert.deepEqual(Object.values((await reopened()).approvals[id]).map(({closed}) => closed), [true, true, true]);

    // The result comes with the longest ID there is, after three day changes and three answers that were already stale.
    const longest = '\u0001'.repeat(250);
    await w.journal.withLock(async owner => {
      for (const n of ['1', '2', '3']) {
        w.now += DAY;
        await w.lane.rolloverIfDue(owner, {purchaseId: id, moveId: longest + n});
      }
      await w.journal.updateUnderOwner(owner, saved => {
        const {key} = saved.reservations.find(({purchaseId, stage}) => purchaseId === id && stage === 'payment');
        saved.settlementIntents ??= [];
        for (const n of ['1', '2', '3']) saved.settlementIntents.push({intentId: randomUUID(), purchaseId: id, stage: 'payment', key, settlementId: longest + n,
          release: true, retained: {priceOs: '0', networkFeeOs: '0', storageFeeOs: '0'}, historySeq: 1, expectedRevision: 1, state: 'closed-refused', code: 'stale'});
      });
      assert.equal(document(w).moves.length, 6);
      await w.settle(owner, id, 'anchor');
      await w.settle(owner, id, 'payment', {settlementId: longest});
    });
    const {payment, message} = purchaseRoom(await reopened(), id);
    assert.deepEqual([payment, message], ['sent', null]);
  }
});

row('a further renewal is refused before its signature when it would take the room kept for the result', async t => {
  const w = await createWorld(t), purchase = makePurchase(), {id} = purchase;
  await paidStep(w, 'payment', async ({owner, input}) => {
    const {shown} = await w.runPaid(owner, input, 'permit');
    await leaveRoom(w.journal, owner, id, {bound: 'section', issued: true});
    await w.claim(owner, shown);
  }, {purchase});
  await w.journal.withLock(async owner => {
    // A round of the usual size takes less than the largest one, so several fit before the refusal. Older rounds keep only their hashes.
    for (let round = 1; ; round++) {
      const next = await w.renewal(purchase), start = w.artifacts();
      try { await w.guard.recordReapproval(owner, next); } catch (error) {
        assert.equal(error.code, FULL, error.stack);
        assert.ok(round > 1, 'the first renewal always fits');
        assert.equal(document(w).approvals[id].R.round, round - 1);
        assert.equal(w.artifacts(), start);
        break;
      }
      await w.step(owner, purchase, 'R', async () => w.sign(owner, await w.renewalInput(purchase, next)), {stages: ['payment']});
      assert.ok(freeForResult(w, id, 'section') >= 0, `round ${round} takes nothing from the result`);
      assert.ok(round < 100, 'the renewals end');
    }
    await w.settle(owner, id, 'payment');
  });
  assert.equal(purchaseRoom(document(w), id).payment, 'sent');
});

row('a claim moves finished purchases when its own purchase needs the room, and never the running one', async t => {
  const w = await createWorld(t), finished = idOf(7001);
  await w.journal.withLock(owner => finish(w, owner, finished));
  await paidStep(w, 'payment', async ({owner, purchase: {id}, input}) => {
    const run = await w.runPaid(owner, input, 'permit');
    await leaveRoom(w.journal, owner, id, {bound: 'section', short: 1, issued: true});
    assert.ok(finished in document(w).approvals);
    await w.claim(owner, run.shown);
    const {approvals, active} = document(w), {moved} = JSON.parse(fs.readFileSync(filesOf(w.dir + '/keys').archive, 'utf8'));
    assert.deepEqual([Object.keys(moved), finished in approvals, id in approvals, active], [[finished], false, true, id]);
    await sendsOnce(w, run);
  });
});

row('a journal that a stuck payment left full says so, and its finishing step frees room and reads the result back without a signature or a send', async t => {
  const w = await createWorld(t), purchase = makePurchase(), {id} = purchase, finished = [7001, 7002].map(idOf);
  const run = await w.journal.withLock(owner => complete(w, owner, purchase));
  await w.journal.withLock(async owner => { for (const finishedId of finished) await finish(w, owner, finishedId, {padding: 60_000}); });
  // An earlier version kept no room, so other records could fill the file to its last byte.
  await fillTo(w.journal, PURCHASE_JOURNAL_MAX_BYTES, async change => {
    const saved = document(w);
    change(saved);
    fs.writeFileSync(w.journalFile, JSON.stringify({...saved, revision: saved.revision + 1}));
  });
  await w.reopen();
  assert.equal(fs.statSync(w.journalFile).size, PURCHASE_JOURNAL_MAX_BYTES);
  assert.deepEqual(purchaseRoom(await w.journal.read(), id), {room: false, payment: 'unknown', message: messageOf(id, UNKNOWN)});
  const start = {...w.effects(), journal: null}, spent = w.effects().spent;
  await w.journal.withLock(async owner => {
    await refuses(w, FULL, () => w.settle(owner, id, 'payment').catch(error => {
      assert.deepEqual([error.payment, error.message], ['unknown', messageOf(id, UNKNOWN)]);
      throw error;
    }));
    const {originalRequest, content, operationId} = run.shown, write = {operationId, content, originalRequest, writeState: 'issued'};
    // It also works while the plugin is stopped.
    w.stop();
    assert.deepEqual(await w.guard.resumeFull(owner, {purchaseId: id}), {moved: 2, room: true, payment: 'unknown', message: null, write});
    w.reset();
    const {approvals, active, entries} = document(w);
    assert.deepEqual([Object.keys(approvals), active, entries[id].payment], [[id], id, 'issued']);
    await w.settle(owner, id, 'payment');
    const {journal} = w.effects();
    assert.deepEqual(await w.guard.resumeFull(owner, {purchaseId: id}), {moved: 0, room: true, payment: 'sent', message: null, write});
    assert.equal(w.effects().journal, journal, 'with room it changes nothing');
  });
  assert.deepEqual({...w.effects(), journal: null, spent}, start);
  const saved = document(w);
  await w.reopen();
  assert.deepEqual(await w.journal.read(), saved);
});

row('in a journal that is already full another purchase can still be closed, so that it can move, but not grow', async t => {
  const w = await createWorld(t), waiting = idOf(7001), finished = idOf(7002);
  await paidStep(w, 'payment', ({owner, input}) => w.runPaid(owner, input));
  await w.journal.withLock(async owner => { for (const id of [waiting, finished]) await w.journal.updateApprovals(owner, bind(id, 0)); });
  await w.journal.withLock(owner => w.journal.updateUnderOwner(owner, saved => { saved.settlementIntents = [openSettlement(finished)]; }));
  await fillTo(w.journal, PURCHASE_JOURNAL_MAX_BYTES - 1556 - 100, async change => {
    const saved = document(w);
    change(saved);
    fs.writeFileSync(w.journalFile, JSON.stringify({...saved, revision: saved.revision + 1}));
  });
  await w.reopen();
  await w.journal.withLock(async owner => {
    await refuses(w, FULL, () => w.journal.updateUnderOwner(owner, saved => { saved.reservations.at(-1).key += 'k'; }));
    await refuseSettlement(w, owner);
    assert.equal(document(w).settlementIntents[0].state, 'closed-refused');
    await w.guard.closeBinding(owner, {purchaseId: finished, approval: 1});
  });
  assert.deepEqual([waiting, finished].map(id => document(w).approvals[id][1].closed), [false, true]);
});

row('a new purchase leaves the room already promised to a payment at either bound', async t => {
  for (const bound of BOUNDS) {
    const w = await createWorld(t), next = makePurchase();
    await paidStep(w, 'payment', async ({owner, input, purchase: {id}}) => {
      await w.runPaid(owner, input);
      await leaveRoom(w.journal, owner, next.id, {bound});
      assert.equal(free(w, next.id, bound), 0);
      assert.ok(free(w, id, bound) > 0);
      await refuses(w, FULL, () => w.guard.recordApproval1(owner, next.approval1));
      assert.equal(document(w).approvals[next.id], undefined);
    });
  }
});

row('Approval 2 needs an open first approval even if the purchase is still in the journal', async t => {
  const w = await createWorld(t, {wallet: false}), purchase = makePurchase();
  await w.journal.withLock(async owner => {
    await w.prepare(owner, purchase, {approvals: [1], reserve: false});
    await w.guard.closeBinding(owner, {purchaseId: purchase.id, approval: 1});
    await refuses(w, 'approval_binding_closed', () => w.guard.recordApproval2(owner, purchase.approval2));
    assert.equal(document(w).approvals[purchase.id][2], undefined);
  });
});

row('Approval 2 accepts Approval 1 closed by a finished Start and refuses every missing, mismatched, ended, archived or expired part', async t => {
  const makeFinished = async (t, {entryMut, opMut, closeA1 = true, nowOffset = 0, a2ExpiresAt, ports = {}} = {}) => {
    const w = await createWorld(t, {wallet: false, ports}), purchase = makePurchase(), {id, operation} = purchase;
    const agreementHash = 'a'.repeat(64);
    operation.status = 'awaiting_approval';
    operation.state.protocol.stage = 'seller-committed';
    operation.state.protocol.agreement.hash = agreementHash;
    operation.state.protocol.commitment = {verifiedAt: new Date(w.now).toISOString()};
    operation.state.protocol.sellerReceipt = {agreementHash, reservedMaximumOs: String(BigInt(operation.terms.price.amountOs) + 2n * 18_000_000_000n)};
    const baseEntry = {
      state: 'started', agreementAnchor: 'done', payment: 'approved',
      termsHash: operation.termsHash, amountOs: operation.terms.price.amountOs,
      feeCeilingOs: '18000000000', payee: operation.terms.seller.payee, reservation: id,
    };
    const entry = entryMut ? entryMut(structuredClone(baseEntry)) : baseEntry;
    if (opMut) opMut(operation);
    await w.journal.withLock(async owner => {
      await w.prepare(owner, purchase, {approvals: [1], reserve: false});
      if (entry !== null) await w.journal.updateUnderOwner(owner, doc => { doc.entries[id] = entry; });
      if (closeA1) await w.guard.closeBinding(owner, {purchaseId: id, approval: 1});
    });
    w.now += nowOffset;
    const approval2 = a2ExpiresAt === undefined ? purchase.approval2 : {...purchase.approval2, expiresAt: a2ExpiresAt};
    return {w, purchase, approval2};
  };

  // Positive case: Approval 1 closed by a finished Start -> Approval 2 succeeds and persists.
  {
    const {w, purchase, approval2} = await makeFinished(t);
    await w.journal.withLock(async owner => {
      assert.equal(document(w).approvals[purchase.id][1].closed, true);
      await w.guard.recordApproval2(owner, approval2);
      assert.equal(document(w).approvals[purchase.id][2].closed, false);
    });
  }

  // Every single missing/wrong/over/unverified part refuses approval_binding_closed and saves nothing.
  const closedCases = [
    ['missing journal entry', {entryMut: () => null}],
    ['agreementAnchor not done', {entryMut: e => ({...e, agreementAnchor: 'failed'})}],
    ['payment not approved', {entryMut: e => ({...e, payment: 'failed'})}],
    ['entry termsHash mismatch', {entryMut: e => ({...e, termsHash: 'b'.repeat(64)})}],
    ['entry amountOs mismatch', {entryMut: e => ({...e, amountOs: '999'})}],
    ['entry payee mismatch', {entryMut: e => ({...e, payee: '0x' + '9'.repeat(64)})}],
    ['missing sellerReceipt', {opMut: op => { delete op.state.protocol.sellerReceipt; }}],
    ['sellerReceipt wrong agreementHash', {opMut: op => { op.state.protocol.sellerReceipt.agreementHash = 'c'.repeat(64); }}],
    ['sellerReceipt unverified commitment', {opMut: op => { delete op.state.protocol.commitment; }}],
    ['operation cancelled', {opMut: op => { op.status = 'cancelled'; }}],
    ['operation expired', {opMut: op => { op.status = 'expired'; }}],
    ['operation declined/rejected', {opMut: op => { op.status = 'agreement_rejected'; }}],
    ['operation terms_changed/withdrawn', {opMut: op => { op.status = 'terms_changed'; }}],
    ['operation still agreement_pending', {opMut: op => { op.status = 'agreement_pending'; }}],
  ];
  for (const [label, opts] of closedCases) {
    const {w, purchase, approval2} = await makeFinished(t, opts);
    await w.journal.withLock(async owner => {
      const beforeRev = document(w).revision;
      await refuses(w, 'approval_binding_closed', () => w.guard.recordApproval2(owner, approval2));
      assert.equal(document(w).approvals[purchase.id][2], undefined, label);
      assert.equal(document(w).revision, beforeRev, label);
    });
  }

  // Unreadable operation inside the save, archived Approval 1, or unreadable archive all refuse approval_binding_closed.
  for (const [label, mode] of [['archived Approval 1', 'archived'], ['unreadable archive', 'archiveThrows'], ['unreadable operation during save', 'opThrows']]) {
    const w = await createWorld(t, {wallet: false}), purchase = makePurchase(), {id, operation} = purchase;
    const agreementHash = 'a'.repeat(64);
    operation.status = 'awaiting_approval';
    operation.state.protocol.stage = 'seller-committed';
    operation.state.protocol.agreement.hash = agreementHash;
    operation.state.protocol.commitment = {verifiedAt: new Date(w.now).toISOString()};
    operation.state.protocol.sellerReceipt = {agreementHash, reservedMaximumOs: String(BigInt(operation.terms.price.amountOs) + 2n * 18_000_000_000n)};
    const entry = {
      state: 'started', agreementAnchor: 'done', payment: 'approved',
      termsHash: operation.termsHash, amountOs: operation.terms.price.amountOs,
      feeCeilingOs: '18000000000', payee: operation.terms.seller.payee, reservation: id,
    };
    await w.journal.withLock(async owner => {
      await w.prepare(owner, purchase, {approvals: [1], reserve: false});
      await w.journal.updateUnderOwner(owner, doc => { doc.entries[id] = entry; });
      await w.guard.closeBinding(owner, {purchaseId: id, approval: 1});
    });
    let opCalls = 0;
    const w2 = await createWorld(t, {
      wallet: false, dir: w.dir,
      ports: mode === 'opThrows'
        ? {readOperation: () => { if (++opCalls >= 2) throw new Error('op unreadable'); return operation; }}
        : {},
    });
    w2.operations.set(id, operation);
    if (mode !== 'opThrows') {
      const origArchived = w2.journal.archivedApproval;
      const wrappedJournal = {...w2.journal, archivedApproval: (o, pid) => {
        if (pid === id) {
          if (mode === 'archiveThrows') throw new Error('archive unreadable');
          return {approvals: {1: {closed: true}}};
        }
        return origArchived(o, pid);
      }};
      const {createApprovalGuard} = await import('../../src/approval-guard.mjs');
      const custom = createApprovalGuard({
        journal: wrappedJournal, lane: w2.lane, guards: {effectsStoppedReason: () => null},
        admission: {bind: async () => ({}), fences: {beforeSignature: async () => ({})}},
        clock: {now: () => w2.now}, monotonic: () => w2.elapsed, binding: w2.binding, currentLocal: () => w2.owner.currentLocal(), isSimulated: () => false,
        readOperation: pid => w2.operations.get(pid), consumeApprovedSelection: () => undefined, assertPayeeAllowed: () => undefined,
      });
      await w2.journal.withLock(async owner => {
        const beforeRev = document(w2).revision;
        await assert.rejects(() => custom.recordApproval2(owner, purchase.approval2), {code: 'approval_binding_closed'}, label);
        assert.equal(document(w2).approvals[id][2], undefined, label);
        assert.equal(document(w2).revision, beforeRev, label);
      });
    } else {
      await w2.journal.withLock(async owner => {
        const beforeRev = document(w2).revision;
        await refuses(w2, 'approval_binding_closed', () => w2.guard.recordApproval2(owner, purchase.approval2));
        assert.equal(document(w2).approvals[id][2], undefined, label);
        assert.equal(document(w2).revision, beforeRev, label);
      });
    }
  }

  // First approval's expiry still counts even after a finished Start when Approval 2 carries a later expiry.
  {
    const {w, purchase} = await makeFinished(t, {nowOffset: 10 * 60_000, a2ExpiresAt: undefined});
    const laterA2 = {...purchase.approval2, expiresAt: w.now + 5 * 60_000};
    await w.journal.withLock(async owner => {
      const beforeRev = document(w).revision;
      await refuses(w, 'approval_expired', () => w.guard.recordApproval2(owner, laterA2));
      assert.equal(document(w).approvals[purchase.id][2], undefined);
      assert.equal(document(w).revision, beforeRev);
    });
  }
});

for (const stage of ['Approval 2', 'first signature', 'paid preview', 'preview refresh']) {
  row(stage + ' makes room before saving and reports a full section before signing', async t => {
    for (const movable of [true, false]) {
      const w = await createWorld(t), purchase = makePurchase(), {id} = purchase, last = stage === 'Approval 2';
      // Approval 2 needs room for the whole rest of the purchase, which is more than one finished purchase frees.
      const finished = last ? [idOf(7001), idOf(7002)] : [idOf(7001)], message = last ? AGAIN(id) : messageOf(id, NOT_SENT);
      await w.journal.withLock(async owner => {
        if (movable) for (const each of finished) await finish(w, owner, each, {padding: 60_000});
        await w.preparePaid(owner, purchase, 'payment', {approvals: last ? [1] : [1, 2]});
        if (last) await start(w, owner, purchase);
        const exercise = async save => {
          // Use a fixed target. The waiting payment's own allowance grows with every open filler binding.
          const unused = idOf(7999);
          await leaveRoom(w.journal, owner, unused, {bound: 'section', short: largestRest(document(w), unused).section});
          const {approvals, useIntents} = document(w);
          assert.equal(bytesOf({approvals, useIntents}), MAX_APPROVAL_SECTION_BYTES);
          if (!movable) {
            await refuses(w, FULL, () => save().catch(error => {
              assert.deepEqual([error.purchaseId, error.payment, error.message], [id, 'not sent', message]);
              throw error;
            }));
            return;
          }
          await save();
          const saved = document(w);
          assert.equal(finished.some(each => each in saved.approvals), false);
          assert.ok(id in saved.approvals);
          assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(filesOf(w.dir + '/keys').archive, 'utf8')).moved), finished);
          if (stage === 'Approval 2') assert.ok(saved.approvals[id][2]);
          else assert.equal(Object.keys(saved.useIntents[id]).length, stage === 'preview refresh' ? 2 : 1);
        };
        if (last) return exercise(() => w.guard.recordApproval2(owner, purchase.approval2));
        if (stage === 'first signature') return w.step(owner, purchase, 1, async () => {
          const input = await w.input(purchase, 'delegation');
          await exercise(() => w.sign(owner, input));
        });
        await w.step(owner, purchase, 2, async () => {
          const input = await w.paidInput(owner, purchase, 'payment');
          if (stage === 'preview refresh') {
            await w.runPaid(owner, input, 'record');
            w.node({height: 2, networkFee: 2});
          }
          const shown = w.decide(await w.preview(input));
          await exercise(() => stage === 'paid preview' ? w.record(owner, shown) : w.refresh(owner, shown));
        });
      });
    }
  });
}

row('a missing or damaged archive blocks new purchases while resume and claim use the room left', async t => {
  for (const missing of [true, false]) {
    const w = await createWorld(t), finished = idOf(7001), file = filesOf(w.dir + '/keys').archive;
    await w.journal.withLock(owner => finish(w, owner, finished));
    await paidStep(w, 'payment', async ({owner, input, purchase: {id}}) => {
      const {shown} = await w.runPaid(owner, input, 'permit');
      await fillTo(w.journal, 530_000, change => w.journal.updateUnderOwner(owner, change));
      assert.equal(await w.journal.archiveApprovals(owner, key => key === finished), 1);
      if (missing) fs.unlinkSync(file);
      else fs.writeFileSync(file, '{');
      await leaveRoom(w.journal, owner, id, {bound: 'file', issued: true});
      await refuses(w, missing ? 'approval_archive_missing' : 'approval_archive_invalid', () => w.guard.recordApproval1(owner, makePurchase().approval1));
      const {moved, room, write} = await w.guard.resumeFull(owner, {purchaseId: id});
      assert.deepEqual([moved, room, write.writeState], [0, false, 'approved']);
      await w.claim(owner, shown);
      assert.equal(document(w).entries[id].payment, 'issued');
      assert.equal(free(w, id, 'file'), 0);
    });
  }
});

row('a failed payment was sent and cost its fee, while a revoked one retained nothing', async t => {
  for (const failed of [true, false]) {
    const w = await createWorld(t);
    await paidStep(w, 'payment', async ({owner, input, purchase: {id}}) => {
      const run = await w.runPaid(owner, input);
      if (failed) await sendsOnce(w, run);
      await w.settle(owner, id, 'payment', {outcome: failed ? {kind: 'failed-unused', feeOs: 1n, evidence: {unused: true}} : {kind: 'revoked', bindingClosedRevision: 1, clientOperation: 'cancelled'}});
      const saved = document(w);
      assert.equal(saved.settlementIntents.at(-1).retained.networkFeeOs, failed ? '1' : '0');
      await fillTo(w.journal, PURCHASE_JOURNAL_MAX_BYTES, async change => change(saved));
      const {payment, message} = purchaseRoom(saved, id);
      assert.equal(payment, failed ? 'sent' : 'not sent');
      assert.equal(message, messageOf(id, failed ? 'was sent and failed. The network fee was charged' : NOT_SENT));
    });
  }
});

const openSettlement = purchaseId => ({purchaseId, key: JSON.stringify([purchaseId, 'anchor']), stage: 'anchor', intentId: randomUUID(),
  settlementId: randomUUID(), release: true, historySeq: 1, expectedRevision: 1, state: 'open', retained: {priceOs: '0', networkFeeOs: '0', storageFeeOs: '0'}});
const refuseSettlement = (w, owner) => w.journal.updateUnderOwner(owner, saved => {
  Object.assign(saved.settlementIntents[0], {state: 'closed-refused', code: '\u0001'.repeat(256)});
});

row('another purchase can close an approval and a refused settlement without taking the payment result', async t => {
  const w = await createWorld(t), other = idOf(7001);
  await paidStep(w, 'payment', async ({owner, input, purchase: {id}}) => {
    const {shown} = await w.runPaid(owner, input, 'permit');
    await w.journal.updateApprovals(owner, bind(other, 0));
    await w.journal.updateUnderOwner(owner, saved => { saved.settlementIntents = [openSettlement(other)]; });
    await leaveRoom(w.journal, owner, id, {bound: 'file', issued: true});
    const before = document(w), preview = largestRest(before, id), alone = largestRest({...before, settlementIntents: []}, id);
    assert.equal(preview.other - alone.other, 1556, 'the move before the claim counts the close');
    await w.claim(owner, shown);
    assert.equal(free(w, id, 'file'), 0);
    const saved = document(w), own = largestRest({...saved, active: null}, id), total = largestRest(saved, id);
    assert.deepEqual([total.section - own.section, total.other - own.other], [66, 1556]);
    await refuseSettlement(w, owner);
    assert.equal(free(w, id, 'file'), 0);
    await w.guard.closeBinding(owner, {purchaseId: other, approval: 1});
    assert.ok(free(w, id, 'file') >= 0);
    await w.settle(owner, id, 'payment');
    assert.equal(purchaseRoom(document(w), id).payment, 'sent');
  });
});

row('the identity of the wallet journal is not saved into the room that a payment which is out still needs', async t => {
  const w = await createWorld(t);
  await paidStep(w, 'payment', async ({owner, input, purchase: {id}}) => {
    const {shown} = await w.runPaid(owner, input, 'permit');
    await leaveRoom(w.journal, owner, id, {bound: 'file', issued: true});
    await w.claim(owner, shown);
    assert.equal(free(w, id, 'file'), 0);
    const before = fs.readFileSync(w.journalFile), save = () => w.journal.updateUnderOwner(owner, saved => { saved.walletJournalId = 'f'.repeat(32); });
    assert.equal(await codeOf(save), FULL);
    assert.deepEqual(fs.readFileSync(w.journalFile), before);
    // With the room it takes, the same save goes through.
    await w.journal.updateUnderOwner(owner, saved => { saved.reservations = saved.reservations.filter(({purchaseId}) => purchaseId !== 'filler'); });
    assert.equal(await codeOf(save), null);
  });
});

row('the room kept for a new purchase holds the longest entry, reservations, day moves and settlements it can save', () => {
  const id = idOf(7001), amount = '9'.repeat(39), hash = '0'.repeat(64), last = Number.MAX_SAFE_INTEGER, longest = '\u0001'.repeat(256), code = 'x'.repeat(64);
  const amounts = {priceOs: amount, networkFeeOs: amount, storageFeeOs: amount}, stages = ['anchor', 'payment'];
  const each = (count, make) => stages.flatMap(stage => Array.from({length: count}, () => ({stage, key: JSON.stringify([id, stage]), ...make(stage)})));
  const empty = {version: 3, revision: 0, active: null, store: {identity: '0'.repeat(32)}, entries: {}, reservations: [], moves: [], settlementIntents: []};
  const full = {...empty, revision: last, active: id,
    entries: {[id]: {payment: 'approved', agreementAnchor: 'approved', termsHash: hash, state: 'executed', reservation: id, payee: '0x' + hash, amountOs: amount, feeCeilingOs: amount}},
    reservations: each(1, () => ({purchaseId: id, intentId: randomUUID(), state: 'closed-refused', parts: amounts, code, ledgerRevision: last, binding: {operationId: id, reservedWriteId: longest}})),
    moves: each(3, stage => ({moveId: `${longest}:${stage}`, state: 'open'})),
    settlementIntents: each(4, () => ({purchaseId: id, intentId: randomUUID(), settlementId: longest, release: false, retained: amounts, historySeq: last, expectedRevision: last, state: 'closed-refused', code}))};
  assert.ok(largestRest(empty, id).other >= bytesOf(full) - bytesOf(empty));
});

row('the live lane view keeps purchases with a pending or unreadable operator decision', () => {
  const id = idOf(7001), pending = [{purchaseId: id, state: 'pending'}];
  const released = document => createReservationLane({journal: {liveView: () => laneView(document)}, ledger: {keyedAll: () => []}, clock: Date.now}).releasedStages()(id);
  assert.deepEqual(released({}), []);
  assert.equal(released({resolutionAudit: pending}), null);
  for (const damaged of [{state: 'pending'}, {purchaseId: id}, null]) assert.equal(released({resolutionAudit: [damaged]}), null);
  assert.equal(released({get resolutionAudit() { throw new Error('unreadable'); }}), null);
  assert.equal(released({resolutionAudit: {}}), null);
  assert.deepEqual(released({resolutionAudit: [{purchaseId: id, state: 'done'}]}), []);
});

/** Bring the canonical text of `value` to exactly `bytes` with one more member of `target`, a part of it. */
function lengthen(value, target, bytes) {
  target.padding = '';
  target.padding = 'x'.repeat(bytes - Buffer.byteLength(canonicalize(value)));
}
const codeOf = async action => { try { await action(); return null; } catch (error) { return error.code; } };

row('every new text one byte over its limit is refused before its signature, and one at its limit is not too long', async t => {
  let w = await createWorld(t);
  /** Require the refusal one byte over the limit, and another answer of the later checks at it. */
  async function arm(limit, build, use, exact = true) {
    await refuses(w, TOO_LONG, async () => use(await build(limit + 1)));
    if (exact) assert.notEqual(await codeOf(async () => use(await build(limit))), TOO_LONG);
  }
  await w.journal.withLock(async owner => {
    const approval = (n, purchase) => bytes => { const terms = purchase['approval' + n]; lengthen(terms, n === 1 ? terms.agreement.parties[0] : terms.challenge, bytes); return terms; };
    const purchase = w.add(makePurchase()), {id} = purchase;
    await arm(NEW_TEXT_BYTES[1].binding, approval(1, purchase), terms => w.guard.recordApproval1(owner, terms));
    assert.equal(document(w).approvals[id][1].binding.length, NEW_TEXT_BYTES[1].binding);
    await arm(NEW_TEXT_BYTES[2].binding, approval(2, purchase), terms => w.guard.recordApproval2(owner, terms));
    assert.equal(document(w).approvals[id][2].binding.length, NEW_TEXT_BYTES[2].binding);
    // A renewal is checked before the page's one-use selection is taken.
    const renewal = await w.renewal(purchase, {note: 'x'.repeat(NEW_TEXT_BYTES.delegation.payload)});
    await refuses(w, TOO_LONG, () => w.guard.recordReapproval(owner, renewal));
  });
  for (const kind of MESSAGE_KINDS) await w.journal.withLock(async owner => {
    const purchase = makePurchase(), limits = NEW_TEXT_BYTES[kind], use = input => w.guard.expect(owner, input);
    await w.prepare(owner, purchase);
    await w.step(owner, purchase, kind === 'approval-proof' ? 2 : 1, async () => {
      await arm(limits.request, async bytes => {
        const input = await w.input(purchase, kind), {walletRequest} = input;
        walletRequest.message += 'x'.repeat(bytes - Buffer.byteLength(canonicalize(walletRequest)));
        return input;
      }, use);
      for (const [name, limit] of Object.entries(limits)) if (name !== 'request') await arm(limit, async bytes => {
        const input = await w.input(purchase, kind), text = input.material[name];
        // The session's own fields have no room for another member, so its two claims become longer in the stored text.
        if (kind === 'session-begin') text.buyer = text.seller = '"'.repeat(256);
        else lengthen(text, text.profile ?? text, bytes);
        return input;
      }, use, kind !== 'session-begin');
      assert.deepEqual(w.intents(owner, purchase), []);
      await w.sign(owner, await w.input(purchase, kind));
    });
  });
  const parts = {
    payment: {request: shown => [{method: 'preparedWrite', operationId: shown.operationId, content: shown.content}, shown.content.content],
      originalRequest: ({originalRequest}) => [originalRequest, originalRequest.params[0].content],
      transactionSummary: ({content, material: {transactionSummary: summary}}) => [summary, content.content.networkBinding = summary.networkBinding]},
    'anchor-create': {request: shown => [{method: 'preparedWrite', operationId: shown.operationId, content: shown.content}, shown.content.content],
      originalRequest: ({originalRequest}) => [originalRequest, originalRequest.params[0].transaction.content],
      createPreimage: ({material, originalRequest}) => [material.createPreimage, originalRequest.params[0].transaction.content.data[1] = material.createPreimage]},
  };
  for (const [kind, texts] of Object.entries(parts)) await paidStep(w = await createWorld(t), kind, async ({owner, input}) => {
    const {shown} = await w.preview(input);
    for (const [name, part] of Object.entries(texts)) await arm(NEW_TEXT_BYTES[kind][name], bytes => {
      const copy = structuredClone(shown);
      lengthen(...part(copy), bytes);
      return copy;
      // The original request holds the whole CREATE, so with a CREATE at its own limit that request is already over its limit.
    }, copy => w.guard.recordPreparedWrite(owner, copy), name !== 'createPreimage');
    await sendsOnce(w, await w.runPaid(owner, input));
  });
});

row('the largest Agreement the installed wallet takes stays within every limit', async t => {
  const dataBytes = async padding => {
    const w = await createWorld(t);
    let size;
    await paidStep(w, 'anchor-create', async ({owner, input}) => {
      const run = await w.runPaid(owner, input);
      size = run.shown.content.content.storageBytes;
      await sendsOnce(w, run);
    }, {purchase: makePurchase({padding})});
    return size;
  };
  // Each byte of padding is in the Agreement twice.
  const padding = Math.floor((24 * 1024 - await dataBytes(0)) / 2);
  assert.ok(24 * 1024 - await dataBytes(padding) < 2);
  await assert.rejects(dataBytes(padding + 1), error => error.code !== TOO_LONG);
});

row('an older journal with longer values opens and stays readable, and only new values are refused', async t => {
  const w = await createWorld(t, {wallet: false}), older = idOf(7001), next = idOf(7002), padding = 60_000;
  /** The approvals of a purchase whose CREATE is paid. Its payment gets what that CREATE left. */
  const paidFor = (id, options) => {
    const {approval1, approval2} = approvalsOf(id, {now: NOW, ...options});
    return {approval1, approval2: {...approval2, feeCeilingOs: String(BigInt(PAID_WRITE_FEE_CEILING_OS) - CREATE_COST)}};
  };
  const long = id => paidFor(id, {padding});
  for (const id of [older, next]) {
    const {address, seller, listingPin, jobId, agreement: {payee, priceOs}} = approvalsOf(id).approval1;
    w.operations.set(id, {id, kind: 'purchase', terms: {buyer: {wallet: address}, seller: {claim: seller, payee}, listing: listingPin, price: {amountOs: priceOs}, protocol: {jobId}},
      state: {protocol: {agreement: signedCreate(address, CREATE_COST)}}});
  }
  await w.journal.withLock(async owner => {
    await w.journal.updateApprovals(owner, bind(older, padding));
    await w.journal.updateApprovals(owner, section => addBinding(section, {purchaseId: older, approval: 2, binding: long(older).approval2}));
  });
  const saved = document(w);
  await w.reopen();
  assert.deepEqual(await w.journal.read(), saved);
  await w.journal.withLock(async owner => {
    const {revision} = w.journal.liveView();
    for (const approval of [1, 2]) {
      assert.equal(w.section(owner).approvals[older][approval].binding, canonicalize(long(older)['approval' + approval]));
      assert.deepEqual(await w.guard['recordApproval' + approval](owner, long(older)['approval' + approval]), {revision}, 'a repeat changes nothing');
    }
    await refuses(w, TOO_LONG, () => w.guard.recordApproval1(owner, long(next).approval1));
    await w.guard.recordApproval1(owner, approvalsOf(next, {now: NOW}).approval1);
    await refuses(w, TOO_LONG, () => w.guard.recordApproval2(owner, long(next).approval2));
    await w.guard.recordApproval2(owner, paidFor(next).approval2);
    await w.guard.closeBinding(owner, {purchaseId: older, approval: 1});
  });
});

row('a closed purchase that is not over passes the gate, then approval 1 refuses before any signature or request to sign', async t => {
  const w = await createWorld(t), purchase = w.add(makePurchase({id: idOf(7002)})), {id} = purchase, kept = idOf(7001);
  await w.journal.withLock(async owner => {
    await finish(w, owner, kept, {padding: 60_000, operation: {status: 'payment_uncertain'}});
    await leaveRoom(w.journal, owner, id, {bound: 'section', short: 1});
  });
  const saved = document(w), startEffects = w.effects(), startArtifacts = w.artifacts(), startPermits = w.permits;
  assert.equal(approvalRecordHasRoom(saved), true);
  const gates = createPurchaseGates({service: {prepare() {}}, journal: w.journal, assertPayeeAllowed() {}});
  await gates.beforeNew();
  assert.deepEqual(w.effects(), startEffects);
  await w.journal.withLock(async owner => {
    await refuses(w, FULL, () => w.guard.recordApproval1(owner, purchase.approval1));
  });
  assert.equal(document(w).approvals?.[id], undefined);
  assert.ok(kept in document(w).approvals);
  assert.deepEqual([w.guard.lastRefusal(id).code, w.permits, w.artifacts(), w.effects()], [FULL, startPermits, startArtifacts, startEffects]);
});

row('a missing archive passes beforeNew unchanged and approval 1 refuses before any signature or request to sign', async t => {
  const w = await createWorld(t), movedId = idOf(7001), pendingId = idOf(7002), purchase = w.add(makePurchase({id: idOf(7003)})), {id} = purchase;
  const gates = createPurchaseGates({service: {prepare() {}}, journal: w.journal, assertPayeeAllowed() {}});
  await w.journal.withLock(async owner => {
    await finish(w, owner, movedId);
    await finish(w, owner, pendingId, {padding: 60_000});
    await leaveRoom(w.journal, owner, id, {bound: 'section', short: 5_000});
    assert.equal(await w.journal.archiveApprovals(owner, each => each === movedId, id), 1);
  });
  const archiveFile = filesOf(w.dir + '/keys').archive;
  fs.unlinkSync(archiveFile);
  const startEffects = w.effects(), startArtifacts = w.artifacts(), startPermits = w.permits;
  assert.equal(purchaseRoom(document(w), id).room, false);
  assert.equal(approvalRecordHasRoom(document(w)), true);
  await gates.beforeNew();
  assert.equal(fs.existsSync(archiveFile), false);
  assert.deepEqual(w.effects(), startEffects);
  await w.journal.withLock(owner => refuses(w, 'approval_archive_missing', () => w.guard.recordApproval1(owner, purchase.approval1)));
  assert.equal(document(w).approvals?.[id], undefined);
  assert.ok(pendingId in document(w).approvals);
  assert.deepEqual([w.guard.lastRefusal(id).code, w.permits, w.artifacts(), w.effects()], ['approval_archive_missing', startPermits, startArtifacts, startEffects]);
});

row('payment reservation unreleased is counted, and movable and unmovable bounds match recordApproval1 at both limits', async t => {
  for (const bound of BOUNDS) for (const over of [0, 1]) {
    const label = `unreleased ${bound} +${over}`;
    const w = await createWorld(t), purchase = w.add(makePurchase({id: idOf(7002)})), {id} = purchase, kept = idOf(7001);
    const gates = createPurchaseGates({service: {prepare() {}}, journal: w.journal, assertPayeeAllowed() {}});
    await w.journal.withLock(async owner => {
      await finish(w, owner, kept, {padding: 60_000, stages: ['anchor'], issued: ['1:anchor-create'], operation: {status: 'cancelled'}});
      await leaveRoom(w.journal, owner, id, {bound, short: over});
    });
    assert.equal(free(w, id, bound) + over, 0, label);
    const saved = document(w), startEffects = w.effects(), startArtifacts = w.artifacts(), startPermits = w.permits;
    assert.equal(approvalRecordHasRoom(saved), !over, label);
    if (!over) {
      await gates.beforeNew();
      assert.deepEqual(w.effects(), startEffects, label);
      await w.journal.withLock(owner => w.guard.recordApproval1(owner, purchase.approval1));
      assert.ok(id in document(w).approvals && kept in document(w).approvals, label);
    } else {
      await assert.rejects(gates.beforeNew(), {code: 'approval_record_full'}, label);
      assert.deepEqual(w.effects(), startEffects, label);
      await w.journal.withLock(owner => refuses(w, FULL, () => w.guard.recordApproval1(owner, purchase.approval1)));
      assert.equal(document(w).approvals?.[id], undefined, label);
      assert.ok(kept in document(w).approvals, label);
      assert.deepEqual([w.guard.lastRefusal(id).code, w.permits, w.artifacts(), w.effects()], [FULL, startPermits, startArtifacts, startEffects], label);
    }
  }

  // The saved purchase of the first fixture has no ID, so only its approvals leave. The cancelled one leaves whole.
  for (const isWhole of [false, true]) for (const bound of BOUNDS) for (const over of [0, 1]) {
    const label = `movable ${isWhole ? 'whole' : 'approvals'} ${bound} +${over}`;
    const w = await createWorld(t), purchase = w.add(makePurchase({id: idOf(7002)})), {id} = purchase, movedId = idOf(7001);
    const gates = createPurchaseGates({service: {prepare() {}}, journal: w.journal, assertPayeeAllowed() {}, lane: w.lane, readOperation: each => w.operations.get(each)});
    await w.journal.withLock(async owner => {
      await finish(w, owner, movedId, isWhole ? {operation: {id: movedId, status: 'cancelled'}} : {});
      const afterMove = doc => {
        if (isWhole) return leftAfterMove(doc, movedId);
        const drop = map => Object.fromEntries(Object.entries(map ?? {}).filter(([k]) => k !== movedId));
        return {...doc, approvals: drop(doc.approvals), useIntents: drop(doc.useIntents), approvalArchive: '0'.repeat(64)};
      };
      if (bound === 'section') {
        for (let n = 8001; ; n++) {
          const cur = afterMove(document(w)), {approvals, useIntents} = cur, rest = largestRest(cur, id).section;
          const left = MAX_APPROVAL_SECTION_BYTES - bytesOf({approvals, useIntents}) - rest + over;
          if (left <= 0) break;
          const section = w.journal.approvalView(owner), empty = bytesOf(bind(idOf(n), 0)(section)) - bytesOf(section);
          await w.journal.updateApprovals(owner, bind(idOf(n), (left > 55_000 ? 50_000 : left) - empty));
        }
      } else {
        const saved = document(w), nextRev = {...saved, revision: saved.revision + 1};
        const projected = afterMove({...nextRev, revision: nextRev.revision + 1});
        const rest = largestRest(projected, id);
        // The first filling row has a comma only while the rows of the moved purchase are before it.
        const growBy = PURCHASE_JOURNAL_MAX_BYTES - bytesOf(projected) - rest.section - rest.other + Number(isWhole) + over;
        await fillTo(w.journal, bytesOf(nextRev) + growBy, change => w.journal.updateUnderOwner(owner, change));
      }
    });
    const saved = document(w), startEffects = w.effects(), startArtifacts = w.artifacts(), startPermits = w.permits;
    assert.equal(purchaseRoom(saved, id).room, false, label);
    // Without the check of the move itself no accounting counts as leaving. The section bound holds approvals only.
    assert.equal(approvalRecordHasRoom(saved), !over && !(isWhole && bound === 'file'), label);
    if (!over) {
      await gates.beforeNew();
      assert.deepEqual(w.effects(), startEffects, label);
      await w.journal.withLock(owner => w.guard.recordApproval1(owner, purchase.approval1));
      assert.ok(id in document(w).approvals && !(movedId in document(w).approvals), label);
      assert.equal(document(w).reservations.some(row => row.purchaseId === movedId), !isWhole, label);
      assert.ok(movedId in JSON.parse(fs.readFileSync(filesOf(w.dir + '/keys').archive, 'utf8')).moved, label);
    } else {
      await assert.rejects(gates.beforeNew(), {code: 'approval_record_full'}, label);
      assert.deepEqual(w.effects(), startEffects, label);
      await w.journal.withLock(owner => assert.rejects(() => w.guard.recordApproval1(owner, purchase.approval1), {code: FULL}));
      assert.equal(document(w).approvals?.[id], undefined, label);
      assert.deepEqual([w.guard.lastRefusal(id).code, w.permits, w.artifacts()], [FULL, startPermits, startArtifacts], label);
    }
  }
});

row('every limit is exact in bytes', () => {
  for (const [kind, texts] of Object.entries(NEW_TEXT_BYTES)) for (const [name, limit] of Object.entries(texts)) {
    requireTextSizes(kind, {[name]: 'x'.repeat(limit)});
    for (const text of ['x'.repeat(limit + 1), 'é'.repeat(limit / 2) + 'x']) assert.throws(() => requireTextSizes(kind, {[name]: text}), {code: TOO_LONG});
  }
});

if (process.argv[2] === 'rows') serveRows(rows);
else {
  let child;
  before(async () => { child = await startRows(import.meta.url, 'testnet-tp1'); });
  after(() => child?.stop());
  rows.forEach(({title}, index) => test(title, () => child.run(index)));
}
