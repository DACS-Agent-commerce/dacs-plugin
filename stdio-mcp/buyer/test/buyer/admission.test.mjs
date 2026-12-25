// Offline checks for the buyer’s testnet identity pin.
// The reader reports a reserved .invalid endpoint.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {readFileSync} from 'node:fs';
import {createTestnetReader,createTestnetAdmission,ADMISSION_REFUSED,createDemosNetworkBinder,NetworkBindingError,
  DEC16_TESTNET,DEC16_BLOCK_ONE_FALLBACK,DEMOS_NETWORK_BINDING_VERSION} from '../../src/admission.mjs';
import * as admissionModule from '../../src/admission.mjs';
import {BLOCK_ONE_HASH} from '../helpers/block-one.mjs';

const ENDPOINT='https://node.invalid/';
const IDENTITY=DEC16_TESTNET.chainIdentity;
const hash=label=>createHash('sha256').update(label).digest('hex');
const OTHER=hash('offline-only mainnet-like chain'), OTHER_FIRST=hash('offline-only mainnet-like block one');
// The block-one database row id is separate from the block height.
const blockOne=(previousHash=IDENTITY,h=BLOCK_ONE_HASH)=>({result:200,response:{id:2,number:1,hash:h,content:{ordered_transactions:[],previousHash,timestamp:1785237236},status:'confirmed',proposer:'p'}});

test("the buyer's testnet identity constants equal the SDK's approved record (network, chainIdentity, pinVersion)",()=>{
  assert.equal(DEC16_TESTNET.network,TP1_APPROVED_IDENTITY_RECORD.network);
  assert.equal(DEC16_TESTNET.chainIdentity,TP1_APPROVED_IDENTITY_RECORD.chainIdentity);
  assert.equal(DEC16_TESTNET.pinVersion,TP1_APPROVED_IDENTITY_RECORD.pinVersion);
  assert.deepEqual(DEC16_TESTNET,{network:'demos-testnet',chainIdentity:'d59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc',pinVersion:'dacs-demos-testnet-identity/2026-10-21'});
  assert.deepEqual(DEC16_BLOCK_ONE_FALLBACK,{blockZeroUnavailable:'literal-error',
    documentation:'Demos testnet nodes refuse a numeric block 0 (`getBlockByNumber` with `blockNumber: 0` returns RPC result 400). The chain identity is block 1\'s `content.previousHash`, the genesis hash a string `blockNumber: "0"` returns, checked against the approved record `dacs-demos-testnet-identity/2026-10-21`.'});
  assert.equal('DEC16_BLOCK_ONE_HASH' in admissionModule,false);
  assert.ok(Object.isFrozen(DEC16_TESTNET) && Object.isFrozen(DEC16_BLOCK_ONE_FALLBACK));
});

// Binder tests ported from the earlier buyer runtime binder.
const TIME=1_700_000_000_000;
function binderFixture({block0='error',block1=blockOne().response,fallback={...DEC16_BLOCK_ONE_FALLBACK},receipt={}}={}) {
  const one={...block1};
  delete one.id;
  const state={time:TIME,active:{network:'demos-testnet',endpoint:ENDPOINT,transportAuthority:'node.invalid',connectionId:'connection-1'},blocks:[block0,one],contextReads:0,blockReads:0,onContext:null,receipt};
  const reader={getContext:async()=>{state.contextReads+=1;await state.onContext?.(state.contextReads);return {...state.active};},
    getBlockByNumber:async height=>{
      state.blockReads+=1;
      return {value:structuredClone(state.blocks[height]),context:{...state.active},observedAt:state.time,fromCache:false,redirected:false,...state.receipt};
    }};
  const expected={...DEC16_TESTNET,endpoint:ENDPOINT,transportAuthority:'node.invalid'};
  return {state,reader,binder:createDemosNetworkBinder({expected,reader,fallback,now:()=>state.time,maxAgeMs:1000}),expected};
}
const RPC=ENDPOINT;
const POLICY={cache:'no-store',redirect:'error'};
const now=()=>TIME;
const LIMIT=1024*1024;
const BLOCK_ZERO_400={result:400,response:'error',extra:'Block number not provided',require_reply:false};
const zeroBlock=(hash=IDENTITY)=>({result:200,response:{id:1,number:0,hash,status:'confirmed',content:{}}});
const refusedWith=code=>error=>error.message===ADMISSION_REFUSED && error.code===code
  && error.cause instanceof NetworkBindingError && error.cause.code===code;
const options=fetchImpl=>({rpcUrl:RPC,fetchImpl,now});

function fakeNode({zero=BLOCK_ZERO_400,one=blockOne(),status=200,url=ENDPOINT,redirected=false,body,contentLength}={}) {
  const calls=[];
  const fetchImpl=async(target,init)=>{
    const request=JSON.parse(init.body),height=request.params[0].data.blockNumber;
    calls.push({target,init,height});
    const answer=body??JSON.stringify(height===0?zero:one);
    const response=new Response(answer,{headers:contentLength===undefined?{}:{'content-length':String(contentLength)}});
    return {url,status,redirected,headers:response.headers,body:response.body};
  };
  return {calls,fetchImpl};
}

test('block-zero 400 → block-one fallback binds, admit() returns exactly true, row id is dropped',async()=>{
  const node=fakeNode(), admission=createTestnetAdmission(options(node.fetchImpl));
  assert.deepEqual(admission.expected,{...DEC16_TESTNET,endpoint:ENDPOINT,transportAuthority:'node.invalid'});
  const saved=await admission.bind();
  assert.equal(saved.chainIdentity,IDENTITY);
  assert.equal(saved.pinVersion,DEC16_TESTNET.pinVersion);
  assert.deepEqual(saved.source,{kind:'confirmed-block-one-predecessor',blockNumber:1,blockHash:BLOCK_ONE_HASH,fallbackDocumentation:DEC16_BLOCK_ONE_FALLBACK.documentation});
  assert.match(saved.connectionId,/^buyer-reader-[0-9a-f-]{36}$/);
  assert.equal(await admission.admit(),true);
  assert.deepEqual(node.calls.map(c=>c.height),[0,1,0,1]);
  const reader=createTestnetReader(options(node.fetchImpl));
  const receipt=await reader.getBlockByNumber(1,POLICY);
  assert.equal(Object.hasOwn(receipt.value.response,'id'),false);
  assert.deepEqual(receipt.context,await reader.getContext());
  for(const {target,init,height} of node.calls){
    assert.equal(target,ENDPOINT);
    assert.equal(init.method,'POST');
    assert.equal(init.cache,'no-store');
    assert.equal(init.redirect,'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(JSON.parse(init.body),{method:'nodeCall',params:[{message:'getBlockByNumber',data:{blockNumber:height}}]});
  }
});

test('a confirmed block zero with the approved hash binds without fallback',async()=>{
  const node=fakeNode({zero:zeroBlock()});
  const saved=await createTestnetAdmission(options(node.fetchImpl)).bind();
  assert.deepEqual(saved.source,{kind:'block-zero-hash',blockNumber:0,blockHash:IDENTITY,fallbackDocumentation:null});
  assert.deepEqual(node.calls.map(c=>c.height),[0]);
});

test('a mainnet-like or unknown chain is refused: identity_mismatch inside, testnet_admission_refused outside, never false',async()=>{
  for(const reply of [{one:blockOne(OTHER,OTHER_FIRST)},{one:blockOne(hash('unknown'))},{zero:zeroBlock(OTHER)}]) {
    const admission=createTestnetAdmission(options(fakeNode(reply).fetchImpl));
    await assert.rejects(admission.admit(),refusedWith('identity_mismatch'));
  }
});

async function checkCause(reader,expected) {
  let thrown;
  const observed={...reader,async getBlockByNumber(...args){
    try{return await reader.getBlockByNumber(...args);}
    catch(error){thrown=error;throw error;}
  }};
  const admission=createTestnetAdmission({reader:observed,rpcUrl:RPC,now,timeoutMs:20_000});
  await assert.rejects(admission.admit(),error=>refusedWith('unavailable')(error) && error.cause.cause===thrown);
  assert.equal(thrown.message,expected);
}

test('transport failures refuse closed (no fallback on timeouts, bad status, wrong route, oversized or malformed bodies)',async()=>{
  for(const reply of [
    {status:500},{status:400},{redirected:true},{url:'https://other.invalid/'},{body:'<html>'},{contentLength:LIMIT+1},
    {zero:{result:404,response:'error'}},{zero:{result:200,response:null}},{zero:'error'},{zero:['error']},
    {zero:{result:200,response:'error'}},{zero:{...BLOCK_ZERO_400,hash:IDENTITY}},
    {zero:{result:200,response:{...zeroBlock().response,id:0}}},{zero:{result:200,response:{...zeroBlock().response,number:1}}},
    {zero:{result:200,response:{...zeroBlock().response,id:undefined}}},{zero:{response:zeroBlock().response}},
  ]) {
    const node=fakeNode(reply);
    await assert.rejects(createTestnetAdmission(options(node.fetchImpl)).admit(),refusedWith('unavailable'));
    assert.deepEqual(node.calls.map(c=>c.height),[0]);
  }
  for(const one of [{result:500,response:'error'},BLOCK_ZERO_400,
    {result:200,response:{...blockOne().response,status:'pending'}},
    {result:200,response:{...blockOne().response,number:2,id:3}}]) {
    const node=fakeNode({one});
    await assert.rejects(createTestnetAdmission(options(node.fetchImpl)).admit(),{message:ADMISSION_REFUSED});
    assert.deepEqual(node.calls.map(c=>c.height),[0,1]);
  }
  const sentinel=Error('read timed out');
  const reader=createTestnetReader(options(async()=>{throw sentinel;}));
  await assert.rejects(reader.getBlockByNumber(0,POLICY),error=>error===sentinel);
  for(const method of ['getBlockByNumber','getContext']){
    const injected={...reader,[method]:async()=>{throw sentinel;}};
    await assert.rejects(createTestnetAdmission({rpcUrl:RPC,reader:injected,now}).admit(),
      error=>refusedWith('unavailable')(error) && error.cause.cause===sentinel);
  }
});

for(const create of [createTestnetReader,createTestnetAdmission]){
  test(`${create.name} requires an explicit fetch when constructing a reader`,()=>{
    for(const input of [{rpcUrl:RPC},options(undefined),options(null)]){
      assert.throws(()=>create(input),{message:'rpc_fetch_required'});
    }
  });
}

test('reader: canonical https RPC only, no fetch and no record from env, policy enforced',async()=>{
  const saved={DACS_CHAIN_IDENTITY:process.env.DACS_CHAIN_IDENTITY,DEMOS_RPC_URL:process.env.DEMOS_RPC_URL};
  try{
    process.env.DACS_CHAIN_IDENTITY=OTHER;
    process.env.DEMOS_RPC_URL='https://other.invalid/';
    for(const rpcUrl of ['http://node.invalid/','http://127.0.0.1/','https://user@node.invalid/','https://:pw@node.invalid/',
      RPC+'?x=1',RPC+'#f',RPC+'?',RPC+'#','https://node.invalid','https://NODE.invalid/','https://node.invalid:443/',
      RPC+'a/../b','not a url',new URL(RPC),undefined]) {
      const node=fakeNode();
      for(const create of [createTestnetReader,createTestnetAdmission]){
        assert.throws(()=>create({rpcUrl,fetchImpl:node.fetchImpl}),/rpc_url_refused/);
        assert.equal(node.calls.length,0);
      }
    }
    for(const rpcUrl of [RPC,'https://node.invalid:8443/path/%2F']){
      const node=fakeNode({url:rpcUrl}),input={rpcUrl,now,fetchImpl:node.fetchImpl};
      const reader=createTestnetReader(input),context=await reader.getContext();
      assert.equal(context.endpoint,rpcUrl);
      assert.equal(context.transportAuthority,new URL(rpcUrl).host);
      assert.notEqual(context.connectionId,(await createTestnetReader(input).getContext()).connectionId);
      for(const policy of [{...POLICY,cache:'default'},{...POLICY,redirect:'follow'}])
        await assert.rejects(reader.getBlockByNumber(0,policy),/rpc_policy_refused/);
      await assert.rejects(reader.getBlockByNumber(-1,POLICY),/rpc_height_refused/);
      assert.equal(node.calls.length,0);
      await reader.getBlockByNumber(0,POLICY);
      const admission=createTestnetAdmission(input);
      assert.equal(admission.expected.chainIdentity,IDENTITY);
      assert.equal(await admission.admit(),true);
      assert.deepEqual(node.calls.map(c=>c.target),[rpcUrl,rpcUrl,rpcUrl]);
    }
    for(const limits of [{maxBytes:LIMIT+1},{timeoutMs:10_001},{maxBytes:NaN},{timeoutMs:0}])
      assert.throws(()=>createTestnetReader({...options(assert.fail),...limits}),/rpc_policy_refused/);
    await assert.rejects(createTestnetAdmission(options(fakeNode({one:blockOne(OTHER,OTHER_FIRST)}).fetchImpl)).admit(),refusedWith('identity_mismatch'));
  } finally {
    for(const key of ['DACS_CHAIN_IDENTITY','DEMOS_RPC_URL']){
      if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];
    }
  }
});

const longLabel='a'.repeat(60);
const hostPrefix=`${longLabel}.${longLabel}.`;
for(const [kind,hosts] of [
  ['IPv6',['[::1]','[2001:db8::1]','[2001:db8::1]:8443']],
  ['long DNS',['a','b'].map(last=>hostPrefix+'b'.repeat(30)+last+'.invalid')],
  ['other canonical',['_node.invalid','node+rpc.invalid']],
]){
  test(`admission binds distinct ${kind} authorities and keeps the full endpoint`,async()=>{
    const authorities=new Set();
    for(const host of hosts){
      const rpcUrl=`${new URL(RPC).protocol}//${host}/rpc`;
      const node=fakeNode({url:rpcUrl});
      const input={rpcUrl,fetchImpl:node.fetchImpl,now};
      const reader=createTestnetReader(input);
      const admission=createTestnetAdmission(input);
      const saved=await admission.bind();
      const {transportAuthority}=await reader.getContext();
      assert.equal(saved.transportAuthority,transportAuthority);
      assert.equal(admission.expected.transportAuthority,transportAuthority);
      authorities.add(transportAuthority);
      assert.equal(saved.endpoint,rpcUrl);
      await admission.fences.recheck(saved);
      assert.deepEqual(node.calls.map(call=>call.target),Array(4).fill(rpcUrl));
      const different=createTestnetAdmission({reader,rpcUrl:rpcUrl+'/other',now});
      await assert.rejects(different.bind(),refusedWith('transport_mismatch'));
    }
    assert.equal(authorities.size,hosts.length);
  });
}

test('a 160-character DNS authority keeps its original value',async()=>{
  const host=hostPrefix+'b'.repeat(30)+'.invalid';
  assert.equal(host.length,160);
  const rpcUrl=`${new URL(RPC).protocol}//${host}/`;
  const node=fakeNode({url:rpcUrl,zero:zeroBlock()});
  const saved=await createTestnetAdmission({rpcUrl,fetchImpl:node.fetchImpl,now}).bind();
  assert.equal(saved.transportAuthority,host);
});

test('the retired testnet revision-one chain is refused',async()=>{
  const RETIRED='83082fbb733d76475a33a9f52fe3700d667a976c2d46bef33a149f47057f7dd4', RETIRED_FIRST='47a6a699c77647637811c2b38febb9b67edff544104fd598d3fc4c8dbddea94c';
  const retired=createTestnetAdmission(options(fakeNode({one:blockOne(RETIRED,RETIRED_FIRST)}).fetchImpl));
  await assert.rejects(retired.admit(),refusedWith('identity_mismatch'));
  const current=createTestnetAdmission(options(fakeNode().fetchImpl));
  const revisionOne={...await current.bind(),chainIdentity:RETIRED,pinVersion:'retired'};
  await assert.rejects(current.fences.beforeSignature(revisionOne),refusedWith('binding_mismatch'));
  await assert.rejects(current.fences.beforeBroadcast(revisionOne),refusedWith('binding_mismatch'));
});

const err=code=>error=>error instanceof NetworkBindingError && error.code===code;

test('binder: block-zero-available and block-one fallback both yield the approved testnet identity; no fallback policy means no fallback',async()=>{
  const zero=await binderFixture({block0:{number:0,status:'confirmed',hash:IDENTITY}}).binder.bind();
  assert.deepEqual(zero.source,{kind:'block-zero-hash',blockNumber:0,blockHash:IDENTITY,fallbackDocumentation:null});
  const one=await binderFixture({block0:'error'}).binder.bind();
  assert.equal(one.chainIdentity,IDENTITY);
  assert.equal(zero.chainIdentity,IDENTITY);
  assert.ok(Object.isFrozen(one) && Object.isFrozen(one.source));
  await assert.rejects(binderFixture({block0:{result:400,response:'error'}}).binder.bind(),err('unavailable'));
  assert.equal(one.bindingVersion,DEMOS_NETWORK_BINDING_VERSION);
  assert.deepEqual(one.source,{kind:'confirmed-block-one-predecessor',blockNumber:1,blockHash:BLOCK_ONE_HASH,fallbackDocumentation:DEC16_BLOCK_ONE_FALLBACK.documentation});
  assert.equal(one.expiresAt,TIME+1000);
  await assert.rejects(binderFixture({fallback:null}).binder.bind(),err('unavailable'));
  // an undocumented or altered fallback policy is refused at construction, before any read
  assert.throws(()=>binderFixture({fallback:{...DEC16_BLOCK_ONE_FALLBACK,documentation:''}}),err('invalid_policy'));
  assert.throws(()=>binderFixture({fallback:{...DEC16_BLOCK_ONE_FALLBACK,blockZeroUnavailable:'http-400'}}),err('invalid_policy'));
});

test('binder: identity mismatch (mainnet-like chain) refused on both paths',async()=>{
  await assert.rejects(binderFixture({block1:blockOne(OTHER,OTHER_FIRST).response}).binder.bind(),err('identity_mismatch'));
  await assert.rejects(binderFixture({block0:{number:0,status:'confirmed',hash:OTHER}}).binder.bind(),err('identity_mismatch'));
  // a block one that names block zero's hash under a conflicting alias
  await assert.rejects(binderFixture({block1:{...blockOne().response,genesisHash:OTHER}}).binder.bind(),err('conflicting_identity'));
  for (const fence of ['beforeSignature','beforeBroadcast']) {
    const {binder,state}=binderFixture();
    const saved=await binder.bind();
    state.blocks[1].content.previousHash=OTHER;
    await assert.rejects(binder[fence](saved),err('identity_mismatch'));
  }
});

test('binder: stale, future, cached and redirected reads are refused',async()=>{
  // observedAt older than maxAgeMs (reader clock lags the binder clock)
  const lag=binderFixture();const lagReader={getContext:async()=>({...lag.state.active}),getBlockByNumber:async h=>({value:structuredClone(lag.state.blocks[h]),context:{...lag.state.active},observedAt:TIME-5000,fromCache:false,redirected:false})};
  await assert.rejects(createDemosNetworkBinder({expected:lag.expected,reader:lagReader,fallback:{...DEC16_BLOCK_ONE_FALLBACK},now:()=>TIME,maxAgeMs:1000}).bind(),err('stale_observation'));
  const future={...lagReader,getBlockByNumber:async h=>({value:structuredClone(lag.state.blocks[h]),context:{...lag.state.active},observedAt:TIME+1,fromCache:false,redirected:false})};
  await assert.rejects(createDemosNetworkBinder({expected:lag.expected,reader:future,fallback:{...DEC16_BLOCK_ONE_FALLBACK},now:()=>TIME,maxAgeMs:1000}).bind(),err('stale_observation'));
  await assert.rejects(binderFixture({receipt:{fromCache:true}}).binder.bind(),err('cached_observation'));
  await assert.rejects(binderFixture({receipt:{fromCache:undefined}}).binder.bind(),err('cached_observation'));
  await assert.rejects(binderFixture({receipt:{redirected:true}}).binder.bind(),err('redirected_observation'));
  await assert.rejects(binderFixture({receipt:{redirected:null}}).binder.bind(),err('redirected_observation'));
});

test('binder: connection or endpoint change during observation is refused',async()=>{
  const f=binderFixture();f.state.onContext=async n=>{if(n===3)f.state.active.connectionId='connection-2';};
  await assert.rejects(f.binder.bind(),err('connection_changed'));
  const g=binderFixture();g.state.active.endpoint='https://other.invalid/';
  await assert.rejects(g.binder.bind(),err('transport_mismatch'));
  const h=binderFixture();h.state.active.network='demos-mainnet';
  await assert.rejects(h.binder.bind(),err('transport_mismatch'));
});

test('binder: throwing or malformed reader refuses at both saved-binding fences',async()=>{
  for (const fence of ['beforeSignature','beforeBroadcast']) {
    const throwing=binderFixture();
    const saved=await throwing.binder.bind();
    const sentinel=new Error('reader failed');
    throwing.reader.getBlockByNumber=async()=>{throw sentinel;};
    await assert.rejects(throwing.binder[fence](saved),err('unavailable'));

    const malformed=binderFixture();
    const valid=await malformed.binder.bind();
    malformed.state.receipt.unexpected=true;
    await assert.rejects(malformed.binder[fence](valid),err('malformed_observation'));
  }
});

test('binder: missing or foreign saved binding refuses before a read at both fences',async()=>{
  for (const fence of ['beforeSignature','beforeBroadcast']) {
    const {binder,state}=binderFixture();
    const saved=await binder.bind();
    state.contextReads=0;
    state.blockReads=0;
    assert.throws(()=>binder[fence](),err('binding_mismatch'));
    assert.equal(state.contextReads,0);
    assert.equal(state.blockReads,0);

    const foreign={...saved,bindingId:hash('another binding')};
    await assert.rejects(binder[fence](foreign),err('binding_mismatch'));
    assert.equal(state.contextReads,0);
    assert.equal(state.blockReads,0);
  }
});

test('fences re-observe before signature and before broadcast and refuse a drifted chain or a foreign record',async()=>{
  const one=blockOne(),node=fakeNode({one});
  const admission=createTestnetAdmission(options(node.fetchImpl)),saved=await admission.bind();
  const {beforeSignature,beforeBroadcast,recheck,recover}=admission.fences;
  for(const fence of [beforeSignature,beforeBroadcast,recheck,recover]){
    const count=node.calls.length;
    assert.equal((await fence(saved)).chainIdentity,IDENTITY);
    assert.deepEqual(node.calls.slice(count).map(c=>c.height),[0,1]);
  }
  one.response=blockOne(OTHER,OTHER_FIRST).response;
  for(const fence of [beforeSignature,beforeBroadcast]){
    await assert.rejects(fence(saved),refusedWith('identity_mismatch'));
    for(const bad of [undefined,{...saved,chainIdentity:OTHER},{...saved,pinVersion:'foreign'},
      {...saved,source:{...saved.source,blockHash:OTHER_FIRST,kind:'block-zero-hash'}}])
      await assert.rejects(fence(bad),refusedWith('binding_mismatch'));
  }
  one.response=blockOne().response;
  const later=createTestnetAdmission({...options(node.fetchImpl),now:()=>TIME+60_000});
  await assert.rejects(later.fences.beforeSignature(saved),refusedWith('stale_observation'));
  assert.equal((await later.fences.recover(saved)).observedAt,TIME+60_000);
});

test('a saved binding with any other note than the approved record is refused by every fence, without a read and unchanged',async()=>{
  const node=fakeNode(),admission=createTestnetAdmission(options(node.fetchImpl)),saved=await admission.bind(),note=saved.source.fallbackDocumentation;
  const EARLIER="Demos testnet nodes do not serve block 0 (`getBlockByNumber` 0 returns 400). The chain identity is block 1's `content.previousHash`, checked against the approved DEC-16 record `dacs-demos-testnet-identity/2026-10-21`.";
  for(const other of [EARLIER,note+' ',note.toUpperCase(),note.slice(0,-1),'',null,undefined])
    for(const fence of ['recheck','recover','beforeSignature','beforeBroadcast']){
      const binding={...saved,source:{...saved.source,fallbackDocumentation:other}},bytes=JSON.stringify(binding),reads=node.calls.length;
      await assert.rejects(admission.fences[fence](binding),refusedWith('binding_mismatch'),`${fence}: ${other}`);
      assert.deepEqual([JSON.stringify(binding),node.calls.length],[bytes,reads]);
    }
  for(const fence of ['recheck','recover','beforeSignature','beforeBroadcast']) assert.equal((await admission.fences[fence](saved)).source.fallbackDocumentation,note);
});

test('reader: a stalled response body is cancelled by the single ten-second deadline',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  for(const stall of ['headers','body']){
    let signal,cancelled=false;
    const ready=Promise.withResolvers();
    const reader=createTestnetReader(options(async(target,init)=>{
      signal=init.signal;
      t.mock.timers.tick(6_000);
      if(stall==='headers'){ready.resolve();return new Promise(()=>{});}
      const body=new ReadableStream({pull(){ready.resolve();},cancel(){cancelled=true;}},{highWaterMark:0});
      return {url:target,redirected:false,status:200,body};
    }));
    const result=checkCause(reader,'rpc_timeout');
    await ready.promise;
    t.mock.timers.tick(3_999);
    assert.equal(signal.aborted,false);
    t.mock.timers.tick(1);
    await result;
    assert.equal(signal.aborted,true);
    assert.equal(cancelled,stall==='body');
  }
});

for(const stage of ['headers','body']){
  for(const [operation,height] of [
    ['admit',0],['bind',1],['beforeSignature',0],['beforeBroadcast',1],['recheck',0],['recover',1],
  ]){
    test(`${operation} stops stalled block ${height} ${stage} at the observation deadline with rpc_timeout`,async t=>{
      t.mock.timers.enable({apis:['setTimeout']});
      let elapsed=0;
      t.mock.method(performance,'now',()=>elapsed);
      const advance=ms=>{elapsed+=ms;t.mock.timers.tick(ms);};
      const node=fakeNode(), ready=Promise.withResolvers();
      let stall=false, signal, cancelled=false;
      const fetchImpl=async(target,init)=>{
        const block=JSON.parse(init.body).params[0].data.blockNumber;
        if(!stall)return node.fetchImpl(target,init);
        if(block!==height){
          advance(3_000);
          return node.fetchImpl(target,init);
        }
        signal=init.signal;
        if(stage==='headers'){ready.resolve();return new Promise(()=>{});}
        const body=new ReadableStream({pull(){ready.resolve();},cancel(){cancelled=true;}},{highWaterMark:0});
        return {url:target,redirected:false,status:200,body};
      };
      const input=options(fetchImpl);
      if(operation==='recover')input.reader=createTestnetReader(input);
      const admission=createTestnetAdmission(input);
      const saved=await admission.bind();
      stall=true;
      const attempt=operation in admission ? admission[operation]() : admission.fences[operation](saved);
      const result=assert.rejects(attempt,error=>{
        assert.ok(refusedWith('unavailable')(error));
        assert.equal(signal.aborted,true);
        assert.equal(cancelled,stage==='body');
        assert.equal(error.cause.cause.message,'rpc_timeout');
        assert.equal(error.cause.cause,signal.reason);
        return true;
      });
      await ready.promise;
      stall=false;
      advance(5_000-elapsed);
      // A call made now waits behind the stalled one and keeps its own deadline.
      const reads=node.calls.length, waiting=admission.bind();
      advance(9_999-elapsed);
      assert.equal(signal.aborted,false);
      assert.equal(node.calls.length,reads);
      advance(1);
      await result;
      assert.equal((await waiting).chainIdentity,IDENTITY);
      assert.deepEqual(node.calls.slice(reads).map(c=>c.height),[0,1]);
      assert.equal(await admission.admit(),true);
    });
  }
}

test('reader: a one-mebibyte body passes and one byte more is refused before decoding',async t=>{
  const first=Buffer.from(JSON.stringify(BLOCK_ZERO_400));
  const decode=t.mock.method(TextDecoder.prototype,'decode');
  for(const size of [LIMIT,LIMIT+1]){
    let cancelled=false;
    const chunks=[first,Buffer.alloc(size-first.length,32)];
    const body=new ReadableStream({
      pull(controller){
        if(chunks.length)controller.enqueue(chunks.shift());else controller.close();
      },
      cancel(){cancelled=true;},
    },{highWaterMark:0});
    const reader=createTestnetReader(options(async url=>({url,status:200,redirected:false,body})));
    decode.mock.resetCalls();
    if(size===LIMIT){
      assert.equal((await reader.getBlockByNumber(0,POLICY)).value,'error');
      assert.equal(decode.mock.callCount(),1);
    }else{
      await checkCause(reader,'rpc_response_too_large');
      assert.equal(decode.mock.callCount(),0);
    }
    assert.equal(cancelled,size>LIMIT);
  }
  let reads=0,cancels=0;
  const response={url:RPC,status:200,redirected:false,headers:new Headers({'content-length':String(LIMIT+1)}),
    body:new ReadableStream({pull(controller){reads++;controller.close();},cancel(){cancels++;}},{highWaterMark:0})};
  await checkCause(createTestnetReader(options(async()=>response)),'rpc_response_too_large');
  assert.equal(cancels,1);
  assert.equal(reads,0);
  const missing={...response,body:null,headers:new Headers(),arrayBuffer(){reads++;}};
  await checkCause(createTestnetReader(options(async()=>missing)),'rpc_stream_required');
  assert.equal(reads,0);
});

test('binder bind result is the saved binding consumed by both fences',async()=>{
  const {binder,state}=binderFixture(),saved=await binder.bind();
  assert.ok(Object.isFrozen(saved) && Object.isFrozen(saved.source));
  assert.deepEqual(Reflect.ownKeys(saved),['bindingVersion','bindingId','network','chainIdentity','pinVersion','endpoint',
    'transportAuthority','connectionId','source','observedAt','expiresAt']);
  let effects=0;
  for(const fence of [binder.beforeSignature,binder.beforeBroadcast]){
    const reads=state.blockReads;
    assert.equal((await fence(saved)).chainIdentity,IDENTITY);
    assert.equal(state.blockReads,reads+2);
    await assert.rejects(fence({...saved,bindingId:OTHER}).then(()=>effects++),err('binding_mismatch'));
  }
  assert.equal(effects,0);
});

test('admission handle binds and passes its saved record through nested fences',async()=>{
  const {reader,state,expected}=binderFixture();
  const admission=createTestnetAdmission({reader,...options(assert.fail)});
  assert.ok(Object.isFrozen(admission) && Object.isFrozen(admission.expected));
  assert.deepEqual(Reflect.ownKeys(admission),['expected','bind','admit','fences']);
  assert.deepEqual(admission.expected,expected);
  assert.ok(Object.isFrozen(admission.fences));
  assert.deepEqual(Reflect.ownKeys(admission.fences),['beforeSignature','beforeBroadcast','recheck','recover']);
  assert.equal(await admission.admit(),true);
  const saved=await admission.bind();
  assert.ok(Object.isFrozen(saved));
  let effects=0;
  for(const fence of [admission.fences.beforeSignature,admission.fences.beforeBroadcast]){
    const effect=record=>fence(record).then(()=>effects++);
    const reads=state.blockReads;
    await effect(saved);
    assert.equal(state.blockReads,reads+2);
    await assert.rejects(effect({...saved,bindingId:OTHER}),refusedWith('binding_mismatch'));
    state.blocks[1].content.previousHash=OTHER;
    await assert.rejects(effect(saved),refusedWith('identity_mismatch'));
    state.blocks[1].content.previousHash=IDENTITY;
    state.active.endpoint='https://other.invalid/';
    await assert.rejects(effect(saved),refusedWith('transport_mismatch'));
    state.active.endpoint=RPC;
    state.active.connectionId='reconnected';
    await assert.rejects(effect(saved),refusedWith('connection_changed'));
    state.active.connectionId=saved.connectionId;
  }
  assert.equal(effects,2);
});

test('overlapping calls take turns and each makes its own fresh check',async()=>{
  const {reader,state}=binderFixture(), saved=await createTestnetAdmission({reader,...options(assert.fail)}).bind();
  let running=0, most=0;
  const heights=[], slow={...reader,async getBlockByNumber(height,policy){
    heights.push(height);
    most=Math.max(most,++running);
    await new Promise(resolve=>setImmediate(resolve));
    running--;
    return reader.getBlockByNumber(height,policy);
  }};
  const admission=createTestnetAdmission({reader:slow,rpcUrl:RPC,now:()=>state.time});
  const {beforeSignature,beforeBroadcast,recheck,recover}=admission.fences;
  const results=await Promise.all([admission.admit(),beforeSignature(saved),admission.bind(),beforeBroadcast(saved),recheck(saved),recover(saved)]);
  assert.equal(results[0],true);
  for(const fresh of results.slice(1))assert.equal(fresh.chainIdentity,IDENTITY);
  assert.deepEqual(heights,[0,1,0,1,0,1,0,1,0,1,0,1]);
  assert.equal(most,1);
});

test('a refused check does not decide the calls that wait behind it',async()=>{
  const answers=[blockOne(OTHER,OTHER_FIRST),blockOne(),blockOne(OTHER,OTHER_FIRST)];
  const fetchImpl=(target,init)=>{
    const height=JSON.parse(init.body).params[0].data.blockNumber;
    return fakeNode(height===1?{one:answers.shift()}:{}).fetchImpl(target,init);
  };
  const admission=createTestnetAdmission(options(fetchImpl));
  const [first,second,third]=await Promise.allSettled([admission.admit(),admission.admit(),admission.admit()]);
  assert.ok(refusedWith('identity_mismatch')(first.reason));
  assert.equal(second.value,true);
  assert.ok(refusedWith('identity_mismatch')(third.reason));
  assert.equal(answers.length,0);
});

test('a call whose deadline passes while it waits is refused without a read and leaves the queue usable',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let elapsed=0;
  t.mock.method(performance,'now',()=>elapsed);
  const advance=ms=>{elapsed+=ms;t.mock.timers.tick(ms);};
  const {reader,state}=binderFixture(), saved=await createTestnetAdmission({reader,...options(assert.fail)}).bind();
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  let reads=0;
  const held={...reader,async getBlockByNumber(height,policy){
    if(++reads===1){started.resolve();await release.promise;}
    return reader.getBlockByNumber(height,policy);
  }};
  const expected={...DEC16_TESTNET,endpoint:ENDPOINT,transportAuthority:'node.invalid'};
  const binder=createDemosNetworkBinder({expected,reader:held,fallback:DEC16_BLOCK_ONE_FALLBACK,now:()=>state.time,timeoutMs:1_000});
  const first=assert.rejects(binder.bind(),err('unavailable'));
  await started.promise;
  const waiting=[binder.beforeSignature(saved),binder.beforeBroadcast(saved)].map(call=>assert.rejects(call,err('unavailable')));
  advance(1_000);
  await Promise.all([first,...waiting]);
  assert.equal(reads,1);
  release.resolve();
  assert.equal((await binder.beforeSignature(saved)).chainIdentity,IDENTITY);
  assert.equal(reads,3);
});

test('an admission that runs out of time on a read that never answers leaves nothing that blocks the next one',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let elapsed=0;
  t.mock.method(performance,'now',()=>elapsed);
  const advance=ms=>{elapsed+=ms;t.mock.timers.tick(ms);};
  const never=new Promise(()=>{}), expected={...DEC16_TESTNET,endpoint:ENDPOINT,transportAuthority:'node.invalid'};
  for(const method of ['getContext','getBlockByNumber']) {
    const {reader,state}=binderFixture(), saved=await createTestnetAdmission({reader,...options(assert.fail)}).bind();
    const started=Promise.withResolvers();
    let hangs=true;
    const stuck={...reader,async [method](...args){
      if(hangs){hangs=false;started.resolve();await never;}
      return reader[method](...args);
    }};
    const binder=createDemosNetworkBinder({expected,reader:stuck,fallback:DEC16_BLOCK_ONE_FALLBACK,now:()=>state.time,timeoutMs:1_000});
    const refused=assert.rejects(binder.bind(),err('unavailable'));
    await started.promise;
    advance(1_000);
    await refused;
    // No time passes from here on, so a call left waiting would never settle.
    for(const call of [()=>binder.bind(),()=>binder.beforeSignature(saved),()=>binder.beforeBroadcast(saved)]) {
      assert.equal((await call()).chainIdentity,IDENTITY,method);
    }
  }
});

test('a saved binding that expires while its fence waits is refused before a read',async()=>{
  const {reader,state,binder}=binderFixture(), saved=await binder.bind();
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  let reads=0;
  const expected={...DEC16_TESTNET,endpoint:ENDPOINT,transportAuthority:'node.invalid'};
  const slow=createDemosNetworkBinder({expected,fallback:DEC16_BLOCK_ONE_FALLBACK,now:()=>state.time,maxAgeMs:1000,reader:{...reader,async getBlockByNumber(height,policy){
    if(++reads===1){started.resolve();await release.promise;}
    return reader.getBlockByNumber(height,policy);
  }}});
  const first=slow.bind();
  await started.promise;
  const fence=assert.rejects(slow.beforeSignature(saved),err('stale_observation'));
  state.time+=1_001;
  release.resolve();
  await first;
  await fence;
  assert.equal(reads,2);
});

test('an interrupted admission leaves no success for a restarted caller',async()=>{
  for(const body of [undefined,new ReadableStream({start(controller){controller.error(Error('interrupted'));}})]){
    const interrupted=createTestnetAdmission(options(async url=>{
      if(!body)throw Error('interrupted');
      return {url,redirected:false,status:200,body};
    }));
    await assert.rejects(interrupted.admit(),refusedWith('unavailable'));
    const node=fakeNode();
    assert.equal(await createTestnetAdmission(options(node.fetchImpl)).admit(),true);
    assert.deepEqual(node.calls.map(c=>c.height),[0,1]);
  }
});

test('a restart during fallback reads block zero again',async()=>{
  const node=fakeNode();
  const interrupted=createTestnetAdmission(options(async(...args)=>{
    const response=await node.fetchImpl(...args);
    if(node.calls.length===2)throw Error('interrupted');
    return response;
  }));
  await assert.rejects(interrupted.admit(),refusedWith('unavailable'));
  assert.equal(await createTestnetAdmission(options(node.fetchImpl)).admit(),true);
  assert.deepEqual(node.calls.map(c=>c.height),[0,1,0,1]);
});

test('repeated admission refuses a changed chain after success',async()=>{
  const zero=zeroBlock(),node=fakeNode({zero}),admission=createTestnetAdmission(options(node.fetchImpl));
  assert.equal(await admission.admit(),true);
  zero.response.hash=OTHER;
  await assert.rejects(admission.admit(),refusedWith('identity_mismatch'));
  assert.deepEqual(node.calls.map(c=>c.height),[0,0]);
});

test('live admission title has no node host and names the configured RPC and approved record',()=>{
  const source=readFileSync(new URL(import.meta.url),'utf8');
  const titles=[...source.matchAll(/^test\(['"](live \([^'"]+)['"]/gm)].map(match=>match[1]);
  assert.deepEqual(titles,['live (DACS_LIVE_TESTNET=1): '+'the configured testnet RPC binds with the approved DEC-16 record']);
  for(const [url] of source.matchAll(/https?:\/\/[^'"]+/g))assert.match(new URL(url).hostname,/\.invalid$|^127\.0\.0\.1$/);
  assert.doesNotMatch(source,/\bnode\d+\.(?!invalid\b)[a-z0-9.-]+\.[a-z]+/i);
});

test('live (DACS_LIVE_TESTNET=1): the configured testnet RPC binds with the approved DEC-16 record',{skip:process.env.DACS_LIVE_TESTNET!=='1'},async()=>{
  const rpcUrl=process.env.DEMOS_RPC_URL;
  const reader=createTestnetReader({rpcUrl,fetchImpl:globalThis.fetch});
  const zero=await reader.getBlockByNumber(0,POLICY),one=await reader.getBlockByNumber(1,POLICY);
  assert.equal(zero.value,'error');
  assert.equal(one.value.response.hash,BLOCK_ONE_HASH);
  assert.equal(one.value.response.content.previousHash,IDENTITY);
  const admission=createTestnetAdmission({rpcUrl,reader});
  const saved=await admission.bind();
  assert.equal(saved.chainIdentity,IDENTITY);
  assert.equal(saved.source.blockHash,BLOCK_ONE_HASH);
  assert.equal(await admission.admit(),true);
  assert.equal((await admission.fences.beforeSignature(saved)).chainIdentity,IDENTITY);
});
