import { session, keyless, directory } from './pty-child.test.mjs';
import { refusal, runRole } from '../helpers/server-runs.mjs';
import { verifiedListingTerms } from '../../src/listing-terms.mjs';
import { plainRefusal } from '../../src/outcomes.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixtureOffer,offeredListing} from '../helpers/fixture-seller.mjs';
import {heldBuyer} from '../helpers/held-buyer.mjs';
const NOW=1_800_000_000_000;
function verified(listingId='report~1') {
  const offer={...fixtureOffer(NOW),listingId,expiresAt:NOW+86_400_000};
  return {...offeredListing(offer),disposition:'verified',payee:undefined,
    railResolution:{disposition:'verified',reason:'verified',authorityBasis:'pa1-in-code'}};
}
const coords=v=>({listingId:v.listing.listingId,version:1,seller:v.listing.seller.identity.presentedBy});
test('saved expiry remains bounded while commercial changes and expiry still refuse',async t=>{
  const code='approval_prompt_mismatch',{answer,effects}=await runRole(t,'changed',{field:'price'}),mode='simulated-fixture';
  assert.deepEqual([answer,effects],[refusal(code,{message:plainRefusal(code)}),0]);
  const original=verified(),a=verifiedListingTerms(original,{now:NOW,mode});
  const b=verifiedListingTerms(original,{now:NOW+1,mode,quoteExpiresAt:a.terms.expiresAt});
  assert.deepEqual(a.terms,b.terms);
  assert.throws(()=>verifiedListingTerms(original,{now:a.terms.expiresAt,mode,quoteExpiresAt:a.terms.expiresAt}),/quote_expired_or_unbounded/);
});
test('inclusive Listing notAfter is distinct from future approval expiry',()=>{
  const v=verified();v.listing.validity.notAfter=NOW;
  assert.throws(()=>verifiedListingTerms(v,{now:NOW,mode:'simulated-fixture'}),/^Error: quote_expired_or_unbounded$/);
  assert.throws(()=>verifiedListingTerms(v,{now:NOW+1,mode:'simulated-fixture'}),/^Error: listing_outside_validity$/);
});
test('dot-only Listing IDs are refused before approval by the tools and the engine',async t=>{
  const s = await session(t);
  // A dot-only ID is no Listing ID. Any other goes on, and the start holds the purchase.
  const fields=[{field:'listingId',problem:'wrong'}],message='listingId is not a valid Listing ID. Nothing was signed or paid.';
  for(const listingId of ['.','..','.report','report..']) {
    const v=verified(listingId), dotOnly=/^\.+$/.test(listingId), asked={...coords(v),seller:'did:demos:agent:'+'a'.repeat(64)};
    for(const tool of ['dacs_get_listing','dacs_buy']) {
      const reply=await s.call(tool,asked);
      const refusal=tool==='dacs_buy' ? dotOnly ? {code:'buy_input_invalid',message,fields} : {code:'funded_purchase_unavailable'}
        : dotOnly ? {error:'buyer_operation_refused'} : reply.structuredContent;
      assert.deepEqual(reply.structuredContent,refusal,`${tool} ${listingId}`);
      assert.deepEqual(reply.content,[{type:'text',text:JSON.stringify(refusal)}]);
      if(tool==='dacs_buy'||dotOnly) assert.ok(reply.isError);
      else assert.equal(refusal.purchasable,false);
    }
    if(!dotOnly) continue;
    const {buyer,calls}=heldBuyer();
    for(const newPurchase of [false,true]) await assert.rejects(buyer.buy({...asked,newPurchase}),{code:'buy_input_invalid'});
    assert.deepEqual(calls,[]);
  }
  assert.deepEqual(s.events,['keystore','reader']);
});
test('funded buy is held before any approval, whatever node or fee profile the wallet carries',async()=>{
  const wallet={mode:'keystore-purchase-only',calls:[],start:async()=>assert.fail('must not start'),purchase:async()=>assert.fail('must not pay'),
    nodeProfile:{commit:'fixture',dirty:true},fees:{networkFeeOs:'1000000000',rpcFeeOs:'1000000000'}};
  const {buyer,calls}=heldBuyer({walletFor:async()=>wallet});
  for(const newPurchase of [false,true]) await assert.rejects(buyer.buy({...coords(verified()),newPurchase}),{code:'funded_purchase_unavailable'});
  assert.deepEqual([calls,wallet.calls],[[],[]]);
});

test('without a wallet only search reads the Directory', async t => {
  const calls = [], origin = 'https://directory.example';
  const fetchImpl = url => { calls.push(new URL(url).origin); throw Error('private upstream'); };
  const s = await session(t, { env: { DACS_BUYER_WALLET_MODE: undefined, DACS_DIRECTORY_ORIGIN: origin },
    deps: { runtimeDeps: { fetchImpl } } });
  const input = coords(verified());
  assert.deepEqual((await s.call('dacs_get_listing', input)).structuredContent, { error: 'buyer_operation_refused' });
  assert.deepEqual((await s.call('dacs_buy', input)).structuredContent, { code: 'wallet_mode_required' });
  assert.deepEqual(calls, []);
  assert.ok((await s.call('dacs_search', {})).isError);
  assert.deepEqual(calls, [origin]);
  assert.deepEqual([s.events, s.links], [[], []]);
});
test('composed runtime, server and keyless real seam expose identity and hold before approvals/loader', async t => {
  const { env, clock, runtimeDeps } = keyless(directory(t));
  const s = await session(t, { env, deps: { clock, runtimeDeps } });
  assert.equal(s.runtime.actions, undefined);
  const { createKeystoreWalletActions } = await import('../../src/wallet-seam.mjs');
  const actions = await createKeystoreWalletActions({ stateDir: s.runtime.config.stateDir, config: s.runtime.config,
    admitTestnet: () => s.runtime.admission.admit(), bindTestnet: () => s.runtime.admission.bind(), fences: s.runtime.admission.fences });
  assert.equal(actions.buyerClaim(), 'did:demos:agent:' + 'b'.repeat(64));
  assert.equal((await s.buy()).structuredContent.code, 'funded_purchase_unavailable');
  assert.deepEqual(s.events, ['keystore', 'reader']);
});
test('buyer tools keep approval links and secret material out of every result', async t => {
  const shown = { listingId: 'fixture-report', version: 1, seller: 'did:demos:agent:' + 'c'.repeat(64) }, { texts, links } = await runRole(t, 'secrets', { shown });
  assert.deepEqual([texts.length, links.length], [8, 1]);
  for (const [i, [tool, text]] of texts.entries()) {
    assert.equal(JSON.parse(text).isError, i % 2 === 1, tool);
    // The help text of an open purchase tells the person to open the approval link. The link itself is never in it.
    assert.doesNotMatch(text, /private value|https?:|\/a\/|Synthetic report|passphrase|keystore|bearer|fixed-text/i);
    for (const link of links) assert.ok(!text.includes(link), tool);
  }
});
