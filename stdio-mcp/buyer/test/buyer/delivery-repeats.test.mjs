import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {test} from 'node:test';

const fixture = new URL('../fixtures/delivery-reads.mjs', import.meta.url);
const hook = registerHooks({resolve(specifier, context, next) {
  if (context.parentURL?.endsWith('/protocol-purchases.mjs')
    && ['./native-payment-evidence-consumer.mjs', './dem-delivery-consumer.mjs'].includes(specifier)) {
    return {url: fixture.href, shortCircuit: true};
  }
  return next(specifier, context);
}});
const {createPaymentWorld, PAYMENTS} = await import('../helpers/start-payment-world.mjs');
const {evidence} = await import(fixture);
hook.deregister();
const delivered = () => ({status: 'settled', delivery: {status: 'delivered'}, evidenceAddress: null, evidenceHash: null});
const held = () => ({status: 'held', evidenceAddress: null, evidenceHash: null});

for (const restart of [false, true]) test(`one payment through silence, a held answer and delivery ${restart ? 'across a restart' : 'on one server'}`, async t => {
  const world = await createPaymentWorld(t), {seller, requests: [listing]} = world;
  let server = await world.server();
  t.after(() => server.close());
  evidence.visible = false;
  const buy = async args => {
    const {isError, structuredContent: view} = await server.call('dacs_buy', args);
    assert.deepEqual([isError ?? false, view.status], [false, 'settled_verified'], JSON.stringify([view.stage, view.outcome]));
    return view;
  };
  const first = await buy(listing), {purchaseId} = first, byId = {purchaseId};
  assert.ok(purchaseId);
  const payments = () => seller.asked.filter(route => route === PAYMENTS).length;
  const effects = () => [world.left(), world.pages.length, world.payment(purchaseId)];
  const once = effects();
  assert.deepEqual([first.stage, first.outcome.class, first.delivery, payments(), world.node.broadcasts],
    ['payment-observed', 'unknown', undefined, 1, 2]);
  assert.deepEqual(once[2], {mark: 'done', released: true, settlements: 1, isWhole: true});
  seller.answer(PAYMENTS, held);
  await buy(byId);
  assert.equal(payments(), 1);
  if (restart) {
    await server.close();
    world.register([purchaseId]);
    server = await world.server();
  }
  world.advance(15_000);
  const second = await buy(restart ? byId : listing);
  assert.deepEqual([second.stage, second.outcome.class, second.delivery, payments()],
    ['native-payment-evidence-held', 'unknown', undefined, 2]);
  assert.deepEqual(effects(), once);
  seller.answer(PAYMENTS, delivered);
  evidence.visible = true;
  world.advance(15_000);
  const third = await buy(restart ? listing : byId);
  assert.deepEqual([third.purchaseId, third.stage, third.delivery?.status, payments()], [purchaseId, 'delivered', 'delivered', 3]);
  world.advance(15_000);
  const reads = evidence.reads;
  for (const args of [listing, byId]) assert.deepEqual((await buy(args)).delivery, third.delivery);
  assert.deepEqual([payments(), evidence.reads, effects()], [3, reads, once]);
});

test('a saved payment and a seller delivery label both wait for the corresponding buyer reads', async t => {
  const world = await createPaymentWorld(t), {seller, requests: [listing]} = world;
  evidence.visible = true;
  seller.answer(PAYMENTS, held);
  const server = await world.server();
  t.after(server.close);
  const buy = async args => (await server.call('dacs_buy', args)).structuredContent;
  const first = await buy(listing), {purchaseId} = first, once = world.left();
  assert.deepEqual([first.status, first.stage, first.delivery], ['settled_verified', 'payment-evidenced', undefined]);
  evidence.visible = false;
  seller.answer(PAYMENTS, delivered);
  world.advance(15_000);
  const second = await buy({purchaseId});
  assert.deepEqual([second.stage, second.delivery, second.outcome.class], ['native-payment-evidence-held', undefined, 'unknown']);
  const before = evidence.reads;
  evidence.visible = true;
  world.advance(15_000);
  assert.equal((await buy(listing)).delivery?.status, 'delivered');
  assert.deepEqual([evidence.reads, world.left(), world.payment(purchaseId).settlements], [before + 1, once, 1]);
});
