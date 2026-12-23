import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBuyer} from '../../src/engine.mjs';
import {createKeystoreWalletActions} from '../../src/wallet.mjs';

test('Node 20 refuses Start, Pay and resume before state, key or wallet access', async () => {
  assert.equal(process.versions.node.split('.')[0], '20');
  const refusal = {code: 'runtime_unsupported', message: /20\.19\./};
  let accesses = 0;
  const unexpected = () => { accesses++; throw Error('unexpected access'); };
  const store = {getPurchase: unexpected, savePurchase: unexpected, listPurchases: unexpected};
  const wallet = {mode: 'simulated-fixture', start: unexpected, purchase: unexpected, buyerClaim: unexpected};
  const buyer = createBuyer({wallet, store, listing: {get: unexpected}});
  await assert.rejects(createKeystoreWalletActions({stateDir: import.meta.dirname, config: {get keystorePath() { return unexpected(); }}}), refusal);
  await assert.rejects(buyer.buy('fixture-report', unexpected), refusal);
  await assert.rejects(buyer.resume('pending-pay', unexpected), refusal);
  assert.equal(accesses, 0);
});
