import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as installed from '@kynesyslabs/dacs-client';
import { createPurchaseReportRecorder } from '../src/portal/purchase-report-evidence.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';
import { createAgreementCreateRouter } from '../src/portal/agreement-create-routes.mjs';
import { createAgreementCreateEvidenceRouter } from '../src/portal/agreement-create-evidence.mjs';
import { createPaymentNotSent } from '../src/sdk/payment-not-sent.mjs';
import { relayRecord } from '../src/wallet/relay-record.mjs';
import { otherBuyer } from './helpers/payment-close-world.mjs';
import { OperationError } from '../src/operations.mjs';
import { paymentCalls, withCommitment } from './helpers/committed-purchase.mjs';
import { closingPurchase } from '../src/sdk/switch-on.mjs';
import { postJson, purchaseArgs, saveRow, switchOnHarness } from './helpers/switch-on-world.mjs';

const hash = 'ab'.repeat(32);
const week = 7 * 86400000;
const wallet = '0x' + 'a'.repeat(64);
const absent = { status: 404, body: { error: 'not_found', message: 'operation not found' } };

// A client that admits checks of open payments and paid orders awaiting delivery.
async function setup(t, intent = false, portal = createPortalRouter) {
  const clock = { value: Date.now() }, now = () => clock.value, reads = [], calls = [], changes = new Map();
  const purchaseClientNamespace = { ...installed, createPurchaseService(options) {
    const { ops } = options;
    function portalOperation(id, token) {
      const row = ops.getByHandoff(id, token);
      if (!row || (Date.parse(row.handoffExpiresAt) <= now()
        && !['payment_handoff', 'broadcast_reported', 'payment_uncertain'].includes(row.status)
        && !(row.status === 'settled_verified' && ['payment-evidenced', 'delivery-ready'].includes(row.state.protocol.stage)))) {
        throw new OperationError('not_found', 'operation not found');
      }
      return row;
    }
    const service = {
      ...installed.createPurchaseService(options), portalOperation,
      status(accountId, id, token) {
        const operation = portalOperation(id, token);
        assert.equal(operation.accountId, accountId);
        return { operation, history: ops.history(id) };
      },
      portalEvidence(id, token) {
        const row = portalOperation(id, token);
        return { protocol: { stage: row.state.protocol.stage, delivery: row.state.protocol.delivery } };
      },
      planRunning: () => false,
      async nativePaymentLaneRead({ operationId, token }) {
        portalOperation(operationId, token);
        return { record: { readback: true } };
      },
      async verifyDeal(args) {
        const operation = portalOperation(args.operationId, args.token);
        reads.push({ hash: args.txHash, attach: args.attachOnly, passive: options.passiveOnly });
        return changes.get(operation.id)?.(operation) ?? { operation, verification: { outcome: 'unavailable' } };
      },
    };
    return Object.assign(service, paymentCalls(options, { portalOperation, read: args => service.verifyDeal(args), calls }));
  } };
  const settings = intent ? { intentApproval: 'on' } : { portalAutoAdvance: 'on' };
  const { h, node } = await switchOnHarness(t, { appOptions: { now, purchaseClientNamespace, routerFactories: { portal, agreementCreate: createAgreementCreateRouter, evidence: createAgreementCreateEvidenceRouter } }, settings });
  const { accounts, ops, purchases } = h.app.services, db = h.app.db;
  const accountId = accounts.loginWithWallet({ address: wallet, challengeId: 'test-login' }).id;
  function seed(key, status = 'payment_uncertain', stage = 'seller-committed') {
    const input = withCommitment(purchaseArgs(h, { wallet: { address: wallet } }, { key, at: now() }), now());
    input.state.protocol.stage = stage;
    const { operation: { id }, handoffToken: token } = ops.createIdempotent({ ...input, status });
    saveRow(h, { operationId: id, accountId, wallet });
    const post = (route, body = {}, alternate = false) => {
      const path = alternate
        ? '/Portal/API/Purchase/%70' + id.slice(1) + '/' + route.toUpperCase() + '/'
        : '/portal/api/purchase/' + id + '/' + route;
      return postJson(h, path, { token, ...body }, { origin: h.origin });
    };
    return { id, token, post };
  }
  return { h, db, ops, purchases, accountId, seed, reads, calls, changes, clock, node };
}

const denied = [404, 'not_found'];
const allowed = [200, undefined];
const routes = new Map([
  ['view', [allowed]], ['report', [allowed, { txHash: hash }]],
  ['protocol/recheck', [allowed]], ['auto/recheck', [allowed]],
  ['native-payment/readback', [allowed, { key: 'TEST' }]],
  ['challenge', [denied]], ['decline', [denied]], ['withdraw-approval', [denied]],
  ['approve', [denied]], ['handoff', [denied]], ['native-payment/lane', [denied]], ['wallet-check', [denied]],
  ['agreement/identity', [denied]], ['agreement/plan', [denied]], ['agreement/sign', [denied]],
  ['completion/request', [denied]], ['completion/countersign', [denied]],
  ['intent/start', [denied, { address: wallet, buyerClick: true }]],
  ['intent/begin', [denied, { intent: 'TEST' }]], ['intent/delegation', [denied, { intent: 'TEST' }]],
  ['intent/presentation', [denied, { intent: 'TEST' }]], ['intent/context', [denied, { intent: 'TEST' }]],
  ['intent/sign', [denied, { intent: 'TEST' }]],
  ['agreement-create/challenge', [[409, 'start_not_live'], { start: 'TEST' }]],
  ['agreement-create/claim', [[409, 'delivery_missing'], { challengeId: 'TEST', signature: 'TEST', feeCeilingOs: '1' }]],
  ['agreement-create/pass', [denied, { start: 'TEST', hash, history: [] }]],
  ['agreement-create/resume', [[409, 'start_not_live'], { start: 'TEST' }]],
  ['agreement-create/journal', [denied, { op: 'get', lane: 'TEST' }]],
  ['agreement-create/result', [denied, { hash, nonce: 1, state: 'unknown' }]],
  ['agreement-create/retire', [denied, { hash: null, history: [] }]],
]);

function purchaseRoutes(stack) {
  const paths = new Set(), prefix = '/portal/api/purchase/:id/';
  for (const layer of stack) {
    if (layer.handle.stack) for (const name of purchaseRoutes(layer.handle.stack)) paths.add(name);
    if (!layer.route) continue;
    for (const path of [layer.route.path].flat()) {
      if (!path.startsWith('/portal/api/purchase/')) continue;
      assert.ok(path.startsWith(prefix), path);
      assert.deepEqual(Object.keys(layer.route.methods), ['post'], path);
      paths.add(path.slice(prefix.length));
    }
  }
  return paths;
}

test('every purchase API route has the same elapsed-link policy for both spellings', async t => {
  const seen = new Set(), results = [], expected = [];
  for (const intent of [false, true]) {
    const { h, seed, clock, db } = await setup(t, intent);
    const { post } = seed('table');
    clock.value += week;
    for (const route of purchaseRoutes(h.app.app.router.stack)) {
      seen.add(route);
      assert.ok(routes.has(route), route);
      const [policy, body] = routes.get(route);
      for (const alternate of [false, true]) {
        const { status, body: answer } = await post(route, body, alternate);
        results.push([route, alternate, status, answer.error]);
        expected.push([route, alternate, ...policy]);
      }
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM relay_capabilities').get().n, 0);
  }
  assert.deepEqual(seen, new Set(routes.keys()));
  assert.deepEqual(results, expected);
});

test('plain checks leave a saved pause and wallet report intact through both routes', async t => {
  const { h, db, seed, reads, clock, purchases } = await setup(t);
  const { id, token, post } = seed('pause');
  clock.value += week;
  const stop = join(h.dataDir, 'KILL');
  writeFileSync(stop, '');
  assert.equal((await post('report', { txHash: hash })).status, 200);
  unlinkSync(stop);
  const pause = () => db.prepare('SELECT * FROM stop_suspensions WHERE operation_id = ?').get(id);
  const before = pause();
  assert.ok(before);
  await assert.rejects(purchases.protocolRecheck({ operationId: id, token, resumeSuspensionId: 'TEST' }), { code: 'not_found' });
  for (const route of ['protocol/recheck', 'auto/recheck']) {
    for (const body of [{ resume: true }, { resume: false }, { resumeSuspensionId: 'TEST' }, { resume: null }]) {
      for (const alternate of [false, true]) assert.deepEqual(await post(route, body, alternate), absent);
    }
    assert.deepEqual(pause(), before);
    for (const alternate of [false, true]) {
      const answer = await post(route, { txHash: hash }, alternate);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      assert.equal(answer.body.writesSuspended, true);
      assert.equal(answer.body.verification.outcome, 'unavailable');
      assert.deepEqual(pause(), before);
    }
  }
  assert.deepEqual(reads, Array(4).fill({ hash: undefined, attach: undefined, passive: true }));
  assert.equal(db.prepare('SELECT tx_hash FROM purchase_wallet_reports WHERE operation_id = ?').get(id).tx_hash, hash);
});

test('paid purchases accept no new wallet evidence on either side of expiry', async t => {
  const { db, seed, clock, reads } = await setup(t);
  const { post } = seed('paid', 'settled_verified', 'payment-evidenced');
  for (const jump of [0, week]) {
    clock.value += jump;
    for (const body of [{ txHash: hash }, { walletError: 'TEST' }]) {
      const answer = await post('report', body);
      assert.deepEqual([answer.status, answer.body.error], [400, 'invalid_report']);
    }
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM purchase_wallet_reports').get().n, 0);
  assert.deepEqual(reads, []);
});

for (const elapsed of [false, true]) {
  test('a settled ' + (elapsed ? 'elapsed' : 'live') + ' link recognizes reports in their saved form', async t => {
    const { h, db, ops, seed, clock, reads } = await setup(t);
    const { id, token, post } = seed('repeat');
    const recorder = createPurchaseReportRecorder({ db, ops, now: () => clock.value });
    const reports = [
      { txHash: hash, walletError: '' },
      { walletError: 'w'.repeat(199) + '😀end', walletErrorCode: 'outcome_unknown' },
      { txHash: hash, walletError: 'error\ud800' },
    ];
    for (const body of reports) recorder.record({ operationId: id, token, ...body });
    db.prepare("UPDATE operations SET status='settled_verified', state=json_set(state, '$.protocol.stage', 'payment-evidenced') WHERE id=?").run(id);
    if (elapsed) clock.value += week;
    const saved = () => db.prepare('SELECT * FROM purchase_wallet_reports WHERE operation_id=? ORDER BY seq').all(id);
    const before = saved();
    for (const body of [...reports, { txHash: hash }, { txHash: hash, walletError: 'error\ufffd' }]) {
      // Send the page's JSON, including escaped unpaired surrogates.
      const answer = await fetch(h.origin + '/portal/api/purchase/' + id + '/report', {
        method: 'POST', headers: { 'content-type': 'application/json', origin: h.origin }, body: JSON.stringify({ token, ...body }),
      });
      const result = await answer.json();
      assert.equal(answer.status, 200);
      assert.equal(result.walletReports.length, 3);
    }
    for (const change of [{ walletErrorCode: 'different' }, { walletError: 'error' }, { walletError: 1 }, { walletError: 'w'.repeat(200) + '\0' }]) {
      assert.equal((await post('report', { txHash: hash, ...change })).body.error, 'invalid_report');
    }
    assert.deepEqual(saved(), before);
    assert.deepEqual(reads, []);
  });
}

test('a late report reaches the client as it was sent, and its hash is then read back', async t => {
  const { seed, clock, reads, calls, ops, db } = await setup(t);
  const { id, token, post } = seed('evidence'), bodies = [{ txHash: hash, walletError: 'TEST' }, { txHash: hash }];
  clock.value += week;
  for (const body of bodies) {
    const answer = await post('report', body);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual([answer.body.linkReadbackOnly, answer.body.verification.outcome], [true, 'unavailable']);
  }
  assert.deepEqual(calls.map(({ name, args }) => [name, args.token, args.txHash, args.walletError]), bodies.map(body => ['reportWalletResult', token, hash, body.walletError]));
  assert.deepEqual(reads.map(read => [read.hash, read.attach]), Array(2).fill([hash, true]));
  assert.deepEqual(ops.history(id).filter(event => event.type === 'wallet_error').map(event => event.data.txHash), [hash]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM purchase_wallet_reports').get().n, 0, 'the client took both');
});

async function liveReport(t) {
  let saved;
  const world = await setup(t, false, options => createPortalRouter({ ...options, purchases: {
    ...options.purchases,
    async reportWalletResult(args) {
      saved = args;
      return { operation: options.purchases.portalOperation(args.operationId, args.token), verification: { outcome: 'unavailable' } };
    },
  } }));
  const { post } = world.seed('live', 'payment_handoff');
  const body = { txHash: hash, walletError: 'unknown', walletErrorCode: 'outcome_unknown' };
  const response = await post('report', body);
  assert.equal(response.status, 200);
  return { ...world, saved, body };
}

test('a live link passes the transaction hash and wallet error together', async t => {
  const { saved, body } = await liveReport(t);
  assert.deepEqual({ txHash: saved.txHash, walletError: saved.walletError, walletErrorCode: saved.walletErrorCode }, body);
});

test('a hash named in wallet error history keeps the payment uncertain and rules out cancellation', async t => {
  const { db, ops, saved, clock } = await liveReport(t);
  const { id } = await otherBuyer({ db, wallet: { address: '0x' + 'b'.repeat(64) }, now: () => clock.value, network: 'testnet' });
  const operation = { id, status: 'payment_uncertain' };
  const notSent = createPaymentNotSent({ db, hasPaymentGrant: () => true, signedLane: () => 'unsigned' });
  const unsent = () => notSent(operation, { operation, history: ops.history(id), coordinates: {}, protocol: { nativePayment: true } });
  const { payload_hash: payloadHash } = db.prepare('SELECT payload_hash FROM write_coordinates WHERE operation_id=?').get(id);
  const cancel = () => relayRecord(db, id, 'pay', { close: { payloadHash, nonceFence: 0 } });
  ops.record(id, 'wallet_error', { code: saved.walletErrorCode });
  assert.equal(unsent(), true);
  assert.equal(cancel().cause, 'lane_unsigned');
  ops.record(id, 'wallet_error', { txHash: saved.txHash });
  assert.equal(unsent(), false);
  assert.deepEqual(cancel(), { lane: 'unknown', cause: 'payment_evidence' });
});

test('a recovery hold keeps the report for the next recovery check', async t => {
  const { h, seed, clock, reads, calls } = await setup(t);
  const { id, post } = seed('recover');
  clock.value += week;
  await h.restart();
  assert.equal(h.app.services.switchOn.routeInputs.portal.restartCheck.isHeld(id), true, 'the restart holds the purchase');
  const answer = await post('report', { txHash: hash });
  assert.equal(answer.status, 200);
  assert.equal(answer.body.verification, null);
  assert.equal(answer.body.walletReports[0].txHash, hash);
  assert.deepEqual(calls, [], 'the client is not asked');
  assert.deepEqual(reads.filter(read => read.hash !== undefined), [], 'and no check gets the hash');
});

test('elapsed admission requires a canonical creation time before expiry', async t => {
  const { db, seed, clock, reads } = await setup(t);
  const { id, post } = seed('clock');
  clock.value += week;
  for (const at of ['invalid', '2000-01-01', new Date(clock.value).toISOString()]) {
    db.prepare('UPDATE operations SET created_at = ? WHERE id = ?').run(at, id);
    assert.deepEqual(await post('view'), absent);
    assert.deepEqual(await post('report', { txHash: hash }), absent);
  }
  assert.deepEqual(reads, []);
});

for (const [route, end] of [['report', 'payment_failed'], ['auto/recheck', 'payment_mismatch'], ['protocol/recheck', 'delivered']]) {
  test(route + ' answers with its saved final result for the collection window', async t => {
    const { seed, clock, changes, ops, db, reads, purchases, accountId } = await setup(t);
    const paid = end === 'delivered';
    const { id, post, token } = paid ? seed('final', 'settled_verified', 'payment-evidenced') : seed('final');
    clock.value += week;
    const before = purchases.portalOperation(id, token);
    changes.set(id, row => {
      if (paid) db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.stage', 'delivered') WHERE id = ?").run(id);
      else ops.transition(id, row.status, end);
      return { operation: ops.get(accountId, id), verification: { outcome: paid ? 'verified' : end } };
    });
    const answer = await post(route, route === 'report' ? { txHash: hash } : {});
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.status, paid ? 'settled_verified' : end);
    assert.equal(answer.body.verification.outcome, paid ? 'verified' : end);
    assert.equal(answer.body.linkClosed, true);
    assert.equal(answer.body.autoAdvance.requiresSignature, false);
    if (paid) assert.equal(answer.body.evidence.protocol.stage, end);
    for (const next of ['view', 'report']) assert.deepEqual(await post(next), absent);
    for (const next of ['auto/recheck', 'protocol/recheck']) {
      const repeat = await post(next);
      assert.deepEqual(repeat.body.verification, answer.body.verification);
      assert.deepEqual(repeat.body.evidence, answer.body.evidence);
    }
    clock.value += 30001;
    for (const next of ['auto/recheck', 'protocol/recheck']) assert.deepEqual(await post(next), absent);
    assert.throws(() => purchases.portalEvidence(before), { code: 'not_found' });
    assert.equal(reads.length, 1);
  });
}

test('a saved report awaiting delivery evidence remains readable with client admission', async t => {
  const { seed, clock, db } = await setup(t);
  const { id, post } = seed('ready', 'settled_verified', 'delivery-ready');
  const delivery = { status: 'delivery-ready', report: { title: 'TEST' }, evidenceHold: { status: 'pending' } };
  db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.delivery', json(?)) WHERE id = ?").run(JSON.stringify(delivery), id);
  clock.value += week;
  const view = await post('view');
  assert.equal(view.status, 200);
  assert.equal(view.body.linkReadbackOnly, true);
  assert.equal(view.body.evidence.protocol.delivery.report.title, 'TEST');
  assert.deepEqual(await post('withdraw-approval'), absent);
  assert.deepEqual(await post('protocol/recheck', { resume: true }), absent);
});

test('a final result still requires the buyer wallet and the saved outcome', async t => {
  for (const unlink of [false, true]) {
    const { seed, clock, changes, db, ops } = await setup(t);
    const { id, post } = seed('binding');
    clock.value += week;
    changes.set(id, row => {
      if (unlink) {
        ops.transition(id, row.status, 'payment_failed');
        db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet);
      }
      return { operation: { ...row, status: 'payment_failed' }, verification: { outcome: 'payment_failed' } };
    });
    assert.deepEqual(await post('auto/recheck'), absent);
  }
});

test('only the returned operation carries one final evidence read', async t => {
  const { seed, clock, changes, ops, purchases, accountId } = await setup(t);
  const { id, token } = seed('answer');
  clock.value += week;
  const initial = purchases.portalOperation(id, token);
  changes.set(id, row => ({
    operation: ops.transition(id, row.status, 'payment_failed'),
    verification: { outcome: 'execution_failed' },
  }));
  const result = await purchases.verifyDeal({ accountId, operationId: id });
  assert.equal(result.operation.status, 'payment_failed');
  for (const other of [initial, { ...result.operation }]) assert.throws(() => purchases.portalEvidence(other), { code: 'not_found' });
  assert.ok(purchases.portalEvidence(result.operation).protocol);
  assert.throws(() => purchases.portalEvidence(result.operation), { code: 'not_found' });
  assert.throws(() => purchases.status(accountId, id), { code: 'not_found' });
});

test('both rechecks can collect a saved outcome between polls', async t => {
  const { seed, clock, changes, ops, db, reads } = await setup(t);
  const { id, post } = seed('between');
  const other = seed('other');
  clock.value += week;
  const gate = Promise.withResolvers();
  changes.set(id, () => gate.promise);
  try {
    assert.equal((await post('protocol/recheck')).body.poll.pending, true);
    const operation = ops.transition(id, 'payment_uncertain', 'payment_failed');
    gate.resolve({ operation, verification: { outcome: 'execution_failed' } });
    for (const [route, body] of [['view'], ['report', { txHash: hash }], ['protocol/recheck', { resume: true }],
      ['protocol/recheck', { resumeSuspensionId: 'TEST' }], ['protocol/recheck', { token: other.token }]]) {
      assert.deepEqual(await post(route, body), absent);
    }
    const answer = await post('protocol/recheck');
    assert.equal(answer.status, 200);
    assert.deepEqual([answer.body.linkClosed, answer.body.status, answer.body.verification.outcome], [true, 'payment_failed', 'execution_failed']);
    assert.deepEqual(await post('protocol/recheck', { txHash: hash }), answer);
    assert.deepEqual(await post('auto/recheck'), answer);
    clock.value += 30001;
    assert.deepEqual(await post('protocol/recheck'), absent);
    assert.equal(reads.length, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM purchase_wallet_reports').get().n, 0);
  } finally { gate.resolve(); }
});

test('the poll timer can return a closing row while the check finishes', async t => {
  const { seed, changes, clock, ops } = await setup(t);
  const { id, post } = seed('timer');
  clock.value += week;
  const gate = Promise.withResolvers();
  changes.set(id, row => {
    ops.transition(id, row.status, 'payment_failed');
    return gate.promise;
  });
  try {
    const answer = await post('auto/recheck');
    assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.status], [200, true, 'payment_failed']);
  } finally { gate.resolve({ operation: ops.getByHandoff(id, ops.handoffTokenFor(id)) }); }
  assert.equal((await post('auto/recheck')).body.linkClosed, true);
  clock.value += 30001;
  assert.deepEqual(await post('auto/recheck'), absent);
});

test('a pending restart check returns the saved delivery and checks wallet ownership at collection', async t => {
  const gate = Promise.withResolvers();
  const { seed, clock, db, reads } = await setup(t, false, options => createPortalRouter({
    ...options, restartCheck: { ...options.restartCheck, recheck: () => gate.promise },
  }));
  const { id, post } = seed('restart', 'settled_verified', 'payment-evidenced');
  clock.value += week;
  try {
    assert.equal((await post('protocol/recheck')).body.poll.pending, true);
    db.prepare("UPDATE operations SET state=json_set(state, '$.protocol.stage', 'delivered') WHERE id=?").run(id);
    gate.resolve({ outcome: 'verified' });
    await new Promise(resolve => setImmediate(resolve));
    const owner = db.prepare('SELECT * FROM wallets WHERE address=?').get(wallet);
    db.prepare('DELETE FROM wallets WHERE address=?').run(wallet);
    assert.deepEqual(await post('protocol/recheck'), absent);
    db.prepare('INSERT INTO wallets VALUES (?,?,?,?,?)').run(...Object.values(owner));
    const answer = await post('protocol/recheck');
    assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.evidence?.protocol.stage], [200, true, 'delivered']);
    assert.deepEqual(reads, []);
  } finally { gate.resolve({ outcome: 'verified' }); }
});

test('checks after expiry join a pending live check, and once the server was stopped they use a read-only poll', async t => {
  const { h, seed, changes, clock, reads } = await setup(t);
  const { id, post } = seed('overlap');
  const gate = Promise.withResolvers();
  let first;
  changes.set(id, operation => {
    if (!first) { first = operation; return gate.promise; }
    return { operation, verification: { outcome: 'readback_only' } };
  });
  try {
    assert.equal((await post('auto/recheck', { txHash: hash })).body.poll.pending, true);
    clock.value += week;
    for (const route of ['auto/recheck', 'protocol/recheck']) {
      const { body } = await post(route, { txHash: hash });
      assert.deepEqual([body.poll.pending, body.linkReadbackOnly], [true, true], route);
    }
    assert.equal(reads.length, 1, 'both joined the pending check');
    // The stopped server still reads for the page's automatic check. The pause it leaves then keeps the other check to reading too.
    const stop = join(h.dataDir, 'KILL');
    writeFileSync(stop, '');
    for (const route of ['auto/recheck', 'protocol/recheck']) {
      if (route === 'protocol/recheck') unlinkSync(stop);
      const answer = await post(route, { txHash: hash });
      assert.equal(answer.body.verification?.outcome, 'readback_only', route);
      assert.equal(answer.body.linkReadbackOnly, true);
    }
    assert.deepEqual(reads.map(read => read.hash), [hash, undefined, undefined]);
  } finally { gate.resolve({ operation: first, verification: { outcome: 'unavailable' } }); }
});

test('the protocol read also checks resume eligibility when the approval window ends during admission', async t => {
  let calls = 0;
  const { seed, clock, reads, h } = await setup(t, false, options => createPortalRouter({
    ...options, purchases: { ...options.purchases, portalOperation(id, token) {
      if (++calls === 2) clock.value += week;
      return options.purchases.portalOperation(id, token);
    } },
  }));
  const { id, post } = seed('deadline');
  h.app.services.stopGuard.commitObservation({ operationId: id });
  assert.deepEqual(await post('protocol/recheck', { resume: true }), absent);
  assert.equal(calls, 2);
  assert.deepEqual(reads, []);
  assert.equal(h.app.services.stopGuard.isSuspended(id), true);
});

test('the automatic check uses only standalone transaction hashes', async t => {
  const { seed, reads } = await setup(t);
  const { post } = seed('standalone');
  for (const body of [{ txHash: hash, walletError: 'unknown' }, { txHash: hash }]) assert.equal((await post('auto/recheck', body)).status, 200);
  assert.deepEqual(reads.map(read => read.hash), [undefined, hash]);
});

test('the client facade checks the saved delivery before accepting any direct wallet report', async t => {
  const { seed, clock, purchases, ops, db, reads } = await setup(t);
  const { id, token } = seed('direct', 'settled_verified', 'payment-evidenced');
  clock.value += week;
  const before = ops.history(id);
  await assert.rejects(purchases.reportWalletResult({ operationId: id, token, txHash: hash }), { code: 'invalid_report' });
  assert.deepEqual(ops.history(id), before);
  assert.equal(db.prepare('SELECT count(*) AS n FROM purchase_wallet_reports').get().n, 0);
  assert.deepEqual(reads, []);
});

test('each closing result belongs to the original purchase, buyer, window and terms', () => {
  const now = () => Date.UTC(2030, 0, 10);
  const initial = { id: 'purchase', kind: 'purchase', accountId: 'buyer', status: 'payment_uncertain',
    terms: { buyer: { wallet }, price: { amount: '1' } }, termsHash: hash,
    createdAt: new Date(now() - week).toISOString(), handoffExpiresAt: new Date(now()).toISOString() };
  const final = { ...initial, status: 'payment_failed' };
  const check = (operation, saved = operation) => closingPurchase({
    initial, operation, now, token: 'test', ops: { getByHandoff: () => saved }, accounts: { walletOwner: () => saved.accountId },
  });
  assert.equal(check(final, structuredClone(final)), true);
  for (const change of [{ id: 'other' }, { kind: 'identity' }, { accountId: 'other' },
    { createdAt: new Date(now() - week - 1).toISOString() }, { handoffExpiresAt: new Date(now() - 1).toISOString() },
    { termsHash: 'cc'.repeat(32) }, { terms: { ...initial.terms, price: { amount: '2' } } }]) {
    assert.throws(() => check({ ...final, ...change }), { code: 'not_found' }, Object.keys(change)[0]);
  }
  assert.throws(() => check(final, { ...final, status: 'cancelled' }), { code: 'not_found' });
});

test('both page checks collect a pending payment report after closure', async t => {
  const { seed, changes, clock, ops, reads } = await setup(t, false, options => createPortalRouter({
    ...options, purchases: { ...options.purchases, portalEvidence(row) {
      return { ...options.purchases.portalEvidence(row), reportedTxHash: hash };
    } },
  }));
  const { id, post } = seed('reported', 'broadcast_reported');
  clock.value += week;
  const gate = Promise.withResolvers();
  changes.set(id, () => gate.promise);
  try {
    assert.equal((await post('report', { txHash: hash })).body.poll.pending, true);
    const joined = await post('auto/recheck');
    assert.equal(joined.body.poll.pending, true);
    assert.equal(reads.length, 1);
    const operation = ops.transition(id, 'broadcast_reported', 'payment_mismatch');
    gate.resolve({ operation, verification: { outcome: 'payment_mismatch' } });
    assert.deepEqual(await post('report', { txHash: hash }), absent);
    const answer = await post('auto/recheck');
    assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.verification?.outcome], [200, true, 'payment_mismatch']);
    assert.deepEqual(await post('auto/recheck'), answer);
    assert.deepEqual(await post('protocol/recheck'), answer);
    clock.value += 30001;
    assert.deepEqual(await post('auto/recheck'), absent);
    assert.equal(reads.length, 1);
  } finally { gate.resolve(); }
});

test('a later saved result takes precedence over a pending check of the open payment', async t => {
  const { seed, changes, clock, ops, reads } = await setup(t);
  const { id, post, token } = seed('later');
  clock.value += week;
  const gate = Promise.withResolvers();
  changes.set(id, () => gate.promise);
  try {
    assert.equal((await post('auto/recheck')).body.poll.pending, true);
    gate.resolve({ operation: ops.getByHandoff(id, token), verification: { outcome: 'unavailable' } });
    await new Promise(resolve => setImmediate(resolve));
    ops.transition(id, 'payment_uncertain', 'payment_failed');
    const answer = await post('auto/recheck');
    assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.status, answer.body.verification], [200, true, 'payment_failed', null]);
    assert.deepEqual(await post('auto/recheck'), answer);
    assert.deepEqual(await post('protocol/recheck'), answer);
    clock.value += 30001;
    assert.deepEqual(await post('auto/recheck'), absent);
    assert.equal(reads.length, 1);
  } finally { gate.resolve(); }
});

async function closedCheck(t, body = {}) {
  const world = await setup(t);
  const { seed, changes, clock, ops } = world;
  const { id, post } = seed('collection');
  clock.value += week;
  changes.set(id, row => ({
    operation: ops.transition(id, row.status, 'payment_failed'), verification: { outcome: 'execution_failed' },
  }));
  const answer = await post('auto/recheck', body);
  assert.equal(answer.body.linkClosed, true);
  return { ...world, post, answer };
}

test('a repeated read returns the same final answer without work or writes', async t => {
  const { db, reads, post, answer } = await closedCheck(t);
  const writes = db.prepare('SELECT total_changes() AS n');
  const before = writes.get();
  assert.deepEqual(await post('auto/recheck'), answer);
  assert.deepEqual(writes.get(), before);
  assert.equal(reads.length, 1);
});

test('a page may omit its transaction hash on the next check', async t => {
  const { post, answer, reads } = await closedCheck(t, { txHash: hash });
  assert.deepEqual(await post('auto/recheck'), answer);
  assert.equal(reads.length, 1);
});

test('an elapsed link joins a passive check begun during approval', async t => {
  const { h, seed, changes, clock, ops, reads } = await setup(t);
  const { id, post } = seed('join');
  const gate = Promise.withResolvers();
  changes.set(id, () => gate.promise);
  const stop = join(h.dataDir, 'KILL');
  writeFileSync(stop, '');
  try {
    assert.equal((await post('auto/recheck')).body.poll.pending, true);
    unlinkSync(stop);
    clock.value += week;
    assert.equal((await post('protocol/recheck')).body.poll.pending, true);
    const operation = ops.transition(id, 'payment_uncertain', 'payment_failed');
    gate.resolve({ operation, verification: { outcome: 'execution_failed' } });
    const answer = await post('auto/recheck');
    // The live reader checks admission again after the link has closed.
    assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.status, answer.body.verification], [200, true, 'payment_failed', null]);
    assert.deepEqual(await post('protocol/recheck'), answer);
    assert.deepEqual(reads, [{ hash: undefined, attach: undefined, passive: true }]);
  } finally { gate.resolve(); }
});

test('a closing report that waits for verification leaves its result for the page', async t => {
  const checking = Promise.withResolvers(), gate = Promise.withResolvers();
  const { seed, changes, clock, ops, reads, calls, db } = await setup(t, false, options => createPortalRouter({
    ...options, purchases: { ...options.purchases, portalEvidence(row) {
      checking.resolve();
      return options.purchases.portalEvidence(row);
    } },
  }));
  const { id, post } = seed('waiting');
  clock.value += week;
  changes.set(id, () => gate.promise);
  const report = post('report', { txHash: hash });
  try {
    assert.equal(await Promise.race([checking.promise, report]), undefined);
    const operation = ops.transition(id, 'payment_uncertain', 'payment_failed');
    gate.resolve({ operation, verification: { outcome: 'execution_failed' } });
    const first = await report;
    assert.equal(first.body.linkClosed, true);
    const next = await post('auto/recheck');
    assert.equal(next.body.linkClosed, true);
    assert.deepEqual(next.body.verification, first.body.verification);
    assert.deepEqual(reads.map(read => read.hash), [hash]);
    assert.deepEqual(calls.map(({ name }) => name), ['reportWalletResult']);
    assert.equal(db.prepare('SELECT count(*) AS n FROM purchase_wallet_reports').get().n, 0, 'the client took the report');
  } finally { gate.resolve(); await report; }
});

test('a check ending in an error returns the saved final payment', async t => {
  const { seed, changes, clock, ops, reads } = await setup(t);
  const { id, post } = seed('finished');
  clock.value += week;
  changes.set(id, row => {
    ops.transition(id, row.status, 'payment_failed');
    throw new OperationError('unavailable', 'check unavailable');
  });
  const answer = await post('auto/recheck');
  assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.status, answer.body.verification], [200, true, 'payment_failed', null]);
  assert.deepEqual(await post('protocol/recheck'), answer);
  assert.equal(reads.length, 1);
});

test('a kept result requires the original wallet to remain linked', async t => {
  const { post, db, answer } = await closedCheck(t);
  const replace = db.prepare('UPDATE wallets SET address=? WHERE address=?');
  const other = '0x' + 'b'.repeat(64);
  replace.run(other, wallet);
  assert.deepEqual(await post('auto/recheck'), absent);
  replace.run(wallet, other);
  assert.deepEqual(await post('auto/recheck'), answer);
});

test('a token for another purchase cannot collect the kept result', async t => {
  const { post, seed, answer } = await closedCheck(t);
  assert.deepEqual(await post('auto/recheck', { token: seed('another').token }), absent);
  assert.deepEqual(await post('auto/recheck'), answer);
});

test('the closing answer expires on the original schedule across repeated reads', async t => {
  const { post, clock, answer, reads } = await closedCheck(t);
  clock.value += 29999;
  assert.deepEqual(await post('auto/recheck'), answer);
  clock.value += 2;
  assert.deepEqual(await post('auto/recheck'), absent);
  assert.equal(reads.length, 1);
});

test('a settled payment recognizes its saved hash alone on both sides of expiry', async t => {
  const { h, db, seed, clock, ops, reads } = await setup(t);
  const { id, token, post } = seed('paid-hash', 'settled_verified', 'payment-evidenced');
  const { terms } = ops.getByHandoff(id, token);
  const { coordinates } = h.app.services;
  coordinates.save({ operationId: id, kind: 'dem-transfer', network: terms.network, from: wallet, nonceFence: 6,
    expectedNonce: 7, target: terms.seller.payee, amountOs: terms.price.amountOs, payload: {} });
  assert.equal(coordinates.reportHash(id, hash), true);
  const writes = db.prepare('SELECT total_changes() AS n');
  const before = writes.get();
  for (const jump of [0, week]) {
    clock.value += jump;
    const answer = await post('report', { txHash: hash });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.walletReports, []);
    assert.equal(answer.body.status, 'settled_verified');
    for (const body of [{ txHash: 'cd'.repeat(32) }, { txHash: hash, walletError: 'unknown' },
      { txHash: hash, walletErrorCode: 'outcome_unknown' }, { txHash: hash, walletError: 1 }, {}]) {
      assert.equal((await post('report', body)).body.error, 'invalid_report');
    }
  }
  assert.deepEqual(writes.get(), before);
  assert.deepEqual(reads, []);
});

test('a live mixed report can return pending as soon as the payment hash is saved', async t => {
  const gate = Promise.withResolvers(), reports = [];
  const { seed, reads } = await setup(t, false, options => createPortalRouter({
    ...options, purchases: {
      ...options.purchases,
      portalEvidence: row => ({ ...options.purchases.portalEvidence(row), reportedTxHash: hash }),
      async reportWalletResult(args) {
        reports.push(args);
        await gate.promise;
        return { operation: options.purchases.portalOperation(args.operationId, args.token), verification: { outcome: 'unavailable' } };
      },
    },
  }));
  const { post } = seed('mixed-poll', 'payment_handoff');
  const timeout = setTimeout(gate.resolve, 5000);
  try {
    const answer = await post('report', { txHash: hash, walletError: 'unknown' });
    assert.equal(answer.body.poll?.pending, true);
    assert.deepEqual(reports.map(({ txHash, walletError }) => [txHash, walletError]), [[hash, 'unknown']]);
    assert.deepEqual(reads, []);
  } finally { clearTimeout(timeout); gate.resolve(); }
});

test('a failed pending check leaves the saved final payment available to both rechecks', async t => {
  const { seed, changes, clock, ops, reads } = await setup(t);
  const { id, post } = seed('pending-error');
  clock.value += week;
  const gate = Promise.withResolvers();
  changes.set(id, () => gate.promise);
  try {
    assert.equal((await post('auto/recheck')).body.poll.pending, true);
    ops.transition(id, 'payment_uncertain', 'payment_failed');
    gate.reject(new OperationError('unavailable', 'check unavailable'));
    await new Promise(resolve => setImmediate(resolve));
    const answer = await post('protocol/recheck');
    assert.deepEqual([answer.status, answer.body.linkClosed, answer.body.status, answer.body.verification], [200, true, 'payment_failed', null]);
    assert.deepEqual(await post('auto/recheck'), answer);
    assert.equal(reads.length, 1);
  } finally { gate.resolve(); }
});
