import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import * as installed from '@kynesyslabs/dacs-client';
import { decodeSellerDataEnvelope } from '../src/mcp/seller-content.mjs';
import { OperationError } from '../src/operations.mjs';
import { createPurchaseReportRecorder } from '../src/portal/purchase-report-evidence.mjs';
import { transaction } from '../src/store/database.mjs';
import { linkedUser, toolRaw } from './helpers/flows.mjs';
import { createStopOwner } from '../src/stop-guard.mjs';
import { paymentCalls, withCommitment } from './helpers/committed-purchase.mjs';
import { postJson, purchaseArgs, saveRow, switchOnHarness } from './helpers/switch-on-world.mjs';

const WEEK = 7 * 86400000;
const OPEN = ['payment_handoff', 'broadcast_reported', 'payment_uncertain'];
const missing = { code: 'not_found' };
const absent = { status: 404, body: { error: 'not_found', message: 'operation not found' } };
const hash = 'ab'.repeat(32);
// What the node is asked while a buyer session opens and while the client looks whether the payment's nonce was used.
const SESSION_READS = ['getBlockByNumber', 'getNetworkInfo', 'getNetworkParameters', 'getAddressInfo', 'getAddressNonce'];
const onlySessionReads = (node, from) => assert.deepEqual(node.reads.slice(from).filter(name => !SESSION_READS.includes(name)), [], 'nothing is signed or sent');

// The client reads its own saved purchase for each call. The link still reads an outstanding payment or delivery.
function reader({ ops, now, coordinates }) {
  function portalOperation(id, token) {
    const row = ops.getByHandoff(id, token);
    if (!row || (Date.parse(row.handoffExpiresAt) <= Math.max(now(), Date.now()) && !OPEN.includes(row.status)
      && !(row.status === 'settled_verified' && row.state.protocol?.stage === 'payment-evidenced'))) {
      throw new OperationError('not_found', 'operation not found');
    }
    return row;
  }
  function status(accountId, id, token) {
    const operation = portalOperation(id, token);
    if (operation.accountId !== accountId) throw new OperationError('not_found', 'operation not found');
    return { operation, history: ops.history(id), approval: null, coordinates: coordinates.get(id), approvalUrl: null };
  }
  return {
    portalOperation, status, planRunning: () => false,
    portalEvidence(id, token) { return { next: 'Check the purchase.', status: portalOperation(id, token).status }; },
    async verifyDeal({ operationId, accountId, token }) {
      return { ...status(accountId, operationId, token), verification: { outcome: 'unavailable' } };
    },
  };
}

async function world(t, client = reader, mcp = false) {
  const clock = { value: Date.now() }, now = () => clock.value, calls = [];
  const purchaseClientNamespace = { ...installed, createPurchaseService(options) {
    const service = installed.createPurchaseService(options);
    if (!client) return service;
    const methods = client(options);
    Object.assign(methods, paymentCalls(options, { portalOperation: methods.portalOperation, read: args => methods.verifyDeal(args) }));
    return { ...service, ...methods, portalOperation(id, token) {
      calls.push(id);
      return methods.portalOperation(id, token);
    } };
  } };
  const { h, node } = await switchOnHarness(t, { appOptions: { now, purchaseClientNamespace }, settings: { portalAutoAdvance: 'on' } });
  const { accounts, ops, purchases } = h.app.services;
  const user = mcp ? await linkedUser(h) : null;
  const wallet = user?.wallet.address ?? '0x' + 'a'.repeat(64);
  const accountId = accounts.loginWithWallet({ address: wallet, challengeId: 'test-login' }).id;
  function seed(key, status, stage = 'seller-committed') {
    const input = withCommitment(purchaseArgs(h, { wallet: { address: wallet } }, { key, at: now() }), now());
    input.state.protocol.stage = stage;
    const { operation: { id }, handoffToken: token } = ops.createIdempotent({ ...input, status });
    saveRow(h, { operationId: id, accountId, wallet });
    const post = (route, body = {}) => postJson(h, '/portal/api/purchase/' + id + '/' + route, { token, ...body });
    return { id, token, post, args: { operationId: id, token } };
  }
  return { h, user, node, requests: node.reads.length, clock, now, purchases, calls, ops, seed, wallet, accounts, accountId };
}

test('the seven-day boundary keeps payment reads, status, evidence and plain verification open', async t => {
  const { seed, purchases, clock, accountId, node, requests } = await world(t);
  const rows = OPEN.map(status => seed(status, status));
  for (const jump of [WEEK - 1, 1, 52 * WEEK]) {
    clock.value += jump;
    for (const [i, { id, token, post }] of rows.entries()) {
      const row = purchases.portalOperation(id, token);
      assert.equal(row.status, OPEN[i]);
      assert.equal(purchases.status(accountId, id).operation.status, row.status);
      assert.equal(purchases.portalEvidence(row).status, row.status);
      assert.equal((await purchases.verifyDeal({ accountId, operationId: id })).verification.outcome, 'unavailable');
      const view = (await post('view')).body;
      assert.equal(view.status, row.status);
      assert.equal(view.linkReadbackOnly, jump === WEEK - 1 ? undefined : true);
    }
  }
  assert.equal(node.reads.length, requests);
});

test('each link belongs to one purchase and account on both sides of the deadline', async t => {
  const { seed, purchases, clock, accountId, calls } = await world(t);
  const a = seed('a', 'payment_handoff'), b = seed('b', 'payment_handoff');
  for (const jump of [0, WEEK]) {
    clock.value += jump;
    for (const token of ['x'.repeat(a.token.length), b.token]) {
      assert.throws(() => purchases.portalOperation(a.id, token), missing);
      for (const route of ['view', 'report', 'protocol/recheck', 'auto/recheck']) assert.deepEqual(await a.post(route, { token }), absent);
    }
    await assert.rejects(purchases.reportWalletResult({ ...a.args, accountId: accountId + '-other', txHash: hash }), missing);
    assert.throws(() => purchases.status(accountId + '-other', a.id), missing);
    await assert.rejects(purchases.verifyDeal({ accountId: accountId + '-other', operationId: a.id }), missing);
  }
  assert.deepEqual(calls, []);
});

test('elapsed approval, handoff, signing, cancel and resume requests answer not_found', async t => {
  const { seed, purchases, clock, h, node, requests } = await world(t);
  const { args, post } = seed('actions', 'payment_uncertain');
  clock.value += WEEK;
  for (const action of ['approve', 'prepareHandoff', 'cancel', 'completionRequest', 'completionCountersign', 'nativePaymentLane']) {
    await assert.rejects(purchases[action](args), missing, action);
  }
  await assert.rejects(purchases.protocolRecheck({ ...args, resume: true }), missing);
  for (const route of ['challenge', 'approve', 'decline', 'withdraw-approval', 'handoff', 'native-payment/lane', 'completion/request', 'completion/countersign']) {
    assert.deepEqual(await post(route), absent, route);
  }
  assert.deepEqual(await post('protocol/recheck', { resume: true }), absent);
  assert.equal(h.app.db.prepare('SELECT count(*) AS n FROM relay_capabilities').get().n, 0);
  assert.equal(node.reads.length, requests);
});

test('only the saved delivery stage extends a paid purchase and every read checks it again', async t => {
  const { seed, purchases, clock, h, accountId, calls } = await world(t);
  const { id, token, post } = seed('paid', 'settled_verified', 'payment-evidenced');
  const closed = ['approved', 'awaiting_approval', 'payment_failed', 'cancelled'].map(status => seed(status, status));
  clock.value += WEEK;
  const saved = purchases.portalOperation(id, token);
  assert.equal((await post('view')).body.status, 'settled_verified');
  calls.length = 0;
  for (const stage of ['delivery-ready', 'delivered', 'awaiting-countersignature', 'completed', 'delivery-rejected', 'delivery-failed']) {
    h.app.db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.stage', ?) WHERE id = ?").run(stage, id);
    assert.deepEqual(await post('view'), absent, stage);
    assert.throws(() => purchases.status(accountId, id), missing);
    assert.throws(() => purchases.portalEvidence(saved), missing);
    assert.throws(() => purchases.planRunning(saved), missing);
    await assert.rejects(purchases.verifyDeal({ accountId, operationId: id }), missing);
  }
  for (const route of ['report', 'auto/recheck', 'protocol/recheck']) assert.deepEqual(await post(route, { txHash: hash }), absent);
  for (const row of closed) assert.deepEqual(await row.post('view'), absent);
  assert.deepEqual(calls, []);
});

test('each clock ends approval, and malformed link times admit no read or report', async t => {
  const { h, seed, now, purchases, ops, clock, accounts } = await world(t);
  const { id, token, args } = seed('report', 'broadcast_reported');
  const recorder = createPurchaseReportRecorder({ db: h.app.db, ops, now });
  const owner = createStopOwner({ purchases: { portalOperation() { throw new OperationError('not_configured'); } }, operations: ops, accounts, now });
  t.mock.method(Date, 'now', () => clock.value + WEEK);
  assert.equal(purchases.portalOperation(id, token).id, id);
  await assert.rejects(purchases.approve(args), missing);
  assert.equal(owner({ params: { id } }, token), id);
  assert.equal(owner({ params: { id } }, 'wrong'), null);
  for (let i = 0; i < 2; i++) {
    const r = recorder.record({ ...args, txHash: hash });
    assert.deepEqual([r.operation.status, r.walletReports.length, r.verification], ['broadcast_reported', 1, null]);
  }
  for (const expiry of [null, 'bad', '2000-01-01', '2020-01-01T00:00:00+00:00']) {
    h.app.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(expiry, id);
    assert.throws(() => purchases.portalOperation(id, token), missing);
    assert.throws(() => recorder.record({ ...args, txHash: hash }), missing);
    assert.equal(owner({ params: { id } }, token), null);
  }
});

test('the installed client decides access to an elapsed payment link', async t => {
  const { seed, clock, accountId, purchases, h, node, requests, ops, wallet } = await world(t, null);
  const { id, token, post, args } = seed('installed', 'payment_handoff'), unpaid = seed('unpaid', 'approved');
  const { terms } = ops.get(accountId, id);
  h.app.services.coordinates.save({ operationId: id, kind: 'dem-transfer', network: terms.network, from: wallet, nonceFence: 6,
    expectedNonce: 7, target: terms.seller.payee, amountOs: terms.price.amountOs, payload: {} });
  const snapshot = purchases.portalOperation(id, token), unpaidSnapshot = purchases.portalOperation(unpaid.id, unpaid.token);
  clock.value += WEEK;
  // Without a payment that may be out nothing is read any more.
  assert.throws(() => purchases.portalOperation(unpaid.id, unpaid.token), missing);
  assert.throws(() => purchases.status(accountId, unpaid.id), missing);
  assert.throws(() => purchases.planRunning(unpaidSnapshot), missing);
  await assert.rejects(purchases.reportWalletResult({ ...unpaid.args, txHash: hash }), missing);
  await assert.rejects(purchases.protocolRecheck(unpaid.args), missing);
  await assert.rejects(purchases.verifyDeal({ accountId, operationId: unpaid.id }), missing);
  for (const route of ['view', 'protocol/recheck', 'auto/recheck', 'report']) assert.deepEqual(await unpaid.post(route, { txHash: hash }), absent);
  assert.equal(h.app.db.prepare('SELECT count(*) AS n FROM purchase_wallet_reports').get().n, 0);
  // A payment that may be out is still read, and only read.
  assert.equal(purchases.portalOperation(id, token).status, 'payment_handoff');
  assert.equal(purchases.status(accountId, id).operation.status, 'payment_handoff');
  assert.equal(purchases.planRunning(snapshot), false);
  assert.equal((await purchases.verifyDeal({ accountId, operationId: id })).verification.outcome, 'readback_only');
  for (const route of ['view', 'protocol/recheck', 'auto/recheck']) {
    const { status, body } = await post(route);
    assert.deepEqual([status, body.status, body.linkReadbackOnly], [200, 'payment_handoff', true], route);
  }
  for (const action of ['approve', 'prepareHandoff', 'cancel', 'completionRequest', 'completionCountersign', 'nativePaymentLane']) {
    await assert.rejects(purchases[action](args), missing, action);
  }
  await assert.rejects(purchases.protocolRecheck({ ...args, resume: true }), missing);
  for (const route of ['challenge', 'approve', 'decline', 'withdraw-approval', 'handoff', 'native-payment/lane', 'completion/request', 'completion/countersign']) {
    assert.deepEqual(await post(route), absent, route);
  }
  assert.equal(h.app.db.prepare('SELECT count(*) AS n FROM relay_capabilities').get().n, 0);
  onlySessionReads(node, requests);
});

// A client with a fixture observation and the app's actual coordinate and operation stores.
// Restart checks use their account-scoped stores, first on the temporary copy and then on the saved purchase.
function observingClient(proof) {
  return options => {
    const { db, ops, coordinates } = options, service = reader(options);
    return { ...service, async verifyDeal({ operationId: id, token, txHash, accountId }) {
      const current = options.protocol ? service.status(accountId, id, token).operation : ops.get(accountId, id);
      assert.ok(current);
      const saved = coordinates.get(id);
      const observed = proof.get(id);
      if (!observed || observed.txHash !== (txHash ?? saved.reportedTxHash) || observed.from !== saved.from
        || observed.target !== saved.target || observed.amountOs !== saved.amountOs || observed.nonce !== saved.expectedNonce) {
        return { operation: current, verification: { outcome: 'unavailable' } };
      }
      if (options.passiveOnly && !saved.reportedTxHash) {
        return { operation: current, verification: { outcome: 'readback_only' } };
      }
      const operation = transaction(db, () => {
        if (saved.verifiedAt) return current;
        assert.ok(OPEN.includes(current.status));
        assert.equal(coordinates.reportHash(id, observed.txHash), true);
        assert.equal(coordinates.recordObservation(id, observed, true), true);
        return ops.transition(id, current.status, 'settled_verified', { state: { protocol: { ...current.state.protocol, stage: 'payment-evidenced' } } });
      });
      return { operation, verification: { outcome: 'verified' } };
    } };
  };
}

async function payment(t, via, installedOnly = false) {
  const proof = new Map();
  const w = await world(t, installedOnly ? null : observingClient(proof), via === 'verify_deal');
  const { h, wallet, accountId, clock, ops } = w;
  const report = via === 'report';
  const p = w.seed(via, report ? 'payment_handoff' : 'broadcast_reported');
  const { terms } = ops.get(accountId, p.id);
  const { coordinates } = h.app.services;
  const observed = { txHash: hash, from: wallet, target: terms.seller.payee, amountOs: terms.price.amountOs, nonce: 7 };
  coordinates.save({ operationId: p.id, kind: 'dem-transfer', network: terms.network, from: wallet, nonceFence: 6,
    expectedNonce: 7, target: observed.target, amountOs: observed.amountOs, payload: {} });
  if (!report) assert.equal(coordinates.reportHash(p.id, hash), true);
  clock.value += 3 * WEEK;
  function check(verified, open = report ? 'payment_handoff' : 'broadcast_reported') {
    const { ops: store, coordinates: saved } = h.app.services;
    assert.equal(store.get(accountId, p.id).status, verified ? 'settled_verified' : open);
    assert.equal(store.history(p.id).filter(e => e.type === 'settled_verified').length, verified ? 1 : 0);
    assert.equal(Boolean(saved.get(p.id).verifiedAt), verified);
    assert.equal(saved.unresolvedForSender(wallet, '', OPEN).length, verified ? 0 : 1);
    if (verified) assert.deepEqual(saved.get(p.id).observation, observed);
    assert.equal(h.app.db.prepare('SELECT count(*) AS n FROM relay_capabilities').get().n, 0);
  }
  check(false);
  return { ...w, ...p, check, confirm: () => proof.set(p.id, observed) };
}

for (const via of ['auto/recheck', 'verify_deal', 'report', 'protocol/recheck']) {
  test(`an elapsed link reads a payment through ${via} and only saved proof clears the wallet once`, async t => {
    const { h, user, id, post, confirm, check, node, requests } = await payment(t, via);
    const read = async () => {
      if (user) {
        const answer = await toolRaw(h, user, 'verify_deal', { operationId: id });
        assert.ok(!answer.isError, JSON.stringify(answer.content));
        return answer.structuredContent;
      }
      const answer = await post(via, via === 'report' ? { txHash: hash } : {});
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body;
    };
    const pending = await read();
    // The page's own recheck tells its result as a text, as it does on a live link.
    if (via === 'protocol/recheck') assert.equal(typeof pending.paymentStatus, 'string');
    else assert.equal(user ? decodeSellerDataEnvelope(pending.verification.outcome) : pending.verification.outcome, 'unavailable');
    if (user) assert.match(pending.next, /not known whether your wallet signed or sent this payment/);
    else assert.match(JSON.stringify(pending), /unknown/i);
    // A late report reaches the client, which saves its hash before the payment is found.
    check(false, 'broadcast_reported');
    assert.equal(h.app.services.coordinates.get(id).reportedTxHash, hash);
    confirm();
    assert.equal((await read()).status, 'settled_verified');
    check(true);
    assert.equal((await post('auto/recheck')).body.status, 'settled_verified');
    check(true);
    if (user) {
      const status = await toolRaw(h, user, 'get_purchase_status', { operationId: id });
      assert.ok(!status.isError, JSON.stringify(status.content));
      assert.equal(status.structuredContent.status, 'settled_verified');
      assert.match(status.content[0].text, /cannot approve anything new/i);
      assert.doesNotMatch(status.content[0].text, /link works until/);
    }
    if (via === 'report') {
      assert.equal((await read()).status, 'settled_verified');
      assert.equal(h.app.db.prepare('SELECT count(*) AS n FROM purchase_wallet_reports').get().n, 0, 'the client took the report');
      check(true);
    }
    onlySessionReads(node, requests);
  });
}

test('a late read checks wallet ownership again and a refused client read stores no report', async t => {
  const { h, id, token, post, accountId, wallet, clock, check, confirm, purchases } = await payment(t, 'report');
  const snapshot = purchases.portalOperation(id, token);
  confirm();
  const original = clock.value;
  clock.value = NaN;
  assert.throws(() => purchases.portalOperation(id, token), missing);
  clock.value = original;
  h.app.db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet);
  assert.throws(() => purchases.portalEvidence(snapshot), missing);
  assert.throws(() => purchases.status(accountId, id), missing);
  assert.deepEqual(await post('report', { txHash: hash }), absent);
  assert.equal(h.app.db.prepare('SELECT count(*) AS n FROM purchase_wallet_reports').get().n, 0);
  check(false);
});

test('a stopped purchase only retains the wallet report and leaves the pause in place', async t => {
  const { h, id, post, confirm, check } = await payment(t, 'report');
  confirm();
  writeFileSync(join(h.dataDir, 'KILL'), '');
  for (let i = 0; i < 2; i++) {
    const answer = await post('report', { txHash: hash });
    assert.equal(answer.status, 200);
    assert.deepEqual([answer.body.verification, answer.body.walletReports.length], [null, 1]);
    check(false);
  }
  assert.equal(h.app.services.coordinates.get(id).reportedTxHash, null);
  assert.equal(h.app.db.prepare('SELECT count(*) AS n FROM stop_suspensions WHERE operation_id = ?').get(id).n, 1);
});

for (const installedOnly of [false, true]) {
  const title = installedOnly ? 'restart keeps the installed client decision on a retained payment'
    : 'restart verifies a retained payment through the copy and saves one settlement';
  test(title, async t => {
    const { h, id, wallet, check, confirm, post } = await payment(t, 'restart', installedOnly);
    const { chain, clientJournal } = h.app.services;
    const lane = nativeWalletLaneKey({ network: chain.network, chainIdentity: chain.pinnedIdentity }, wallet);
    const entry = { hash, nonce: 7, stage: 'broadcast-accepted', signedTransaction: { hash } };
    for (const key of [lane, 'devnet/native-transfer/' + hash]) await clientJournal.put(key, entry);
    confirm();
    await h.restart();
    for (let i = 0; i < 100; i++) {
      const result = h.logs.map(line => JSON.parse(line)).find(item => item.event === 'purchase_restart_readback' && item.operationId === id);
      if (result) {
        if (installedOnly) {
          // Startup uses an account read on an offline Agreement. The page uses the purchase link.
          assert.equal(result.outcome, 'agreement_payment_held');
          check(false);
          const { status, body } = await post('view');
          assert.deepEqual([status, body.status, body.linkReadbackOnly], [200, 'broadcast_reported', true]);
          return;
        }
        assert.equal(result.outcome, 'verified');
        check(true);
        assert.equal((await post('view')).body.status, 'settled_verified');
        return;
      }
      await sleep(50);
    }
    assert.fail('the restart check did not report its outcome');
  });
}
