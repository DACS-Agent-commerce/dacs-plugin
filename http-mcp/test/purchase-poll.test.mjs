import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createPurchasePoll } from '../src/portal/purchase-poll.mjs';

test('one-second fake-clock purchase polls share one in-flight workflow; lost HTTP responses do not restart it',async()=>{
  const timers=new Map();let time=0,seq=0,calls=0,complete;
  const poll=createPurchasePoll({setTimer:(fn,ms)=>{const id=++seq;timers.set(id,{fn,at:time+ms});return id;},clearTimer:id=>timers.delete(id)});
  const work=()=>{calls++;return new Promise(resolve=>complete=resolve);},current=()=>({stage:'pending'});
  const first=poll.poll('purchase',work,current);await Promise.resolve();
  assert.equal(calls,1);assert.equal([...timers.values()][0].at,1000);
  time=1000;for(const timer of [...timers.values()])timer.fn();
  assert.deepEqual(await first,{pending:true,result:{stage:'pending'}});
  const second=poll.poll('purchase',work,current);await Promise.resolve();assert.equal(calls,1);
  time=2000;for(const timer of [...timers.values()])timer.fn();await second;
  const third=poll.poll('purchase',work,current);complete({stage:'verified'});
  assert.deepEqual(await third,{pending:false,result:{stage:'verified'}});
  assert.equal(calls,1);assert.equal(timers.size,0);await poll.drain();
});

test('a report is answered once its work saved something, and the next poll joins that same work',async()=>{
  const clock=fakeClock(),poll=createPurchasePoll(clock);let complete,calls=0,saved=false;
  const work=()=>{calls++;return new Promise(resolve=>complete=resolve);},current=()=>({saved}),isSaved=(result)=>result.saved;
  let answer=null;const report=poll.report('purchase',work,current,isSaved).then(value=>{answer=value;});
  await tick();clock.advance(1000);await tick();assert.equal(answer,null,'nothing is saved yet, so nothing is answered');
  saved=true;clock.advance(1000);await report;assert.deepEqual(answer,{result:{saved:true},pending:true});
  const next=poll.poll('purchase',work,current);await tick();complete({stage:'verified'});
  assert.deepEqual(await next,{result:{stage:'verified'},pending:false});assert.equal(calls,1);assert.equal(clock.timers.size,0);
});

test('an outcome from before a report is never what the poll after the report answers',async()=>{
  const clock=fakeClock(),poll=createPurchasePoll(clock),current=()=>({stage:'saved'}),ends=[];
  const work=()=>new Promise(resolve=>ends.push(resolve));
  const before=poll.poll('purchase',work,current);await tick();clock.advance(1000);await before;ends[0]({stage:'unpaid'});await tick();
  const report=poll.report('purchase',work,current,()=>true);await tick();clock.advance(1000);
  assert.deepEqual(await report,{result:{stage:'saved'},pending:true});
  const next=poll.poll('purchase',work,current);await tick();assert.equal(ends.length,2);ends[1]({stage:'paid'});
  assert.deepEqual(await next,{result:{stage:'paid'},pending:false});
});

test('while another check of the purchase runs, a report is answered only when its own work is done',async()=>{
  const clock=fakeClock(),poll=createPurchasePoll(clock),current=()=>({stage:'saved'}),ends=[];
  const work=()=>new Promise(resolve=>ends.push(resolve));
  const other=poll.poll('purchase',work,current);await tick();clock.advance(1000);await other;
  let answer=null;const report=poll.report('purchase',work,current,()=>true).then(value=>{answer=value;});
  await tick();clock.advance(1000);await tick();assert.equal(answer,null);assert.equal(ends.length,2);
  ends[0]({stage:'unpaid'});await tick();ends[1]({stage:'paid'});await report;
  assert.deepEqual(answer,{result:{stage:'paid'},pending:false});
  const next=poll.poll('purchase',work,current);await tick();assert.equal(ends.length,3,'the outcome of the older check is gone');
  ends[2]({stage:'settled'});assert.deepEqual(await next,{result:{stage:'settled'},pending:false});
});

test('two reports with different hashes at once are each answered by their own work, and an unsaved hash is never answered early',async()=>{
  const clock=fakeClock(),poll=createPurchasePoll(clock),ends={},answers=[];let hash=null;
  const report=(own)=>poll.report('purchase',()=>new Promise((resolve,reject)=>{ends[own]={resolve,reject};}),()=>({hash}),(result)=>result.hash===own)
    .then((value)=>answers.push([own,value]),(error)=>answers.push([own,error.code]));
  const first=report('h1'),second=report('h2');await tick();clock.advance(1000);await tick();assert.deepEqual(answers,[]);
  hash='h2';clock.advance(1000);await tick();assert.deepEqual(answers,[],'the next poll would join the work of the other hash');
  ends.h1.reject(Object.assign(new Error('another hash is saved'),{code:'hash_conflict'}));await first;ends.h2.resolve({hash:'h2',stage:'paid'});await second;
  assert.deepEqual(answers,[['h1','hash_conflict'],['h2',{result:{hash:'h2',stage:'paid'},pending:false}]]);
  const next=poll.poll('purchase',async()=>({stage:'verified'}),()=>({hash}));assert.deepEqual(await next,{result:{stage:'verified'},pending:false});assert.equal(clock.timers.size,0);
});

test('a second report never drops the settled outcome of the first report',async()=>{
  const clock=fakeClock(),poll=createPurchasePoll(clock),ends=[];let hash=null,calls=0;
  const work=()=>{calls++;return new Promise(resolve=>ends.push(resolve));};
  const first=poll.report('purchase',work,()=>({hash}),(result)=>result.hash==='h1');
  await tick();
  hash='h1';
  clock.advance(1000);
  assert.deepEqual(await first,{result:{hash:'h1'},pending:true});
  const second=poll.report('purchase',work,()=>({hash}),(result)=>result.hash==='h2');
  await tick();
  ends[0]({hash:'h1',stage:'paid'});await tick();
  ends[1]({hash:'h2',stage:'other'});
  assert.deepEqual(await second,{result:{hash:'h2',stage:'other'},pending:false});
  const next=poll.poll('purchase',work,()=>({hash}));
  await tick();
  ends[2]?.({hash:'h3',stage:'fresh'});
  assert.equal(calls,2);
  assert.deepEqual(await next,{result:{hash:'h1',stage:'paid'},pending:false});
});

test('a report that comes after an earlier one finished uncollected is answered after one poll, and the next poll joins its work',async()=>{
  const clock=fakeClock(),poll=createPurchasePoll(clock),ends=[];let hash='h1';
  const work=()=>new Promise(resolve=>ends.push(resolve));
  const first=poll.report('purchase',work,()=>({hash}),(result)=>result.hash==='h1');await tick();clock.advance(1000);assert.equal((await first).pending,true);
  ends[0]({hash:'h1',stage:'paid'});await tick();
  let answer=null;const second=poll.report('purchase',work,()=>({hash}),(result)=>result.hash==='h2').then(value=>{answer=value;});await tick();
  hash='h2';clock.advance(1000);await tick();
  assert.deepEqual(answer,{result:{hash:'h2'},pending:true});await second;
  const next=poll.poll('purchase',work,()=>({hash}));await tick();ends[1]({hash:'h2',stage:'other'});
  assert.deepEqual(await next,{result:{hash:'h2',stage:'other'},pending:false});assert.equal(ends.length,2);assert.equal(clock.timers.size,0);
});

// Fake clock: timers fire only when the test advances time.
function fakeClock(){
  const timers=new Map();let time=0,seq=0;
  return{now:()=>time,setTimer:(fn,ms)=>{const id=++seq;timers.set(id,{fn,at:time+ms});return id;},clearTimer:id=>timers.delete(id),timers,
    advance(ms){time+=ms;for(const [id,timer] of [...timers])if(timer.at<=time){timers.delete(id);timer.fn();}}};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('a workflow that settles between two one-second polls is handed to the next poll, not thrown away and started again',async()=>{
  const clock=fakeClock();let calls=0,complete;
  const poll=createPurchasePoll(clock);
  const work=()=>{calls++;return new Promise(resolve=>complete=resolve);},current=()=>({stage:'pending'});
  const first=poll.poll('purchase',work,current);await tick();
  clock.advance(1000);assert.deepEqual(await first,{pending:true,result:{stage:'pending'}});
  // Settles at 1.5 s, while no poll is waiting.
  clock.advance(500);complete({stage:'seller-committed'});await tick();
  clock.advance(500);
  assert.deepEqual(await poll.poll('purchase',work,current),{pending:false,result:{stage:'seller-committed'}});
  assert.equal(calls,1,'the settled workflow is delivered once; no second copy started');
  // Consumed: the next poll is a new, user-initiated recheck.
  const next=poll.poll('purchase',work,current);await tick();assert.equal(calls,2);
  complete({stage:'seller-committed'});assert.equal((await next).pending,false);assert.equal(clock.timers.size,0);
});

test('a failure between polls stays a failure for the next poll; uncollected outcomes expire after 30 s and are never served stale',async()=>{
  const clock=fakeClock();let calls=0,settle;
  const poll=createPurchasePoll(clock);
  const work=()=>{calls++;return new Promise((resolve,reject)=>settle={resolve,reject});},current=()=>({stage:'pending'});
  const first=poll.poll('purchase',work,current);await tick();clock.advance(1000);assert.equal((await first).pending,true);
  settle.reject(Object.assign(new Error('seller unavailable'),{code:'seller_agent_unavailable'}));await tick();
  await assert.rejects(poll.poll('purchase',work,current),{code:'seller_agent_unavailable'});assert.equal(calls,1);
  // A settled outcome that no poll collects within 30 s is dropped.
  const again=poll.poll('purchase',work,current);await tick();assert.equal(calls,2);
  clock.advance(1000);assert.equal((await again).pending,true);
  settle.resolve({stage:'old'});await tick();
  clock.advance(30001);
  const fresh=poll.poll('purchase',work,current);await tick();
  assert.equal(calls,3,'an expired outcome starts a fresh workflow');
  settle.resolve({stage:'current'});assert.deepEqual(await fresh,{pending:false,result:{stage:'current'}});
  // Outcomes are kept per purchase.
  const pollA=poll.poll('a',work,current);await tick();const settleA=settle;
  const pollB=poll.poll('b',work,current);await tick();const settleB=settle;assert.equal(calls,5);
  clock.advance(1000);assert.equal((await pollA).pending,true);assert.equal((await pollB).pending,true);
  settleA.resolve({stage:'a-done'});await tick();
  const laterB=poll.poll('b',work,current);await tick();assert.equal(calls,5,'b keeps sharing its own in-flight workflow');
  clock.advance(1000);assert.deepEqual(await laterB,{pending:true,result:{stage:'pending'}});
  assert.deepEqual(await poll.poll('a',work,current),{pending:false,result:{stage:'a-done'}});
  settleB.resolve({stage:'b-done'});await tick();
  assert.deepEqual(await poll.poll('b',work,current),{pending:false,result:{stage:'b-done'}});
  assert.equal(calls,5);
});

test('shutdown drain is bounded: a hung workflow cannot hold close() open',async()=>{
  const clock=fakeClock();let complete;
  const poll=createPurchasePoll(clock);
  assert.equal(await poll.drain({timeoutMs:5000}),true,'nothing in flight');
  const hung=poll.poll('purchase',()=>new Promise(resolve=>complete=resolve),()=>({stage:'pending'}));await tick();
  clock.advance(1000);await hung;
  const drained=poll.drain({timeoutMs:5000});await tick();
  clock.advance(4999);await tick();
  let done=false;drained.then(()=>done=true);await tick();assert.equal(done,false);
  clock.advance(1);assert.equal(await drained,false,'drain gives up at its bound');
  const settling=poll.drain({timeoutMs:5000});complete({stage:'done'});assert.equal(await settling,true);
  assert.deepEqual([...clock.timers.values()].map(timer => timer.at), [36000], 'only the 30 second retention timer remains');
  clock.advance(30000);
  assert.equal(clock.timers.size,0);
});

test('a closing answer expires without another poll and its timer allows shutdown', async () => {
  const timers = new Set();
  const poll = createPurchasePoll({
    now: () => 0,
    setTimer(fn, ms) {
      const timer = { fn, ms, unref() { this.detached = true; } };
      timers.add(timer);
      return timer;
    },
    clearTimer: timer => timers.delete(timer),
  });
  const result = { stage: 'delivered' };
  const read = () => poll.collect('order', (context, outcome) => outcome.value);
  await poll.poll('order', () => result, () => null, { context: {} });
  assert.equal(read(), result);
  assert.equal(timers.size, 1);
  const [expiry] = timers;
  assert.equal(expiry.ms, 30000);
  assert.equal(expiry.detached, true);
  expiry.fn();
  assert.equal(read(), null);
});

test('a joined read keeps the successful result until its own expiry', async () => {
  const clock = fakeClock(), poll = createPurchasePoll(clock);
  const gate = Promise.withResolvers(), context = { id: 'order' };
  let calls = 0;
  const start = () => { calls++; return gate.promise; };
  const first = poll.poll('order', start, () => null);
  const joined = poll.poll('order', start, () => null, { context });
  gate.resolve('delivered');
  assert.deepEqual(await joined, await first);
  assert.equal(calls, 1);
  const read = () => poll.collect('order', (saved, outcome) => [saved, outcome.value]);
  assert.deepEqual(read(), [context, 'delivered']);
  const [expiry] = clock.timers.values();
  clock.advance(1000);
  await poll.poll('order', () => 'completed', () => null, { context });
  assert.equal(clock.timers.size, 1);
  expiry.fn();
  assert.deepEqual(read(), [context, 'completed']);
  clock.advance(30000);
  assert.equal(read(), null);
});

function portalRecheck(api,clock,{realTimers=false}={}){
  const source=readFileSync(new URL('../public/portal/portal.js',import.meta.url),'utf8');
  const clockHelper=source.slice(source.indexOf('const viewReceivedAt ='),source.indexOf('async function signatureRead('));
  const helper=source.slice(source.indexOf('async function recheckPurchase('),source.indexOf('const fragment ='));
  const waits=[];
  const fakeTimers={
    setTimeout:(fn,ms)=>{if(ms<=1000){waits.push(ms);clock.time+=ms;fn();return null;}return setTimeout(fn,ms);},
    clearTimeout:(id)=>{if(id!==null)clearTimeout(id);},
  };
  const context=vm.createContext({api,AbortController,...(realTimers?{setTimeout,clearTimeout}:fakeTimers)});
  const out=vm.runInContext(`${clockHelper}\n${helper}\n;({recheckPurchase,viewReceivedAt})`,context);
  return{recheckPurchase:out.recheckPurchase,viewReceivedAt:out.viewReceivedAt,waits};
}

test('portal repeats only pending protocol polls at one second, shows each pending view as it arrives, and never asks the wallet',async()=>{
  const clock={time:0},requests=[],shown=[];let remaining=2;
  const {recheckPurchase,waits}=portalRecheck(async(path,body)=>{requests.push({path,body});clock.time+=1000;
    return remaining-->0?{poll:{pending:true,afterMs:1000},status:'agreement_pending',evidence:{protocol:{stage:`pending-${remaining}`}}}:{poll:{pending:false,afterMs:1000},status:'awaiting_approval'};},clock);
  const settled=await recheckPurchase('pur-fixture','secret',{onPending:(view)=>shown.push(view.evidence.protocol.stage),now:()=>clock.time});
  assert.equal(settled.status,'awaiting_approval');assert.equal(settled.poll.deadlineReached,undefined);
  assert.deepEqual(waits,[1000,1000]);assert.deepEqual(shown,['pending-1','pending-0']);assert.equal(requests.length,3);
  assert.ok(requests.every(r=>r.path==='/portal/api/purchase/pur-fixture/protocol/recheck'&&r.body.token==='secret'));
});

test('portal recheck polling stops at its overall deadline with the latest pending view marked; the last wait is clamped',async()=>{
  const clock={time:0},requests=[];let shown=0;
  const pending=async(path,body)=>{requests.push({path,body});clock.time+=1000;return{poll:{pending:true,afterMs:1000},status:'agreement_pending',evidence:{protocol:{stage:'seller-commit-requested'}}};};
  const {recheckPurchase,waits}=portalRecheck(pending,clock);
  const view=await recheckPurchase('pur-fixture','secret',{onPending:()=>shown++,now:()=>clock.time});
  assert.equal(view.poll.deadlineReached,true);assert.equal(view.poll.pending,true);assert.equal(view.evidence.protocol.stage,'seller-commit-requested');
  // Each cycle is a 1 s server answer plus a 1 s pause; the default bound is 90 s.
  // No read is started once the 90 s budget reaches zero.
  assert.equal(requests.length,45);assert.equal(shown,45);assert.equal(clock.time,90000);
  assert.ok(requests.every(r=>r.path==='/portal/api/purchase/pur-fixture/protocol/recheck'));
  const short={time:0},shortRun=portalRecheck(async()=>{short.time+=1000;return{poll:{pending:true}};},short);
  assert.equal((await shortRun.recheckPurchase('pur-fixture','secret',{deadlineMs:1500,now:()=>short.time})).poll.deadlineReached,true);
  assert.deepEqual(shortRun.waits,[500],'the final pause never runs past the deadline');
});

test('portal recheck gives a stalled read only the remaining deadline, aborts it, and never starts a read with no time left',async()=>{
  const signals=[];let calls=0;
  const stalled=portalRecheck(async(_path,_body,signal)=>{
    calls++;signals.push(signal);
    if(calls===1)return{poll:{pending:true,afterMs:1000},status:'agreement_pending',evidence:{protocol:{stage:'seller-commit-requested'}}};
    return await new Promise(()=>{});
  },{time:0},{realTimers:true});
  const started=Date.now();
  const view=await stalled.recheckPurchase('pur-fixture','secret',{deadlineMs:1150,now:()=>Date.now()});
  const elapsed=Date.now()-started;
  assert.equal(view.poll.deadlineReached,true);
  assert.equal(view.poll.pending,true);
  assert.equal(view.evidence.protocol.stage,'seller-commit-requested');
  assert.equal(calls,2);
  assert.equal(signals[1]?.aborted,true,'stalled read must be aborted at the remaining deadline');
  assert.equal(signals[1]?.reason,'recheck_timeout');
  assert.ok(elapsed>=1100&&elapsed<1600,`expected timeout near 1150ms, got ${elapsed}ms`);

  let noSecondCalls=0;
  const noSecond=portalRecheck(async()=>{noSecondCalls++;return{poll:{pending:true,afterMs:1000},status:'agreement_pending'};},{time:0},{realTimers:true});
  const noSecondView=await noSecond.recheckPurchase('pur-fixture','secret',{deadlineMs:80,now:()=>Date.now()});
  assert.equal(noSecondCalls,1,'never starts a read with no time left');
  assert.equal(noSecondView.poll.deadlineReached,true);

  const firstSignals=[];
  const firstStalled=portalRecheck(async(_path,_body,signal)=>{
    firstSignals.push(signal);
    return await new Promise(()=>{});
  },{time:0},{realTimers:true});
  const firstView=await firstStalled.recheckPurchase('pur-fixture','secret',{deadlineMs:50,now:()=>Date.now()});
  assert.equal(firstView.poll.deadlineReached,true);
  assert.equal(firstView.poll.pending,true);
  assert.equal(firstSignals[0]?.aborted,true);
  assert.equal(firstSignals[0]?.reason,'recheck_timeout');
});

test('portal recheck preserves the receipt clock on every deadline copy and invents none when absent',async()=>{
  // Path 1: now() >= deadline after a pending answer.
  const c1={time:0};let r1;
  r1=portalRecheck(async()=>{const v={poll:{pending:true},status:'awaiting_approval',serverNow:1234};r1.viewReceivedAt.set(v,42);c1.time+=1200;return v;},c1);
  const v1=await r1.recheckPurchase('pur-fixture','secret',{deadlineMs:1200,now:()=>c1.time});
  assert.equal(v1.poll.deadlineReached,true);
  assert.equal(r1.viewReceivedAt.get(v1),42,'deadline after pending answer must preserve viewReceivedAt');

  // Path 2: remaining <= 0 before starting the next read.
  const c2={time:0};let r2,calls2=0;
  r2=portalRecheck(async()=>{calls2++;const v={poll:{pending:true},status:'awaiting_approval',serverNow:2345};r2.viewReceivedAt.set(v,77);c2.time+=1000;return v;},c2);
  const v2=await r2.recheckPurchase('pur-fixture','secret',{deadlineMs:1500,now:()=>c2.time});
  assert.equal(calls2,1);
  assert.equal(v2.poll.deadlineReached,true);
  assert.equal(r2.viewReceivedAt.get(v2),77,'remaining<=0 copy must preserve viewReceivedAt');

  // Path 3: stalled second read times out after an earlier pending answer.
  let r3,calls3=0;
  r3=portalRecheck(async()=>{calls3++;if(calls3===1){const v={poll:{pending:true},status:'awaiting_approval',serverNow:3456};r3.viewReceivedAt.set(v,99);return v;}return new Promise(()=>{});},{time:0},{realTimers:true});
  const v3=await r3.recheckPurchase('pur-fixture','secret',{deadlineMs:1100,now:()=>Date.now()});
  assert.equal(calls3,2);
  assert.equal(v3.poll.deadlineReached,true);
  assert.equal(r3.viewReceivedAt.get(v3),99,'timed-out copy must preserve viewReceivedAt');

  // No clock on the server answer: none invented.
  const c4={time:0};
  const r4=portalRecheck(async()=>{c4.time+=1000;return{poll:{pending:true},status:'awaiting_approval'};},c4);
  const v4=await r4.recheckPurchase('pur-fixture','secret',{deadlineMs:500,now:()=>c4.time});
  assert.equal(r4.viewReceivedAt.has(v4),false,'must not invent a receipt clock');
});
