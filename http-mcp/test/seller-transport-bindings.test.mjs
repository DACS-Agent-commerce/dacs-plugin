// One seller transport per buyer session, built by the installed client from that session's own parts and with no buyer key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { client, effectBoundary, sellerComposition } from './helpers/seller-composition-world.mjs';

const { endpointProofFor } = await import('../src/sdk/seller-transport-inputs.mjs');

test('two buyers use distinct delegated seller transports without a client key', async (t) => {
  const world = await sellerComposition(t);
  const buyers = [await world.buyer(), await world.buyer()], sessions = buyers.map(world.sessionOf);
  const parts = sessions.map(({ admission: { binding, currentLocal }, transportOptions: { authority, delegatedCommandsFor }, sessionPolicyFor }) => {
    const boundary = effectBoundary({ binding, currentLocal, stopped: () => world.stop, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS });
    return { authority, binding, sessionPolicyFor, endpointProofFor, effectBoundary: boundary, delegatedCommandsFor };
  });
  const transports = parts.map((options) => client.createSourceDemoSellerTransport(options));
  assert.equal(new Set([...sessions.map(({ binding }) => binding), ...sessions.map(({ sessionPolicyFor }) => sessionPolicyFor), ...parts.map((part) => part.effectBoundary), ...transports]).size, 8, 'nothing is shared');

  for (const [index, transport] of transports.entries()) {
    const { effectBoundary: boundary, ...options } = parts[index];
    for (const name of ['sessionPolicyFor', 'endpointProofFor', 'delegatedCommandsFor']) assert.equal(transport[name], options[name], name);
    assert.equal(transport.effectBoundary, boundary);
    assert.deepEqual([Reflect.ownKeys(boundary), Object.isFrozen(boundary)], [['signerFor'], true], 'no fence, no key and no brand');
    assert.throws(() => transport.effectBoundary.signerFor(), { code: 'session_signer_unsupported' });
    const { authority, binding } = parts[1 - index];
    for (const foreign of [{ authority }, { binding }, { binding: { ...options.binding } }]) {
      assert.throws(() => client.createSourceDemoSellerTransport({ ...parts[index], ...foreign }), { code: 'authority_unbound' });
    }
    assert.throws(() => client.createSourceDemoSellerTransport({ ...parts[index], sessionSignerFor: () => null }), { code: 'session_signer_unsupported' });
  }

  // Inside one buyer's own action, the other buyer's policy still refuses that purchase.
  const order = await world.order(buyers[0]);
  let checked = 0;
  world.atEntry = () => {
    assert.equal(sessions[0].sessionPolicyFor(world.row(order)).expiresAt, Date.parse(world.row(order).terms.approvalExpiresAt));
    assert.throws(() => sessions[1].sessionPolicyFor(world.row(order)));
    checked += 1;
  };
  await world.begin('agreementBeginRequest', { ...order.args, address: buyers[0].wallet.address });
  assert.deepEqual([checked, world.forbidden, world.sends], [1, [], []]);
});
