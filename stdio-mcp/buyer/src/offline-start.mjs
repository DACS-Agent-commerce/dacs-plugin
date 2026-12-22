import {canonicalize, contentHash, sha256Hex} from '@kynesyslabs/dacs/canonical';
import {signedBytes} from '@kynesyslabs/dacs/crypto';
import {identityBundleHash} from '@kynesyslabs/dacs/identity';
import {createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement, fixedPriceAgreementLogicalAddress,
  fixedPriceAgreementSignedBytes, isCanonicalJobId} from '@kynesyslabs/dacs/negotiate';
import {assertStorageCreatePayload, buildStorageProgramCreatePayload, storageFeeOs} from '../../dist/storage_tx.js';
import {CLAIM} from './directory.mjs';
import {addressForClaim, verifiedListingTerms} from './listing-terms.mjs';
import {FEE_CEILING_DEM, FEE_CEILING_OS} from './write-fee.mjs';
const simulation = 'simulated-fixture', selectedRail = {railId: 'demos-native:DEM', railVersion: 1};
const toHex = bytes => Buffer.from(bytes).toString('hex'), plain = value => JSON.parse(JSON.stringify(value));
const same = (a, b) => canonicalize(a) === canonicalize(b), envelopeHashOf = value => sha256Hex(canonicalize(value));
const uint = n => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);
const ownRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const os = v => typeof v === 'string' && /^(0|[1-9][0-9]{0,35})$/.test(v);
function demand(ok, reason) { if (!ok) throw Error(reason); }
function participant(jobId, identityBundle) {
  const party = identityBundle.presentedBy;
  return {identityBundle, vetRecordRef: {anchor: {kind: 'storage-program', locator: 'dacs2:' + jobId + ':composite:' + party},
    contentHash: envelopeHashOf({marker: 'dacs-stdio-mcp-buyer/vet-not-performed/v1', jobId, party})}};
}
function identityWrite(buyer, jobId, now) {
  const bundle = {bundleVersion: '1', presentedBy: buyer, presentedAt: now,
    sessionNonce: sha256Hex(['dacs-stdio-mcp-buyer', jobId, buyer, now].join(':')), claims: [{ref: buyer}]};
  const bundleHash = envelopeHashOf(bundle), bytes = signedBytes('dacs-bundle-presentation:v1:', bundleHash);
  return {kind: 'identity-presentation', bundle, bundleHash, messageHash: sha256Hex(bytes), bytes: toHex(bytes)};
}
function delegationWrite(buyer, sessionPublicKey, seller, listingPin, jobId, notBefore, expiresAt) {
  demand(uint(expiresAt) && expiresAt > notBefore && expiresAt - notBefore <= 86_400_000, 'peer_delegation_invalid');
  const payload = {version: '1', kind: 'seller-session-delegation', buyer, sessionPublicKey, seller, listingPin, jobId, notBefore, expiresAt};
  const bytes = Buffer.from('dacs-chatgpt-plugin:seller-session-delegation:v1:' + canonicalize(payload));
  return {kind: 'delegation', payloadHash: sha256Hex(bytes), bytes: toHex(bytes), payload};
}
function anchorWrite(plan, buyer, anchorNonce) {
  demand(uint(anchorNonce) && anchorNonce > 0, 'invalid_anchor_nonce');
  const {draft, agreementHash, planHash} = plan, logicalAddress = fixedPriceAgreementLogicalAddress(draft.jobId);
  const record = {jobId: draft.jobId, logicalAddress, agreementHash, planHash, draft};
  const anchor = {anchorKind: 'dacs-stdio-mcp-buyer/agreement-signing-plan-anchor/v1', artifactKind: 'AgreementSigningPlan',
    contentHash: agreementHash, envelopeHash: envelopeHashOf(record), ...record};
  const sizeBytes = Buffer.byteLength(JSON.stringify(anchor)), storage = storageFeeOs(anchor), maxFeeOs = storage + BigInt(FEE_CEILING_OS);
  const binding = {deployer: addressForClaim(buyer), logicalAddress, nonce: anchorNonce, contentHash: contentHash(anchor),
    envelopeHash: envelopeHashOf(anchor), networkBinding: {network: 'demos-testnet'}};
  const payload = buildStorageProgramCreatePayload({...binding, data: anchor});
  assertStorageCreatePayload(payload, {...binding, sizeBytes, maxFeeOs, contentHashOf: contentHash, envelopeHashOf});
  return {kind: 'agreement-anchor', createPayloadHash: contentHash(payload), maxFeeOs: maxFeeOs.toString(), storageFeeOs: storage.toString(),
    anchorNonce, logicalAddress, programName: payload.programName, storageAddress: payload.storageAddress, payload,
    contentHash: binding.contentHash, envelopeHash: binding.envelopeHash, sizeBytes};
}
function checkDraft(draft, pin, terms, buyer, jobId, deadline) {
  const {rail, payoutBindings, price, deliverable} = draft.terms;
  demand(draft.jobId === jobId, 'agreement_terms_mismatch_job');
  demand(same(draft.listingRef, pin), 'agreement_terms_mismatch_listing');
  demand(same(rail, selectedRail), 'agreement_terms_mismatch_rail');
  demand(same(payoutBindings, [{railId: rail.railId, phaseIndex: 2, payeeAddress: terms.payee}]), 'agreement_terms_mismatch_payee');
  demand(price.currency === 'DEM' && price.amount === terms.price.amount, 'agreement_terms_mismatch_price');
  const party = role => draft.parties.find(p => p.role === role)?.primaryClaim;
  demand(party('buyer') === buyer && party('seller') === terms.seller, 'agreement_terms_mismatch_parties');
  demand(deliverable.hash === terms.deliverableHash, 'agreement_terms_mismatch_deliverable');
  demand(draft.terms.deadline === deadline, 'agreement_deadline_mismatch');
}
function agreementWrite(plan) {
  const {agreementHash, separator, planHash} = plan;
  demand(agreementHash === contentHash(plan.draft), 'agreement_hash_mismatch');
  return {kind: 'agreement-signature', agreementHash, separator, planHash, plan, bytes: toHex(fixedPriceAgreementSignedBytes(plan))};
}
/** Prepare four unsigned simulated writes or reject inconsistent purchase terms. */
export function planStart({listing: verified, buyerClaim: buyer, sessionPublicKey, jobId, anchorNonce, now, feeCeiling, mode, quoteExpiresAt}) {
  demand(mode === simulation, 'funded_purchase_unavailable');
  demand(typeof buyer === 'string' && CLAIM.test(buyer), 'invalid_buyer_claim');
  demand(uint(now), 'invalid_clock');
  demand(isCanonicalJobId(jobId), 'invalid_job_id');
  demand(typeof sessionPublicKey === 'string' && /^[a-f0-9]{64}$/.test(sessionPublicKey), 'invalid_session_key');
  demand(feeCeiling === FEE_CEILING_DEM, 'fee_ceiling_refused');
  const {listing, terms, pin, anchorLocator, verification} = verifiedListingTerms(verified, {now, mode, quoteExpiresAt});
  const {seller, payee, price, network, rail} = terms;
  demand(seller !== buyer, 'buyer_is_seller');
  const identity = identityWrite(buyer, jobId, now), deadline = now + listing.terms.deadlineSecAfterCommit * 1000;
  const bundle = {...identity.bundle, presentation: {kind: 'per-claim', signatures: [{ref: buyer, signature: Buffer.alloc(64).toString('base64url')}]}};
  demand(identityBundleHash(bundle) === identity.bundleHash, 'identity_hash_mismatch');
  const delegation = delegationWrite(buyer, sessionPublicKey, seller, pin, jobId, now, deadline);
  const draft = plain(deriveFixedPriceAgreement({jobId, verifiedListing: {disposition: 'verified', listing, pin},
    buyer: participant(jobId, bundle), seller: participant(jobId, listing.seller.identity), selectedRail,
    payoutBindings: [{railId: selectedRail.railId, phaseIndex: 2, payeeAddress: payee}], generatedAt: now}));
  checkDraft(draft, pin, terms, buyer, jobId, deadline);
  const plan = plain(createFixedPriceAgreementSigningPlan(draft)), expiresAt = Math.min(terms.expiresAt, deadline);
  demand(expiresAt > now, 'agreement_deadline_passed');
  const writes = [delegation, identity, agreementWrite(plan), anchorWrite(plan, buyer, anchorNonce)];
  return {terms, draft, plan, intent: plain({listing: {...pin, seller, anchorLocator}, payee, price, network, rail, expiresAt, feeCeiling,
    railResolution: verified.railResolution ?? null, buyer, jobId, generatedAt: now, identityEvidence: 'synthetic-presenter-nonce', verification, writes})};
}
/** Hash the complete Start approval, including the displayed fee ceiling. */
export function termsHashFor(intent, request, feeCeiling) { return contentHash({intent, request, feeCeiling}); }
const visible = new Set(['kind', 'payloadHash', 'messageHash', 'agreementHash', 'separator', 'createPayloadHash',
  'maxFeeOs', 'storageFeeOs', 'logicalAddress', 'storageAddress', 'planHash', 'bundleHash']);
/** Return a detached purchase summary with only public write descriptors. */
export function summarizeIntent(intent) {
  const writes = intent.writes.map(write => Object.fromEntries(Object.entries(write).filter(([key]) => visible.has(key))));
  const {listing, payee, price, network, rail, expiresAt, railResolution, identityEvidence, feeCeiling, buyer, jobId, generatedAt, verification} = intent;
  return plain({listing, payee, price, network, rail, expiresAt, railResolution, identityEvidence, feeCeiling, buyer, jobId, generatedAt, verification, writes});
}
function checkIntent(intent) {
  const {buyer, jobId, generatedAt, expiresAt, listing, writes} = intent;
  const {seller, anchorLocator, ...pin} = listing, [delegation, , agreement, anchor] = writes;
  const {sessionPublicKey, expiresAt: deadline} = delegation.payload, {draft} = agreement.plan;
  checkDraft(draft, pin, {...intent, seller, deliverableHash: draft.terms.deliverable.hash}, buyer, jobId, deadline);
  demand(uint(generatedAt) && generatedAt === draft.generatedAt && uint(expiresAt) && expiresAt > generatedAt && expiresAt <= deadline, 'intent_invalid');
  demand(intent.network === 'demos-testnet' && intent.rail === 'pay-dem' && intent.feeCeiling === FEE_CEILING_DEM, 'intent_invalid');
  demand(typeof anchorLocator === 'string' && /^[0-9a-f]{64}$/.test(sessionPublicKey), 'intent_invalid');
  const plan = plain(createFixedPriceAgreementSigningPlan(draft));
  demand(same(writes, [delegationWrite(buyer, sessionPublicKey, seller, pin, jobId, generatedAt, deadline),
    identityWrite(buyer, jobId, generatedAt), agreementWrite(plan), anchorWrite(plan, buyer, anchor.anchorNonce)]), 'intent_invalid');
}
/** Check the simulated Start result and reject inconsistent intent or receipt evidence. */
export async function verifyStartReceipt(intent, receipt, buyerClaim, {mode, purchaseId} = {}) {
  try { checkIntent(intent); } catch { throw Error('intent_invalid'); }
  demand(CLAIM.test(buyerClaim) && intent.buyer === buyerClaim, 'invalid_buyer_claim');
  const names = ['delegation', 'identityPresentation', 'agreementSignature', 'agreementAnchor'], writes = receipt?.writes;
  demand(mode === simulation && ownRecord(receipt) && receipt.kind === 'purchase-start' && typeof purchaseId === 'string'
    && receipt.purchaseId === purchaseId && ownRecord(writes) && Object.keys(writes).length === names.length
    && names.every(k => ownRecord(writes[k]) && typeof writes[k].state === 'string')
    && os(receipt.reservedMaximumOs) && os(receipt.actualFeeOs), 'invalid_start_receipt');
  demand(names.every(k => writes[k].state === 'simulated') && names.slice(0, 3).every(k => writes[k].signature === null)
    && writes.agreementAnchor.transactionHash === null && receipt.actualFeeOs === '0', 'invalid_simulated_start_receipt');
  return {outcome: 'simulated', contribution: null, identityBundle: null, delegation: null, anchor: {state: 'simulated', transactionHash: null}};
}
