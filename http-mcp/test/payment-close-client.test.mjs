import './helpers/lift-purchase-hold.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { startToDeliveryWorld } = await import('./helpers/start-to-delivery-world.mjs');
const { pageWallet } = await import('./helpers/page-wallet.mjs');

const noPayment = { confirmTx: 0, broadcastTx: 0 };
const unresolved = order => error => error.code === 'unresolved_payment' && error.details.operationId === order.id;

async function payment(t, stop = null) {
  const w = await startToDeliveryWorld(t), { db, services } = w.h.app;
  const journal = services.clientJournal, steps = [], questions = [];
  let interrupt = stop;
  w.hooks.beforeProtocol = ({ dacsProtocol }) => {
    const close = dacsProtocol.closePayment;
    assert.equal(typeof close, 'function');
    dacsProtocol.closePayment = input => {
      steps.push([input.step, db.isTransaction]);
      questions.push(structuredClone(input));
      if (interrupt === input.step) {
        interrupt = null;
        throw Object.assign(new Error('payment_close_refused'), { code: 'payment_close_refused' });
      }
      return close(input);
    };
  };
  const order = await w.handedOut('first'), p = await pageWallet(w);
  assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length, w.ledger()], [1, 1, []]);
  const { network, domain: { chainIdentity } } = services.ops.get(w.buyer.accountId, order.id).terms;
  const payer = JSON.stringify([network, chainIdentity, order.content.from]);
  const key = 'devnet/cancelled-payments/' + payer;
  const grant = () => db.prepare("SELECT * FROM signed_relay_grants WHERE kind='pay' AND operation_id=?").get(order.id);
  const transfers = async () => (await journal.get(key))?.transfers ?? [];
  const watch = () => {
    const { put } = journal;
    t.mock.method(journal, 'put', async (name, value) => {
      if (name === key) steps.push(['source', db.isTransaction, grant().expires_at, w.status(order)]);
      return put(name, value);
    });
  };
  const noSend = () => assert.deepEqual([p.signatures(), p.nodeCalls(), w.ledger()], [0, noPayment, []]);
  return { w, p, order, journal, key, payer, grant, steps, questions, transfers, watch, noSend };
}

async function cancelBound(world, earlier = []) {
  const { w, order, grant, steps, questions, transfers, watch, noSend } = world;
  assert.equal(w.laneOf(order), 'signed');
  assert.equal(grant().lease_hash, null);
  const status = w.status(order);
  assert.deepEqual(steps, []);
  await assert.rejects(w.prepare('next'), unresolved(order));
  watch();
  const answer = await w.cancelTool(order);
  assert.deepEqual(steps, [['close', false], ['source', false, 0, status], ['finish', true]]);
  assert.deepEqual([answer.cancelled, answer.status, w.status(order)], [true, 'cancelled', 'cancelled']);
  assert.deepEqual([grant().expires_at, w.laneOf(order)], [0, 'signed']);
  assert.deepEqual(w.history(order).slice(-2), ['payment_close_checked', 'cancelled']);
  const rows = await transfers();
  assert.equal(rows.length, earlier.length + 1);
  assert.deepEqual(rows.slice(0, -1), earlier);
  const { cancelledAt, ...saved } = rows.at(-1);
  assert.equal(new Date(cancelledAt).toISOString(), cancelledAt);
  assert.deepEqual(saved, { ...order.transfer, operationId: order.id });
  for (const question of questions) {
    assert.equal(question.operationId, order.id);
    assert.equal(question.payloadDigest, order.transfer.payloadDigest);
    assert.equal(question.payloadHash, grant().approved_hash);
    assert.equal(question.nonceFence, order.transfer.nonce - 1);
  }
  noSend();
}

test('buyer cancellation closes the signed grant before saving the transfer and checking the close', async t => {
  const world = await payment(t), { p, order } = world;
  await p.pay(order, { stopAfter: 'bind' });
  assert.deepEqual(p.bindings().map(({ phase, status }) => [phase, status]), [['bind', 200]]);
  await cancelBound(world);
});

test('a refused close leaves the signed grant and its source entry unchanged', async t => {
  const { w, p, order, watch, steps, transfers, grant, noSend } = await payment(t, 'close');
  await p.pay(order, { stopAfter: 'bind' });
  const before = grant();
  assert.deepEqual([w.status(order), w.laneOf(order)], ['payment_handoff', 'signed']);
  watch();
  const answer = await w.cancelTool(order);
  assert.deepEqual(steps, [['close', false]]);
  assert.deepEqual([answer.cancelled, w.status(order), grant(), await transfers()], [false, 'payment_uncertain', before, []]);
  assert.match(answer.text, /is read back only \(get_purchase_status, verify_deal\).*nothing is ever resent\./);
  await assert.rejects(w.prepare('next'), unresolved(order));
  noSend();
});

test('a cancel interrupted after saving the source entry finishes on one explicit retry', async t => {
  const { w, p, order, watch, steps, transfers, grant, noSend } = await payment(t, 'finish');
  await p.pay(order, { stopAfter: 'bind' });
  watch();
  const first = await w.cancelTool(order);
  assert.deepEqual(steps, [['close', false], ['source', false, 0, 'payment_handoff'], ['finish', true]]);
  const rows = await transfers();
  assert.deepEqual([first.cancelled, grant().expires_at, rows.map(row => row.operationId)], [false, 0, [order.id]]);
  assert.deepEqual(w.events(order, 'payment_close_checked'), []);
  await assert.rejects(w.prepare('next'), unresolved(order));
  assert.equal((await w.cancelTool(order)).cancelled, true);
  assert.deepEqual(steps.slice(3), [['close', false], ['finish', true]]);
  assert.deepEqual(await transfers(), rows);
  assert.equal(w.events(order, 'payment_close_checked').length, 1);
  noSend();
});

for (const mode of ['reported', 'unreported', 'pruned']) {
  test(`a transfer with earlier cancelled terms closes before the next purchase pays once (${mode})`, async t => {
    const world = await payment(t), { w, p, order, payer, journal, key, noSend } = world;
    const earlier = { ...order.transfer, payloadDigest: 'a'.repeat(64), operationId: 'pur_TESTearlierpayment', cancelledAt: new Date().toISOString() };
    assert.notEqual(earlier.payloadDigest, order.transfer.payloadDigest);
    const answer = await p.pay(order, { async approve() {
      await journal.put(key, { cancelledPayments: 'dacs-chatgpt-plugin/cancelled-native-payments/v2', transfers: [earlier] });
      return true;
    } });
    assert.deepEqual([p.dialogs(), answer.success, answer.error?.code], [1, false, 'payment_cancelled']);
    assert.doesNotMatch(answer.error.message, /purchase (?:is|was) cancelled/i);
    assert.deepEqual(p.bindings().map(({ phase, status, error }) => [phase, status, error]), [['bind', 200, null], ['signature', 409, 'payment_cancelled']]);
    noSend();
    if (mode !== 'unreported') {
      const report = await p.report(order, answer);
      assert.deepEqual([report.status, report.verification], ['payment_handoff', null]);
      assert.deepEqual(w.events(order, 'handoff_refused').map(row => row.reason), ['payment_terms_cancelled']);
    }
    if (mode === 'pruned') {
      const name = 'devnet/refused-transfers/' + payer, row = await journal.get(name);
      assert.equal(row.refusals.length, 1);
      await journal.put(name, { ...row, refusals: [] });
    }
    await cancelBound(world, [earlier]);
    const next = await w.handedOut('next');
    assert.notEqual(order.id, next.id);
    assert.notEqual(next.transfer.nonce, order.transfer.nonce);
    assert.deepEqual([w.node.confirms.length, w.node.broadcasts.length, p.signatures(), w.ledger()], [2, 2, 0, []]);
    const paid = await p.pay(next);
    assert.equal(paid.success, true);
    assert.deepEqual([p.signatures(), w.node.confirms.length, w.node.broadcasts.length], [1, 3, 3]);
    assert.deepEqual(w.ledger().map(({ hash }) => hash), [paid.data.hash]);
  });
}

test('the client records the check of its confirmed failed payment with cancellation', async t => {
  const { w, p, order, grant, steps } = await payment(t);
  const answer = await p.pay(order);
  assert.equal(answer.success, true);
  const { hash } = answer.data;
  assert.equal(grant().confirmed_hash, hash);
  w.node.failed.add(hash);
  await p.report(order, answer);
  assert.equal((await w.recheck(order)).status, 'payment_uncertain');
  const { observation, reportedTxHash } = w.coordinates(order);
  assert.deepEqual([observation.txStatus, observation.txHash, reportedTxHash], ['failed', hash, hash]);
  assert.equal((await w.cancelTool(order)).cancelled, true);
  assert.deepEqual(w.history(order).slice(-2), ['payment_failure_checked', 'cancelled']);
  assert.equal(w.events(order, 'payment_failure_checked').length, 1);
  assert.deepEqual(steps, []);
  assert.deepEqual([p.signatures(), p.nodeCalls()], [1, { confirmTx: 1, broadcastTx: 1 }]);
});
