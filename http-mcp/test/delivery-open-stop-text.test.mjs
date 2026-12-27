// Delivery-open wording on the portal view and chat tool under stop file and saved pause states.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

const { createStopGuard } = await import('../src/stop-guard.mjs');
const { createAgreementCreateDelivery } = await import('../src/portal/agreement-create-delivery.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { shownPurchase } = await import('../src/sdk/unsent-agreement.mjs');
const { SCOPES } = await import('../src/auth/scopes.mjs');
const { purchaseArgs } = await import('./helpers/switch-on-world.mjs');
const { startHarness } = await import('./helpers/harness.mjs');
const { linkedUser } = await import('./helpers/flows.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createMcpServerFactory } = await import('../src/mcp/server.mjs');
const { deliveryOpenText } = await import('../src/sdk/purchase-refusals.mjs');

const LAYERS = { transfer: 'not-observed', dacsPurchase: 'not-evidenced', service: 'not-delivered', completedCopies: 'not-exchanged', humanAcceptance: 'not-recorded' };
const auth = { http: { authInfo: { scopes: [SCOPES.ACCOUNT_READ, SCOPES.PURCHASES_WRITE], extra: { issuer: 'TEST', subject: 'TEST' } } } };

test('deliveryOpenText reflects stop file and saved pause on portal view and chat without extra stop-file reads', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-stop-txt-'));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const h = await startHarness();
  t.after(() => h.close());
  const user = await linkedUser(h);
  const { db, services: { ops, accounts } } = h.app;
  const accountId = accounts.walletOwner(user.wallet.address);
  const { operation, handoffToken } = ops.createIdempotent(purchaseArgs(h, user, { key: 'delivery-stop-txt', jobId: 'job-dst' }));
  db.prepare('UPDATE operations SET status = ?, state = ? WHERE id = ?').run('settled_verified', JSON.stringify({ protocol: { stage: 'service-delivered' } }), operation.id);

  let stopPresent = false, stopReads = 0;
  const stopGuard = createStopGuard({ stopped: () => { stopReads++; return stopPresent; }, db, dataDir: dir, now: () => Date.now() });
  const delivery = createAgreementCreateDelivery({ db, starts: { current: () => null }, gates: { purchasesOn: () => false, stopped: () => false }, signedLane: createSignedLaneReader({ db }), now: () => Date.now() });
  const shownFn = (args) => shownPurchase({ ops, delivery, signedLane: createSignedLaneReader({ db }), ...args, now: () => Date.now() });
  const purchases = {
    portalOperation: (id, tok) => { assert.equal(tok, handoffToken); return ops.get(accountId, id); },
    status: (_acc, id) => ({ operation: ops.get(accountId, id), approval: null, approvalUrl: null, coordinates: null, history: ops.history(id), recoveryHeld: false }),
    portalEvidence: () => ({ protocol: { stage: 'service-delivered', layers: LAYERS } }),
  };

  const router = createPortalRouter({
    config: { publicOrigin: h.origin }, db, stopGuard, shownPurchase: shownFn, purchases,
    logger: { info() {}, warn() {}, error() {} }, timeline: { record() {} }, operations: ops, accounts,
    requestAccount: async () => null, now: () => Date.now(),
  });
  const httpServer = http.createServer(express().use(router));
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { httpServer.close(r); httpServer.closeAllConnections(); }));
  const mcpServer = createMcpServerFactory({
    config: { publicOrigin: h.origin },
    services: { accounts: { resolveFromToken: () => ({ id: accountId }) }, ops, stopGuard, shownPurchase: shownFn, purchases },
    logger: { info() {}, error() {} },
  })();
  t.after(() => mcpServer.close());

  const readView = async () => {
    stopReads = 0;
    const res = await fetch(`http://127.0.0.1:${httpServer.address().port}/portal/api/purchase/${operation.id}/view`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: handoffToken }),
    }).then((r) => r.json());
    return { next: res.evidence.protocol.next, reads: stopReads };
  };
  const readChat = async () => {
    stopReads = 0;
    const res = await mcpServer._registeredTools.get_purchase_status.handler({ operationId: operation.id }, auth);
    return { next: res.structuredContent.next, reads: stopReads };
  };

  // Ordinary case: no stop file, no saved pause.
  const plainView = await readView();
  const plainChat = await readChat();
  assert.equal(plainView.next, `Paid: one node shows your payment on the chain. The delivery is still open. Do not pay again. Keep your order number: ${operation.id}. Check again on this page to read the delivery status. A check may resume delivery only while this server can still report your payment to the seller. If that access has ended, the seller must finish the delivery.`);
  assert.equal(plainChat.next, `Paid: one node shows your payment on the chain. The delivery is still open. Do not pay again. Keep your order number: ${operation.id}. Check again on the purchase page to read the delivery status. A check may resume delivery only while this server can still report your payment to the seller. If that access has ended, the seller must finish the delivery.`);
  assert.ok(plainView.reads <= 1 && plainChat.reads <= 1);

  // Stop file present (saves no pause here).
  stopPresent = true;
  const stoppedView = await readView();
  const stoppedChat = await readChat();
  assert.equal(stoppedView.next, `Paid: one node shows your payment on the chain. The delivery is still open. Do not pay again. Keep your order number: ${operation.id}. This server has paused deliveries.`);
  assert.equal(stoppedChat.next, stoppedView.next);
  assert.equal(stoppedView.reads, 1);
  assert.equal(stoppedChat.reads, 1);

  // Stop file gone, saved pause still present.
  stopGuard.commitObservation({ operationId: operation.id, route: 'protocol/recheck', cause: 'stopped' });
  stopPresent = false;
  const pausedView = await readView();
  const pausedChat = await readChat();
  assert.equal(pausedView.next, `Paid: one node shows your payment on the chain. The delivery is still open. Do not pay again. Keep your order number: ${operation.id}. Deliveries are paused for this purchase. Use “Re-check DACS steps” on this page to read the delivery status. A check may resume delivery only while this server can still report your payment to the seller. If that access has ended, the seller must finish the delivery.`);
  assert.equal(pausedChat.next, `Paid: one node shows your payment on the chain. The delivery is still open. Do not pay again. Keep your order number: ${operation.id}. Deliveries are paused for this purchase. Use “Re-check DACS steps” on the purchase page to read the delivery status. A check may resume delivery only while this server can still report your payment to the seller. If that access has ended, the seller must finish the delivery.`);
  assert.equal(pausedView.reads, 1);
  assert.equal(pausedChat.reads, 1);

  // Held path keeps its existing text.
  assert.equal(deliveryOpenText(operation.id, { held: true, stopped: true, paused: true }), `Paid: one node shows your payment on the chain. The delivery is still open. Do not pay again. Keep your order number: ${operation.id}. This server has paused deliveries.`);
});
