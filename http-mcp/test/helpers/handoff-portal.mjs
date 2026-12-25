// The real portal router over a real app database, for one purchase whose approval is saved. Only the client's handoff is the
// test's: it saves the payment, the status and the event in one transaction, once, and gives the payment to that one request.
//
// Import ./lift-purchase-hold.mjs before this module.
import http from 'node:http';
import express from 'express';
import * as client from '@kynesyslabs/dacs-client';
import { createPortalRouter } from '../../src/portal/routes.mjs';
import { transaction } from '../../src/store/database.mjs';
import { PUBLIC_ORIGIN, recordingLogger } from './relay-world.mjs';

/**
 * Serves the portal routes of `order` (`id`, `token`, `payload`, `nonceFence`, `expectedNonce`) over `db` with the given
 * `relayAccess` and `signedAdmission` (null: the portal gives payments out without a grant, or refuses them with
 * `purchasesOn`, the setting of a server with SDK purchases on). With `readable` false the portal cannot read the purchase itself. `asked` runs when the client is asked, `handedOut` once its transaction is saved, and `answering` when the whole answer is ready and none of it is sent.
 * Returns `post(action, body)`, which resolves `{ status, body }`, and `close()`.
 */
export async function handoffPortal({ db, ops, accounts, order, now, relayAccess, signedAdmission, signedTransport, purchasesOn = false, readable = true, asked, handedOut, answering }) {
  const coordinates = client.createCoordinateStore({ db, now });
  const read = () => ops.get(db.prepare('SELECT account_id FROM operations WHERE id=?').get(order.id).account_id, order.id);
  const purchases = {
    portalOperation(id, token) {
      if (!readable) throw Object.assign(new Error('not configured'), { code: 'not_configured' });
      if (id !== order.id || token !== order.token) throw Object.assign(new Error('not found'), { code: 'not_found' });
      return read();
    },
    portalEvidence: () => ({ protocol: { nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment' } }),
    status: () => ({ operation: read(), history: ops.history(order.id) }),
    async prepareHandoff() {
      await asked?.();
      const operation = read(), { terms, status } = operation, { nonceFence, expectedNonce } = order;
      if (status === 'payment_handoff') return { operation, payload: null, refused: 'native_payment_already_issued' };
      transaction(db, () => {
        const { payloadHash } = coordinates.save({ operationId: order.id, kind: 'dem-transfer', network: terms.network, from: terms.buyer.wallet, nonceFence, expectedNonce,
          target: terms.seller.payee, amountOs: terms.price.amountOs, payload: order.payload });
        ops.transition(order.id, 'approved', 'payment_handoff', { data: { nonceFence, expectedNonce, payloadHash } });
      });
      await handedOut?.();
      return { operation: read(), payload: order.payload };
    },
  };
  const app = express();
  app.use((_req, res, next) => {
    const send = res.json.bind(res);
    res.json = (body) => { answering?.(body); return send(body); };
    next();
  });
  app.use(createPortalRouter({ config: { publicOrigin: PUBLIC_ORIGIN, sdkPurchases: purchasesOn ? 'on' : 'off' }, db, purchases, logger: recordingLogger(), relayAccess, requestAccount: async () => null, operations: ops, accounts,
    timeline: { record() {} }, nativeTransportFor: async () => { throw new Error('unused'); }, nativeProfile: {}, signedAdmission, signedTransport, now }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    async post(action, body = { token: order.token }) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/${order.id}/${action}`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    },
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
