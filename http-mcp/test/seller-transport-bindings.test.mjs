// One seller transport per buyer session, built by the installed client from that session's own parts and with no buyer key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { client, effectBoundary, sellerComposition } from './helpers/seller-composition-world.mjs';

const { endpointProofFor } = await import('../src/sdk/seller-transport-inputs.mjs');

test('two buyers use distinct delegated seller transports without a client key', async (t) => {
  const world = await sellerComposition(t);
  const buyers = [await world.buyer(), await world.buyer()], sessions = buyers.map(world.sessionOf);
  const parts = sessions.map(({ admission: { binding, currentLocal }, transportOptions: { authority, delegatedCommandsFor }, sessionPolicyFor }) => {
    const boundary = effectBoundary({ binding, currentLocal, stopped: () => world.stop, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS });
    return { authority, binding, sessionPolicyFor, endpointProofFor, effectBoundary: boundary, delegatedCommandsFor };
  });
  const transports = parts.map((options) => client.createSourceDemoSellerTransport(options));
  assert.equal(new Set([...sessions.map(({ binding }) => binding), ...sessions.map(({ sessionPolicyFor }) => sessionPolicyFor), ...parts.map((part) => part.effectBoundary), ...transports]).size, 8, 'nothing is shared');

  for (const [index, transport] of transports.entries()) {
    const { effectBoundary: boundary, ...options } = parts[index];
    for (const name of ['sessionPolicyFor', 'endpointProofFor', 'delegatedCommandsFor']) assert.equal(transport[name], options[name], name);
    assert.equal(transport.effectBoundary, boundary);
    assert.deepEqual([Reflect.ownKeys(boundary), Object.isFrozen(boundary)], [['signerFor'], true], 'no fence, no key and no brand');
    assert.throws(() => transport.effectBoundary.signerFor(), { code: 'session_signer_unsupported' });
    const { authority, binding } = parts[1 - index];
    for (const foreign of [{ authority }, { binding }, { binding: { ...options.binding } }]) {
      assert.throws(() => client.createSourceDemoSellerTransport({ ...parts[index], ...foreign }), { code: 'authority_unbound' });
    }
    assert.throws(() => client.createSourceDemoSellerTransport({ ...parts[index], sessionSignerFor: () => null }), { code: 'session_signer_unsupported' });
  }

  // Inside one buyer's own action, the other buyer's policy still refuses that purchase.
  const order = await world.order(buyers[0]);
  let checked = 0;
  world.atEntry = () => {
    assert.equal(sessions[0].sessionPolicyFor(world.row(order)).expiresAt, Date.parse(world.row(order).terms.approvalExpiresAt));
    assert.throws(() => sessions[1].sessionPolicyFor(world.row(order)));
    checked += 1;
  };
  await world.begin('agreementBeginRequest', { ...order.args, address: buyers[0].wallet.address });
  assert.deepEqual([checked, world.forbidden, world.sends], [1, [], []]);
});

test('a delegated command refuses a stale or foreign buyer session', async (t) => {
  const world = await sellerComposition(t), [a, b] = [await world.buyer(), await world.buyer()];
  const ready = async (buyer) => {
    const order = await world.order(buyer), job = await world.agreed(order);
    job.committable = false; // The chain shows no commitment, so nothing but a sent command could move the order on.
    world.forget();
    return order;
  };
  const other = await ready(b), submit = (args) => world.facade.agreementSubmit(args).then(() => null, ({ code }) => code);
  const foreignReader = () => world.sessionOf(b).approvalReaderFor(world.row(other));
  for (const [why, fault, code] of [['a Listing that no longer verifies', { sale: () => world.saleOf({ transactable: false }) }, 'listing_not_transactable'], ['no seller route', { resolve: () => undefined }],
    ['another seller endpoint', { resolve: (found) => found && { ...found, endpoint: 'https://other-seller.example.test' } }], ["the other buyer's approval", { resolve: (found) => found && { ...found, approval: foreignReader() } }]]) {
    const order = await ready(a);
    Object.assign(world, fault);
    const refused = await submit(order.args);
    if (code) assert.equal(refused, code, why);
    const { stage, commitment } = world.row(order).state.protocol;
    assert.deepEqual([world.sends, world.forbidden, world.row(order).status, stage === 'seller-committed', commitment], [[], [], 'agreement_pending', false, undefined], why);
    Object.assign(world, { sale: null, resolve: null });
    // The same command leaves once the fault is gone, so the fault alone kept it back.
    world.forget();
    await submit(order.args);
    assert.deepEqual(world.sends.map(({ parsed }) => parsed.scope.buyer), [a.wallet.claim], why);
  }

  const last = await ready(a);
  assert.equal(await submit({ ...last.args, token: other.args.token }), 'not_found', "the other buyer's link");
  world.unlink(a);
  assert.equal(await submit(last.args), 'not_found', 'an ended session');
  assert.deepEqual(world.sends, []);
});

test('each linked buyer reaches only its own seller with its own approval reader', async (t) => {
  const world = await sellerComposition(t), buyers = [await world.buyer(), await world.buyer()];
  const orders = [await world.order(buyers[0]), await world.order(buyers[1])], [first, second] = orders;
  const jobOf = (order) => world.row(order).terms.protocol.jobId, protocolOf = (order) => world.row(order).state.protocol;
  const request = async ({ args, buyer }) => (await world.begin('agreementBeginRequest', { ...args, address: buyer.wallet.address })).message;
  const accept = ({ args, buyer }, message) => world.begin('agreementBeginAccept', { ...args, buyerProofSignature: buyer.wallet.signBytes(message).toString('base64url') });
  const sentFor = () => world.sends.map(({ parsed: { scope } }) => [scope.buyer, scope.jobId, scope.seller]);
  const own = (order) => [order.buyer.wallet.claim, jobOf(order), world.seller.claim];

  // Each step of one buyer runs between two steps of the other.
  const messages = [await request(first), await request(second)];
  world.forget();
  await accept(second, messages[1]);
  await accept(first, messages[0]);
  assert.deepEqual(sentFor(), [own(second), own(first)]);
  for (const order of orders) {
    await world.facade.agreementIdentity({ ...order.args, address: order.buyer.wallet.address });
    const { sessionBegin: { claim, approvalSnapshot }, sessionDelegation: { payload } } = protocolOf(order);
    assert.deepEqual([claim, approvalSnapshot.purchaseId, approvalSnapshot.buyer], [world.sellerSession.claim, order.id, order.buyer.wallet.claim]);
    assert.deepEqual([payload.buyer, payload.jobId, payload.seller], own(order), 'the wallet is asked to delegate for its own purchase');
  }

  const committing = [await world.order(buyers[0]), await world.order(buyers[1])], used = [];
  for (const order of committing) await world.agreed(order);
  for (const order of committing) {
    const readers = [];
    world.forget();
    world.resolve = (found) => { if (found) readers.push(found.approval); return found; };
    await world.facade.agreementSubmit(order.args);
    world.resolve = null;
    assert.deepEqual([sentFor(), world.row(order).status], [[own(order)], 'awaiting_approval']);
    assert.ok(readers.length > 0);
    used.push(readers);
  }
  const MISSING = { current: false, code: 'approval_missing' };
  for (const [index, readers] of used.entries()) {
    const [mine, theirs] = [committing[index], committing[1 - index]];
    for (const reader of readers) assert.deepEqual([reader.read(mine.id).buyer, reader.read(theirs.id), used[1 - index].includes(reader)], [mine.buyer.wallet.claim, MISSING, false]);
  }
});
