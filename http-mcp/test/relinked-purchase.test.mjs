// The purchases of a wallet that was linked to the same account again, over the enabled app with the installed client. The link
// page's own routes make the new link. No route ends a link today, so the world deletes the wallet's row before that. The seller's
// commitment is saved in the client's own form, because nothing in this world answers for a seller.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { relinkWallet, startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { pageWallet } = await import('./helpers/page-wallet.mjs');
const { fetchRequest, releaseWorld, strandedAgreement, wireCounts } = await import('./helpers/stranded-agreement.mjs');
const { SIGNED_HASH, signedHistory } = await import('./helpers/create-delivery-world.mjs');
const { tokenFrom } = await import('./helpers/flows.mjs');
const { tenant } = await import('./helpers/two-tenants.mjs');
const { PURCHASE_SERVICE_ACTIVE, SESSION_BEGIN_ACTIONS } = await import('../src/sdk/activation-seams.mjs');
const { invokeBuyerBegin } = await import('../src/sdk/switch-on.mjs');

const CHANGED = 'recovery_generation_changed', HELD = 'recovery_held';
const refusal = (code) => ({ status: 409, body: { error: code, message: code } });
const code = ({ status, body }) => [status, body.error];
const codeOf = (work) => work.then(({ operation }) => operation.status, (error) => error.code);

const rows = (w, table) => w.h.app.db.prepare(`SELECT * FROM ${table}`).all();
/** The saved delivery of `order` with its events, and what a CREATE step would add beside it. */
const createSide = (w, order) => ({ delivery: w.h.app.db.prepare('SELECT * FROM agreement_create_deliveries WHERE operation_id = ?').get(order.id),
  events: rows(w, 'agreement_create_events'), grants: rows(w, 'signed_relay_grants'), challenges: rows(w, 'challenges'), row: w.recovery(order) });
/** What was asked of the wallet, signed, sent to the node or asked of a seller. */
const outside = (w) => ({ ...w.counts, relayed: w.relayed.length, walletRequests: w.counters.walletRequests, sellerRequests: w.counters.sellerRequests,
  broadcasts: w.node.broadcasts.length, confirms: w.node.confirms.length, ledger: w.ledger() });

/** Gives `order` the live Start of the page. `recovery` makes it the Start that reads a fetched CREATE back. */
function liveStart(w, order, { recovery = false } = {}) {
  const { starts } = w.h.app.services.switchOn, issued = starts.issue(w.purchase(order).operation, w.buyer.wallet);
  if (!recovery) return issued;
  const start = Object.freeze({ ...issued, recovery: true }), { current, get } = starts;
  Object.assign(starts, { current: (id) => (id === order.id ? start : current(id)), get: (id) => (id === start.id ? start : get(id)) });
  return start;
}
/** Prepares a purchase and fetches its CREATE through the page's routes. Resolves the order with the `fetched` answer. */
async function fetchedOrder(w, key) {
  const order = await w.issued(key), start = liveStart(w, order), { status, body } = await w.step(order, 'agreement-create/claim', await w.signedClaim(order, start));
  assert.deepEqual([status, body.delivery.state], [200, 'claimed'], JSON.stringify(body));
  return { ...order, start, fetched: body };
}
/** The same with the CREATE sent and read back, and the seller's commitment saved with `status`. */
async function committedOrder(w, key, status) {
  const order = await fetchedOrder(w, key);
  await w.sendFetched(order.fetched, order.content);
  w.saveCommitment(order, status);
  return order;
}
async function preparedOrder(w, key) {
  const { operation: { id }, approvalUrl } = await w.prepare(key);
  return { id, token: tokenFrom(approvalUrl) };
}

/** Asks every paid action and begin step of the facade for `order`, but not `except`, and asserts that each refuses with `expected`. */
async function assertRefused(w, order, expected, except = []) {
  const { purchases } = w.h.app.services, { accountId, wallet } = w.buyer, answers = {};
  const byToken = { operationId: order.id, token: order.token }, byAccount = { accountId, operationId: order.id };
  for (const name of PURCHASE_SERVICE_ACTIVE) {
    if (name === 'prepare' || except.includes(name)) continue;
    answers[name] = await codeOf(purchases[name](['cancel', 'retireUnsentAgreementPlan'].includes(name) ? byAccount : byToken));
  }
  for (const action of SESSION_BEGIN_ACTIONS) answers[action] = await codeOf(invokeBuyerBegin(purchases, { accountId, wallet, action, args: { ...byToken, address: wallet } }));
  assert.deepEqual(answers, Object.fromEntries(Object.keys(answers).map((name) => [name, expected])));
}
/** Asserts that a live Start gets no challenge for the CREATE of `order` and that nothing is saved for one. */
async function assertNoChallenge(w, order, expected) {
  const start = liveStart(w, order), before = createSide(w, order);
  assert.deepEqual(await w.step(order, 'agreement-create/challenge', { start: start.id }), refusal(expected));
  assert.deepEqual(createSide(w, order), before);
}
/** Links the wallet again, with a restart `after` or `before` that when named. Returns the code a refused action then gives. */
async function newLink(w, restart) {
  if (restart === 'before') await w.restartApp();
  await w.relinkBuyer();
  if (restart === 'after') await w.restartApp();
  return restart ? HELD : CHANGED;
}

test('after the same wallet is linked again, a paid purchase only has its delivery checked and a stopped one is only looked at', async (t) => {
  for (const restart of [undefined, 'after']) {
    const also = restart ? ' and a restart' : '';
    await t.test(`paid${also}`, async (t) => {
      const w = await startToDeliveryWorld(t), order = await w.handedOut('first'), p = await pageWallet(w);
      assert.equal((await p.report(order, await p.pay(order))).status, 'settled_verified');
      w.saveCommitment(order, 'settled_verified', { nativePaymentLaneIssued: true });
      const recheck = async () => { const { status, body } = await w.route(order, 'protocol/recheck'); return [status, body.status ?? body.error]; };
      const checked = await recheck(), expected = await newLink(w, restart), before = { saved: await w.saved(), outside: outside(w), asked: p.requests().length };
      assert.deepEqual(Object.values(await w.statusTools(order)).map(({ status }) => status), ['settled_verified', 'settled_verified']);
      assert.deepEqual((await w.route(order, 'view')).status, 200);
      await assertRefused(w, order, expected, ['protocolRecheck']);
      assert.deepEqual({ saved: await w.saved(), outside: outside(w), asked: p.requests().length }, before);
      assert.deepEqual(await recheck(), checked, 'the check of the delivery answers as before the new link');
      assert.deepEqual([outside(w), p.requests().length], [before.outside, before.asked]);
      await assertNoChallenge(w, order, expected);
    });

    await t.test(`its payment is at the wallet${also}`, async (t) => {
      const w = await startToDeliveryWorld(t), order = await w.handedOut('first'), expected = await newLink(w, restart);
      const before = { saved: await w.saved(), outside: outside(w) };
      assert.deepEqual(Object.values(await w.statusTools(order)).map(({ status }) => status), ['payment_handoff', 'payment_handoff']);
      await assertRefused(w, order, expected);
      await assert.rejects(w.prepare('second'), (error) => error.code === 'unresolved_payment' && error.details.operationId === order.id);
      assert.deepEqual({ saved: await w.saved(), outside: outside(w) }, before);
      await assertNoChallenge(w, order, expected);
    });
  }

  await t.test('another wallet, and the wallet on another account', async (t) => {
    const w = await startToDeliveryWorld(t), order = await w.handedOut('first'), other = await tenant(w.h), { purchases } = w.h.app.services, args = { accountId: other.accountId, operationId: order.id };
    const strangers = async () => {
      for (const name of ['get_purchase_status', 'verify_deal', 'cancel_wallet_handoff']) assert.equal((await other.call(name, { operationId: order.id })).value.error, 'not_found', name);
      for (const name of ['cancel', 'retireUnsentAgreementPlan']) await assert.rejects(purchases[name](args), { code: 'not_found' }, name);
    };
    const before = await w.saved(), quiet = outside(w);
    await strangers();
    assert.deepEqual(code(await w.step(order, 'intent/start', { address: other.address })), [409, 'wrong_wallet']);
    assert.deepEqual([await w.saved(), outside(w)], [before, quiet]);
    await w.relinkBuyer(other);
    const moved = await w.saved();
    await strangers();
    for (const name of ['handoff', 'native-payment/lane', 'report']) assert.deepEqual(code(await w.route(order, name)), [404, 'not_found'], name);
    assert.deepEqual(code(await w.step(order, 'intent/start', { address: w.buyer.wallet })), [404, 'not_found']);
    assert.deepEqual([await w.saved(), outside(w)], [moved, quiet]);
  });

  await t.test('on an unchanged link a fetched request is challenged again and its one CREATE goes on', async (t) => {
    const w = await startToDeliveryWorld(t), order = await fetchedOrder(w, 'first'), made = rows(w, 'challenges').length, claim = await w.signedClaim(order, order.start);
    assert.equal(rows(w, 'challenges').length, made + 1);
    const { status, body } = await w.step(order, 'agreement-create/claim', claim);
    assert.deepEqual([status, body], [200, { delivery: { id: order.fetched.delivery.id, state: 'claimed' } }], 'no request and no capability');
    await w.sendFetched(order.fetched, order.content);
    assert.deepEqual([w.node.broadcasts.length, w.ledger()], [1, []]);
  });
});

test('a purchase prepared under an earlier wallet link cannot be approved, paid or started after the wallet is linked again', async (t) => {
  await t.test('before its Agreement was planned', async (t) => {
    const w = await startToDeliveryWorld(t), order = await preparedOrder(w, 'first'), { wallet } = w.buyer, row = w.recovery(order);
    assert.deepEqual([row.wallet, row.state, row.binding_generation], [wallet, 'active', w.h.app.services.accounts.walletLinkGeneration(wallet)]);
    assert.equal((await w.prepare('first')).operation.id, order.id);
    await w.relinkBuyer();
    const before = createSide(w, order), quiet = outside(w), saved = w.purchase(order);
    assert.deepEqual(code(await w.step(order, 'intent/start', { address: wallet })), [409, CHANGED]);
    for (const [action, body] of [['challenge', { address: wallet }], ['approve', { challengeId: 'chl_unknown', signature: '00'.repeat(64) }], ['handoff', {}]]) {
      assert.deepEqual(code(await w.route(order, action, body)), [409, CHANGED], action);
    }
    // The same request prepares nothing new under the new link and answers the saved purchase.
    const again = await w.prepare('first');
    assert.deepEqual([again.created, again.operation.id], [false, order.id]);
    assert.deepEqual([createSide(w, order), outside(w), w.purchase(order)], [before, quiet, saved]);
    assert.equal(rows(w, 'purchase_session_recovery').length, 1);
  });

  await t.test('its Agreement request is not fetched yet', async (t) => {
    const w = await startToDeliveryWorld(t), order = await w.issued('first'), start = liveStart(w, order), claim = await w.signedClaim(order, start);
    await w.relinkBuyer();
    const before = createSide(w, order), quiet = outside(w);
    assert.equal(before.delivery.state, 'issued');
    assert.deepEqual(await w.step(order, 'agreement-create/challenge', { start: start.id }), refusal(CHANGED));
    assert.deepEqual(await w.step(order, 'agreement-create/claim', claim), refusal(CHANGED), 'a challenge signed before the new link');
    assert.throws(() => w.h.app.services.switchOn.delivery.bindStart({ operationId: order.id, start }), { code: CHANGED });
    assert.deepEqual([createSide(w, order), outside(w)], [before, quiet]);
    assert.equal((await w.statusTools(order)).get_purchase_status.status, 'agreement_pending', 'the purchase can be read');
  });

  await t.test('its Agreement request is fetched', async (t) => {
    // The same steps on an unchanged link are allowed, so the new link alone refuses them.
    for (const relinked of [false, true]) {
      const w = await startToDeliveryWorld(t), order = await fetchedOrder(w, 'first'), start = liveStart(w, order, { recovery: true });
      if (relinked) await w.relinkBuyer();
      const before = createSide(w, order), quiet = outside(w), challenge = await w.step(order, 'agreement-create/challenge', { start: start.id });
      const pass = await w.step(order, 'agreement-create/pass', { journal: order.fetched.journalCapability, start: start.id, hash: SIGNED_HASH, history: signedHistory });
      const after = createSide(w, order);
      if (relinked) {
        assert.deepEqual([challenge, pass], [refusal(CHANGED), refusal(CHANGED)]);
        assert.deepEqual([after, outside(w)], [before, quiet]);
      } else {
        assert.deepEqual([challenge.status, pass.status], [200, 200], JSON.stringify(pass.body));
        assert.deepEqual([after.challenges.length - before.challenges.length, after.events.length - before.events.length], [1, 1]);
      }
    }
  });
});

const cancel = (w, order) => w.h.app.services.purchases.cancel({ accountId: w.buyer.accountId, operationId: order.id });
/**
 * Notes the saved status of `order` at the end of every tick in which the saved record of its request was read, so the last entry
 * tells whether the client saved the end of the purchase in the tick of the last decision.
 */
function decisions(w, order) {
  const { delivery } = w.h.app.services.switchOn, { releaseRecord } = delivery, noted = [];
  delivery.releaseRecord = (args) => { if (args.operationId === order.id) queueMicrotask(() => noted.push(w.status(order))); return releaseRecord(args); };
  return noted;
}

test('after the same wallet is linked again, an old purchase that never reached the wallet can be cancelled and a new one starts at once', async (t) => {
  const reached = { 'prepared': [preparedOrder, 'agreement_pending'], 'its Agreement request is not fetched': [(w, key) => w.issued(key), 'agreement_pending'],
    'approved and not handed out': [(w, key) => committedOrder(w, key, 'approved'), 'approved'], 'waiting for its approval': [(w, key) => committedOrder(w, key, 'awaiting_approval'), 'awaiting_approval'] };
  // The release of an unsent request may pass a new link too, so it is asked only where the wallet has the request.
  const free = ['cancel', 'retireUnsentAgreementPlan'];
  for (const [name, [arrange, status]] of Object.entries(reached)) for (const restart of [undefined, 'after', 'before']) await t.test(`${name}${restart ? `, with a restart ${restart} the new link` : ''}`, async (t) => {
    const w = await startToDeliveryWorld(t), order = await arrange(w, 'first'), expected = await newLink(w, restart), row = w.recovery(order), quiet = outside(w), except = status === 'agreement_pending' ? free : ['cancel'];
    assert.equal(w.status(order), status);
    await assert.rejects(w.prepare('second'), { code: 'unpaid_purchase_account_limit' });
    await assertRefused(w, order, expected, except);
    const noted = decisions(w, order), { cancelled, operation } = await cancel(w, order), ended = noted.indexOf('cancelled');
    assert.deepEqual([cancelled, operation.status, w.status(order)], [true, 'cancelled', 'cancelled']);
    assert.ok(ended > 0 && noted.slice(0, ended).every((seen) => seen === status), `decided before and in the tick that ends it: ${noted}`);
    assert.equal((await w.statusTools(order)).get_purchase_status.status, 'cancelled', 'the app still answers');
    assert.deepEqual([w.recovery(order), outside(w)], [row, quiet], 'the wallet and the node were asked for nothing');
    await assertRefused(w, order, expected, except);
    if (status === 'agreement_pending') assert.deepEqual(code(await w.step(order, 'intent/start', { address: w.buyer.wallet })), [409, 'intent_refused']);
    // The saved request of the ended purchase stays closed, and the buyer's next purchase starts at once.
    if (createSide(w, order).delivery) await assertNoChallenge(w, order, expected);
    const next = await w.issued('second');
    assert.equal((await w.signedClaim(next, liveStart(w, next))).feeCeilingOs.length > 0, true);
  });

  await t.test('with a saved plan of its CREATE, whose wallet is freed for the next one', async (t) => {
    const w = await releaseWorld(t), buyer = await w.linkBuyer(), old = await strandedAgreement(w, buyer, { read: null });
    await relinkWallet(w.h, buyer.user, buyer.user);
    // The old purchase still blocks the next one, and the refused call opens the session of the new link.
    await assert.rejects(w.nextPrepare(buyer), { code: 'unpaid_purchase_account_limit' });
    const before = wireCounts(w), { cancelled, walletRelease } = await w.cancel(buyer, old);
    assert.deepEqual([cancelled, walletRelease, (await old.plan()).stage], [true, { state: 'free', purchaseId: old.operationId }, 'denied-unsigned']);
    assert.deepEqual([w.delivered(old).state, wireCounts(w)], ['issued', before]);
    const next = await strandedAgreement(w, buyer, { read: null });
    assert.deepEqual([(await next.plan()).stage, fetchRequest(w, buyer, next).delivery.state], ['handoff-issued', 'claimed']);
  });

  // What reaches the purchase while its cancel waits for the session of the new link.
  const meanwhile = {
    'its request is fetched': [(w, order) => w.h.app.db.prepare("UPDATE agreement_create_deliveries SET state = 'claimed', journal_capability_hash = ?, claimed_at = ? WHERE operation_id = ?")
      .run('ab'.repeat(32), new Date().toISOString(), order.id), 'agreement_pending'],
    'its payment is handed out': [(w, order) => { w.handOut(order); }, 'payment_handoff'],
  };
  for (const [name, [change, status]] of Object.entries(meanwhile)) await t.test(`not when ${name} while the cancel waits`, async (t) => {
    const w = await startToDeliveryWorld(t), order = await w.issued('first');
    await w.relinkBuyer();
    let left = null;
    w.hooks.beforeSource = async () => { change(w, order); left = [w.purchase(order), w.history(order), w.recovery(order), outside(w)]; };
    await assert.rejects(cancel(w, order), { code: CHANGED });
    assert.deepEqual([w.purchase(order), w.history(order), w.recovery(order), outside(w)], left);
    assert.equal(w.status(order), status);
  });

  await t.test('not when the restart finds no recovery row', async (t) => {
    const w = await startToDeliveryWorld(t), order = await w.issued('first');
    await w.relinkBuyer();
    w.h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(order.id);
    await w.restartApp();
    const before = await w.saved();
    await assert.rejects(cancel(w, order), { code: HELD });
    assert.deepEqual(await w.saved(), before);
  });

  const edited = (change) => async (w) => {
    const order = await committedOrder(w, 'first', 'approved'), { db, services: { ops } } = w.h.app, { state } = ops.get(w.buyer.accountId, order.id);
    await change({ w, order, db, protocol: state.protocol, save: () => db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), order.id) });
    return order;
  };
  const unclear = {
    'its CREATE was fetched and is not read back': (w) => fetchedOrder(w, 'first'),
    'an earlier stage is saved': edited(({ protocol, save }) => { protocol.stage = 'agreement-signing'; save(); }),
    'no receipt of its CREATE is saved': edited(({ protocol, save }) => { delete protocol.agreement.anchorReceipt; save(); }),
    'its payment is at the wallet': (w) => w.handedOut('first'),
    'its payment is at the wallet and no longer saved': async (w) => {
      const order = await w.issued('first');
      w.handOut(order);
      w.h.app.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(order.id);
      return order;
    },
    'its row is of another startup binding': async (w) => {
      const order = await w.issued('first'), { db } = w.h.app, row = { ...w.recovery(order), startup_binding_digest: '0'.repeat(64) };
      // A saved row keeps its binding, so it is written anew.
      db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(order.id);
      db.prepare(`INSERT INTO purchase_session_recovery (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
      return order;
    },
    'its payment is saved beside the status approved': async (w) => {
      const order = await w.handedOut('first');
      w.saveCommitment(order, 'approved');
      return order;
    },
    'the bytes of its saved request changed': async (w) => {
      const order = await w.issued('first');
      w.h.app.db.prepare('UPDATE agreement_create_deliveries SET request_bytes = ? WHERE operation_id = ?').run(Buffer.from('{}'), order.id);
      return order;
    },
    'the record of its request cannot be read': async (w) => {
      const order = await w.issued('first');
      w.h.app.services.switchOn.delivery.releaseRecord = () => { throw new Error('TEST the record cannot be read'); };
      return order;
    },
  };
  for (const [name, arrange] of Object.entries(unclear)) await t.test(`not when ${name}`, async (t) => {
    const w = await startToDeliveryWorld(t), order = await arrange(w);
    await w.relinkBuyer();
    const before = await w.saved(), quiet = outside(w);
    await assert.rejects(cancel(w, order), { code: CHANGED });
    assert.deepEqual([await w.saved(), outside(w)], [before, quiet]);
  });
});
