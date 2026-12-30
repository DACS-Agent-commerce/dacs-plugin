// Purchases with the real seller command of a dacs-sdk checkout (helpers/real-seller.mjs), started against a simulated node on this
// machine. DACS_SDK_SOURCE_DIR names the checkout; without it these tests are skipped and say so, and in CI they fail.
// helpers/real-seller-world.mjs names every stand-in. Purchases are on only in the app these tests build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SELLER_SKIP, preparedSeller } from './helpers/real-seller.mjs';

const [{ realSellerWorld }, { postJson }] = SELLER_SKIP ? [{}, {}] : await Promise.all([import('./helpers/real-seller-world.mjs'), import('./helpers/switch-on-world.mjs')]);
const DELIVERED = 'Delivered: the test report verifies on chain', APPROVE = 'Approve exact terms', PAY = 'Send payment from wallet';
const OVER_LIMIT = 'The fees, gas and storage of this purchase would pass its limit, or could not be read. Nothing was offered for signing by this step. Try again when the network fee is lower.';

const paymentsSigned = (w) => w.signed.filter((type) => type === 'native').length;

test('a buyer goes from Start to a shown delivery and pays once', { skip: SELLER_SKIP }, async (t) => {
  const w = await realSellerWorld(t), order = await w.order('start-to-delivery');
  assert.ok(!order.text().includes(DELIVERED), 'nothing is shown as delivered before the purchase');
  await w.selling(async () => {
    await order.agree();
    assert.equal(w.ledger().payments.length, 0, 'nothing is paid before the terms are approved');
    await order.click(APPROVE);
    await order.checkUntil(() => order.text().includes(DELIVERED));
  });
  // The seller command publishes no delivery evidence of its own, so its purchases end at delivery-ready with the verified report.
  const { stage, delivery } = w.protocol(order);
  assert.deepEqual([w.read(order).status, stage, delivery.status], ['settled_verified', 'delivery-ready', 'delivery-ready']);
  assert.equal(delivery.report.jobId, w.read(order).terms.protocol.jobId, 'the report is that of this purchase');
  assert.deepEqual([w.ledger().payments.length, paymentsSigned(w)], [1, 1], 'one payment is signed and recorded');
  assert.deepEqual(w.connection.refused, [], 'the app asked no other address');
});

test('a purchase that no longer fits the fee limit is refused before the first approval or before payment and the page says why', { skip: SELLER_SKIP }, async (t) => {
  const w = await realSellerWorld(t), order = await w.order('over-the-fee-limit');
  let networkFee = 1;
  w.nodeAnswer = async ({ message }, ask) => {
    if (message !== 'getNetworkParameters') return undefined;
    const answer = await (await ask()).json();
    return Response.json({ ...answer, response: { ...answer.response, networkFee } });
  };
  const told = () => order.page.log().split(OVER_LIMIT).length - 1;
  await w.selling(async () => {
    networkFee = 50;
    await order.page.clickStart();
    assert.equal(told(), 1, `Start says why: ${order.page.log()}`);
    assert.deepEqual([w.read(order).status, w.dialogs, w.signed, w.ledger().hashes], ['agreement_pending', [], [], []],'the wallet is not asked, and nothing is written');

    networkFee = 1;
    await order.agree();
    networkFee = 50;
    const written = w.ledger().hashes;
    for (const [button, count] of [[APPROVE, 2], [PAY, 3]]) {
      await order.click(button);
      assert.equal(told(), count, `${button} says why: ${order.page.log()}`);
      assert.doesNotMatch(order.page.log(), /outcome unknown/i, button);
      assert.deepEqual([w.read(order).status, w.dialogs.filter(({ method }) => method === 'sendTransaction'), paymentsSigned(w), w.ledger().hashes], ['approved', [], 0, written], `${button}: no payment is offered, signed or sent`);
    }

    // The limit alone stood in the way: with the lower fee the same purchase is paid.
    networkFee = 1;
    await order.click(PAY);
  });
  assert.deepEqual([w.ledger().payments.length, paymentsSigned(w)], [1, 1]);
});

test('a wrong, changed or unreadable delivery is never shown as delivered and never paid again', { skip: SELLER_SKIP }, async (t) => {
  const w = await realSellerWorld(t), json = { 'content-type': 'application/json' };
  await w.selling(async () => {
    const first = await w.order('first-purchase');
    await first.agree();
    await first.click(APPROVE);
    await first.checkUntil(() => first.text().includes(DELIVERED));
    const other = w.delivery(first), order = await w.order('second-purchase');
    await order.agree();

    // The node's answers about this purchase's own delivery record, its place and its transaction. Every other answer stays.
    let change = null;
    const seen = [];
    w.nodeAnswer = async ({ path, data }, ask) => {
      const own = w.delivery(order), place = own && path === `/storage-program/${own.place}`;
      if (!change || !(place || (own && data?.hash === own.hash))) return undefined;
      seen.push(change.name);
      return change.answer({ place, ask });
    };
    const changes = [
      { name: 'unreadable', answer: () => new Response('the node does not answer', { status: 503 }) },
      { name: 'changed', answer: async ({ ask }) => new Response((await (await ask()).text()).replaceAll('TEST response', 'TEST changed!'), { headers: json }) },
      { name: 'wrong: the delivery of another purchase', answer: ({ place }) => w.askNode(place ? { path: `/storage-program/${other.place}` } : { message: 'getTxByHash', data: { hash: other.hash } }) },
    ];
    [change] = changes;
    await order.click(APPROVE);
    await order.checkUntil(() => w.protocol(order).paymentEvidence || w.delivery(order));
    const paid = w.ledger().payments;
    assert.equal(paid.length, 2, 'each purchase is paid once');
    for (change of changes) {
      // The second check finds the same and changes nothing.
      for (const round of ['first check', 'second check']) {
        await order.check();
        const at = `${change.name}, ${round}: ${JSON.stringify([w.protocol(order).stage, w.protocol(order).attempts?.at(-1)])}`;
        assert.ok(!order.text().includes(DELIVERED) && order.text().includes('Paid, delivery not confirmed yet'), `${at}\n${order.text()}`);
        assert.doesNotMatch(order.text(), /TEST (response|changed)/, `${at}: a report that did not verify is not shown`);
        assert.ok(!w.protocol(order).delivery, at);
      }
      assert.ok(seen.includes(change.name), `the app read the delivery: ${change.name}`);
      assert.ok(!order.has(PAY) && !order.has(APPROVE), `${change.name}: the page asks for no payment`);
      const again = await postJson(w.h, `/portal/api/purchase/${order.id}/handoff`, { token: order.token });
      assert.equal(again.body.payload ?? null, null, `${change.name}: ${JSON.stringify(again.body)}`);
      assert.deepEqual([w.ledger().payments, paymentsSigned(w)], [paid, 2], change.name);
    }
    // The changed answers alone stood in the way: the true ones show the delivery.
    change = null;
    await order.checkUntil(() => order.text().includes(DELIVERED));
    assert.deepEqual([w.ledger().payments, paymentsSigned(w)], [paid, 2]);
  });
});

test('the seller refuses to start with a wrongly signed or an expired deployment record', { skip: SELLER_SKIP }, async (t) => {
  const { SELLER_ADDRESS } = await import('./helpers/seller-connection.mjs');
  const seller = await preparedSeller(t, { publicOrigin: `https://${SELLER_ADDRESS}` });
  for (const [name, options] of [['wrongly signed', { ageDays: 29, forged: true }], ['expired', { ageDays: 31 }]]) {
    const { url, exit, output } = await seller.start(seller.record(options)), { status } = await exit, { stderr } = output();
    assert.deepEqual([url, status], [null, 1], `${name}: ${stderr}`);
    assert.match(stderr, /"code":"deployment_unqualified","detail":"node_build_unverified"/, name);
  }
  // A record ends after 30 days. Its signature alone, and its age alone, made the difference.
  const started = await seller.start(seller.record({ ageDays: 29 }));
  assert.ok(started.url, `the same seller starts with a good record: ${started.output().stderr}`);
});
