import {test as nodeTest} from 'node:test';
import assert from 'node:assert/strict';
import {canonicalize, contentHash, encodeAddressSegment, sha256Hex} from '@kynesyslabs/dacs/canonical';
import {privateKeyFromSeed, signedBytes} from '@kynesyslabs/dacs/crypto';
import {identityBundleHash} from '@kynesyslabs/dacs/identity';

// The default suite collects titles only. Running this file directly requires
// the real buyer modules, including the protocol's negative support answers.
if (import.meta.main) {
  const {createBuyerServer} = await import('../../../src/server.mjs');
  const {registerDiscoveryTools} = await import('../../../src/tools-discovery.mjs');
  const {Client} = await import('@modelcontextprotocol/sdk/client/index.js');
  const {InMemoryTransport} = await import('@modelcontextprotocol/sdk/inMemory.js');
  const {ElicitRequestSchema} = await import('@modelcontextprotocol/sdk/types.js');
  const {z} = await import('zod');
  registerListingCases(nodeTest, {
    ...await import('../fixtures/listing.mjs'),
    ...await import('../../../src/listing.mjs'),
    createBuyerServer, registerDiscoveryTools, Client, InMemoryTransport, ElicitRequestSchema, z,
  });
}

export function registerListingCases(test, {
  createBuyerServer, registerDiscoveryTools, Client, InMemoryTransport, ElicitRequestSchema, z,
  createListingVerifier, purchaseGate, verifyComponent,
  listingOfSize, listingWithMetadata,
  PRIV, PUB, CLAIM, OTHER_SEED, OTHER_PRIV, OTHER_CLAIM, LOCATOR, MARKER,
  NOW, sign, bundle, signedListing, row, projected, sellerDirectory,
  record, setup, decisions, railVectors, listingWithSecondarySigner, revocationFixture,
} = {}) {
  test('registerDiscoveryTools registers two read-only tools whose arguments never name an origin, URL or wallet', async () => {
    const tools = new Map();
    const register = (name, description, shape, readOnlyHint, run) => tools.set(name, {description, schema: z.object(shape).strict(), readOnlyHint, run});
    const listing = signedListing();
    const directory = {evidenceMode: 'simulated-fixture', search: async args => ({listings: [], args}),
      findSummary: async () => projected(row(listing))};
    const chain = {storageRead: async () => record(listing)};
    registerDiscoveryTools(register, {directory, chain, now: () => NOW});
    assert.deepEqual([...tools.keys()], ['dacs_search', 'dacs_get_listing']);
    for (const [name, tool] of tools) {
      assert.equal(tool.readOnlyHint, true, name);
      assert.match(tool.description, /discovery hints|never admission|No approval/i);
      assert.ok(!Object.keys(tool.schema.shape).some(k => /origin|url|wallet|network|approve/i.test(k)), name);
    }
    const search = tools.get('dacs_search');
    assert.deepEqual((await search.run(search.schema.parse({query: 'report', seller: CLAIM, limit: 5}))).args, {query: 'report', category: undefined, primaryClaim: CLAIM, limit: 5, cursor: undefined});
    assert.throws(() => search.schema.parse({query: 'x'.repeat(201)})); assert.throws(() => search.schema.parse({seller: 'nobody'})); assert.throws(() => search.schema.parse({origin: 'https://x.invalid'}));
    const get = tools.get('dacs_get_listing');
    const coordinates = {listingId: 'fixture-report', version: 1, seller: CLAIM};
    assert.equal((await get.run(get.schema.parse(coordinates))).verified, true);
    assert.throws(() => get.schema.parse({...coordinates, version: '1'}));
    assert.throws(() => get.schema.parse({listingId: 'fixture-report', version: '0', seller: CLAIM})); assert.throws(() => get.schema.parse({listingId: 'a b', version: 1, seller: CLAIM}));
    assert.throws(() => registerDiscoveryTools(register, {directory, chain: {}}), /chain_reader_required/);
    assert.throws(() => registerDiscoveryTools(register, {chain}), /directory_client_required/);
  });


  for (const kind of ['wrong inner key','wrong bundle hash','swapped presentation signature']) test(`valid outer Listing rejects ${kind} at identity step, with zero Start/Pay`, async () => {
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
    const {createBuyer}=await import('../../../src/engine.mjs');
    const {createOfflineWallet}=await import('../../../src/adapters.mjs');
    const wallet=createOfflineWallet();let approvals=0;
    const chain={storageRead:async()=>record(listing)};
    const buyer=createBuyer({wallet,verifier:h.verifier,chain,now:()=>NOW});
    await assert.rejects(buyer.buy(h.coordinates,async()=>{approvals++;return true;}),/listing_identity_invalid/);
    assert.equal(approvals,0);assert.equal(wallet.calls.length,0);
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
      const tools=new Map();
      registerDiscoveryTools((name,description,shape,readOnlyHint,run)=>tools.set(name,{schema:z.object(shape).strict(),run}),
        {directory:{evidenceMode:'simulated-fixture',search:async()=>({listings:[]}),findSummary:async()=>projected(row(listing))},chain:{storageRead:async()=>record(listing)},now:()=>NOW,walletMode:'simulated-fixture'});
      const get=tools.get('dacs_get_listing');assert.throws(()=>get.schema.parse(h.coordinates));
    }
  });
  test('a Directory simulation header cannot make a Listing purchasable; the local wallet mode decides',async t=>{
    const listing=signedListing(),reads=[],coordinates={listingId:listing.listingId,version:1,seller:CLAIM};
    const directory=sellerDirectory([row(listing)],{'x-dacs-simulation':'simulated-fixture'});
    const chain={storageRead:async locator=>{reads.push(locator);return record(listing);}};
    for(const walletMode of [undefined,'keystore-purchase-only']) {
      reads.length=0;
      const result=await createListingVerifier({directory,chain,now:()=>NOW,walletMode}).getListing(coordinates);
      assert.deepEqual(reads,[LOCATOR]);
      assert.equal(directory.evidenceMode,'simulated-fixture');assert.equal(result.verified,true);assert.equal(result.purchaseProfileSupported,true);
      assert.equal(result.purchasable,false);assert.equal(result.purchaseReason,'funded_purchase_unavailable');assert.equal(result.fundedPurchaseAvailable,false);
    }
    // Composed server: the keystore wallet's own mode reaches the verifier.
    const server=createBuyerServer({wallet:{mode:'keystore-purchase-only',calls:[]},directory,chain,now:()=>NOW});
    const [a,b]=InMemoryTransport.createLinkedPair(),client=new Client({name:'header-fixture',version:'1'});
    await server.connect(a);await client.connect(b);t.after(async()=>{await client.close();await server.close();});
    reads.length=0;
    const r=(await client.callTool({name:'dacs_get_listing',arguments:coordinates})).structuredContent;
    assert.deepEqual(reads,[LOCATOR]);
    assert.equal(r.verified,true);assert.equal(r.purchasable,false);assert.equal(r.purchaseReason,'funded_purchase_unavailable');
  });
  test('composed Directory and chain server without a wallet: the default simulated wallet makes the Listing purchasable and dacs_buy reaches Approval 1',async t=>{
    const listing=signedListing(),coordinates={listingId:listing.listingId,version:1,seller:CLAIM};
    const directory=sellerDirectory([row(listing)]),reads=[];
    const chain={storageRead:async locator=>{reads.push(locator);return record(listing);},addressInfo:async()=>({nonce:0})};
    const server=createBuyerServer({directory,chain,now:()=>NOW,elicitationFallback:true});
    const client=new Client({name:'default-wallet-fixture',version:'1'},{capabilities:{elicitation:{form:{}}}});
    const approvals=[];client.setRequestHandler(ElicitRequestSchema,async request=>{approvals.push(request.params.message);return {action:'decline'};});
    const [a,b]=InMemoryTransport.createLinkedPair();
    await server.connect(a);await client.connect(b);t.after(async()=>{await client.close();await server.close();});
    reads.length=0;
    const r=(await client.callTool({name:'dacs_get_listing',arguments:coordinates})).structuredContent;
    assert.deepEqual(reads,[LOCATOR]);
    assert.equal(r.verified,true);assert.equal(r.purchasable,true);assert.equal(r.fundedPurchaseAvailable,false);
    const buy=await client.callTool({name:'dacs_buy',arguments:coordinates});
    assert.equal(buy.isError,true);assert.equal(JSON.parse(buy.content[0].text).error,'first_approval_declined');
    assert.equal(approvals.length,1);assert.match(approvals[0],/^Approval 1\/2: start this purchase/);
    const status=(await client.callTool({name:'dacs_purchase_status',arguments:{}})).structuredContent;
    assert.equal(status.evidenceMode,'simulated-fixture');assert.equal(status.walletCalls,0);
  });
  // Connected Standard vectors: these execute the reader, its packed SDK, and
  // both MCP tools. Every negative case must terminate before Start or Pay.
  const unknownVectors = [
    {"name":"mutated-unknown-field-breaks-signature","transform":{"kind":"set","path":"futureOptionalMetadata.displayTier","value":"red"},"expected":"fail"},
    {"name":"removed-unknown-field-breaks-signature","transform":{"kind":"remove","path":"futureOptionalMetadata"},"expected":"fail"},
  ];
  async function assertTerminalRefusal(t, listing, reason, check, detail, {
    summary = row(listing), records = {[LOCATOR]:record(listing)}, decision = 'fail',
  } = {}) {
    const directory = {evidenceMode:'simulated-fixture', search:async()=>({listings:[]}), findSummary:async()=>projected(summary)};
    const chain = {storageRead:async locator=>structuredClone(records[locator] ?? null), addressInfo:async()=>({nonce:0})};
    const server = createBuyerServer({directory,chain,now:()=>NOW,elicitationFallback:true});
    const client = new Client({name:'listing-negative-vectors',version:'1'},{capabilities:{elicitation:{form:{}}}});
    let approvals=0;
    client.setRequestHandler(ElicitRequestSchema,async()=>{approvals++;return {action:'accept',content:{approve:true}};});
    const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(a);await client.connect(b);
    t.after(async()=>{await client.close();await server.close();});
    const coordinates={listingId:listing.listingId,version:listing.listingVersion,seller:listing.seller.identity.presentedBy};
    const result=(await client.callTool({name:'dacs_get_listing',arguments:coordinates})).structuredContent;
    assert.equal(result.verified,false);assert.equal(result.purchasable,false);assert.equal(result.reason,reason);
    assert.equal(result.checks.at(-1).check,check,'reader terminates at the required step');
    assert.equal(result.checks.at(-1).decision,decision);
    assert.ok(result.checks.slice(0,-1).every(c=>c.decision==='pass'),'all preceding reader checks pass');
    if(detail)assert.equal(result.checks.at(-1).detail,detail);
    const buy=await client.callTool({name:'dacs_buy',arguments:coordinates});
    assert.equal(buy.isError,true);assert.equal(approvals,0,'no Start or Pay approval');
    assert.equal(JSON.parse(buy.content[0].text).error,reason);
    assert.equal((await client.callTool({name:'dacs_purchase_status',arguments:{}})).structuredContent.walletCalls,0,'no Start or Pay effect');
    return result;
  }

  test('publisher-endorsed secondary signer with both per-claim proofs is verified through MCP without effects',async t=>{
    const listing=listingWithSecondarySigner();
    const directory={evidenceMode:'simulated-fixture',search:async()=>({listings:[]}),findSummary:async()=>projected(row(listing))};
    const chain={storageRead:async()=>record(listing),addressInfo:async()=>({nonce:0})};
    const server=createBuyerServer({directory,chain,now:()=>NOW,elicitationFallback:true});
    const client=new Client({name:'controlled-secondary',version:'1'},{capabilities:{elicitation:{form:{}}}});
    let approvals=0;client.setRequestHandler(ElicitRequestSchema,async()=>{approvals++;return {action:'accept',content:{approve:true}};});
    const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(a);await client.connect(b);
    t.after(async()=>{await client.close();await server.close();});
    const before=JSON.stringify(listing);
    const result=(await client.callTool({name:'dacs_get_listing',arguments:setup({listing}).coordinates})).structuredContent;
    assert.equal(result.verified,true);assert.equal(result.purchasable,true);
    assert.ok(result.checks.every(c=>c.decision==='pass'));assert.equal(result.checks.at(-1).check,'seller_control');
    assert.equal(result.payee.address,`0x${PUB}`,'publisher remains the payout identity');
    assert.equal(approvals,0);assert.equal((await client.callTool({name:'dacs_purchase_status',arguments:{}})).structuredContent.walletCalls,0);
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
      summary:row(listing,{status:'revoked',revocationBinding:binding}),records:{[LOCATOR]:record(listing),[MARKER]:{data:marker}},decision:'indeterminate',
    });
    assert.equal(result.revocation,'indeterminate');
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
      summary:row(listing,{status:'revoked',revocationBinding:binding}),records:{[LOCATOR]:record(listing),[MARKER]:{data:marker}},decision:'indeterminate',
    });
    assert.equal(result.revocation,'indeterminate');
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
  test('fixture MCP optional seller and version can both be omitted',async t=>{
    const server=createBuyerServer();const client=new Client({name:'optional-coordinates',version:'1'});
    const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(a);await client.connect(b);
    t.after(async()=>{await client.close();await server.close();});
    for(const args of [{listingId:'fixture-report'},{listingId:'fixture-report',version:1}]){
      const result=await client.callTool({name:'dacs_get_listing',arguments:args});assert.notEqual(result.isError,true,JSON.stringify(result));
    }
    assert.equal((await client.callTool({name:'dacs_purchase_status',arguments:{}})).structuredContent.walletCalls,0);
  });

  test('complete rail references are canonical duplicates even when object key order differs',async t=>{
    const acceptedRails=[{railId:'demos-native:DEM',railVersion:1,parameters:{a:1,b:2}},{parameters:{b:2,a:1},railVersion:1,railId:'demos-native:DEM'}];
    await assertTerminalRefusal(t,signedListing({acceptedRails}),'listing_rail_rejected','rails','duplicate-accepted-rail-ref');
  });

  test('dacs_get_listing rejects qualified sellers and accepts safe integer versions',async()=>{
    const qualified=CLAIM+'?foo=bar';
    for(const version of [1_000_000_000,Number.MAX_SAFE_INTEGER]) {
      const listing=signedListing({listingVersion:version});
      const before=JSON.stringify(listing), tools=new Map();
      registerDiscoveryTools((name,description,shape,readOnly,run)=>tools.set(name,{schema:z.object(shape),run}),{
        directory:{search:async()=>({listings:[]}),findSummary:async()=>projected(row(listing))},
        chain:{storageRead:async()=>record(listing)},now:()=>NOW});
      const get=tools.get('dacs_get_listing');
      const args={listingId:listing.listingId,version,seller:CLAIM};
      assert.throws(()=>get.schema.parse({...args,seller:qualified}));
      assert.throws(()=>get.schema.parse({...args,version:String(version)}));
      const result=await get.run(get.schema.parse(args));
      assert.equal(result.verified,true,result.reason); assert.equal(result.payee.address,'0x'+PUB);
      assert.equal(result.listing.seller.primaryClaim,CLAIM); assert.equal(JSON.stringify(listing),before);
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
    const server=createBuyerServer({now:()=>NOW,elicitationFallback:true,
      directory:{search:async()=>({listings:[]}),findSummary:async()=>projected(row(listing))},
      chain:{storageRead:async()=>record(listing),addressInfo:async()=>({nonce:0})}});
    const client=new Client({name:'safe-version-buyer',version:'1'},{capabilities:{elicitation:{form:{}}}});
    let approvals=0; client.setRequestHandler(ElicitRequestSchema,async()=>{approvals++;return {action:'decline'};});
    const [a,b]=InMemoryTransport.createLinkedPair();await server.connect(a);await client.connect(b);
    t.after(async()=>{await client.close();await server.close();});
    const args={listingId:listing.listingId,version:listing.listingVersion,seller:CLAIM};
    for(const invalid of [{seller:CLAIM+'?foo=bar'},{version:'1000000000'}]) {
      assert.equal((await client.callTool({name:'dacs_buy',arguments:{...args,...invalid}})).isError,true);
      assert.equal(approvals,0);
    }
    const result=await client.callTool({name:'dacs_buy',arguments:args});
    assert.equal(result.isError,true);assert.equal(JSON.parse(result.content[0].text).error,'first_approval_declined');
    assert.equal(approvals,1);
    assert.equal((await client.callTool({name:'dacs_purchase_status',arguments:{}})).structuredContent.walletCalls,0);
  });

  test('connected catalog observation boundary at 86400001 ms', async t => {
    const age = 86_400_000 + 1;
    const listing=signedListing(),summary=row(listing,{catalogObservedAt:NOW-age});
    await assertTerminalRefusal(t,listing,'listing_revocation_indeterminate','revocation','catalog-stale',{summary,decision:'indeterminate'});
  });
}
