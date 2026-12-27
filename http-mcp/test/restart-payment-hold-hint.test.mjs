import test from 'node:test';
import assert from 'node:assert/strict';

import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';
import { createRecoveryGate, createRecoveryReaders } from '../src/sdk/purchase-recovery.mjs';
import { recoveredPayment } from './helpers/recovered-payment-world.mjs';

const HINT = 'If the payment stopped before signing, you can ask to cancel this purchase.';

test('the held purchase omits the cancellation hint while buying is closed', async t => {
  assert.equal(purchasePathHeld(), true);
  const p = await recoveredPayment(t), copy = p.open(), { id, address: wallet } = p;
  const purchase = { accountId: 'buyer', operationId: id, wallet, effect: 'prepareHandoff' };
  const descriptor = {
    ...createRecoveryReaders({ ...copy, releaseRecord: () => ({ complete: true, delivery: null }) }),
    isNodeChangedReadback: () => true,
  };
  for (const cause of ['recovery_readback_only', 'recovery_binding_changed']) {
    const gate = createRecoveryGate({ held: new Map([[id, cause]]), descriptor });
    assert.throws(() => gate(purchase), error => {
      assert.equal(error.code, 'recovery_held');
      assert.equal(error.details?.cause, cause);
      assert.equal(error.message.includes(HINT), false);
      assert.match(error.message, /Do not start or pay it a second time/);
      return true;
    });
  }
});
