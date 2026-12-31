// Regression tests for the enabled purchase page's merged hooks (the notSaved
// and counter-signature guards, the standalone CREATE, already_countersigned and
// closed buyer access), and for the readiness the enabled server reports.
import { unsignedAgreement } from './helpers/saved-agreement.mjs';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import express from 'express';
import {createPortalRouter} from '../src/portal/routes.mjs';
import {protocolView} from '@kynesyslabs/dacs-client';
import {OperationError} from '../src/operations.mjs';
import {createPurchaseAutoAdvance,purchasePhase,recoverable} from '../src/portal/purchase-auto-advance.mjs';
import {fakeClock,flush} from './helpers/portal-auto-dom.mjs';
import {portalHarness,tabStorage} from './helpers/portal-auto-harness.mjs';
import {reportProjection} from './helpers/purchased-report-dom.mjs';

const notSaved={savedRevision:3,savedStage:'agreement-anchored'};
const agreement=(protocol,requiresSignature)=>({status:'agreement_pending',autoAdvance:{requiresSignature},evidence:{protocol}});
const bundle=(protocol,requiresSignature)=>({status:'settled_verified',autoAdvance:{requiresSignature},evidence:{protocol:{stage:'awaiting-countersignature',...protocol}}});
const echo=view=>async(_path,_body,enrich)=>({ok:true,data:enrich(view)});
const buttons=h=>h.document.getElementById('flow').querySelectorAll('button').map(b=>b.attributes.id??b.text);
const SIGNING=['dacs-sign-agreement','dacs-countersign','Approve Agreement CREATE'];
const CLOSED={error:'buyer_access_closed',message:'this operator accepts only its configured custody buyer while openBuyerAccess is off; nothing was prepared, signed or sent'};

// Readiness is checked through the enabled router with its own protocol view,
// so the displayed stage and notSaved marker are the ones the page receives.
test('enabled readiness follows the displayed stage and is never "needs signature" on a notSaved view',async()=>{
  let operation=null;
  const purchases={portalOperation(id,token){if(id!=='TEST'||token!=='TEST-token')throw new OperationError('not_found','invalid purchase token');return operation;},portalEvidence:op=>({protocol:protocolView(op)}),status:()=>({operation,history:[]}),verifyDeal:async()=>({operation})};
  const app=express(),router=createPortalRouter({config:{portalAutoAdvance:'on'},db:{prepare:()=>({get(){},run(){}})},purchases,logger:{error(){},info(){},debug(){}},timeline:{record(){}}});app.use(router);
  const server=http.createServer(app);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const post=(path)=>new Promise((resolve,reject)=>{
    const req=http.request(`http://127.0.0.1:${server.address().port}/portal/api/purchase/TEST/${path}`,{method:'POST',headers:{'content-type':'application/json'},agent:false},res=>{const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks))}));});
    req.on('error',reject);req.end(JSON.stringify({token:'TEST-token'}));
  });
  try{
    for(const [name,status,state,required,stage] of [
      ['notSaved Agreement at agreement-signing','agreement_pending',{stage:'agreement-signing',notSaved},false,'agreement-signing'],
      ['notSaved Agreement at identity','agreement_pending',{stage:'identity',notSaved},false,'identity'],
      ['notSaved bundle','settled_verified',{stage:'awaiting-countersignature',notSaved,bundle:{}},false,'awaiting-countersignature'],
      ['saved bundle needing the counter-signature','settled_verified',{stage:'awaiting-countersignature',bundle:{}},true,'awaiting-countersignature'],
      ['legacy completed row, counter-signed, copy not read back','settled_verified',{stage:'completed',bundle:{buyerSignature:'TEST-signature'}},false,'awaiting-countersignature'],
      ['completed row without a buyer signature, shown as awaiting it','settled_verified',{stage:'completed',bundle:{}},true,'awaiting-countersignature'],
      ['completed row with the copy read back','settled_verified',{stage:'completed',bundle:{buyerSignature:'TEST-signature',buyerCopyReadBack:true}},false,'completed']]){
      operation={id:'TEST',accountId:'TEST-account',status,terms:{protocol:{jobId:'TEST-job',profile:'TEST'}},state:{protocol:state}};
      for(const path of ['auto/recheck','view']){
        const {status:code,body}=await post(path);
        assert.equal(code,200,`${name} ${path}`);assert.equal(body.evidence.protocol.stage,stage,`${name} ${path}`);
        assert.equal(body.autoAdvance.requiresSignature,required,`${name} ${path}`);assert.doesNotMatch(JSON.stringify(body),/TEST-signature/);
      }
    }
  }finally{await router.drainPurchasePolls();await new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});}
});

test('a notSaved view keeps automatic polling and offers nothing to sign',async()=>{
  for(const [name,view] of [
    ['Agreement, own copy says needs signature',agreement({stage:'agreement-signing',notSaved},true)],
    ['Agreement, held payment, identity stage',agreement({stage:'identity',notSaved,limits:{payment:'held'}},true)],
    ['Agreement, identity stage, readiness false',agreement({stage:'identity',notSaved},false)],
    ['bundle, own copy says needs signature',bundle({notSaved,bundle:{counterSigned:false}},true)],
    ['bundle, readiness false',bundle({notSaved,bundle:{counterSigned:false}},false)]]){
    assert.equal(purchasePhase(view),'readback',name);
    const h=portalHarness(view,echo(view));await h.start();await flush();
    const shown=buttons(h);
    assert.deepEqual(shown.filter(id=>SIGNING.includes(id)),[],`${name}: ${JSON.stringify(shown)}`);assert.ok(shown.includes('dacs-recheck'),name);
    assert.equal(h.clock.timers.size,1,`${name}: automatic polling continues`);
    await h.clock.advance([...h.clock.timers.values()][0].ms);
    assert.ok(h.requests.some(r=>r.path.endsWith('/auto/recheck')),`${name}: the next check reads the saved state`);
    assert.equal(h.wallet.length,0,name);h.destroy();
  }
});

test('the standalone Agreement CREATE is offered on a saved view only, never on a notSaved one',async()=>{
  for(const saved of [true,false]){
    const view={...agreement({stage:'agreement-signing',...(saved?{}:{notSaved})},false),delivery:{state:'issued'}},h=portalHarness(view,echo(view));
    h.context.fakeBroker={authenticate:async()=>{},approveOne:async()=>{throw new Error('TEST no CREATE expected');}};vm.runInContext('offlineAgreementBroker=fakeBroker',h.context);
    await h.start();await flush();
    assert.equal(buttons(h).includes('Approve Agreement CREATE'),saved,JSON.stringify(buttons(h)));assert.ok(buttons(h).includes('dacs-recheck'));
    assert.equal(h.wallet.length,0);h.destroy();
  }
});

test('a counter-signed bundle offers no signing button, even when its readiness says otherwise',async()=>{
  for(const requiresSignature of [true,false]){
    const view=bundle({bundle:{counterSigned:true}},requiresSignature),h=portalHarness(view,echo(view));await h.start();await flush();
    assert.ok(!buttons(h).includes('dacs-countersign'),JSON.stringify(buttons(h)));assert.ok(buttons(h).includes('dacs-recheck'));
    assert.equal(h.wallet.length,0);h.destroy();
  }
  const ready=bundle({bundle:{counterSigned:false}},true),h=portalHarness(ready,echo(ready));await h.start();await flush();
  assert.deepEqual(buttons(h),['dacs-countersign'],'control: an unsigned saved bundle still asks for the counter-signature');h.destroy();
});

test('already_countersigned claims nothing, asks the wallet nothing, re-checks and keeps polling',async()=>{
  const view=bundle({bundle:{counterSigned:false}},true),after=bundle({bundle:{counterSigned:true}},false);
  const h=portalHarness(view,async(path,_body,enrich)=>path.endsWith('/completion/request')
    ?{ok:false,status:409,data:{error:'already_countersigned',message:'your counter-signature is already saved, so nothing is signed again; re-check shows the saved state'}}
    :{ok:true,data:enrich(after)});
  await h.start();await flush();assert.equal(h.clock.timers.size,0,'waits for the buyer first');
  await h.document.getElementById('flow').querySelector('button[id="dacs-countersign"]').fire('click');await flush();
  assert.equal(h.wallet.length,0);assert.equal(h.storage.getItem('dacs:auto:TEST:bundle'),null);
  assert.ok(h.requests.some(r=>r.path.endsWith('/protocol/recheck')));assert.ok(!h.requests.some(r=>r.path.endsWith('/completion/countersign')));
  const shown=buttons(h);assert.ok(!shown.includes('dacs-countersign'));assert.ok(shown.includes('dacs-recheck'));
  assert.ok(h.document.getElementById('flow').querySelectorAll('button').every(b=>!b.disabled),'buttons stay enabled');
  assert.equal(h.clock.timers.size,1,'readback polling continues');
  assert.doesNotMatch(h.document.getElementById('log').text,/Checking purchase state/);h.destroy();
});

const refusal=h=>h.document.getElementById('flow').querySelectorAll('p').find(p=>p.className==='bad')?.text??null;
const closed=async()=>({ok:false,status:409,data:CLOSED});

test('buyer_access_closed on the first view shows main\'s refusal, stops polling and keeps a manual Re-check',async()=>{
  const h=portalHarness({status:'awaiting_approval',autoAdvance:{requiresSignature:true}},closed);
  h.context.fetch=async(path,options)=>{h.requests.push({path,body:JSON.parse(options.body)});return{ok:false,status:409,json:async()=>CLOSED};};
  await h.start();await flush();
  // Main renders the same text in the same place: flow(<p class="bad">message</p>).
  assert.equal(refusal(h),CLOSED.message);assert.deepEqual(buttons(h),['dacs-recheck']);
  assert.equal(h.clock.timers.size,0,'no automatic polling');
  await h.clock.advance(60000);assert.equal(h.requests.length,1,'nothing is read again by itself');
  const recheck=h.document.getElementById('flow').querySelector('button[id="dacs-recheck"]');assert.equal(recheck.disabled,undefined);
  await recheck.fire('click');await flush();
  assert.ok(h.requests.slice(1).some(r=>r.path.endsWith('/auto/recheck')),'the manual Re-check reads again');
  assert.equal(refusal(h),CLOSED.message);assert.deepEqual(buttons(h),['dacs-recheck']);
  assert.ok(h.document.getElementById('flow').querySelectorAll('button').every(b=>!b.disabled),'Re-check stays usable');
  assert.equal(h.clock.timers.size,0);assert.equal(h.wallet.length,0);
  assert.doesNotMatch(h.document.getElementById('log').text,/Checking purchase state/);h.destroy();
});

test('buyer_access_closed during readback, even after a recoverable 409, shows the refusal and stops polling',async()=>{
  const view=agreement({stage:'agreement-anchored'},false);let reads=0;
  const h=portalHarness(view,async()=>++reads===1?{ok:false,status:409,data:{error:'protocol_check_stale',message:'TEST stale'}}:{ok:false,status:409,data:CLOSED});
  await h.start();await flush();assert.equal(h.clock.timers.size,1);
  // Once access closes, the server refuses /view the same way (portalOperation).
  const scripted=h.context.fetch;
  h.context.fetch=async(path,options)=>reads>=2&&path.endsWith('/view')?(h.requests.push({path}),{ok:false,status:409,json:async()=>CLOSED}):scripted(path,options);
  await h.clock.advance([...h.clock.timers.values()][0].ms);assert.equal(reads,1);assert.equal(h.clock.timers.size,1,'a generic 409 still recovers');
  await h.clock.advance([...h.clock.timers.values()][0].ms);assert.equal(reads,2);
  assert.equal(refusal(h),CLOSED.message);assert.deepEqual(buttons(h),['dacs-recheck']);assert.equal(h.clock.timers.size,0);
  await h.clock.advance(60000);assert.equal(reads,2,'no automatic polling after the refusal');
  await h.document.getElementById('flow').querySelector('button[id="dacs-recheck"]').fire('click');await flush();
  assert.ok(reads>2,'the manual Re-check is not blocked by the earlier recovery');assert.equal(refusal(h),CLOSED.message);h.destroy();
});

test('the controller treats buyer_access_closed as terminal, not as a recoverable 409',async()=>{
  const error={status:409,code:'buyer_access_closed',message:CLOSED.message};
  assert.equal(recoverable(error),false);assert.equal(recoverable({status:409,code:'protocol_check_stale'}),true);
  const clock=fakeClock(),notices=[],refusals=[];let ends=0;
  const auto=createPurchaseAutoAdvance({...clock,read:async()=>{throw error;},render(){},notice:(...v)=>notices.push(v),end:()=>ends++,refusal:e=>refusals.push(e.message)});
  auto.observe(agreement({stage:'agreement-anchored'},false));await clock.advance(500);
  assert.deepEqual(refusals,[CLOSED.message]);assert.equal(ends,1);assert.equal(clock.timers.size,0);assert.equal(auto.recovering,false);assert.deepEqual(notices,[]);
  assert.equal(auto.recover(error),true,'an action refused the same way shows the refusal instead of recovering');
  assert.equal(refusals.length,2);assert.equal(auto.recovering,false);assert.equal(clock.timers.size,0);auto.destroy();
});

// The portal answers almost every OperationError with 409. Only conflicts whose
// answer is in the saved purchase state read back; every other code the portal
// can answer is the buyer's to act on and is shown.
// (buyer_balance_unavailable, a transient chain read failure, is retryable: see below.)
const FINAL_CODES=['buyer_balance_insufficient','unpaid_purchase_account_limit','unpaid_purchase_wallet_limit','purchase_start_limit',
  'seller_delegation_expiring','seller_delegation_unavailable','seller_delegation_invalid','agreement_context_held','agreement_terms_mismatch','bad_signature','wrong_wallet',
  'network_identity_mismatch','network_identity_unverified','network_identity_unpinned','dacs_protocol_unavailable','dacs_protocol_held','devnet_execution_held',
  'agreement_payment_held','native_completion_held','native_payment_lane_held','terms_changed','listing_recheck_unavailable','listing_not_transactable','listing_not_dacs_protocol',
  'seller_agent_unavailable','seller_agent_changed','seller_transport_changed','seller_commitment_unavailable','commitment_required','commitment_unverified','agreement_unverified',
  'agreement_projection_unavailable','delivery_check_not_ready','unresolved_payment','wallet_fenced','wallet_lane_mismatch','invalid_tx_hash','origin_mismatch','self_purchase',
  'wallet_required','wallet_not_linked','wallet_ambiguous','wallet_linked_elsewhere','unknown_account','invalid_protocol','idempotency_conflict','intent_refused','intent_unsupported',
  'broker_session_expired','broker_scope_changed','broker_signed_scope_invalid','broker_result_invalid','broker_unavailable',undefined];
const AMBIGUOUS=['invalid_state','protocol_check_stale','hash_conflict','already_countersigned','native_payment_already_issued'];

test('only conflicts answered by the saved state are recoverable; every other 409 is final for the buyer',()=>{
  for(const code of FINAL_CODES)assert.equal(recoverable({status:409,code}),false,String(code));
  for(const code of AMBIGUOUS)assert.equal(recoverable({status:409,code}),true,code);
  // Not by code alone: the same name on another status is not a conflict.
  for(const status of [400,404,500,503])assert.equal(recoverable({status,code:'invalid_state'}),false,String(status));
  // Unknown outcomes recover whatever their code or status, as on main.
  for(const error of [{indeterminate:true},{indeterminate:true,status:409,code:'bad_signature'},{code:'outcome_unknown'},{status:503,code:'upstream_unavailable'}])assert.equal(recoverable(error),true,JSON.stringify(error));
  assert.equal(recoverable({status:409,code:'buyer_access_closed'}),false);
});

// As a table: the shipped purchase page refused at
// identity (nothing asked of the wallet) or at plan (after the one identity
// signature) shows the server's refusal and never asks the wallet again.
// The plan route checks the current stage before planning: identity means no plan is saved.
const HELD={...unsignedAgreement('identity',{limits:{payment:'held'}}),autoAdvance:{requiresSignature:true}};
const PLANNED={id:'TEST',...unsignedAgreement('agreement-signing',{limits:{payment:'held'}}),autoAdvance:{requiresSignature:true}};
const refusingAt=(step,code,message)=>async(path,_body,enrich)=>path.endsWith(`/agreement/${step}`)?{ok:false,status:409,data:{error:code,message}}
  :path.endsWith('/agreement/identity')?{ok:true,data:{signRequest:{message:'TEST-identity'}}}:{ok:true,data:enrich(HELD)};

test('a final refusal at identity or plan is shown as the server\'s text; the wallet is never asked again',async()=>{
  const codes=['seller_delegation_expiring','seller_delegation_unavailable','seller_delegation_invalid','agreement_context_held','agreement_terms_mismatch','bad_signature','wrong_wallet',
    'network_identity_mismatch','unpaid_purchase_account_limit','unpaid_purchase_wallet_limit','purchase_start_limit','dacs_protocol_unavailable','terms_changed','listing_recheck_unavailable'];
  for(const step of ['identity','plan'])for(const code of codes){
    const message=`TEST ${code} <b>at ${step}</b>. Prepare a new purchase.`,label=`${step} ${code}`;
    const h=portalHarness(HELD,refusingAt(step,code,message));
    await h.start();
    const reads=h.requests.length,log=()=>h.document.getElementById('log').text;
    await h.document.getElementById('flow').querySelector('button[data-action]').fire('click');await flush();
    assert.ok(log().includes(message),`${label}: ${log()}`);
    assert.doesNotMatch(log(),/Checking purchase state/,label);
    assert.ok(!h.requests.slice(reads).some(r=>r.path.endsWith('/auto/recheck')),`${label}: no recovery read`);
    assert.equal(h.wallet.length,step==='plan'?1:0,label);
    assert.ok(h.document.getElementById('flow').querySelectorAll('button').every(b=>!b.disabled),`${label}: buttons stay usable`);
    if(step==='identity')assert.equal(h.clock.timers.size,0,`${label}: nothing was asked, so the page waits for the buyer`);
    else{
      // The tab journal holds the asked identity signature: main's readback-only
      // rule keeps reading and never asks the wallet again, even on a new click
      // of the still-shown sign button.
      await h.document.getElementById('flow').querySelector('button[data-action]').fire('click');await flush();
      assert.equal(h.wallet.length,1,`${label}: a second click asks the wallet nothing`);
      assert.match(log(),/Checking purchase state/,`${label}: the guard's outcome_unknown reads back`);
      await h.clock.advance(500);
      assert.match(h.document.getElementById('flow').text,/will not be requested again/,label);
      for(const b of h.document.getElementById('flow').querySelectorAll('button'))if(b.attributes.id!=='dacs-recheck'){await b.fire('click');await flush();}
      await h.clock.advance(8000);
      assert.equal(h.wallet.length,1,`${label}: the journaled signature is never requested again`);
      assert.ok(log().includes(message),label);
    }
    h.destroy();
  }
});

test('an ambiguous conflict at identity or plan still reads the saved state back and asks the wallet nothing more',async()=>{
  for(const step of ['identity','plan'])for(const code of ['invalid_state','protocol_check_stale']){
    const label=`${step} ${code}`,h=portalHarness(HELD,refusingAt(step,code,`TEST ${code}`));
    await h.start();
    await h.document.getElementById('flow').querySelector('button[data-action]').fire('click');await flush();
    assert.match(h.document.getElementById('log').text,/Checking purchase state. Nothing is signed or resent./,label);
    assert.ok(!h.document.getElementById('log').text.includes(`TEST ${code}`),label);
    await h.clock.advance(500);
    assert.ok(h.requests.some(r=>r.path.endsWith('/auto/recheck')),`${label}: reads the saved state back`);
    await h.clock.advance(8000);
    assert.equal(h.wallet.length,step==='plan'?1:0,label);
    h.destroy();
  }
});

// The codes that a check of the purchase can also be refused with, by the stop file, the purchase switch, the saved
// payment or the buyer's session, and the refusals that have another status.
const CHECK_CODES=['payment_recovery_uncertain','native_lane_unresolved','stale_readback','passive_reader_unavailable','writes_stopped','stop_check_failed','stop_check_invalid','stop_check_timeout',
  'sdk_purchases_off','profile_not_admitted','tp1_authority_timeout','recovery_gate_missing','recovery_row_missing','seller_refused','seller_listing_unverified','seller_session_policy_missing',
  'seller_session_policy_invalid','session_key_expired','session_signer_unsupported','session_gone_reapprove'];
const CHECK_REFUSALS=[...[...FINAL_CODES,...CHECK_CODES].map(code=>[409,code]),[404,'not_found'],[500,'server_error'],[503,'not_configured'],[503,'seller_unavailable']];
const HASH='a'.repeat(64),DOWN=()=>{throw new Error('TEST connection down');};
const button=(h,id)=>h.document.getElementById('flow').querySelector(`button[id="${id}"]`);
const nextCheck=h=>h.clock.advance(Math.min(...[...h.clock.timers.values()].map(timer=>timer.ms)));
const routes=(h,from)=>h.requests.slice(from).map(r=>r.path.split('/').slice(5).join('/'));

for(const [status,code] of CHECK_REFUSALS)test(`after a dropped check, a check refused with ${status} ${code} leaves Re-check DACS steps usable and the payment warning in the log`,async()=>{
  const reported={status:'broadcast_reported',evidence:{reportedTxHash:HASH,protocol:{stage:'agreement-anchored'}}},message=`TEST refused ${code}`;
  const checks=[DOWN,()=>({ok:false,status,data:{error:code,message}})];
  const h=portalHarness({status:'approved'},async(path,_body,enrich)=>path.endsWith('/auto/recheck')&&checks.length?checks.shift()()
    :{ok:true,data:path.endsWith('/handoff')?{...enrich({status:'payment_handoff'}),payload:enrich.payment()}:enrich(reported)});
  h.context.fakeProvider.request=async req=>{h.wallet.push(req);return{success:false,data:{hash:HASH},error:{code:'outcome_unknown',message:'TEST unknown'}};};
  const log=()=>h.document.getElementById('log').text,warned=()=>log().includes(HASH)&&log().includes('Do not start another payment');
  try{
    await h.start();await h.document.getElementById('flow').querySelector('button[data-action]').fire('click');
    assert.ok(warned(),log());
    await nextCheck(h);assert.equal(checks.length,1);assert.ok(!log().includes(message));
    await nextCheck(h);assert.equal(checks.length,0);assert.ok(log().includes(message),log());
    const before=h.requests.length,asked=h.wallet.length;
    await h.clock.advance(60000);
    assert.deepEqual(routes(h,before),[],'nothing leaves the page by itself');assert.equal(h.clock.timers.size,0);
    assert.deepEqual(buttons(h),['dacs-recheck']);assert.notEqual(button(h,'dacs-recheck').disabled,true,'Re-check stays usable');
    await button(h,'dacs-recheck').fire('click');await flush();await h.clock.advance(60000);
    assert.deepEqual(routes(h,before),['auto/recheck'],'one click sends one check');
    assert.equal(h.wallet.length,asked);assert.equal(h.wallet.filter(r=>r.method==='sendTransaction').length,1);
    assert.ok(warned(),log());assert.notEqual(button(h,'dacs-recheck').disabled,true);
  }finally{h.destroy();}
});

test('after a dropped Agreement step and a refused check only Re-check DACS steps works, until a read succeeds',async()=>{
  const view={...HELD,canDecline:true},others=['dacs-sign-agreement','dacs-decline'];let answer=DOWN;
  const h=portalHarness(view,async(path,_body,enrich)=>path.endsWith('/agreement/identity')?DOWN():answer(enrich)),scripted=h.context.fetch;
  let down=false;h.context.fetch=(path,options)=>down?(h.requests.push({path}),Promise.reject(new Error('TEST connection down'))):scripted(path,options);
  const onlyRecheck=async label=>{
    assert.notEqual(button(h,'dacs-recheck').disabled,true,`${label}: Re-check stays usable`);
    const before=h.requests.length;
    for(const id of others){assert.equal(button(h,id).disabled,true,`${label}: ${id} is locked`);await button(h,id).fire('click');await flush();}
    assert.deepEqual(routes(h,before),[],`${label}: the other buttons send nothing`);assert.deepEqual(h.wallet,[],label);assert.equal(h.clock.timers.size,0,label);
  };
  try{
    await h.start();assert.deepEqual(buttons(h),['dacs-sign-agreement','dacs-recheck','dacs-decline']);
    await button(h,'dacs-sign-agreement').fire('click');await flush();
    await nextCheck(h);
    // While the page still checks by itself, no button works.
    const checking=h.requests.length;
    for(const id of [...others,'dacs-recheck']){assert.equal(button(h,id).disabled,true,`${id} waits for the next check`);await button(h,id).fire('click');await flush();}
    assert.deepEqual(routes(h,checking),[]);assert.equal(h.clock.timers.size,1);
    answer=()=>({ok:false,status:409,data:{error:'payment_recovery_uncertain',message:'TEST refused'}});
    await nextCheck(h);assert.ok(h.document.getElementById('log').text.includes('TEST refused'));
    await onlyRecheck('after the refusal');

    down=true;const before=h.requests.length;
    await button(h,'dacs-recheck').fire('click');await flush();
    assert.deepEqual(routes(h,before),['auto/recheck','view']);
    await onlyRecheck('after a click whose reads are dropped');

    down=false;answer=enrich=>({ok:true,data:enrich(view)});const again=h.requests.length;
    await button(h,'dacs-recheck').fire('click');await flush();
    assert.deepEqual(routes(h,again),['auto/recheck']);assert.deepEqual(h.wallet,[]);
    for(const id of [...others,'dacs-recheck'])assert.notEqual(button(h,id).disabled,true,`${id} works on the purchase just read`);
  }finally{h.destroy();}
});

test('on a paused purchase, a click on Re-check DACS steps that is refused reads the purchase, so the other buttons work again',async()=>{
  const view={...HELD,canDecline:true,writesSuspended:true},others=['dacs-sign-agreement','dacs-decline'],closed=()=>({ok:false,status:409,data:CLOSED});
  const refusal=(code,status=409)=>()=>({ok:false,status,data:{error:code,message:`TEST refused ${code}`}});
  for(const [name,resume,down,reads,free] of [
    ['a final refusal',refusal('payment_recovery_uncertain'),false,['protocol/recheck','view'],true],
    ['a server error',refusal('server_error',500),false,['protocol/recheck','view'],true],
    ['a stop, which the page reads once',refusal('writes_stopped'),false,['protocol/recheck','view'],true],
    ['a dropped read after it',refusal('payment_recovery_uncertain'),true,['protocol/recheck','view'],false],
    ['closed buyer access, which leaves only Re-check',closed,false,['protocol/recheck'],null],
  ]){
    const h=portalHarness(view,async(path,_body,enrich)=>path.endsWith('/auto/recheck')?refusal('seller_refused')():path.endsWith('/protocol/recheck')?resume():{ok:true,data:enrich(view)}),scripted=h.context.fetch;
    let dropped=false;h.context.fetch=(path,options)=>dropped&&path.endsWith('/view')?(h.requests.push({path}),Promise.reject(new Error('TEST connection down'))):scripted(path,options);
    try{
      await h.start();
      // A refused check ends the automatic checks and locks the buttons, as one can while a stop is there.
      vm.runInContext('purchaseAuto.check()',h.context);await flush();
      for(const id of others)assert.equal(button(h,id).disabled,true,`${name}: ${id} is locked after the refused check`);
      dropped=down;const before=h.requests.length;
      await button(h,'dacs-recheck').fire('click');await flush();
      assert.deepEqual(routes(h,before),reads,name);
      const text=['log','flow'].map(id=>h.document.getElementById(id).text).join(' '),given=resume().data.message;
      assert.equal(text.split(given).length,2,`${name}: the refusal is shown once`);assert.ok(!text.includes('TEST connection down'),name);
      if(free===null)assert.deepEqual(buttons(h),['dacs-recheck'],name);
      else for(const id of others)assert.equal(button(h,id).disabled!==true,free,`${name}: ${id}`);
      assert.notEqual(button(h,'dacs-recheck').disabled,true,name);assert.deepEqual(h.wallet,[],name);assert.equal(h.clock.timers.size,0,name);
    }finally{h.destroy();}
  }
});

test('once the automatic checks have ended and the purchase was read, a dropped check locks no button',async()=>{
  const view={...HELD,canDecline:true},all=['dacs-sign-agreement','dacs-recheck','dacs-decline'];
  const h=portalHarness(view,async()=>({ok:false,status:409,data:{error:'payment_recovery_uncertain',message:'TEST refused'}})),scripted=h.context.fetch;
  let down=false;h.context.fetch=(path,options)=>down?(h.requests.push({path}),Promise.reject(new Error('TEST connection down'))):scripted(path,options);
  try{
    await h.start();
    for(down of [false,true]){
      const before=h.requests.length;
      await button(h,'dacs-recheck').fire('click');await flush();
      assert.deepEqual(routes(h,before),['auto/recheck','view']);assert.equal(h.clock.timers.size,0);assert.deepEqual(buttons(h),all);
      for(const id of all)assert.notEqual(button(h,id).disabled,true,`${id} stays usable`);
    }
    assert.ok(h.document.getElementById('log').text.includes('TEST connection down'));assert.deepEqual(h.wallet,[]);
  }finally{h.destroy();}
});

// Every view of a purchase that has not ended: each status and stage, an unknown outcome, a step this tab already asked the
// wallet for, a payment noted in this browser, and a page whose first read got no answer.
const unknown=status=>({status,evidence:{outcomeUnknown:true,next:'TEST outcome unknown'}});
const OPEN_VIEWS=[
  ['no first answer',{status:'awaiting_approval'},{unanswered:true}],
  ['awaiting_approval',{status:'awaiting_approval'}],
  ['awaiting_approval, asked in this tab',{status:'awaiting_approval'},{asked:'approval'}],
  ['approved',{status:'approved'}],
  ['approved, payment asked in this tab',{status:'approved'},{asked:'payment'}],
  ['approved, payment noted in this browser',{status:'approved'},{noted:true}],
  ['agreement_pending at identity',{...HELD,canDecline:true}],
  ['agreement_pending at agreement-signing',{...PLANNED,canDecline:true}],
  ['agreement_pending at agreement-signing, asked in this tab',PLANNED,{asked:'agreement-signature'}],
  ['agreement_pending waiting for its CREATE',agreement({stage:'agreement-signing'},false),{broker:true}],
  ['agreement_pending at agreement-anchored',agreement({stage:'agreement-anchored'},false)],
  ...['payment_handoff','broadcast_reported','payment_uncertain'].flatMap(status=>[[status,{status}],[`${status}, native payment`,{status,evidence:{protocol:{stage:'agreement-anchored',nativePayment:{}}}}]]),
  ['payment_uncertain, payment noted in this browser',{status:'payment_uncertain'},{noted:true}],
  ...['agreement_pending','awaiting_approval','approved','payment_handoff','broadcast_reported','payment_uncertain'].map(status=>[`${status}, outcome unknown`,unknown(status)]),
  ...['payment-evidenced','delivery-ready','delivered'].map(stage=>[`settled_verified at ${stage}`,{status:'settled_verified',evidence:{protocol:{stage}}}]),
  ['settled_verified, bundle to counter-sign',bundle({bundle:{counterSigned:false}},true)],
  ['settled_verified, bundle asked in this tab',bundle({bundle:{counterSigned:false}},true),{asked:'bundle'}],
  ['settled_verified, bundle counter-signed',bundle({bundle:{counterSigned:true}},false)],
  // The first check that fails is the refused one. A kept payment is one whose wallet was locked while it was handed out.
  ['agreement_pending at agreement-anchored',{...agreement({stage:'agreement-anchored'},false),canDecline:true},{dropped:false}],
  ['a kept payment',{status:'approved'},{dropped:false,kept:true}],
  ['a kept payment whose note another tab changes',{status:'approved'},{dropped:false,kept:true,redrawn:true}],
];

for(const [name,row,{unanswered,asked,noted,broker,dropped=true,kept,redrawn}={}] of OPEN_VIEWS)test(`after a ${dropped?'dropped and a ':''}finally refused check the page offers Re-check DACS steps once and locks every other button: ${name}`,async()=>{
  const storage=tabStorage(),shared=tabStorage(),view={...row};
  if(asked)storage.setItem(`dacs:auto:TEST:${asked}`,'asked');
  if(noted)shared.setItem('dacs:payment:TEST',JSON.stringify({nonce:7,txHash:null}));
  const refusedCheck=()=>({ok:false,status:409,data:{error:'payment_recovery_uncertain',message:'TEST refused'}});
  let down=unanswered===true,answer=refusedCheck;
  const handOut=enrich=>{view.status='payment_handoff';vm.runInContext('onEmbeddedState({locked:true})',h.context);return{ok:true,data:{...enrich(view),payload:enrich.payment()}};};
  const h=portalHarness(view,async(path,_body,enrich)=>kept&&path.endsWith('/handoff')?handOut(enrich):answer(enrich),{storage,shared}),scripted=h.context.fetch;
  h.context.fetch=(path,options)=>down?(h.requests.push({path}),Promise.reject(new Error('TEST connection down'))):scripted(path,options);
  h.context.fakeProvider.request=async req=>{h.wallet.push(req);return{success:true,data:{records:[]}};};
  if(broker){h.context.fakeBroker={authenticate:DOWN,approveOne:DOWN};vm.runInContext('offlineAgreementBroker=fakeBroker',h.context);}
  const all=()=>h.document.getElementById('flow').querySelectorAll('button');
  const onlyRecheck=async label=>{
    assert.equal(h.clock.timers.size,0,label);
    assert.equal(buttons(h).filter(id=>id==='dacs-recheck').length,1,`${label}: ${JSON.stringify(buttons(h))}`);
    assert.notEqual(button(h,'dacs-recheck').disabled,true,`${label}: Re-check is usable`);
    const before=h.requests.length,wallet=h.wallet.length;
    for(const b of all())if(b.attributes.id!=='dacs-recheck'){assert.equal(b.disabled,true,`${label}: ${b.text} is locked`);await b.fire('click');await flush();}
    assert.deepEqual(routes(h,before),[],label);assert.equal(h.wallet.length,wallet,label);
  };
  try{
    await h.start();await flush();
    if(kept){await all()[0].fire('click');await flush();}
    const drawn=buttons(h);
    if(dropped){
      // The dropped request is the first read, an automatic check or the click on the view's own button.
      down=true;
      if(!unanswered){if(h.clock.timers.size)await nextCheck(h);else await all()[0].fire('click');await flush();}
      assert.equal(h.clock.timers.size,1,'the page checks again by itself');
      const checking=h.requests.length,shown=h.wallet.length;
      for(const b of all()){await b.fire('click');await flush();}
      assert.deepEqual(routes(h,checking),[],'every button waits for the next check');assert.equal(h.wallet.length,shown);
      assert.deepEqual(buttons(h),drawn,'Re-check is added only when the automatic checks have ended');
    }
    if(kept)assert.deepEqual(drawn,['Send payment from wallet']);
    down=false;await nextCheck(h);
    assert.ok(h.document.getElementById('log').text.includes('TEST refused'));
    await onlyRecheck('after the refusal');
    if(redrawn){await h.window.fire('storage',{key:'dacs:payment:TEST',storageArea:shared});await flush();await onlyRecheck('after another tab changed the note');}

    down=true;await button(h,'dacs-recheck').fire('click');await flush();
    await onlyRecheck('after a click whose reads are dropped');

    down=false;answer=enrich=>({ok:true,data:enrich(view)});
    const before=h.requests.length,wallet=h.wallet.length;
    await button(h,'dacs-recheck').fire('click');await flush();
    assert.deepEqual(routes(h,before),['auto/recheck']);assert.equal(h.wallet.length,wallet);
    assert.deepEqual(buttons(h),unanswered?['Approve exact terms']:drawn,'the page shows the purchase it read');
    for(const b of all())assert.notEqual(b.disabled,true,`${b.text} works on the purchase just read`);
  }finally{h.destroy();}
});

test('while a click on Re-check DACS steps still runs, a refused check keeps every button locked, and Re-check works again after it',async()=>{
  const view={...agreement({stage:'agreement-anchored'},false),canDecline:true},all=['dacs-recheck','dacs-decline'];
  const h=portalHarness(view,async()=>({ok:false,status:409,data:{error:'payment_recovery_uncertain',message:'TEST refused'}})),scripted=h.context.fetch;
  let reading=null;h.context.fetch=(path,options)=>reading&&path.endsWith('/view')?(h.requests.push({path}),reading.promise):scripted(path,options);
  try{
    await h.start();await flush();await nextCheck(h);
    assert.deepEqual(buttons(h),all);assert.notEqual(button(h,'dacs-recheck').disabled,true);
    reading=Promise.withResolvers();const before=h.requests.length;
    const click=button(h,'dacs-recheck').fire('click');await flush();
    assert.deepEqual(routes(h,before),['auto/recheck','view'],'the click waits for its second read');
    for(const id of all){assert.equal(button(h,id).disabled,true,`${id} waits for the click`);await button(h,id).fire('click');}
    assert.deepEqual(routes(h,before),['auto/recheck','view']);
    reading.reject(new Error('TEST connection down'));await click;
    assert.notEqual(button(h,'dacs-recheck').disabled,true);assert.equal(button(h,'dacs-decline').disabled,true);
  }finally{h.destroy();}
});

for(const status of ['settled_verified','payment_failed','payment_mismatch','expired','terms_changed','cancelled','superseded','agreement_rejected'])test(`an ended purchase is not checked by itself and locks no button: ${status}`,async()=>{
  const h=portalHarness({status},DOWN);
  try{
    await h.start();await flush();
    assert.equal(h.clock.timers.size,0);
    assert.equal(vm.runInContext("purchaseAuto.recover(Object.assign(new Error('TEST'),{indeterminate:true}))||purchaseAuto.recovering",h.context),false);
    for(const b of h.document.getElementById('flow').querySelectorAll('button'))assert.notEqual(b.disabled,true,b.text);
  }finally{h.destroy();}
});

// An unreadable balance is a transient chain
// read failure, not the buyer's to act on. The page shows the server's text,
// keeps reading and stays usable; it never asks the wallet again by itself.
test('buyer_balance_unavailable at identity or plan is retryable: the page shows the text, reads the state back and does not end',async()=>{
  const message='The buyer balance or buyer fees could not be read exactly from the bound chain. Try again after the chain read is available; no seller write or wallet approval was requested.';
  for(const status of [409,503])assert.equal(recoverable({status,code:'buyer_balance_unavailable',message}),true,String(status));
  for(const step of ['identity','plan']){
    let readable=false;
    const unavailable={ok:false,status:409,data:{error:'buyer_balance_unavailable',message}};
    const answer=async(path,_body,enrich)=>path.endsWith(`/agreement/${step}`)&&!readable?unavailable
      :path.endsWith('/agreement/plan')?{ok:false,status:409,data:{error:'agreement_terms_mismatch',message:'TEST stop after the plan'}}
      :path.endsWith('/agreement/identity')?{ok:true,data:{signRequest:{message:'TEST-identity'}}}:{ok:true,data:enrich(HELD)};
    const h=portalHarness(HELD,answer),log=()=>h.document.getElementById('log').text;
    await h.start();
    await h.document.getElementById('flow').querySelector('button[data-action]').fire('click');await flush();
    assert.ok(log().includes(message),`${step}: the server's text`);
    assert.match(log(),/Checking purchase state. Nothing is signed or resent./,step);
    await h.clock.advance(500);
    assert.ok(h.requests.some(r=>r.path.endsWith('/auto/recheck')),`${step}: reads the saved state back`);
    assert.equal(h.wallet.length,step==='plan'?1:0,`${step}: nothing more asked of the wallet`);
    assert.ok(h.document.getElementById('flow').querySelectorAll('button').every(b=>!b.disabled),`${step}: buttons stay usable`);
    if(step==='identity'){
      // Nothing was asked, so once the chain read works the same page continues.
      readable=true;
      await h.document.getElementById('flow').querySelector('button[data-action]').fire('click');await flush();
      assert.equal(h.wallet.length,1,'the same page asks for the identity signature');
      assert.ok(log().includes('TEST stop after the plan'));
    }else{
      // This tab already asked for the identity signature: it keeps reading and never asks again.
      await h.clock.advance(8000);
      assert.ok(h.clock.timers.size>0,'the page keeps reading');
      assert.equal(h.wallet.length,1);
    }
    h.destroy();
  }
});

test('after a closed-access refusal, a successful manual Re-check leaves zero timers; reload resumes polling',async()=>{
  const view=agreement({stage:'agreement-anchored'},false);let restored=false;
  const answer=async(_path,_body,enrich)=>restored?{ok:true,data:enrich(view)}:{ok:false,status:409,data:CLOSED};
  const h=portalHarness(view,answer);
  try{
    await h.start();await flush();await h.clock.advance(500);
    assert.equal(refusal(h),CLOSED.message);assert.equal(h.clock.timers.size,0);
    restored=true;
    await h.document.getElementById('flow').querySelector('button[id="dacs-recheck"]').fire('click');await flush();
    assert.equal(refusal(h),null,'the successful Re-check shows the saved purchase');
    assert.ok(h.requests.some(r=>r.path.endsWith('/auto/recheck')));
    assert.equal(h.clock.timers.size,0,'a successful manual Re-check does not resume polling');
    const reads=h.requests.length;await h.clock.advance(60000);
    assert.equal(h.requests.length,reads,'no automatic read after the successful Re-check');assert.equal(h.wallet.length,0);
    const reloaded=portalHarness(view,answer,{storage:h.storage});
    try{
      await reloaded.start();await flush();assert.equal(reloaded.clock.timers.size,1,'reload resumes polling');
      await reloaded.clock.advance(500);assert.ok(reloaded.requests.some(r=>r.path.endsWith('/auto/recheck')));assert.equal(reloaded.wallet.length,0);
    }finally{reloaded.destroy();}
  }finally{h.destroy();}
  const docs=readFileSync(new URL('../docs/portal-auto-advance.md',import.meta.url),'utf8').replace(/\s+/g,' ');
  assert.match(docs,/A successful Re-check updates the page but leaves automatic reads stopped; reload to resume polling after access is restored\./);
});


test('report view keeps saved-plan continuation free of identity signatures and plan resubmission',async()=>{
  const view=PLANNED;
  const h=portalHarness(view,async(path,_body,enrich)=>path.endsWith('/agreement/plan')
    ?{ok:true,data:{...enrich(view),signRequest:{kind:'agreement',agreementHash:'TEST-agreement',summary:{amount:'1',amountOs:'1000000000',payee:'TEST-payee',deadline:'TEST-deadline'},agreementMessage:'TEST-agreement',anchorMessage:'TEST-anchor'}}}
    :{ok:true,data:enrich({status:'awaiting_approval'})},{reportView:true});
  try{
    await h.start();
    await h.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]').fire('click');await flush();
    assert.deepEqual(h.wallet.map(r=>r.params[0]),['TEST-agreement','TEST-anchor']);
    assert.ok(!h.requests.some(r=>r.path.endsWith('/agreement/identity')));
    const plans=h.requests.filter(r=>r.path.endsWith('/agreement/plan'));
    assert.equal(plans.length,1);assert.deepEqual(plans[0].body,{token:'TEST'});
    assert.deepEqual(h.checks.map(check=>check.agreement.agreementHash),['TEST-agreement','TEST-agreement']);
    assert.equal(h.requests.filter(r=>r.path.endsWith('/agreement/sign')).length,1);
    const revision=view.evidence.protocol.revision;
    assert.deepEqual(h.checks.map(check=>check.agreement.revision),[revision,revision]);
    assert.equal(h.requests.find(r=>r.path.endsWith('/agreement/sign')).body.revision,revision);
    const planAt=h.requests.findIndex(r=>r.path.endsWith('/agreement/plan'));
    assert.ok(h.requests[planAt-1].path.endsWith('/view'),'status is read before the saved plan');
    assert.match(h.document.getElementById('log').text,/The Agreement plan is saved/);
    assert.ok(h.document.getElementById('purchased-report'),'report mount remains present');
  }finally{h.destroy();}
});

test('funding refusals retain their code and sentence with report view on, without a running-plan warning or stale report',async()=>{
  const message='TEST balance refusal',funding='TEST fund this buyer <b>0.25 DEM</b>',code='buyer_balance_insufficient';
  const refusal={ok:false,status:409,data:{error:code,message,buyerFunding:{message:funding}}};
  const h=portalHarness(HELD,async(path,_body,enrich)=>path.endsWith('/agreement/plan')?refusal
    :path.endsWith('/agreement/identity')?{ok:true,data:{signRequest:{message:'TEST-identity'}}}:{ok:true,data:enrich(HELD)},{reportView:true});
  try{
    await h.start();await h.document.getElementById('flow').querySelector('button[id="dacs-sign-agreement"]').fire('click');await flush();
    const log=h.document.getElementById('log').text;
    assert.ok(log.includes(`${message} ${funding}`));assert.doesNotMatch(log,/may still be running|Checking purchase state/);
    assert.equal(h.wallet.length,1);assert.ok(!h.requests.some(r=>r.path.endsWith('/agreement/sign')));
  }finally{h.destroy();}
  const p=reportProjection();
  const read=portalHarness({status:'settled_verified',evidence:{protocol:p}},async()=>refusal,{reportView:true});
  try{
    await read.start();const report=read.document.getElementById('purchased-report');assert.match(report.text,/TEST signed report text/);
    await assert.rejects(vm.runInContext("api('/portal/api/purchase/TEST/auto/recheck',{token:'TEST'})",read.context),error=>error.code===code&&error.status===409&&error.message===`${message} ${funding}`);
    assert.doesNotMatch(report.text,/TEST signed report text/);assert.ok(report.text.includes(`Fresh purchase status read failed: ${message} ${funding}`));
    assert.equal(read.wallet.length,0);
  }finally{read.destroy();}
});
