// The passive check reads the purchase and the wallet binding without advancing either.
import { requestFor, signingProtocol } from './helpers/saved-agreement.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createStopGuard } from '../src/stop-guard.mjs';
import { OperationError } from '../src/operations.mjs';
import { openDatabase } from '../src/store/database.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';

const wallet = '0x' + '1'.repeat(64), accountId = 'TEST-account', id = 'TEST-purchase';
const future = new Date(Date.now() + 120_000).toISOString(), past = new Date(0).toISOString();
const binding = { id, wallet, termsHash: 'TEST-terms', contentHash: 'TEST-listing' };
const signing = signingProtocol({ generatedAt: Date.parse(future) - 3_600_000 });
const { draft } = signing.planned;
const agreement = { ...binding, ...requestFor(signing.planned), revision: signing.revision };

async function portal(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const state = { generation: 'first', calls: [], operation: {
    id, accountId, termsHash: binding.termsHash, status: 'agreement_pending', handoffExpiresAt: future, expiresAt: future,
    terms: { protocol: { jobId: draft.jobId }, buyer: { wallet }, seller: { claim: 'TEST' }, listing: { contentHash: binding.contentHash }, approvalExpiresAt: future },
    state: { protocol: structuredClone(signing) },
  } };
  const purchases = {
    agreementPlan() { state.calls.push('agreement/plan'); throw new OperationError('invalid_state', 'TEST client'); },
    completionCountersign() { state.calls.push('completion/countersign'); throw new OperationError('invalid_state', 'TEST client'); },
    agreementSubmit() { state.calls.push('agreement/sign'); throw new OperationError('invalid_state', 'TEST client'); },
    approve() { state.calls.push('approve'); throw new OperationError('invalid_state', 'TEST client'); },
    portalOperation(operationId, token) {
      assert.deepEqual([operationId, token], [id, 'TEST-token']);
      return state.operation;
    },
    status: () => ({ operation: state.operation }),
  };
  const store = { prepare: sql => sql.startsWith('SELECT * FROM write_coordinates') ? { get: () => state.payment }
    : sql.startsWith('SELECT * FROM purchase_session_recovery')
    ? { get: () => ({ wallet, account_id: accountId, binding_generation: 'first' }) } : db.prepare(sql) };
  const accounts = { walletOwner: () => accountId, walletLinkGeneration: () => state.generation };
  const startIntents = { mount() {}, admit: () => state.operation, get: () => state.record, check(op, token, intent, open) {
    assert.deepEqual([op, token, intent], [id, 'TEST-token', 'TEST-start']);
    open();
  } };
  const dataDir = mkdtempSync(join(tmpdir(), 'portal-check-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const stopGuard = createStopGuard({ db, dataDir, stopped: () => false });
  const router = createPortalRouter({ config: {}, purchases, accounts, startIntents, db: store, stopGuard, createDelivery: { forOperation: () => state.delivery },
    timeline: { record() {} }, logger: { error() {}, info() {}, debug() {} } });
  const server = http.createServer(express().use(router));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  state.post = async (body, route = 'wallet-check') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/${id}/${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'TEST-token', ...body }),
    });
    return { status: res.status, ...await res.json() };
  };
  state.db = db;
  return state;
}

test('a pause saved after the last check stays saved through both signature submissions', async t => {
  const w = await portal(t);
  const pause = w.db.prepare('INSERT INTO stop_suspensions VALUES (?, ?, ?, ?)');
  const saved = () => w.db.prepare('SELECT * FROM stop_suspensions').all();
  for (const [route, body] of [['agreement/sign', { agreementSignature: 'TEST' }], ['approve', { challengeId: 'TEST', signature: 'TEST' }]]) {
    const request = route === 'approve' ? { approval: { ...binding, challengeId: 'TEST', message: 'TEST', expiresAt: future } } : { agreement };
    if (route === 'approve') {
      w.operation.status = 'awaiting_approval';
      const data = JSON.stringify({ account: accountId, address: wallet, operation: id, 'terms-hash': binding.termsHash });
      w.db.prepare("INSERT INTO challenges VALUES ('TEST','TEST','approve-purchase',?,?,'TEST',?,?,NULL,NULL)").run(accountId, data, past, future);
    }
    assert.equal((await w.post(request)).ready, true);
    pause.run(id, past, 'stopped', 'TEST');
    const before = saved();
    assert.equal((await w.post(request)).error, 'writes_suspended');
    const refused = await w.post(body, route);
    assert.equal(refused.error, 'writes_suspended', JSON.stringify(refused));
    assert.deepEqual(w.calls, []);
    assert.deepEqual(saved(), before);
    w.db.prepare('DELETE FROM stop_suspensions WHERE operation_id = ?').run(id);
    w.operation.state.protocol.sellerSuspension = { id: 'TEST' };
    assert.equal((await w.post(body, route)).error, 'seller_suspended');
    assert.deepEqual(w.calls, []);
    delete w.operation.state.protocol.sellerSuspension;
    assert.equal((await w.post(body, route)).error, 'invalid_state');
    assert.deepEqual(w.calls.splice(0), [route]);
  }
});

test('the Agreement check matches the current purchase, plan, step, deadlines and wallet link', async t => {
  const w = await portal(t), initial = w.operation;
  for (const body of [{ agreement }, { intent: 'TEST-start', agreement: { ...binding, agreementHash: agreement.agreementHash, draft } }]) {
    const ready = { status: 200, id, ready: true };
    assert.deepEqual(await w.post(body), ready);
    for (const change of [
      op => { op.id = 'other'; }, op => { op.termsHash = 'other'; }, op => { op.terms.listing.contentHash = 'other'; },
      op => { op.terms.buyer.wallet = 'other'; }, op => { op.expiresAt = past; }, op => { op.handoffExpiresAt = past; },
      op => { op.state.protocol.stage = 'identity'; }, op => { op.state.protocol.signatures = {}; },
      op => { op.state.protocol.planned.draft.terms.deadline = 1; }, op => { op.state.protocol.sellerSuspension = {}; },
      op => { op.state.protocol.planned.plan.agreementHash = 'other'; }, op => { op.state.protocol.planned = null; }, op => { op.status = 'cancelled'; },
    ]) {
      w.operation = structuredClone(initial);
      change(w.operation);
      const before = structuredClone(w.operation), reply = await w.post(body);
      assert.equal(reply.ready, undefined, String(change));
      assert.ok(reply.status >= 400 && reply.status < 500, JSON.stringify(reply));
      assert.deepEqual(w.operation, before);
    }
    w.operation = initial;
    w.generation = 'second';
    assert.equal((await w.post(body)).error, 'recovery_held');
    w.generation = 'first';
    assert.deepEqual(await w.post(body), ready);
  }
  for (const change of [{ revision: undefined }, { revision: signing.revision + 1 }, { agreementHash: 'other' }, { agreementMessage: 'other' }, { anchorMessage: 'other' }]) {
    assert.equal((await w.post({ agreement: { ...agreement, ...change } })).error, 'invalid_state');
  }
  assert.equal((await w.post({ intent: 'TEST-start', agreement: { ...binding, agreementHash: agreement.agreementHash, draft: { ...draft, other: true } } })).error, 'invalid_state');
});

test('approval reads the latest matching unused challenge and leaves it and the purchase unchanged', async t => {
  const w = await portal(t), op = w.operation;
  op.status = 'awaiting_approval';
  op.state.protocol = { stage: 'agreement-anchored' };
  const approval = { ...binding, challengeId: 'TEST-challenge', message: 'TEST-terms-message', expiresAt: future };
  const signed = { address: wallet, operation: id, account: accountId, 'terms-hash': op.termsHash };
  const issue = (key, saved) => w.db.prepare(`INSERT INTO challenges (id, nonce, purpose, account_id, binding, message, issued_at, expires_at)
    VALUES (?, ?, 'approve-purchase', ?, ?, ?, ?, ?)`).run(key, key, accountId, JSON.stringify(saved), approval.message, past, future);
  issue(approval.challengeId, signed);
  issue('TEST-different', { ...signed, operation: 'other' });
  const ready = { status: 200, id, ready: true };
  const check = () => w.post({ approval });
  assert.deepEqual(await check(), ready);
  const rows = () => w.db.prepare('SELECT * FROM challenges').all();
  const before = rows(), original = structuredClone(op);
  for (const change of [{ message: 'other' }, { termsHash: 'other' }, { challengeId: 'TEST-different' }, { expiresAt: past }, { wallet: 'other' }]) {
    assert.equal((await w.post({ approval: { ...approval, ...change } })).error, 'invalid_state');
  }
  w.generation = 'second';
  assert.equal((await check()).error, 'recovery_held');
  w.generation = 'first';
  op.state.protocol.sellerSuspension = {};
  assert.equal((await check()).error, 'seller_suspended');
  delete op.state.protocol.sellerSuspension;
  assert.deepEqual(rows(), before);
  assert.deepEqual(op, original);
  w.db.prepare('UPDATE challenges SET consumed_at = ? WHERE id = ?').run(past, approval.challengeId);
  assert.equal((await check()).error, 'invalid_state');
  w.db.prepare('UPDATE challenges SET consumed_at = NULL, expires_at = ? WHERE id = ?').run(past, approval.challengeId);
  assert.equal((await w.post({ approval: { ...approval, expiresAt: past } })).error, 'invalid_state');
  w.db.prepare('UPDATE challenges SET expires_at = ? WHERE id = ?').run(future, approval.challengeId);
  assert.deepEqual(await check(), ready);
  issue('TEST-replacement', signed);
  assert.equal((await check()).error, 'invalid_state');
  assert.deepEqual(await w.post({ approval: { ...approval, challengeId: 'TEST-replacement' } }), ready);
});

test('the passive Start read binds the seller message, active step and current wallet', async t => {
  const w = await portal(t), intent = 'TEST-start', message = 'TEST-seller';
  for (const [step, stage, fields] of [
    ['begin', 'begin', { sessionBegin: { buyerProofMessage: message, scope: { expiresAt: Date.parse(future) } } }],
    ['delegation', 'delegation', { delegationMessage: message, sessionDelegation: { payload: { expiresAt: Date.parse(future) } } }],
    ['identity', 'presentation', { challengeScope: { generatedAt: 1 }, identity: { message, bundle: { sessionNonce: 'TEST' } }, challenge: { sessionNonce: 'TEST', expiresAt: Date.parse(future) } }],
  ]) {
    w.operation.state.protocol = { stage: 'identity', ...fields };
    w.record = { stage, id: intent, wallet };
    const scope = step === 'identity' ? { ...fields.challenge, generatedAt: fields.challengeScope.generatedAt } : {};
    const check = changes => w.post({ intent, signature: { ...binding, step, message, ...scope, ...changes } });
    if (step === 'identity') {
      for (const change of [{ expiresAt: scope.expiresAt + 1 }, { sessionNonce: 'other' }, { generatedAt: 2 }]) {
        assert.equal((await check(change)).error, 'invalid_state');
      }
    }
    assert.deepEqual(await check(), { status: 200, id, ready: true });
    for (const change of [{ message: 'other' }, { termsHash: 'other' }, { step: 'other' }]) assert.equal((await check(change)).error, 'invalid_state');
    w.generation = 'second';
    assert.equal((await check()).error, 'recovery_held');
    w.generation = 'first';
    w.record.stage = 'sign';
    assert.equal((await check()).error, 'invalid_state');
  }
  assert.deepEqual(w.calls, []);
});

test('the order signature read follows the current delivery and latest challenge', async t => {
  const w = await portal(t), intent = 'TEST-start', message = 'TEST-claim', challengeId = 'TEST-challenge';
  w.operation.state.protocol.signatures = { agreement: 'TEST' };
  w.record = { stage: 'sign', id: intent, wallet, expiresAt: Date.parse(future) };
  w.delivery = { id: 'TEST-order', state: 'issued', requestHash: 'TEST-request' };
  const signed = { address: wallet, operation: id, account: accountId, start: intent, 'terms-hash': binding.termsHash,
    'agreement-hash': agreement.agreementHash, delivery: w.delivery.id, 'request-hash': w.delivery.requestHash, 'delivery-expires': String(Date.parse(future)) };
  const issue = key => w.db.prepare(`INSERT INTO challenges (id, nonce, purpose, account_id, binding, message, issued_at, expires_at)
    VALUES (?, ?, 'agreement-create-claim', ?, ?, ?, ?, ?)`).run(key, key, accountId, JSON.stringify(signed), message, past, future);
  issue(challengeId);
  const check = changes => w.post({ intent, signature: { ...binding, step: 'createClaim', message, challengeId, expiresAt: future,
    agreementHash: agreement.agreementHash, ...changes } });
  assert.deepEqual(await check(), { status: 200, id, ready: true });
  for (const change of [{ message: 'other' }, { agreementHash: 'other' }, { challengeId: 'other' }]) assert.equal((await check(change)).error, 'invalid_state');
  w.delivery.requestHash = 'other';
  assert.equal((await check()).error, 'invalid_state');
  w.delivery.requestHash = signed['request-hash'];
  issue('TEST-newer');
  assert.equal((await check()).error, 'invalid_state');
  assert.deepEqual(w.calls, []);
});

test('step-by-step checks follow the saved presentation, seller authorization and browser session', async t => {
  const w = await portal(t), op = w.operation, plan = op.state.protocol;
  const check = (step, message) => w.post({ signature: { ...binding, step, message } });
  op.state.protocol = { stage: 'identity', identity: { message: 'presentation' },
    delegationMessage: 'authorization', sessionDelegation: { payload: { expiresAt: Date.parse(future) } } };
  for (const [step, message] of [['identity', 'presentation'], ['delegation', 'authorization']]) {
    assert.equal((await check(step, message)).ready, true);
    assert.equal((await check(step, 'other')).error, 'invalid_state');
    w.generation = 'second';
    assert.equal((await check(step, message)).error, 'recovery_held');
    w.generation = 'first';
  }
  op.state.protocol = plan;
  assert.equal((await check('identity', 'presentation')).error, 'invalid_state');
  const scope = { account: accountId, address: wallet, operation: id, 'terms-hash': op.termsHash, 'agreement-hash': agreement.agreementHash };
  w.db.prepare(`INSERT INTO challenges (id, nonce, purpose, account_id, binding, message, issued_at, expires_at)
    VALUES (?, ?, 'offline-agreement-browser-session', ?, ?, ?, ?, ?)`).run('TEST-session', 'TEST', accountId, JSON.stringify(scope), 'session', past, future);
  assert.equal((await check('brokerSession', 'session')).ready, true);
  assert.equal((await check('brokerSession', 'other')).error, 'invalid_state');
  assert.equal((await check('bundle', 'other')).error, 'invalid_state');
  assert.deepEqual(w.calls, []);
});

test('the order check follows the claimed request until retirement', async t => {
  const w = await portal(t), intent = 'TEST-start';
  w.operation.state.protocol.signatures = { agreement: 'TEST' };
  w.record = { stage: 'sign', id: intent, wallet };
  w.delivery = { id: 'TEST-order', state: 'claimed', requestHash: 'TEST-request', retirement: null };
  const check = changes => w.post({ intent, signature: { ...binding, step: 'agreementCreate', agreementHash: agreement.agreementHash,
    deliveryId: 'TEST-order', requestHash: 'TEST-request', ...changes } });
  assert.equal((await check()).ready, true);
  for (const change of [{ requestHash: 'other' }, { agreementHash: 'other' }, { deliveryId: 'other' }]) assert.equal((await check(change)).error, 'invalid_state');
  w.delivery.retirement = 'retired';
  assert.equal((await check()).error, 'invalid_state');
  assert.deepEqual(w.calls, []);
});

test('the payment check compares the stored handoff and reports no result', async t => {
  const w = await portal(t), payload = { content: { nonce: 3 } };
  w.operation.status = 'payment_handoff';
  w.operation.state.protocol = { agreement: { artifact: { terms: { deadline: Date.parse(future) } } } };
  const saved = { operation_id: id, kind: 'dem-transfer', from_address: wallet, payload: JSON.stringify(payload),
    payload_hash: createHash('sha256').update(JSON.stringify(payload)).digest('hex') };
  w.payment = saved;
  const check = () => w.post({ signature: { ...binding, step: 'payment', payload } });
  assert.equal((await check()).ready, true);
  for (const change of [{ payload_hash: 'other' }, { payload: '{}' }, { from_address: 'other' }, { reported_tx_hash: 'TEST' }]) {
    w.payment = { ...saved, ...change };
    assert.equal((await check()).error, 'invalid_state');
  }
  w.payment = saved;
  w.generation = 'second';
  assert.equal((await check()).error, 'recovery_held');
  assert.deepEqual(w.calls, []);
});

test('signed plans and counter-signatures keep saved pauses until an explicit resume', async t => {
  const w = await portal(t);
  for (const [route, body] of [['agreement/plan', { signature: 'TEST' }], ['completion/countersign', { bundleSignature: 'TEST', anchorSignature: 'TEST' }]]) {
    w.db.prepare('INSERT INTO stop_suspensions VALUES (?, ?, ?, ?)').run(id, past, 'stopped', 'TEST');
    const saved = () => w.db.prepare('SELECT * FROM stop_suspensions').all();
    const before = saved();
    assert.equal((await w.post(body, route)).error, 'writes_suspended');
    assert.deepEqual(w.calls, []);
    assert.deepEqual(saved(), before);
    w.db.prepare('DELETE FROM stop_suspensions WHERE operation_id = ?').run(id);
    w.operation.state.protocol.sellerSuspension = { id: 'TEST' };
    assert.equal((await w.post(body, route)).error, 'seller_suspended');
    assert.deepEqual(w.calls, []);
    delete w.operation.state.protocol.sellerSuspension;
    assert.equal((await w.post(body, route)).error, 'invalid_state');
    assert.deepEqual(w.calls.splice(0), [route]);
  }
});

test('the Start record check follows the purchase wallet link', async t => {
  const w = await portal(t);
  assert.equal((await w.post({ intent: 'TEST-start' })).ready, true);
  w.generation = 'next';
  assert.equal((await w.post({ intent: 'TEST-start' })).error, 'recovery_held');
});
