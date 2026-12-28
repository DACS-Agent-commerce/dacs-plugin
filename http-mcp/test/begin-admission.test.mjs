// The begin step of a purchase Start with the purchase hold lifted: what it reserves and sends, and what a repeat, a second
// tab, another buyer and a restart get. Real: the app with its mounted routes, the admission, the reservation row and the
// installed client over a loopback HTTPS seller. The node is scripted, and no wallet is asked for a transaction.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import { inspect } from 'node:util';
import { installSellerConnectorHooks } from './helpers/seller-connector-scope.mjs';

const connector = await installSellerConnectorHooks();
await import('./helpers/lift-purchase-hold.mjs');

const { canonicalize } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_SESSION_PATHS, TESTNET_PROFILE_TP1 } = await import('@kynesyslabs/dacs/wire');
const { createDelegatedPurchaseApprovalReader, OFFLINE_AGREEMENT_MODE } = await import('@kynesyslabs/dacs-client');
const { PURCHASE_LIMITS } = await import('../src/config.mjs');
const { SESSION_BEGIN_ACTIONS } = await import('../src/sdk/activation-seams.mjs');
const { purchasePathHeld } = await import('../src/sdk/purchase-hold.mjs');
const { invokeBuyerBegin } = await import('../src/sdk/switch-on.mjs');
const { admittedSessionWorld } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { startDelegatedSellerFixture } = await import('./helpers/delegated-seller-fixture.mjs');
const { postJson, recoveryRow } = await import('./helpers/switch-on-world.mjs');

const refusalOf = (work) => work.then(() => assert.fail('the call was not refused'), (error) => error);
const requestBytes = ({ requestBytes: bytes }) => Buffer.from(bytes).toString('hex');

test('the begin step of a purchase Start', async (t) => {
  assert.equal(purchasePathHeld(), false, 'the helper lifted the hold in this process');
  let sign = null, world = null;
  const startupBinding = () => world.h.app.services.switchOn.startupResult.binding;
  const seller = await startDelegatedSellerFixture(t, { signBuyerMessage: (message) => sign(message), discovery: () => ({ binding: startupBinding() }) });
  connector.bind({ resolveHost: seller.resolveHost, request: seller.request });
  connector.enableDiscovery();
  t.after(() => connector.close());
  world = await admittedSessionWorld(t, { settings: { purchaseLimits: { ...PURCHASE_LIMITS, maxStartsPerHour: 40 }, intentApproval: 'on' } });
  const { h } = world;
  // The operator's list of admitted sellers, which the app reads at its start.
  writeFileSync(join(h.dataDir, 'participant-enrollment.json'), JSON.stringify({ format: 'dacs-participant-enrollment/v1',
    entries: [{ claim: seller.sellerClaim, profile: startupBinding().profile, modules: TESTNET_PROFILE_TP1.tuple, evidence: 'fixture-seller-enrollment', revoked: false }] }));
  await world.restart();
  const offer = { listing: seller.listing, seller: seller.sellerClaim, payee: seller.sellerWallet };
  let offered = false;

  /** One more buyer with its prepared purchase of the seller's Listing, and that buyer's calls on it. */
  async function order() {
    const buyer = await world.linkBuyer(), { accountId, wallet } = buyer, idempotencyKey = `begin-${wallet}`;
    const { listingId, listingVersion: version } = seller.listing;
    const { operation, approvalUrl } = offered
      ? await h.app.services.purchases.prepare({ accountId, listingId, version, seller: seller.sellerClaim, idempotencyKey, walletAddress: wallet, protocol: OFFLINE_AGREEMENT_MODE })
      : await world.openSession(buyer, { offer, idempotencyKey }).then(({ prepared, ...opened }) => ({ ...opened, operation: prepared }));
    offered = true;
    const { id } = operation, token = new URLSearchParams(new URL(approvalUrl).hash.slice(1)).get('t');
    // `named` replaces the account or wallet the call names; the purchase and its approval link stay this buyer's own.
    const begin = (action, more, named) => invokeBuyerBegin(h.app.services.purchases, { accountId, wallet, ...named, action, args: { operationId: id, token, ...more } });
    return { accountId, wallet, id, token,
      request: (named) => begin('agreementBeginRequest', { address: wallet }, named),
      accept: (buyerProofSignature, named) => begin('agreementBeginAccept', buyerProofSignature === undefined ? {} : { buyerProofSignature }, named),
      sign(message) { sign = buyer.signBuyerMessage; return seller.buyerApprovalProof(message); },
      post: (route, body) => postJson(h, `/portal/api/purchase/${id}/intent/${route}`, { token, ...body }),
      row: () => recoveryRow(h, id),
      saved: () => h.app.services.ops.get(accountId, id).state.protocol.sessionBegin };
  }
  /** What reached the seller, a wallet or the node, or how much of it since `before`, an earlier result of this function. */
  function asked(before) {
    const { authenticatedRequests, otherRequests, buyerProofSignatures } = seller.counts();
    const now = { sellerRequests: authenticatedRequests, otherSellerRequests: otherRequests, signatures: buyerProofSignatures, walletRequests: world.counters.walletRequests, nodeWrites: world.node.writes.length };
    return before ? Object.fromEntries(Object.entries(now).map(([name, count]) => [name, count - before[name]])) : now;
  }
  const NOTHING = { sellerRequests: 0, otherSellerRequests: 0, signatures: 0, walletRequests: 0, nodeWrites: 0 }, ONE_EXCHANGE = { ...NOTHING, sellerRequests: 1, signatures: 1 };
  const everything = async () => [databaseRows(h.app.db), await h.app.services.clientJournal.entries()];

  await t.test('request, one signature, accept and the repeat of each reserve once and ask the seller once', async () => {
    const own = await order(), before = asked(), prepared = own.row();
    assert.deepEqual([prepared?.state, own.saved()], ['active', undefined], 'a prepared purchase has its reservation and no begin state');
    const { message } = await own.request(), row = own.row();
    assert.deepEqual(row, prepared, 'the request uses the reservation as it is');
    assert.deepEqual([row?.account_id, row?.wallet, row?.state, row?.revision], [own.accountId, own.wallet, 'active', 1], 'the reservation is this buyer\'s');
    assert.equal(own.saved().buyerProofMessage, message);
    assert.equal((await own.request()).message, message, 'the repeated request answers the saved message');
    assert.deepEqual(asked(before), NOTHING, 'nothing is sent before the signature');

    const signature = await own.sign(message), { claim } = await own.accept(signature);
    assert.equal(claim, seller.delegatedClaim);
    assert.equal(own.saved().claim, claim);
    for (const again of [signature, undefined]) assert.equal((await own.accept(again)).claim, claim, 'the repeated accept answers the saved claim');
    assert.equal((await own.request()).message, message);
    assert.deepEqual(asked(before), ONE_EXCHANGE);
    assert.equal(canonicalize(seller.requests().at(-1).body), canonicalize(own.saved().body), 'the seller got the saved body');
    assert.deepEqual(own.row(), row, 'one reservation, written once');
  });

  // This entry does not order two calls of its own: the Start routes let one run at a time, as the route test below shows.
  await t.test('two tabs that begin at once share the message, the signature, the reservation and the claim, and the seller sees one request id', async () => {
    const own = await order(), before = asked(), sent = seller.requests().length;
    const [one, two] = await Promise.all([own.request(), own.request()]), row = own.row();
    assert.equal(one.message, two.message);
    const signature = await own.sign(one.message), claims = await Promise.all([own.accept(signature), own.accept(signature)]);
    assert.deepEqual(claims.map(({ claim }) => claim), [seller.delegatedClaim, seller.delegatedClaim]);
    const requests = seller.requests().slice(sent);
    assert.ok(requests.length >= 1);
    assert.deepEqual([...new Set(requests.map(requestBytes))].length, 1, 'every copy is the same signed request');
    assert.equal(requests[0].body.requestId, own.saved().requestId);
    assert.deepEqual({ ...asked(before), sellerRequests: 0 }, { ...NOTHING, signatures: 1 });
    assert.deepEqual(own.row(), row, 'one reservation, written once');
  });

  await t.test('from the Start click to the saved begin state over the mounted routes', async () => {
    const own = await order(), before = asked(), { switchOn } = h.app.services, prepared = own.row();
    assert.equal(own.saved(), undefined);
    const first = await own.post('start', { address: own.wallet }), row = own.row();
    assert.deepEqual(row, prepared, 'the Start uses the reservation as it is');
    assert.deepEqual([first.status, first.body.error], [200, undefined], 'the Start passes the admission of agreementBeginRequest');
    assert.deepEqual([row?.account_id, row?.wallet, row?.state, row?.revision], [own.accountId, own.wallet, 'active', 1], 'the reservation is this buyer\'s');
    const { buyerProofMessage: message } = own.saved();
    assert.deepEqual([first.body.start.resume.kind, first.body.start.resume.message, switchOn.starts.current(own.id).stage], ['begin', message, 'begin']);
    assert.deepEqual(asked(before), NOTHING, 'a Start signs and sends nothing');

    // The first Start took the id of the reservation. A second tab: its Start gets an id of its own, shows the same message and ends the first one.
    const second = await own.post('start', { address: own.wallet }), { intent } = second.body.start, signature = await own.sign(message);
    assert.deepEqual([second.status, first.body.start.intent.id, second.body.start.resume.message], [200, row.start_id, message]);
    assert.notEqual(intent.id, row.start_id);
    const replaced = await own.post('begin', { intent: first.body.start.intent.id, buyerProofSignature: signature });
    assert.deepEqual([replaced.status, replaced.body.error, own.saved().body], [409, 'intent_refused', undefined]);

    const answers = await Promise.all([1, 2].map(() => own.post('begin', { intent: intent.id, buyerProofSignature: signature })));
    const [begun, refused] = answers.sort((one, two) => one.status - two.status);
    assert.deepEqual([begun.status, begun.body.error], [200, undefined], 'the begin route passes the admission of agreementBeginAccept');
    assert.deepEqual([refused.status, refused.body.error], [409, 'intent_refused'], 'one staged request runs at a time');
    assert.deepEqual([own.saved().claim, switchOn.starts.current(own.id).stage], [seller.delegatedClaim, 'delegation']);
    assert.ok(begun.body.delegation.message, 'the answer is the delegation draft');
    assert.deepEqual(asked(before), ONE_EXCHANGE);
    assert.deepEqual(own.row(), row, 'both steps use the one reservation');
  });

  await t.test('a call that names another account or wallet is not_found and writes nothing', async () => {
    const own = await order(), other = await order(), { message } = await other.request(), signature = await other.sign(message), row = own.row();
    assert.equal(row.state, 'active');
    const before = asked(), saved = await everything();
    const foreign = [{ accountId: other.accountId }, { wallet: other.wallet }, { accountId: other.accountId, wallet: other.wallet }, { accountId: undefined }, { wallet: undefined }];
    for (const named of foreign) {
      for (const work of [own.request(named), own.accept(signature, named)]) assert.equal((await refusalOf(work)).code, 'not_found', inspect(named));
      assert.deepEqual([own.row(), own.saved()], [row, undefined], 'the reservation is unchanged and no begin state is saved');
      assert.deepEqual(await everything(), saved, 'no table and no journal entry changed');
    }
    // A purchase that is reserved already answers another buyer in the same way.
    for (const named of [{ accountId: own.accountId }, { wallet: own.wallet }]) {
      for (const work of [other.request(named), other.accept(signature, named)]) assert.equal((await refusalOf(work)).code, 'not_found', inspect(named));
    }
    assert.deepEqual([await everything(), asked(before)], [saved, NOTHING]);
    // The same call with its own buyer goes on, so the comparison alone refused the others.
    const { message: shown } = await own.request();
    assert.deepEqual([own.row(), own.saved().buyerProofMessage], [row, shown]);
  });

  await t.test('with the stop file set neither step reserves over the real route and both purchases are paused, and each goes on through accept after its buyer starts it again', async () => {
    const others = async () => { const [rows, entries] = await everything(); return [JSON.parse(rows).filter(([name]) => name !== 'stop_suspensions'), entries]; };
    const paused = () => h.app.db.prepare('SELECT operation_id FROM stop_suspensions').all().map((row) => row.operation_id).sort();
    const own = await order(), later = await order(), stop = join(h.dataDir, 'KILL'), { switchOn } = h.app.services, laterRow = later.row();
    assert.equal(laterRow.state, 'active');
    const first = await own.post('start', { address: own.wallet }), { intent } = first.body.start;
    assert.deepEqual([first.status, first.body.error], [200, undefined]);
    const signature = await own.sign(first.body.start.resume.message);
    const before = asked(), saved = await others();
    assert.deepEqual(paused(), []);
    writeFileSync(stop, '');
    try {
      const stoppedStart = await later.post('start', { address: later.wallet });
      assert.deepEqual([stoppedStart.status, stoppedStart.body.error, switchOn.starts.current(later.id)], [409, 'writes_stopped', null], 'first step refused over the route');
      const stoppedBegin = await own.post('begin', { intent: intent.id, buyerProofSignature: signature });
      assert.deepEqual([stoppedBegin.status, stoppedBegin.body.error], [409, 'writes_stopped'], 'second step refused over the route');
      assert.equal((await refusalOf(later.request({ accountId: own.accountId }))).code, 'not_found', 'buyer comparison still precedes the stop check');
    } finally { rmSync(stop); }
    assert.deepEqual([later.row(), later.saved(), own.saved().body, own.saved().claim], [laterRow, undefined, undefined, undefined], 'nothing was reserved or saved while stopped');
    assert.deepEqual([h.app.services.ops.get(own.accountId, own.id).state.protocol.sellerSuspension, h.app.services.ops.get(later.accountId, later.id).state.protocol.sellerSuspension], [undefined, undefined], 'no suspension was saved');
    assert.deepEqual([await others(), asked(before)], [saved, NOTHING], 'no other row, no journal entry and no seller or wallet request');
    assert.deepEqual(paused(), [own.id, later.id].sort(), 'both purchases are saved as paused');

    for (const refused of [await own.post('begin', { intent: intent.id, buyerProofSignature: signature }), await later.post('start', { address: later.wallet })]) {
      assert.deepEqual([refused.status, refused.body.error], [409, 'writes_suspended'], 'a paused purchase does not go on by itself');
    }
    const ownStarted = await own.post('start', { address: own.wallet, buyerClick: true });
    assert.deepEqual([ownStarted.status, ownStarted.body.error, ownStarted.body.start?.resume.message], [200, undefined, first.body.start.resume.message], 'the buyer starts it again and gets the saved message');
    const ownAccepted = await own.post('begin', { intent: ownStarted.body.start.intent.id, buyerProofSignature: signature });
    assert.deepEqual([ownAccepted.status, ownAccepted.body.error, own.saved().claim], [200, undefined, seller.delegatedClaim], 'the purchase stopped at its second step goes on through accept');
    const laterStarted = await later.post('start', { address: later.wallet, buyerClick: true });
    assert.deepEqual([laterStarted.status, laterStarted.body.error], [200, undefined], 'the purchase stopped at its first step starts once the stop is gone');
    const laterSig = await later.sign(laterStarted.body.start.resume.message);
    const laterAccepted = await later.post('begin', { intent: laterStarted.body.start.intent.id, buyerProofSignature: laterSig });
    assert.deepEqual([laterAccepted.status, laterAccepted.body.error, later.saved().claim], [200, undefined, seller.delegatedClaim], 'the purchase stopped at its first step goes on through accept');
  });

  await t.test('a stop file that appears after the buyer was admitted and directly before the reservation reserves, opens and saves nothing', async () => {
    const own = await order(), stop = join(h.dataDir, 'KILL'), before = asked(), saved = await everything(), row = own.row();
    assert.equal(row.state, 'active');
    // The admission reads the token last, so the file appears between the admission and the reservation.
    const appears = { operationId: own.id, address: own.wallet, get token() { writeFileSync(stop, ''); return own.token; } };
    try {
      const refused = await refusalOf(invokeBuyerBegin(h.app.services.purchases, { accountId: own.accountId, wallet: own.wallet, action: 'agreementBeginRequest', args: appears }));
      assert.equal(refused.code, 'writes_stopped');
      assert.ok(existsSync(stop), 'the file appeared during the call');
    } finally { rmSync(stop, { force: true }); }
    assert.deepEqual([own.row(), own.saved()], [row, undefined], 'an unchanged reservation and no begin message');
    assert.deepEqual([await everything(), asked(before)], [saved, NOTHING], 'no table and no journal entry changed');
    await own.request();
    assert.deepEqual([own.row(), typeof own.saved().buyerProofMessage], [row, 'string'], 'the same call goes on once the file is gone');
  });

  await t.test('after a restart every begin call is refused, whatever was saved before it, and nothing is signed, sent or reserved', async () => {
    const [untouched, waiting, begun, done] = [await order(), await order(), await order(), await order()];
    // One purchase has no recovery row, as one from a version that wrote none.
    h.app.db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(untouched.id);
    const signature = await begun.sign((await begun.request()).message);
    await done.accept(await done.sign((await done.request()).message));
    const saves = () => [untouched, waiting, begun, done].map((own) => own.saved()), kept = saves();
    await world.restart();
    assert.deepEqual([untouched.row(), waiting.row().state, begun.row().state, done.row().state], [undefined, 'recovered', 'recovered', 'recovered'], 'the restart read the three reservations back');
    const before = asked(), saved = await everything();
    for (const [own, cause] of [[untouched, 'recovery_row_missing'], [waiting, 'recovery_readback_only'], [begun, 'recovery_readback_only'], [done, 'recovery_readback_only']]) {
      for (const work of [own.request(), own.accept(signature)]) {
        const { code, details } = await refusalOf(work);
        assert.deepEqual([code, details], ['recovery_held', { cause }]);
      }
      assert.equal((await refusalOf(own.request({ accountId: 'another' }))).code, 'not_found', 'another buyer does not learn that it is held');
    }
    for (const [own, error] of [[untouched, 'recovery_held'], [waiting, 'recovery_held'], [begun, 'intent_refused'], [done, 'intent_refused']]) {
      const page = await own.post('start', { address: own.wallet });
      assert.deepEqual([page.status, page.body.error, h.app.services.switchOn.starts.current(own.id)], [409, error, null], 'and the page gets no new Start');
    }
    assert.deepEqual([saves(), asked(before), await everything()], [kept, NOTHING, saved]);
  });

  await t.test('committed withdrawal blocks new delegated requests before their first byte', async () => {
    const own = await order(), binding = world.captured.serviceOptions.at(-1).admission.binding;
    const signature = await own.sign((await own.request()).message);
    const live = await order(), liveBinding = world.captured.serviceOptions.at(-1).admission.binding;
    await live.request();
    const requested = own.saved();
    const begin = { ...requested, body: { requestId: requested.requestId, scope: requested.scope,
      challengeScope: requested.challengeScope, buyerProof: { payload: requested.proofPayload, signature } } };
    const withdrawn = await postJson(h, `/portal/api/purchase/${own.id}/withdraw-approval`, { token: own.token });
    assert.deepEqual([withdrawn.status, withdrawn.body.withdrawn], [200, true]);
    const before = asked();
    await assert.rejects(own.accept(signature), { code: 'approval_withdrawn' });
    assert.deepEqual([own.saved(), asked(before)], [begin, NOTHING]);
    const purchase = () => h.app.services.ops.get(own.accountId, own.id);
    assert.equal(purchase().state.protocol.sellerRequests, undefined);
    await world.restart();
    const opened = world.captured.serviceOptions.length, saved = await everything();
    await assert.rejects(own.accept(signature), { code: 'recovery_held' });
    assert.deepEqual([world.captured.serviceOptions.length, asked(before), await everything()], [opened, NOTHING, saved]);

    const reader = (db, order, binding) => createDelegatedPurchaseApprovalReader({ db, accountId: order.accountId, purchaseId: order.id, binding });
    const blocked = { current: false, code: 'approval_withdrawn' };
    assert.deepEqual(reader(h.app.db, own, binding).readBeginState(own.id), blocked);
    assert.deepEqual(reader(h.app.db, live, liveBinding).readBeginState(live.id), { current: true });

    // Exercise the client's synchronous check on an independent copy of the reopened store.
    const { createSellerRequestRecords } = await import(new URL('./dacs/protocol-purchases.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
    const { openDatabase, transaction } = await import('../src/store/database.mjs');
    const { createOperationStore } = await import('../src/operations.mjs');
    const path = join(h.dataDir, 'approval-copy.sqlite');
    await backup(h.app.db, path);
    const db = openDatabase(path);
    try {
      const ops = createOperationStore({ db, handoffSecret: Buffer.alloc(32) });
      function check(order, binding) {
        let row = ops.get(order.accountId, order.id);
        const holder = { get: () => row, set: value => { row = value; } };
        const { readBeginState } = reader(db, order, binding);
        createSellerRequestRecords({ db, ops, transaction, holder, now: Date.now, readBeginState }).assertNotStopped(DACS_SELLER_SESSION_PATHS.begin);
      }
      assert.throws(() => check(own, binding), { code: 'approval_withdrawn' });
      check(live, liveBinding);
      assert.equal(db.prepare('UPDATE operations SET withdrawn_at = NULL WHERE id = ? AND withdrawn_at IS NOT NULL').run(own.id).changes, 1);
      check(own, binding);
    } finally { db.close(); }
    assert.deepEqual(reader(h.app.db, own, binding).readBeginState(own.id), blocked);
    assert.deepEqual([own.saved(), asked(before), await everything()], [begin, NOTHING, saved]);
  });

  await t.test('neither begin step is a member of the purchase service or a route', async () => {
    const { purchases } = h.app.services, own = await order(), saved = await everything();
    for (const name of SESSION_BEGIN_ACTIONS) {
      assert.equal(name in purchases, false, name);
      const { status } = await fetch(`${h.origin}/portal/api/purchase/${own.id}/intent/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: own.token, address: own.wallet }) });
      assert.equal(status, 404, name);
    }
    assert.deepEqual(await everything(), saved);
  });
});
