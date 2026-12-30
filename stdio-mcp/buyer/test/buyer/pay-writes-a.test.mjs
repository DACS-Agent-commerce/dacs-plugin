// Payment permits, previews and approval pages.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, createPayWorld, openFromTemplate } from '../helpers/pay-world.mjs';
import { resumeWithEarlierApproval } from '../helpers/pay-retained-input.mjs';

const { createPurchaseGates } = await import('../../src/purchase-gates.mjs');
const { OperationError } = await import('@kynesyslabs/dacs-client');
const coded = code => new OperationError(code, code);
const payPages = world => world.pages.filter(p => p.kind === 'payment');

let sharedTpl = null;
const getTpl = t => sharedTpl ??= createAnchoredTemplate(t);

test('33w-1 & 33w-2: permit required before send and recordPreparedWrite must read back before permit', async t => {
  await t.test('33w-1: send without permit is refused before signature', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('wallet.request', async (run, req) => {
      if (req?.method === 'sendTransaction') return run(req);
      return run();
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.notEqual(res.value.status, 'settled_verified');
    assert.equal(world.node.broadcasts, 0, 'zero payment broadcasts without permit');
  });

  await t.test('33w-2: failed recordPreparedWrite stops before permit, claim and send', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('guard.recordPreparedWrite', (run, owner, input) => {
      if (input.kind === 'payment') throw coded('purchase_journal_conflict');
      return run();
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.outcome.cause, 'purchase_journal_conflict');
    assert.equal(world.count('wallet.authorizePaidWrite'), 0);
    assert.equal(world.count('guard.claimPreparedWrite'), 0);
    assert.equal(world.node.broadcasts, 0);
  });
});

test('33w-4: ordered payment flow, digest swap refusal, and lane/guard verification', async t => {
  await t.test('ordered sequence: preview -> page -> record -> permit -> claim -> guard -> finalCheck -> send -> report', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    const res = await world.pay(anchored);
    assert.equal(res.value.status, 'settled_verified');
    const names = world.names(
      'wallet.preparePaidWrite', 'page.prepare', 'guard.recordPreparedWrite', 'wallet.authorizePaidWrite',
      'guard.claimPreparedWrite', 'service.nativePaymentLane', 'guard.finalCheck', 'wallet.request', 'service.reportWalletResult',
    );
    const afterApprove = names.slice(names.indexOf('wallet.preparePaidWrite'));
    const idx = name => afterApprove.indexOf(name);
    assert.ok(idx('wallet.preparePaidWrite') < idx('page.prepare'));
    assert.ok(idx('page.prepare') < idx('guard.recordPreparedWrite'));
    assert.ok(idx('guard.recordPreparedWrite') < idx('wallet.authorizePaidWrite'));
    assert.ok(idx('wallet.authorizePaidWrite') < idx('guard.claimPreparedWrite'));
    assert.ok(idx('guard.claimPreparedWrite') < idx('service.nativePaymentLane'));
    assert.ok(idx('service.nativePaymentLane') < idx('guard.finalCheck'));
    assert.ok(idx('guard.finalCheck') < idx('wallet.request'));
    assert.ok(idx('wallet.request') < idx('service.reportWalletResult'));
  });

  await t.test('swapped displayed card digest refuses approval_prompt_mismatch before record or permit', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    let mutablePreview = null;
    world.on('wallet.preparePaidWrite', async run => {
      const real = await run();
      mutablePreview = { ...real, content: structuredClone(real.content) };
      return mutablePreview;
    });
    world.on('page.prepare', async (run, input) => {
      const out = await run();
      if (mutablePreview && !input.card.rows.some(([k, v]) => k === 'Approval' && v === 'Pay')) {
        mutablePreview.content.purpose += ' TAMPERED';
      }
      return out;
    });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.cause, 'approval_prompt_mismatch');
    assert.equal(world.count('wallet.authorizePaidWrite'), 0);
    assert.equal(world.node.broadcasts, 0);
  });

  await t.test('other saved terms than the question showed refuse approval_prompt_mismatch before the second approval', async t => {
    let isChanged = false;
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), { answer(page) { isChanged ||= page.kind === 'pay-approval'; return 'approve'; } });
    world.on('readers.operation', run => { const operation = run(); return isChanged ? { ...operation, termsHash: 'b'.repeat(64) } : operation; });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.outcome.cause ?? res.value.outcome.code, 'approval_prompt_mismatch');
    assert.deepEqual(world.pages.map(({ kind }) => kind), ['pay-approval']);
    assert.deepEqual(['service.issueApprovalChallenge', 'guard.recordApproval2', 'wallet.request'].map(name => world.count(name)), [0, 0, 0]);
    assert.deepEqual([world.rig.counts().signatures, world.node.broadcasts], [0, 0]);
  });

  for (const [name, change] of Object.entries({
    'another hash': () => ({ hash: '0'.repeat(64) }), 'another nonce': ({ nonce }) => ({ nonce: nonce + 1 }), 'a CREATE that is not accepted yet': () => ({ stage: 'broadcast-started' }),
  })) await t.test(`a retained CREATE guard with ${name} refuses wallet_fenced with zero payment sends`, async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('service.nativePaymentLane', async run => { const { record } = await run(); return { record: { ...record, ...change(record) } }; });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.cause, 'wallet_fenced');
    assert.equal(world.node.broadcasts, 0);
    assert.equal(world.argsOf('wallet.request').filter(([request]) => request.method === 'sendTransaction').length, 0);
    // No request entered the wallet, so the claim is taken back and the purchase ends like one that was never claimed.
    const saved = await world.saved(anchored.id);
    assert.deepEqual([saved.entry.payment, saved.active, world.readers.operation(anchored.id).status], ['failed', null, 'cancelled']);
  });
});

const recordedPreviews = world => ['guard.recordPreparedWrite', 'guard.refreshPreparedWrite'].flatMap(name => world.argsOf(name)).map(([, input]) => input).filter(input => input.kind === 'payment').map(input => input.content);

test('33w-5: a new block alone keeps the approved payment and its permit', async t => {
  await t.test('one new block before the answer -> 1 page, 1 permit, 1 send, and the record keeps what was approved', async t => {
    let bumped = false;
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
      answer(page, w) {
        if (page.kind === 'payment' && !bumped) { bumped = true; w.node.height++; }
        return 'approve';
      },
    });
    // The record holds its texts until the payment is confirmed. Then its approval is closed, and their hashes stay.
    let claimed = null;
    world.on('guard.claimPreparedWrite', async (run, owner) => { const answer = await run(); claimed = world.journal.approvalView(owner).useIntents[anchored.id]['2:payment']; return answer; });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.status, 'settled_verified');
    assert.equal(payPages(world).length, 1, 'the approved page is the only payment page');
    assert.equal(bumped, true);
    assert.equal(world.count('wallet.preparePaidWrite'), 1);
    assert.equal(world.count('wallet.authorizePaidWrite'), 1);
    assert.equal(world.count('guard.refreshPreparedWrite'), 0);
    assert.equal(world.count('guard.claimPreparedWrite'), 1);
    assert.equal(world.node.broadcasts, 1);
    assert.deepEqual([world.effects().signatures, world.node.confirms], [1, 1]);
    const { slots } = await world.saved(anchored.id), [approved] = recordedPreviews(world);
    const { closed, writeState, requestHash, request } = slots['2:payment'];
    assert.deepEqual([closed, writeState, requestHash, request], [true, 'issued', claimed.requestHash, undefined]);
    assert.deepEqual(JSON.parse(claimed.request).content, approved);
    assert.equal(Object.hasOwn(approved.content, 'referenceBlock'), false);
  });

  await t.test('a new block before each permit and claim keeps a single page and signs at the current height', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('wallet.authorizePaidWrite', run => { world.node.height++; return run(); });
    world.on('guard.claimPreparedWrite', run => { world.node.height++; return run(); });
    const expectedHeight = world.node.height + 2;
    const res = await world.pay(anchored);
    assert.equal(res.value.status, 'settled_verified');
    assert.deepEqual([payPages(world).length, world.count('wallet.authorizePaidWrite'), world.count('guard.claimPreparedWrite')], [1, 1, 1]);
    assert.equal(world.node.included.at(-1).signed.content.reference_block, expectedHeight);
    assert.deepEqual([world.effects().signatures, world.node.confirms, world.node.broadcasts], [1, 1, 1]);
  });
});

test('33w-5: the signing height is checked against the node before the key is used', async t => {
  // The client reads once for the signed bytes and once more to check them on each of its two attempts.
  function lag(world, heights, changeFee = false) {
    const answers = [];
    world.on('wallet.request', async (run, request) => {
      if (request.method !== 'sendTransaction' || world.count('guard.claimPreparedWrite') !== 1) return run();
      let reads = 0;
      world.node.onCall = ({ message }) => {
        if (message !== 'getLastBlockNumber') return;
        if (heights.includes(++reads)) world.node.height++;
        if (changeFee && reads === 2) world.node.networkFee++;
      };
      try {
        const answer = await run();
        answers.push(changeFee ? [answer.error?.code, answer.error?.causeCode] : answer.error?.code);
        return answer;
      } finally { world.node.onCall = null; }
    });
    return answers;
  }
  const steps = world => [world.count('wallet.preparePaidWrite'), world.count('wallet.authorizePaidWrite'), world.count('guard.refreshPreparedWrite'),
    payPages(world).length, world.count('guard.claimPreparedWrite'), world.count('guard.withdrawPreparedWrite'), world.effects().signatures, world.node.broadcasts];

  await t.test('the node catches up and the same approval authorizes one payment', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    const expectedHeight = world.node.height + 1;
    lag(world, [2]);
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.status, 'settled_verified');
    assert.deepEqual(steps(world), [1, 1, 0, 1, 1, 0, 1, 1]);
    assert.equal(world.node.included.at(-1).signed.content.reference_block, expectedHeight);
  });

  const signs = world => world.argsOf('guard.finalCheck').filter(([check]) => check.phase === 'sign' && !check.ahead).length;
  await t.test('two new blocks before signing return the claim for review and one payment', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    const answers = lag(world, [2, 4]);
    const seen = [];
    world.on('guard.withdrawPreparedWrite', async (run, owner, input) => {
      seen.push(input.refusal, signs(world), world.effects().signatures, world.node.confirms, world.node.broadcasts);
      const out = await run();
      const { entries, active } = await world.journal.read();
      seen.push(entries[anchored.id].payment, world.journal.approvalView(owner).useIntents[anchored.id]['2:payment'].writeState, active);
      return out;
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.deepEqual(answers, ['paid_approval_height']);
    assert.deepEqual(seen, ['paid_approval_height', 2, 0, 0, 0, 'approved', 'approved', null]);
    assert.equal(res.value.status, 'settled_verified');
    assert.deepEqual(steps(world), [2, 2, 1, 2, 2, 1, 1, 1]);
    assert.match(payPages(world)[1].card.rows[0][1], /^The block height was too old/);
    assert.deepEqual([world.count('service.cancel'), world.node.confirms], [0, 1]);
    await world.close();
    const again = await createPayWorld(t, { home: world.home, startAt: world.clock.now() + 2000, allowAnchorHold: true });
    assert.equal(again.readers.operation(anchored.id).status, 'settled_verified');
    await createPurchaseGates(again.options).beforeNew();
    assert.deepEqual([again.effects().signatures, again.node.broadcasts], [0, 0]);
  });

  await t.test('a paid approval mismatch after two sign checks permits a fresh preview', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    lag(world, [2, 4]);
    const seen = [];
    world.on('guard.withdrawPreparedWrite', async (run, owner, input) => {
      seen.push(input.refusal, signs(world), world.effects().signatures);
      // Exercise the other pre-key refusal at withdrawal with the same two real checks.
      return run(owner, { ...input, refusal: 'paid_approval_mismatch' });
    });
    const res = await world.pay(anchored);
    assert.deepEqual(seen, ['paid_approval_height', 2, 0]);
    assert.equal(res.value.status, 'settled_verified');
    assert.deepEqual(steps(world), [2, 2, 1, 2, 2, 1, 1, 1]);
  });

  for (const [label, change, changeFee = false] of [
    ['a new block and a changed signing fee', () => {}, true],
    ['a third sign check', world => world.rawGuard.finalCheck({ phase: 'sign' })],
    ['another refusal code', (_world, input) => { input.refusal = 'paid_approval_stale'; }],
    ['a changed wallet record', world => world.durableJournal.put('test/other-record', { stage: 'unknown' })],
  ]) {
    await t.test(`two signing attempts with ${label} keep the payment held for readback`, async t => {
      const { world, anchored } = await openFromTemplate(t, await getTpl(t));
      if (changeFee) {
        // Read the node's fee on both tries within one approval window.
        const { Demos } = await import('@kynesyslabs/demosdk/websdk');
        const read = Demos.prototype._getNetworkParametersCached;
        t.mock.method(Demos.prototype, '_getNetworkParametersCached', function () { return read.call(this, 0); });
      }
      const answers = lag(world, changeFee ? [2] : [2, 4], changeFee);
      const refusals = [];
      world.on('guard.withdrawPreparedWrite', async (run, owner, input) => {
        refusals.push(input.refusal, signs(world));
        await change(world, input);
        try { return await run(); } catch (error) { refusals.push(error.code); throw error; }
      });
      const res = await world.pay(anchored);
      assert.equal(res.code, null, res.message);
      assert.deepEqual(answers, [changeFee ? ['payment_refused_before_signature', 'payload_mismatch'] : 'paid_approval_height']);
      assert.deepEqual(refusals, [changeFee ? 'buyer_operation_refused' : 'paid_approval_height', 2, 'approval_write_unproven']);
      assert.equal(res.value.outcome.class, 'unknown');
      assert.deepEqual(steps(world), [1, 1, 0, 1, 1, 1, 0, 0]);
      const { entry, slots, active, held } = await world.saved(anchored.id);
      assert.deepEqual([entry.payment, slots['2:payment'].writeState, active, held], ['issued', 'issued', anchored.id, ['anchor', 'payment']]);
      assert.deepEqual([world.count('service.cancel'), world.node.confirms], [0, 0]);
    });
  }

  await t.test('the deadline ends the repeats after a new block and a fee change', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('wallet.authorizePaidWrite', run => { world.node.height++; world.node.networkFee++; return run(); });
    world.on('wallet.preparePaidWrite', async run => {
      const preview = await run();
      if (world.count('wallet.preparePaidWrite') === 2) world.advance(10 * 3_600_000);
      return preview;
    });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.cause, 'approval_expired');
    assert.deepEqual(steps(world), [2, 1, 0, 1, 0, 0, 0, 0]);
  });

  await t.test('five mismatches at the wallet end the retries with no signature or send', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('wallet.request', async (run, request) => {
      if (request.method !== 'sendTransaction') return run();
      world.node.height++;
      world.node.networkFee++;
      try { return await run(); } finally { world.node.networkFee--; }
    });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.cause, 'buyer_operation_refused');
    assert.deepEqual(steps(world), [6, 5, 4, 1, 5, 5, 0, 0]);
    const { entry, held } = await world.saved(anchored.id);
    assert.deepEqual([entry.payment, held, world.readers.operation(anchored.id).status], ['failed', ['anchor'], 'cancelled']);
  });
});

test('33w-5: a changed fee, payee, price, nonce or network with the new block never pays on the earlier yes', async t => {
  const changes = {
    fee: { pages: 2, cause: 'approval_declined' },
    payee: { change: tx => { tx.to = tx.data[1].args[0] = '0x' + 'd'.repeat(64); }, cause: 'approval_material_invalid' },
    price: { change: tx => { tx.amount = tx.data[1].args[1] = String(BigInt(tx.amount) + 1n); }, cause: 'approval_material_invalid' },
    nonce: { change: tx => { tx.nonce++; }, cause: 'approval_write_spent' },
    network: { earlier: ({ content }) => { content.network = content.networkBinding.network = 'other'; }, cause: 'approval_write_spent' },
    'chain identity': { earlier: ({ content }) => { content.networkBinding.chainIdentity = 'f'.repeat(64); }, cause: 'approval_write_spent' },
  };
  for (const [name, { change, earlier, pages = 1, cause }] of Object.entries(changes)) {
    await t.test(name, async t => {
      const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
        answer(page, w) {
          if (page.kind !== 'payment' || earlier) return 'approve';
          w.node.height++;
          if (name === 'nonce') w.node.nonce++;
          else w.node.networkFee++;
          return page.number === 1 ? 'approve' : 'deny';
        },
      });
      const refused = [];
      world.on('wallet.authorizePaidWrite', async run => {
        try { return await run(); } catch (error) { refused.push(error.code); throw error; }
      });
      world.on('wallet.preparePaidWrite', (run, request, options) => {
        if (!change || world.count('wallet.preparePaidWrite') === 1) return run();
        const next = structuredClone(request);
        change(next.params[0].content);
        return run(next, options);
      });
      const res = earlier ? await resumeWithEarlierApproval(world, anchored, earlier) : await world.pay(anchored);
      if (!earlier) assert.deepEqual(refused, ['paid_approval_stale']);
      assert.deepEqual([world.effects().signatures, world.node.confirms], [0, 0]);
      assert.equal(res.value.outcome.cause, cause);
      assert.equal(payPages(world).length, pages);
      assert.equal(world.count('wallet.authorizePaidWrite'), 1, 'the earlier yes gets no second permit');
      assert.equal(world.count('guard.claimPreparedWrite'), 0);
      assert.equal(world.node.broadcasts, 0);
    });
  }
});

test('33w-5: a stop, a lost owner, an ended purchase and the deadline end the repeats at once', async t => {
  const causes = {
    stop: w => w.stop('kill'),
    'lost owner': w => w.on('journal.isLive', () => false),
    'ended purchase': (w, id) => { w.ops.transition(id, 'payment_handoff', 'cancelled', { data: { reason: 'test' } }); },
    deadline: w => w.advance(10 * 3_600_000),
  };
  for (const [name, trigger] of Object.entries(causes)) {
    await t.test(name, async t => {
      const { world, anchored } = await openFromTemplate(t, await getTpl(t));
      world.on('wallet.authorizePaidWrite', async run => {
        world.node.height++;
        try { return await run(); } finally { trigger(world, anchored.id); }
      });
      const res = await world.pay(anchored);
      world.on('journal.isLive', null);
      assert.notEqual(res.value?.status, 'settled_verified');
      assert.equal(world.count('wallet.authorizePaidWrite'), 1);
      assert.equal(world.count('wallet.preparePaidWrite'), 1, 'no preview after the end');
      assert.equal(world.count('guard.claimPreparedWrite'), 0);
      assert.equal(payPages(world).length, 1);
      assert.equal(world.node.broadcasts, 0);
    });
  }
});
