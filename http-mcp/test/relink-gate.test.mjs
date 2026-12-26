// The shipped composition with both protections of a buyer session: a wallet linked again ends the session made for its old
// link, and every purchase action that can reach a seller passes the seller gate, while an Agreement CREATE that was already
// signed is only read back. The app, its sessions, gate, delivery store, relay and journal are the real ones; the node, the
// Listing verifier and the client's recheck are stand-ins. It looks behind the purchase hold, which is lifted in this process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import './helpers/lift-purchase-hold.mjs';

const { canonicalize } = await import('@kynesyslabs/dacs');
const { walletLane } = await import('../src/portal/agreement-create-lane.mjs');
const { anchorRequest } = await import('./helpers/dacs-storage-anchor-wallet-fixture.mjs');
const { BINDING_PATH, mountedRelay, retainCreate } = await import('./helpers/relay-world.mjs');
const { purchaseArgs, recordingClient, recoveryRow, saveRow } = await import('./helpers/switch-on-world.mjs');

const SELLER_ORIGIN = 'https://seller.example';

/** A CREATE signed by the older wallet library, which signs no block height, with the request it was signed for and its stage. */
function createWithoutHeight() {
  const { beforeFork: signed } = JSON.parse(readFileSync(new URL('./fixtures/create-signed-without-height.json', import.meta.url), 'utf8'));
  assert.equal(Object.hasOwn(signed.content, 'reference_block'), false);
  const { from: wallet, nonce, transaction_fee: fee } = signed.content;
  const retained = JSON.parse(canonicalize(anchorRequest(wallet, 'testnet', { artifact: { artifactType: 'Agreement', jobId: 'job-purchase', terms: { amount: '2.5', currency: 'DEM' } } })));
  const { network, logicalAddress, contentHash, envelopeHash, transaction } = retained;
  const os = (value) => (typeof value === 'string' ? BigInt(value) : BigInt(value) * 1_000_000_000n), [networkFee, rpcFee] = [os(fee.network_fee), os(fee.rpc_fee)];
  const debit = { storageFeeOs: '1000000000', gasOs: '1000000000', networkFeeOs: String(networkFee), rpcFeeOs: String(rpcFee), additionalFeeOs: '0', totalOs: String(2_000_000_000n + networkFee + rpcFee) };
  const bound = { stage: 'broadcast-accepted', lane: walletLane({ network, chainIdentity: transaction.content.chainIdentity, address: wallet }), hash: signed.hash, nonce };
  return { wallet, retained, stage: { ...bound, record: { ...bound, signedTransaction: signed, approved: { logicalAddress, contentHash, envelopeHash, nonce, debit } } } };
}

test("a recheck held in its Listing check stops when the same wallet is linked again to the same account, no new order step passes the gate, and the saved CREATE is read back and not sent again", async (t) => {
  const create = createWithoutHeight(), { wallet } = create, accountId = 'buyer', queries = [];
  let held = null, listingAnswer;
  const client = recordingClient({ session: { protocolRecheck: async () => 'TEST-client-reached' } });
  const w = await mountedRelay(t, { appOptions: { purchaseClientNamespace: client.purchaseClientNamespace, listingVerifierFactory: () => ({ async verify(query) {
    queries.push(query);
    if (held) {
      held.entered.resolve();
      await held.release.promise;
    }
    return listingAnswer;
  } }) } });
  const { db, services: { accounts, ops, purchases, switchOn } } = w.h.app;
  const link = (challengeId) => accounts.linkWallet({ accountId, address: wallet, challengeId });
  // Creates the account and its first wallet link.
  db.prepare("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES (?, 'wallet', ?, ?)")
    .run(accountId, accountId, new Date(w.clock.now()).toISOString());
  assert.deepEqual(link('first-link'), { linked: true, alreadyLinked: false });
  // The purchase window is checked against the wall clock too.
  w.clock.at = Date.now();
  const args = purchaseArgs(w.h, { wallet: { address: wallet } }, { jobId: 'job-purchase', at: w.clock.at });
  args.state.protocol.listing = { seller: { publicEndpoint: SELLER_ORIGIN } };
  args.terms.protocol.sellerAgent = SELLER_ORIGIN;
  const { operation, handoffToken: token } = ops.createIdempotent(args), { id: operationId, terms } = operation;
  saveRow(w.h, { operationId, accountId, wallet });
  listingAnswer = { transactable: true, checks: [], ...terms.listing, seller: terms.seller.claim, listing: args.state.protocol.listing };
  await retainCreate(w.h, operationId, create);
  const capability = w.mint(operationId, ['readback']);

  const refusal = () => purchases.protocolRecheck({ operationId, token }).then((result) => ({ result }), ({ code }) => ({ code }));
  const reached = () => client.calls.filter(({ reader, name }) => !reader && name === 'protocolRecheck').length;
  const sessions = () => client.factories.filter(({ passiveOnly, dacsProtocol }) => !passiveOnly && dacsProtocol).length;
  const deliveries = () => db.prepare('SELECT * FROM agreement_create_deliveries').all();
  const events = () => db.prepare('SELECT * FROM agreement_create_events').all();
  const saved = JSON.stringify([deliveries(), events()]);
  const assertReadBack = async (when) => {
    const { status, body } = await w.post(BINDING_PATH, { phase: 'readback', address: wallet, hash: create.stage.hash }, capability);
    assert.deepEqual([status, body.hash, body.noResend], [200, create.stage.hash, true], when);
    assert.equal(JSON.stringify([deliveries(), events()]), saved, `${when}: the one saved delivery is unchanged`);
  };

  // The gate: the recheck of an uncommitted purchase is a new order step, so it verifies the Listing and then asks the
  // session's policy, which refuses this purchase: its saved terms hash is not the hash of its saved terms.
  assert.deepEqual(await refusal(), { code: 'seller_session_policy_invalid' }, 'the gate refuses the step after its fresh Listing check');
  assert.deepEqual([queries.length, queries[0].fresh, reached(), sessions()], [1, true, 0, 1]);
  await assertReadBack('in the first session');

  // The link: the same account links the same wallet again while the gate waits for the Listing.
  held = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const waiting = refusal();
  await Promise.race([held.entered.promise, waiting.then((outcome) => assert.fail(`the recheck ended before its Listing check: ${JSON.stringify(outcome)}`))]);
  db.prepare('DELETE FROM wallets WHERE address = ?').run(wallet);
  assert.deepEqual(link('linked-again'), { linked: true, alreadyLinked: false });
  assert.equal(accounts.walletOwner(wallet), accountId);
  held.release.resolve();
  held = null;
  assert.deepEqual(await waiting, { code: 'tp1_local_binding_changed' }, 'the session of the old link takes no further step');
  assert.deepEqual([queries.length, reached()], [2, 0]);

  // The purchase stays reserved under the old link, so a new action is refused before any session or Listing check.
  const row = recoveryRow(w.h, operationId);
  assert.notEqual(row.binding_generation, accounts.walletLinkGeneration(wallet));
  assert.deepEqual(await refusal(), { code: 'recovery_generation_changed' });
  assert.deepEqual([queries.length, reached(), sessions(), recoveryRow(w.h, operationId)], [2, 0, 1, row]);
  await assertReadBack('after the new link');
  // Preparing is not held, so the client answers in the new session: the buyer's saved purchase is still open.
  await assert.rejects(purchases.prepare({ accountId, listingId: 'TEST-listing', version: 1, seller: terms.seller.claim, idempotencyKey: 'open', protocol: 'dacs-sr2-wallet-agreement' }),
    { code: 'unpaid_purchase_account_limit' });
  assert.equal(sessions(), 2, 'the new link gets its own session');
  await assertReadBack('in the new session');
  assert.deepEqual([reached(), w.origins.filter((origin) => origin === SELLER_ORIGIN)], [0, []]);
  assert.equal(switchOn.delivery.forOperation(operationId).id, operationId);
});
