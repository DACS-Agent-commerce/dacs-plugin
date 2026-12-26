import test from 'node:test';
import assert from 'node:assert/strict';
import { bindTp1Profile, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createPurchaseService, OFFLINE_AGREEMENT_MODE } from '@kynesyslabs/dacs-client';
import { createNodeTransportOwner } from '@kynesyslabs/dacs-client/node-wallet';
import { createDemosPublicChainReader } from '@kynesyslabs/dacs-client/substrate/demos';
import { openDatabase, purchaseStore } from '../src/store/database.mjs';
import { createLogger } from '../src/util/log.mjs';
import { PURPOSES } from '../src/wallet/challenges.mjs';
import { TEST_FEE_LIMIT } from './helpers/fee-limits.mjs';
import { NODE_ORIGIN, tp1Node } from './helpers/switch-on-world.mjs';

test('purchase preparation logs the balance and fee read errors from the client and gives the buyer a generic answer', async t => {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const node = tp1Node();
  const owner = createNodeTransportOwner({ endpoint: `${NODE_ORIGIN}/`, transportAuthority: 'test-node', fetchImpl: node.fetch });
  t.after(() => owner.close());
  const local = owner.currentLocal(), { chainIdentity } = TP1_APPROVED_IDENTITY_RECORD;
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local,
    readAuthority: async () => ({ local, chainIdentity, provenance: 'test-node', sessionId: null, participants: [] }) });
  const chain = createDemosPublicChainReader({ rpcUrl: NODE_ORIGIN, network: 'testnet', pinnedIdentity: chainIdentity, fetchImpl: node.fetch });
  const lines = [], address = `0x${'ab'.repeat(32)}`;
  const service = createPurchaseService({
    db, store: purchaseStore, purposes: PURPOSES, config: { demAmountEncoding: 'os-string' }, chain, ...TEST_FEE_LIMIT,
    admission: { binding, currentLocal: owner.currentLocal },
    accounts: { listWallets: () => [{ address }] }, coordinates: { unresolvedForSender: () => [] },
    ops: { findByKey: () => null, createIdempotent: () => assert.fail('unexpected purchase write') },
    verifier: { verify: async () => ({ transactable: true, payee: `0x${'cd'.repeat(32)}`, price: { amountOs: '1000000000' } }) },
    protocol: { supportsMode: mode => mode === OFFLINE_AGREEMENT_MODE, prepareTerms: () => ({}) },
    logger: createLogger({ sink: line => lines.push(line) }),
  });

  for (const [balance, additionalFee, cause] of [
    ['1.5', 0, 'balance response has no exact non-negative os-string amount'],
    ['1000000000000', -1, 'network fees must be exact non-negative whole DEM amounts'],
  ]) {
    node.balanceOs = balance;
    node.fees = { networkFee: 1, rpcFee: 1, additionalFee };
    await assert.rejects(service.prepare({ accountId: 'buyer', listingId: 'listing', version: 1, seller: 'seller',
      protocol: OFFLINE_AGREEMENT_MODE, idempotencyKey: 'funds' }), error => {
      assert.equal(error.code, 'buyer_balance_unavailable');
      assert.equal(error.buyerFunding.balance, 'unknown');
      assert.doesNotMatch(error.message, /os-string|whole DEM|getAddressInfo|getNetworkParameters/);
      return true;
    });
    assert.equal(lines.length, 1);
    const line = lines.pop();
    const { level, event, kind, errorCode, message } = JSON.parse(line);
    assert.deepEqual({ level, event, kind, errorCode, message },
      { level: 'warn', event: 'buyer_funds_read_failed', kind: 'invalid', errorCode: null, message: cause });
    assert.ok(!line.toLowerCase().includes(address.slice(2)));
  }
});
