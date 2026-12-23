import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { sellerComposition, gateway } from './helpers/seller-composition-world.mjs';
const { purchasePathHeld } = await import('../src/sdk/purchase-hold.mjs');

assert.equal(purchasePathHeld(), true);
const world = await sellerComposition({ after });
const { ops, db, facade, pin, seller, queries, sends, coordinates } = world;

function prepare({ accountId, wallet }, idempotencyKey, version = pin.version) {
  return facade.prepare({ accountId, walletAddress: wallet.address, idempotencyKey,
    listingId: pin.listingId, version, seller: seller.claim, protocol: 'dacs-sr2-wallet-agreement' });
}

test("the same key and request return the same purchase without a second Listing check, a changed request conflicts and another account's same key is its own purchase", async () => {
  const buyer = await world.buyer(), other = await world.buyer(), key = 'TEST-repeat-order';
  const first = await prepare(buyer, key);
  assert.equal(first.created, true);
  assert.ok(first.approvalUrl);
  const count = queries.length;
  const replay = await prepare(buyer, key);
  assert.equal(queries.length, count);
  assert.deepEqual([replay.operation.id, replay.created, replay.approvalUrl], [first.operation.id, false, first.approvalUrl]);
  await assert.rejects(prepare(buyer, key, 2), { code: 'idempotency_conflict' });
  assert.equal(queries.length, count);
  assert.deepEqual(ops.get(buyer.accountId, first.operation.id), first.operation);

  const separate = await prepare(other, key);
  assert.equal(separate.created, true);
  assert.notEqual(separate.operation.id, first.operation.id);
  assert.deepEqual(ops.list(buyer.accountId), [first.operation]);
  assert.deepEqual(ops.list(other.accountId), [separate.operation]);
});

test('two prepares with one key that overlap make one purchase', async () => {
  const buyer = await world.buyer(), key = 'TEST-overlapping-orders';
  const gates = [gateway(), gateway()];
  let asked = 0;
  world.sale = async () => {
    await gates[asked++].take();
    return world.saleOf();
  };
  try {
    const both = Promise.all([prepare(buyer, key), prepare(buyer, key)]);
    await Promise.all(gates.map(gate => gate.reached));
    for (const gate of gates) gate.release();
    const [a, b] = await both;
    assert.equal(a.operation.id, b.operation.id);
    assert.deepEqual([a.created, b.created].sort(), [false, true]);
    assert.deepEqual(ops.list(buyer.accountId).map(row => row.id), [a.operation.id]);
    assert.equal(ops.history(a.operation.id).filter(event => event.type === 'created').length, 1);
  } finally {
    world.sale = null;
  }
});

test("another buyer's wallet cannot ask for the approval, even with the right link", async () => {
  const buyer = await world.buyer(), other = await world.buyer();
  const order = await world.order(buyer);
  await world.committed(order);
  const challenges = () => db.prepare('SELECT COUNT(*) AS n FROM challenges').get().n;
  const count = challenges(), saved = world.row(order);
  const ask = wallet => world.post(order, 'challenge', { address: wallet.address });
  assert.equal((await ask(other.wallet)).body.error, 'wrong_wallet');
  assert.equal(challenges(), count);
  assert.deepEqual(world.row(order), saved);
  assert.ok((await ask(buyer.wallet)).body.challengeId);
});

test("an approval needs the buyer's own signature over this purchase's own challenge", async () => {
  const buyer = await world.buyer(), { wallet } = buyer, other = await world.buyer();
  const challenge = async order => (await world.post(order, 'challenge', { address: wallet.address })).body;
  const first = await world.order(buyer);
  await world.committed(first);
  const { challengeId, message } = await challenge(first);
  // Issue the first challenge before the next CREATE replaces the wallet's lane record.
  const second = await world.order(buyer);
  await world.committed(second);
  const approvals = () => db.prepare('SELECT operation_id FROM approvals WHERE operation_id IN (?, ?)').all(first.id, second.id);
  for (const [order, signer, error] of [[first, other.wallet, 'bad_signature'], [second, wallet, 'binding_mismatch']]) {
    const { body } = await world.post(order, 'approve', { challengeId, signature: signer.signHex(message) });
    assert.equal(body.error, error);
    assert.ok(!body.payload);
    for (const pending of [first, second]) {
      assert.equal(world.row(pending).status, 'awaiting_approval');
      assert.equal(coordinates.get(pending.id), null);
    }
    assert.deepEqual(approvals(), []);
    assert.equal(db.prepare('SELECT consumed_at FROM challenges WHERE id = ?').get(challengeId).consumed_at, null);
  }
  const own = await challenge(second);
  const { body } = await world.post(second, 'approve', { challengeId: own.challengeId, signature: wallet.signHex(own.message) });
  assert.ok(body.payload);
  assert.deepEqual(approvals().map(row => row.operation_id), [second.id]);
});

test('the same key returns an unresolved purchase, and a new key is refused', async () => {
  const buyer = await world.buyer(), key = 'TEST-unresolved-order';
  const order = await world.order(buyer, { key });
  await world.handedOff(order);
  assert.ok(order.approvalUrl);
  async function check(status, url) {
    assert.equal(world.row(order).status, status);
    const saved = coordinates.get(order.id), counts = [queries.length, sends.length];
    assert.ok(saved);
    const replay = await prepare(buyer, key);
    assert.deepEqual([replay.operation.id, replay.operation.status, replay.created, replay.approvalUrl], [order.id, status, false, url]);
    await assert.rejects(prepare(buyer, 'TEST-new-order'), { code: 'unresolved_payment' });
    assert.deepEqual(ops.list(buyer.accountId).map(row => row.id), [order.id]);
    assert.deepEqual([queries.length, sends.length], counts);
    assert.deepEqual(coordinates.get(order.id), saved);
  }
  await check('payment_handoff', order.approvalUrl);
  await world.pay(order);
  await facade.reportWalletResult({ ...order.args, walletError: 'TEST-wallet-closed' });
  await check('payment_uncertain', null);
});
