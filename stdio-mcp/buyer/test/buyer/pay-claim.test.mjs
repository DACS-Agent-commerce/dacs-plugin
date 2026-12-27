// What becomes of a payment's claim when the payment fails between the claim and the end of the wallet request. The claim is taken back only
// with proof that the key was not called for it. The journals, the wallet lock, the client's wallet and the guard are the real ones.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const { SpendLedger } = await import('../../dist/spend.js');
const { createPurchaseGates } = await import('../../src/purchase-gates.mjs');
const coded = code => new OperationError(code, code);

let template = null;
const open = async (t, opts) => openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), opts);
const payPages = world => world.pages.filter(page => page.kind === 'payment');
const isPayment = request => request?.method === 'sendTransaction';
/** The check of the real wallet gate before any purchase. It throws purchase_wallet_blocked while a payment may be out. */
const walletIsFree = async world => (await settle(createPurchaseGates(world.options).beforeNew())).code === null;

/** Run `effect` once the payment is claimed and its request has entered the wallet, and `after` when the wallet has answered. */
function inRequest(world, effect, after = () => {}) {
  world.on('wallet.request', async (run, request, ...more) => {
    if (!isPayment(request)) return run();
    await effect(request, ...more);
    try { return await run(); } finally { await after(); }
  });
}
/** Look at the saved state right after the claim was taken back, before the step ends. */
function watchWithdrawal(world, id) {
  const seen = {};
  world.on('guard.withdrawPreparedWrite', async (run, owner) => {
    const out = await run(), { entries, reservations } = world.journal.liveView(), { active } = await world.journal.read();
    Object.assign(seen, { entry: entries[id].payment, slot: world.journal.approvalView(owner).useIntents[id]['2:payment'].writeState, active,
      reserved: reservations.filter(row => row.purchaseId === id && row.state === 'linked').length, debits: world.ledger.keyedAll().filter(row => row.purchaseId === id && !row.released).length });
    return out;
  });
  return seen;
}
const ENDED = { entry: 'failed', status: 'cancelled', held: ['anchor'] }, OPEN = { entry: 'approved', status: 'payment_handoff', held: ['anchor', 'payment'] };
async function assertEnding(world, id, { entry, status, held }) {
  const saved = await world.saved(id);
  assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.active, world.readers.operation(id).status, saved.held], [entry, 'approved', null, status, held]);
}
/** The claim was taken back and nothing else, nothing was signed, and the step then ended the purchase or, under a stop, left it open. */
async function assertTakenBack(world, id, seen, ending) {
  assert.deepEqual(seen, { entry: 'approved', slot: 'approved', active: null, reserved: 2, debits: 2 }, 'taking the claim back frees no amount');
  await assertEnding(world, id, ending);
  assert.deepEqual([world.rig.counts().signatures, world.node.confirms, world.node.broadcasts], [0, 0, 0]);
  assert.equal(world.count('service.reportWalletResult'), 0);
  assert.equal(await walletIsFree(world), true);
}
/** Another purchase starts, and the earlier one is over by then. */
async function assertBuysAgain(world, id) {
  const next = await world.startAnchored('second-report', { newPurchase: true });
  assert.equal(next.startRes.code, null, next.startRes.message);
  assert.notEqual(next.id, id);
  await assertEnding(world, id, ENDED);
  return next;
}
async function assertHeld(world, id) {
  const saved = await world.saved(id);
  assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.active], ['issued', 'issued', id]);
  assert.deepEqual(saved.held, ['anchor', 'payment']);
  assert.equal(await walletIsFree(world), false);
  const blocked = await world.buy('second-report', { newPurchase: true });
  assert.deepEqual([blocked.code, blocked.details.blockingPurchaseId], ['purchase_wallet_blocked', id]);
}

test('a failure between the claim and the signature takes the claim back, and the wallet can buy again', async t => {
  const failures = {
    'a failed node read': { effect: world => { world.node.onCall = () => { throw new TypeError('fetch failed'); }; }, after: world => { world.node.onCall = null; } },
    // While a stop is set the client cancels nothing, so the purchase stays open until the next one starts.
    'a stop': { effect: world => { world.stop('kill'); }, ending: OPEN },
    'an expired deadline': { effect: world => { world.advance(10 * 3_600_000); } },
  };
  for (const [name, { effect, after = () => {}, ending = ENDED }] of Object.entries(failures)) {
    await t.test(name, async t => {
      const { world, anchored } = await open(t), seen = watchWithdrawal(world, anchored.id);
      inRequest(world, () => effect(world), () => after(world));
      const res = await world.pay(anchored);
      world.stop(null);
      assert.equal(res.code, null, res.message);
      assert.notEqual(res.value.status, 'settled_verified');
      assert.match(String(res.value.message), /^The payment was not signed or sent\./);
      await assertTakenBack(world, anchored.id, seen, ending);
      world.on('wallet.request', null);
      const paid = await world.pay(await assertBuysAgain(world, anchored.id));
      assert.equal(paid.value?.status, 'settled_verified', paid.message);
    });
  }

  for (const [place, event] of Object.entries({ 'before the payment lane is read': 'service.nativePaymentLane', 'in the claim itself, after its save': 'guard.claimPreparedWrite' })) {
    await t.test(`a stop ${place}`, async t => {
      const { world, anchored } = await open(t), seen = watchWithdrawal(world, anchored.id);
      if (event === 'service.nativePaymentLane') world.on('guard.claimPreparedWrite', async run => { const out = await run(); world.stop('kill'); return out; });
      else world.on('lane.egressAllowed', run => { if (world.journal.liveView().entries[anchored.id].payment === 'issued') world.stop('kill'); return run(); });
      const res = await world.pay(anchored);
      world.on('lane.egressAllowed', null);
      world.stop(null);
      assert.equal(res.code, null, res.message);
      assert.equal(world.count('service.nativePaymentLane'), 0);
      await assertTakenBack(world, anchored.id, seen, OPEN);
    });
  }

  await t.test('the wallet can buy again after a restart too', async t => {
    const { world, anchored } = await open(t);
    inRequest(world, () => { world.stop('kill'); });
    await world.pay(anchored);
    await world.close();
    const again = await openAgain(t, world);
    assert.equal(await walletIsFree(again), true);
    await assertBuysAgain(again, anchored.id);
  });

  await t.test('a new purchase is refused while the client does not cancel the earlier one', async t => {
    const { world, anchored } = await open(t);
    inRequest(world, () => { world.stop('kill'); });
    await world.pay(anchored);
    world.stop(null);
    world.on('service.cancel', () => { throw coded('cancel_lost'); });
    const refused = await world.buy('second-report', { newPurchase: true });
    assert.deepEqual([refused.code, refused.details.operationId], ['unresolved_payment', anchored.id]);
    await assertEnding(world, anchored.id, OPEN);
  });

  await t.test('an earlier purchase whose records do not match is not ended for a new one', async t => {
    const { world, anchored } = await open(t);
    inRequest(world, () => { world.stop('kill'); });
    await world.pay(anchored);
    world.stop(null);
    world.on('reconciliation.heldStep', (run, id) => id === anchored.id ? 'unmatched-reservation' : run());
    const before = await world.journal.read(), cancels = world.count('service.cancel'), refused = await world.buy('second-report', { newPurchase: true });
    assert.deepEqual([refused.code, refused.details?.operationId, world.count('service.cancel') - cancels], ['unresolved_payment', anchored.id, 0]);
    assert.deepEqual(await world.journal.read(), before);
    await assertEnding(world, anchored.id, OPEN);
  });

  await t.test('a stop that appears while a new purchase waits to end the earlier one ends nothing, and the next one after the stop does', async t => {
    const { world, anchored } = await open(t);
    inRequest(world, () => { world.stop('kill'); });
    await world.pay(anchored);
    world.stop(null);
    world.on('wallet.request', null);
    let isPrepared = false;
    world.on('service.prepare', async run => { try { return await run(); } finally { isPrepared = true; } });
    world.on('journal.withLock', run => { if (isPrepared) world.stop('kill'); return run(); });
    const before = await world.journal.read(), cancels = world.count('service.cancel'), refused = await world.buy('second-report', { newPurchase: true });
    for (const label of ['service.prepare', 'journal.withLock']) world.on(label, null);
    world.stop(null);
    assert.deepEqual([refused.code, isPrepared, world.count('service.cancel') - cancels], ['writes_stopped', true, 0]);
    assert.deepEqual(await world.journal.read(), before);
    await assertEnding(world, anchored.id, OPEN);
    await assertBuysAgain(world, anchored.id);
  });

  await t.test('the amount that the end of an earlier purchase frees is room for the new one', async t => {
    const priced = { price: { kind: 'fixed', amount: '2.5', currency: 'DEM', amountOs: '2500000000' } };
    const world = await createPayWorld(t, { ports: ({ getListing }) => ({ getListing: async request => ({ ...await getListing(request), ...priced }) }) }), anchored = await world.startAnchored();
    inRequest(world, () => { world.stop('kill'); });
    await world.pay(anchored);
    world.stop(null);
    const { debits } = await world.saved(anchored.id), sumOf = amounts => Object.values(amounts).reduce((sum, os) => sum + os, 0n);
    const need = debits.reduce((sum, { parts }) => sum + sumOf(parts), 0n), freed = sumOf(debits.find(({ stage }) => stage === 'payment').remaining);
    new SpendLedger(join(world.home, 'state'), 1n << 62n, () => new Date(world.clock.now())).setUserLimit(world.ledger.spentToday() - freed + need);
    await assertBuysAgain(world, anchored.id);
  });

  await t.test('the ending of an earlier purchase leaves a claimed payment alone', async t => {
    const { world, anchored } = await open(t);
    inRequest(world, () => { world.node.onKeyCall = () => { throw new Error('key'); }; });
    for (const report of ['service.reportWalletResult', 'service.protocolRecheck']) world.on(report, () => { throw coded('unavailable'); });
    await world.pay(anchored);
    const before = await world.journal.read();
    assert.equal((await world.journal.withLock(owner => world.payDriver.endUnclaimed(owner, anchored.id))).confirmedCancellation, undefined);
    assert.deepEqual([world.count('service.cancel'), await world.journal.read()], [0, before]);
  });
});

const openAgain = (t, world) => createPayWorld(t, { home: world.home, startAt: world.clock.now() + 2000, allowAnchorHold: true });

test('the claim follows the approved payment across new blocks', async t => {
  await t.test('one new block uses one claim, one page, one signature and one send', async t => {
    const { world, anchored } = await open(t);
    let blocks = 0;
    inRequest(world, () => { if (blocks++ === 0) world.node.height++; });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.status, 'settled_verified');
    assert.deepEqual([payPages(world).length, world.count('guard.claimPreparedWrite'), world.count('wallet.authorizePaidWrite')], [1, 1, 1]);
    assert.deepEqual([blocks, world.count('guard.withdrawPreparedWrite')], [1, 0]);
    assert.equal(world.count('service.nativePaymentLane'), 1, 'the client answers this read once per purchase');
    assert.deepEqual([world.rig.counts().signatures, world.node.confirms, world.node.broadcasts], [1, 1, 1]);
    assert.equal((await world.saved(anchored.id)).entry.payment, 'done');
    assert.equal(await walletIsFree(world), true);
  });

  await t.test('a fee that changes back after the first claim uses a fresh permit under the same yes', async t => {
    const { world, anchored } = await open(t);
    const fee = world.node.networkFee;
    let attempts = 0;
    inRequest(world, () => { if (!attempts++) { world.node.height++; world.node.networkFee++; } }, () => { world.node.networkFee = fee; });
    const res = await world.pay(anchored);
    assert.equal(res.value?.status, 'settled_verified', res.message);
    assert.deepEqual([payPages(world).length, world.count('guard.claimPreparedWrite'), world.count('wallet.authorizePaidWrite')], [1, 2, 2]);
    assert.deepEqual([world.count('service.nativePaymentLane'), world.count('guard.withdrawPreparedWrite')], [1, 1]);
    assert.deepEqual([world.rig.counts().signatures, world.node.confirms, world.node.broadcasts], [1, 1, 1]);
    assert.equal((await world.saved(anchored.id)).entry.payment, 'done');
    assert.equal(await walletIsFree(world), true);
  });

  await t.test('a higher fee after five tries opens a new page and a no there leaves a wallet that can buy again', async t => {
    const { world, anchored } = await open(t, { answer: page => page.kind === 'payment' && page.number === 2 ? 'deny' : 'approve' });
    const fee = world.node.networkFee;
    inRequest(world, () => { world.node.height++; world.node.networkFee++; }, () => {
      if (world.count('guard.claimPreparedWrite') < 5) world.node.networkFee = fee;
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.deepEqual([payPages(world).length, world.count('guard.claimPreparedWrite')], [2, 5]);
    assert.equal(res.value.outcome.cause, 'approval_declined');
    assert.deepEqual([world.rig.counts().signatures, world.node.broadcasts], [0, 0]);
    assert.equal(await walletIsFree(world), true);
    world.on('wallet.request', null);
    await assertBuysAgain(world, anchored.id);
  });

  await t.test('other saved terms with the same preview end before a second claim', async t => {
    let claimsAtPage = null, blocks = 0;
    const { world, anchored } = await open(t, { answer(page, w) { if (page.kind === 'payment' && page.number === 2) claimsAtPage = w.count('guard.claimPreparedWrite'); return 'approve'; } });
    world.on('readers.operation', run => { const operation = run(); return blocks ? { ...operation, termsHash: 'b'.repeat(64) } : operation; });
    const fee = world.node.networkFee;
    inRequest(world, () => { if (blocks++ === 0) { world.node.height++; world.node.networkFee++; } }, () => { world.node.networkFee = fee; });
    const res = await world.pay(anchored);
    assert.deepEqual([res.value?.status, res.value?.outcome.cause, claimsAtPage], ['cancelled', 'approval_card_invalid', null]);
    assert.deepEqual([payPages(world).length, world.count('guard.claimPreparedWrite'), world.rig.counts().signatures, world.node.broadcasts], [1, 1, 0, 0]);
  });

  await t.test('other saved terms and a higher fee require a new page before the second claim', async t => {
    let claimsAtPage = null, blocks = 0;
    const { world, anchored } = await open(t, { answer(page, w) { if (page.kind === 'payment' && page.number === 2) claimsAtPage = w.count('guard.claimPreparedWrite'); return 'approve'; } });
    world.on('readers.operation', run => { const operation = run(); return blocks ? { ...operation, termsHash: 'b'.repeat(64) } : operation; });
    inRequest(world, () => { if (blocks++ === 0) { world.node.height++; world.node.networkFee++; } });
    const res = await world.pay(anchored);
    assert.equal(res.value?.status, 'settled_verified', res.message);
    assert.deepEqual([payPages(world).length, claimsAtPage, world.rig.counts().signatures, world.node.broadcasts], [2, 1, 1, 1]);
  });

  await t.test('a new block and a higher fee -> a new page before the second claim', async t => {
    let claimsAtPage = null;
    const { world, anchored } = await open(t, { answer(page, w) { if (page.kind === 'payment' && page.number === 2) claimsAtPage = w.count('guard.claimPreparedWrite'); return 'approve'; } });
    let changes = 0;
    inRequest(world, () => { if (changes++ === 0) { world.node.height++; world.node.networkFee = 2; } });
    const res = await world.pay(anchored);
    assert.equal(res.value?.status, 'settled_verified', res.message);
    assert.deepEqual([payPages(world).length, claimsAtPage, world.node.broadcasts], [2, 1, 1]);
  });
});

test('five withdrawn claims for the same payment end the attempts with a sentence', async t => {
  /** The next preview sees the approved fee again at the same height. */
  async function payAtSameHeight(t, prepare = () => {}) {
    const { world, anchored } = await open(t), seen = watchWithdrawal(world, anchored.id);
    inRequest(world, () => { world.node.height++; world.node.networkFee++; }, () => { world.node.height--; world.node.networkFee--; });
    prepare(world);
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.deepEqual([res.value.outcome.cause, payPages(world).length, world.count('guard.claimPreparedWrite')], ['buyer_operation_refused', 1, 5]);
    assert.deepEqual([world.count('guard.withdrawPreparedWrite'), world.count('service.nativePaymentLane')], [5, 1]);
    assert.match(String(res.value.message), /^The payment was not signed or sent\./);
    return { world, id: anchored.id, seen };
  }
  await t.test('the client cancels it, and the wallet can buy again', async t => {
    const { world, id, seen } = await payAtSameHeight(t);
    await assertTakenBack(world, id, seen, ENDED);
    world.on('wallet.request', null);
    await assertBuysAgain(world, id);
  });
  await t.test('the client cannot cancel it now, and the next purchase ends it', async t => {
    const { world, id, seen } = await payAtSameHeight(t, world => { world.on('service.cancel', () => { throw coded('cancel_lost'); }); });
    await assertTakenBack(world, id, seen, OPEN);
    world.on('service.cancel', null);
    world.on('wallet.request', null);
    await assertBuysAgain(world, id);
  });
});

test('a failure that may lie at or after the key call keeps the claim and the wallet blocked', async t => {
  const failures = {
    'the key call fails': world => { world.node.onKeyCall = () => { throw new Error('key'); }; },
    'the confirm request fails': world => { world.node.onCall = call => { if (call.extra === 'confirmTx') throw new TypeError('fetch failed'); }; },
    'the broadcast answer is lost': world => { world.node.mode = 'lost'; },
    'a stop after the signature': world => { world.node.onKeyCall = () => { world.stop('kill'); }; },
    'a signature check passed and the answer names no place': world => {
      world.on('guard.finalCheck', (run, { phase, ahead }) => { run(); if (phase === 'sign' && !ahead && world.count('wallet.request') === 2) throw coded('approval_expired'); });
    },
  };
  for (const [name, effect] of Object.entries(failures)) {
    await t.test(name, async t => {
      const { world, anchored } = await open(t);
      world.on('service.protocolRecheck', () => { throw coded('recheck_unavailable'); });
      world.on('service.reportWalletResult', () => { throw coded('report_unavailable'); });
      inRequest(world, () => effect(world));
      const res = await world.pay(anchored);
      assert.equal(res.code, null, res.message);
      assert.notEqual(res.value.status, 'settled_verified');
      assert.doesNotMatch(String(res.value.message), /not signed or sent/);
      Object.assign(world.node, { onKeyCall: null, onCall: null, mode: 'answer' });
      world.on('guard.finalCheck', null);
      world.stop(null);
      await assertHeld(world, anchored.id);
    });
  }

  await t.test('the answer of a sent payment is lost on the way back', async t => {
    const { world, anchored } = await open(t);
    world.on('service.protocolRecheck', () => { throw coded('recheck_unavailable'); });
    world.on('wallet.request', async (run, request) => { const answer = await run(); if (isPayment(request)) throw coded('paid_approval_mismatch'); return answer; });
    await world.pay(anchored);
    assert.equal(world.node.broadcasts, 1);
    world.on('wallet.request', null);
    await assertHeld(world, anchored.id);
  });
});

test('without the wallet\'s own records, or with a change in them or in the purchase journal, the claim stays', async t => {
  const stopIn = (world, more) => inRequest(world, async () => { world.stop('kill'); await more(); });
  const doubts = {
    'the wallet journal cannot be read afterwards': world => stopIn(world, () => { world.durableJournal.entries = async () => { throw coded('journal-integrity'); }; }),
    'the wallet journal cannot be read before the claim': world => {
      const { entries } = world.durableJournal;
      world.on('wallet.authorizePaidWrite', async run => { const permit = await run(); world.durableJournal.entries = async () => { throw coded('journal-integrity'); }; return permit; });
      stopIn(world, () => { world.durableJournal.entries = entries; });
    },
    'the wallet journal has a new record': world => stopIn(world, () => world.durableJournal.put('test/other-record', { stage: 'unknown' })),
    'a transfer is still claimed': world => stopIn(world, () => world.durableJournal.put('devnet/transfer-claims/test', { claims: [{ leaseId: 'left' }] })),
    'a transfer was already claimed before this claim': world => {
      world.on('guard.claimPreparedWrite', async run => { await world.durableJournal.put('devnet/transfer-claims/test', { claims: [{ leaseId: 'left' }] }); return run(); });
      stopIn(world, () => {});
    },
    'the wallet lane is held by another holder': world => {
      let release;
      stopIn(world, async () => {
        const held = new Promise(resolve => { release = resolve; });
        await new Promise(resolve => { void world.durableJournal.withWalletLock(world.laneKey, () => { resolve(); return held; }); });
      });
      return () => release();
    },
    'the purchase journal was saved meanwhile': world => {
      let owner;
      world.on('guard.claimPreparedWrite', (run, given) => { owner = given; return run(); });
      stopIn(world, () => world.journal.updateUnderOwner(owner, () => {}));
    },
    'another owner asks': world => {
      world.on('guard.withdrawPreparedWrite', (run, owner, input) => run(Object.freeze({}), input));
      stopIn(world, () => {});
    },
  };
  for (const [name, prepare] of Object.entries(doubts)) {
    await t.test(name, async t => {
      const { world, anchored } = await open(t), { entries } = world.durableJournal, end = prepare(world);
      const res = await world.pay(anchored);
      if (typeof end === 'function') end();
      world.durableJournal.entries = entries;
      world.stop(null);
      assert.equal(world.count('guard.withdrawPreparedWrite'), 1);
      assert.notEqual(res.value?.status, 'settled_verified');
      assert.doesNotMatch(String(res.value?.message), /not signed or sent/);
      assert.equal(world.node.broadcasts, 0);
      await assertHeld(world, anchored.id);
    });
  }
});

test('the same payment is signed at most once across the way back', async t => {
  const { world, anchored } = await open(t);
  const requests = [], refused = [];
  let owner = null, blocks = 0;
  const scope = { purchaseId: anchored.id, approval: 2, kind: 'payment', operationId: anchored.id };
  world.on('guard.claimPreparedWrite', (run, given) => { owner = given; return run(); });
  world.on('wallet.request', async (run, ...given) => {
    if (!isPayment(given[0])) return run();
    requests.push({ again: run, given });
    if (blocks++ !== 0) return run();
    world.node.height++;
    world.node.networkFee++;
    try { return await run(); } finally { world.node.networkFee--; }
  });
  world.on('guard.withdrawPreparedWrite', async run => {
    const out = await run(), [{ again, given }] = requests;
    // The spent permit, a claim without a fresh preview, and a second way back.
    refused.push((await again(...given)).success, (await settle(world.rawGuard.claimPreparedWrite(owner, scope))).code,
      (await settle(world.rawGuard.withdrawPreparedWrite(owner, { ...scope, refusal: 'paid_approval_mismatch' }))).code);
    assert.deepEqual([world.rig.counts().signatures, world.node.confirms], [0, 0]);
    return out;
  });
  world.on('service.reportWalletResult', async run => {
    for (const { again, given } of requests) refused.push((await settle(again(...given))).value?.success);
    return run();
  });
  const res = await world.pay(anchored);
  assert.equal(res.value?.status, 'settled_verified', res.message);
  assert.deepEqual(refused, [false, 'approval_write_spent', 'approval_write_unclaimed', false, false]);
  assert.deepEqual([world.rig.counts().signatures, world.node.confirms, world.node.broadcasts], [1, 1, 1]);
});

test('the journal takes a payment claim back in one write, only for its owner, its revision, its purchase and its proof', async t => {
  const { world, anchored } = await open(t), { id } = anchored;
  // A payment whose fate is open leaves the claim of this purchase in the journal.
  world.on('wallet.request', (run, request) => { if (isPayment(request)) world.node.onKeyCall = () => { throw new Error('key'); }; return run(); });
  world.on('service.reportWalletResult', () => { throw coded('report_unavailable'); });
  world.on('service.protocolRecheck', () => { throw coded('recheck_unavailable'); });
  await world.pay(anchored);
  const before = await world.journal.read(), good = { purchaseId: id, expectedRevision: before.revision, isProven: () => true };
  const held = { code: 'purchase_journal_active_holder_invalid' }, conflict = { code: 'purchase_journal_conflict' }, ownerRequired = { code: 'purchase_lane_owner_required' };
  assert.equal(before.active, id);
  await assert.rejects(world.journal.withdrawPaymentClaim({}, good), ownerRequired);
  let ended = null;
  await world.journal.withLock(async owner => { ended = owner; });
  await assert.rejects(world.journal.withdrawPaymentClaim(ended, good), ownerRequired, 'the lock of this owner is over');
  await world.journal.withLock(async owner => {
    for (const expectedRevision of [before.revision - 1, before.revision + 1, undefined, null]) await assert.rejects(world.journal.withdrawPaymentClaim(owner, { ...good, expectedRevision }), conflict);
    await assert.rejects(world.journal.withdrawPaymentClaim(owner, { ...good, purchaseId: 'pur_' + '0'.repeat(16) }), held);
    for (const isProven of [undefined, () => false, () => 1, async () => true, () => { throw new Error('proof'); }]) await assert.rejects(world.journal.withdrawPaymentClaim(owner, { ...good, isProven }), held);
    // No other write may do the same.
    await assert.rejects(world.journal.updateUnderOwner(owner, document => { document.entries[id].payment = 'approved'; document.useIntents[id]['2:payment'].writeState = 'approved'; document.active = null; }), held);
    assert.deepEqual(await world.journal.read(), before);
    const { revision } = await world.journal.withdrawPaymentClaim(owner, good), after = structuredClone(await world.journal.read());
    assert.equal(revision, before.revision + 1);
    const expected = structuredClone(before);
    expected.entries[id].payment = 'approved';
    expected.useIntents[id]['2:payment'].writeState = 'approved';
    assert.deepEqual(after, { ...expected, active: null, revision });
    await assert.rejects(world.journal.withdrawPaymentClaim(owner, { ...good, expectedRevision: revision }), held);
  });
});
