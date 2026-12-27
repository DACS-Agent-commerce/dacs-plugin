// The passive check reads the purchase and the wallet binding without advancing either.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { openDatabase } from '../src/store/database.mjs';
import { createPortalRouter } from '../src/portal/routes.mjs';

const wallet = '0x' + '1'.repeat(64), accountId = 'TEST-account', id = 'TEST-purchase';
const future = new Date(Date.now() + 120_000).toISOString(), past = new Date(0).toISOString();
const binding = { id, wallet, termsHash: 'TEST-terms', contentHash: 'TEST-listing' };
const agreement = { ...binding, agreementHash: 'TEST-plan', agreementMessage: 'TEST-message' };
const draft = { terms: { deadline: Date.parse(future) } };

async function portal(t) {
  const db = openDatabase(':memory:');
  t.after(() => db.close());
  const state = { generation: 'first', calls: [], operation: {
    id, accountId, termsHash: binding.termsHash, status: 'agreement_pending', handoffExpiresAt: future, expiresAt: future,
    terms: { buyer: { wallet }, seller: { claim: 'TEST' }, listing: { contentHash: binding.contentHash }, approvalExpiresAt: future },
    state: { protocol: { stage: 'agreement-signing', planned: { draft, plan: { agreementHash: agreement.agreementHash }, agreementMessage: agreement.agreementMessage } } },
  } };
  const purchases = {
    portalOperation(operationId, token) {
      assert.deepEqual([operationId, token], [id, 'TEST-token']);
      return state.operation;
    },
    status: () => ({ operation: state.operation }),
  };
  const store = { prepare: sql => sql.startsWith('SELECT * FROM purchase_session_recovery')
    ? { get: () => ({ wallet, account_id: accountId, binding_generation: 'first' }) } : db.prepare(sql) };
  const accounts = { walletOwner: () => accountId, walletLinkGeneration: () => state.generation };
  const startIntents = { mount() {}, check(op, token, intent, open) {
    assert.deepEqual([op, token, intent], [id, 'TEST-token', 'TEST-start']);
    open();
  } };
  const router = createPortalRouter({ config: {}, purchases, accounts, startIntents, db: store,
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

test('the Agreement check matches the current purchase, plan, step, deadlines and wallet link', async t => {
  const w = await portal(t), initial = w.operation;
  for (const body of [{ agreement }, { intent: 'TEST-start', agreement: { ...binding, draft } }]) {
    const ready = { status: 200, id, ready: true };
    assert.deepEqual(await w.post(body), ready);
    for (const change of [
      op => { op.id = 'other'; }, op => { op.termsHash = 'other'; }, op => { op.terms.listing.contentHash = 'other'; },
      op => { op.terms.buyer.wallet = 'other'; }, op => { op.expiresAt = past; }, op => { op.handoffExpiresAt = past; },
      op => { op.state.protocol.stage = 'identity'; }, op => { op.state.protocol.signatures = {}; },
      op => { op.state.protocol.planned.draft.terms.deadline = 1; }, op => { op.state.protocol.sellerSuspension = {}; },
      op => { op.state.protocol.planned = null; }, op => { op.status = 'cancelled'; },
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
  for (const change of [{ agreementHash: 'other' }, { agreementMessage: 'other' }, { anchorMessage: 'other' }]) {
    assert.equal((await w.post({ agreement: { ...agreement, ...change } })).error, 'invalid_state');
  }
  assert.equal((await w.post({ intent: 'TEST-start', agreement: { ...binding, draft: { ...draft, other: true } } })).error, 'invalid_state');
});
