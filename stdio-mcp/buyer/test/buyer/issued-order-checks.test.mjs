import assert from 'node:assert/strict';
import test from 'node:test';
import {BOTH, coded, NOTHING, runStart, sentOf} from '../helpers/start-checks.mjs';
import {createStartWorld, HOUR, START} from '../helpers/start-world.mjs';
import {assertBlocksNext, assertClientClaim, fileRecords, newHome, orderRecords, REAL} from '../helpers/unsent-anchor.mjs';
import {NODE_VERSION} from '../helpers/node-version.mjs';

const {sha256Hex} = await import('@kynesyslabs/dacs');
const {LISTING} = await import('../helpers/admitted-inputs.mjs');
const {idOf, openWorld} = await import('./approval-archive-child.mjs');
const {accountId, id, issued, open, question, refuse, slot} = await import('./issued-order.mjs');
const {createBuyerAdapter, unboundPurchasePorts} = await import('../../src/buyer-adapter.mjs');
const {createColdStatus} = await import('../../src/cold-status.mjs');
const {endingTexts, nameKept, ownStartTexts, sayStart} = await import('../../src/outcomes.mjs');
const {retiredOrder, walletBlockedText} = await import('../../src/purchase-gates.mjs');
const {createReconciliation, createSettlementEvidence} = await import('../../src/reconcile.mjs');

const RESTART_STEP = 'If its dacs_buy call is still running, wait for it. If the purchase is still open after that, restart this server and call dacs_buy with its purchase ID. If the answer stays unknown, the wallet stays blocked.';

async function setupClaimedOrder(t) {
  const state = await issued(t), world = await openWorld(state.dir);
  const journal = {...world.journal}, ledger = {
    release: key => world.ledger.release(key), keyedAll: () => world.ledger.keyedAll(),
  };
  const readers = {
    operation: key => key === id ? state.operation : null, history: () => state.history,
    withEffectHistory: (key, stage, work) => work({laneOwner: {}, readChecked: async () => []}),
    passiveVerification: assert.fail,
  };
  const service = {
    cancel: async () => {},
    async retireUnsentAgreementPlan(input) {
      state.attempts++;
      assert.deepEqual(input, question);
      return {retired: true};
    },
  };
  const settlementEvidence = createSettlementEvidence({readers, journal, ledger});
  const run = createReconciliation({journal, ledger, lane: world.lane, readers, service, accountId,
    settlementEvidence, clock: Date, stopped: () => false, walletRecords: async () => []});
  return {state, world, journal, ledger, readers, service, run,
    release: () => journal.withLock(owner => run.release(owner, id))};
}

const ENDED_RESTART_STEP = 'Check again with dacs_buy and this purchase ID. You can buy with another wallet.';

// A claimed write with no conclusive answer stays pending in the current client.
// Also exercise the saved rejection that an opening can encounter in an existing store.
function saveEndedOrder(world, purchaseId) {
  const {status, state: {protocol}} = world.readers.operation(purchaseId);
  assert.equal(status, 'agreement_pending');
  const data = {outcome: 'rejected', reason: 'agreement refused'};
  const attempt = {...data, step: 'agreement', at: new Date(world.clock.now()).toISOString()};
  world.ops.transition(purchaseId, status, 'agreement_rejected', {
    event: 'protocol_agreement', data,
    state: {protocol: {...protocol, stage: 'agreement-rejected', attempts: [...protocol.attempts, attempt]}},
  });
}

async function assertRestartViews(t, home, purchaseId, expectedWriteState, expectedStatus, expectedStep) {
  const viewWorld = await createStartWorld(t, {home, startAt: START + 1_000});
  const before = await viewWorld.saved(purchaseId), {status} = viewWorld.readers.operation(purchaseId);
  assert.equal(status, expectedStatus);
  assert.equal(before.writeState, expectedWriteState);
  assert.equal(before.approval1.closed, false);
  assert.ok(walletBlockedText(purchaseId, 'anchor', false).includes(RESTART_STEP));
  const keystorePath = viewWorld.journalFile.slice(0, -'.purchases.json'.length);
  const coldStatus = createColdStatus({keystorePath, chainRpcUrl: 'https://node.example.invalid'}, viewWorld.reconciliation.heldStep);
  const statusView = await coldStatus(purchaseId);
  const repeatAnswer = await viewWorld.buy();
  const resumeView = await viewWorld.buyer.resume({purchaseId});
  for (const [label, message] of [['status', statusView.message], ['repeat', repeatAnswer.value.message], ['resume', resumeView.message]]) {
    assert.ok(message?.includes(expectedStep), `${label} (${status}): ${String(message)}`);
  }
  await viewWorld.close();
}

for (const withheld of [false, true]) {
  test(withheld ? 'an ended withheld order names its next check and stays held when the client refuses retirement'
    : 'an open claimed order stays blocked after restart with a signed copy but no wallet call', async t => {
    const home = newHome(t);
    const {world, id: purchaseId, saved, effects} = await runStart(t, {home, ...REAL, before(given) {
      if (withheld) {
        const {appendUnderLock} = given.durableJournal;
        given.durableJournal.appendUnderLock = async (lane, key, record) => {
          const result = await appendUnderLock(lane, key, record);
          if (record.state === 'confirm-started') {
            await given.guard.startSending({phase: 'confirmTx'});
            given.stop('kill');
          }
          return result;
        };
        return;
      }
      given.on('bridgeWallet.request', () => {
        given.stop('kill');
        throw coded('connection_gone');
      });
    }});
    assert.equal(saved.writeState, withheld ? 'issued' : 'claimed');
    assert.equal(saved.approval1.closed, false);
    assert.deepEqual(saved.held, BOTH);
    assert.deepEqual(sentOf(effects), {...NOTHING, signatures: withheld ? 1 : 0});
    let signedHash;
    if (withheld) {
      const records = await orderRecords(world);
      assert.ok(records.some(row => row.state === 'confirm-withheld'));
      signedHash = JSON.parse(Buffer.from(records.find(row => row.state === 'signed').bytes, 'base64').toString('utf8')).hash;
      assert.match(signedHash, /^[0-9a-f]{64}$/);
      saveEndedOrder(world, purchaseId);
    }
    await world.close();
    await assertRestartViews(t, home, purchaseId, withheld ? 'issued' : 'claimed',
      withheld ? 'agreement_rejected' : 'agreement_pending',
      withheld ? ENDED_RESTART_STEP : RESTART_STEP);
    if (!withheld) {
      // A new process cannot rely on a missing request as proof that no signature left the wallet.
      const first = await createStartWorld(t, {home, ...REAL, startAt: START + 2 * HOUR});
      const held = await first.saved(purchaseId);
      assert.deepEqual([held.writeState, held.approval1.closed, held.held, held.debits], ['claimed', false, BOTH, saved.debits]);
      assert.equal(first.reconciliation.heldStep(purchaseId), 'anchor-readback-unavailable');
      await assertBlocksNext(first, purchaseId);
      assert.deepEqual(sentOf(first.effects()), NOTHING);
      assertClientClaim(first, purchaseId);
      await fileRecords(first, purchaseId, ['p1:signed', 'p1:confirm-started', 'p1:confirm-withheld']);
      await first.close();
    }
    let retirement;
    const next = await createStartWorld(t, {home, ...REAL, startAt: START + 2 * HOUR, hooks: {
      async 'service.retireUnsentAgreementPlan'(run) {
        try { return await run(); }
        catch (error) { retirement = error.code + ' ' + error.message; throw error; }
      },
    }});
    const result = await next.saved(purchaseId);
    assert.equal(result.writeState, withheld ? 'issued' : 'unsent');
    if (withheld) {
      assert.equal(retirement, 'agreement_handoff_issued The signed Agreement CREATE is still held. ' +
        `${signedHash}: the node build ${NODE_VERSION.version} names no last block for a signed write, so ${signedHash} stays held there. ` +
        'Repeat retirement when its transaction can be verified, or call protocolRecheck if it failed in a block.');
    } else {
      assert.equal(retirement, 'agreement_signed_record_present the wallet journal holds a signed write for this Agreement');
    }
    assert.deepEqual(result.held, BOTH);
    assert.deepEqual(result.debits, saved.debits);
    assert.deepEqual(sentOf(next.effects()), NOTHING);
    assert.deepEqual([result.approval1.closed, result.slots['1:anchor-create'].closed], [false, false]);
    assert.equal(next.reconciliation.heldStep(purchaseId), 'anchor-readback-unavailable');
    await assertBlocksNext(next, purchaseId);
    const after = await next.saved(purchaseId);
    assert.deepEqual([after.held, after.debits], [BOTH, saved.debits]);
    assert.deepEqual(sentOf(next.effects()), NOTHING);
    await next.close();
  });
}

for (const ended of [true, false]) test(ended
  ? 'an ended order with unknown confirmation names its restart step and stays blocked after restart'
  : 'a pending order with unknown confirmation names its restart step and stays blocked after restart', async t => {
  const home = newHome(t);
  const {world, id: purchaseId, saved} = await runStart(t, {home, ...REAL, before(given) {
    given.on('guard.startSending', async (run, request) => {
      const answer = await run();
      if (request.phase === 'confirmTx') given.stop('kill');
      return answer;
    });
  }});
  assert.equal(saved.writeState, 'issued');
  assert.ok((await orderRecords(world)).some(row => row.state === 'confirm-unknown'));
  if (ended) saveEndedOrder(world, purchaseId);
  await world.close();
  if (ended) await assertRestartViews(t, home, purchaseId, 'issued', 'agreement_rejected', ENDED_RESTART_STEP);
  else await assertRestartViews(t, home, purchaseId, 'issued', 'agreement_pending', RESTART_STEP);
  const next = await createStartWorld(t, {home, ...REAL, startAt: START + 2 * HOUR});
  assert.equal(next.reconciliation.heldStep(purchaseId), 'anchor-readback-unavailable');
  assert.deepEqual((await next.saved(purchaseId)).held, BOTH);
  await assertBlocksNext(next, purchaseId);
  await next.close();
});

test('an open claimed or issued slot without an Agreement or anchor receipt names the restart step', async t => {
  const state = await issued(t), view = nameKept({purchaseId: id, status: 'agreement_pending',
    outcome: {code: 'buyer_operation_refused'}, message: null}, true);
  const baseOperation = {...state.operation, status: 'agreement_pending', expiresAt: new Date(START).toISOString()};
  const baseHistory = [{seq: 1, type: 'created'}];
  const baseSnapshot = {entries: {[id]: {agreementAnchor: 'approved', payment: 'approved'}}, approvals: {[id]: {1: {}}},
    useIntents: {[id]: {[slot]: {writeState: 'issued', closed: false}}}};
  const messageFor = async (writeState, overrides = {}, protocolOverrides = {}) => {
    const operation = {...baseOperation, state: {protocol: {...baseOperation.state.protocol, ...protocolOverrides}}};
    const snapshot = {...baseSnapshot, useIntents: {[id]: {[slot]: {writeState, closed: false, ...overrides}}}};
    const shown = await sayStart(view, () => ({operation, history: baseHistory, snapshot}));
    assert.deepEqual(ownStartTexts(shown), [shown.message]);
    return shown.message;
  };
  for (const writeState of ['claimed', 'issued']) {
    assert.ok((await messageFor(writeState)).includes(RESTART_STEP), writeState);
    assert.ok(!(await messageFor(writeState, {closed: true})).includes(RESTART_STEP), `${writeState} closed`);
    assert.ok(!(await messageFor(writeState, {}, {agreement: {}})).includes(RESTART_STEP), `${writeState} agreement`);
    assert.ok(!(await messageFor(writeState, {}, {walletAnchorReceipt: {}})).includes(RESTART_STEP), `${writeState} receipt`);
  }
});

test('a repeat that closes a withheld issued order clears the order hold', async t => {
  const {state, world, journal, readers, service} = await setupClaimedOrder(t);
  const create = state.paid.originalRequest.params[0];
  const tx = structuredClone(create.transaction);
  tx.content.data[1].metadata = {logicalAddress: create.logicalAddress};
  const raw = Buffer.from(JSON.stringify(tx), 'utf8');
  const bytes = raw.toString('base64'), artifactHash = sha256Hex(raw), passId = 'pass-1';
  const withheldRows = ['signed', 'confirm-started', 'confirm-withheld'].map(rowState => ({
    operationId: id, lane: 'anchor', kind: 'create', paidWrite: true, debitOs: '0',
    artifactHash, passId, state: rowState, ...(rowState === 'signed' && {bytes}),
  }));
  let allowWithheld = false;
  service.retireUnsentAgreementPlan = async input => {
    state.attempts++;
    assert.deepEqual(input, question);
    if (!allowWithheld) refuse('agreement_handoff_issued');
    return {retired: true};
  };
  readers.withEffectHistory = (key, stage, work) => work({
    laneOwner: {},
    readChecked: async () => allowWithheld ? withheldRows : [],
  });
  const recon = createReconciliation({
    journal, ledger: world.ledger, lane: world.lane, readers, service, accountId,
    settlementEvidence: createSettlementEvidence({readers, journal, ledger: world.ledger}),
    clock: Date, stopped: () => false,
    walletRecords: async () => allowWithheld ? withheldRows : [],
  });
  await journal.withLock(owner => recon.run(owner));
  assert.equal(recon.heldStep(id), 'anchor-readback-unavailable');
  allowWithheld = true;
  await journal.withLock(owner => recon.run(owner, {purchaseId: id}));
  const closed = await journal.read();
  assert.equal(closed.useIntents[id][slot].closed, true);
  assert.equal(closed.withheldOrders?.length, 1);
  assert.equal(closed.withheldOrders[0].contested, false);
  assert.equal(retiredOrder(closed, id), false);
  assert.equal(recon.heldStep(id), null);
});

test('agreement rejection keeps the reconciliation code when stopped during recheck or when the order is not issued', async t => {
  for (const mode of ['stopped', 'not-issued']) await t.test(mode, async t => {
    const state = await issued(t), {operation} = state, ports = unboundPurchasePorts();
    operation.status = 'agreement_rejected';
    operation.terms.protocol.profile = 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1';
    state.history.at(-1).type = 'agreement_rejected';
    const w = await open(state, () => {
      if (state.attempts === 1) refuse('agreement_handoff_issued');
      return {retired: false};
    });
    await w.start();
    if (mode === 'not-issued') operation.state.protocol.walletAnchorClaimed = false;
    let stopped = false, recheckCalls = 0;
    const reconciliation = {
      heldStep: (...args) => w.run.heldStep(...args),
      requireReconciled: (...args) => w.run.requireReconciled(...args),
      async run(owner, scope) {
        recheckCalls++;
        const result = await w.run.run(owner, scope);
        if (mode === 'stopped') stopped = true;
        return result;
      },
    };
    const buyer = createBuyerAdapter({
      ...ports, accountId, journal: w.journal, reconciliation, getListing: assert.fail,
      // No payment was tried on this connection.
      guard: {...ports.guard, paymentClaimFailure: () => null},
      guards: {effectsStopped: () => stopped, effectsStoppedReason: () => stopped ? 'stop' : null}, clock: Date,
      purchasesOf: () => [operation], ledger: {...ports.ledger, keyedAll: () => state.before},
      readers: {...ports.readers, operation: key => key === id ? operation : null,
        operationByKey: () => operation, history: () => state.history},
      service: {...ports.service, prepare: async () => ({created: false, operation})},
    });
    const view = await buyer.resume({purchaseId: id}, {isJustOpened: false});
    assert.equal(view.outcome.code, 'purchase_reconciliation_incomplete');
    if (mode === 'stopped') {
      assert.equal(stopped, true);
      assert.equal(recheckCalls, 1);
    } else {
      assert.equal(recheckCalls, 0);
      assert.equal(state.attempts, 1);
      assert.equal((await buyer.buy(LISTING, {isJustOpened: true})).purchaseId, id);
    }
  });
});

test('the saved claim matches the request logical address and agreement hash', async t => {
  const {state, journal, release} = await setupClaimedOrder(t), before = await journal.read();
  const originalAddress = state.history[2].data.logicalAddress;
  const originalHash = state.history[2].data.agreementHash;
  state.history[2].data.logicalAddress = 'other-address';
  assert.equal(await release(), false);
  assert.equal(state.attempts, 0);
  assert.deepEqual(await journal.read(), before);
  state.history[2].data.logicalAddress = originalAddress;
  state.history[2].data.agreementHash = '0'.repeat(64);
  assert.equal(await release(), false);
  assert.equal(state.attempts, 0);
  assert.deepEqual(await journal.read(), before);
  state.history[2].data.agreementHash = originalHash;
  assert.equal(await release(), true);
  assert.equal(state.attempts, 1);
  assert.equal((await journal.read()).useIntents[id][slot].closed, true);
});

test('an ended order omits the two-amount daily-limit sentence when a settlement intent exists for the purchase', async t => {
  const state = await issued(t), w = await open(state, () => refuse('agreement_handoff_issued'));
  await w.start();
  const snapshot = await w.check(false);
  const view = nameKept({purchaseId: id, status: 'cancelled', outcome: {code: 'ended_record_unknown'},
    message: endingTexts(id)[2]}, true);
  const say = async rows => {
    const shown = await sayStart(view, () => ({operation: state.operation, history: state.history,
      snapshot: {...snapshot, settlementIntents: rows}}));
    assert.deepEqual(ownStartTexts(shown), [shown.message]);
    return shown.message;
  };
  assert.match(await say([]), /both .*amounts .*count .*UTC day .*reserved/i);
  const ownIntent = await say([{purchaseId: id, stage: 'anchor', state: 'open'}]);
  assert.match(ownIntent, /unknown.*blocked/i);
  assert.doesNotMatch(ownIntent, /both/i);
  assert.match(await say([{purchaseId: idOf(3), stage: 'anchor', state: 'open'}]),
    /both .*amounts .*count .*UTC day .*reserved/i);
});
