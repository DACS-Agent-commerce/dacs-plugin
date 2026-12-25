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
import { purchaseStore } from '../../src/store/database.mjs';
import { createChallengeService, PURPOSES } from '../../src/wallet/challenges.mjs';
import { createConfirmedCopyReader } from '../../src/wallet/signed-relay-admission.mjs';
import { PUBLIC_ORIGIN } from './relay-world.mjs';
import { payable, sendCreate } from './signed-relay-world.mjs';

export const CHAIN = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
export const NETWORK = TP1_APPROVED_IDENTITY_RECORD.network;
export const COPY_EVENT = 'payment_confirmed_copy';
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
 * The plugin's chain reader over the node double, with a copy reader of `{ db, wallet }` unless `confirmedCopy` names another
 * one or null. The transfer comes from the client's public reader, which has no signed copy, or with `useRealSource` from the
 * client's own purchase source over the world's wallet journal. `reads` replaces single reads.
 */
export async function buildChainReader(s, { useRealSource = false, confirmedCopy = createConfirmedCopyReader({ db: s.w.db, wallet: s.wallet.address }),
  assertCurrent, reads = () => ({}) } = {}) {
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
    chainReads: { ...chainReads, ...reads(chainReads) }, confirmedCopy, ...(assertCurrent && { assertCurrent }) });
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

/** Completes the seeded purchase's terms as a prepared purchase saves them, with `extra` over them, and its approval's hash. */
export function completeTerms(db, extra = {}) {
  const terms = { ...JSON.parse(db.prepare("SELECT terms FROM operations WHERE id='purchase'").get().terms), rail: 'demos-native:DEM',
    listing: { listingId: 'listing-1', version: 1, contentHash: 'a'.repeat(64) },
    domain: { network: NETWORK, rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: CHAIN }, ...extra };
  const termsHash = digest(terms);
  db.prepare("UPDATE operations SET terms=?, terms_hash=? WHERE id='purchase'").run(canonicalize(terms), termsHash);
  db.prepare("UPDATE approvals SET terms_hash=? WHERE operation_id='purchase'").run(termsHash);
}
