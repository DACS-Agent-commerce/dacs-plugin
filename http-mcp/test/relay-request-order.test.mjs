import test from 'node:test';
import assert from 'node:assert/strict';
await import('./helpers/lift-purchase-hold.mjs');
const { payable, sendCreate, sendPayment, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { gatedRelay, until } = await import('./helpers/gated-relay.mjs');

async function sent(t) {
  const s = await signedWorld(t), payment = await sendPayment(s, await payable(s, await sendCreate(s)));
  const count = s.w.db.prepare('SELECT count(*) AS n FROM signed_relay_auth WHERE capability_hash=?');
  const effects = () => [count.get(payment.relay.capabilityHash).n, s.node.confirms.length, s.node.broadcasts.length];
  const before = effects();
  async function denied(call, phase, cause, logger = s.logger) {
    const start = logger.lines.length;
    assert.deepEqual(await call(), { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } });
    assert.deepEqual(logger.lines.slice(start).map(line => JSON.parse(line))
      .filter(line => line.event === 'native_wallet_signed_refused').map(line => line.fields), [{ phase, cause }]);
    assert.deepEqual(effects(), before);
  }
  return { s, payment, denied };
}

test('wallet authentication, request bodies and broadcast claims keep their own refusal causes', async t => {
  const { s, payment, denied } = await sent(t), { steps, tx, transfer, leaseId } = payment;
  for (const elapsed of [0, 56 * 60_000]) {
    s.clock.at += elapsed;
    const headers = { ...s.header(), signature: '00'.repeat(64) };
    await denied(() => steps.bind({ headers: {} }), 'bind', 'signed_relay_header_invalid');
    await denied(() => steps.signature({}, transfer, { headers }), 'signature', 'signed_relay_signature_invalid');
    await denied(() => steps.signature({}, { ...transfer, nonce: transfer.nonce + 1 }), 'signature', 'signed_relay_body_invalid');
    await denied(() => steps.confirm(tx, { headers }), 'confirmTx', 'signed_relay_signature_invalid');
    await denied(() => steps.confirm({ ...tx, hash: 'invalid' }), 'confirmTx', 'signed_relay_transaction_invalid');
    await denied(() => steps.confirm({ ...tx, signature: { ...tx.signature, data: 'other' } }), 'confirmTx', 'signed_relay_request_mismatch');
    await denied(() => steps.broadcast({}), 'broadcastTx', 'signed_relay_transaction_invalid');
    await denied(() => steps.claim(leaseId, tx.hash, { headers }), 'broadcast', 'signed_relay_signature_invalid');
    await denied(() => steps.claim(leaseId, 'invalid'), 'broadcast', 'signed_relay_body_invalid');
    await denied(() => steps.claim(leaseId, 'f'.repeat(64)), 'broadcast', 'signed_relay_refused');
    await denied(() => steps.claim('f'.repeat(32), tx.hash), 'broadcast', 'signed_relay_refused');
  }
});

test('the retained broadcast alone answers a repeated confirmation within the grant window', async t => {
  const { s, payment } = await sent(t), g = await gatedRelay(s), at = s.clock.at;
  const phases = () => s.w.db.prepare('SELECT phase FROM signed_relay_auth WHERE capability_hash=?')
    .all(payment.relay.capabilityHash).map(row => row.phase);
  s.clock.at += 13 * 60_000;
  await g.buyer('later').bind();
  assert.deepEqual(phases(), ['broadcastTx']);
  s.clock.at = at;
  const answer = await payment.steps.confirm(payment.tx);
  assert.deepEqual([answer.status, answer.body.error], [403, 'signed_relay_already_forwarded']);
  assert.deepEqual(phases(), ['broadcastTx']);
  assert.deepEqual([s.node.confirms.length, s.node.broadcasts.length], [2, 2]);
});

test('a busy connection checks the wallet and the binding request before naming a broadcast', async t => {
  const { s, payment, denied } = await sent(t), { steps, transfer } = payment;
  const g = await gatedRelay(s), other = g.buyer('other');
  g.watch('sent', payment.relay);
  const fence = await g.fence(other.wallet.address), pending = other.bind();
  try {
    await until('the other bind is admitted', () => other.admissions() === 1);
    await denied(() => steps.bind({ headers: {} }), 'bind', 'signed_relay_header_invalid', g.logger);
    await denied(() => steps.signature(null, transfer), 'signature', 'signed_relay_body_invalid', g.logger);
    const answer = await steps.signature({}, transfer);
    assert.deepEqual([answer.status, answer.body.error], [403, 'signed_relay_already_forwarded']);
  } finally {
    await fence.release();
    assert.equal((await pending).status, 200);
  }
});
