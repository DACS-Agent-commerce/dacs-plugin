import assert from 'node:assert/strict';
import test from 'node:test';
import {LISTING} from '../helpers/admitted-inputs.mjs';

process.env.NODE_ENV = 'test';
process.env.DACS_TEST_ACTIVATION_FIXTURE = 'testnet-tp1';
await import('../helpers/activation-hook.mjs');
const {createBuyerAdapter, unboundPurchasePorts} = await import('../../src/buyer-adapter.mjs');
const {accountId, id, issued, open, refuse} = await import('./issued-order.mjs');

async function saved(t, status, retire) {
  const state = await issued(t), {operation} = state, ports = unboundPurchasePorts();
  operation.status = status;
  operation.terms.protocol.profile = 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1';
  state.history.at(-1).type = status;
  const w = await open(state, () => {
    if (state.attempts === 1) refuse('agreement_handoff_issued');
    return retire();
  });
  await w.start();
  assert.equal(state.attempts, 1);
  await w.check(false);
  const buyer = createBuyerAdapter({
    ...ports, guard: {...ports.guard, paymentClaimFailure: () => null}, accountId, journal: w.journal, reconciliation: w.run, getListing: assert.fail,
    guards: {effectsStopped: () => false, effectsStoppedReason: () => null}, clock: Date,
    purchasesOf: () => [operation], ledger: {...ports.ledger, keyedAll: () => state.before},
    readers: {...ports.readers, operation: key => key === id ? operation : null,
      operationByKey: () => operation, history: () => state.history},
    service: {...ports.service, prepare: async () => ({created: false, operation})},
  });
  return {buyer, state, check: w.check};
}

for (const tool of ['buy', 'resume']) {
  test(`${tool} checks an ended issued order once on repeat and uses the opening check on the first call`, async t => {
    const {buyer, state, check} = await saved(t, 'cancelled', () => ({retired: true}));
    const repeat = isJustOpened => tool === 'buy' ? buyer.buy(LISTING, {isJustOpened}) : buyer.resume({purchaseId: id}, {isJustOpened});
    assert.equal((await repeat(true)).purchaseId, id);
    assert.equal((await buyer.status(id)).purchaseId, id);
    assert.equal(state.attempts, 1);
    await check(false);
    assert.equal((await repeat(false)).purchaseId, id);
    assert.equal(state.attempts, 2);
    const closed = await check(true);
    await repeat(false);
    assert.equal(state.attempts, 2);
    assert.equal((await check(true)).revision, closed.revision);
  });
}

for (const retired of [false, true]) {
  test(`resume describes an Agreement rejection with the order ${retired ? 'closed' : 'held'}`, async t => {
    const {buyer, state, check} = await saved(t, 'agreement_rejected', () => ({retired}));
    const first = await buyer.resume({purchaseId: id}, {isJustOpened: true});
    assert.equal(state.attempts, 1);
    assert.equal(first.outcome.code, 'agreement_rejected');
    assert.match(first.message, /unknown.*check again/i);
    const view = await buyer.resume({purchaseId: id});
    assert.equal(state.attempts, 2);
    await check(retired);
    assert.equal(view.outcome.code, 'agreement_rejected');
    assert.match(view.message, retired ? /seller was not paid/i : /unknown.*check again/i);
    assert.match(view.message, retired ? /this purchase no longer blocks the wallet/i : /Check again with dacs_buy and this purchase ID. You can buy with another wallet[.]/);
  });
}
