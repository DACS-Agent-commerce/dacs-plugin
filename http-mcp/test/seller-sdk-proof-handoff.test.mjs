// Where a buyer sends a delegated seller request, and whose answer it takes: the origin and seller the purchase saved, never an
// endpoint proof handed to this server. The client, its transport and the gate are the real ones; the seller is scripted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SELLER_ORIGIN, sellerComposition } from './helpers/seller-composition-world.mjs';

const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs');
const { endpointProofFor } = await import('../src/sdk/seller-transport-inputs.mjs');

const BEGIN = '/dacs/v1/sessions/begin', COMMANDS = '/dacs/v1/sessions/commands', DISCOVERY = '/.well-known/dacs-seller.json';
const base64url = (value) => Buffer.from(value).toString('base64url');

test('delegated requests use the prepared seller origin and retained claim', async (t) => {
  const world = await sellerComposition(t);
  const buyer = await world.buyer(), { wallet } = buyer;
  const signed = async () => {
    const order = await world.order(buyer);
    const { message } = await world.begin('agreementBeginRequest', { ...order.args, address: wallet.address });
    return { order, accept: () => world.begin('agreementBeginAccept', { ...order.args, buyerProofSignature: base64url(wallet.signBytes(message)) }) };
  };
  const { order, accept } = await signed();
  const claimOf = ({ state }) => state.protocol.sessionBegin.claim;
  world.forget();

  for (const [fault, set, code] of [['an endpoint that is no URL', { resolve: (found) => ({ ...found, endpoint: 'not a url' }) }, 'seller_agent_unavailable'],
    ['another origin', { resolve: (found) => ({ ...found, endpoint: 'https://other-seller.example.test' }) }, 'seller_agent_changed'],
    ['another node connection at the last moment', { connecting: () => { world.local = { ...world.owner.currentLocal(), connectionId: 'TEST-other-connection' }; } }, 'tp1_local_binding_changed']]) {
    Object.assign(world, set);
    await assert.rejects(accept(), { code }, fault);
    Object.assign(world, { resolve: null, connecting: null, local: null });
    assert.deepEqual([world.sends, claimOf(world.row(order))], [[], undefined], `${fault}: no byte was sent`);
  }
  assert.equal((await accept()).claim, world.sellerSession.claim, 'the same purchase, with nothing changed');
  assert.deepEqual(world.sends.map(({ origin, path, parsed }) => [origin, path, parsed.scope.seller]), [[SELLER_ORIGIN, BEGIN, world.row(order).terms.seller.claim]]);

  await t.test('an answer signed by another seller is not taken', async () => {
    const second = await signed(), { send } = world, other = createEphemeralWallet();
    world.send = async (request) => {
      const answer = await send(request), { signature, ...claimed } = JSON.parse(answer.headers['x-dacs-session-answer']);
      assert.equal(typeof signature, 'string');
      const forged = { ...claimed, seller: other.claim };
      return { ...answer, headers: { ...answer.headers, 'x-dacs-session-answer': canonicalize({ ...forged, signature: base64url(other.signBytes(Buffer.from(`dacs-session-answer:v1:${canonicalize(forged)}`))) }) } };
    };
    await assert.rejects(second.accept());
    world.send = send;
    assert.equal(claimOf(world.row(second.order)), undefined);
  });

  await t.test('a later command goes to the same origin, with no proof, discovery or buyer signature', async () => {
    world.forget();
    await world.committed(await world.order(buyer));
    assert.deepEqual(world.sends.map(({ origin, path }) => [origin, path]), [[SELLER_ORIGIN, BEGIN], [SELLER_ORIGIN, COMMANDS]]);
    assert.deepEqual([world.sends.filter(({ path }) => path === DISCOVERY), world.forbidden], [[], []]);
  });
});

test('a supplied endpoint proof is refused and nothing is signed or sent', async (t) => {
  const world = await sellerComposition(t);
  const order = await world.order(await world.buyer()), operation = world.row(order);
  // The seller's own signed discovery document, as its public endpoint serves it.
  const { status, body } = await world.send({ origin: SELLER_ORIGIN, path: DISCOVERY, method: 'GET' }), proof = JSON.parse(Buffer.from(body).toString());
  assert.deepEqual([status, JSON.stringify(proof).includes(world.seller.claim)], [200, true]);
  world.forget();
  for (const args of [[operation], [{ ...operation, endpointProof: proof }], [operation, proof], []]) {
    assert.throws(() => endpointProofFor(...args), { code: 'seller_endpoint_proof_unsupported' });
  }
  assert.deepEqual([world.effects(), world.queries, world.h.chain.requests ?? []], [{ entered: [], sent: [], forbidden: [] }, [], []]);
  assert.deepEqual(world.row(order), operation);
});
