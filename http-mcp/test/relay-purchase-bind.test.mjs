import test from 'node:test';
import assert from 'node:assert/strict';
import { ALREADY_FORWARDED, RelayAccessError } from '../src/wallet/relay-access.mjs';
import { databaseRows } from './helpers/database-rows.mjs';
import { approvePayment, broadcast, confirm, createFlow, issue, signedWorld } from './helpers/signed-relay-world.mjs';

async function purchase(t, kind) {
  const s = await signedWorld(t), { w } = s, { db, admission } = w;
  const address = s.wallet.address, at = new Date(w.clock.now()).toISOString();
  let relay, tx;
  if (kind === 'create') {
    ({ relay, tx } = await createFlow(s));
  } else {
    const proof = admission.preparePaymentGrant({ operationId: 'purchase' });
    approvePayment(w);
    relay = issue(w, 'pay', undefined, proof);
  }
  const delivery = db.prepare("SELECT delivery_id FROM agreement_create_deliveries WHERE operation_id='purchase'").get();
  db.prepare(`INSERT INTO purchase_session_recovery
    SELECT 'purchase', account_id, address, link_challenge_id, ?, ?, 'start', 'active', 1, ?, ?
    FROM wallets WHERE address = ?`).run('1'.repeat(64), delivery?.delivery_id ?? 'delivery', at, at, address);
  const access = w.relayAccess.admit({ presented: relay.capability, wallet: address, phase: 'bind' });
  const grant = () => db.prepare('SELECT * FROM signed_relay_grants WHERE capability_hash = ?').get(access.capabilityHash);
  const admit = body => {
    const check = body.method ? admission.admitExecute : admission.admitBinding;
    return check({ access, body, rawBody: JSON.stringify(body), headers: s.header() });
  };
  const bind = () => admit({ phase: 'bind', address });
  const pause = () => db.prepare("INSERT INTO stop_suspensions VALUES ('purchase', ?, 'stopped', 'view')").run(at);
  const refused = () => {
    const before = databaseRows(db);
    assert.throws(bind, error => error instanceof RelayAccessError && error.causeCode === 'signed_relay_refused');
    assert.equal(databaseRows(db), before);
  };
  return { db, grant, bind, refused, pause, admission, admit, access, tx, address };
}

for (const kind of ['create', 'pay']) {
  for (const reason of ['pause', 'seller suspension', 'new wallet link']) {
    test(`a ${kind} bind checks the saved ${reason} before taking the lane`, async t => {
      const { db, grant, bind, refused, pause } = await purchase(t, kind);
      assert.equal(grant().lane_stage, 'unsigned');
      const { state } = db.prepare("SELECT state FROM operations WHERE id='purchase'").get();
      const { wallet } = grant();
      const link = db.prepare('SELECT link_challenge_id FROM wallets WHERE address=?').get(wallet);
      const setLink = db.prepare('UPDATE wallets SET link_challenge_id=? WHERE address=?');
      if (reason === 'pause') pause();
      if (reason === 'seller suspension') db.exec("UPDATE operations SET state=json_set(state, '$.protocol.sellerSuspension', json('{}')) WHERE id='purchase'");
      if (reason === 'new wallet link') setLink.run('second', wallet);
      refused();
      assert.equal(grant().lane_stage, 'unsigned');
      assert.equal(db.prepare('SELECT count(*) AS n FROM signed_relay_auth').get().n, 0);
      if (reason === 'pause') db.exec("DELETE FROM stop_suspensions WHERE operation_id='purchase'");
      if (reason === 'seller suspension') db.prepare("UPDATE operations SET state=? WHERE id='purchase'").run(state);
      if (reason === 'new wallet link') setLink.run(link.link_challenge_id, wallet);
      assert.equal(bind().phase, 'bind');
      assert.equal(grant().lane_stage, 'signed');
    });
  }
}

test('a paused bind preserves an admitted broadcast for readback', async t => {
  const { grant, bind, refused, pause, admission, admit, access, tx, address } = await purchase(t, 'create');
  const leaseId = 'c0ffee00'.repeat(4);
  bind();
  admit({ phase: 'signature', address, binding: {} });
  admission.recordLease({ access, leaseId });
  admit(confirm(tx));
  admit({ phase: 'broadcast', address, hash: tx.hash, leaseId });
  admit(broadcast({ response: { data: { valid: true, transaction: tx } } }));
  pause();
  refused();
  assert.equal(grant().lane_stage, 'signed');
  assert.equal(grant().confirmed_hash, tx.hash);
  assert.throws(() => admission.refuseAfterBroadcast(access), { causeCode: ALREADY_FORWARDED });
});
