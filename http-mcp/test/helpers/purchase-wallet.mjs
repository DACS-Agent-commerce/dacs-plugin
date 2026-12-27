import assert from 'node:assert/strict';
import { portalEffect } from './wallet-check.mjs';

export function purchaseCheck(origin, id, token) {
  return async body => {
    const response = await fetch(`${origin}/portal/api/purchase/${encodeURIComponent(id)}/wallet-check`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ token, ...body }),
    });
    return { status: response.status, body: await response.json() };
  };
}

export function purchaseWallet(h, wallet, id, token) {
  const view = h.app.services.purchases.portalOperation(id, token);
  const current = () => wallet.getPublicAccount()?.address === view.terms.buyer.wallet;
  const check = purchaseCheck(h.origin, id, token);
  return {
    async sign(message, step = 'brokerSession', details = {}) {
      const { challengeId, expiresAt, agreementHash, agreementMessage, anchorMessage } = details;
      const request = step === 'approval' ? { message, challengeId, expiresAt }
        : step === 'agreement' ? { agreementHash, agreementMessage, anchorMessage } : { message };
      const effect = { ...portalEffect(view, step, request, check), approval: current };
      const result = await wallet.request({ method: 'sign', params: [message], effect });
      assert.equal(result.success, true);
      return result.data.signature;
    },
    payment: payload => portalEffect(view, 'payment', { payload }, check),
  };
}
