// A payment refused because the purchase's Agreement CREATE record was not yet saved stays held even after the
// missing Agreement record is posted through the real journal route later: retrying the payment makes no new
// signature, no confirmation or broadcast post and no send, before and after a restart.
import { purchaseCheck } from './helpers/purchase-wallet.mjs';
import { portalEffect } from './helpers/wallet-check.mjs';
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectDriver } from './helpers/create-journal-driver.mjs';
import { openServedPage } from './helpers/served-start.mjs';
import { saveSessionEnd } from './helpers/session-end.mjs';

const [{ transaction }, { RELAY_PHASES }, { PURPOSES }, { createSignedLaneReader }, { buildNativeTransferPayload }] = await Promise.all([
  import('../src/store/database.mjs'),
  import('../src/wallet/relay-access.mjs'),
  import('../src/wallet/challenges.mjs'),
  import('../src/wallet/signed-relay-admission.mjs'),
  import(new URL('./dacs/wallet-transactions.mjs', import.meta.resolve('@kynesyslabs/dacs-client'))),
]);

const phaseOf = (body) => { const { method, phase, params } = JSON.parse(body || '{}'); return phase ?? params?.[0]?.extra ?? (method === 'saveKey' ? method : 'other'); };
const phases = (d, from = 0) => d.relayRequests.slice(from).map(({ body, status }) => [phaseOf(body), status]);
const sent = (d, type) => d.node.broadcasts.filter(({ content }) => content.type === type).length;

function handOut(d, p) {
  const { db, services: { ops, coordinates, challenges, switchOn } } = d.h.app;
  const { relayAccess, signedAdmission } = switchOn.routeInputs.portal;
  const { id } = p;
  const { terms, termsHash } = ops.get(d.accountId, id);
  const { payee } = terms.seller, { amountOs } = terms.price;
  const nonceFence = d.node.nonce, expectedNonce = nonceFence + 1;
  const payload = buildNativeTransferPayload({ from: d.address, to: payee, amountOs, nonce: expectedNonce, timestamp: Date.now(), encoding: d.h.config.demAmountEncoding });
  const { challengeId } = challenges.issue({ purpose: PURPOSES.APPROVE_PURCHASE, address: d.address, accountId: d.accountId, binding: { operation: id } });
  saveSessionEnd(db, id);
  const proof = signedAdmission.preparePaymentGrant({ operationId: id });
  const relay = transaction(db, () => {
    db.prepare('INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?)').run(`approval-${id}`, id, challengeId, d.address, termsHash, 'TEST', new Date().toISOString());
    const { payloadHash } = coordinates.save({ operationId: id, kind: 'dem-transfer', network: terms.network, from: d.address, nonceFence, expectedNonce, target: payee, amountOs, payload });
    ops.transition(id, 'agreement_pending', 'payment_handoff', { data: { nonceFence, expectedNonce, payloadHash } });
    const minted = relayAccess.mint({ operationId: id, phases: RELAY_PHASES });
    signedAdmission.grantPayment({ operationId: id, relay: minted, proof });
    return minted;
  });
  return async (session) => {
    session.setRelayAccess(relay.capability);
    const effect = portalEffect({ id, terms, termsHash }, 'payment', { payload }, purchaseCheck(d.publicOrigin, id, p.token));
    return session.request({ method: 'sendTransaction', params: [payload], effect });
  };
}

test('posting the missing Agreement record later and retrying the refused payment makes no new signature and no send', async (t) => {
  const d = await createDirectDriver(t);
  const baseFetch = globalThis.fetch;
  const w = await openServedPage(t, d);
  const p = await d.seedPurchase();
  const pageFetch = globalThis.fetch;
  let capturedPut = null;

  // Let journal reads pass, and drop the Agreement CREATE journal put at the network edge while keeping its exact request.
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/agreement-create/journal') && init?.body) {
      const parsed = JSON.parse(String(init.body));
      if (parsed.op === 'put') {
        capturedPut = { url, headers: { ...init.headers }, body: String(init.body) };
        throw new TypeError('the journal put was lost');
      }
    }
    return pageFetch(input, init);
  };

  const create = await w.click(p);
  globalThis.fetch = pageFetch;
  assert.ok(capturedPut !== null, 'the page tried to save its signed Agreement record');
  assert.equal(create.outcome, 'unknown');
  assert.deepEqual([d.claimRequests.length, d.signEvents.length], [1, 1]);
  assert.equal(sent(d, 'storageProgram'), 0);
  assert.equal(d.journalRequests.filter(({ op, status }) => op === 'put' && status === 200).length, 0);

  // The stopped CREATE keeps the node connection until its signature lease ends after 30 seconds. The payment starts then.
  await new Promise(resolve => setTimeout(resolve, 30_100));
  // Hand out and attempt the payment: refused before the wallet key is used because the Agreement record is missing, with zero signatures and sends.
  const pay = handOut(d, p);
  const beforeSign = d.signEvents.length, signsBeforePay = d.innerSignCalls.length;
  const relayFrom = d.relayRequests.length;
  const firstPay = await pay(w.session);
  assert.deepEqual([firstPay.success, sent(d, 'native')], [false, 0]);
  const asked = phases(d, relayFrom).filter(([phase]) => ['saveKey', 'confirmTx', 'broadcastTx'].includes(phase));
  assert.deepEqual(asked, [['saveKey', 403]]);
  const keyRequest = d.relayRequests.slice(relayFrom).find(({ body }) => phaseOf(body) === 'saveKey');
  assert.equal(JSON.parse(keyRequest.errorBody).error, 'relay_access_denied');
  const attempts = d.signEvents.length, signedCount = d.innerSignCalls.length;
  assert.equal(attempts - beforeSign, 1);
  assert.equal(signedCount - signsBeforePay, 0);
  assert.equal(createSignedLaneReader({ db: d.h.app.db })({ operationId: p.id, kind: 'pay' }), 'signed');
  assert.equal(Object.hasOwn(await w.api(`/portal/api/purchase/${p.id}/view`, { token: p.token }), 'paymentNotSent'), false);

  // Post the missing Agreement CREATE record through the real journal route now.
  const latePost = await baseFetch(capturedPut.url, {
    method: 'POST',
    headers: capturedPut.headers,
    body: capturedPut.body,
  });
  assert.equal(latePost.status, 200, await latePost.clone().text());
  const lateJson = await latePost.json();
  assert.equal(lateJson.stored, true);
  assert.equal(d.journalRequests.filter(({ op, status }) => op === 'put' && status === 200).length, 1);

  // Retry the payment on the open session, after a browser session reopen over the same store, and after a server restart.
  const relayBeforeRetry = d.relayRequests.length;
  const retrySame = await pay(w.session);
  assert.equal(retrySame.success, false);

  w.lock();
  globalThis.fetch = baseFetch;
  const reopenedModule = await import('../public/portal-intent/start.mjs?late-record=reopen');
  const w2 = await openServedPage(t, d, { module: reopenedModule });
  const retryReopened = await pay(w2.session);
  assert.equal(retryReopened.success, false);

  await d.h.restart();
  const retryRestarted = await pay(w2.session);
  assert.equal(retryRestarted.success, false);

  const retryPhases = phases(d, relayBeforeRetry);
  assert.equal(sent(d, 'storageProgram'), 0);
  assert.deepEqual(
    [
      d.signEvents.length, d.innerSignCalls.length,
      sent(d, 'native'),
      retryPhases.filter(([phase]) => phase === 'confirmTx' || phase === 'broadcastTx').length,
      Object.hasOwn(await w2.api(`/portal/api/purchase/${p.id}/view`, { token: p.token }), 'paymentNotSent'),
    ],
    [attempts, signedCount, 0, 0, false],
    JSON.stringify(retryPhases),
  );
});
