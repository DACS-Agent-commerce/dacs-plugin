// Payment page changes, wallet claims and readback.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnchoredTemplate, openFromTemplate, settle } from '../helpers/pay-world.mjs';

const { OperationError } = await import('@kynesyslabs/dacs-client');
const coded = code => new OperationError(code, code);
const payPages = world => world.pages.filter(p => p.kind === 'payment');

let sharedTpl = null;
const getTpl = t => sharedTpl ??= createAnchoredTemplate(t);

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

test('33w-7: a new block and a changed fee after the claim refuse paid_approval_mismatch before signing, and the claim is taken back before a fresh permit', async t => {
  const { world, anchored } = await openFromTemplate(t, await getTpl(t));
  const seen = [];
  world.on('guard.claimPreparedWrite', async (run, owner, input) => {
    const out = await run();
    if (input.kind === 'payment' && world.count('guard.claimPreparedWrite') === 1) world.node.height++;
    return out;
  });
  world.on('wallet.request', async (run, request) => {
    if (request.method !== 'sendTransaction' || world.count('guard.claimPreparedWrite') !== 1) return run();
    world.node.networkFee++;
    try { return await run(); } finally { world.node.networkFee--; }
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
  assert.deepEqual([world.count('guard.claimPreparedWrite'), world.count('guard.withdrawPreparedWrite'), world.effects().signatures, world.node.confirms], [2, 1, 1, 1]);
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
