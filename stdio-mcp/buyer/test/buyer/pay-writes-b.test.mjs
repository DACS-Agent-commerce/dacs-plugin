// Paid-write tests part B of engine-pay.mjs (33w-12..18, 33w-22, 33w-25..29, 33w-31, 33w-32).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { CEILING_OS, createAnchoredTemplate, DEM, openFromTemplate, PRICE_OS, settle } from '../helpers/pay-world.mjs';
import { resumeWithEarlierApproval } from '../helpers/pay-retained-input.mjs';

const { OperationError, PAID_WRITE_FEE_CEILING_OS, paymentFeeCeilingOs } = await import('@kynesyslabs/dacs-client');
const { endingTexts } = await import('../../src/outcomes.mjs');
const { PAYMENT_FEES_ROSE_TEXT } = await import('../../src/page.mjs');
const { walletBlockedText } = await import('../../src/purchase-gates.mjs');

const coded = code => new OperationError(code, code);
const payPages = world => world.pages.filter(p => p.kind === 'payment');

let sharedTpl = null;
const getTpl = t => sharedTpl ??= createAnchoredTemplate(t);

/** The client takes the proof and hands out no payment, because the network fee is over the limit just then. It keeps the purchase approved. */
const takeProofOnly = async (world, run) => { const { networkFee } = world.node; world.node.networkFee = 1000; try { await run(); } catch { /* The caller gives its own answer. */ } finally { world.node.networkFee = networkFee; } };

test('33w-12: refused/null handoff and write-fee-cap stop before payment bind', async t => {
  await t.test('approved with refused set keeps approvals and makes zero binds', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('service.approve', async run => { await takeProofOnly(world, run); return { operation: world.readers.operation(anchored.id), payload: null, refused: 'seller_receipt_reservation_insufficient' }; });
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.code, 'seller_receipt_reservation_insufficient');
    assert.deepEqual([res.value.outcome.retry, res.value.next], ['none', 'none']);
    assert.equal(world.count('lane.bindReservedWrite'), 0);
    assert.equal(world.count('wallet.preparePaidWrite'), 0);
    assert.equal(world.count('service.cancel'), 0);
  });

  await t.test('thrown write-fee-cap keeps purchase approved with zero cancels or binds', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('service.approve', async run => { await takeProofOnly(world, run); throw coded('write-fee-cap'); });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.deepEqual([res.value.outcome.retry, res.value.next], ['none', 'none']);
    assert.notEqual(res.value.status, 'cancelled');
    assert.equal(world.count('lane.bindReservedWrite'), 0);
    assert.equal(world.count('service.cancel'), 0);
    assert.equal((await world.saved(anchored.id)).entry.payment, 'approved');
  });
});

test('33w-13: plain decline/expiry before recordApproval2 skips closeBinding and marks entry failed', async t => {
  for (const decision of ['deny', 'leave']) {
    await t.test(`Approval 2 ${decision}`, async t => {
      const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
        answer(page, w) {
          if (page.kind === 'pay-approval') {
            if (decision === 'leave') w.advance(301_000);
            return decision;
          }
          return 'approve';
        },
      });
      const closesBefore = world.count('guard.closeBinding'), left = world.ledger.remainingToday();
      const res = await world.pay(anchored);
      assert.equal(res.code, null, res.message);
      assert.equal(res.value.status, 'order_recorded_never_paid');
      // The driver names the ending. The saved status explains which day's limit still applies.
      const ending = endingTexts(anchored.id)[1];
      assert.equal(res.value.message, ending);
      const status = await world.buyer.status(anchored.id);
      assert.equal(status.message, `${ending} The order fee counts toward the daily limit for the day it was reserved. The amount reserved for payment still counts toward the limit for the day it was reserved.`);
      await world.journal.withLock(owner => world.reconciliation.run(owner));
      assert.deepEqual([(await world.saved(anchored.id)).held, world.ledger.remainingToday()], [['anchor', 'payment'], left]);
      assert.equal(world.count('guard.closeBinding'), closesBefore);
      assert.equal((await world.saved(anchored.id)).entry.payment, 'failed');
      assert.equal(world.node.broadcasts, 0);
      world.advance(24 * 60 * 60 * 1000);
      assert.equal(world.ledger.remainingToday() > left, true, 'the next day the amount no longer counts');
    });
  }
});

test('33w-14 & 33w-15: Start record -> awaited checkBudget -> atomic claim -> afterCleanup reconciliation', async t => {
  await t.test('33w-14: atomic claim writes slot, entry and active at same revision; afterCleanup moves entry to done', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    let claimSnap = null;
    world.on('guard.claimPreparedWrite', async (run, owner, input) => {
      const out = await run();
      if (input.kind === 'payment') {
        const live = world.journal.liveView(), app = world.journal.approvalView(owner);
        const onDisk = JSON.parse(readFileSync(world.journalFile, 'utf8'));
        claimSnap = {
          revision: out.revision, liveRev: live.revision,
          slotState: app.useIntents[anchored.id]['2:payment'].writeState,
          entryPay: live.entries[anchored.id].payment, active: onDisk.active,
        };
      }
      return out;
    });
    const res = await world.pay(anchored);
    assert.equal(res.value.status, 'settled_verified');
    assert.deepEqual(claimSnap, {
      revision: claimSnap.liveRev, liveRev: claimSnap.revision,
      slotState: 'issued', entryPay: 'issued', active: anchored.id,
    });
    assert.equal(world.count('reconciliation.run'), 1, '1 afterCleanup run');
    const saved = await world.saved(anchored.id);
    assert.equal(saved.entry.payment, 'done');
    assert.deepEqual(saved.held, ['anchor']);
  });

  await t.test('33w-15: Pay awaits both checkBudget calls and stops on refusal', async t => {
    const held1 = Promise.withResolvers(), release1 = Promise.withResolvers();
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    let calls = 0;
    world.on('lane.checkBudget', async run => {
      calls++;
      if (calls === 1) { held1.resolve(); await release1.promise; }
      return run();
    });
    const paying = world.pay(anchored);
    await held1.promise;
    await new Promise(r => setTimeout(r, 50));
    assert.equal(world.pages.filter(p => p.kind === 'pay-approval').length, 0);
    release1.resolve();
    const res = await paying;
    assert.equal(res.value.status, 'settled_verified');
    assert.equal(calls, 2);
  });
});

test('33w-16: another unfinished payment blocks Pay before Approval 2 and at claim with walletBlockedText', async t => {
  await t.test('other payment becomes issued after frame step 3 and before Approval 2', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    const otherId = 'pur_' + 'z'.repeat(16);
    let injected = false;
    world.on('lane.checkBudget', async (run, terms, fee, storage, id, opts) => {
      const out = await run();
      if (!injected) {
        injected = true;
        await world.journal.updateUnderOwner(opts.owner, doc => {
          doc.entries[otherId] = { ...doc.entries[anchored.id], payment: 'issued', reservation: otherId };
          doc.active = otherId;
        });
      }
      return out;
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, 'purchase_wallet_blocked');
    assert.equal(res.details.blockingPurchaseId, otherId);
    assert.equal(res.details.stage, 'payment');
    assert.equal(res.details.paying, true);
    assert.equal(res.message, walletBlockedText(otherId, 'payment', true));
    assert.equal(world.pages.filter(p => p.kind === 'pay-approval').length, 0);
    assert.equal(world.node.broadcasts, 0);
    assert.equal((await world.saved(anchored.id)).entry.payment, 'approved');
  });

  await t.test('other payment becomes issued while payment page is open -> claim refuses with walletBlockedText', async t => {
    const otherId = 'pur_' + 'y'.repeat(16);
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('guard.claimPreparedWrite', async (run, owner, input) => {
      if (input.kind === 'payment') {
        await world.journal.updateUnderOwner(owner, doc => {
          doc.entries[otherId] = { ...doc.entries[anchored.id], payment: 'issued', reservation: otherId };
          doc.active = otherId;
        });
      }
      return run();
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, 'purchase_wallet_blocked');
    assert.equal(res.details.blockingPurchaseId, otherId);
    assert.equal(res.message, walletBlockedText(otherId, 'payment', true));
    assert.equal(world.count('service.nativePaymentLane'), 0);
    assert.equal(world.node.broadcasts, 0);
    assert.equal((await world.saved(anchored.id)).entry.payment, 'approved');
  });

  await t.test('claim holder conflict with no other holder keeps original purchase_journal_active_holder_invalid', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('guard.claimPreparedWrite', (run, owner, input) => {
      if (input.kind === 'payment') throw coded('purchase_journal_active_holder_invalid');
      return run();
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, 'purchase_journal_active_holder_invalid');
    assert.equal(world.count('guard.claimPreparedWrite'), 1, 'never retried claim');
    assert.equal(world.node.broadcasts, 0);
  });
});

test('33w-17: payment card counts Start saved charge and refuses purchase_charge_cap or missing charge', async t => {
  await t.test('charge taking purchase 1 OS over 18 DEM refuses purchase_charge_cap with PAYMENT_FEES_ROSE_TEXT and cancels', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('savedPurchases.getCharge', async () => String(16n * DEM + 1n));
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.status, 'order_recorded_never_paid');
    assert.equal(res.value.outcome.cause, 'purchase_charge_cap');
    assert.equal(res.value.message, PAYMENT_FEES_ROSE_TEXT);
    assert.equal(payPages(world).length, 0);
    assert.equal(world.node.broadcasts, 0);
  });

  await t.test('null saved charge refuses approval_card_invalid', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.on('savedPurchases.getCharge', async () => null);
    const res = await world.pay(anchored);
    assert.equal(res.value.outcome.cause, 'approval_card_invalid');
    assert.equal(payPages(world).length, 0);
    assert.equal(world.node.broadcasts, 0);
  });
});

test('33w-18: declining payment page closes Approval 2, cancels and settles payment via step 11 under same live owner', async t => {
  const owners = [];
  const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
    answer(page) { return page.kind === 'payment' ? 'deny' : 'approve'; },
  });
  world.on('lane.registerStep', (run, owner) => { owners.push(['register', owner]); return run(); });
  world.on('reconciliation.run', (run, owner, scope) => {
    owners.push(['reconcile', owner, scope, world.journal.isLive(owner)]);
    return run();
  });
  const res = await world.pay(anchored);
  assert.equal(res.code, null, res.message);
  assert.equal(res.value.status, 'order_recorded_never_paid');
  assert.equal(res.value.outcome.code, 'order_recorded_never_paid');
  assert.equal(res.value.outcome.cause, 'approval_declined');
  assert.equal(res.value.outcome.retry, 'none');
  assert.equal(world.count('guard.claimPreparedWrite'), 0);
  assert.equal(world.count('service.nativePaymentLane'), 0);
  assert.equal(world.node.broadcasts, 0);
  const regOwner = owners.find(([tag]) => tag === 'register')[1];
  const rec = owners.find(([tag]) => tag === 'reconcile');
  assert.equal(rec[1], regOwner);
  assert.deepEqual(rec[2], { purchaseId: anchored.id });
  assert.equal(rec[3], true);
  assert.equal(world.journal.isLive(regOwner), false);
  const saved = await world.saved(anchored.id);
  assert.equal(saved.entry.payment, 'failed');
  assert.deepEqual(saved.held, ['anchor']);
});

test('33w-22: stop during read of superseded or payment_failed purchase is saved and leaves debit held', async t => {
  for (const status of ['superseded', 'payment_failed']) {
    await t.test(`status=${status}`, async t => {
      const { world, anchored } = await openFromTemplate(t, await getTpl(t));
      world.ops.transition(anchored.id, 'awaiting_approval', status, { data: { reason: 'test' } });
      world.stop('kill');
      const res = await world.pay(anchored);
      assert.equal(res.code, 'writes_stopped');
      assert.equal(world.count('service.cancel'), 0);
      assert.deepEqual((await world.saved(anchored.id)).held, ['anchor', 'payment']);
      assert.equal(world.readers.operation(anchored.id).status, status);
    });
  }
});

test('33w-25: budget checks get full 18 DEM while Approval 2, preview, handoff and session get remaining limitOs', async t => {
  const { world, anchored } = await openFromTemplate(t, await getTpl(t));
  const limitOs = paymentFeeCeilingOs(anchored.operation, PAID_WRITE_FEE_CEILING_OS);
  assert.ok(BigInt(limitOs) < BigInt(CEILING_OS));
  const res = await world.pay(anchored);
  assert.equal(res.value.status, 'settled_verified');
  assert.deepEqual(world.argsOf('lane.checkBudget').map(([, fee]) => fee), [CEILING_OS, CEILING_OS]);
  assert.equal(world.argsOf('guard.recordApproval2')[0][1].feeCeilingOs, limitOs);
  assert.equal(world.argsOf('wallet.preparePaidWrite')[0][1].feeCeilingOs, limitOs);
  assert.equal(world.openedSessionLimits.find(x => x.approval === 2).limitOs, limitOs);
  const storageOs = BigInt((await world.saved(anchored.id)).reservations.find(r => r.stage === 'anchor').parts.storageFeeOs);
  await assert.rejects(
    world.journal.withLock(owner => world.lane.checkBudget(anchored.operation.terms, limitOs, storageOs, anchored.id, { owner, termsHash: anchored.operation.termsHash })),
    { code: 'purchase_authority_refused' },
  );
});

test('33w-26 & 33w-27: altered amount or receiver refuses approval_material_invalid; delisted payee refuses purchase_payee_not_allowed', async t => {
  for (const [label, mutate] of [
    ['amount +1 OS', c => { c.content.amountOs = String(PRICE_OS + 1n); }],
    ['amount -1 OS', c => { c.content.amountOs = String(PRICE_OS - 1n); }],
    ['other receiver', c => { c.content.to = '0x' + 'd'.repeat(64); }],
  ]) {
    await t.test(label, async t => {
      const { world, anchored } = await openFromTemplate(t, await getTpl(t));
      world.on('wallet.preparePaidWrite', async run => {
        const out = await run();
        const content = structuredClone(out.content);
        mutate(content);
        return { ...out, content };
      });
      const res = await world.pay(anchored);
      assert.equal(res.value.outcome.cause, 'approval_material_invalid');
      assert.equal(payPages(world).length, 0);
      assert.equal(world.count('guard.claimPreparedWrite'), 0);
      assert.equal(world.node.broadcasts, 0);
    });
  }

  await t.test('33w-27: payee removed from allowed list after Start refuses purchase_payee_not_allowed before preflight', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    world.allowed.payee = '0x' + 'a'.repeat(64);
    const res = await world.pay(anchored);
    assert.equal(res.code, 'purchase_payee_not_allowed');
    assert.equal(world.pages.filter(p => p.kind === 'pay-approval').length, 0);
    assert.equal(world.node.broadcasts, 0);
  });
});

test('33w-28: refusal after recorded Approval 2 keeps Approval 2 open and makes zero cancels or releases', async t => {
  const faults = {
    coverage: w => w.on('lane.coverage', (run, req) => { if (req.stage === 'payment') throw coded('purchase_reservation_day_changed'); return run(); }),
    registration: w => w.on('lane.registerStep', (run, owner, req) => { if (req.stages.includes('payment')) throw coded('purchase_reservation_invalid'); return run(); }),
    beginStep: w => w.on('guard.beginStep', (run, owner, req) => { if (req.approval === 2) throw coded('approval_step_active'); return run(); }),
    walletFor: w => w.on('adapter.walletFor', (run, owner, req) => { if (req.approval === 2) throw coded('wallet_unavailable'); return run(); }),
    proof: w => w.on('wallet.request', (run, req) => { if (req?.method === 'sign') throw coded('bad_signature'); return run(); }),
  };
  for (const [name, inject] of Object.entries(faults)) {
    await t.test(name, async t => {
      const { world, anchored } = await openFromTemplate(t, await getTpl(t));
      inject(world);
      const closesBefore = world.count('guard.closeBinding');
      const res = await world.pay(anchored);
      assert.equal(res.code, null, res.message);
      assert.deepEqual([res.value.outcome.retry, res.value.next], name === 'walletFor' ? ['resume', 'resume'] : ['none', 'none']);
      assert.equal(world.count('guard.closeBinding'), closesBefore);
      assert.equal(world.count('service.cancel'), 0);
      assert.equal(world.count('reconciliation.run'), 0);
      const saved = await world.saved(anchored.id);
      assert.equal(saved.approval2.closed, false);
      assert.equal(saved.entry.payment, 'approved');
      assert.deepEqual(saved.held, ['anchor', 'payment']);
      if (name === 'walletFor') {
        const before = world.effects();
        world.on('adapter.walletFor');
        const resumed = await settle(world.payDriver.resume({ purchaseId: anchored.id }));
        assert.equal(resumed.code, null, resumed.message);
        assert.equal(resumed.value.status, 'settled_verified');
        assert.equal(world.pages.filter(p => p.kind === 'pay-approval').length, 1);
        assert.equal(world.count('service.approve'), 1);
        assert.equal(world.count('guard.claimPreparedWrite'), 1);
        assert.deepEqual([world.effects().signatures - before.signatures, world.effects().broadcasts - before.broadcasts], [1, 1]);
      }
    });
  }
});

test('33w-29: changed network fee on new block refreshes and pays once; unexpected preview change refuses approval_write_spent', async t => {
  await t.test('network fee increases by 1 DEM with new block -> shown on 2nd page including purpose, paid once', async t => {
    let bumped = false;
    const { world, anchored } = await openFromTemplate(t, await getTpl(t), {
      answer(page, w) {
        if (page.kind === 'payment' && !bumped) { bumped = true; w.node.height++; w.node.networkFee = 2; }
        return 'approve';
      },
    });
    const res = await world.pay(anchored);
    assert.equal(res.code, null, res.message);
    assert.equal(res.value.status, 'settled_verified');
    const pages = payPages(world);
    assert.equal(pages.length, 2);
    assert.ok(pages[1].card.rows.some(([k, v]) => k === 'Why this page opened again' && v.includes('network fee changed')));
    assert.equal(world.node.broadcasts, 1);
  });

  await t.test('changed purpose wording on refresh refuses approval_write_spent', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    const res = await resumeWithEarlierApproval(world, anchored, earlier => { earlier.purpose = 'Unrelated changed text'; });
    assert.deepEqual([world.count('guard.claimPreparedWrite'), world.effects().signatures, world.node.confirms], [0, 0, 0]);
    assert.equal(res.value.outcome.cause, 'approval_write_spent');
    assert.equal(world.count('guard.refreshPreparedWrite'), 0);
    assert.equal(world.node.broadcasts, 0);
  });
});

test('33w-31: one Approval 2 question per purchase (repeated call, concurrent calls, and pre-question control)', async t => {
  await t.test('(a) a post-answer refusal ends the purchase, and a repeated call changes nothing with 1 Approval 2 page total', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    let checkCalls = 0;
    world.on('lane.checkBudget', async run => {
      checkCalls++;
      if (checkCalls === 2) throw coded('purchase_budget_cap_exceeded');
      return run();
    });
    const r1 = await world.pay(anchored);
    assert.deepEqual([r1.value.outcome.code, r1.value.outcome.cause], ['order_recorded_never_paid', 'purchase_budget_cap_exceeded']);
    world.on('lane.checkBudget', null);
    const r2 = await world.pay(anchored);
    const r3 = await world.pay(anchored);
    assert.equal(r2.value.outcome.code, 'order_recorded_never_paid');
    assert.equal(r3.value.outcome.code, 'order_recorded_never_paid');
    assert.equal(world.pages.filter(p => p.kind === 'pay-approval').length, 1);
    assert.equal(world.node.broadcasts, 0);
  });

  await t.test('(b) two concurrent pay calls show 1 Approval 2 page, one ends the purchase and the other changes nothing', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    let checkCalls = 0;
    world.on('lane.checkBudget', async run => {
      checkCalls++;
      if (checkCalls === 2) throw coded('purchase_budget_cap_exceeded');
      return run();
    });
    const [r1, r2] = await Promise.all([world.pay(anchored), world.pay(anchored)]);
    const codes = [r1.value?.outcome?.cause ?? r1.value?.outcome?.code ?? r1.code, r2.value?.outcome?.cause ?? r2.value?.outcome?.code ?? r2.code];
    assert.ok(codes.includes('purchase_budget_cap_exceeded'), JSON.stringify(codes));
    assert.ok(codes.includes('order_recorded_never_paid') || codes.includes('journal_locked'), JSON.stringify(codes));
    assert.equal(world.count('service.cancel'), 1);
    assert.equal(world.pages.filter(p => p.kind === 'pay-approval').length, 1);
    assert.equal(world.node.broadcasts, 0);
  });

  await t.test('control: purchase refused by 1st budget check BEFORE question asks once and pays once on retry', async t => {
    const { world, anchored } = await openFromTemplate(t, await getTpl(t));
    let failedOnce = false;
    world.on('lane.checkBudget', async run => {
      if (!failedOnce) { failedOnce = true; throw coded('purchase_budget_cap_exceeded'); }
      return run();
    });
    const r1 = await world.pay(anchored);
    assert.equal(r1.code, 'purchase_budget_cap_exceeded');
    assert.equal(world.pages.filter(p => p.kind === 'pay-approval').length, 0);
    const r2 = await world.pay(anchored);
    assert.equal(r2.value.status, 'settled_verified');
    assert.equal(world.pages.filter(p => p.kind === 'pay-approval').length, 1);
  });
});

test('33w-32: buying stays off without activation hook (STDIO_PURCHASE_ACTIVATION === held)', () => {
  const child = fileURLToPath(new URL('../fixtures/held-buying-child.mjs', import.meta.url));
  const out = execFileSync(process.execPath, [child], { encoding: 'utf8', env: { ...process.env, DACS_TEST_ACTIVATION_FIXTURE: '' } });
  assert.deepEqual(JSON.parse(out.trim()), { activation: 'held', code: 'funded_purchase_unavailable', touched: 0 });
});

test('the hook of the payment driver and its file load in a test process only', () => {
  for (const file of ['../helpers/pay-driver-hook.mjs', '../fixtures/pay-driver.mjs']) {
    const run = NODE_ENV => spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url))], { encoding: 'utf8', env: { ...process.env, NODE_ENV } });
    for (const mode of ['', 'production']) {
      const { status, stderr } = run(mode);
      assert.notEqual(status, 0, file);
      assert.match(stderr, /test process required/, file);
    }
    assert.equal(run('test').status, 0, file);
  }
});
