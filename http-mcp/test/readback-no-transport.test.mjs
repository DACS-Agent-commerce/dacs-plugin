// On a buyer session without a seller transport, the automatic recheck and purchase actions check the transport refusal
// before reserving a recovery row or re-verifying the Listing. An open payment is still read back on the chain instead
// of being refused, while every other action is refused with profile_not_admitted and changes no row.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/lift-purchase-hold.mjs';
import './helpers/purchase-admission-hook.mjs';

const installedClient = await import('@kynesyslabs/dacs-client');
const { OperationError } = installedClient;
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { transaction } = await import('../src/store/database.mjs');
const { saveConfirmedPaymentCopy } = await import('../src/wallet/confirmed-payment-copy.mjs');
const { RELAY_PHASES } = await import('../src/wallet/relay-access.mjs');
const { databaseRows } = await import('./helpers/database-rows.mjs');
const { admittedSessionWorld, fixtureVerifier, sessionProtocolClient, SELLER, LISTING } = await import('./helpers/admitted-session.mjs');
const { includedAnswers, paymentNode, signedPayment } = await import('./helpers/paid-readback-world.mjs');
const { saveRow } = await import('./helpers/switch-on-world.mjs');

const { chainIdentity: CHAIN, network: NETWORK } = TP1_APPROVED_IDENTITY_RECORD;

function makeAgreementTerms(buyer, jobId, { committed = true } = {}) {
  return {
    profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
    operation: 'purchase',
    network: NETWORK,
    rail: 'demos-native:DEM',
    domain: { network: NETWORK, rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: CHAIN },
    buyer: { accountId: buyer.accountId, wallet: buyer.wallet },
    seller: { claim: SELLER.claim, payee: SELLER.address },
    listing: { listingId: LISTING.listingId, version: LISTING.listingVersion, contentHash: 'a'.repeat(64), anchor: 'fixture' },
    price: { amount: LISTING.pricing.price.amount, currency: 'DEM', amountOs: '2500000000' },
    preparedAt: new Date().toISOString(),
    approvalExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    protocol: {
      mode: 'dacs-sr2-wallet-agreement',
      profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
      jobId,
      sellerAgent: 'https://seller.example',
      nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment',
      sellerAgreementProjection: 'public-signed-create',
      nativePaymentEvidence: 'demos-native-payment-evidence/v1',
      ...(committed ? { sellerCommitment: 'devnet-native-commitment/v1' } : {}),
    },
  };
}

function saveConfirmedCopy({ db, services, operationId, accountId, wallet, signed }) {
  const tx = { content: signed.content, signature: signed.signature, hash: signed.hash, status: '', blockNumber: null };
  const canonicalHash = sha256Hex(canonicalize(tx));
  transaction(db, () => {
    const now = () => Date.now();
    const relay = services.switchOn.relayAccess.mint({ operationId, phases: RELAY_PHASES });
    db.prepare(`INSERT INTO signed_relay_grants
      (capability_hash, operation_id, account_id, wallet, kind, approved_hash, issuer, lane_stage, first_signed_phase, signed_at, expires_at, confirmed_hash, confirmed_canonical_hash)
      VALUES (?, ?, ?, ?, 'pay', ?, 'handoff', 'signed', 'bind', ?, ?, ?, ?)`)
      .run(relay.capabilityHash, operationId, accountId, wallet, tx.hash, now(), now() + 60_000, tx.hash, canonicalHash);
    saveConfirmedPaymentCopy({ db, operationId, capabilityHash: relay.capabilityHash, wallet, hash: tx.hash, canonicalHash, transaction: tx, now });
  });
}

test('without a seller transport, an open payment is read back with zero Listing reads, and other actions refuse before reserving or reading the Listing', async (t) => {
  const node = paymentNode();
  const transportError = new OperationError('profile_not_admitted', 'transport held');
  const verifierCalls = [];
  const baseClient = {
    ...installedClient,
    createSourceDemoSellerTransport() {
      throw transportError;
    },
  };
  const purchaseClientNamespace = sessionProtocolClient(baseClient, { recheck: async (operation) => operation });
  const w = await admittedSessionWorld(t, {
    node,
    appOptions: {
      purchaseClientNamespace,
      listingVerifierFactory: () => fixtureVerifier(verifierCalls),
    },
  });
  const { db, services } = w.h.app;

  const savePurchase = (buyer, { terms, state, status, key }) => {
    const saved = services.ops.createIdempotent({ accountId: buyer.accountId, idempotencyKey: key, kind: 'purchase', request: { key }, status, terms, termsHash: sha256Hex(canonicalize(terms)), state, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    db.prepare('UPDATE operations SET handoff_expires_at = ?, job_id = ? WHERE id = ?').run(new Date(Date.now() + 3_600_000).toISOString(), terms.protocol.jobId, saved.operation.id);
    saveRow(w.h, { operationId: saved.operation.id, accountId: buyer.accountId, wallet: buyer.wallet });
    return { operation: saved.operation, handoffToken: saved.handoffToken };
  };

  // Buyer 1: open payment (broadcast_reported) with a saved confirmed copy, no recovery hold, transport refused.
  const paidBuyer = await w.linkBuyer();
  const paidTerms = makeAgreementTerms(paidBuyer, 'job-no-transport-paid', { committed: true });
  const paidState = { protocol: { stage: 'seller-committed', listing: LISTING, commitment: { contentHash: 'c'.repeat(64), signer: SELLER.claim, committedAt: new Date().toISOString() }, attempts: [] } };
  const paidSaved = savePurchase(paidBuyer, { terms: paidTerms, state: paidState, status: 'broadcast_reported', key: 'key-no-transport-paid' });
  const paidOpId = paidSaved.operation.id;
  const paidToken = paidSaved.handoffToken;
  const signed = signedPayment({ wallet: paidBuyer.user.wallet, payee: SELLER.address, amountOs: paidTerms.price.amountOs });
  const { nonce } = signed.content;
  const payload = { content: { ...signed.content, gcr_edits: undefined, reference_block: undefined, from_ed25519_address: undefined } };
  services.coordinates.save({ operationId: paidOpId, kind: 'dem-transfer', network: NETWORK, from: paidBuyer.wallet, nonceFence: nonce - 1, expectedNonce: nonce, target: SELLER.address, amountOs: paidTerms.price.amountOs, payload });
  assert.equal(services.coordinates.reportHash(paidOpId, signed.hash), true);
  saveConfirmedCopy({ db, services, operationId: paidOpId, accountId: paidBuyer.accountId, wallet: paidBuyer.wallet, signed });
  Object.assign(node, includedAnswers(signed));
  // Ensure the wallet lane has a broadcast-accepted row or let confirmed copy verify against node.
  assert.ok(nativeWalletLaneKey({ network: NETWORK, chainIdentity: CHAIN }, paidBuyer.wallet));

  // Buyer 2: agreement_pending purchase, no recovery hold, transport refused.
  const pendingBuyer = await w.linkBuyer();
  const pendingTerms = makeAgreementTerms(pendingBuyer, 'job-no-transport-pending', { committed: false });
  const pendingState = { protocol: { stage: 'listing-verified', listing: LISTING, attempts: [] } };
  const pendingSaved = savePurchase(pendingBuyer, { terms: pendingTerms, state: pendingState, status: 'agreement_pending', key: 'key-no-transport-pending' });
  const pendingOpId = pendingSaved.operation.id;
  const pendingToken = pendingSaved.handoffToken;

  // Open both transport-less sessions via passive lane read (which opens the session without needing a transport).
  await assert.rejects(services.purchases.nativePaymentLaneRead({ operationId: paidOpId, token: paidToken, key: 'lane' }), { code: 'native_payment_lane_held' });
  await assert.rejects(services.purchases.nativePaymentLaneRead({ operationId: pendingOpId, token: pendingToken, key: 'lane' }), { code: 'native_payment_lane_held' });

  // Open payment: automatic recheck (verifyDeal with attachOnly) settles it on chain with zero Listing reads.
  const verifierBeforePaid = verifierCalls.length;
  const paidResult = await services.purchases.verifyDeal({ accountId: paidBuyer.accountId, operationId: paidOpId, attachOnly: true });
  assert.equal(verifierCalls.length, verifierBeforePaid, 'open payment readback makes zero Listing reads');
  assert.equal(paidResult.verification.outcome, 'verified');
  assert.equal(services.ops.get(paidBuyer.accountId, paidOpId).status, 'settled_verified');
  assert.deepEqual(node.sent, []);

  // Pending purchase: delete recovery row so checking admitEffect before transportRefusal would throw recovery_held instead of profile_not_admitted.
  db.prepare('DELETE FROM purchase_session_recovery WHERE operation_id = ?').run(pendingOpId);
  const pendingRowsBefore = databaseRows(db);
  const verifierBeforePending = verifierCalls.length;

  await assert.rejects(services.purchases.verifyDeal({ accountId: pendingBuyer.accountId, operationId: pendingOpId, attachOnly: true }), (error) => error === transportError, 'recheck checks transportRefusal before admitEffect and admitOrder');
  await assert.rejects(services.purchases.prepare(w.prepareArgs(pendingBuyer)), (error) => error === transportError, 'prepare refused');
  const args = { accountId: pendingBuyer.accountId, operationId: pendingOpId, token: pendingToken, address: pendingBuyer.wallet };
  for (const action of ['issueApprovalChallenge', 'approve', 'prepareHandoff', 'reportWalletResult', 'cancel', 'protocolRecheck']) {
    await assert.rejects(services.purchases[action](args), (error) => error === transportError, action);
  }
  assert.equal(verifierCalls.length, verifierBeforePending, 'pending actions make zero Listing reads');
  assert.equal(databaseRows(db), pendingRowsBefore, 'pending actions change no database row');
  assert.deepEqual(node.sent, []);
});
