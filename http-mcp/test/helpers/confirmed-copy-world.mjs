// Shared parts of the tests about the saved copy of a confirmed payment: the signed relay's world, a payment that is
// confirmed and not broadcast, the client's purchase service and the plugin's chain reader over the same stores. A test
// file lifts the purchase hold before it loads this module.
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import * as clientNamespace from '@kynesyslabs/dacs-client';
import { createDemosPublicChainReader } from '@kynesyslabs/dacs-client/substrate/demos';
import { createKeylessPurchaseSource } from '@kynesyslabs/dacs-client/node-wallet';
import { createDemosChainReader } from '../../src/sdk/chain-reader.mjs';
import { purchaseStore, transaction } from '../../src/store/database.mjs';
import { createChallengeService, PURPOSES } from '../../src/wallet/challenges.mjs';
import { saveConfirmedPaymentCopy } from '../../src/wallet/confirmed-payment-copy.mjs';
import { RELAY_PHASES } from '../../src/wallet/relay-access.mjs';
import { createConfirmedCopyReader } from '../../src/wallet/signed-relay-admission.mjs';
import { PUBLIC_ORIGIN } from './relay-world.mjs';
import { payable, paymentContent, sendCreate } from './signed-relay-world.mjs';

export const CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
export const NETWORK = TP1_APPROVED_IDENTITY_RECORD.network;
export const COPY_EVENT = 'payment_signed_copy_saved';
export const digest = (value) => sha256Hex(canonicalize(value));

export const grantRow = (db, operationId = 'purchase') => db.prepare(
  "SELECT * FROM signed_relay_grants WHERE operation_id=? AND kind='pay' AND lane_stage='signed'",
).get(operationId);

export const copyEvents = (db, operationId = 'purchase') => db.prepare(
  'SELECT seq, type, data FROM operation_events WHERE operation_id=? AND type=? ORDER BY seq',
).all(operationId, COPY_EVENT);

/** Signs and confirms the purchase's payment and releases the wallet's lease, so nothing was broadcast. */
export async function confirmWithoutBroadcast(s) {
  const create = await sendCreate(s);
  const p = await payable(s, create);
  p.leaseId = await p.steps.lease(p.transfer);
  const confirmed = await p.steps.confirm(p.tx);
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  await s.w.nativeTransport.walletBinding({ phase: 'release', address: s.wallet.address, leaseId: p.leaseId }, s.header());
  assert.equal(s.node.broadcasts.filter((tx) => tx.content.type === 'native').length, 0);
  return { create, p, confirmed };
}

/**
 * Adds a second purchase of the same wallet to the same database, with its own terms, coordinates and signed pay grant, whose
 * confirmed payment `tx` (by default one at the next nonce) is saved by the product's own function. Returns its id, `tx` and relay.
 */
export function secondPurchase(s, { tx = s.signTx(paymentContent(s.wallet.address, { nonce: 3 })) } = {}) {
  const { db, relayAccess, clock } = s.w, id = 'second', { nonce } = tx.content;
  const insert = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row));
  return transaction(db, () => {
    insert('operations', { ...db.prepare("SELECT * FROM operations WHERE id='purchase'").get(), id, idempotency_key: id, job_id: null, handoff_token_hash: sha256Hex(id) });
    insert('write_coordinates', { ...db.prepare("SELECT * FROM write_coordinates WHERE operation_id='purchase'").get(), operation_id: id, nonce_fence: nonce - 1, expected_nonce: nonce });
    const relay = relayAccess.mint({ operationId: id, phases: RELAY_PHASES }), confirmed = { confirmed_hash: tx.hash, confirmed_canonical_hash: digest(tx) };
    insert('signed_relay_grants', { ...grantRow(db), capability_hash: relay.capabilityHash, operation_id: id, ...confirmed });
    saveConfirmedPaymentCopy({ db, operationId: id, capabilityHash: relay.capabilityHash, wallet: s.wallet.address, hash: tx.hash, canonicalHash: digest(tx), transaction: tx, now: clock.now });
    return { id, tx, relay };
  });
}

async function statusOf(s, hash) {
  const answer = await s.node.fetch('https://node.test/', { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getTransactionStatus', data: { hash } }] }) });
  return (await answer.json()).response;
}

/**
 * The plugin's chain reader over the node double, with a copy reader of `{ db, wallet }` unless `confirmedCopy` names another
 * one or null. The transfer comes from the client's public reader, which has no signed copy, or with `useRealSource` from the
 * client's own purchase source over the world's wallet journal. `reads` replaces single reads, and `transactionStatus` the
 * node's status answer.
 */
export async function buildChainReader(s, { useRealSource = false, confirmedCopy = createConfirmedCopyReader({ db: s.w.db, wallet: s.wallet.address }),
  assertCurrent, reads = () => ({}), transactionStatus = (hash) => statusOf(s, hash) } = {}) {
  const publicReader = createDemosPublicChainReader({ rpcUrl: 'https://node.test/', network: 'testnet', pinnedIdentity: CHAIN, fetchImpl: s.node.fetch });
  let chainReads = { ...publicReader, observePurchaseTransfer: (hash, options) => publicReader.observeTransfer(hash, options) }, close = async () => {};
  if (useRealSource) {
    const { sourceCapability } = await createKeylessPurchaseSource({ admission: { binding: s.w.binding, currentLocal: s.w.owner.currentLocal },
      owner: s.w.owner, journal: s.w.journal, stopped: () => s.state.stopped, feeCeilingOs: clientNamespace.PAID_WRITE_FEE_CEILING_OS });
    const { observeTransfer, observePurchaseTransfer, getTransaction } = sourceCapability.chainReader();
    chainReads = { ...publicReader, observeTransfer, observePurchaseTransfer, getTransaction };
    close = () => sourceCapability.close();
  }
  const reader = createDemosChainReader({ rpcUrl: 'https://node.test/', network: NETWORK, fetchImpl: s.node.fetch,
    chainReads: { ...chainReads, ...reads(chainReads) }, confirmedCopy, transactionStatus, ...(assertCurrent && { assertCurrent }) });
  return { reader, close };
}

/** The installed client's purchase service over the world's stores and `chain`. */
export function makePurchaseService(s, chain) {
  const coordinates = clientNamespace.createCoordinateStore({ db: s.w.db, now: s.clock.now });
  return { coordinates, service: clientNamespace.createPurchaseService({
    admission: { binding: s.w.binding, currentLocal: s.w.owner.currentLocal },
    db: s.w.db,
    store: purchaseStore,
    ops: s.w.ops,
    coordinates,
    chain,
    stopped: () => s.state.stopped,
    feeCeilingOs: clientNamespace.PAID_WRITE_FEE_CEILING_OS,
    now: s.clock.now,
    verifier: { verify: async () => { throw new Error('unused'); } },
    protocol: null,
    accounts: { walletOwner: s.w.accounts.walletOwner, listWallets: () => [{ address: s.wallet.address }] },
    challenges: createChallengeService({ db: s.w.db, origin: PUBLIC_ORIGIN, ttlSeconds: 60, now: s.clock.now }),
    purposes: PURPOSES,
    config: { publicOrigin: PUBLIC_ORIGIN, demAmountEncoding: 'os-string' },
  }) };
}

/** Completes the seeded purchase's terms as a prepared purchase saves them, with `extra` over them, and its approval's hash. Like every purchase of
 * the page it is an Agreement purchase with the native payment, whose transfer the client reads with observePurchaseTransfer. */
export function completeTerms(db, extra = {}) {
  const saved = JSON.parse(db.prepare("SELECT terms FROM operations WHERE id='purchase'").get().terms), protocol = { ...saved.protocol, profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
    nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment', sellerAgreementProjection: 'public-signed-create' };
  const terms = { ...saved, protocol, rail: 'demos-native:DEM',
    listing: { listingId: 'listing-1', version: 1, contentHash: 'a'.repeat(64) },
    domain: { network: NETWORK, rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: CHAIN }, ...extra };
  const termsHash = digest(terms);
  db.prepare("UPDATE operations SET terms=?, terms_hash=? WHERE id='purchase'").run(canonicalize(terms), termsHash);
  db.prepare("UPDATE approvals SET terms_hash=? WHERE operation_id='purchase'").run(termsHash);
}
