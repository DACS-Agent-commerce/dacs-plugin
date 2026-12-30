// A purchase with a verified payment whose seller answered for the delivery, over the enabled app, whose node address can change
// between two starts. The seller, the buyer and the purchase up to its payment are those of seller-composition-world.mjs, and what
// the chain shows of the seller's records is set here.
//
// Import ./lift-purchase-hold.mjs and ./seller-composition-world.mjs before this module, as static imports.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as installedClient from '@kynesyslabs/dacs-client';
import { ARTIFACT_SEPARATORS, canonicalize, contentHash, demosSignedTransactionProofHash, logicalToStorageProgramName, paymentEvidenceAddress, sha256Hex, signComponentArtifact } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { admittedSessionWorld } from './admitted-session.mjs';
import { keepRelayCopy, movableNode } from './node-change-world.mjs';
import { signedPayment } from './paid-readback-world.mjs';
import { MINUTE, START, digest, sellerComposition } from './seller-composition-world.mjs';
import { saveRow, tp1Node } from './switch-on-world.mjs';
// The client exports no subpath for the report its delivery reader takes, so its producer is loaded by file next to the package entry.
const { createDevnetPurchasedReportProducer } = await import(new URL('./devnet-demo/deliverable.mjs', import.meta.resolve('@kynesyslabs/dacs-client')));

const { chainIdentity: CHAIN, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
const NOT_SHOWN = async () => ({ status: 'indeterminate', reason: 'TEST-not-shown-yet' });

/** One record that `seller` published at `logicalAddress`, as the chain shows it. */
function published(seller, { logicalAddress, artifactKind, artifact, nonce }) {
  const nativeAddress = `stor-${digest(logicalAddress).slice(0, 40)}`, hash = contentHash(artifact);
  const content = { type: 'storageProgram', from: seller.address, to: nativeAddress, nonce, timestamp: START, data: ['storageProgram', { metadata: { logicalAddress, artifactKind } }] };
  const txHash = sha256Hex(JSON.stringify(content)), signedProjection = { hash: txHash, content, signature: { type: 'ed25519', data: seller.signHex(txHash) } };
  const proof = { proofVersion: '1', chainIdentity: CHAIN, writer: seller.address, operation: 'create', signedTransactionHash: demosSignedTransactionProofHash(signedProjection), finalityProofHash: digest(txHash),
    nativeRead: { programName: logicalToStorageProgramName(logicalAddress), valueHash: hash, observedAt: START } };
  const receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', logicalAddress, nativeAddress, contentHash: hash, transactionRef: { kind: 'demos-storage-program', value: txHash },
    writer: seller.claim, nonce: String(nonce), state: 'finalized', observationDisposition: 'established', observedAt: START, blockRef: { id: digest(txHash), height: '1', timestamp: START },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
  return { status: 'present', artifact, signedProjection, ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: hash }, receipt };
}

/** The payment evidence, the report and its delivery evidence that the seller published for `order`, with its answer about them. */
async function deliveryOf({ seller, listing, row }, order) {
  const { terms: { protocol: { jobId } }, state } = row(order), settlementId = `TEST-settlement-${jobId}`;
  const [paymentAt, reportAt, deliveryAt] = [paymentEvidenceAddress(jobId, 'demos-native:DEM', 2), `dacs4:deliverable:${jobId}`, `dacs4:evidence:${jobId}`];
  const paid = published(seller, { logicalAddress: paymentAt, artifactKind: 'SettlementEvidence', artifact: { TEST: 'payment evidence' }, nonce: 2 });
  const produce = createDevnetPurchasedReportProducer({ producer: seller.claim, produce: () => 'TEST report' });
  const report = published(seller, { logicalAddress: reportAt, artifactKind: 'Deliverable', artifact: produce({ agreement: state.protocol.agreement.artifact, listing, settlementId }), nonce: 3 });
  const signed = await signComponentArtifact({ evidenceVersion: '1', jobId, phase: 'deliver-storage-program', outcome: 'success', dacsSdkAuditSourceHash: 'd'.repeat(64),
    deliverableContentHash: contentHash(report.artifact), deliverableAnchor: { kind: 'storage-program', locator: reportAt }, observedAt: START }, ARTIFACT_SEPARATORS.SettlementEvidence,
  { algorithm: 'ed25519', signer: seller.claim, sign: (bytes) => seller.signBytes(bytes) });
  const evidence = published(seller, { logicalAddress: deliveryAt, artifactKind: 'SettlementEvidence', artifact: signed, nonce: 4 });
  // The seller sends each signed CREATE as its JSON text.
  const answer = { status: 'payment-evidenced', settlementId, evidenceAddress: paymentAt, evidenceHash: paid.ref.contentHash, signedProjection: JSON.stringify(paid.signedProjection),
    publicSignedCreates: { [reportAt]: JSON.stringify(report.signedProjection), [deliveryAt]: JSON.stringify(evidence.signedProjection) },
    delivery: { status: 'delivery-ready', fulfilmentId: `TEST-fulfilment-${jobId}`, logicalAddress: reportAt, contentHash: report.ref.contentHash, evidenceHash: evidence.ref.contentHash, anchorReceipt: report.receipt } };
  return { paid, report, evidence, answer };
}

/**
 * Resolves `{ world, w, h, moved, buyer, purchase, txHash, report, shows, protocol, wallets }`: a purchase with a verified payment, the enabled
 * app over the seller's files, `moved` (node-change-world.mjs) and `shows()`, after which the chain shows the delivery that the seller
 * names. With `verified: false` the payment `txHash` is on the chain, the
 * relay kept its signed copy, and it is not reported yet. While `client.transportRefusal` is set, a
 * buyer session of the app that opens gets that refusal in place of its seller transport.
 */
export async function paidDeliveryWorld(t, { client = {}, verified = true, late = false } = {}) {
  const world = await sellerComposition(t, { recoverable: late }), { dataDir, databasePath } = world.h.config, node = tp1Node(), moved = movableNode(node, { dataDir, databasePath });
  const profile = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity: CHAIN, pinVersion };
  writeFileSync(join(dataDir, 'participant-enrollment.json'), JSON.stringify({ format: 'dacs-participant-enrollment/v1',
    entries: [{ claim: world.seller.claim, profile, modules: TESTNET_PROFILE_TP1.tuple, evidence: 'TEST-enrollment', revoked: false }] }));
  const purchaseClientNamespace = { ...installedClient, createSourceDemoSellerTransport(options) {
    if (client.transportRefusal) throw client.transportRefusal;
    return installedClient.createSourceDemoSellerTransport(options);
  } };
  const w = await admittedSessionWorld(t, { node, configure: moved.configure, appOptions: { purchaseClientNamespace, fetchImpl: moved.fetchImpl, now: () => world.clock, listingVerifierFactory: () => ({ verify: async () => world.saleOf() }) } });
  const answer = node.fetch;
  node.fetch = async (input, init) => world.nodeAnswer(JSON.parse(init.body).params[0]) ?? answer(input, init);
  world.owner = w.h.app.services.switchOn.owner;
  const order = await world.order(await world.buyer()), { accountId, wallet } = order.buyer;
  await world.handedOff(order);
  let txHash;
  if (!verified) {
    const { target, amountOs, expectedNonce: nonce } = world.coordinates.get(order.id), signed = signedPayment({ wallet, payee: target, amountOs, nonce });
    world.transfers.set(txHash = signed.hash, { content: signed.content, signature: signed.signature, state: 'included' });
    keepRelayCopy({ w, signed, operationId: order.id, accountId, wallet: wallet.address });
  } else {
    txHash = await world.pay(order, 'included');
    // Settle at the late check time so the background timer is not due before the first click.
    if (late) world.clock = world.row(order).state.protocol.sessionDelegation.payload.expiresAt + MINUTE;
    world.resolve = () => undefined;
    await world.facade.reportWalletResult({ ...order.args, txHash });
    world.resolve = null;
    if (late) world.sessions.retireAll();
  }
  saveRow(w.h, { operationId: order.id, accountId, wallet: wallet.address });
  assert.equal(world.row(order).status, verified ? 'settled_verified' : 'payment_handoff');
  const { paid, report, evidence, answer: ready } = await deliveryOf(world, order);
  Object.assign(world, { answer: () => ({ status: 200, answer: ready }), readDeliverable: NOT_SHOWN, readDeliveryEvidence: NOT_SHOWN,
    readEvidence: async () => ({ disposition: 'present', ref: paid.ref, receipt: paid.receipt, signedProjection: paid.signedProjection }) });
  return { world, w, h: w.h, moved, buyer: order.buyer, purchase: { accountId, operationId: order.id, wallet: wallet.address }, txHash, report: report.artifact,
    shows: () => Object.assign(world, { readDeliverable: async () => report, readDeliveryEvidence: async () => evidence }),
    protocol: () => world.row(order).state.protocol,
    /** What was asked of a wallet and written to the node. */
    wallets: () => [w.captured.walletRequests.length, w.captured.bridges.reduce((n, { requestWallets }) => n + requestWallets, 0), world.forbidden.length, w.node.writes.length] };
}
