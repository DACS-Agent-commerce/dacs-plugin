import { session, keyless, directory, answer } from './pty-child.test.mjs';
import { verifiedListingTerms } from '../../src/listing-terms.mjs';
import { createPurchaseRuntime } from '../../src/runtime.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createBuyer,createMemoryStore,fixtureVerifiedListing} from '../../src/engine.mjs';
import {fixtureOffer,createOfflineWallet} from '../../src/adapters.mjs';
import {approvalCard} from '../../src/page.mjs';
const NOW=1_800_000_000_000;
function verified(listingId='report~1') {
  const offer={...fixtureOffer(NOW),listingId,expiresAt:NOW+86_400_000};
  return {...fixtureVerifiedListing(offer),disposition:'verified',payee:undefined,
    railResolution:{disposition:'verified',reason:'verified',authorityBasis:'pa1-in-code'}};
}
const coords=v=>({listingId:v.listing.listingId,version:1,seller:v.listing.seller.identity.presentedBy});
for(const listingId of ['report~1','x'.repeat(128),'.report','report..']) test(`unchanged long-lived listing ${listingId.length>16?`of ${listingId.length} characters`:JSON.stringify(listingId)} survives delayed nonce, both approvals and cold resume`,async()=>{
  let now=NOW,reads=0,nonceReads=0;
  const v=verified(listingId),store=createMemoryStore(),wallet=createOfflineWallet();
  const deps={wallet,store,listing:{get:async()=>{reads++;now++;return structuredClone(v);}},now:()=>now,
    chain:{addressInfo:async()=>{nonceReads++;now+=31;return {nonce:7};}}};
  const buyer=createBuyer(deps);let localExpiry,approval1Hash;
  await assert.rejects(buyer.buy(coords(v),async(step,card)=>{
    now+=100;localExpiry??=card.terms.expiresAt;
    assert.equal(card.terms.expiresAt,localExpiry);
    assert.equal(card.railResolution.authorityBasis,'pa1-in-code');
    assert.ok(approvalCard(step,card).rows.some(([name,value])=>name==='Rail authority'&&value==='pa1-in-code'));
    if(step===1) {approval1Hash=card.startHash;return true;}
    return false;
  }),/second_approval_declined/);
  const [{purchaseId}]=await buyer.list();
  const saved=store.getPurchase(purchaseId);assert.equal(saved.railResolution.authorityBasis,'pa1-in-code');
  assert.equal(saved.intent.expiresAt,localExpiry);assert.equal(nonceReads,1);
  now+=1000;const cold=createBuyer(deps);let approval2=0;
  const done=await cold.resume(purchaseId,async(step,card)=>{assert.equal(step,2);approval2++;now+=99;
    assert.equal(card.terms.expiresAt,localExpiry);assert.equal(card.startHash,approval1Hash);return true;});
  assert.equal(done.status,'simulated_complete');assert.equal(done.terms.expiresAt,localExpiry);
  assert.equal(approval2,1);assert.equal(wallet.calls.length,2);assert.ok(reads>=6);
});
test('saved expiry remains bounded while commercial changes and expiry still refuse',async()=>{
  let now=NOW;const v=verified(),wallet=createOfflineWallet();
  const buyer=createBuyer({wallet,listing:{get:async()=>v},now:()=>now});
  await assert.rejects(buyer.buy(coords(v),async()=>{v.listing.pricing.price.amount='2';return true;}),/quote_changed/);
  assert.equal(wallet.calls.length,0);
  const original=verified(),a=verifiedListingTerms(original,{now,mode:wallet.mode});
  const b=verifiedListingTerms(original,{now:now+1,mode:wallet.mode,quoteExpiresAt:a.terms.expiresAt});
  assert.deepEqual(a.terms,b.terms);
  now=a.terms.expiresAt;assert.throws(()=>verifiedListingTerms(original,{now,mode:wallet.mode,quoteExpiresAt:a.terms.expiresAt}),/quote_expired_or_unbounded/);
});
test('inclusive Listing notAfter is distinct from future approval expiry',()=>{
  const v=verified();v.listing.validity.notAfter=NOW;
  assert.throws(()=>verifiedListingTerms(v,{now:NOW,mode:'simulated-fixture'}),/^Error: quote_expired_or_unbounded$/);
  assert.throws(()=>verifiedListingTerms(v,{now:NOW+1,mode:'simulated-fixture'}),/^Error: listing_outside_validity$/);
});
test('dot-only Listing IDs are refused before approval by the tools and the engine',async t=>{
  const s = await session(t,{env:{DACS_DIRECTORY_ORIGIN:"https://directory.example"}});
  for(const listingId of ['.','..']) {
    const v=verified(listingId);
    for(const tool of ['dacs_get_listing','dacs_buy']) {
      assert.ok((await s.call(tool,coords(v))).isError);
    }
    const engine = createBuyer({listing:{get:async()=>v},now:()=>NOW});
    await assert.rejects(engine.quote(coords(v)), /invalid_listing_id/);
    await assert.rejects(engine.buy(coords(v), assert.fail), /invalid_listing_id/);
  }
});
test('funded buy is held before any approval, whatever node or fee profile the wallet carries',async()=>{
  const wallet={mode:'keystore-purchase-only',calls:[],start:async()=>assert.fail('must not start'),purchase:async()=>assert.fail('must not pay'),
    nodeProfile:{commit:'fixture',dirty:true},fees:{networkFeeOs:'1000000000',rpcFeeOs:'1000000000'}};
  const buyer=createBuyer({wallet,listing:{get:async()=>verified()},now:()=>NOW});
  let approvals=0;await assert.rejects(buyer.buy(coords(verified()),async()=>{approvals++;return true;}),/funded_purchase_unavailable/);
  assert.equal(approvals,0);
});

test('rail authority drift during approval refuses before any simulated Start',async()=>{
  const v=verified(),wallet=createOfflineWallet();
  const buyer=createBuyer({wallet,listing:{get:async()=>v},now:()=>NOW});
  await assert.rejects(buyer.buy(coords(v),async()=>{v.railResolution.authorityBasis='pa2';return true;}),/rail_resolution_changed/);
  assert.equal(wallet.calls.length,0);
});

test('offline Directory environment starts and reports missing chain verification', async t => {
  const calls = [], origin = 'https://directory.example';
  const fetchImpl = url => { calls.push(new URL(url).origin); throw Error('private upstream'); };
  const s = await session(t, { env: { DACS_BUYER_WALLET_MODE: 'offline', DACS_DIRECTORY_ORIGIN: origin },
    deps: { runtimeDeps: { fetchImpl } } });
  const input = coords(verified()), listing = (await s.call('dacs_get_listing', input)).structuredContent;
  assert.deepEqual([listing.verified, listing.purchasable, listing.reason], [false, false, 'chain_reader_unavailable']);
  const refused = await s.call('dacs_buy', input);
  assert.equal(s.reason, 'chain_reader_unavailable');
  assert.equal(refused.structuredContent.error, 'buyer_operation_refused');
  assert.deepEqual(calls, []);
  assert.ok((await s.call('dacs_search', {})).isError);
  assert.deepEqual(calls, [origin]);
  assert.deepEqual(s.events, ['offline']);
});
test('composed runtime, server and keyless real seam expose identity and hold before approvals/loader', async t => {
  const { env, clock, runtimeDeps } = keyless(directory(t));
  const { actions: wallet } = await createPurchaseRuntime(env, runtimeDeps);
  assert.equal(wallet.buyerClaim(), 'did:demos:agent:' + 'b'.repeat(64));
  let approvals = 0;
  const engine = createBuyer({ wallet, listing: { get: async () => verified() }, now: clock });
  const buyer = { buy: input => engine.buy(input, () => { approvals++; return true; }) };
  const {createBuyerServer} = await import('../../src/server.mjs');
  const host = createBuyerServer({ buyer }), client = new Client({ name: 'local', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await host.close(); });
  await host.connect(a);
  await client.connect(b);
  const reply = await client.callTool({ name: 'dacs_buy', arguments: coords(verified()) });
  assert.equal(reply.structuredContent.error, 'funded_purchase_unavailable');
  await assert.rejects(engine.resume('00000000-0000-4000-8000-000000000001', assert.fail), /funded_purchase_unavailable/);
  assert.deepEqual([approvals, ...wallet.calls], [0]);
});
test('buyer tools keep approval links and secret material out of every result', async t => {
  const s = await session(t), row = (await s.call('dacs_search', {})).structuredContent.listings[0];
  s.result = s.buy();
  for (const i of [0, 1]) await answer(await s.link(i));
  for (const [tool, input] of Object.entries({ dacs_search: {}, dacs_get_listing: row, dacs_buy: row,
    dacs_purchase_status: { purchaseId: s.saved.purchaseId } })) {
    for (const error of [false, true]) {
      const result = await (!error && tool === 'dacs_buy' ? s.result : s.call(tool, error ? { extra: 'private value' } : input));
      assert.equal(!!result.isError, error);
      assert.doesNotMatch(JSON.stringify(result), /private value|https?:|\/a\/|Synthetic report|passphrase|keystore|bearer|fixed-text/i);
    }
  }
});
