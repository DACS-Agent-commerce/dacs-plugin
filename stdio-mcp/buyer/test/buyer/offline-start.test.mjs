import {test} from 'node:test';
import assert from 'node:assert/strict';
import {canonicalize, listingAddress, contentHash, sha256Hex} from '@kynesyslabs/dacs/canonical';
import {generateCanonicalJobId, createFixedPriceAgreementSigningPlan, fixedPriceAgreementLogicalAddress, fixedPriceAgreementSignedBytes} from '@kynesyslabs/dacs/negotiate';
import {fixtureOffer} from '../helpers/fixture-seller.mjs';
import {createOfflineWallet} from '../helpers/simulated-wallet.mjs';
import {createBuyer, fixtureVerifiedListing, SIMULATED_BUYER_CLAIM} from '../../src/engine.mjs';
import {addressForClaim, claimForAddress, protocolSupport, verifiedListingTerms} from '../../src/listing-terms.mjs';
import {planStart, summarizeIntent, termsHashFor, verifyStartReceipt} from '../../src/offline-start.mjs';

import {makeIntent} from './wallet-worker.mjs';
import {captureIntent} from '../../src/wallet.mjs';
import {buildStorageProgramCreatePayload, storageFeeOs} from '../../dist/storage_tx.js';

const now = 1_750_000_000_000;
const offer = fixtureOffer(now);
const listing = fixtureVerifiedListing(offer);
const EVIDENCE_MODE = 'simulated-fixture', options = {now, mode: EVIDENCE_MODE};
const buyerClaim = SIMULATED_BUYER_CLAIM;

test('listing terms bind the seller, price, rail and lifetime before planning', async () => {
  const {terms, pin, verification, listing: copy} = verifiedListingTerms(listing, options);
  assert.deepEqual(copy, listing.listing);
  assert.notEqual(copy, listing.listing);
  assert.equal(verification, EVIDENCE_MODE);
  assert.equal(copy.offering.title, offer.title);
  assert.deepEqual(pin, {listingId: offer.listingId, version: 1, contentHash: contentHash(copy)});
  const seller = copy.seller.identity.presentedBy;
  assert.deepEqual(terms, {...pin, seller, payee: offer.payee, price: offer.price, rail: offer.rail,
    network: offer.network, expiresAt: offer.expiresAt, deliverableHash: sha256Hex(canonicalize(copy.offering.deliverable))});
  const address = addressForClaim(seller);
  assert.equal(claimForAddress(address), seller);
  assert.throws(() => addressForClaim('invalid'), /invalid_claim/);
  assert.throws(() => claimForAddress('invalid'), /invalid_buyer_address/);
  const verified = {...listing, pin, disposition: 'verified', payee: address};
  assert.equal(verifiedListingTerms(verified, options).terms.payee, address);
  for (const [changes, error] of [
    [{payee: offer.payee}, 'payee_mismatch'], [{pin: {...pin, version: 2}}, 'listing_pin_mismatch'],
    [{expiresAt: now}, 'quote_expired_or_unbounded'], [{network: 'other'}, 'non_testnet_refused'],
    [{anchorLocator: ''}, 'invalid_anchor_locator'], [{disposition: 'unverified'}, 'listing_not_verified']
  ]) assert.throws(() => verifiedListingTerms({...verified, ...changes}, options), {message: error});
  assert.equal(verifiedListingTerms(verified, options).anchorLocator, listingAddress(seller, pin.listingId, pin.version));
  assert.equal(verifiedListingTerms({...verified, anchorLocator: 'x'.repeat(512)}, {...options, quoteExpiresAt: now + 1}).terms.expiresAt, now + 1);
  assert.throws(() => verifiedListingTerms(listing, {...options, mode: 'other'}), /fixture_listing_refused_outside_simulation/);
  assert.throws(() => verifiedListingTerms(listing, {...options, now: -1}), /listing_outside_validity/);
  const wallet = createOfflineWallet();
  for (const [change, reason, message = 'listing_unsupported'] of [
    [v => v.pipeline.reverse(), 'pipeline', 'listing_invalid'], [v => v.pipeline[2].parameters.rail = 'other', 'rail', 'listing_invalid'],
    [v => v.acceptedRails[0].railVersion++, 'accepted_rails'], [v => v.offering.deliverable.kind = 'other', 'deliverable', 'listing_invalid'],
    [v => v.pricing.price.currency = 'USD', 'pricing'], [v => v.terms.deadlineSecAfterCommit = 86401, 'deadline'],
    [v => v.terms.acceptanceModel = 'manual', 'acceptance_model', 'listing_invalid'],
    ...['1.0','0','3.000000001'].map(amount => [v => v.pricing.price.amount = amount, 'price', amount === '3.000000001' ? 'listing_unsupported' : 'listing_invalid']),
    [v => v.signature.signer = buyerClaim, null, 'listing_invalid'],
    [v => v.listingId = '..', null, 'invalid_listing_id'], [v => delete v.seller, null, 'listing_invalid'],
    [v => v.validity.notBefore = now + 1, null, 'listing_outside_validity']
  ]) {
    const changed = structuredClone(listing);
    change(changed.listing);
    if (reason) assert.ok(protocolSupport(changed.listing).reasons.includes(reason), reason);
    assert.throws(() => verifiedListingTerms(changed, options), {message}, reason);
    const buyer = createBuyer({wallet, now: () => now, listing: {get: async () => changed}});
    await assert.rejects(buyer.quote(offer.listingId), {message});
    await assert.rejects(buyer.buy(offer.listingId, assert.fail), {message});
  }
  const cap = structuredClone(listing);
  cap.listing.pricing.price.amount = '3';
  assert.equal(verifiedListingTerms(cap, options).terms.price.amount, '3');
  assert.throws(() => verifiedListingTerms({...listing, anchorLocator: 'a'.repeat(513)}, options), /invalid_anchor_locator/);
  for (const message of ['quote_changed','rail_resolution_changed']) {
    const changed = structuredClone(listing);
    if (message === 'quote_changed') changed.listing.pricing.price.amount = '2';
    else changed.railResolution = {disposition: 'verified', reason: 'fixture'};
    let reads = 0;
    const buyer = createBuyer({wallet, now: () => now, listing: {get: async () => ++reads === 1 ? listing : changed}});
    await assert.rejects(buyer.buy(offer.listingId, assert.fail), {message});
  }
  assert.deepEqual(wallet.calls, []);
});

test('the offline plan binds every write and keeps fee units distinct', async () => {
  const input = {...options, buyerClaim, listing, sessionPublicKey: 'b'.repeat(64), jobId: generateCanonicalJobId({timestamp: now}), anchorNonce: 8, feeCeiling: '0.3'};
  const {intent, draft, plan} = planStart(input);
  const [delegation, presentation, agreement, anchor] = intent.writes;
  assert.equal(delegation.payloadHash, sha256Hex(Buffer.from(delegation.bytes, 'hex')));
  assert.equal(presentation.messageHash, sha256Hex(Buffer.from(presentation.bytes, 'hex')));
  assert.deepEqual(plan, JSON.parse(JSON.stringify(createFixedPriceAgreementSigningPlan(draft))));
  assert.equal(agreement.agreementHash, contentHash(draft));
  assert.equal(anchor.createPayloadHash, contentHash(anchor.payload));
  assert.equal(anchor.anchorNonce, 8);
  assert.equal(BigInt(anchor.maxFeeOs) - BigInt(anchor.storageFeeOs), 300000000n);
  assert.equal(termsHashFor(intent, 'fixture', '0.3'), contentHash({intent, request: 'fixture', feeCeiling: '0.3'}));
  for (const write of summarizeIntent(intent).writes) for (const key of ['bytes', 'payload', 'plan']) assert.ok(!(key in write));
  const summary = summarizeIntent({...intent, internalNote: 'unlisted'});
  assert.deepEqual(summary, summarizeIntent(intent));
  summary.price.amount = '2';
  assert.equal(intent.price.amount, '1');
  const purchaseId = 'purchase';
  const receipt = await createOfflineWallet().start(intent, purchaseId);
  const verify = value => verifyStartReceipt(value, receipt, buyerClaim, {...options, purchaseId});
  assert.equal((await verify(intent)).outcome, 'simulated');
  const hex = text => Buffer.from(text).toString('hex');
  assert.equal(delegation.bytes, hex('dacs-chatgpt-plugin:seller-session-delegation:v1:' + canonicalize(delegation.payload)));
  assert.equal(presentation.bundleHash, sha256Hex(canonicalize(presentation.bundle)));
  assert.equal(presentation.bytes, hex('dacs-bundle-presentation:v1:' + presentation.bundleHash));
  assert.equal(agreement.bytes, hex(fixedPriceAgreementSignedBytes(plan)));
  assert.equal(agreement.planHash, plan.planHash);
  const logicalAddress = fixedPriceAgreementLogicalAddress(input.jobId);
  const record = {logicalAddress, jobId: input.jobId, agreementHash: plan.agreementHash, planHash: plan.planHash, draft};
  const data = {...record, artifactKind: 'AgreementSigningPlan', contentHash: plan.agreementHash,
    envelopeHash: sha256Hex(canonicalize(record)), anchorKind: 'dacs-stdio-mcp-buyer/agreement-signing-plan-anchor/v1'};
  assert.deepEqual(anchor.payload, buildStorageProgramCreatePayload({logicalAddress, deployer: '0x' + buyerClaim.slice(-64),
    nonce: 8, data, contentHash: contentHash(data), envelopeHash: sha256Hex(canonicalize(data)), networkBinding: {network: 'demos-testnet'}}));
  assert.equal(anchor.sizeBytes, Buffer.byteLength(JSON.stringify(data)));
  assert.equal(anchor.storageFeeOs, storageFeeOs(data).toString());
  for (const [changes, message] of [
    [{mode: 'other'}, 'funded_purchase_unavailable'], [{buyerClaim: 'invalid'}, 'invalid_buyer_claim'],
    [{buyerClaim: intent.listing.seller}, 'buyer_is_seller'], [{now: -1}, 'invalid_clock'],
    [{sessionPublicKey: 'short'}, 'invalid_session_key'], [{jobId: 'other'}, 'invalid_job_id'],
    [{anchorNonce: 0}, 'invalid_anchor_nonce'], [{feeCeiling: '300000000'}, 'fee_ceiling_refused'],
    [{feeCeiling: undefined}, 'fee_ceiling_refused'], [{listing: {}}, 'listing_not_verified']
  ]) assert.throws(() => planStart({...input, ...changes}), {message});
  for (const path of ['buyer','jobId','generatedAt','expiresAt','network','rail','feeCeiling','payee','price.amount',
    'listing.seller','listing.contentHash','writes.0.payload.sessionPublicKey','writes.0.payload.expiresAt',
    ...intent.writes.flatMap((w,i) => Object.keys(w).map(k => 'writes.' + i + '.' + k)),
    'writes.1.bundle.sessionNonce','writes.2.plan.draft.terms.price.amount','writes.2.plan.planHash',
    'writes.2.plan.separator','writes.2.plan.signedBytes.0','writes.3.payload.metadata.networkBinding.network']) {
    const changed = structuredClone(intent), parts = path.split('.'), field = parts.pop();
    const parent = parts.reduce((v,k) => v[k], changed);
    parent[field] = typeof parent[field] === 'number' ? parent[field] + 1 : 'changed';
    if (path === 'expiresAt') parent[field] = delegation.payload.expiresAt + 1;
    await assert.rejects(verify(changed), /intent_invalid/, path);
  }
  await assert.rejects(verifyStartReceipt(intent, receipt, 'wrong', {...options, purchaseId}), /invalid_buyer_claim/);
  await assert.rejects(verifyStartReceipt(intent, receipt, buyerClaim, {mode: 'other', purchaseId}), /invalid_start_receipt/);
  const observed = [], wallet = createOfflineWallet();
  wallet.checkBudget = (...args) => observed.push(args[1]);
  const buyer = createBuyer({wallet, now: () => now, listing: {get: async () => listing}});
  const done = await buyer.buy(offer.listingId, async (step, view) => {
    assert.equal(view.feeCeiling, '0.3');
    assert.equal(view.termsHash, contentHash({terms: view.terms, request: view.request, feeCeiling: '0.3'}));
    return true;
  });
  assert.equal(done.feeCeiling, '0.3');
  assert.deepEqual(observed, Array(6).fill('300000000'));
  const deployer = '0x' + 'b'.repeat(64), synthetic = makeIntent({...offer, payee: deployer});
  const transport = {deployer, nonce: 4, networkBinding: {chainIdentity: 'c'.repeat(64)}};
  captureIntent(synthetic, transport);
  for (const feeCeiling of ['0.4', undefined, 'invalid']) {
    assert.throws(() => captureIntent({...synthetic, feeCeiling}, transport), /purchase_authority_refused/);
  }
  assert.equal(wallet.calls.length, 2);
});
