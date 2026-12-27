// How long the server keeps the admissions of a signed grant. The clean-up runs with the next buyer's request.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AUTH_LIMIT, AUTH_RETENTION_MS } from '../src/wallet/relay-record.mjs';
import { ended, leaseHash, leaseId, payment, returning } from './helpers/lease-return.mjs';
import { admissionOver, otherBuyer, payGrant } from './helpers/payment-close-world.mjs';
import { confirm, createFlow, signedWorld } from './helpers/signed-relay-world.mjs';

const HOUR = 3600000;
const rows = (db, key) => db.prepare('SELECT phase FROM signed_relay_auth WHERE capability_hash=? ORDER BY rowid').all(key).map(({ phase }) => phase);

// Another buyer's bind on a new admission runs the clean-up at once.
async function cleanUp(db, { accounts, now, network = 'demos-testnet', name }) {
  const admission = admissionOver(db, { accounts, now });
  const other = await otherBuyer({ db, id: 'other-' + name, accountId: 'buyer-' + name, now, network, admission });
  payGrant({ db, admission, now }, other).bind();
}

async function agreement(t) {
  const s = await signedWorld(t), { w } = s, { relay, tx } = await createFlow(s), { address } = s.wallet;
  const access = w.relayAccess.admit({ presented: relay.capability, wallet: address, phase: 'readback' });
  const send = body => {
    const input = { access, headers: s.header(), body, rawBody: JSON.stringify(body) };
    return body.method ? w.admission.admitExecute(input) : w.admission.admitBinding(input);
  };
  send({ phase: 'bind', address });
  send({ phase: 'signature', address, binding: {} });
  w.admission.recordLease({ access, leaseId });
  const grant = () => w.db.prepare("SELECT * FROM signed_relay_grants WHERE kind='create'").get();
  return { s, w, tx, send, grant, db: w.db, giveBack: call => returning(w, s.clock.now, call).giveBackLease({ access, address, leaseHash }) };
}

for (const [name, wait] of [['an hour', HOUR], ['a day', 24 * HOUR]]) {
  test('a payment lease can be given back after ' + name, async t => {
    const { w, grant, giveBack } = await payment(t), { db } = w.opened, key = grant().capability_hash;
    w.clock.at += wait;
    await cleanUp(db, { accounts: w.opened.world.accounts, now: w.clock.now, name: 'payment' });
    assert.deepEqual(rows(db, key), ['bind', 'signature']);
    assert.equal(w.parts().signedLane({ operationId: w.id, kind: 'pay' }), 'signed');
    assert.deepEqual(await giveBack(() => ({ ended: true })), ended);
    assert.deepEqual([grant().given_back_at, grant().lease_ended_at], [w.clock.now(), w.clock.now()]);
  });

  test('an Agreement lease can be given back after ' + name, async t => {
    const { s, w, db, grant, giveBack } = await agreement(t), key = grant().capability_hash;
    s.clock.at += wait;
    await cleanUp(db, { accounts: w.accounts, now: s.clock.now, name: 'agreement' });
    assert.deepEqual(rows(db, key), ['bind', 'signature']);
    assert.deepEqual(await giveBack(() => ({ ended: true })), ended);
    assert.equal(grant().lease_ended_at, s.clock.now());
  });
}

test('an open lease keeps no more admissions than the limit of a grant', async t => {
  const { s, w, db, send, grant, giveBack } = await agreement(t), key = grant().capability_hash, { address } = s.wallet;
  for (let count = 2; count < AUTH_LIMIT; count += 1) send({ phase: 'bind', address });
  assert.throws(() => send({ phase: 'bind', address }), { code: 'relay_access_denied' });
  s.clock.at += 24 * HOUR;
  await cleanUp(db, { accounts: w.accounts, now: s.clock.now, name: 'limit' });
  assert.equal(rows(db, key).length, AUTH_LIMIT);
  assert.deepEqual(await giveBack(() => ({ ended: true })), ended);
});

test('the admissions of a confirmed grant go after the retention time', async t => {
  const { s, w, db, tx, send, grant } = await agreement(t), key = grant().capability_hash;
  send(confirm(tx));
  assert.equal(grant().confirmed_hash, tx.hash);
  s.clock.at += AUTH_RETENTION_MS;
  await cleanUp(db, { accounts: w.accounts, now: s.clock.now, name: 'first' });
  assert.deepEqual(rows(db, key), ['bind', 'signature', 'confirmTx']);
  s.clock.at += 1;
  await cleanUp(db, { accounts: w.accounts, now: s.clock.now, name: 'second' });
  assert.deepEqual(rows(db, key), []);
  assert.equal(grant().confirmed_hash, tx.hash);
});
