import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { KEPT } from '../../src/outcomes.mjs';
import { walletBlockedText } from '../../src/purchase-gates.mjs';
import { OUTWARD_REFUSALS } from '../../src/seller-output.mjs';
import { createBuyerServer } from '../../src/server.mjs';
import { connectTools, expectResult } from '../helpers/tool-client.mjs';

export { startOwnTexts } from '../../src/buyer-adapter.mjs';

// Supply a handler result directly at the registration boundary in this test process.
export const createPurchaseTools = buyer => buyer;

test('purchase registrations require a result and a boolean error flag and keep the no-mode answer private', async t => {
  const server = new URL('../../src/server.mjs', import.meta.url).href;
  const hook = registerHooks({ resolve(name, context, next) {
    if (context.parentURL === server && name === './buyer-adapter.mjs') return { url: import.meta.url, shortCircuit: true };
    return next(name, context);
  } });
  t.after(() => hook.deregister());
  let handler;
  const run = () => handler();
  const call = await connectTools(t, createBuyerServer({ buyer: { buy: run, status: run }, directoryClient: {}, getListing: assert.fail, projectListing: assert.fail }));
  const purchaseId = 'pur_' + 't'.repeat(16);
  const result = { purchaseId }, answer = { result, isError: false };
  for (const name of ['dacs_buy', 'dacs_purchase_status']) {
    const read = () => call(name, { purchaseId });
    handler = () => answer;
    expectResult(await read(), result);
    for (const bad of [null, Object.freeze({}), { code: 'wallet_mode_required' }, { result }, { isError: false },
      { ...answer, isError: 'true' }, { ...answer, approvalUrl: 'private' }, { ...answer, [Symbol('extra')]: true },
      Object.defineProperty({ ...answer }, 'private_token', { value: 'private' }), Object.create(answer),
      { ...answer, get isError() { throw Error('private'); } }, { ...answer, get result() { throw Error('private'); } }]) {
      handler = () => bad;
      expectResult(await read(), { code: 'buyer_operation_refused' }, true);
    }
    const problem = { field: 'version', problem: 'wrong' };
    for (const row of [problem, { ...problem, [Symbol('extra')]: true },
      Object.defineProperty({ ...problem }, 'other', { value: 'extra' }),
      { ...problem, get field() { return 'version'; } }, { ...problem, get problem() { return 'wrong'; } }]) {
      const code = 'buy_input_invalid', fields = [row];
      handler = () => ({ result: { code, fields, approvalUrl: 'private' }, isError: true });
      expectResult(await read(), row === problem ? { code, fields } : { code }, true);
    }
    const code = 'purchase_wallet_blocked';
    for (const stage of ['anchor', 'payment']) for (const paying of [true, false]) {
      const details = { blockingPurchaseId: purchaseId, stage, paying };
      handler = () => { throw Object.assign(Error('private'), { code, details }); };
      expectResult(await read(), { code, message: walletBlockedText(purchaseId, stage, paying), blockingPurchaseId: purchaseId }, true);
      const message = `${walletBlockedText(purchaseId, stage, paying)} ${KEPT}`;
      handler = () => ({ result: { code, blockingPurchaseId: purchaseId, message }, isError: true });
      expectResult(await read(), { code, message: OUTWARD_REFUSALS[code] }, true);
      handler = () => { throw Object.assign(Error('private'), { code, details: { ...details, paying: 'true' } }); };
      expectResult(await read(), { code, message: OUTWARD_REFUSALS[code] }, true);
    }
  }
});
