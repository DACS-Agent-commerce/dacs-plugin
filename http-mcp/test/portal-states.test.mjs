// Regressions for the source-blind functional findings F1-F10 (2026-10-01
// 15:14 UTC): truthful evidence labels, validation, link states, status text,
// eligibility fields, saved coordinates, receipts, pre-signature re-checks and
// full seller review data. SIMULATED fixture chain/directory/wallet.
import { unsignedAgreement } from './helpers/unsigned-agreement.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHarness } from './helpers/harness.mjs';
import { verifiedListingWorld } from './helpers/purchase-hold-world.mjs';
import { linkedUser, tool, toolRaw, portal, seedSellerListing, approvePurchase, reportPurchase, tokenFrom } from './helpers/flows.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { linkProofCode, linkToken } from '../src/portal/routes.mjs';
import { linkSession } from './helpers/wallet-link.mjs';
import { OperationError } from '../src/operations.mjs';
import { purchasePhase, signatureKind } from '../src/portal/purchase-auto-advance.mjs';
import { START_ANNOUNCEMENT, createIntentGate } from '../public/portal-intent/gate.mjs';
import { runStart } from '../public/portal-intent/start-flow.mjs';
import { createApprovalController } from '../public/portal/embedded-wallet/approval.mjs';
import { boundedJson } from '../public/portal/embedded-wallet/bounded-http.mjs';
import { sellerTextLine } from '../public/portal/seller-text.mjs';
import { checkSellerSessionDelegation, sameWireProfile, TP1_IDENTITY_RECORD } from '../public/portal/seller-session-delegation.mjs';
import { Node, fakeDocument, flush } from './helpers/portal-auto-dom.mjs';
import { portalHarness } from './helpers/portal-auto-harness.mjs';
import { purchaseOperation, purchaseService, startPortal } from './helpers/portal-world.mjs';
import { makeStagedFixture } from './helpers/start-staged-tp1-world.mjs';
import { readFileSync } from 'node:fs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { startChainFixture } from './fixtures/chain-server.mjs';
import { startDirectoryFixture } from './fixtures/directory-server.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { assertShippedForm, enabledConfig, recorderNamespace, startEnabledRpcFixture } from './helpers/enabled-rpc.mjs';
import { cleanupStack } from './helpers/overnight-acceptance-browser.mjs';
import { accountOf, capturedClient, postJson } from './helpers/switch-on-world.mjs';
import { fixtureVerifier } from './helpers/admitted-session.mjs';
import { linkAccount } from './helpers/oauth.mjs';

assertShippedForm();

let h;
let seller;
let n = 0;
const key = (l) => `fx-${l}-${++n}-${Date.now()}`;
before(async () => {
  h = await startHarness();
  seller = createEphemeralWallet();
  seedSellerListing(h, seller, { listingId: 'fx-report', price: '3' });
});
after(async () => h.close());
const coords = (listingId = 'fx-report') => ({ listingId, version: 1, seller: seller.claim });

test('portal shell is byte-identical while off and advertises report rendering only when enabled', async (t) => {
  const page = readFileSync(new URL('../public/portal/index.html', import.meta.url), 'utf8');
  assert.equal(await fetch(`${h.origin}/portal/purchase/TEST`).then((r) => r.text()), page);
  const on = await startHarness({ env: { DACS_SHOWCASE_REPORT_VIEW: '1' } }); t.after(() => on.close());
  assert.equal(await fetch(`${on.origin}/portal/purchase/TEST`).then((r) => r.text()), page.replace('<body>', '<body data-showcase-report-view="1">'));
  const asset = await fetch(`${on.origin}/portal/assets/purchased-report.mjs`);
  assert.equal(asset.status, 200);
  assert.match(await asset.text(), /export function renderPurchasedReport/);
});

test('F1/F8: purchase portal views carry recorded evidence and a real receipt', async () => {
  const u = await linkedUser(h);
  const p = await tool(h, u, 'prepare_purchase', { ...coords(), idempotencyKey: key('receipt') });
  const before = await portal(h, `/portal/api/purchase/${p.operationId}/view`, { token: tokenFrom(p.approvalUrl) });
  assert.equal(before.evidence.listingMode, 'simulated-fixture');
  assert.equal(before.evidence.simulated, true);
  assert.equal(before.evidence.receipt, null);
  const { approved, token } = await approvePurchase(h, p.operationId, p.approvalUrl, u.wallet);
  const hash = h.chain.walletBroadcast(approved.payload);
  const settled = await reportPurchase(h, p.operationId, token, { txHash: hash });
  assert.equal(settled.status, 'settled_verified');
  assert.equal(settled.evidence.receipt.txHash, hash);
  assert.equal(settled.evidence.receipt.chainMode, 'simulated-fixture');
  assert.equal(settled.evidence.receipt.amountOs, '3000000000');
  assert.ok(Number.isInteger(settled.evidence.receipt.blockNumber));
  assert.match(settled.evidence.next, /SIMULATED/);
  assert.equal(settled.evidence.actionable, false);
});

test('F4: replays of non-actionable purchases never re-invite approval or payment', async () => {
  const u = await linkedUser(h);
  const k = key('replay-cancel');
  const p = await tool(h, u, 'prepare_purchase', { ...coords(), idempotencyKey: k });
  assert.equal((await tool(h, u, 'cancel_wallet_handoff', { operationId: p.operationId })).status, 'cancelled');
  const replay = await toolRaw(h, u, 'prepare_purchase', { ...coords(), idempotencyKey: k });
  assert.equal(replay.structuredContent.status, 'cancelled');
  assert.equal(replay.structuredContent.approvalUrl, null);
  assert.doesNotMatch(replay.content[0].text, /Prepared|not approved|Approve/i);
  assert.match(replay.content[0].text, /Existing purchase .* is cancelled/);

  const k2 = key('replay-reported');
  const q = await tool(h, u, 'prepare_purchase', { ...coords(), idempotencyKey: k2 });
  const { approved, token } = await approvePurchase(h, q.operationId, q.approvalUrl, u.wallet);
  const hash = h.chain.walletBroadcast(approved.payload);
  h.chain.faults.pendingHashes.add(hash);
  assert.equal((await reportPurchase(h, q.operationId, token, { txHash: hash })).status, 'broadcast_reported');
  const replay2 = await toolRaw(h, u, 'prepare_purchase', { ...coords(), idempotencyKey: k2 });
  assert.equal(replay2.structuredContent.status, 'broadcast_reported');
  assert.equal(replay2.structuredContent.approvalUrl, null);
  assert.doesNotMatch(replay2.content[0].text, /Approve in your wallet/);
  assert.equal((await tool(h, u, 'get_purchase_status', { operationId: q.operationId })).approvalUrl, null);
  h.chain.faults.pendingHashes.delete(hash);
  assert.equal((await tool(h, u, 'verify_deal', { operationId: q.operationId })).status, 'settled_verified');
});

test('F5: application eligibility is explicit and separate from the SDK reader disposition', async (t) => {
  const { h, node, listing: control } = await verifiedListingWorld(t);
  const other = createEphemeralWallet();
  const { listing, locator } = seedSellerListing(h, other, { listingId: 'fx-foreign-owner' });
  node.programs.set(locator, { data: listing, owner: createEphemeralWallet().address });
  const v = await toolRaw(h, null, 'get_listing', { listingId: 'fx-foreign-owner', version: 1, seller: other.claim });
  const out = v.structuredContent;
  assert.equal(out.transactable, false);
  assert.equal(out.eligibility, 'not-transactable');
  assert.equal(out.standardReaderInput, 'chain-readback');
  assert.ok(out.checks.find((c) => c.name === 'chain-anchor-owner-is-seller' && !c.ok));
  assert.match(v.content[0].text, /^Not transactable: .*is not purchase eligibility/);
  const ok = (await toolRaw(h, null, 'get_listing', control)).structuredContent;
  assert.equal(ok.eligibility, 'transactable');
  assert.equal(ok.disposition, 'verified');
});

test('F9: a price change before approval returns terms_changed without issuing a challenge', async () => {
  const u = await linkedUser(h);
  const { listing, locator } = seedSellerListing(h, seller, { listingId: 'fx-volatile', price: '2' });
  const p = await tool(h, u, 'prepare_purchase', { ...coords('fx-volatile'), idempotencyKey: key('preflight') });
  h.chain.faults.alterStorage.set(locator, { ...listing, pricing: { kind: 'fixed', price: { amount: '20', currency: 'DEM' } } });
  const token = tokenFrom(p.approvalUrl);
  const c = await portal(h, `/portal/api/purchase/${p.operationId}/challenge`, { token, address: u.wallet.address });
  assert.equal(c.error, 'terms_changed');
  assert.equal(c.challengeId, undefined);
  assert.equal(h.app.db.prepare("SELECT COUNT(*) AS c FROM challenges WHERE purpose = 'approve-purchase' AND binding LIKE ?").get(`%${p.operationId}%`).c, 0);
  assert.equal((await portal(h, `/portal/api/purchase/${p.operationId}/view`, { token })).status, 'terms_changed');
  h.chain.faults.alterStorage.delete(locator);
  // Unavailability during the preflight changes nothing and signs nothing.
  const q = await tool(h, u, 'prepare_purchase', { ...coords(), idempotencyKey: key('preflight-down') });
  h.chain.faults.unavailable = true;
  try {
    const d = await portal(h, `/portal/api/purchase/${q.operationId}/challenge`, { token: tokenFrom(q.approvalUrl), address: u.wallet.address });
    assert.equal(d.error, 'listing_recheck_unavailable');
  } finally {
    h.chain.faults.unavailable = false;
  }
  assert.equal((await portal(h, `/portal/api/purchase/${q.operationId}/view`, { token: tokenFrom(q.approvalUrl) })).status, 'awaiting_approval');
});

const UNKNOWN = 'Payment status: unknown. Do not pay again.', CANCEL = ' You can ask to cancel; the cancel checks the wallet once more.';
// The portal router over a stand-in purchase service whose active methods answer `answers`.
async function portalOver(t, answers) {
  const p = await startPortal({ db: h.app.db, purchases: purchaseService({ answers }).service });
  t.after(() => p.close());
  return p;
}
const flowOf = page => page.document.getElementById('flow');

test("each new purchase refusal has a fixed text with the next step in the tool and on the page, and an unknown code keeps the client's message", async t => {
  const refuse = code => () => { throw new OperationError(code, `TEST the client's own words for ${code}`); };
  for (const [code, step] of [['write-fee-cap', /Nothing was offered for signing by this step\. Try again when the network fee is lower\.$/],
    ['payment_recovery_uncertain', /Do not pay again\. Check again later\.$/], ['a_code_of_a_later_client', /^TEST the client's own words for a_code_of_a_later_client$/]]) {
    const { body } = await (await portalOver(t, { prepareHandoff: refuse(code) })).post('handoff');
    assert.equal(body.error, code);
    assert.match(body.message, step);
  }
});

test('the payment answer carries the limit that the client gave, and an answer without one carries none', async t => {
  const operation = purchaseOperation(), payload = { TEST: 'payment' }, limit = { paymentFeeCeilingOs: '8500000000' };
  for (const [answer, expected] of [[{ payload, ...limit }, [payload, limit.paymentFeeCeilingOs]], [{ payload }, [payload, undefined]], [limit, [undefined, undefined]]]) {
    const { body } = await (await portalOver(t, { prepareHandoff: { operation, ...answer } })).post('handoff');
    assert.deepEqual([body.payload, body.paymentFeeCeilingOs], expected);
    assert.equal(Object.hasOwn(body, 'paymentFeeCeilingOs'), expected[1] !== undefined);
  }
});

test('the payment page shows an unproven payment as unknown and says not to pay again', async t => {
  for (const [status, text] of [['payment_handoff', UNKNOWN + CANCEL], ['broadcast_reported', UNKNOWN], ['payment_uncertain', UNKNOWN + CANCEL]]) {
    const operation = purchaseOperation('op-relay', status), told = outcome => ({ operation, verification: { outcome } });
    const p = await portalOver(t, { protocolRecheck: told('no_transaction_reported'), reportWalletResult: told('hash_required') });
    assert.equal((await p.post('protocol/recheck')).body.paymentStatus, text);
    const reported = (await p.post('report', { txHash: 'a'.repeat(64) })).body;
    assert.deepEqual([reported.paymentStatus, reported.verification], [text, { outcome: 'hash_required' }]);
    const silent = await portalOver(t, { protocolRecheck: { operation, verification: null }, reportWalletResult: { operation, verification: null } });
    for (const route of ['protocol/recheck', 'report']) assert.ok(!Object.hasOwn((await silent.post(route)).body, 'paymentStatus'), route);

    const page = portalHarness({ status, verification: { outcome: 'hash_required' }, paymentStatus: text, evidence: {} }, null, { auto: false });
    await page.start();
    assert.ok(flowOf(page).text.includes(text), flowOf(page).text);
    assert.doesNotMatch(flowOf(page).text, /hash_required/);
  }
  const verified = portalHarness({ status: 'payment_mismatch', verification: { outcome: 'verified' }, evidence: {} }, null, { auto: false });
  await verified.start();
  assert.match(flowOf(verified).text, /Verification: verified/);

  const paying = portalHarness({ status: 'approved', evidence: {} }, async (path, _body, enrich) => ({ ok: true, data: enrich(path.endsWith('/handoff') ? { status: 'payment_handoff', payload: enrich.payment(), evidence: {} }
    : { status: 'payment_uncertain', verification: { outcome: 'hash_required' }, paymentStatus: UNKNOWN + CANCEL, evidence: {} }) }), { auto: false });
  await paying.start();
  await flowOf(paying).querySelectorAll('button').find(button => button.text.startsWith('Send payment from wallet')).fire('click');
  const log = paying.document.getElementById('log').text;
  assert.ok(log.includes(`Wallet result reported. ${UNKNOWN}`), log);
  assert.doesNotMatch(log, /hash_required/);
});

const OVER = 'The time to approve this purchase is over. It is not known whether your wallet signed or sent something for it. Do not start or pay it a second time. Keep your order number: TEST.';
const agreementPending = { ...unsignedAgreement(), canDecline: true, autoAdvance: { requiresSignature: true } };
// The view that the server sends once the time is over and nobody knows what the wallet did.
const overView = (view) => {
  const shown = { ...view, autoAdvance: { requiresSignature: false }, evidence: { ...view.evidence, outcomeUnknown: true, next: OVER } };
  delete shown.canDecline;
  return shown;
};

test('a purchase that ran out with an unclear payment shows its own text beside the payment warning, and neither replaces the other', async () => {
  for (const auto of [false, true]) for (const status of ['agreement_pending', 'awaiting_approval']) {
    const page = portalHarness({ ...overView(agreementPending), status, paymentStatus: UNKNOWN + CANCEL }, null, { auto });
    await page.start();
    const alerts = flowOf(page).querySelectorAll('p').filter(node => [OVER, UNKNOWN + CANCEL].includes(node.text)).map(node => node.text);
    assert.deepEqual(alerts, [OVER, UNKNOWN + CANCEL], `${status}, automatic page ${auto}: ${flowOf(page).text}`);
    assert.deepEqual(flowOf(page).querySelectorAll('button').map(button => button.text), ['Re-check DACS steps']);
    assert.doesNotMatch(flowOf(page).text, /Approve before|Payment possible until|payment time cannot be read|payment time is over|prepare a new/i);
    if (auto) page.destroy();
  }
});

test('the automatic page keeps reading a purchase whose outcome is unknown and asks the wallet for nothing', async () => {
  const over = overView(agreementPending);
  assert.deepEqual([purchasePhase(agreementPending), signatureKind(agreementPending)], ['approval', 'agreement-signature']);
  for (const status of ['agreement_pending', 'awaiting_approval']) assert.deepEqual([purchasePhase({ ...over, status }), signatureKind({ ...over, status })], ['readback', null], status);
  const page = portalHarness(over, async (_path, _body, enrich) => ({ ok: true, data: enrich(over) }));
  await page.start();
  await page.clock.advance(500);
  await flush();
  assert.deepEqual(page.requests.map(({ path }) => path.split('/').at(-1)), ['view', 'recheck']);
  assert.ok(flowOf(page).text.includes(OVER), flowOf(page).text);
  assert.deepEqual(page.wallet, []);
  page.destroy();
});

test('a page left open past the end signs nothing: Sign shows the unknown outcome, and an approval waiting in the wallet is refused', async () => {
  const click = (page, name) => flowOf(page).querySelectorAll('button').find(button => button.text.startsWith(name)).fire('click');
  // The harness answers every view read from this object, so the change below is what the next read finds.
  const pending = { id: 'TEST', ...agreementPending }, signing = portalHarness(pending, async path => { throw new Error(`TEST unexpected ${path}`); }, { auto: false });
  await signing.start();
  Object.assign(pending, overView(agreementPending));
  await click(signing, 'Sign the DACS Agreement');
  assert.deepEqual([signing.wallet, signing.requests.map(({ path }) => path.split('/').at(-1))], [[], ['view', 'view']], 'the wallet is not asked and no plan is fetched');
  assert.ok(flowOf(signing).text.includes(OVER), flowOf(signing).text);
  assert.equal(flowOf(signing).querySelector('button[id=dacs-sign-agreement]'), null);

  const waiting = { id: 'TEST', status: 'awaiting_approval', evidence: {} }, verdicts = [];
  const approving = portalHarness(waiting, async () => ({ ok: true, data: { challengeId: 'TEST', expiresAt: new Date(Date.now() + 60_000).toISOString() } }), { auto: false });
  approving.context.fakeProvider.request = async ({ effect }) => {
    verdicts.push(await effect.approvalRefresh());
    Object.assign(waiting, { evidence: { outcomeUnknown: true, next: OVER } });
    verdicts.push(await effect.approvalRefresh());
    throw new Error('TEST the wallet stops here');
  };
  await approving.start();
  await click(approving, 'Approve exact terms');
  assert.deepEqual(verdicts, [true, 'approval_consumed']);
  assert.ok(!approving.requests.some(({ path }) => path.endsWith('/approve')));
});

test("rejecting the start dialog and the Agreement page's No call the decline route once, and a replaced or expired dialog does not", async t => {
  const TOLD = 'TEST this purchase has ended';
  const globals = { document: globalThis.document, Node: globalThis.Node };
  Object.assign(globalThis, { document: fakeDocument(), Node });
  t.after(() => Object.assign(globalThis, globals));
  let endedView;
  for (const resumeKind of ['begin', 'draft']) {
    const fx = await makeStagedFixture({ resumeKind, needsProof: true }), { wallet, view } = fx.input, ended = { ...view, status: 'cancelled', ended: { state: 'ended', text: TOLD } };
    endedView = ended;
    // Runs a staged Start over the wallet's own approval dialog and lets `act` answer it.
    async function dialog(act, { timeoutMs, decline = () => ended } = {}) {
      const host = new Node('section'), controller = createApprovalController(host, { timeoutMs }), opened = Promise.withResolvers();
      // The dialog itself says that it is open, however long the checks before it take and however soon it expires.
      const approve = (request) => { const answer = controller.approve(request); opened.resolve(); return answer; };
      const gate = createIntentGate({ approve, checkDelegation: checkSellerSessionDelegation, sameWireProfile, tp1IdentityRecord: TP1_IDENTITY_RECORD, now: () => fx.input.now });
      const declines = [], lines = [];
      gate.attach({
        isLocked: () => false,
        getPublicAccount: () => ({ address: wallet }),
        request: async ({ method, params }) => (method === 'readEffectHistory'
          ? { success: true, data: { lane: params[0].lane, identity: null, hash: null, records: [] } }
          : { success: false, error: { code: 'unexpected_method' } }),
      });
      const fetchImpl = async (url) => {
        const stage = String(url).split('/').at(-1);
        const reply = fx.answers[stage];
        assert.ok(reply, `unexpected stage request: ${url}`);
        return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200, headers: { 'content-type': 'application/json' } });
      };
      const api = async (path, body) => {
        assert.ok(path.endsWith('/decline'), `unexpected api path: ${path}`);
        declines.push([path, body]);
        return decline();
      };
      const run = runStart({
        id: view.id, token: 'TEST-token', address: wallet, gate, api, origin: h.origin, sdk: true,
        boundedJson: (url, options) => boundedJson(url, { ...options, fetchImpl }), sellerTextLine,
        now: () => fx.input.now, log: line => lines.push(line),
      }).then(next => ({ next }), error => ({ error }));
      // A Start that ends without a dialog fails here at once, with its reason.
      await Promise.race([opened.promise, run.then(({ next, error }) => assert.fail(`${resumeKind}: Start ended before opening a dialog: ${error?.message ?? JSON.stringify(next)}`))]);
      await act({ gate, controller, reject: event => host.querySelector('button[data-approval=reject]').fire('click', event), escape: () => host.querySelector('dialog').fire('cancel') });
      return { ...await run, declines, lines };
    }
    const press = ({ reject }) => reject({ isTrusted: true }), one = [[`/portal/api/purchase/${view.id}/decline`, { token: 'TEST-token', page: 'start' }]];
    const no = await dialog(press);
    assert.deepEqual([no.next, no.declines, no.lines.at(-1)], [ended, one, TOLD], resumeKind);
    const refused = await dialog(press, { decline: () => { throw new Error('TEST the route refuses'); } });
    assert.deepEqual([refused.error?.field, refused.declines], ['rejected', one], resumeKind);
    assert.match(refused.lines.at(-1), /may still be open.*TEST the route refuses/, resumeKind);
    for (const [name, field, act, options] of [['a dialog that a newer Start replaced', 'superseded', async asked => { asked.gate.peerStarted({ type: START_ANNOUNCEMENT, wallet }); await press(asked); }],
      ['a dialog nobody answered', 'rejected', () => {}, { timeoutMs: 1 }], ['a locked wallet', 'rejected', ({ controller }) => controller.cancel()],
      ['Escape', 'rejected', ({ escape }) => escape()], ['a click by a script', 'rejected', ({ reject }) => reject({ isTrusted: false })]]) {
      const { error, declines } = await dialog(act, options);
      assert.deepEqual([error?.field, declines], [field, []], `${resumeKind}: ${name}`);
    }
  }

  for (const [stage, page] of [['identity', 'start'], ['agreement-signing', 'agreement']]) {
    const pending = { ...unsignedAgreement(stage), canDecline: true }, button = 'button[id=dacs-decline]';
    const shown = portalHarness(pending, async (_path, _body, enrich) => ({ ok: true, data: enrich({ status: 'cancelled', ended: endedView.ended, evidence: {} }) }), { auto: false });
    await shown.start();
    assert.equal(flowOf(shown).querySelector(button).text, 'No, end this purchase');
    await flowOf(shown).querySelector(button).fire('click');
    assert.deepEqual(shown.requests.filter(({ path }) => path.endsWith('/decline')).map(({ body }) => body), [{ token: 'TEST', page }]);
    assert.ok(flowOf(shown).text.includes(TOLD), flowOf(shown).text);
    assert.equal(flowOf(shown).querySelector(button), null);
    const without = portalHarness({ ...pending, canDecline: undefined }, null, { auto: false });
    await without.start();
    assert.equal(flowOf(without).querySelector(button), null, 'a server that cannot end a purchase offers no No');
  }
});

test('F3: link status is truthful for valid, used, expired and invalid links', async () => {
  const u = await linkedUser(h);
  const link = await tool(h, u, 'start_wallet_link');
  const { body, post, view: valid } = await linkSession(h.origin, link);
  assert.equal(valid.state, 'valid');
  assert.equal(valid.accountId, body.accountId);
  const w = createEphemeralWallet();
  const { body: c } = await post('/portal/api/link/challenge', { address: w.address });
  assert.equal((await post('/portal/api/link/complete', { challengeId: c.challengeId, signature: w.signHex(c.message) })).status, 200);
  const { proofCode } = link, invalid = { status: 404, error: 'not_found', message: 'wallet link is invalid or expired' };
  const used = await portal(h, '/portal/api/link/view', { ...body, proofCode });
  assert.deepEqual(used, { status: 200, state: 'used' }, 'no account or expiry is echoed for a used link');
  assert.deepEqual(await portal(h, '/portal/api/link/view', { ...body, proofCode, token: 'x'.repeat(43) }), invalid);
  assert.deepEqual(await portal(h, '/portal/api/link/view', { ...body, proofCode: '0'.repeat(32) }), invalid, 'a used link says so only to its own code');
  assert.deepEqual(await portal(h, '/portal/api/link/view', {}), invalid);
  const past = Date.now() - 1000;
  const nonce = 'A'.repeat(22);
  const expired = await portal(h, '/portal/api/link/view', { accountId: body.accountId, expires: past, nonce, token: linkToken(h.app.services.linkSecret, body.accountId, past, nonce),
    proofCode: linkProofCode(h.app.services.linkSecret, body.accountId, past, nonce) });
  assert.equal(expired.state, 'expired');
  assert.equal(expired.accountId, undefined);
});

// Regression coverage: portal recheck polling over a stand-in purchase service.
test('Waiting rechecks share one settled answer', async (t) => {
  const defer = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

  const operation = purchaseOperation('op-poll', 'approved');
  const settledOperation = purchaseOperation('op-poll', 'settled_verified');
  const txHash = 'b'.repeat(64);
  const autoDeferred = defer();
  const protocolDeferred = defer();
  const { service, calls } = purchaseService({
    operation,
    answers: {
      verifyDeal: () => autoDeferred.promise,
      protocolRecheck: () => protocolDeferred.promise,
    },
  });
  const mounted = await startPortal({
    db: h.app.db,
    purchases: service,
    id: operation.id,
    config: { portalAutoAdvance: 'on', intentApproval: 'off' },
  });
  t.after(() => mounted.close());

  // Each recheck reads the purchase with its own token and joins the running poll in the same turn. Once both tokens were seen, both wait.
  const bothWait = async (...tokens) => {
    for (const until = Date.now() + 10_000; !tokens.every((token) => calls.some((c) => c.name === 'portalOperation' && c.argument.token === token));) {
      assert.ok(Date.now() < until, 'the two rechecks did not arrive');
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
  };

  const view = await mounted.post('view');
  assert.equal(view.status, 200);
  assert.deepEqual(view.body.autoAdvance, { requiresSignature: true });
  assert.equal(Object.hasOwn(view.body, 'planRunning'), false, 'false planRunning omits the flag');

  // Auto recheck: first poll times out pending, then two concurrent waiters share one settled answer.
  const autoPending = await mounted.post('auto/recheck', { txHash });
  assert.equal(autoPending.status, 200);
  assert.equal(autoPending.body.id, operation.id);
  assert.equal(autoPending.body.status, 'approved');
  assert.deepEqual(autoPending.body.poll, { pending: true, afterMs: 1000 });
  assert.deepEqual(autoPending.body.evidence, { protocol: null });
  assert.equal(Object.hasOwn(autoPending.body, 'planRunning'), false);
  const verifyCalls = () => calls.filter((c) => c.name === 'verifyDeal');
  assert.deepEqual(verifyCalls(), [{ name: 'verifyDeal', argument: { accountId: operation.accountId, operationId: operation.id, txHash, attachOnly: true } }]);

  const autoWaiters = Promise.all([mounted.post('auto/recheck', { txHash, token: 'auto-1' }), mounted.post('auto/recheck', { txHash, token: 'auto-2' })]);
  await bothWait('auto-1', 'auto-2');
  autoDeferred.resolve({ operation: settledOperation, verification: { outcome: 'verified' } });
  const [autoFirst, autoSecond] = await autoWaiters;
  for (const answer of [autoFirst, autoSecond]) {
    assert.equal(answer.status, 200);
    assert.equal(answer.body.id, operation.id);
    assert.equal(answer.body.status, 'settled_verified');
    assert.deepEqual(answer.body.poll, { pending: false, afterMs: 1000 });
    assert.deepEqual(answer.body.verification, { outcome: 'verified' });
    assert.deepEqual(answer.body.evidence, { protocol: null });
    assert.equal(Object.hasOwn(answer.body, 'planRunning'), false);
  }
  assert.equal(verifyCalls().length, 1, 'waiting auto rechecks share one verifyDeal call');

  // Protocol recheck: pending first, then two concurrent waiters share one settled answer.
  const protocolPending = await mounted.post('protocol/recheck');
  assert.equal(protocolPending.status, 200);
  assert.equal(protocolPending.body.id, operation.id);
  assert.deepEqual(protocolPending.body.poll, { pending: true, afterMs: 1000 });
  const recheckCalls = () => calls.filter((c) => c.name === 'protocolRecheck');
  assert.deepEqual(recheckCalls(), [{ name: 'protocolRecheck', argument: { operationId: operation.id, token: 'handoff-token' } }]);

  const protocolWaiters = Promise.all([mounted.post('protocol/recheck', { token: 'protocol-1' }), mounted.post('protocol/recheck', { token: 'protocol-2' })]);
  await bothWait('protocol-1', 'protocol-2');
  protocolDeferred.resolve({ operation: settledOperation, verification: { outcome: 'verified' } });
  const [protoFirst, protoSecond] = await protocolWaiters;
  for (const answer of [protoFirst, protoSecond]) {
    assert.equal(answer.status, 200);
    assert.equal(answer.body.id, operation.id);
    assert.equal(answer.body.status, 'settled_verified');
    assert.deepEqual(answer.body.poll, { pending: false, afterMs: 1000 });
    assert.deepEqual(answer.body.evidence, { protocol: null });
    assert.equal(Object.hasOwn(answer.body, 'planRunning'), false);
  }
  assert.equal(recheckCalls().length, 1, 'waiting protocol rechecks share one protocolRecheck call');

  // Expiry while the poll worker is held: pending snapshot refuses 404.
  const expiryDeferred = defer();
  let expiredLink = false;
  let verifyStarted;
  const startedPromise = new Promise((resolve) => { verifyStarted = resolve; });
  const { service: expiringService } = purchaseService({
    operation,
    answers: {
      verifyDeal: () => { verifyStarted(); return expiryDeferred.promise; },
    },
  });
  const basePortalOperation = expiringService.portalOperation.bind(expiringService);
  expiringService.portalOperation = (id, token) => {
    if (expiredLink) throw new OperationError('not_found', 'purchase not found');
    return basePortalOperation(id, token);
  };
  const expiringPortal = await startPortal({
    db: h.app.db,
    purchases: expiringService,
    id: operation.id,
    config: { portalAutoAdvance: 'on', intentApproval: 'off' },
  });
  t.after(async () => {
    expiryDeferred.resolve({ operation });
    await expiringPortal.close();
  });

  const expiringRequest = expiringPortal.post('auto/recheck', { txHash });
  await startedPromise;
  expiredLink = true;
  const expiredAnswer = await expiringRequest;
  assert.equal(expiredAnswer.status, 404);
  assert.equal(expiredAnswer.body.error, 'not_found');
});

test('a pending report waits while the saved payment hash differs from the reported hash', async (t) => {
  const otherHash = 'a'.repeat(64);
  const reportedHash = 'b'.repeat(64);
  const baseOperation = purchaseOperation('op-report-hash', 'broadcast_reported');
  let savedHash = otherHash;
  let reportDone = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { service } = purchaseService({
    operation: baseOperation,
    answers: {
      reportWalletResult: async () => {
        await gate;
        savedHash = reportedHash;
        reportDone = true;
        return { operation: baseOperation, verification: { outcome: 'verified' } };
      },
    },
  });
  service.portalEvidence = () => ({ reportedTxHash: savedHash, protocol: null });
  const mounted = await startPortal({
    db: h.app.db,
    purchases: service,
    id: baseOperation.id,
    config: { portalAutoAdvance: 'off', intentApproval: 'off' },
  });
  const timer = setTimeout(() => release(), 1_200);
  t.after(async () => { clearTimeout(timer); release(); await mounted.close(); });

  const answer = await mounted.post('report', { txHash: reportedHash });
  assert.equal(answer.status, 200);
  assert.equal(reportDone, true, 'the report waits until the reported hash is saved instead of answering pending on another saved hash');
  assert.equal(answer.body.poll, undefined);
  assert.deepEqual(answer.body.verification, { outcome: 'verified' });
});

async function preparedWorld(t, env = {}) {
  const cleanups = cleanupStack();
  t.after(() => cleanups.run());
  const chain = await startChainFixture();
  cleanups.add('chain close', 5_000, () => chain.close());
  const directory = await startDirectoryFixture();
  cleanups.add('directory close', 5_000, () => directory.close());
  const sellerWallet = createEphemeralWallet();
  const listingId = 'prepared-read-listing';
  const { listing, locator } = seedSellerListing({ chain, directory }, sellerWallet, { listingId, price: '1.75', title: 'Prepared read fixture', publicEndpoint: 'https://seller.example' });
  const fixture = startEnabledRpcFixture({ chain, directory, record: TP1_APPROVED_IDENTITY_RECORD, locator });
  const { purchaseClientNamespace, services } = capturedClient();
  const world = await startHarness({
    chain,
    directory,
    fetchImpl: fixture.fetchImpl,
    configure: enabledConfig(env),
    appOptions: {
      purchaseClientNamespace,
      recorderNamespace,
      listingVerifierFactory: () => fixtureVerifier([], { getOffer: () => ({ listing, seller: sellerWallet.claim, payee: sellerWallet.address }) }),
    },
  });
  cleanups.add('harness close', 15_000, () => world.close({ keepFixtures: true }));
  const buyer = await linkedUser(world, 'dacs.account.read dacs.purchases.write');
  const foreign = await linkedUser(world, 'dacs.account.read dacs.purchases.write');
  return {
    h: world,
    buyer,
    foreign,
    sellerWallet,
    listingId,
    fixture,
    services,
    accountId: accountOf(world, buyer),
    prepareArgs: (idempotencyKey) => ({
      listingId,
      version: 1,
      seller: sellerWallet.claim,
      idempotencyKey,
      protocol: 'dacs-sr2-wallet-agreement',
    }),
  };
}

test('A prepared purchase can be read by its buyer', async (t) => {
  const w = await preparedWorld(t, { DACS_INTENT_APPROVAL: 'on' });
  const prepKey = `prepared-read-${Date.now()}`;
  const sessionsBeforePrepare = w.services.length;
  const prepared = await toolRaw(w.h, w.buyer, 'prepare_purchase', w.prepareArgs(prepKey));
  assert.notEqual(prepared.isError, true, 'Agreement prepare_purchase succeeds');
  const opId = prepared.structuredContent.operationId;
  const approvalUrl = prepared.structuredContent.approvalUrl;
  assert.equal(typeof approvalUrl, 'string', 'approvalUrl is returned');
  assert.equal(prepared.structuredContent.status, 'agreement_pending');
  assert.ok(prepared.structuredContent.protocol, 'Agreement protocol view is returned');

  const stored = w.h.app.services.ops.findByKey(w.accountId, 'purchase', prepKey);
  assert.ok(stored, 'prepared row is saved');
  assert.equal(stored.id, opId);
  assert.equal(stored.status, 'agreement_pending');
  const sessionsAfterPrepare = w.services.length;
  assert.ok(sessionsAfterPrepare > sessionsBeforePrepare, 'prepare opened a buyer session');

  // Same buyer with write scope reads live purchase and link expiry.
  const statusSame = await toolRaw(w.h, w.buyer, 'get_purchase_status', { operationId: opId });
  assert.notEqual(statusSame.isError, true);
  assert.equal(statusSame.structuredContent.operationId, opId);
  assert.equal(statusSame.structuredContent.status, 'agreement_pending');
  assert.equal(statusSame.structuredContent.approvalUrl, approvalUrl);
  assert.equal(statusSame.structuredContent.linkExpiresAt, stored.handoffExpiresAt);

  // Account-read-only buyer gets null approvalUrl; no extra session opened.
  const readOnlyGrant = await linkAccount({ harness: w.h, wallet: w.buyer.wallet, scope: 'dacs.account.read' });
  const readOnlySame = await toolRaw(w.h, { wallet: w.buyer.wallet, provider: readOnlyGrant.provider }, 'get_purchase_status', { operationId: opId });
  assert.notEqual(readOnlySame.isError, true, 'account-read-only buyer can read purchase status');
  assert.equal(readOnlySame.structuredContent.approvalUrl, null, 'account-read-only token receives null approvalUrl');
  const verify = await toolRaw(w.h, w.buyer, 'verify_deal', { operationId: opId });
  assert.notEqual(verify.isError, true);
  assert.equal(verify.structuredContent.linkExpiresAt, stored.handoffExpiresAt);
  assert.equal(w.services.length, sessionsAfterPrepare, 'status and verify_deal open no extra buyer session');

  // Foreign account and missing scope disclose nothing.
  const foreignRead = await toolRaw(w.h, w.foreign, 'get_purchase_status', { operationId: opId });
  assert.equal(foreignRead.isError, true, 'foreign account cannot read purchase');
  const foreignVerify = await toolRaw(w.h, w.foreign, 'verify_deal', { operationId: opId });
  assert.equal(foreignVerify.isError, true, 'foreign account cannot verify purchase');
  assert.equal(w.services.length, sessionsAfterPrepare, 'foreign reads open no session');

  // attachOnly is rejected before dispatch.
  const withAttach = await toolRaw(w.h, w.buyer, 'verify_deal', { operationId: opId, attachOnly: true });
  assert.equal(withAttach.isError, true, 'attachOnly is rejected by tool schema');

  // Moving handoff expiry into the past makes reads and repeated prepare answer not_found.
  const expiredAt = new Date(Date.now() - 60_000).toISOString();
  w.h.app.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(expiredAt, opId);
  const expiredStatus = await toolRaw(w.h, w.buyer, 'get_purchase_status', { operationId: opId });
  assert.equal(expiredStatus.isError, true);
  assert.match(expiredStatus.content[0].text, /not_found|not found/i);
  const expiredVerify = await toolRaw(w.h, w.buyer, 'verify_deal', { operationId: opId });
  assert.equal(expiredVerify.isError, true);
  assert.match(expiredVerify.content[0].text, /not_found|not found/i);
  const repeatedPrep = await toolRaw(w.h, w.buyer, 'prepare_purchase', w.prepareArgs(prepKey));
  assert.equal(repeatedPrep.isError, true);
  assert.match(repeatedPrep.content[0].text, /not_found|not found/i);
  const rowCount = w.h.app.db.prepare('SELECT COUNT(*) AS count FROM operations WHERE account_id = ?').get(w.accountId).count;
  assert.equal(rowCount, 1, 'only one purchase row exists');
  const accountStatus = await toolRaw(w.h, w.buyer, 'get_account_status', {});
  assert.notEqual(accountStatus.isError, true);
  assert.ok(JSON.stringify(accountStatus.structuredContent).includes(opId), 'get_account_status still lists the order');
});

test('An approval link shows only its own purchase evidence', async (t) => {
  const w = await preparedWorld(t, { DACS_INTENT_APPROVAL: 'on' });
  const prepKey = `approval-link-${Date.now()}`;
  const prepared = await toolRaw(w.h, w.buyer, 'prepare_purchase', w.prepareArgs(prepKey));
  assert.notEqual(prepared.isError, true, 'Agreement prepare_purchase succeeds');
  const opId = prepared.structuredContent.operationId;
  const approvalUrl = prepared.structuredContent.approvalUrl;
  const token = tokenFrom(approvalUrl);
  const stored = w.h.app.services.ops.findByKey(w.accountId, 'purchase', prepKey);
  assert.ok(stored, 'stored purchase row exists');

  const shellRes = await fetch(`${w.h.origin}/portal/purchase/${opId}`);
  assert.equal(shellRes.status, 200, 'portal shell loads without fragment');

  const sessionsBefore = w.services.length;
  const rowsBefore = databaseRows(w.h.app.db);
  const viewRes = await postJson(w.h, `/portal/api/purchase/${opId}/view`, { token });
  assert.equal(viewRes.status, 200, 'authenticated view returns 200');
  const view = viewRes.body;
  assert.equal(view.id, opId);
  assert.equal(view.status, 'agreement_pending');
  assert.equal(view.terms.buyer.wallet, w.buyer.wallet.address);
  assert.equal(view.termsHash, stored.termsHash);
  assert.equal(view.linkExpiresAt, stored.handoffExpiresAt);
  assert.equal(view.evidence?.paymentMode ?? null, null);
  assert.equal(view.evidence?.receipt ?? null, null);
  assert.equal(view.planRunning ?? false, false);
  assert.equal(w.services.length, sessionsBefore, 'view opens no extra buyer session');
  assert.equal(databaseRows(w.h.app.db), rowsBefore, 'view mutates no database row');

  // Copied operation passed directly to portalEvidence fails as not_found (identity check).
  assert.throws(
    () => w.h.app.services.purchases.portalEvidence({ ...stored }),
    (err) => err instanceof OperationError && err.code === 'not_found',
    'copied operation is rejected by portalEvidence',
  );
});
