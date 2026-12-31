import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

// Purchases are switched off in this file.
await import('../helpers/held-switch.mjs');
const { session, keyless, directory } = await import('./pty-child.test.mjs');
const { refusal, runRole } = await import('../helpers/server-runs.mjs');
const { verifiedListingTerms } = await import('../../src/listing-terms.mjs');
const { plainRefusal } = await import('../../src/outcomes.mjs');
const {fixtureOffer,offeredListing} = await import('../helpers/fixture-seller.mjs');
const {heldBuyer} = await import('../helpers/held-buyer.mjs');
const NOW=1_800_000_000_000,COLD=fileURLToPath(new URL('../helpers/cold-resume-child.mjs',import.meta.url));
/** Runs one process of a purchase with the test activation and returns what it saw. Purchases are switched off in this file itself. */
async function inProcess(t,job) {
  const {stdout}=await promisify(execFile)(process.execPath,[COLD,JSON.stringify(job)],{signal:t.signal,timeout:90_000,maxBuffer:16*1024*1024,
    env:{...process.env,NODE_ENV:'test',DACS_TEST_ACTIVATION_FIXTURE:'testnet-tp1'}});
  return JSON.parse(stdout.trim().split('\n').at(-1));
}
function verified(listingId='report~1') {
  const offer={...fixtureOffer(NOW),listingId,expiresAt:NOW+86_400_000};
  return {...offeredListing(offer),disposition:'verified',payee:undefined,
    railResolution:{disposition:'verified',reason:'verified',authorityBasis:'pa1-in-code'}};
}
const coords=v=>({listingId:v.listing.listingId,version:1,seller:v.listing.seller.identity.presentedBy});
for(const listingId of ['report~1','x'.repeat(128),'.report','report..']) test(`unchanged long-lived listing ${listingId.length>16?`of ${listingId.length} characters`:JSON.stringify(listingId)} survives delayed nonce, both approvals and cold resume`,async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'cold-resume-')));t.after(()=>rmSync(home,{recursive:true,force:true}));
  const {id,saved,...bought}=await inProcess(t,{mode:'buy',home,listingId});
  assert.deepEqual(bought,{code:null,status:'settled_verified',isLate:true,pages:['start','anchor','pay-approval','payment'],broadcasts:2});
  assert.equal(saved.terms.listing.listingId,listingId);
  // The second process finds the same purchase with its saved terms and end. It shows no page and only reads.
  assert.deepEqual(await inProcess(t,{mode:'resume',home,id}),{code:null,id,status:'settled_verified',saved,pages:0,listingReads:0,called:[],broadcasts:0,isMoneyKept:true});
});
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
        : dotOnly ? {code:'buyer_operation_refused'} : reply.structuredContent;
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
  assert.deepEqual((await s.call('dacs_get_listing', input)).structuredContent, { code: 'buyer_operation_refused' });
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
