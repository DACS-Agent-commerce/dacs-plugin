import test from 'node:test';
import assert from 'node:assert/strict';
import { sellerComposition } from './helpers/seller-composition-world.mjs';

// Observe the client's own last check, before the connector records a request.
function beforeWrite(world, change) {
  const { send } = world, checks = [];
  world.send = request => send({ ...request, beforeTransmit() {
    change();
    try {
      request.beforeTransmit();
      checks.push('current');
    } catch (error) {
      checks.push(error.code);
      throw error;
    }
  } });
  return checks;
}

test('begin checks a terminal purchase before writing and an expired session before reserving', async t => {
  const world = await sellerComposition(t);
  async function ready() {
    const order = await world.order(await world.buyer()), { wallet } = order.buyer;
    const { message } = await world.begin('agreementBeginRequest', { ...order.args, address: wallet.address });
    const buyerProofSignature = Buffer.from(wallet.signBytes(message)).toString('base64url');
    return { order, accept: () => world.begin('agreementBeginAccept', { ...order.args, buyerProofSignature }) };
  }
  const live = await ready(), closing = await ready(), late = await ready();
  world.forget();
  let close = false;
  const checks = beforeWrite(world, () => {
    if (close) world.save(closing.order, {}, { status: 'cancelled' });
  });
  await live.accept();
  assert.deepEqual(checks, ['current']);
  assert.equal(world.sends.length, 1);
  world.forget();
  close = true;
  await assert.rejects(closing.accept(), { code: 'approval_terminal' });
  assert.deepEqual(checks, ['current', 'approval_terminal']);
  assert.equal(world.row(closing.order).status, 'cancelled');
  assert.deepEqual(world.sends, []);

  const original = world.row(late.order);
  world.clock = original.state.protocol.sessionBegin.scope.expiresAt;
  await assert.rejects(late.accept(), { code: 'session_key_expired' });
  assert.equal(world.row(late.order).state.protocol.sellerRequests, undefined);
  assert.deepEqual(checks, ['current', 'approval_terminal']);
  assert.deepEqual(world.sends, []);
});

test('a changed signed delegation stops the request before its first byte', async t => {
  const world = await sellerComposition(t), buyer = await world.buyer();
  const first = await world.order(buyer), next = await world.order(buyer);
  for (const order of [first, next]) {
    const job = await world.agreed(order);
    job.committable = false;
  }
  const delegation = order => world.row(order).state.protocol.sessionDelegation;
  const other = delegation(first);
  assert.notDeepEqual(other, delegation(next));
  assert.equal(other.payload.buyer, delegation(next).payload.buyer);
  let replace = false;
  const checks = beforeWrite(world, () => {
    if (replace) world.save(next, { sessionDelegation: other });
  });
  world.forget();
  await world.facade.agreementSubmit(first.args);
  assert.deepEqual(checks, ['current']);
  assert.equal(world.sends.length, 1);
  world.forget();
  replace = true;
  await world.facade.agreementSubmit(next.args);
  assert.deepEqual(checks, ['current', 'approval_revision_changed']);
  assert.deepEqual(world.sends, []);
  assert.equal(world.row(next).status, 'agreement_pending');
});
