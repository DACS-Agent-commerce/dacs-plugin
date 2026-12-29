import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createPaymentWorld, holdTime, PAYMENTS, secondsUntil} from '../helpers/start-payment-world.mjs';

for (const {title, delay, repeat} of [
  {title: 'a later opening saves a seller reply after one second', delay: 1_000},
  {title: 'a repeat after opening saves a seller reply after eleven seconds', delay: 11_000, repeat: true},
]) test(title, async t => {
  // The fixture advances its clock explicitly while waiting for an answer. Keep setup I/O inside one approval.
  const realNow = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => realNow() / 100);
  const w = await createPaymentWorld(t), {node, seller} = w;
  const id = await w.pay(0, {mode: 'hidden', leaves: true});
  assert.equal(node.broadcasts, 2, w.edit(db => db.prepare('SELECT type FROM operation_events WHERE operation_id = ? ORDER BY seq DESC LIMIT 1').get(id).type));
  w.keep('issued');
  w.restore('issued');
  node.include();
  w.register([id]);
  const before = w.left(), initial = w.start();
  try {
    const {adapter} = await initial.get();
    assert.equal((await adapter.status(id)).status, 'settled_verified');
    assert.deepEqual(seller.asked, [PAYMENTS]);
  } finally { await initial.close(); }
  const settlement = w.payment(id);
  assert.equal(settlement.settlements, 1);
  const later = w.start();
  const opened = repeat && await later.get();
  if (repeat) assert.deepEqual(seller.asked, [PAYMENTS]);
  w.advance(60_000);
  seller.answer(PAYMENTS, async () => {
    await new Promise(resolve => setTimeout(resolve, delay));
    return {status: 'settled', delivery: {status: 'delivered'}, evidenceAddress: null, evidenceHash: null};
  });
  const release = holdTime(t);
  try {
    const check = repeat ? opened.adapter.buy(w.requests[0]).then(() => opened) : later.get();
    const {answer} = await secondsUntil(t, w, check, 60, true);
    assert.equal(answer?.code, null);
    assert.deepEqual(seller.asked, [PAYMENTS, PAYMENTS]);
    const protocol = answer.value.readers.operation(id).state.protocol;
    assert.equal(protocol.nativeEvidence?.delivery, 'delivered', protocol.stage);
  } finally {
    release();
    await later.close();
  }
  w.advance(60_000);
  const last = w.start();
  try {
    const {adapter} = await last.get();
    await adapter.buy(w.requests[0]);
    assert.deepEqual(seller.asked, [PAYMENTS, PAYMENTS]);
    assert.deepEqual([w.left(), node.broadcasts, w.payment(id)], [before, 2, settlement]);
  } finally { await last.close(); }
});
