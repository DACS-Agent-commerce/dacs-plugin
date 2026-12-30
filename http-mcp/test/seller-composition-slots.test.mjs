// Buyer sessions with a seller transport: the gate every seller action passes, the slot that builds a session's protocol, and
// the delegated seller route. The parts under test are private to src/sdk/switch-on.mjs and no route reaches them yet, so the
// world composes them behind the shipped purchase holds; the last test checks those holds on the shipped composition.
import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import { FEE_CAPS, FIXED_TEXT, MINUTE, SELLER_ORIGIN, START, client, effectBoundary, gateway, sellerComposition, sellerSessionParts } from './helpers/seller-composition-world.mjs';

const NEW_ORDER = ['read', 'read', 'verify', 'verified', 'read', 'policy'];
const NOTHING = { entered: [], sent: [], forbidden: [] };
const DEADLINE = START + 30 * MINUTE;
const OTHER_ORIGIN = 'https://other-seller.example.test';
const UNVERIFIED = { code: 'seller_listing_unverified' };
const settle = (promise) => promise.then((result) => ({ result }), (error) => ({ error }));

// Ways a buyer session or its purchase stops being the one an action started with, and the refusal of each.
const CHANGES = [
  ['the wallet is unlinked', (world, order) => world.unlink(order.buyer), 'not_found'],
  ['the session is replaced', (world, order) => world.reopen(order.buyer), 'tp1_local_binding_changed'],
  ['the node connection changes', (world) => { world.local = { ...world.owner.currentLocal(), connectionId: 'TEST-other-connection' }; }, 'tp1_local_binding_changed'],
  ['the approval link expires', (world, order) => world.save(order, {}, { handoff_expires_at: new Date(START).toISOString() }), 'not_found'],
  ['the purchase is closed', (world, order) => world.save(order, {}, { status: 'cancelled' }), 'invalid_state'],
];

test("authenticated buyer actions use that buyer's verified listing and shared gate", async (t) => {
  const world = await sellerComposition(t);
  const { facade, gate, pin, seller } = world;
  const query = { listingId: pin.listingId, version: pin.version, seller: seller.claim, fresh: true };
  const [a, b] = [await world.buyer(), await world.buyer()];
  const address = a.wallet.address;
  // Each step starts from the world's own answers, whatever the step before it left behind.
  t.beforeEach(() => Object.assign(world, { sale: null, policy: null, atEntry: null, local: null }));
  const started = async (buyer = a) => {
    const order = await world.order(buyer);
    await world.begun(order);
    world.forget();
    return order;
  };
  // One new-order action: its own fresh verification, captured and read back, then one service call with the caller's own arguments.
  const assertGated = (action, args, outcome) => {
    const [entry, ...more] = world.entries, [asked] = world.queries;
    assert.deepEqual(more, [], action);
    assert.deepEqual(world.trace.slice(0, NEW_ORDER.length + 1), [...NEW_ORDER, action]);
    assert.equal(world.trace.filter((event) => event === 'policy').length, 1, action);
    assert.deepEqual(asked.query, query);
    assert.equal(asked.wallet, entry.wallet);
    assert.equal(entry.captured, asked.result, 'the whole verified result is what the action can read');
    assert.equal(entry.recovering, false, action);
    if (args) assert.equal(entry.args, args);
    if (outcome) assert.deepEqual([outcome.result, outcome.error], [entry.result, entry.error]);
    return entry;
  };

  await t.test('two open sessions have their own bindings and nothing captured', async () => {
    const [first, second] = [a, b].map(world.sessionOf);
    assert.notEqual(first.binding, second.binding);
    for (const [buyer, { binding }] of [[a, first], [b, second]]) {
      const asked = { operation: world.row(await world.order(buyer)), binding };
      assert.throws(() => gate.readVerifiedSeller(asked), UNVERIFIED);
      assert.equal(gate.isBuyerRecovery(asked), false);
    }
  });

  await t.test('each step of an order verifies the saved Listing once and then makes one service call', async () => {
    for (const [buyer, action, extra] of [[a, 'agreementIdentity', { address }], [b, 'agreementIdentity', { address: b.wallet.address }], [a, 'agreementPlan', { signature: 'TEST-signature' }],
      [a, 'agreementSubmit', { agreementSignature: 'TEST-signature' }], [a, 'issueApprovalChallenge', { address }], [a, 'protocolRecheck', {}]]) {
      const args = Object.freeze({ ...(await started(buyer)).args, ...extra });
      assertGated(action, args, await settle(facade[action](args)));
    }
  });

  await t.test('both begin steps pass the gate once, and no other action enters through begin', async () => {
    const order = await world.order(a);
    world.forget();
    const request = Object.freeze({ ...order.args, address });
    const asked = await settle(world.begin('agreementBeginRequest', request));
    assertGated('agreementBeginRequest', request, asked);
    world.forget();
    const accept = Object.freeze({ ...order.args, buyerProofSignature: a.wallet.signBytes(asked.result.message).toString('base64url') });
    const begun = await settle(world.begin('agreementBeginAccept', accept));
    assertGated('agreementBeginAccept', accept, begun);
    assert.equal(begun.result.claim, world.sellerSession.claim);
    world.forget();
    await assert.rejects(world.begin('agreementIdentity', request), TypeError);
    assert.deepEqual([world.trace, world.effects()], [['read'], NOTHING], 'an unknown begin action verifies nothing');
  });

  await t.test('the portal identity step passes the same gate, and a foreign approval link reaches nothing', async () => {
    const order = await started(), foreign = await started(b);
    const refused = await world.post({ ...foreign, args: order.args }, 'agreement/identity', { address });
    assert.deepEqual([refused.status, world.queries, world.effects()], [404, [], NOTHING]);
    world.forget();
    const answer = await world.post(order, 'agreement/identity', { address });
    assert.equal(answer.status, 200);
    // Two local database reads: the route's stop file check reads the purchase of the link before the page authenticates the link.
    assert.deepEqual(world.trace.splice(0, 2), ['read', 'read'], 'the page authenticates the link before the action');
    const { args, result } = assertGated('agreementIdentity');
    assert.deepEqual(args, { ...order.args, address });
    assert.equal(answer.body.signRequest.delegation.message, result.delegation.message);
    await assert.rejects(gate.dispatchBuyerAction({ accountId: b.accountId, wallet: b.wallet.address, action: 'agreementIdentity', args }), { code: 'not_found' });
    assert.equal(world.entries.length, 1, 'another buyer cannot dispatch this purchase');
  });

  await t.test('a Listing that does not verify, or is not the saved one, stops the action', async () => {
    const { listing, saleOf } = world;
    const elsewhere = { ...listing, seller: { ...listing.seller, publicEndpoint: OTHER_ORIGIN } };
    const faults = [['the verifier fails', () => { throw new Error('TEST-verifier-down'); }, { message: 'TEST-verifier-down' }], ['the Listing is revoked', () => saleOf({ transactable: false, disposition: 'revoked' }), { code: 'listing_not_transactable' }],
      ...[{ listingId: 'another' }, { version: 2 }, { contentHash: 'b'.repeat(64) }, { anchor: null }, { seller: b.wallet.claim }, { listing: elsewhere }, { listing: undefined }]
        .map((changed) => [`the result has another ${Object.keys(changed)[0]}`, () => saleOf(changed), UNVERIFIED])];
    const order = await started();
    for (const [fault, answer, refusal] of faults) {
      world.sale = answer;
      world.forget();
      await assert.rejects(facade.agreementIdentity({ ...order.args, address }), refusal, fault);
      assert.deepEqual([world.trace.includes('policy'), world.effects()], [false, NOTHING], fault);
    }
    world.sale = null;
    const { terms } = world.row(order);
    world.save(order, {}, { terms: JSON.stringify({ ...terms, protocol: { ...terms.protocol, sellerAgent: OTHER_ORIGIN } }) });
    await assert.rejects(facade.agreementIdentity({ ...order.args, address }), UNVERIFIED, 'the Listing names another origin than the prepared terms');
    assert.deepEqual(world.effects(), NOTHING);
  });

  await t.test('only that action can read what it verified, and only until it ends', async () => {
    const order = await started(), rows = { other: world.row(await world.order(a)), foreign: world.row(await world.order(b)) };
    const { binding, verifier } = world.sessionOf(a), asked = { operation: world.row(order), binding };
    let later;
    world.atEntry = async ({ captured }) => {
      for (const wrong of [{ operation: rows.other, binding }, { operation: rows.foreign, binding }, { ...asked, binding: world.sessionOf(b).binding }, { ...asked, binding: { ...binding } }]) {
        assert.throws(() => gate.readVerifiedSeller(wrong), UNVERIFIED);
      }
      assert.notEqual(await verifier.verify({ ...query }), captured);
      assert.equal(gate.readVerifiedSeller(asked), captured, 'a later verification of the same Listing does not replace it');
      later = AsyncResource.bind(() => gate.readVerifiedSeller(asked));
    };
    await facade.agreementIdentity({ ...order.args, address });
    assert.throws(later, UNVERIFIED, 'a callback that outlives the action reads nothing');
    world.atEntry = () => { throw new Error('TEST-action-failed'); };
    await assert.rejects(facade.agreementIdentity({ ...order.args, address }), { message: 'TEST-action-failed' });
    assert.throws(later, UNVERIFIED);
    world.atEntry = null;
  });

  for (const [change, apply, code] of CHANGES) {
    await t.test(`when ${change} during the action, what it verified is dropped`, async () => {
      const order = await started(await world.buyer()), { binding } = world.sessionOf(order.buyer);
      const read = () => gate.readVerifiedSeller({ operation: world.row(order), binding });
      // The action's own outcome after the change does not matter, so the checks inside it report through `checked`.
      let checked = false;
      world.atEntry = async () => {
        await apply(world, order);
        assert.throws(read, { code });
        world.local = null;
        assert.throws(read);
        checked = true;
      };
      await settle(facade.agreementIdentity({ ...order.args, address: order.buyer.wallet.address }));
      assert.equal(world.entries.length, 1);
      assert.equal(checked, true, 'what it verified was still readable after the change');
    });

    await t.test(`when ${change} before a held verification answers, a valid answer starts nothing`, async () => {
      const order = await started(await world.buyer()), held = gateway();
      world.sale = held.take;
      const action = assert.rejects(facade.agreementIdentity({ ...order.args, address: order.buyer.wallet.address }), { code });
      await held.reached;
      await apply(world, order);
      held.release(world.saleOf());
      await action;
      assert.deepEqual(world.effects(), NOTHING);
    });
  }

  for (const [fault, changed, code, badFirst] of [['is refused', { transactable: false }, 'listing_not_transactable', true], ['is for another version', { version: 2 }, UNVERIFIED.code, false]]) {
    await t.test(`of two overlapping actions on one purchase, the one whose verification ${fault} starts nothing`, async () => {
      const order = await started(), [bad, good] = [gateway(), gateway()], valid = world.saleOf();
      const answers = [bad.take, good.take];
      world.sale = () => (answers.shift() ?? world.saleOf)();
      const refused = assert.rejects(facade.protocolRecheck({ ...order.args }), { code });
      await bad.reached;
      const accepted = facade.agreementIdentity({ ...order.args, address });
      await good.reached;
      const releases = [() => { bad.release(world.saleOf(changed)); return refused; }, () => { good.release(valid); return accepted; }];
      for (const release of badFirst ? releases : releases.reverse()) await release();
      assert.deepEqual(world.entries.map(({ action, captured }) => [action, captured === valid]), [['agreementIdentity', true]]);
      world.sale = null;
    });
  }

  await t.test('the approval challenge of a committed purchase is a new order action, on the portal and the facade', async () => {
    const challenges = () => world.db.prepare('SELECT COUNT(*) AS n FROM challenges').get().n;
    for (const through of ['portal', 'facade']) {
      const order = await world.order(a);
      await world.committed(order);
      const args = { ...order.args, address }, count = challenges();
      const ask = async () => {
        world.forget();
        if (through === 'facade') return settle(facade.issueApprovalChallenge(args));
        const { status, body } = await world.post(order, 'challenge', { address });
        world.trace.splice(0, 2); // The two reads of the link, as above.
        return status === 200 ? { result: body } : { error: { code: body.error } };
      };
      for (const [fault, code] of [[{ sale: () => world.saleOf({ transactable: false }) }, 'listing_not_transactable'], [{ policy: () => START }, 'session_key_expired']]) {
        Object.assign(world, fault);
        assert.equal((await ask()).error.code, code);
        assert.deepEqual([world.effects(), challenges()], [NOTHING, count]);
        Object.assign(world, { sale: null, policy: null });
      }
      const { result } = await ask();
      assert.deepEqual(assertGated('issueApprovalChallenge').args, args);
      assert.deepEqual([challenges(), result.address], [count + 1, address]);
      assert.match(result.message, new RegExp(`operation: ${order.id}\n`));
    }
  });

  await t.test('after shutdown closes the node connection, no action starts', async () => {
    const order = await started();
    world.owner.close();
    await assert.rejects(facade.agreementIdentity({ ...order.args, address }), { code: 'tp1_local_binding_changed' });
    assert.deepEqual([world.queries, world.effects()], [[], NOTHING]);
  });
});

test('a session builder takes one object with exactly its account, wallet and key', async (t) => {
  const { build, factory, node, bound } = await sellerComposition(t);
  const good = { accountId: 'TEST-account', wallet: `0x${'a'.repeat(64)}`, key: { session: 'TEST-session', current: () => true } };
  const { accountId, wallet, key } = good, reads = node.reads.length;
  const without = (name) => Object.fromEntries(Object.entries(good).filter(([member]) => member !== name));
  const faults = [...Object.keys(good).flatMap((name) => [[`no ${name}`, [without(name)]], [`undefined ${name}`, [{ ...good, [name]: undefined }]]]),
    ['an unknown member', [{ ...good, account: accountId }]], ['an unknown symbol', [{ ...good, [Symbol('TEST')]: 1 }]], ['nothing', []], ['null', [null]],
    ['positions, account first', [accountId, wallet, key]], ['positions, wallet first', [wallet, key]], ['a second argument', [good, key]]];
  for (const [fault, args] of faults) await assert.rejects(build(...args), TypeError, fault);
  assert.deepEqual([factory.calls.length, node.reads.length, bound.length], [0, reads, 0], 'nothing was read or built');
  assert.equal((await build(good)).wallet, wallet, 'the three members alone build a session');
});

// What the protocol factory takes, in order, and the members it must receive untouched.
const FACTORY_OPTIONS = ['admission', 'stopped', 'chain', 'feeCeilingOs', 'db', 'store', 'ops', 'coordinates', 'now', 'fetchImpl', 'buyerAccess', 'receiptFeeCeilings', 'buyerMandateCapOs', 'dacsProtocol', 'listingVerifier', 'service'];
const PROTOCOL_MEMBERS = ['walletAgreement', 'sellerTransport', 'nativeSellerCommitment', 'nativeAgreementPayment', 'nativePaymentEvidence', 'demDeliveryContext', 'nativeDemDelivery'];
const WALLET_MEMBERS = ['bridgeFor', 'rpcUrl', 'network', 'journal', 'sourceCapability'];
const TEXT_MODULE = Object.freeze({ kind: 'pure-synchronous-text-module', configured: true, pure: true, deterministic: true, synchronous: true });

test('the buyer factory receives the complete session options exactly once', async (t) => {
  const world = await sellerComposition(t);
  const { buildProtocolForBuyer, factory } = world;
  const [a, b] = [await world.buyer(), await world.buyer()];
  const inputs = async (changed = {}) => ({ ...(await world.slotInputs(a.accountId, a.wallet.address)).options, ...changed });
  const forgetCalls = () => { factory.calls.length = factory.protocols.length = 0; };

  await t.test('opening a session makes one factory call for that buyer and keeps its protocol', () => {
    assert.equal(factory.calls.length, 2);
    for (const [index, buyer] of [a, b].entries()) {
      const session = world.sessionOf(buyer), [received, ...more] = factory.calls[index];
      assert.deepEqual(more, []);
      assert.deepEqual([session.accountId, session.wallet, session.options.wallet], [buyer.accountId, buyer.wallet.address, buyer.wallet.address]);
      assert.equal(session.protocol, factory.protocols[index]);
      assert.equal(received.listingVerifier, session.verifier);
      assert.equal(received.admission.binding, session.binding);
    }
  });

  await t.test('every option arrives in order and by identity, with all seven protocol members', async () => {
    for (const service of [FIXED_TEXT, TEXT_MODULE]) {
      const given = await inputs({ service }), kept = { options: { ...given }, admission: { ...given.admission }, protocol: { ...given.dacsProtocol }, wallet: { ...given.dacsProtocol.walletAgreement } };
      forgetCalls();
      const protocol = buildProtocolForBuyer(given);
      assert.equal(factory.calls.length, 1);
      const [[received, ...more]] = factory.calls;
      assert.deepEqual([more, Object.keys(received)], [[], FACTORY_OPTIONS]);
      assert.equal(protocol, factory.protocols[0]);
      const same = (names, actual, expected) => {
        for (const name of names) {
          assert.ok(expected[name] !== undefined && expected[name] !== null, `${name} is given`);
          assert.equal(actual[name], expected[name], name);
        }
      };
      same(FACTORY_OPTIONS, received, kept.options);
      same(['binding', 'currentLocal'], received.admission, kept.admission);
      same(PROTOCOL_MEMBERS, received.dacsProtocol, kept.protocol);
      same(WALLET_MEMBERS, received.dacsProtocol.walletAgreement, kept.wallet);
      assert.deepEqual([Object.keys(received.dacsProtocol), Object.keys(received.dacsProtocol.walletAgreement)], [PROTOCOL_MEMBERS, WALLET_MEMBERS]);
      assert.deepEqual([received.receiptFeeCeilings, received.buyerMandateCapOs, received.feeCeilingOs], [FEE_CAPS.receiptFeeCeilings, FEE_CAPS.buyerMandateCapOs, client.PAID_WRITE_FEE_CEILING_OS]);
      assert.equal(received.buyerAccess.assertWallet(a.wallet.address), undefined);
      assert.throws(() => received.buyerAccess.assertWallet(b.wallet.address));
    }
  });

  await t.test('a host without a native seller commitment may pass null buyer access', async () => {
    const { dacsProtocol: { walletAgreement, sellerTransport } } = await inputs();
    const given = await inputs({ buyerAccess: null, dacsProtocol: { walletAgreement, sellerTransport } });
    forgetCalls();
    const protocol = buildProtocolForBuyer(given);
    assert.deepEqual([factory.calls.length, factory.calls[0][0].buyerAccess, protocol === factory.protocols[0]], [1, null, true]);
  });

  await t.test('a factory that throws is asked once and its error is the caller\'s', async () => {
    const given = await inputs();
    forgetCalls();
    factory.fault = new Error('TEST-factory-failed');
    assert.throws(() => buildProtocolForBuyer(given), (error) => error === factory.fault);
    assert.equal(factory.calls.length, 1);
    factory.fault = null;
  });

  await t.test('one wrong input is the caller\'s fault and never reaches the factory', async () => {
    const good = await inputs(), other = (await world.slotInputs(b.accountId, b.wallet.address)).options;
    const { admission, chain, dacsProtocol, receiptFeeCeilings } = good;
    const required = ['stopped', 'chain', 'feeCeilingOs', 'db', 'store', 'ops', 'coordinates', 'now', 'fetchImpl', 'buyerAccess', 'receiptFeeCeilings', 'buyerMandateCapOs', 'dacsProtocol', 'listingVerifier', 'service', 'admission'];
    const faults = [...required.map((name) => [`no ${name}`, { [name]: undefined }]),
      ['the obsolete seller endpoint', { dacsProtocol: { ...dacsProtocol, sellerEndpoint: undefined } }], ['nested buyer access', { dacsProtocol: { ...dacsProtocol, buyerAccess: good.buyerAccess } }],
      ['null buyer access with a native seller commitment', { buyerAccess: null }], ['asynchronous buyer access', { buyerAccess: { async assertWallet() {} } }],
      ['no payment fee ceiling', { receiptFeeCeilings: { anchorFeeCeilingOs: receiptFeeCeilings.anchorFeeCeilingOs } }], ['no anchor fee ceiling', { receiptFeeCeilings: { payFeeCeilingOs: receiptFeeCeilings.payFeeCeilingOs } }],
      ['a numeric fee ceiling', { feeCeilingOs: 1000 }], ['a zero fee ceiling', { feeCeilingOs: '0' }], ['a mandate cap that is not decimal text', { buyerMandateCapOs: '1e9' }],
      ['a chain that reads no fee', { chain: { ...chain, getTransactionFees: undefined } }], ['another account', { accountId: b.accountId }], ['another wallet', { wallet: b.wallet.address }],
      ['another session\'s admission', { admission: other.admission }], ['a copied binding', { admission: { ...admission, binding: { ...admission.binding } } }],
      ['another local reader', { admission: { ...admission, currentLocal: () => admission.currentLocal() } }], ['another session\'s verifier', { listingVerifier: other.listingVerifier }],
      ['a verifier outside the gate', { listingVerifier: { verify: good.listingVerifier.verify } }], ['another service', { service: { kind: 'free-text' } }],
      ...Object.keys(TEXT_MODULE).slice(1).map((flag) => [`a text module that is not ${flag}`, { service: { ...TEXT_MODULE, [flag]: false } }]), ['a text module with a missing flag', { service: { ...TEXT_MODULE, pure: undefined } }]];
    forgetCalls();
    for (const [fault, changed] of faults) assert.throws(() => buildProtocolForBuyer({ ...good, ...changed }), TypeError, fault);
    assert.equal(factory.calls.length, 0);
    buildProtocolForBuyer(good);
    assert.equal(factory.calls.length, 1, 'the unchanged inputs pass');
  });
});

test('seller action preflight stops at the purchase approval deadline', async (t) => {
  const world = await sellerComposition(t);
  const { facade, gate } = world;
  const COMMAND = '/dacs/v1/sessions/commands', LATER = { ...NOTHING, entered: ['protocolRecheck'] };
  const revoked = () => world.saleOf({ transactable: false, disposition: 'revoked' });
  const at = (minute) => { world.clock = START + minute * MINUTE; };
  // An order taken to `stage` at the start of its approval window, by a new buyer unless one is given.
  const orderAt = async (stage, buyer) => {
    Object.assign(world, { clock: START, sale: null, policy: null, resolve: null, answer: null, atEntry: null });
    const order = await world.order(buyer ?? await world.buyer());
    await world[stage](order);
    world.forget();
    return order;
  };
  const protocolOf = (order) => world.row(order).state.protocol;
  const eventsOf = (order, type) => world.ops.history(order.id).filter((event) => event.type === type);
  // A recovery: one service call that verifies no Listing, asks no policy and signs or pays nothing.
  const assertRecovery = (action) => {
    assert.deepEqual(world.entries.map((entry) => [entry.action, entry.recovering, entry.captured]), [[action, true, null]]);
    assert.deepEqual([world.queries, world.trace.includes('policy'), world.forbidden], [[], false, []]);
    return world.entries[0];
  };
  const assertNotRecovering = (order) => assert.equal(gate.isBuyerRecovery({ operation: world.row(order), binding: world.sessionOf(order.buyer).binding }), false);

  for (const [kind, stage] of [['a purchase never approved', 'begun'], ['an approved purchase', 'handedOff']]) {
    await t.test(`${kind} starts a seller action until minute 30 and none from then on`, async () => {
      const order = await orderAt(stage), args = { ...order.args, address: order.buyer.wallet.address };
      world.clock = DEADLINE - 1;
      await settle(facade.issueApprovalChallenge(args));
      assert.deepEqual(world.effects().entered, ['issueApprovalChallenge'], 'the gate passes, whatever the service then answers');
      for (const clock of [DEADLINE, DEADLINE + MINUTE]) {
        world.clock = clock;
        world.forget();
        for (const action of ['issueApprovalChallenge', 'agreementIdentity', 'agreementSubmit']) await assert.rejects(facade[action](args), { code: 'session_key_expired' });
        assert.deepEqual(world.effects(), NOTHING);
      }
    });
  }

  await t.test('a policy that outlives the approval deadline, or is no time, is refused', async () => {
    const order = await orderAt('begun');
    for (const expiresAt of [DEADLINE + 1, String(DEADLINE), NaN, DEADLINE - 0.5]) {
      world.policy = () => expiresAt;
      await assert.rejects(facade.agreementIdentity({ ...order.args, address: order.buyer.wallet.address }), { code: 'seller_session_policy_invalid' });
    }
    assert.deepEqual(world.effects(), NOTHING);
  });

  await t.test('an approval given at the deadline is refused by the service itself', async () => {
    const order = await orderAt('committed'), { wallet } = order.buyer;
    const { challengeId, message } = await facade.issueApprovalChallenge({ ...order.args, address: wallet.address });
    world.clock = DEADLINE;
    await assert.rejects(facade.approve({ ...order.args, challengeId, signature: wallet.signHex(message) }), { code: 'invalid_state' });
    assert.equal(world.coordinates.get(order.id), null);
  });

  // The seller answered the commit command, but its commitment does not read back yet.
  const answeredCommit = async () => {
    const order = await orderAt('agreed'), job = world.jobOf(order);
    job.committable = false;
    await facade.agreementSubmit(order.args);
    const { stage, commitment, sellerReceipt } = protocolOf(order);
    assert.deepEqual([world.row(order).status, stage, commitment, sellerReceipt], ['agreement_pending', 'agreement-anchored', undefined, undefined]);
    assert.deepEqual([world.effects().sent, eventsOf(order, 'protocol_seller_command_answered').length], [[COMMAND], 1]);
    job.committable = true;
    world.forget();
    return order;
  };

  await t.test('a recheck before the commitment is a new order action that replays the answered commit once', async () => {
    const order = await answeredCommit(), commands = eventsOf(order, 'protocol_seller_command_saved'), job = world.jobOf(order);
    const answer = await world.post(order, 'protocol/recheck');
    const [{ captured, recovering, args }] = world.entries;
    assert.deepEqual([answer.status, answer.body.status, args], [200, 'awaiting_approval', order.args]);
    assert.deepEqual(world.trace.slice(0, NEW_ORDER.length + 4), ['read', 'read', 'read', ...NEW_ORDER, 'protocolRecheck'], 'the page authenticates the link twice and reads what was saved of a stop once before the action');
    assert.deepEqual([world.effects(), recovering, captured === world.queries[0].result], [LATER, false, true]);
    assert.ok(world.lookups.length > 0);
    for (const lookup of world.lookups) assert.deepEqual([lookup.operationId, lookup.recovering, lookup.captured === captured], [order.id, false, true]);
    const { stage, commitment, sellerReceipt } = protocolOf(order);
    assert.deepEqual([stage, commitment.contentHash, sellerReceipt], ['seller-committed', job.commitment.contentHash, job.sellerReceipt]);
    assert.deepEqual(eventsOf(order, 'protocol_seller_command_saved'), commands, 'the same command, never a second one');
  });

  await t.test('a recheck before the commitment that fails its gate leaves the answered commit as it was', async () => {
    for (const [fault, code] of [[{ sale: revoked }, 'listing_not_transactable'], [{ policy: () => START }, 'session_key_expired']]) {
      const order = await answeredCommit(), before = world.row(order);
      Object.assign(world, fault);
      assert.equal((await world.post(order, 'protocol/recheck')).body.error, code);
      assert.deepEqual([world.effects(), world.row(order)], [NOTHING, before]);
    }
  });

  for (const [when, minute, sale, code] of [['the Listing is revoked before the deadline', 29, revoked, 'listing_not_transactable'], ['the deadline is reached', 30, null, 'session_key_expired'],
    ['the Listing is revoked after the deadline', 31, revoked, 'listing_not_transactable'], ['the Listing is no longer valid', 31, () => world.saleOf({ transactable: false, disposition: 'expired' }), 'listing_not_transactable']]) {
    await t.test(`when ${when}, a payment of unknown outcome is read back with nothing sent, while a new order is refused`, async () => {
      const buyer = await world.buyer(), waiting = await orderAt('begun', buyer), order = await orderAt('handedOff', buyer);
      at(25);
      const hash = await world.pay(order);
      await facade.reportWalletResult({ ...order.args, walletError: 'TEST-wallet-closed' });
      const paid = world.coordinates.get(order.id);
      assert.deepEqual([world.row(order).status, paid.reportedTxHash], ['payment_uncertain', null]);
      at(minute);
      world.sale = sale;
      if (minute === 31) await world.reopen(buyer);
      for (const round of ['first', 'second']) {
        world.forget();
        const answer = await world.post(order, 'protocol/recheck');
        const { args, result } = assertRecovery('protocolRecheck');
        assert.deepEqual([answer.status, args, result.verification.outcome, result.verification.txHash], [200, order.args, 'awaiting_inclusion', hash], round);
        assert.deepEqual([world.effects(), world.coordinates.get(order.id).reportedTxHash, world.coordinates.get(order.id).handoffs], [LATER, hash, paid.handoffs], round);
        assertNotRecovering(order);
      }
      world.forget();
      await assert.rejects(facade.agreementIdentity({ ...waiting.args, address: buyer.wallet.address }), { code });
      assert.deepEqual(world.effects(), NOTHING);
    });
  }

  // One delegated payments command at the saved seller, every resolution inside the recovery, and evidence that reads back.
  const assertContinued = (order, action, hash) => {
    const entry = assertRecovery(action), { nativeEvidence, stage } = protocolOf(order), paid = world.coordinates.get(order.id);
    assert.ok(world.lookups.length > 0);
    for (const lookup of world.lookups) assert.deepEqual(lookup, { operationId: order.id, recovering: true, captured: null });
    assert.deepEqual(world.sends.map(({ origin, path, parsed }) => [origin, path, parsed.body.route]), [[SELLER_ORIGIN, COMMAND, '/dacs/v1/payments']]);
    assert.deepEqual([world.row(order).status, stage, nativeEvidence.status, paid.reportedTxHash, paid.handoffs], ['settled_verified', 'payment-evidenced', 'native-evidence-read-back', hash, 1]);
    assert.notEqual(paid.verifiedAt, null);
    assertNotRecovering(order);
    return entry;
  };
  // A paid order whose transfer is in block, reported while the seller could not be reached.
  const settledOrder = async () => {
    const order = await orderAt('handedOff'), hash = await world.pay(order, 'included');
    world.resolve = () => undefined;
    await facade.reportWalletResult({ ...order.args, txHash: hash });
    world.resolve = null;
    assert.deepEqual([world.row(order).status, world.effects().sent, protocolOf(order).sellerSessionFinalAt], ['settled_verified', [], undefined]);
    world.forget();
    return { order, hash };
  };

  await t.test('a settled purchase asks its saved seller for payment evidence after the Listing is revoked, in a reopened session', async () => {
    const { order, hash } = await settledOrder(), other = await settledOrder();
    world.sale = revoked;
    const { before } = await world.reopen(order.buyer);
    let invoked = 0;
    await assert.rejects(gate.dispatchBuyerProtocolAction({ operation: world.row(order), binding: before.binding, action: 'protocolRecheck', invoke: () => { invoked++; } }),
      { code: 'tp1_local_binding_changed' });
    assert.equal(invoked, 0, 'the replaced session dispatches nothing');
    world.atEntry = () => {
      assertNotRecovering(other.order);
      const operation = world.row(order), { binding } = world.sessionOf(order.buyer);
      assert.equal(gate.isBuyerRecovery({ operation, binding }), true);
      for (const stale of [before.binding, { ...binding }]) assert.equal(gate.isBuyerRecovery({ operation, binding: stale }), false, 'a replaced or copied binding');
    };
    const answer = await world.post(order, 'protocol/recheck');
    assert.deepEqual([answer.status, answer.body.status], [200, 'settled_verified']);
    assertContinued(order, 'protocolRecheck', hash);
  });

  await t.test('a wallet report of a landed payment continues it once after the Listing is revoked, in a reopened session', async () => {
    const order = await orderAt('handedOff'), hash = await world.pay(order, 'included');
    world.sale = revoked;
    await world.reopen(order.buyer);
    const answer = await world.post(order, 'report', { txHash: hash });
    assert.deepEqual([answer.status, answer.body.status], [200, 'settled_verified']);
    assertContinued(order, 'reportWalletResult', hash);
  });

  await t.test('a payment reported as unknown with its hash waits for the chain and tells the seller nothing, then settles once the chain shows it', async () => {
    const order = await orderAt('handedOff'), hash = await world.pay(order);
    const reported = await world.post(order, 'report', { walletError: `The payment may have been sent as transaction ${hash}.`, walletErrorCode: 'outcome_unknown', txHash: hash });
    const waiting = world.coordinates.get(order.id);
    assert.deepEqual([reported.status, reported.body.status, waiting.reportedTxHash, waiting.verifiedAt], [200, 'broadcast_reported', hash, null]);
    assert.deepEqual(world.sends, []);
    world.transfers.get(hash).state = 'included';
    world.forget();
    const answer = await world.post(order, 'protocol/recheck');
    assert.deepEqual([answer.status, answer.body.status], [200, 'settled_verified']);
    assertContinued(order, 'protocolRecheck', hash);
  });

  await t.test('a cancel that finds the payment landed continues it once and cancels nothing', async () => {
    const order = await orderAt('handedOff'), hash = await world.pay(order);
    // The pending hash is reported; the row is then left as the client leaves it after an ambiguous readback of that hash.
    await facade.reportWalletResult({ ...order.args, txHash: hash });
    world.save(order, {}, { status: 'payment_uncertain' });
    assert.deepEqual([world.row(order).status, world.coordinates.get(order.id).reportedTxHash, world.coordinates.get(order.id).verifiedAt], ['payment_uncertain', hash, null]);
    world.transfers.get(hash).state = 'included';
    world.sale = revoked;
    await world.reopen(order.buyer);
    world.forget();
    const args = Object.freeze({ accountId: order.buyer.accountId, operationId: order.id });
    assert.equal((await facade.cancel(args)).cancelled, false);
    assert.equal(assertContinued(order, 'cancel', hash).args, args);
  });

  await t.test('a report or a cancel before the commitment is no recovery and reaches no seller', async () => {
    const order = await orderAt('begun');
    world.sale = revoked;
    const report = { ...order.args, txHash: 'c'.repeat(64) }, cancel = { accountId: order.buyer.accountId, operationId: order.id };
    await assert.rejects(facade.reportWalletResult(report), { code: 'invalid_state' });
    assert.equal((await facade.cancel(cancel)).cancelled, true);
    assert.deepEqual(world.entries.map(({ action, args, recovering, captured }) => [action, args, recovering, captured]), [['reportWalletResult', report, false, null], ['cancel', cancel, false, null]]);
    assert.deepEqual([world.queries, world.trace.includes('policy'), world.sends, world.lookups.filter(({ recovering }) => recovering)], [[], false, [], []]);
  });

  await t.test('a poll never resumes a suspended payment, and an explicit resume reaches the service once with its own id', async () => {
    const { order } = await settledOrder();
    world.answer = () => ({ status: 503, answer: { error: 'seller_stopped', message: 'TEST-withheld', cause: 'explicit_resume_required' } });
    await settle(facade.protocolRecheck(order.args));
    const { sellerSuspension: suspension } = protocolOf(order);
    assert.equal(typeof suspension?.id, 'string');
    world.sale = revoked;
    at(31);
    world.forget();
    await world.post(order, 'protocol/recheck');
    assert.deepEqual([assertRecovery('protocolRecheck').args, world.sends], [order.args, []]);
    world.forget();
    const args = Object.freeze({ ...order.args, resumeSuspensionId: suspension.id });
    await assert.rejects(facade.protocolRecheck(args), { code: 'explicit_resume_unavailable' });
    assert.deepEqual([assertRecovery('protocolRecheck').args === args, world.sends], [true, []]);
  });

  await t.test('both completion calls reach their own service method once, and a foreign link reaches none', async () => {
    const { order } = await settledOrder(), foreign = await orderAt('begun');
    world.sale = revoked;
    at(31);
    for (const [action, extra] of [['completionRequest', {}], ['completionCountersign', { bundleSignature: 'TEST-signature', anchorSignature: 'TEST-signature' }]]) {
      world.forget();
      const args = Object.freeze({ ...order.args, ...extra });
      await assert.rejects(facade[action](args), { code: 'native_completion_held' });
      assert.equal(assertRecovery(action).args, args);
      assertNotRecovering(order);
      world.forget();
      await assert.rejects(facade[action]({ ...args, token: foreign.args.token }), { code: 'not_found' });
      assert.deepEqual(world.effects(), NOTHING);
    }
  });
});

// The real client, protocol, gate and page route; the recovery gate and the open path are stand-ins, checked in the session tests.
test("after the lift the page's automatic recheck makes no start, no approval and no payment handout, whatever the purchase's state", async (t) => {
  const world = await sellerComposition(t, { automaticRecheck: true });
  const { db } = world;
  const rows = (table, columns = '*') => db.prepare(`SELECT ${columns} FROM ${table}`).all();
  // Everything a start, an approval or a payment handout saves. Of the begin step it is the request and its scope: with a paid
  // order's evidence request the client copies the approval the buyer already gave, a row of `approvals`, into that step.
  const saved = (order) => {
    const { sessionBegin: { requestId, scope }, planned, signatures, sessionDelegation } = world.row(order).state.protocol;
    return { purchases: rows('operations', 'id'), started: { requestId, scope, planned, signatures, sessionDelegation }, deliveries: rows('agreement_create_deliveries'),
      challenges: rows('challenges'), approvals: rows('approvals'), handouts: rows('write_coordinates', 'operation_id, payload_hash, saved_at, handoffs'),
      relays: [rows('relay_capabilities'), rows('signed_relay_grants')] };
  };
  const settled = async (order) => {
    await world.handedOff(order);
    const hash = await world.pay(order, 'included');
    world.resolve = () => undefined;
    await world.facade.reportWalletResult({ ...order.args, txHash: hash });
    world.resolve = null;
  };
  const noPolicy = () => { throw new client.OperationError('seller_session_policy_missing', 'TEST-no-policy'); };
  for (const [stage, take, answered, entered, sent] of [
    ['signed, before the seller commitment', world.agreed, [409, 'seller_session_policy_missing'], [], []],
    ['committed and not approved', world.committed, [200, 'awaiting_approval'], ['verifyDeal'], []],
    ['approved and handed to the wallet', world.handedOff, [200, 'payment_handoff'], ['verifyDeal'], []],
    ['paid', settled, [200, 'settled_verified'], ['verifyDeal'], ['/dacs/v1/payments']]]) {
    world.policy = null;
    const order = await world.order(await world.buyer());
    await take(order);
    // A session whose seller session policy refuses.
    world.policy = noPolicy;
    world.forget();
    world.reserved.length = 0;
    const before = saved(order);
    const answer = await world.post(order, 'auto/recheck');
    assert.deepEqual(world.reserved.map(({ operationId, effect }) => [operationId, effect]), [[order.id, 'protocolRecheck']], stage);
    assert.deepEqual(world.effects().entered, entered, `${stage}: no start, approval or handout call reached the client`);
    // A paid order may ask its saved seller for the payment evidence; no other command leaves.
    assert.deepEqual([world.sends.map(({ parsed }) => parsed.body.route), world.forbidden], [sent, []], stage);
    assert.deepEqual(saved(order), before, `${stage}: the saved rows`);
    assert.deepEqual([answer.status, answer.body.error ?? answer.body.status], answered, stage);
  }
});

test("the page's recheck of a paid purchase asks no seller but the saved one and never asks for a payment", async (t) => {
  const world = await sellerComposition(t, { automaticRecheck: true }), order = await world.order(await world.buyer());
  await world.handedOff(order);
  const hash = await world.pay(order, 'included');
  // The payment is in a block, and the seller could not be asked for its evidence yet.
  world.resolve = () => undefined;
  await world.facade.reportWalletResult({ ...order.args, txHash: hash });
  world.resolve = null;
  // The directory now names another endpoint for the same Listing.
  const { listing } = world;
  world.sale = () => world.saleOf({ listing: { ...listing, seller: { ...listing.seller, publicEndpoint: OTHER_ORIGIN } } });
  const rows = (table) => world.db.prepare(`SELECT * FROM ${table}`).all();
  const paid = () => { const { payloadHash, reportedTxHash, handoffs } = world.coordinates.get(order.id); return { payloadHash, reportedTxHash, handoffs, approvals: rows('approvals'), challenges: rows('challenges'), relays: rows('relay_capabilities'), transfers: [...world.transfers.keys()] }; };
  const before = paid(), recheck = () => world.facade.verifyDeal({ accountId: order.buyer.accountId, operationId: order.id, attachOnly: true });
  assert.deepEqual([before.reportedTxHash, before.handoffs, before.transfers], [hash, 1, [hash]]);
  for (const session of ['open', 'opened again']) {
    if (session === 'opened again') await world.reopen(order.buyer);
    world.forget();
    // Of two rechecks at once, one reaches the client and the other gets a read-only answer (withPaymentReport, restart-readback.mjs:69-86). The next one reaches it again.
    const answers = [await recheck(), await recheck(), ...await Promise.all([recheck(), recheck()]), await recheck()];
    assert.deepEqual(answers.map(({ operation }) => operation.status), Array(5).fill('settled_verified'), session);
    assert.deepEqual([world.effects().entered, world.queries, world.forbidden], [Array(4).fill('verifyDeal'), [], []], `${session}: no other step and no reading of the Listing`);
    assert.ok(world.sends.length > 0, `${session}: the seller is asked`);
    for (const { origin, parsed } of world.sends) assert.deepEqual([origin, parsed.body.route], [SELLER_ORIGIN, '/dacs/v1/payments'], session);
    assert.deepEqual(paid(), before, `${session}: no approval, payload, hand-out or transfer more`);
  }
});

test('delegated seller commands never request a buyer session signer', async (t) => {
  const world = await sellerComposition(t);
  const BEGIN = '/dacs/v1/sessions/begin';
  const [a, b] = [await world.buyer(), await world.buyer()];
  const session = world.sessionOf(a), { transportOptions } = session;
  // An order whose wallet has signed the begin message, and the accept call that sends it.
  const signed = async () => {
    const order = await world.order(a);
    const { message } = await world.begin('agreementBeginRequest', { ...order.args, address: a.wallet.address });
    world.forget();
    return { order, accept: () => world.begin('agreementBeginAccept', { ...order.args, buyerProofSignature: a.wallet.signBytes(message).toString('base64url') }) };
  };

  await t.test('accepting the begin proof sends one delegated begin and returns the seller\'s session claim', async () => {
    const { order, accept } = await signed(), { claim } = await accept();
    assert.deepEqual(world.sends.map(({ origin, path, parsed }) => [origin, path, parsed.scope.seller, parsed.scope.buyer]), [[SELLER_ORIGIN, BEGIN, world.seller.claim, a.wallet.claim]]);
    assert.deepEqual([claim, world.row(order).state.protocol.sessionBegin.claim], [world.sellerSession.claim, world.sellerSession.claim]);
    assert.deepEqual(world.forbidden, []);
  });

  await t.test('a delegated command is sent with no buyer signer and no endpoint proof', async () => {
    assert.deepEqual(Object.keys(transportOptions).sort(), ['authority', 'binding', 'delegatedCommandsFor', 'effectBoundary', 'endpointProofFor', 'sessionPolicyFor']);
    await world.committed(await world.order(a));
    assert.deepEqual([world.effects().sent.at(-1), world.forbidden], ['/dacs/v1/sessions/commands', []]);
  });

  await t.test('a missing or changed seller endpoint, a stop or a changed connection sends nothing', async () => {
    const changed = { ...world.owner.currentLocal(), connectionId: 'TEST-other-connection' };
    for (const [fault, code] of [[{ resolve: ({ approval }) => ({ approval }) }, 'seller_agent_unavailable'], [{ resolve: () => undefined }, 'seller_agent_unavailable'],
      [{ resolve: (found) => ({ ...found, endpoint: OTHER_ORIGIN }) }, 'seller_agent_changed'], [{ connecting: () => { world.stop = true; } }, 'writes_stopped'], [{ connecting: () => { world.local = changed; } }, 'tp1_local_binding_changed']]) {
      const { accept } = await signed();
      Object.assign(world, fault);
      await assert.rejects(accept(), { code });
      assert.deepEqual(world.effects(), { ...NOTHING, entered: ['agreementBeginAccept'] }, code);
      Object.assign(world, { resolve: null, connecting: null, stop: false, local: null });
    }
  });

  await t.test('a running begin call finishes for its own buyer, purchase, seller and approval after the wallet is unlinked, and no new call starts', async () => {
    const { order, accept } = await signed(), { delegatedCommandsFor } = session.transportOptions, before = world.row(order);
    let checked = 0;
    // The call has taken its seller address and approval; the wallet is unlinked just before its request leaves.
    world.connecting = () => { checked += 1; world.unlink(a); assert.equal(delegatedCommandsFor(world.row(order)), undefined, 'nothing new is selected'); };
    const { claim } = await accept();
    world.connecting = null;
    const { terms, termsHash, state: { protocol: { sessionBegin } } } = world.row(order);
    assert.deepEqual([checked, claim, sessionBegin.claim, sessionBegin.approvalSnapshot], [1, world.sellerSession.claim, world.sellerSession.claim, before.state.protocol.sessionBegin.approvalSnapshot]);
    assert.deepEqual([terms, termsHash], [before.terms, before.termsHash]);
    assert.deepEqual(world.sends.map(({ origin, path, parsed }) => [origin, path, parsed.scope.seller, parsed.scope.buyer, parsed.scope.jobId]),
      [[SELLER_ORIGIN, BEGIN, world.seller.claim, a.wallet.claim, terms.protocol.jobId]]);
    world.forget();
    for (const again of [accept, () => world.facade.agreementIdentity({ ...order.args, address: a.wallet.address }), () => world.order(a)]) await assert.rejects(again(), { code: 'not_found' });
    assert.deepEqual([world.effects(), world.sessionOf(a)], [NOTHING, null]);
  });

  await t.test('the client\'s transport refuses a session signer before anything else', () => {
    let asked = 0;
    for (const options of [{}, transportOptions]) {
      assert.throws(() => client.createSourceDemoSellerTransport({ ...options, sessionSignerFor: () => { asked++; } }), { code: 'session_signer_unsupported' });
    }
    assert.equal(asked, 0);
  });

  await t.test('the effect boundary only refuses to sign, and needs the session\'s own inputs', () => {
    const inputs = { binding: session.binding, currentLocal: session.admission.currentLocal, stopped: () => false, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS };
    const boundary = effectBoundary(inputs);
    assert.deepEqual([Object.isFrozen(boundary), Object.keys(boundary)], [true, ['signerFor']]);
    assert.throws(() => boundary.signerFor(), (error) => error instanceof client.OperationError && error.code === 'session_signer_unsupported');
    client.createSourceDemoSellerTransport({ ...transportOptions, effectBoundary: boundary });
    for (const name of Object.keys(inputs)) assert.throws(() => effectBoundary({ ...inputs, [name]: undefined }), TypeError, name);
    assert.throws(() => effectBoundary({ ...inputs, feeCeilingOs: 1000 }), TypeError);
  });

  await t.test('a token of another session, or a copied binding, builds no transport', () => {
    const { authority } = world.sessionOf(b).transportOptions;
    for (const changed of [{ authority }, { binding: { ...session.binding } }]) {
      assert.throws(() => client.createSourceDemoSellerTransport({ ...transportOptions, ...changed }), { code: 'authority_unbound' });
    }
  });
});

test('the shipped composition holds both begin steps before a buyer session opens', async (t) => {
  const { linkedUser } = await import('./helpers/flows.mjs');
  const { accountOf, seedHandoffPurchase, switchOnHarness } = await import('./helpers/switch-on-world.mjs');
  let factoryCalls = 0;
  const purchaseClientNamespace = { ...client, createProtocolPurchases(options) { factoryCalls++; return client.createProtocolPurchases(options); } };
  const { h, node, observe } = await switchOnHarness(t, { appOptions: { purchaseClientNamespace } });
  const user = await linkedUser(h), buyer = { accountId: accountOf(h, user), wallet: user.wallet.address };
  const { id: operationId, token } = seedHandoffPurchase(h, buyer), check = observe(), reads = node.reads.length;
  const { dispatchBuyerBegin, buildProtocolForBuyer, effectBoundary: boundary } = sellerSessionParts.get(h.app.services.purchases);
  for (const action of ['agreementBeginRequest', 'agreementBeginAccept']) {
    assert.equal(Object.hasOwn(h.app.services.purchases, action), false, 'no route or tool can reach it');
    await assert.rejects(dispatchBuyerBegin({ ...buyer, action, args: { operationId, token } }), { code: 'purchase_path_held' });
    check(0);
  }
  await assert.rejects(dispatchBuyerBegin({ ...buyer, action: 'agreementIdentity', args: { operationId, token } }), TypeError);
  check(0);
  assert.equal(node.reads.length, reads, 'no buyer session was bound');
  // The composition's slot takes only a verifier of a session it opened, and its effect boundary never signs.
  const verifier = h.app.services.switchOn.verifier, local = h.app.services.switchOn.owner.currentLocal;
  assert.throws(() => buildProtocolForBuyer({ ...buyer, admission: { binding: h.app.services.switchOn.startupResult.binding, currentLocal: local }, listingVerifier: verifier }), TypeError);
  assert.equal(factoryCalls, 0);
  assert.throws(() => boundary({ binding: {}, currentLocal: local, stopped: () => false, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS }).signerFor(), { code: 'session_signer_unsupported' });
});
