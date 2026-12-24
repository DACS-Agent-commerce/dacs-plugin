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

  await t.test('wrong retained CREATE guard refuses wallet_fenced with zero payment sends', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('service.nativePaymentLane', async run => ({ record: { ...(await run()).record, hash: '0'.repeat(64) } }));
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.code, 'wallet_fenced');
    assert.equal(world.node.broadcasts, 0);
  });
});

test('33w-5 & 33w-6: stale block height refreshes up to 3 pages and cancels on 3rd stale', async t => {
  await t.test('33w-5: height moves once between preview and authorize -> 2 pages, 1 send', async t => {
    let bumped = false;
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
      answer(page, w) {
        if (page.kind === 'payment' && !bumped) { bumped = true; w.node.height++; }
        return 'approve';
      },
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.status, 'settled_verified');
    assert.equal(payPages(world).length, 2);
    assert.equal(world.count('guard.refreshPreparedWrite'), 1);
    assert.equal(world.count('guard.claimPreparedWrite'), 1);
    assert.equal(world.node.broadcasts, 1);
    const slots = (await world.saved(anchored.id)).slots;
    assert.equal(slots['2:payment#1'].closed, true);
    assert.equal(slots['2:payment#1'].writeState, 'approved');
  });

  await t.test('33w-6: height moves 3 times -> exactly 3 pages, close, cancel, payment release and paid_approval_stale cause', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
      answer(page, w) { if (page.kind === 'payment') w.node.height++; return 'approve'; },
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(payPages(world).length, 3);
    assert.equal(res.value.status, 'order_recorded_never_paid');
    assert.equal(res.value.outcome.code, 'order_recorded_never_paid');
    assert.equal(res.value.outcome.cause, 'paid_approval_stale');
    assert.match(res.value.message, /moved on before your approval arrived three times/);
    assert.equal(world.count('guard.claimPreparedWrite'), 0);
    assert.equal(world.count('service.nativePaymentLane'), 0);
    assert.equal(world.node.broadcasts, 0);
    const saved = await world.saved(anchored.id);
    assert.equal(saved.entry.payment, 'failed');
    assert.deepEqual(saved.held, ['anchor']);
  });

  await t.test('33w-6 unproved cancel keeps paid_approval_stale cause and unresolved text', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
      answer(page, w) { if (page.kind === 'payment') w.node.height++; return 'approve'; },
    });
    world.on('service.cancel', () => { throw coded('cancel_lost'); });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.code, 'cancel_lost');
    assert.equal(res.value.outcome.cause, 'paid_approval_stale');
    assert.match(res.value.message, /Payment is unresolved\. The wallet remains blocked\./);
    assert.deepEqual((await world.saved(anchored.id)).held, ['anchor', 'payment']);
  });
});

test('33w-7: height change after claim refuses paid_approval_mismatch before signing with zero refreshes or pages', async t => {
  const { world, anchored } = await openFromTemplate(t, await getTpl(t));
  world.on('guard.claimPreparedWrite', async (run, owner, input) => {
    const out = await run();
    if (input.kind === 'payment') world.node.height++;
    return out;
  });
  const res = await world.pay(anchored);
  assert.equal(res.code, null, res.message);
  assert.notEqual(res.value.status, 'settled_verified');
  assert.equal(payPages(world).length, 1);
  assert.equal(world.count('wallet.preparePaidWrite'), 1);
  assert.equal(world.count('guard.refreshPreparedWrite'), 0);
  assert.equal(world.node.broadcasts, 0);
  const saved = await world.saved(anchored.id);
  assert.equal(saved.entry.payment, 'issued');
  assert.equal(saved.active, anchored.id);
  assert.equal(saved.slots['2:payment'].writeState, 'issued');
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
    assert.equal(res.value.outcome.retry, 'resume');
    assert.equal(world.node.broadcasts, 1);
  });

  await t.test('33w-9: seller continuation failure after verified settlement preserves settled_verified view', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('service.protocolRecheck', () => { throw coded('seller_unavailable'); });
    const res = await world.pay(anchored);
    assert.equal(res.value.status, 'settled_verified');
    assert.equal(world.node.broadcasts, 1);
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
        assert.ok(['unknown', 'held'].includes(res.value.outcome.class), `got ${res.value.outcome.class}`);
        if (phase === 'sign') assert.equal(world.node.confirms, 0);
        assert.equal(world.node.broadcasts, 0);
        const saved = await world.saved(anchored.id);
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
