// A signed relay grant issued with its capability, the recovery pass on a signed lane, and a payment read back by its hash.
import './helpers/lift-purchase-hold.mjs';
import { transport, holdNext } from './helpers/signed-transport-calls.mjs';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { contentHash, sha256Hex } = await import('@kynesyslabs/dacs');
const client = await import('@kynesyslabs/dacs-client');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { createOperationStore } = await import('../src/operations.mjs');
const { RelayAccessError, RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { createSignedLaneReader } = await import('../src/wallet/signed-relay-admission.mjs');
const { SIGNED_HASH, signedClaim, signedHistory } = await import('./helpers/create-delivery-world.mjs');
const { signedWorld, approvePayment, lane, sendCreate, payable, finish, paymentContent, sendPayment, routes, secondGrant } = await import('./helpers/signed-relay-world.mjs');
const { appWorld } = await import('./helpers/signed-app-world.mjs');
const { openHeldTransport } = await import('./helpers/relay-world.mjs');
const { saveSessionEnd } = await import('./helpers/session-end.mjs');

const denied = { status: 403, body: { error: 'relay_access_denied', message: 'relay access denied' } };
const count = (s, table, where = '1') => s.w.db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get().n;
const one = (s, sql) => s.w.db.prepare(sql).get();
beforeEach(() => { transport.calls.length = 0; transport.gate = null; });

// A recovery pass body for a live recovery Start, as the delivery tests build it.
function passBody(w) {
  const start = { ...w.start(), recovery: true }, get = w.starts.get;
  w.starts.get = id => (id === start.id ? start : get(id));
  w.starts.current = () => start;
  return { token: 'purchase', start: start.id, hash: SIGNED_HASH, history: signedHistory };
}

// A world whose saved Agreement CREATE was claimed through the claim route with `admission(s)` as the signed admission.
async function claimed(t, admission) {
  const s = await signedWorld(t); await s.w.send();
  const post = await routes(t, s, admission && { admission: admission(s) });
  return { s, post, answer: await post('claim', await signedClaim(post, s.w)) };
}

// A world ready to hand out an approved payment: prepareHandoff commits the handoff (Transaction 1) when called, as the client does.
const paying = async t => {
  const s = await signedWorld(t);
  s.w.db.exec("UPDATE operations SET status='approved' WHERE id='purchase'");
  saveSessionEnd(s.w.db, 'purchase');
  return Object.assign(s, {
    signedLane: createSignedLaneReader({ db: s.w.db, now: s.clock.now }),
    async handoff(options) {
      const post = await routes(t, s, options);
      const original = s.w.purchases.prepareHandoff;
      // An approval names the hash of the terms it approves.
      s.w.purchases.prepareHandoff = async (...args) => {
        approvePayment(s.w);
        s.w.db.exec("UPDATE approvals SET terms_hash=(SELECT terms_hash FROM operations WHERE id='purchase')");
        return original(...args);
      };
      return post;
    },
  });
};

// The installed client's purchase service with its native payment lane, over the world's own database. The world's purchase gets the
// terms of a native Agreement payment with their hash, the first event of its history and the store's own handoff `token`.
async function installedService(t, s) {
  const held = await openHeldTransport(), dir = mkdtempSync(join(tmpdir(), 'installed-handoff-')), { admission, transport: source } = held;
  const journal = openDurableWalletJournal({ path: join(dir, 'journal.sqlite'), mode: 'create' });
  t.after(async () => { journal.close(); await held.close(); rmSync(dir, { recursive: true, force: true }); });
  const { db } = s.w, now = s.clock.now, { network, chainIdentity } = source.pins, stopped = () => false, feeCeilingOs = client.PAID_WRITE_FEE_CEILING_OS;
  const { to: payee, amount: amountOs } = paymentContent(s.wallet.address);
  const terms = { ...s.w.load().terms, network, domain: { mode: 'public-chain-read', chainIdentity }, seller: { payee }, price: { amountOs }, protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
    nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment', sellerAgreementProjection: 'public-signed-create', transportBinding: source.transportBinding } };
  const unread = name => async () => assert.fail(`the second handoff read ${name}`);
  const chain = { network, pinnedIdentity: chainIdentity, getTransactionFees: unread('the fee'), networkIdentity: unread('the chain'), getAddressNonce: unread('the nonce') };
  const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now }), coordinates = client.createCoordinateStore({ db, now }), store = client.createSqlitePurchaseStore();
  const token = ops.handoffTokenFor('purchase');
  db.prepare("UPDATE operations SET terms=?, terms_hash=?, handoff_token_hash=? WHERE id='purchase'").run(JSON.stringify(terms), contentHash(terms), sha256Hex('dacs-handoff-hash:' + token));
  ops.appendEvent('purchase', 'created', { status: 'agreement_pending' });
  const shared = { admission, db, ops, coordinates, store, now, stopped, feeCeilingOs, chain };
  const protocol = client.createProtocolPurchases({ ...shared, buyerAccess: { assertWallet() {} }, receiptFeeCeilings: { payFeeCeilingOs: feeCeilingOs, anchorFeeCeilingOs: feeCeilingOs },
    buyerMandateCapOs: '100000000000', dacsProtocol: { walletAgreement: { rpcUrl: source.pins.endpoint, network, journal, walletFactory: s.w.delivery.walletFactoryFor('purchase'), sourceCapability: source, signer: null },
      nativeAgreementPayment: source, nativeSellerCommitment: client.createDevnetNativeCommitmentCapability({ authority: 'TEST-RUN-signed-handoff', binding: admission.binding }) } });
  const service = client.createPurchaseService({ ...shared, accounts: s.w.accounts, challenges: s.w.challenges, verifier: { verify: unread('the Listing') }, protocol,
    purposes: { APPROVE_PURCHASE: 'approve' }, config: { publicOrigin: 'https://plugin.test', demAmountEncoding: 'os-string' } });
  return { service, ops, token };
}

test('an approve answer with a payload carries one capability and one grant in one transaction', async t => {
  const s = await paying(t), answer = await (await s.handoff())('handoff', { token: 'purchase' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const relay = one(s, 'SELECT * FROM relay_capabilities'), grants = s.w.db.prepare('SELECT * FROM signed_relay_grants').all();
  assert.deepEqual(grants.map(grant => [grant.capability_hash, grant.operation_id, grant.kind, grant.issuer, grant.wallet, grant.approved_hash]),
    [[relay.capability_hash, 'purchase', 'pay', 'handoff', relay.wallet, one(s, 'SELECT payload_hash FROM write_coordinates').payload_hash]]);
  assert.deepEqual([count(s, 'relay_capabilities'), relay.operation_id, typeof answer.body.relayAccess.capability], [1, 'purchase', 'string']);
});

test('a failed grant after the capability mint rolls the capability back', async t => {
  const s = await paying(t), admission = { ...s.w.admission, grantPayment(input) { s.w.admission.grantPayment(input); throw new RelayAccessError(); } };
  const answer = await (await s.handoff({ admission }))('handoff', { token: 'purchase' });
  assert.deepEqual([answer, count(s, 'relay_capabilities'), count(s, 'signed_relay_grants')], [denied, 0, 0]);
});

test('a second approve of the same payment mints nothing and a signed lane answers a conflict with no payload', async t => {
  const s = await paying(t), post = await s.handoff();
  const { service, ops, token } = await installedService(t, s);
  s.w.purchases.portalOperation = (id, value) => ops.getByHandoff(id, value);
  const first = await post('handoff', { token });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  // The payment is handed over and saved, so the second approve runs the installed client's own handoff.
  s.w.purchases.prepareHandoff = args => service.prepareHandoff(args);
  const second = await post('handoff', { token });
  assert.deepEqual([second.status, second.body.payload, second.body.relayAccess, count(s, 'relay_capabilities'), count(s, 'signed_relay_grants')], [200, null, undefined, 1, 1]);
  assert.deepEqual(ops.history('purchase').map(entry => entry.type), ['created', 'payment_handout_marked', 'payment_handoff', 'handoff_readback_only']);
  assert.equal((await lane(s, first.body.relayAccess).bind()).status, 200);
  assert.equal(s.signedLane({ operationId: 'purchase', kind: 'pay' }), 'signed');
  s.w.purchases.prepareHandoff = async () => ({ operation: s.w.load(), payload: { transaction: 'payment' } });
  const conflict = await post('handoff', { token: 'purchase' });
  assert.deepEqual([conflict.status, conflict.body.error, conflict.body.payload, count(s, 'relay_capabilities')], [409, 'signed_relay_recovery_unavailable', undefined, 1]);
  const relay = s.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  assert.throws(() => s.w.admission.grantPayment({ operationId: 'purchase', relay }),
    error => error instanceof RelayAccessError && Object.hasOwn(error, 'causeCode') && error.causeCode === 'signed_relay_recovery_unavailable');
  for (const error of [Object.assign(new RelayAccessError(), { causeCode: 'signed_relay_refused' }), new RelayAccessError()]) {
    const refusing = await routes(t, s, { admission: { ...s.w.admission, preparePaymentGrant: () => ({}), grantPayment() { throw error; } } });
    assert.deepEqual([await refusing('handoff', { token: 'purchase' }), count(s, 'relay_capabilities')], [denied, 2]);
  }
});

test('a claimed Agreement CREATE issues one capability and one grant and a failed grant rolls the claim back', async t => {
  const { s, answer } = await claimed(t);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const grant = one(s, 'SELECT * FROM signed_relay_grants');
  assert.deepEqual([count(s, 'relay_capabilities'), count(s, 'signed_relay_grants'), grant.kind, grant.issuer, grant.approved_hash, grant.capability_hash],
    [1, 1, 'create', 'claim', one(s, 'SELECT request_hash FROM agreement_create_deliveries').request_hash, one(s, 'SELECT capability_hash FROM relay_capabilities').capability_hash]);
  const state = world => one(world, 'SELECT state FROM agreement_create_deliveries').state;
  const thrown = await claimed(t, world => ({ ...world.w.admission, grantCreate() { throw new RelayAccessError(); } }));
  assert.deepEqual([thrown.answer, state(thrown.s), count(thrown.s, 'relay_capabilities')], [{ status: 403, body: { error: 'relay_access_denied', message: 'relay_access_denied' } }, 'issued', 0]);
  // A grant of the lane that another writer of the store saved.
  const seed = world => world.w.db.exec(`INSERT INTO signed_relay_grants (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, expires_at, lane_stage,
      first_signed_phase, signed_at) SELECT 'seeded', id, account_id, 'wallet', 'create', 'hash', 'claim', 0, 'signed', 'bind', 0 FROM operations WHERE id='purchase'`);
  const refused = ({ s: world, answer: { status, body } }) => [status, body.error, state(world), count(world, 'relay_capabilities'), count(world, 'signed_relay_grants'), count(world, 'challenges', "purpose='agreement-create-claim' AND consumed_at IS NOT NULL")];
  // Beside the claim's own grant step the admission refuses, and the claim rolls back with that row.
  const inside = await claimed(t, world => ({ ...world.w.admission, grantCreate(input) { seed(world); return world.w.admission.grantCreate(input); } }));
  assert.deepEqual(refused(inside), [409, 'signed_relay_recovery_unavailable', 'issued', 0, 0, 0]);
  // Beside a request that nobody claimed, the claim refuses the record before it uses the challenge or mints a capability.
  const before = await claimed(t, world => { seed(world); return { ...world.w.admission, grantCreate: () => assert.fail('the claim went on') }; });
  assert.deepEqual(refused(before), [409, 'delivery_unbound', 'issued', 0, 1, 0]);
});

test('a recovery pass on a signed Agreement CREATE lane is refused with no pass, capability or wallet effect', async t => {
  for (const signed of [true, false]) {
    const { s, post, answer } = await claimed(t);
    if (signed) assert.equal((await lane(s, answer.body.relayAccess).bind()).status, 200);
    const before = [count(s, 'agreement_create_events'), count(s, 'relay_capabilities')];
    const pass = await post('pass', passBody(s.w), answer.body.journalCapability);
    if (signed) {
      assert.deepEqual([pass.status, pass.body.error, count(s, 'agreement_create_events'), count(s, 'relay_capabilities'), transport.calls],
        [409, 'signed_relay_recovery_unavailable', ...before, ['bind']]);
    } else {
      assert.equal(pass.status, 200, JSON.stringify(pass.body));
      assert.deepEqual([await lane(s, pass.body.relayAccess).bind(), transport.calls], [denied, []]);
    }
    transport.calls.length = 0;
  }
});

test('a crash after the first authenticated phase leaves the lane signed across a restart', async t => {
  const { s, answer } = await claimed(t), held = holdNext();
  lane(s, answer.body.relayAccess).bind().catch(() => {}); await held.reached;
  await s.restart(); s.w.relayAccess.revokeOperation('purchase');
  const relay = s.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  assert.throws(() => s.w.admission.grantCreate({ operationId: 'purchase', relay, issuer: 'claim' }), { causeCode: 'signed_relay_recovery_unavailable' });
  const pass = await (await routes(t, s))('pass', passBody(s.w), answer.body.journalCapability);
  assert.deepEqual([pass.status, pass.body.error], [409, 'signed_relay_recovery_unavailable']);
  assert.deepEqual(await lane(s, relay).bind(), denied);
  assert.deepEqual([transport.calls, s.node.calls, count(s, 'signed_relay_grants', "lane_stage='signed'")], [['bind'], [], 1]);
});

test('a crash after the signature answer and before the lease is recorded leaves a later claim refused', async t => {
  const s = await signedWorld(t), p = await payable(s, await sendCreate(s));
  s.w.admission.recordLease = () => { throw new Error('the process stopped'); };
  const bound = await p.steps.bind(), signed = await p.steps.signature(bound.body.binding, p.transfer);
  assert.deepEqual([signed.status, signed.body.leaseId], [500, undefined]);
  await s.restart();
  assert.deepEqual([await p.steps.confirm(p.tx), await p.steps.claim('a'.repeat(32), p.tx.hash)], [denied, denied]);
  assert.deepEqual([one(s, "SELECT lease_hash FROM signed_relay_grants WHERE kind='pay'").lease_hash, s.node.confirms.length, s.node.broadcasts.length], [null, 1, 1]);
});

test('two capabilities for one payment lane let only the first signed phase win', async t => {
  const s = await paying(t), answer = await (await s.handoff())('handoff', { token: 'purchase' });
  // The admission grants a payment once, so a second capability of the purchase has no grant.
  const second = s.w.relayAccess.mint({ operationId: 'purchase', phases: RELAY_PHASES });
  const binds = await Promise.all([lane(s, answer.body.relayAccess).bind(), lane(s, second).bind()]);
  assert.deepEqual([binds[0].status, binds[1], transport.calls], [200, denied, ['bind']]);
  assert.equal(count(s, 'signed_relay_grants', "lane_stage='signed'"), 1);
  // Two grants that another writer saved for one payment: the record says unknown, and neither signs.
  const other = await paying(t), handed = await (await other.handoff())('handoff', { token: 'purchase' }), grants = [handed.body.relayAccess, secondGrant(other.w)];
  assert.deepEqual([await Promise.all(grants.map(relay => lane(other, relay).bind())), transport.calls], [[denied, denied], ['bind']]);
  assert.deepEqual([count(other, 'signed_relay_grants', "lane_stage='unsigned'"), count(other, 'signed_relay_auth'), other.signedLane({ operationId: 'purchase', kind: 'pay' })], [2, 0, 'unknown']);
  // The database holds the same rule without the admission.
  secondGrant(s.w);
  assert.throws(() => s.w.db.exec("UPDATE signed_relay_grants SET lane_stage='signed', first_signed_phase='bind', signed_at=1 WHERE lane_stage='unsigned'"), /UNIQUE constraint failed/);
});

test('a payment hash is read back after a restart only through the retained signed confirmation', async t => {
  const s = await signedWorld(t), p = await payable(s, await sendCreate(s)), address = s.wallet.address;
  p.leaseId = await p.steps.lease(p.transfer);
  assert.deepEqual(await p.steps.readback(p.tx.hash), denied);
  await finish(p); await s.restart();
  const sends = s.node.confirms.length + s.node.broadcasts.length, read = await p.steps.readback(p.tx.hash);
  assert.deepEqual([read.status, read.body.disposition, read.body.receipt.hash, read.body.noResend], [200, 'included', p.tx.hash, true]);
  // The CREATE delivery holds events, none for the payment hash: only the payment branch associates it.
  assert.deepEqual([count(s, 'agreement_create_deliveries'), count(s, 'agreement_create_events') > 0, count(s, 'agreement_create_events', `body LIKE '%${p.tx.hash}%'`)], [1, true, 0]);
  assert.deepEqual(await p.steps.readback('f'.repeat(64)), denied);
  const has = (operationId, wallet) => s.w.delivery.hasReadbackHash({ operationId, wallet, hash: p.tx.hash });
  assert.deepEqual([await has('purchase', address), await has('other', address), await has('purchase', '0x' + 'd4'.repeat(32))], [true, false, false]);
  s.node.during = () => s.w.relayAccess.revokeOperation('purchase');
  assert.deepEqual(await p.steps.readback(p.tx.hash), denied);
  assert.equal(s.node.confirms.length + s.node.broadcasts.length, sends);
  await awaitsEachAssociation(t);
});

// The mounted passive route of the app with its association answered by hand: `asks` lists each check, its input and its settlers.
async function awaitsEachAssociation(t) {
  const s = await appWorld(t), p = await sendPayment(s, await payable(s, await sendCreate(s))), asks = [], associated = s.w.delivery.hasReadbackHash;
  s.w.delivery.hasReadbackHash = input => new Promise((resolve, reject) => asks.push({ input, resolve, reject, own: () => associated(input) }));
  const settle = () => new Promise(resolve => setTimeout(resolve, 50));
  const reads = () => s.node.calls.filter(name => ['getTransactionStatus', 'getTxByHash'].includes(name)).length;
  // Starts a readback and stops at its check `n`, the earlier one answered by the real association.
  async function upTo(n) {
    asks.length = 0;
    const world = { before: reads(), answer: null };
    world.done = p.steps.readback(p.tx.hash).then(answer => { world.answer = answer; return answer; });
    for (let i = 0; i <= n; i++) {
      while (asks.length <= i && !world.answer) await settle();
      assert.equal(asks.length, i + 1, JSON.stringify(world.answer));
      if (i < n) asks[i].resolve(asks[i].own());
    }
    await settle();
    return world;
  }
  const sent = s.node.confirms.length + s.node.broadcasts.length, input = { operationId: 'purchase', wallet: s.wallet.address, hash: p.tx.hash, chainId: 1 };
  const first = await upTo(0);
  assert.deepEqual([reads() - first.before, first.answer, await asks[0].own()], [0, null, true]);
  asks[0].resolve(true);
  while (asks.length < 2 && !first.answer) await settle();
  await settle();
  assert.deepEqual([reads() > first.before, first.answer, asks.map(ask => ask.input)], [true, null, [input, input]]);
  asks[1].resolve(true);
  const read = await first.done;
  assert.deepEqual([read.status, read.body.disposition, read.body.receipt.hash], [200, 'included', p.tx.hash]);
  for (const n of [0, 1]) for (const refuse of [ask => ask.resolve(false), ask => ask.resolve('yes'), ask => ask.reject(new Error('the association is unreadable'))]) {
    const world = await upTo(n);
    refuse(asks[n]);
    while (asks.length === n + 1 && !world.answer) await settle();
    assert.deepEqual([world.answer, asks.length], [denied, n + 1]);
  }
  // With no CREATE delivery at all, the payment is still associated by its own signed confirmation.
  s.w.delivery.hasReadbackHash = associated;
  s.w.db.exec('DROP TRIGGER agreement_create_deliveries_no_delete; DELETE FROM agreement_create_events; DELETE FROM agreement_create_deliveries');
  assert.deepEqual([(await p.steps.readback(p.tx.hash)).status, s.node.confirms.length + s.node.broadcasts.length], [200, sent]);
}
