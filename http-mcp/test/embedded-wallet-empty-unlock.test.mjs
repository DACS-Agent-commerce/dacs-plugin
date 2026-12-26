import test from 'node:test';
import assert from 'node:assert/strict';
import {mountEmbeddedWallet} from '../public/portal/embedded-wallet/ui.mjs';
import {encryptVault} from '../public/portal/embedded-wallet/vault.mjs';
import {Node,fakeDocument,flush} from './helpers/portal-auto-dom.mjs';

async function lockedWallet({record={address:'0x'+'1'.repeat(64)},sessionFactory=async()=>{throw new Error('no session is opened by an empty unlock');}}={}){
  const document=fakeDocument();globalThis.document=document;globalThis.Node=Node;
  const reported=[];
  Node.prototype.reportValidity=function(){reported.push(this);return false;};
  let reads=0;
  const vaultStore={get:async()=>{reads++;return record;},create:async()=>{},put:async()=>{},forget:async()=>true};
  const root=document.getElementById('wallet');
  let provider=null;
  const handle=mountEmbeddedWallet(root,{vaultStore,sessionFactory,onProviderReady:value=>{provider=value;}});
  await handle.ready;
  const form=root.querySelectorAll('form').find(f=>f.querySelectorAll('button').some(b=>b.text==='Unlock'));
  return{handle,root,form,reported,reads:()=>reads,provider:()=>provider};
}

test('an empty unlock password is refused with the required-field state: no key derivation, no vault read, the field stays enabled',async()=>{
  const w=await lockedWallet();
  try{
    assert.ok(w.form,'the locked view has an unlock form');
    const input=w.form.querySelector('input');
    assert.equal(input.value,'');
    const before=w.reads();
    await w.form.fire('submit');await flush();
    assert.equal(w.reads(),before,'an empty submit never reaches the vault');
    assert.deepEqual(w.reported,[input],'the browser required-field message is requested on the password field');
    assert.notEqual(input.disabled,true,'the field is not disabled, so it keeps reporting valueMissing');
    assert.notEqual(w.root.attributes['aria-busy'],'true','the busy state was never entered');
    assert.equal(w.handle.getPublicState().locked,true);
  }finally{w.handle.destroy();delete Node.prototype.reportValidity;}
});

test('a non-empty unlock password still goes through the unlock path',async()=>{
  const w=await lockedWallet();
  try{
    w.form.querySelector('input').value='not-the-password';
    const before=w.reads();
    await w.form.fire('submit');await flush();
    assert.equal(w.reads(),before+1);
    assert.deepEqual(w.reported,[]);
    assert.equal(w.handle.getPublicState().locked,true);
  }finally{w.handle.destroy();delete Node.prototype.reportValidity;}
});

test('the page provider passes the request options, with a CREATE\'s fee limit, on to the unlocked session',async()=>{
  const account={address:'0x'+'1'.repeat(64),publicKey:'1'.repeat(64),algorithm:'ed25519'},calls=[],password='a long test password';
  const session={create(){},importMnemonic:async()=>account,exportMnemonicForUser(){},lock(){},setRelayAccess(){},getWriteProfile:()=>null,getPublicAccount:()=>account,
    request:async(...args)=>{calls.push(args);return{success:true,data:null,error:null};}};
  const w=await lockedWallet({record:await encryptVault({mnemonic:'TEST phrase',password,account}),sessionFactory:async()=>session});
  try{
    w.form.querySelector('input').value=password;
    await w.form.fire('submit');
    for(let i=0;i<500&&w.handle.getPublicState().locked;i++)await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(w.handle.getPublicState().locked,false);
    const params=[{kind:'TEST-create'}],effect={operationId:'purchase'},options={feeCeilingOs:'6000000000'};
    assert.equal((await w.provider().request({method:'sendTransaction',params,effect},options)).success,true);
    assert.deepEqual(calls,[[{method:'sendTransaction',params,effect},options]]);
  }finally{w.handle.destroy();delete Node.prototype.reportValidity;}
});
