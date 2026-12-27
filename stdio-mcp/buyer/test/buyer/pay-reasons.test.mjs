import assert from 'node:assert/strict';
import { PAY_REASON_CODES } from '../../src/engine-pay.mjs';
import test from 'node:test';
import { SellerRefusedError } from '@kynesyslabs/dacs-client';
import { createBuyerServer } from '../../src/server.mjs';
import { SELLER_DATA_LABEL } from '../../src/seller-output.mjs';
import { connectTools, expectResult } from '../helpers/tool-client.mjs';

test('dacs_buy shows every Pay reason as a code and a cause and keeps seller text separate', async t => {
  const reasons = PAY_REASON_CODES;
  assert.ok(reasons.includes('wallet_lane_mismatch') && reasons.includes('unavailable'));
  const purchaseId = 'pur_' + 'a'.repeat(16);
  let outcome;
  const unused = assert.fail;
  const buyer = { buy: unused, status: unused, async resume() {
    if (outcome instanceof Error) throw outcome;
    return { purchaseId, outcome };
  } };
  const call = await connectTools(t, createBuyerServer({ buyer, directoryClient: { search: unused }, getListing: unused, projectListing: unused }));
  const buy = () => call('dacs_buy', { purchaseId });
  for (const code of [...reasons, 'buyer_operation_refused']) {
    outcome = { class: 'refused', code, cause: code, retry: 'none', transportInvoked: null };
    expectResult(await buy(), { purchaseId, outcome });
  }
  assert.ok(reasons.includes('seller_delegation_expiring'));
  outcome = { code: 'seller_note', cause: 'seller_note' };
  const shown = (await buy()).structuredContent.outcome;
  assert.deepEqual([shown.code.label, shown.cause.label], [SELLER_DATA_LABEL, SELLER_DATA_LABEL]);
  outcome = new SellerRefusedError('wallet_lane_mismatch', 'seller note', 409);
  expectResult(await buy(), { code: 'buyer_operation_refused' }, true);
});
