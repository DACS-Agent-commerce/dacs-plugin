import test from 'node:test';
import assert from 'node:assert/strict';
await import('./helpers/lift-purchase-hold.mjs');
const { broadcast, confirm, payable, sendCreate, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { gatedRelay, until } = await import('./helpers/gated-relay.mjs');
const { BINDING_PATH, PUBLIC_ORIGIN, RPC_PATH } = await import('./helpers/relay-world.mjs');
const { RELAY_ACCESS_HEADER } = await import('../src/wallet/relay-access.mjs');

// Hold a passive read at its turn in the same purchase queue. Let it finish only after the router sees the page leave.
async function leaveInQueue(s, gate, payment, path, body) {
  const { relay, steps, tx } = payment;
  gate.watch('read', relay);
  gate.hold('read');
  const first = steps.readback(tx.hash);
  await until('read proves its account', () => gate.held('read'));
  gate.take('read')();
  await until('read has its turn', () => gate.held('read'));

  gate.watch('page', relay);
  const controller = new AbortController();
  const waiting = fetch(s.w.origin + path, { method: 'POST', signal: controller.signal, body: JSON.stringify(body),
    headers: { origin: PUBLIC_ORIGIN, 'content-type': 'application/json', [RELAY_ACCESS_HEADER]: relay.capability, ...s.header() } });
  // RPC also proves its account before parsing the body. The last proof here is just before joining the queue.
  const proofs = path === RPC_PATH ? 2 : 1;
  await until('page joins the queue', () => gate.asked('page') >= proofs);
  assert.equal(gate.asked('page'), proofs);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await until('page connection closes', () => gate.left('page'));
  gate.answer('read');
  assert.equal((await first).status, 403);
  // This router denies passive reads. A second read completing proves the queued turn finished.
  gate.watch('drain', relay);
  assert.equal((await steps.readback(tx.hash)).status, 403);
  // One final check for the first read and the proof at the page's turn.
  return { asked: gate.asked('page'), expected: proofs + 2 };
}

for (const phase of ['claim', 'confirmTx', 'broadcastTx']) {
  test('a page that leaves while ' + phase + ' is queued keeps the saved payment state for readback', async t => {
    const s = await signedWorld(t), origin = s.w.origin, payment = await payable(s, await sendCreate(s));
    const { steps, tx, transfer, relay } = payment, gate = await gatedRelay(s);
    const leaseId = await steps.lease(transfer);
    let path = RPC_PATH, body = confirm(tx);
    if (phase !== 'confirmTx') {
      const confirmed = await steps.confirm(tx);
      assert.equal(confirmed.status, 200);
      if (phase === 'claim') {
        path = BINDING_PATH;
        body = { phase: 'broadcast', address: s.wallet.address, leaseId, hash: tx.hash };
      } else {
        assert.equal((await steps.claim(leaseId, tx.hash)).status, 200);
        body = broadcast(confirmed.body);
      }
    }

    const binding = t.mock.method(s.w.admission, 'admitBinding'), execute = t.mock.method(s.w.admission, 'admitExecute');
    const saved = () => ({
      grant: s.w.db.prepare('SELECT * FROM signed_relay_grants WHERE capability_hash=?').get(relay.capabilityHash),
      requests: s.w.db.prepare('SELECT * FROM signed_relay_auth WHERE capability_hash=? ORDER BY rowid').all(relay.capabilityHash),
      confirms: s.node.confirms.length, broadcasts: s.node.broadcasts.length,
    });
    const before = saved();
    const { asked, expected } = await leaveInQueue(s, gate, payment, path, body);
    assert.deepEqual([binding.mock.callCount(), execute.mock.callCount()], [0, 0]);
    assert.deepEqual(saved(), before);
    assert.equal(asked, expected);
    assert.equal(before.grant.lane_stage, 'signed');
    assert.equal(before.grant.confirmed_hash, phase === 'confirmTx' ? null : tx.hash);
    // Read through the original router with the retained journal and the buyer's capability.
    s.w.origin = origin;
    const read = await steps.readback(tx.hash);
    assert.deepEqual([read.status, read.body.error], phase === 'confirmTx' ? [403, 'relay_access_denied'] : [500, 'not_issued']);
    assert.deepEqual(saved(), before);
  });
}
