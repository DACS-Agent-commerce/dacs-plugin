// The enabled purchase entry, run in a VM on the minimal portal DOM with a
// fake clock. `storage` is the tab's sessionStorage: pass the same one to a
// second harness to model a reload of that tab. `shared` is the browser's
// localStorage: pass the same one to model any other tab; `locks` follows it. `transport` replaces
// the scripted fetch, for example with loopback HTTP to a real harness, and
// `token` is the handoff token in the page fragment. `reportView` marks the
// shell as DACS_SHOWCASE_REPORT_VIEW=1 does. `auto: false` runs the default
// entry, which `page` also names: 'auto-advance', 'plain', or 'hooked' as served
// with DACS_INTENT_APPROVAL=on. `pageSdk` is what the page's boot learned of its
// wallet profile ('boot' leaves that to the page), and a test sets `context.load`
// to answer the page's dynamic imports. `domain` is the network the purchase terms are bound to.
// `protocol` goes into the terms, and `profile` is what the wallet session
// answers for its network. A purchase that starts after its approval has that
// approval saved in `shared`; `approval: false` leaves it out. A /challenge
// answer without a message gets the client's approval text for the terms, and
// `enrich.payment()` is the payment that matches them.
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {applyIntentHooks} from '../../src/portal/intent-hooks.mjs';
import {autoAdvancePortalSource} from '../../src/portal/auto-advance-assets.mjs';
import {createPurchaseAutoAdvance,createPurchaseWalletIdle} from '../../src/portal/purchase-auto-advance.mjs';
import {purchaseApprovalChallengeText} from '@kynesyslabs/dacs-client';
import {PURPOSES} from '../../src/wallet/challenges.mjs';
import {matchingPayment,saveApproval} from './approved-record.mjs';
import {Node,fakeDocument,fakeClock} from './portal-auto-dom.mjs';
// portal.js imports these; the harness strips imports, so it supplies them.
import {approvedPayment,approvedTerms,createApprovedPayments,matchApproved,matchTerms} from '../../public/portal/approved-payment.mjs';
import {renderShowcaseProgress} from '../../public/portal/showcase-progress.mjs';
import {createPaymentNotes,neverLeftWallet} from '../../public/portal/payment-notes.mjs';
import {sellerTextLine} from '../../public/portal/seller-text.mjs';
// The report renderer runs in the VM, so it builds on this page's document.
import {PURCHASED_REPORT_SCRIPT} from '../../public/portal/purchased-report.mjs';

export function tabStorage(){
  const items=new Map();
  return{getItem:k=>items.get(k)??null,setItem:(k,v)=>{items.set(k,String(v));},removeItem:k=>{items.delete(k);},keys:()=>[...items.keys()],
    // The payment notes only; the approval record is another key of the same storage.
    notes:()=>[...items.keys()].filter(k=>k.startsWith('dacs:payment:'))};
}

// The browser's lock manager, `ifAvailable` requests only: tabs with the same `shared` storage share it.
const managers=new WeakMap();
export function tabLocks(shared){
  if(!managers.has(shared)){
    const taken=new Set();
    managers.set(shared,{async request(name,{ifAvailable},work){
      if(ifAvailable!==true)throw new Error('TEST only ifAvailable locks');
      if(taken.has(name))return work(null);
      taken.add(name);
      try{return await work({name});}finally{taken.delete(name);}
    }});
  }
  return managers.get(shared);
}

export function portalHarness(initial,answer,{storage=tabStorage(),shared=tabStorage(),locks=tabLocks(shared),transport=null,token='TEST',reportView=false,auto=true,page=auto?'auto-advance':'plain',pageSdk=false,domain={mode:'simulated-fixture',network:'TEST'},protocol,profile,approval=true,fixture=null,onCheck=null}={}){
  const document=fakeDocument(),win=new Node('window'),clock=fakeClock(),requests=[],wallet=[],checks=[];
  if(reportView)document.body.setAttribute('data-showcase-report-view','1');
  const portal=readFileSync(new URL('../../public/portal/portal.js',import.meta.url),'utf8'),source=page==='auto-advance'?autoAdvancePortalSource(portal):page==='hooked'?applyIntentHooks(fileURLToPath(new URL('../../public/portal/',import.meta.url))).get('portal.js').body.toString('utf8'):portal;
  const runnable=source.slice(0,source.indexOf('// ---------------- boot ----------------')).replace(/^import .*;$/gm,'').replaceAll("await import('/portal/","await load('/portal/");
  const id=fixture?.id??'TEST';
  const terms=fixture?.terms??{buyer:{wallet:'0x'+'1'.repeat(64)},listing:{listingId:'TEST',version:1,contentHash:'x'},seller:{claim:'TEST-seller',payee:'0x'+'7'.repeat(64)},price:{amount:'1',amountOs:'1000000000'},
    domain:domain.mode==='simulated-fixture'?{chainIdentity:null,...domain}:domain,network:domain.network,rail:'demos-native:DEM',...(protocol?{protocol}:{}),approvalExpiresAt:Date.now()+100000};
  const termsHash=fixture?.termsHash??'TEST-terms-hash',address=fixture?.address??terms.buyer.wallet,approved={id,terms,termsHash,address};
  if(approval&&['approved','payment_handoff'].includes(initial?.status))saveApproval({storage:shared,...approved});
  const layers={transfer:'not-observed',dacsPurchase:'not-evidenced',service:'not-delivered',completedCopies:'not-exchanged',humanAcceptance:'not-recorded'};
  const approvalTerms={paymentPossibleUntil:Date.now()+60_000,...terms};
  const enrich=view=>({id,serverNow:Date.now(),...(view.status==='payment_handoff'?{paymentEnd:approvalTerms.paymentPossibleUntil}:{}),...view,terms:['awaiting_approval','approved'].includes(view.status)?approvalTerms:terms,termsHash,evidence:{...view.evidence,...(view.status==='settled_verified'?{receipt:{txHash:'TEST-hash',verifiedAt:Date.now()}}:{}),...(view.evidence?.protocol?{protocol:{layers,...view.evidence.protocol}}:{})}});
  enrich.payment=options=>matchingPayment(terms,terms.buyer.wallet,options);
  const answered=async(path,body)=>{
    const response=await answer(path,body,enrich);
    if(!path.endsWith('/challenge')||!response.ok||!response.data?.challengeId||response.data.message!==undefined)return response;
    const now=Date.now(),data={expiresAt:new Date(now+300_000).toISOString(),...response.data};
    data.message=purchaseApprovalChallengeText({origin:'http://127.0.0.1:8080',purpose:PURPOSES.APPROVE_PURCHASE,address,
      binding:{operation:id,'terms-hash':termsHash,network:terms.network,'network-identity':`genesis ${terms.domain.chainIdentity}`,rail:terms.rail,
        payee:terms.seller.payee,amount:`${terms.price.amount} DEM`,'amount-os':terms.price.amountOs,account:'TEST-account'},
      nonce:data.challengeId,issuedAt:new Date(now).toISOString(),expiresAt:data.expiresAt});
    return{...response,data};
  };
  // The check right before the wallet is asked: yes, or what `onCheck(count)` answers. Its bodies are in `checks`, apart from `requests`.
  const checked=async(path,body)=>{checks.push(body);const response=await onCheck?.(checks.length)??{ok:true,data:{id:decodeURIComponent(path.split('/').at(-2)),ready:true}};return{ok:response.ok,status:response.status??200,json:async()=>response.data};};
  const scripted=async(path,options)=>{if(path.endsWith('/wallet-check'))return checked(path,JSON.parse(options.body));requests.push({path,body:JSON.parse(options.body),deadline:options.signal});const response=path.endsWith('/view')?{ok:true,data:enrich(initial)}:await answered(path,JSON.parse(options.body));return{ok:response.ok,status:response.status??200,json:async()=>{if(response.brokenJson)throw new SyntaxError('TEST truncated result');return response.data;}};};
  const context=vm.createContext({Node,document,renderShowcaseProgress,createPaymentNotes,neverLeftWallet,approvedPayment,approvedTerms,createApprovedPayments,matchApproved,matchTerms,sellerTextLine,navigator:{locks},createPurchaseAutoAdvance:options=>createPurchaseAutoAdvance({...options,...clock}),createPurchaseWalletIdle:options=>createPurchaseWalletIdle({...options,...clock,document}),
    window:win,location:{pathname:`/portal/purchase/${id}`,hash:`#t=${token}`},history:{replaceState(){}},sessionStorage:storage,localStorage:shared,URLSearchParams,URL,AbortSignal,Date,performance,setTimeout,clearTimeout,
    fetch:transport??scripted});
  vm.runInContext(PURCHASED_REPORT_SCRIPT,context);
  vm.runInContext(runnable,context);
  context.fakeProvider={isDacsEmbeddedWallet:true,writeProfile:()=>profile??{profile:'simulated-loopback',network:'TEST',evidenceMode:'simulated-fixture',methods:['sendTransaction']},...(profile?{setRelayAccess(){}}:{}),request:async req=>{wallet.push(req);return{success:true,data:req.method==='sign'?'TEST-signature':{hash:'a'.repeat(64)}};}};
  vm.runInContext(`provider=fakeProvider;walletSource='embedded';address=${JSON.stringify(address)};`,context);
  if(pageSdk!=='boot')vm.runInContext(`pageSdk=${JSON.stringify(pageSdk)}`,context);
  return{document,window:win,clock,requests,wallet,checks,context,storage,shared,payment:enrich.payment,start:(target=id)=>vm.runInContext(`purchaseFlow(${JSON.stringify(target)})`,context),destroy:()=>page==='auto-advance'&&vm.runInContext('purchaseAuto.destroy();purchaseIdle.destroy()',context)};
}
