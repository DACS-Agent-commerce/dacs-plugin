// What a buyer's approval leaves in the browser, made for tests with the client's own approval text and the shipped page module.
import { purchaseApprovalChallengeText } from '@kynesyslabs/dacs-client';
import { approvedPayment, createApprovedPayments } from '../../public/portal/approved-payment.mjs';

/** What the page tells the buyer after the reason, each time it does not ask the wallet for a payment. */
export const CHECK_STATUS = 'Your wallet was not asked for the payment this time. A payment for this purchase may already have been sent. Do not buy it again. '
  + 'Check the purchase status in ChatGPT. Also look in your wallet\'s history for this payment; if it is there, keep its transaction hash. '
  + 'Start a new purchase only if the purchase status tells you to.';

/** Returns the text a wallet signs to approve these terms. */
export function approvalMessage({ id, terms, termsHash, address }) {
  return purchaseApprovalChallengeText({ origin: 'http://127.0.0.1:8080', purpose: 'purchase-approval', address,
    binding: { operation: id, 'terms-hash': termsHash, network: terms.network, 'network-identity': `genesis ${terms.domain.chainIdentity}`, rail: terms.rail,
      payee: terms.seller.payee, amount: `${terms.price.amount} DEM`, 'amount-os': terms.price.amountOs, account: 'TEST-account' },
    nonce: 'TEST-nonce', issuedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-01T00:05:00.000Z' });
}

/** Saves the record that the approval step saves for these terms. */
export function saveApproval({ storage, id, terms, termsHash, address }) {
  const record = approvedPayment({ id, terms, termsHash, address, message: approvalMessage({ id, terms, termsHash, address }) });
  createApprovedPayments(() => storage).save(id, record);
}

/** Returns the native payment for these terms, as the server hands it out. */
export function matchingPayment(terms, address, { nonce = 1 } = {}) {
  const to = terms.seller.payee, amount = terms.price.amountOs;
  return { content: { type: 'native', from: address, to, amount, nonce, data: ['native', { nativeOperation: 'send', args: [to, amount] }] },
    signature: null, hash: '', status: '', blockNumber: null };
}
