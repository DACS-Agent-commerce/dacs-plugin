import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {cli} from './pty-child.test.mjs';
import {EXPIRED} from '../../src/page.mjs';
const exec=promisify(execFile),entry=fileURLToPath(new URL('../../scripts/demo-offline.mjs',import.meta.url));
const options={env:{TMPDIR:process.env.TMPDIR,PATH:process.env.PATH??'/usr/bin:/bin'},timeout:20_000};
test('offline executable drives real stdio and Start/Pay pages to fixture delivery and zero-spend receipt',async()=>{
  const {stdout,stderr}=await exec(process.execPath,[entry],options);assert.equal(stderr,'');
  for(const text of ['Search: fixture-report','Start card: wallet calls before approval 0.','Start approved through local page','Pay card: wallet calls before approval 1.','Pay approved through local page','Status: simulated_complete; wallet calls 2 (Start, Pay); actual spend 0.','Delivered result (fixture; not DACS-verified):']) assert.ok(stdout.includes(text),text);
  assert.ok(!stdout.includes('/a/'));const last=stdout.trim().split('\n').at(-1);assert.ok(last.startsWith('Receipt (simulated): '));
  const receipt=JSON.parse(last.slice('Receipt (simulated): '.length));assert.equal(receipt.actualSpendOs,'0');assert.equal(receipt.transactionHash,null);assert.equal(receipt.delivery,'not-verified');assert.equal(receipt.walletCall,2);
});
test('offline --fail demonstrates exact expiry/drift refusals without delivery or wallet action',async()=>{
  const {stdout,stderr}=await exec(process.execPath,[entry,'--fail'],options);assert.equal(stderr,'');
  assert.ok(stdout.includes('Expired approval refused: Approval expired; run prepare again'));
  assert.ok(stdout.includes('Price drift refused: quote_changed'));
  assert.ok(!stdout.includes('Delivered result'));assert.ok(!stdout.includes('Receipt (simulated)'));assert.ok(!stdout.includes('/a/'));
});
test('the offline demo buyer is composed by the production factory',async()=>{
  const [demo,production]=await Promise.all([cli({demo:true}),cli()]);
  assert.equal(production.events[0],'offline');
  assert.deepEqual(demo.events,production.events);
  assert.deepEqual(demo.names,production.names);
  assert.equal(demo.status.structuredContent.status,'simulated_complete');
});
test('the offline demo buyer refuses an expired approval and a changed price for those exact reasons',async()=>{
  const price={kind:'fixed',amount:'2',currency:'DEM'};
  const [expired,drift]=await Promise.all([cli({demo:true,expire:true}),cli({demo:true,step:2,change:{price}})]);
  for(const [run,reason,wallet] of [[expired,EXPIRED,[]],[drift,'quote_changed',['start']]]) {
    assert.equal(run.reason,reason);
    assert.deepEqual(run.buy.structuredContent,{error:'buyer_operation_refused'});
    assert.deepEqual(run.events.filter(event=>['start','purchase'].includes(event)),wallet);
  }
});
test('demo refuses unexpected arguments',async()=>{
  await assert.rejects(exec(process.execPath,[entry,'--live'],options),error=>error.code===1 && error.stderr.includes('Usage:'));
});
