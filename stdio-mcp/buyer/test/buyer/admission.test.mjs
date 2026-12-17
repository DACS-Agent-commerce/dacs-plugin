// Offline checks for the buyer’s testnet identity pin.
// The reader reports a reserved .invalid endpoint.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {TP1_APPROVED_IDENTITY_RECORD} from '@kynesyslabs/dacs/wire';
import {createDemosNetworkBinder,NetworkBindingError,
  DEC16_TESTNET,DEC16_BLOCK_ONE_FALLBACK,DEC16_BLOCK_ONE_HASH,DEMOS_NETWORK_BINDING_VERSION} from '../../src/admission.mjs';

const ENDPOINT='https://node.invalid/';
const IDENTITY=DEC16_TESTNET.chainIdentity;
const hash=label=>createHash('sha256').update(label).digest('hex');
const OTHER=hash('offline-only mainnet-like chain'), OTHER_FIRST=hash('offline-only mainnet-like block one');
// The block-one database row id is separate from the block height.
const blockOne=(previousHash=IDENTITY,h=DEC16_BLOCK_ONE_HASH)=>({result:200,response:{id:2,number:1,hash:h,content:{ordered_transactions:[],previousHash,timestamp:1785237236},status:'confirmed',proposer:'p'}});

test("the buyer's testnet identity constants equal the SDK's approved record (network, chainIdentity, pinVersion)",()=>{
  assert.equal(DEC16_TESTNET.network,TP1_APPROVED_IDENTITY_RECORD.network);
  assert.equal(DEC16_TESTNET.chainIdentity,TP1_APPROVED_IDENTITY_RECORD.chainIdentity);
  assert.equal(DEC16_TESTNET.pinVersion,TP1_APPROVED_IDENTITY_RECORD.pinVersion);
  assert.deepEqual(DEC16_TESTNET,{network:'demos-testnet',chainIdentity:'d59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc',pinVersion:'dacs-demos-testnet-identity/2026-10-21'});
  assert.deepEqual(DEC16_BLOCK_ONE_FALLBACK,{blockZeroUnavailable:'literal-error',
    documentation:"Demos testnet nodes do not serve block 0 (`getBlockByNumber` 0 returns 400). The chain identity is block 1's `content.previousHash`, checked against the approved DEC-16 record `dacs-demos-testnet-identity/2026-10-21`."});
  assert.equal(DEC16_BLOCK_ONE_HASH,'4a9b8c965fad45d7495b2a9dfd61d19f3d87ea67846696cabe7a2ea0930141e9');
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
  assert.deepEqual(one.source,{kind:'confirmed-block-one-predecessor',blockNumber:1,blockHash:DEC16_BLOCK_ONE_HASH,fallbackDocumentation:DEC16_BLOCK_ONE_FALLBACK.documentation});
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
