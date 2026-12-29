import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, LISTING_ID, SELLER } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const otherId = 'pur_' + 'k'.repeat(16);
let template;
const open = async (t, options) => openFromTemplate(t, await (template ??= createAnchoredTemplate(t)), options);
const money = world => [world.ledger.spentToday(), world.ledger.keyedAll()];
const calls = (world, ...names) => names.flatMap(name => world.names(name));

function noPayment(world, before, questions) {
  assert.deepEqual(world.pages.map(page => page.kind), Array(questions).fill('pay-approval'));
  assert.deepEqual(calls(world, 'service.issueApprovalChallenge', 'guard.recordApproval2', 'lane.coverage',
    'lane.registerStep', 'adapter.walletFor', 'wallet.request', 'service.approve', 'lane.bindReservedWrite',
    'service.nativePaymentLane', 'guard.claimPreparedWrite', 'lane.reserveForPurchase'), []);
  assert.equal(world.effects().signatures, 0);
  assert.equal(world.node.broadcasts, 0);
  assert.deepEqual(money(world), before);
}

for (const check of [1, 2]) {
  for (const decision of ['accept', 'refuse', 'other purchase']) {
    test(`Pay waits for budget check ${check} under the step owner when the answer is ${decision}`, async t => {
      const { world, anchored } = await open(t);
      const before = money(world), { id, operation } = anchored;
      const { reservations } = await world.saved(id);
      const parts = stage => reservations.find(row => row.key === JSON.stringify([id, stage])).parts;
      const pending = Promise.withResolvers(), answer = Promise.withResolvers();
      const checks = [];
      world.on('lane.checkBudget', async (run, terms, fee, storage, key, options) => {
        checks.push({ terms, fee, storage, key, options, live: world.journal.isLive(options.owner) });
        if (checks.length !== check) return run();
        pending.resolve();
        await answer.promise;
        if (decision === 'other purchase') return run(terms, fee, storage, otherId, options);
        const result = await run();
        if (decision === 'refuse') throw new OperationError('purchase_budget_cap_exceeded', 'budget');
        return result;
      });
      const paying = world.pay(anchored);
      try {
        await Promise.race([pending.promise, paying.then(() => assert.fail('Pay ended before the budget check'))]);
        await new Promise(resolve => setImmediate(resolve));
        noPayment(world, before, check - 1);
      } finally { answer.resolve(); await paying; }
      const result = await paying;
      const owner = checks[0].options.owner;
      for (const row of checks) {
        assert.equal(row.options.owner, owner);
        assert.deepEqual(row, { terms: operation.terms, fee: parts('payment').networkFeeOs, storage: BigInt(parts('anchor').storageFeeOs),
          key: id, options: { owner, termsHash: operation.termsHash }, live: true });
      }
      assert.equal(world.count('journal.withLock'), decision === 'accept' || check === 1 ? 1 : 2);
      if (decision === 'accept') {
        assert.equal(checks.length, 2);
        assert.equal(world.argsOf('guard.recordApproval2')[0][0], owner);
        assert.equal(result.value.status, 'settled_verified');
        assert.equal(world.node.broadcasts, 1);
      } else {
        assert.equal(checks.length, check);
        const expected = decision === 'refuse' ? 'purchase_budget_cap_exceeded' : 'purchase_reservation_invalid';
        if (check === 2) {
          assert.equal(result.value.outcome.code, 'order_recorded_never_paid');
          assert.equal(result.value.outcome.cause, expected);
        } else assert.equal(result.code ?? result.value.outcome.code, expected);
        noPayment(world, before, check - 1);
      }
    });
  }
}

test('Pay asks for the current Listing under the lock and retains both debits when the read refuses', async t => {
  const { world, anchored } = await open(t);
  const before = money(world);
  world.verifierState.override = async () => { throw new OperationError('listing_unavailable', 'listing'); };
  const result = await world.pay(anchored);
  assert.deepEqual(world.verifierState.calls, [{ listingId: LISTING_ID, version: 1, seller: SELLER.claim, purchaseId: anchored.id, fresh: true }]);
  assert.equal(result.code, 'listing_unavailable');
  noPayment(world, before, 0);
});

for (const stage of ['anchor', 'payment', 'claim']) {
  test(`Pay reports the other wallet holder at ${stage} and keeps its reservation`, async t => {
    let owner, inserted = false;
    const insert = async world => {
      await world.journal.updateUnderOwner(owner, doc => {
        doc.entries[otherId] = { ...doc.entries[anchored.id], reservation: otherId,
          ...(stage === 'anchor' ? { agreementAnchor: 'issued' } : { payment: 'issued' }) };
        doc.active = otherId;
      });
      inserted = true;
    };
    const { world, anchored } = await open(t, {
      async answer(page, w) {
        if (page.kind === 'payment' && stage === 'claim') await insert(w);
        return 'approve';
      },
    });
    const before = money(world);
    world.on('lane.checkBudget', async (run, terms, fee, storage, id, options) => {
      owner = options.owner;
      await run();
      if (stage !== 'claim') await insert(world);
    });
    const result = await world.pay(anchored);
    assert.ok(inserted);
    assert.equal(result.code, 'purchase_wallet_blocked');
    assert.deepEqual(result.details, { blockingPurchaseId: otherId, stage: stage === 'anchor' ? 'anchor' : 'payment', paying: true });
    const description = stage === 'anchor'
      ? `purchase ${otherId}. Its order record may or may not have been sent, so no new purchase or payment can start from this wallet. Check it with dacs_purchase_status and that purchase ID. If the network shows what happened to it, try again. A contested archived order keeps this wallet blocked even after a restart. If it was never sent, restarting this server and trying again may free the wallet if the saved records prove it, but this version may keep it blocked even after a restart.`
      : `an unfinished payment for purchase ${otherId}. That payment may or may not have been sent, so no new purchase or payment can start from this wallet. Check it with dacs_purchase_status and that purchase ID. If the network shows that it was paid, restart this server to free the wallet. If it was never sent, the wallet can be freed only if the saved records prove it, for example when another verified purchase used the same wallet number. Otherwise it stays blocked.`;
    assert.equal(result.message, `This wallet is blocked by ${description} You can buy with another wallet. No payment was signed or sent for this purchase. The fee for starting it was already spent.`);
    assert.equal(world.count('guard.claimPreparedWrite'), stage === 'claim' ? 1 : 0);
    assert.equal(world.count('service.nativePaymentLane'), 0);
    assert.equal(world.count('service.cancel'), 0);
    assert.equal(world.effects().signatures, 0);
    assert.equal(world.node.broadcasts, 0);
    assert.deepEqual(money(world), before);
    assert.equal((await world.saved(anchored.id)).entry.payment, 'approved');
    if (stage !== 'claim') noPayment(world, before, 0);
  });
}

for (const cut of ['terms', 'rollover', 'budget', 'challenge', 'challenge text', 'record']) {
  test(`Pay keeps one question when interrupted at ${cut}`, async t => {
    let answered = false;
    const { world, anchored } = await open(t, {
      answer(page) {
        if (answered) return 'deny';
        answered = page.kind === 'pay-approval';
        return 'approve';
      },
    });
    const before = money(world);
    let interrupted = false;
    const handler = {
      terms: 'readers.operation', rollover: 'lane.rolloverIfDue', budget: 'lane.checkBudget',
      challenge: 'service.issueApprovalChallenge', 'challenge text': 'service.issueApprovalChallenge', record: 'guard.recordApproval2',
    }[cut];
    world.on(handler, run => {
      if (!answered || interrupted) return run();
      if (cut === 'terms') {
        interrupted = true;
        return { ...run(), termsHash: '0'.repeat(64) };
      }
      if (cut === 'challenge text') {
        interrupted = true;
        return Promise.resolve(run()).then(raw => ({ ...raw, message: raw.message + ' changed' }));
      }
      interrupted = true;
      throw new OperationError('buyer_operation_refused', 'stopped');
    });
    const first = await world.pay(anchored);
    assert.ok(interrupted);
    if (cut === 'terms' || cut === 'challenge text') {
      assert.equal(first.value.outcome.code, 'order_recorded_never_paid');
      assert.equal(first.value.outcome.cause, 'approval_prompt_mismatch');
    }
    world.on(handler, null);
    const repeat = await world.pay(anchored);
    assert.deepEqual(world.pages.map(page => page.kind), ['pay-approval']);
    assert.equal(repeat.value.outcome.code, 'order_recorded_never_paid');
    assert.equal((await world.saved(anchored.id)).approval2, null);
    assert.deepEqual(calls(world, 'service.approve', 'guard.claimPreparedWrite', 'wallet.request', 'adapter.walletFor'), []);
    assert.deepEqual([world.effects().signatures, world.node.broadcasts], [0, 0]);
    assert.deepEqual(money(world), before);
  });
}

for (const answer of ['failed', 'prefixed', 'short']) {
  test(`A ${answer} wallet proof ends the step before approval`, async t => {
    const { world, anchored } = await open(t);
    const before = money(world);
    const signature = { failed: 'a'.repeat(128), prefixed: '0x' + 'b'.repeat(128), short: 'c'.repeat(126) }[answer];
    world.on('wallet.request', () => ({ success: answer !== 'failed', data: { signature } }));
    const result = await world.pay(anchored);
    assert.equal(world.count('wallet.request'), 1);
    assert.equal(world.count('service.approve'), 0);
    assert.equal(result.value.outcome.code, 'bad_signature');
    assert.deepEqual([world.effects().signatures, world.node.broadcasts], [0, 0]);
    assert.deepEqual(money(world), before);
  });
}

test('Pay compares the renewed page with the preview before saving it or requesting its permit', async t => {
  let latest;
  const { world, anchored } = await open(t, {
    answer(page, w) {
      if (page.kind === 'payment') {
        if (page.number === 1) { w.node.height++; w.node.networkFee = 2; }
        else latest.content.purpose += ' changed';
      }
      return 'approve';
    },
  });
  world.on('wallet.preparePaidWrite', async run => {
    const preview = await run();
    latest = { ...preview, content: structuredClone(preview.content) };
    return latest;
  });
  const result = await world.pay(anchored);
  assert.equal(world.pages.filter(p => p.kind === 'payment').length, 2);
  assert.equal(result.value.outcome.cause, 'approval_prompt_mismatch');
  assert.equal(world.count('guard.refreshPreparedWrite'), 0);
  assert.equal(world.count('wallet.authorizePaidWrite'), 1);
  assert.deepEqual([world.count('guard.claimPreparedWrite'), world.effects().signatures, world.node.broadcasts], [0, 0, 0]);
});
