// A payment whose lease the wallet gave back unused, over the mounted signed relay: the server's own close needs the whole saved proof
// of the return, and the relay names a grant that was given back before it compares its time.
import { transport } from './helpers/signed-transport-calls.mjs';
import './helpers/lift-purchase-hold.mjs';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { separateConnections } from './fixtures/purchase-record.mjs';

separateConnections();

const { openDatabase } = await import('../src/store/database.mjs');
const { createLeaseReturn } = await import('../src/wallet/lease-return.mjs');
const { admissionOver, closeParts, copies, endCancelled, MINUTE, otherBuyer, payGrant, recordOf, relayPayment } = await import('./helpers/payment-close-world.mjs');

const HASH = 'e5'.repeat(32), held = { name: 'OperationError', code: 'payment_close_refused', message: 'This payment is still unresolved. The wallet remains held.' };
beforeEach(() => { transport.calls.length = 0; transport.gate = null; });

function refuses(parts, input, cause, note) {
  const before = recordOf(parts.db), logged = parts.causes().length;
  assert.throws(() => parts.closePayment(input), held, note);
  assert.deepEqual([parts.causes().slice(logged), recordOf(parts.db) === before], [[cause], true], note);
}

/** A payment behind the relay that got its lease, the two steps of a return over its store, and the client's question about it. */
async function leasedPayment(t) {
  const r = await relayPayment(t), { body: { binding } } = await r.p.steps.bind();
  assert.equal((await r.p.steps.signature(binding, r.p.transfer)).status, 200);
  transport.calls.length = 0;
  const returns = createLeaseReturn({ db: r.s.w.db, giveBackLease: async () => ({ ended: true }), now: r.s.clock.now }), ask = { accountId: 'acct-relay', operationId: r.id, kind: 'pay' };
  return { ...r, input: await r.input(), giveBack: () => returns.giveBack(ask), endLease: () => returns.endLease(ask) };
}

test('a payment with a lease closes only after the lease was given back and ended, and then ends as cancelled', async t => {
  const w = await leasedPayment(t), { parts, input, id } = w;
  refuses(parts(), input, 'grant_leased', 'a lease in the wallet');
  assert.deepEqual(w.giveBack(), { givenBack: true });
  refuses(parts(), input, 'grant_leased', 'the first time alone');
  // Copies of the same store: neither a later clock nor swept admissions take the place of the second time.
  const later = copies(t, w.s.w.db, { now: () => w.s.clock.now() + 13 * MINUTE });
  refuses(later(), input, 'grant_leased', 'a later clock');
  const swept = later();
  swept.run('DELETE FROM signed_relay_auth');
  refuses(swept, input, 'grant_leased', 'no admission left');

  assert.deepEqual(await w.endLease(), { ended: true });
  assert.equal(parts().closePayment(input), 'closed');
  assert.deepEqual([parts().grant(id).expires_at, parts().all('SELECT 1 FROM relay_capabilities WHERE capability_hash=?', parts().grant(id).capability_hash), parts().status(id)], [0, [], 'payment_handoff'], 'the close alone ends nothing');
  assert.equal(parts().closePayment(input), 'closed', 'the same close again answers the same');
  assert.equal(endCancelled(parts(), input).status, 'cancelled');
  assert.deepEqual(transport.calls, [], 'after the lease no request reached the client');
});

test('a return whose saved proof is not whole closes nothing', async t => {
  const w = await leasedPayment(t), { input } = w;
  w.giveBack();
  await w.endLease();
  const open = copies(t, w.s.w.db, { now: w.s.clock.now });
  assert.equal(open().closePayment(input), 'closed', 'the comparison payment closes');
  for (const [name, cause, change] of [
    ['no first time', 'grant_differs', 'UPDATE signed_relay_grants SET given_back_at=NULL'],
    ['no second time', 'grant_leased', 'UPDATE signed_relay_grants SET lease_ended_at=NULL'],
    ['given back before the signing', 'grant_differs', 'UPDATE signed_relay_grants SET given_back_at=signed_at-1'],
    ['ended before it was given back', 'grant_differs', 'UPDATE signed_relay_grants SET lease_ended_at=given_back_at-1'],
    ['times that are text', 'grant_differs', "UPDATE signed_relay_grants SET given_back_at='x',lease_ended_at='y'"],
    ['a lease hash that is none', 'admissions_broken', "UPDATE signed_relay_grants SET lease_hash='x' WHERE kind='pay'"],
    ['a confirmed transaction', 'grant_differs', `UPDATE signed_relay_grants SET confirmed_hash='${HASH}',confirmed_canonical_hash='${HASH}'`],
    ['no signature admission', 'admissions_broken', "DELETE FROM signed_relay_auth WHERE phase='signature'"],
    ['no admission soon after the signing', 'admissions_broken', 'DELETE FROM signed_relay_auth'],
    ['an admitted confirmation', 'admissions_broken', `INSERT INTO signed_relay_auth SELECT '${HASH}',capability_hash,'${HASH}','confirmTx',max(admitted_at) FROM signed_relay_auth JOIN signed_relay_grants USING (capability_hash) WHERE kind='pay'`],
  ]) {
    const copy = open();
    for (const { name: trigger } of copy.all("SELECT name FROM sqlite_schema WHERE type='trigger'")) copy.db.exec(`DROP TRIGGER ${trigger}`);
    copy.db.exec(change.startsWith('UPDATE') && !change.includes('WHERE') ? `${change} WHERE kind='pay'` : change);
    refuses(copy, input, cause, name);
  }
});

test('the relay refuses each later request of a grant that was given back by that name', async t => {
  const db = openDatabase(':memory:'), now = Date.now, id = 'order';
  t.after(() => db.close());
  const admission = admissionOver(db, { accounts: closeParts(db, { now }).accounts, now });
  for (const [name, leased] of [['bound', false], ['leased', true]]) {
    const buyer = await otherBuyer({ db, now, id: `${id}-${name}`, accountId: `buyer-${name}`, admission, network: 'testnet' }), lane = payGrant({ db, now, admission }, buyer);
    lane.bind();
    if (leased) { lane.signature(buyer.transfer); lane.lease('ab'.repeat(16)); }
    const returns = createLeaseReturn({ db, giveBackLease: async () => ({ ended: true }) }), ask = { accountId: buyer.accountId, operationId: buyer.id, kind: 'pay' };
    assert.deepEqual(returns.giveBack(ask), { givenBack: true });
    const before = recordOf(db);
    for (const step of [() => lane.bind(), () => lane.signature(buyer.transfer), () => lane.lease('cd'.repeat(16))]) assert.throws(step, { code: 'relay_access_denied', causeCode: 'lease_given_back' }, name);
    assert.equal(recordOf(db), before, name);
  }
});
