// Display and wording checks for purchase status, refusals and account lists.
import { numberUsed, supportsRetired } from './helpers/fetched-guidance.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/harness.mjs';
import { linkedUser, toolRaw } from './helpers/flows.mjs';
import { portalHarness } from './helpers/portal-auto-harness.mjs';
import { OperationError } from '@kynesyslabs/dacs-client';
import { createMcpServerFactory } from '../src/mcp/server.mjs';
import { SCOPES } from '../src/auth/scopes.mjs';
import { createAgreementCreateDelivery } from '../src/portal/agreement-create-delivery.mjs';
import { createSignedLaneReader } from '../src/wallet/signed-relay-admission.mjs';
import { shownPurchase } from '../src/sdk/unsent-agreement.mjs';
import { outcomeUnknownText, withdrawnFetchedText } from '../src/sdk/purchase-refusals.mjs';
import { purchaseArgs } from './helpers/switch-on-world.mjs';

const makeAuth = (scopes = [SCOPES.ACCOUNT_READ, SCOPES.PURCHASES_WRITE]) => ({
  http: { authInfo: { scopes, extra: { issuer: 'TEST', subject: 'TEST' } } },
});

function seedExpiredPurchase(h, user, key, { claimed = false } = {}) {
  const args = purchaseArgs(h, user, { key, jobId: `job-${key}`, at: Date.now() - 7200_000 });
  const { operation } = h.app.services.ops.createIdempotent(args);
  if (claimed) {
    const state = { ...operation.state, protocol: { ...operation.state.protocol, walletAnchorClaimed: true } };
    h.app.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), operation.id);
  }
  h.app.services.ops.transition(operation.id, operation.status, 'expired', { data: { reason: 'approval window elapsed' } });
  return operation;
}

const TERMS = {
  buyer: { wallet: `0x${'1'.repeat(64)}` }, listing: { listingId: 'TEST', version: 1, contentHash: 'x' },
  seller: { claim: 'TEST-seller', payee: `0x${'7'.repeat(64)}` }, price: { amount: '1', amountOs: '1000000000' },
  domain: { chainIdentity: null, mode: 'simulated-fixture', network: 'TEST' }, network: 'TEST', rail: 'demos-native:DEM',
  approvalExpiresAt: Date.now() + 100000,
};
const LAYERS = { transfer: 'not-observed', dacsPurchase: 'not-evidenced', service: 'not-delivered', completedCopies: 'not-exchanged', humanAcceptance: 'not-recorded' };
const jsonRes = (ok, status, data) => ({ ok, status, json: async () => data });

test('portal reloads the view once after invalid_state, and does not reload again if the reload also returns invalid_state', async () => {
  const initial = { status: 'agreement_pending', terms: TERMS, termsHash: 'TEST-h', canDecline: true, evidence: { protocol: { stage: 'agreement-signing', layers: LAYERS } } };
  const updated = { status: 'agreement_pending', terms: TERMS, termsHash: 'TEST-h', evidence: { protocol: { stage: 'agreement-signing', layers: LAYERS }, outcomeUnknown: true, next: outcomeUnknownText('TEST') } };
  let viewCalls = 0;
  const h = portalHarness(initial, null, {
    page: 'plain', auto: false,
    transport: async (path) => {
      if (path.endsWith('/view')) {
        viewCalls++;
        return jsonRes(true, 200, viewCalls === 1 ? initial : updated);
      }
      if (path.endsWith('/decline')) return jsonRes(false, 409, { error: 'invalid_state', message: 'purchase is expired' });
      throw new Error(`unexpected ${path}`);
    },
  });
  await h.start();
  await h.document.getElementById('flow').querySelectorAll('button').find((b) => b.text === 'No, end this purchase').fire('click');
  assert.equal(viewCalls, 2);
  assert.ok(h.document.getElementById('flow').text.includes(outcomeUnknownText('TEST')));

  // If the reload itself returns invalid_state, it does not reload a second time.
  let loopViews = 0;
  const loop = portalHarness(initial, null, {
    page: 'plain', auto: false,
    transport: async (path) => {
      if (path.endsWith('/view')) {
        loopViews++;
        return loopViews === 1 ? jsonRes(true, 200, initial) : jsonRes(false, 409, { error: 'invalid_state', message: 'still invalid' });
      }
      if (path.endsWith('/decline')) return jsonRes(false, 409, { error: 'invalid_state', message: 'purchase is expired' });
      throw new Error(`unexpected ${path}`);
    },
  });
  await loop.start();
  await loop.document.getElementById('flow').querySelectorAll('button').find((b) => b.text === 'No, end this purchase').fire('click');
  assert.equal(loopViews, 2, 'at most one reload per click');
});

test('cancel_wallet_handoff and get_purchase_status history show the unknown status and keep truly expired purchases as expired', async (t) => {
  const h = await startHarness();
  t.after(() => h.close());
  const user = await linkedUser(h);
  const { db, services: { ops, accounts } } = h.app;
  const accountId = accounts.walletOwner(user.wallet.address);
  const delivery = createAgreementCreateDelivery({ db, starts: { current: () => null }, gates: { purchasesOn: () => false, stopped: () => false }, signedLane: createSignedLaneReader({ db }), now: () => Date.now() });
  const unknownOp = seedExpiredPurchase(h, user, 'mcp-unknown-1', { claimed: true });
  const expiredOp = seedExpiredPurchase(h, user, 'mcp-expired-1', { claimed: false });
  const server = createMcpServerFactory({
    config: { publicOrigin: h.origin },
    services: {
      accounts: { resolveFromToken: () => ({ id: accountId }) }, ops,
      shownPurchase: (args) => shownPurchase({ ops, delivery, signedLane: createSignedLaneReader({ db }), ...args, now: () => Date.now() }),
      purchases: {
        status: (_acc, id) => ({ operation: ops.get(accountId, id), approval: null, approvalUrl: null, coordinates: null, history: ops.history(id), recoveryHeld: false }),
        portalEvidence: () => ({ protocol: { stage: 'agreement-signing', layers: LAYERS } }),
        cancel: async () => { throw new OperationError('invalid_state', 'purchase is expired'); },
      },
    },
    logger: { info() {}, error() {} },
  })();
  t.after(() => server.close());

  const auth = makeAuth();
  const cancelUnknown = await server._registeredTools.cancel_wallet_handoff.handler({ operationId: unknownOp.id }, auth);
  assert.equal(cancelUnknown.structuredContent.status, 'agreement_pending');
  assert.equal(cancelUnknown.content[0].text, `Not cancelled: ${outcomeUnknownText(unknownOp.id, true, { request: 'unreadable', chat: true })}`);
  assert.doesNotMatch(cancelUnknown.content[0].text, /expired/i);

  const cancelExpired = await server._registeredTools.cancel_wallet_handoff.handler({ operationId: expiredOp.id }, auth);
  assert.equal(cancelExpired.isError, true, 'the refusal stays a refusal');
  assert.doesNotMatch(cancelExpired.content[0].text, /It is not known whether/);

  const statusUnknown = await server._registeredTools.get_purchase_status.handler({ operationId: unknownOp.id }, auth);
  assert.equal(statusUnknown.structuredContent.status, 'agreement_pending');
  assert.ok(statusUnknown.structuredContent.history.some((e) => e.type === 'agreement_pending' && JSON.stringify(e.data).includes('approval window elapsed')));
  assert.ok(!statusUnknown.structuredContent.history.some((e) => e.type === 'expired'));
  assert.equal(ops.get(accountId, unknownOp.id).status, 'expired', 'stored row stays unchanged');
  assert.ok(ops.history(unknownOp.id).some((e) => e.type === 'expired'), 'stored history stays unchanged');

  const statusExpired = await server._registeredTools.get_purchase_status.handler({ operationId: expiredOp.id }, auth);
  assert.equal(statusExpired.structuredContent.status, 'expired');
  assert.ok(statusExpired.structuredContent.history.some((e) => e.type === 'expired'));
});

test('get_account_status with SDK purchases off tells apart unknown-outcome and truly expired purchases', async (t) => {
  const h = await startHarness();
  t.after(() => h.close());
  const user = await linkedUser(h);
  const unknownOp = seedExpiredPurchase(h, user, 'acct-unknown-1', { claimed: true });
  const expiredOp = seedExpiredPurchase(h, user, 'acct-expired-1', { claimed: false });
  const res = await toolRaw(h, user, 'get_account_status', {});
  assert.notEqual(res.isError, true);
  const byId = new Map(res.structuredContent.purchases.map((p) => [p.operationId, p.status]));
  assert.equal(byId.get(unknownOp.id), 'agreement_pending');
  assert.equal(byId.get(expiredOp.id), 'expired');
});

test('portal shows a busy-before-sign sentence only for embedded testnet-tp1 busy with null data, and keeps existing text otherwise', async () => {
  const DOMAIN = { mode: 'public-chain-read', network: 'TEST', chainIdentity: 'b'.repeat(64) };
  const PROFILE = { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network: 'TEST', chainIdentity: 'b'.repeat(64), methods: ['sendTransaction'] };
  const native = () => ({ evidence: { protocol: { stage: 'agreement-anchored', nativePayment: {} }, next: 'TEST-next' } });
  const history = () => ({ success: true, data: { lane: '["pay","TEST",7]', hash: null, records: [] } });
  const runCase = async ({ walletCode, data, walletSource = 'embedded' }) => {
    const h = portalHarness({ status: 'approved', ...native() }, async (path, _body, enrich) => {
      if (path.endsWith('/handoff')) return { ok: true, data: { ...enrich({ status: 'payment_handoff', ...native() }), payload: enrich.payment({ nonce: 7 }) } };
      if (path.endsWith('/report')) return { ok: true, data: enrich({ status: 'payment_handoff', ...native(), verification: { outcome: 'no_transaction_reported' } }) };
      return { ok: true, data: enrich({ status: 'approved', ...native() }) };
    }, { page: 'plain', auto: false, pageSdk: true, domain: DOMAIN, profile: PROFILE });
    h.context.fakeProvider.request = async ({ method }) => (method === 'readEffectHistory' ? history() : { success: false, data, error: { code: walletCode, message: `TEST ${walletCode}` } });
    if (walletSource === 'extension') h.context.fakeProvider.isDacsEmbeddedWallet = false;
    await h.start();
    await h.document.getElementById('flow').querySelectorAll('button').find((b) => b.text === 'Send payment from wallet').fire('click');
    return { buttons: h.document.getElementById('flow').querySelectorAll('button').map((b) => b.text), text: h.document.getElementById('flow').text, log: h.document.getElementById('log').text };
  };

  const busyNull = await runCase({ walletCode: 'busy', data: null });
  assert.ok(busyNull.text.includes('Your wallet was busy, so it was not asked to sign this payment. The price was not sent to the seller. Recording the order may already have cost storage and network fees. You can ask to cancel this purchase. Keep your order number: TEST.'), busyNull.text);
  assert.ok(!busyNull.buttons.includes('Send payment from wallet'), 'the page offers no second send');

  const busyWithData = await runCase({ walletCode: 'busy', data: { lane: '["pay","TEST",7]', state: 'held' } });
  assert.ok(busyWithData.text.includes('The price was not sent to the seller. Recording the order may already have cost storage and network fees. You can ask to cancel this purchase. Keep your order number: TEST.'), busyWithData.text);
  assert.ok(!busyWithData.text.includes('Your wallet was busy'), busyWithData.text);

  const rejected = await runCase({ walletCode: 'user_rejected', data: null });
  assert.ok(rejected.text.includes('The price was not sent to the seller. Recording the order may already have cost storage and network fees. You can ask to cancel this purchase. Keep your order number: TEST.'), rejected.text);

  const locked = await runCase({ walletCode: 'locked', data: null });
  assert.ok(locked.log.includes('This payment may have been sent.'), locked.log);
  assert.ok(!locked.text.includes('Your wallet was busy'), locked.text);
});

test('get_purchase_status omits the open-payment hold sentence only when cancelled with no saved coordinates', async (t) => {
  const h = await startHarness();
  t.after(() => h.close());
  const user = await linkedUser(h);
  const { services: { ops, accounts } } = h.app;
  const accountId = accounts.walletOwner(user.wallet.address);
  const mk = (key, status) => {
    const { operation } = ops.createIdempotent(purchaseArgs(h, user, { key, jobId: `job-${key}` }));
    if (status !== operation.status) ops.transition(operation.id, operation.status, status, { data: {} });
    return ops.get(accountId, operation.id);
  };
  const cancelledNoCoords = mk('n19-cancel-none', 'cancelled');
  const cancelledWithCoords = mk('n19-cancel-coords', 'cancelled');
  const openNoCoords = mk('n19-open-none', 'agreement_pending');
  const coordsById = new Map([[cancelledWithCoords.id, { expectedNonce: 1, reportedTxHash: null, verifiedAt: null, observation: null }]]);
  const server = createMcpServerFactory({
    config: { publicOrigin: h.origin },
    services: {
      accounts: { resolveFromToken: () => ({ id: accountId }) }, ops,
      purchases: {
        status: (_acc, id) => ({ operation: ops.get(accountId, id), approval: null, approvalUrl: null, coordinates: coordsById.get(id) ?? null, history: ops.history(id), recoveryHeld: true }),
        portalEvidence: () => ({ protocol: { stage: 'agreement-signing', layers: LAYERS } }),
      },
    },
    logger: { info() {}, error() {} },
  })();
  t.after(() => server.close());
  const SENTENCE = 'This purchase is on hold after a restart. A payment may still be open. Do not pay again.';
  const get = async (id) => (await server._registeredTools.get_purchase_status.handler({ operationId: id }, makeAuth())).structuredContent.next;
  assert.ok(!(await get(cancelledNoCoords.id)).includes(SENTENCE), 'cancelled with no coordinates omits the sentence');
  assert.ok((await get(cancelledWithCoords.id)).includes(SENTENCE), 'cancelled with saved coordinates keeps the sentence');
  assert.ok((await get(openNoCoords.id)).includes(SENTENCE), 'non-cancelled with no coordinates keeps the sentence');
});

test('a withdrawal after the fetch names each way out only where it is open', () => {
  const locked = 'This purchase cannot go on, and the wallet that fetched its request stays locked for it.';
  const record = ' If its order record is on the chain, cancel the purchase in the chat and check it again: that frees the wallet.';
  const number = ` ${numberUsed} this page again.`;
  const both = withdrawnFetchedText({ recordMayCome: true, provable: true });
  assert.match(both, /If its order record is on the chain, .*If the request was never recorded,/);
  assert.equal(both.includes('A check only records that the request can no longer be used and leaves the wallet locked.'), !supportsRetired);
  assert.equal(withdrawnFetchedText({ recordMayCome: false }), locked);
  assert.equal(withdrawnFetchedText({ recordMayCome: true }), locked + record);
  assert.equal(withdrawnFetchedText({ recordMayCome: false, provable: true }), locked + number);
  assert.equal(withdrawnFetchedText({ recordMayCome: true, provable: true }), locked + record + number);
  assert.equal(withdrawnFetchedText({ recordMayCome: true, provable: false }), locked + record);
});
