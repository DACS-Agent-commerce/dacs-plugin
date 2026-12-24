// The Directory supplies the locator and catalog context. Only the anchored
// artifact supplies Listing terms. The SDK verifies it and any revocation
// marker before this reader projects terms for display.
import { canonicalize, canonicalizeDecimal, baseUnits, contentHash, listingAddress } from '@kynesyslabs/dacs/canonical';
import { ed25519Verify, publicKeyFromRaw, signedBytes } from '@kynesyslabs/dacs/crypto';
import {parseDemosAgentClaimReference, identityBundleHash} from '@kynesyslabs/dacs/identity';
import { isListing } from '@kynesyslabs/dacs/artifacts';
import { validateListingArtifact, isVerifiedListingAdmission } from '@kynesyslabs/dacs';
import { OperationError } from '@kynesyslabs/dacs-client';
import {protocolSupport, MAX_PRICE_OS} from './protocol-contract.mjs';
import { CLAIM, EVIDENCE_SIMULATED, LISTING_ID, normalizeVersion, canonicalClaim, sameClaim } from './directory.mjs';
import { catalogSurfaces, contractRefusal, directoryCauseOf, isListingAnchorKind } from './listing-evidence.mjs';

/** Native rail used for the fixed DEM price check. */
export const DEM_RAIL = Object.freeze({ railId: 'demos-native:DEM', railVersion: 1 });
/** Number of decimal places in a DEM amount. */
export const DEM_DECIMALS = 9;
const LOCATOR = /^stor-[0-9a-f]{40}$/;
const MAX_ARTIFACT_BYTES = 64 * 1024;
/** Wallet modes in which this reader may call a supported Listing purchasable. Whether it is offered is decided by projectBuyerListing. */
const PURCHASE_MODES = [EVIDENCE_SIMULATED, 'keystore'];

const str = (value, max) => (typeof value === 'string' ? value.slice(0, max) : undefined);

/** Returns whether the signer verified these bytes with the advertised Ed25519 key. */
export function verifyComponent({ signedBytes: bytes, signature }) {
  if (signature?.algorithm !== 'ed25519' || typeof signature.value !== 'string' || typeof signature.signer !== 'string' || !CLAIM.test(signature.signer)) return false;
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature.value) || Buffer.from(signature.value, 'base64url').toString('base64url') !== signature.value) return false;
  try {
    const raw = Buffer.from(parseDemosAgentClaimReference(signature.signer)?.publicKey ?? []);
    const sig = Buffer.from(signature.value, 'base64url');
    if (raw.length !== 32 || sig.length !== 64) return false;
    return ed25519Verify(bytes, sig, publicKeyFromRaw(raw)) === true;
  } catch {
    return false;
  }
}

/** Returns the seller address or throws for an invalid agent claim. */
export function addressForClaim(claim) {
  if (typeof claim !== 'string' || !CLAIM.test(claim)) throw Error('invalid_seller_claim');
  return `0x${Buffer.from(parseDemosAgentClaimReference(claim).publicKey).toString('hex')}`;
}

function verifyClaimControl(bundle, claim, bytes) {
  if (bundle.presentation?.kind !== 'per-claim' || !Array.isArray(bundle.presentation.signatures)
    || !bundle.claims.some(entry => sameClaim(entry.ref, claim))) return false;
  const proof = bundle.presentation.signatures.find(entry => sameClaim(entry?.ref, claim));
  return Boolean(proof && verifyComponent({signedBytes: bytes,
    signature: {algorithm: 'ed25519', signer: claim, value: proof.signature}}));
}

// Both keys endorse the same complete bundle. Mere claim membership or a
// Listing signature by a secondary key does not prove publisher control.
function verifySellerControl({bundle, signer}) {
  const bytes = signedBytes('dacs-bundle-presentation:v1:', identityBundleHash(bundle));
  return verifyClaimControl(bundle, bundle.presentedBy, bytes) && verifyClaimControl(bundle, signer, bytes);
}

/** Maps an ordered SDK refusal to its Listing reason code. */
export function reasonForValidation(result) {
  const { disposition, step, reason } = result;
  if (disposition === 'revoked') return 'listing_revoked';
  if (step === 5) return 'listing_revocation_indeterminate';
  if (disposition === 'indeterminate') return step === 4 ? 'listing_signature_unverifiable' : 'listing_validation_indeterminate';
  switch (step) {
    case 1: case 2: return 'listing_schema_invalid';
    case 3: return 'listing_outside_validity';
    case 4: return 'listing_signature_invalid';
    case 6: return 'listing_identity_invalid';
    case 7: return reason === 'pipeline-invalid' ? 'listing_pipeline_invalid' : 'listing_delivery_unsupported';
    case 8: return 'listing_rail_rejected';
    case 9: return 'listing_signer_uncontrolled';
    default: return 'listing_validation_failed';
  }
}

const STEP_CHECKS = ['schema', 'dacs_version', 'validity_window', 'listing_signature', 'revocation', 'identity_presentation', 'pipeline', 'rails', 'seller_control'];
function validationChecks(result) {
  const checks = [];
  for (let step = 1; step <= 9; step += 1) {
    const name = STEP_CHECKS[step - 1];
    if (step < result.step) checks.push({ check: name, decision: 'pass' });
    else if (step === result.step) {
      const pass = result.disposition === 'verified';
      checks.push({ check: name, decision: pass ? 'pass' : result.disposition === 'rejected' || result.disposition === 'revoked' ? 'fail' : 'indeterminate', detail: str(result.reason, 80) });
    }
  }
  return checks;
}

/** Returns the supported fixed DEM price or the reason this profile cannot be purchased. */
export function purchaseGate(listing) {
  if (listing?.pricing?.kind !== 'fixed') return { purchasable: false, reason: 'pricing_not_fixed' };
  const price = listing.pricing.price;
  if (price?.currency !== 'DEM') return { purchasable: false, reason: 'currency_not_dem' };
  let amount, amountOs;
  try {
    if (typeof price.amount !== 'string' || price.amount.length > 24) throw Error('invalid_price');
    amount = canonicalizeDecimal(price.amount);
    amountOs = baseUnits(amount, DEM_DECIMALS);
    if (!/^[0-9]{1,30}$/.test(amountOs) || BigInt(amountOs) <= 0n) throw Error('invalid_price');
  } catch {
    return { purchasable: false, reason: 'price_invalid' };
  }
  if (BigInt(amountOs) > MAX_PRICE_OS) return {purchasable: false, reason: 'price_exceeds_limit'};
  if (amount !== price.amount) return {purchasable: false, reason: 'price_not_canonical'};
  const rails = Array.isArray(listing.acceptedRails) ? listing.acceptedRails : [];
  if (!rails.some((rail) => rail?.railId === DEM_RAIL.railId)) return { purchasable: false, reason: 'rail_not_dem' };
  const pipeline = Array.isArray(listing.pipeline) ? listing.pipeline : [];
  if (pipeline.some((phase) => /^negotiate-/.test(phase?.kind ?? '') && phase.kind !== 'negotiate-fixed-price')) return { purchasable: false, reason: 'negotiation_not_fixed_price' };
  if (!pipeline.some((phase) => phase?.kind === 'pay-dem' && phase?.parameters?.rail === DEM_RAIL.railId)) return { purchasable: false, reason: 'pipeline_not_pay_dem' };
  const support = protocolSupport(listing);
  if (!support.supported) return {purchasable: false, reason: `purchase_unsupported_${support.reasons[0]}`};
  return { purchasable: true, price: { kind: 'fixed', amount, currency: 'DEM', amountOs } };
}

/** Returns bounded display fields from a verified Listing. Seller text remains untrusted. */
export function projectListing(listing) {
  const terms = listing.terms && typeof listing.terms === 'object' ? listing.terms : {};
  const deliverable = listing.offering?.deliverable;
  return {
    title: str(listing.offering?.title, 200) ?? '',
    description: str(listing.offering?.description, 2000) ?? '',
    category: str(listing.offering?.category, 64),
    tags: Array.isArray(listing.offering?.tags) ? listing.offering.tags.filter((t) => typeof t === 'string').slice(0, 16).map((t) => t.slice(0, 32)) : [],
    deliverable: deliverable && typeof deliverable === 'object' ? { kind: str(deliverable.kind, 32), accessModel: str(deliverable.accessModel, 32), schemaUrl: str(deliverable.schemaUrl, 256) } : undefined,
    seller: { primaryClaim: listing.seller.identity.presentedBy, displayName: str(listing.seller.displayName, 200), publicEndpoint: str(listing.seller.publicEndpoint, 512) },
    pricing: listing.pricing?.kind === 'fixed'
      ? { kind: 'fixed', amount: str(listing.pricing.price?.amount, 24), currency: str(listing.pricing.price?.currency, 16), unit: str(listing.pricing.price?.unit, 32) }
      : { kind: str(listing.pricing?.kind, 32) },
    pipeline: Array.isArray(listing.pipeline) ? listing.pipeline.slice(0, 16).map((phase) => str(phase?.kind, 64)) : [],
    acceptedRails: Array.isArray(listing.acceptedRails) ? listing.acceptedRails.slice(0, 8).map((rail) => ({ railId: str(rail?.railId, 64), railVersion: Number.isSafeInteger(rail?.railVersion) ? rail.railVersion : undefined })) : [],
    terms: {
      deadlineSecAfterCommit: Number.isSafeInteger(terms.deadlineSecAfterCommit) ? terms.deadlineSecAfterCommit : undefined,
      cancellationPolicy: str(terms.cancellationPolicy, 32),
      acceptanceModel: str(terms.acceptanceModel, 32),
      transcriptDisclosurePolicy: str(terms.transcriptDisclosurePolicy, 64),
      termsOfServiceUrl: str(terms.termsOfServiceUrl, 512),
      termsOfServiceHash: str(terms.termsOfServiceHash, 64),
    },
    validity: { notBefore: listing.validity?.notBefore, notAfter: listing.validity?.notAfter },
    requiredCapabilities: Array.isArray(listing.requiredCapabilities) ? listing.requiredCapabilities.slice(0, 8).map((c) => str(c, 8)) : [],
  };
}

function artifactFromRecord(record) {
  let data = record?.data;
  if (typeof data === 'string') {
    if (Buffer.byteLength(data, 'utf8') > MAX_ARTIFACT_BYTES) return null;
    try { data = JSON.parse(data); } catch { return null; }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const snapshot = structuredClone(data);
  try { if (Buffer.byteLength(canonicalize(snapshot), 'utf8') > MAX_ARTIFACT_BYTES) return null; } catch { return null; }
  return snapshot;
}

/**
 * Returns a read-only verifier. Missing readers throw and invalid coordinates reject.
 * Only the local wallet mode, simulated or keystore, makes a supported Listing purchasable here.
 */
export function createListingVerifier({ directory, chain, now = Date.now, walletMode } = {}) {
  if (!directory || typeof directory.findSummary !== 'function') throw Error('directory_client_required');
  if (!chain || typeof chain.storageRead !== 'function') throw Error('chain_reader_required');

  // Revocation markers live at storage-program anchors too; any other anchor
  // kind or a read failure is indeterminate inside the SDK (never absent).
  async function readMarker(anchor) {
    if (anchor?.kind !== 'storage-program' || typeof anchor.locator !== 'string' || !LOCATOR.test(anchor.locator)) throw Error('marker_anchor_unsupported');
    const record = await chain.storageRead(anchor.locator);
    return record ? artifactFromRecord(record) : null;
  }

  function validationDeps(summary) {
    return {
      nowMs: () => now(),
      verifyListingSignature: verifyComponent,
      verifyIdentityPresentation: ({ bundle, signedBytes: bytes }) => verifyClaimControl(bundle, bundle.presentedBy, bytes),
      verifySellerControl,
      revocation: { surfaces: catalogSurfaces(summary), readMarker, verifyMarkerSignature: verifyComponent },
      loadRailResolution: () => ({
        trustPhase: 'PA-1',
        trustPolicyAcceptsPA1: true,
        registry: { state: 'not-used', entries: [], definitions: [] },
        inCodeDefinitions: [{ railId: DEM_RAIL.railId, railVersion: DEM_RAIL.railVersion, phaseHandler: 'pay-dem', governanceAnchoring: 'in-code', signatureValid: true }],
      }),
    };
  }

  async function getListing({ listingId, version, seller }) {
    seller = canonicalClaim(seller);
    const wanted = normalizeVersion(version);
    if (typeof listingId !== 'string' || !LISTING_ID.test(listingId) || wanted === null || typeof seller !== 'string' || !CLAIM.test(seller)) throw Error('invalid_listing_coordinates');
    const coordinates = { listingId, version: wanted, seller, logicalAddress: listingAddress(seller, listingId, wanted) };
    const checks = [];
    // No Directory context (unreachable, or a catalog observation the SDK
    // cannot use to establish absence of revocation) means no new purchase.
    const DIRECTORY_CONTEXT = ['directory_unavailable', 'listing_revocation_indeterminate'];
    const refuse = (reason, extra = {}) => ({
      evidenceMode: directory.evidenceMode, verified: false, reason, purchasable: false,
      purchaseReason: DIRECTORY_CONTEXT.includes(reason) ? 'directory_unavailable' : 'listing_not_verified',
      coordinates, checks, ...extra,
    });

    // 1. Directory: pointer and catalog context only. No context, no purchase.
    let summary;
    try {
      summary = await directory.findSummary({ listingId, version: wanted, seller });
    } catch (error) {
      const cause = directoryCauseOf(error);
      checks.push({ check: 'directory_summary', decision: 'indeterminate', detail: cause.directoryCause });
      return refuse('directory_unavailable', cause);
    }
    if (!summary) {
      checks.push({ check: 'directory_summary', decision: 'fail', detail: 'no catalog row for these coordinates' });
      return refuse('listing_unanchored');
    }
    const problem = contractRefusal(summary);
    if (problem || !isListingAnchorKind(summary.anchor.kind)) {
      const reason = problem?.reason ?? 'listing_not_verified';
      checks.push({ check: 'directory_summary', decision: 'fail', detail: reason });
      return refuse(reason);
    }
    checks.push({ check: 'directory_summary', decision: 'pass' });
    const anchor = { kind: 'storage-program', locator: summary.anchor.locator };

    // 2. Chain: read the anchored bytes through the read-only reader.
    let record;
    try {
      record = await chain.storageRead(anchor.locator);
    } catch {
      checks.push({ check: 'anchor_read', decision: 'indeterminate', detail: 'chain read failed' });
      return refuse('listing_read_unavailable', { anchor });
    }
    if (!record) {
      checks.push({ check: 'anchor_read', decision: 'indeterminate', detail: 'nothing readable at the locator (not authoritative absence on Demos)' });
      return refuse('listing_unanchored', { anchor });
    }
    if (typeof record.owner === 'string') anchor.owner = record.owner.slice(0, 66);
    if (typeof record.createdByTx === 'string') anchor.createdByTx = record.createdByTx.slice(0, 64);
    const artifact = artifactFromRecord(record);
    if (!artifact) {
      checks.push({ check: 'anchor_read', decision: 'fail', detail: 'record data is not a bounded JSON object' });
      return refuse('listing_schema_invalid', { anchor });
    }
    checks.push({ check: 'anchor_read', decision: 'pass' });

    // 3. Exact bytes: the chain copy must hash to what the Directory claimed.
    let hash;
    try { hash = contentHash(artifact); } catch { hash = null; }
    if (hash !== summary.contentHash) {
      checks.push({ check: 'content_hash', decision: 'fail', detail: 'anchored content hash differs from the Directory contentHash' });
      return refuse('listing_hash_mismatch', { anchor, contentHash: hash ?? undefined });
    }
    checks.push({ check: 'content_hash', decision: 'pass' });

    // 4. The signed publisher and coordinates establish Listing authority.
    // Storage owner remains separate deployer provenance on the anchor.
    const presentedBy = artifact.seller?.identity?.presentedBy;
    if (artifact.listingId !== listingId || artifact.listingVersion !== wanted || !sameClaim(presentedBy, seller)) {
      checks.push({ check: 'coordinates', decision: 'fail', detail: 'artifact coordinates differ from the request' });
      return refuse('listing_coordinates_mismatch', { anchor, contentHash: hash });
    }
    checks.push({ check: 'coordinates', decision: 'pass' });

    // 5. The SDK's ordered reader: signature, revocation, identity, pipeline,
    //    rails, signer control. Admission is bound to the exact raw bytes.
    let result;
    try {
      result = await validateListingArtifact(artifact, validationDeps(summary));
    } catch {
      checks.push({ check: 'listing_signature', decision: 'indeterminate', detail: 'validator failed' });
      return refuse('listing_validation_indeterminate', { anchor, contentHash: hash });
    }
    checks.push(...validationChecks(result));
    if (!isVerifiedListingAdmission(artifact, result) || !isListing(result.listing) || result.listingContentHash !== hash) {
      const reason = result.disposition === 'verified' ? 'listing_validation_failed' : reasonForValidation(result);
      return refuse(reason, { anchor, contentHash: hash, revocation: result.revocation });
    }
    const listing = result.listing;

    // 6. Purchase gate: fixed DEM on demos-native:DEM via pay-dem.
    const gate = purchaseGate(listing);
    const out = {
      evidenceMode: directory.evidenceMode,
      verified: true,
      purchasable: gate.purchasable && PURCHASE_MODES.includes(walletMode),
      purchaseProfileSupported: gate.purchasable,
      fundedPurchaseAvailable: false,
      coordinates,
      anchor,
      contentHash: hash,
      listing: projectListing(listing),
      // The Listing carries no payout binding. The payment uses the seller
      // address derived from the primary claim.
      payee: { address: addressForClaim(seller), source: 'seller-primary-claim', payoutBinding: null },
      railResolution: structuredClone(result.railResolution),
      revocation: result.revocation,
      catalog: { status: summary.status, catalogObservedAt: summary.catalogObservedAt },
      checks,
    };
    if (gate.purchasable) out.price = gate.price;
    if (!gate.purchasable) out.purchaseReason = gate.reason;
    else if (!out.purchasable) out.purchaseReason = 'funded_purchase_unavailable';
    return out;
  }

  return Object.freeze({ getListing });
}

/**
 * What the Listing tool shows for a reader's result. A Listing the reader did not call purchasable keeps its own reasons and is not
 * checked again. Any other is checked once more by `verifier`, against the request and never against the coordinates in the result, and
 * is offered only with purchases switched on and the keystore wallet. A held check shows the Listing as not for sale with the
 * check's message, and a check that got no answer from the chain with listing_read_unavailable. Throws listing_mismatch when the check
 * does not cover the requested Listing or read other signed content than the result shows, and the check's other errors.
 */
export async function projectBuyerListing(result, { request: { listingId, version, seller }, verifier, activation, mode }) {
  const shown = { ...result, purchasable: false, fundedPurchaseAvailable: false };
  if (result?.verified !== true || result.purchasable !== true) return shown;
  let verdict;
  try {
    verdict = await verifier.verify({ listingId, version, seller, fresh: true });
  } catch (error) {
    if (error?.code !== 'profile_not_admitted') throw error;
    return { ...shown, reason: error.message, purchaseReason: error.message };
  }
  const { transactable, listing, checks, contentHash: checkedHash, chainAnswered } = verdict ?? {};
  const matches = Array.isArray(checks) ? checks.filter(check => check?.name === 'directory-coordinates-match') : [];
  const isSame = matches.length > 0 && matches.every(check => check.ok === true) && typeof checkedHash === 'string' && checkedHash === result.contentHash;
  // Without the chain's answer nothing shows that the Listing changed.
  if (isSame && transactable !== true && chainAnswered === false) return { ...shown, reason: 'listing_read_unavailable', purchaseReason: 'listing_read_unavailable' };
  if (transactable !== true || !isSame || listing?.listingId !== listingId
    || listing.listingVersion !== version || listing.seller?.identity?.presentedBy !== seller) {
    throw new OperationError('listing_mismatch', 'the checked Listing is not the requested one');
  }
  if (activation !== 'testnet-tp1' || mode !== 'keystore') return { ...shown, purchaseReason: 'funded_purchase_unavailable' };
  return { ...shown, purchasable: true, fundedPurchaseAvailable: true };
}
