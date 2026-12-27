// A CREATE transaction already admitted as signed before approval withdrawal may finish confirming and broadcasting once
// for that exact hash under its existing grant, while no new signature, lease, grant, pass or payment is allowed and readback stays open.
import { numberUsed } from './helpers/fetched-guidance.mjs';
import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import express from 'express';
import { canonicalize } from '@kynesyslabs/dacs';
import * as clientNamespace from '@kynesyslabs/dacs-client';

const { createApprovalWithdrawal, withWithdrawalGuard } = await import('../src/sdk/approval-withdrawal.mjs');
const { createAgreementCreateDelivery } = await import('../src/portal/agreement-create-delivery.mjs');
const { createPortalRouter } = await import('../src/portal/routes.mjs');
const { createWalletRpcRouter } = await import('../src/portal/wallet-rpc.mjs');
const { createSignedLaneReader, createSignedRelayAdmission } = await import('../src/wallet/signed-relay-admission.mjs');
const { RelayAccessError, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { signedHistory } = await import('./helpers/create-delivery-world.mjs');
const { PUBLIC_ORIGIN, recordingLogger } = await import('./helpers/relay-world.mjs');
const { approvePayment, broadcast, confirm, createFlow, createRequest, fee, finish, issue, issuedCreate, lane, readCreate, signedWorld, storeRecord } = await import('./helpers/signed-relay-world.mjs');

const MAY_BE_WRITTEN = 'The order record may still be written and cost its storage and network fees; no payment follows.';
const ONLY_LOCKED = 'This purchase cannot go on, and the wallet that fetched its request stays locked for it.';
const STAYS_LOCKED = `${ONLY_LOCKED} If its order record is on the chain, cancel the purchase in the chat and check it again: that frees the wallet.`;
const NOT_FETCHED = 'This purchase cannot go on. No wallet fetched its request. Say No on its page, or check the purchase again: that ends it, and its wallet can then be freed.';
const NUMBER_USED = `${numberUsed} this page again.`;
const EXPECTED_NOTE =`${MAY_BE_WRITTEN} ${STAYS_LOCKED}`;
const UNKNOWN_NOTE = 'It is not known whether your wallet signed or sent this request. Do not approve it again. If it was sent, the order record may still be written and cost its storage and network fees. This purchase cannot go on, and its wallet stays locked. Check it again later.';
const count =(db, table, where = '1') => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n;
async function withdrawViaRoute(t, s, delivery = s.w.delivery, more = {}) {
  const { w } = s;
  const server = http.createServer(express().use(createPortalRouter({
    config: { publicOrigin: PUBLIC_ORIGIN }, db: w.db, purchases: w.purchases, logger: recordingLogger(),
    relayAccess: w.relayAccess, createDelivery: delivery, timeline: { record() {} },
    requestAccount: async () => s.state.account, operations: w.ops, accounts: w.accounts,
    nativeTransportFor: async () => { throw new RelayAccessError(); }, nativeProfile: {},
    signedAdmission: w.admission, signedTransport: w.nativeTransport, now: s.clock.now, ...more,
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

function assertUnknownPermission(answer) {
  assert.deepEqual(answer, { status: 500, body: { error: 'network_binding_unavailable',
    message: 'native transport binding failed or its outcome is unknown; nothing is retried' } });
}

for (const reason of ['stop', 'deadline']) {
  test(`a ${reason} during the signature call leaves the permission unknown`, async t => {
    const s = await signedWorld(t), f = await createFlow(s);
    const bound = await f.steps.bind();
    assert.equal(bound.status, 200);
    let waited = false;
    s.node.during = () => {
      waited = true;
      if (reason === 'stop') s.state.stopped = true;
      else s.clock.at += 3600001;
    };
    assertUnknownPermission(await f.steps.signature(bound.body.binding));
    assert.equal(waited, true);
    assert.equal(s.w.db.prepare('SELECT lease_hash FROM signed_relay_grants').get().lease_hash, null);
    assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [0, 0]);
  });
}

test('withdrawal directly before saved signed refuses bind; directly after bind refuses signature; directly after lease finishes exact tx once', async (t) => {
  await t.test('directly before saved signed: bind is refused and withdrawal answer has no signed-create note', async (t) => {
    const s = await signedWorld(t), f = await createFlow(s);
    assert.equal(s.w.db.prepare('SELECT lane_stage FROM signed_relay_grants').get().lane_stage, 'unsigned');
    const withdrawn = await withdrawViaRoute(t, s);
    assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true, note: `${STAYS_LOCKED} ${NUMBER_USED}` }]);
    // The relay answers with its own code, and its log names the cause.
    for (const [phase, step] of [['bind', () => f.steps.bind()], ['confirmTx', () => f.steps.confirm(f.tx)]]) {
      const refused = await step();
      assert.deepEqual([refused.status, refused.body.error], [403, 'relay_access_denied'], phase);
      const { event, fields } = JSON.parse(s.logger.lines.at(-1));
      assert.deepEqual([event, fields], ['native_wallet_signed_refused', { phase, cause: 'approval_withdrawn' }]);
    }
    assert.deepEqual([s.w.db.prepare('SELECT lane_stage FROM signed_relay_grants').get().lane_stage, s.node.confirms.length, s.node.broadcasts.length], ['unsigned', 0, 0]);
  });

  await t.test('directly after bind (before signature): every later step is refused, so the note names only another transaction as the way out', async (t) => {
    const s = await signedWorld(t), f = await createFlow(s);
    const bound = await f.steps.bind();
    assert.equal(bound.status, 200);
    assert.equal(s.w.db.prepare('SELECT lane_stage FROM signed_relay_grants').get().lane_stage, 'signed');
    const withdrawn = await withdrawViaRoute(t, s);
    assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true, note: `${ONLY_LOCKED} ${NUMBER_USED}` }]);
    const answer = { result: 200, response: { data: { valid: true, message: 'accepted', gas_operation: null, transaction: f.tx } } };
    for (const step of [() => f.steps.signature(bound.body.binding), () => f.steps.bind(), () => f.steps.confirm(f.tx), () => f.steps.claim('a'.repeat(32), f.tx.hash), () => f.steps.broadcast(answer)]) assert.equal((await step()).status, 403);
    assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [0, 0]);
  });

  await t.test('after bind, with a lease that cannot be read: the note says that it is not known, names the cost and the locked wallet', async (t) => {
    const s = await signedWorld(t), f = await createFlow(s), { delivery } = s.w;
    assert.equal((await f.steps.bind()).status, 200);
    s.w.db.exec('ALTER TABLE signed_relay_grants RENAME COLUMN lease_hash TO test_lease_hash');
    const withdrawn = await withdrawViaRoute(t, s);
    assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true, note: UNKNOWN_NOTE }]);
    // The record proves neither that something was signed nor that nothing was, and no check can prove its request spent.
    assert.deepEqual([delivery.releaseRecord({ accountId: s.w.load().accountId, operationId: 'purchase' }), delivery.signedCreate('purchase'), delivery.unsignedRequest('purchase')],
      [{ operationId: 'purchase', complete: false, delivery: null }, { provenSigned: false, mayBeSigned: true }, null]);
  });

  await t.test('withdrawal during the signature call leaves the permission unknown and permits only readback', async (t) => {
    const s = await signedWorld(t), f = await createFlow(s);
    const bound = await f.steps.bind();
    assert.equal(bound.status, 200);
    let withdrew = false;
    s.node.during = async () => {
      if (!withdrew) {
        withdrew = true;
        assert.equal(createApprovalWithdrawal({ db: s.w.db, now: s.clock.now })('purchase', s.w.load().accountId), true);
      }
    };
    const leased = await f.steps.signature(bound.body.binding);
    s.node.during = null;
    assert.equal(withdrew, true);
    assertUnknownPermission(leased);
    assert.equal(leased.body?.leaseId, undefined);
    const grantRow = s.w.db.prepare('SELECT lane_stage, lease_hash, confirmed_hash FROM signed_relay_grants').get();
    assert.deepEqual({ ...grantRow }, { lane_stage: 'signed', lease_hash: null, confirmed_hash: null });
    assert.equal(s.w.delivery.onlyBound('purchase'), true, 'a signature without a lease finishes nothing');
    assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [0, 0]);
    // Direct recordLease after withdrawal is refused with approval_withdrawn.
    const access = s.w.relayAccess.admit({ presented: f.relay.capability, wallet: s.wallet.address, phase: 'signature' });
    assert.throws(() => s.w.admission.recordLease({ access, leaseId: 'a'.repeat(32) }),
      error => error instanceof RelayAccessError && error.causeCode === 'approval_withdrawn');
    assert.equal(s.w.db.prepare('SELECT lease_hash FROM signed_relay_grants').get().lease_hash, null);
    // No confirmation or broadcast can proceed without a lease; record remains readable.
    assert.equal((await f.steps.confirm(f.tx)).status, 403);
    assert.equal(s.w.delivery.forOperation('purchase')?.state, 'claimed');
    assert.equal(s.w.delivery.releaseRecord({ accountId: s.w.load().accountId, operationId: 'purchase' }).delivery?.state, 'claimed');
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

    // Withdrawal blocks a seller/payment step guard and refuses a payment grant specifically on approval_withdrawn.
    const accountId = s.w.load().accountId;
    let entered = 0;
    await assert.rejects(withWithdrawalGuard({ db: s.w.db, accountId, operationId: 'purchase', invoke: () => { entered += 1; } }), { code: 'approval_withdrawn' });
    assert.equal(entered, 0);
    // Even with a complete payment handoff row present, only the withdrawal check blocks grantPayment.
    const sPay = await signedWorld(t), fPay = await createFlow(sPay);
    fPay.leaseId = await fPay.steps.lease();
    await finish(fPay);
    storeRecord(sPay, fPay);
    const proof = sPay.w.admission.preparePaymentGrant({ operationId: 'purchase' });
    approvePayment(sPay.w);
    sPay.w.db.prepare("UPDATE operations SET withdrawn_at = ? WHERE id = 'purchase'").run(new Date(sPay.clock.now()).toISOString());
    const payRelay = sPay.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
    assert.throws(() => sPay.w.admission.grantPayment({ operationId: 'purchase', relay: payRelay, proof }),
      error => error instanceof RelayAccessError && error.causeCode === 'approval_withdrawn');
    assert.equal(count(sPay.w.db, 'signed_relay_grants', "kind='pay'"), 0);
  });
});

test('the withdrawal answer tells of the order record and the wallet only while no Agreement is recorded', async (t) => {
  const save = (s, status, protocol) => s.w.db.prepare("UPDATE operations SET status = ?, state = ? WHERE id = 'purchase'").run(status, JSON.stringify({ protocol }));
  const recorded = { stage: 'agreed', agreement: { contentHash: 'agreement-1' } };
  for (const status of ['awaiting_approval', 'approved']) {
    await t.test(`signed lane, ${status}: both sentences without a recorded Agreement, none with one`, async (t) => {
      for (const [protocol, body] of [[{ stage: 'agreement-signing' }, { withdrawn: true, note: EXPECTED_NOTE }], [recorded, { withdrawn: true }]]) {
        const s = await signedWorld(t), f = await createFlow(s);
        f.leaseId = await f.steps.lease();
        await finish(f);
        save(s, status, protocol);
        const withdrawn = await withdrawViaRoute(t, s);
        assert.deepEqual([withdrawn.status, withdrawn.body], [200, body]);
        assert.equal(typeof s.w.db.prepare("SELECT withdrawn_at FROM operations WHERE id = 'purchase'").get().withdrawn_at, 'string');
      }
    });
  }

  await t.test('fetched request on an unsigned lane: none once the Agreement is recorded', async (t) => {
    const s = await signedWorld(t);
    await createFlow(s);
    save(s, 'awaiting_approval', recorded);
    const withdrawn = await withdrawViaRoute(t, s);
    assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true }]);
  });

  await t.test('a request that no wallet fetched has its own sentence, also when the lane cannot be read; a purchase without a request has none', async (t) => {
    const unreadable = s => ({ ...s.w.delivery, signedCreate: () => ({ provenSigned: false, mayBeSigned: true }) });
    for (const [prepare, deliveryOf, body] of [[issuedCreate, s => s.w.delivery, { withdrawn: true, note: NOT_FETCHED }], [issuedCreate, unreadable, { withdrawn: true, note: NOT_FETCHED }], [async () => {}, s => s.w.delivery, { withdrawn: true }]]) {
      const s = await signedWorld(t);
      await prepare(s);
      const withdrawn = await withdrawViaRoute(t, s, deliveryOf(s));
      assert.deepEqual([withdrawn.status, withdrawn.body], [200, body]);
    }
  });
});

test('a saved request that cannot be read never stops a withdrawal, and is not called unfetched', async (t) => {
  const cases = {
    'the saved bytes are not the hashed request': [s => s.w.db.prepare('UPDATE agreement_create_deliveries SET request_hash = ?').run('0'.repeat(64)), {}, UNKNOWN_NOTE],
    'one event cannot be parsed': [s => s.w.db.prepare("INSERT INTO agreement_create_events SELECT delivery_id, 1, 'retirement', 'TEST', created_at FROM agreement_create_deliveries").run(), {}, UNKNOWN_NOTE],
    'the record cannot be read': [() => {}, { releaseRecord() { throw new Error('TEST the read fails'); } }, undefined],
    'nothing can be read': [() => {}, Object.fromEntries(['releaseRecord', 'signedCreate', 'onlyBound', 'wasFetched'].map(name => [name, () => { throw new Error('TEST the read fails'); }])), undefined],
  };
  for (const [name, [damage, reads, note]] of Object.entries(cases)) await t.test(name, async (t) => {
    const s = await signedWorld(t);
    await issuedCreate(s);
    damage(s);
    const withdrawn = await withdrawViaRoute(t, s, { ...s.w.delivery, ...reads });
    assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true, ...(note ? { note } : {}) }]);
    assert.equal(typeof s.w.db.prepare("SELECT withdrawn_at FROM operations WHERE id = 'purchase'").get().withdrawn_at, 'string');
  });
});

test('the withdrawal answer names only what works for a purchase that is held after a restart', async (t) => {
  const restartCheck = { isHeld: id => id === 'purchase' };
  for (const [prepare, note] of [[issuedCreate, 'This purchase cannot go on. No wallet fetched its request. Say No on its page: that ends it.'], [createFlow, ONLY_LOCKED]]) {
    const s = await signedWorld(t);
    await prepare(s);
    assert.deepEqual((await withdrawViaRoute(t, s, s.w.delivery, { restartCheck })).body, { withdrawn: true, note });
  }
});

test('the withdrawal route and the final send check read the lane inside a write transaction', async (t) => {
  const s = await signedWorld(t), f = await createFlow(s), { w } = s;
  f.leaseId = await f.steps.lease();
  // The route reads the lane after the withdrawal is written and before it is committed.
  const atRoute = [];
  const signedCreate = (id) => {
    atRoute.push([w.db.isTransaction, w.db.prepare('SELECT withdrawn_at FROM operations WHERE id = ?').get(id).withdrawn_at !== null]);
    return w.delivery.signedCreate(id);
  };
  assert.equal((await withdrawViaRoute(t, s, { ...w.delivery, signedCreate })).body.note, EXPECTED_NOTE);
  assert.deepEqual(atRoute, [[true, true]]);

  const readLane = createSignedLaneReader({ db: w.db }), atSend = [];
  const admission = createSignedRelayAdmission({
    db: w.db, relayAccess: w.relayAccess, accounts: w.accounts, delivery: w.delivery, registeredNativeTransport: w.nativeTransport, journalOf: () => w.journal,
    signedLane: (input) => { atSend.push(w.db.isTransaction); return readLane(input); },
    currentBinding: () => ({ current: true, binding: w.binding }), stopped: () => false,
    clientNamespace, feeCeilingOs: clientNamespace.PAID_WRITE_FEE_CEILING_OS, now: s.clock.now,
  });
  const body = confirm(f.tx), access = w.relayAccess.admit({ presented: f.relay.capability, wallet: s.wallet.address, phase: 'rpc' });
  const { requestHash } = admission.admitExecute({ access, rawBody: Buffer.from(JSON.stringify(body)), body, headers: s.header() });
  const mayGo = admission.currentAuthorization({ access, requestHash, nativeTransport: w.nativeTransport });
  atSend.length = 0;
  assert.equal(mayGo(), true);
  assert.ok(atSend.length > 0 && atSend.every(Boolean));
  assert.equal(w.db.isTransaction, false);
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
  // First: confirm f.tx via admitExecute without releasing it to the node, so a second confirm is only blocked
  // by the fixed confirmed_hash/canonical check, proving another hash is refused while the same hash is still recognized.
  const s = await signedWorld(t), f = await createFlow(s);
  f.leaseId = await f.steps.lease();
  const withdrawn = await withdrawViaRoute(t, s);
  assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true, note: EXPECTED_NOTE }]);

  const confirmBody = confirm(f.tx);
  const access1 = s.w.relayAccess.admit({ presented: f.relay.capability, wallet: s.wallet.address, phase: 'rpc' });
  const admitted = s.w.admission.admitExecute({ access: access1, rawBody: Buffer.from(JSON.stringify(confirmBody)), body: confirmBody, headers: s.header() });
  // Register as not-released so requireFirst would still allow a re-confirmation.
  s.w.admission.currentAuthorization({ access: access1, requestHash: admitted.requestHash, nativeTransport: s.w.nativeTransport });
  const otherTx = s.signTx({ ...f.content, transaction_fee: fee('2000000000') });
  assert.notEqual(otherTx.hash, f.tx.hash);
  // Another hash is refused on confirm (even while requireFirst allows re-confirm), on claim, and on broadcast.
  assert.equal((await f.steps.confirm(otherTx)).status, 403);
  assert.equal((await f.steps.claim(f.leaseId, otherTx.hash)).status, 403);
  assert.equal((await f.steps.broadcast({ result: 200, response: { data: { valid: true, message: 'accepted', gas_operation: null, transaction: otherTx } } })).status, 403);
  // Confirming the original tx hash still succeeds once and broadcasts once.
  const confirmed = await f.steps.confirm(f.tx);
  assert.equal(confirmed.status, 200);

  // Second grant on the signed lane is refused with signed_relay_recovery_unavailable;
  // on an unsigned withdrawn lane (where signedLane would allow it), grantCreate is refused specifically with approval_withdrawn.
  const extraRelay = s.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  assert.throws(() => s.w.admission.grantCreate({ operationId: 'purchase', relay: extraRelay, issuer: 'claim' }),
    error => error instanceof RelayAccessError && error.causeCode === 'signed_relay_recovery_unavailable');
  assert.equal(count(s.w.db, 'signed_relay_grants'), 1);

  const sUnsigned = await signedWorld(t);
  await createFlow(sUnsigned);
  assert.equal(createApprovalWithdrawal({ db: sUnsigned.w.db, now: sUnsigned.clock.now })('purchase', sUnsigned.w.load().accountId), true);
  const extraUnsigned = sUnsigned.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  assert.throws(() => sUnsigned.w.admission.grantCreate({ operationId: 'purchase', relay: extraUnsigned, issuer: 'claim' }),
    error => error instanceof RelayAccessError && error.causeCode === 'approval_withdrawn');
  assert.equal(count(sUnsigned.w.db, 'signed_relay_grants'), 1);

  // Recovery pass is refused specifically with approval_withdrawn (checked before signedLane).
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

test('an Agreement transaction above 64 KiB that was leased before the withdrawal keeps its body limit until its one broadcast, and an unsigned lane loses it', async (t) => {
  // A world whose stored request fits its own limit while the signed transaction, which holds the metadata three times, is large.
  async function largeFlow() {
    const s = await signedWorld(t), { w } = s, { request, content } = createRequest(s);
    request.transaction.content.data[1].metadata.pad = 'x'.repeat(24_000);
    w.db.prepare("UPDATE operations SET terms=?, job_id=? WHERE id='purchase'").run(JSON.stringify({ ...w.load().terms, network: request.network }), request.jobId);
    await w.send(request);
    const start = w.start();
    assert.ok(w.delivery.bindStart({ operationId: 'purchase', start }));
    const relay = w.delivery.claim({ operationId: 'purchase', start, consume() {}, mintRelay: () => issue(w, 'create', start.expiresAt) }).relayAccess;
    const tx = s.signTx(content);
    assert.ok(Buffer.byteLength(JSON.stringify(confirm(tx))) > 65_536);
    return { s, tx, steps: lane(s, relay) };
  }
  const signed = await largeFlow(), leaseId = await signed.steps.lease();
  assert.equal((await withdrawViaRoute(t, signed.s)).status, 200);
  const confirmed = await signed.steps.confirm(signed.tx);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal((await signed.steps.claim(leaseId, signed.tx.hash)).status, 200);
  assert.equal((await signed.steps.broadcast(confirmed.body)).status, 200);
  assert.deepEqual([signed.s.node.confirms.length, signed.s.node.broadcasts.length], [1, 1]);

  const unsigned = await largeFlow();
  assert.equal((await unsigned.steps.confirm(unsigned.tx)).status, 403, 'before the withdrawal the body is read and the missing lease refuses');
  assert.equal((await withdrawViaRoute(t, unsigned.s)).status, 200);
  assert.equal((await unsigned.steps.confirm(unsigned.tx)).status, 413);
  assert.deepEqual([unsigned.s.node.confirms.length, unsigned.s.node.broadcasts.length], [0, 0]);

  // A leased lane whose record misses its signature admission is unknown, and an unknown lane has no larger limit after a withdrawal.
  const unknown = await largeFlow();
  await unknown.steps.lease();
  assert.equal((await withdrawViaRoute(t, unknown.s)).status, 200);
  unknown.s.w.db.exec("DELETE FROM signed_relay_auth WHERE phase='signature'");
  assert.equal((await unknown.steps.confirm(unknown.tx)).status, 413);
  assert.deepEqual([unknown.s.node.confirms.length, unknown.s.node.broadcasts.length], [0, 0]);
});

test('the stop file refuses every step that a withdrawn purchase may still finish, and once it is gone the same transaction is sent once', async (t) => {
  const s = await signedWorld(t, { stopFile: true }), f = await createFlow(s), kill = join(s.dir, 'KILL');
  f.leaseId = await f.steps.lease();
  assert.equal((await withdrawViaRoute(t, s)).body.note, EXPECTED_NOTE);
  const admitted = () => count(s.w.db, 'signed_relay_auth');
  const access = phase => s.w.relayAccess.admit({ presented: f.relay.capability, wallet: s.wallet.address, phase });
  const refused = error => error instanceof RelayAccessError;
  // The route answers the stop itself; the admission behind it is asked directly, as for a stop that comes up after the route's check.
  async function stoppedAt(step, admit) {
    const before = [admitted(), s.node.confirms.length, s.node.broadcasts.length];
    writeFileSync(kill, '');
    const answer = await step();
    assert.deepEqual([answer.status, answer.body.error], [409, 'writes_stopped']);
    assert.throws(admit, refused);
    assert.deepEqual([admitted(), s.node.confirms.length, s.node.broadcasts.length], before);
    rmSync(kill);
  }
  const execute = body => s.w.admission.admitExecute({ access: access('rpc'), rawBody: Buffer.from(JSON.stringify(body)), body, headers: s.header() });
  const bind = body => s.w.admission.admitBinding({ access: access(body.phase), rawBody: Buffer.from(JSON.stringify(body)), body, headers: s.header() });

  await stoppedAt(() => f.steps.confirm(f.tx), () => execute(confirm(f.tx)));
  // The final send check asks the stop again after the confirmation was admitted, and lets it go once the stop is gone.
  const { requestHash } = execute(confirm(f.tx));
  const mayGo = s.w.admission.currentAuthorization({ access: access('rpc'), requestHash, nativeTransport: s.w.nativeTransport });
  writeFileSync(kill, '');
  assert.throws(mayGo, refused);
  rmSync(kill);

  const confirmed = await f.steps.confirm(f.tx);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  await stoppedAt(() => f.steps.claim(f.leaseId, f.tx.hash), () => bind({ phase: 'broadcast', address: s.wallet.address, leaseId: f.leaseId, hash: f.tx.hash }));
  assert.equal((await f.steps.claim(f.leaseId, f.tx.hash)).status, 200);
  await stoppedAt(() => f.steps.broadcast(confirmed.body), () => execute(broadcast(confirmed.body)));
  assert.equal((await f.steps.broadcast(confirmed.body)).status, 200);
  assert.equal((await f.steps.broadcast(confirmed.body)).status, 403);
  assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length, s.node.applied.has(f.tx.hash)], [1, 1, true]);
});

test('an unreadable lane state carries the withdrawal note, gives no authority, and keeps reading back open', async (t) => {
  const s = await signedWorld(t), f = await createFlow(s);
  f.leaseId = await f.steps.lease();
  const confirmed = await f.steps.confirm(f.tx);
  assert.equal(confirmed.status, 200);

  let laneReads = 0;
  const unreadableLane = () => { laneReads += 1; throw new Error('TEST lane unreadable'); };
  const brokenDelivery = createAgreementCreateDelivery({
    db: s.w.db, starts: s.w.starts, now: s.clock.now, signedLane: unreadableLane,
    gates: { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => false },
  });
  // One read gives two meanings: no authority (provenSigned: false), still warn (mayBeSigned: true).
  laneReads = 0;
  assert.deepEqual(brokenDelivery.signedCreate('purchase'), { provenSigned: false, mayBeSigned: true });
  assert.equal(laneReads, 1);

  // Withdrawal with a failing lane read still carries the fixed note.
  const withdrawn = await withdrawViaRoute(t, s, brokenDelivery);
  assert.deepEqual([withdrawn.status, withdrawn.body], [200, { withdrawn: true, note: EXPECTED_NOTE }]);

  // A failed lane read never gives authority.
  assert.deepEqual(brokenDelivery.effectAuthority('purchase'), { ok: false, reason: 'approval_withdrawn' });
  for (const delivery of [brokenDelivery, s.w.delivery]) {
    const brokenAdmission = createSignedRelayAdmission({
      db: s.w.db, relayAccess: s.w.relayAccess, accounts: s.w.accounts, delivery,
      signedLane: unreadableLane, registeredNativeTransport: s.w.nativeTransport, journalOf: () => s.w.journal,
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

  // Reading back a broadcast transaction stays open when the lane reader itself throws.
  const s2 = await signedWorld(t), f2 = await createFlow(s2);
  f2.leaseId = await f2.steps.lease();
  await finish(f2);
  storeRecord(s2, f2);
  const unreadable2 = () => { throw new Error('TEST lane unreadable during readback'); };
  const brokenDelivery2 = createAgreementCreateDelivery({
    db: s2.w.db, starts: s2.w.starts, now: s2.clock.now, signedLane: unreadable2,
    gates: { purchasesOn: () => true, bindingCause: () => null, stopped: () => false, pathHeld: () => false },
  });
  const withdrawn2 = await withdrawViaRoute(t, s2, brokenDelivery2);
  assert.deepEqual([withdrawn2.status, withdrawn2.body], [200, { withdrawn: true, note: EXPECTED_NOTE }]);
  assert.deepEqual(brokenDelivery2.effectAuthority('purchase'), { ok: false, reason: 'approval_withdrawn' });
  const accountId2 = s2.w.load().accountId;
  assert.equal(brokenDelivery2.forOperation('purchase')?.state, 'claimed');
  assert.equal(brokenDelivery2.releaseRecord({ accountId: accountId2, operationId: 'purchase' }).delivery?.state, 'claimed');
  // Mount the wallet RPC router using unreadableLane for signedAdmission while keeping passive readback open.
  const brokenAdmission2 = createSignedRelayAdmission({
    db: s2.w.db, relayAccess: s2.w.relayAccess, accounts: s2.w.accounts, delivery: brokenDelivery2,
    signedLane: unreadable2, registeredNativeTransport: s2.w.nativeTransport, journalOf: () => s2.w.journal,
    currentBinding: () => ({ current: true, binding: s2.w.binding }), stopped: () => false,
    clientNamespace, feeCeilingOs: clientNamespace.PAID_WRITE_FEE_CEILING_OS, now: s2.clock.now,
  });
  const rbServer = http.createServer(express().use(createWalletRpcRouter({
    config: { publicOrigin: PUBLIC_ORIGIN }, logger: recordingLogger(), relayAccess: s2.w.relayAccess,
    requestAccount: async () => s2.state.account, operations: s2.w.ops, accounts: s2.w.accounts,
    nativeProfile: {}, signedAdmission: brokenAdmission2, signedTransport: s2.w.nativeTransport,
    nativeTransportFor: async (_access, request) => {
      if (request.phase !== 'readback') throw new RelayAccessError();
      Object.assign(request, { check: () => request.admit(), close() {} });
      return s2.w.nativeTransport;
    },
  })));
  await new Promise(resolve => rbServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { rbServer.close(resolve); rbServer.closeAllConnections(); }));
  const rbRes = await fetch(`http://127.0.0.1:${rbServer.address().port}/portal/api/devnet-native-wallet-binding`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: PUBLIC_ORIGIN, 'x-dacs-relay-access': f2.relay.capability, ...s2.header() },
    body: JSON.stringify({ phase: 'readback', address: s2.wallet.address, hash: f2.tx.hash }),
  });
  const rbBody = await rbRes.json();
  assert.deepEqual([rbRes.status, rbBody.disposition, rbBody.receipt?.hash, rbBody.noResend], [200, 'included', f2.tx.hash, true]);
  await readCreate(s2, f2);
});
