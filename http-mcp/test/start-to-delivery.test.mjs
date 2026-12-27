// One purchase from its handed-out payment to the settled or cancelled purchase, over the enabled app: the shipped wallet session
// signs and sends through the mounted relay, and the page's routes and both status tools read what is known. The node is a
// double, and the steps before the payment are those of the world's helpers.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { pageWallet } = await import('./helpers/page-wallet.mjs');
const { until } = await import('./helpers/paid-readback-world.mjs');
const { fetchRequest, releaseWorld, strandedAgreement, wireCounts } = await import('./helpers/stranded-agreement.mjs');
const { postJson } = await import('./helpers/switch-on-world.mjs');
const { tokenFrom } = await import('./helpers/flows.mjs');
const { PURCHASE_LIMITS } = await import('../src/config.mjs');

const UNKNOWN = /Payment status: unknown\. Do not pay again\./;
// What no text may say about a payment that nobody has read back yet.
const DECIDED = /\bpaid\b|payment (?:was |is )?(?:refused|rejected|failed)|nothing was paid|settled/i;
const NOTHING_SENT = { dialogs: 0, signatures: 0, bindings: [], nodeCalls: { confirmTx: 0, broadcastTx: 0 }, ledger: [] };
const unresolved = ({ id }) => (error) => error.code === 'unresolved_payment' && error.details.operationId === id;

// What this payment left outside the server. The Agreement CREATE of the purchase went to the node before the page's wallet opened,
// and the wallet's closing `release` signs and sends nothing.
const left = (w, p) => ({ dialogs: p.dialogs(), signatures: p.signatures(), bindings: p.bindings().filter(({ phase }) => phase !== 'release').map(({ phase, status }) => [phase, status]), nodeCalls: p.nodeCalls(), ledger: w.ledger().map(({ hash }) => hash) });
const sentOnce = (hash) => ({ dialogs: 1, signatures: 1, bindings: [['bind', 200], ['signature', 200], ['broadcast', 200]], nodeCalls: { confirmTx: 1, broadcastTx: 1 }, ledger: hash ? [hash] : [] });

async function world(t) {
  const w = await startToDeliveryWorld(t), order = await w.handedOut('first'), p = await pageWallet(w);
  return { w, p, order };
}

// After a restart the purchase stays on hold: no payment is handed out and no lane is read for one. Once a wallet request signed
// the payment's grant (`signed`), and while the grants cannot be read (`unreadable`), the handout is refused for that before the
// hold is asked. A cancelled purchase goes straight to the restart hold.
async function assertHeldActions(w, order, { signed = false, unreadable = false } = {}) {
  const held = [409, 'recovery_held'], handoff = unreadable ? [403, 'relay_access_denied'] : signed ? [409, 'signed_relay_recovery_unavailable'] : held;
  for (const [action, expected] of [['handoff', handoff], ['native-payment/lane', held]]) {
    const before = await w.saved();
    const { status, body } = await w.route(order, action);
    assert.deepEqual([status, body.error, body.payload ?? null], [...expected, null], action);
    assert.equal(Object.hasOwn(body, 'payload'), false, action);
    assert.deepEqual(await w.saved(), before, action);
  }
}

// Both status tools name `status` and an open outcome, and claim nothing about the payment.
async function assertShownUnknown(w, order, status) {
  const read = await w.statusTools(order);
  assert.deepEqual(Object.values(read).map((answer) => answer.status), [status, status]);
  for (const [name, { text }] of Object.entries(read)) assert.doesNotMatch(text, DECIDED, name);
  assert.match(read.verify_deal.text, UNKNOWN);
}

test('cancelling through the page after a failed nonce read frees the wallet, and the next purchase reaches its Agreement CREATE', async (t) => {
  const w = await releaseWorld(t), buyer = await w.linkBuyer();
  // The client has saved its plan of the CREATE when the next read of the wallet's number fails, so no wallet was asked.
  const stopped = await strandedAgreement(w, buyer, { read: 'handoff' }), before = wireCounts(w);
  const { status, body } = await postJson(w.h, `/portal/api/purchase/${stopped.operationId}/decline`, { token: stopped.token, page: 'agreement' });
  assert.deepEqual([status, body.status, body.walletRelease], [200, 'cancelled', { state: 'free', purchaseId: stopped.operationId }], JSON.stringify(body));
  assert.deepEqual([(await stopped.plan()).stage, w.delivered(stopped), wireCounts(w)], ['denied-unsigned', undefined, before], 'the wallet is freed without asking it');
  // The same wallet's next purchase plans its own CREATE, and the wallet fetches exactly that request.
  assert.deepEqual((await w.prepareTool(buyer)).release, { state: 'free', purchaseId: stopped.operationId });
  const next = await strandedAgreement(w, buyer, { read: null }), { delivery, request } = fetchRequest(w, buyer, next);
  assert.deepEqual([(await next.plan()).stage, w.stored(buyer, next).status, delivery.state], ['handoff-issued', 'agreement_pending', 'claimed']);
  const { jobId, owner, artifactKind } = JSON.parse(Buffer.from(request, 'base64'));
  assert.deepEqual([jobId, owner, artifactKind], [next.jobId, buyer.user.wallet.claim, 'Agreement']);
});

test('a payment whose answer is lost is shown as unknown, is never sent again and settles from its readback', async (t) => {
  const { w, p, order } = await world(t), saved = () => w.purchase(order);
  w.node.mode = 'drop-broadcast';
  const answer = await p.pay(order, { async approve() {
    const before = saved();
    for (const time of ['first', 'second']) assert.equal((await w.route(order, 'protocol/recheck')).body.status, 'payment_handoff', `${time} recheck`);
    assert.deepEqual(saved(), before, 'a recheck while the wallet asks its user changes nothing');
    return true;
  } });
  w.node.mode = 'accept';
  const { hash } = answer.data;
  assert.deepEqual([answer.success, answer.error.code, answer.data.state], [false, 'outcome_unknown', 'unknown']);
  // The node took the payment and does not show it yet.
  const payment = w.node.applied.get(hash);
  w.node.applied.delete(hash);
  const sent = left(w, p);
  assert.deepEqual(sent, sentOnce());
  await assertShownUnknown(w, order, 'payment_handoff');
  for (const round of ['first', 'second']) {
    const reported = await p.report(order, answer);
    assert.deepEqual([reported.status, reported.payload ?? null], ['broadcast_reported', null], round);
    assert.match(reported.paymentStatus, UNKNOWN);
    for (const action of ['handoff', 'native-payment/lane', 'protocol/recheck', 'view']) {
      const { body } = await w.route(order, action);
      assert.equal(body.payload ?? null, null, `${round} ${action}`);
      assert.doesNotMatch(String(body.paymentStatus ?? ''), DECIDED, `${round} ${action}`);
      assert.equal(w.status(order), 'broadcast_reported', `${round} ${action}`);
    }
    await assertShownUnknown(w, order, 'broadcast_reported');
  }
  assert.deepEqual(left(w, p), sent, 'nothing was asked, signed or sent again');
  assert.equal(w.coordinates(order).verifiedAt, null);
  w.node.applied.set(hash, payment);
  assert.equal((await w.route(order, 'protocol/recheck')).body.status, 'settled_verified');
  const settled = w.purchase(order);
  assert.deepEqual([settled.coordinates.reportedTxHash, settled.coordinates.observation.observation.txHash], [hash, hash]);
  await w.route(order, 'protocol/recheck');
  await p.report(order, { success: true, data: { hash } }).catch(() => {});
  assert.equal(w.history(order).filter((type) => type === 'settled_verified').length, 1, 'the purchase settles once');
  for (const { status, text } of Object.values(await w.statusTools(order))) {
    assert.equal(status, 'settled_verified');
    assert.match(text, /Paid: one node shows your payment on the chain\./);
  }
  assert.deepEqual(left(w, p), sentOnce(hash));
});

test('a restart after the payment left the wallet keeps one transfer and settles only after readback', async (t) => {
  await t.test('a restart before the wallet signs', async (t) => {
    const { w, p, order } = await world(t), { payload } = w.coordinates(order);
    await w.restartApp();
    assert.deepEqual(w.coordinates(order).payload, payload, 'the saved payment is unchanged');
    const { status, body } = await w.route(order, 'handoff');
    assert.deepEqual([status, body.error, body.payload], [409, 'recovery_held', undefined]);
    // The page still has the payment from before the restart. The relay answers its wallet no more, also not a signed step.
    await p.reload();
    const answer = await p.pay(order), bound = await order.steps.bind();
    assert.deepEqual([answer.success, answer.data.state, bound.status, bound.body.error], [false, 'held', 403, 'relay_access_denied']);
    assert.deepEqual(left(w, p), NOTHING_SENT);
    await assertShownUnknown(w, order, 'payment_handoff');
  });
  await t.test('a restart after the node took the payment and before the report', async (t) => {
    const { w, p, order } = await world(t), answer = await p.pay(order), { hash } = answer.data;
    assert.equal(answer.success, true);
    const payment = w.node.applied.get(hash);
    w.node.applied.delete(hash);
    await w.restartApp();
    assert.equal(w.status(order), 'payment_handoff', 'nothing has read the payment back yet');
    await assertHeldActions(w, order, { signed: true });
    const before = await w.saved();
    await assertShownUnknown(w, order, 'payment_handoff');
    assert.deepEqual(await w.saved(), before, 'reading the status writes nothing');
    w.node.applied.set(hash, payment);
    const reported = await p.report(order, answer);
    assert.notEqual(reported.status, 'settled_verified', 'the report alone settles nothing');
    assert.equal((await w.route(order, 'protocol/recheck')).body.status, 'settled_verified');
    assert.equal(w.coordinates(order).reportedTxHash, hash);
    assert.deepEqual(left(w, p), sentOnce(hash));
  });
});

test('after a restart the page\'s recheck of a paid purchase only reads', async (t) => {
  const { w, p, order } = await world(t), answer = await p.pay(order), { hash } = answer.data;
  assert.equal((await p.report(order, answer)).status, 'settled_verified');
  await w.restartApp();
  const recheck = () => w.h.app.services.purchases.verifyDeal({ accountId: w.buyer.accountId, operationId: order.id, attachOnly: true });
  const kept = async () => ({ saved: await w.saved(), left: left(w, p), asked: [p.requests().length, w.counters.walletRequests, w.counters.sellerRequests] }), before = await kept();
  const answers = [await recheck(), await recheck(), ...await Promise.all([recheck(), recheck()])];
  assert.deepEqual(answers.map(({ operation, verification }) => [operation.status, verification.outcome]), Array(4).fill(['settled_verified', 'readback_only']));
  assert.deepEqual(await kept(), before);
  assert.deepEqual(before.left, sentOnce(hash));
});

test('after a restart a purchase nobody approved is not paid by a check or a repeated request, and a new purchase pays once', async (t) => {
  const w = await startToDeliveryWorld(t, { settings: { purchaseLimits: { ...PURCHASE_LIMITS, maxUnpaidPerAccount: 3, maxUnpaidPerWallet: 3 } } }), p = await pageWallet(w);
  const { operation: { id }, approvalUrl } = await w.prepare('waiting'), order = { id, token: tokenFrom(approvalUrl) }, { accountId, wallet } = w.buyer;
  // The seller's commitment is saved, and the purchase waits for its buyer's approval.
  const { state } = w.purchase(order).operation, at = new Date().toISOString();
  Object.assign(state.protocol, { stage: 'seller-committed', commitment: { contentHash: 'c'.repeat(64), committedAt: at, verifiedAt: at } });
  w.h.app.db.prepare("UPDATE operations SET status = 'awaiting_approval', state = ? WHERE id = ?").run(JSON.stringify(state), id);
  await w.restartApp();
  const { purchases } = w.h.app.services, sellers = w.counters.sellerRequests;
  const unpaid = (what) => assert.deepEqual([w.status(order), w.coordinates(order), w.counters.sellerRequests], ['awaiting_approval', null, sellers], what);
  for (const ask of [async (work) => [await work(), await work()], (work) => Promise.all([work(), work()])]) {
    for (const { operation } of await ask(() => purchases.verifyDeal({ accountId, operationId: id, attachOnly: true }))) assert.equal(operation.status, 'awaiting_approval');
    unpaid('the automatic check');
    const refused = { handoff: {}, challenge: { address: wallet }, approve: { challengeId: 'chl_unknown', signature: '00'.repeat(64) } };
    for (const [action, given] of Object.entries(refused)) {
      for (const { status, body } of await ask(() => w.route(order, action, given))) assert.deepEqual([status, body.error, body.payload ?? null], [409, 'recovery_held', null], action);
      unpaid(action);
    }
    for (const { body } of await ask(() => w.route(order, 'protocol/recheck'))) assert.equal(body.payload ?? null, null);
    unpaid('the recheck');
    for (const read of await ask(() => w.statusTools(order))) for (const { status } of Object.values(read)) assert.equal(status, 'awaiting_approval');
    unpaid('the status tools');
  }
  assert.deepEqual(left(w, p), NOTHING_SENT);
  // The next purchase's own Agreement CREATE is the first of its two transactions, and its one payment the second.
  const next = await w.handedOut('next');
  assert.deepEqual(left(w, p), { ...NOTHING_SENT, nodeCalls: { confirmTx: 1, broadcastTx: 1 } });
  const answer = await p.pay(next);
  assert.equal((await p.report(next, answer)).status, 'settled_verified');
  assert.deepEqual(left(w, p), { ...sentOnce(answer.data.hash), nodeCalls: { confirmTx: 2, broadcastTx: 2 } });
  unpaid('the paid purchase beside it');
  // With the shipped limits the purchase still open takes the account's one place.
  await w.restartApp({ settings: {} });
  assert.deepEqual(w.h.config.purchaseLimits, PURCHASE_LIMITS);
  const operations = () => w.h.app.db.prepare('SELECT id, status FROM operations ORDER BY id').all(), known = operations();
  await assert.rejects(w.prepare('one more'), { code: 'unpaid_purchase_account_limit' });
  assert.deepEqual(operations(), known, 'no purchase is saved');
  unpaid('the refused purchase beside it');
});

test('reading the payment status while buying is off or the purchase is held changes nothing and answers unknown when it cannot be read', async (t) => {
  const setups = {
    'the stop file is there': { arrange: (w) => writeFileSync(join(w.h.dataDir, 'KILL'), '') },
    'the purchase is held after a restart': { arrange: (w) => w.restartApp() },
    'the node cannot be read': { arrange: (w) => { w.node.fetch = async () => { throw new TypeError('TEST the node does not answer'); }; }, unread: true },
  };
  for (const [name, { arrange, unread }] of Object.entries(setups)) await t.test(name, async (t) => {
    const { w, p, order } = await world(t);
    w.node.mode = 'drop-broadcast';
    const { hash } = (await p.pay(order)).data;
    w.node.mode = 'accept';
    w.node.applied.delete(hash);
    const { key, record } = await w.retainLane(order);
    await arrange(w);
    const { purchases } = w.h.app.services, read = (token = order.token) => purchases.nativePaymentLaneRead({ operationId: order.id, token, key });
    const kept = async () => ({ saved: await w.saved(), recovery: w.recovery(order), left: left(w, p), asked: [p.requests().length, w.counters.walletRequests, w.counters.sellerRequests, w.captured.bridges.length] });
    const before = await kept();
    await assert.rejects(read('x'.repeat(order.token.length)), { code: 'not_found' });
    for (const time of ['first', 'second']) {
      if (unread) await assert.rejects(read(), { message: 'request failed' }, `${time} read`);
      else assert.deepEqual(await read(), { record: { readback: true, retained: record } }, `${time} read`);
      const { status, body } = await w.route(order, 'native-payment/readback', { key });
      assert.deepEqual([status, body.error, body.record?.retained], unread ? [503, 'upstream_unavailable', undefined] : [200, undefined, record]);
      await assertShownUnknown(w, order, 'payment_handoff');
    }
    assert.deepEqual(await kept(), before);
  });
});

test('a payment withheld before its send can be cancelled, and an uncertain one stays locked with nothing changed', async (t) => {
  await t.test('stopped before its send', async (t) => {
    const { w, p, order } = await world(t), { fetch } = w.node;
    // The buyer approves, and the wallet then cannot check the network it is about to sign for.
    const answer = await p.pay(order, { approve() { w.node.fetch = async () => { throw new TypeError('TEST the node does not answer'); }; return true; } });
    w.node.fetch = fetch;
    const stopped = left(w, p);
    assert.deepEqual([answer.success, answer.data.hash, stopped], [false, undefined, { ...NOTHING_SENT, dialogs: 1 }]);
    assert.equal((await p.report(order, answer)).status, 'payment_handoff');
    assert.equal((await w.route(order, 'protocol/recheck')).body.status, 'payment_handoff');
    const { cancelled, status } = await w.cancelTool(order);
    assert.deepEqual([cancelled, status, left(w, p)], [true, 'cancelled', stopped]);
    assert.equal((await w.prepare('next')).operation.status, 'agreement_pending', 'the wallet is free for the next purchase');
  });
  await t.test('its send cannot be proven', async (t) => {
    const { w, p, order } = await world(t);
    await p.pay(order, { stopAfter: 'signature' });
    const stopped = left(w, p);
    const unproven = async () => {
      const before = await w.saved(), { status, body } = await w.route(order, 'protocol/recheck');
      assert.deepEqual([status, body.error], [409, 'payment_recovery_uncertain']);
      assert.deepEqual(await w.saved(), before, 'the recheck changes no row and no journal entry');
      await assert.rejects(w.prepare('next'), unresolved(order));
    };
    await unproven();
    const { coordinates } = w.purchase(order), first = await w.cancelTool(order);
    assert.deepEqual([first.cancelled, first.status, w.coordinates(order)], [false, 'payment_uncertain', coordinates]);
    const locked = async () => {
      const before = await w.saved(), { cancelled, status } = await w.cancelTool(order);
      assert.deepEqual([cancelled, status], [false, 'payment_uncertain']);
      assert.deepEqual(await w.saved(), before, 'a further cancel changes no row and no journal entry');
      await unproven();
    };
    await locked();
    // The claim of the signature lease runs out with time. The relay's own record of the lease stays, and holds the wallet alone.
    const { clientJournal } = w.h.app.services, [key, lease] = (await clientJournal.entries()).find(([name]) => name.startsWith('devnet/transfer-claims/'));
    assert.equal(lease.claims.length, 1);
    await clientJournal.put(key, { ...lease, claims: lease.claims.map((claim) => ({ ...claim, expiresAt: new Date(0).toISOString() })) });
    await locked();
    await assertShownUnknown(w, order, 'payment_uncertain');
    assert.equal(w.events(order, 'payment_uncertain').length, 1);
    assert.deepEqual(w.events(order, 'cancelled'), []);
    assert.deepEqual(left(w, p), stopped);
  });
});

// Restarts the app and asks for the buyer's cancel of `order`. `change` runs before the restart and `after` behind it. Resolves the
// cancel's answer and what it did beside it: buyer sessions opened, seller requests, and the saved state on both sides.
async function cancelAfterRestart(t, { stop, change, after } = {}) {
  const { w, p, order } = await world(t), answer = await p.pay(order, stop ?? { approve: () => false });
  await change?.({ w, p, order, answer });
  await w.restartApp();
  await after?.({ w, p, order, answer });
  const before = { row: w.recovery(order), coordinates: w.coordinates(order), left: left(w, p), requests: p.requests().length, sellers: w.counters.sellerRequests, sessions: w.captured.protocols.length, saved: await w.saved() };
  const cancel = await w.cancelTool(order);
  assert.deepEqual([left(w, p), p.requests().length, w.counters.sellerRequests], [before.left, before.requests, before.sellers], 'the cancel asks no wallet and no seller, and signs and sends nothing');
  return { w, p, order, answer, before, cancel, sessions: w.captured.protocols.length - before.sessions };
}
// A refused cancel: it writes nothing and opens no buyer session, and the purchase keeps its status and its wallet.
async function assertKept({ w, order, before, cancel, sessions }) {
  assert.deepEqual([cancel, sessions, w.status(order)], [{ error: 'recovery_held' }, 0, 'payment_handoff']);
  assert.deepEqual(await w.saved(), before.saved, 'the refused cancel writes nothing');
  await assert.rejects(w.prepare('next'), unresolved(order));
}
const challenges = (w) => w.h.app.db.prepare('SELECT count(*) AS n FROM challenges').get().n;

test('after a restart a cancel ends a handed-out payment only when nothing was signed or sent, and every other action stays refused', async (t) => {
  await t.test('its wallet bound the payment and asked for no signature', async (t) => {
    const { w, order, before, cancel, sessions } = await cancelAfterRestart(t, { stop: { stopAfter: 'bind' } });
    assert.deepEqual([cancel.cancelled, cancel.status, sessions], [true, 'cancelled', 0]);
    assert.deepEqual([before.row.state, w.recovery(order).state], ['recovered', 'terminal']);
    assert.deepEqual(w.history(order).slice(-2), ['payment_close_checked', 'cancelled']);
    assert.deepEqual(w.coordinates(order), before.coordinates, 'the saved payment stays');
    const bound = await order.steps.bind();
    assert.deepEqual([bound.status, bound.body.error], [403, 'relay_access_denied']);
    await assertHeldActions(w, order);
    assert.equal((await w.prepare('next')).operation.status, 'agreement_pending', 'the wallet is free for the next purchase');
  });
  await t.test('a saved cancellation stays held on restart through status reads and a repeat without withdrawal proof', async (t) => {
    const { w, order, cancel } = await cancelAfterRestart(t, { stop: { stopAfter: 'bind' } });
    assert.deepEqual([cancel.cancelled, cancel.status], [true, 'cancelled']);
    await w.restartApp();
    const held = () => w.h.app.services.purchases.status(w.buyer.accountId, order.id).recoveryHeld;
    const unchanged = async (before) => {
      assert.equal(held(), true);
      assert.deepEqual(await w.saved(), before);
    };
    const saved = await w.saved();
    assert.equal(held(), true);
    const { status, body } = await w.route(order, 'view');
    assert.deepEqual([status, body.status, body.recoveryHeld, body.walletRelease], [200, 'cancelled', true, undefined]);
    await unchanged(saved);
    for (const name of ['get_purchase_status', 'verify_deal']) {
      const answer = await w.buyer.user.call(name, { operationId: order.id });
      assert.deepEqual([answer.ok, answer.value.status], [true, 'cancelled']);
      if (name === 'get_purchase_status') assert.equal(answer.value.recoveryHeld, true);
      await unchanged(saved);
    }
    assert.equal(w.h.app.db.prepare('UPDATE operations SET withdrawn_at = NULL WHERE id = ? AND withdrawn_at IS NOT NULL').run(order.id).changes, 1);
    const incomplete = await w.saved();
    assert.deepEqual(await w.cancelTool(order), { error: 'recovery_held' });
    await unchanged(incomplete);
    const decline = await w.route(order, 'decline', { page: 'agreement' });
    assert.deepEqual([decline.status, decline.body.status, decline.body.walletRelease], [200, 'cancelled', undefined]);
    await unchanged(incomplete);
  });
  await t.test('nothing was signed and no wallet request was made', async (t) => {
    const kept = await cancelAfterRestart(t, { async after({ w, order }) {
      const opened = w.captured.protocols.length, coordinates = w.coordinates(order), { wallet } = w.buyer;
      await assertHeldActions(w, order);
      for (const [action, body] of [['challenge', { address: wallet }], ['approve', { challengeId: 'chl_unknown', signature: '00'.repeat(64) }]]) {
        const { status, body: { error } } = await w.route(order, action, body);
        assert.deepEqual([status, error], [409, 'recovery_held'], action);
      }
      // With a live Start, no new challenge is made for the CREATE that the wallet fetched before the restart.
      const start = w.h.app.services.switchOn.starts.issue(w.purchase(order).operation, wallet);
      const made = challenges(w), refused = await w.route(order, 'agreement-create/challenge', { start: start.id });
      assert.deepEqual([refused.status, refused.body], [409, { error: 'recovery_held', message: 'recovery_held' }]);
      assert.equal(challenges(w), made, 'no challenge is saved');
      assert.equal(w.captured.protocols.length, opened, 'no refused action opens a buyer session');
      assert.deepEqual(w.coordinates(order), coordinates);
    } });
    await assertKept(kept);
    await assertHeldActions(kept.w, kept.order);
  });
  const cases = {
    'the wallet signed and the answer was lost': { stop: {}, change({ w, answer }) { w.node.applied.delete(answer.data.hash); }, sent: true },
    // A reported hash beside a grant that no wallet request signed makes the lane unknown.
    'a hash was reported': { bound: true, change({ w, order }) { w.h.app.db.prepare('UPDATE write_coordinates SET reported_tx_hash = ? WHERE operation_id = ?').run('e'.repeat(64), order.id); } },
    'a hash was reported for a payment that its wallet bound': { stop: { stopAfter: 'bind' }, bound: true,
      change({ w, order }) { w.h.app.db.prepare('UPDATE write_coordinates SET reported_tx_hash = ? WHERE operation_id = ?').run('e'.repeat(64), order.id); } },
    'the relay\'s records cannot be read': { after({ w }) { w.h.app.db.exec('ALTER TABLE signed_relay_grants RENAME TO unreadable_grants'); }, unreadable: true },
  };
  for (const [name, { sent = false, bound = sent, unreadable = false, ...steps }] of Object.entries(cases)) await t.test(name, async (t) => {
    const kept = await cancelAfterRestart(t, steps), { w, p, order } = kept;
    await assertKept(kept);
    assert.deepEqual(left(w, p).signatures, sent ? 1 : 0);
    await assertHeldActions(w, order, { signed: bound, unreadable });
  });
  const linkAgain = ({ w, order }) => {
    const { accountId, wallet: address } = w.buyer, { accounts } = w.h.app.services;
    w.h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(address);
    assert.equal(accounts.linkWallet({ accountId, address, challengeId: 'chl_linked_again' }).alreadyLinked, false);
    assert.notEqual(accounts.walletLinkGeneration(address), w.recovery(order).binding_generation);
  };
  const unproven = {
    'without a recovery row': { change: ({ w, order }) => { w.h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(order.id); } },
    'with the wallet linked again before the restart': { change: linkAgain },
    'with the wallet linked again after the restart': { after: linkAgain },
  };
  for (const [name, steps] of Object.entries(unproven)) await t.test(name, async (t) => {
    await assertKept(await cancelAfterRestart(t, steps));
  });
  await t.test('a payment the node shows is found, not cancelled', async (t) => {
    let payment;
    const kept = await cancelAfterRestart(t, { stop: {}, change({ w, order, answer: { data: { hash } } }) {
      payment = w.node.applied.get(hash);
      w.node.applied.delete(hash);
      w.h.app.db.prepare('UPDATE write_coordinates SET reported_tx_hash = ? WHERE operation_id = ?').run(hash, order.id);
    }, async after({ w, order }) {
      assert.deepEqual(await w.cancelTool(order), { error: 'recovery_held' });
      // Let startup readback finish before showing the payment to the next cancel and the page recheck.
      await until(() => w.h.logs.map((line) => JSON.parse(line))
        .some(({ event, operationId }) => event === 'purchase_restart_readback' && operationId === order.id));
      w.node.applied.set(payment.hash, payment);
    } });
    const { w, p, order, answer } = kept;
    await assertKept(kept);
    // The page's recheck then reads the payment back and takes the paid purchase off hold.
    const onHold = () => w.h.app.services.purchases.status(w.buyer.accountId, order.id).recoveryHeld;
    assert.equal(onHold(), true);
    assert.equal((await w.route(order, 'protocol/recheck')).body.status, 'settled_verified');
    assert.equal(onHold(), false);
    assert.deepEqual([w.coordinates(order).observation.observation.txHash, left(w, p)], [answer.data.hash, sentOnce(answer.data.hash)]);
  });
});

test('a declined payment or a wallet locked during the approval leaves the purchase open and uses nothing up', async (t) => {
  const stops = { user_rejected: () => false, locked: (_request, session) => { session.lock(); return true; } };
  for (const [code, approve] of Object.entries(stops)) for (const restarted of [false, true]) {
    await t.test(`${code}${restarted ? ' and a restart' : ''}`, async (t) => {
      const { w, p, order } = await world(t), nonce = w.nonce();
      const answer = await p.pay(order, { approve });
      assert.deepEqual([answer.success, answer.error.code, answer.data.hash], [false, code, undefined]);
      const untouched = () => {
        assert.deepEqual(left(w, p), { ...NOTHING_SENT, dialogs: 1 });
        assert.deepEqual([w.nonce(), p.records(order), w.laneOf(order)], [nonce, [], 'unsigned']);
      };
      untouched();
      await assertShownUnknown(w, order, 'payment_handoff');
      assert.equal((await p.report(order, answer)).status, 'payment_handoff');
      await assertShownUnknown(w, order, 'payment_handoff');
      assert.equal((await w.route(order, 'handoff')).body.payload ?? null, null, 'the payment is handed out once');
      if (restarted) {
        await w.restartApp();
        await assertShownUnknown(w, order, 'payment_handoff');
        await assertHeldActions(w, order);
        assert.equal((await p.report(order, answer)).status, 'payment_handoff');
        assert.equal((await w.route(order, 'protocol/recheck')).body.status, 'payment_handoff');
      }
      await assert.rejects(w.prepare('next'), unresolved(order), 'the wallet stays held until the buyer cancels');
      // After a restart nothing on record shows that no page got this payment, so the cancel is refused and writes nothing.
      const row = w.recovery(order), saved = await w.saved(), { cancelled, status, error } = await w.cancelTool(order);
      assert.deepEqual({ cancelled, status, error }, restarted ? { cancelled: undefined, status: undefined, error: 'recovery_held' } : { cancelled: true, status: 'cancelled', error: undefined });
      for (const { status: shown } of Object.values(await w.statusTools(order))) assert.equal(shown, restarted ? 'payment_handoff' : 'cancelled');
      untouched();
      assert.deepEqual([w.recovery(order), row.state], [row, restarted ? 'recovered' : 'active'], 'the cancel leaves the recovery row as it is');
      if (!restarted) return;
      assert.deepEqual(await w.saved(), saved, 'the refused cancel writes nothing');
      await assertHeldActions(w, order);
      await assert.rejects(w.prepare('next'), unresolved(order));
    });
  }
});
