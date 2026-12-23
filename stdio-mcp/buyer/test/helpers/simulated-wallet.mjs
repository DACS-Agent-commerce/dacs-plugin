// A wallet for tests that signs and spends nothing. Nothing under buyer/src imports this file.
import {NETWORK} from '../../src/adapters.mjs';

/** Return simulated actions that record calls without signing or spending. */
export function createOfflineWallet() {
  const calls = [];
  return {mode: 'simulated-fixture', calls,
    // Approval 1 (Start): nothing is signed or anchored; every write is simulated.
    async start(intent, purchaseId) {
      calls.push(structuredClone({intent, purchaseId, step: 'start'}));
      const simulated = {signature: null, state: 'simulated'};
      return {kind: 'purchase-start', purchaseId,
        writes: {delegation: {...simulated}, identityPresentation: {...simulated}, agreementSignature: {...simulated},
          agreementAnchor: {transactionHash: null, state: 'simulated'}},
        actualFeeOs: '0', reservedMaximumOs: '0'};
    },
    async purchase(terms, purchaseId) {
      calls.push(structuredClone({terms, purchaseId, step: 'purchase'}));
      return {kind: 'simulated-receipt', purchaseId, walletCall: calls.length,
        network: NETWORK, amount: terms.price.amount, currency: 'DEM',
        actualSpendOs: '0', transactionHash: null, chainSettlement: 'not-performed',
        delivery: 'not-verified', dacsJobId: null};
    }};
}
