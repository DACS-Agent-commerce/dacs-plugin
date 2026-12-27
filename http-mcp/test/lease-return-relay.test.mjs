// A lease that is given back through the mounted signed relay: the two orders of its first save and the save of the lease hash, a
// signature answer that never comes, and the relay record of a returned lease.
import { holdNext, transport } from './helpers/signed-transport-calls.mjs';
import './helpers/lift-purchase-hold.mjs';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { separateConnections } from './fixtures/purchase-record.mjs';

separateConnections();

const { sha256Hex } = await import('@kynesyslabs/dacs');
const { openDatabase } = await import('../src/store/database.mjs');
const { createLeaseReturn, leaseNeverUsed } = await import('../src/wallet/lease-return.mjs');
const { relayRecord } = await import('../src/wallet/relay-record.mjs');
const { admissionOver, closeParts, otherBuyer, payGrant, relayPayment } = await import('./helpers/payment-close-world.mjs');
const { createFlow, signedWorld } = await import('./helpers/signed-relay-world.mjs');

const HASH = 'e5'.repeat(32), denied = { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } };
beforeEach(() => { transport.calls.length = 0; transport.gate = null; });

/** The bound lane of `kind` behind the relay, with both steps of a return over its store and the leases the client was asked to end. */
async function boundLane(t, kind) {
  const { s, p } = kind === 'pay' ? await relayPayment(t) : await signedWorld(t).then(async world => ({ s: world, p: await createFlow(world) }));
  const { body: { binding } } = await p.steps.bind(), ask = { accountId: 'acct-relay', operationId: 'purchase', kind }, asked = [];
  const returns = () => createLeaseReturn({ db: s.w.db, giveBackLease: async input => { asked.push(input); return { ended: true }; }, now: s.clock.now });
  const grant = () => s.w.db.prepare('SELECT * FROM signed_relay_grants WHERE operation_id=? AND kind=?').get('purchase', kind);
  transport.calls.length = 0;
  return { s, p, ask, asked, grant, giveBack: () => returns().giveBack(ask), endLease: () => returns().endLease(ask), signature: () => p.steps.signature(binding, p.transfer),
    phases: () => s.w.db.prepare('SELECT phase FROM signed_relay_auth WHERE capability_hash=? ORDER BY rowid').all(grant().capability_hash).map(({ phase }) => phase) };
}

for (const kind of ['pay', 'create']) {
  test(`${kind}: a signature request is admitted first, its lease hash is saved before the answer leaves, and only then the lease is given back`, async t => {
    const l = await boundLane(t, kind), held = holdNext(), answer = l.signature();
    try {
      await Promise.race([held.reached, answer.then(() => assert.fail('the signature request ended before it reached the transport'))]);
      const before = l.grant();
      assert.deepEqual([l.phases(), before.lease_hash], [['bind', 'signature'], null]);
      assert.deepEqual(l.giveBack(), { givenBack: false, reason: 'lease-pending' });
      assert.deepEqual(await l.endLease(), { ended: false, reason: 'not-given-back' });
      assert.deepEqual([l.grant(), l.asked], [before, []]);
    } finally { held.open(); }
    const { status, body: { leaseId } } = await answer, leaseHash = sha256Hex(leaseId);
    assert.deepEqual([status, l.grant().lease_hash], [200, leaseHash]);
    assert.deepEqual(l.giveBack(), { givenBack: true });
    assert.equal(leaseNeverUsed(l.s.w.db, l.ask), false);
    assert.deepEqual(await l.endLease(), { ended: true });
    assert.deepEqual(l.asked, [{ address: l.s.wallet.address, leaseHash }]);
    assert.equal(leaseNeverUsed(l.s.w.db, l.ask), true);
    assert.equal(relayRecord(l.s.w.db, 'purchase', kind, { at: l.s.clock.now() }).lane, 'signed');
    assert.deepEqual(await l.p.steps.confirm(l.p.tx), denied);
    assert.deepEqual(transport.calls, ['signature']);
  });

  test(`${kind}: after the grant is given back the relay admits no signature request and asks for no lease`, async t => {
    const l = await boundLane(t, kind);
    assert.deepEqual(l.giveBack(), { givenBack: true });
    const before = l.grant();
    assert.deepEqual(await l.signature(), denied);
    assert.deepEqual([l.phases(), l.grant(), transport.calls], [['bind'], before, []]);
    assert.deepEqual(await l.endLease(), { ended: false, reason: 'never-leased' });
    assert.deepEqual([l.asked, leaseNeverUsed(l.s.w.db, l.ask)], [[], true]);
  });
}

test('a signature request whose answer never comes keeps its grant as it is, also later and after a restart', async t => {
  const l = await boundLane(t, 'pay');
  transport.gate = async () => { transport.gate = null; throw new Error('TEST the answer is lost'); };
  assert.equal((await l.signature()).status, 500);
  const before = l.grant();
  assert.deepEqual([l.phases(), before.lease_hash], [['bind', 'signature'], null]);
  const stays = () => { assert.deepEqual(l.giveBack(), { givenBack: false, reason: 'lease-pending' }); assert.deepEqual(l.grant(), before); };
  stays();
  assert.deepEqual(await l.signature(), denied);
  l.s.clock.at += 86_400_000;
  stays();
  await l.s.restart();
  stays();
  assert.deepEqual([l.asked, transport.calls], [[], ['signature']]);
});

test('the relay record of a lane reads both times, and a payment closes with its lease only after both', async t => {
  const db = openDatabase(':memory:'), now = Date.now, id = 'order';
  t.after(() => db.close());
  const admission = admissionOver(db, { accounts: closeParts(db, { now }).accounts, now }), buyer = await otherBuyer({ db, now, id, admission, network: 'testnet' });
  const lane = payGrant({ db, now, admission }, buyer), returns = createLeaseReturn({ db, giveBackLease: async () => ({ ended: true }) }), ask = { accountId: buyer.accountId, operationId: id, kind: 'pay' };
  const { payload_hash: payloadHash, nonce_fence: nonceFence } = db.prepare('SELECT * FROM write_coordinates').get();
  const read = close => { const { lane, cause } = relayRecord(db, id, 'pay', { at: now(), ...(close && { close: { payloadHash, nonceFence } }) }); return cause ?? lane; };
  lane.bind();
  assert.deepEqual([read(), read(true)], ['signed', 'signed']);
  lane.signature(buyer.transfer);
  lane.lease('ab'.repeat(16));
  assert.deepEqual([read(), read(true)], ['signed', 'grant_leased']);
  returns.giveBack(ask);
  assert.deepEqual([read(), read(true)], ['signed', 'grant_leased']);
  await returns.endLease(ask);
  assert.deepEqual([read(), read(true)], ['signed', 'signed']);

  for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='signed_relay_grants'").all()) db.exec(`DROP TRIGGER ${name}`);
  for (const set of ['given_back_at=NULL', 'lease_ended_at=given_back_at-1', 'given_back_at=0', 'given_back_at=-1,lease_ended_at=0', "given_back_at='x'", "lease_ended_at='x'", 'lease_hash=NULL',
    'given_back_at=signed_at-1', 'signed_at=6,given_back_at=5,lease_ended_at=6', `confirmed_hash='${HASH}'`, `confirmed_canonical_hash='${HASH}'`]) {
    db.exec('SAVEPOINT original; UPDATE signed_relay_grants SET ' + set);
    assert.deepEqual([read(), read(true)], ['grant_differs', 'grant_differs'], set);
    db.exec('ROLLBACK TO original; RELEASE original');
  }
  assert.deepEqual([read(), read(true)], ['signed', 'signed']);
});

test('a grant returned before binding has an unknown lane and accepts no bind', async t => {
  const db = openDatabase(':memory:'), now = Date.now, id = 'order';
  t.after(() => db.close());
  const admission = admissionOver(db, { accounts: closeParts(db, { now }).accounts, now });
  const buyer = await otherBuyer({ db, now, id, admission, network: 'testnet' });
  const pay = payGrant({ db, now, admission }, buyer);
  const returns = createLeaseReturn({ db, giveBackLease: async () => assert.fail('no lease was issued') });
  const ask = { accountId: buyer.accountId, operationId: id, kind: 'pay' };
  assert.equal(relayRecord(db, id, 'pay').lane, 'unsigned');
  assert.deepEqual(returns.giveBack(ask), { givenBack: true });
  assert.deepEqual(await returns.endLease(ask), { ended: false, reason: 'never-leased' });
  assert.throws(() => pay.bind(), { code: 'relay_access_denied', causeCode: 'lease_given_back' });
  assert.deepEqual(relayRecord(db, id, 'pay'), { lane: 'unknown', cause: 'grant_differs' });
});
