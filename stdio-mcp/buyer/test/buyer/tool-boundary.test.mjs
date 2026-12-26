// Tool-boundary checks for dacs_buy and dacs_purchase_status over the real MCP server,
// projection, installed client, store, journal, lane, guard, reconciliation and Start/Pay driver.
// Covers the four-form capability scan with planted self-checks, rows (a), (b), (c), (e), (f), (g),
// new_purchase: true, seller receipt refusals, refusals that need no continuation, and cleanup on failure.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import {
  ALL_FORMS,
  assertCompleteSecrets,
  assertNoLeaks,
  CEILING_OS,
  createAnchoredTemplate,
  createOutputCapture,
  createToolBoundaryWorld,
  DEM,
  LISTING_ID,
  PORTAL_PATH_PREFIX,
  PRICE_OS,
  scanForLeaks,
  withToolBoundaryWorld,
} from '../helpers/tool-boundary-world.mjs';
import { connectTools } from '../helpers/tool-client.mjs';

const { createBuyerServer } = await import('../../src/server.mjs');

let sharedTemplate;
async function getTemplate(t) {
  sharedTemplate ??= createAnchoredTemplate(t);
  return sharedTemplate;
}

const payPages = world => world.pages.filter(page => page.kind === 'pay-approval');

/** Assert both MCP representations carry the same JSON object. */
function assertPairedToolResult(callRecord, expectedIsError) {
  const { result, parsedText } = callRecord;
  assert.equal(result.isError ?? false, expectedIsError);
  assert.equal(result.content.length, 1);
  assert.deepEqual(parsedText, result.structuredContent);
  return parsedText;
}

test('scan detects all four capability forms, approvalUrl keys and portal path, and fails when any check is removed', async t => {
  await withToolBoundaryWorld(t, { template: await getTemplate(t) }, async ctx => {
    const secret = ctx.capturedSecrets.get(ctx.anchored.id);
    assertCompleteSecrets(secret);
    assert.equal(secret.status, 'awaiting_approval');

    // Verify clean output passes with all checks active.
    assertNoLeaks({ ok: { purchaseId: secret.purchaseId, status: 'awaiting_approval' } }, [secret]);

    // Plant each form independently across structuredContent, content text, error/cause, own prop, stdout, stderr and console.
    for (const form of ALL_FORMS) {
      const needle = secret[form];
      const errWithCause = new Error('outer error', { cause: new Error(`nested ${needle}`) });
      const errWithHidden = new Error('hidden error');
      Object.defineProperty(errWithHidden, 'internal', { value: needle, enumerable: false });

      const surfaces = {
        structured: { outcome: { cause: needle } },
        content: { content: [{ type: 'text', text: JSON.stringify({ note: needle }) }] },
        errCause: errWithCause,
        errHidden: errWithHidden,
        stdout: `log ${needle}\n`,
        stderr: `err ${needle}\n`,
        consoleText: `console ${needle}`,
      };
      for (const [surfaceName, value] of Object.entries(surfaces)) {
        const found = scanForLeaks({ [surfaceName]: value }, [secret], {
          forms: ALL_FORMS,
          checkApprovalUrlKey: false,
          checkPortalPath: false,
        });
        assert.ok(found.some(hit => hit.kind === 'secret' && hit.form === form), `expected ${form} leak caught in ${surfaceName}`);
      }

      // Removing this single form's scan must miss an isolated leak of that form.
      const isolated = scanForLeaks({ leak: needle }, [secret], {
        forms: [form],
        checkApprovalUrlKey: false,
        checkPortalPath: false,
      });
      assert.ok(isolated.some(hit => hit.kind === 'secret' && hit.form === form), `single-form scan must catch ${form}`);

      const removed = scanForLeaks({ leak: needle }, [secret], {
        forms: [],
        checkApprovalUrlKey: false,
        checkPortalPath: false,
      });
      assert.deepEqual(removed, [], `removing ${form} scan must stop catching isolated ${form} leak`);

      // token and tokenHex are independent of the URL/fragment forms even when all other forms remain enabled.
      if (form === 'token' || form === 'tokenHex') {
        const withoutOne = scanForLeaks({ leak: needle }, [secret], {
          forms: ALL_FORMS.filter(item => item !== form),
          checkApprovalUrlKey: false,
          checkPortalPath: false,
        });
        assert.deepEqual(withoutOne, [], `dropping ${form} from ALL_FORMS must stop catching ${form}`);
      }
    }

    // approvalUrl property-key detection at nested depth.
    const nestedKey = { outer: { approvalUrl: 'https://example.invalid/clean' } };
    assert.ok(scanForLeaks({ view: nestedKey }, [secret], { forms: [], checkApprovalUrlKey: true, checkPortalPath: false })
      .some(hit => hit.kind === 'approvalUrl-key'));
    assert.deepEqual(scanForLeaks({ view: nestedKey }, [secret], { forms: [], checkApprovalUrlKey: false, checkPortalPath: false }), []);

    // Portal path detection.
    const pathLeak = { text: `visit ${PORTAL_PATH_PREFIX}${secret.purchaseId}` };
    assert.ok(scanForLeaks(pathLeak, [secret], { forms: [], checkApprovalUrlKey: false, checkPortalPath: true })
      .some(hit => hit.kind === 'portal-path'));
    assert.deepEqual(scanForLeaks(pathLeak, [secret], { forms: [], checkApprovalUrlKey: false, checkPortalPath: false }), []);
  });
});

test('buy pays once, open and completed repeats return the first purchase, status stays clean, and new_purchase starts a second purchase', async t => {
  const payOpened = Promise.withResolvers();
  const releasePay = Promise.withResolvers();
  let duringApprovalStatus = null;
  let openRepeat = null;

  await withToolBoundaryWorld(t, {
    async answer(page) {
      if (page.kind === 'pay-approval') {
        payOpened.resolve();
        await releasePay.promise;
      }
      return 'approve';
    },
  }, async ctx => {
    const buyPromise = ctx.buyTool();
    try {
      await Promise.race([
        payOpened.promise,
        buyPromise.then(res => { throw new Error(`buy finished before Approval 2 opened: ${JSON.stringify(res.parsedText ?? res.result)}`); }),
      ]);
    } catch (err) {
      releasePay.resolve();
      await buyPromise.catch(() => {});
      throw err;
    }

    const firstId = ctx.world.newest()?.id;
    let firstBuy;
    try {
      assert.ok(firstId, 'first purchase must exist while Approval 2 is open');
      const firstSecret = ctx.capturedSecrets.get(firstId);
      assertCompleteSecrets(firstSecret);
      assert.equal(firstSecret.status, 'awaiting_approval');

      const listingsBefore = ctx.world.count('host.getListing');
      const pagesBefore = ctx.world.pages.length;
      const broadcastsBefore = ctx.world.node.broadcasts;

      // Row (e): status during Approval 2.
      duringApprovalStatus = await ctx.statusTool({ purchaseId: firstId });
      const statusView = assertPairedToolResult(duringApprovalStatus, false);
      assert.equal(statusView.purchaseId, firstId);
      assert.equal(statusView.status, 'awaiting_approval');

      // Row (b): open repeat during Approval 2 returns first purchase without starting a second one.
      openRepeat = await ctx.buyTool();
      const repeatView = assertPairedToolResult(openRepeat, false);
      assert.equal(repeatView.purchaseId, firstId);
      assert.equal(repeatView.outcome.code, 'purchase_in_progress');
      assert.equal(repeatView.outcome.class, 'progress');
      assert.equal(repeatView.outcome.retry, 'none');
      assert.equal(repeatView.next, 'none');
      assert.equal(ctx.world.count('host.getListing'), listingsBefore);
      assert.equal(ctx.world.pages.length, pagesBefore);
      assert.equal(ctx.world.node.broadcasts, broadcastsBefore);
    } finally {
      releasePay.resolve();
    }

    // Row (a): successful buy settles once (one anchor broadcast + one payment broadcast).
    firstBuy = await buyPromise;
    const firstView = assertPairedToolResult(firstBuy, false);
    assert.equal(firstView.purchaseId, firstId);
    assert.equal(firstView.status, 'settled_verified');
    assert.equal(ctx.world.node.broadcasts, 2);

    // Row (g): status after settlement.
    const settledStatus = await ctx.statusTool({ purchaseId: firstId });
    const settledView = assertPairedToolResult(settledStatus, false);
    assert.equal(settledView.purchaseId, firstId);
    assert.equal(settledView.status, 'settled_verified');

    // Row (c): completed repeat with new_purchase omitted and false.
    const pagesAfterFirst = ctx.world.pages.length;
    const sigsAfterFirst = ctx.world.effects();
    const repOmitted = await ctx.buyTool();
    const repOmittedView = assertPairedToolResult(repOmitted, false);
    assert.equal(repOmittedView.purchaseId, firstId);
    assert.equal(repOmittedView.status, 'settled_verified');

    const repFalse = await ctx.buyTool(ctx.world.requestOf(LISTING_ID, { new_purchase: false }));
    const repFalseView = assertPairedToolResult(repFalse, false);
    assert.equal(repFalseView.purchaseId, firstId);
    assert.equal(repFalseView.status, 'settled_verified');
    assert.equal(ctx.world.pages.length, pagesAfterFirst);
    assert.equal(ctx.world.node.broadcasts, 2);
    assert.equal(ctx.world.effects().broadcasts, sigsAfterFirst.broadcasts);

    // Explicit new_purchase: true starts a second purchase and pays once for it.
    const secondBuy = await ctx.buyTool(ctx.world.requestOf(LISTING_ID, { new_purchase: true }));
    const secondView = assertPairedToolResult(secondBuy, false);
    const secondId = secondView.purchaseId;
    assert.notEqual(secondId, firstId);
    assert.equal(secondView.status, 'settled_verified');
    assert.equal(ctx.world.node.broadcasts, 4);
    assertCompleteSecrets(ctx.capturedSecrets.get(secondId));

    // A default repeat still returns the first purchase.
    const repAgain = await ctx.buyTool();
    assert.equal(assertPairedToolResult(repAgain, false).purchaseId, firstId);

    ctx.scanAll();
  });
});

test('status after Start stays clean and reports awaiting_approval before Pay runs', async t => {
  await withToolBoundaryWorld(t, { template: await getTemplate(t) }, async ctx => {
    const id = ctx.anchored.id;
    const secret = ctx.capturedSecrets.get(id);
    assertCompleteSecrets(secret);

    // Row (f): status after Start (anchor recorded, seller receipt retained, Pay not run).
    const statusCall = await ctx.statusTool({ purchaseId: id });
    const view = assertPairedToolResult(statusCall, false);
    assert.equal(view.purchaseId, id);
    assert.equal(view.status, 'awaiting_approval');
    // The template already contains the single anchor CREATE block; reading status broadcasts nothing.
    assert.equal(ctx.world.node.included.length, 1);
    assert.equal(ctx.world.node.broadcasts, 0);
    assert.equal(payPages(ctx.world).length, 0);
    ctx.scanAll();
  });
});

test('missing, malformed, too small, too large and differently bound seller receipts stop before Approval 2 with zero payment sends', async t => {
  const networkFeeOs = 2n * DEM;
  const upperOs = PRICE_OS + 2n * BigInt(CEILING_OS);

  const cases = [
    {
      name: 'missing',
      mutate(op) { delete op.state.protocol.sellerReceipt; },
    },
    {
      name: 'malformed',
      mutate(op) { op.state.protocol.sellerReceipt = { agreementHash: 'not-a-hash', reservedMaximumOs: 'invalid' }; },
    },
    {
      name: 'too small',
      mutate(op) { op.state.protocol.sellerReceipt.reservedMaximumOs = String(PRICE_OS + networkFeeOs - 1n); },
    },
    {
      name: 'too large',
      mutate(op) { op.state.protocol.sellerReceipt.reservedMaximumOs = String(upperOs + 1n); },
    },
    {
      name: 'differently bound',
      mutate(op) { op.state.protocol.sellerReceipt.agreementHash = '0'.repeat(64); },
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async t => {
      const tpl = await getTemplate(t);
      const capture = createOutputCapture();
      const secrets = [];
      let world = null;
      let server = null;
      let call = null;
      const errors = [];
      try {
        await withToolBoundaryWorld(t, { template: tpl }, async ctx => {
          world = ctx.world;
          const secret = ctx.capturedSecrets.get(ctx.anchored.id);
          assertCompleteSecrets(secret);
          secrets.push(secret);

          const beforeEffects = world.effects();
          world.on('readers.operation', run => {
            const op = run();
            if (!op || op.id !== ctx.anchored.id) return op;
            const copy = structuredClone(op);
            item.mutate(copy);
            return copy;
          });

          // Route payDriver.pay through the real registered dacs_buy handler and projection.
          const payBuyer = {
            async buy() {
              try {
                return await world.payDriver.pay({
                  purchaseId: ctx.anchored.id,
                  operationId: ctx.anchored.id,
                  priceOs: ctx.anchored.priceOs,
                  deadlineAt: ctx.anchored.deadlineAt,
                });
              } catch (err) {
                errors.push(err);
                throw err;
              }
            },
            resume: () => world.buyer.resume({ purchaseId: ctx.anchored.id }),
            status: id => world.buyer.status(id),
          };
          server = createBuyerServer({
            buyer: payBuyer,
            directoryClient: { search: async () => ({ listings: [], total: 0, cursor: null }) },
            getListing: world.options.getListing,
            projectListing: async () => ({ verified: false, purchasable: false, fundedPurchaseAvailable: false }),
          });
          call = await connectTools(t, server);

          const result = await call('dacs_buy', world.requestOf());
          let parsed = null;
          try { parsed = JSON.parse(result.content[0].text); } catch { /* captured raw */ }
          assert.equal(result.isError ?? false, true);
          assert.deepEqual(parsed, result.structuredContent);
          assert.equal(errors.length, 1, `${item.name}: expected payDriver.pay refusal`);
          assert.equal(errors[0].code, 'seller_receipt_reservation_insufficient', `${item.name}: expected receipt refusal code`);

          assert.equal(payPages(world).length, 0, `${item.name}: must open no Approval 2 page`);
          assert.equal(world.count('lane.bindReservedWrite'), 0, `${item.name}: must bind no write`);
          assert.equal(world.count('service.nativePaymentLane'), 0, `${item.name}: must open no payment lane`);
          assert.equal(world.node.broadcasts, beforeEffects.broadcasts, `${item.name}: must broadcast nothing`);
          assert.equal(world.effects().confirms, beforeEffects.confirms, `${item.name}: must sign nothing`);

          const surfaces = {
            ...capture.snapshot(),
            resultContent: result.content,
            resultStructured: result.structuredContent,
            parsed,
            errors,
          };
          assertNoLeaks(surfaces, secrets);
        });
      } finally {
        capture.restore();
      }
    });
  }
});

test('dacs_buy and dacs_purchase_status refusals that need no continuation stay closed and leak nothing', async t => {
  await withToolBoundaryWorld(t, { template: await getTemplate(t) }, async ctx => {
    const id = ctx.anchored.id;
    const secret = ctx.capturedSecrets.get(id);
    assertCompleteSecrets(secret);

    const buyRefusals = [
      { label: 'empty input', args: {}, expectedCode: 'buy_input_invalid' },
      { label: 'string new_purchase', args: ctx.world.requestOf(LISTING_ID, { new_purchase: 'true' }), expectedCode: 'buy_input_invalid' },
      { label: 'numeric new_purchase', args: ctx.world.requestOf(LISTING_ID, { new_purchase: 1 }), expectedCode: 'buy_input_invalid' },
      { label: 'null new_purchase', args: ctx.world.requestOf(LISTING_ID, { new_purchase: null }), expectedCode: 'buy_input_invalid' },
      { label: 'malformed purchaseId', args: { purchaseId: 'not-a-purchase-id' }, expectedCode: 'purchase_id_invalid' },
      { label: 'purchaseId with coordinates', args: { ...ctx.world.requestOf(), purchaseId: id }, expectedCode: 'buy_input_invalid' },
      { label: 'purchaseId that is not saved', args: { purchaseId: 'pur_AAAAAAAAAAAAAAAA' }, expectedCode: 'purchase_not_found' },
    ];
    for (const row of buyRefusals) {
      const res = await ctx.buyTool(row.args);
      const body = assertPairedToolResult(res, true);
      assert.equal(body.code, row.expectedCode, row.label);
    }

    // A saved purchase that is continued after a restart is held and shown. Nothing is signed or sent for it.
    const effects = ctx.world.effects(), held = assertPairedToolResult(await ctx.buyTool({ purchaseId: id }), false);
    assert.deepEqual([held.purchaseId, held.status, held.outcome.class, held.next], [id, 'awaiting_approval', 'unknown', 'none']);
    assert.deepEqual(ctx.world.effects(), effects);

    const statusRefusals = [
      { label: 'malformed purchaseId', args: { purchaseId: 'bad' }, expectedCode: 'purchase_id_invalid' },
      { label: 'empty purchaseId', args: { purchaseId: '' } },
      { label: 'unknown valid purchaseId', args: { purchaseId: 'pur_AAAAAAAAAAAAAAAA' }, expectedCode: 'purchase_not_found' },
      { label: 'extra field', args: { purchaseId: id, extra: true } },
    ];
    for (const row of statusRefusals) {
      const res = await ctx.statusTool(row.args);
      const body = assertPairedToolResult(res, true);
      if (row.expectedCode) assert.equal(body.code, row.expectedCode, row.label);
    }

    // Stopped buyer refuses new buy without signing or sending.
    const broadcastsBefore = ctx.world.node.broadcasts;
    ctx.world.stop('kill');
    const stoppedRes = await ctx.buyTool(ctx.world.requestOf(LISTING_ID, { new_purchase: true }));
    const stoppedBody = assertPairedToolResult(stoppedRes, true);
    assert.equal(stoppedBody.code, 'writes_stopped');
    assert.equal(ctx.world.node.broadcasts, broadcastsBefore);

    ctx.scanAll();
  });

  // Approval 1 deny produces cancelled status, zero broadcasts and leaks none of the four forms.
  await withToolBoundaryWorld(t, { answer: () => 'deny' }, async ctx => {
    const deniedCall = await ctx.buyTool();
    const denied = assertPairedToolResult(deniedCall, false);
    assert.equal(denied.outcome.code, 'approval_declined');
    assert.equal(denied.status, 'cancelled');
    assert.equal(ctx.world.node.broadcasts, 0);
    const id = denied.purchaseId;
    assertCompleteSecrets(ctx.capturedSecrets.get(id));
    ctx.scanAll();
  });
});

test('cleanup restores output streams and closes world resources on normal completion and when a row fails', async t => {
  const origStdout = process.stdout.write;
  const origStderr = process.stderr.write;
  const origConsoleError = console.error;

  // Normal path.
  let normalCtx;
  await withToolBoundaryWorld(t, { template: await getTemplate(t) }, async ctx => {
    normalCtx = ctx;
    assert.equal(ctx.isClosed(), false);
    assert.equal(ctx.capture.isRestored(), false);
  });
  assert.equal(normalCtx.isClosed(), true);
  assert.equal(normalCtx.capture.isRestored(), true);
  assert.equal(process.stdout.write, origStdout);
  assert.equal(process.stderr.write, origStderr);
  assert.equal(console.error, origConsoleError);

  // Failing row path.
  let failingCtx;
  const failingTpl = await getTemplate(t);
  const sentinel = new Error('row failed on purpose');
  await assert.rejects(
    () => withToolBoundaryWorld(t, { template: failingTpl }, async ctx => {
      failingCtx = ctx;
      throw sentinel;
    }),
    err => err === sentinel,
  );
  assert.equal(failingCtx.isClosed(), true);
  assert.equal(failingCtx.capture.isRestored(), true);
  assert.equal(process.stdout.write, origStdout);
  assert.equal(process.stderr.write, origStderr);
  assert.equal(console.error, origConsoleError);

  // Confirm temp directory removal happens on teardown for non-template worlds too.
  let ownedHome;
  await t.test('non-template home removed after subtest', async subT => {
    const ctx = await createToolBoundaryWorld(subT, { answer: () => 'deny' });
    ownedHome = ctx.world.home;
    assert.ok(existsSync(ownedHome));
    await ctx.close();
    assert.equal(ctx.isClosed(), true);
    assert.equal(ctx.capture.isRestored(), true);
  });
  assert.equal(existsSync(ownedHome), false);
});
