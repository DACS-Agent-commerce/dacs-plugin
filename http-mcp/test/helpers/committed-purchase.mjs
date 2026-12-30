// A purchase whose seller has committed, and stand-ins for the client's report and recheck of its payment.
import assert from 'node:assert/strict';

/** Saves the seller's commitment in `input`, the arguments of purchaseArgs, as the client does before it hands a payment out. */
export function withCommitment(input, at = Date.now()) {
  input.state.protocol.commitment = { contentHash: 'c'.repeat(64), signer: input.terms.seller.claim, committedAt: new Date(at).toISOString() };
  return input;
}

/**
 * The client's `reportWalletResult` and `protocolRecheck` over the test's own reading of the payment. `options` are the options of the
 * client service, `read({ accountId, operationId, token, txHash, attachOnly })` the test's `verifyDeal`, and `calls` gets the name and
 * the arguments of each call. As in the client a report saves the wallet's error, then the hash, and is then read back; an error
 * without a hash is saved and reads nothing. Both read the purchase through `portalOperation`, which refuses an ended link.
 */
export function paymentCalls({ ops, coordinates }, { portalOperation, read, calls = [] }) {
  const checked = (operationId, token, more = {}) => read({ accountId: portalOperation(operationId, token).accountId, operationId, token, ...more });
  return {
    async protocolRecheck(args) {
      calls.push({ name: 'protocolRecheck', args });
      return checked(args.operationId, args.token);
    },
    async reportWalletResult(args) {
      calls.push({ name: 'reportWalletResult', args });
      const { operationId, token, txHash, walletError, walletErrorCode } = args, operation = portalOperation(operationId, token);
      if (walletError) {
        ops.record(operationId, 'wallet_error', { message: walletError, ...(walletErrorCode ? { code: walletErrorCode } : {}), ...(txHash ? { hashNamed: true, txHash } : {}) });
        if (!txHash) return { operation, verification: null };
      }
      if (coordinates.get(operationId)) assert.equal(coordinates.reportHash(operationId, txHash), true, 'the client saves the reported hash first');
      if (operation.status === 'payment_handoff') ops.transition(operationId, 'payment_handoff', 'broadcast_reported');
      return checked(operationId, token, { txHash, attachOnly: true });
    },
  };
}
