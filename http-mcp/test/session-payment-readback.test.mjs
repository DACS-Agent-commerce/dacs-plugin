// A buyer session reads its own payment back through its source, which compares the node's answer with the signed copy in the
// wallet journal. The session builder, the client and the journal are the real ones; the node is scripted. The hold is lifted
// here; session-payment-readback-held.test.mjs reads the same purchase with the hold standing.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';

const nodeWallet = await import('@kynesyslabs/dacs-client/node-wallet');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');
const { admittedSessionWorld, fixtureVerifier } = await import('./helpers/admitted-session.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { PAID_BLOCK, includedAnswers, paidPurchase, paymentNode } = await import('./helpers/paid-readback-world.mjs');

const OTHER = createEphemeralWallet().address, LOOPBACK = 'https://127.0.0.1:9';
const settled = (hash, chainMode = 'public-chain-read') => ({ status: 'settled_verified', hash, verified: true, chainMode, lane: 'observed', blocked: false });
const simulated = { 'x-dacs-simulation': 'fixture' };

for (const [name, reported] of [['whose hash is reported', true], ['whose broadcast answer was lost, once the recheck brings the hash,', false]]) {
  test(`an included payment ${name} reaches settled_verified once, and a second recheck changes nothing`, async (t) => {
    const p = await paidPurchase(t, { reported });
    assert.equal((await p.verify()).verification.outcome, 'verified');
    assert.deepEqual(await p.state(), settled(p.signed.hash));
    const kept = async () => [p.services().ops.history(p.operationId), p.services().coordinates.get(p.operationId), await p.state()], before = await kept();
    assert.equal(before[0].filter(({ type, data }) => /settled_verified/.test(JSON.stringify([type, data]))).length, 1, 'one settlement event');
    assert.equal((await p.verify()).verification.outcome, 'verified');
    assert.deepEqual(await kept(), before);
    assert.deepEqual(p.node.sent, [], 'no confirm and no broadcast');
  });
}

// Each row changes one thing in the node's answer for a payment that otherwise settles.
const content = (change) => (node) => Object.assign(node.tx.content, change);
const DIFFERENT = [
  ['the payer', content({ from: OTHER, from_ed25519_address: OTHER })],
  ['the payee', content({ to: OTHER, data: ['native', { nativeOperation: 'send', args: [OTHER, '2500000000'] }] })],
  ['the amount', (node) => { node.tx.content.amount = node.tx.content.data[1].args[1] = '2500000001'; }],
  ['the nonce', content({ nonce: 2 })],
  ['the hash', (node) => { node.tx.hash = 'e'.repeat(64); }],
  ['the block of the status', (node) => { node.status.blockNumber = PAID_BLOCK + 1; }],
  ['the block, which does not list the hash', (node) => { node.block.content.ordered_transactions = []; }],
  ['the body, in a signed member the purchase does not name', (node) => { node.tx.content.timestamp += 1; }],
  ['the chain identity', (node) => { node.chainIdentity = 'f'.repeat(64); }],
  ['the transaction, which failed while its status says included,', (node) => { node.tx.status = 'failed'; }, 'payment_uncertain'],
];
test('a payment stays unverified and its wallet held while the node\'s answer differs in one thing', async (t) => {
  const p = await paidPurchase(t), { chainIdentity } = p.node;
  for (const [name, change, status = 'broadcast_reported'] of DIFFERENT) {
    await t.test(name, async () => {
      Object.assign(p.node, includedAnswers(p.signed), { chainIdentity });
      change(p.node);
      assert.notEqual((await p.verify()).verification.outcome, 'verified');
      const kept = await p.state();
      assert.deepEqual(kept, { status, hash: p.signed.hash, verified: false, chainMode: kept.chainMode, lane: 'broadcast-accepted', blocked: true });
      assert.deepEqual([p.node.sent, p.deliveries], [[], []], 'nothing is sent and no delivery starts');
    });
  }
  Object.assign(p.node, includedAnswers(p.signed), { chainIdentity });
  assert.equal((await p.verify()).verification.outcome, 'verified', 'the unchanged answer settles the same payment');
  assert.deepEqual(await p.state(), settled(p.signed.hash));
});

test('a payment with no signed copy in the journal stays unverified and its wallet held, although the node\'s answer fits the purchase', async (t) => {
  const p = await paidPurchase(t, { retained: false }), { verification } = await p.verify();
  assert.deepEqual([verification.outcome, verification.observation.status], ['chain_unavailable', 'unavailable']);
  assert.deepEqual(await p.state(), { status: 'broadcast_reported', hash: p.signed.hash, verified: false, chainMode: 'public-chain-read', lane: null, blocked: true });
  assert.deepEqual([p.node.sent, p.deliveries], [[], []]);
});

for (const [name, rpcUrl, chainMode] of [['this machine\'s fixture node', LOOPBACK, 'simulated-fixture'], ['a remote node', undefined, 'public-chain-read']]) {
  test(`a payment read from ${name} that marks its answers simulated is recorded as ${chainMode}`, async (t) => {
    const node = paymentNode();
    const local = rpcUrl && { settings: { chain: { rpcUrl, network: 'demos-testnet', timeoutMs: 10_000 } },
      fetchImpl: (input, init) => (new URL(input).origin === rpcUrl ? node.fetch(input, init) : fetch(input, init)) };
    const p = await paidPurchase(t, { node, ...local });
    node.headers = simulated;
    await p.verify();
    assert.deepEqual(await p.state(), settled(p.signed.hash, chainMode));
  });
}

test('a session that ends while the node answers changes nothing of the purchase, and reads nothing afterwards', async (t) => {
  const p = await paidPurchase(t), { chain } = p.w.captured.serviceOptions.at(-1), { db } = p.w.h.app;
  let reached, release;
  const asked = new Promise((resolve) => { reached = resolve; }), gate = new Promise((resolve) => { release = resolve; });
  p.node.during = (message) => { if (message !== 'getTxByHash') return undefined; reached(); return gate; };
  const running = p.verify();
  running.catch(() => {});
  await asked;
  db.prepare('DELETE FROM wallets WHERE address = ?').run(p.wallet);
  // The running check holds a claim on the purchase, which it gives back when it ends. Every other row stays as it was.
  const claims = () => db.prepare('SELECT key FROM meta WHERE key = ?').all(`report/${p.operationId}`).length;
  const others = () => JSON.parse(databaseRows(db)).map(([name, rows]) => [name, name === 'meta' ? rows.filter(({ key }) => key !== `report/${p.operationId}`) : rows]);
  const rows = others();
  assert.equal(claims(), 1);
  release();
  await assert.rejects(running, { code: 'not_found' });
  assert.deepEqual([claims(), others()], [0, rows]);
  const reads = p.node.reads.length + p.node.asked.length;
  await assert.rejects(chain.getTransaction(p.signed.hash), { code: 'not_found' });
  await assert.rejects(chain.getIdentities(p.wallet), { code: 'not_found' });
  await p.w.close();
  await assert.rejects(chain.observePurchaseTransfer(p.signed.hash), { code: 'not_found' });
  assert.equal(p.node.reads.length + p.node.asked.length, reads, 'an ended session asks the node nothing');
});

test('a session has one reader of its own, and the process reader and the Listing verifiers keep the shared one', async (t) => {
  const verifiers = [], listingVerifierFactory = (options) => { verifiers.push(options); return fixtureVerifier(); };
  const w = await admittedSessionWorld(t, { appOptions: { listingVerifierFactory } }), shared = () => w.h.app.services.chain;
  for (const buyer of [await w.linkBuyer(), await w.linkBuyer()]) await w.openSession(buyer);
  const { protocols, serviceOptions, passive } = w.captured, [first, second] = protocols.map(({ chain }) => chain);
  assert.deepEqual(serviceOptions.map(({ chain }) => chain === first || chain === second), [true, true]);
  assert.deepEqual([first === second, first === shared(), second === shared()], [false, false, false]);
  assert.deepEqual([first.rpcOrigin, first.network, first.pinnedIdentity], [shared().rpcOrigin, shared().network, shared().pinnedIdentity]);
  assert.ok(passive.length > 0 && passive.every(({ chain }) => chain === shared()));
  assert.ok(verifiers.length === 3 && verifiers.every(({ chain }) => chain === shared()));
});

for (const [name, value] of [['endpoint', 'https://another-node.invalid/'], ['network', 'another-network'], ['chainIdentity', 'f'.repeat(64)]]) {
  test(`a session whose source is pinned to another ${name} than the configured node is refused before it is built`, async (t) => {
    const nodeWalletNamespace = { ...nodeWallet, async createKeylessPurchaseSource(options) {
      const { sourceCapability } = await nodeWallet.createKeylessPurchaseSource(options);
      return { sourceCapability: Object.freeze({ ...sourceCapability, pins: { ...sourceCapability.pins, [name]: value } }) };
    } };
    const w = await admittedSessionWorld(t, { nodeWalletNamespace }), buyer = await w.linkBuyer();
    await assert.rejects(w.openSession(buyer), { code: 'tp1_local_binding_changed' });
    assert.deepEqual([w.captured.protocols, w.captured.serviceOptions], [[], []]);
  });
}
