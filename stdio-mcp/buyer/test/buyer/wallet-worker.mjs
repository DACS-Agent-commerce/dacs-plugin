import {FEE_CEILING_DEM, FEE_CEILING_OS} from '../../src/write-fee.mjs';
// Pure synthetic intent fixture; no key, process driver or network.
import {contentHash,canonicalize} from '@kynesyslabs/dacs/canonical';
import {buildStorageProgramCreatePayload,storageFeeOs} from '../../../dist/storage_tx.js';

import {createHash} from 'node:crypto';

export const sha256=b=>createHash('sha256').update(b).digest('hex');
const DELEGATION_DOMAIN='dacs-chatgpt-plugin:seller-session-delegation:v1:';
export const DEM=1_000_000_000n;
const NETWORK_BINDING=Object.freeze({chainIdentity:'c'.repeat(64)});

/** The Start intent for `terms`, with exactly the write material the seam signs. */
export function makeIntent(terms,{data={agreement:'synthetic',jobId:'job'},maxFeeOs}={}) {
  const payee=terms.payee, seller='did:demos:agent:'+'5'.repeat(64);
  const delegationBytes=Buffer.from(DELEGATION_DOMAIN+canonicalize({version:'1',kind:'seller-session-delegation',buyer:'did:demos:agent:'+'b'.repeat(64),seller,jobId:'job'}),'utf8');
  const bundleHash='a'.repeat(64), presentationBytes=Buffer.concat([Buffer.from('dacs-bundle-presentation:v1:','utf8'),Buffer.from(bundleHash,'ascii')]);
  const agreementHash='c'.repeat(64);
  const logicalAddress='dacs:agreement:job', hash=contentHash(data), envelopeHash=sha256(canonicalize(data));
  const sizeBytes=Buffer.byteLength(JSON.stringify(data),'utf8');
  const payload=buildStorageProgramCreatePayload({deployer:'0x'+'b'.repeat(64),logicalAddress,nonce:4,data,
    contentHash:hash,envelopeHash,networkBinding:NETWORK_BINDING});
  const anchorMax=maxFeeOs ?? (BigInt(FEE_CEILING_OS)+storageFeeOs(data)).toString();
  return {listing:{listingId:terms.listingId,version:terms.version,contentHash:'d'.repeat(64),seller,anchorLocator:'stor-'+'e'.repeat(40)},
    payee,price:{...terms.price},network:'demos-testnet',rail:'pay-dem',expiresAt:terms.expiresAt,feeCeiling:FEE_CEILING_DEM,
    writes:[{kind:'delegation',payloadHash:sha256(delegationBytes),bytes:delegationBytes.toString('hex')},
      {kind:'identity-presentation',messageHash:sha256(presentationBytes),bytes:presentationBytes.toString('hex')},
      {kind:'agreement-signature',agreementHash},
      {kind:'agreement-anchor',logicalAddress,contentHash:hash,envelopeHash,sizeBytes,
        createPayloadHash:contentHash(payload),maxFeeOs:anchorMax,payload}]};
}
export const startApproval=(intent,request='fixed-text')=>({expiresAt:intent.expiresAt,request,feeCeiling:FEE_CEILING_DEM,termsHash:contentHash({intent,request,feeCeiling:FEE_CEILING_DEM})});
