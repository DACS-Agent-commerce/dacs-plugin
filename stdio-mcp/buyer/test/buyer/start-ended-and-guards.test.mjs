// Closing Approval 1 on ended orders without requiring a matching copy, recorded-order view fields, and start recovery guards.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import test, { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, START } from '../helpers/pay-world.mjs';
import { assertReadOnly, reopenAfterWrite } from './result-save-child.mjs';

const { endingTexts, KEPT, ownStartTexts, recordedOrderHeldView, recordedOrderView } = await import('../../src/outcomes.mjs');
const ORDER_FEE_KEPT = ' The order fee counts toward the daily limit for the day it was reserved. The amount reserved for payment still counts toward the limit for the day it was reserved.';
const file = fileURLToPath(import.meta.url);
const MINUTE = 60_000;
const RECORDED_TEXT = 'The order was recorded. The seller was not paid. After the deadline, a request for the same Listing can end this purchase.';
const recordedPassedText = expiresAt =>
  `The order was recorded. The seller was not paid. Its deadline (${expiresAt} (UTC)) has passed. A request for the same Listing can end this purchase.`;
const heldText = (reason, expiresAt, passed) =>
  expiresAt === null
    ? `This purchase and its reserved amount are held because ${reason}. The seller was not paid. After the deadline, a request for the same Listing can end this purchase.`
    : passed
      ? `This purchase and its reserved amount are held because ${reason}. The seller was not paid. Its deadline (${expiresAt} (UTC)) has passed. A request for the same Listing can end this purchase.`
      : `This purchase and its reserved amount stay held until ${expiresAt} (UTC) because ${reason}. The seller was not paid. After that, a request for the same Listing can end this purchase.`;
const heldCopyText = (expiresAt, passed) => heldText('the saved copy of its order record is missing or does not match', expiresAt, passed);
const heldGeneralText = (expiresAt, passed) => heldText('this purchase could not be updated from the saved records', expiresAt, passed);

async function childSaveEnded(home, id, startAt) {
  const world = await createPayWorld({ mock, after() {} }, { home, startAt, allowAnchorHold: false });
  try {
    await world.journal.withLock(async owner => {
      const { active } = await world.journal.read();
      const op = world.readers.operation(id);
      assert.ok(op.state.protocol.agreement?.anchorReceipt);
      assert.ok(op.state.protocol.sellerReceipt);
      world.db.prepare("UPDATE operations SET status = 'expired' WHERE id = ?").run(id);
      const row = world.db.prepare('SELECT purchase_id FROM stdio_saved_purchases WHERE purchase_id = ?').get(id);
      assert.equal(row, undefined);
      assert.equal(active, null);
      assert.equal(world.journal.approvalView(owner).approvals[id][1].closed, false);
    });
    const before = await world.saved(id);
    assert.deepEqual([before.record, before.approval1.closed], [null, false]);
  } finally {
    await world.close();
  }
}

if (process.argv[2] === '--child') {
  try { await childSaveEnded(process.argv[3], process.argv[4], Number(process.argv[5])); } catch (error) {
    console.error(error);
    process.exit(1);
  }
  process.exit(0);
}

let template = null;
const open = async (t, opts) => {
  const { world, anchored } = await openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), opts);
  return { world, id: anchored.id, anchored };
};
const openUnclosed = async (t, opts) => {
  const run = await open(t, opts);
  const journal = JSON.parse(readFileSync(run.world.journalFile, 'utf8'));
  journal.approvals[run.id][1].closed = false;
  delete journal.approvals[run.id][1].closedRevision;
  writeFileSync(run.world.journalFile, JSON.stringify(journal), { mode: 0o600 });
  await run.world.close();
  const world = await createPayWorld(t, { home: run.world.home, startAt: opts?.startAt ?? START + 2 * MINUTE, allowAnchorHold: opts?.allowAnchorHold ?? false });
  assert.equal((await world.saved(run.id)).approval1.closed, false);
  return { world, id: run.id, anchored: { ...run.anchored, operation: world.readers.operation(run.id) } };
};

test('ended by time with a missing copy closes Approval 1 through both endOverdue and finishEnding', async t => {
  const { world, id, before } = await reopenAfterWrite(t, 'start');
  assert.deepEqual([before.record, before.approval1.closed], [null, false]);
  world.advance(Date.parse(world.readers.operation(id).expiresAt) - world.clock.now() + 1000);

  await world.buy();
  const after = await world.saved(id);
  assert.ok(['cancelled', 'expired'].includes(world.readers.operation(id).status));
  assert.deepEqual([after.record, after.approval1.closed, after.approval2, after.held], [null, true, null, before.held]);
  assert.deepEqual([world.count('guard.closeBinding'), world.count('lane.releaseUnsentStart'), world.count('service.cancel')], [1, 0, 1]);
  const { pages, messages, signatures, confirms, broadcasts } = world.effects();
  assert.deepEqual([pages, messages, signatures, confirms, broadcasts, world.node.included.length], [0, 0, 0, 0, 0, 1]);
  assert.deepEqual([world.count('service.nativePaymentLane'), world.count('service.reportWalletResult')], [0, 0]);

  // Also test finishEnding directly on an ended order whose copy is missing and Approval 1 is open.
  const { world: w2, id: id2, before: before2 } = await reopenAfterWrite(t, 'start');
  assert.deepEqual([before2.record, before2.approval1.closed], [null, false]);
  w2.db.prepare("UPDATE operations SET status = 'expired' WHERE id = ?").run(id2);
  const nextSeq = (w2.db.prepare('SELECT MAX(seq) AS n FROM operation_events WHERE operation_id = ?').get(id2)?.n ?? 0) + 1;
  w2.db.prepare("INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, 'expired', '{}')").run(id2, nextSeq, new Date(w2.clock.now()).toISOString());
  await w2.buyer.resume({ purchaseId: id2 });
  const after2 = await w2.saved(id2);
  assert.deepEqual([after2.record, after2.approval1.closed, after2.held], [null, true, before2.held]);
  assert.ok(w2.count('reconciliation.run') >= 1);
  assertReadOnly(w2, 1);
});

test('ended with payment marked failed after a stop before close closes Approval 1 on resume', async t => {
  const world = await createPayWorld(t, { answer: page => page.kind === 'pay-approval' ? 'deny' : 'approve' });
  world.on('guard.closeBinding', () => { throw new Error('stop before close'); });
  const anchored = await world.startAnchored(), { id } = anchored;
  assert.equal((await world.saved(id)).approval1.closed, false);
  await world.pay(anchored);
  const stuck = await world.saved(id);
  assert.deepEqual([world.readers.operation(id).status, stuck.entry.payment, stuck.approval1.closed], ['cancelled', 'failed', false]);
  await world.close();

  const reopened = await createPayWorld(t, { home: world.home, startAt: START + 2 * MINUTE, allowAnchorHold: false });
  await reopened.buyer.resume({ purchaseId: id });
  const after = await reopened.saved(id);
  assert.deepEqual([after.entry.payment, after.approval1.closed], ['failed', true]);
  assert.ok(reopened.count('reconciliation.run') >= 1);
  assertReadOnly(reopened, 1);
});

test('open purchase with a missing or mismatched copy stays held with Approval 1 open and gives a fixed sentence', async t => {
  const { world, id, before } = await reopenAfterWrite(t, 'start');
  const { expiresAt } = world.readers.operation(id);
  const expected = heldCopyText(expiresAt, false);

  const direct = await world.payDriver.resume({ purchaseId: id });
  assert.deepEqual([direct.status, direct.outcome.class, direct.message], ['awaiting_approval', 'unknown', expected]);
  assert.deepEqual(ownStartTexts(direct), [expected]);
  const viaBuyer = await world.buyer.resume({ purchaseId: id });
  assert.deepEqual([viaBuyer.status, viaBuyer.outcome.class, viaBuyer.message], ['awaiting_approval', 'unknown', `${expected} ${KEPT}`]);
  assert.deepEqual(ownStartTexts(viaBuyer), [`${expected} ${KEPT}`]);
  assert.deepEqual([world.count('guard.closeBinding'), await world.saved(id)], [0, before]);
  assertReadOnly(world, 1);

  world.advance(Date.parse(expiresAt) - world.clock.now() + 1000);
  const afterDeadline = await world.buyer.resume({ purchaseId: id });
  const expectedEnded = endingTexts(id)[1] + ORDER_FEE_KEPT;
  assert.deepEqual([afterDeadline.status, afterDeadline.outcome.class, afterDeadline.message], ['order_recorded_never_paid', 'readback-only', expectedEnded]);
  assert.deepEqual(ownStartTexts(afterDeadline), [expectedEnded]);
  const endedAfter = await world.saved(id);
  assert.deepEqual([endedAfter.approval1.closed, endedAfter.held], [true, before.held]);
});

test('recordedOrderView keeps the underlying code and says when the deadline has passed', async t => {
  const { world, id } = await openUnclosed(t, { allowAnchorHold: false });
  const direct = await world.payDriver.resume({ purchaseId: id });
  assert.deepEqual([direct.status, direct.outcome.class, direct.outcome.code, direct.message],
    ['awaiting_approval', 'unknown', 'purchase_reconciliation_incomplete', RECORDED_TEXT]);
  assert.deepEqual(ownStartTexts(direct), [RECORDED_TEXT]);
  assert.equal((await world.saved(id)).approval1.closed, true);

  const viaBuyer = await world.buyer.resume({ purchaseId: id });
  assert.deepEqual([viaBuyer.status, viaBuyer.outcome.class, viaBuyer.outcome.code, viaBuyer.message],
    ['awaiting_approval', 'unknown', 'purchase_reconciliation_incomplete', `${RECORDED_TEXT} ${KEPT}`]);
  assert.deepEqual(ownStartTexts(viaBuyer), [`${RECORDED_TEXT} ${KEPT}`]);
  assert.equal(world.count('guard.closeBinding'), 1);

  const { expiresAt } = world.readers.operation(id);
  const beforePast = await world.saved(id);
  world.advance(Date.parse(expiresAt) - world.clock.now() + 1000);
  const past = await world.buyer.resume({ purchaseId: id });
  const expectedPast = endingTexts(id)[1] + ORDER_FEE_KEPT;
  assert.deepEqual([past.status, past.outcome.class, past.outcome.code, past.message],
    ['order_recorded_never_paid', 'readback-only', 'order_recorded_never_paid', expectedPast]);
  assert.deepEqual(ownStartTexts(past), [expectedPast]);
  assert.deepEqual([world.readers.operation(id).status, (await world.saved(id)).held], ['expired', beforePast.held]);
});

test('endOverdue closes Approval 1 when a second process saves the ended state between entry and lock', async t => {
  const { world, id, before } = await reopenAfterWrite(t, 'start');
  assert.deepEqual([before.record, before.approval1.closed], [null, false]);
  const op = world.readers.operation(id);
  const past = Date.parse(op.expiresAt) + 1000;
  world.advance(past - world.clock.now());

  // Hide sellerReceipt from pre-lock reads so endOverdue enters its own lock with stale protocol state.
  const stale = structuredClone(op);
  delete stale.state.protocol.sellerReceipt;
  let ranChild = false, childError;
  world.on('journal.withLock', async run => {
    if (!ranChild) {
      ranChild = true;
      try {
        await promisify(execFile)(process.execPath, [file, '--child', world.home, id, String(world.clock.now())], {
          signal: t.signal, timeout: 120_000,
        });
      } catch (error) { childError = error; throw error; }
    }
    return run();
  });
  let calls = 0;
  world.on('readers.operation', run => {
    calls++;
    return calls === 1 ? stale : run();
  });

  await world.buy();
  world.on('journal.withLock');
  world.on('readers.operation');
  assert.equal(ranChild, true);
  assert.ifError(childError);
  const after = await world.saved(id);
  assert.deepEqual([world.readers.operation(id).status, after.record, after.approval1.closed, after.held],
    ['expired', null, true, before.held]);
  assert.equal(world.count('guard.closeBinding'), 1);
  assertReadOnly(world, 1);
});

test('recovering finish keeps Approval 1 open when a stop happens during getPurchase', async t => {
  const { world, id } = await openUnclosed(t, { allowAnchorHold: false });
  world.on('savedPurchases.getPurchase', async run => {
    const row = await run();
    world.stop('kill');
    return row;
  });
  const view = await world.buyer.resume({ purchaseId: id });
  world.on('savedPurchases.getPurchase');
  world.stop(null);
  assert.deepEqual([view.status, view.outcome.class, view.outcome.code], ['awaiting_approval', 'held', 'writes_stopped']);
  assert.deepEqual([world.count('guard.closeBinding'), (await world.saved(id)).approval1.closed], [0, false]);
});

test('recovering finish keeps Approval 1 open when the journal entry is missing even if the saved row matches', async t => {
  const { world, id } = await openUnclosed(t, { allowAnchorHold: false });
  const before = await world.saved(id);
  assert.ok(before.entry && before.record);
  // Remove the journal entry so needsEntry is true while savedPurchases still holds the matching row.
  const journal = JSON.parse(readFileSync(world.journalFile, 'utf8'));
  delete journal.entries[id];
  writeFileSync(world.journalFile, JSON.stringify(journal), { mode: 0o600 });
  await world.close();

  const reopened = await createPayWorld(t, { home: world.home, startAt: START + 2 * MINUTE, allowAnchorHold: false });
  const { expiresAt } = reopened.readers.operation(id);
  const view = await reopened.buyer.resume({ purchaseId: id });
  const after = await reopened.saved(id);
  assert.deepEqual([view.status, view.outcome.class, view.message],
    ['awaiting_approval', 'unknown', `${heldCopyText(expiresAt, false)} ${KEPT}`]);
  assert.deepEqual([after.entry, after.approval1.closed, reopened.count('guard.closeBinding')], [null, false, 0]);
  assertReadOnly(reopened, 1);
});

async function assertGeneralHold(t, expectedCode, inject) {
  const { world, id } = await openUnclosed(t, { allowAnchorHold: false });
  const before = await world.saved(id);
  const { expiresAt } = world.readers.operation(id);
  inject(world, id);
  const view = await world.buyer.resume({ purchaseId: id });
  world.on('reconciliation.requireReconciled');
  world.on('journal.liveView');
  world.on('journal.approvalView');
  world.on('savedPurchases.getPurchase');
  world.on('guard.closeBinding');
  const expected = heldGeneralText(expiresAt, false);
  assert.deepEqual([view.status, view.outcome.class, view.outcome.code, view.message],
    ['awaiting_approval', 'unknown', expectedCode, `${expected} ${KEPT}`]);
  assert.deepEqual(ownStartTexts(view), [`${expected} ${KEPT}`]);
  assert.equal(view.message.includes('missing or does not match'), false);
  const after = await world.saved(id);
  assert.deepEqual([after.approval1.closed, after.held], [false, before.held]);
  assertReadOnly(world, 1);
}

test('finishOrder failure from another payment reservation gives purchase_reservation_invalid and general held sentence', async t => {
  await assertGeneralHold(t, 'purchase_reservation_invalid', world => {
    world.on('journal.liveView', run => {
      const view = structuredClone(run());
      const pay = view.reservations.find(row => row.stage === 'payment');
      view.reservations.push({ ...pay, id: 'extra-payment-reservation' });
      return view;
    });
  });
});

test('finishOrder failure from a missing first approval gives approval_binding_missing and general held sentence', async t => {
  await assertGeneralHold(t, 'approval_binding_missing', world => {
    let hideFirst = false;
    world.on('savedPurchases.getPurchase', async run => {
      const row = await run();
      hideFirst = true;
      return row;
    });
    world.on('journal.approvalView', run => {
      const view = structuredClone(run());
      if (hideFirst) {
        hideFirst = false;
        view.approvals = {};
      }
      return view;
    });
  });
});

test('finishOrder failure from a store read error gives purchase_store_unavailable and general held sentence', async t => {
  await assertGeneralHold(t, 'purchase_store_unavailable', world => {
    world.on('savedPurchases.getPurchase', async () => { throw new Error('store read failed'); });
  });
});

test('finishOrder failure from a close save failure gives buyer_operation_refused and general held sentence', async t => {
  await assertGeneralHold(t, 'buyer_operation_refused', world => {
    world.on('guard.closeBinding', async () => { throw new Error('close write failed'); });
  });
});

test('finishOrder failure from a mismatched saved copy gives the missing-or-mismatched copy sentence', async t => {
  const { world, id } = await openUnclosed(t, { allowAnchorHold: false });
  const before = await world.saved(id);
  const { expiresAt } = world.readers.operation(id);
  world.on('savedPurchases.getPurchase', async run => {
    const row = structuredClone(await run());
    row.amountOs = '1';
    return row;
  });
  const view = await world.buyer.resume({ purchaseId: id });
  world.on('savedPurchases.getPurchase');
  const expected = heldCopyText(expiresAt, false);
  assert.deepEqual([view.status, view.outcome.class, view.outcome.code, view.message],
    ['awaiting_approval', 'unknown', 'purchase_reconciliation_incomplete', `${expected} ${KEPT}`]);
  assert.deepEqual(ownStartTexts(view), [`${expected} ${KEPT}`]);
  assert.deepEqual([world.count('guard.closeBinding'), await world.saved(id)], [0, before]);
  assertReadOnly(world, 1);
});

test('finishOrder failure from a journal liveView read error gives purchase_journal_unreadable and general held sentence', async t => {
  await assertGeneralHold(t, 'purchase_journal_unreadable', world => {
    let afterReconcile = false, liveCalls = 0;
    world.on('reconciliation.requireReconciled', run => {
      afterReconcile = true;
      return run();
    });
    world.on('journal.liveView', run => {
      if (afterReconcile && ++liveCalls === 3) throw new Error('journal live view failed');
      return run();
    });
  });
});

test('finishOrder failure from a journal approvalView read error gives purchase_journal_unreadable and general held sentence', async t => {
  await assertGeneralHold(t, 'purchase_journal_unreadable', world => {
    let failApproval = false;
    world.on('savedPurchases.getPurchase', async run => {
      const row = await run();
      failApproval = true;
      return row;
    });
    world.on('journal.approvalView', run => {
      if (failApproval) {
        failApproval = false;
        throw new Error('journal approval view failed');
      }
      return run();
    });
  });
});

function trackedMismatch(source) {
  const value = structuredClone(source);
  let touched = false;
  Object.defineProperty(value, 'amountOs', {
    enumerable: true,
    configurable: true,
    get() {
      touched = true;
      return '1';
    },
  });
  return { value, wasRead: () => touched };
}

test('recovering finish checks stop before missing approval and missing approval before copy mismatch', async t => {
  // Stop during getPurchase while both savedRow and entries[id] mismatch: neither approvalView nor copy comparison runs.
  const stopped = await openUnclosed(t, { allowAnchorHold: false });
  const stoppedBefore = await stopped.world.saved(stopped.id);
  let afterReconcile = false, liveCalls = 0, getCalls = 0, stoppedYet = false, approvalCallsAfterStop = 0;
  let stoppedEntry, stoppedRow;
  stopped.world.on('reconciliation.requireReconciled', run => {
    afterReconcile = true;
    return run();
  });
  stopped.world.on('journal.liveView', run => {
    const view = run();
    if (afterReconcile && ++liveCalls === 2) {
      stoppedEntry = trackedMismatch(view.entries[stopped.id]);
      return { ...view, entries: { ...view.entries, [stopped.id]: stoppedEntry.value } };
    }
    return view;
  });
  stopped.world.on('savedPurchases.getPurchase', async run => {
    getCalls++;
    stoppedRow = trackedMismatch(await run());
    stoppedYet = true;
    stopped.world.stop('kill');
    return stoppedRow.value;
  });
  stopped.world.on('journal.approvalView', run => {
    if (stoppedYet) approvalCallsAfterStop++;
    return run();
  });
  const stopView = await stopped.world.buyer.resume({ purchaseId: stopped.id });
  stopped.world.on('reconciliation.requireReconciled');
  stopped.world.on('journal.liveView');
  stopped.world.on('savedPurchases.getPurchase');
  stopped.world.on('journal.approvalView');
  stopped.world.stop(null);
  assert.deepEqual([stopView.status, stopView.outcome.class, stopView.outcome.code], ['awaiting_approval', 'held', 'writes_stopped']);
  assert.equal(getCalls, 1);
  assert.equal(approvalCallsAfterStop, 0);
  assert.equal(stoppedEntry.wasRead(), false);
  assert.equal(stoppedRow.wasRead(), false);
  assert.deepEqual([stopped.world.count('guard.closeBinding'), await stopped.world.saved(stopped.id)], [0, stoppedBefore]);
  assertReadOnly(stopped.world, 1);

  // Missing first approval while savedRow mismatches reports approval_binding_missing before comparing copies.
  await assertGeneralHold(t, 'approval_binding_missing', world => {
    let hideFirst = false;
    world.on('savedPurchases.getPurchase', async run => {
      const row = structuredClone(await run());
      row.amountOs = '1';
      hideFirst = true;
      return row;
    });
    world.on('journal.approvalView', run => {
      const view = structuredClone(run());
      if (hideFirst) {
        hideFirst = false;
        view.approvals = {};
      }
      return view;
    });
  });

  // Missing first approval while entries[id] mismatches reports approval_binding_missing before comparing the entry.
  let entryTracker;
  await assertGeneralHold(t, 'approval_binding_missing', (world, id) => {
    let ready = false, calls = 0, hideFirst = false;
    world.on('reconciliation.requireReconciled', run => {
      ready = true;
      return run();
    });
    world.on('journal.liveView', run => {
      const view = run();
      if (ready && ++calls === 2) {
        entryTracker = trackedMismatch(view.entries[id]);
        return { ...view, entries: { ...view.entries, [id]: entryTracker.value } };
      }
      return view;
    });
    world.on('savedPurchases.getPurchase', async run => {
      hideFirst = true;
      return run();
    });
    world.on('journal.approvalView', run => {
      const view = structuredClone(run());
      if (hideFirst) {
        hideFirst = false;
        view.approvals = {};
      }
      return view;
    });
  });
  assert.equal(entryTracker.wasRead(), false);
});

test('finishOrder treats an error while canonicalizing a saved copy as a copy mismatch', async t => {
  for (const kind of ['row', 'entry']) {
    const { world, id } = await openUnclosed(t, { allowAnchorHold: false });
    const before = await world.saved(id);
    const { expiresAt } = world.readers.operation(id);
    if (kind === 'row') {
      world.on('savedPurchases.getPurchase', async run => {
        const row = structuredClone(await run());
        row.extra = 1n;
        return row;
      });
    } else {
      let afterReconcile = false, liveCalls = 0;
      world.on('reconciliation.requireReconciled', run => {
        afterReconcile = true;
        return run();
      });
      world.on('journal.liveView', run => {
        const view = run();
        if (afterReconcile && ++liveCalls === 3) {
          const copy = structuredClone(view);
          copy.entries[id].extra = 1n;
          return copy;
        }
        return view;
      });
    }
    const view = await world.buyer.resume({ purchaseId: id });
    world.on('reconciliation.requireReconciled');
    world.on('journal.liveView');
    world.on('savedPurchases.getPurchase');
    const expected = heldCopyText(expiresAt, false);
    assert.deepEqual([view.status, view.outcome.class, view.outcome.code, view.message],
      ['awaiting_approval', 'unknown', 'purchase_reconciliation_incomplete', `${expected} ${KEPT}`], kind);
    assert.deepEqual(ownStartTexts(view), [`${expected} ${KEPT}`], kind);
    assert.deepEqual([world.count('guard.closeBinding'), await world.saved(id)], [0, before], kind);
    assertReadOnly(world, 1);
  }
});

test('recordedOrderHeldView and recordedOrderView leave non-matching views unchanged and fall back when expiresAt is not a canonical UTC timestamp', () => {
  const wrongStatus = Object.freeze({ status: 'cancelled', outcome: Object.freeze({ class: 'unknown', code: 'purchase_release_unproven' }), message: 'kept' });
  const wrongClass = Object.freeze({ status: 'awaiting_approval', outcome: Object.freeze({ class: 'held', code: 'writes_stopped' }), message: 'kept' });
  assert.equal(recordedOrderHeldView(wrongStatus, '2026-03-01T00:00:00.000Z', 0), wrongStatus);
  assert.equal(recordedOrderHeldView(wrongClass, '2026-03-01T00:00:00.000Z', 0), wrongClass);
  assert.equal(recordedOrderView(wrongStatus, '2026-03-01T00:00:00.000Z', 0), wrongStatus);
  assert.equal(recordedOrderView(wrongClass, '2026-03-01T00:00:00.000Z', 0), wrongClass);

  const open = Object.freeze({ status: 'awaiting_approval', outcome: Object.freeze({ class: 'unknown', code: 'purchase_release_unproven' }), message: null });
  for (const bad of [undefined, 'not-a-date', '2026-03-01T00:00:00+00:00']) {
    const view = recordedOrderHeldView(open, bad, 0);
    const expected = heldCopyText(null, false);
    assert.equal(view.message, expected);
    assert.deepEqual(ownStartTexts(view), [expected]);

    const recorded = recordedOrderView(open, bad, Date.parse('2027-01-01T00:00:00.000Z'));
    assert.equal(recorded.message, RECORDED_TEXT);
    assert.deepEqual(ownStartTexts(recorded), [RECORDED_TEXT]);
  }
  const deadline = '2026-03-01T00:00:00.000Z';
  const before = recordedOrderView(open, deadline, Date.parse(deadline) - 1);
  assert.equal(before.message, RECORDED_TEXT);
  assert.deepEqual(ownStartTexts(before), [RECORDED_TEXT]);
  const past = recordedOrderView(open, deadline, Date.parse(deadline));
  assert.equal(past.message, recordedPassedText(deadline));
  assert.deepEqual(ownStartTexts(past), [recordedPassedText(deadline)]);
  const general = recordedOrderHeldView(open, 'not-a-date', 0, { copyMismatch: false });
  const expectedGeneral = heldGeneralText(null, false);
  assert.equal(general.message, expectedGeneral);
  assert.deepEqual(ownStartTexts(general), [expectedGeneral]);
});

test('non-recovering finish propagates a canonicalize error instead of turning it into a copy mismatch', async t => {
  const world = await createPayWorld(t, { allowAnchorHold: false });
  let afterSubmit = false, injected = false;
  world.on('service.agreementSubmit', async run => {
    const res = await run();
    afterSubmit = true;
    return res;
  });
  world.on('savedPurchases.getPurchase', async run => {
    if (afterSubmit && !injected) {
      injected = true;
      return { extra: 1n };
    }
    return run();
  });
  const res = await world.buy();
  world.on('service.agreementSubmit');
  world.on('savedPurchases.getPurchase');
  const id = world.newest().id;
  const after = await world.saved(id);
  assert.equal(injected, true);
  assert.equal(res.code, null);
  assert.notEqual(res.value.outcome.code, 'purchase_reservation_invalid');
  assert.equal(res.value.outcome.code, 'buyer_operation_refused');
  assert.deepEqual([after.entry, after.record, after.approval1.closed], [null, null, false]);
});
