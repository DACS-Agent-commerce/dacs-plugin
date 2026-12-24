// A CREATE transaction already admitted as signed before approval withdrawal may finish confirming and broadcasting once
// for that exact hash under its existing grant, while no new signature, grant, pass or payment is allowed and readback stays open.
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { canonicalize } from '@kynesyslabs/dacs';
import * as clientNamespace from '@kynesyslabs/dacs-client';

const { createApprovalWithdrawal } = await import('../src/sdk/approval-withdrawal.mjs');
const { createAgreementCreateDelivery } = await import('../src/portal/agreement-create-delivery.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createSignedRelayAdmission } = await import('../src/wallet/signed-relay-admission.mjs');
const { RelayAccessError, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { signedHistory } = await import('./helpers/create-delivery-world.mjs');
const { PUBLIC_ORIGIN, recordingLogger } = await import('./helpers/relay-world.mjs');
const { createFlow, fee, finish, lane, readCreate, signedWorld } = await import('./helpers/signed-relay-world.mjs');

const EXPECTED_NOTE = 'The order record may still be written and cost its network fee; no payment follows.';
const count = (db, table, where = '1') => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n;
async function withdrawViaRoute(t, s) {
  const { w } = s;
  const server = http.createServer(express().use(createPortalRouter({
    config: { publicOrigin: PUBLIC_ORIGIN }, db: w.db, purchases: w.purchases, logger: recordingLogger(),
    relayAccess: w.relayAccess, createDelivery: w.delivery, timeline: { record() {} },
    nativeTransportFor: async () => { throw new RelayAccessError(); }, nativeProfile: {},
    signedAdmission: w.admission, signedTransport: w.nativeTransport, now: s.clock.now,
  })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const res = await fetch(`http://127.0.0.1:${server.address().port}/portal/api/purchase/purchase/withdraw-approval`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'purchase' }),
  });
  return { status: res.status, body: await res.json() };
}
const passBody = (w, hash) => {
  const start = { ...w.starts.current('purchase'), recovery: true }, get = w.starts.get;
  w.starts.get = id => (id === start.id ? start : get(id));
  w.starts.current = () => start;
  return { token: 'purchase', start: start.id, hash, history: signedHistory };
};

test('withdrawal directly before saved signed refuses bind; directly after bind refuses signature; directly after lease finishes exact tx once', async (t) => {
  await t.test('directly before saved signed: bind is refused and withdrawal answer has no signed-create note', async (t) => {
    const s = await signedWorld(t), f = await createFlow(s);
    assert.equal(s.w.db.prepare('SELECT lane_stage FROM signed_relay_grants').get().lane_stage, 'unsigned');
    const withdrawn = await withdrawViaRoute(t, s);
    assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true }]);
    assert.equal((await f.steps.bind()).status, 403);
    assert.deepEqual([s.w.db.prepare('SELECT lane_stage FROM signed_relay_grants').get().lane_stage, s.node.confirms.length, s.node.broadcasts.length], ['unsigned', 0, 0]);
  });

  await t.test('directly after bind (before signature): withdrawal names the signed-create note and refuses signature', async (t) => {
    const s = await signedWorld(t), f = await createFlow(s);
    const bound = await f.steps.bind();
    assert.equal(bound.status, 200);
    assert.equal(s.w.db.prepare('SELECT lane_stage FROM signed_relay_grants').get().lane_stage, 'signed');
    const withdrawn = await withdrawViaRoute(t, s);
    assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true, note: EXPECTED_NOTE }]);
    assert.equal((await f.steps.signature(bound.body.binding)).status, 403);
    assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [0, 0]);
  });

  await t.test('directly after signature lease: exact tx confirms and broadcasts once, while payment and seller steps stay blocked', async (t) => {
    const s = await signedWorld(t), f = await createFlow(s);
    f.leaseId = await f.steps.lease();
    const withdrawn = await withdrawViaRoute(t, s);
    assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true, note: EXPECTED_NOTE }]);

    const confirmed = await f.steps.confirm(f.tx);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    const claimed = await f.steps.claim(f.leaseId, f.tx.hash);
    assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
    const sent = await f.steps.broadcast(confirmed.body);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length, s.node.applied.has(f.tx.hash)], [1, 1, true]);
    // No second broadcast or new bind/signature.
    assert.equal((await f.steps.broadcast(confirmed.body)).status, 403);
    assert.equal((await f.steps.bind()).status, 403);
    assert.equal(s.node.broadcasts.length, 1);
    // Payment grant stays refused after withdrawal.
    const payRelay = s.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
    assert.throws(() => s.w.admission.grantPayment({ operationId: 'purchase', relay: payRelay }), RelayAccessError);
  });
});

test('lost broadcast answer after withdrawal, then restart and read back, with one send in total', async (t) => {
  const s = await signedWorld(t), f = await createFlow(s);
  f.leaseId = await f.steps.lease();
  const withdrawn = await withdrawViaRoute(t, s);
  assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true, note: EXPECTED_NOTE }]);

  const confirmed = await f.steps.confirm(f.tx);
  assert.equal(confirmed.status, 200);
  const claimed = await f.steps.claim(f.leaseId, f.tx.hash);
  assert.equal(claimed.status, 200);
  s.node.mode = 'drop-broadcast';
  const lost = await f.steps.broadcast(confirmed.body);
  assert.equal(lost.status, 500);
  assert.deepEqual([s.node.broadcasts.length, s.node.applied.has(f.tx.hash)], [1, true]);
  // Retry before restart is refused; still 1 send total.
  s.node.mode = 'accept';
  assert.equal((await f.steps.broadcast(confirmed.body)).status, 403);
  assert.equal(s.node.broadcasts.length, 1);

  // Restart between the lost broadcast and readback.
  await s.restart();
  assert.equal((await lane(s, f.relay).broadcast(confirmed.body)).status, 403);
  assert.equal(s.node.broadcasts.length, 1);
  await readCreate(s, f);
  assert.equal(s.node.broadcasts.length, 1);
});

test('after withdrawal on a signed create: another hash, a second grant and a recovery pass are each refused', async (t) => {
  const s = await signedWorld(t), f = await createFlow(s);
  f.leaseId = await f.steps.lease();
  const confirmed = await f.steps.confirm(f.tx);
  assert.equal(confirmed.status, 200);
  const withdrawn = await withdrawViaRoute(t, s);
  assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true, note: EXPECTED_NOTE }]);

  const otherTx = s.signTx({ ...f.content, transaction_fee: fee('2000000000') });
  assert.notEqual(otherTx.hash, f.tx.hash);
  assert.equal((await f.steps.confirm(otherTx)).status, 403);
  assert.equal((await f.steps.claim(f.leaseId, otherTx.hash)).status, 403);
  assert.equal((await f.steps.broadcast({ result: 200, response: { data: { valid: true, message: 'accepted', gas_operation: null, transaction: otherTx } } })).status, 403);

  const extraRelay = s.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  assert.throws(() => s.w.admission.grantCreate({ operationId: 'purchase', relay: extraRelay, issuer: 'claim' }), RelayAccessError);
  assert.equal(count(s.w.db, 'signed_relay_grants'), 1);

  const prevGet = s.w.starts.get, prevCurrent = s.w.starts.current;
  try {
    const body = passBody(s.w, f.tx.hash);
    assert.throws(() => s.w.delivery.appendPass({ operationId: 'purchase', start: s.w.starts.current('purchase'), hash: body.hash, history: body.history, mintRelay: () => null }), { code: 'approval_withdrawn' });
    assert.equal(count(s.w.db, 'agreement_create_events', "kind='pass'"), 0);
  } finally { s.w.starts.get = prevGet; s.w.starts.current = prevCurrent; }

  // Original confirmed tx can still finish broadcast once.
  assert.equal((await f.steps.claim(f.leaseId, f.tx.hash)).status, 200);
  assert.equal((await f.steps.broadcast(confirmed.body)).status, 200);
  assert.deepEqual([s.node.broadcasts.length, s.node.applied.has(f.tx.hash)], [1, true]);
});

test('an unreadable lane state allows nothing new after withdrawal, only reading back', async (t) => {
  const s = await signedWorld(t), f = await createFlow(s);
  f.leaseId = await f.steps.lease();
  const confirmed = await f.steps.confirm(f.tx);
  assert.equal(confirmed.status, 200);
  assert.equal(createApprovalWithdrawal({ db: s.w.db, now: s.clock.now })('purchase', s.w.load().accountId), true);

  const unreadableLane = () => { throw new Error('TEST lane unreadable'); };
  const brokenDelivery = createAgreementCreateDelivery({
    db: s.w.db, starts: s.w.starts, now: s.clock.now, signedLane: unreadableLane,
    gates: { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => false },
  });
  assert.equal(brokenDelivery.effectAuthority('purchase').ok, false);
  for (const delivery of [brokenDelivery, s.w.delivery]) {
    const brokenAdmission = createSignedRelayAdmission({
      db: s.w.db, relayAccess: s.w.relayAccess, accounts: s.w.accounts, delivery,
      signedLane: unreadableLane, registeredNativeTransport: s.w.nativeTransport,
      currentBinding: () => ({ current: true, binding: s.w.binding }), stopped: () => false,
      clientNamespace, feeCeilingOs: clientNamespace.PAID_WRITE_FEE_CEILING_OS, now: s.clock.now,
    });
    const access = s.w.relayAccess.admit({ presented: f.relay.capability, wallet: s.wallet.address, phase: 'broadcast' });
    const claimBody = { phase: 'broadcast', address: s.wallet.address, leaseId: f.leaseId, hash: f.tx.hash };
    assert.throws(() => brokenAdmission.admitBinding({ access, rawBody: Buffer.from(canonicalize(claimBody)), body: claimBody, headers: s.header() }), RelayAccessError);
    const extraRelay = s.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
    assert.throws(() => brokenAdmission.grantCreate({ operationId: 'purchase', relay: extraRelay, issuer: 'claim' }), RelayAccessError);
  }
  assert.equal(s.node.broadcasts.length, 0);

  // Reading back a broadcast transaction stays open even when the lane state is unreadable.
  const s2 = await signedWorld(t), f2 = await createFlow(s2);
  f2.leaseId = await f2.steps.lease();
  await finish(f2);
  assert.equal(createApprovalWithdrawal({ db: s2.w.db, now: s2.clock.now })('purchase', s2.w.load().accountId), true);
  await readCreate(s2, f2);
});
