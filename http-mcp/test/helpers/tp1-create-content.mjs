import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { canonicalize, contentHash, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { TP1_APPROVED_IDENTITY_RECORD as record, TP1_PROFILE_ID, TP1_PROFILE_REVISION, TP1_BASE_REVISION } from '@kynesyslabs/dacs/wire';
import { fixtureIdentityBundle, fixtureListing, fixtureLocator } from '../fixtures/listings.mjs';
import { anchorRequest, memoryAnchorJournal, startAnchorFixture } from './dacs-storage-anchor-wallet-fixture.mjs';

export const now = 1793102400000;
export const profile = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion };

/** Repeatable Ed25519 parties for the wire vectors. */
export function party(seed) {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seed)]), format: 'der', type: 'pkcs8' });
  const raw = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  return { claim: `did:demos:agent:${raw}`, address: `0x${raw}`, raw, signBytes: (bytes) => sign(null, bytes, key) };
}

/** A signed Listing and a Start without any later-stage inputs. */
export function purchase(sameWireProfile, { title, listingId, verifiedListing } = {}) {
  const buyer = party(1), seller = party(2), wallet = buyer.address;
  const jobId = generateCanonicalJobId({ timestamp: now, entropy: Buffer.alloc(10, 0x11) });
  const listing = verifiedListing ? verifiedListing.listing : fixtureListing(seller, { now, title, listingId });
  const pin = verifiedListing ? verifiedListing.pin : { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const payload = { version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, seller: seller.claim, jobId, listingPin: pin,
    sessionPublicKey: party(3).raw, profile, notBefore: now - 30000, expiresAt: now + 3600000 };
  const rail = 'demos-native:DEM', network = record.network;
  const terms = { buyer: { accountId: 'acct_test', wallet }, seller: { claim: seller.claim, payee: seller.address },
    listing: { ...pin, anchor: { kind: 'storage-program', locator: fixtureLocator(jobId) } },
    network, rail, domain: { network, rail, mode: 'public-chain-read' }, price: { amount: '2.5', amountOs: '2500000000' },
    protocol: { jobId, agreementContext: 'context', sellerTransport: { delegation: true }, wireProfile: profile } };
  const expiresAt = new Date(now + 600000).toISOString();
  const view = { id: 'pur_test', terms, termsHash: sha256Hex(canonicalize(terms)), expiresAt };
  const start = { intent: { id: 'rec_aaaaaaaaaaaaaaaaaaaaaa', expiresAt }, wallet: { plannedNonce: 1 }, listing, delegation: { payload } };
  return { view, start, wallet, now, sdk: true, sameWireProfile, tp1IdentityRecord: record, paidWriteFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS };
}

/** The same purchase under a profile without the SDK, `devnet` or else the fixture one, with the identity its Start presents. */
export function offlinePurchase(portal, devnet = false) {
  const input = { ...purchase(), sdk: false }, { view, start } = input, { terms } = view, { jobId } = terms.protocol, buyer = party(1);
  const { chainIdentity, network } = record;
  terms.protocol = devnet ? { jobId, profile: portal.OFFLINE_PROFILE, transportBinding: { source: portal.DEVNET_SOURCE, network, chainIdentity } } : { jobId, profile: portal.FIXTURE_PROFILE };
  Object.assign(terms.domain, { mode: devnet ? 'public-chain-read' : 'simulated-fixture', chainIdentity });
  view.termsHash = sha256Hex(canonicalize(terms));
  const bundle = { ...fixtureIdentityBundle(buyer, now) };
  delete bundle.presentation;
  bundle.sessionNonce = sha256Hex(`dacs-chatgpt-plugin:${view.id}:${jobId}:${buyer.claim}:${now}`);
  return { ...input, start: { ...start, identity: { bundle }, agreement: { generatedAt: now }, delegation: null } };
}

/** Capture the entire approval content, including the wallet's debit, before declining. */
export async function captureWalletDebit(t, networkFee) {
  const { startHarness } = await import('./harness.mjs');
  const { createSdkWalletSession } = await import('../../public/portal/embedded-wallet/sdk-provider.mjs');
  globalThis.window ??= globalThis;
  globalThis.document ??= { baseURI: 'http://127.0.0.1/portal/assets/embedded-wallet/', currentScript: null };
  globalThis.location ??= new URL(globalThis.document.baseURI);
  const { Demos, Identities, validateMnemonic } = await import('../../public/portal/embedded-wallet/demos-runtime.mjs');
  const chain = await startAnchorFixture({ networkFee, rpcFee: 2 });
  const h = await startHarness({ chain, env: { DACS_EMBEDDED_WALLET_WRITES: 'simulated-loopback' } });
  t.after(() => h.close());
  const network = h.config.chain.network;
  let content;
  const session = createSdkWalletSession({ DemosCtor: Demos, IdentitiesCtor: Identities, validateMnemonic, anchorJournal: memoryAnchorJournal(),
    transactionTransport: { profile: 'simulated-loopback', network, rpcUrl: `${h.origin}/portal/api/wallet-rpc` },
    approve: async (request) => { content = structuredClone(request.content); return false; } });
  t.after(() => session.lock());
  const account = await session.create();
  const answer = await session.request({ method: 'sendTransaction', params: [anchorRequest(account.address, network, { artifactKind: 'Agreement' })] });
  if (!content?.debit) throw new Error(answer.error?.message ?? 'no debit shown');
  return content;
}

/** Replace only the write scope and Agreement bytes in the approval content. */
export function tp1CreateContent(intent, plan, content) {
  return { ...content, kind: 'devnet-agreement-storage-create', network: record.network, chainIdentity: record.chainIdentity,
    jobId: intent.job, logicalAddress: `dacs3:agreement:${intent.job}`, owner: intent.buyer, wallet: intent.wallet,
    nonce: intent.writes[0].nonce, contentHash: plan.agreementHash, exactStorageBytes: canonicalize(plan.draft) };
}
