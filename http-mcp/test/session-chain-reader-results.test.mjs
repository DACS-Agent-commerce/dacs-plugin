import test from 'node:test';
import assert from 'node:assert/strict';
import * as receipts from '@kynesyslabs/dacs-client/dacs/sr2-receipts';
import * as nodeWallet from '@kynesyslabs/dacs-client/node-wallet';
import { purchasePathHeld } from '../src/sdk/purchase-hold.mjs';
import { admittedSessionWorld } from './helpers/admitted-session.mjs';

test('a session reader preserves the transfer source status, disposition and reason', async t => {
  let observation, source;
  // Only the session reader gets the fixture observations. The receipt reader and protocol use the original source.
  const receiptsNamespace = {
    ...receipts,
    createAuthenticatedReceiptReader: options => receipts.createAuthenticatedReceiptReader({ ...options, sourceCapability: source }),
  };
  const world = await admittedSessionWorld(t, { appOptions: { receiptsNamespace }, nodeWalletNamespace: {
    ...nodeWallet,
    async createKeylessPurchaseSource(options) {
      const result = await nodeWallet.createKeylessPurchaseSource(options);
      source = result.sourceCapability;
      return { ...result, sourceCapability: {
        ...source,
        chainReader: () => ({ ...source.chainReader(), observeTransfer: async () => observation }),
      } };
    },
  } });
  world.hooks.beforeProtocol = ({ dacsProtocol }) => {
    dacsProtocol.walletAgreement.sourceCapability = source;
    dacsProtocol.nativeAgreementPayment = source;
  };
  assert.equal(purchasePathHeld(), true);
  await world.openSession(await world.linkBuyer());
  const { chain } = world.captured.serviceOptions.at(-1);
  const hash = 'a'.repeat(64);
  for (const seen of [
    { status: 'unavailable' },
    { status: 'included', sourceDisposition: null },
    { status: 'included', reason: 'Source comparison pending.' },
  ]) {
    observation = Object.freeze(seen);
    assert.strictEqual(await chain.observeTransfer(hash), observation);
  }
  observation = Object.freeze({ status: 'included' });
  assert.deepEqual(await chain.observeTransfer(hash), { ...observation, reason: 'This read reports no comparison with a signed copy.' });
  assert.deepEqual(world.captured.walletRequests, []);
});
