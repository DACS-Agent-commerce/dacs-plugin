// What the server hands on of the client's purchase service, and what it refuses for good, after a successful startup binding and
// with SDK purchases on. A purchase outside the Agreement mode is refused at every step before a buyer session, a node read or a
// client call, whether or not it was approved, and nothing a server finds stored of it at its start is handed out. The
// listing verifier here accepts, and the node answers the nonce, so neither stops a purchase before that refusal does.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as installedClient from '@kynesyslabs/dacs-client';
import { linkedUser, tool } from './helpers/flows.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { AGREEMENT_PROFILE, NODE_ORIGIN, accountOf, observePurchases, postJson, prepareArgs, purchaseArgs, readsClaimedCreate, recoveryRow, seedHandoffPurchase } from './helpers/switch-on-world.mjs';
import { SAVED_PURCHASES, PORTAL_STEPS, STORED_PAYMENT, acceptingWorld, clientServiceMembers } from './helpers/purchase-hold-world.mjs';
import { PURCHASE_SERVICE_ACTIVE, PURCHASE_SERVICE_PASSIVE, SESSION_RENEWALS } from '../src/sdk/activation-seams.mjs';
import { START_ROUTES, startBody } from './helpers/start-routes.mjs';

// Members of the client's service that this server hands to no route and no tool.
const NOT_HANDED_ON = ['acknowledgePaidOrders', 'actionsAdmitted', 'agreementBeginAccept', 'agreementBeginRequest', 'settleRetainedAgreement', 'verifyDealPassive'];
// This server's own two actions, which the client does not have.
const CLIENT_ACTIVE = PURCHASE_SERVICE_ACTIVE.filter((name) => !SESSION_RENEWALS.includes(name));
const ON_SAVED = PURCHASE_SERVICE_ACTIVE.filter((name) => name !== 'prepare');

test('every member of the client\'s purchase service is a passive reader, a purchase action or not handed on, and the server hands on no other member', async (t) => {
  const { h } = await acceptingWorld(t);
  const members = clientServiceMembers(installedClient, h.app.db);
  const protocol = installedClient.createProtocolPurchases({ db: h.app.db, store: installedClient.createSqlitePurchaseStore(),
    admission: { binding: {}, currentLocal: () => ({}) }, passiveOnly: true });
  const privateMembers = readsClaimedCreate(protocol) ? [...NOT_HANDED_ON, 'settleRetainedPayment'] : NOT_HANDED_ON;
  assert.deepEqual([...members].sort(), [...PURCHASE_SERVICE_PASSIVE, ...CLIENT_ACTIVE, ...privateMembers].sort(),
    'a new member of the client\'s service must be listed as a passive reader, as a purchase action or as not handed on');
  const { purchases } = h.app.services;
  assert.deepEqual(Object.keys(purchases).sort(), [...PURCHASE_SERVICE_PASSIVE, ...PURCHASE_SERVICE_ACTIVE].sort(), 'the server hands on no other member');
});

test('the lane read only reads: it signs, sends, claims and writes nothing and asks the seller nothing', async (t) => {
  const { h, observe } = await acceptingWorld(t);
  const { purchases, ops } = h.app.services;
  const user = await linkedUser(h), signatures = t.mock.method(user.wallet, 'signHex').mock;
  const { operation: { id, accountId, status }, handoffToken: token } = ops.createIdempotent(purchaseArgs(h, user, { jobId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }));
  assert.equal(status, 'agreement_pending');
  const check = observe();
  const laneRead = () => assert.rejects(purchases.nativePaymentLaneRead({ operationId: id, token, key: 'lane' }), { code: 'native_payment_lane_held' });
  await laneRead();
  check(5);
  // Those reads bound a buyer session, its two sources each made an authority read and its two admissions checked it. It is
  // open now, and a second read makes none of them again.
  await laneRead();
  check(0);
  assert.equal(signatures.callCount(), 0);
  assert.equal(ops.get(accountId, id).status, status);
});

for (const [kind, protocol, code] of SAVED_PURCHASES) {
  test(`a saved purchase, ${kind}: every step is refused ${code} on the service, the portal and the MCP tool, before and after approval and when already handed over, with no session, read, request or write`, async (t) => {
    const { h, node, origins, observe } = await acceptingWorld(t);
    const { purchases } = h.app.services;
    const user = await linkedUser(h), accountId = accountOf(h, user), reads = node.reads.length;
    for (const status of ['awaiting_approval', 'approved', 'payment_handoff']) {
      const purchase = seedHandoffPurchase(h, { accountId, wallet: user.wallet.address, key: status, status, protocol, state: { payment: STORED_PAYMENT } });
      const check = observe();
      for (const name of ON_SAVED) {
        await assert.rejects(purchases[name]({ operationId: purchase.id, token: purchase.token }), { code }, `${status}: ${name}`);
        check(0);
      }
      for (const step of PORTAL_STEPS) {
        const answer = await postJson(h, `/portal/api/purchase/${purchase.id}/${step}`, { token: purchase.token, address: user.wallet.address, challengeId: 'challenge',
          signature: 'signature', key: 'lane', txHash: `0x${'ab'.repeat(32)}` }, { origin: h.app.services.config?.publicOrigin ?? h.origin });
        assert.deepEqual([answer.status, answer.body.error, Object.keys(answer.body).sort()], [409, code, ['error', 'message']], `${status}: ${step}`);
        check(0);
      }
      assert.equal((await tool(h, user, 'cancel_wallet_handoff', { operationId: purchase.id })).error, code, `${status}: cancel_wallet_handoff`);
      check(0);
      assert.equal(h.app.services.ops.get(accountId, purchase.id).status, status, 'the purchase keeps its status');
    }
    assert.equal(node.reads.length, reads, 'no buyer session was bound');
    assert.equal(h.app.db.prepare('SELECT COUNT(*) AS n FROM relay_capabilities').get().n, 0, 'no relay capability was minted');
    assert.deepEqual(origins.filter((origin) => ![NODE_ORIGIN, h.chain.url, h.directory.url].includes(origin)), [], 'no seller request');
  });
}

test('prepare needs the Agreement mode: an absent or other protocol is refused agreement_mode_required, never prepared the older way, and the Agreement mode reaches the client', async (t) => {
  const { h, observe, listing } = await acceptingWorld(t);
  const user = await linkedUser(h), args = { ...prepareArgs(h, user), ...listing };
  const absent = { ...args };
  delete absent.protocol;
  const check = observe();
  for (const [label, input] of [['absent', absent], ...[undefined, null, '', 'dacs-pay-dem', 'dacs-sr2-wallet-agreement ', ['dacs-sr2-wallet-agreement'], true]
    .map((protocol) => [JSON.stringify(protocol) ?? 'undefined', { ...args, protocol }])]) {
    await assert.rejects(h.app.services.purchases.prepare(input), { code: 'agreement_mode_required',
      message: 'a purchase must name protocol dacs-sr2-wallet-agreement; nothing was prepared, signed or sent' }, label);
    check(0);
  }
  // A saved Agreement purchase named by the call does not stand in for the mode.
  const saved = seedHandoffPurchase(h, { accountId: accountOf(h, user), wallet: user.wallet.address });
  const again = observe();
  await assert.rejects(h.app.services.purchases.prepare({ ...absent, operationId: saved.id, token: saved.token }), { code: 'agreement_mode_required' });
  again(0);

  const call = { ...listing, idempotencyKey: 'hold-prepare' };
  for (const protocol of [undefined, 'dacs-pay-dem']) {
    const invalid = await tool(h, user, 'prepare_purchase', { ...call, ...(protocol ? { protocol } : {}) });
    assert.equal(invalid.raw?.isError, true, `${protocol}: refused by the tool's own schema`);
    assert.match(invalid.message, /protocol/);
    again(0);
  }
  // In the Agreement mode the client itself refuses this fixture's Listing, for a buyer with no open purchase, and saves nothing.
  const other = await linkedUser(h), purchases = () => h.app.db.prepare("SELECT COUNT(*) AS n FROM operations WHERE kind = 'purchase'").get().n, saves = purchases();
  await assert.rejects(h.app.services.purchases.prepare({ ...prepareArgs(h, other), ...listing }), { code: 'listing_not_dacs_protocol' });
  assert.equal((await tool(h, other, 'prepare_purchase', { ...call, protocol: 'dacs-sr2-wallet-agreement' })).error, 'listing_not_dacs_protocol');
  assert.equal(purchases(), saves);
});

for (const [kind, protocol, code] of SAVED_PURCHASES) {
  test(`a purchase already stored as handed over when the server starts, ${kind}, is refused after the restart, and no route or tool returns its payment`, async (t) => {
    const { h, node, origins } = await acceptingWorld(t);
    const user = await linkedUser(h), accountId = accountOf(h, user);
    const purchase = seedHandoffPurchase(h, { accountId, wallet: user.wallet.address, status: 'payment_handoff', protocol, state: { payment: STORED_PAYMENT } });
    // The restart itself marks the purchase's recovery row as recovered; that is the one change.
    const rowsWithout = () => JSON.parse(databaseRows(h.app.db)).filter(([table]) => table !== 'purchase_session_recovery');
    const rows = rowsWithout(), { state, revision, updated_at: savedAt, ...kept } = recoveryRow(h, purchase.id);
    assert.deepEqual([state, revision], ['active', 1]);
    await h.restart();
    const reads = node.reads.length, check = observePurchases(h, node, origins);
    const answers = [];
    for (const step of ['view', 'auto/recheck', 'protocol/recheck', ...START_ROUTES, ...PORTAL_STEPS]) {
      const holder = { token: purchase.token, address: user.wallet.address };
      const answer = await postJson(h, `/portal/api/purchase/${purchase.id}/${step}`, START_ROUTES.includes(step) ? startBody(step, holder)
        : { ...holder, intent: 'intent', challengeId: 'challenge', signature: 'signature', key: 'lane' }, { origin: h.origin });
      assert.notEqual(answer.status, 200, step);
      if (START_ROUTES.includes(step)) assert.deepEqual([answer.status, answer.body.error], [409, step === 'intent/start' ? 'intent_unsupported' : 'intent_refused'], step);
      if (PORTAL_STEPS.includes(step)) assert.deepEqual([answer.status, answer.body.error], [409, code], step);
      answers.push(answer);
    }
    for (const name of ['get_purchase_status', 'verify_deal', 'cancel_wallet_handoff']) answers.push(await tool(h, user, name, { operationId: purchase.id }));
    for (const name of ON_SAVED) await assert.rejects(h.app.services.purchases[name]({ operationId: purchase.id, token: purchase.token }), { code }, name);
    check(0);
    assert.doesNotMatch(JSON.stringify(answers), new RegExp(`${STORED_PAYMENT.marker}|"payload"|relayAccess`));
    assert.equal(node.reads.length, reads, 'no buyer session was bound');
    assert.deepEqual(rowsWithout(), rows, 'nothing was written');
    const { updated_at: recoveredAt, ...recovered } = recoveryRow(h, purchase.id);
    assert.ok(recoveredAt >= savedAt);
    assert.deepEqual(recovered, { ...kept, state: 'recovered', revision: 3 }, 'the restart recovered the row and changed nothing else of it');
    assert.equal(h.app.services.ops.get(accountId, purchase.id).status, 'payment_handoff');
  });
}

test('the saved profile the server checks is the one the client writes', () => {
  assert.equal(installedClient.OFFLINE_AGREEMENT_PROFILE ?? AGREEMENT_PROFILE, AGREEMENT_PROFILE);
});
