// Every input that the client's purchase service needs to prepare a purchase on testnet, without a network, a key or a seller. The
// opaque capabilities come from the installed client itself. What a preparation must never reach is a function that counts and throws.
import assert from 'node:assert/strict';
import { createDevnetNativeCommitmentCapability, createNativePaymentEvidenceConsumer, createSourceDemoSellerTransport, OperationError, PAID_WRITE_FEE_CEILING_OS } from '@kynesyslabs/dacs-client';
import { bindTp1Profile, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD as record, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { createListingVerifierDouble, supportedListing } from './listing-verifier.mjs';

const { createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } = await import(new URL('./wallet/devnet-native-transport.mjs', import.meta.resolve('@kynesyslabs/dacs-client')).href);

export const WALLET = '0x' + 'b'.repeat(64), SELLER = 'did:demos:agent:' + 'c'.repeat(64), PAYEE = '0x' + 'c'.repeat(64), SELLER_ORIGIN = 'https://seller.example.invalid';
export const LISTING = Object.freeze({ listingId: 'fixture-report', version: 1, seller: SELLER });
const AUTHORITY = 'TEST-RUN-admitted0', origin = 'https://buyer.example.invalid', HOUR = 3_600_000;
const local = Object.freeze({ endpoint: 'https://rpc.example.invalid/', transportAuthority: 'TEST-owner', connectionId: 'TEST-connection' });
const COUNTERS = ['binding', 'buyerAccess', 'verifier', 'identity', 'balance', 'fee', 'nonce', 'nativeWrites', 'nativeFetch', 'boundary', 'resolver', 'promptResolver', 'sourceClose'];
export const zeroCounts = () => Object.fromEntries(COUNTERS.map(name => [name, 0]));

/** The seller behind the fixture Listing. It delivers one text to everybody; `followsPurchase` makes the text depend on the purchase. */
export const createDeliveringSeller = ({ followsPurchase = false } = {}) => ({
  deliver: ({ purchaseId, agreementHash }) => followsPurchase ? `Report for ${purchaseId} under ${agreementHash}` : 'Fixture report',
});

const FAULTS = { balance: ['insufficient'], identity: ['mismatch'], listing: ['wrong-rail'], seller: ['absent'], source: ['unbranded'], nonce: ['malformed'],
  service: ['missing', 'invalid'], sellerEndpoint: ['supplied'], coordinateCheck: ['missing', 'failed'], commitment: ['anchored'] };

/** The testnet binding, from the approved record and a local authority that answers for it. */
async function bindTestnet(counts) {
  const profile = { id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion };
  const readAuthority = async scope => {
    counts.binding++;
    return { local: { ...scope.local }, chainIdentity: record.chainIdentity, provenance: 'test-only-independent-authority/v1', sessionId: scope.sessionId,
      participants: (scope.participants ?? []).map(claim => ({ claim, profile, modules: TESTNET_PROFILE_TP1.tuple })) };
  };
  return bindTp1Profile({ record, local, readAuthority });
}

/** A journal of the native transport that lives in this process only. A preparation writes nothing to it. */
function nativeJournal(counts) {
  const rows = new Map(), queues = new Map();
  return {
    get: async key => structuredClone(rows.get(key)), entries: async () => structuredClone([...rows]),
    async put(key, value) { counts.nativeWrites++; rows.set(key, structuredClone(value)); },
    async withWalletLock(key, work) {
      const before = queues.get(key) ?? Promise.resolve(), turn = Promise.withResolvers();
      queues.set(key, turn.promise);
      await before;
      try { return await work(); } finally { turn.resolve(); }
    },
    clear: () => rows.clear(),
  };
}

/**
 * The options of `buildPurchaseService` besides the store's own handles, as `{options, listing, chainState, counts, close()}`. `counts` is
 * the caller's own object from `zeroCounts()`. `faults` changes exactly one named fact each. `chainState` can be changed later: what the
 * chain answers, and `isAccessClosed`, with which the client refuses every call for this wallet.
 */
export async function createAdmittedPurchaseInputs({ clock, listingId, version, seller, counts, faults = {}, listingText = {}, purchaseLimits }) {
  for (const [name, value] of Object.entries(faults)) assert.ok(FAULTS[name]?.includes(value), `unknown fixture fault ${name}`);
  const now = () => clock.now(), stopped = () => false;
  const unexpected = (counter, label) => () => { counts[counter]++; throw Object.assign(Error(label), { code: 'unexpected_fixture_effect' }); };
  const binding = await bindTestnet(counts), journal = nativeJournal(counts);
  const boundary = Object.fromEntries(['holdFence', 'withOperation', 'signPass', 'dispatchPass', 'signAuthentication'].map(name => [name, unexpected('boundary', name)]));
  const source = createDevnetSettlementTransport({
    expected: { network: 'testnet', chainIdentity: record.chainIdentity, pinVersion: record.pinVersion, endpoint: local.endpoint, transportAuthority: local.transportAuthority },
    transportOwner: { getContext: () => ({ network: 'testnet', ...local }), acquireConnectionFence: unexpected('boundary', 'connection fence') },
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: AUTHORITY },
    journal, boundary, fetchImpl: unexpected('nativeFetch', 'native fetch'), now });
  let isOpen = true;
  async function close() {
    if (!isOpen) return;
    isOpen = false;
    counts.sourceClose++;
    journal.clear();
    await source.close();
  }
  try {
    const listing = supportedListing({ listingId, version, seller });
    Object.assign(listing.offering, listingText.offering);
    Object.assign(listing.seller, listingText.seller);
    if (faults.listing) listing.pipeline[2].parameters.rail = 'another:rail';
    if (faults.seller) delete listing.seller.publicEndpoint;
    const double = createListingVerifierDouble({ listing, payee: '0x' + seller.split(':').at(-1), coordinateCheck: faults.coordinateCheck });
    const verifier = { async verify(request) { counts.verifier++; return double.verify(request); } };

    const chainState = { balance: 10n ** 20n, fee: 1n, nonce: 7, identity: record.chainIdentity, isAccessClosed: false };
    if (faults.balance) chainState.balance = 0n;
    if (faults.nonce) chainState.nonce = 0.5;
    if (faults.identity) chainState.identity = 'f'.repeat(64);
    const reading = (counter, name) => async (...args) => {
      counts[counter]++;
      if (counter !== 'fee') assert.equal(args[0], WALLET);
      if (counter === 'balance') assert.equal(args[1]?.encoding, 'os-string');
      return typeof chainState[name] === 'function' ? chainState[name]() : chainState[name];
    };
    const chain = { network: 'testnet', pinnedIdentity: record.chainIdentity,
      async networkIdentity() { counts.identity++; return { identity: chainState.identity, mode: 'public-chain-read' }; },
      getAddressBalance: reading('balance', 'balance'), getTransactionFees: reading('fee', 'fee'), getAddressNonce: reading('nonce', 'nonce') };

    const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-admitted', binding,
      sessionPolicyFor() { counts.promptResolver++; return { expiresAt: now() + HOUR }; },
      delegatedCommandsFor() {
        counts.promptResolver++;
        return { endpoint: SELLER_ORIGIN, approval: { readBeginState: unexpected('resolver', 'begin state'), read: unexpected('resolver', 'approval read') } };
      },
      endpointProofFor: unexpected('resolver', 'endpoint proof'), effectBoundary: { signerFor: unexpected('boundary', 'request signer') } });
    const reader = { read: unexpected('resolver', 'seller artifact'), verify: unexpected('resolver', 'seller artifact') };
    const commitment = createDevnetNativeCommitmentCapability({ authority: AUTHORITY, binding, ...faults.commitment && { anchor: reader } });
    const dacsProtocol = {
      walletAgreement: { sourceCapability: faults.source ? { pins: source.pins } : source, network: 'testnet', rpcUrl: local.endpoint, journal, bridgeFor: unexpected('boundary', 'wallet bridge') },
      nativeSellerCommitment: commitment, nativeAgreementPayment: source,
      nativePaymentEvidence: createNativePaymentEvidenceConsumer({ rpcUrl: local.endpoint, sourceCapability: source, fetchImpl: unexpected('nativeFetch', 'evidence fetch'), now }),
      sellerTransport, ...faults.sellerEndpoint && { sellerEndpoint: unexpected('resolver', 'seller endpoint') },
    };
    const buyerAccess = { assertWallet(address) {
      counts.buyerAccess++;
      if (address !== WALLET || chainState.isAccessClosed) throw new OperationError('buyer_access_closed', 'this wallet has no access now');
    } };
    const options = {
      admission: { binding, currentLocal: () => ({ ...local }) }, wallet: WALLET, origin, stopped, chain, verifier,
      ...faults.service !== 'missing' && { service: Object.freeze({ kind: faults.service === 'invalid' ? 'unknown' : 'fixed-text' }) },
      config: { publicOrigin: origin, demAmountEncoding: 'os-string', ...purchaseLimits && { purchaseLimits } }, dacsProtocol, buyerAccess, clock, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS,
      receiptFeeCeilings: { payFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS, anchorFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS },
      buyerMandateCapOs: (2_500_000_000n + 2n * BigInt(PAID_WRITE_FEE_CEILING_OS)).toString(),
    };
    return { options, listing, chainState, counts, close };
  } catch (error) { await close(); throw error; }
}
