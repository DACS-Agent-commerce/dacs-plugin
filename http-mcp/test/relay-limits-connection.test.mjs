// The node connection of the signed relay while a client leaves, and while a call of its lease is under way.
import test from 'node:test';
import assert from 'node:assert/strict';
await import('./helpers/lift-purchase-hold.mjs');
const { payable, sendCreate, signedWorld } = await import('./helpers/signed-relay-world.mjs');
const { gatedRelay, turns, until } = await import('./helpers/gated-relay.mjs');

const ok = (answer, name) => assert.equal(answer.status, 200, `${name}: ${JSON.stringify(answer.body)}`);

test('a client that leaves during its signature leaves no lease behind, and the next buyer gets the connection', async t => {
  const s = await signedWorld(t), g = await gatedRelay(s), [a, b] = ['a', 'b'].map(name => g.buyer(name));
  const { binding } = (await a.bind()).body, fence = await g.fence(a.wallet.address), leaving = new AbortController();
  const left = a.signature(binding, { signal: leaving.signal }).catch(error => error.name);
  await until('the signature is under way', () => a.admissions() === 2);
  leaving.abort();
  assert.equal(await left, 'AbortError');
  await until('the server notices', () => g.left('a'));
  await fence.release();
  let answer = null;
  b.bind().then(given => { answer = given; });
  await until('the next buyer is bound within the time of the lease', () => answer !== null);
  ok(answer, 'b');
  assert.deepEqual([a.grant().lease_hash, a.admissions()], [null, 2]);
});

test('a lease keeps the connection while its confirmation and its broadcast are under way, and the broadcast gives it back', async t => {
  const s = await signedWorld(t), payment = await payable(s, await sendCreate(s)), g = await gatedRelay(s, { busyWaitMs: 60_000 }), [b, c] = ['b', 'c'].map(name => g.buyer(name));
  g.watch('a', payment.relay);
  // Keeps the node's answer to one call until the test lets it go.
  function kept(call) {
    let give = null;
    s.node.during = name => (name === call ? new Promise(resolve => { give = () => { s.node.during = undefined; resolve(); }; }) : undefined);
    return { reached: () => until(`the node is asked for ${call}`, () => give !== null), go: () => give() };
  }
  const leaseId = await payment.steps.lease(payment.transfer);
  const confirming = kept('confirmTx'), confirmed = payment.steps.confirm(payment.tx);
  await confirming.reached();
  // The router's clock is past the lease now. Each call that arrives asks whether the connection is free.
  g.clock.ahead = 31_000;
  const first = b.bind();
  await until('b asks', () => g.asked('b') > 0); await turns();
  assert.equal(b.admissions(), 0, 'the confirmation is under way');
  g.clock.ahead = 0; confirming.go();
  const confirmation = await confirmed; ok(confirmation, 'confirm');
  await turns();
  assert.equal(b.admissions(), 0, 'the lease has time left');
  ok(await payment.steps.claim(leaseId, payment.tx.hash), 'claim');
  const sending = kept('broadcastTx'), sent = payment.steps.broadcast(confirmation.body);
  await sending.reached();
  g.clock.ahead = 31_000;
  const second = c.bind();
  await until('c asks', () => g.asked('c') > 0); await turns();
  assert.deepEqual([b.admissions(), c.admissions()], [0, 0], 'the broadcast is under way');
  g.clock.ahead = 0; sending.go();
  ok(await sent, 'broadcast');
  await until('b has the connection before the end of the lease', () => b.admissions() === 1);
  ok(await first, 'b'); ok(await second, 'c');
});
