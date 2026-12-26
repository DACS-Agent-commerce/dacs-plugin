// The gate every seller action passes, over a buyer session whose seller transport was refused: the action gets that refusal before the
// Listing is verified, a policy is asked or the session's service runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sellerComposition } from './helpers/seller-composition-world.mjs';

test('an action of a buyer session without a seller transport is refused at the gate', async (t) => {
  const world = await sellerComposition(t), buyer = await world.buyer(), order = await world.order(buyer), { address } = buyer.wallet;
  await world.begun(order);
  const session = world.sessionOf(buyer), refusal = Object.assign(new Error('TEST-transport-held'), { code: 'profile_not_admitted' });
  const calls = {
    'an order step': () => world.facade.agreementIdentity({ ...order.args, address }),
    'a begin step': () => world.begin('agreementBeginRequest', { ...order.args, address }),
    'a recheck': () => world.gate.dispatchBuyerRecheck({ operation: world.row(order), invoke: () => assert.fail('the recheck started') }),
  };
  const saved = JSON.stringify(world.row(order));
  world.forget();
  session.transportRefusal = refusal;
  for (const [name, call] of Object.entries(calls)) {
    await assert.rejects(call(), (error) => error === refusal, name);
    assert.deepEqual([world.queries, world.policies, world.effects()], [[], [], { entered: [], sent: [], forbidden: [] }], name);
  }
  assert.equal(JSON.stringify(world.row(order)), saved);

  session.transportRefusal = null;
  assert.equal((await calls['a begin step']()).message.length > 0, true, 'with a transport the same step runs');
});
