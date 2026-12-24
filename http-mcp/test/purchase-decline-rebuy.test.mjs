// A payment the wallet stopped, and one it may have sent, on the purchase page itself: public/portal/portal.js runs over the
// portal routes, the stores and the installed client of helpers/seller-composition-world.mjs. A double answers the page at
// `provider.request`, signs with the buyer's test key and writes the wallet's records of a send, and that world answers for the
// relay. So nothing here shows what an embedded wallet or a relay does.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { sellerComposition } from './helpers/seller-composition-world.mjs';
// Loaded after the world, whose hooks must be in place before the client loads.
const { portalHarness, tabStorage } = await import('./helpers/portal-auto-harness.mjs');
const { purchasePathHeld } = await import('../src/sdk/purchase-hold.mjs');

assert.equal(purchasePathHeld(), true);
const world = await sellerComposition({ after }, { relayed: true });
const { h, ops, coordinates, facade } = world;

const APPROVE = 'Approve exact terms';
const refusal = (code) => ({ success: false, data: null, error: { code, message: `TEST ${code}` } });
const statusOf = (order) => world.row(order).status;
const savedHash = (order) => coordinates.get(order.id).reportedTxHash;
const events = ({ id }, type) => ops.history(id).filter((event) => event.type === type).map(({ data }) => data);
const cancel = ({ id, buyer }) => facade.cancel({ accountId: buyer.accountId, operationId: id });

// Each transaction message that reaches the node, whoever sent it.
const transmitted = [], { nodeAnswer } = world;
world.nodeAnswer = (request) => {
  if (['confirmTx', 'broadcastTx'].includes(request.message)) transmitted.push(request.message);
  return nodeAnswer(request);
};

/** The wallet double's one send of the payment of `order`. Returns its hash. */
async function send(order, state) {
  const hash = await world.pay(order, state);
  world.nodeAnswer({ message: 'broadcastTx', data: { hash } });
  return hash;
}

/** A new buyer with one browser. Its pages share both storages and one wallet, and `counts` tells what was asked and transmitted. */
async function newBrowser() {
  const buyer = await world.buyer(), { wallet } = buyer, stores = { storage: tabStorage(), shared: tabStorage() };
  const approvals = [], asked = [];
  for (const seen of [transmitted, world.laneAsked, world.forbidden]) seen.length = 0;
  /** Opens the purchase page of `order`; `answer` is what the wallet does with a payment. */
  async function open(order, answer) {
    const { network, chainIdentity } = world.row(order).terms.domain;
    const page = portalHarness(null, null, { auto: false, token: order.args.token, ...stores, fixture: { id: order.id, address: wallet.address },
      profile: { profile: 'testnet-tp1', evidenceMode: 'testnet-tp1-pinned', network, chainIdentity, methods: ['sendTransaction'] },
      transport: (path, options) => fetch(h.origin + path, { ...options, headers: { ...options.headers, connection: 'close' } }) });
    page.context.fakeProvider.request = async ({ method, params: [input], effect }) => {
      if (method === 'sign') {
        approvals.push(effect.operationId);
        return { success: true, data: wallet.signHex(input) };
      }
      // The wallet keeps no record of a payment it stopped before signing.
      if (method === 'readEffectHistory') return { success: true, data: { lane: input.lane, hash: null, records: [] } };
      assert.equal(method, 'sendTransaction');
      asked.push([effect.operationId, input.content.nonce]);
      return answer();
    };
    await page.start();
    const buttons = () => page.document.getElementById('flow').querySelectorAll('button');
    return { labels: () => buttons().map(({ text }) => text), log: () => page.document.getElementById('log').text,
      approve: () => buttons().find(({ text }) => text === APPROVE).fire('click') };
  }
  /** The page of `order` opened again offers no approval and no payment, and the handoff route answers `[status, error]` with no payment. */
  async function assertNothingOffered(order, answered) {
    const again = await open(order, () => assert.fail('the wallet is asked for the payment again'));
    assert.deepEqual(again.labels().filter((label) => /^(Approve|Send payment)/.test(label)), []);
    const { status, body } = await world.post(order, 'handoff');
    assert.deepEqual([status, body.error, body.payload ?? null], [...answered, null]);
  }
  return { buyer, open, assertNothingOffered, counts: () => ({ approvals: [...approvals], asked: [...asked], transmitted: [...transmitted] }) };
}

// The wallet stops payment A with `code`, the buyer cancels A and buys B in the same browser with the same wallet.
async function assertCancelledAndBoughtAgain(code) {
  const browser = await newBrowser(), { buyer } = browser, a = await world.order(buyer);
  await world.committed(a);
  const page = await browser.open(a, () => refusal(code));
  await page.approve();
  const stopped = { approvals: [a.id], asked: [[a.id, 2]], transmitted: [] };
  assert.deepEqual(browser.counts(), stopped, page.log());
  assert.deepEqual([statusOf(a), savedHash(a), events(a, 'handoff_not_issued')], ['payment_handoff', null, [{ code }]]);
  assert.ok(world.laneAsked.length > 0);
  for (const question of world.laneAsked) assert.deepEqual(question, { operationId: a.id, kind: 'native' });

  await browser.assertNothingOffered(a, [200, undefined]);
  assert.deepEqual(browser.counts(), stopped);

  assert.equal((await cancel(a)).cancelled, true);
  assert.equal(statusOf(a), 'cancelled');

  const b = await world.order(buyer);
  await world.committed(b, { createNonce: 2 });
  let hash;
  const next = await browser.open(b, async () => {
    hash = await send(b, 'included');
    return { success: true, data: { hash } };
  });
  await next.approve();
  assert.deepEqual(browser.counts(), { approvals: [a.id, b.id], asked: [[a.id, 2], [b.id, 3]], transmitted: ['broadcastTx'] }, next.log());
  assert.deepEqual([statusOf(b), savedHash(b), statusOf(a)], ['settled_verified', hash, 'cancelled']);
  assert.deepEqual(world.forbidden, []);
}

test('a declined payment is cancelled and the same wallet buys again: the wallet is asked once per purchase and the node gets one payment', () => assertCancelledAndBoughtAgain('user_rejected'));

test('a payment the wallet stops because it cannot read the fee is cancelled the same way, and the same wallet buys again', async (t) => {
  for (const code of ['upstream_unavailable', 'unsupported']) await t.test(code, () => assertCancelledAndBoughtAgain(code));
});

test('a payment that may have been sent stays locked until it is read back: no cancel, no new purchase, no second request', async () => {
  const browser = await newBrowser(), { buyer } = browser, a = await world.order(buyer);
  await world.committed(a);
  let hash;
  const page = await browser.open(a, async () => {
    hash = await send(a);
    return refusal('outcome_unknown');
  });
  await page.approve();
  assert.deepEqual([statusOf(a), savedHash(a), events(a, 'handoff_not_issued')], ['payment_uncertain', null, []], page.log());

  assert.equal((await cancel(a)).cancelled, false);
  assert.equal(statusOf(a), 'payment_uncertain');

  const buyNext = () => world.order(buyer, { key: 'TEST-next-purchase' });
  await assert.rejects(buyNext(), (error) => error.code === 'unresolved_payment' && error.details.operationId === a.id);
  assert.deepEqual(ops.list(buyer.accountId).map(({ id }) => id), [a.id]);

  await browser.assertNothingOffered(a, [409, 'invalid_state']);
  const once = { approvals: [a.id], asked: [[a.id, 2]], transmitted: ['broadcastTx'] };
  assert.deepEqual(browser.counts(), once);

  world.transfers.get(hash).state = 'included';
  const { status, body } = await world.post(a, 'protocol/recheck');
  assert.deepEqual([status, body.status, statusOf(a), savedHash(a)], [200, 'settled_verified', 'settled_verified', hash]);
  assert.notEqual((await buyNext()).id, a.id);
  assert.deepEqual(browser.counts(), once);
  assert.deepEqual(world.forbidden, []);
});
