// What a buyer is shown of a purchase that is already saved, with SDK purchases on:
// the purchase page's view, its ledger and the two status tools. helpers/saved-purchase.mjs saves the purchases, so nothing
// here shows that one can be prepared. The node is a scripted double on an .invalid origin.
import test from 'node:test';
import { separateConnections, recordCreateSigning } from './fixtures/purchase-record.mjs';
import assert from 'node:assert/strict';
import { canonicalize, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { agreementRequestHash, DEVNET_AGREEMENT_KIND, DEVNET_AGREEMENT_PROFILE } from '@kynesyslabs/dacs-client';
import { decodeSellerDataEnvelope } from '../src/mcp/seller-content.mjs';
import { OperationError } from '../src/operations.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { linkedUser, toolRaw } from './helpers/flows.mjs';
import { portalHarness } from './helpers/portal-auto-harness.mjs';
import { withCommitment } from './helpers/committed-purchase.mjs';
import { signedPageAgreement } from './helpers/purchase-page-agreement.mjs';
import { purchaseOperation, purchaseService, startPortal } from './helpers/portal-world.mjs';
import { savedPurchase } from './helpers/saved-purchase.mjs';
import { saveSessionEnd } from './helpers/session-end.mjs';
import { postJson, purchaseArgs, recordingClient, saveRow, switchOnHarness } from './helpers/switch-on-world.mjs';

separateConnections();

const HOUR_MS = 3_600_000;
const hoursFromNow = (hours) => new Date(Date.now() + hours * HOUR_MS).toISOString();
const absentPurchase = { status: 404, body: { error: 'not_found', message: 'operation not found' } };
const stageOf = (ledger, name) => ledger.stages.find((stage) => stage.name === name);

/** The enabled server as shipped, with a linked buyer. `effects()` lists everything a read must leave as it was. */
async function savedWorld(t, env = {}) {
  const { purchaseClientNamespace, factories } = recordingClient();
  const { h, node, origins } = await switchOnHarness(t, { env: { DACS_INTENT_APPROVAL: 'on', ...env }, appOptions: { purchaseClientNamespace } });
  const user = await linkedUser(h, 'dacs.account.read dacs.purchases.write');
  const signatures = t.mock.method(user.wallet, 'signHex').mock;
  const post = ({ id, token }, route, body = {}) => postJson(h, `/portal/api/purchase/${id}/${route}`, { token, ...body });
  return {
    h, user, post,
    save: (options) => savedPurchase(h, user, options),
    stored: ({ operation }) => h.app.services.ops.get(operation.accountId, operation.id),
    raw: ({ id }, name, args = {}) => toolRaw(h, user, name, { operationId: id, ...args }),
    effects: () => ({ rows: databaseRows(h.app.db), nodeReads: [...node.reads], requests: origins.length,signatures: signatures.callCount(),
      transactions: h.chain.txs.size, nonce: h.chain.nonceOf(user.wallet.address), sessions: factories.filter((options) => !options.passiveOnly).length }),
  };
}

test('a saved purchase is shown only to its own open link, a cancelled one is shown as that, and reading an elapsed one saves its expiry alone', async (t) => {
  const { h, post, save, stored, effects } = await savedWorld(t);
  const own = save({ key: 'own' }), other = save({ key: 'other' }), lapsed = save({ key: 'lapsed', handoffExpiresAt: hoursFromNow(-1) });
  const cancelled = save({ key: 'cancelled', status: 'cancelled' }), elapsed = save({ key: 'elapsed', approvalExpiresAt: hoursFromNow(-1) });
  assert.deepEqual([own, cancelled, elapsed].map((purchase) => stored(purchase).status), ['agreement_pending', 'cancelled', 'agreement_pending'], 'as saved');
  const before = effects();

  const changed = (own.token[0] === 'A' ? 'B' : 'A') + own.token.slice(1);
  for (const [label, body] of Object.entries({ omitted: {}, 'not a string': { token: 7 }, changed: { token: changed }, "another purchase's": { token: other.token } })) {
    assert.deepEqual(await postJson(h, `/portal/api/purchase/${own.id}/view`, body), absentPurchase, `${label} link`);
  }
  assert.deepEqual(await post(lapsed, 'view'), absentPurchase, 'ended link');
  assert.deepEqual(effects(), before, 'a refused read changes and starts nothing');

  const shown = {};
  for (const [name, purchase] of Object.entries({ own, cancelled, elapsed })) {
    const { status, body } = await post(purchase, 'view');
    assert.deepEqual([status, body.id, body.linkExpiresAt], [200, purchase.id, purchase.operation.handoffExpiresAt], name);
    shown[name] = [body.status, body.canDecline];
    if (name !== 'elapsed') assert.deepEqual(effects(), before, `reading ${name} changes and starts nothing`);
  }
  assert.deepEqual(shown, { own: ['agreement_pending', true], cancelled: ['cancelled', undefined], elapsed: ['expired', undefined] });
  assert.equal(stored(elapsed).status, 'expired', 'no wallet fetched its request, so the read saves the expiry');
  const sent = ({ signatures, transactions, nonce }) => ({ signatures, transactions, nonce });
  assert.deepEqual(sent(effects()), sent(before), 'and signs and sends nothing');
});

test('a saved purchase past its approval window reads expired in the view and in its ledger, with its own history', async (t) => {
  const { h, post, save, stored, effects } = await savedWorld(t, { DACS_SHOWCASE_LEDGER: '1' });
  const open = save({ key: 'open' }), elapsed = save({ key: 'elapsed', approvalExpiresAt: hoursFromNow(-1) });
  for (const [purchase, reason] of [[open, 'TEST the open purchase'], [elapsed, 'TEST the elapsed purchase']]) h.app.services.ops.record(purchase.id, 'handoff_refused', { reason });
  const before = effects();

  const read = async (purchase) => {
    const { status, body } = await post(purchase, 'view');
    assert.equal(status, 200);
    assert.equal(body.linkExpiresAt, purchase.operation.handoffExpiresAt);
    assert.equal(Object.hasOwn(body, 'autoAdvance'), false);
    const { showcaseProgress: ledger } = body;
    return { page: body.status, ledger: ledger.status, negotiate: stageOf(ledger, 'Negotiate').state, history: stageOf(ledger, 'Settle').evidence.filter((row) => row.label === 'handoff_refused').map((row) => row.reason) };
  };
  const pending = await read(open);
  assert.deepEqual(effects(), before, 'reading the open purchase saves nothing');
  assert.deepEqual(await read(elapsed), { page: 'expired', ledger: 'expired', negotiate: 'expired', history: ['TEST the elapsed purchase'] });
  assert.deepEqual([pending.page, pending.ledger, pending.history], ['agreement_pending', 'agreement_pending', ['TEST the open purchase']]);
  assert.notEqual(pending.negotiate, 'expired', 'the control still has its approval window');
  assert.equal(stored(elapsed).status, 'expired', 'no wallet fetched its request, so the read saves the expiry');
});

test('a purchase whose payment is unclear is never shown as unpaid, failed or expired, and three reads of it save nothing', async (t) => {
  const { post, raw, save, stored, effects } = await savedWorld(t, { DACS_SHOWCASE_LEDGER: '1' });
  const txHash = 'd'.repeat(64);
  const unclear = save({ status: 'payment_uncertain', approvalExpiresAt: hoursFromNow(-1), txHash });
  const before = effects();

  const status = await raw(unclear, 'get_purchase_status'), view = await post(unclear, 'view');
  assert.deepEqual(effects(), before, 'the status tool and the page ask no node');
  const verified = await raw(unclear, 'verify_deal', { txHash });
  assert.deepEqual(effects(), { ...before, nodeReads: [...before.nodeReads, 'getBlockByNumber'], requests: before.requests + 1 }, 'the recheck asks the node once');
  for (const { isError, content, structuredContent: answer } of [status, verified]) {
    assert.ok(!isError, content[0].text);
    assert.deepEqual([answer.operationId, answer.status, answer.approvalUrl], [unclear.id, 'payment_uncertain', null]);
    assert.doesNotMatch(content.map((part) => part.text).join('\n'), /not paid|unpaid|failed|expired/i);
  }
  const { verification } = verified.structuredContent;
  assert.deepEqual([verification.outcome, verification.observation.status], ['readback_only', 'unavailable'], 'an unreadable payment is not reported as missing');
  assert.deepEqual([view.status, view.body.status, view.body.evidence.reportedTxHash, view.body.canDecline], [200, 'payment_uncertain', txHash, undefined]);
  const { showcaseProgress: ledger } = view.body, settle = stageOf(ledger, 'Settle');
  assert.deepEqual([ledger.status, settle.state], ['payment_uncertain', 'unknown']);
  assert.ok(settle.reason.endsWith('Original operation is readback-only; do not pay again.'), settle.reason);
  assert.deepEqual(ledger.stages.filter(({ state }) => ['failed', 'expired', 'cancelled'].includes(state)), []);
  assert.equal(stored(unclear).status, 'payment_uncertain');
});

const OVER = (id) => `The time to approve this purchase is over. It is not known whether your wallet signed or sent something for it. Do not start or pay it a second time. Keep your order number: ${id}.`;
const RECORDED = (id) => `The order of this purchase is recorded on the network, but its payment was not approved in time. Do not pay for it. Keep your order number: ${id}.`;
const FETCHED = 'A wallet already fetched the Agreement request for this purchase.';
function saveRequest(h, { id, operation, deliveryId: delivery, startId }, request, claimed) {
  const { db, services: { ops } } = h.app, { terms, accountId: buyer } = operation, { wallet } = terms.buyer;
  const value = { kind: DEVNET_AGREEMENT_KIND, profile: DEVNET_AGREEMENT_PROFILE, artifactKind: 'Agreement',
    network: terms.network, owner: 'did:demos:agent:' + wallet.slice(2), jobId: terms.protocol.jobId, transaction: { content: ['TEST request'] } };
  const { state = 'issued', hash = agreementRequestHash(value), accountId = buyer, step } = request;
  const at = new Date().toISOString(), expires = Date.now() + 600000;
  db.prepare(`INSERT INTO agreement_create_deliveries (delivery_id, operation_id, account_id, wallet, terms_hash, kind, request_bytes, request_hash, fee_ceiling_os, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '1', ?, ?)`).run(delivery, id, accountId, wallet, operation.termsHash, value.kind, Buffer.from(canonicalize(value)), hash, state, at);
  if (claimed) ops.record(id, 'protocol_wallet_anchor_claimed', { requestHash: hash });
  if (state === 'claimed') {
    db.prepare(`UPDATE agreement_create_deliveries SET start_record_id=?,claim_expires_at=?,journal_capability_hash=?,claimed_at=? WHERE operation_id=?`)
      .run(startId, String(expires), sha256Hex(delivery), at, id);
    db.prepare(`INSERT INTO signed_relay_grants (capability_hash,operation_id,account_id,wallet,kind,approved_hash,issuer,expires_at)
      VALUES (?,?,?,?,'create',?,'claim',?)`).run(sha256Hex('grant-' + id), id, accountId, wallet, hash, expires);
  }
  if (step) {
    recordCreateSigning(db, id);
    db.prepare("INSERT INTO agreement_create_events VALUES (?, 1, 'browser-stage', ?, ?)").run(delivery, JSON.stringify({ stage: step, passId: 'TEST' }), at);
  }
}
const AGREEMENT = { hash: 'a'.repeat(64), artifact: { terms: { deadline: Date.now() + 2 * HOUR_MS } }, ref:{ TEST: 'order record' }, terms: { payee: `0x${'b'.repeat(64)}`, price: { amount: '1', amountOs: '1000000000' } }, anchorReceipt: { nativeAddress: 'TEST' } };
const SIGNED = { stage: 'agreement-signing' };
const COMMITTED = { ...SIGNED, stage: 'seller-committed', agreement: AGREEMENT, commitment: { contentHash: 'c'.repeat(64), signer: 'TEST-seller' } };
// Every state a purchase can be saved in while it is `agreement_pending` or `awaiting_approval`: its status, the client's
// progress, the stored Agreement request with the wallet's last step, and whether that proves that no wallet got the request.
const SAVED_STATES = {
  'no Agreement yet': { unfetched: true },
  'the Agreement signed, its request never stored': { protocol: SIGNED, unfetched: true },
  'a stored request that nobody fetched': { protocol: SIGNED, request: {}, unfetched: true },
  'a fetched request': { protocol: SIGNED, request: { state: 'claimed' } },
  'a request the wallet signed': { protocol: SIGNED, request: { state: 'claimed', step: 'signed' } },
  'a send that was started': { protocol: SIGNED, request: { state: 'claimed', step: 'broadcast-started' } },
  'a send without a known answer': { protocol: SIGNED, request: { state: 'claimed', step: 'broadcast-unknown' } },
  'a request that does not match its hash': { unreadable: true, protocol: SIGNED, request: { hash: 'ab'.repeat(32) } },
  'a request saved for another account': { unreadable: true, protocol: SIGNED, request: { accountId: 'acct-other' } },
  // The client sets this mark before it gives the request to the server, so a stored request normally comes with it.
  'a stored request with the mark of the client, that nobody fetched': { protocol: { ...SIGNED, walletAnchorClaimed: true }, request: {}, unfetched: true },
  'a fetched request with the mark of the client': { protocol: { ...SIGNED, walletAnchorClaimed: true }, request: { state: 'claimed' } },
  'the mark of the client, its request row lost': { unreadable: true, protocol: { ...SIGNED, walletAnchorClaimed: true } },
  'the order record found on the chain': { recorded: true, protocol: { ...SIGNED, stage: 'agreement-anchored', agreement: AGREEMENT }, request: { state: 'claimed' } },
  'the order record found, its request row lost': { recorded: true, protocol: { ...SIGNED, stage: 'agreement-anchored', agreement: AGREEMENT } },
  'the order record found, the payment to approve': { recorded: true, firstApproval: true, status: 'awaiting_approval', protocol: COMMITTED, request: { state: 'claimed' } },
  'the payment to approve, no order record saved': { recorded: true, status: 'awaiting_approval', protocol: SIGNED },
};

test('each saved state of an open purchase reads expired after its window only when no wallet got the request, on the page and in the chat, also after a restart', async (t) => {
  const { h, post, raw, user } = await savedWorld(t, { DACS_SHOWCASE_LEDGER: '1', DACS_RATE_LIMIT_PER_MINUTE: '10000' });
  function seed(name, approvalExpiresAt) {
    const { status = 'agreement_pending', protocol = {}, request } = SAVED_STATES[name], { db } = h.app;
    const at = Date.parse(approvalExpiresAt) - HOUR_MS;
    const args = purchaseArgs(h, user, { key: `${name} ${approvalExpiresAt}`, at, ...(protocol.stage && { jobId: generateCanonicalJobId({ timestamp: at }) }) });
    const signed = protocol.stage ? signedPageAgreement(user.wallet, args) : {};
    const state = { ...args.state, protocol: { ...args.state.protocol, ...signed, ...protocol } };
    const { operation, handoffToken: token } = h.app.services.ops.createIdempotent({ ...args, status, state });
    const ids = saveRow(h, { operationId: operation.id, accountId: operation.accountId, wallet: operation.terms.buyer.wallet });
    const purchase = { id: operation.id, token, operation, ...ids };
    if (request) saveRequest(h, purchase, request, protocol.walletAnchorClaimed);
    // A purchase that asks for its payment has a saved end of the seller session.
    if (status === 'awaiting_approval') saveSessionEnd(db, purchase.id);
    return { ...purchase, status };
  }
  // What a buyer reads: the server's answer, the page drawn from it, and the two status tools.
  async function read(purchase) {
    const { status, body } = await post(purchase, 'view');
    assert.equal(status, 200);
    const page = portalHarness(null, null, { auto: false, token: purchase.token, transport: (path, options) => fetch(h.origin + path, options) });
    await page.start(purchase.id);
    const flow = page.document.getElementById('flow'), chat = [];
    for (const name of ['get_purchase_status', 'verify_deal']) {
      const { isError, content, structuredContent } = await raw(purchase, name), text = content.map((part) => part.text).join('\n');
      assert.ok(!isError, text);
      chat.push({ ...structuredContent, text });
    }
    return { body, text: flow.text, buttons: flow.querySelectorAll('button').map((button) => button.text), chat };
  }
  const seeded = new Map();
  for (const restarted of [false, true]) {
    if (restarted) await h.restart();
    for (const name of Object.keys(SAVED_STATES)) await t.test(`${name}${restarted ? ', after a restart' : ''}`, async () => {
      if (!restarted) seeded.set(name, [seed(name, hoursFromNow(1)), seed(name, hoursFromNow(-1))]);
      const [open, over] = seeded.get(name), rows = databaseRows(h.app.db), early = await read(open);
      assert.equal(databaseRows(h.app.db), rows, 'reading saves nothing');
      const late = await read(over);
      // The first read after the end saves the expiry of a purchase whose request no wallet fetched, and nothing else saves.
      if (SAVED_STATES[name].unfetched) assert.equal(h.app.services.ops.get(over.operation.accountId, over.id).status, 'expired');
      else assert.equal(databaseRows(h.app.db), rows, 'reading saves nothing');
      const { status = 'agreement_pending', request, unreadable } = SAVED_STATES[name];
      assert.deepEqual([early.body.status, early.body.evidence.outcomeUnknown, ...early.chat.map(({ status }) => status)], [open.status, unreadable, open.status, open.status], 'before the end');
      if (unreadable) {
        assert.deepEqual(early.buttons, ['Re-check DACS steps']);
        assert.match(early.text, /It is not known whether/);
        assert.doesNotMatch(early.text, /time to approve this purchase is over/i);
        assert.ok(!early.text.includes(FETCHED), early.text);
      } else if (status === 'agreement_pending' && request?.state === 'claimed') {
        // The server refuses to end a purchase whose request a wallet fetched, so the page offers the check alone and says why.
        assert.deepEqual(early.buttons, ['Re-check DACS steps'], 'a fetched request offers the check alone');
        assert.ok(early.text.includes(FETCHED), early.text);
        assert.equal(early.body.canDecline, false);
      } else if (restarted && status === 'awaiting_approval') {
        // A purchase held after a restart takes no approval, so the page shows the hold in place of the payment step.
        assert.equal(early.body.recoveryHeld, true);
        assert.ok(early.text.includes('This purchase is on hold after a restart. A payment may still be open. Do not pay again.'), early.text);
        assert.ok(!early.buttons.some((button) => /approve|pay/i.test(button)), early.buttons.join());
      } else {
        assert.ok(early.buttons.some((button) => button !== 'Re-check DACS steps'), 'the control still offers its next step');
        assert.ok(!early.text.includes(FETCHED), early.text);
      }
      assert.ok(!early.text.includes(OVER(open.id)));

      const { body, chat } = late, unknown = !SAVED_STATES[name].unfetched, shown = unknown ? over.status : 'expired';
      assert.deepEqual([body.status, body.showcaseProgress.status, ...chat.flatMap((answer) => [answer.status, decodeSellerDataEnvelope(answer.showcaseProgress.status)])], Array(6).fill(shown), 'after the end');
      assert.deepEqual([body.canDecline, body.evidence.outcomeUnknown], [undefined, unknown ? true : undefined]);
      assert.equal(body.showcaseProgress.stages.some(({ state }) => state === 'expired'), !unknown);
      if (!unknown) {
        assert.deepEqual(late.buttons, []);
        for (const text of [late.text, ...chat.map((answer) => answer.text)]) assert.ok(!text.includes('It is not known whether'), text);
        return;
      }
      const { recorded = false, firstApproval = false } = SAVED_STATES[name], sentence = (recorded ? RECORDED : OVER)(over.id);
      assert.ok(late.text.includes(sentence), late.text);
      if (recorded) {
        const wallet = 'It is not known whether your wallet signed or sent a payment for it. Do not start or pay it a second time.';
        const page = `${sentence} Check again later.${firstApproval && !restarted ? '' : ' ' + wallet}`;
        const message = `${sentence} Check it again on its page.`;
        assert.equal(body.evidence.next, page);
        assert.equal(chat[0].recoveryHeld, restarted);
        assert.deepEqual(chat.map(answer => answer.next), [restarted ? `${message} ${wallet}` : message, message]);
        for (const [text, expected] of [[late.text, page], ...chat.map(answer => [answer.text, answer.next])]) {
          assert.equal(text.split(expected).length, 2, text);
          assert.equal(text.split('It is not known whether').length, expected.includes(wallet) ? 2 : 1, text);
        }
      } else {
        for (const told of [late.text, ...chat.map(({ text }) => text)]) assert.equal(told.includes('It is not known whether'), !recorded, told);
      }
      assert.doesNotMatch(late.text, /shows the result once the server finds it on the chain/i);
      assert.deepEqual(late.buttons, ['Re-check DACS steps'], 'nothing to sign, approve, send or end');
      assert.doesNotMatch(late.text, /expired|new purchase|nothing was (?!ended)|not paid|review and sign|approve DEM/i);
      for (const { text, next, approvalUrl, protocol } of chat) {
        for (const told of [text, next]) { assert.ok(told.includes(sentence), told); assert.doesNotMatch(told, /shows the result once the server finds it on the chain/i); }
        assert.equal(approvalUrl, null);
        for (const told of [text, next, protocol.next]) assert.doesNotMatch(told, /expired|new purchase|nothing was|not paid|nothing signed|sign the/i);
      }
    });
  }
});

test('with the automatic page a purchase whose outcome is unknown asks for no signature', async (t) => {
  // The page's check of a purchase with a saved commitment, answered with the purchase as it is saved.
  const checks = [], { purchaseClientNamespace } = recordingClient({ session: { verifyDeal: async (_method, args) => {
    checks.push(args.attachOnly);
    return { operation: h.app.services.ops.get(args.accountId, args.operationId), verification: { outcome: 'no_transaction_reported' } };
  } } });
  const { h } = await switchOnHarness(t, { settings: { intentApproval: 'off', portalAutoAdvance: 'on' }, appOptions: { purchaseClientNamespace } });
  const user = await linkedUser(h, 'dacs.account.read dacs.purchases.write'), seen = {}, committed = {};
  for (const hours of [1, -1]) {
    // The payment of a committed purchase waits for its approval, and in the second purchase the time for that is over.
    const at = Date.parse(hoursFromNow(hours)) - HOUR_MS, args = purchaseArgs(h, user, { key: `committed ${hours}`, at, jobId: generateCanonicalJobId({ timestamp: at }) });
    Object.assign(args.state.protocol, signedPageAgreement(user.wallet, args), COMMITTED);
    const { operation, handoffToken: token } = h.app.services.ops.createIdempotent({ ...withCommitment(args, at), status: 'awaiting_approval' }), { id } = operation;
    const ids = saveRow(h, { operationId: id, accountId: operation.accountId, wallet: operation.terms.buyer.wallet });
    saveRequest(h, { id, operation, ...ids }, { state: 'claimed' });
    saveSessionEnd(h.app.db, id);
    committed[hours] = [];
    for (const route of ['view', 'auto/recheck']) {
      const { status, body } = await postJson(h, `/portal/api/purchase/${id}/${route}`, { token });
      committed[hours].push([status, body.status, body.evidence?.outcomeUnknown, body.autoAdvance?.requiresSignature]);
    }
  }
  assert.deepEqual(committed, { 1: Array(2).fill([200, 'awaiting_approval', undefined, true]), '-1': Array(2).fill([200, 'awaiting_approval', true, false]) });
  assert.deepEqual(checks, [true, true], 'the check reached the client once for each');
  for (const hours of [1, -1]) {
    // Before the seller committed, a check goes on only with a Listing that verifies, and this one does not. The open control is
    // still at identity. The elapsed purchase had a signed plan and a fetched request before its window closed.
    const at = Date.parse(hoursFromNow(hours)) - HOUR_MS, fetched = hours < 0;
    const args = purchaseArgs(h, user, { key: `auto ${hours}`, at, jobId: fetched ? generateCanonicalJobId({ timestamp: at }) : undefined });
    if (fetched) Object.assign(args.state.protocol, signedPageAgreement(user.wallet, args), { walletAnchorClaimed: true });
    const { operation, handoffToken: token } = h.app.services.ops.createIdempotent({ ...args, status: 'agreement_pending' }), { id } = operation;
    const ids = saveRow(h, { operationId: id, accountId: operation.accountId, wallet: operation.terms.buyer.wallet });
    if (fetched) saveRequest(h, { id, operation, ...ids }, { state: 'claimed' }, true);
    const ask = async (route) => (await postJson(h, `/portal/api/purchase/${id}/${route}`, { token })).body, view = ({ status, evidence, autoAdvance }) => [status, evidence?.outcomeUnknown, autoAdvance?.requiresSignature];
    const first = view(await ask('view')), refused = await ask('auto/recheck');
    assert.equal(refused.error, 'listing_not_transactable');
    assert.deepEqual(view(await ask('view')), first, 'the refused check changed nothing');
    seen[hours] = first;
  }
  assert.deepEqual(seen, { 1: ['agreement_pending', undefined, true], '-1': ['agreement_pending', true, false] });
  assert.equal(checks.length, 2);
});

test('a refused status read is answered as that refusal, never with the stored status', async (t) => {
  const { service } = purchaseService({ operation: purchaseOperation('op-relay', 'payment_uncertain') });
  const db = openDatabase(':memory:'), portal = await startPortal({ db, purchases: service });
  t.after(async () => { await portal.close(); db.close(); });
  assert.deepEqual([(await portal.post('view')).status, (await portal.post('view')).body.status], [200, 'payment_uncertain'], 'the control can be read');
  for (const [code, http] of [['not_configured', 503], ['not_found', 404]]) {
    service.status = () => { throw new OperationError(code, 'TEST the status cannot be read'); };
    assert.deepEqual(await portal.post('view'), { status: http, body: { error: code, message: 'TEST the status cannot be read' } });
  }
});
