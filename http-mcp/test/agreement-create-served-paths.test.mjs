// The purchase page's Start module over the app's real routes, a real wallet session and a scripted node, beyond the plain CREATE:
// a CREATE whose answer is lost or refused, the payment after a CREATE, and a Start with purchases off. The payment's handoff is
// written by this file in one transaction with the app's own capability and grant; the wallet, the relay and the reads are real.
import { purchaseCheck } from './helpers/purchase-wallet.mjs';
import { portalEffect } from './helpers/wallet-check.mjs';
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDirectDriver } from './helpers/create-journal-driver.mjs';
import { openServedPage } from './helpers/served-start.mjs';
import { saveSessionEnd } from './helpers/session-end.mjs';

const [{ loadConfig }, { transaction }, { RELAY_PHASES }, { PURPOSES }, { buildNativeTransferPayload }] = await Promise.all([import('../src/config.mjs'), import('../src/store/database.mjs'),
  import('../src/wallet/relay-access.mjs'), import('../src/wallet/challenges.mjs'), import(new URL('./dacs/wallet-transactions.mjs', import.meta.resolve('@kynesyslabs/dacs-client')))]);
const phaseOf = (body) => { const { method, phase, params } = JSON.parse(body || '{}'); return phase ?? params?.[0]?.extra ?? (method === 'saveKey' ? method : 'other'); };
const phases = (d, from = 0) => d.relayRequests.slice(from).map(({ body, status }) => [phaseOf(body), status]);
const anotherJob = (p) => ({ jobId: p.input.view.terms.protocol.jobId.replace(/.$/, (last) => (last === '0' ? '1' : '0')) });
const sent = (d, type) => d.node.broadcasts.filter(({ content }) => content.type === type).length;

test('a CREATE the relay refuses or whose send has no answer is reported once as unknown, and a later click only reads', async (t) => {
  const refused = () => ({ status: 403, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'relay_access_denied', message: 'relay access denied' }) });
  const lost = () => ({ status: 502, headers: { 'content-type': 'application/json' }, body: '{}' });
  const cases = { 'the confirmation is refused': { phase: 'confirmTx', answer: async () => refused(), broadcasts: 0 },
    'the answer to the broadcast is lost': { phase: 'broadcastTx', answer: async (forward) => { await forward(); return lost(); }, broadcasts: 1 } };
  for (const [name, { phase, answer, broadcasts }] of Object.entries(cases)) await t.test(name, async (t) => {
    const d = await createDirectDriver(t, { relayAnswer: ({ text }, forward) => (phaseOf(text) === phase ? answer(forward) : forward()) });
    const w = await openServedPage(t, d), p = await d.seedPurchase(), result = await w.click(p);
    assert.deepEqual([result.kind, result.outcome, result.code, result.view.id], ['create', 'unknown', 'outcome_unknown', p.id]);
    assert.deepEqual([d.signEvents.length, d.node.broadcasts.length], [1, broadcasts]);
    const reports = d.purchaseRequests.filter(({ path }) => path.endsWith('/agreement-create/result'));
    assert.deepEqual(reports.map(({ status, body }) => [status, JSON.parse(body).state]), [[200, 'unknown']]);
    const again = await w.click(p);
    assert.deepEqual([again.outcome, again.code], ['readback_only', 'claim_already_made']);
    assert.deepEqual([d.signEvents.length, d.node.broadcasts.length, d.claimRequests.length], [1, broadcasts, 1]);
  });
});

/** Stands in for the client's payment step: saves the approved payment of `p` with the app's own capability and grant. */
function handOut(d, p) {
  const { db, services: { ops, coordinates, challenges, switchOn } } = d.h.app, { relayAccess, signedAdmission } = switchOn.routeInputs.portal, { id } = p;
  const { terms, termsHash } = ops.get(d.accountId, id), { payee } = terms.seller, { amountOs } = terms.price, nonceFence = d.node.nonce, expectedNonce = nonceFence + 1;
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

test('a payment is sent once after the page saved its Agreement record, and without that record it is refused and never sent', async (t) => {
  for (const kept of [true, false]) await t.test(kept ? 'with the record' : 'without the record', async (t) => {
    const d = await createDirectDriver(t), w = await openServedPage(t, d), p = await d.seedPurchase(), pageFetch = globalThis.fetch;
    // Without the record: every request of the page's journal is lost on its way, so the CREATE stops and is not sent.
    if (!kept) globalThis.fetch = async (input, init) => {
      if (String(input).endsWith('/agreement-create/journal')) throw new TypeError('the request is lost');
      return pageFetch(input, init);
    };
    const create = await w.click(p);
    globalThis.fetch = pageFetch;
    assert.deepEqual([create.outcome === 'submitted', sent(d, 'storageProgram')], [kept, kept ? 1 : 0], JSON.stringify([create.outcome, create.code]));
    assert.equal(d.journalRequests.filter(({ op, status }) => op === 'put' && status === 200).length > 0, kept, 'the page alone saves the record');

    // The server reads the CREATE back before it hands a payment out.
    const { signedTransport } = d.h.app.services.switchOn.routeInputs.portal;
    for (const { hash } of d.node.broadcasts) assert.equal((await signedTransport.binding({ phase: 'readback', address: d.address, hash })).disposition, 'included');
    const beforeSign = d.signEvents.length;
    const pay = handOut(d, p), before = d.innerSignCalls.length, from = d.relayRequests.length, answer = await pay(w.session);
    assert.deepEqual([answer.success, sent(d, 'native')], [kept, kept ? 1 : 0], JSON.stringify([answer.error, phases(d, from)]));
    // Without the record the server refuses before the wallet key is used, so nothing is signed.
    const asked = phases(d, from).filter(([phase]) => ['saveKey', 'confirmTx', 'broadcastTx'].includes(phase));
    assert.deepEqual(asked, kept ? [['saveKey', 200], ['confirmTx', 200], ['broadcastTx', 200]] : [['saveKey', 403]]);
    // Demos.sign starts in either case. Only the successful save reaches the key.
    const attempts = d.signEvents.length, signed = d.innerSignCalls.length;
    assert.equal(attempts - beforeSign, 1);
    assert.equal(signed - before, kept ? 1 : 0);
    if (kept) return;

    // The permission was asked for: the page's read does not say that nothing was paid, and asking again signs and sends nothing.
    assert.equal(Object.hasOwn(await w.api(`/portal/api/purchase/${p.id}/view`, { token: p.token }), 'paymentNotSent'), false);
    assert.equal((await pay(w.session)).success, false);
    await d.h.restart();
    assert.equal((await pay(w.session)).success, false);
    assert.equal(d.signEvents.length, attempts);
    assert.deepEqual([d.innerSignCalls.length, sent(d, 'native'), phases(d, from).filter(([phase]) => phase === 'confirmTx' || phase === 'broadcastTx').length], [signed, 0, 0]);
  });
});

test('createClaim requires the saved Agreement signature before the wallet is asked', async (t) => {
  const d = await createDirectDriver(t), requests = [];
  const w = await openServedPage(t, d, { onSession: session => ({ ...session, request(input, options) {
    if (input.method !== 'readEffectHistory') requests.push(input.method);
    return session.request(input, options);
  } }) });
  const p = await d.seedPurchase(), { db, services: { ops } } = d.h.app;
  const { state } = ops.get(d.accountId, p.id);
  assert.ok(state.protocol.signatures?.agreement);
  delete state.protocol.signatures.agreement;
  db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), p.id);
  await assert.rejects(w.click(p), { code: 'invalid_state', notAsked: true });
  const checks = d.purchaseRequests.filter(({ path }) => path.endsWith('/wallet-check'));
  assert.deepEqual(checks.map(({ body, answer }) => [JSON.parse(body).signature.step, JSON.parse(answer).error]), [['createClaim', 'invalid_state']]);
  assert.deepEqual(requests, []);
  assert.deepEqual(d.relayRequests.map(({ path }) => path), ['/portal/api/devnet-native-wallet-profile']);
  assert.deepEqual([d.innerSignCalls.length, d.signEvents.length, d.claimRequests.length, d.journalRequests.length, d.node.broadcasts.length], [0, 0, 0, 0, 0]);
  assert.equal(d.ports.delivery.forOperation(p.id).state, 'issued');
});

test('with purchases off a Start from an open page is refused, and the wallet is asked and signs nothing', async (t) => {
  const d = await createDirectDriver(t), w = await openServedPage(t, d), p = await d.seedPurchase(), on = await d.seedPurchase(anotherJob(p));
  const rows = () => JSON.stringify(['operations', 'operation_events', 'agreement_create_deliveries', 'agreement_create_events', 'signed_relay_grants']
    .map((table) => [table, d.h.app.db.prepare(`SELECT * FROM ${table}`).all()]));
  // The configuration that the product loads when neither switch is set.
  const plain = loadConfig({ DACS_PUBLIC_ORIGIN: d.publicOrigin, DACS_OAUTH_COOKIE_KEYS: d.h.config.cookieKeys.join(','), DACS_DATA_DIR: d.h.config.dataDir, DACS_ALLOWED_REDIRECT_ORIGINS: d.h.config.allowedRedirectOrigins.join(',') });
  assert.equal(plain.sdkPurchases, 'off');
  const asked = () => [w.dialogs.length, d.signEvents.length, d.innerSignCalls.length, d.relayRequests.length, d.node.reads.length, d.journalRequests.length];
  assert.equal((await w.click(on)).outcome, 'submitted', 'with purchases on the same click starts');
  assert.equal(w.dialogs.length, 1);
  const before = rows();
  for (const [intent, status, error] of [[undefined, 404, undefined], ['on', 503, 'not_configured']]) {
    Object.assign(d.settings, { sdkPurchases: plain.sdkPurchases, embeddedWallet: plain.embeddedWallet });
    await d.h.restart({ env: { DACS_INTENT_APPROVAL: intent } });
    assert.equal(d.h.config.intentApproval, intent ?? plain.intentApproval);
    const seen = asked(), from = d.purchaseRequests.length;
    await assert.rejects(w.click(p, { answers: null }));
    const posts = d.purchaseRequests.slice(from);
    assert.deepEqual(posts.map(({ path, status: answered }) => [path, answered]), [[`/portal/api/purchase/${p.id}/intent/start`, status]]);
    if (error) assert.equal(JSON.parse(posts[0].answer).error, error);
    assert.deepEqual(asked(), seen);
    assert.equal(rows(), before);
    await assert.rejects(w.api(`/portal/api/purchase/${p.id}/view`, { token: p.token }), 'the purchase is not read either');
  }
});
