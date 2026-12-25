// Paid-write tests part A of engine-pay.mjs (33w-1, 33w-2, 33w-4..11).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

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

/** What the buyer saw on the page: the first recorded preview, without its block height. */
const withoutHeight = preview => { const copy = structuredClone(preview); delete copy.content.referenceBlock; return copy; };
/** Where the journal keeps the preview that a fresh one replaced. */
const replacedSlot = (slot, index) => slot + '#' + index;
const recordedPreviews = world => ['guard.recordPreparedWrite', 'guard.refreshPreparedWrite'].flatMap(name => world.argsOf(name)).map(([, input]) => input).filter(input => input.kind === 'payment').map(input => input.content);

test('33w-5: a new block alone takes a fresh permit for the approved payment without another page', async t => {
  await t.test('one new block before the answer -> 1 page, 1 refresh, 1 send, and the record keeps what was approved', async t => {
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
    assert.equal(world.count('guard.refreshPreparedWrite'), 1);
    assert.equal(world.count('guard.claimPreparedWrite'), 1);
    assert.equal(world.node.broadcasts, 1);
    const { slots } = await world.saved(anchored.id), [approved, used] = recordedPreviews(world);
    const replaced = slots[replacedSlot('2:payment', 1)];
    assert.deepEqual([replaced.closed, replaced.writeState], [true, 'approved']);
    const { closed, writeState, requestHash, request } = slots['2:payment'];
    assert.deepEqual([closed, writeState, requestHash, request], [true, 'issued', claimed.requestHash, undefined]);
    const kept = JSON.parse(claimed.request).content;
    assert.deepEqual(kept, used);
    assert.equal(kept.content.referenceBlock, approved.content.referenceBlock + 1, 'the record names the height that was used');
    assert.deepEqual(withoutHeight(kept), withoutHeight(approved), 'everything else is what the buyer approved');
  });

  await t.test('a new block before every permit -> 5 tries, then a page that says nothing was sent, with the purchase and Approval 2 open', async t => {
    let isFast = true, owner = null, atPage = null;
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
      answer(page, w) {
        if (page.kind === 'payment' && page.number === 2) {
          atPage = {
            permits: w.count('wallet.authorizePaidWrite'), cancels: w.count('service.cancel'), claims: w.count('guard.claimPreparedWrite'), broadcasts: w.node.broadcasts,
            isClosed: w.journal.approvalView(owner).approvals[anchored.id][2].closed, status: w.readers.operation(anchored.id).status,
          };
          isFast = false;
        }
        return 'approve';
      },
    });
    world.on('guard.recordPreparedWrite', (run, given) => { owner = given; return run(); });
    world.on('wallet.authorizePaidWrite', run => { if (isFast) world.node.height++; return run(); });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.deepEqual(atPage, { permits: 5, cancels: 0, claims: 0, broadcasts: 0, isClosed: false, status: 'payment_handoff' });
    const [, again] = payPages(world);
    assert.match(again.card.rows.find(([label]) => label === 'Why this page opened again')[1], /The network moved on .* This payment was not signed or sent\./);
    assert.equal(res.value.status, 'settled_verified', 'the buyer goes on from that page');
    assert.equal(payPages(world).length, 2);
    assert.equal(world.node.broadcasts, 1);
  });
});

test('33w-5: a preview below the saved height counts as one try and is prepared again without being saved', async t => {
  /** Prepare the chosen previews two blocks lower, as a node that is behind does. The first permit is always one block late. */
  function lag(world, isBehind, after = () => {}) {
    let previews = 0, permits = 0;
    world.on('wallet.preparePaidWrite', async run => {
      const number = ++previews, blocks = isBehind(number) ? 2 : 0;
      world.node.height -= blocks;
      try { return await run(); } finally { world.node.height += blocks; after(number); }
    });
    world.on('wallet.authorizePaidWrite', run => { if (++permits === 1) world.node.height++; return run(); });
  }
  const steps = world => ({ previews: world.count('wallet.preparePaidWrite'), permits: world.count('wallet.authorizePaidWrite'), saves: world.count('guard.refreshPreparedWrite'),
    pages: payPages(world).length, claims: world.count('guard.claimPreparedWrite'), broadcasts: world.node.broadcasts });

  await t.test('the node catches up -> the approved payment is made once, on the same page', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    lag(world, number => number === 2);
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.status, 'settled_verified', JSON.stringify(res.value));
    assert.deepEqual(steps(world), { previews: 3, permits: 2, saves: 1, pages: 1, claims: 1, broadcasts: 1 });
    const [approved, used] = recordedPreviews(world);
    assert.equal(used.content.referenceBlock, approved.content.referenceBlock + 1, 'only the newer preview was saved');
  });

  await t.test('the node stays behind -> the purchase ends after 5 tries, with no other page', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    lag(world, number => number > 1);
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.deepEqual(steps(world), { previews: 6, permits: 1, saves: 0, pages: 1, claims: 0, broadcasts: 0 });
    assert.equal(res.value.outcome.cause, 'approval_intent_invalid');
    assert.match(res.value.message, /No payment was signed or sent\./);
    const { entry, held } = await world.saved(anchored.id);
    assert.deepEqual([entry.payment, held, world.readers.operation(anchored.id).status], ['failed', ['anchor'], 'cancelled']);
  });

  await t.test('the deadline ends the repeats', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    lag(world, number => number > 1, number => { if (number === 2) world.advance(10 * 3_600_000); });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.cause, 'approval_expired');
    assert.deepEqual(steps(world), { previews: 2, permits: 1, saves: 0, pages: 1, claims: 0, broadcasts: 0 });
  });
});

test('33w-5: a changed fee, payee, price, nonce or network with the new block never pays on the earlier yes', async t => {
  const changes = {
    fee: { change: (_, w) => { w.node.networkFee = 2; }, pages: 2, cause: 'approval_declined' },
    payee: { change: content => { content.to = '0x' + 'd'.repeat(64); }, pages: 1, cause: 'approval_material_invalid' },
    price: { change: content => { content.amountOs = String(BigInt(content.amountOs) + 1n); }, pages: 1, cause: 'approval_material_invalid' },
    nonce: { change: content => { content.nonce++; content.observedNonce++; }, pages: 1, cause: 'approval_write_spent' },
    network: { change: content => { content.network = 'other'; }, pages: 1, cause: 'approval_write_spent' },
    'chain identity': { change: content => { content.networkBinding.chainIdentity = 'f'.repeat(64); }, pages: 1, cause: 'approval_write_spent' },
  };
  for (const [name, { change, pages, cause }] of Object.entries(changes)) {
    await t.test(name, async t => {
      const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
        answer(page, w) {
          if (page.kind !== 'payment') return 'approve';
          w.node.height++;
          return page.number === 1 ? 'approve' : 'deny';
        },
      });
      let previews = 0;
      world.on('wallet.preparePaidWrite', async run => {
        if (++previews === 1) return run();
        if (name === 'fee') change(null, world);
        const out = await run(), content = structuredClone(out.content);
        if (name !== 'fee') change(content.content);
        return { ...out, content };
      });
      const res = await world.pay(anchored);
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

test('33w-6: a network fee that changes with three pages ends the purchase', async t => {
  const feeRises = { answer(page, w) { if (page.kind === 'payment') { w.node.height++; w.node.networkFee++; } return 'approve'; } };
  await t.test('the fee changes 3 times -> exactly 3 pages, close, cancel, payment release and paid_approval_stale cause', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), feeRises);
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(payPages(world).length, 3);
    assert.equal(res.value.status, 'order_recorded_never_paid');
    assert.equal(res.value.outcome.code, 'order_recorded_never_paid');
    assert.equal(res.value.outcome.cause, 'paid_approval_stale');
    assert.equal(res.value.message, 'The network fee changed three times before the payment was sent. The payment was not signed or sent.');
    assert.equal(world.count('guard.claimPreparedWrite'), 0);
    assert.equal(world.count('service.nativePaymentLane'), 0);
    assert.equal(world.node.broadcasts, 0);
    const saved = await world.saved(anchored.id);
    assert.equal(saved.entry.payment, 'failed');
    assert.deepEqual(saved.held, ['anchor']);
  });

  await t.test('33w-6 unproved cancel keeps paid_approval_stale cause, says that the purchase is open, and the next purchase ends it', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), feeRises);
    world.on('service.cancel', () => { throw coded('cancel_lost'); });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.code, 'cancel_lost');
    assert.equal(res.value.outcome.cause, 'paid_approval_stale');
    assert.equal(res.value.message, 'The network fee changed three times before the payment was sent. The payment was not signed or sent. This purchase is still open. A new purchase (new_purchase: true) ends it first if it can.');
    const { held, active } = await world.saved(anchored.id);
    assert.deepEqual([held, active], [['anchor', 'payment'], null]);
    world.on('service.cancel', null);
    const next = await world.startAnchored('second-report', { newPurchase: true });
    assert.notEqual(next.id, anchored.id);
    assert.equal(typeof next.operation.state.protocol.agreement.anchorReceipt.transactionRef.value, 'string', 'the order of the next purchase is recorded');
    assert.deepEqual([world.readers.operation(anchored.id).status, (await world.saved(anchored.id)).held], ['cancelled', ['anchor']]);
  });
});

test('33w-6b: a preview for another wallet, network or chain opens no page and is never claimed', async t => {
  const changes = {
    wallet: content => { content.from = '0x' + 'd'.repeat(64); },
    network: content => { content.network = 'other'; },
    'chain identity': content => { content.networkBinding.chainIdentity = 'f'.repeat(64); },
  };
  for (const [name, change] of Object.entries(changes)) {
    await t.test(name, async t => {
      const { world, anchored } = await openFromTemplate(t, await getTpl(t));
      world.on('wallet.preparePaidWrite', async run => {
        const real = await run(), content = structuredClone(real.content);
        change(content.content);
        return { ...real, content };
      });
      const res = await world.pay(anchored);
      assert.equal(res.value.outcome.cause, 'wallet_lane_mismatch');
      assert.deepEqual([payPages(world).length, world.count('wallet.authorizePaidWrite'), world.count('guard.claimPreparedWrite'), world.node.broadcasts], [0, 0, 0, 0]);
      const saved = await world.saved(anchored.id);
      assert.deepEqual([saved.entry.payment, saved.active, saved.held], ['failed', null, ['anchor']]);
    });
  }
});

test('33w-7: a height change after the claim refuses paid_approval_mismatch before signing, and the claim is taken back before a fresh permit', async t => {
  const { world, anchored } = await openFromTemplate(t, await getTpl(t));
  const seen = [];
  world.on('guard.claimPreparedWrite', async (run, owner, input) => {
    const out = await run();
    if (input.kind === 'payment' && world.count('guard.claimPreparedWrite') === 1) world.node.height++;
    return out;
  });
  world.on('guard.withdrawPreparedWrite', async (run, owner, input) => {
    seen.push(input.refusal, world.rig.counts().signatures, world.node.confirms);
    return run();
  });
  world.on('guard.refreshPreparedWrite', async run => {
    const { active, entries } = await world.journal.read();
    seen.push(active, entries[anchored.id].payment);
    return run();
  });
  const res = await world.pay(anchored);
  assert.equal(res.code, null, res.message);
  assert.deepEqual(seen, ['paid_approval_mismatch', 0, 0, null, 'approved']);
  assert.equal(payPages(world).length, 1);
  assert.equal(world.count('wallet.preparePaidWrite'), 2);
  assert.equal(world.count('guard.refreshPreparedWrite'), 1);
  assert.equal(world.node.broadcasts, 1);
  assert.equal(res.value.status, 'settled_verified');
  assert.equal((await world.saved(anchored.id)).entry.payment, 'done');
});

test('33w-8 & 33w-9: successful payment saves hash; lost reply recovers via one protocolRecheck; seller failure keeps paid state', async t => {
  await t.test('33w-8: reportWalletResult called with txHash before view returns settled_verified', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    const res = await world.pay(anchored);
    assert.equal(res.value.status, 'settled_verified');
    assert.equal(world.count('service.reportWalletResult'), 1);
    const [[reportArg]] = world.argsOf('service.reportWalletResult');
    assert.match(reportArg.txHash, /^[0-9a-f]{64}$/i);
  });

  await t.test('33w-9: lost wallet broadcast reply is reported and verified by one protocolRecheck with 1 send', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('guard.claimPreparedWrite', async (run, owner, input) => {
      const out = await run();
      if (input.kind === 'payment') world.node.mode = 'lost';
      return out;
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(world.node.broadcasts, 1);
    assert.equal(world.count('service.reportWalletResult'), 1);
    assert.equal(world.count('service.protocolRecheck'), 1);
    assert.equal(res.value.status, 'settled_verified');
  });

  await t.test('33w-9: lost reply with unavailable protocolRecheck stays unknown and keeps debit', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('guard.claimPreparedWrite', async (run, owner, input) => {
      const out = await run();
      if (input.kind === 'payment') world.node.mode = 'lost';
      return out;
    });
    world.on('service.protocolRecheck', () => { throw coded('recheck_unavailable'); });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.class, 'unknown');
    assert.deepEqual([res.value.outcome.retry, res.value.next], ['none', 'none']);
    assert.equal(world.node.broadcasts, 1);
  });

  await t.test('33w-9: seller continuation failure after verified settlement preserves settled_verified view', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    // The report saves what the chain proves and then asks the seller. Nothing asks a second time.
    world.on('service.reportWalletResult', async run => { await run(); throw coded('seller_unavailable'); });
    world.on('service.protocolRecheck', () => { throw coded('seller_unavailable'); });
    const res = await world.pay(anchored);
    assert.equal(res.value.status, 'settled_verified');
    assert.deepEqual([world.node.broadcasts, world.count('service.protocolRecheck')], [1, 0]);
  });

  await t.test('a payment of a purchase that is suspended after the send is neither reported nor read again in that call, and stays claimed', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    let isSuspended = false;
    world.on('wallet.request', async (run, request) => { const answer = await run(); isSuspended ||= request?.method === 'sendTransaction'; return answer; });
    world.on('readers.operation', run => {
      const operation = run();
      return isSuspended && operation ? { ...operation, state: { ...operation.state, protocol: { ...operation.state.protocol, sellerSuspension: { id: 'TEST', cause: 'seller_stopped', path: '/', at: '' } } } } : operation;
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.deepEqual(['service.reportWalletResult', 'service.protocolRecheck'].map(name => world.count(name)), [0, 0]);
    assert.deepEqual([res.value.status, res.value.outcome.class, world.node.broadcasts], ['payment_handoff', 'suspended', 1]);
    const { entry, active } = await world.saved(anchored.id);
    assert.deepEqual([entry.payment, active], ['issued', anchored.id]);
  });
});

test('33w-10: stop, expiry and lost coverage at sign, confirmTx and broadcastTx stop bytes from that phase onward', async t => {
  const causes = {
    stop: w => w.stop('kill'),
    expiry: w => w.advance(10 * 3_600_000),
    'lost coverage': w => {
      w.on('lane.egressAllowed', (run, req) => { if (req.stage === 'payment') throw coded('purchase_reservation_invalid'); return run(); });
      w.on('lane.coverage', (run, req) => { if (req.stage === 'payment') throw coded('purchase_reservation_invalid'); return run(); });
    },
  };
  const CAUSES_AT_SIGN = { stop: 'writes_stopped', expiry: 'unavailable', 'lost coverage': 'purchase_reservation_invalid' };
  for (const phase of ['sign', 'confirmTx', 'broadcastTx']) {
    for (const [causeName, trigger] of Object.entries(causes)) {
      await t.test(`${causeName} at ${phase}`, async t => {
        const { world, anchored } = await openFromTemplate(t, await getTpl(t));
        let triggered = false;
        world.on('guard.finalCheck', (run, input) => {
          if (world.count('guard.claimPreparedWrite') === 1 && input?.phase === phase && !triggered) {
            triggered = true;
            trigger(world);
          }
          return run();
        });
        const res = await world.pay(anchored);
        assert.equal(res.code, null, res.message);
        assert.equal(triggered, true, `finalCheck reached phase=${phase}`);
        assert.notEqual(res.value.status, 'settled_verified');
        assert.equal(world.node.broadcasts, 0);
        const saved = await world.saved(anchored.id);
        if (phase === 'sign') {
          // Nothing reached the key: the claim is taken back, and the purchase ends as before a claim. A stop leaves it open.
          assert.deepEqual([world.rig.counts().signatures, world.node.confirms], [0, 0]);
          assert.equal(res.value.outcome.cause, CAUSES_AT_SIGN[causeName]);
          assert.deepEqual([saved.entry.payment, saved.slots['2:payment'].writeState, saved.active], [causeName === 'stop' ? 'approved' : 'failed', 'approved', null]);
          return;
        }
        assert.ok(['unknown', 'held'].includes(res.value.outcome.class), `got ${res.value.outcome.class}`);
        assert.equal(saved.entry.payment, 'issued');
        assert.deepEqual(saved.held, ['anchor', 'payment']);
      });
    }
  }
});

test('33w-11: duplicate claim is refused with approval_write_issued and zero extra sends', async t => {
  const { world, anchored } = await openFromTemplate(t, await getTpl(t));
  let secondRefusal = null;
  world.on('guard.claimPreparedWrite', async (run, owner, input) => {
    const first = await run();
    if (input.kind === 'payment') secondRefusal = (await settle(run())).code;
    return first;
  });
  const res = await world.pay(anchored);
  assert.equal(res.value.status, 'settled_verified');
  assert.equal(secondRefusal, 'approval_write_issued');
  assert.equal(world.node.broadcasts, 1);
});
