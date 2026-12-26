// Purchases that go through the installed client's own service, with an answering seller, a storage node double and the app's
// real stores and routes. A test drives the buyer's wallet and browser; the client decides every purchase state itself.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { createPurchaseEvidenceRecorder } from '@kynesyslabs/dacs-client/purchase/evidence-recorder';
import { createPurchaseWalletBridge } from '@kynesyslabs/dacs-client/purchase/wallet-bridge';
import { openDurableWalletJournal } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createBridgeSelector } from '../../src/sdk/switch-on.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { createAnsweringSeller, payableParts, seedDelegatedPurchase } from './answering-seller.mjs';
import { deliveryWorld, serveDelivery, signedClaim, composedProtocol, serviceParts, recordWalletCalls, hashOf } from './create-delivery-world.mjs';
import { claimEvidence, evidenceApp, issueCreate, mountEvidence, signedCreateRecord } from './create-evidence-world.mjs';
import { testCreateAdmission } from './create-grant.mjs';
import { bridgeReads, openHeldTransport, testClock } from './relay-world.mjs';
import { assertSellerRedirected, SELLER_ENDPOINT, serveSeller } from './seller-connection.mjs';
import { spentProof } from './spent-proof.mjs';
import { createStorageNode } from './storage-node.mjs';

export const JOB = '1'.repeat(26), SECOND_JOB = '2'.repeat(26);

// A clock the test moves by hand from the present: the client ends an approval window on the later of its own clock and the wall clock.
const presentClock = () => testClock(Math.ceil(Date.now() / 1000) * 1000);

// The node, the held transport over it and a seller that uses both. `bridgeReads` answers the network identity at block zero.
async function sellerWorld(t, clock, agreementBytes) {
  const node = createStorageNode(clock);
  const held = await openHeldTransport({ readNode: (url, call) => node.readNode(url, call) ?? bridgeReads(url, call), feeCeilingOs: '1'.padEnd(30, '0'), clock });
  t.after(() => held.close());
  const broadcasts = () => held.nodeRequests.filter(({ body }) => body?.includes('"broadcastTx"')).length;
  return { clock, node, held, broadcasts, seller: createAnsweringSeller({ held, clock, node, agreementBytes }) };
}

// Both calls that may contact the seller at the public test address first check that the address is redirected to this machine.
function redirectedOnly(protocol) {
  const checked = method => async (...args) => { assertSellerRedirected(); return protocol[method](...args); };
  return { ...protocol, submitAgreement: checked('submitAgreement'), recheck: checked('recheck') };
}

/**
 * The app's delivery and evidence routes over their own stores, and purchases whose seller is at `endpoint`. The test serves the
 * seller itself, and a purchase from the public test address fails unless it does. `calls` lists the wallet requests the client made.
 */
export async function deliveryFlow(t, endpoint = SELLER_ENDPOINT) {
  const world = await sellerWorld(t, presentClock()), { clock, held, seller } = world;
  const dir = mkdtempSync(join(tmpdir(), 'create-service-')), journal = openDurableWalletJournal({ path: join(dir, 'journal.db'), mode: 'create' });
  const w = deliveryWorld({ clock, network: held.transport.pins.network }), calls = recordWalletCalls(w.delivery), parts = serviceParts(w, held, endpoint);
  t.after(() => { w.close(); journal.close(); rmSync(dir, { recursive: true, force: true }); });
  const { admission } = testCreateAdmission({ ...w, now: clock.now });
  const post = await serveDelivery(t, { ...w, signedAdmission: admission });
  const recorder = createPurchaseEvidenceRecorder({ admission: { binding: {}, currentLocal: () => null }, journal });
  const evidence = await mountEvidence(t, { ...w, journal, recorder, now: clock.now, readPurchase: (id, token) => ({ ...w.purchases.portalOperation(id, token), kind: 'purchase' }),
    readRequestProof: async id => spentProof(w.db, id) });
  async function purchase(jobId, wallet = w.wallet) {
    const seeded = await seedDelegatedPurchase(w, held, seller, { wallet, jobId, endpoint, ...parts }), { id, token } = seeded;
    w.db.prepare('UPDATE operations SET handoff_token_hash = ? WHERE id = ?').run(hashOf(token), id);
    const composed = composedProtocol(w, held, w.delivery.walletFactoryFor(id), journal, parts), protocol = endpoint === SELLER_ENDPOINT ? redirectedOnly(composed) : composed;
    assert.equal(protocol.available, true);
    const signature = { agreementSignature: wallet.signHex(seeded.agreementMessage) }, protocolState = () => seeded.read().state.protocol;
    return { ...seeded, protocol, signature, protocolState,
      submit: () => w.delivery.askClient({ operationId: id, journal, ask: () => protocol.submitAgreement(seeded.read(), signature), readBack: seeded.read }),
      recheck: () => protocol.recheck(seeded.read()),
      lastAttempt: () => protocolState().attempts.at(-1),
      claim: async () => post('claim', await signedClaim(post, w, w.starts.current(id) ?? w.starts.issue(w.load(id), wallet.address), seeded), { id }),
      async send(route, body, capability) {
        const response = await fetch(`${evidence}/portal/api/purchase/${id}/agreement-create/${route}`, { method: 'POST',
          headers: { 'content-type': 'application/json', 'x-dacs-create-journal': capability }, body: canonicalize({ token, ...body }) });
        return { status: response.status, ...await response.json() };
      } };
  }
  const deliveries = () => w.db.prepare('SELECT * FROM agreement_create_deliveries').all();
  return { ...world, w, journal, calls, purchase, deliveries };
}

/**
 * The booted app with purchases on and its evidence routes, a served seller, and one buyer whose purchases go on to the seller's
 * commitment. `purchase` submits the signed Agreement through the app's bridge selector over the client's public wallet bridge, and
 * claims its delivery. `agreementBytes` is as for the answering seller.
 */
export async function payableFlow(t, agreementBytes) {
  const app = await evidenceApp(t, undefined, undefined, presentClock()), { h, clock } = app, world = await sellerWorld(t, clock, agreementBytes), { node, held, seller } = world;
  const calls = [recordWalletCalls(app.ports.delivery)], buyer = createEphemeralWallet(), payable = payableParts(held), parts = { ...serviceParts({ load: id => h.app.services.ops.get('buyer', id) }, held, SELLER_ENDPOINT), payable };
  const { refused } = await serveSeller(t, seller.answer);
  const rows = table => h.app.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  const counts = () => [calls.flat().length, rows('operations'), rows('agreement_create_deliveries')];
  // A restart with purchases on opens the stores again, so the evidence ports are composed again over them.
  async function reopen() {
    await app.restart();
    clock.at += 1000;
    app.ports = h.app.services.switchOn.createSwitchOnEvidencePorts({ journal: h.app.services.clientJournal });
    calls.push(recordWalletCalls(app.ports.delivery));
  }
  async function purchase(jobId = JOB) {
    const store = { db: h.app.db, ops: h.app.services.ops, clock };
    const seeded = await seedDelegatedPurchase(store, held, seller, { wallet: buyer, jobId, accountId: 'buyer', protocolTerms: payable.terms, ...parts }), { id } = seeded;
    const { clientJournal: journal } = h.app.services, { network, endpoint: rpcUrl } = held.transport.pins;
    const bridgeFor = createBridgeSelector({ createPurchaseWalletBridge, contextOf: () => ({ journal, sourceCapability: held.transport }),
      requestWalletFor: operationId => app.ports.delivery.walletFactoryFor(operationId), rpcUrl, network });
    const protocol = redirectedOnly(composedProtocol(store, held, null, journal, { ...parts, bridgeFor }));
    const w = await claimEvidence(app, { address: buyer.address, jobId, async issue() {
      await app.ports.delivery.askClient({ operationId: id, journal, ask: () => protocol.submitAgreement(seeded.read(), { agreementSignature: buyer.signHex(seeded.agreementMessage) }), readBack: seeded.read });
      assert.match(seeded.read().state.protocol.attempts.at(-1).reason, /outcome_unknown/);
      const { request_bytes: bytes } = h.app.db.prepare('SELECT request_bytes FROM agreement_create_deliveries WHERE operation_id = ?').get(id);
      return signedCreateRecord(buyer, JSON.parse(Buffer.from(bytes)));
    } });
    const read = () => h.app.services.ops.get('buyer', id);
    return { ...seeded, w, read,
      store: async (record, projected = record) => assert.deepEqual(await w.put(record), { status: 200, record: projected, stored: true }),
      recheck: () => protocol.recheck(read()),
      issue: () => issueCreate(held.transport, buyer, w.first.signedTransaction, clock),
      // The browser stores its first record, sends the CREATE, then stores the accepted record.
      async broadcast() {
        await this.store(w.first);
        await this.issue();
        await this.store(w.accepted, w.pending);
      },
      // The seller's commitment counts only once the client has read it back from the node itself.
      async becomesPayable() {
        await this.recheck();
        const { status, state: { protocol: { stage, agreement, commitment, attempts } } } = read();
        assert.deepEqual([status, stage], ['awaiting_approval', 'seller-committed'], JSON.stringify(attempts.slice(-2)));
        assert.equal(agreement.anchorReceipt.transactionRef.value, w.hash);
        assert.deepEqual([commitment.signer, commitment.substrate], [seller.wallet.claim, 'source-native-one-node']);
        assert.equal(seeded.history('protocol_commitment').filter(({ outcome }) => outcome === 'verified').length, 1);
        assert.ok(node.holds(w.first.signedTransaction));
        assert.deepEqual(refused, []);
      },
      reports: async () => (await app.ports.recorder.resultHistory(jobId)).map(({ deliveryId, hash, state, seq, verified }) => [deliveryId, hash, state, seq, verified]) };
  }
  return { ...world, app, buyer, counts, reopen, purchase };
}
