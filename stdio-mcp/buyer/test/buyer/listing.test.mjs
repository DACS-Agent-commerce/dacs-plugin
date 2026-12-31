// The Listing reader, and what the four tools do with a Listing. dacs_get_listing runs in this process through the shipped start, with the
// observers of pty-child.test.mjs around server.mjs; none of them answers for the reader or its rules. dacs_buy and dacs_purchase_status run
// in one child for each case, with files of its own, over the same reader and the real buyer. That child loads the test activation and the
// client hold hook, and nothing else is replaced.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {canonicalize, contentHash, encodeAddressSegment, sha256Hex} from '@kynesyslabs/dacs/canonical';
import {privateKeyFromSeed, signedBytes} from '@kynesyslabs/dacs/crypto';
import {identityBundleHash} from '@kynesyslabs/dacs/identity';
import {createListingVerifier as createClientVerifier} from '@kynesyslabs/dacs-client';
import {TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';

// Purchases are switched off in this file.
await import('../helpers/held-switch.mjs');
const {chainCoords} = await import('../helpers/approval-child.mjs');
const {refusal, runRole, SEAM} = await import('../helpers/server-runs.mjs');
const {addressForClaim, createListingVerifier, projectBuyerListing, purchaseGate, verifyComponent} = await import('../../src/listing.mjs');
const {protocolSupport} = await import('../../src/protocol-contract.mjs');
const {registerDiscoveryTools} = await import('../../src/tools-discovery.mjs');
const {sellerData, toToolResult} = await import('../../src/seller-output.mjs');
const {
  listingOfSize, listingWithMetadata,
  PRIV, PUB, CLAIM, OTHER_SEED, OTHER_PRIV, OTHER_CLAIM, LOCATOR, MARKER,
  NOW, sign, bundle, signedListing, row, projected, origin, sellerDirectory,
  record, setup, decisions, railVectors, listingWithSecondarySigner, revocationFixture,
} = await import('./fixtures/listing.mjs');
const {createListingVerifierDouble, supportedListing} = await import('../helpers/listing-verifier.mjs');
const {bindStdioTestnet} = await import('../../src/guards.mjs');
const {directory: stateDirectory, keyless, session} = await import('./pty-child.test.mjs');

/** The payout identity of every Listing here, as a tool answer carries it. */
const PAYEE = sellerData({address: '0x' + PUB, source: 'seller-primary-claim', payoutBinding: null});
const noVerifier = {verify: () => assert.fail('a Listing that is not for sale is not checked again')};
/** Registers the real discovery tools over the real reader and both real projections, and returns them by name. */
function discoveryTools({directory, chain, walletMode}) {
  const tools = new Map(), {getListing} = createListingVerifier({directory, chain, now: () => NOW, walletMode});
  const projectListing = (result, request) => projectBuyerListing(result, {request, verifier: noVerifier, activation: 'held', mode: walletMode});
  registerDiscoveryTools({}, {directoryClient: directory, getListing, projectListing, register(name, server, schema, run, {description, annotations}) {
    tools.set(name, {description, schema, readOnlyHint: annotations.readOnlyHint,
      run: async args => toToolResult(name, await run(args)).structuredContent});
  }});
  return tools;
}

/**
 * Starts the real server from its keystore settings and connects a client.
 * One local fetch answers for the Directory and the node. Unless `simulated` is
 * false, the simulated wallet stands in for the keystore actions. The shipped start never shows a Listing as for sale, so a case
 * about a Listing that is for sale asks for the reader's own result with `raw`.
 */
async function connect(t, listing, {summary, records = {[LOCATOR]: record(listing)}, headers = {}, simulated = true, raw = false} = {}) {
  const {env, clock, runtimeDeps} = keyless(stateDirectory(t)), reads = [];
  const rowSummary = summary ?? row(listing, {catalogObservedAt: clock() - 3_600_000});
  const claim = rowSummary.seller.primaryClaim;
  async function fetchImpl(rawUrl, init) {
    const url = String(rawUrl);
    if (url === origin + '/api/dacs/sellers/' + encodeURIComponent(claim)) {
      const identity = {bundleVersion: 1, presentedBy: claim, claims: [{ref: claim}], presentation: {}};
      return Object.defineProperty(Response.json({identity, reputation: {ignored: true}, deals: [], listings: [rowSummary]}, {headers}), 'url', {value: url});
    }
    if (url.startsWith(origin + '/api/dacs/listings?')) {
      return Object.defineProperty(Response.json({listings: [{...rowSummary, offering: listing.offering, pricing: listing.pricing}]}, {headers}), 'url', {value: url});
    }
    if (url.startsWith(origin + '/api/dacs/listings/')) {
      return Object.defineProperty(Response.json(listing, {headers}), 'url', {value: url});
    }
    if (url.includes('/storage-program/')) {
      const loc = url.split('/storage-program/')[1], rec = records[loc];
      const data = typeof rec?.data === 'string' ? JSON.parse(rec.data) : rec?.data;
      return Object.defineProperty(Response.json(data ? {success: true, data, owner: addressForClaim(claim)} : {success: false}), 'url', {value: url});
    }
    const {message, data} = JSON.parse(init.body).params[0];
    if (message === 'getStorageProgram') {
      reads.push(data.storageAddress);
      return Object.defineProperty(Response.json({result: 200, response: records[data.storageAddress] ?? null}), 'url', {value: url});
    }
    return runtimeDeps.fetchImpl(url, init);
  }
  const s = await session(t, {env, raw, simulated, deps: {clock, runtimeDeps: {...runtimeDeps, fetchImpl}}});
  return Object.assign(s, {reads, coordinates: coordinatesOf(listing)});
}
const coordinatesOf = ({listingId, listingVersion: version, seller: {identity: {presentedBy: seller}}}) => ({listingId, version, seller});
/** What the shipped start did in every case here: it opened no terminal and no page and used no wallet. */
const STARTED = ['keystore', 'reader'];
/** Reads and buys this Listing once through the tools over the real buyer. `more` is for the role listing of server-scenario.mjs. */
const buyListing = (t, listing, {summary, records} = {}, more = {}) => runRole(t, 'listing', {signed: listing, summary, records, walletMode: 'keystore', ...coordinatesOf(listing), ...more});
/** The buy of a refused Listing ends before a purchase, an approval or a wallet exists, and a status call without an ID reads nothing. */
async function assertNoPurchase(t, listing, reason, context) {
  const h=await buyListing(t,listing,context);
  assert.deepEqual([h.shown.verified,h.shown.purchasable,h.shown.reason],[sellerData(false),false,reason],'the reader behind dacs_buy gives the same reason');
  assert.deepEqual(h.bought,{answer:refusal('listing_not_transactable'),touched:{listing:1,byKey:1},reads:0},'dacs_buy refuses with its own code and nothing else');
  assert.deepEqual([h.operations,h.cards],[0,0],'no Start or Pay approval');
  assert.deepEqual(h.noId,{answer:refusal('buyer_operation_refused'),touched:{},reads:0});
  assert.equal(h.effects,0,'no Start or Pay effect');
}

test('registerDiscoveryTools registers two read-only tools whose arguments never name an origin, URL or wallet', async () => {
  const listing = signedListing(), asked = [];
  const directory = {evidenceMode: 'simulated-fixture', search: async args => { asked.push(args); return {listings: []}; },
    findSummary: async () => projected(row(listing))};
  const chain = {storageRead: async () => record(listing)};
  const tools = discoveryTools({directory, chain});
  assert.deepEqual([...tools.keys()], ['dacs_search', 'dacs_get_listing']);
  for (const [name, tool] of tools) {
    assert.equal(tool.readOnlyHint, true, name);
    assert.match(tool.description, /discovery hints|never admission|No approval/i);
    assert.ok(!Object.keys(tool.schema.shape).some(k => /origin|url|wallet|network|approve/i.test(k)), name);
  }
  const search = tools.get('dacs_search');
  assert.deepEqual(await search.run(search.schema.parse({query: 'report', seller: CLAIM, limit: 5})), {listings: []});
  assert.deepEqual(asked, [{query: 'report', category: undefined, primaryClaim: CLAIM, limit: 5, cursor: undefined}]);
  assert.throws(() => search.schema.parse({query: 'x'.repeat(201)})); assert.throws(() => search.schema.parse({seller: 'nobody'})); assert.throws(() => search.schema.parse({origin: 'https://x.invalid'}));
  const get = tools.get('dacs_get_listing');
  const coordinates = {listingId: 'fixture-report', version: 1, seller: CLAIM};
  assert.deepEqual((await get.run(get.schema.parse(coordinates))).verified, sellerData(true));
  assert.throws(() => get.schema.parse({...coordinates, version: '1'}));
  assert.throws(() => get.schema.parse({listingId: 'fixture-report', version: '0', seller: CLAIM})); assert.throws(() => get.schema.parse({listingId: 'a b', version: 1, seller: CLAIM}));
  assert.throws(() => discoveryTools({directory, chain: {}}), /chain_reader_required/);
  assert.throws(() => discoveryTools({chain}), /directory_client_required/);
});

for (const kind of ['wrong inner key','wrong bundle hash','swapped presentation signature']) test(`valid outer Listing rejects ${kind} at identity step, with zero Start/Pay`, async t => {
  const identity=bundle();
  const hash=identityBundleHash(identity);
  identity.presentation.signatures[0].signature = kind==='wrong inner key'
    ? sign('dacs-bundle-presentation:v1:',hash,privateKeyFromSeed(OTHER_SEED))
    : kind==='wrong bundle hash' ? sign('dacs-bundle-presentation:v1:',sha256Hex('other bundle'))
    : sign('dacs-listing:v1:',hash);
  const listing=signedListing({seller:{identity,displayName:'Fixture seller'}});
  const h=setup({listing}), result=await h.get();
  assert.equal(result.verified,false);assert.equal(result.purchasable,false);
  assert.equal(result.reason,'listing_identity_invalid');
  assert.equal(decisions(result,'listing_signature'),'pass');
  assert.equal(decisions(result,'identity_presentation'),'fail');
  await assertNoPurchase(t,listing,'listing_identity_invalid');
});
test('discovery and planning share price, pipeline and deadline support limits',async()=>{
  for(const amount of ['3','3.000000001','4']) {
    const listing=signedListing({pricing:{kind:'fixed',price:{amount,currency:'DEM'}}});
    const r=await setup({listing}).get();assert.equal(r.verified,true);
    assert.equal(r.purchasable,amount==='3');if(amount!=='3') assert.equal(r.purchaseReason,'price_exceeds_limit');
  }
  const fixed=signedListing();
  assert.equal(purchaseGate({...fixed,terms:{...fixed.terms,deadlineSecAfterCommit:86400}}).purchasable,true);
  assert.equal(purchaseGate({...fixed,terms:{...fixed.terms,deadlineSecAfterCommit:86401}}).reason,'purchase_unsupported_deadline');
  assert.equal(purchaseGate({...fixed,pipeline:[fixed.pipeline[0],{kind:'commit-agreement'},...fixed.pipeline.slice(2)]}).reason,'purchase_unsupported_pipeline');
});

test('dot-only SDK Listing IDs are refused before reads and by the discovery tool schema',async()=>{
  for(const listingId of ['.','..']) {
    const listing=signedListing({listingId}),h=setup({listing});
    await assert.rejects(h.get(), /invalid_listing_coordinates/);
    assert.deepEqual(h.reads, []);
    const tools=discoveryTools({directory:{evidenceMode:'simulated-fixture',search:async()=>({listings:[]}),findSummary:async()=>projected(row(listing))},
      chain:{storageRead:async()=>record(listing)},walletMode:'simulated-fixture'});
    const get=tools.get('dacs_get_listing');assert.throws(()=>get.schema.parse(h.coordinates));
  }
});
test('a Directory simulation header cannot make a Listing purchasable; the local wallet mode decides',async t=>{
  const listing=signedListing(),reads=[],coordinates={listingId:listing.listingId,version:1,seller:CLAIM};
  const headers={'x-dacs-simulation':'simulated-fixture'},directory=sellerDirectory([row(listing)],headers);
  const chain={storageRead:async locator=>{reads.push(locator);return record(listing);}};
  for(const walletMode of [undefined,'keystore-purchase-only']) {
    reads.length=0;
    const result=await createListingVerifier({directory,chain,now:()=>NOW,walletMode}).getListing(coordinates);
    assert.deepEqual(reads,[LOCATOR]);
    assert.equal(directory.evidenceMode,'simulated-fixture');assert.equal(result.verified,true);assert.equal(result.purchaseProfileSupported,true);
    assert.equal(result.purchasable,false);assert.equal(result.purchaseReason,'funded_purchase_unavailable');assert.equal(result.fundedPurchaseAvailable,false);
  }
  // Composed server: the keystore wallet mode reaches the verifier without opening wallet actions at start.
  const s=await connect(t,listing,{headers,simulated:false});
  assert.equal(s.runtime.actions,undefined);
  assert.equal(s.runtime.purchaseConfig.walletMode,'keystore');
  const r=(await s.call('dacs_get_listing',coordinates)).structuredContent;
  assert.deepEqual(s.reads,[LOCATOR]);assert.deepEqual(r.evidenceMode,sellerData('simulated-fixture'));
  assert.deepEqual(r.verified,sellerData(true));assert.equal(r.purchasable,false);assert.equal(r.purchaseReason,'funded_purchase_unavailable');
});
test('composed Directory and chain server with an explicit simulated wallet makes the Listing purchasable and dacs_buy reaches Approval 1',async t=>{
  const listing=signedListing(),coordinates={listingId:listing.listingId,version:1,seller:CLAIM};
  const s=await connect(t,listing,{raw:true});
  const r=(await s.call('dacs_get_listing',coordinates)).structuredContent;
  assert.deepEqual(s.reads,[LOCATOR]);
  assert.deepEqual(r.verified,sellerData(true));assert.equal(r.purchasable,true);assert.equal(r.fundedPurchaseAvailable,false);
  assert.deepEqual(s.events,STARTED);
  const no=await buyListing(t,listing,{},{reply:'deny'});
  assert.deepEqual([no.shown.verified,no.shown.purchasable,no.shown.fundedPurchaseAvailable],[sellerData(true),true,true]);
  assert.deepEqual([no.bought.answer.outcome.code,no.bought.answer.isError,no.saved,no.cards,no.effects],['approval_declined',false,'cancelled',1,0]);
  assert.match(no.pages[0],/<b>START the purchase of fixture-report<\/b>/);assert.match(no.pages[0],/<td>Approval<\/td><td>Start<\/td>/);
  // The control of every refusal in this file: the same calls with a yes go through the approval to the next step.
  const yes=await buyListing(t,listing);
  assert.deepEqual([yes.bought.answer,yes.saved,yes.cards,yes.effects],[SEAM,'agreement_pending',1,0]);
});
// Connected Standard vectors: these execute the reader, its packed SDK, and
// both MCP tools. Every negative case must terminate before Start or Pay.
const unknownVectors = [
  {"name":"mutated-unknown-field-breaks-signature","transform":{"kind":"set","path":"futureOptionalMetadata.displayTier","value":"red"},"expected":"fail"},
  {"name":"removed-unknown-field-breaks-signature","transform":{"kind":"remove","path":"futureOptionalMetadata"},"expected":"fail"},
];
async function assertTerminalRefusal(t, listing, reason, check, detail, {decision = 'fail', ...context} = {}) {
  const s = await connect(t, listing, context), {coordinates} = s;
  const result=(await s.call('dacs_get_listing',coordinates)).structuredContent;
  assert.deepEqual(result.verified,sellerData(false));assert.equal(result.purchasable,false);assert.equal(result.reason,reason);
  assert.equal(result.checks.at(-1).check,check,'reader terminates at the required step');
  assert.equal(result.checks.at(-1).decision,decision);
  assert.ok(result.checks.slice(0,-1).every(c=>c.decision==='pass'),'all preceding reader checks pass');
  if(detail)assert.deepEqual(result.checks.at(-1).detail,sellerData(detail));
  assert.deepEqual(s.events,STARTED);
  await assertNoPurchase(t,listing,reason,context);
  return result;
}

test('publisher-endorsed secondary signer with both per-claim proofs is verified through MCP without effects',async t=>{
  const listing=listingWithSecondarySigner();
  const s=await connect(t,listing,{raw:true});
  const before=JSON.stringify(listing);
  const result=(await s.call('dacs_get_listing',setup({listing}).coordinates)).structuredContent;
  assert.deepEqual(result.verified,sellerData(true));assert.equal(result.purchasable,true);
  assert.ok(result.checks.every(c=>c.decision==='pass'));assert.equal(result.checks.at(-1).check,'seller_control');
  assert.deepEqual(result.payee,PAYEE,'publisher remains the payout identity');
  assert.deepEqual(s.events,STARTED);
  const h=await buyListing(t,listing,{},{reply:'deny'});
  assert.deepEqual([h.shown.purchasable,h.bought.answer.outcome.code,h.cards,h.effects],[true,'approval_declined',1,0]);
  assert.equal(JSON.stringify(listing),before,'signed references are unchanged');
});
for(const [name,options] of [['missing',{secondaryProof:false}],['wrong-key',{invalidSecondaryProof:true}]])
test(`carried secondary signer with ${name} control proof is rejected at step 9`,async t=>{
  const listing=listingWithSecondarySigner(options);
  assert.notEqual(listing.signature.signer,listing.seller.identity.presentedBy);
  assert.ok(listing.seller.identity.claims.some(c=>c.ref===listing.signature.signer));
  assert.equal(verifyComponent({signedBytes:signedBytes('dacs-listing:v1:',contentHash(listing)),signature:listing.signature}),true);
  await assertTerminalRefusal(t,listing,'listing_signer_uncontrolled','seller_control','signer-control-invalid');
});
test('secondary signer added without publisher endorsement is rejected at the identity step',async t=>{
  await assertTerminalRefusal(t,listingWithSecondarySigner({publisherEndorsed:false}),'listing_identity_invalid','identity_presentation','identity-presentation-invalid');
});

for(const [name,change] of [
  ['publisher',b=>{b.sellerPrimaryClaim=OTHER_CLAIM;}],
  ['Listing ID',b=>{b.listingId='another-listing';}],
  ['Listing version',b=>{b.listingVersion=2;}],
  ['Listing hash',b=>{b.listingContentHash='e'.repeat(64);}],
  ['logical address',b=>{b.logicalAddress=`dacs1-revoked:${encodeAddressSegment(CLAIM)}:another-listing:v1`;}],
  ['marker hash',b=>{b.markerContentHash='e'.repeat(64);}],
]) test(`connected reader holds a binding with wrong ${name}`,async t=>{
  const {listing,marker,binding}=revocationFixture();change(binding);
  const detail=name==='logical address'?'logical-address-mismatch':name==='marker hash'?'marker-content-hash-mismatch':'binding-tuple-mismatch';
  const result=await assertTerminalRefusal(t,listing,'listing_revocation_indeterminate','revocation',detail,{
    summary:row(listing,{status:'revoked',revocation:binding}),records:{[LOCATOR]:record(listing),[MARKER]:{data:marker}},decision:'indeterminate',
  });
  assert.deepEqual(result.revocation,sellerData('indeterminate'));
});
for(const [name,change] of [
  ['Listing ID',m=>{m.listingId='another-listing';}],
  ['Listing version',m=>{m.listingVersion=2;}],
  ['Listing hash',m=>{m.listingContentHash='e'.repeat(64);}],
  ['signer',m=>{m.signature.signer=OTHER_CLAIM;}],
  ['signature',()=>{}],
]) test(`connected reader holds a marker with wrong ${name}`,async t=>{
  const {listing,marker,binding}=revocationFixture();change(marker);
  // Pin the changed marker's hash and re-sign its scope so earlier gates do
  // not mask a tuple or signer failure. Only the signature case uses a wrong key.
  marker.signature.value=sign('dacs-revocation:v1:',contentHash(marker),name==='signer'||name==='signature'?OTHER_PRIV:PRIV);
  binding.markerContentHash=contentHash(marker);
  const detail=name==='signer'?'marker-signer-mismatch':name==='signature'?'marker-signature-invalid':'marker-tuple-mismatch';
  const result=await assertTerminalRefusal(t,listing,'listing_revocation_indeterminate','revocation',detail,{
    summary:row(listing,{status:'revoked',revocation:binding}),records:{[LOCATOR]:record(listing),[MARKER]:{data:marker}},decision:'indeterminate',
  });
  assert.deepEqual(result.revocation,sellerData('indeterminate'));
});
for(const [name,change] of [
  ['empty claims',identity=>{identity.claims=[];}],
  ['presenter not carried',identity=>{identity.claims=[{ref:OTHER_CLAIM}];}],
]) test(`connected reader rejects ${name}`,async t=>{
  const identity=bundle();change(identity);
  identity.presentation.signatures[0].signature=sign('dacs-bundle-presentation:v1:',identityBundleHash(identity));
  await assertTerminalRefusal(t,signedListing({seller:{identity}}),'listing_schema_invalid','schema','schema-invalid');
});
test('pay-phase contradicting the DEM rail handler is rejected at step 8',async t=>{
  const vector=railVectors.find(v=>v.name==='registered-handler-mismatch-rejected');
  const pipeline=signedListing().pipeline.map(phase=>phase.kind==='pay-dem'?{kind:vector.input.payPhases[0].kind,parameters:{rail:'demos-native:DEM'}}:phase);
  await assertTerminalRefusal(t,signedListing({pipeline}),'listing_rail_rejected','rails',vector.reason);
});
test('signed canonical Listing boundary 16385 bytes', async t => {
  const listing = listingOfSize(16_385);
  await assertTerminalRefusal(t,listing,'listing_schema_invalid','schema','schema-invalid');
});
test('unsupported protocol major terminates at step 2 independently of listingVersion coordinates',async t=>{
  const supported=signedListing({listingVersion:2});assert.equal((await setup({listing:supported}).get()).verified,true);
  await assertTerminalRefusal(t,signedListing({listingVersion:2,dacsVersion:'2'}),'listing_schema_invalid','dacs_version','unsupported-dacs-major-version');
});
for(const name of ['pay-phase-without-accepted-rails-rejected','pay-phase-rail-not-in-accepted-set-rejected','duplicate-canonical-accepted-ref-rejected','pinned-version-not-indexed-rejected','unused-accepted-rail-must-also-resolve'])test(`Standard connected vector: ${name}`,async t=>{
  const vector=railVectors.find(v=>v.name===name);assert.equal(vector.expected,'fail');
  const acceptedRails=vector.input.acceptedRails.map(ref=>({...ref,railId:ref.railId==='x402:default'?'demos-native:DEM':ref.railId}));
  await assertTerminalRefusal(t,signedListing({acceptedRails}),'listing_rail_rejected','rails',vector.reason);
});
for(const vector of unknownVectors)test(`Standard connected vector: ${vector.name}`,async t=>{
  const listing = listingWithMetadata(vector);
  await assertTerminalRefusal(t,listing,'listing_signature_invalid','listing_signature','listing-signature-invalid');
});
test('dacs_get_listing refuses a call without listingId, version or seller, or without both version and seller, with one closed code',async t=>{
  const real=await connect(t,signedListing()),fixture=await session(t);
  for(const [s,coordinates] of [[real,real.coordinates],[fixture,chainCoords]]){
    for(const missing of [['listingId'],['version'],['seller'],['version','seller']]){
      const args={...coordinates};for(const name of missing)delete args[name];
      const result=await s.call('dacs_get_listing',args);
      assert.equal(result.isError,true,missing.join());assert.deepEqual(result.structuredContent,{code:'buyer_operation_refused'},missing.join());
      assert.deepEqual(result.content,[{type:'text',text:'{"code":"buyer_operation_refused"}'}]);
    }
    const buy=await s.call('dacs_buy',{listingId:coordinates.listingId}),both={code:'buy_input_invalid',message:'version is missing. seller is missing. Nothing was signed or paid.',
      fields:['version','seller'].map(field=>({field,problem:'missing'}))};
    assert.equal(buy.isError,true);assert.deepEqual(buy.structuredContent,both);
    if(s===real)assert.deepEqual(real.reads,[],'the Listing reader is never asked');
    assert.notEqual((await s.call('dacs_get_listing',coordinates)).isError,true,'the complete call is answered');
    assert.deepEqual(s.events,STARTED);
  }
  assert.equal(real.reads.length>0,true);
});

test('complete rail references are canonical duplicates even when object key order differs',async t=>{
  const acceptedRails=[{railId:'demos-native:DEM',railVersion:1,parameters:{a:1,b:2}},{parameters:{b:2,a:1},railVersion:1,railId:'demos-native:DEM'}];
  await assertTerminalRefusal(t,signedListing({acceptedRails}),'listing_rail_rejected','rails','duplicate-accepted-rail-ref');
});

test('dacs_get_listing rejects qualified sellers and accepts safe integer versions',async()=>{
  const qualified=CLAIM+'?foo=bar';
  for(const version of [1_000_000_000,Number.MAX_SAFE_INTEGER]) {
    const listing=signedListing({listingVersion:version});
    const before=JSON.stringify(listing), tools=discoveryTools({
      directory:{search:async()=>({listings:[]}),findSummary:async()=>projected(row(listing))},
      chain:{storageRead:async()=>record(listing)}});
    const get=tools.get('dacs_get_listing');
    const args={listingId:listing.listingId,version,seller:CLAIM};
    assert.throws(()=>get.schema.parse({...args,seller:qualified}));
    assert.throws(()=>get.schema.parse({...args,version:String(version)}));
    const result=await get.run(get.schema.parse(args));
    assert.deepEqual(result.verified,sellerData(true),result.reason); assert.deepEqual(result.payee,PAYEE);
    const {displayName,publicEndpoint}=listing.seller;
    assert.deepEqual(result.listing.seller,sellerData({primaryClaim:CLAIM,displayName,publicEndpoint})); assert.equal(JSON.stringify(listing),before);
    const search=tools.get('dacs_search'); assert.throws(()=>search.schema.parse({seller:qualified,cursor:'1000000000'}));
  }
});
for(const [name,encode] of [
  ['padding',value=>value+'=='],
  ['leading whitespace',value=>' '+value],
  ['embedded whitespace',value=>value.slice(0,10)+'\n'+value.slice(10)],
  ['standard Base64 alphabet',value=>Buffer.from(value,'base64url').toString('base64').replace(/=+$/,'')],
  ['residual bits',value=>value.slice(0,-1)+'B'],
]) test(`rejects noncanonical Listing signatures: ${name}`,async t=>{
  const valid=signedListing(); assert.equal((await setup({listing:valid}).get()).verified,true);
  const malformed={...valid,signature:{...valid.signature,value:encode(valid.signature.value)}};
  assert.notEqual(malformed.signature.value,valid.signature.value,name);
  assert.equal(verifyComponent({signedBytes:signedBytes('dacs-listing:v1:',contentHash(valid)),signature:malformed.signature}),false);
  await assertTerminalRefusal(t,malformed,'listing_schema_invalid','schema','schema-invalid');
});
test('Listing validity rejects notBefore in the future through both tools',async t=>{
  const before=signedListing({validity:{notBefore:NOW+1,notAfter:NOW+60_000}});
  await assertTerminalRefusal(t,before,'listing_outside_validity','validity_window','outside-validity-window');
  assert.equal((await setup({listing:signedListing({validity:{notBefore:NOW,notAfter:NOW}})}).get()).verified,true);
});

test('changing an unknown member name breaks the signature even when its value is normalized',async t=>{
  assert.equal(canonicalize({'e\u0301':'e\u0301'}),'{"e\u0301":"é"}');
  const listing=signedListing({extension:{'e\u0301':'e\u0301'}});
  const normalized=structuredClone(listing); normalized.extension['e\u0301']='é';
  assert.equal((await setup({listing:normalized}).get()).verified,true);
  const renamed=structuredClone(listing);delete renamed.extension['e\u0301'];renamed.extension['é']='é';
  await assertTerminalRefusal(t,renamed,'listing_signature_invalid','listing_signature','listing-signature-invalid');
});
test('MCP buy rejects qualified sellers and accepts large safe Listing versions before declining Approval 1',async t=>{
  const listing=signedListing({listingVersion:1_000_000_000});
  const changes={seller:CLAIM+'?foo=bar',version:'1000000000'},texts={seller:"seller must be the seller's full lowercase identity.",version:'version must be a whole number of at least 1.'};
  const h=await buyListing(t,listing,{},{reply:'deny',requests:Object.entries(changes).map(([field,value])=>({[field]:value}))});
  assert.deepEqual(h.refused,Object.keys(changes).map(field=>({answer:refusal('buy_input_invalid',{message:texts[field]+' Nothing was signed or paid.',fields:[{field,problem:'wrong'}]}),touched:{},reads:0})));
  assert.deepEqual([h.bought.answer.outcome.code,h.saved,h.cards,h.effects],['approval_declined','cancelled',1,0]);
});

test('connected catalog observation boundary at 86400001 ms', async t => {
  const age = 86_400_000 + 1;
  const listing=signedListing(),summary=row(listing,{catalogObservedAt:NOW-age});
  await assertTerminalRefusal(t,listing,'listing_revocation_indeterminate','revocation','catalog-stale',{summary,decision:'indeterminate'});
});

test('the Listing support check names every failed requirement in a fixed order', () => {
  const listing = signedListing(), {pipeline, terms, offering} = listing, [rail] = listing.acceptedRails;
  const priced = amount => ({...listing, pricing: {kind: 'fixed', price: {amount, currency: 'DEM'}}});
  const reasons = value => {
    const support = protocolSupport(value);
    assert.deepEqual(Object.keys(support), ['supported', 'reasons']);
    assert.equal(support.supported, support.reasons.length === 0);
    return support.reasons;
  };
  assert.deepEqual(protocolSupport(listing), {supported: true, reasons: []});
  assert.deepEqual(reasons({...listing, acceptedRails: [{railId: 'evm:1:usdc', railVersion: 1}, {railVersion: 1, railId: rail.railId}]}), []);

  const swapped = [pipeline[1], pipeline[0], ...pipeline.slice(2)];
  const pay = parameters => pipeline.with(2, {kind: 'pay-dem', parameters});
  for (const [reason, ...changes] of [
    ['pipeline', {pipeline: swapped}, {pipeline: [...pipeline, {kind: 'deliver-storage-program'}]}, {pipeline: pipeline.slice(0, 3)},
      {pipeline: pipeline.with(1, {kind: 'commit-agreement'})}],
    ['rail', {pipeline: pay({rail: 'evm:1:usdc'})}, {pipeline: pay(undefined)}],
    ['accepted_rails', {acceptedRails: []}, {acceptedRails: undefined}, {acceptedRails: [null]}, {acceptedRails: [{...rail, railVersion: 2}]},
      {acceptedRails: [{railId: rail.railId}]}, {acceptedRails: [{...rail, parameters: {}}]}],
    ['deliverable', {offering: {...offering, deliverable: {kind: 'attested-payload'}}}, {offering: undefined}],
    ['pricing', {pricing: {...listing.pricing, kind: 'negotiable'}}, {pricing: {kind: 'fixed', price: {amount: '1', currency: 'USDC'}}}],
    ['deadline', ...[0, 86_401, 1.5, '3600', undefined].map(value => ({terms: {...terms, deadlineSecAfterCommit: value}})), {terms: undefined}],
    ['acceptance_model', {terms: {...terms, acceptanceModel: 'buyer-signature'}}, {terms: {...terms, acceptanceModel: null}}],
    ['price', ...['0', '0.0000000001', '3.000000001', '03', '3.0', 3, '1'.repeat(25)].map(priced)],
  ]) for (const change of changes) assert.deepEqual(reasons({...listing, ...change}), [reason], JSON.stringify(change));
  for (const value of [1, 86_400]) assert.deepEqual(reasons({...listing, terms: {...terms, deadlineSecAfterCommit: value}}), []);
  for (const amount of ['3', '0.000000001']) assert.deepEqual(reasons(priced(amount)), [], amount);

  assert.deepEqual(reasons({...priced('4'), pipeline: swapped}), ['pipeline', 'price']);
  const missing = ['pipeline', 'rail', 'accepted_rails', 'deliverable', 'pricing', 'deadline', 'price'];
  for (const empty of [{}, null]) assert.deepEqual(reasons(empty), missing);
  const wrong = Object.fromEntries(Object.keys(listing).map(name => [name, 7]));
  assert.deepEqual(reasons(wrong), missing);
  assert.deepEqual(reasons({...priced('4'), pipeline: swapped.with(2, {}), acceptedRails: [], offering: {},
    pricing: {}, terms: {acceptanceModel: 'x'}}), ['pipeline', 'rail', 'accepted_rails', 'deliverable', 'pricing', 'deadline', 'acceptance_model', 'price']);
});

// Showing a Listing: the reader's result, checked once more right before it may be offered.
/** The reader's own result for the supported Listing, signed here, with the wallet mode a purchase will use. */
async function candidate(walletMode = 'keystore') {
  const draft = signedListing(), supported = supportedListing({listingId: draft.listingId, version: 1, seller: CLAIM});
  const listing = signedListing({...supported, seller: draft.seller, validity: draft.validity});
  assert.deepEqual(protocolSupport(listing), {supported: true, reasons: []});
  const {coordinates, get} = setup({listing, walletMode}), result = await get();
  assert.deepEqual([result.verified, result.purchaseProfileSupported, result.fundedPurchaseAvailable], [true, true, false]);
  return {result, request: coordinates};
}
/** The verifier of the installed client. Its connection has changed since it was admitted, so it refuses every check. */
async function installedVerifier() {
  const local = {endpoint: 'https://rpc.example.invalid/', transportAuthority: 'fixture', connectionId: 'one'}, unread = () => assert.fail('nothing is read');
  const {chainIdentity} = TP1_APPROVED_IDENTITY_RECORD;
  const binding = await bindStdioTestnet({local, readAuthority: async scope => ({local: scope.local, sessionId: scope.sessionId, chainIdentity, provenance: 'fixture',
    participants: (scope.participants ?? []).map(claim => ({claim, profile: {...binding.profile}, modules: TESTNET_PROFILE_TP1.tuple}))})});
  return createClientVerifier({admission: {binding, currentLocal: () => ({...local, connectionId: 'two'})}, directory: {findSummary: unread}, chain: {readStorageProgram: unread}});
}
const refusing = (code, message, asked = []) => ({async verify(request) { asked.push(request); throw Object.assign(Error(message), {code}); }});
const admitted = (request, {contentHash: hash}) => ({listing: supportedListing(request), payee: '0x' + PUB, hash});

test('a held installed verifier gives false availability and purchasability, an admitted result with the activation substituted gives both true in keystore mode, and a Directory field turns neither on', async () => {
  const {result, request} = await candidate(), counts = {}, verifier = createListingVerifierDouble({...admitted(request, result), counts});
  assert.equal(result.purchasable, true);
  const project = (value, options) => projectBuyerListing(value, {request, verifier, activation: 'testnet-tp1', mode: 'keystore', ...options});
  assert.deepEqual(await project(result), {...result, purchasable: true, fundedPurchaseAvailable: true});
  assert.deepEqual(counts.verify, [{...request, fresh: true}]);

  // The installed client's own verifier, on a connection that is not the admitted one: it refuses before it reads anything.
  const held = {...result, purchasable: false, fundedPurchaseAvailable: false}, unavailable = {...held, purchaseReason: 'funded_purchase_unavailable'};
  const installed = await installedVerifier(), refusal = await installed.verify({...request, fresh: true}).then(assert.fail, error => error);
  assert.equal(refusal.code, 'profile_not_admitted');
  assert.deepEqual(await project(result, {verifier: installed}), {...held, reason: refusal.message, purchaseReason: refusal.message});
  for (const change of [{activation: 'held'}, {activation: undefined}, {activation: 'testnet'}, {mode: 'keystore-purchase-only'}, {mode: 'simulated-fixture'}, {mode: undefined}])
    assert.deepEqual(await project(result, change), unavailable, JSON.stringify(change));

  // The Directory's own fields change nothing, in either direction.
  const hints = {directoryCause: 'directory_http_status', directoryStatus: 503, transactionReadiness: {disposition: 'ready'}, activation: 'testnet-tp1', fundedPurchaseAvailable: true};
  assert.deepEqual(await project({...result, ...hints}, {activation: 'held'}), {...unavailable, ...hints, fundedPurchaseAvailable: false});
  const asked = counts.verify.length;
  assert.deepEqual(await project({...result, ...hints, purchasable: false, purchaseReason: 'price_invalid'}),
    {...held, ...hints, purchaseReason: 'price_invalid', fundedPurchaseAvailable: false});
  assert.deepEqual(await project({...result, verified: false}), {...held, verified: false});
  assert.equal(counts.verify.length, asked, 'a Listing that is not verified or not for sale is not checked again');
});

test('a missing or failed coordinate check, or a changed listing id, version, seller or content in the verified listing, refuses listing_mismatch before preparation or approval', async () => {
  const {result, request} = await candidate(), options = {request, activation: 'testnet-tp1', mode: 'keystore'};
  const verdict = async (change = value => value, coordinateCheck) => {
    const double = createListingVerifierDouble({...admitted(request, result), coordinateCheck});
    let calls = 0;
    const verifier = {async verify(asked) { calls++; return change(await double.verify(asked)); }};
    const answer = await projectBuyerListing(result, {...options, verifier}).then(value => ({value}), error => ({error}));
    assert.equal(calls, 1);
    return answer;
  };
  const refused = ({error, value}, name) => {
    assert.equal(value, undefined, name);
    assert.deepEqual([error.name, error.code], ['OperationError', 'listing_mismatch'], name);
  };
  assert.deepEqual((await verdict()).value, {...result, purchasable: true, fundedPurchaseAvailable: true});
  for (const fault of ['missing', 'failed']) refused(await verdict(undefined, fault), fault);
  const body = edit => value => { edit(value.listing); return value; };
  for (const [name, change] of Object.entries({
    'another ID': body(listing => { listing.listingId = 'other-report'; }), 'another version': body(listing => { listing.listingVersion = 2; }),
    'another seller': body(listing => { listing.seller.identity.presentedBy = OTHER_CLAIM; }),
    'no ID': body(listing => { delete listing.listingId; }), 'no version': body(listing => { delete listing.listingVersion; }), 'no seller': body(listing => { delete listing.seller; }),
    'no Listing': value => ({...value, listing: undefined}), 'no checks': value => ({...value, checks: undefined}), 'not transactable': value => ({...value, transactable: false}),
    'a failed check beside a passed one': value => ({...value, checks: [...value.checks, {name: 'directory-coordinates-match', ok: false}]}),
    'other signed content': value => ({...value, contentHash: 'c'.repeat(64)}), 'no content hash': value => ({...value, contentHash: undefined}),
    'no answer': () => undefined,
  })) refused(await verdict(change), name);
  // The same missing hash on both sides is no match.
  for (const contentHash of [undefined, null]) {
    const double = createListingVerifierDouble(admitted(request, result)), bare = {verify: async asked => ({...await double.verify(asked), contentHash})};
    await assert.rejects(projectBuyerListing({...result, contentHash}, {...options, verifier: bare}), {code: 'listing_mismatch'}, String(contentHash));
  }
  // The request is what the verified Listing is compared with, never the coordinates that the reader shows.
  const shown = {...result, coordinates: {...result.coordinates, listingId: 'display-only'}};
  assert.equal((await projectBuyerListing(shown, {...options, verifier: createListingVerifierDouble(admitted(request, result))})).purchasable, true);
});

test('a second check that got no answer from the chain shows the Listing as not for sale with its own reason, and hides no other fault', async () => {
  const {result, request} = await candidate(), project = change => {
    const double = createListingVerifierDouble(admitted(request, result)), verifier = {verify: async asked => ({...await double.verify(asked), transactable: false, chainAnswered: false, listing: undefined, ...change})};
    return projectBuyerListing(result, {request, activation: 'testnet-tp1', mode: 'keystore', verifier});
  };
  assert.deepEqual(await project(), {...result, purchasable: false, fundedPurchaseAvailable: false, reason: 'listing_read_unavailable', purchaseReason: 'listing_read_unavailable'});
  const failed = [{name: 'directory-coordinates-match', ok: false}];
  for (const [name, change] of Object.entries({'the chain answered': {chainAnswered: true}, 'no word about the chain': {chainAnswered: undefined}, 'other coordinates': {checks: failed}, 'no checks': {checks: undefined},
    'other content': {contentHash: 'c'.repeat(64)}, 'no content hash': {contentHash: undefined}})) await assert.rejects(project(change), {code: 'listing_mismatch'}, name);
});

test('a second check that passes the Listing without an answer from the chain never shows it for sale', async () => {
  const {result, request} = await candidate(), double = createListingVerifierDouble(admitted(request, result));
  const project = chainAnswered => projectBuyerListing(result, {request, activation: 'testnet-tp1', mode: 'keystore', verifier: {verify: async asked => ({...await double.verify(asked), transactable: true, chainAnswered})}});
  assert.deepEqual([(await project(true)).purchasable, (await project(true)).fundedPurchaseAvailable], [true, true]);
  assert.deepEqual(await project(false), {...result, purchasable: false, fundedPurchaseAvailable: false, reason: 'listing_read_unavailable', purchaseReason: 'listing_read_unavailable'});
});

test('a supported Listing is a raw purchase candidate with the simulated or the keystore wallet mode and with no other', async () => {
  for (const walletMode of ['simulated-fixture', 'keystore']) assert.equal((await candidate(walletMode)).result.purchasable, true, walletMode);
  for (const walletMode of [null, 'keystore-purchase-only', 'other', ['keystore']]) {
    const {result} = await candidate(walletMode);
    assert.deepEqual([result.purchasable, result.purchaseReason], [false, 'funded_purchase_unavailable'], String(walletMode));
  }
  const unsupported = signedListing({terms: {...signedListing().terms, deadlineSecAfterCommit: 86_401}});
  for (const walletMode of ['simulated-fixture', 'keystore', null, 'keystore-purchase-only']) {
    const result = await setup({listing: unsupported, walletMode}).get();
    assert.deepEqual([result.verified, result.purchasable, result.fundedPurchaseAvailable, result.purchaseReason], [true, false, false, 'purchase_unsupported_deadline']);
  }
});

test('a purchase check that is not admitted keeps the Listing visible and not for sale', async () => {
  const {result, request} = await candidate(), message = 'Purchases are not admitted in this release.', asked = [];
  const options = {request, activation: 'testnet-tp1', mode: 'keystore'}, verifier = refusing('profile_not_admitted', message, asked);
  const seen = {...result, directoryCause: 'directory_http_status', directoryStatus: 503};
  assert.deepEqual(await projectBuyerListing(seen, {...options, verifier}), {...seen, purchasable: false, fundedPurchaseAvailable: false, reason: message, purchaseReason: message});
  assert.deepEqual(asked, [{...request, fresh: true}]);
  for (const code of ['listing_not_transactable', undefined]) {
    const other = refusing(code, 'profile_not_admitted');
    await assert.rejects(projectBuyerListing(result, {...options, verifier: other}), {code, message: 'profile_not_admitted'});
  }

  const {listing, marker, binding} = revocationFixture(), signed = signedListing(), badly = {...signed, signature: {...signed.signature, value: sign('dacs-listing:v1:', contentHash(signed), OTHER_PRIV)}};
  for (const [reason, source] of Object.entries({
    listing_revoked: {listing, summary: row(listing, {status: 'revoked', revocationBinding: binding}),
      records: {[LOCATOR]: record(listing), [MARKER]: {...record(listing), storageAddress: MARKER, data: JSON.stringify(marker)}}},
    listing_signature_invalid: {listing: badly},
    listing_hash_mismatch: {summary: row(signed, {contentHash: 'c'.repeat(64)})},
  })) {
    const {coordinates, get} = setup({...source, walletMode: 'keystore'}), refused = await get();
    assert.deepEqual([refused.verified, refused.purchasable, refused.reason], [false, false, reason]);
    assert.deepEqual(await projectBuyerListing(refused, {...options, request: coordinates, verifier}), {...refused, fundedPurchaseAvailable: false});
  }
  assert.equal(asked.length, 1, 'a refused Listing is never checked again');
});
