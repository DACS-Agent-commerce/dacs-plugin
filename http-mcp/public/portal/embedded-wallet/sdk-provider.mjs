// Embedded (extension-free) Demos wallet session over the real Demos SDK.
// EXPERIMENTAL and default-off; not security reviewed and not checked against
// live hosts.
//
// Contract (docs/EMBEDDED-WALLET-SDK.md):
//  - DemosCtor is the upstream @kynesyslabs/demosdk 4.0.35 `Demos` class (the
//    browser build is ./demos-runtime.mjs). Its local wallet primitives are
//    used for every session: newMnemonic, connectWallet(…, {algorithm:"ed25519"}),
//    getAddress, signMessage, disconnect. Creating, importing and signing
//    messages never contact a node.
//  - validateMnemonic must be the SDK's own check (demos-runtime.mjs exports
//    it). connectWallet treats a string that fails it as a BIP-39 passphrase
//    and silently derives a different identity, so import refuses such input
//    and fails closed when no validator was injected.
//  - request() answers the existing provider envelope {success, data, error}.
//    It never returns the mnemonic or key material. exportMnemonicForUser is a
//    separate local UI-only function and is not reachable through request().
//  - Writes (sendTransaction for a native DEM send or the storage-program
//    create that publishes a signed DACS listing, addGithubIdentity,
//    addTwitterIdentity, removeWeb2Identity) exist only with a valid
//    transactionTransport {profile:"simulated-loopback", rpcUrl, network,
//    resolveGithubUser?}. The SDK's only network seam is the rpc_url set by its
//    public connect(rpc_url); every node call then goes there through the SDK's
//    own axios. rpcUrl is the server's same-origin relay to a loopback chain
//    fixture (src/portal/wallet-rpc.mjs). Without a transport every write
//    answers not_configured; with any other transport, unsupported.
//  - The explicit testnet transport {profile:"testnet-held", network} is HELD
//    behind its security and live gates: it labels the
//    session with the configured network, and every write answers
//    held_for_review before any node call. No configuration un-holds it.
//  - Each write: read-only preparation (connect, node fee/nonce or the
//    identity facts the SDK reads), then one deliberate approval of the exact
//    content, then SDK sign, SDK confirm (node validation, nothing executed),
//    then exactly one SDK broadcast. Once broadcast has started the result is
//    success or outcome_unknown, never retried here. A
//    wallet result is not settlement, publication or identity proof: the
//    server decides from its own chain readback.
//  - A native DEM send shows its complete debit before approval (seller
//    amount, the SDK's fixed 1 DEM gas edit, the node-reported fees, total),
//    then refuses to send unless the signed transaction and the node's
//    confirmation carry exactly that: the four SDK edits (amount debit, payee
//    credit, gas debit, nonce), those fees, no additional fee or custom charge.
//  - The testnet transport {profile:"testnet-tp1", network, chainIdentity,
//    pinVersion, rpcUrl, bindingUrl, authorityUrl} is pinned (./tp1-pin.mjs):
//    an announcement that differs from the browser's record copy gives a
//    refused session that answers every request but connect with its tp1_*
//    code. An approved one reads the unsigned authority route before every
//    signature and relay call. Effect signatures are committed before dispatch.
//    Login and link skip recording. Listing and identity writes stay held.
//  - Network: the session's only network is its transport (the simulated
//    relay, the pinned testnet, or the held testnet label).
//  - Separately declared dacs-storage-anchor-create requests are offline-only:
//    literal loopback relay, synthetic fixture identity, exact SDK signed-scope
//    and CF-1 envelope hashes, independent owner, immutable CREATE, full debit,
//    and an injected atomic journal. Both journal stages keep the approved
//    debit as six OS strings. Signed network fields label fixture scope;
//    they are not authenticated real-chain identity or finality. Production
//    durable journaling, arbitrary normative receipt hashes and purchase/adapter
//    integration remain held. Existing Listing validation is unchanged.

import { txSignatureText } from './tx-signature.mjs';
import { RELAY_ACCESS_HEADER, TP1_EVIDENCE_MODE, TP1_TRANSPORT_PROFILE, Tp1PinError, createTp1Pin, readTp1Transport } from './tp1-pin.mjs';
import { canonicalValue, sha256Hex as sha256HexOfText, utf8Length } from './canonical-value.mjs';
import {
  AGREEMENT_CREATE_JOURNAL_MAX_BYTES, AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES,
  AGREEMENT_CREATE_RELAY_BROADCAST_HEADROOM_BYTES, AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES,
} from '../agreement-create-limits.mjs';
import { createLeaseRecords, HELD_UNTIL } from './lease-records.mjs';
import { createInnerSigner } from './inner-signer.mjs';
import { createSessionBoundary, connectionDigest } from './session-boundary.mjs';
import { createStopStateReader } from './stop-state.mjs';
import { EffectBoundaryRefusal, refuse } from './wallet-fence.mjs';
import { boundedJson } from './bounded-http.mjs';
import { TP1_IDENTITY_RECORD } from '../tp1-identity-record.mjs';
import { EmbeddedWalletError, SAVED_CAUSES, boundaryAnswer, broadcastTaken, confirmationClass, knownRefusal } from './outcome-classes.mjs';
import { authHeaders, installEffectTransport } from './effect-transport.mjs';
import { createRpcAuthClock } from './rpc-auth-clock.mjs';

const ADDRESS = /^0x[0-9a-f]{64}$/;
const SIGNATURE_HEX = /^(0x)?[0-9a-f]{128}$/;
// Binding phases with RPC authentication (testnet-tp1 adds its broadcast claim), and the members every relay answer repeats. Its observation times differ.
const AUTHENTICATED_PHASES = Object.freeze({ source: ['bind', 'signature'], tp1: ['bind', 'signature', 'broadcast'] });
const sameBinding = (a, b) => ['network', 'chainIdentity', 'bindingId', 'endpoint', 'transportAuthority', 'connectionId'].every((k) => a?.[k] === b?.[k]);
const HASH = /^[0-9a-f]{64}$/;
const TX_HASH_MESSAGE = /^(0x)?[0-9a-f]{64}$/i;
const TX_DOMAIN_PREFIX = 'demos-tx:v1:';
const RANDOM_ID = /^[A-Za-z0-9_-]{22}$/;
const ACCOUNT_ID = /^acct_[A-Za-z0-9_-]{16}$/;
const PURCHASE_ID = /^pur_[A-Za-z0-9_-]{16}$/;
const SELLER_CLAIM_PREFIX = 'did:demos:agent:';
const SESSION_BEGIN_PREFIX = 'dacs-session-begin:v1:';
const SESSION_BEGIN_KEYS = Object.freeze(['buyer', 'expiresAt', 'jobId', 'listingPin', 'requestId', 'scopeHash', 'seller']);
const SESSION_BEGIN_LISTING_KEYS = Object.freeze(['contentHash', 'listingId', 'version']);
const SESSION_BEGIN_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SESSION_BEGIN_JOB_ID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const SESSION_BEGIN_LISTING_ID = /^(?!\.+$)[A-Za-z0-9._~-]{1,128}$/;
const SESSION_BEGIN_DID = new RegExp(`^${SELLER_CLAIM_PREFIX}[0-9a-f]{64}$`);
// A challenge's `binding` lists each field in the order the server sorts them,
// with the form of its value: a pattern, or a function that writes the only
// value allowed from the message's other fields.

// The Agreement record claim of agreement-create-routes.mjs.
const AGREEMENT_CLAIM = Object.freeze({
  purpose: 'agreement-create-claim',
  statement: "Claim this purchase's one Agreement record request with this wallet. This signature sends nothing by itself; your wallet will ask separately before any transaction is sent.",
  binding: Object.freeze([
    ['account', ACCOUNT_ID],
    ['agreement-hash', HASH],
    ['delivery', RANDOM_ID],
    ['delivery-expires', /^[1-9]\d{12}$/],
    ['operation', PURCHASE_ID],
    ['request-hash', HASH],
    ['start', RANDOM_ID],
    ['terms-hash', HASH],
  ]),
});
// The purchase approval of the DACS client (approvalBinding in its
// purchases.mjs). The client refuses a price above Number.MAX_SAFE_INTEGER OS.
// The network and chain come from the browser's own testnet record.
const purchaseApproval = (dacsFields) => Object.freeze({
  purpose: 'approve-purchase',
  statement: 'Approve exactly this DEM testnet purchase. Your wallet will ask separately before any transaction is sent.',
  binding: Object.freeze([
    ['account', ACCOUNT_ID],
    ['amount', ({ 'amount-os': os }) => Number.isSafeInteger(Number(os)) && `${formatDem(BigInt(os))} DEM`],
    ['amount-os', /^[1-9]\d*$/],
    ['commitment', HASH],
    ...dacsFields,
    ['listing', /^(?!\.+@)[A-Za-z0-9._~-]{1,128}@v[1-9]\d{0,15}$/],
    ['listing-hash', HASH],
    ['network', () => TP1_IDENTITY_RECORD.network],
    ['network-identity', () => `genesis ${TP1_IDENTITY_RECORD.chainIdentity}`],
    ['operation', PURCHASE_ID],
    ['payee', ({ seller }) => `0x${seller.slice(SELLER_CLAIM_PREFIX.length)}`],
    ['rail', () => 'demos-native:DEM'],
    ['seller', new RegExp(`^${SELLER_CLAIM_PREFIX}[0-9a-f]{64}$`)],
    ['terms-hash', HASH],
  ]),
});
// A DACS purchase's approval has all four dacs-* fields; any other has none.
const PORTAL_CHALLENGES = Object.freeze([AGREEMENT_CLAIM, purchaseApproval([]), purchaseApproval([
  ['dacs-agreement', HASH],
  ['dacs-commitment', HASH],
  ['dacs-commitment-signer', ({ seller }) => seller],
  ['dacs-job', /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/],
])]);
const HANDLE = /^[A-Za-z0-9_-]{1,39}$/;
const OS_STRING = /^(0|[1-9][0-9]*)$/;
const IDENTITY_WRITES = ['addGithubIdentity', 'addTwitterIdentity', 'addDiscordIdentity', 'addTelegramIdentity', 'removeWeb2Identity', 'inferWeb2Identity', 'inferXmIdentity', 'removeXmIdentity'];
const TRANSACTION_METHODS = ['sendTransaction', 'signTransaction', 'pay', 'transfer', 'broadcast', 'confirm'];
// Writes this wallet performs when a valid transport is configured.
const WRITES = ['sendTransaction', 'addGithubIdentity', 'addTwitterIdentity', 'removeWeb2Identity'];
// Existing server payloads. The offline SR-2 kind is separately declared and
// requires an explicit lane journal; it is never inferred from storage data.
const TRANSACTION_KINDS = ['native-send', 'storage-program-create'];
export const DACS_STORAGE_ANCHOR_KIND = 'dacs-storage-anchor-create';
export const DACS_STORAGE_ANCHOR_CHAIN_IDENTITY = '834375ad6381d9eedbaea18bfe841416fe680e00fa74b09ab711fde45d08e8e2';
const OS_PER_DEM = 1_000_000_000n;
const STORAGE_ADDRESS = /^stor-[0-9a-f]{40}$/;
const PROGRAM_NAME = /^dacs1-[A-Za-z0-9_-]{1,1024}$/;
// buildStorageProgramCreatePayload (src/dacs/wallet-transactions.mjs) fields.
const STORAGE_CREATE_FIELDS = ['acl', 'data', 'encoding', 'metadata', 'operation', 'programName', 'salt', 'storageAddress', 'storageLocation'];
// SDK 4.0.35 STORAGE_PROGRAM_CONSTANTS.PRICING_CHUNK_BYTES / FEE_PER_CHUNK and
// the fixed GCRGeneration gas edit (gasAmount = 1 DEM) on non-identity txs.
const STORAGE_CHUNK_BYTES = 10240;
const SDK_GAS_OS = OS_PER_DEM;
// A network binding call is a small same-origin JSON exchange. It is cut at
// this deadline, and its reply is read only up to this many bytes. The deadline
// covers one chain read at the longest limit the server allows (60 s) plus
// margin. One binding call can make several chain reads in a row, each with its
// own limit, so a slow but working server can still take longer than this
// deadline and be cut. The cut ends the wait only: the server
// may still have acted on a call that was cut, and a lease granted by a cut
// `signature` call is never learned by the wallet, so the wallet does not
// release it.
const BINDING_DEADLINE_MS = 70_000;
const BINDING_MAX_BYTES = 262_144;
// How much of the node's refusal text a confirm_rejected message carries.
const CONFIRM_REASON_MAX_CHARS = 200;
// SDK 4.0.35 Identities.formats.web2 prefixes for the two supported contexts.
const PROOF_PREFIXES = {
  github: ['https://gist.github.com', 'https://raw.githubusercontent.com', 'https://gist.githubusercontent.com'],
  twitter: ['https://x.com', 'https://twitter.com'],
};

export const EMBEDDED_NETWORK = 'unconfigured';
export const EMBEDDED_EVIDENCE_MODE = 'local-key-only';
export const TRANSPORT_PROFILE = 'simulated-loopback';
export const TRANSPORT_EVIDENCE_MODE = 'simulated-fixture';
export const HELD_TRANSPORT_PROFILE = 'testnet-held';
export const HELD_EVIDENCE_MODE = 'testnet-held-no-writes';
export const DEVNET_NATIVE_TRANSPORT_PROFILE = 'devnet-native';
export const DEVNET_AGREEMENT_TRANSPORT_PROFILE = 'devnet-agreement';
export const DEVNET_AGREEMENT_STORAGE_KIND = 'devnet-agreement-storage-create';
export const DEVNET_SETTLEMENT_STORAGE_KIND = 'devnet-settlement-evidence-storage-create';
export const DEVNET_SETTLEMENT_POLICY = 'dacs-native-settlement-publication/v1';
export const DEVNET_DELIVERY_STORAGE_KIND = 'devnet-deliverable-storage-create';
export const DEVNET_DELIVERY_POLICY = 'dacs-native-delivery-publication/v1';
export const DEVNET_DEMO_STORAGE_KIND = 'devnet-demo-artifact-storage-create';
export const DEVNET_DEMO_ARTIFACT_POLICY = 'dacs-devnet-demo-artifacts/v1';
export const DEVNET_DEMO_ARTIFACT_TYPES = Object.freeze(['CompositeVerificationRecord', 'Deliverable', 'FinalityCommitmentRecord', 'Listing']);
export const DEVNET_NATIVE_EVIDENCE_MODE = 'explicit-pinned-transport-single-node';
export const HELD_GATES = Object.freeze(['external-security-review', 'live-wallet-compatibility', 'testnet-network-identity', 'human-approval']);
const HELD_MESSAGE = 'Testnet writes are held. The external security review is on hold. Live gates are not met. Nothing was signed or sent.';
const EVIDENCE_LABEL = 'SIMULATED loopback fixture (not Demos testnet; no real funds)';
const SENDING_NOTE = 'Signed in this page, validated by the node, then broadcast exactly once. Never retried automatically; the server confirms the result from its own chain readback.';

export { EmbeddedWalletError };

function ok(data) {
  return { success: true, data, error: null };
}

function fail(code, message) {
  return { success: false, data: null, error: { code, message } };
}

// SDK-generated mnemonics are lowercase words joined by single spaces, and
// connectWallet hashes the exact string, so import uses that same form.
function normalizeMnemonic(value) {
  if (typeof value !== 'string') throw new EmbeddedWalletError('invalid_mnemonic', 'recovery phrase must be text');
  return value.normalize('NFKD').trim().toLowerCase().split(/\s+/).join(' ');
}

// The transport is honoured only in its exact documented shape; its members
// are read once here and never invoked unless the shape matches. A held
// testnet transport carries only its network label: it has no rpcUrl and
// never reaches a node. A testnet-tp1 announcement is never dropped: it is
// read as an approved or a refused transport (readTp1Transport).
function readTransport(candidate) {
  if (candidate === null || typeof candidate !== 'object') return null;
  if (candidate.profile === TP1_TRANSPORT_PROFILE) return readTp1Transport(candidate, globalThis.location?.origin, DACS_STORAGE_ANCHOR_CHAIN_IDENTITY);
  const { profile, rpcUrl, network, resolveGithubUser } = candidate;
  if (typeof network !== 'string' || !network) return null;
  if (profile === HELD_TRANSPORT_PROFILE) return Object.freeze({ held: true, network });
  if (profile === DEVNET_NATIVE_TRANSPORT_PROFILE || profile === DEVNET_AGREEMENT_TRANSPORT_PROFILE) {
    const agreement=profile===DEVNET_AGREEMENT_TRANSPORT_PROFILE;
    const settlement=agreement && candidate.settlementPublication !== undefined;
    const delivery=settlement && candidate.deliveryPublication !== undefined;
    const demo=delivery && candidate.demoArtifactPublication !== undefined;
    const expectedKeys=agreement ? ['bindingUrl',...(delivery?['deliveryPublication']:[]),...(demo?['demoArtifactPublication']:[]),'network','profile','rpcUrl',...(settlement?['settlementPublication']:[]),'transportBinding'].sort().join(',') : 'bindingUrl,network,profile,rpcUrl';
    if (Object.keys(candidate).sort().join(',') !== expectedKeys || typeof candidate.bindingUrl !== 'string') return null;
    try {
      const rpc=new URL(rpcUrl), binding=new URL(candidate.bindingUrl);
      if (!globalThis.location?.origin || rpc.origin !== globalThis.location.origin || binding.origin !== rpc.origin
        || !['http:','https:'].includes(rpc.protocol) || rpc.username || rpc.password || rpc.search || rpc.hash || binding.username || binding.password || binding.search || binding.hash
        || rpc.pathname !== '/portal/api/devnet-native-wallet-rpc' || binding.pathname !== '/portal/api/devnet-native-wallet-binding') return null;
      const bindingKeys=['source','bindingVersion','bindingId','network','chainIdentity','pinVersion','endpoint','transportAuthority',...(settlement?['settlementPublication']:[]),...(delivery?['deliveryPublication']:[]),...(demo?['demoArtifactPublication']:[])];
      if(agreement && (!hasKeys(candidate.transportBinding,bindingKeys) || candidate.transportBinding.source !== 'devnet-agreement-transport/v1' || candidate.transportBinding.bindingVersion !== 'dacs-demos-network-binding/v1' || candidate.transportBinding.network !== network || !HASH.test(candidate.transportBinding.bindingId) || !HASH.test(candidate.transportBinding.chainIdentity) || new URL(candidate.transportBinding.endpoint).protocol !== 'https:')) return null;
      if(settlement && (!hasKeys(candidate.settlementPublication,['policy','artifactKind','phase','railId','phaseIndex','authority']) || candidate.settlementPublication.policy!==DEVNET_SETTLEMENT_POLICY || candidate.settlementPublication.artifactKind!=='SettlementEvidence' || candidate.settlementPublication.phase!=='pay-dem' || candidate.settlementPublication.railId!=='demos-native:DEM' || candidate.settlementPublication.phaseIndex!==2 || typeof candidate.settlementPublication.authority!=='string' || !candidate.settlementPublication.authority.startsWith('TEST-') || anchorJson(candidate.transportBinding.settlementPublication)!==anchorJson(candidate.settlementPublication))) return null;
      if(delivery && (!hasKeys(candidate.deliveryPublication,['policy','artifactKind','phase','phaseIndex','authority']) || candidate.deliveryPublication.policy!==DEVNET_DELIVERY_POLICY || candidate.deliveryPublication.artifactKind!=='Deliverable' || candidate.deliveryPublication.phase!=='deliver-storage-program' || !Number.isSafeInteger(candidate.deliveryPublication.phaseIndex) || candidate.deliveryPublication.phaseIndex<0 || typeof candidate.deliveryPublication.authority!=='string' || !candidate.deliveryPublication.authority.startsWith('TEST-') || anchorJson(candidate.transportBinding.deliveryPublication)!==anchorJson(candidate.deliveryPublication))) return null;
      if(demo && (!hasKeys(candidate.demoArtifactPublication,['policy','artifactKinds','authority']) || candidate.demoArtifactPublication.policy!==DEVNET_DEMO_ARTIFACT_POLICY || ![DEVNET_DEMO_ARTIFACT_TYPES,[...DEVNET_DEMO_ARTIFACT_TYPES,'SettlementEvidence']].some(kinds=>anchorJson(candidate.demoArtifactPublication.artifactKinds)===anchorJson(kinds)) || typeof candidate.demoArtifactPublication.authority!=='string' || !/^TEST-RUN-[A-Za-z0-9._-]{8,80}$/.test(candidate.demoArtifactPublication.authority) || anchorJson(candidate.transportBinding.demoArtifactPublication)!==anchorJson(candidate.demoArtifactPublication))) return null;
      return Object.freeze({ held:false,devnetNative:true,devnetAgreement:agreement,devnetSettlement:settlement,devnetDelivery:delivery,devnetDemo:demo,rpcUrl:rpc.href,bindingUrl:binding.href,network,...(agreement?{transportBinding:JSON.parse(JSON.stringify(candidate.transportBinding)),...(settlement?{settlementPublication:JSON.parse(JSON.stringify(candidate.settlementPublication))}:{}),...(delivery?{deliveryPublication:JSON.parse(JSON.stringify(candidate.deliveryPublication))}:{}),...(demo?{demoArtifactPublication:JSON.parse(JSON.stringify(candidate.demoArtifactPublication))}:{})}:{}) });
    } catch { return null; }
  }
  if (profile !== TRANSPORT_PROFILE || typeof rpcUrl !== 'string') return null;
  let url;
  try {
    url = new URL(rpcUrl);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return null;
  return Object.freeze({ held: false, rpcUrl, network, resolveGithubUser: typeof resolveGithubUser === 'function' ? resolveGithubUser : null });
}

// Actual same-origin server capability descriptor, not approval/verification
// supplied by the model. Every signature/send still consumes fresh server
// network-binder fences and the normal exact wallet debit approval.
export function createDevnetNativeWalletTransport(profile) {
  const candidate={ profile:profile?.profile,network:profile?.network,rpcUrl:profile?.rpcUrl,bindingUrl:profile?.bindingUrl };
  if(!readTransport(candidate)?.devnetNative) throw new EmbeddedWalletError('held_for_review','no same-origin native source capability is available');
  return Object.freeze(candidate);
}

// Wire amount (post-fork OS string or pre-fork DEM number) -> OS bigint.
function wireToOs(value) {
  if (typeof value === 'string' && OS_STRING.test(value)) return BigInt(value);
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value) * OS_PER_DEM;
  return null;
}

function formatDem(os) {
  const whole = os / OS_PER_DEM;
  const frac = (os % OS_PER_DEM).toString().padStart(9, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

const sameAddress = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase().replace(/^0x/, '') === b.toLowerCase().replace(/^0x/, '');

// The native-send payload the server hands over (src/dacs/wallet-transactions.mjs
// buildNativeTransferPayload). Only that exact shape is accepted.
function nativeSendPlan(tx, address) {
  const content = tx?.content;
  const op = Array.isArray(content?.data) && content.data.length === 2 && content.data[0] === 'native' ? content.data[1] : null;
  if (!content || content.type !== 'native' || !op || op.nativeOperation !== 'send' || !Array.isArray(op.args) || op.args.length !== 2) {
    throw new EmbeddedWalletError('invalid_params', 'sendTransaction expects params: [native DEM send transaction]');
  }
  const [argTo, argAmount] = op.args;
  const amountOs = wireToOs(argAmount);
  if (typeof content.to !== 'string' || !ADDRESS.test(content.to.toLowerCase()) || !sameAddress(argTo, content.to) || amountOs === null || amountOs <= 0n
    || wireToOs(content.amount) !== amountOs || !Number.isSafeInteger(content.nonce) || content.nonce < 1) {
    throw new EmbeddedWalletError('invalid_params', 'the transaction recipient, amount or nonce is malformed');
  }
  if (!sameAddress(content.from, address)) throw new EmbeddedWalletError('wrong_wallet', 'this transaction is for a different wallet');
  return { to: content.to.toLowerCase(), amountOs, nonce: content.nonce, data: JSON.stringify(content.data) };
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (value, max = 200) => (typeof value === 'string' ? value.slice(0, max) : typeof value === 'number' ? String(value) : '(missing)');

// Signed wire amount -> OS bigint, by the signed content's own form: after the
// denomination fork every amount and fee is a decimal OS string, before it a
// whole-DEM number. Anything else is unreadable (null).
function osOf(value, postFork) {
  if (postFork) return typeof value === 'string' && OS_STRING.test(value) ? BigInt(value) : null;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) * OS_PER_DEM : null;
}

// Everything a signed native send commits to debiting from this wallet. SDK
// 4.0.35 Demos.sign writes the node's getNetworkParameters networkFee/rpcFee
// into transaction_fee as whole DEM (additional_fee 0); any other fee value
// cannot be shown exactly before signing and is refused (null). A well-formed
// positive additionalFee throws the specific wallet-version refusal.
function nativeDebit(plan, fee) {
  const feeOs = (value) => (Number.isSafeInteger(value) && value >= 0 ? BigInt(value) * OS_PER_DEM : null);
  const networkFeeOs = feeOs(fee.networkFee);
  const rpcFeeOs = feeOs(fee.rpcFee);
  if (Number.isSafeInteger(fee.additionalFee) && fee.additionalFee > 0) throw new EmbeddedWalletError('unsupported_node_fee', 'The node requires an additional transaction fee that this wallet version cannot sign. A compatible wallet version is required before continuing; nothing was signed.');
  if (networkFeeOs === null || rpcFeeOs === null || (Object.hasOwn(fee, 'additionalFee') && fee.additionalFee !== 0)) return null;
  return { amountOs: plan.amountOs, gasOs: SDK_GAS_OS, networkFeeOs, rpcFeeOs, additionalFeeOs: 0n, totalOs: plan.amountOs + SDK_GAS_OS + networkFeeOs + rpcFeeOs };
}

// The limit covers gas and the node's fees of one write, not the storage it pays for. The portal's intent modules hold the same
// rule in readFeeLimit; they are served only with the one-approval switch on, so the wallet reads the limit itself.
const readFeeLimit = (value) => (typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value) ? BigInt(value) : null);
const feesOf = (d) => d.gasOs + d.networkFeeOs + d.rpcFeeOs + d.additionalFeeOs;
function keepFeeLimit(debit, feeLimitOs) {
  if (feesOf(debit) > feeLimitOs) {
    throw Object.assign(new EmbeddedWalletError('fee_limit_exceeded', 'the gas and fees are above the limit of this write; nothing was signed'),
      { data: { feesOs: feesOf(debit).toString(), feeLimitOs: feeLimitOs.toString() } });
  }
}

const debitView = (d) => ({
  sellerAmountDem: formatDem(d.amountOs),
  sdkGasDem: formatDem(d.gasOs),
  networkFeeDem: formatDem(d.networkFeeOs),
  rpcFeeDem: formatDem(d.rpcFeeOs),
  additionalFeeDem: formatDem(d.additionalFeeOs),
  totalDem: formatDem(d.totalOs),
  totalOs: d.totalOs.toString(),
  note: 'Everything this transaction commits to taking from this wallet: the seller amount, the SDK gas edit and the node fees. The wallet does not send if the signed or node-confirmed transaction differs.',
});

const FEE_KEYS = JSON.stringify(['additional_fee', 'network_fee', 'rpc_address', 'rpc_fee']);
function feesMatch(fees, debit, postFork) {
  return isPlainObject(fees) && JSON.stringify(Object.keys(fees).sort()) === FEE_KEYS
    && osOf(fees.network_fee, postFork) === debit.networkFeeOs && osOf(fees.rpc_fee, postFork) === debit.rpcFeeOs
    && osOf(fees.additional_fee, postFork) === debit.additionalFeeOs;
}

// SDK 4.0.35 GCRGeneration for a native send, in order: the amount debit from
// this wallet, the payee credit, the fixed gas debit (gasAmount 1 DEM) and the
// nonce increment, each exactly {type, operation, isRollback, account, txhash,
// amount}. Any other or extra edit is refused.
const EDIT_KEYS = JSON.stringify(['account', 'amount', 'isRollback', 'operation', 'txhash', 'type']);
function nativeEditsMatch(edits, plan, address, postFork) {
  const expected = [
    ['balance', 'remove', address, plan.amountOs],
    ['balance', 'add', plan.to, plan.amountOs],
    ['balance', 'remove', address, SDK_GAS_OS],
    ['nonce', 'add', address, null],
  ];
  return Array.isArray(edits) && edits.length === expected.length && edits.every((edit, i) => {
    const [type, operation, account, os] = expected[i];
    return isPlainObject(edit) && JSON.stringify(Object.keys(edit).sort()) === EDIT_KEYS
      && edit.type === type && edit.operation === operation && edit.isRollback === false && typeof edit.txhash === 'string'
      && sameAddress(edit.account, account) && (os === null ? edit.amount === 1 : osOf(edit.amount, postFork) === os);
  });
}

// The node's confirmation of the signed native send must keep everything that
// moves funds: nonce, parties, amount, data, the exact edit set and the
// approved fees. A post-fork node may fill only transaction_fee.rpc_address
// (its own key; it routes the rpc fee and adds no debit) and may project
// content.amount as an OS number (as the pinned DACS pay-DEM rail accepts; the
// data args still bind the exact amount). A node fee view (gas_operation.fees)
// must equal the approved fees; custom charges are refused.
function confirmationMatches(validity, plan, debit, address, postFork) {
  const data = validity?.response?.data;
  const c = data?.transaction?.content;
  if (!isPlainObject(c) || data.custom_charges != null || c.custom_charges != null) return false;
  const amountOs = postFork && Number.isSafeInteger(c.amount) && c.amount >= 0 ? BigInt(c.amount) : osOf(c.amount, postFork);
  if (c.type !== 'native' || c.nonce !== plan.nonce || !sameAddress(c.from, address) || !sameAddress(c.from_ed25519_address, address)
    || !sameAddress(c.to, plan.to) || amountOs !== plan.amountOs || JSON.stringify(c.data) !== plan.data
    || !nativeEditsMatch(c.gcr_edits, plan, address, postFork)) return false;
  const rpcAddress = c.transaction_fee?.rpc_address;
  if (!feesMatch(c.transaction_fee, debit, postFork) || !(rpcAddress === null || (typeof rpcAddress === 'string' && ADDRESS.test(rpcAddress.toLowerCase())))) return false;
  if (data.gas_operation == null) return true;
  const g = data.gas_operation.fees;
  return isPlainObject(g) && osOf(g.network_fee, postFork) === debit.networkFeeOs && osOf(g.rpc_fee, postFork) === debit.rpcFeeOs
    && osOf(g.additional_fee, postFork) === debit.additionalFeeOs;
}

const purposes = new Set(['identity-presentation', 'delegation', 'agreement', 'approval', 'create-claim', 'completion']);
// The messages of a purchase Start: with `effect.again` a kept one may also follow a send that has no saved answer.
const startPurposes = new Set(['identity-presentation', 'delegation', 'agreement']);
const nonempty = (text) => typeof text === 'string' && text.length > 0;
function messageEffect(effect, pinVersion) {
  // A step-by-step readiness check carries neither an approved revision nor a submission.
  if (!effect || (typeof effect.approvalRefresh === 'function' && effect.approvalRevision === undefined && effect.submit === undefined)) {
    throw new EmbeddedWalletError('tp1_effect_context_required', 'This signature needs an approved operation.');
  }
  const { operationId, approvalRevision, purpose, approval, approvalRefresh, submit } = effect;
  if (!nonempty(operationId) || !nonempty(approvalRevision) || approvalRevision.length > 128 || !purposes.has(purpose)
    || typeof approval !== 'function' || typeof submit !== 'function'
    || ((purpose === 'approval' || approvalRefresh !== undefined) && typeof approvalRefresh !== 'function')) {
    throw new EmbeddedWalletError('invalid_params', 'Invalid message approval.');
  }
  return { identity: { operationId, approvalRevision, pinVersion }, purpose, approval, approvalRefresh, submit };
}

function effectLane(params) {
  const lane = params?.[0]?.lane;
  try {
    const tuple = JSON.parse(lane), [kind, id, key, hash] = tuple;
    if (Array.isArray(params) && params.length === 1 && JSON.stringify(tuple) === lane && nonempty(id)
      && ((kind === 'msg' && tuple.length === 4 && purposes.has(key) && typeof hash === 'string' && HASH.test(hash))
        || (kind === 'create' && tuple.length === 2) || (kind === 'pay' && tuple.length === 3 && Number.isSafeInteger(key) && key >= 0))) return lane;
  } catch { /* Invalid lane. */ }
  throw new EmbeddedWalletError('invalid_params', 'Invalid wallet lane.');
}

// One consumed transaction per lane: a payment by its nonce, an Agreement CREATE by its operation.
function transactionLane(operationId, plan) {
  return JSON.stringify(plan.kind === DEVNET_AGREEMENT_STORAGE_KIND ? ['create', operationId] : ['pay', operationId, plan.nonce]);
}

function broadcastUnknown(hash, nonce, cause) {
  return Object.assign(new EmbeddedWalletError('outcome_unknown', 'the broadcast may or may not have reached the node. It is not retried; the server checks the chain for this transaction'), { data: { hash, nonce }, cause });
}

// What a failed send answers. Once the broadcast started, only the broadcast's own answer, which names the
// transaction, stands; any other failure leaves the outcome unknown. `attempt` is written by runTransaction.
// When the outcome could not be saved, the broadcast's earlier failure is the cause, not the save.
function sendFailure(attempt, error, hash, nonce) {
  if (!attempt.started) return error;
  const first = error?.code === 'eb_persist_failed' ? attempt.failure ?? error : error;
  return first instanceof EmbeddedWalletError && first.data ? first : broadcastUnknown(hash, nonce, first);
}

function submitted({ outcomes: [outcome] }, lane) {
  if (outcome.state !== 'acknowledged') throw Object.assign(new EmbeddedWalletError('outcome_unknown',
    'Submission outcome unknown. Check the retained history before continuing.'), { data: { lane } });
  return outcome.result;
}

// The native source's bind and signature phases take the same RPC auth headers
// the SDK sends with confirmTx/broadcastTx: this wallet's ed25519 signature over
// sha256("ed25519:<address>:<timestamp>"). It signs no transaction.
// Module-private: the digest is built here from the wallet and the timestamp,
// never from a caller-supplied string, and `sign` cannot reach this function.
// The digest is 64 hex characters, which the SDK refuses to sign as a message
// unless the protocol option `raw` is set.
async function signRpcAuthDigest(demos, address, timestamp) {
  const digest = await sha256HexOfText(`ed25519:${address}:${timestamp}`);
  return demos.signMessage(digest, { algorithm: 'ed25519', raw: true });
}

async function sourceAuthHeaders(demos, address) {
  const identity = `ed25519:${address}`, timestamp = String(Date.now());
  const signed = await signRpcAuthDigest(demos, address, timestamp);
  const signature = String(signed?.data ?? '').toLowerCase();
  if (signed?.type !== 'ed25519' || !SIGNATURE_HEX.test(signature)) throw new EmbeddedWalletError('sdk_error', 'the wallet could not authenticate its source binding request; nothing was signed or sent');
  return { identity, timestamp, signature: signature.replace(/^0x/, '') };
}

// The source refuses auth headers stamped more than 2 minutes from its clock;
// say so plainly rather than as an unavailable binding.
function sourceRefusal(code, fallback, phase) {
  return Object.assign(new EmbeddedWalletError(code, code === 'wallet_auth_stale'
    ? 'the operator refused this wallet\'s request time: this device\'s clock is more than 2 minutes off. Correct the clock and try again; nothing was signed or sent.'
    : code === 'payment_cancelled' ? 'the operator refused this transfer: it has the terms of a cancelled payment. This attempt was refused and not sent. An earlier attempt may have been sent; the purchase\'s readback shows it.'
    : code === 'relay_access_denied' ? 'Open this purchase in the browser where you signed in. This browser cannot use your wallet for it.'
    : fallback), { fromRelay: true, ...(phase === 'bind' && { atBind: true }) });
}

// The node's reason from a "[Confirm] ..." refusal, for the confirm_rejected
// message: control and format characters removed, cut to
// CONFIRM_REASON_MAX_CHARS. Returns ": <reason>", or '' when no text is left.
function confirmRefusalSuffix(message) {
  const reason = message.replace(/^\[Confirm\]/, '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, CONFIRM_REASON_MAX_CHARS).trim();
  return reason ? `: ${reason}` : '';
}

// Reads a reply body as JSON, refusing it as soon as it passes BINDING_MAX_BYTES.
async function readCappedJson(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > BINDING_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw new EmbeddedWalletError('network_binding_unavailable', 'the network binding answered with more data than is allowed; nothing is retried');
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

// POSTs to the network binding endpoint. Returns { httpOk, result }: the HTTP
// success flag and the parsed JSON body. Throws network_binding_unavailable
// after 10 seconds on TP-1 or 70 seconds elsewhere, or above 262,144 bytes;
// that error says the answer was not received, not that the call had no effect.
async function postToNetworkBinding(url, init, pin, clock) {
  if (pin) {
    try {
      const { status, json } = await boundedJson(url, { ...init, maxBytes: BINDING_MAX_BYTES, accept: isPlainObject, clock });
      return { httpOk: status >= 200 && status < 300, status, result: json };
    } catch (error) {
      if (error.code === 'bounded_timeout') throw new EmbeddedWalletError('network_binding_unavailable', 'the network binding did not answer in time; nothing is retried');
      if (error.code === 'bounded_too_large') throw new EmbeddedWalletError('network_binding_unavailable', 'the network binding answered with more data than is allowed; nothing is retried');
      if (String(error.code).startsWith('bounded_')) throw new EmbeddedWalletError('network_binding_unavailable', 'the network binding could not be read; nothing is retried');
      throw error;
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BINDING_DEADLINE_MS);
  try {
    const response = await fetch(url, { ...init, method: 'POST', signal: controller.signal });
    return { httpOk: response.ok, result: await readCappedJson(response) };
  } catch (error) {
    if (controller.signal.aborted) throw new EmbeddedWalletError('network_binding_unavailable', 'the network binding did not answer in time; nothing is retried');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function base64UrlOfText(value) {
  let binary = '';
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// The storage-program create the server hands over to publish a signed DACS
// listing (src/dacs/wallet-transactions.mjs buildStorageProgramCreatePayload).
// Only that exact shape is accepted, and the storage address must be the one
// SDK 4.0.35 StorageProgram.deriveStorageAddress gives for this wallet:
// "stor-" + sha256(`${deployer}:${programName}:${nonce}:${salt}`)[0..40].
async function storageCreatePlan(tx, address) {
  const content = tx?.content;
  const op = Array.isArray(content?.data) && content.data.length === 2 && content.data[0] === 'storageProgram' ? content.data[1] : null;
  if (!content || content.type !== 'storageProgram' || !isPlainObject(op) || op.operation !== 'CREATE_STORAGE_PROGRAM') {
    throw new EmbeddedWalletError('invalid_params', 'sendTransaction expects params: [storage program create transaction]');
  }
  const listing = op.data;
  const logicalAddress = op.metadata?.logicalAddress;
  if (JSON.stringify(Object.keys(op).sort()) !== JSON.stringify(STORAGE_CREATE_FIELDS) || typeof op.storageAddress !== 'string' || !STORAGE_ADDRESS.test(op.storageAddress)
    || content.to !== op.storageAddress || typeof op.programName !== 'string' || !PROGRAM_NAME.test(op.programName)
    || op.encoding !== 'json' || op.salt !== '' || op.storageLocation !== 'onchain' || JSON.stringify(op.acl) !== '{"mode":"public"}'
    || !isPlainObject(op.metadata) || Object.keys(op.metadata).length !== 1 || typeof logicalAddress !== 'string' || !logicalAddress
    || !isPlainObject(listing) || wireToOs(content.amount) !== 0n || !Number.isSafeInteger(content.nonce) || content.nonce < 1) {
    throw new EmbeddedWalletError('invalid_params', 'the storage program address, name, listing or nonce is malformed');
  }
  if (!sameAddress(content.from, address)) throw new EmbeddedWalletError('wrong_wallet', 'this transaction is for a different wallet');
  if (listing.seller?.identity?.presentedBy !== `did:demos:agent:${address.slice(2)}`) {
    throw new EmbeddedWalletError('wrong_wallet', 'this listing names a different seller wallet');
  }
  if (op.programName !== `dacs1-${base64UrlOfText(logicalAddress)}`) {
    throw new EmbeddedWalletError('invalid_params', 'the storage program name does not match the listing address');
  }
  const derived = `stor-${(await sha256HexOfText(`${address}:${op.programName}:${content.nonce}:${op.salt}`)).slice(0, 40)}`;
  if (derived !== op.storageAddress) {
    throw new EmbeddedWalletError('invalid_params', 'the storage address is not derived from this wallet, program name and nonce');
  }
  const listingBytes = new TextEncoder().encode(JSON.stringify(listing)).length;
  const storageFeeOs = BigInt(Math.max(1, Math.ceil(listingBytes / STORAGE_CHUNK_BYTES))) * OS_PER_DEM;
  const price = listing.pricing?.price;
  return {
    storageAddress: op.storageAddress,
    programName: op.programName,
    logicalAddress,
    nonce: content.nonce,
    data: JSON.stringify(content.data),
    payload: JSON.stringify(op),
    listingBytes,
    storageFeeOs,
    summary: {
      listingId: text(listing.listingId, 64),
      listingVersion: text(listing.listingVersion, 16),
      title: text(listing.offering?.title),
      price: `${text(price?.amount, 32)} ${text(price?.currency, 16)} (${text(listing.pricing?.kind, 32)})`,
      sellerName: text(listing.seller?.displayName, 100),
      sellerClaim: listing.seller.identity.presentedBy,
      endpoint: text(listing.seller?.publicEndpoint, 512),
    },
  };
}

// The SDK's own gcr_edits for an approved storage create: exactly one
// storage-program create of this payload at this address, and balance
// removals from this wallet of exactly the storage fee plus the SDK gas edit.
function storageEditsMatch(edits, plan, address) {
  if (!Array.isArray(edits)) return false;
  const creates = edits.filter((e) => e?.type === 'storageProgram');
  const balances = edits.filter((e) => e?.type === 'balance');
  const create = creates[0];
  if (creates.length !== 1 || create.target !== plan.storageAddress || create.context?.operation !== 'CREATE_STORAGE_PROGRAM'
    || !sameAddress(create.context?.sender, address) || JSON.stringify(create.context?.data?.variables) !== plan.payload) return false;
  if (balances.length !== 2 || balances.some((e) => e.operation !== 'remove' || !sameAddress(e.account, address))) return false;
  const amounts = balances.map((e) => wireToOs(e.amount));
  return amounts[0] === plan.storageFeeOs && amounts[1] === SDK_GAS_OS;
}

// Browser-local CF-1/JCS subset for the new offline request. Only bounded,
// plain JSON is accepted. Signature carriers are omitted at the artifact's
// top level for the explicitly supported SDK contentHash profile.
function anchorJson(value, depth = 0, ancestors = new Set()) {
  const invalid = () => { throw new EmbeddedWalletError('invalid_params', 'the anchor must be bounded plain canonical JSON'); };
  const string = (v, normalize) => {
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(v)) invalid();
    return JSON.stringify(normalize ? v.normalize('NFC') : v);
  };
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return string(value, true);
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) return JSON.stringify(value);
  if (!value || typeof value !== 'object' || depth >= 64 || ancestors.has(value)) invalid();
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype) && !(Object.getPrototypeOf(value) === null && !array)) invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.some((k) => typeof k !== 'string' || (!(array && k === 'length') && (!Object.getOwnPropertyDescriptor(value, k)?.enumerable || !('value' in Object.getOwnPropertyDescriptor(value, k)))))) invalid();
  ancestors.add(value);
  let result;
  if (array) {
    if (keys.length !== value.length + 1 || !Array.from({ length: value.length }, (_, i) => Object.hasOwn(value, i)).every(Boolean)) invalid();
    result = `[${value.map((v) => anchorJson(v, depth + 1, ancestors)).join(',')}]`;
  } else {
    result = `{${keys.sort().map((k) => `${string(k, false)}:${anchorJson(value[k], depth + 1, ancestors)}`).join(',')}}`;
  }
  ancestors.delete(value);
  return result;
}

// The identity of one prepared native transfer, shared with the operator's
// source (devnet-native-transport.mjs): the SHA-256 of the canonical JSON of
// every field Demos.sign keeps as prepared (type, from, to, amount, data,
// nonce, timestamp; it fills the fee, balance edits, hash and signature), so
// the signed transaction carries the same digest as its payload.
export async function nativePayloadDigest(content) {
  const address = (v) => (typeof v === 'string' ? `0x${v.toLowerCase().replace(/^0x/, '')}` : null);
  return sha256HexOfText(anchorJson({ type: content?.type ?? null, from: address(content?.from), to: address(content?.to), amount: content?.amount ?? null,
    data: content?.data ?? null, nonce: content?.nonce ?? null, timestamp: content?.timestamp ?? null }));
}

const hasKeys = (value, keys) => isPlainObject(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());

// Shared by the original wallet approval and server-side identical recovery.
export function storageConfirmationShapeMatches(data) {
  return hasKeys(data?.transaction, ['content', 'signature', 'hash', 'status', 'blockNumber'])
    && Object.keys(data).every((k) => ['valid', 'reference_block', 'message', 'gas_operation', 'transaction', 'custom_charges'].includes(k))
    && data.custom_charges == null
    && (data.gas_operation == null || (hasKeys(data.gas_operation, ['fees'])
      && hasKeys(data.gas_operation.fees, ['network_fee', 'rpc_fee', 'additional_fee'])));
}

const ANCHOR_FIELDS = ['kind', 'profile', 'network', 'owner', 'artifactKind', 'jobId', 'logicalAddress', 'contentHash', 'envelopeHash', 'transaction'];
const ANCHOR_CONTENT_FIELDS = ['type', 'from', 'to', 'amount', 'data', 'nonce', 'timestamp', 'transaction_fee', 'network', 'chainIdentity'];
const boundedLabel = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && v.trim() === v && !/[\u0000-\u001f\u007f]/u.test(v);

// Explicit out-of-band kind for the pinned SDK's signed payee-bound document
// (which has NO artifactType). Require the buyer-owned DEM profile and both
// original detached signatures. Never alter/inject fields into its JSON.
async function normativeAgreementMatches(r, data) {
  if (r.artifactKind !== 'Agreement' || data.payeeBoundAgreementVersion !== '1' || Object.hasOwn(data, 'artifactType') || Object.hasOwn(data, 'agreementVersion')
    || data.derivedFromPattern !== 'fixed-price' || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(data.jobId ?? '') || r.logicalAddress !== `dacs3:agreement:${data.jobId}` || !Array.isArray(data.parties) || data.parties.length !== 2
    || !Array.isArray(data.signatures) || data.signatures.length !== 2) return false;
  const buyer = data.parties.filter((p) => p.role === 'buyer');
  const seller = data.parties.filter((p) => p.role === 'seller');
  const claim = /^did:demos:agent:[0-9a-f]{64}$/;
  if (buyer.length !== 1 || seller.length !== 1 || buyer[0].primaryClaim !== r.owner || !claim.test(r.owner) || !claim.test(seller[0].primaryClaim)
    || r.owner === seller[0].primaryClaim || data.terms?.price?.currency !== 'DEM'
    || !hasKeys(data.terms?.rail, ['railId', 'railVersion']) || data.terms.rail.railId !== 'demos-native:DEM' || data.terms.rail.railVersion !== 1
    || JSON.stringify(data.terms.payoutBindings) !== JSON.stringify([{ payeeAddress: `0x${seller[0].primaryClaim.slice('did:demos:agent:'.length)}`, phaseIndex: 2, railId: 'demos-native:DEM' }])) return false;
  const scope = anchorJson(Object.fromEntries(Object.entries(data).filter(([k]) => !['signature', 'signatures'].includes(k))));
  const signedBytes = new TextEncoder().encode(`dacs-payee-bound-agreement:v1:${await sha256HexOfText(scope)}`);
  for (const party of [r.owner, seller[0].primaryClaim]) {
    const sigs = data.signatures.filter((s) => s.party === party && s.algorithm === 'ed25519');
    if (sigs.length !== 1 || typeof sigs[0].value !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(sigs[0].value)) return false;
    try {
      const signature = Uint8Array.from(atob(sigs[0].value.replace(/-/g, '+').replace(/_/g, '/') + '=='), (c) => c.charCodeAt(0));
      if (signature.length !== 64 || btoa(String.fromCharCode(...signature)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== sigs[0].value) return false;
      const keyBytes = Uint8Array.from(party.slice('did:demos:agent:'.length).match(/../g), (b) => Number.parseInt(b, 16));
      const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'Ed25519' }, false, ['verify']);
      if (!await crypto.subtle.verify('Ed25519', key, signature, signedBytes)) return false;
    } catch { return false; }
  }
  return true;
}

// Explicit out-of-band kind for the pinned SDK's seller-signed pay-dem
// SettlementEvidence (which also has NO artifactType). This is intentionally
// the exact success variant emitted by the seller intake/publication path, not
// a generic opaque no-artifactType escape hatch.
async function normativeSettlementMatches(r, data) {
  const claim = /^did:demos:agent:[0-9a-f]{64}$/;
  if (r.artifactKind !== 'SettlementEvidence' || Object.hasOwn(data, 'artifactType')
    || !hasKeys(data, ['evidenceVersion', 'jobId', 'phase', 'outcome', 'paymentTxRefs', 'paymentAmount', 'settlementFinality', 'observedAt', 'signature'])
    || data.evidenceVersion !== '1' || data.phase !== 'pay-dem' || data.outcome !== 'success'
    || !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(data.jobId ?? '')
    || r.logicalAddress !== `dacs4:payment:${data.jobId}:demos-native%3ADEM:2`
    || !Array.isArray(data.paymentTxRefs) || data.paymentTxRefs.length !== 1
    || !hasKeys(data.paymentTxRefs[0], ['kind', 'txHash', 'blockNumber']) || data.paymentTxRefs[0].kind !== 'demos'
    || !HASH.test(data.paymentTxRefs[0].txHash) || !Number.isSafeInteger(data.paymentTxRefs[0].blockNumber) || data.paymentTxRefs[0].blockNumber < 0
    || !hasKeys(data.paymentAmount, ['amount', 'currency']) || !/^(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/.test(data.paymentAmount.amount ?? '')
    || data.paymentAmount.amount === '0' || data.paymentAmount.currency !== 'DEM'
    || !hasKeys(data.settlementFinality, ['model', 'finalityObservedAt']) || data.settlementFinality.model !== 'bft-final'
    || !Number.isSafeInteger(data.observedAt) || data.observedAt < 0 || data.settlementFinality.finalityObservedAt !== data.observedAt
    || !hasKeys(data.signature, ['algorithm', 'signer', 'value']) || data.signature.algorithm !== 'ed25519'
    || data.signature.signer !== r.owner || !claim.test(r.owner) || !/^[A-Za-z0-9_-]{86}$/.test(data.signature.value ?? '')) return false;
  try {
    const signature = Uint8Array.from(atob(data.signature.value.replace(/-/g, '+').replace(/_/g, '/') + '=='), (c) => c.charCodeAt(0));
    if (signature.length !== 64 || btoa(String.fromCharCode(...signature)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') !== data.signature.value) return false;
    const scope = anchorJson(Object.fromEntries(Object.entries(data).filter(([k]) => !['signature', 'signatures'].includes(k))));
    const signedBytes = new TextEncoder().encode(`dacs-evidence:v1:${await sha256HexOfText(scope)}`);
    const keyBytes = Uint8Array.from(r.owner.slice('did:demos:agent:'.length).match(/../g), (b) => Number.parseInt(b, 16));
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, signature, signedBytes);
  } catch { return false; }
}

// The SDK storage-program delivery payload has no normative artifactType.
// `Deliverable` is an out-of-band transport admission bound in CREATE metadata;
// the report bytes remain exactly the SDK candidate supplied by the seller.
function nativeDeliverableMatches(r, data, metadata, transport) {
  const binding=metadata?.deliveryBinding, policy=transport.deliveryPublication;
  return r.artifactKind==='Deliverable' && transport.devnetDelivery && !Object.hasOwn(data,'artifactType')
    && hasKeys(data,['reportVersion','kind','jobId','agreementHash','listing','title','settlementId','body'])
    && data.reportVersion==='1' && data.kind==='dacs-chatgpt-plugin/fixture-test-report'
    && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(data.jobId ?? '') && HASH.test(data.agreementHash ?? '')
    && r.jobId===data.jobId && r.logicalAddress===`dacs4:deliverable:${data.jobId}`
    && hasKeys(binding,['version','profile','jobId','phase','phaseIndex','listing','agreementHash','fulfilmentId','purchaseAmount','payloadHash'])
    && binding.version==='1' && binding.profile===DEVNET_DELIVERY_POLICY && binding.jobId===data.jobId
    && binding.phase===policy.phase && binding.phaseIndex===policy.phaseIndex
    && anchorJson(binding.listing)===anchorJson(data.listing) && binding.agreementHash===data.agreementHash
    && typeof binding.fulfilmentId==='string' && binding.fulfilmentId.length>0 && binding.fulfilmentId.length<=128
    && hasKeys(binding.purchaseAmount,['amount','currency']) && binding.purchaseAmount.currency==='DEM'
    && /^(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/.test(binding.purchaseAmount.amount ?? '') && binding.purchaseAmount.amount!=='0'
    && binding.payloadHash===r.contentHash && Array.isArray(data.body) && data.body.every((line)=>typeof line==='string')
    && typeof data.title==='string' && typeof data.settlementId==='string';
}

async function devnetDemoArtifactMatches(r, data, metadata, transport) {
  const policy=transport.demoArtifactPublication, writer=`did:demos:agent:${r.owner.slice('did:demos:agent:'.length)}`;
  const binding=metadata?.artifactBinding;
  if(!transport.devnetDemo || !policy.artifactKinds.includes(r.artifactKind)
    || !hasKeys(binding,['version','policy','authority','artifactKind','jobId','logicalAddress','writer'])
    || binding.version!=='1' || binding.policy!==DEVNET_DEMO_ARTIFACT_POLICY || binding.authority!==policy.authority
    || binding.artifactKind!==r.artifactKind || binding.logicalAddress!==r.logicalAddress || binding.writer!==writer
    || binding.jobId!==(data.jobId ?? `listing:${data.listingId}`) || r.jobId!==binding.jobId) return false;
  if(r.artifactKind==='Deliverable') {
    const db=metadata.deliveryBinding;
    return !Object.hasOwn(data,'artifactType') && data.reportVersion==='1'
      && data.kind==='dacs-chatgpt-plugin/devnet-purchased-report' && data.jobId===r.jobId && data.producer===writer
      && r.logicalAddress===`dacs4:deliverable:${data.jobId}` && hasKeys(data.content,['mediaType','text'])
      && data.content.mediaType==='text/plain; charset=utf-8' && typeof data.content.text==='string' && data.content.text.length>0 && data.content.text.length<=16384
      && anchorJson(db)===anchorJson({version:'1',profile:DEVNET_DELIVERY_POLICY,jobId:data.jobId,phase:transport.deliveryPublication.phase,
        phaseIndex:transport.deliveryPublication.phaseIndex,listing:data.listing,agreementHash:data.agreementHash,fulfilmentId:db?.fulfilmentId,
        purchaseAmount:db?.purchaseAmount,payloadHash:r.contentHash}) && typeof db?.fulfilmentId==='string' && db.fulfilmentId.length>0 && db.fulfilmentId.length<=128
      && db.purchaseAmount?.currency==='DEM' && typeof db.purchaseAmount?.amount==='string';
  }
  if(r.artifactKind==='SettlementEvidence' && (!hasKeys(data,['evidenceVersion','jobId','phase','outcome','dacsSdkAuditSourceHash','deliverableContentHash','deliverableAnchor','observedAt','signature'])
    ||data.evidenceVersion!=='1'||data.phase!=='deliver-storage-program'||data.outcome!=='success'||r.logicalAddress!==`dacs4:evidence:${r.jobId}`
    ||!HASH.test(data.dacsSdkAuditSourceHash??'')||!HASH.test(data.deliverableContentHash??'')||!hasKeys(data.deliverableAnchor,['kind','locator'])||data.deliverableAnchor.kind!=='storage-program'||data.deliverableAnchor.locator!==`dacs4:deliverable:${r.jobId}`
    ||!Number.isSafeInteger(data.observedAt)||data.observedAt<0))return false;
  const signature=data.signature;
  const separator=r.artifactKind==='Listing'?'dacs-listing:v1:':r.artifactKind==='CompositeVerificationRecord'?'dacs-composite:v1:':r.artifactKind==='SettlementEvidence'?'dacs-evidence:v1:':'dacs-finality-commitment:v1:';
  if(!hasKeys(signature,['algorithm','signer','value']) || signature.algorithm!=='ed25519' || signature.signer!==writer || !/^[A-Za-z0-9_-]{86}$/.test(signature.value ?? '')) return false;
  if(r.artifactKind==='Listing' && (data.seller?.identity?.presentedBy!==writer || data.listingVersion<1)) return false;
  if(r.artifactKind==='CompositeVerificationRecord' && (data.recordVersion!=='1' || data.jobId!==r.jobId || typeof data.evaluatedParty!=='string')) return false;
  if(r.artifactKind==='FinalityCommitmentRecord' && (data.finalityCommitmentVersion!=='1' || data.jobId!==r.jobId || data.pattern!=='fixed-price')) return false;
  try {
    const scope=anchorJson(Object.fromEntries(Object.entries(data).filter(([k])=>!['signature','signatures'].includes(k))));
    const message=new TextEncoder().encode(`${separator}${await sha256HexOfText(scope)}`);
    const sig=Uint8Array.from(atob(signature.value.replace(/-/g,'+').replace(/_/g,'/')+'=='),c=>c.charCodeAt(0));
    const keyBytes=Uint8Array.from(writer.slice('did:demos:agent:'.length).match(/../g),b=>Number.parseInt(b,16));
    const key=await crypto.subtle.importKey('raw',keyBytes,{name:'Ed25519'},false,['verify']);
    return sig.length===64 && await crypto.subtle.verify('Ed25519',key,sig,message);
  } catch { return false; }
}

async function storageAnchorPlan(request, address, transport) {
  const url = new URL(transport.rpcUrl);
  // Use the existing relay that converts retryable SDK HTTP failures to 500.
  // A direct/public RPC URL is not an authorized route for this offline kind.
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/portal/api/wallet-rpc') {
    throw new EmbeddedWalletError('unsupported', 'the SR-2 anchor requires the literal loopback wallet relay');
  }
  const serialized = anchorJson(request);
  if (new TextEncoder().encode(serialized).length > 96 * 1024) throw new EmbeddedWalletError('invalid_params', 'the anchor request exceeds the offline bound');
  const r = JSON.parse(serialized);
  const tx = r.transaction;
  const c = tx?.content;
  const op = c?.data?.[1];
  const explicitKind = op?.metadata && Object.hasOwn(op.metadata, 'artifactKind');
  const contentKeys = c && Object.hasOwn(c, 'from_ed25519_address') ? [...ANCHOR_CONTENT_FIELDS, 'from_ed25519_address'] : ANCHOR_CONTENT_FIELDS;
  if (!hasKeys(r, ANCHOR_FIELDS) || r.kind !== DACS_STORAGE_ANCHOR_KIND || r.profile !== TRANSPORT_PROFILE || r.network !== transport.network
    || !hasKeys(tx, ['content', 'signature', 'hash', 'status', 'blockNumber']) || tx.signature !== null || tx.hash !== '' || tx.status !== '' || tx.blockNumber !== null
    || !hasKeys(c, contentKeys) || c.type !== 'storageProgram' || !Array.isArray(c.data) || c.data.length !== 2 || c.data[0] !== 'storageProgram'
    || !hasKeys(op, STORAGE_CREATE_FIELDS) || op.operation !== 'CREATE_STORAGE_PROGRAM' || op.encoding !== 'json' || op.salt !== '' || op.storageLocation !== 'onchain'
    || !hasKeys(op.acl, ['mode']) || op.acl.mode !== 'public' || !hasKeys(op.metadata, ['logicalAddress', 'contentHash', 'envelopeHash', ...(explicitKind ? ['artifactKind'] : [])])
    || !boundedLabel(r.logicalAddress, 256) || !boundedLabel(r.artifactKind, 80) || !boundedLabel(r.jobId, 256) || !isPlainObject(op.data)
    || (r.artifactKind === 'SettlementEvidence' && Object.hasOwn(op.data, 'artifactType'))
    || (Object.hasOwn(op.data, 'artifactType') ? op.data.artifactType !== r.artifactKind : !explicitKind)
    || (explicitKind && op.metadata.artifactKind !== r.artifactKind) || op.data.jobId !== r.jobId || !HASH.test(r.contentHash) || !HASH.test(r.envelopeHash)
    || op.metadata.logicalAddress !== r.logicalAddress || op.metadata.contentHash !== r.contentHash || op.metadata.envelopeHash !== r.envelopeHash
    || op.programName !== r.logicalAddress.replace(/:/g, '%3A') || op.programName.length > 256
    || !STORAGE_ADDRESS.test(op.storageAddress) || c.to !== op.storageAddress || wireToOs(c.amount) !== 0n
    || !Number.isSafeInteger(c.nonce) || c.nonce < 1 || !Number.isSafeInteger(c.timestamp) || c.timestamp < 0
    || c.network !== transport.network || c.chainIdentity !== DACS_STORAGE_ANCHOR_CHAIN_IDENTITY
    || !hasKeys(c.transaction_fee, ['network_fee', 'rpc_fee', 'additional_fee', 'rpc_address']) || c.transaction_fee.rpc_address !== null
    || ['network_fee', 'rpc_fee', 'additional_fee'].some((k) => wireToOs(c.transaction_fee[k]) !== 0n)) {
    throw new EmbeddedWalletError('invalid_params', 'the explicit anchor scope, immutable CREATE or network is malformed');
  }
  if (r.owner !== `did:demos:agent:${address.slice(2)}` || c.from !== address || (Object.hasOwn(c, 'from_ed25519_address') && c.from_ed25519_address !== address)) {
    throw new EmbeddedWalletError('wrong_wallet', 'the independently declared anchor owner is not this wallet');
  }
  if (!Object.hasOwn(op.data, 'artifactType')
    && !await normativeAgreementMatches(r, op.data)
    && !await normativeSettlementMatches(r, op.data)) throw new EmbeddedWalletError('invalid_params', 'explicit Agreement/SettlementEvidence kind, profile bindings or exact original signatures differ');
  const envelope = anchorJson(op.data);
  const scope = anchorJson(Object.fromEntries(Object.entries(op.data).filter(([k]) => !['signature', 'signatures'].includes(k))));
  if (await sha256HexOfText(envelope) !== r.envelopeHash || await sha256HexOfText(scope) !== r.contentHash) {
    throw new EmbeddedWalletError('invalid_params', 'the artifact envelope or SDK signed-scope hash differs');
  }
  const derived = `stor-${(await sha256HexOfText(`${address}:${op.programName}:${c.nonce}:`)).slice(0, 40)}`;
  if (derived !== op.storageAddress) throw new EmbeddedWalletError('invalid_params', 'the native anchor address differs from its owner, encoded name or nonce');
  const storageBytes = new TextEncoder().encode(envelope).length;
  // The unchanged relay has a 64 KiB request cap. Signing duplicates the
  // artifact in its storage edit, so keep ample space for the SDK envelope.
  if (storageBytes > 24 * 1024) throw new EmbeddedWalletError('invalid_params', 'the artifact exceeds the offline wallet relay storage bound');
  return { ...r, transaction: tx, storageAddress: c.to, programName: op.programName, nonce: c.nonce,
    storageBytes, storageFeeOs: BigInt(Math.max(1, Math.ceil(storageBytes / STORAGE_CHUNK_BYTES))) * OS_PER_DEM,
    exactCreate: JSON.stringify(op), exactStorageBytes: JSON.stringify(op.data), data: JSON.stringify(c.data) };
}

function tp1AgreementAnchorPlan(request, address, transport) {
  const binding = request?.transaction?.content?.data?.[1]?.metadata?.networkBinding;
  if (request?.kind !== DEVNET_AGREEMENT_STORAGE_KIND || request.profile !== DEVNET_AGREEMENT_TRANSPORT_PROFILE
    || request.artifactKind !== 'Agreement' || binding?.network !== transport.network
    || binding.chainIdentity !== transport.chainIdentity || binding.pinVersion !== transport.pinVersion) {
    throw new EmbeddedWalletError('invalid_params', 'Expected a pinned Agreement CREATE.');
  }
  // The claim is only a candidate. The session compares it to the fresh source before consent.
  return devnetAgreementAnchorPlan(request, address, { ...transport, transportBinding: binding });
}

async function devnetAgreementAnchorPlan(request, address, transport) {
  const url = new URL(transport.rpcUrl);
  // Use the existing relay that converts retryable SDK HTTP failures to 500.
  // A direct/public RPC URL is not an authorized route for this offline kind.
  if (url.origin !== globalThis.location?.origin || url.pathname !== '/portal/api/devnet-native-wallet-rpc') {
    throw new EmbeddedWalletError('unsupported', 'the SR-2 anchor requires the literal loopback wallet relay');
  }
  const serialized = anchorJson(request);
  if (new TextEncoder().encode(serialized).length > 96 * 1024) throw new EmbeddedWalletError('invalid_params', 'the anchor request exceeds the offline bound');
  const r = JSON.parse(serialized);
  const tx = r.transaction;
  const c = tx?.content;
  const op = c?.data?.[1];
  const explicitKind = op?.metadata && Object.hasOwn(op.metadata, 'artifactKind');
  const contentKeys = c && Object.hasOwn(c, 'from_ed25519_address') ? [...ANCHOR_CONTENT_FIELDS, 'from_ed25519_address'] : ANCHOR_CONTENT_FIELDS;
  // Demo transport admission: the four demo artifact kinds (as before this
  // lane) plus exactly one new shape, the seller's demo-kind delivery
  // SettlementEvidence, only when the demo publication declares it. Every
  // other request keeps its pre-existing routing below.
  const generic=transport.devnetDemo && (DEVNET_DEMO_ARTIFACT_TYPES.includes(r.artifactKind)
    || (r.artifactKind==='SettlementEvidence' && r.kind===DEVNET_DEMO_STORAGE_KIND && transport.demoArtifactPublication.artifactKinds.includes('SettlementEvidence')));
  const expectedKind=generic ? DEVNET_DEMO_STORAGE_KIND : r.artifactKind==='SettlementEvidence' ? DEVNET_SETTLEMENT_STORAGE_KIND : r.artifactKind==='Deliverable' ? DEVNET_DELIVERY_STORAGE_KIND : DEVNET_AGREEMENT_STORAGE_KIND;
  if (!hasKeys(r, ANCHOR_FIELDS) || r.kind !== expectedKind || (r.artifactKind==='SettlementEvidence' && !transport.devnetSettlement) || r.profile !== DEVNET_AGREEMENT_TRANSPORT_PROFILE || r.network !== transport.network
    || !hasKeys(tx, ['content', 'signature', 'hash', 'status', 'blockNumber']) || tx.signature !== null || tx.hash !== '' || tx.status !== '' || tx.blockNumber !== null
    || !hasKeys(c, contentKeys) || c.type !== 'storageProgram' || !Array.isArray(c.data) || c.data.length !== 2 || c.data[0] !== 'storageProgram'
    || !hasKeys(op, STORAGE_CREATE_FIELDS) || op.operation !== 'CREATE_STORAGE_PROGRAM' || op.encoding !== 'json' || op.salt !== '' || op.storageLocation !== 'onchain'
    || !hasKeys(op.acl, ['mode']) || op.acl.mode !== 'public' || !hasKeys(op.metadata, ['logicalAddress', 'contentHash', 'envelopeHash', 'artifactKind','networkBinding',...(generic?['artifactBinding',...(r.artifactKind==='Deliverable'?['deliveryBinding']:[])]:r.artifactKind==='Deliverable'?['deliveryBinding']:[])])
    || !boundedLabel(r.logicalAddress, 256) || !boundedLabel(r.artifactKind, 80) || !boundedLabel(r.jobId, 256) || !isPlainObject(op.data)
    || (Object.hasOwn(op.data, 'artifactType') ? op.data.artifactType !== r.artifactKind : !explicitKind)
    || (explicitKind && op.metadata.artifactKind !== r.artifactKind) || (!generic && op.data.jobId !== r.jobId) || !HASH.test(r.contentHash) || !HASH.test(r.envelopeHash)
    || op.metadata.logicalAddress !== r.logicalAddress || op.metadata.contentHash !== r.contentHash || op.metadata.envelopeHash !== r.envelopeHash
    || op.programName !== r.logicalAddress.replace(/:/g, '%3A') || op.programName.length > 256
    || !STORAGE_ADDRESS.test(op.storageAddress) || c.to !== op.storageAddress || wireToOs(c.amount) !== 0n
    || !Number.isSafeInteger(c.nonce) || c.nonce < 1 || !Number.isSafeInteger(c.timestamp) || c.timestamp < 0
    || c.network !== transport.network || c.chainIdentity !== transport.transportBinding.chainIdentity || anchorJson(op.metadata.networkBinding) !== anchorJson(transport.transportBinding)
    || !hasKeys(c.transaction_fee, ['network_fee', 'rpc_fee', 'additional_fee', 'rpc_address']) || c.transaction_fee.rpc_address !== null
    || ['network_fee', 'rpc_fee', 'additional_fee'].some((k) => wireToOs(c.transaction_fee[k]) !== 0n)) {
    throw new EmbeddedWalletError('invalid_params', 'the explicit anchor scope, immutable CREATE or network is malformed');
  }
  if (r.owner !== `did:demos:agent:${address.slice(2)}` || c.from !== address || (Object.hasOwn(c, 'from_ed25519_address') && c.from_ed25519_address !== address)) {
    throw new EmbeddedWalletError('wrong_wallet', 'the independently declared anchor owner is not this wallet');
  }
  if (!(await normativeAgreementMatches(r, op.data) || (transport.devnetSettlement && await normativeSettlementMatches(r,op.data)) || nativeDeliverableMatches(r,op.data,op.metadata,transport) || await devnetDemoArtifactMatches(r,op.data,op.metadata,transport))) throw new EmbeddedWalletError('invalid_params', 'explicit Agreement/SettlementEvidence/demo artifact kind, bindings or original bytes differ');
  const envelope = anchorJson(op.data);
  const scope = anchorJson(Object.fromEntries(Object.entries(op.data).filter(([k]) => !['signature', 'signatures'].includes(k))));
  if (await sha256HexOfText(envelope) !== r.envelopeHash || await sha256HexOfText(scope) !== r.contentHash) {
    throw new EmbeddedWalletError('invalid_params', 'the artifact envelope or SDK signed-scope hash differs');
  }
  const derived = `stor-${(await sha256HexOfText(`${address}:${op.programName}:${c.nonce}:`)).slice(0, 40)}`;
  if (derived !== op.storageAddress) throw new EmbeddedWalletError('invalid_params', 'the native anchor address differs from its owner, encoded name or nonce');
  const storageBytes = new TextEncoder().encode(envelope).length;
  // The unchanged relay has a 64 KiB request cap. Signing duplicates the
  // artifact in its storage edit, so keep ample space for the SDK envelope.
  if (storageBytes > 24 * 1024) throw new EmbeddedWalletError('invalid_params', 'the artifact exceeds the offline wallet relay storage bound');
  return { ...r, transaction: tx, storageAddress: c.to, programName: op.programName, nonce: c.nonce,
    storageBytes, storageFeeOs: BigInt(Math.max(1, Math.ceil(storageBytes / STORAGE_CHUNK_BYTES))) * OS_PER_DEM,
    exactCreate: JSON.stringify(op), exactStorageBytes: JSON.stringify(op.data), data: JSON.stringify(c.data) };
}


export function createDevnetAgreementWalletTransport(profile) {
  const candidate={profile:profile?.profile,network:profile?.network,rpcUrl:profile?.rpcUrl,bindingUrl:profile?.bindingUrl,transportBinding:profile?.transportBinding,...(profile?.settlementPublication?{settlementPublication:profile.settlementPublication}:{}),...(profile?.deliveryPublication?{deliveryPublication:profile.deliveryPublication}:{}),...(profile?.demoArtifactPublication?{demoArtifactPublication:profile.demoArtifactPublication}:{})};
  if(!readTransport(candidate)?.devnetAgreement) throw new EmbeddedWalletError('held_for_review','no exact same-origin Agreement source capability is available');
  return Object.freeze(candidate);
}

// SDK 4.0.35 exact storage edit projection, including rollback flags, nonce,
// txhash carriers, duplicated metadata and the complete edit field sets.
const anchorOs = (value, postFork, executed) => executed && postFork && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : osOf(value, postFork);
const anchorInteger = (value, expected, executed) => value === expected || (executed && value === String(expected));
function anchorFeesMatch(fees, debit, postFork, executed) {
  return hasKeys(fees, ['additional_fee', 'network_fee', 'rpc_address', 'rpc_fee'])
    && anchorOs(fees.network_fee, postFork, executed) === debit.networkFeeOs && anchorOs(fees.rpc_fee, postFork, executed) === debit.rpcFeeOs
    && anchorOs(fees.additional_fee, postFork, executed) === 0n;
}
function anchorEditsMatch(edits, plan, address, postFork, txHash = '') {
  if (!Array.isArray(edits) || edits.length !== 4) return false;
  const expected = [['balance', 'remove', plan.storageFeeOs], ['storageProgram'], ['balance', 'remove', SDK_GAS_OS], ['nonce', 'add', null]];
  return edits.every((e, i) => {
    if (!isPlainObject(e) || e.type !== expected[i][0] || e.isRollback !== false || !(e.txhash === '' || (txHash && e.txhash === txHash))) return false;
    if (i === 1) return hasKeys(e, ['type', 'target', 'isRollback', 'txhash', 'context']) && e.target === plan.storageAddress
      && hasKeys(e.context, ['operation', 'sender', 'data']) && e.context.operation === 'CREATE_STORAGE_PROGRAM' && e.context.sender === address
      && hasKeys(e.context.data, ['variables', 'metadata']) && JSON.stringify(e.context.data.variables) === plan.exactCreate
      && JSON.stringify(e.context.data.metadata) === JSON.stringify(plan.transaction.content.data[1].metadata);
    return hasKeys(e, ['type', 'operation', 'isRollback', 'account', 'txhash', 'amount']) && e.operation === expected[i][1] && e.account === address
      && (i === 3 ? anchorInteger(e.amount, 1, Boolean(txHash)) : anchorOs(e.amount, postFork, Boolean(txHash)) === expected[i][2]);
  });
}

function anchorContentMatches(c, plan, debit, address, postFork, txHash = '') {
  if (!hasKeys(c, [...ANCHOR_CONTENT_FIELDS, 'from_ed25519_address', 'gcr_edits', 'reference_block'])
    || !Number.isSafeInteger(c.reference_block) || c.reference_block < 0) return false;
  const initial = plan.transaction.content;
  return c.type === 'storageProgram' && c.from === address && c.from_ed25519_address === address && c.to === plan.storageAddress
    && anchorInteger(c.nonce, plan.nonce, Boolean(txHash)) && anchorInteger(c.timestamp, initial.timestamp, Boolean(txHash)) && anchorOs(c.amount, postFork, Boolean(txHash)) === 0n && JSON.stringify(c.data) === plan.data
    && c.network === initial.network && c.chainIdentity === initial.chainIdentity && anchorEditsMatch(c.gcr_edits, plan, address, postFork, txHash)
    && anchorFeesMatch(c.transaction_fee, debit, postFork, Boolean(txHash)) && c.transaction_fee.rpc_address === null;
}

const signatureShape = { type: 'ed25519', data: '0x' + '0'.repeat(128) };
/** An unsigned copy of `plan` to measure before it is signed: every field of the signed form, with the widest value where only the signature settles it. */
export function widestAnchorForm(plan, debit, address, postFork) {
  const amt = (os) => (postFork ? os.toString() : Number(os / OS_PER_DEM)), { content } = plan.transaction;
  const gcr_edits = [
    { type: 'balance', operation: 'remove', isRollback: false, account: address, txhash: '', amount: amt(plan.storageFeeOs) },
    { type: 'storageProgram', target: plan.storageAddress, isRollback: false, txhash: '',
      context: { operation: 'CREATE_STORAGE_PROGRAM', sender: address, data: { variables: JSON.parse(plan.exactCreate), metadata: content.data[1].metadata } } },
    { type: 'balance', operation: 'remove', isRollback: false, account: address, txhash: '', amount: amt(SDK_GAS_OS) },
    { type: 'nonce', operation: 'add', isRollback: false, account: address, txhash: '', amount: 1 },
  ];
  return { ...plan.transaction, hash: '0'.repeat(64), signature: signatureShape, content: { ...content, amount: amt(0n), from_ed25519_address: address, gcr_edits, reference_block: Number.MAX_SAFE_INTEGER,
    transaction_fee: { network_fee: amt(debit.networkFeeOs), rpc_fee: amt(debit.rpcFeeOs), additional_fee: amt(0n), rpc_address: null } } };
}

// What a transaction signature covers follows the configured node's own
// getNetworkInfo answer: the bare hash while its signatureDomain fork is
// inactive or absent, "demos-tx:v1:<chainId>:<hash>" once it is active. An answer that
// does not say which, or that gives no safe chain id when active, selects
// nothing (null): no signature verifies. There is no second form to fall back to.

const establishesSigningRules = (answer) => typeof answer?.forks?.osDenomination?.activated === 'boolean' && txSignatureText(answer, '') !== null;

// The unit of the signed amounts is bound to the signed block height: with
// osDenomination active, the height signed must be at or above the activation
// height in that same answer. A missing or malformed height is refused.
const heightFixesUnit = (answer, height) => {
  const { activated, activationHeight } = answer?.forks?.osDenomination ?? {};
  return activated === false || (activated === true && Number.isSafeInteger(activationHeight) && activationHeight >= 0
    && Number.isSafeInteger(height) && height >= activationHeight);
};

// Demos.sign reads the node's network answer several times; this makes it read
// once, and hands that one answer back for the check of what it signed. An SDK
// that signs without asking gets no answer, so its signature matches nothing.
// With `onAnswer` the inner signer refuses before the key is used unless the SDK
// read an answer that sets the rules and signs a height that fixes the unit;
// without it both are checked here, the height as the SDK reads it to sign.
async function signWithNetworkAnswer(demos, tx, options, onAnswer) {
  const own = Object.hasOwn(demos, 'getNetworkInfo'), original = demos.getNetworkInfo;
  const ownHeight = Object.hasOwn(demos, 'getLastBlockNumber'), originalHeight = demos.getLastBlockNumber;
  let read, asked;
  const refused = (message) => new EmbeddedWalletError('payload_mismatch', message);
  const readOnce = () => (read ??= Promise.resolve().then(() => original.call(demos)).catch(() => null));
  demos.getNetworkInfo = async () => {
    const answer = await readOnce();
    asked = answer;
    if (establishesSigningRules(answer)) onAnswer?.(answer);
    return answer;
  };
  try {
    if (!onAnswer) {
      const answer = await readOnce();
      if (!establishesSigningRules(answer)) throw refused('the node did not establish the signing rules; nothing was signed or sent');
      demos.getLastBlockNumber = async () => {
        const height = await originalHeight.call(demos);
        if (!heightFixesUnit(answer, height)) throw refused('the block height to sign does not fix the unit of the amounts; nothing was signed or sent');
        return height;
      };
    }
    const signed = await demos.sign(tx, options);
    if (!onAnswer && !heightFixesUnit(await read, signed?.content?.reference_block)) throw refused('the signed block height does not fix the unit of the amounts; nothing was sent');
    return { signed, answer: asked };
  } finally {
    if (own) demos.getNetworkInfo = original; else delete demos.getNetworkInfo;
    if (ownHeight) demos.getLastBlockNumber = originalHeight; else delete demos.getLastBlockNumber;
  }
}

function readableForkAnswer(answer) {
  return isPlainObject(answer) && isPlainObject(answer.forks) && isPlainObject(answer.forks.signatureDomain)
    && typeof answer.forks.signatureDomain.activated === 'boolean';
}

// What a testnet-tp1 approval holds: the chain `pinned`, which the authority route read from the node's genesis block, and
// of the node's network answer its chain number and the forks that decide the signature form and the unit. A node need not
// name its chain there; a named chain other than `pinned` gives null, and so does a fork without a boolean `activated`.
// The chain number may be missing or null only while the signatureDomain fork is inactive. A fork's `currentHeight` moves
// with every block, so it is left out.
function chainView(answer, pinned) {
  if (!isPlainObject(answer) || !establishesSigningRules(answer) || !readableForkAnswer(answer)) return null;
  const { simulated, forks } = answer, chainId = answer.chainId ?? null;
  if (chainId !== null && (!Number.isSafeInteger(chainId) || chainId < 0)) return null;
  if (typeof pinned !== 'string' || (Object.hasOwn(answer, 'chainIdentity') && answer.chainIdentity !== pinned)) return null;
  return canonicalValue({ chainId, chainIdentity: pinned, simulated, postFork: forks.osDenomination.activated,
    signatureDomain: { ...forks.signatureDomain, currentHeight: undefined } });
}

async function anchorSignatureMatches(signed, address, answer, activatedChains, tp1 = false) {
  if (tp1 && !readableForkAnswer(answer)) return false;
  if (!hasKeys(signed, ['content', 'signature', 'hash', 'status', 'blockNumber']) || signed.status !== '' || signed.blockNumber !== null
    || !hasKeys(signed.signature, ['type', 'data']) || !HASH.test(signed?.hash ?? '') || signed.signature?.type !== 'ed25519' || !SIGNATURE_HEX.test(signed.signature.data ?? '')
    || await sha256HexOfText(JSON.stringify(signed.content)) !== signed.hash) return false;
  const text = txSignatureText(answer, signed.hash, activatedChains);
  if (text === null) return false;
  try {
    const bytes = (v) => Uint8Array.from(v.replace(/^0x/, '').match(/../g), (b) => Number.parseInt(b, 16));
    const key = await crypto.subtle.importKey('raw', bytes(address), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, bytes(signed.signature.data), new TextEncoder().encode(text));
  } catch { return false; }
}

// Proof URL checks as SDK 4.0.35 applies them (formats.web2 prefixes; the
// github handle is proof.split("/")[3]), plus the handle shape the server uses.
function proofHandle(context, proofUrl) {
  if (typeof proofUrl !== 'string' || !PROOF_PREFIXES[context].some((prefix) => proofUrl.startsWith(`${prefix}/`))) {
    throw new EmbeddedWalletError('invalid_params', `expects params: [public ${context} proof URL]`);
  }
  const handle = proofUrl.split('/')[3];
  if (!HANDLE.test(handle ?? '')) throw new EmbeddedWalletError('invalid_params', 'the proof URL does not name a valid handle');
  return handle;
}

export function createSdkWalletSession({ DemosCtor, IdentitiesCtor, approve, transactionTransport, validateMnemonic, anchorJournal, indexedDB, locks, clock } = {}) {
  if (typeof DemosCtor !== 'function') throw new TypeError('createSdkWalletSession requires the Demos SDK class as DemosCtor');
  const transport = readTransport(transactionTransport), activatedChains = new Set();
  // The testnet pin of an approved testnet-tp1 transport; reset whenever the unlocked wallet is dropped.
  const pin = transport?.tp1 ? createTp1Pin({ transport }) : null;
  // Explicit caller-owned atomic journal. RAM implementations are offline
  // evidence only; production persistence/recovery is a separate integration.
  const journal = anchorJournal && ['get', 'put', 'withWalletLock'].every((k) => typeof anchorJournal[k] === 'function') ? anchorJournal : null;
  let boundJournal = null;
  const activeJournal = () => (pin ? (boundJournal?.journal ?? journal) : journal);
  // The CREATE kinds a testnet-tp1 session sends. sendTransaction and the write profile both read this.
  const tp1CreateKinds = () => (transport?.tp1 && activeJournal() ? [DEVNET_AGREEMENT_STORAGE_KIND] : []);
  const anchorLane = (address) => JSON.stringify([transport.network,
    transport.tp1 ? transport.chainIdentity : transport.devnetAgreement ? transport.transportBinding.chainIdentity : DACS_STORAGE_ANCHOR_CHAIN_IDENTITY, address]);

  // Live authority: the SDK instance holding the keypair, and the phrase kept
  // only for the explicit local backup view. Both are dropped by lock().
  let live = null;
  let generation = 0;
  let busy = false;

  const publicView = () => (live
    ? {
        address: live.address,
        publicKey: live.address.slice(2),
        network: transport ? transport.network : EMBEDDED_NETWORK,
        evidenceMode: !transport ? EMBEDDED_EVIDENCE_MODE : transport.held ? HELD_EVIDENCE_MODE : transport.tp1 ? TP1_EVIDENCE_MODE
          : transport.devnetNative ? DEVNET_NATIVE_EVIDENCE_MODE : TRANSPORT_EVIDENCE_MODE,
      }
    : null);

  function discard() {
    generation += 1;
    boundJournal = null;
    pin?.reset();
    const previous = live;
    live = null;
    if (previous) {
      previous.mnemonic = null;
      try {
        previous.demos.disconnect();
      } catch {
        // The instance is unreachable either way once the reference is gone.
      }
    }
  }

  async function open(mnemonic) {
    const demos = new DemosCtor();
    const getNetworkInfo = demos.getNetworkInfo?.bind(demos);
    if (getNetworkInfo) demos.getNetworkInfo = async () => { const answer = await getNetworkInfo(); txSignatureText(answer, '', activatedChains); return answer; };
    await demos.connectWallet(mnemonic, { algorithm: 'ed25519' });
    const address = String(demos.getAddress()).toLowerCase();
    if (!ADDRESS.test(address)) {
      demos.disconnect();
      throw new EmbeddedWalletError('sdk_error', 'Demos SDK produced an unexpected address format');
    }
    discard();
    live = { demos, address, mnemonic };
    // A session that cannot install its signer, boundary, clock or transport is dropped: no instance without them stays reachable.
    if (pin) try {
      const innerSigner = createInnerSigner({ profile: transport.profile }), started = generation;
      const rpcUrl = () => demos.rpc_url, readStopped = createStopStateReader();
      const liveness = () => {
        if (generation !== started || live?.demos !== demos) return 'locked';
        try { pin.digest(); return true; } catch { return 'tp1_binding_required'; }
      };
      const boundary = createSessionBoundary({ address, pin, readStopped, liveness, innerSigner, rpcUrl,
        transportRpcUrl: transport.rpcUrl, indexedDB, locks, clock, savedCauses: SAVED_CAUSES });
      innerSigner.install(demos, { sendStepLive: () => boundary.sendStep() !== null });
      const auth = { demos, address, rpcAuthClock: createRpcAuthClock({ walletId: address, indexedDB }), innerSigner, sessionBoundary: boundary };
      installEffectTransport(demos, { ...auth, pin, transportRpcUrl: transport.rpcUrl, clock });
      Object.assign(live, { boundary, innerSigner, rpcUrl, readStopped, liveness, auth });
    } catch (error) { discard(); throw error; }
    return publicView();
  }

  async function exclusive(task) {
    if (busy) throw new EmbeddedWalletError('busy', 'another wallet operation is in progress');
    busy = true;
    try {
      return await task();
    } finally {
      busy = false;
    }
  }

  async function approved(request) {
    if (typeof approve !== 'function') throw new EmbeddedWalletError('not_configured', 'no approval handler is configured for this wallet');
    const startedAt = generation;
    const answer = await approve(request);
    if (startedAt !== generation || !live) throw new EmbeddedWalletError('locked', 'the wallet was locked or replaced while waiting for approval');
    if (answer !== true) throw new EmbeddedWalletError('user_rejected', 'the request was not approved');
  }

  async function resume(params, effect, context) {
    const lane = effectLane(params), [kind, , purpose, hash] = JSON.parse(lane);
    if (kind === 'pay' || kind === 'create') {
      Object.assign(context, { lane, boundary: live.boundary, resume: true });
      throw new EmbeddedWalletError('signed_relay_recovery_unavailable', 'Read the retained transaction history. The wallet cannot resend it.');
    }
    await pin.ensure();
    const spec = messageEffect(effect, transport.pinVersion), { address, boundary } = live;
    if (purpose !== spec.purpose) throw refuse('eb_resume_not_allowed');
    await approved({ method: 'sign', address, message: 'Submit the retained signature for message hash ' + hash });
    return { submitted: submitted(await boundary.resume({ lane, ...spec, again: effect.again === true && startPurposes.has(purpose) }), lane) };
  }

  // A portal hostname can itself start with the reserved "dacs-" prefix.
  // Match the portal challenges from challenges.mjs and routes.mjs, including
  // the binding fields in their sorted order. The server verifies freshness.
  function isPortalLoginShape(message, address) {
    const origin = globalThis.location?.origin;
    if (!origin || origin === 'null' || message.includes('\r')) return false;
    const prefix = [
      `${new URL(origin).host} requests a DACS wallet signature`, '',
      'Sign in to your DACS plugin account with this wallet. This does not move funds.', '',
      `origin: ${origin}`, 'purpose: account-login', `address: ${address}`,
      'account: new-or-existing-by-wallet', '',
    ].join('\n');
    if (!message.startsWith(prefix)) return false;
    const fields = message.slice(prefix.length).split('\n');
    const [client, interaction, resource, scopes, nonce, issued, expires] = fields;
    return fields.length === 7 && /^client: .+$/.test(client) && /^interaction: .+$/.test(interaction)
      && resource === `resource: ${origin}/mcp` && /^scopes: .+$/.test(scopes)
      && validChallengeSuffix(nonce, issued, expires);
  }

  function isPortalLogin(message, address) {
    return message.startsWith('dacs-') && isPortalLoginShape(message, address);
  }

  function validChallengeSuffix(nonce, issued, expires) {
    return /^nonce: [A-Za-z0-9_-]{22}$/.test(nonce)
      && /^issued-at: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(issued)
      && /^expires-at: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(expires);
  }

  function isPortalLinkShape(message, address) {
    const origin = globalThis.location?.origin;
    if (!origin || origin === 'null' || message.includes('\r')) return false;
    const prefix = [
      `${new URL(origin).host} requests a DACS wallet signature`, '',
      'Link this wallet to the DACS plugin account below. Only sign if you started this from your own ChatGPT conversation: the account holder will be able to sign in with this wallet. This does not move funds.', '',
      `origin: ${origin}`, 'purpose: link-wallet', `address: ${address}`, '',
    ].join('\n');
    if (!message.startsWith(prefix)) return false;
    const fields = message.slice(prefix.length).split('\n');
    const [account, wallets, linkExpires, linkNonce, nonce, issued, expires] = fields;
    return fields.length === 7 && /^account: acct_[A-Za-z0-9_-]{16}$/.test(account)
      && /^account-wallets: (?:none linked yet|[1-9]\d* linked, first 0x[a-f0-9]{8}…[a-f0-9]{6})$/.test(wallets)
      && /^link-expires: [1-9]\d{12}$/.test(linkExpires)
      && /^link-nonce: [A-Za-z0-9_-]{22}$/.test(linkNonce)
      && validChallengeSuffix(nonce, issued, expires);
  }

  function isPortalLink(message, address) {
    return message.startsWith('dacs-') && isPortalLinkShape(message, address);
  }

  // Matches one whole challenge by position: this portal's header for the
  // unlocked wallet, every binding field in its form, the closing lines, no more.
  function isPortalChallenge(message, address, { purpose, statement, binding }) {
    const origin = globalThis.location?.origin;
    if (!message.startsWith('dacs-') || !origin || origin === 'null') return false;
    const prefix = [
      `${new URL(origin).host} requests a DACS wallet signature`, '', statement, '',
      `origin: ${origin}`, `purpose: ${purpose}`, `address: ${address}`, '',
    ].join('\n');
    if (!message.startsWith(prefix)) return false;
    const lines = message.slice(prefix.length).split('\n');
    if (lines.length !== binding.length + 3 || !binding.every(([name], index) => lines[index].startsWith(`${name}: `))) return false;
    const fields = Object.fromEntries(binding.map(([name], index) => [name, lines[index].slice(name.length + 2)]));
    // The patterns run first, so a function reads only well-formed fields.
    return binding.every(([name, form]) => typeof form === 'function' || form.test(fields[name]))
      && binding.every(([name, form]) => typeof form !== 'function' || form(fields) === fields[name])
      && validChallengeSuffix(...lines.slice(binding.length));
  }

  function isSessionBeginProof(message, address) {
    if (!message.startsWith(`${SESSION_BEGIN_PREFIX}{`)) return false;
    let body;
    try { body = JSON.parse(message.slice(SESSION_BEGIN_PREFIX.length)); } catch { return false; }
    if (!isPlainObject(body) || Object.keys(body).length !== SESSION_BEGIN_KEYS.length || !SESSION_BEGIN_KEYS.every((k) => Object.hasOwn(body, k))) return false;
    const pin = body.listingPin;
    if (!isPlainObject(pin) || Object.keys(pin).length !== SESSION_BEGIN_LISTING_KEYS.length || !SESSION_BEGIN_LISTING_KEYS.every((k) => Object.hasOwn(pin, k))) return false;
    const buyer = `${SELLER_CLAIM_PREFIX}${address.slice(2)}`;
    return body.buyer === buyer && typeof body.seller === 'string' && SESSION_BEGIN_DID.test(body.seller) && body.seller !== buyer
      && typeof body.jobId === 'string' && SESSION_BEGIN_JOB_ID.test(body.jobId)
      && typeof body.requestId === 'string' && SESSION_BEGIN_UUID_V4.test(body.requestId)
      && typeof body.scopeHash === 'string' && HASH.test(body.scopeHash)
      && Number.isSafeInteger(body.expiresAt) && body.expiresAt >= 0
      && typeof pin.listingId === 'string' && SESSION_BEGIN_LISTING_ID.test(pin.listingId)
      && Number.isSafeInteger(pin.version) && pin.version >= 1
      && typeof pin.contentHash === 'string' && HASH.test(pin.contentHash)
      && `${SESSION_BEGIN_PREFIX}${canonicalValue(body)}` === message;
  }

  async function sign(params, effect) {
    const message = Array.isArray(params) ? params[0] : undefined;
    if (!Array.isArray(params) || params.length !== 1 || typeof message !== 'string') {
      throw new EmbeddedWalletError('invalid_params', 'sign expects params: [message string]');
    }
    // A transaction is authorised by a signature over its hash, or over
    // "demos-tx:v1:<chainId>:<hash>". Message signing never produces either.
    // The SDK preserves a leading U+FEFF. Also refuse transaction forms
    // seen by verifiers that drop it when decoding the signed bytes.
    const signedText = new TextDecoder().decode(new TextEncoder().encode(message));
    // Only the approved DACS protocol formats need the upstream raw signing option.
    const raw = /^dacs-(?:bundle-presentation|payee-bound-agreement|listing|evidence|composite|finality-commitment):v1:[0-9a-f]{64}$/.test(message)
      || message.startsWith('dacs-seller-http:v1:delegation:{')
      || isSessionBeginProof(message, live.address)
      || message.startsWith('dacs-chatgpt-plugin/fixture-sr2-write/v1:dacs3:agreement:')
      || isPortalLogin(message, live.address)
      || isPortalLink(message, live.address)
      || PORTAL_CHALLENGES.some((challenge) => isPortalChallenge(message, live.address, challenge));
    if ((!raw && /^(?:dacs-|demos-l2ps:|l2ps-settlement:|l2ps-im:|demos-web2:|dw2p$)/.test(signedText))
      || signedText.startsWith('\uFEFF') || TX_HASH_MESSAGE.test(signedText) || signedText.startsWith(TX_DOMAIN_PREFIX)) {
      throw new EmbeddedWalletError('transaction_preimage_refused', 'a transaction hash or transaction signing string is not signed as a message');
    }
    const { address, demos, innerSigner, boundary, rpcUrl, readStopped, liveness } = live;
    const prompt = () => approved({ method: 'sign', address, message });
    const signMessage = async () => {
      try { return await demos.signMessage(message, { algorithm: 'ed25519', raw }); }
      catch (error) { if (pin && live?.demos !== demos) throw refuse('locked'); throw error; }
    };
    if (!pin) {
      const purchase = effect !== undefined || /^(?:dacs-(?:bundle-presentation|payee-bound-agreement|session-begin|seller-http):|dacs-chatgpt-plugin\/fixture-sr2-write\/v1:dacs3:agreement:)/.test(message)
        || /^purpose: (?:approve-purchase|agreement-create-claim|offline-agreement-browser-session)$/m.test(message);
      const started = generation, refresh = effect?.approvalRefresh, current = effect?.approval;
      const held = () => new EmbeddedWalletError('approval_consumed', 'This purchase signature is on hold. Check the saved purchase.');
      if (purchase && (typeof refresh !== 'function' || typeof current !== 'function')) throw held();
      await prompt();
      if (purchase) {
        let ready = false;
        try { ready = await refresh() === true && current() === true; } catch { /* An unreadable check stays held. */ }
        stillCurrent(started);
        if (!ready) throw held();
      }
      return signatureAnswer(await signMessage(), address);
    }
    const bytes = new TextEncoder().encode(message);
    if (isPortalLoginShape(message, address) || isPortalLinkShape(message, address)) {
      const digest = () => connectionDigest(pin, transport.rpcUrl, rpcUrl);
      const before = digest(), version = pin.generation();
      const checkStop = async () => { if (await readStopped() !== false) throw refuse('writes_stopped'); };
      await checkStop();
      await prompt();
      innerSigner.armExempt({ bytes, async finalReads() { pin.check(await pin.refresh()); await checkStop(); },
        finalNow() {
          const admitted = liveness(); if (admitted !== true) throw refuse(admitted);
          const current = digest();
          if (!current || !before) throw refuse('tp1_local_binding_invalid');
          if (current !== before || version !== pin.generation()) throw refuse('tp1_local_binding_changed');
        } });
      try { return signatureAnswer(await signMessage(), address); } finally { innerSigner.disarm(); }
    }
    const spec = messageEffect(effect, transport.pinVersion);
    await prompt();
    const lane = JSON.stringify(['msg', spec.identity.operationId, spec.purpose, await sha256HexOfText(message)]);
    let answer;
    const pass = await boundary.message({ ...spec, lane, bytes, async sign(arm) {
      arm();
      answer = signatureAnswer(await signMessage(), address);
    } });
    return { ...answer, submitted: submitted(pass, lane) };
  }

  function signatureAnswer(signed, address) {
    const signature = String(signed?.data ?? '').toLowerCase();
    if (signed?.type !== 'ed25519' || !SIGNATURE_HEX.test(signature)) {
      throw new EmbeddedWalletError('sdk_error', 'Demos SDK produced an unexpected signature format');
    }
    // Bare 128-hex of the 64-byte Ed25519 signature over the exact UTF-8 bytes.
    return { signature: signature.replace(/^0x/, ''), type: 'ed25519', address };
  }

  async function web2ProofPayload(params) {
    if (typeof IdentitiesCtor !== 'function') throw new EmbeddedWalletError('not_configured', 'Demos Identities is not available in this runtime');
    if (Array.isArray(params) && params.length) throw new EmbeddedWalletError('invalid_params', 'getWeb2IdentityProofPayload takes no parameters');
    const { address } = live;
    await approved({ method: 'getWeb2IdentityProofPayload', address, purpose: 'Create a legacy Demos proof over "dw2p". It is not bound to a handle and cannot be used on networks requiring bound proofs. Nothing is sent.' });
    // This parameterless local operation explicitly requests the legacy proof shown above.
    if (pin) await pin.ensure();
    const proof = await new IdentitiesCtor().createWeb2ProofPayload(live.demos, undefined, { legacy: true });
    if (typeof proof !== 'string' || !proof.startsWith('demos:dw2p:ed25519:')) {
      throw new EmbeddedWalletError('sdk_error', 'Demos SDK produced an unexpected proof format');
    }
    return proof;
  }

  // ---------------- writes (only with a valid transport) ----------------

  // The unlocked session a write started on; anything else is a lock.
  function stillCurrent(started) {
    if (started !== generation || !live) throw new EmbeddedWalletError('locked', 'the wallet was locked or replaced; nothing was sent');
  }

  // Public SDK seam: Demos.connect(rpc_url) probes the URL (GET) and then
  // routes every SDK node call there.
  async function connectRpc(demos, started) {
    if (demos.rpc_url !== transport.rpcUrl) {
      try {
        const connect = () => demos.connect(transport.rpcUrl);
        if (pin) await live.boundary.replaceConnection(connect);
        else await connect();
      } catch (error) {
        if (error instanceof EffectBoundaryRefusal) throw error;
        stillCurrent(started);
        throw new EmbeddedWalletError('upstream_unavailable', 'the configured Demos node could not be reached; nothing was signed');
      }
    }
    stillCurrent(started);
    if (demos.rpc_url !== transport.rpcUrl) throw new EmbeddedWalletError('upstream_unavailable', 'the configured Demos node could not be reached; nothing was signed');
  }

  // A read through the SDK's public nodeCall. A failed read comes back from
  // the SDK as an error envelope, never as a usable value. Under a testnet pin
  // the envelope holds the transport's error: the relay's node route answers
  // 403 only to a browser whose relay access it refuses.
  async function nodeRead(demos, started, message, data, accept) {
    let value;
    try {
      value = await demos.nodeCall(message, data);
    } catch {
      value = undefined;
    }
    stillCurrent(started);
    if (pin && value?.result === 500 && value.response?.status === 403) throw sourceRefusal('relay_access_denied');
    if (!accept(value)) throw new EmbeddedWalletError('upstream_unavailable', `the configured Demos node did not answer ${message}; nothing was signed`);
    return value;
  }

  async function nextNonce(demos, started, address) {
    const current = await nodeRead(demos, started, 'getAddressNonce', { address }, (v) => Number.isSafeInteger(v) && v >= 0);
    return current + 1;
  }

  const readNetwork = (demos, started) => nodeRead(demos, started, 'getNetworkInfo', {}, () => true);

  // The pinned chain's view in `answer`. An answer without one, or with another view than the `approved` one, refuses.
  // The view to approve needs the node's genesis read now; a cached reading is enough to compare a later answer with it.
  async function pinnedView(answer, approved) {
    const { chainIdentity } = await (approved === undefined ? pin.refresh() : pin.ensure());
    const view = chainView(answer, chainIdentity);
    if (view === null || (approved !== undefined && view !== approved)) throw new EmbeddedWalletError('payload_mismatch', 'the node does not answer for the approved chain');
    return view;
  }

  async function approvedWrite(started, request) {
    if (typeof approve !== 'function') throw new EmbeddedWalletError('not_configured', 'no approval handler is configured for this wallet');
    const answer = await approve(request);
    stillCurrent(started);
    if (answer !== true) throw new EmbeddedWalletError('user_rejected', 'the request was not approved; nothing was signed');
  }

  // SDK confirm (node validation; nothing is executed). A thrown "[Confirm]"
  // error is the node's refusal, and its reason is kept in the message;
  // anything else means it could not be asked and is not echoed.
  async function confirmed(run, started) {
    let validity;
    try {
      validity = await run();
    } catch (error) {
      if (/^\[Confirm\]/.test(String(error?.message))) throw new EmbeddedWalletError('confirm_rejected', `the node refused to validate this transaction; it was not broadcast${confirmRefusalSuffix(error.message)}`);
      if (pin) throw new EmbeddedWalletError('confirm_unknown', 'the node gave no clear answer to the validation; it was not broadcast');
      stillCurrent(started);
      throw new EmbeddedWalletError('upstream_unavailable', 'the transaction could not be validated by the configured node; it was not broadcast');
    }
    if (pin && confirmationClass(validity) === 'unknown') throw new EmbeddedWalletError('confirm_unknown', 'the node gave no clear answer to the validation; it was not broadcast');
    const tx = validity?.response?.data?.transaction;
    if (validity?.result !== 200 || validity?.response?.data?.valid !== true || !tx || typeof tx.hash !== 'string' || !HASH.test(tx.hash.toLowerCase().replace(/^0x/, ''))) {
      throw new EmbeddedWalletError('confirm_rejected', 'the node did not validate this transaction; it was not broadcast');
    }
    return validity;
  }

  // Exactly one SDK broadcast. From here on nothing is retried and a lock no
  // longer changes the answer: the request may already have reached the node.
  async function broadcastOnce(demos, validity, nonce) {
    const sentHash = validity.response.data.transaction.hash, hash = sentHash.toLowerCase().replace(/^0x/, '');
    let res;
    try {
      res = await demos.broadcast(validity);
    } catch {
      res = null;
    }
    // An acceptance names the transaction that was sent.
    if (broadcastTaken(res, sentHash)) return { hash, nonce, status: 'broadcast_accepted', ...(transport.devnetNative && res.writeProof?.disposition==='included' && res.writeProof.receipt?.hash===hash ? {writeProof:structuredClone(res.writeProof)} : {}), evidenceMode: transport.devnetNative ? DEVNET_NATIVE_EVIDENCE_MODE : TRANSPORT_EVIDENCE_MODE };
    // Any other answer, also a refusal, comes after the node or a relay was given the transaction: only the chain settles it.
    throw broadcastUnknown(hash, nonce);
  }

  const review = pin ? ' The external security review is on hold.' : '';
  const maxWriteOs = 50n * OS_PER_DEM;
  const maxSignedBytes = 1_048_576;
  async function transactionConsent(operationId, plan, debit, address, transaction) {
    if (!pin) return null;
    const create = plan.kind === DEVNET_AGREEMENT_STORAGE_KIND;
    if (create && debit.totalOs > maxWriteOs) throw new EmbeddedWalletError('unsupported', 'The write is above the 50 DEM ceiling per write.');
    const { network, chainIdentity, pinVersion } = transport;
    const lane = transactionLane(operationId, plan);
    function project(c) {
      const postFork = typeof c?.amount === 'string';
      // Endpoint and lease details are checked live, outside the stable consent revision.
      const op = create && (c ?? plan.transaction.content).data[1];
      const operation = op && { ...op, metadata: { ...op.metadata, networkBinding: undefined } };
      const terms = create ? { kind: plan.kind, operation, contentHash: plan.contentHash, envelopeHash: plan.envelopeHash }
        : { kind: 'native', amountOs: (c ? osOf(c.amount, postFork) : plan.amountOs).toString(), to: c ? c.to.toLowerCase() : plan.to };
      return canonicalValue({ ...terms, owner: c ? c.from : address, nonce: c ? c.nonce : plan.nonce,
        network: c && Object.hasOwn(c, 'network') ? c.network : network, pinVersion,
        chainIdentity: c && Object.hasOwn(c, 'chainIdentity') ? c.chainIdentity : chainIdentity,
        debit: { totalOs: debit.totalOs.toString(), gasOs: debit.gasOs.toString(), amountOs: debit.amountOs.toString(),
          networkFeeOs: debit.networkFeeOs.toString(), rpcFeeOs: debit.rpcFeeOs.toString(), additionalFeeOs: debit.additionalFeeOs.toString() } });
    }
    const scope = project();
    const identity = { operationId, pinVersion, approvalRevision: await sha256HexOfText(scope) };
    return { lane, identity, approvedHash: await sha256HexOfText(JSON.stringify(transaction)), matches: content => project(content) === scope };
  }

  // After a reload the saved record answers for a broadcast that started: nothing is asked, signed or sent again.
  async function checkOpenBroadcast(operationId, plan, started) {
    stillCurrent(started);
    const open = await live.boundary.openBroadcast(transactionLane(operationId, plan));
    if (open) throw broadcastUnknown(open.hash, open.nonce);
    stillCurrent(started);
  }

  // Sets the request's lane and reads its saved records before anything can be signed. A failed read signs nothing.
  async function openLane(operationId, plan, started, context) {
    if (!pin) return;
    Object.assign(context, { lane: transactionLane(operationId, plan), boundary: live.boundary });
    context.openingHash = (await context.boundary.history(context.lane)).hash;
    await checkOpenBroadcast(operationId, plan, started);
  }

  const leaseRecords = (address, lane) => createLeaseRecords({ address, lane, indexedDB, locks, clock,
    network: transport.network, chainIdentity: transport.chainIdentity, bindingUrl: transport.bindingUrl });

  const unsavedGrants = new Map();
  const unsavedKey = (address, lane) => JSON.stringify([address, lane]);

  // Save the purchase access used by this request. A later connection can have different access.
  async function bindingPhase(phase, init, context, address, started) {
    const capability = init.headers[RELAY_ACCESS_HEADER];
    if (!pin || phase !== 'signature') return postToNetworkBinding(transport.bindingUrl, init, pin, clock);
    const records = context.lease = leaseRecords(address, context.lane);
    context.linked = capability !== undefined;
    const unused = async state => {
      context.requestState = state;
      await records.unused(context.passId, state).catch(() => {});
    };
    context.requestState = 'not-requested';
    await records.ask(context.passId, capability ?? null);
    try { stillCurrent(started); } catch (error) { await unused('not-requested'); throw error; }
    context.requestState = null;
    const answer = await postToNetworkBinding(transport.bindingUrl, init, pin, clock);
    const { leaseId, error } = answer.result;
    if ([403, 409].includes(answer.status) && typeof error === 'string' && leaseId === undefined) await unused('refused');
    if (answer.httpOk && !error) {
      try {
        await records.granted(context.passId, leaseId);
        if (context.linked) context.saveKey = async (hash, text) => {
          const content = JSON.parse(text), referenceBlock = content.reference_block;
          if (!HASH.test(hash) || await sha256HexOfText(text) !== hash) throw refuse('payload_mismatch');
          stillCurrent(started);
          const sentAt = performance.now();
          const { httpOk, result } = await postToNetworkBinding(transport.rpcUrl, {
            headers: { 'content-type': 'application/json', identity: 'ed25519:' + address, [RELAY_ACCESS_HEADER]: capability },
            credentials: 'same-origin', redirect: 'error',
            body: JSON.stringify({ method: 'saveKey', lane: context.lane, leaseId, hash, referenceBlock, content }),
          }, pin, clock);
          stillCurrent(started);
          if (!httpOk || result.error !== undefined || result.saved !== true || JSON.stringify(result.content) !== text || result.hash !== hash || result.referenceBlock !== referenceBlock
            || !Number.isSafeInteger(result.validForMs) || result.validForMs <= 0
            || result.lane !== context.lane || result.leaseHash !== await sha256HexOfText(leaseId)) throw refuse('eb_lease_unknown');
          // Start the server's remaining lifetime at request departure, charging the full round trip.
          context.keyDeadline = sentAt + result.validForMs;
        };
      }
      catch (failure) {
        if (context.linked) {
          const fenceFailed = failure.code === 'tp1_fence_timeout' || failure.code === 'eb_fence_failed';
          if (typeof leaseId === 'string' && /^[0-9a-f]{32}$/.test(leaseId)) {
            const leaseHash = await sha256HexOfText(leaseId);
            context.unsaved = { passId: context.passId, leaseHash, capability };
            unsavedGrants.set(unsavedKey(address, context.lane), context.unsaved);
            if (!fenceFailed) await records.unused(context.passId, 'unsaved', leaseHash).catch(() => {});
          }
        } else if (typeof leaseId === 'string' && leaseId) {
          await unused('unsaved');
          // This call still has the ID. Release it once, without reusing the signature request's authentication.
          await postToNetworkBinding(transport.bindingUrl, {
            headers: { 'content-type': 'application/json' },
            credentials: 'same-origin', body: JSON.stringify({ phase: 'release', address, leaseId }),
          }, pin, clock).catch(() => {});
        }
        throw failure;
      }
    }
    return answer;
  }

  async function giveBackLease(lane, readOnly = false, options) {
    if (!live || !pin || JSON.parse(lane)[0] === 'msg') return 'unknown';
    const { address, boundary } = live, started = generation;
    const key = unsavedKey(address, lane), unsaved = options?.unsaved ?? unsavedGrants.get(key);
    const state = await leaseRecords(address, lane).giveBack(() => boundary.history(lane), readOnly ? null : async (body, capability) => {
      stillCurrent(started);
      const { httpOk, result } = await postToNetworkBinding(transport.bindingUrl, {
        headers: { 'content-type': 'application/json', [RELAY_ACCESS_HEADER]: capability },
        credentials: 'same-origin', body: JSON.stringify(body),
      }, pin, clock);
      return httpOk ? result : null;
    }, () => boundary.laneHeld(lane), unsaved ? { ...options, unsaved } : options);
    if (['ended', 'key-called', 'refused', 'not-requested'].includes(state) && unsavedGrants.get(key) === unsaved) unsavedGrants.delete(key);
    return state;
  }

  // The public answer of a testnet-tp1 payment or CREATE that did not finish, from its lane's saved records.
  async function laneAnswer(error, { lane, boundary, hash, nonce, openingHash, passId, resume, linked, keyCalled, requestState, unsaved }) {
    const laneBusy = await boundary.laneHeld(lane);
    const history = await boundary.history(lane).catch(() => null), records = history?.records, last = records?.at(-1);
    const held = records?.findLast(({ kind }) => kind === 'signed-held' || kind.endsWith('-withheld'));
    // Another tab may still sign or send: it kept the wallet, held this lane's lock before the read, or its record
    // leaves the next step open. `eb_lane_not_empty` was found while this tab held the wallet.
    const open = last?.kind === 'signing-started' || last?.kind === 'signed';
    const elsewhere = error?.code === 'tp1_fence_timeout' || (open && last.passId !== passId && error?.code !== 'eb_lane_not_empty')
      || (records?.length === 0 && laneBusy);
    // Only a readable history read after the lane was free proves that nothing left the wallet. Unreadable records answer unknown.
    const answer = boundaryAnswer(error, { lane, hash: hash ?? history?.hash ?? openingHash ?? undefined, nonce,
      kinds: elsewhere || !records ? undefined : records.map(({ kind }) => kind),
      suspended: held?.cause && { lane, kind: held.kind, code: held.cause.code } });
    if (linked && !keyCalled) {
      const saved = live?.boundary === boundary ? await giveBackLease(lane, !!requestState, { unsaved }) : 'unknown';
      const state = answer.data.lease = saved === 'missing' ? requestState ?? 'unknown' : saved;
      if (answer.state !== 'unknown') {
        if (state === 'key-called') answer.message = `The wallet may have signed. ${HELD_UNTIL}`;
        else if (state === 'not-requested') answer.message = "No permission was requested. Nothing was signed or sent. This purchase can't go on. You can ask to cancel this purchase.";
        else if (state === 'refused') answer.message = "The server refused permission. Nothing was signed or sent. This purchase can't go on. You can ask to cancel this purchase.";
        else if (state === 'unsaved') answer.message = `The wallet could not save the permission for signing. Nothing was signed or sent. The return is unconfirmed. ${HELD_UNTIL} Use “Ask again” to check the return.`;
        else if (state === 'ended') answer.message = 'The unused permission was given back. Nothing was signed or sent.';
        else if (state === 'held') answer.message = `The server has not confirmed that the permission was given back. ${HELD_UNTIL} Use “Ask again” to check the return.`;
        else answer.message = `The wallet cannot confirm the permission request. ${HELD_UNTIL}`;
      }
    } else if (linked && answer.state === 'withheld') {
      // The key was called and nothing left the wallet. Only a saved record proves that there is a signature.
      const made = records.some(({ kind }) => kind === 'signed') ? 'A signature was made' : 'The wallet may have made a signature';
      answer.message = `${made} for this ${JSON.parse(lane)[0] === 'pay' ? 'payment' : 'Agreement'}, but nothing was sent. ${HELD_UNTIL}`;
    }
    const code = resume ? error.code : answer.code, cause = answer.cause !== code && answer.cause;
    return { success: false, data: { ...answer.data, state: answer.state }, error: { code, message: resume ? error.message : answer.message, ...(cause && { cause }) } };
  }

  // Marks `attempt` when the broadcast starts and keeps the broadcast's own failure for sendFailure.
  async function runTransaction(consent, started, attempt, context, { confirm, beforeBroadcast, broadcast, ...rest }) {
    const steps = { ...rest, beforeBroadcast: () => beforeBroadcast().catch((error) => {
      // The lane saves this refusal. A code the relay made up is dropped, or the record would show it as the wallet's own.
      if (pin && error?.fromRelay && !knownRefusal(error)) error.code = 'relay_refusal';
      throw error;
    }), async confirm() {
      try { return await confirm(); } catch (error) { attempt.confirmation = error; throw error; }
    }, async broadcast() {
      attempt.started = true;
      try { return await broadcast(); } catch (error) { attempt.failure = error; throw error; }
    } };
    if (!consent) {
      await steps.prepare();
      await steps.sign();
      await steps.beforeConfirm();
      await steps.confirm();
      await steps.beforeBroadcast();
      return steps.broadcast();
    }
    stillCurrent(started);
    const approval = () => generation === started || 'locked';
    const { boundary, innerSigner } = live;
    const beforeKey = async (hash, content) => {
      if (context.linked) await context.saveKey(hash, content);
      const restore = await context.lease.callKey(context.passId);
      context.keyCalled = true;
      return async () => {
        await restore();
        context.keyCalled = false;
      };
    };
    const sign = (handle, journalLock) => steps.sign(spec => innerSigner.armStep({ ...spec, handle, kind: 'transaction',
      beforeKey: context.lease && beforeKey, keyCurrent: () => context.keyDeadline === undefined
        || performance.now() < context.keyDeadline }), { handle, journalLock });
    // Every record of this pass carries this id, so its records can be told from another tab's.
    const passId = context.passId = crypto.randomUUID();
    const { outcomes } = await boundary.transaction({ ...steps, sign, passId, lane: consent.lane, identity: consent.identity, approvedHash: consent.approvedHash, approval });
    const final = outcomes.at(-1);
    if (final.state === 'unknown') throw attempt.confirmation ?? attempt.failure ?? final.cause;
    return final.result;
  }

  async function recheckFees(demos, started, debit, feeLimitOs = null) {
    const fee = await nodeRead(demos, started, 'getNetworkParameters', {}, isPlainObject);
    const current = nativeDebit({ amountOs: debit.amountOs }, fee);
    if (current && feeLimitOs !== null) keepFeeLimit(current, feeLimitOs);
    if (!current || current.networkFeeOs !== debit.networkFeeOs || current.rpcFeeOs !== debit.rpcFeeOs) {
      throw new EmbeddedWalletError('payload_mismatch', 'The transaction fees changed during approval.');
    }
  }

  async function signApproved({ demos, transaction, nonce, consent, arm, matches, started, view, checkEnvelope, refresh, payBy }) {
    const tx = structuredClone(transaction);
    let network, chainIdentity;
    if (pin) {
      ({ chainIdentity } = await pin.refresh());
      stillCurrent(started);
    }
    if (refresh) {
      let ready = false;
      try { ready = await refresh() === true; } catch { /* No confirmation. */ }
      stillCurrent(started);
      if (!ready) throw new EmbeddedWalletError('approval_consumed', 'This purchase is on hold. Check the saved purchase.');
    }
    if (pin) {
      // The inner signer runs both in the tick in which it uses the key, on the one answer the runtime signs with.
      arm({ tx, signatureText: () => readableForkAnswer(network) ? txSignatureText(network, tx.hash, activatedChains) : null,
        check(content) {
          // The end of the payment on this page's steady clock. One that came unreadable is over.
          if (payBy !== undefined && !(performance.now() < payBy)) return 'approval_consumed';
          if (chainView(network, chainIdentity) !== view) return 'payload_mismatch';
          if (!matches(content) || !consent.matches(content) || !heightFixesUnit(network, content.reference_block)) return false;
          const contentText = JSON.stringify(content);
          if (typeof contentText !== 'string' || JSON.stringify(JSON.parse(contentText)) !== contentText) return 'payload_mismatch';
          const candidate = { ...tx, signature: signatureShape };
          if (utf8Length(JSON.stringify(candidate)) > maxSignedBytes) return 'eb_signed_bytes_invalid';
          return checkEnvelope ? checkEnvelope(candidate) : true;
        } });
    }
    try {
      return await signWithNetworkAnswer(demos, tx, { nonce }, pin && (answer => { network = answer; }));
    } catch (error) {
      stillCurrent(started);
      if (error instanceof EffectBoundaryRefusal || error instanceof EmbeddedWalletError) throw error;
      const anchor = transaction.content.type === 'storageProgram';
      throw new EmbeddedWalletError('sdk_error', anchor ? 'the SDK could not sign the anchor; nothing was sent' : 'the Demos SDK could not sign this transaction; nothing was sent');
    }
  }

  async function sendTransaction(params, effect, context, feeCeilingOs) {
    if (!Array.isArray(params) || params.length !== 1) throw new EmbeddedWalletError('invalid_params', 'sendTransaction expects params: [transaction]');
    const tx = params[0];
    const sourceCreate = ((transport.tp1 || transport.devnetAgreement) && tx?.kind === DEVNET_AGREEMENT_STORAGE_KIND)
      || (transport.devnetSettlement && tx?.kind === DEVNET_SETTLEMENT_STORAGE_KIND)
      || (transport.devnetDelivery && tx?.kind === DEVNET_DELIVERY_STORAGE_KIND)
      || (transport.devnetDemo && tx?.kind === DEVNET_DEMO_STORAGE_KIND);
    if (transport.devnetNative && !sourceCreate && (tx?.kind === DACS_STORAGE_ANCHOR_KIND || tx?.content?.type !== 'native')) throw new EmbeddedWalletError('held_for_review',pin ? HELD_MESSAGE : 'the native-only source capability does not enable this CREATE, listing or identity write');
    const operationId = effect?.operationId;
    const purchase = tx?.content?.type === 'native' || (sourceCreate && tx.kind === DEVNET_AGREEMENT_STORAGE_KIND);
    if ((purchase && (!pin || effect?.approvalRefresh !== undefined)) || effect?.purpose === 'payment' || effect?.purpose === 'agreementCreate') {
      if (typeof effect?.approvalRefresh !== 'function') throw new EmbeddedWalletError('approval_consumed', 'This purchase needs a current signature check.');
      context.refresh = effect.approvalRefresh;
    }
    if (pin && !nonempty(operationId)) throw new EmbeddedWalletError('tp1_effect_context_required', 'This transaction needs an approved operation.');
    if (tx?.kind === DACS_STORAGE_ANCHOR_KIND || sourceCreate) return storageProgramAnchor(tx, operationId, context, feeCeilingOs);
    if (tx?.content?.type === 'storageProgram') return storageProgramCreate(tx);
    const { demos, address, auth: rpcAuth } = live;
    const started = generation;
    const plan = nativeSendPlan(tx, address);
    await openLane(operationId, plan, started, context);
    let networkFence=null, lease=null;
    const bindingCall = async (body) => {
      const auth=!AUTHENTICATED_PHASES[pin ? 'tp1' : 'source'].includes(body.phase) ? null
        : pin ? await authHeaders({ ...rpcAuth, claimCall: body.phase === 'broadcast' }) : await sourceAuthHeaders(demos,address); if(auth) stillCurrent(started);
      const { httpOk,result }=await bindingPhase(body.phase,{ headers:{ 'content-type':'application/json',...auth,...pin?.relayHeaders() },credentials:'same-origin',body:JSON.stringify({ address,...body }) }, context, address, started); stillCurrent(started);
      if(!httpOk) throw sourceRefusal(result.error ?? 'network_binding_unavailable','the independently supplied network binding is unavailable; nothing is retried', body.phase);
      return result;
    };
    // Under a testnet pin the bind runs in the pass's sign callback, after consent shows the pin's identity.
    const bind = async () => {
      const bound=await bindingCall({ phase:'bind' });
      // Under a testnet pin every binding answer equals the record before it is used, a pending one included.
      pin?.check(bound.binding);
      if(bound.pending) throw Object.assign(new EmbeddedWalletError('outcome_unknown','an issued native transfer is retained; read it back, never resend'),{ data:{ hash:bound.pending.hash,nonce:bound.pending.nonce } });
      networkFence=bound.binding;
      if(networkFence?.bindingVersion !== 'dacs-demos-network-binding/v1' || networkFence.network !== transport.network || !HASH.test(networkFence.chainIdentity ?? '')) throw new EmbeddedWalletError('network_binding_unavailable','the actual network-binding capability did not return an authenticated source pin');
    };
    if(transport.devnetNative && !pin) await bind();
    await connectRpc(demos, started);
    if(transport.devnetNative && await nextNonce(demos,started,address) !== plan.nonce) throw new EmbeddedWalletError('stale_plan','the actual native wallet nonce differs; nothing was signed');
    const fee = await nodeRead(demos, started, 'getNetworkParameters', {}, (v) => typeof v?.networkFee === 'number' && typeof v?.rpcFee === 'number');
    const debit = nativeDebit(plan, fee);
    if (!debit) throw new EmbeddedWalletError('unsupported', 'the node reported fees this wallet cannot show exactly before signing; nothing was signed');
    const consent = await transactionConsent(operationId, plan, debit, address, tx);
    const view = pin && await pinnedView(await readNetwork(demos, started));
    const pinned = pin && await pin.ensure();
    await approvedWrite(started, {
      method: 'sendTransaction',
      address,
      purpose: `Send ${formatDem(plan.amountOs)} DEM from this embedded wallet to ${plan.to}. Total debit ${formatDem(debit.totalOs)} DEM: the amount, the SDK's ${formatDem(SDK_GAS_OS)} DEM gas and the node fees (${transport.devnetNative ? 'explicit independently supplied transport pin; single node, not finality' : 'SIMULATED loopback fixture'}).${review}`,
      content: {
        action: 'native DEM transfer',
        from: address,
        to: plan.to,
        amountOs: plan.amountOs.toString(),
        amountDem: formatDem(plan.amountOs),
        nonce: plan.nonce,
        debit: debitView(debit),
        network: transport.network,
        evidence: transport.devnetNative ? 'Explicit source-supplied network pin; native signature is NOT chain/purchase-bound; single-node readback is not finality.' : EVIDENCE_LABEL,
        ...(transport.devnetNative ? { networkBinding:pinned ? { network:pinned.network,chainIdentity:pinned.chainIdentity,pinVersion:pinned.pinVersion } : { network:networkFence.network,chainIdentity:networkFence.chainIdentity,pinVersion:networkFence.pinVersion,endpoint:networkFence.endpoint,transportAuthority:networkFence.transportAuthority,connectionId:networkFence.connectionId } } : {}),
        sending: SENDING_NOTE,
      },
    });
    let signed, answer, validity, originalSignedBytes;
    const matches = c => {
      const postFork = typeof c?.amount === 'string';
      return c?.type === 'native' && c.nonce === plan.nonce && sameAddress(c.to, plan.to) && osOf(c.amount, postFork) === plan.amountOs
        && JSON.stringify(c.data) === plan.data && sameAddress(c.from, address) && sameAddress(c.from_ed25519_address, address)
        && c.custom_charges == null && nativeEditsMatch(c.gcr_edits, plan, address, postFork)
        && feesMatch(c.transaction_fee, debit, postFork) && c.transaction_fee.rpc_address === null;
    };
    const prepare = async () => {
      if (!pin) return;
      await recheckFees(demos, started, debit);
      if (await nextNonce(demos, started, address) !== plan.nonce) throw new EmbeddedWalletError('stale_plan', 'the native nonce changed during approval; nothing was signed');
      await bind();
    };
    const sign = async arm => {
      if (transport.devnetNative) {
        // Only a timestamped payload has a stable transfer digest. Otherwise the SDK stamps it.
        const prepared=Number.isSafeInteger(tx.content.timestamp) && tx.content.timestamp > 0;
        if (pin) await pin.ensure();
        const transfer = prepared && { nonce: plan.nonce, to: plan.to, amountOs: plan.amountOs.toString(), payloadDigest: await nativePayloadDigest(tx.content) };
        lease = await bindingCall({ phase: 'signature', binding: networkFence, ...(transfer && { transfer }) });
        pin?.check(lease.binding);
        if (pin && !sameBinding(lease.binding, networkFence)) throw new EmbeddedWalletError('network_binding_unavailable', 'The payment binding changed.');
        if (pin) await recheckFees(demos, started, debit);
        if(demos.rpc_url !== transport.rpcUrl || lease.binding?.network !== networkFence.network || lease.binding?.chainIdentity !== networkFence.chainIdentity) throw new EmbeddedWalletError('network_binding_unavailable','the approved native binding differs; nothing was signed');
        if(await nextNonce(demos,started,address) !== plan.nonce) throw new EmbeddedWalletError('stale_plan','the native nonce changed during approval; nothing was signed');
      }
      ({ signed, answer } = await signApproved({ demos, refresh: context.refresh, payBy: effect?.payBy, transaction: tx, nonce: plan.nonce, consent, arm, matches, started, view }));
      stillCurrent(started);
      return signed;
    };
    const beforeConfirm = async bytes => {
      if (bytes) signed = JSON.parse(new TextDecoder().decode(bytes));
      if (pin) Object.assign(context, { hash: signed?.hash, nonce: plan.nonce });
      if (!matches(signed?.content) || typeof signed.hash !== 'string' || !HASH.test(signed.hash) || signed.signature?.type !== 'ed25519') {
        throw new EmbeddedWalletError('payload_mismatch', 'the signed transaction differs from what was approved; nothing was sent');
      }
      if(transport.devnetNative && !await anchorSignatureMatches(signed,address,answer,activatedChains,transport.tp1)) throw new EmbeddedWalletError('payload_mismatch','the SDK native signature/hash does not authenticate the original bytes');
      originalSignedBytes=transport.devnetNative ? JSON.stringify(signed) : null;
      if (pin) await pinnedView(await readNetwork(demos, started), view);
    };
    const confirm = async () => {
      const postFork = typeof signed.content.amount === 'string';
      validity = await confirmed(() => demos.confirm(signed), started);
      if (validity.response.data.transaction.hash.toLowerCase().replace(/^0x/, '') !== signed.hash) {
        throw new EmbeddedWalletError('confirm_rejected', 'the node validated a different transaction; it was not broadcast');
      }
      if (!confirmationMatches(validity, plan, debit, address, postFork)) {
        throw new EmbeddedWalletError('confirm_rejected', 'the node confirmed a different amount, recipient, balance edit set or fee than was approved; it was not broadcast');
      }
      stillCurrent(started);
      if (transport.devnetNative && (demos.rpc_url !== transport.rpcUrl || JSON.stringify(validity.response.data.transaction) !== originalSignedBytes)) {
        throw new EmbeddedWalletError('confirm_rejected', 'the native capability never changes the original signed payload bytes');
      }
    };
    const beforeBroadcast = async () => {
      if (transport.devnetNative) {
        // The relay reserves this one confirmed hash for this lease and binding. A changed answer broadcasts nothing.
        const fresh=await bindingCall({ phase:'broadcast',leaseId:lease.leaseId,hash:signed.hash });
        pin?.check(fresh.binding);
        if((pin && fresh.leaseId !== lease.leaseId) || !sameBinding(fresh.binding, lease.binding)) throw new EmbeddedWalletError('network_binding_unavailable','the fenced transport changed before native broadcast');
      }
      if (pin) await pinnedView(await readNetwork(demos, started), view);
    };
    const attempt = {};
    try {
      return await runTransaction(consent, started, attempt, context, { prepare, sign, beforeConfirm, confirm, beforeBroadcast,
        broadcast: () => broadcastOnce(demos, validity, plan.nonce) });
    } catch (error) {
      throw sendFailure(attempt, error, signed?.hash, plan.nonce);
    } finally {
      if(lease?.leaseId && (!context.linked || context.keyCalled)) { try { await bindingCall({ phase:'release',leaseId:lease.leaseId }); } catch { /* no retry: app/owner close must release a lost lease */ } }
    }
  }

  async function storageProgramAnchor(request, operationId, context, feeCeilingOs) {
    const anchorStore = activeJournal();
    if (pin ? !tp1CreateKinds().includes(request.kind) : !anchorStore) throw new EmbeddedWalletError('not_configured', 'an explicit atomic anchor journal is required');
    const usingBound = Boolean(pin && boundJournal && anchorStore === boundJournal.journal);
    if (usingBound && operationId !== boundJournal.purchaseId) throw new EmbeddedWalletError('not_configured', 'the bound create journal belongs to another purchase; nothing was signed');
    const asJournalError = (error) => (error instanceof EmbeddedWalletError || error instanceof EffectBoundaryRefusal || error instanceof Tp1PinError
      ? error : new EmbeddedWalletError(typeof error?.code === 'string' ? error.code : 'journal_error', typeof error?.message === 'string' ? error.message : 'journal error'));
    const storeGet = async (key) => { try { return await anchorStore.get(key); } catch (error) { throw usingBound ? asJournalError(error) : error; } };
    const storePut = async (key, value) => { try { return await anchorStore.put(key, value); } catch (error) { throw usingBound ? asJournalError(error) : error; } };
    const storeLock = async (key, work, step) => {
      let workError, fromWork = false;
      try {
        return await anchorStore.withWalletLock(key, async () => {
          try { return await work(); } catch (error) { fromWork = true; workError = error; throw error; }
        }, step);
      } catch (error) {
        if (fromWork && error === workError) throw error;
        throw usingBound ? asJournalError(error) : error;
      }
    };
    const liveSendStep = () => { const s = live?.boundary?.sendStep?.(); return s ? Object.freeze({ handle: s.handle, journalLock: s.journalLock }) : undefined; };
    const { demos, address, auth: rpcAuth } = live;
    const started = generation;
    const source = transport.devnetAgreement || transport.tp1, tp1 = transport.profile === TP1_TRANSPORT_PROFILE;
    const plan = await (pin ? tp1AgreementAnchorPlan : source ? devnetAgreementAnchorPlan : storageAnchorPlan)(request, address, transport);
    // Only the testnet CREATE needs a limit. Without one nothing is read, leased or asked.
    const feeLimitOs = pin ? readFeeLimit(feeCeilingOs) : null;
    if (pin && feeLimitOs === null) throw new EmbeddedWalletError('fee_limit_missing', 'This step came without a readable fee limit. Nothing was signed or sent.');
    await openLane(operationId, plan, started, context);
    const expected = pin ? plan.transaction.content.data[1].metadata.networkBinding : transport.transportBinding;
    const chainIdentity = source ? expected.chainIdentity : DACS_STORAGE_ANCHOR_CHAIN_IDENTITY;
    let binding,lease;
    const sourcePhase=async(body)=>{const auth=!AUTHENTICATED_PHASES[pin ? 'tp1' : 'source'].includes(body.phase) ? null
        : pin ? await authHeaders({ ...rpcAuth, claimCall: body.phase === 'broadcast' }) : await sourceAuthHeaders(demos, address);
      if (auth) stillCurrent(started);
      const { httpOk, result: v } = await bindingPhase(body.phase, {
        headers: { 'content-type': 'application/json', ...auth, ...pin?.relayHeaders() },
        body: JSON.stringify({ ...body, address }), credentials: 'same-origin', redirect: 'error' }, context, address, started);
      stillCurrent(started);
      if (!httpOk || v.error) throw sourceRefusal(v.error ?? 'network_binding_required', 'fresh source network binding is unavailable', body.phase);
      if (pin && body.phase !== 'release' && !sameBinding(pin.check(v.binding), { ...expected, connectionId: (binding ?? v.binding).connectionId })) {
        throw new EmbeddedWalletError('network_binding_required', 'The Agreement binding changed.');
      }
      return v;};
    if(transport.devnetAgreement&&!tp1){const bound=await sourcePhase({ phase: 'bind' }); takeBinding(bound);}
    // Under a testnet pin the bind runs in the pass's sign callback. A pending transaction is only read back.
    function takeBinding(bound) {
      if (bound.pending) throw new EmbeddedWalletError('outcome_unknown','an issued source transaction requires readback, never resend');
      binding = bound.binding;
      if (binding.chainIdentity !== expected.chainIdentity || binding.bindingId !== expected.bindingId) {
        throw new EmbeddedWalletError('network_binding_required','fresh binding differs from signed source terms');
      }
    }
    const lane = anchorLane(address);
    let network, view, postFork, debit, approvedDebitRecord, consent;
    // Under a testnet pin a lane record is this order's when its approved plan or its signed content names this Agreement or job,
    // and another order's only when both name the same other Agreement. A record that is neither is answered as unknown.
    async function checkNonceLane() {
      const previous = await storeGet(lane);
      if (!previous) return;
      const { logicalAddress: approved, jobId } = previous.approved ?? {}, signed = previous.signedTransaction?.content?.data?.[1]?.metadata?.logicalAddress;
      const own = [approved, signed].includes(plan.logicalAddress) || jobId === plan.jobId;
      if (previous.stage === 'broadcast-accepted' && (!pin || (!own && previous.lane === lane && isPlainObject(previous.anchorReceipt)
        && previous.observation === 'native-read-visible' && Number.isSafeInteger(previous.nonce) && previous.nonce < plan.nonce))) return;
      if (pin && !own && typeof approved === 'string' && approved === signed) throw new EmbeddedWalletError('tp1_earlier_order_pending', 'the record of an earlier order owns this wallet nonce lane; nothing was signed');
      throw Object.assign(new EmbeddedWalletError('outcome_unknown', 'an issued anchor owns this wallet nonce lane; no other payload may be issued'), { data: { hash: previous.hash, nonce: previous.nonce } });
    }
    async function prepare() {
      if (!pin) await checkNonceLane();
      stillCurrent(started);
      await connectRpc(demos, started);
      network = await nodeRead(demos, started, 'getNetworkInfo', {}, (v) => (source || (v?.simulated === true && v?.chainIdentity === DACS_STORAGE_ANCHOR_CHAIN_IDENTITY)) && typeof v?.forks?.osDenomination?.activated === 'boolean');
      postFork = network.forks.osDenomination.activated;
      if (await nextNonce(demos, started, address) !== plan.nonce) throw new EmbeddedWalletError('stale_plan', 'the wallet nonce differs from the approved CREATE coordinate');
      const fee = await nodeRead(demos, started, 'getNetworkParameters', {}, (v) => typeof v?.networkFee === 'number' && typeof v?.rpcFee === 'number');
      debit = nativeDebit({ amountOs: plan.storageFeeOs }, fee);
      if (!debit) throw new EmbeddedWalletError('unsupported', 'the anchor fees cannot be shown exactly before signing');
      if (pin) keepFeeLimit(debit, feeLimitOs);
      // Record the debit shown for approval before signing. The signed transaction cannot supply these amounts.
      approvedDebitRecord = Object.freeze({
        storageFeeOs: debit.amountOs.toString(), gasOs: debit.gasOs.toString(), networkFeeOs: debit.networkFeeOs.toString(),
        rpcFeeOs: debit.rpcFeeOs.toString(), additionalFeeOs: debit.additionalFeeOs.toString(), totalOs: debit.totalOs.toString(),
      });
      consent = await transactionConsent(operationId, plan, debit, address, plan.transaction);
      if (pin) view = await pinnedView(network);
      await approvedWrite(started, { method: 'sendTransaction', address,
        purpose: `Create immutable ${plan.artifactKind} for job ${plan.jobId}. Total debit ${formatDem(debit.totalOs)} DEM (${source ? 'explicit independently supplied source pin; single node, finality not established' : 'SIMULATED fixture; no real consensus'}).${pin ? ` Gas and fees ${formatDem(feesOf(debit))} DEM, limit ${formatDem(feeLimitOs)} DEM.` : ''}${review}`,
        content: { kind: plan.kind, action: 'immutable DACS storage anchor CREATE', artifactKind: plan.artifactKind, jobId: plan.jobId,
          owner: plan.owner, wallet: address, logicalAddress: plan.logicalAddress, storageAddress: plan.storageAddress, programName: plan.programName,
          contentHash: plan.contentHash, contentHashProfile: 'SDK CF-1 signed scope (top-level signature/signatures omitted)', envelopeHash: plan.envelopeHash,
          ...(plan.artifactKind==='Deliverable'?{deliveryBinding:plan.transaction.content.data[1].metadata.deliveryBinding}:{}),
          storageBytes: plan.storageBytes, exactStorageBytes: plan.exactStorageBytes, exactCreate: plan.exactCreate,
          nonce: plan.nonce, timestamp: plan.transaction.content.timestamp, debit: { storageFeeDem: formatDem(plan.storageFeeOs), ...debitView(debit), sellerAmountDem: '0',
            transactionFeeOs: feesOf(debit).toString(), ...(pin && { feeLimitOs: feeLimitOs.toString() }),
            storageFeeOs: plan.storageFeeOs.toString(),
            note: 'Complete debit: storage fee, SDK gas, network fee, RPC fee and zero additional fee. Exact CREATE bytes, signed fields and every edit are checked before one broadcast.' },
          network: transport.network, chainIdentity, ...(source ? {networkBinding:expected}:{}), evidence: source ? 'Explicit TEST/source pin; not independent review or consensus finality' : EVIDENCE_LABEL, sending: SENDING_NOTE } });
    }
    let signed, answer, validity, issued, originalSignedBytes;
    const matches = content => anchorContentMatches(content, plan, debit, address, postFork);
    // The client reads the saved signature only in the form this record names. Before signing, size it with the longest form.
    const signatureDomain = () => {
      const activated = answer === undefined || answer.forks.signatureDomain?.activated === true;
      return { activated, chainId: activated ? answer?.chainId ?? Number.MAX_SAFE_INTEGER : null };
    };
    const issuedRecord = (signedTransaction) => ({
      lane, stage: 'broadcast-started', nonce: plan.nonce, hash: signedTransaction.hash, signatureDomain: signatureDomain(), signedTransaction,
      approved: { ...structuredClone(plan), storageFeeOs: plan.storageFeeOs.toString(), debit: approvedDebitRecord },
    });
    // Both sizes belong to the bound journal. With the constructor's journal only the limit on signed bytes applies.
    const checkEnvelope = (signedCandidate) => {
      if (!usingBound) return true;
      if (utf8Length(JSON.stringify(signedCandidate)) + AGREEMENT_CREATE_RELAY_BROADCAST_HEADROOM_BYTES > AGREEMENT_CREATE_RELAY_RPC_MAX_BYTES) {
        return 'agreement_too_large';
      }
      // The accepted form is the longest record this wallet puts.
      const bytes = utf8Length(canonicalValue({ ...issuedRecord(signedCandidate), stage: 'broadcast-accepted' }));
      return bytes + AGREEMENT_CREATE_JOURNAL_WRAPPER_BYTES <= AGREEMENT_CREATE_JOURNAL_MAX_BYTES || 'journal_envelope_too_large';
    };
    const prepareSigning = async () => {
      // Read before the wallet saves that signing starts, so a failed read leaves the purchase usable.
      if (pin) await checkNonceLane();
      if (usingBound) {
        const fit = checkEnvelope(widestAnchorForm(plan, debit, address, postFork));
        if (fit !== true) throw new EmbeddedWalletError(fit, fit === 'agreement_too_large'
          ? 'This Agreement is too large to send. Nothing was signed or sent.'
          : 'The wallet has no room to save this order. Nothing was signed or sent.');
      }
      if (demos.rpc_url !== transport.rpcUrl) throw new EmbeddedWalletError('payload_mismatch', 'the approved anchor RPC route changed; nothing was signed');
      const recheckedNetwork = await nodeRead(demos, started, 'getNetworkInfo', {}, (v) => isPlainObject(v));
      if ((!source && (recheckedNetwork.simulated !== true || recheckedNetwork.chainIdentity !== DACS_STORAGE_ANCHOR_CHAIN_IDENTITY)) || recheckedNetwork.forks?.osDenomination?.activated !== postFork) {
        throw new EmbeddedWalletError('payload_mismatch', 'the approved fixture network or denomination changed; nothing was signed');
      }
      if (pin) await pinnedView(recheckedNetwork, view);
      if (await nextNonce(demos, started, address) !== plan.nonce) throw new EmbeddedWalletError('stale_plan', 'the wallet nonce changed during approval; nothing was signed');
      if (pin) await recheckFees(demos, started, debit, feeLimitOs);
      if (tp1) takeBinding(await sourcePhase({ phase: 'bind' }));
    };
    const sign = async (arm, signStep) => {
      if (usingBound) await storeLock(lane, () => checkNonceLane(), signStep && Object.freeze({ handle: signStep.handle, journalLock: signStep.journalLock }));
      if (source) lease = await sourcePhase({ phase: 'signature', binding });
      ({ signed, answer } = await signApproved({ demos, refresh: context.refresh, transaction: plan.transaction, nonce: plan.nonce, consent, arm, matches, started, view, checkEnvelope: pin ? checkEnvelope : undefined }));
      stillCurrent(started);
      return signed;
    };
    const beforeConfirm = async bytes => {
      if (bytes) signed = JSON.parse(new TextDecoder().decode(bytes));
      if (pin) Object.assign(context, { hash: signed?.hash, nonce: plan.nonce });
      if (demos.rpc_url !== transport.rpcUrl || !matches(signed?.content) || !await anchorSignatureMatches(signed, address, answer, activatedChains, transport.tp1)) {
        throw new EmbeddedWalletError('payload_mismatch', 'the signed anchor differs from the approved scope, CREATE, network or debit; nothing was sent');
      }
      const signedContentText = JSON.stringify(signed?.content);
      if (typeof signedContentText !== 'string' || JSON.stringify(JSON.parse(signedContentText)) !== signedContentText) {
        throw new EmbeddedWalletError('payload_mismatch', 'the signed anchor content cannot survive JSON round trip; nothing was sent');
      }
      originalSignedBytes = JSON.stringify(signed);
      if (pin) {
        await pinnedView(await readNetwork(demos, started), view);
        return;
      }
      const current = await nodeRead(demos, started, 'getNetworkInfo', {}, isPlainObject);
      if ([network, answer].some(read => ['simulated', 'chainIdentity', 'chainId'].some(key => current[key] !== read[key])
        || current.forks?.osDenomination?.activated !== read.forks?.osDenomination?.activated
        || canonicalValue(current.forks?.signatureDomain ?? null) !== canonicalValue(read.forks?.signatureDomain ?? null))) {
        throw new EmbeddedWalletError('payload_mismatch', 'The approved network or fork changed before confirmation.');
      }
    };
    const confirm = async () => {
      validity = await confirmed(() => demos.confirm(signed), started);
      const data = validity.response.data;
      const c = data.transaction.content;
      const gas = data.gas_operation?.fees;
      if (demos.rpc_url !== transport.rpcUrl || !storageConfirmationShapeMatches(data) || data.transaction.status !== signed.status || data.transaction.blockNumber !== signed.blockNumber
        || data.transaction.hash !== signed.hash || JSON.stringify(data.transaction.signature) !== JSON.stringify(signed.signature)
        || !anchorContentMatches(c, plan, debit, address, postFork, signed.hash)
        || (data.gas_operation != null && (anchorOs(gas.network_fee, postFork, true) !== debit.networkFeeOs
          || anchorOs(gas.rpc_fee, postFork, true) !== debit.rpcFeeOs || anchorOs(gas.additional_fee, postFork, true) !== 0n))) {
        throw new EmbeddedWalletError('confirm_rejected', 'the node changed the approved anchor or debit; it was not broadcast');
      }
      if (source && JSON.stringify(data.transaction) !== originalSignedBytes) throw new EmbeddedWalletError('confirm_rejected', 'the original signed CREATE bytes changed');
    };
    const beforeBroadcast = async () => {
      const claim = source && await sourcePhase({ phase: 'broadcast', leaseId: lease.leaseId, hash: signed.hash });
      if (tp1 && claim.leaseId !== lease.leaseId) throw new EmbeddedWalletError('network_binding_required', 'The permission for this Agreement changed before broadcast.');
      if (pin) await pinnedView(await readNetwork(demos, started), view);
      stillCurrent(started);
      // A failed/ambiguous persistence operation prevents sending. Preserve
      // the issued lane even when the broadcast answer is lost or refused.
      issued = issuedRecord(structuredClone(signed));
      if (usingBound) await storeLock(lane, () => storePut(lane, issued), liveSendStep());
      else await storePut(lane, issued);
      const retained = usingBound ? await storeLock(lane, () => storeGet(lane), liveSendStep()) : await storeGet(lane);
      if (retained === undefined || canonicalValue(retained) !== canonicalValue(issued)
        || JSON.stringify(retained.signedTransaction?.content) !== JSON.stringify(issued.signedTransaction.content)) {
        throw new EmbeddedWalletError('journal_error', 'the issued anchor was not retained exactly; nothing was sent');
      }
      stillCurrent(started);
    };
    const broadcast = async () => {
      const result = await broadcastOnce(demos, validity, plan.nonce);
      try {
        const accepted = { ...issued, stage: 'broadcast-accepted' };
        if (usingBound) await storeLock(lane, () => storePut(lane, accepted), liveSendStep());
        else await storePut(lane, accepted);
      } catch {
        throw Object.assign(new EmbeddedWalletError('outcome_unknown', 'the sent anchor outcome was not durably recorded; the nonce lane remains fenced'), { data: { hash: signed.hash, nonce: plan.nonce } });
      }
      return result;
    };
    const attempt = {};
    const runAnchor = async () => {
      await prepare();
      return runTransaction(consent, started, attempt, context, { prepare: prepareSigning, sign, beforeConfirm, confirm, beforeBroadcast, broadcast });
    };
    try {
      return await (usingBound ? runAnchor() : anchorStore.withWalletLock(lane, runAnchor));
    } catch (error) {
      throw sendFailure(attempt, error, signed?.hash, plan.nonce);
    } finally {
      if (lease && (!context.linked || context.keyCalled)) try { await sourcePhase({ phase: 'release', leaseId: lease.leaseId }); } catch { /* Keep the anchor result. */ }
    }
  }

  // Publication of the seller's already signed DACS listing: the server's
  // exact storage-program create, with its pre-derived address and nonce.
  async function storageProgramCreate(tx) {
    const { demos, address } = live;
    const started = generation;
    const plan = await storageCreatePlan(tx, address);
    stillCurrent(started);
    await connectRpc(demos, started);
    const fee = await nodeRead(demos, started, 'getNetworkParameters', {}, (v) => typeof v?.networkFee === 'number' && typeof v?.rpcFee === 'number');
    const s = plan.summary;
    await approvedWrite(started, {
      method: 'sendTransaction',
      address,
      purpose: `Publish your signed DACS listing "${s.title}" as a storage program at ${plan.storageAddress} from this embedded wallet (SIMULATED loopback fixture).`,
      content: {
        action: 'publish DACS listing (storage program create)',
        from: address,
        storageAddress: plan.storageAddress,
        programName: plan.programName,
        logicalAddress: plan.logicalAddress,
        listing: { ...s },
        listingBytes: plan.listingBytes,
        storageFeeDem: formatDem(plan.storageFeeOs),
        sdkGasDem: formatDem(SDK_GAS_OS),
        nonce: plan.nonce,
        networkFee: fee.networkFee,
        rpcFee: fee.rpcFee,
        network: transport.network,
        evidence: EVIDENCE_LABEL,
        sending: SENDING_NOTE,
      },
    });
    // SDK sign of the exact server payload with its exact nonce; the SDK fills
    // the sender, gcr_edits (storage create + fee burn + gas) and node fees.
    let signed;
    try {
      signed = await demos.sign(structuredClone(tx), { nonce: plan.nonce });
    } catch {
      stillCurrent(started);
      throw new EmbeddedWalletError('sdk_error', 'the Demos SDK could not sign this transaction; nothing was sent');
    }
    stillCurrent(started);
    const c = signed?.content;
    const fees = c?.transaction_fee ?? {};
    if (!c || c.type !== 'storageProgram' || c.nonce !== plan.nonce || c.to !== plan.storageAddress || wireToOs(c.amount) !== 0n
      || JSON.stringify(c.data) !== plan.data || !sameAddress(c.from_ed25519_address, address) || !storageEditsMatch(c.gcr_edits, plan, address)
      || wireToOs(fees.network_fee) !== wireToOs(fee.networkFee) || wireToOs(fees.rpc_fee) !== wireToOs(fee.rpcFee)
      || typeof signed.hash !== 'string' || !HASH.test(signed.hash) || signed.signature?.type !== 'ed25519') {
      throw new EmbeddedWalletError('payload_mismatch', 'the signed transaction differs from what was approved; nothing was sent');
    }
    const validity = await confirmed(() => demos.confirm(signed), started);
    if (validity.response.data.transaction.hash.toLowerCase().replace(/^0x/, '') !== signed.hash) {
      throw new EmbeddedWalletError('confirm_rejected', 'the node validated a different transaction; it was not broadcast');
    }
    stillCurrent(started);
    return broadcastOnce(demos, validity, plan.nonce);
  }

  async function identityWrite(method, params) {
    if (typeof IdentitiesCtor !== 'function') throw new EmbeddedWalletError('not_configured', 'Demos Identities is not available in this runtime');
    if (!Array.isArray(params) || params.length !== 1) throw new EmbeddedWalletError('invalid_params', `${method} expects one parameter`);
    const { demos, address } = live;
    const started = generation;
    const remove = method === 'removeWeb2Identity';
    let context;
    let proofUrl = null;
    let handle;
    if (remove) {
      const target = params[0];
      context = target?.context;
      handle = target?.username;
      if (!['github', 'twitter'].includes(context) || typeof handle !== 'string' || !HANDLE.test(handle)) {
        throw new EmbeddedWalletError('invalid_params', 'removeWeb2Identity expects params: [{context: "github" | "twitter", username}]');
      }
    } else {
      context = method === 'addGithubIdentity' ? 'github' : 'twitter';
      proofUrl = params[0];
      handle = proofHandle(context, proofUrl);
    }
    await connectRpc(demos, started);

    // The facts SDK addGithubIdentity/addTwitterIdentity read before building
    // the payload, read first so the person approves them.
    let username = handle;
    let userId = null;
    if (!remove && context === 'github') {
      if (!transport.resolveGithubUser) throw new EmbeddedWalletError('not_configured', 'GitHub user lookup is not configured for this wallet');
      let user;
      try {
        user = await transport.resolveGithubUser(handle);
      } catch {
        user = null;
      }
      stillCurrent(started);
      if (typeof user?.login !== 'string' || !HANDLE.test(user.login) || !Number.isSafeInteger(user?.id)) throw new EmbeddedWalletError('upstream_unavailable', 'the GitHub user could not be read; nothing was signed');
      username = user.login;
      userId = user.id;
    } else if (!remove) {
      const data = await nodeRead(demos, started, 'getTweet', { tweetUrl: proofUrl }, (v) => v?.success === true && typeof v?.tweet?.username === 'string' && v.tweet.userId != null);
      username = data.tweet.username;
      userId = data.tweet.userId;
    }
    if (!remove && username.toLowerCase() !== handle.toLowerCase()) {
      throw new EmbeddedWalletError('identity_mismatch', `the proof belongs to ${username}, not ${handle}; nothing was signed`);
    }
    const nonce = await nextNonce(demos, started, address);
    await approvedWrite(started, {
      method,
      address,
      purpose: remove
        ? `Remove the ${context} identity ${handle} from this embedded wallet (SIMULATED loopback fixture).`
        : `Link the ${context} identity ${username} to this embedded wallet using your public proof (SIMULATED loopback fixture).`,
      content: {
        action: remove ? 'remove web2 identity' : 'add web2 identity',
        wallet: address,
        context,
        username,
        ...(remove ? {} : { userId, proofUrl }),
        nonce,
        network: transport.network,
        evidence: EVIDENCE_LABEL,
        sending: SENDING_NOTE,
      },
    });
    const identities = new IdentitiesCtor();
    // SDK 4.0.35: inferWeb2Identity / removeWeb2Identity build the identity
    // transaction, sign it and run confirm (node validation); no broadcast.
    // The add payload is exactly what addGithubIdentity/addTwitterIdentity pass.
    const validity = await confirmed(() => (remove
      ? identities.removeWeb2Identity(demos, { context, username: handle }, { nonce })
      : identities.inferWeb2Identity(demos, { context, proof: proofUrl, username, userId, referralCode: undefined }, { nonce })), started);
    const c = validity.response.data.transaction.content;
    const op = Array.isArray(c?.data) ? c.data[1] : null;
    const payload = op?.payload;
    if (c?.type !== 'identity' || c.nonce !== nonce || !sameAddress(c.from_ed25519_address, address) || !sameAddress(c.to, address)
      || op?.context !== 'web2' || op?.method !== (remove ? 'web2_identity_remove' : 'web2_identity_assign')
      || payload?.context !== context || payload?.username !== (remove ? handle : username) || (!remove && payload?.proof !== proofUrl)) {
      throw new EmbeddedWalletError('payload_mismatch', 'the validated identity transaction differs from what was approved; it was not broadcast');
    }
    stillCurrent(started);
    return broadcastOnce(demos, validity, nonce);
  }

  async function write(method, params, effect, context, feeCeilingOs) {
    const run = () => method === 'sendTransaction' ? sendTransaction(params, effect, context, feeCeilingOs) : identityWrite(method, params);
    // The native source transport consumes its injected durable public host
    // journal. It must not reuse or reinterpret the synthetic SR-2 lane.
    if(transport.devnetNative && !transport.devnetAgreement) return run();
    if (!journal || (method === 'sendTransaction' && [DACS_STORAGE_ANCHOR_KIND,DEVNET_AGREEMENT_STORAGE_KIND,DEVNET_SETTLEMENT_STORAGE_KIND,DEVNET_DELIVERY_STORAGE_KIND,DEVNET_DEMO_STORAGE_KIND].includes(params?.[0]?.kind))) return run();
    const started = generation;
    const lane = anchorLane(live.address);
    return journal.withWalletLock(lane, async () => {
      stillCurrent(started);
      const previous = await journal.get(lane);
      stillCurrent(started);
      if (previous && previous.stage !== 'broadcast-accepted') throw Object.assign(new EmbeddedWalletError('outcome_unknown', 'an issued anchor owns this wallet nonce lane; no other payload may be issued'), { data: { hash: previous.hash, nonce: previous.nonce } });
      return run();
    });
  }

  return {
    setRelayAccess(capability) {
      pin?.setRelayAccess(capability);
    },

    async create({ strength = 256 } = {}) {
      if (strength !== 128 && strength !== 256) throw new EmbeddedWalletError('invalid_params', 'strength must be 128 or 256');
      return exclusive(async () => {
        const mnemonic = new DemosCtor().newMnemonic(strength);
        return open(mnemonic);
      });
    },

    async importMnemonic(mnemonic) {
      return exclusive(async () => {
        if (typeof validateMnemonic !== 'function') {
          throw new EmbeddedWalletError('not_configured', 'recovery phrase validation is not configured; pass validateMnemonic from demos-runtime.mjs');
        }
        const normalized = normalizeMnemonic(mnemonic);
        if (!validateMnemonic(normalized)) throw new EmbeddedWalletError('invalid_mnemonic', 'this is not a valid Demos recovery phrase');
        return open(normalized);
      });
    },

    getPublicAccount() {
      return publicView();
    },

    // Public: which writes this session can perform (null: none).
    getWriteProfile() {
      if (!transport) return null;
      if (transport.held) {
        return { profile: HELD_TRANSPORT_PROFILE, network: transport.network, evidenceMode: HELD_EVIDENCE_MODE, methods: [], transactionKinds: [], held: true, gates: [...HELD_GATES] };
      }
      if (transport.tp1) {
        const createKinds = tp1CreateKinds();
        return { profile: TP1_TRANSPORT_PROFILE, network: transport.network, chainIdentity: transport.chainIdentity, pinVersion: transport.pinVersion, evidenceMode: TP1_EVIDENCE_MODE,
          methods: ['sendTransaction', 'readNativeTransfer'], transactionKinds: ['native-send', ...createKinds], nativeOnly: createKinds.length === 0 };
      }
      if(transport.devnetAgreement) return {profile:DEVNET_AGREEMENT_TRANSPORT_PROFILE,network:transport.network,evidenceMode:DEVNET_NATIVE_EVIDENCE_MODE,methods:['sendTransaction','readNativeTransfer'],transactionKinds:['native-send',...(journal?[DEVNET_AGREEMENT_STORAGE_KIND,...(transport.devnetSettlement?[DEVNET_SETTLEMENT_STORAGE_KIND]:[]),...(transport.devnetDelivery?[DEVNET_DELIVERY_STORAGE_KIND]:[]),...(transport.devnetDemo?[DEVNET_DEMO_STORAGE_KIND]:[])]:[])],transportBinding:transport.transportBinding,...(transport.devnetSettlement?{settlementPublication:transport.settlementPublication}:{}),...(transport.devnetDelivery?{deliveryPublication:transport.deliveryPublication}:{}),...(transport.devnetDemo?{demoArtifactPublication:transport.demoArtifactPublication}:{}),nativeOnly:false};
      if(transport.devnetNative) return { profile:DEVNET_NATIVE_TRANSPORT_PROFILE,network:transport.network,evidenceMode:DEVNET_NATIVE_EVIDENCE_MODE,methods:['sendTransaction','readNativeTransfer'],transactionKinds:['native-send'],nativeOnly:true };
      return { profile: TRANSPORT_PROFILE, network: transport.network, evidenceMode: TRANSPORT_EVIDENCE_MODE, methods: [...WRITES], transactionKinds: [...TRANSACTION_KINDS, ...(journal ? [DACS_STORAGE_ANCHOR_KIND] : [])] };
    },

    // LOCAL UI ONLY: explicit backup display/encryption by the user. Never
    // forward the result to request(), MCP, HTTP, logs or parent messages.
    exportMnemonicForUser() {
      if (!live) throw new EmbeddedWalletError('locked', 'the wallet is locked');
      return live.mnemonic;
    },

    // Binds one purchase's create journal. While it is bound, only that purchase's CREATE is signed.
    bindCreateJournal(candidate, purchaseId) {
      if (!candidate || typeof candidate !== 'object' || ['get', 'put', 'withWalletLock'].some((k) => typeof candidate[k] !== 'function')) {
        throw new EmbeddedWalletError('invalid_params', 'a create journal must provide get, put and withWalletLock');
      }
      if (!nonempty(purchaseId)) throw new EmbeddedWalletError('invalid_params', 'a create journal is bound for one purchase id');
      if (!transport?.tp1) throw new EmbeddedWalletError('unsupported', 'binding a create journal requires the testnet-tp1 transport');
      if (!live) throw new EmbeddedWalletError('locked', 'the wallet is locked');
      if (boundJournal !== null) throw new EmbeddedWalletError('journal_bound', 'a create journal is already bound in this wallet session');
      const binding = { journal: candidate, purchaseId };
      boundJournal = binding;
      return { lane: anchorLane(live.address), unbind() { if (boundJournal === binding) boundJournal = null; } };
    },

    // `options.feeCeilingOs` is the fee limit of a testnet Agreement CREATE, in OS.
    async request({ method, params, effect } = {}, options = undefined) {
      // A testnet-tp1 payment or CREATE sets its lane here before signing, then its hash and nonce once signed.
      const context = {};
      try {
        if (typeof method !== 'string') throw new EmbeddedWalletError('invalid_params', 'method must be a string');
        // A refused testnet-tp1 announcement answers nothing but connect, before any held rule or approval.
        if (transport?.refused && method !== 'connect') throw new Tp1PinError(transport.refused);
        const isWrite = TRANSACTION_METHODS.includes(method) || IDENTITY_WRITES.includes(method);
        if (transport?.held && isWrite) throw new EmbeddedWalletError('held_for_review', HELD_MESSAGE);
        const writable = Boolean(transport) && !transport.held && WRITES.includes(method) && (!transport.devnetNative || method === 'sendTransaction');
        if (!writable && isWrite) {
          if (pin) throw new EmbeddedWalletError('unsupported', HELD_MESSAGE);
          if (transport) throw new EmbeddedWalletError('unsupported', `${method} is not supported by the embedded wallet`);
          throw new EmbeddedWalletError(
            transactionTransport ? 'unsupported' : 'not_configured',
            `${method} is not available in the embedded wallet: Demos SDK 4.0.35 sends it through its own network client, so a loopback-only path is not proven. Use the Demos wallet extension.`,
          );
        }
        if (!live) throw new EmbeddedWalletError('locked', 'the wallet is locked');
        // Under a testnet pin nothing is prompted, signed or relayed before the authority reading admits the binding.
        if (pin && ['sign', 'readNativeTransfer'].includes(method)) await pin.ensure();
        if(method === 'readNativeTransfer' && transport?.devnetNative) {
          if(!Array.isArray(params) || params.length !== 1 || !HASH.test(params[0]?.hash ?? '')) throw new EmbeddedWalletError('invalid_params','readNativeTransfer expects the retained public native hash');
          const { httpOk,result }=await postToNetworkBinding(transport.bindingUrl,{ headers:{ 'content-type':'application/json',...pin?.relayHeaders() },credentials:'same-origin',body:JSON.stringify({ phase:'readback',address:live.address,hash:params[0].hash }) }, pin, clock); if(!httpOk)throw new EmbeddedWalletError(result.error ?? 'readback_unavailable','native readback is unavailable; no resend is allowed');
          return ok(result);
        }
        if (writable) return ok(await exclusive(() => write(method, params, effect, context, options?.feeCeilingOs)));
        if (method === 'connect') return ok(live.address);
        if (pin && method === 'getWeb2IdentityProofPayload') throw new EmbeddedWalletError('unsupported', HELD_MESSAGE);
        if (pin && method === 'readLease') {
          let lost = false;
          const state = await giveBackLease(effectLane(params), true, { cancelledPurchase: params[0].cancelledPurchase, onLost: () => { lost = true; } });
          return ok(lost ? { state, lost: true } : { state });
        }
        if (pin && method === 'giveBackLease') {
          let lost = false;
          const state = await giveBackLease(effectLane(params), false, { onLost: () => { lost = true; } });
          return ok(lost ? { state, lost: true } : { state });
        }
        if (pin && method === 'readEffectHistory') return ok(await live.boundary.history(effectLane(params)));
        if (pin && method === 'resumeEffect') return ok(await resume(params, effect, context));
        if (method === 'sign') return ok(await sign(params, effect));
        if (method === 'getWeb2IdentityProofPayload') return ok(await web2ProofPayload(params));
        throw new EmbeddedWalletError('unsupported', `${method} is not supported by the embedded wallet`);
      } catch (error) {
        if (context.lane) return laneAnswer(error, context);
        // A pin refusal answers its tp1_* code and fixed message; its cause is not exposed.
        if (error instanceof Tp1PinError) return fail(error.code, error.message);
        if (error instanceof EffectBoundaryRefusal && typeof error.code === 'string'
          && /^(payload_mismatch|writes_stopped|locked|approval_consumed|stop_check_[a-z]+|(?:tp1|eb)_[a-z0-9_]{1,48})$/.test(error.code)) {
          const refusal = new EmbeddedWalletError(error.code, 'The wallet refused this request.');
          return fail(refusal.code, refusal.message);
        }
        // A write that may have reached the node keeps its hash and nonce.
        if (error instanceof EmbeddedWalletError) return error.data ? { success: false, data: error.data, error: { code: error.code, message: error.message } } : fail(error.code, error.message);
        // SDK/approval errors are not echoed: they could carry request detail.
        return fail('internal_error', 'the embedded wallet could not complete the request');
      }
    },

    lock() {
      discard();
    },

    isLocked() {
      return live === null;
    },
  };
}
