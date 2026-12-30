import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { signedWorld, createFlow, sendCreate, readCreate, storeRecord, payable, approvePayment, issue } =
  await import('./helpers/signed-relay-world.mjs');
const { BINDING_PATH, RPC_PATH, PUBLIC_ORIGIN } = await import('./helpers/relay-world.mjs');
const { leaseNeverUsed } = await import('../src/wallet/lease-return.mjs');
const { digest, memoryAnchorJournal } = await import('./helpers/dacs-storage-anchor-wallet-fixture.mjs');
const { transactionWallet } = await import('./helpers/tp1-transaction-wallet.mjs');
const { createEffect, walletEffect } = await import('./helpers/wallet-check.mjs');

const lane = kind => JSON.stringify(kind === 'create' ? ['create', 'purchase'] : ['pay', 'purchase', 2]);
const key = (s, kind) => s.w.db.prepare(`SELECT k.* FROM signed_relay_keys k JOIN signed_relay_grants g USING (capability_hash)
  WHERE g.kind=? AND g.operation_id='purchase'`).get(kind);
const grant = (s, kind) => s.w.db.prepare('SELECT * FROM signed_relay_grants WHERE kind=?').get(kind);
const unused = (s, kind) => leaseNeverUsed(s.w.db, { operationId: 'purchase', kind });
const decision = w => [...w.indexedDB.data.get('dacs-wallet-leases').stores.get('records').rows.values()].at(-1);

// The runtime, its primitive and both page stores belong to the buyer. Only the test router
// receives the page's writes. The node double and local browser reads have no upstream.
async function purchase(t, options) {
  const localFetch = globalThis.fetch;
  const w = await transactionWallet(t, 'create', options);
  const address = w.demos.getAddress(), s = await signedWorld(t, { wallet: { address } });
  const { request } = w, { db, delivery, transportBinding } = s.w;
  request.transaction.content.data[1].metadata.networkBinding = transportBinding;
  w.fee = { networkFee: 1, rpcFee: 0 };
  db.prepare("UPDATE operations SET terms=?, job_id=? WHERE id='purchase'")
    .run(JSON.stringify({ ...s.w.load().terms, network: request.network }), request.jobId);
  await s.w.send(request);
  const start = s.w.start();
  assert.ok(delivery.bindStart({ operationId: 'purchase', start }));
  const claimed = delivery.claim({ operationId: 'purchase', start, consume() {}, mintRelay: () => issue(s.w, 'create', start.expiresAt) });
  w.session.setRelayAccess(claimed.relayAccess.capability);
  const saves = [], marks = [], replies = [];
  const post = async (path, init) => {
    const response = await localFetch(s.w.origin + path, { ...init,
      headers: { ...init.headers, connection: 'close', origin: PUBLIC_ORIGIN } });
    const body = JSON.parse(init.body);
    replies.push([body.phase ?? body.method, response.status]);
    return response;
  };
  w.phase = (_phase, init) => post(BINDING_PATH, init);
  w.receive = init => post(RPC_PATH, init);
  w.saveKey = async init => {
    const body = JSON.parse(init.body), kind = JSON.parse(body.lane)[0];
    const state = decision(w).state, calls = w.inputs.length;
    const response = await post(RPC_PATH, init);
    saves.push({ body, state, calls, saved: key(s, kind) });
    return w.answerSave ? w.answerSave(response) : response;
  };
  w.indexedDB.abortAt(rows => {
    if (rows[0]?.state === 'key-called') {
      marks.push({ calls: w.inputs.length, saved: key(s, marks.length ? 'pay' : 'create') });
      w.onMark?.();
    }
    return false;
  });
  const create = () => w.send(createEffect('purchase', delivery));
  async function pay() {
    const issued = { tx: w.signed };
    storeRecord(s, issued);
    await readCreate(s, issued);
    const proof = s.w.admission.preparePaymentGrant({ operationId: 'purchase' });
    approvePayment(s.w);
    w.session.setRelayAccess(issue(s.w, 'pay', undefined, proof).capability);
    const { payload } = db.prepare("SELECT payload FROM write_coordinates WHERE operation_id='purchase'").get();
    w.nonce = 1;
    const effect = walletEffect('purchase', 'payment', id => ({ id, ready: s.w.load().status === 'payment_handoff' }));
    return w.session.request({ method: 'sendTransaction', params: [JSON.parse(payload)], effect });
  }
  return { w, s, saves, marks, replies, create, pay };
}

test('the real page saves each approved content before one call, then confirms and broadcasts that copy', async t => {
  const p = await purchase(t);
  const { w, s, saves, marks, replies } = p;
  for (const [i, kind] of ['create', 'pay'].entries()) {
    const result = await p[kind]();
    assert.equal(result.success, true, JSON.stringify([kind, result.error, replies]));
    const { body, state, calls, saved } = saves[i], tx = s.node.confirms[i];
    assert.deepEqual([state, calls, marks[i].calls, marks[i].saved], ['asked', i, i, saved]);
    assert.deepEqual([saves.length, marks.length, w.inputs.length, s.node.broadcasts.length], Array(4).fill(i + 1));
    assert.deepEqual([saved.tx_hash, saved.reference_block, saved.lease_hash],
      [digest(JSON.stringify(tx.content)), tx.content.reference_block, digest(body.leaseId)]);
    assert.equal(body.lane, lane(kind));
    assert.equal(JSON.stringify(body.content), JSON.stringify(tx.content));
    assert.equal(grant(s, kind).confirmed_hash, saved.tx_hash);
    assert.deepEqual(key(s, kind), saved);
    assert.equal(unused(s, kind), false);
  }
});

for (const cut of ['lost', 'refused', 'wrong receipt', 'late', 'changed row', 'throw']) {
  test('a saved CREATE stays held after ' + cut, async t => {
    let fail = false, calls = 0;
    const p = await purchase(t, { extend: Runtime => class extends Runtime {
      async connectWallet(...args) {
        await super.connectWallet(...args);
        const sign = this.crypto.sign.bind(this.crypto);
        this.crypto.sign = (...args) => {
          if (!fail) return sign(...args);
          fail = false;
          calls++;
          throw Object.assign(new Error('key failed'), { code: 'writes_stopped' });
        };
      }
    } });
    const { w, s, marks, saves, replies } = p;
    if (cut === 'lost') w.answerSave = async response => { await response.json(); throw new Error('answer lost'); };
    if (cut === 'refused') w.answerSave = () => Response.json({ saved: false }, { status: 403 });
    if (cut === 'wrong receipt') w.answerSave = async response => Response.json({ ...await response.json(), hash: '0'.repeat(64) });
    if (cut === 'throw') w.atInner = () => { fail = true; };
    if (cut === 'late' || cut === 'changed row') w.onMark = () => {
      w.clock.advance(10_001);
      if (cut === 'changed row') queueMicrotask(() => {
        // A valid checksum and the same pass, but another lease.
        const row = decision(w);
        row.leaseHash = 'f'.repeat(64);
        const id = JSON.stringify([s.wallet.address, w.lane]);
        row.checksum = digest(JSON.stringify([id, row.binding, row.passId, row.state, row.leaseHash, row.capability]));
      });
    };
    assert.equal((await p.create()).success, false);
    assert.ok(saves[0]?.saved, JSON.stringify(replies));
    assert.equal(saves.length, 1);
    assert.equal(marks.length, ['late', 'changed row', 'throw'].includes(cut) ? 1 : 0);
    assert.deepEqual([calls, w.inputs.length, s.node.confirms, s.node.broadcasts], [cut === 'throw' ? 1 : 0, 0, [], []]);
    assert.equal(grant(s, 'create').given_back_at, null);
    assert.equal(unused(s, 'create'), false);
    if (cut === 'late') assert.equal(decision(w).state, 'given-back');
    if (cut === 'changed row' || cut === 'throw') assert.equal(decision(w).state, 'key-called');
    await w.reload();
    const tab = await w.tab();
    await tab.request({ method: 'giveBackLease', params: [{ lane: w.lane }] });
    assert.deepEqual(key(s, 'create'), saves[0].saved);
    assert.equal(grant(s, 'create').given_back_at, null);
  });
}

test('the host keeps its fact when the page crashes at the local commit', async t => {
  const { w, s, create } = await purchase(t);
  let stop;
  const cut = new Promise(resolve => { stop = resolve; });
  w.indexedDB.cutAt(rows => {
    if (rows[0]?.state !== 'key-called') return false;
    stop();
    return true;
  }, 'after');
  await Promise.race([cut, create().then(result => assert.fail(JSON.stringify(result.error)))]);
  w.journal = memoryAnchorJournal(w.journal.snapshot());
  await w.reload();
  for (const session of [w.session, await w.tab()]) {
    const answer = await session.request({ method: 'giveBackLease', params: [{ lane: w.lane }] });
    assert.equal(answer.data.state, 'key-called');
  }
  assert.ok(key(s, 'create'));
  assert.equal(unused(s, 'create'), false);
  assert.deepEqual([w.inputs, s.node.confirms, s.node.broadcasts], [[], [], []]);
});

async function leased(t, kind) {
  const s = await signedWorld(t);
  const f = kind === 'create' ? await createFlow(s) : await payable(s, await sendCreate(s));
  const leaseId = await f.steps.lease(f.transfer);
  const { content, hash } = f.tx;
  const body = { method: 'saveKey', lane: lane(kind), hash, referenceBlock: content.reference_block, content, leaseId };
  const save = (changes = {}, capability = f.relay.capability) =>
    s.post(RPC_PATH, { ...body, ...changes }, { capability, headers: { identity: 'ed25519:' + s.wallet.address } });
  return { s, f, body, save };
}

for (const kind of ['create', 'pay']) {
  test(kind + ' admits only its own access, lane, lease and approved content once', async t => {
    const { s, f, body, save } = await leased(t, kind);
    const changed = { ...body.content, nonce: body.content.nonce + 1 };
    const other = { ...body.content, reference_block: body.referenceBlock + 1 };
    const alternate = { content: other, hash: digest(JSON.stringify(other)), referenceBlock: other.reference_block };
    const before = s.node.confirms.length;
    assert.notEqual((await save({}, 'a'.repeat(43))).status, 200);
    for (const patch of [{ lane: lane(kind === 'pay' ? 'create' : 'pay') }, { leaseId: 'b'.repeat(32) },
      { referenceBlock: 0 }, { hash: '0'.repeat(64) }, { content: changed, hash: digest(JSON.stringify(changed)) }]) {
      assert.notEqual((await save(patch)).status, 200);
      assert.equal(key(s, kind), undefined);
    }
    const answer = await save();
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    const saved = key(s, kind);
    assert.deepEqual([saved.tx_hash, saved.reference_block, saved.lease_hash, saved.nonce],
      [body.hash, body.referenceBlock, digest(body.leaseId), body.content.nonce]);
    assert.ok(saved.key_called_at > 0);
    assert.notEqual((await save()).status, 200);
    assert.notEqual((await save(alternate)).status, 200);
    assert.throws(() => s.w.db.exec('UPDATE signed_relay_keys SET reference_block=reference_block+1'), /fixed/);
    assert.throws(() => s.w.db.exec('DELETE FROM signed_relay_keys'), /fixed/);
    assert.throws(() => s.w.db.exec('INSERT OR REPLACE INTO signed_relay_keys SELECT * FROM signed_relay_keys'), /unavailable/);
    const returned = await s.post(BINDING_PATH, { phase: 'give-back', address: s.wallet.address, leaseHash: saved.lease_hash },
      { capability: f.relay.capability, headers: {} });
    assert.notEqual(returned.status, 200);
    assert.equal(grant(s, kind).given_back_at, null);
    assert.equal(unused(s, kind), false);
    const otherCopy = s.signTx(other);
    if (kind === 'create') assert.throws(() => storeRecord(s, { tx: otherCopy }), { code: 'evidence_conflict' });
    await s.restart();
    assert.deepEqual(key(s, kind), saved);
    assert.equal(grant(s, kind).confirmed_hash, null);
    assert.notEqual((await f.steps.confirm(otherCopy)).status, 200);
    assert.equal(grant(s, kind).confirmed_hash, null);
    assert.equal(s.node.confirms.length, before);
    const confirmation = await f.steps.confirm(f.tx);
    if (kind === 'create') {
      // A restart lost the Start record. Even matching bytes cannot be sent on that expired approval.
      assert.deepEqual(s.w.delivery.effectAuthority('purchase'), { ok: false, reason: 'expired' });
      assert.notEqual(confirmation.status, 200);
      assert.equal(grant(s, kind).confirmed_hash, null);
      assert.equal(s.node.confirms.length, before);
      assert.throws(() => storeRecord(s, { tx: otherCopy }), { code: 'evidence_conflict' });
      storeRecord(s, f);
      const { delivery_id: id } = s.w.db.prepare("SELECT delivery_id FROM agreement_create_deliveries WHERE operation_id='purchase'").get();
      assert.equal(s.w.delivery.events(id).at(-1).body.record.signedTransaction.hash, saved.tx_hash);
    } else assert.equal(grant(s, kind).confirmed_hash, saved.tx_hash);
    assert.deepEqual(key(s, kind), saved);
    assert.equal(unused(s, kind), false);
  });

  test(kind + ' opens the previous schema without inventing evidence for its outstanding lease', async t => {
    const { s } = await leased(t, kind);
    const before = grant(s, kind);
    // Reproduce the exact previous schema over a grant that has never been confirmed.
    s.w.db.exec(`DROP TRIGGER key_grant_fixed;
      DROP TRIGGER key_grant_kept_INSERT;
      DROP TRIGGER key_grant_kept_DELETE;
      DROP TABLE signed_relay_keys;
      DELETE FROM meta WHERE key='signed_relay_keys'`);
    await s.restart();
    assert.deepEqual(grant(s, kind), before);
    assert.equal(key(s, kind), undefined);
    assert.equal(unused(s, kind), false);
  });
}

for (const kind of ['create', 'pay']) for (const cut of ['refusal', 'failure']) {
  test(kind + ' returns the real grant when the last permission read ends in ' + cut, async t => {
    const p = await purchase(t);
    const { w, s, saves, marks, replies } = p;
    if (kind === 'pay') assert.equal((await p.create()).success, true, JSON.stringify(replies));
    const earlier = w.inputs.length;
    w.atInner = () => {
      if (cut === 'refusal') w.stopped = true;
      else w.onRead = () => { throw new Error('last read failed'); };
    };
    const result = await p[kind]();
    assert.equal(result.success, false);
    assert.deepEqual([saves.length, marks.length, w.inputs.length, s.node.confirms.length], Array(4).fill(earlier));
    assert.equal(key(s, kind), undefined);
    assert.equal(result.data.lease, 'ended', JSON.stringify([result.error, replies]));
    assert.equal(unused(s, kind), true);
  });
}
