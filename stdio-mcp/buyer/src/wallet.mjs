// Validate the purchase intent separately from the wallet actions.
import {createHash} from 'node:crypto';
import {demToOs} from '../../dist/amount.js';
import {storageFeeOs,assertStorageCreatePayload,STORAGE_ADDRESS_RE} from '../../dist/storage_tx.js';
import {contentHash,canonicalize,sha256Hex} from '@kynesyslabs/dacs/canonical';
import {canonicalDemosAgentPublicKey} from '@kynesyslabs/dacs/identity';
import {MAX_SIGN_BYTES} from './approval-records.mjs';
import {LISTING_ID} from './directory.mjs';
import {MAX_PRICE_OS} from './protocol-contract.mjs';
import {FEE_CEILING_DEM} from './write-fee.mjs';
import {PAYEE} from './payee.mjs';
import {requireFundedPurchaseGate} from './wallet-seam.mjs';

export {FUNDED_HOLD, requirePurchaseRuntime, createKeystoreWalletActions} from './wallet-seam.mjs';

/** Throw funded_purchase_unavailable while funded purchases are on hold. */
export function requireFundedPurchase() { requireFundedPurchaseGate(); }

const HEX64=/^[0-9a-f]{64}$/, HEX=/^(?:[0-9a-f]{2})+$/, OS=/^(0|[1-9][0-9]{0,35})$/;
const SELLER={test: value => canonicalDemosAgentPublicKey(value) !== null};
const AGREEMENT_SEPARATORS=['dacs-agreement:v1:','dacs-payee-bound-agreement:v1:'];
const DELEGATION_DOMAIN='dacs-chatgpt-plugin:seller-session-delegation:v1:';
const PRESENTATION_DOMAIN='dacs-bundle-presentation:v1:';
const sha256hex=b=>createHash('sha256').update(b).digest('hex');

const bad=()=>{throw Error('purchase_authority_refused');};
const plain=value=>value!==null && typeof value==='object' && Object.getPrototypeOf(value)===Object.prototype;
const ownsValue=(record,key)=>Object.hasOwn(Object.getOwnPropertyDescriptor(record,key) ?? {},'value');
function checkTransport(transport) {
  if(!plain(transport) || Reflect.ownKeys(transport).length!==3
    || !['deployer','nonce','networkBinding'].every(key=>ownsValue(transport,key))) bad();
  const {deployer,nonce,networkBinding}=transport;
  if(typeof deployer!=='string' || !PAYEE.test(deployer) || !Number.isSafeInteger(nonce) || nonce<1
    || !plain(networkBinding) || !ownsValue(networkBinding,'chainIdentity')
    || typeof networkBinding.chainIdentity!=='string' || !HEX64.test(networkBinding.chainIdentity)) bad();
}

/** Return the frozen CREATE transport from a prepared Agreement preview or throw purchase_authority_refused. */
export function transportFor(preview) {
  if(!plain(preview) || !plain(preview.content) || !plain(preview.content.content)) bad();
  const r=preview.content, c=r.content;
  const transport={deployer:r.address,nonce:c.nonce,networkBinding:c.networkBinding};
  checkTransport(transport);
  if(r.method!=='sendTransaction' || c.kind!=='devnet-agreement-storage-create' || c.network!=='demos-testnet'
    || c.artifactKind!=='Agreement' || c.wallet!==r.address || c.nonce!==c.observedNonce
    || c.chainIdentity!==c.networkBinding.chainIdentity) bad();
  return Object.freeze(transport);
}

/**
 * Validate the Start intent and return the exact material each write needs.
 * Write material the engine supplies (hashes are pinned by approval.termsHash):
 *   writes[0] {kind:'delegation', payloadHash, bytes}          bytes = lowercase hex of the exact
 *       signing bytes (DELEGATION_DOMAIN + canonical delegation payload); payloadHash = sha256(bytes)
 *   writes[1] {kind:'identity-presentation', messageHash, bytes} bytes = hex of
 *       'dacs-bundle-presentation:v1:' || bundle_hash; messageHash = sha256(bytes)
 *   writes[2] {kind:'agreement-signature', agreementHash, separator?} signed bytes are built here:
 *       utf8(separator) || ascii(agreementHash); separator defaults to 'dacs-agreement:v1:'
 *   writes[3] {kind:'agreement-anchor', logicalAddress, contentHash, envelopeHash, sizeBytes,
 *       createPayloadHash, maxFeeOs, payload} binds the approved data and the exact CREATE payload.
 */
export function captureIntent(intent, transport) {
  checkTransport(transport);
  const v=structuredClone(intent);
  if(!v || typeof v!=='object' || Array.isArray(v)) bad();
  const l=v.listing;
  if(!l || typeof l!=='object' || typeof l.listingId!=='string' || !LISTING_ID.test(l.listingId)
    || !Number.isSafeInteger(l.version) || l.version<=0 || typeof l.contentHash!=='string' || !HEX64.test(l.contentHash)
    || typeof l.seller!=='string' || !SELLER.test(l.seller) || typeof l.anchorLocator!=='string' || l.anchorLocator.length===0 || l.anchorLocator.length>512) bad();
  if(v.network!=='demos-testnet' || v.rail!=='pay-dem' || v.price?.kind!=='fixed' || v.price.currency!=='DEM'
    || typeof v.price.amount!=='string' || typeof v.payee!=='string' || !PAYEE.test(v.payee) || v.feeCeiling!==FEE_CEILING_DEM || !Number.isSafeInteger(v.expiresAt)) bad();
  let amount; try { amount=demToOs(v.price.amount); } catch { bad(); }
  if(amount<=0n || amount>MAX_PRICE_OS) bad();
  if(!Array.isArray(v.writes) || v.writes.length!==4) bad();
  const [d,i,a,n]=v.writes;
  const hexBytes=w=>{
    if(typeof w.bytes!=='string' || !HEX.test(w.bytes) || w.bytes.length>MAX_SIGN_BYTES*2) bad();
    return Buffer.from(w.bytes,'hex');
  };
  if(d?.kind!=='delegation' || typeof d.payloadHash!=='string' || !HEX64.test(d.payloadHash)) bad();
  const delegationBytes=hexBytes(d);
  if(sha256hex(delegationBytes)!==d.payloadHash || !delegationBytes.subarray(0,Buffer.byteLength(DELEGATION_DOMAIN)).equals(Buffer.from(DELEGATION_DOMAIN,'utf8'))) bad();
  if(i?.kind!=='identity-presentation' || typeof i.messageHash!=='string' || !HEX64.test(i.messageHash)) bad();
  const presentationBytes=hexBytes(i);
  if(sha256hex(presentationBytes)!==i.messageHash || !presentationBytes.equals(Buffer.concat([Buffer.from(PRESENTATION_DOMAIN,'utf8'),presentationBytes.subarray(Buffer.byteLength(PRESENTATION_DOMAIN))]))
    || presentationBytes.length!==Buffer.byteLength(PRESENTATION_DOMAIN)+64 || !HEX64.test(presentationBytes.subarray(Buffer.byteLength(PRESENTATION_DOMAIN)).toString('latin1'))) bad();
  if(a?.kind!=='agreement-signature' || typeof a.agreementHash!=='string' || !HEX64.test(a.agreementHash)
    || (a.separator!==undefined && !AGREEMENT_SEPARATORS.includes(a.separator))) bad();
  const separator=a.separator ?? AGREEMENT_SEPARATORS[0];
  const agreementBytes=Buffer.concat([Buffer.from(separator,'utf8'),Buffer.from(a.agreementHash,'ascii')]);
  if(n?.kind!=='agreement-anchor' || typeof n.createPayloadHash!=='string' || !HEX64.test(n.createPayloadHash)
    || typeof n.logicalAddress!=='string' || !n.logicalAddress.length || n.logicalAddress.length>512
    || typeof n.contentHash!=='string' || !HEX64.test(n.contentHash)
    || typeof n.envelopeHash!=='string' || !HEX64.test(n.envelopeHash)
    || !Number.isSafeInteger(n.sizeBytes) || n.sizeBytes<=0
    || typeof n.maxFeeOs!=='string' || !OS.test(n.maxFeeOs)) bad();
  try {
    assertStorageCreatePayload(n.payload, Object.freeze({
      deployer:transport.deployer, logicalAddress:n.logicalAddress, nonce:transport.nonce,
      contentHash:n.contentHash, envelopeHash:n.envelopeHash, sizeBytes:n.sizeBytes, maxFeeOs:BigInt(n.maxFeeOs),
      networkBinding:transport.networkBinding, contentHashOf:contentHash, envelopeHashOf:d=>sha256Hex(canonicalize(d)),
    }));
  } catch { bad(); }
  if(contentHash(n.payload)!==n.createPayloadHash || !STORAGE_ADDRESS_RE.test(n.payload.storageAddress)) bad();
  const anchorMaxOs=BigInt(n.maxFeeOs), feeCeilingOs=demToOs(v.feeCeiling), storageOs=storageFeeOs(n.payload.data);
  // DEC-14: the anchor's ceiling is bounded by the buyer's chain-fee ceiling plus the
  // deterministic storage fee; below the storage fee the CREATE could never be accepted.
  if(anchorMaxOs<storageOs || anchorMaxOs>feeCeilingOs+storageOs) bad();
  return {intent:v,amountOs:amount,feeCeilingOs,anchorMaxOs,storageOs,
    material:{delegationBytes,presentationBytes,agreementBytes,separator,anchorPayload:n.payload}};
}
