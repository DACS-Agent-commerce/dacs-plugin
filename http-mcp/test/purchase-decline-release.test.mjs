// A payment the wallet stopped, from the page's report to the buyer's cancel and the next purchase, over the enabled app. The
// wallet is freed only on saved proof. Every doubt keeps it held.
import './helpers/lift-purchase-hold.mjs';
import { transport } from './helpers/signed-transport-calls.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const { declinedPaymentWorld, NETWORK_INFO } = await import('./helpers/declined-payment-world.mjs'), { toolRaw } = await import('./helpers/flows.mjs');
const { verifiedOffer } = await import('./helpers/admitted-session.mjs'), { recordOf } = await import('./helpers/payment-close-world.mjs');
const { postJson, readsClaimedCreate } = await import('./helpers/switch-on-world.mjs');
const { PURCHASE_LIMITS } = await import('../src/config.mjs');

// Longer than the client's 30-second signature lease.
const PAST_LEASE_MS = 31_000;
const REFUSED = { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } };
const UNTOUCHED = { dialogs: 0, signatures: 0, relayed: 0, confirms: [], broadcasts: [] };
const HELD = { cancelled: false, status: 'payment_uncertain' }, FREED = { cancelled: true, status: 'cancelled' };
const unresolved = ({ id }) => (error) => error.code === 'unresolved_payment' && error.details.operationId === id;

// Every late request for `order` is refused at the relay's admission, before the transport.
async function assertLateRequestsRefused(w, order) {
  const calls = transport.calls.length;
  assert.deepEqual(await w.lateRequests(order), Array(5).fill(REFUSED));
  assert.equal(transport.calls.length, calls, 'no late request reaches the transport');
}

// The wallet stopped `a` with `code` before it asked the relay for anything: the report frees nothing, the buyer's cancel does,
// and the wallet then pays its next purchase once.
async function assertReleasedByCancel(w, a, code, dialogs) {
  assert.deepEqual(w.seen(), { ...UNTOUCHED, dialogs });
  assert.equal((await w.report(a, code)).status, 'payment_handoff');
  assert.deepEqual(w.events(a, 'handoff_not_issued'), [{ code }]);
  await assert.rejects(w.prepare('next'), unresolved(a));
  assert.deepEqual(await w.cancel(a), FREED);
  const b = await w.handedOut('next');
  assert.notEqual(b.id, a.id);
  return b;
}

test('a declined payment is cancelled and the same wallet pays its next purchase once', async (t) => {
  const held = spawnSync(process.execPath, [fileURLToPath(new URL('./helpers/read-purchase-hold.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(held.stdout, 'true\n', `only this process lifts the hold: ${held.stderr}`);
  const w = await declinedPaymentWorld(t), a = await w.handedOut('first');
  assert.deepEqual((await w.pay(a, { fails: { step: 'dialog', code: 'user_rejected' } })).refused, ['dialog', null, 'user_rejected']);
  const b = await assertReleasedByCancel(w, a, 'user_rejected', 1), { hash, refused } = await w.pay(b);
  assert.equal(refused, null);
  assert.deepEqual(w.seen(), { dialogs: 2, signatures: 1, relayed: 5, confirms: [hash], broadcasts: [hash] });
});

test('a payment the wallet stops at the fee read is released the same way', async (t) => {
  for (const code of ['upstream_unavailable', 'unsupported']) {
    await t.test(code, async (t) => {
      const w = await declinedPaymentWorld(t), a = await w.handedOut('first');
      assert.deepEqual((await w.pay(a, { fails: { step: 'fee', code } })).refused, ['fee', null, code]);
      await assertReleasedByCancel(w, a, code, 0);
    });
  }
});

function assertClosedBeforeSigning(w, order) {
  const { payloadHash, nonceFence } = w.coordinates(order);
  assert.deepEqual(w.events(order, 'payment_close_checked'), [{ payloadHash, nonceFence }]);
  assert.equal(w.events(order, 'cancelled').length, 1);
  const grant = w.h.app.db.prepare(`SELECT expires_at, lease_hash, confirmed_hash,
    EXISTS(SELECT 1 FROM relay_capabilities r WHERE r.capability_hash=g.capability_hash) AS live
    FROM signed_relay_grants g WHERE operation_id=? AND kind='pay'`).get(order.id);
  assert.deepEqual({ ...grant }, { expires_at: 0, lease_hash: null, confirmed_hash: null, live: 0 });
}

test('the relay records a close before signing or keeps the payment held', async (t) => {
  // The step the wallet stops after, whether the node's answer to it is lost, and what the payment left at the relay and the node.
  const stops = {
    'after bind': { last: 'bind', relayed: 1, sent: [0, 0] },
    'after the signature': { last: 'sign', relayed: 2, sent: [0, 0] },
    'after the confirmation': { last: 'confirmTx', relayed: 3, sent: [1, 0] },
    'after the broadcast': { last: 'broadcastTx', relayed: 5, sent: [1, 1] },
    'after a broadcast whose answer is lost': { last: 'broadcastTx', lost: true, relayed: 5, sent: [1, 1] },
    'after a broadcast whose answer is lost and that the node does not know': { last: 'broadcastTx', lost: true, known: false, relayed: 5, sent: [1, 1] },
  };
  for (const [name, { last, lost = false, known = true, relayed, sent: [confirms, broadcasts] }] of Object.entries(stops)) {
    await t.test(name, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const w = await declinedPaymentWorld(t), a = await w.handedOut('first');
      if (lost) w.node.mode = 'drop-broadcast';
      const { hash, refused } = await w.pay(a, { last });
      assert.equal(refused?.[0], lost ? 'broadcastTx' : undefined);
      const seen = w.seen();
      assert.deepEqual(seen, { dialogs: 1, signatures: last === 'bind' ? 0 : 1, relayed, confirms: Array(confirms).fill(hash), broadcasts: Array(broadcasts).fill(hash) });
      t.mock.timers.tick(PAST_LEASE_MS);
      const closes = last === 'bind' && readsClaimedCreate(w.captured.serviceOptions.at(-1).protocol);
      assert.equal((await w.report(a, 'user_rejected')).status, 'payment_uncertain');
      await assert.rejects(w.prepare('next'), unresolved(a));
      assert.deepEqual(await w.cancel(a), closes ? FREED : HELD);
      if (closes) assertClosedBeforeSigning(w, a);
      else await assert.rejects(w.prepare('next'), unresolved(a));
      assert.equal(w.laneOf(a), 'signed');
      assert.deepEqual(w.seen(), seen, 'nothing more was asked, signed or sent');
      if (!lost) return;
      // The page's recheck asks the node for the payment by the hash the relay itself kept. Only the node's own row for that hash,
      // equal to the saved signed copy, settles the purchase, and only then may the wallet have a next one.
      assert.equal(w.coordinates(a).reportedTxHash, null);
      if (!known) w.node.applied.delete(hash);
      assert.equal((await w.recheck(a)).status, known ? 'settled_verified' : 'broadcast_reported');
      const { reportedTxHash, verifiedAt, observation: { observation } } = w.coordinates(a);
      assert.deepEqual([reportedTxHash, verifiedAt !== null, observation.status], [hash, known, known ? 'included' : 'not-found']);
      if (known) assert.equal(observation.txHash, hash);
      assert.equal(w.laneOf(a), 'signed');
      assert.deepEqual(w.seen(), seen, 'the recheck sends nothing');
      if (known) assert.equal((await w.prepare('next')).created, true); else await assert.rejects(w.prepare('next'), unresolved(a));
      assert.deepEqual(w.seen(), seen);
    });
  }
});

// The buyer's cancel through the tool, with the sentence of its answer. The purchase's own number reads as `<id>`.
async function cancelText(w, { id }) {
  const { isError, content, structuredContent } = await toolRaw(w.h, w.buyer.user, 'cancel_wallet_handoff', { operationId: id });
  return { isError: isError === true, status: structuredContent?.status, cancelled: structuredContent?.cancelled, text: content.map(({ text }) => text).join('\n').replaceAll(id, '<id>') };
}

// The answer to a cancel of a payment that stays held, with the sentence the client itself gives for one that a request signed.
const HELD_ANSWER = { isError: false, status: 'payment_uncertain', cancelled: false,
  text: 'Not cancelled: nothing shows that this payment was never sent. <id> is read back only (get_purchase_status, verify_deal); nothing is ever resent.' };
// What is saved about the reported transaction of `order`: its hash, the hash and state that were read for it, and the check that settles.
const reportedOf = (w, order) => { const { reportedTxHash, observation, verifiedAt } = w.coordinates(order); return [reportedTxHash, observation?.txHash, observation?.txStatus, verifiedAt]; };

// The payment of `order` is paid, the chain takes it as failed, and the page reports its hash. Resolves that hash.
async function payFailing(w, order) {
  const { hash, refused } = await w.pay(order);
  assert.equal(refused, null);
  w.node.failed.add(hash);
  await w.reportHash(order, hash);
  assert.equal((await w.recheck(order)).status, 'payment_uncertain');
  assert.deepEqual(reportedOf(w, order), [hash, hash, 'failed', null]);
  return hash;
}

test('a payment that failed on the chain is cancelled once, and the same wallet pays its next purchase', async (t) => {
  const w = await declinedPaymentWorld(t), a = await w.handedOut('first'), failed = await payFailing(w, a), seen = w.seen();
  await assert.rejects(w.prepare('next'), unresolved(a));
  assert.deepEqual(await w.cancel(a), FREED);
  assert.deepEqual([w.status(a), w.laneOf(a), w.events(a, 'cancelled').length, reportedOf(w, a)], ['cancelled', 'signed', 1, [failed, failed, 'failed', null]]);
  const saved = recordOf(w.h.app.db), again = await cancelText(w, a);
  assert.equal(again.isError, true);
  assert.match(again.text, /purchase is cancelled and cannot be cancelled/);
  assert.equal(recordOf(w.h.app.db), saved, 'a second cancel changes nothing');
  assert.deepEqual(w.seen(), seen, 'nothing more was asked, signed or sent');
  const b = await w.handedOut('next'), { hash } = await w.pay(b);
  await w.reportHash(b, hash);
  assert.deepEqual([w.status(b), w.status(a), w.seen().broadcasts], ['settled_verified', 'cancelled', [failed, hash]]);
});

test('the failed hash of an earlier payment frees nothing for a later payment with the same number', async (t) => {
  // This server allows two open purchases, and both are agreed before the first payment. The later one is of version 2 of the
  // Listing, which has another price. The first payment fails and is cancelled, then the later one is paid.
  async function laterPaid(t, options) {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const w = await declinedPaymentWorld(t, { settings: { purchaseLimits: { ...PURCHASE_LIMITS, maxUnpaidPerAccount: 2, maxUnpaidPerWallet: 2 } } });
    w.hooks.afterVerify = ({ version }, offer) => {
      if (version === 2) Object.assign(offer, verifiedOffer({ ...offer, listing: { ...offer.listing, listingVersion: 2, pricing: { kind: 'fixed', price: { amount: '2', currency: 'DEM' } } } }));
    };
    const first = await w.agreed('first'), later = await w.agreed('later', { version: 2 }), a = await w.payable(first), failed = await payFailing(w, a);
    assert.deepEqual(await w.cancel(a), FREED);
    const p = await w.payable(later);
    assert.deepEqual([p.transfer.nonce, p.transfer.amountOs === a.transfer.amountOs], [a.transfer.nonce, false]);
    if (options.lost) w.node.mode = 'drop-broadcast';
    const { hash, refused } = await w.pay(p, options);
    assert.equal(refused?.[0], options.lost ? 'broadcastTx' : undefined);
    w.node.applied.delete(hash);
    // The signature lease ends, and the wallet's next request gives its node connection back.
    t.mock.timers.tick(PAST_LEASE_MS);
    assert.equal((await p.steps.bind()).status, 200);
    return { w, a, p, failed, hash, lost: options.lost };
  }
  // The failed hash is reported on the later payment, whose cancel then frees nothing.
  async function assertHeld({ w, p, failed, hash, lost }) {
    const rejects = readsClaimedCreate(w.captured.serviceOptions.at(-1).protocol);
    assert.equal((await w.reportHash(p, failed)).status, 'payment_uncertain');
    if (rejects) {
      assert.deepEqual(w.events(p, 'pointer_rejected'), [{ txHash: failed, reason: "the failed transaction is not shown to be this purchase's own payment" }]);
      assert.deepEqual(reportedOf(w, p), [null, failed, undefined, null]);
      if (lost) {
        assert.equal((await w.recheck(p)).status, 'broadcast_reported');
        assert.deepEqual(reportedOf(w, p), [hash, hash, undefined, null]);
      } else {
        const { status, body } = await postJson(w.h, `/portal/api/purchase/${p.id}/protocol/recheck`, { token: p.token });
        assert.deepEqual([status, body.error], [409, 'payment_recovery_uncertain']);
        assert.deepEqual(reportedOf(w, p), [null, failed, undefined, null]);
      }
    } else {
      assert.equal((await w.recheck(p)).status, 'payment_uncertain');
      assert.deepEqual(reportedOf(w, p), [failed, failed, 'failed', null]);
    }
    const seen = w.seen();
    const status = rejects && lost ? 'broadcast_reported' : 'payment_uncertain';
    for (const time of ['first', 'second']) assert.deepEqual(await cancelText(w, p), { ...HELD_ANSWER, status }, `the ${time} cancel`);
    assert.deepEqual([w.status(p), w.laneOf(p), w.events(p, 'cancelled').length], [status, 'signed', 0]);
    await assert.rejects(w.prepare('next'), unresolved(p));
    assert.deepEqual(w.seen(), seen, 'nothing more was asked, signed or sent');
  }
  // The later payment lands, and the page reports its own hash.
  const land = async ({ w, p, hash }) => { w.node.applied.set(hash, w.node.confirms.find((tx) => tx.hash === hash)); await w.reportHash(p, hash); };

  await t.test('signed and confirmed: it stays held and settles from its kept copy once it is on the chain', async (t) => {
    const paid = await laterPaid(t, { last: 'confirmTx' }), { w, a, p, failed, hash } = paid;
    await assertHeld(paid);
    // Its own hash, reported while it is not on the chain, settles nothing.
    await w.reportHash(p, hash);
    assert.deepEqual([w.status(p) === 'settled_verified', w.coordinates(p).verifiedAt ?? null], [false, null]);
    await assert.rejects(w.prepare('next'), unresolved(p));
    // This payment was not broadcast here. The settlement compares the chain's answer with the copy kept at the confirmation.
    await land(paid);
    assert.deepEqual([w.status(p), w.status(a), w.seen().broadcasts], ['settled_verified', 'cancelled', [failed]]);
    assert.deepEqual([w.coordinates(p).reportedTxHash, w.events(p, 'cancelled').length], [hash, 0]);
    assert.equal((await w.prepare('next')).created, true);
  });

  await t.test('sent, with the answer lost: it stays held and settles when it lands', async (t) => {
    const paid = await laterPaid(t, { lost: true }), { w, a, p, failed, hash } = paid;
    await assertHeld(paid);
    await land(paid);
    assert.deepEqual([w.status(p), w.status(a), w.seen().broadcasts], ['settled_verified', 'cancelled', [failed, hash]]);
    assert.equal((await w.prepare('next')).created, true);
  });
});

test('a payment that was saved as failed stays held while the chain gives no fresh answer about it', async (t) => {
  const reply = (response, result = 200) => Response.json({ result, response, require_reply: false, extra: null }), refused = () => reply('error', 400);
  const rows = [['no answer', () => { throw new Error('TEST no answer'); }], ['a refusal', refused],
    ['an answer that does not know it', (message) => message === 'getTransactionStatus' ? reply({ state: 'unknown' }) : refused()],
    ['the answer for another failed transaction', async (message, own) => message === 'getTransactionStatus' ? own() : reply({ ...(await (await own()).json()).response, hash: 'c'.repeat(64) })]];
  for (const [name, answer] of rows) await t.test(name, async (t) => {
    const w = await declinedPaymentWorld(t), a = await w.handedOut('first'), failed = await payFailing(w, a), { fetch } = w.node, asked = [];
    w.node.fetch = async (input, init) => {
      const { message, data } = (init?.body && JSON.parse(init.body).params?.[0]) || {};
      if (!['getTxByHash', 'getTransactionStatus'].includes(message)) return fetch(input, init);
      asked.push(data.hash);
      return answer(message, () => fetch(input, init));
    };
    const seen = w.seen();
    for (const time of ['first', 'second']) {
      const before = asked.length, { cancelled } = await cancelText(w, a);
      assert.notEqual(cancelled, true, `the ${time} cancel`);
      assert.ok(asked.length > before && asked.every((hash) => hash === failed), `the ${time} cancel asks the chain again about this payment`);
      assert.deepEqual([w.status(a), w.laneOf(a), w.events(a, 'cancelled').length], ['payment_uncertain', 'signed', 0]);
    }
    await assert.rejects(w.prepare('next'), unresolved(a));
    assert.deepEqual(w.seen(), seen, 'nothing more was asked, signed or sent');
    w.node.fetch = fetch;
    assert.deepEqual(await w.cancel(a), FREED);
  });
});

test('a payment that was saved as failed and that the chain now shows as included is settled by the cancel, not ended', async (t) => {
  const w = await declinedPaymentWorld(t), a = await w.handedOut('first'), hash = await payFailing(w, a), seen = w.seen();
  w.node.failed.delete(hash);
  assert.deepEqual(await w.cancel(a), { cancelled: false, status: 'settled_verified' });
  assert.deepEqual([w.status(a), w.events(a, 'cancelled').length, reportedOf(w, a).slice(0, 2)], ['settled_verified', 0, [hash, hash]]);
  assert.deepEqual(w.seen(), seen, 'nothing more was asked, signed or sent');
});

test('a failed payment whose number another transaction used is freed only by a node on which a listed payment never runs again', async (t) => {
  const w = await declinedPaymentWorld(t), a = await w.handedOut('first'), failed = await payFailing(w, a), other = { hash: 'c'.repeat(64), content: { ...a.content, amount: '1' } };
  w.node.applied.set(other.hash, other);
  w.node.networkInfo = { ...NETWORK_INFO, forks: { ...NETWORK_INFO.forks, nonceEnforcement: { activated: false, activationHeight: null } } };
  const seen = w.seen();
  for (const time of ['first', 'second']) assert.deepEqual(await w.cancel(a), HELD, `the ${time} cancel`);
  assert.deepEqual([w.status(a), w.laneOf(a), w.events(a, 'cancelled').length, reportedOf(w, a)], ['payment_uncertain', 'signed', 0, [failed, failed, 'failed', null]]);
  await assert.rejects(w.prepare('next'), unresolved(a));
  assert.deepEqual(w.seen(), seen);
  // With that rule the listed failure alone proves that this payment never moves money, whatever used its number.
  w.node.networkInfo = NETWORK_INFO;
  assert.deepEqual(await w.cancel(a), FREED);
  assert.deepEqual([w.status(a), w.events(a, 'cancelled').length, w.seen()], ['cancelled', 1, seen], 'nothing more was asked, signed or sent');
  assert.equal((await w.prepare('next')).created, true);
});

test('a cancel that the store refuses for want of proof is answered as a payment that is held', async (t) => {
  // The sentence for a payment that the client keeps open itself.
  const bound = await declinedPaymentWorld(t), signed = await bound.handedOut('first');
  await bound.pay(signed, { last: 'bind' });
  const closes = readsClaimedCreate(bound.captured.serviceOptions.at(-1).protocol);
  const answer = await cancelText(bound, signed);
  if (closes) {
    assert.deepEqual(answer, { isError: false, ...FREED, text: 'Cancelled <id>.' });
    assertClosedBeforeSigning(bound, signed);
  } else {
    assert.deepEqual([answer.isError, answer.status, answer.cancelled], [false, 'payment_uncertain', false]);
    assert.match(answer.text, /^Not cancelled: .*<id> is read back only/);
  }
  const held = closes ? HELD_ANSWER : answer;

  await t.test('a payment that the wallet source refused, with its number used by another transaction', async (t) => {
    const w = await declinedPaymentWorld(t), a = await w.handedOut('first'), { clientJournal: journal, ops } = w.h.app.services;
    await w.pay(a, { last: 'bind' });
    // The wallet journal keeps an earlier cancelled payment with the same terms, so the source refuses this one, and another
    // transfer of the wallet that took this payment's number.
    const { network, domain: { chainIdentity } } = ops.get(w.buyer.accountId, a.id).terms, { from, nonce } = a.content, hash = 'c'.repeat(64);
    const other = { hash, content: { ...a.content, amount: '1', data: ['native', { nativeOperation: 'send', args: [a.content.to, '1'] }] } };
    await journal.put(`devnet/cancelled-payments/${JSON.stringify([network, chainIdentity, from])}`, { cancelledPayments: 'dacs-chatgpt-plugin/cancelled-native-payments/v2',
      transfers: [{ ...a.transfer, operationId: 'pur_TEST-earlier', cancelledAt: new Date().toISOString() }] });
    await journal.put(`devnet/native-transfer/${hash}`, { stage: 'observed', hash, nonce, signedTransaction: other, networkBinding: { network, chainIdentity } });
    w.node.applied.set(hash, other);
    const seen = w.seen();
    assert.equal(w.status(a), 'payment_handoff');
    for (const time of ['first', 'second']) assert.deepEqual(await cancelText(w, a), held, `the ${time} cancel`);
    assert.deepEqual([w.status(a), w.laneOf(a), await w.readStatus(a)], ['payment_uncertain', 'signed', 'payment_uncertain']);
    assert.equal(w.events(a, 'cancelled').length, 0);
    await assert.rejects(w.prepare('next'), unresolved(a));
    assert.deepEqual(w.seen(), seen);
  });
});

test('the purchase and wallet remain held when the store refuses cancellation', async (t) => {
  const w = await declinedPaymentWorld(t), a = await w.handedOut('first');
  await w.pay(a, { fails: { step: 'dialog', code: 'user_rejected' } });
  await w.report(a, 'user_rejected');
  for (const message of ['TEST another refusal', 'native_payment_cancel_unproven of another kind']) {
    w.h.app.db.exec(`CREATE TEMP TRIGGER test_refusal BEFORE UPDATE ON operations WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, '${message}'); END`);
    const answer = await cancelText(w, a);
    if (readsClaimedCreate(w.captured.serviceOptions.at(-1).protocol)) {
      assert.deepEqual([answer.isError, answer.status, answer.cancelled, JSON.parse(answer.text).error], [true, undefined, undefined, 'purchase_store_failed'], message);
      assert.match(answer.text, /Saving the purchase state failed; the purchase and its wallet remain held\./, message);
    } else {
      assert.deepEqual([answer.isError, answer.status, answer.cancelled], [true, undefined, undefined], message);
      assert.match(answer.text, /The server failed to complete this request/);
    }
    assert.equal(w.events(a, 'cancelled').length, 0);
    assert.equal(w.status(a), 'payment_handoff');
    await assert.rejects(w.prepare('next'), unresolved(a));
    w.h.app.db.exec('DROP TRIGGER temp.test_refusal');
  }
  assert.deepEqual(await w.cancel(a), FREED);
});

test('a purchase without a payment is never answered as a payment that is held', async (t) => {
  const w = await declinedPaymentWorld(t), { operation: { id } } = await w.prepare('first'), status = w.status({ id });
  w.h.app.db.exec("CREATE TEMP TRIGGER test_refusal BEFORE UPDATE ON operations WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'native_payment_cancel_unproven'); END");
  const answer = await cancelText(w, { id });
  assert.deepEqual([answer.isError, answer.status, w.status({ id })], [true, undefined, status]);
  assert.match(answer.text, /The server failed to complete this request/);
  w.h.app.db.exec('DROP TRIGGER temp.test_refusal');
  assert.deepEqual(await w.cancel({ id }), FREED);
});

test('one wallet\'s signature keeps no other buyer waiting for a cancel or a status, and a recheck of theirs works afterwards', async (t) => {
  const w = await declinedPaymentWorld(t), signing = await w.handedOut('first');
  const declined = await declinedPaymentWorld(t, { beside: w }), sent = await declinedPaymentWorld(t, { beside: w });
  const [c, b] = [await declined.handedOut('first'), await sent.handedOut('first')];
  await declined.pay(c, { fails: { step: 'dialog', code: 'user_rejected' } });
  w.node.mode = 'drop-broadcast';
  const { hash } = await sent.pay(b);
  w.node.mode = 'accept';
  const broadcasts = w.node.broadcasts.length, waited = {};
  const timed = async (name, work) => { const from = performance.now(), answer = await work(); waited[name] = performance.now() - from; return answer; };
  const { refused } = await w.pay(signing, { async whileSigned() {
    assert.equal((await timed('report', () => declined.report(c, 'user_rejected'))).status, 'payment_handoff');
    assert.deepEqual(await timed('cancel of a declined payment', () => declined.cancel(c)), FREED);
    assert.deepEqual(await timed('cancel of a sent payment', () => sent.cancel(b)), HELD);
    assert.equal(await timed('status', () => sent.readStatus(b)), 'payment_uncertain');
    assert.deepEqual([sent.events(b, 'payment_uncertain').length, sent.events(b, 'cancelled').length], [1, 0]);
    // This recheck needs the connection. It gives up after its own time limit, and proves and records nothing.
    assert.equal((await sent.recheck(b)).status, 'broadcast_reported');
    const { reportedTxHash, verifiedAt, observation } = sent.coordinates(b);
    assert.deepEqual([reportedTxHash, verifiedAt, observation], [hash, null, null]);
    await assert.rejects(sent.prepare('next'), unresolved(b));
  } });
  assert.equal(refused, null, 'the signing wallet pays as if it were alone');
  for (const [name, ms] of Object.entries(waited)) assert.ok(ms < 5_000, `${name} took ${Math.round(ms)} ms`);
  assert.equal((await sent.recheck(b)).status, 'settled_verified');
  assert.equal(w.node.broadcasts.length, broadcasts + 1, 'only the signing wallet sent something');
});

test('a reported hash is saved and answered soon while another wallet signs, and the page\'s check collects the same read', async (t) => {
  const w = await declinedPaymentWorld(t), signing = await w.handedOut('first');
  const sent = await declinedPaymentWorld(t, { beside: w }), b = await sent.handedOut('first');
  const { hash, refused: unpaid } = await sent.pay(b);
  assert.equal(unpaid, null);
  const broadcasts = w.node.broadcasts.length;
  const { refused } = await w.pay(signing, { async whileSigned() {
    const from = performance.now(), answer = await sent.reportHash(b, hash);
    assert.ok(performance.now() - from < 5_000, 'the answer does not wait for the signature');
    assert.deepEqual([answer.status, answer.verification, answer.poll], ['broadcast_reported', { outcome: 'unavailable' }, { pending: true, afterMs: 1000 }]);
    assert.match(answer.paymentStatus, /Do not pay again/);
    const { reportedTxHash, verifiedAt } = sent.coordinates(b);
    assert.deepEqual([reportedTxHash, verifiedAt], [hash, null]);
    await assert.rejects(sent.prepare('next'), unresolved(b));
  } });
  assert.equal(refused, null);
  assert.equal((await sent.recheck(b)).status, 'settled_verified');
  assert.equal(w.node.broadcasts.length, broadcasts + 1, 'only the signing wallet sent something');
});

test('a reader that fails keeps the wallet held until it answers again', async (t) => {
  const w = await declinedPaymentWorld(t), a = await w.handedOut('first'), rename = (from, to) => w.h.app.db.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
  await w.pay(a, { fails: { step: 'fee', code: 'upstream_unavailable' } });
  rename('signed_relay_grants', 'unreadable_grants');
  assert.deepEqual([(await w.report(a, 'upstream_unavailable')).status, await w.cancel(a)], ['payment_uncertain', HELD]);
  await assert.rejects(w.prepare('next'), unresolved(a));
  assert.throws(() => w.laneOf(a), /no such table/);
  assert.deepEqual(w.seen(), UNTOUCHED);
  rename('unreadable_grants', 'signed_relay_grants');
  await assert.rejects(w.prepare('next'), unresolved(a), 'an answer alone frees nothing');
  assert.deepEqual(await w.cancel(a), FREED);
  assert.equal((await w.prepare('next')).created, true);
});

// Regression coverage of the relay's own status check, which this release relies on.
test('after the cancel every late request for the old payment is refused, also after a restart and while the next purchase pays', async (t) => {
  const w = await declinedPaymentWorld(t), a = await w.handedOut('first');
  await w.pay(a, { fails: { step: 'dialog', code: 'user_rejected' } });
  await w.report(a, 'user_rejected');
  assert.deepEqual(await w.cancel(a), FREED);
  await assertLateRequestsRefused(w, a);
  const b = await w.handedOut('next'), beforePay = transport.calls.length;
  const { hash, refused } = await w.pay(b, { inDialog: () => assertLateRequestsRefused(w, a) });
  assert.equal(refused, null);
  assert.ok(transport.calls.length > beforePay, 'the transport hook records real relay calls');
  await w.restart();
  await assertLateRequestsRefused(w, a);
  const { signatures, confirms, broadcasts } = w.seen();
  assert.deepEqual([signatures, confirms, broadcasts, w.status(a)], [1, [hash], [hash], 'cancelled']);
});

// Regression coverage of the wallet source's own cancel record, which this release relies on.
test('a request that slips in before the purchase is marked cancelled gets no lease', async (t) => {
  for (const late of [true, false]) {
    await t.test(late ? 'with the late request' : 'without it', async (t) => {
      const w = await declinedPaymentWorld(t), a = await w.handedOut('first');
      await w.pay(a, { fails: { step: 'dialog', code: 'user_rejected' } });
      await w.report(a, 'user_rejected');
      assert.deepEqual(await w.cancelAtSource(a), { cancelled: true, claimed: null });
      assert.equal(w.status(a), 'payment_handoff', 'the process stopped before the purchase was marked');
      if (late) {
        assert.deepEqual(await w.pay(a), { hash: undefined, refused: ['signature', 409, 'payment_cancelled'] });
        assert.deepEqual(w.relayed, [['bind', 200], ['signature', 409, 'payment_cancelled']]);
      }
      const { signatures, confirms, broadcasts } = w.seen();
      assert.deepEqual([signatures, confirms, broadcasts], [0, [], []]);
      if (!late) return assert.deepEqual(await w.cancel(a), FREED);
      assert.equal((await w.cancel(a)).cancelled, false);
      await assert.rejects(w.prepare('next'), unresolved(a));
    });
  }
});

test('a signature request with an upper-case payload digest is refused before any relay call', async (t) => {
  const w = await declinedPaymentWorld(t), a = await w.handedOut('first');
  await w.pay(a, { fails: { step: 'dialog', code: 'user_rejected' } });
  await w.report(a, 'user_rejected');
  assert.deepEqual(await w.cancelAtSource(a), { cancelled: true, claimed: null });
  const bound = await a.steps.bind();
  assert.equal(bound.status, 200);
  const calls = transport.calls.length;
  assert.ok(calls > 0);
  const upper = { ...a.transfer, payloadDigest: a.transfer.payloadDigest.toUpperCase() };
  assert.notEqual(upper.payloadDigest, a.transfer.payloadDigest);
  assert.deepEqual(await a.steps.signature(bound.body.binding, upper), REFUSED);
  assert.equal(transport.calls.length, calls, 'the upper-case digest never reaches the relay');
  const { signatures, confirms, broadcasts } = w.seen();
  assert.deepEqual([signatures, confirms, broadcasts], [0, [], []]);
});
