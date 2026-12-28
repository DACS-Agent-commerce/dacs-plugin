import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { isInputRejection } = await import('./helpers/overnight-acceptance-flows.mjs');
const { DECIDED, UNKNOWN, assertShownUnknown, left, paymentReadback, sentOnce, world } = await import('./payment-checks.mjs');

test('a payment whose answer is lost is shown as unknown, is never sent again and settles from its readback', async (t) => {
  const { w, p, order } = await world(t), saved = () => w.purchase(order);
  w.node.mode = 'drop-broadcast';
  const answer = await p.pay(order, { async approve() {
    const before = saved();
    for (const time of ['first', 'second']) assert.equal((await w.route(order, 'protocol/recheck')).body.status, 'payment_handoff', `${time} recheck`);
    assert.deepEqual(saved(), before, 'a recheck while the wallet asks its user changes nothing');
    return true;
  } });
  w.node.mode = 'accept';
  const { hash } = answer.data;
  assert.deepEqual([answer.success, answer.error.code, answer.data.state], [false, 'outcome_unknown', 'unknown']);
  // The node took the payment and does not show it yet.
  const payment = w.node.applied.get(hash);
  w.node.applied.delete(hash);
  const sent = left(w, p);
  assert.deepEqual(sent, sentOnce());
  await assertShownUnknown(w, order, 'payment_handoff');
  const journal = p.records(order);
  assert.ok(journal.length > 0);
  for (const round of ['first', 'second']) {
    if (round === 'second') await p.reload();
    const repeat = await p.pay(order);
    assert.deepEqual([repeat.success, repeat.data.state, repeat.data.hash], [false, 'unknown', hash], round);
    assert.deepEqual(p.records(order), journal, round);
    assert.deepEqual(left(w, p), sent, round);
    assert.equal(w.coordinates(order).verifiedAt, null, round);
    const reported = await paymentReadback(w, order, p.report(order, answer));
    assert.deepEqual([reported.status, reported.payload ?? null], ['broadcast_reported', null], round);
    assert.match(reported.paymentStatus, UNKNOWN);
    for (const action of ['handoff', 'native-payment/lane', 'protocol/recheck', 'view']) {
      const response = await w.route(order, action);
      const body = action === 'protocol/recheck' ? await paymentReadback(w, order, response.body) : response.body;
      assert.equal(body.payload ?? null, null, `${round} ${action}`);
      assert.doesNotMatch(String(body.paymentStatus ?? ''), DECIDED, `${round} ${action}`);
      assert.equal(w.status(order), 'broadcast_reported', `${round} ${action}`);
    }
    await assertShownUnknown(w, order, 'broadcast_reported');
  }
  assert.deepEqual(left(w, p), sent, 'nothing was asked, signed or sent again');
  assert.equal(w.coordinates(order).verifiedAt, null);
  w.node.applied.set(hash, payment);
  assert.equal((await paymentReadback(w, order, (await w.route(order, 'protocol/recheck')).body)).status, 'settled_verified');
  const settled = w.purchase(order);
  assert.deepEqual([settled.coordinates.reportedTxHash, settled.coordinates.observation.observation.txHash], [hash, hash]);
  await w.route(order, 'protocol/recheck');
  await p.report(order, { success: true, data: { hash } }).catch(() => {});
  assert.equal(w.history(order).filter((type) => type === 'settled_verified').length, 1, 'the purchase settles once');
  for (const { status, text } of Object.values(await w.statusTools(order))) {
    assert.equal(status, 'settled_verified');
    assert.match(text, /Paid: one node shows your payment on the chain\./);
  }
  assert.deepEqual(left(w, p), sentOnce(hash));
});

test('OA-N0b oracle witnesses: classification, missing transfer, failed-on-chain transfer is not settled', async (t) => {
  assert.equal(isInputRejection({ kind: 'ok', data: { error: 'invalid' } }), false);
  assert.equal(isInputRejection({ kind: 'tool_error', code: 'not_found', message: 'invalid' }), false);
  assert.equal(isInputRejection({ kind: 'tool_error', code: null, message: 'MCP error -32602: Input validation error: Invalid arguments' }), true);
  const { w, p, order } = await world(t), answer = await p.pay(order), { hash } = answer.data;
  assert.equal(answer.success, true);
  const transfer = w.node.applied.get(hash);
  assert.equal(transfer.content.type, 'native');
  w.node.applied.delete(hash);
  assert.equal((await paymentReadback(w, order, p.report(order, answer))).status, 'broadcast_reported');
  assert.equal(w.coordinates(order).verifiedAt, null);
  await assertShownUnknown(w, order, 'broadcast_reported');
  w.node.applied.set(hash, transfer);
  w.node.failed.add(hash);
  assert.equal((await paymentReadback(w, order, w.recheck(order))).status, 'payment_uncertain');
  const { reportedTxHash, observation, verifiedAt } = w.coordinates(order);
  assert.deepEqual([reportedTxHash, observation.txHash, observation.txStatus, verifiedAt], [hash, hash, 'failed', null]);
  assert.equal(w.history(order).includes('settled_verified'), false);
  assert.deepEqual(left(w, p), sentOnce(hash));
});
