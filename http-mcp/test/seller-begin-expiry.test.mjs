import test from 'node:test';
import assert from 'node:assert/strict';
import { MINUTE, sellerComposition } from './helpers/seller-composition-world.mjs';

const { DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { createSellerRequestRecords } = await import(new URL('./dacs/protocol-purchases.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));
const { transaction } = await import('../src/store/database.mjs');

// The client requires ten minutes left at begin. Advance to the signed deadline only after begin succeeds.
const sessionWindow = 10 * MINUTE;

test('the seller request recorder checks the session deadline before signing and reserving begin', async t => {
  const world = await sellerComposition(t), buyer = await world.buyer(), order = await world.order(buyer);
  world.policy = () => world.clock + sessionWindow;
  const { message } = await world.begin('agreementBeginRequest', { ...order.args, address: buyer.wallet.address });
  let row = world.row(order);
  const { requestId, scope, challengeScope, proofPayload } = row.state.protocol.sessionBegin;
  const buyerProof = { payload: proofPayload, signature: Buffer.from(buyer.wallet.signBytes(message)).toString('base64url') };
  const { readBeginState } = world.sessionOf(buyer).approvalReaderFor(row);
  const holder = { get: () => row, set: value => { row = value; } };
  const records = createSellerRequestRecords({ db: world.db, ops: world.ops, transaction, holder, now: () => world.clock, readBeginState });
  const { begin } = DACS_SELLER_SESSION_PATHS;
  world.clock = scope.expiresAt - 1;
  records.assertNotStopped(begin);
  world.clock = scope.expiresAt;
  assert.throws(() => records.assertNotStopped(begin), { code: 'session_key_expired' });
  assert.throws(() => records.start(begin, { requestId, scope, challengeScope, buyerProof }), { code: 'session_key_expired' });
  assert.equal(world.row(order).state.protocol.sellerRequests, undefined);
  assert.deepEqual(world.sends, []);
});

test('the buyer checks the signed session deadline again at transmission', async t => {
  const world = await sellerComposition(t), order = await world.order(await world.buyer());
  world.policy = () => world.clock + sessionWindow;
  const job = await world.agreed(order);
  job.committable = false;
  const { expiresAt } = world.row(order).state.protocol.sessionBegin.scope;
  world.forget();
  world.connecting = () => { world.clock = expiresAt; };
  await world.facade.agreementSubmit(order.args);
  assert.equal(world.clock, expiresAt);
  assert.deepEqual(world.sends, []);
  assert.equal(world.row(order).status, 'agreement_pending');
});
