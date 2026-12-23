// How long a buyer lets a seller session run: the policy each buyer session gives the seller gate and the client. The unit test
// calls the policy over one seeded row; the others run it in the shared world, through the real gate, client and database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MINUTE, SELLER_ORIGIN, START, client, digest, iso, sellerComposition } from './helpers/seller-composition-world.mjs';

const { contentHash } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_LIMITS: { maxClockSkewMs, maxDelegationLifetimeMs } } = await import('@kynesyslabs/dacs/wire');
const { openDatabase } = await import('../src/store/database.mjs');
const { createSessionPolicyFor } = await import('../src/sdk/seller-transport-inputs.mjs');

const DEADLINE = START + 30 * MINUTE, DAY = 24 * 60 * MINUTE;
const NOTHING = { entered: [], sent: [], forbidden: [] };
const INVALID = { code: 'seller_session_policy_invalid' }, UNVERIFIED = { code: 'seller_listing_unverified' };
const base64url = (value) => Buffer.from(value).toString('base64url');

/** One saved purchase and the policy of its buyer's session, over a fixed clock, a stable connection and a Listing reader that knows only that purchase. */
function policyCase(t) {
  const db = openDatabase(':memory:');
  t.after(() => { if (db.isOpen) db.close(); });
  const accountId = 'TEST-account', wallet = `0x${'a'.repeat(64)}`, id = 'pur_TEST', local = { connectionId: 'TEST-connection' };
  const live = { clock: START, local, binding: { localDigest: digest(local) } };
  const terms = { buyer: { accountId, wallet }, seller: { claim: 'did:demos:agent:TEST-seller' }, listing: { listingId: 'TEST-listing', version: 1, contentHash: 'b'.repeat(64), anchor: null },
    approvalExpiresAt: iso(DEADLINE), protocol: { jobId: 'TEST-job', sellerAgent: SELLER_ORIGIN } };
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'TEST', 'TEST', 'TEST')").run(accountId);
  db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, terms, terms_hash, handoff_token_hash, expires_at, created_at, updated_at)
    VALUES (?, ?, 'purchase', 'TEST', 'TEST', 'agreement_pending', '', '', 'TEST', '', 'TEST', 'TEST')`).run(id, accountId);
  const save = (columns) => db.prepare(`UPDATE operations SET ${Object.keys(columns).map((name) => `${name} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(columns), id);
  /** Saves the purchase with `changed` terms and `expiresAt`, and returns it as the client passes it on. */
  const saved = (changed = {}, expiresAt = changed.approvalExpiresAt ?? terms.approvalExpiresAt) => {
    const next = { ...terms, ...changed };
    save({ kind: 'purchase', terms: JSON.stringify(next), terms_hash: contentHash(next), expires_at: expiresAt });
    return { id, accountId, terms: next, termsHash: contentHash(next), expiresAt };
  };
  const inputs = { db, accountId, wallet, binding: live.binding, currentLocal: () => live.local, now: () => live.clock,
    readVerifiedSeller({ operation, binding }) {
      if (operation?.id !== id || binding !== live.binding) throw new client.OperationError(UNVERIFIED.code, 'TEST-not-this-purchase');
      return { transactable: true };
    } };
  return { db, live, terms, save, saved, inputs, policy: createSessionPolicyFor(inputs) };
}

test('the session policy reads the original deadline on every call', (t) => {
  const { db, live, terms, save, saved, inputs, policy } = policyCase(t);
  const first = policy(saved());
  assert.deepEqual([first, Object.isFrozen(first)], [{ expiresAt: DEADLINE }, true], 'the approval deadline');
  assert.notEqual(policy(saved()), first, 'each call answers anew');
  assert.deepEqual(policy(saved({}, iso(START + 10 * MINUTE))), { expiresAt: START + 10 * MINUTE }, 'a tighter saved deadline shortens it');
  assert.deepEqual(policy(saved({ approvalExpiresAt: iso(START + 3 * DAY) })), { expiresAt: START - maxClockSkewMs + maxDelegationLifetimeMs }, "the client's longest session caps it");
  live.clock += MINUTE;
  assert.deepEqual(policy(saved({ approvalExpiresAt: iso(START + 3 * DAY) })), { expiresAt: START + MINUTE - maxClockSkewMs + maxDelegationLifetimeMs }, 'the clock is read at each call');
  live.clock = START;

  // The same function and argument, with only the saved row changed.
  const operation = saved();
  policy(operation);
  for (const [change, columns] of [['a later deadline', { expires_at: iso(DEADLINE + MINUTE) }], ['an earlier deadline', { expires_at: iso(DEADLINE - MINUTE) }], ['another terms hash', { terms_hash: 'c'.repeat(64) }],
    ['another original deadline', { terms: JSON.stringify({ ...terms, approvalExpiresAt: iso(DEADLINE + MINUTE) }) }], ['unreadable terms', { terms: '{' }], ['no terms', { terms: 'null' }], ['another kind', { kind: 'identity' }]]) {
    saved();
    save(columns);
    assert.throws(() => policy(operation), INVALID, change);
  }

  // The argument and the row agree, and the purchase itself is not one this session may start.
  for (const [fault, changed, expiresAt] of [['a deadline after the approval deadline', {}, iso(DEADLINE + 1)], ['no approval deadline', { approvalExpiresAt: null }, iso(DEADLINE)], ['a deadline in another form', { approvalExpiresAt: '2096-01-01T00:30:00Z' }],
    ['a saved deadline that is no time', {}, 'soon'], ['another wallet', { buyer: { ...terms.buyer, wallet: `0x${'d'.repeat(64)}` } }], ['another account', { buyer: { ...terms.buyer, accountId: 'TEST-other' } }]]) {
    const other = saved(changed, expiresAt);
    assert.throws(() => policy(other), INVALID, fault);
  }

  // The argument alone differs from the saved purchase.
  saved();
  const { protocol, listing, seller } = terms, claim = 'did:demos:agent:TEST-other';
  for (const [fault, changed] of [['another job', { terms: { ...terms, protocol: { ...protocol, jobId: 'TEST-other' } } }], ['another seller origin', { terms: { ...terms, protocol: { ...protocol, sellerAgent: 'https://other.example.test' } } }],
    ['another seller', { terms: { ...terms, seller: { ...seller, claim } } }], ...Object.keys(listing).map((name) => [`another Listing ${name}`, { terms: { ...terms, listing: { ...listing, [name]: 'TEST-other' } } }]),
    ['another account', { accountId: 'TEST-other' }], ['another deadline', { expiresAt: iso(DEADLINE - 1) }], ['another terms hash', { termsHash: 'c'.repeat(64) }]]) {
    assert.throws(() => policy({ ...operation, ...changed }), INVALID, fault);
  }
  for (const missing of [undefined, null, {}, { ...operation, id: 'pur_other' }]) assert.throws(() => policy(missing), 'no operation, or one this action did not verify');

  for (const clock of [NaN, undefined, String(START), Number.MIN_SAFE_INTEGER]) {
    live.clock = clock;
    assert.throws(() => policy(operation), INVALID, `a clock that reads ${clock}`);
  }
  for (const clock of [DEADLINE, DEADLINE + MINUTE]) {
    live.clock = clock;
    assert.throws(() => policy(operation), { code: 'session_key_expired' });
  }
  live.clock = DEADLINE - 1;
  assert.deepEqual(policy(operation), { expiresAt: DEADLINE });
  live.local = { connectionId: 'TEST-other' };
  assert.throws(() => policy(operation), { code: 'tp1_local_binding_changed' });
  live.local = { connectionId: 'TEST-connection' };
  assert.throws(() => createSessionPolicyFor({ ...inputs, readVerifiedSeller: () => null })(operation), INVALID, 'no verified Listing');
  assert.throws(() => createSessionPolicyFor({ ...inputs, readVerifiedSeller: () => ({ transactable: false }) })(operation), INVALID, 'a Listing that cannot be bought');
  for (const name of Object.keys(inputs)) assert.throws(() => createSessionPolicyFor({ ...inputs, [name]: undefined }), TypeError, name);
  db.close();
  assert.throws(() => policy(operation), 'a database that cannot be read allows nothing');
});

test('seller session policy refuses an absent or unapproved expiry before a wallet request', async (t) => {
  const world = await sellerComposition(t);
  const buyer = await world.buyer(), session = world.sessionOf(buyer), address = buyer.wallet.address;
  const order = await world.order(buyer), saved = world.row(order), { sessionPolicyFor } = session;
  const begin = () => world.begin('agreementBeginRequest', { ...order.args, address });
  const refuses = async (refusal, why) => {
    world.forget();
    const before = world.row(order);
    await assert.rejects(begin(), refusal, why);
    assert.deepEqual([world.effects(), world.queries.length, world.row(order)], [NOTHING, 1, before], why);
  };
  assert.throws(() => sessionPolicyFor(saved), UNVERIFIED, 'outside an action there is nothing it may decide on');
  session.sessionPolicyFor = undefined;
  await refuses({ code: 'seller_session_policy_missing' }, 'a session without a policy');
  session.sessionPolicyFor = sessionPolicyFor;
  for (const expiresAt of [undefined, null, DEADLINE + 1]) {
    world.policy = () => expiresAt;
    await refuses(INVALID, `a policy that answers ${expiresAt}`);
  }
  world.policy = null;
  const { approvalExpiresAt, ...unbounded } = saved.terms;
  for (const terms of [unbounded, { ...unbounded, approvalExpiresAt: DEADLINE }]) {
    world.save(order, {}, { terms: JSON.stringify(terms), terms_hash: contentHash(terms) });
    await refuses(INVALID, 'no deadline is assumed for a purchase that saved none');
  }
  world.save(order, {}, { terms: JSON.stringify(saved.terms), terms_hash: saved.termsHash });
  world.clock = DEADLINE;
  await refuses({ code: 'session_key_expired' }, 'the approval window has ended');
  world.clock = START;
  world.forget();
  assert.equal(typeof (await begin()).message, 'string', 'the same purchase passes inside its window');
  assert.deepEqual([world.effects(), approvalExpiresAt], [{ ...NOTHING, entered: ['agreementBeginRequest'] }, iso(DEADLINE)]);
});

/** The world with the two fixed begin steps, each through the gate's own begin dispatch. */
async function openPolicyCase(t) {
  const world = await sellerComposition(t);
  return { world, purchases: world.facade, request: (args) => world.begin('agreementBeginRequest', args), accept: (args) => world.begin('agreementBeginAccept', args) };
}

test('seller session policy binds expiry to the current purchase and approved lifetime', async (t) => {
  const { world, purchases, request, accept } = await openPolicyCase(t);
  const buyer = await world.buyer(), { wallet } = buyer, address = wallet.address;
  const withdrawnAt = (order) => world.db.prepare('SELECT withdrawn_at FROM operations WHERE id = ?').get(order.id).withdrawn_at;
  const beginOf = ({ args }) => world.ops.getByHandoff(args.operationId, args.token).state.protocol.sessionBegin;
  const fresh = async () => {
    const order = await world.order(buyer), { status, terms, expiresAt } = world.row(order);
    assert.deepEqual([status, typeof terms.protocol.jobId, expiresAt, withdrawnAt(order)], ['agreement_pending', 'string', terms.approvalExpiresAt, null]);
    world.forget();
    return order;
  };

  await t.test('the first begin saves the approval deadline, a repeat keeps it, and the wallet is asked to delegate until then', async () => {
    const order = await fresh(), args = Object.freeze({ ...order.args, address });
    const { message } = await request(args), begin = beginOf(order);
    assert.equal(world.entries[0].args, args, 'the caller\'s own argument object');
    assert.deepEqual([world.trace.slice(2, 7), world.policies, world.sends], [['verify', 'verified', 'read', 'policy', 'agreementBeginRequest'], ['gate', 'client'], []]);
    assert.equal(begin.scope.expiresAt, Math.min(Date.parse(world.row(order).terms.approvalExpiresAt), START - maxClockSkewMs + maxDelegationLifetimeMs));
    world.clock = START + MINUTE;
    world.forget();
    const again = await request(args);
    assert.deepEqual([world.policies, again.message, beginOf(order)], [['gate'], message, begin], 'the saved begin is reused behind a fresh gate check');
    const { claim } = await accept({ ...order.args, buyerProofSignature: base64url(wallet.signBytes(message)) });
    assert.equal(claim, world.sellerSession.claim);
    world.clock = START + 5 * MINUTE;
    await purchases.agreementIdentity({ ...order.args, address });
    const { payload } = world.row(order).state.protocol.sessionDelegation;
    assert.deepEqual([payload.notBefore, payload.expiresAt], [world.clock - maxClockSkewMs, DEADLINE]);
    world.clock = START;
  });

  await t.test('a tighter saved deadline is the one the begin saves', async () => {
    const order = await fresh();
    world.save(order, {}, { expires_at: iso(START + 10 * MINUTE) });
    await request({ ...order.args, address });
    assert.equal(beginOf(order).scope.expiresAt, START + 10 * MINUTE);
  });

  await t.test('another purchase\'s token, or a Listing that no longer verifies, begins nothing', async () => {
    const order = await fresh(), other = await fresh();
    await assert.rejects(request({ ...order.args, token: other.args.token, address }), { code: 'not_found' });
    world.sale = () => world.saleOf({ transactable: false });
    await assert.rejects(request({ ...order.args, address }), { code: 'listing_not_transactable' });
    world.sale = null;
    assert.deepEqual([world.effects(), world.policies, beginOf(order)], [NOTHING, [], undefined]);
  });

  await t.test('a deadline moved past the approval between the gate and the client is refused by the client\'s own policy call', async () => {
    const order = await fresh();
    world.atEntry = () => world.save(order, {}, { expires_at: iso(DEADLINE + MINUTE) });
    await assert.rejects(request({ ...order.args, address }), INVALID);
    world.atEntry = null;
    assert.deepEqual([world.policies, world.sends, beginOf(order)], [['gate', 'client'], [], undefined]);
  });
});
