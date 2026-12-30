import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFlow, signedWorld, confirm, broadcast } from './helpers/signed-relay-world.mjs';
import { BINDING_PATH } from './helpers/relay-world.mjs';
import { ended, leaseId, leaseHash, returning } from './helpers/lease-return.mjs';

async function agreement(t) {
  const s = await signedWorld(t), { w } = s, { relay, tx } = await createFlow(s);
  const { address } = s.wallet, { capability } = relay;
  const access = w.relayAccess.admit({ presented: capability, wallet: address, phase: 'readback' });
  const request = { phase: 'give-back', address, leaseHash };
  const ask = (body = request, options) => s.post(BINDING_PATH, body, { capability, headers: {}, ...options });
  const send = body => {
    const input = { access, headers: s.header(), body, rawBody: JSON.stringify(body) };
    return body.method ? w.admission.admitExecute(input) : w.admission.admitBinding(input);
  };
  send({ phase: 'bind', address });
  const signature = { phase: 'signature', address, binding: {} };
  send(signature);
  w.admission.recordLease({ access, leaseId });
  const grant = () => w.db.prepare("SELECT * FROM signed_relay_grants WHERE kind='create'").get();
  const use = call => { w.admission.giveBackLease = returning(w, s.clock.now, call).giveBackLease; };
  return { s, w, capability, tx, address, access, request, ask, send, signature, grant, use };
}

test('the installed relay does not end a lease it never gave, so the wallet stays held, and plain release stays refused', async t => {
  const { s, w, address, ask, grant } = await agreement(t), before = grant();
  assert.equal(typeof w.nativeTransport.giveBackLease, 'function');
  assert.equal((await ask({ phase: 'release', address, leaseId })).status, 403);
  assert.deepEqual(grant(), before);
  for (const time of ['first', 'second']) {
    assert.deepEqual(await ask(), { status: 200, body: { givenBack: true, ended: false, reason: 'unreadable' } }, `the ${time} return`);
    // The return closes the grant, and only the client's answer that the lease has ended would count as never used.
    const at = s.clock.now(), saved = grant();
    assert.deepEqual({ ...saved }, { ...before, given_back_at: saved.given_back_at, expires_at: Math.min(before.expires_at, saved.given_back_at) });
    assert.ok(saved.given_back_at <= at);
    assert.equal(saved.lease_ended_at, null);
    assert.equal(w.delivery.neverLeased('purchase'), false);
  }
});

test('return requires the origin, account, purchase link, wallet and exact lease hash even after expiry', async t => {
  const { s, w, capability, address, request, ask, grant, use } = await agreement(t), calls = [], before = grant();
  use(input => { calls.push(input); return { ended: true }; });
  for (const options of [{ origin: 'https://other.invalid' }, { capability: 'a'.repeat(43) }, { capability: null }]) {
    assert.equal((await ask(request, options)).status, 403);
  }
  for (const body of [{ ...request, leaseHash: 'ee'.repeat(32) }, { ...request, leaseHash: leaseHash.toUpperCase() },
    { ...request, address: null }, { ...request, address: 'another' }, { ...request, leaseId }, { ...request, consumedByHash: 'no' }]) {
    assert.equal((await ask(body)).status, 403);
  }
  const account = s.state.account;
  s.state.account = 'another';
  assert.equal((await ask()).status, 403);
  s.state.account = account;
  assert.deepEqual(grant(), before);
  assert.deepEqual(calls, []);
  const past = new Date(s.clock.now() - 1).toISOString();
  w.db.prepare('UPDATE operations SET expires_at=?, handoff_expires_at=?').run(past, past);
  w.db.prepare('UPDATE relay_capabilities SET expires_at=?').run(past);
  assert.equal(w.relayAccess.admit({ presented: capability, wallet: address, phase: 'readback' }).live, false);
  assert.equal(w.delivery.neverLeased('purchase'), false);
  assert.deepEqual(await ask(), { status: 200, body: ended });
  assert.deepEqual(await ask(), { status: 200, body: ended });
  assert.deepEqual(calls, [{ address, leaseHash }]);
  assert.equal(w.delivery.neverLeased('purchase'), true);
});

test('an Agreement return bars later signed admissions across processes while the end is pending and after it is saved', async t => {
  const { s, w, address, grant, send, tx, signature, access, ask, use } = await agreement(t);
  const admissions = () => w.db.prepare('SELECT * FROM signed_relay_auth ORDER BY rowid').all();
  const before = admissions();
  function sealed() {
    assert.equal(w.admission.hasLiveCreateGrant(access), false);
    for (const body of [{ phase: 'bind', address }, signature, confirm(tx),
      { phase: 'broadcast', address, leaseId, hash: tx.hash }, broadcast({ response: { data: { valid: true, transaction: tx } } })]) {
      assert.throws(() => send(body), { code: 'relay_access_denied', causeCode: body.phase === 'broadcast' ? 'signed_relay_refused' : 'lease_given_back' });
    }
    assert.throws(() => w.admission.recordLease({ access, leaseId }), { code: 'relay_access_denied' });
    assert.deepEqual(admissions(), before);
    assert.deepEqual([s.node.confirms, s.node.broadcasts], [[], []]);
  }
  use(() => ({ ended: false, reason: 'signed' }));
  assert.deepEqual(await ask(), { status: 200, body: { givenBack: true, ended: false, reason: 'signed' } });
  assert.equal(grant().lease_ended_at, null);
  sealed();
  w.db.prepare("UPDATE operations SET withdrawn_at=? WHERE id='purchase'").run(new Date(s.clock.now()).toISOString());
  assert.equal(w.delivery.neverLeased('purchase'), false);
  const child = fileURLToPath(new URL('./helpers/lease-binding-child.mjs', import.meta.url));
  const result = spawnSync('timeout', ['--kill-after=30', '60', process.execPath, child,
    join(s.dir, 'app.sqlite'), String(s.clock.now())], { encoding: 'utf8', timeout: 95000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(grant().lease_ended_at, s.clock.now());
  sealed();
  assert.equal(w.delivery.neverLeased('purchase'), true);
  assert.deepEqual(await ask(), { status: 200, body: ended });
});

test('a saved Agreement confirmation keeps its lease and the request held', async t => {
  const { w, ask, grant, use, tx, send } = await agreement(t), calls = [];
  use(input => { calls.push(input); return { ended: true }; });
  send(confirm(tx));
  const before = grant();
  assert.equal(before.confirmed_hash, tx.hash);
  assert.equal((await ask()).status, 403);
  assert.deepEqual(calls, []);
  assert.deepEqual(grant(), before);
  assert.equal(w.delivery.neverLeased('purchase'), false);
});

test('retained Agreement dispatch evidence keeps the lease and the signed lane held', async t => {
  const { w, ask, grant, use, tx } = await agreement(t), calls = [], before = grant();
  use(input => { calls.push(input); return { ended: true }; });
  w.db.prepare(`INSERT INTO agreement_create_events
    SELECT delivery_id,1,'browser-stage',?,created_at FROM agreement_create_deliveries`)
    .run(JSON.stringify({ stage: 'broadcast-started', hash: tx.hash }));
  assert.equal((await ask()).status, 403);
  assert.deepEqual(calls, []);
  assert.deepEqual(grant(), before);
  assert.throws(() => w.db.prepare('UPDATE signed_relay_grants SET given_back_at=?,expires_at=?').run(before.signed_at, before.signed_at), /lease/);
  assert.equal(w.delivery.neverLeased('purchase'), false);
});

for (const stage of ['reservation', 'dispatch']) {
  test(`Agreement confirmation checks the purchase wallet link at ${stage}`, async t => {
    const { w, address, access, tx, send, grant } = await agreement(t);
    const check = stage === 'reservation' ? () => send(confirm(tx)) : w.admission.currentAuthorization({
      access, requestHash: send(confirm(tx)).requestHash, nativeTransport: w.nativeTransport,
    });
    const before = grant();
    assert.equal(w.db.prepare('UPDATE wallets SET link_challenge_id=? WHERE address=?').run('later-link', address).changes, 1);
    assert.throws(check, { causeCode: 'signed_relay_refused' });
    assert.deepEqual(grant(), before);
  });
}
